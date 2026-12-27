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
import type { CompareProviderAdapter } from "./providers.ts";
import {
  createStreamingSecretRedactor,
  redactBridgeSecrets,
} from "./security.ts";

const COMPARE_BOT_ID = "compare-bot";

interface ThreadDualState {
  rawHistory: AgUiMessage[];
  pacehelmHistory: AgUiMessage[];
  priorBeforeFresh: AgUiMessage[] | null;
  rawTurnCount: number;
  pacehelmTurnCount: number;
  latestSpawnBrief: string | null;
}

export interface DualCompareRunnerOptions {
  providerTimeoutMs?: number;
  localDecide?: (input: {
    kind: "pre" | "post";
    state: Record<string, unknown>;
    phase: "direct" | "clarifying" | "executing_isolated" | "verifying" | "awaiting_fix" | "awaiting_acceptance";
    signal: AbortSignal;
  }) => Promise<LocalDeciderAnswer | null>;
}

function emptyThreadState(): ThreadDualState {
  return {
    rawHistory: [],
    pacehelmHistory: [],
    priorBeforeFresh: null,
    rawTurnCount: 0,
    pacehelmTurnCount: 0,
    latestSpawnBrief: null,
  };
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
  planReadOnly: boolean,
  freshStarted: boolean,
  contextBoundary: CompareContextBoundary,
): string {
  if (planReadOnly) {
    return "Read-only planning gate active before making edits.";
  }
  if (freshStarted) {
    return "Topic shift detected: started a fresh context boundary.";
  }
  if (contextBoundary === "isolated_workspace") {
    return "Isolated execution brief prepared on a clean boundary.";
  }
  return "Continued on the active thread boundary.";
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
  return policy?.modelOverride?.tier ?? null;
}

function extractEffortFromPolicy(policy: TurnExecutionPolicy | undefined): string | null {
  return policy?.effortOverride ?? null;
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
  private readonly store: SessionLifecycleStore;
  private readonly judge: SessionLifecycleJudgeClient;
  private readonly engine: SessionLifecycleEngine;
  private readonly threads = new Map<string, ThreadDualState>();
  private readonly providerTimeoutMs: number;
  private freshSeq = 0;
  private workerSeq = 0;
  private disposed = false;

  constructor(options: DualCompareRunnerOptions = {}) {
    this.providerTimeoutMs = options.providerTimeoutMs ?? 60_000;
    this.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pacehelm-compare-state-"));
    fs.chmodSync(this.dataDir, 0o700);

    this.store = new SessionLifecycleStore(this.dataDir, { flushDebounceMs: 250 });
    this.store.setBotEnabled(COMPARE_BOT_ID, true);

    this.judge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => null,
      gatewayToken: () => null,
      ...(options.localDecide ? { localDecide: options.localDecide } : {}),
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
      hasWorkspaceDiff: () => false,
      startFresh: (_botId, threadId) => {
        const st = this.getOrCreateThread(threadId);
        st.priorBeforeFresh = [...st.pacehelmHistory];
        st.pacehelmHistory = [];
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

    const result = await provider.runTurn({
      threadId: input.threadId,
      runId: input.runId,
      messages: promptMessages,
      model: input.forwardedProps?.model,
      signal,
      timeoutMs: this.providerTimeoutMs,
      onDelta: (delta) => {
        redactor.push(delta);
      },
    });
    redactor.flush();

    onEvent({ type: "TEXT_MESSAGE_END", messageId });
    const safeUserPrompt = redactBridgeSecrets(userPrompt, secrets);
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

    const outcome = await this.engine.beforeUserTurn({
      botId: COMPARE_BOT_ID,
      threadId: input.threadId,
      text: userPrompt,
    });
    const snap = this.store.getThread(input.threadId);
    const freshStarted = Boolean(outcome.autoFreshDividerId);
    const action = outcome.decision?.action ?? "passthrough";
    const contextBoundary = mapContextBoundary(action, freshStarted);
    const canUndoFresh = Boolean(snap.autoFresh && !snap.autoFresh.undone);

    const initialState = buildInitialLaneState({
      lane: "pacehelm",
      turnCount: st.pacehelmTurnCount,
      phase: snap.phase,
      action,
      readOnly: outcome.planReadOnly,
      freshStarted,
      canUndoFresh,
      tier: extractTierFromPolicy(outcome.policy),
      effort: extractEffortFromPolicy(outcome.policy),
      contextBoundary,
      summaryNote: describePaceHelmSummary(outcome.planReadOnly, freshStarted, contextBoundary),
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

    let result;
    try {
      result = await provider.runTurn({
        threadId: input.threadId,
        runId: input.runId,
        messages: promptMessages,
        systemInstruction: outcome.volatileInstruction,
        model: input.forwardedProps?.model,
        effort: extractEffortFromPolicy(outcome.policy),
        signal,
        timeoutMs: this.providerTimeoutMs,
        onDelta: (delta) => {
          redactor.push(delta);
        },
      });
    } catch (err) {
      redactor.flush();
      await this.engine
        .afterTurn({
          botId: COMPARE_BOT_ID,
          threadId: completionThreadId,
          ok: false,
          stopped: signal.aborted,
          replyText: "",
        })
        .catch(() => {});
      throw err;
    }
    redactor.flush();

    onEvent({ type: "TEXT_MESSAGE_END", messageId });
    const safeUserPrompt = redactBridgeSecrets(userPrompt, secrets);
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
    this.store.flushSync();
    fs.rmSync(this.dataDir, { recursive: true, force: true });
  }
}
