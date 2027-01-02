import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type {
  AgUiEvent,
  AgUiMessage,
  AgUiRunInput,
  CompareContextBoundary,
  CompareLane,
  CompareLaneState,
} from "../ag-ui/events.ts";
import {
  SessionLifecycleEngine,
  SessionLifecycleJudgeClient,
  SessionLifecycleStore,
  type BriefExchange,
  type LocalDeciderAnswer,
} from "../core/index.ts";
import type { TurnExecutionPolicy } from "../shared/policy-schema.ts";
import type { BundleCallRecord, BundleErrorCode, BundleTurnRecord } from "./bundle.ts";
import { COMPARE_BUNDLE_SCHEMA_VERSION } from "./bundle.ts";
import {
  buildCompareCatalogModels,
  classifyCompareTurnWithCertainty,
  extractValidJudgeJsonText,
  fuseCompareJudgeDecisions,
  parseJudgeStateFromPrompt,
  pickFastJudgeModel,
  type CompareDeterministicJudgeInput,
  type CompareJudgeCertainty,
} from "./local-judge.ts";
import {
  classifyUsageStatus,
  initialPricingStatusForUsage,
  type CompareProviderAdapter,
  type ProviderCallAttempt,
} from "./providers.ts";
import {
  createStreamingSecretRedactor,
  redactBridgeSecrets,
} from "./security.ts";

const COMPARE_BOT_ID = "compare-bot";
const DEFAULT_HTTP_JUDGE_TIMEOUT_MS = 5_000;
const HTTP_JUDGE_COOLDOWN_MS = 60_000;
const HTTP_JUDGE_FAILURE_THRESHOLD = 3;
const COMPARE_TELEMETRY_EVENT_NAME = "pacehelm.compare.telemetry";

interface ThreadDualState {
  rawHistory: AgUiMessage[];
  pacehelmHistory: AgUiMessage[];
  priorBeforeFresh: AgUiMessage[] | null;
  rawTurnCount: number;
  pacehelmTurnCount: number;
  latestSpawnBrief: string | null;
  activePacehelmModel: string | null;
  activePacehelmRequestedModel: string | null;
}

interface JudgeTelemetryMeta {
  judgeSkipReason: string | null;
  judgeLatencyMs: number | null;
  llmUsed: boolean;
  certainty: CompareJudgeCertainty | null;
}

interface ActivePacehelmRunContext {
  provider: CompareProviderAdapter;
  requestedModel?: string;
  userPrompt: string;
  signal: AbortSignal;
  secrets: readonly string[];
  telemetry: JudgeTelemetryMeta;
  judgeCalls: BundleCallRecord[];
}

export interface DualCompareRunnerOptions {
  providerTimeoutMs?: number;
  enableHttpModelJudge?: boolean;
  httpJudgeTimeoutMs?: number;
  includeBundleText?: boolean;
  tempRootDir?: string;
  onTurnRecorded?: (record: BundleTurnRecord) => void | Promise<void>;
  localDecide?: (input: {
    kind: "pre" | "post";
    state: Record<string, unknown>;
    phase: "direct" | "clarifying" | "executing_isolated" | "verifying" | "awaiting_fix" | "awaiting_acceptance";
    signal: AbortSignal;
  }) => Promise<LocalDeciderAnswer | null>;
}

const MAX_BUNDLE_TEXT_LEN = 128 * 1024;

function errorCodeToCallStatus(errCode: BundleErrorCode): BundleCallRecord["status"] {
  if (errCode === "aborted") return "aborted";
  if (errCode === "timeout") return "timeout";
  return "error";
}

function classifyBundleErrorCode(err: unknown, signal: AbortSignal): BundleErrorCode {
  if (signal.aborted) return "aborted";
  const msg = err instanceof Error ? err.message : "";
  if (/timed out|timeout|stalled/i.test(msg)) return "timeout";
  if (/stream error/i.test(msg)) return "stream_error";
  if (/HTTP\s+\d{3}/i.test(msg)) return "http_error";
  if (/unavailable/i.test(msg)) return "unavailable";
  if (/aborted/i.test(msg)) return "aborted";
  return "provider_error";
}

function toBundleCallRecord(
  attempt: ProviderCallAttempt,
  roleOverride?: BundleCallRecord["role"],
): BundleCallRecord {
  return {
    callId: attempt.callId,
    role: roleOverride ?? attempt.role,
    model: attempt.model,
    status: attempt.status,
    latencyMs: attempt.latencyMs,
    usage: attempt.usage,
    usageStatus: attempt.usageStatus,
    pricingStatus: attempt.pricingStatus,
  };
}

function buildFallbackCallRecord(params: {
  role: BundleCallRecord["role"];
  model: string | null;
  status: BundleCallRecord["status"];
  latencyMs: number;
  usage: BundleCallRecord["usage"];
}): BundleCallRecord {
  const usageStatus = classifyUsageStatus(params.usage);
  return {
    callId: randomUUID(),
    role: params.role,
    model: params.model,
    status: params.status,
    latencyMs: Math.max(0, Math.round(params.latencyMs)),
    usage: params.usage,
    usageStatus,
    pricingStatus: initialPricingStatusForUsage(usageStatus),
  };
}

/**
 * Merges attempts captured via onCallAttempt with result.attempts (deduplicating by callId),
 * falling back to a single synthesized record only when neither source produced attempts.
 */
export function collectProviderAttempts(params: {
  captured: readonly BundleCallRecord[];
  resultAttempts?: readonly ProviderCallAttempt[];
  roleOverride?: BundleCallRecord["role"];
  fallback: {
    role: BundleCallRecord["role"];
    model: string | null;
    status: BundleCallRecord["status"];
    latencyMs: number;
    usage: BundleCallRecord["usage"];
  };
}): BundleCallRecord[] {
  const merged: BundleCallRecord[] = [];
  const seen = new Set<string>();
  for (const item of params.captured) {
    if (seen.has(item.callId)) continue;
    seen.add(item.callId);
    merged.push(item);
  }
  for (const attempt of params.resultAttempts ?? []) {
    if (seen.has(attempt.callId)) continue;
    seen.add(attempt.callId);
    merged.push(toBundleCallRecord(attempt, params.roleOverride));
  }
  if (merged.length === 0) {
    merged.push(buildFallbackCallRecord(params.fallback));
  }
  return merged;
}

function emptyThreadState(): ThreadDualState {
  return {
    rawHistory: [],
    pacehelmHistory: [],
    priorBeforeFresh: null,
    rawTurnCount: 0,
    pacehelmTurnCount: 0,
    latestSpawnBrief: null,
    activePacehelmModel: null,
    activePacehelmRequestedModel: null,
  };
}

function resolveActiveThreadModel(
  st: ThreadDualState,
  requestedModel: string | undefined,
  defaultModel: string,
): string {
  const effectiveRequest = requestedModel ?? defaultModel;
  if (st.activePacehelmModel && st.activePacehelmRequestedModel === effectiveRequest) {
    return st.activePacehelmModel;
  }
  return effectiveRequest;
}

function toBriefExchanges(history: readonly AgUiMessage[]): BriefExchange[] {
  const out: BriefExchange[] = [];
  for (const msg of history) {
    if (msg.role === "user" || msg.role === "assistant") {
      out.push({ role: msg.role, text: msg.content });
    }
  }
  return out;
}

function lastUserText(messages: readonly AgUiMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === "user") return messages[i].content;
  }
  return messages.at(-1)?.content ?? "";
}

function describePaceHelmSummary(
  phase: string,
  action: string,
  planReadOnly: boolean,
  freshStarted: boolean,
  contextBoundary: CompareContextBoundary,
  tier: string | null,
  effort: string | null,
): string {
  const routeBits: string[] = [];
  if (tier) routeBits.push(`tier=${tier}`);
  if (effort) routeBits.push(`effort=${effort}`);
  const routeSuffix = routeBits.length > 0 ? ` (${routeBits.join(", ")})` : "";
  if (planReadOnly) {
    return `Read-only planning gate active before making edits${routeSuffix}.`;
  }
  if (freshStarted) {
    return `Topic shift detected: started a fresh context boundary${routeSuffix}.`;
  }
  if (contextBoundary === "isolated_workspace") {
    return `Isolated execution brief prepared on a clean boundary${routeSuffix}.`;
  }
  if (action === "exit_clarifying_direct") {
    return `Exited planning gate to direct response (${phase})${routeSuffix}.`;
  }
  return `Continued on the active thread boundary${routeSuffix}.`;
}

function mapContextBoundary(
  action: string,
  freshStarted: boolean,
): CompareContextBoundary {
  if (action === "spawn_isolated") {
    return "isolated_workspace";
  }
  if (freshStarted || action === "auto_fresh") {
    return "fresh_turn";
  }
  return "same_thread";
}

function extractTierFromPolicy(policy: TurnExecutionPolicy | undefined): string | null {
  return policy?.modelOverride?.tier ?? policy?.autoRoute?.targetTier ?? null;
}

function extractEffortFromPolicy(policy: TurnExecutionPolicy | undefined): string | null {
  return (
    policy?.effortOverride ??
    policy?.variantOverride ??
    policy?.autoRoute?.targetEffort ??
    policy?.autoRoute?.targetVariant ??
    null
  );
}

function buildCompactJudgePrompt(
  detInput: CompareDeterministicJudgeInput,
  secrets: readonly string[],
): string {
  const recentUsers = detInput.recentExchanges
    .filter((m) => m.role === "user")
    .slice(-2)
    .map((m) => redactBridgeSecrets(m.text, secrets).slice(0, 60));
  const rawLastAssistant = detInput.recentExchanges.findLast((m) => m.role === "assistant")?.text;
  const lastAssistant =
    rawLastAssistant !== undefined
      ? redactBridgeSecrets(rawLastAssistant, secrets).slice(0, 50)
      : undefined;
  const safeMessage = redactBridgeSecrets(detInput.message, secrets).slice(0, 260);
  const clarifyHint =
    detInput.phase === "clarifying"
      ? ' Include clarifyAction ("exit_to_direct"|"confirm_and_execute"|"continue_clarifying").'
      : "";
  const payload: Record<string, unknown> = {
    phase: detInput.phase,
    ...(recentUsers.length > 0 || lastAssistant
      ? { ctx: { u: recentUsers, ...(lastAssistant ? { a: lastAssistant } : {}) } }
      : {}),
    msg: safeMessage,
  };
  return redactBridgeSecrets(
    [
      'Classify turn. Raw JSON only (no markdown): {"intentClarity":"clear_small"|"clear_actionable"|"ambiguous_needs_plan","confidence":0.5-1,"topicShiftP":0-1,"taskDifficulty":"trivial"|"standard"|"complex"|"deep_reasoning","taskDifficultyP":0-1}',
      `- ambiguous_needs_plan: vague bug lacking repro/trace, OR underspecified build/automate/integrate/package/expand-prior-snippet lacking I/O contract/scope.${clarifyHint}`,
      "- clear_small: brief lookup, command, formula, regex, or short Q&A.",
      "- clear_actionable: concrete code/error fix, explicit spec/format, analytical Q&A, pasted code/data, interactive setup, or numbered reply.",
      "- topicShiftP>=0.85 unrelated new task vs ctx, <=0.15 follow-up. deep_reasoning: concurrency/distributed failure schedules or proofs.",
      JSON.stringify(payload),
    ].join("\n"),
    secrets,
  );
}

function resolvePaceHelmEffectiveModel(params: {
  st: ThreadDualState;
  planReadOnly: boolean;
  contextBoundary: CompareContextBoundary;
  freshStarted: boolean;
  isCleanBoundary: boolean;
  hasExplicitModelOverride: boolean;
  boundaryModel: string | undefined;
  requestedModel: string | undefined;
  defaultModel: string;
  effectiveRequest: string;
}): string | undefined {
  const { st, boundaryModel, requestedModel, defaultModel, effectiveRequest } = params;
  if (params.planReadOnly) {
    return boundaryModel ?? requestedModel ?? defaultModel;
  }
  if (params.contextBoundary === "isolated_workspace") {
    if (params.freshStarted && boundaryModel) {
      st.activePacehelmModel = boundaryModel;
      st.activePacehelmRequestedModel = effectiveRequest;
    }
    return boundaryModel ?? requestedModel ?? defaultModel;
  }
  if ((params.isCleanBoundary && boundaryModel) || params.hasExplicitModelOverride) {
    if (boundaryModel) {
      st.activePacehelmModel = boundaryModel;
      st.activePacehelmRequestedModel = effectiveRequest;
    }
  } else if (st.activePacehelmRequestedModel !== effectiveRequest) {
    st.activePacehelmModel = requestedModel ?? defaultModel;
    st.activePacehelmRequestedModel = effectiveRequest;
  }
  return st.activePacehelmModel ?? requestedModel;
}

function resolvePaceHelmJudgeSkipReason(telemetry: JudgeTelemetryMeta): string | null {
  if (telemetry.judgeSkipReason !== null) return telemetry.judgeSkipReason;
  return !telemetry.llmUsed && telemetry.certainty === null ? "layer0_skipped" : null;
}

function buildInitialLaneState(params: {
  lane: CompareLane;
  turnCount: number;
  phase?: string;
  action?: string;
  readOnly?: boolean;
  freshStarted?: boolean;
  canUndoFresh?: boolean;
  tier?: string | null;
  effort?: string | null;
  contextBoundary?: CompareContextBoundary;
  summaryNote?: string | null;
}): CompareLaneState {
  return {
    lane: params.lane,
    provenance: "live",
    modelCalled: false,
    phase: params.phase ?? "direct",
    action: params.action ?? "passthrough",
    readOnly: params.readOnly ?? false,
    freshStarted: params.freshStarted ?? false,
    canUndoFresh: params.canUndoFresh ?? false,
    tier: params.tier ?? null,
    effort: params.effort ?? null,
    contextBoundary: params.contextBoundary ?? "same_thread",
    modelLabel: null,
    durationMs: null,
    providerUsage: null,
    turnCount: params.turnCount,
    summaryNote: params.summaryNote ?? null,
  };
}

/**
 * Runs side-by-side live comparisons using the unmodified SessionLifecycleEngine from @pacehelm/core.
 */
export class DualCompareRunner {
  private readonly dataDir: string;
  private readonly emptyWorkspaceDir: string;
  private readonly store: SessionLifecycleStore;
  private readonly judge: SessionLifecycleJudgeClient;
  private readonly engine: SessionLifecycleEngine;
  private readonly threads = new Map<string, ThreadDualState>();
  private readonly activeRunContexts = new Map<string, ActivePacehelmRunContext>();
  private readonly httpJudgeCooldownUntil = new Map<string, number>();
  private readonly httpJudgeConsecutiveFailures = new Map<string, number>();
  private readonly providerTimeoutMs: number;
  private readonly enableHttpModelJudge: boolean;
  private readonly httpJudgeTimeoutMs: number;
  private readonly includeBundleText: boolean;
  private readonly onTurnRecorded?: (record: BundleTurnRecord) => void | Promise<void>;
  private freshSeq = 0;
  private workerSeq = 0;
  private disposed = false;

  constructor(options: DualCompareRunnerOptions = {}) {
    this.providerTimeoutMs = options.providerTimeoutMs ?? 60_000;
    this.enableHttpModelJudge = options.enableHttpModelJudge ?? true;
    this.httpJudgeTimeoutMs = options.httpJudgeTimeoutMs ?? DEFAULT_HTTP_JUDGE_TIMEOUT_MS;
    this.includeBundleText = options.includeBundleText === true;
    this.onTurnRecorded = options.onTurnRecorded;
    const tempRoot = options.tempRootDir ?? os.tmpdir();
    this.dataDir = fs.mkdtempSync(path.join(tempRoot, "pacehelm-compare-state-"));
    fs.chmodSync(this.dataDir, 0o700);
    this.emptyWorkspaceDir = fs.mkdtempSync(path.join(tempRoot, "pacehelm-compare-workspace-"));
    fs.chmodSync(this.emptyWorkspaceDir, 0o700);

    this.store = new SessionLifecycleStore(this.dataDir, { flushDebounceMs: 250 });
    this.store.setBotEnabled(COMPARE_BOT_ID, true);

    this.judge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => null,
      gatewayToken: () => null,
      ownEngineJudgeTimeoutMs: this.httpJudgeTimeoutMs,
      ...(options.localDecide ? { localDecide: options.localDecide } : {}),
      ownEngineJudge: (_botId, threadId) => ({
        lightweight: true,
        generateText: (prompt, opts) => this.handleOwnEngineJudge(threadId, prompt, opts),
      }),
    });

    this.engine = new SessionLifecycleEngine({
      store: this.store,
      judge: this.judge,
      isBotEnabled: () => true,
      getRecentExchanges: (threadId) => toBriefExchanges(this.getOrCreateThread(threadId).pacehelmHistory),
      getContextUsagePct: (_botId, threadId) => {
        const chars = this.getOrCreateThread(threadId).pacehelmHistory.reduce(
          (sum, msg) => sum + msg.content.length,
          0,
        );
        const estTokens = Math.round(chars / 4);
        const pct = Math.min(95, Math.round((estTokens / 32_000) * 100));
        return { pct, tokens: estTokens, instanceId: "compare-local" };
      },
      getThreadRuntime: (_botId, threadId) => {
        const ctx = this.activeRunContexts.get(threadId);
        if (!ctx) return undefined;
        const st = this.getOrCreateThread(threadId);
        const currentModel = resolveActiveThreadModel(
          st,
          ctx.requestedModel,
          ctx.provider.descriptor.defaultModel,
        );
        const chars = st.pacehelmHistory.reduce((sum, msg) => sum + msg.content.length, 0);
        const estTokens = Math.round(chars / 4);
        const pct = Math.min(95, Math.round((estTokens / 32_000) * 100));
        return {
          driverKind: ctx.provider.descriptor.kind,
          instanceId: ctx.provider.descriptor.id,
          model: currentModel,
          place: "compare-local",
          contextTokens: estTokens,
          contextPct: pct,
          offeredEffortLevels: ["low", "medium", "high"],
          supportsModelVariants: false,
          pinnedEffort: false,
          pinnedModel: false,
          catalogModels: buildCompareCatalogModels(ctx.provider.descriptor, currentModel),
        };
      },
      getWorkspaceDir: () => this.emptyWorkspaceDir,
      workspaceMode: "none",
      hasWorkspaceDiff: () => false,
      startFresh: (_botId, threadId) => {
        const st = this.getOrCreateThread(threadId);
        st.priorBeforeFresh = [...st.pacehelmHistory];
        st.pacehelmHistory = [];
        st.activePacehelmModel = null;
        st.activePacehelmRequestedModel = null;
        this.freshSeq += 1;
        return { id: `fresh-divider-${this.freshSeq}` };
      },
      spawnEphemeralWorker: async ({ mainThreadId, brief }) => {
        const st = this.getOrCreateThread(mainThreadId);
        st.latestSpawnBrief = brief;
        this.workerSeq += 1;
        return { workerThreadId: `compare-worker-${this.workerSeq}` };
      },
      sendToWorker: async () => true,
      deleteWorkerTask: () => {},
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async ({ threadId }) => {
        const st = this.getOrCreateThread(threadId);
        if (st.priorBeforeFresh) {
          st.pacehelmHistory = [...st.priorBeforeFresh];
          st.priorBeforeFresh = null;
        }
      },
      broadcastState: () => {},
    });
  }

  private buildDeterministicJudgeInput(
    threadId: string,
    prompt: string,
    ctx: ActivePacehelmRunContext | undefined,
  ): CompareDeterministicJudgeInput {
    const st = this.getOrCreateThread(threadId);
    const parsedState = parseJudgeStateFromPrompt(prompt);
    const rawExchanges = ctx ? toBriefExchanges(st.pacehelmHistory) : [];
    if (!ctx) {
      return (
        parsedState ?? {
          message: "",
          phase: this.store.getThread(threadId).phase,
          recentExchanges: rawExchanges,
        }
      );
    }
    let recentExchanges: BriefExchange[] = rawExchanges;
    if (parsedState) {
      recentExchanges =
        parsedState.recentExchanges.length === 0
          ? []
          : rawExchanges.slice(-parsedState.recentExchanges.length);
    }
    return {
      message: ctx.userPrompt,
      phase: parsedState?.phase ?? this.store.getThread(threadId).phase,
      recentExchanges,
      ...(parsedState?.clarifyingRounds !== undefined
        ? { clarifyingRounds: parsedState.clarifyingRounds }
        : {}),
      ...(parsedState?.turnsSinceFreshOrCompact !== undefined
        ? { turnsSinceFreshOrCompact: parsedState.turnsSinceFreshOrCompact }
        : {}),
    };
  }

  private getHttpJudgeSkipReason(ctx: ActivePacehelmRunContext): string | null {
    if (!this.enableHttpModelJudge) return "disabled";
    if (ctx.provider.descriptor.transport !== "http") return "non_http_transport";
    if (ctx.signal.aborted) return "aborted";
    return null;
  }

  private recordHttpJudgeFailure(breakerKey: string, ctx: ActivePacehelmRunContext): void {
    if (ctx.signal.aborted) return;
    const fails = (this.httpJudgeConsecutiveFailures.get(breakerKey) ?? 0) + 1;
    this.httpJudgeConsecutiveFailures.set(breakerKey, fails);
    const hitCooldown = fails >= HTTP_JUDGE_FAILURE_THRESHOLD;
    ctx.telemetry.judgeSkipReason = hitCooldown ? "judge_failed_cooldown" : "judge_failed";
    if (hitCooldown) {
      this.httpJudgeCooldownUntil.set(breakerKey, Date.now() + HTTP_JUDGE_COOLDOWN_MS);
    }
  }

  private async runHttpModelJudge(
    threadId: string,
    ctx: ActivePacehelmRunContext,
    detInput: CompareDeterministicJudgeInput,
    det: ReturnType<typeof classifyCompareTurnWithCertainty>,
    deterministicJson: string,
    opts?: { signal?: AbortSignal },
  ): Promise<string> {
    const judgeModel = pickFastJudgeModel(ctx.provider.descriptor, ctx.requestedModel);
    const breakerKey = `${ctx.provider.descriptor.id}::${judgeModel}`;
    const cooldownUntil = this.httpJudgeCooldownUntil.get(breakerKey) ?? 0;
    if (Date.now() < cooldownUntil) {
      ctx.telemetry.judgeSkipReason = "cooldown";
      return deterministicJson;
    }
    const judgeTimeoutMs = Math.max(50, this.httpJudgeTimeoutMs);
    const signals: AbortSignal[] = [ctx.signal, AbortSignal.timeout(judgeTimeoutMs)];
    if (opts?.signal) signals.push(opts.signal);
    const compactJudgePrompt = buildCompactJudgePrompt(detInput, ctx.secrets);
    const judgeStart = Date.now();
    const capturedAttempts: BundleCallRecord[] = [];
    try {
      const res = await ctx.provider.runTurn({
        threadId: `${threadId}-judge`,
        runId: `judge-${randomUUID().slice(0, 8)}`,
        messages: [{ role: "user", content: compactJudgePrompt }],
        model: judgeModel,
        effort: "low",
        maxTokens: 1024,
        signal: AbortSignal.any(signals),
        timeoutMs: judgeTimeoutMs,
        onCallAttempt: (attempt) => {
          capturedAttempts.push(toBundleCallRecord(attempt, "aux_judge"));
        },
      });
      const latencyMs = Date.now() - judgeStart;
      ctx.telemetry.judgeLatencyMs = latencyMs;
      const validJson = extractValidJudgeJsonText(res.text);
      const judgeAttempts = collectProviderAttempts({
        captured: capturedAttempts,
        resultAttempts: res.attempts,
        roleOverride: "aux_judge",
        fallback: {
          role: "aux_judge",
          model: res.responseModel ?? res.modelLabel ?? judgeModel,
          status: validJson ? "ok" : "invalid_output",
          latencyMs,
          usage: res.providerUsage,
        },
      });
      if (!validJson) {
        const last = judgeAttempts.at(-1);
        if (last?.status === "ok") {
          last.status = "invalid_output";
        }
      }
      ctx.judgeCalls.push(...judgeAttempts);
      if (validJson) {
        this.httpJudgeConsecutiveFailures.delete(breakerKey);
        this.httpJudgeCooldownUntil.delete(breakerKey);
        const fused = fuseCompareJudgeDecisions(det, validJson);
        ctx.telemetry.llmUsed = fused.llmUsed;
        ctx.telemetry.judgeSkipReason = null;
        return JSON.stringify(fused.verdict);
      }
    } catch (err) {
      const latencyMs = Date.now() - judgeStart;
      ctx.telemetry.judgeLatencyMs = latencyMs;
      if (capturedAttempts.length === 0) {
        const errCode = classifyBundleErrorCode(err, ctx.signal);
        capturedAttempts.push(
          buildFallbackCallRecord({
            role: "aux_judge",
            model: judgeModel,
            status: errorCodeToCallStatus(errCode),
            latencyMs,
            usage: null,
          }),
        );
      }
      ctx.judgeCalls.push(...capturedAttempts);
      if (ctx.signal.aborted) {
        ctx.telemetry.judgeSkipReason = "aborted";
        return deterministicJson;
      }
    }
    this.recordHttpJudgeFailure(breakerKey, ctx);
    return deterministicJson;
  }

  private async handleOwnEngineJudge(
    threadId: string,
    prompt: string,
    opts?: { signal?: AbortSignal },
  ): Promise<string> {
    if (!prompt.includes("intentClarity")) {
      return '{"phaseCompletedP":0}';
    }
    const ctx = this.activeRunContexts.get(threadId);
    const detInput = this.buildDeterministicJudgeInput(threadId, prompt, ctx);
    const det = classifyCompareTurnWithCertainty(detInput);
    const deterministicJson = JSON.stringify(det.verdict);
    if (!ctx) return deterministicJson;
    ctx.telemetry.certainty = det.certainty;
    const skipReason = this.getHttpJudgeSkipReason(ctx);
    if (skipReason) {
      ctx.telemetry.judgeSkipReason = skipReason;
      return deterministicJson;
    }
    if (det.certainty === "high") {
      ctx.telemetry.judgeSkipReason = "high_certainty";
      return deterministicJson;
    }
    return this.runHttpModelJudge(threadId, ctx, detInput, det, deterministicJson, opts);
  }

  private getOrCreateThread(threadId: string): ThreadDualState {
    let st = this.threads.get(threadId);
    if (!st) {
      st = emptyThreadState();
      this.threads.set(threadId, st);
    }
    return st;
  }

  async runLane(params: {
    lane: CompareLane;
    input: AgUiRunInput;
    provider: CompareProviderAdapter;
    signal: AbortSignal;
    onEvent: (event: AgUiEvent) => void;
    secrets: readonly string[];
  }): Promise<void> {
    if (this.disposed) {
      throw new Error("Compare runner has already been disposed.");
    }
    const { lane, input, provider, signal, onEvent, secrets } = params;
    const messageId = `${lane}-${randomUUID().slice(0, 8)}`;
    const userPrompt = lastUserText(input.messages);
    const st = this.getOrCreateThread(input.threadId);

    onEvent({ type: "RUN_STARTED", threadId: input.threadId, runId: input.runId });

    try {
      if (lane === "raw") {
        await this.executeRawLane({ st, input, userPrompt, messageId, provider, signal, onEvent, secrets });
      } else {
        await this.executePaceHelmLane({ st, input, userPrompt, messageId, provider, signal, onEvent, secrets });
      }
      onEvent({ type: "RUN_FINISHED", threadId: input.threadId, runId: input.runId });
    } catch (err) {
      const rawMessage = err instanceof Error ? err.message : "Run failed.";
      onEvent({
        type: "RUN_ERROR",
        code: signal.aborted ? "aborted" : "provider_error",
        message: redactBridgeSecrets(rawMessage, secrets),
      });
    }
  }

  private async executeRawLane(params: {
    st: ThreadDualState;
    input: AgUiRunInput;
    userPrompt: string;
    messageId: string;
    provider: CompareProviderAdapter;
    signal: AbortSignal;
    onEvent: (event: AgUiEvent) => void;
    secrets: readonly string[];
  }): Promise<void> {
    const { st, input, userPrompt, messageId, provider, signal, onEvent, secrets } = params;
    st.rawTurnCount += 1;
    const promptMessages: AgUiMessage[] = [
      ...st.rawHistory,
      { role: "user", content: userPrompt },
    ];
    const initialState = buildInitialLaneState({
      lane: "raw",
      turnCount: st.rawTurnCount,
      summaryNote: "Direct model call without session lifecycle control.",
    });
    onEvent({ type: "STATE_SNAPSHOT", snapshot: { ...initialState } });
    onEvent({ type: "TEXT_MESSAGE_START", messageId, role: "assistant" });

    const redactor = createStreamingSecretRedactor(secrets, (delta) => {
      onEvent({ type: "TEXT_MESSAGE_CONTENT", messageId, delta });
    });

    const safeUserPrompt = redactBridgeSecrets(userPrompt, secrets);
    const requestedModel = input.forwardedProps?.model ?? provider.descriptor.defaultModel;
    const primaryCalls: BundleCallRecord[] = [];
    const callStarted = Date.now();
    let result;
    try {
      result = await provider.runTurn({
        threadId: input.threadId,
        runId: input.runId,
        messages: promptMessages,
        model: input.forwardedProps?.model,
        signal,
        timeoutMs: this.providerTimeoutMs,
        onDelta: (delta) => {
          redactor.push(delta);
        },
        onCallAttempt: (attempt) => {
          primaryCalls.push(toBundleCallRecord(attempt));
        },
      });
    } catch (err) {
      redactor.flush();
      if (primaryCalls.length === 0) {
        const errCode = classifyBundleErrorCode(err, signal);
        primaryCalls.push(
          buildFallbackCallRecord({
            role: "primary",
            model: requestedModel,
            status: errorCodeToCallStatus(errCode),
            latencyMs: Date.now() - callStarted,
            usage: null,
          }),
        );
      }
      st.rawHistory.push(
        { role: "user", content: safeUserPrompt },
        { role: "assistant", content: signal.aborted ? "[no response: timeout]" : "[no response: error]" },
      );
      await this.recordBundleTurn({
        input,
        lane: "raw",
        turnIndex: st.rawTurnCount - 1,
        provider,
        requestedModel,
        effectiveModel: requestedModel,
        responseModel: null,
        effortRequested: null,
        effortApplied: false,
        action: "passthrough",
        phase: "direct",
        contextBoundary: "same_thread",
        judgeSkipReason: "raw_lane",
        judgeLatencyMs: null,
        llmUsed: false,
        certainty: null,
        durationMs: Date.now() - callStarted,
        errorCode: classifyBundleErrorCode(err, signal),
        calls: primaryCalls,
        safeUserPrompt,
      });
      throw err;
    }
    redactor.flush();

    const collectedPrimaryCalls = collectProviderAttempts({
      captured: primaryCalls,
      resultAttempts: result.attempts,
      fallback: {
        role: "primary",
        model: result.responseModel ?? result.modelLabel ?? requestedModel,
        status: "ok",
        latencyMs: result.durationMs,
        usage: result.providerUsage,
      },
    });

    onEvent({ type: "TEXT_MESSAGE_END", messageId });
    const safeText = redactBridgeSecrets(result.text, secrets);
    st.rawHistory.push(
      { role: "user", content: safeUserPrompt },
      { role: "assistant", content: safeText },
    );

    onEvent({
      type: "STATE_DELTA",
      delta: [
        { op: "replace", path: "/modelCalled", value: true },
        { op: "replace", path: "/modelLabel", value: result.modelLabel },
        { op: "replace", path: "/durationMs", value: result.durationMs },
        { op: "replace", path: "/providerUsage", value: result.providerUsage },
      ],
    });
    onEvent({
      type: "CUSTOM",
      name: COMPARE_TELEMETRY_EVENT_NAME,
      value: {
        lane: "raw",
        requestedModel,
        effectiveModel: requestedModel,
        responseModel: result.responseModel ?? result.modelLabel,
        effortRequested: result.effortRequested ?? null,
        effortApplied: result.effortApplied ?? false,
        judgeSkipReason: "raw_lane",
        judgeLatencyMs: null,
        llmUsed: false,
        certainty: null,
      },
    });
    await this.recordBundleTurn({
      input,
      lane: "raw",
      turnIndex: st.rawTurnCount - 1,
      provider,
      requestedModel,
      effectiveModel: requestedModel,
      responseModel: result.responseModel ?? result.modelLabel,
      effortRequested: result.effortRequested ?? null,
      effortApplied: result.effortApplied ?? false,
      action: "passthrough",
      phase: "direct",
      contextBoundary: "same_thread",
      judgeSkipReason: "raw_lane",
      judgeLatencyMs: null,
      llmUsed: false,
      certainty: null,
      durationMs: result.durationMs,
      errorCode: null,
      calls: collectedPrimaryCalls,
      safeUserPrompt,
      safeReplyText: safeText,
    });
  }

  private async executePaceHelmLane(params: {
    st: ThreadDualState;
    input: AgUiRunInput;
    userPrompt: string;
    messageId: string;
    provider: CompareProviderAdapter;
    signal: AbortSignal;
    onEvent: (event: AgUiEvent) => void;
    secrets: readonly string[];
  }): Promise<void> {
    const { st, input, userPrompt, messageId, provider, signal, onEvent, secrets } = params;
    st.latestSpawnBrief = null;
    st.pacehelmTurnCount += 1;

    const requestedModel = input.forwardedProps?.model;
    const effectiveRequest = requestedModel ?? provider.descriptor.defaultModel;
    const isCleanTurnBeforeJudge = st.pacehelmTurnCount === 1;
    const telemetry: JudgeTelemetryMeta = {
      judgeSkipReason: null,
      judgeLatencyMs: null,
      llmUsed: false,
      certainty: null,
    };
    const judgeCalls: BundleCallRecord[] = [];
    this.activeRunContexts.set(input.threadId, {
      provider,
      requestedModel,
      userPrompt,
      signal,
      secrets,
      telemetry,
      judgeCalls,
    });
    let outcome;
    try {
      outcome = await this.engine.beforeUserTurn({
        botId: COMPARE_BOT_ID,
        threadId: input.threadId,
        text: userPrompt,
      });
    } finally {
      this.activeRunContexts.delete(input.threadId);
    }
    const snap = this.store.getThread(input.threadId);
    const freshStarted = Boolean(outcome.autoFreshDividerId);
    const action = outcome.decision?.action ?? "passthrough";
    const contextBoundary = mapContextBoundary(action, freshStarted);
    const canUndoFresh = Boolean(snap.autoFresh && !snap.autoFresh.undone);
    const tier = extractTierFromPolicy(outcome.policy);
    const effort = extractEffortFromPolicy(outcome.policy);
    const isCleanBoundary =
      isCleanTurnBeforeJudge || freshStarted || contextBoundary === "isolated_workspace";
    const rawBoundaryModel =
      outcome.policy?.modelOverride?.model ?? outcome.policy?.autoRoute?.targetModel;
    const boundaryModel =
      rawBoundaryModel && rawBoundaryModel.trim().length > 0 ? rawBoundaryModel : undefined;
    const effectiveModel = resolvePaceHelmEffectiveModel({
      st,
      planReadOnly: outcome.planReadOnly,
      contextBoundary,
      freshStarted,
      isCleanBoundary,
      hasExplicitModelOverride: Boolean(outcome.policy?.modelOverride?.model?.trim()),
      boundaryModel,
      requestedModel,
      defaultModel: provider.descriptor.defaultModel,
      effectiveRequest,
    });

    const initialState = buildInitialLaneState({
      lane: "pacehelm",
      turnCount: st.pacehelmTurnCount,
      phase: snap.phase,
      action,
      readOnly: outcome.planReadOnly,
      freshStarted,
      canUndoFresh,
      tier,
      effort,
      contextBoundary,
      summaryNote: describePaceHelmSummary(
        snap.phase,
        action,
        outcome.planReadOnly,
        freshStarted,
        contextBoundary,
        tier,
        effort,
      ),
    });
    onEvent({ type: "STATE_SNAPSHOT", snapshot: { ...initialState } });
    onEvent({ type: "TEXT_MESSAGE_START", messageId, role: "assistant" });

    const effectiveUserContent =
      outcome.kind === "handled_by_worker" && st.latestSpawnBrief
        ? st.latestSpawnBrief
        : userPrompt;
    const promptMessages: AgUiMessage[] =
      contextBoundary === "isolated_workspace"
        ? [{ role: "user", content: effectiveUserContent }]
        : [...st.pacehelmHistory, { role: "user", content: effectiveUserContent }];

    const completionThreadId =
      outcome.kind === "handled_by_worker" && outcome.workerThreadId
        ? outcome.workerThreadId
        : input.threadId;
    const redactor = createStreamingSecretRedactor(secrets, (delta) => {
      onEvent({ type: "TEXT_MESSAGE_CONTENT", messageId, delta });
    });

    const safeUserPrompt = redactBridgeSecrets(userPrompt, secrets);
    const effectiveTimeoutMs = this.resolvePaceHelmTimeoutMs(outcome.decision?.taskDifficulty);
    const primaryCalls: BundleCallRecord[] = [];
    const callStarted = Date.now();
    let result;
    try {
      result = await provider.runTurn({
        threadId: input.threadId,
        runId: input.runId,
        messages: promptMessages,
        systemInstruction: outcome.volatileInstruction,
        model: effectiveModel,
        effort,
        signal,
        timeoutMs: effectiveTimeoutMs,
        onDelta: (delta) => {
          redactor.push(delta);
        },
        onCallAttempt: (attempt) => {
          primaryCalls.push(toBundleCallRecord(attempt));
        },
      });
    } catch (err) {
      redactor.flush();
      await this.handlePaceHelmTurnFailure({
        err,
        st,
        input,
        provider,
        completionThreadId,
        effectiveRequest,
        resolvedModel: effectiveModel ?? effectiveRequest,
        effort: effort ?? null,
        action,
        phase: snap.phase,
        contextBoundary,
        telemetry,
        judgeCalls,
        primaryCalls,
        safeUserPrompt,
        callStarted,
        signal,
      });
      throw err;
    }
    redactor.flush();

    const collectedPrimaryCalls = collectProviderAttempts({
      captured: primaryCalls,
      resultAttempts: result.attempts,
      fallback: {
        role: "primary",
        model: result.responseModel ?? result.modelLabel ?? effectiveModel ?? effectiveRequest,
        status: "ok",
        latencyMs: result.durationMs,
        usage: result.providerUsage,
      },
    });

    onEvent({ type: "TEXT_MESSAGE_END", messageId });
    const safeText = redactBridgeSecrets(result.text, secrets);
    st.pacehelmHistory.push(
      { role: "user", content: safeUserPrompt },
      { role: "assistant", content: safeText },
    );

    await this.engine.afterTurn({
      botId: COMPARE_BOT_ID,
      threadId: completionThreadId,
      ok: true,
      stopped: false,
      replyText: safeText,
    });
    const postSnap = this.store.getThread(input.threadId);
    this.emitPaceHelmPostTurnEvents({
      onEvent,
      postSnap,
      result,
      effectiveRequest,
      resolvedModel: effectiveModel ?? effectiveRequest,
      effort: effort ?? null,
      telemetry,
    });
    await this.recordBundleTurn({
      input,
      lane: "pacehelm",
      turnIndex: st.pacehelmTurnCount - 1,
      provider,
      requestedModel: effectiveRequest,
      effectiveModel: effectiveModel ?? effectiveRequest,
      responseModel: result.responseModel ?? result.modelLabel,
      effortRequested: result.effortRequested ?? effort ?? null,
      effortApplied: result.effortApplied ?? false,
      action,
      phase: postSnap.phase,
      contextBoundary,
      judgeSkipReason: resolvePaceHelmJudgeSkipReason(telemetry),
      judgeLatencyMs: telemetry.judgeLatencyMs,
      llmUsed: telemetry.llmUsed,
      certainty: telemetry.certainty,
      durationMs: result.durationMs,
      errorCode: null,
      calls: [...judgeCalls, ...collectedPrimaryCalls],
      safeUserPrompt,
      safeReplyText: safeText,
    });
  }

  private resolvePaceHelmTimeoutMs(taskDifficulty: string | undefined): number {
    if (taskDifficulty === "deep_reasoning" && this.providerTimeoutMs >= 10_000) {
      return Math.max(this.providerTimeoutMs, 150_000);
    }
    return this.providerTimeoutMs;
  }

  private emitPaceHelmPostTurnEvents(params: {
    onEvent: (event: AgUiEvent) => void;
    postSnap: ReturnType<SessionLifecycleStore["getThread"]>;
    result: Awaited<ReturnType<CompareProviderAdapter["runTurn"]>>;
    effectiveRequest: string;
    resolvedModel: string;
    effort: string | null;
    telemetry: JudgeTelemetryMeta;
  }): void {
    const { onEvent, postSnap, result, effectiveRequest, resolvedModel, effort, telemetry } = params;
    onEvent({
      type: "STATE_DELTA",
      delta: [
        { op: "replace", path: "/modelCalled", value: true },
        { op: "replace", path: "/phase", value: postSnap.phase },
        { op: "replace", path: "/canUndoFresh", value: Boolean(postSnap.autoFresh && !postSnap.autoFresh.undone) },
        { op: "replace", path: "/modelLabel", value: result.modelLabel },
        { op: "replace", path: "/durationMs", value: result.durationMs },
        { op: "replace", path: "/providerUsage", value: result.providerUsage },
      ],
    });
    onEvent({
      type: "CUSTOM",
      name: COMPARE_TELEMETRY_EVENT_NAME,
      value: {
        lane: "pacehelm",
        requestedModel: effectiveRequest,
        effectiveModel: resolvedModel,
        responseModel: result.responseModel ?? result.modelLabel,
        effortRequested: result.effortRequested ?? effort,
        effortApplied: result.effortApplied ?? false,
        judgeSkipReason: resolvePaceHelmJudgeSkipReason(telemetry),
        judgeLatencyMs: telemetry.judgeLatencyMs,
        llmUsed: telemetry.llmUsed,
        certainty: telemetry.certainty,
      },
    });
  }

  private async handlePaceHelmTurnFailure(params: {
    err: unknown;
    st: ThreadDualState;
    input: AgUiRunInput;
    provider: CompareProviderAdapter;
    completionThreadId: string;
    effectiveRequest: string;
    resolvedModel: string;
    effort: string | null;
    action: string;
    phase: string;
    contextBoundary: CompareContextBoundary;
    telemetry: JudgeTelemetryMeta;
    judgeCalls: BundleCallRecord[];
    primaryCalls: BundleCallRecord[];
    safeUserPrompt: string;
    callStarted: number;
    signal: AbortSignal;
  }): Promise<void> {
    const errCode = classifyBundleErrorCode(params.err, params.signal);
    if (params.primaryCalls.length === 0) {
      params.primaryCalls.push(
        buildFallbackCallRecord({
          role: "primary",
          model: params.resolvedModel,
          status: errorCodeToCallStatus(errCode),
          latencyMs: Date.now() - params.callStarted,
          usage: null,
        }),
      );
    }
    params.st.pacehelmHistory.push(
      { role: "user", content: params.safeUserPrompt },
      { role: "assistant", content: params.signal.aborted ? "[no response: timeout]" : "[no response: error]" },
    );
    await this.engine
      .afterTurn({
        botId: COMPARE_BOT_ID,
        threadId: params.completionThreadId,
        ok: false,
        stopped: params.signal.aborted,
        replyText: "",
      })
      .catch(() => {});
    await this.recordBundleTurn({
      input: params.input,
      lane: "pacehelm",
      turnIndex: params.st.pacehelmTurnCount - 1,
      provider: params.provider,
      requestedModel: params.effectiveRequest,
      effectiveModel: params.resolvedModel,
      responseModel: null,
      effortRequested: params.effort,
      effortApplied: false,
      action: params.action,
      phase: params.phase,
      contextBoundary: params.contextBoundary,
      judgeSkipReason: resolvePaceHelmJudgeSkipReason(params.telemetry),
      judgeLatencyMs: params.telemetry.judgeLatencyMs,
      llmUsed: params.telemetry.llmUsed,
      certainty: params.telemetry.certainty,
      durationMs: Date.now() - params.callStarted,
      errorCode: errCode,
      calls: [...params.judgeCalls, ...params.primaryCalls],
      safeUserPrompt: params.safeUserPrompt,
    });
  }

  private async recordBundleTurn(params: {
    input: AgUiRunInput;
    lane: CompareLane;
    turnIndex: number;
    provider: CompareProviderAdapter;
    requestedModel: string;
    effectiveModel: string;
    responseModel: string | null;
    effortRequested: string | null;
    effortApplied: boolean;
    action: string;
    phase: string;
    contextBoundary: CompareContextBoundary;
    judgeSkipReason: string | null;
    judgeLatencyMs: number | null;
    llmUsed: boolean;
    certainty: CompareJudgeCertainty | null;
    durationMs: number | null;
    errorCode: BundleErrorCode | null;
    calls: BundleCallRecord[];
    safeUserPrompt: string;
    safeReplyText?: string;
  }): Promise<void> {
    if (!this.onTurnRecorded) return;
    const record: BundleTurnRecord = {
      schemaVersion: COMPARE_BUNDLE_SCHEMA_VERSION,
      threadId: params.input.threadId,
      runId: params.input.runId,
      ...(params.input.forwardedProps?.pairId ? { pairId: params.input.forwardedProps.pairId } : {}),
      ...(params.input.forwardedProps?.taskId ? { taskId: params.input.forwardedProps.taskId } : {}),
      ...(params.input.forwardedProps?.trialId ? { trialId: params.input.forwardedProps.trialId } : {}),
      turnIndex: params.turnIndex,
      lane: params.lane,
      providerId: params.provider.descriptor.id,
      transport: params.provider.descriptor.transport ?? null,
      timestamp: new Date().toISOString(),
      requestedModel: params.requestedModel,
      effectiveModel: params.effectiveModel,
      responseModel: params.responseModel,
      effortRequested: params.effortRequested,
      effortApplied: params.effortApplied,
      action: params.action,
      phase: params.phase,
      contextBoundary: params.contextBoundary,
      judgeSkipReason: params.judgeSkipReason,
      judgeLatencyMs: params.judgeLatencyMs,
      llmUsed: params.llmUsed,
      certainty: params.certainty,
      durationMs: params.durationMs,
      errorCode: params.errorCode,
      calls: params.calls,
      ...(this.includeBundleText
        ? {
            userTextRedacted: params.safeUserPrompt.slice(0, MAX_BUNDLE_TEXT_LEN),
            ...(params.safeReplyText !== undefined
              ? { replyTextRedacted: params.safeReplyText.slice(0, MAX_BUNDLE_TEXT_LEN) }
              : {}),
          }
        : {}),
    };
    await this.onTurnRecorded(record);
  }

  async undoAutoFresh(threadId: string): Promise<{ ok: boolean; canUndoFresh: boolean }> {
    const res = await this.engine.undoAutoFresh(COMPARE_BOT_ID, threadId);
    return {
      ok: res.ok,
      canUndoFresh: Boolean(res.snapshot.autoFresh && !res.snapshot.autoFresh.undone),
    };
  }

  resetThread(threadId: string): void {
    this.threads.delete(threadId);
    this.activeRunContexts.delete(threadId);
    this.store.patchThread(threadId, {
      phase: "direct",
      clarifyingRounds: 0,
      turnsSinceFreshOrCompact: 0,
      autoFresh: null,
      isolatedTask: null,
      planAnchor: null,
      abandonedTriggerTexts: [],
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.activeRunContexts.clear();
    this.store.flushSync();
    fs.rmSync(this.dataDir, { recursive: true, force: true });
    fs.rmSync(this.emptyWorkspaceDir, { recursive: true, force: true });
  }
}
