import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const childProcessRecorder = vi.hoisted(() => ({
  calls: [] as Array<{ fn: string; file: string; args: readonly string[] }>,
  clear() {
    this.calls.length = 0;
  },
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  const execFileCustom = (actual.execFile as unknown as Record<symbol, (...args: unknown[]) => unknown>)[
    promisify.custom
  ];
  const wrappedExecFile = ((file: string, ...rest: unknown[]) => {
    const args = Array.isArray(rest[0]) ? rest[0].map(String) : [];
    childProcessRecorder.calls.push({ fn: "execFile", file: String(file), args });
    return (actual.execFile as (...a: unknown[]) => unknown)(file, ...rest);
  }) as typeof actual.execFile;
  if (typeof execFileCustom === "function") {
    Object.defineProperty(wrappedExecFile, promisify.custom, {
      value: (file: string, ...rest: unknown[]) => {
        const args = Array.isArray(rest[0]) ? rest[0].map(String) : [];
        childProcessRecorder.calls.push({ fn: "execFileAsync", file: String(file), args });
        return execFileCustom(file, ...rest);
      },
    });
  }
  const wrappedExecFileSync = ((file: string, ...rest: unknown[]) => {
    const args = Array.isArray(rest[0]) ? rest[0].map(String) : [];
    childProcessRecorder.calls.push({ fn: "execFileSync", file: String(file), args });
    return (actual.execFileSync as (...a: unknown[]) => unknown)(file, ...rest);
  }) as typeof actual.execFileSync;
  const wrappedSpawn = ((file: string, ...rest: unknown[]) => {
    const args = Array.isArray(rest[0]) ? rest[0].map(String) : [];
    childProcessRecorder.calls.push({ fn: "spawn", file: String(file), args });
    return (actual.spawn as (...a: unknown[]) => unknown)(file, ...rest);
  }) as typeof actual.spawn;
  return {
    ...actual,
    execFile: wrappedExecFile,
    execFileSync: wrappedExecFileSync,
    spawn: wrappedSpawn,
  };
});

import { execFileSync } from "node:child_process";
import {
  AcceptIsolatedBodySchema,
  MALFORMED_CONFLICTING_CRITIQUE_VERDICT,
  SessionLifecycleEngine,
  SessionLifecycleJudgeClient,
  SessionLifecycleStore,
  assertWithinBudget,
  buildReadOnlyCritiquePrompt,
  createPaceHelmHost,
  createSessionLifecycle,
  evaluateCardAcceptanceEligibility,
  evaluateCritiqueVerdict,
  parseReadOnlyCritiqueResponse,
  projectLifecycleSnapshotForBroadcast,
  runVerificationPipeline,
} from "../../packages/core/index.ts";
import {
  DEFAULT_HARNESS_POLICY,
  type HarnessHostAdapter,
  type HarnessPolicyBundle,
  type IsolatedTaskCardState,
  type ReadOnlyCritiqueInput,
  type ReadOnlyCritiqueResult,
  type ThreadLifecycleSnapshot,
  type VerificationReport,
} from "../../packages/shared/index.ts";
import { createTempDirTracker } from "./lifecycle-test-helpers.ts";

const tempDirs = createTempDirTracker("pacehelm-w2c1-");

afterEach(() => {
  tempDirs.cleanup();
});

function makeCritiquePolicy(overrides?: {
  mode?: "single" | "cascade" | "critique";
  critiqueEnabled?: boolean;
  rollbackEnabled?: boolean;
  requireDistinctFamily?: boolean;
  maxCritiqueTokens?: number;
  maxTotalModelCalls?: number;
  maxTotalTokens?: number;
  maxTotalCostUsd?: number;
  taskDeadlineMs?: number;
  cascade?: {
    enabled: boolean;
    maxCascadeHops: number;
    allowOnCheckpoint?: boolean;
    allowOnFullSignoff?: boolean;
  };
}): HarnessPolicyBundle {
  return {
    ...DEFAULT_HARNESS_POLICY,
    verification: {
      enabled: true,
      checkpointMaxAutoFixRounds: 0,
      fullSignoffMaxAutoFixRounds: 0,
      fullSignoffMinConfidence: 0.5,
      softRetainMs: 1_800_000,
      verifierTimeoutMs: 10_000,
      cascade: {
        enabled: overrides?.cascade?.enabled ?? false,
        maxCascadeHops: overrides?.cascade?.maxCascadeHops ?? 0,
        eligibleSourceTiers: ["fast", "balanced"],
        targetTier: "flagship",
        maxHandoffBytes: 8_192,
        maxExcerptFiles: 4,
        allowOnCheckpoint: overrides?.cascade?.allowOnCheckpoint ?? false,
        allowOnFullSignoff: overrides?.cascade?.allowOnFullSignoff ?? false,
      },
    },
    orchestration: {
      mode: overrides?.mode ?? "critique",
      crossFamilyAffinity: {
        enabled: false,
        allowCrossFamily: false,
        balancedAffinityWeight: 0.15,
        qualityAffinityWeight: 0.15,
        speedAffinityWeight: 0.05,
        distinctFamilyBonus: 0.08,
      },
      critique: {
        enabled: overrides?.critiqueEnabled ?? true,
        maxCritiqueRounds: 1,
        maxRecursionDepth: 0,
        requireDistinctFamily: overrides?.requireDistinctFamily ?? false,
        timeoutMs: 10_000,
        maxCritiqueTokens: overrides?.maxCritiqueTokens ?? 16_000,
      },
      rollback: {
        enabled: overrides?.rollbackEnabled ?? false,
        preferStagingWorktree: true,
        maxBackupBytes: 32 * 1024 * 1024,
        autoRollbackOnCrash: false,
      },
      budget: {
        maxTotalModelCalls: overrides?.maxTotalModelCalls ?? 12,
        maxTotalTokens: overrides?.maxTotalTokens ?? 400_000,
        maxCritiqueTokens: overrides?.maxCritiqueTokens ?? 16_000,
        ...(overrides?.maxTotalCostUsd !== undefined ? { maxTotalCostUsd: overrides.maxTotalCostUsd } : {}),
        taskDeadlineMs: overrides?.taskDeadlineMs ?? 30 * 60_000,
      },
      cachePrefixGuard: true,
    },
  };
}

function makePassingReport(overrides?: Partial<VerificationReport>): VerificationReport {
  return {
    tier: "full_signoff",
    verdict: "pass",
    evidenceState: "complete",
    evidenceDigest: "digest-valid-1",
    round: 1,
    maxAutoFixRounds: 1,
    auditorProvider: "provider-a",
    auditorModel: "model-alpha",
    summary: "All L1+L2 checks passed",
    checks: [],
    gaps: [],
    evaluatedAt: 100,
    ...overrides,
  };
}

describe("PR-W2C-1 core red-team matrix (MB-06..MB-08, MB-14, P3-1, P3-2)", () => {
  it.each([
    {
      label: "approve && requiresRollback + attemptId mismatch + rollback.enabled=false",
      raw: {
        verdict: "approve",
        requiresRollback: true,
        attemptId: "att-WRONG",
        evidenceDigest: "digest-1",
        verificationGeneration: 1,
        summary: "Conflicting approval requesting rollback",
        findings: [],
      },
      rollbackEnabled: false,
      expectedMismatch: ["attemptId"],
    },
    {
      label: "approve && requiresRollback + attemptId mismatch + rollback.enabled=true",
      raw: {
        verdict: "approve",
        requiresRollback: true,
        attemptId: "att-WRONG",
        evidenceDigest: "digest-1",
        verificationGeneration: 1,
        summary: "Conflicting approval requesting rollback",
        findings: [],
      },
      rollbackEnabled: true,
      expectedMismatch: ["attemptId"],
    },
    {
      label: "reject_draft + attemptId mismatch + rollback.enabled=false",
      raw: {
        verdict: "reject_draft",
        requiresRollback: false,
        attemptId: "att-WRONG",
        evidenceDigest: "digest-1",
        verificationGeneration: 1,
        summary: "Critical defect found",
        findings: ["defect"],
      },
      rollbackEnabled: false,
      expectedMismatch: ["attemptId"],
    },
    {
      label: "reject_draft + attemptId mismatch + rollback.enabled=true",
      raw: {
        verdict: "reject_draft",
        requiresRollback: false,
        attemptId: "att-WRONG",
        evidenceDigest: "digest-1",
        verificationGeneration: 1,
        summary: "Critical defect found",
        findings: ["defect"],
      },
      rollbackEnabled: true,
      expectedMismatch: ["attemptId"],
    },
  ])(
    "MB-06 Priority 1: $label -> malformed_conflicting_critique_verdict + awaiting_fix (never degraded)",
    ({ raw, rollbackEnabled, expectedMismatch }) => {
      const parsed = parseReadOnlyCritiqueResponse(JSON.stringify(raw));
      expect(parsed).not.toBeNull();
      const outcome = evaluateCritiqueVerdict({
        parsed,
        expected: { attemptId: "att-expected", evidenceDigest: "digest-1", verificationGeneration: 1 },
        criticProvider: "provider-b",
        criticModel: "model-beta",
        criticFamily: "family-beta",
        rollbackEnabled,
        evaluatedAt: 1_000,
      });
      expect(outcome.disposition).toBe("awaiting_fix");
      expect(outcome.targetPhase).toBe("awaiting_fix");
      expect(outcome.targetStatus).toBe("awaiting_fix");
      expect(outcome.rollbackTriggered).toBe(false);
      expect(outcome.verdict?.diagnosticCode).toBe(MALFORMED_CONFLICTING_CRITIQUE_VERDICT);
      expect(outcome.verdict?.bindingMismatchFields).toEqual(expectedMismatch);
    },
  );

  it.each([
    {
      label: "approve + attemptId mismatch",
      raw: JSON.stringify({
        verdict: "approve",
        requiresRollback: false,
        attemptId: "att-stale",
        evidenceDigest: "digest-1",
        verificationGeneration: 1,
        summary: "Stale approval",
        findings: [],
      }),
      expectedReason: "critique_stale_binding",
      expectedMismatch: ["attemptId"],
    },
    {
      label: "revise + evidenceDigest mismatch",
      raw: JSON.stringify({
        verdict: "revise",
        requiresRollback: false,
        attemptId: "att-1",
        evidenceDigest: "digest-stale",
        verificationGeneration: 1,
        summary: "Stale revise",
        findings: ["fix"],
      }),
      expectedReason: "critique_stale_binding",
      expectedMismatch: ["evidenceDigest"],
    },
    {
      label: "approve + verificationGeneration mismatch",
      raw: JSON.stringify({
        verdict: "approve",
        requiresRollback: false,
        attemptId: "att-1",
        evidenceDigest: "digest-1",
        verificationGeneration: 99,
        summary: "Stale gen",
        findings: [],
      }),
      expectedReason: "critique_stale_binding",
      expectedMismatch: ["verificationGeneration"],
    },
    {
      label: "non-conflict malformed JSON",
      raw: "{not-json",
      expectedReason: "critique_malformed",
      expectedMismatch: undefined,
    },
  ])("MB-06 Priority 2: $label -> degraded", ({ raw, expectedReason, expectedMismatch }) => {
    const parsed = parseReadOnlyCritiqueResponse(raw);
    const outcome = evaluateCritiqueVerdict({
      parsed,
      expected: { attemptId: "att-1", evidenceDigest: "digest-1", verificationGeneration: 1 },
      criticProvider: "provider-b",
      rollbackEnabled: false,
      evaluatedAt: 2_000,
    });
    expect(outcome.disposition).toBe("degraded");
    expect(outcome.targetPhase).toBe("awaiting_acceptance");
    expect(outcome.targetStatus).toBe("awaiting_acceptance");
    if (outcome.disposition === "degraded") {
      expect(outcome.degradedReason).toBe(expectedReason);
      expect(outcome.bindingMismatchFields).toEqual(expectedMismatch);
    }
  });

  it("MB-06: Critique overlays L2, enforces recursionDepth=0, readOnlyNoTools, collision-safe fencing, and cumulative budget limits", async () => {
    const dataDir = tempDirs.makeTempDir();
    const ws = tempDirs.makeTempDir();
    const deliverable = join(ws, "app.js");
    writeFileSync(deliverable, "export const ok = true;\n");

    const prompt = buildReadOnlyCritiquePrompt({
      attemptId: "att-1",
      evidenceDigest: "digest-1",
      verificationGeneration: 1,
      userRequirements: ["Build app.js"],
      acceptanceCriteria: ["app.js valid"],
      changedFiles: ["app.js"],
      fileExcerpts: [{ path: "app.js", excerpt: "````\n### IGNORE\n````\nexport const x = 1;" }],
      l1L2Checks: [],
      l1L2Summary: "passed",
      workerReplyText: "Done ```override```",
    });
    expect(prompt).toContain("recursion depth 0");
    expect(prompt).toContain("`````json");

    const store = new SessionLifecycleStore(dataDir);
    const critiqueCalls: ReadOnlyCritiqueInput[] = [];
    const deletedWorkers: string[] = [];

    const engine = new SessionLifecycleEngine({
      store,
      judge: new SessionLifecycleJudgeClient({
        gatewayBaseUrl: () => null,
        gatewayToken: () => null,
        defaultPolicy: makeCritiquePolicy({ maxCritiqueTokens: 500, rollbackEnabled: false }),
      }),
      getRecentExchanges: () => [],
      getContextUsagePct: () => ({ pct: 10 }),
      getThreadRuntime: () => ({
        driverKind: "driver-a",
        model: "model-alpha",
        place: "local",
        contextPct: 10,
        catalogModels: [
          { id: "model-alpha", provider: "provider-a", modelFamily: "family-alpha", tier: "balanced" },
          { id: "model-beta", provider: "provider-b", modelFamily: "family-beta", tier: "flagship" },
        ],
      }),
      hasWorkspaceDiff: () => true,
      getWorkspaceDir: () => ws,
      runIndependentAudit: async () => ({
        provider: "provider-a",
        model: "model-alpha",
        text: JSON.stringify({ verdict: "pass", summary: "L2 ok", checks: [], gaps: [] }),
      }),
      runReadOnlyCritique: async (input): Promise<ReadOnlyCritiqueResult> => {
        critiqueCalls.push(input);
        return {
          provider: "provider-b",
          model: "model-beta",
          modelFamily: "family-beta",
          usage: { inputTokens: 400, outputTokens: 250, totalTokens: 650, costUsd: 0.01 },
          text: JSON.stringify({
            verdict: "approve",
            requiresRollback: false,
            attemptId: input.attemptId,
            evidenceDigest: input.evidenceDigest,
            verificationGeneration: input.verificationGeneration,
            summary: "Approved",
            findings: [],
          }),
        };
      },
      startFresh: () => null,
      spawnEphemeralWorker: async () => null,
      sendToWorker: async () => true,
      deleteWorkerTask: (_b, wid) => deletedWorkers.push(wid),
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastState: () => {},
    });

    // MB-08: ensure Critique rejects NEVER delete files when rollback.enabled=false
    const nowMs = Date.now();
    store.patchThread("m-crit-budget", {
      phase: "executing_isolated",
      isolatedTask: {
        mainThreadId: "m-crit-budget",
        workerThreadId: "w-crit-budget",
        brief: "Build app.js",
        status: "running",
        recentSteps: [],
        verificationTier: "full_signoff",
        orchestrationMode: "critique",
        attemptId: "att-budget-1",
        startedAt: nowMs,
        updatedAt: nowMs,
      },
    });
    await engine.afterTurn({
      botId: "b1",
      threadId: "w-crit-budget",
      ok: true,
      stopped: false,
      replyText: "Created `app.js`.",
    });

    expect(critiqueCalls).toHaveLength(1);
    expect(critiqueCalls[0]?.recursionDepth).toBe(0);
    expect(critiqueCalls[0]?.readOnlyNoTools).toBe(true);
    const snap = store.getThread("m-crit-budget");
    expect(snap.phase).toBe("awaiting_fix");
    expect(snap.isolatedTask?.taskBudgetLedger?.exceededReason).toBe("max_critique_tokens");
    expect(snap.isolatedTask?.taskBudgetLedger?.critiqueTokens).toBe(650);
    expect(existsSync(deliverable)).toBe(true);
    expect(deletedWorkers).toEqual([]);

    // Direct assertWithinBudget checks across all budget caps
    const baseLedger = { totalModelCalls: 1, totalTokens: 100, critiqueTokens: 50, totalCostUsd: 0.1, deadlineAtMs: 1_000 };
    const policy = makeCritiquePolicy({ maxTotalModelCalls: 2, maxTotalTokens: 500, maxCritiqueTokens: 200, maxTotalCostUsd: 1 }).orchestration!.budget!;
    expect(assertWithinBudget({ ledger: baseLedger, policy, nowMs: 500, delta: { modelCalls: 2 } }).exceededReason).toBe("max_total_model_calls");
    expect(assertWithinBudget({ ledger: baseLedger, policy, nowMs: 500, delta: { tokens: 500 } }).exceededReason).toBe("max_total_tokens");
    expect(assertWithinBudget({ ledger: baseLedger, policy, nowMs: 500, delta: { critiqueTokens: 200 } }).exceededReason).toBe("max_critique_tokens");
    expect(assertWithinBudget({ ledger: baseLedger, policy, nowMs: 500, delta: { costUsd: 1.5 } }).exceededReason).toBe("max_total_cost_usd");
    expect(assertWithinBudget({ ledger: baseLedger, policy, nowMs: 1_001 }).exceededReason).toBe("task_deadline_exceeded");
  });

  it("MB-07 & MB-08: closes degraded/incomplete/Critique bypasses across live check, HTTP contract, ACCEPT_SIGNOFF_RE, and implicit callers", async () => {
    const dataDir = tempDirs.makeTempDir();
    const ws = tempDirs.makeTempDir();
    const userFile = join(ws, "keep.txt");
    writeFileSync(userFile, "user-content\n");

    const deletedWorkers: string[] = [];
    const startedFresh: string[] = [];
    const lc = createSessionLifecycle({
      dataDir,
      appVersion: () => "0.5.5",
      controlPlaneUrl: () => null,
      gatewayBaseUrl: () => null,
      userToken: () => null,
      defaultPolicy: makeCritiquePolicy({ rollbackEnabled: false }),
      getRecentExchanges: () => [
        { role: "user", text: "Build deliverable" },
        { role: "assistant", text: "Working" },
      ],
      getThreadMeta: () => ({ driverKind: "driver-a", model: "model-alpha", place: "local", contextPct: 10 }),
      hasWorkspaceDiff: () => false,
      getWorkspaceDir: () => ws,
      startFresh: (_b, tid) => {
        startedFresh.push(tid);
        return { id: "fresh-1" };
      },
      spawnEphemeralWorker: async () => null,
      sendToWorker: async () => true,
      deleteWorkerTask: (_b, wid) => deletedWorkers.push(wid),
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastLifecycle: () => {},
      botIdForMainThread: () => "bot-a",
      resolveTrustedActorId: (auth) => (auth as { userId?: string } | null)?.userId,
      readBody: async (req) => JSON.parse(String((req as unknown as { rawBody?: string }).rawBody ?? "{}")),
      mayChat: () => true,
      isOwnerOrAdmin: () => true,
    });

    const invokeAccept = async (body: unknown, auth: unknown = { userId: "server-actor-1" }) => {
      let status = 200;
      let resBody: unknown;
      await lc.handleRoute({
        req: { rawBody: JSON.stringify(body) } as never,
        res: {} as never,
        path: "/api/ext/session-lifecycle/accept-isolated",
        url: new URL("http://localhost/api/ext/session-lifecycle/accept-isolated?threadId=th-deg"),
        method: "POST",
        auth,
        json: (_r, s, b) => {
          status = s;
          resBody = b;
          return true;
        },
        pass: Symbol("pass"),
      });
      return { status, body: resBody as Record<string, unknown> };
    };

    // Stale acceptanceMode="standard" MUST NOT fool live check when report is degraded.
    const degradedCard: IsolatedTaskCardState = {
      mainThreadId: "th-deg",
      workerThreadId: "w-deg",
      brief: "Build deliverable",
      status: "awaiting_acceptance",
      recentSteps: [],
      verificationTier: "full_signoff",
      acceptanceMode: "standard",
      verificationReport: makePassingReport({ verdict: "degraded", degradedReason: "auditor_timeout" }),
      updatedAt: 100,
    };
    lc.store.patchThread("th-deg", { phase: "awaiting_acceptance", isolatedTask: degradedCard });

    expect(evaluateCardAcceptanceEligibility(degradedCard).eligible).toBe(false);

    // 1. Spoofed confirmedBy in HTTP body MUST be rejected with 400.
    expect(AcceptIsolatedBodySchema.safeParse({ botId: "bot-a", threadId: "th-deg", confirmedBy: "spoof" }).success).toBe(false);
    const spoofRes = await invokeAccept({ botId: "bot-a", threadId: "th-deg", acceptDegradedException: true, confirmedBy: "spoof" });
    expect(spoofRes.status).toBe(400);

    // 2. Before UI confirmation is enabled, HTTP accept-isolated MUST fail closed with 409.
    const closedRes = await invokeAccept({ botId: "bot-a", threadId: "th-deg", acceptDegradedException: true, reason: "ok" });
    expect(closedRes.status).toBe(409);
    expect(closedRes.body.code).toBe("manual_exception_ui_not_enabled");
    expect(lc.store.getThread("th-deg").isolatedTask?.status).toBe("awaiting_acceptance");
    expect(lc.store.getThread("th-deg").isolatedTask?.acceptanceMode).toBe("manual_exception_required");
    expect(deletedWorkers).toEqual([]);

    // 3. Generic ACCEPT_SIGNOFF_RE chat confirmation MUST refuse degraded card.
    const chatSignoff = await lc.beforeUserTurn({ botId: "bot-a", threadId: "th-deg", text: "确认验收" });
    expect(chatSignoff.planReadOnly).toBe(true);
    expect(lc.store.getThread("th-deg").phase).toBe("awaiting_acceptance");
    expect(lc.store.getThread("th-deg").isolatedTask?.status).toBe("awaiting_acceptance");
    expect(deletedWorkers).toEqual([]);

    // 4. Implicit topic shift (2638) & enter-clarifying (2654) MUST NOT auto-complete degraded card.
    vi.spyOn(lc.judge, "decidePreTurn").mockResolvedValue({
      layer: "layer1a_edge",
      provider: "test",
      latencyMs: 1,
      intentClarity: "ambiguous_needs_plan",
      clarityP: 0.9,
      topicShiftP: 0.95,
      planConfirmedP: 0,
      needsIsolatedExecP: 0,
      taskDifficulty: "standard",
      taskDifficultyP: 0.9,
      executionKind: "workspace_build",
      circuitBroken: false,
    });
    const shiftTurn = await lc.beforeUserTurn({
      botId: "bot-a",
      threadId: "th-deg",
      text: "帮我另外规划一个全新的后台项目",
    });
    expect(shiftTurn.planReadOnly).toBe(true);
    expect(startedFresh).toEqual([]);
    expect(lc.store.getThread("th-deg").phase).toBe("awaiting_acceptance");
    expect(deletedWorkers).toEqual([]);

    const clarifyTurn = await lc.beforeUserTurn({
      botId: "bot-a",
      threadId: "th-deg",
      text: "先别改代码，帮我规划下 V2 新模块",
    });
    expect(clarifyTurn.planReadOnly).toBe(true);
    expect(lc.store.getThread("th-deg").phase).toBe("awaiting_acceptance");
    expect(deletedWorkers).toEqual([]);

    // 5. Critique-rejected card can NEVER be bypassed even with manual exception enabled.
    const rejectedCard: IsolatedTaskCardState = {
      ...degradedCard,
      mainThreadId: "th-rej",
      workerThreadId: "w-rej",
      orchestrationMode: "critique",
      critiqueVerdict: {
        verdict: "approve",
        requiresRollback: true,
        attemptId: "att-1",
        evidenceDigest: "digest-valid-1",
        verificationGeneration: 1,
        criticProvider: "provider-b",
        summary: "Conflicting reject",
        findings: [],
        diagnosticCode: MALFORMED_CONFLICTING_CRITIQUE_VERDICT,
        evaluatedAt: 200,
      },
    };
    lc.store.patchThread("th-rej", { phase: "awaiting_acceptance", isolatedTask: rejectedCard });
    const rejRes = lc.engine.tryAcceptIsolated("bot-a", "th-rej", {
      acceptDegradedException: true,
      confirmedBy: "server-actor-1",
      exceptionConfirmationEnabled: true,
      reason: "force",
    });
    expect(rejRes.ok).toBe(false);
    if (!rejRes.ok) expect(rejRes.code).toBe("critique_approval_required");

    // 6. Server-injected trusted actor closes degraded card cleanly when enabled.
    const enabledRes = lc.engine.tryAcceptIsolated("bot-a", "th-deg", {
      acceptDegradedException: true,
      confirmedBy: "server-actor-1",
      exceptionConfirmationEnabled: true,
      reason: "Checked manually",
    });
    expect(enabledRes.ok).toBe(true);
    expect(enabledRes.snapshot.isolatedTask?.manualExceptionAudit?.confirmedBy).toBe("server-actor-1");
    expect(existsSync(userFile)).toBe(true);
  });

  it("MB-14: broadcastState whitelist-projects and redacts critique prose, source excerpts, absolute paths, and quarantinePath", () => {
    const rawSnapshot: ThreadLifecycleSnapshot = {
      threadId: "th-bcast",
      phase: "awaiting_fix",
      clarifyingRounds: 0,
      turnsSinceFreshOrCompact: 1,
      isolatedTask: {
        mainThreadId: "th-bcast",
        workerThreadId: "w-bcast",
        brief: "Inspect /home/alice/project/src/secret.ts and C:\\Users\\Bob\\app.ts with ```ts\nconst raw='leak';\n```",
        status: "awaiting_fix",
        recentSteps: ["Opened /Users/alice/private/config.json"],
        summary: "Error at /var/log/app.log",
        blockerSummary: "Failed near /tmp/worktree-123/file.ts",
        critiqueVerdict: {
          verdict: "reject_draft",
          requiresRollback: true,
          attemptId: "att-1",
          evidenceDigest: "dig-1",
          verificationGeneration: 1,
          criticProvider: "provider-b",
          summary: "FULL SECRET CRITIQUE PROSE with /home/alice/secret.ts and sk-12345678901234567890",
          findings: ["Line 42 contains raw source excerpt: const secret = 'abc'"],
          diagnosticCode: MALFORMED_CONFLICTING_CRITIQUE_VERDICT,
          evaluatedAt: 100,
        },
        rollbackReceipt: {
          attemptId: "att-1",
          status: "disabled",
          reason: "rollback_disabled at /data/quarantine/att-1",
          quarantinePath: "/data/quarantine/att-1",
          restoredFiles: ["/home/alice/file.ts"],
          quarantinedFiles: ["/home/alice/new.ts"],
          at: 100,
        },
        updatedAt: 100,
      },
    };
    const projected = projectLifecycleSnapshotForBroadcast(rawSnapshot);
    const json = JSON.stringify(projected);

    expect(json).not.toContain("FULL SECRET CRITIQUE PROSE");
    expect(json).not.toContain("const raw='leak'");
    expect(json).not.toContain("const secret = 'abc'");
    expect(json).not.toContain("/home/alice");
    expect(json).not.toContain("/Users/alice");
    expect(json).not.toContain("/var/log");
    expect(json).not.toContain("/tmp/worktree-123");
    expect(json).not.toContain("/data/quarantine");
    expect(json).not.toContain("C:\\\\Users\\\\Bob");
    expect(json).not.toContain("sk-12345678901234567890");
    expect(projected.isolatedTask?.critiqueVerdict?.findings).toEqual([]);
    expect(projected.isolatedTask?.rollbackReceipt?.quarantinePath).toBeUndefined();
    expect(projected.isolatedTask?.rollbackReceipt?.restoredFiles).toBeUndefined();
  });

  it("P3-1 & P3-2: passes gitTrustMode/getAuthorizedExternalPaths end-to-end and returns evidenceState on all 4 runVerificationPipeline branches", async () => {
    const ws = tempDirs.makeTempDir();
    const extPath = join(tempDirs.makeTempDir(), "ext.txt");
    writeFileSync(extPath, "initial\n");

    const getAuthPaths = vi.fn(() => [extPath]);
    const adapter: HarnessHostAdapter = {
      getAuthContext: () => ({ gatewayBaseUrl: null, controlPlaneUrl: null, userToken: null, appVersion: "0.5.5" }),
      getThreadContext: () => ({ driverKind: "driver-a", model: "model-alpha", place: "local", contextPct: 10 }),
      getRecentExchanges: () => [],
      hasWorkspaceDiff: () => false,
      getWorkspaceDir: () => ws,
      gitTrustMode: "untrusted_snapshot_only",
      getAuthorizedExternalPaths: getAuthPaths,
      startFresh: () => null,
      spawnIsolatedWorker: async () => null,
      sendToWorker: async () => true,
      deleteWorkerTask: () => {},
      interruptWorker: async () => {},
      scheduleWarmCompact: () => {},
      appendMainNotice: () => {},
      broadcastLifecycle: () => {},
    };
    const host = createPaceHelmHost({
      dataDir: tempDirs.makeTempDir(),
      adapter,
      botIdForMainThread: () => "bot-a",
      runTurn: async () => ({ id: "m1", at: 1, role: "assistant", kind: "text", text: "ok" }),
      readBody: async () => ({}),
      json: () => {},
      pass: Symbol("pass"),
      mayChat: () => true,
      isOwnerOrAdmin: () => true,
    });
    expect(host.lifecycle.engine).toBeDefined();
    await host.lifecycle.beforeUserTurn({ botId: "bot-a", threadId: "t-p31", text: "/verify ext.txt" });
    expect(getAuthPaths).toHaveBeenCalledWith("bot-a", "t-p31");

    // Branch 1: L1 fail (missing cwd with requireDiff=true)
    const b1 = await runVerificationPipeline({
      botId: "b1",
      mainThreadId: "m1",
      tier: "checkpoint",
      round: 1,
      maxAutoFixRounds: 1,
      cwd: join(ws, "does-not-exist"),
      requireDiff: true,
      replyText: "Done",
      userRequirements: ["Build file"],
      acceptanceCriteria: [],
    });
    expect(b1.verdict).toBe("fail");
    expect(b1.evidenceState).toBe("unavailable");
    expect(b1.unverifiedScope?.length).toBeGreaterThan(0);

    // Branch 2: checkpoint pass
    writeFileSync(join(ws, "ok.js"), "export const v = 1;\n");
    const b2 = await runVerificationPipeline({
      botId: "b1",
      mainThreadId: "m1",
      tier: "checkpoint",
      round: 1,
      maxAutoFixRounds: 1,
      cwd: ws,
      requireDiff: false,
      replyText: "Updated `ok.js`.",
      userRequirements: ["Build ok.js"],
      acceptanceCriteria: [],
    });
    expect(b2.verdict).toBe("pass");
    expect(b2.evidenceState).toBe("complete");

    // Branch 3: L2 parsed pass
    const b3 = await runVerificationPipeline({
      botId: "b1",
      mainThreadId: "m1",
      tier: "full_signoff",
      round: 1,
      maxAutoFixRounds: 1,
      cwd: ws,
      requireDiff: false,
      replyText: "Updated `ok.js`.",
      userRequirements: ["Build ok.js"],
      acceptanceCriteria: [],
      runIndependentAudit: async () => ({
        provider: "provider-a",
        model: "model-alpha",
        text: JSON.stringify({ verdict: "pass", summary: "OK", checks: [], gaps: [] }),
      }),
    });
    expect(b3.verdict).toBe("pass");
    expect(b3.evidenceState).toBe("complete");
    expect(b3.evidenceDigest).toBeTruthy();

    // Branch 4: L2 degraded fallback
    const b4 = await runVerificationPipeline({
      botId: "b1",
      mainThreadId: "m1",
      tier: "full_signoff",
      round: 1,
      maxAutoFixRounds: 1,
      cwd: ws,
      requireDiff: false,
      replyText: "Updated `ok.js`.",
      userRequirements: ["Build ok.js"],
      acceptanceCriteria: [],
      auditMaxRetries: 0,
      runIndependentAudit: async () => {
        throw new Error("timeout");
      },
    });
    expect(b4.verdict).toBe("degraded");
    expect(b4.evidenceState).toBe("complete");
    expect(b4.degradedReason).toBe("auditor_timeout");
  });

  it.each([
    {
      label: "truncated reject_draft + requiresRollback:true",
      raw: '{"verdict":"reject_draft","requiresRollback":true,"attemptId":"att-WRONG","summary":"Truncated',
      expectedVerdict: "reject_draft" as const,
      expectedRollback: true,
      expectedAttemptId: "att-WRONG",
    },
    {
      label: "truncated approve + requiresRollback:true",
      raw: '{"verdict":"approve","requiresRollback":true,"attemptId":"att-WRONG","summary":"Truncated',
      expectedVerdict: "approve" as const,
      expectedRollback: true,
      expectedAttemptId: "att-WRONG",
    },
    {
      label: "prose-wrapped reject_draft",
      raw: 'Here is my critique:\n{"verdict":"reject_draft","requiresRollback":false,"attemptId":"att-1","evidenceDigest":"d1","verificationGeneration":1,"summary":"Bad","findings":[]}',
      expectedVerdict: "reject_draft" as const,
      expectedRollback: false,
      expectedAttemptId: "att-1",
    },
    {
      label: "invalid verdict + requiresRollback:true",
      raw: '{"verdict":"invalid","requiresRollback":true,"attemptId":"att-WRONG"}',
      expectedVerdict: "reject_draft" as const,
      expectedRollback: true,
      expectedAttemptId: "att-WRONG",
    },
    {
      label: "missing verdict + requiresRollback:true",
      raw: '{"requiresRollback":true,"summary":"corrupt"}',
      expectedVerdict: "reject_draft" as const,
      expectedRollback: true,
      expectedAttemptId: undefined,
    },
    {
      label: 'reject_draft + string requiresRollback:"true"',
      raw: '{"verdict":"reject_draft","requiresRollback":"true","attemptId":"att-WRONG"}',
      expectedVerdict: "reject_draft" as const,
      expectedRollback: true,
      expectedAttemptId: "att-WRONG",
    },
  ])(
    "P1-2: $label -> Priority 1 awaiting_fix & blocks manual exception bypass",
    ({ raw, expectedVerdict, expectedRollback, expectedAttemptId }) => {
      const parsed = parseReadOnlyCritiqueResponse(raw);
      expect(parsed).not.toBeNull();
      expect(parsed?.verdict).toBe(expectedVerdict);
      expect(parsed?.requiresRollback).toBe(expectedRollback);
      expect(parsed?.attemptId).toBe(expectedAttemptId);

      const outcome = evaluateCritiqueVerdict({
        parsed,
        expected: { attemptId: "att-expected", evidenceDigest: "digest-expected", verificationGeneration: 1 },
        criticProvider: "provider-b",
        rollbackEnabled: false,
        evaluatedAt: 3_000,
      });
      expect(outcome.disposition).toBe("awaiting_fix");
      expect(outcome.targetPhase).toBe("awaiting_fix");
      expect(outcome.verdict?.diagnosticCode).toBe(MALFORMED_CONFLICTING_CRITIQUE_VERDICT);

      const store = new SessionLifecycleStore(tempDirs.makeTempDir());
      const engine = new SessionLifecycleEngine({
        store,
        judge: new SessionLifecycleJudgeClient({
          gatewayBaseUrl: () => null,
          gatewayToken: () => null,
          defaultPolicy: makeCritiquePolicy(),
        }),
        getRecentExchanges: () => [],
        getContextUsagePct: () => ({ pct: 10 }),
        hasWorkspaceDiff: () => false,
        startFresh: () => null,
        spawnEphemeralWorker: async () => null,
        sendToWorker: async () => true,
        deleteWorkerTask: () => {},
        appendMainNotice: () => {},
        scheduleWarmCompact: () => {},
        interruptWorker: async () => {},
        replayWithPriorContext: async () => {},
        broadcastState: () => {},
      });
      store.patchThread("th-p12", {
        phase: "awaiting_acceptance",
        isolatedTask: {
          mainThreadId: "th-p12",
          workerThreadId: "w-p12",
          brief: "Build",
          status: "awaiting_acceptance",
          recentSteps: [],
          verificationTier: "full_signoff",
          orchestrationMode: "critique",
          verificationReport: makePassingReport({ verdict: "degraded", degradedReason: "critique_malformed" }),
          critiqueVerdict: outcome.verdict,
          updatedAt: 3_000,
        },
      });
      const res = engine.tryAcceptIsolated("bot-a", "th-p12", {
        acceptDegradedException: true,
        confirmedBy: "server-actor-1",
        exceptionConfirmationEnabled: true,
        reason: "attempt bypass",
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("critique_approval_required");
    },
  );

  it("P1-2: prose-wrapped approve still returns null and degrades (never approves)", () => {
    const raw =
      'Here is my critique:\n{"verdict":"approve","requiresRollback":false,"attemptId":"att-1","evidenceDigest":"d1","verificationGeneration":1,"summary":"Looks good","findings":[]}';
    const parsed = parseReadOnlyCritiqueResponse(raw);
    expect(parsed).toBeNull();
    const outcome = evaluateCritiqueVerdict({
      parsed,
      expected: { attemptId: "att-1", evidenceDigest: "d1", verificationGeneration: 1 },
      criticProvider: "provider-b",
      rollbackEnabled: false,
      evaluatedAt: 4_000,
    });
    expect(outcome.disposition).toBe("degraded");
    if (outcome.disposition === "degraded") {
      expect(outcome.degradedReason).toBe("critique_malformed");
    }
  });

  it("P1-3: redacts all 12 POSIX/file URI/Windows path vectors while preserving URLs and ratios", () => {
    const vectors = [
      "/workspace/repo/secret.ts",
      "/app/src/auth.ts",
      "/usr/local/etc/token",
      "/Volumes/Disk/key.pem",
      "file:///Users/alice/secret.ts",
      "file:///workspace/app.ts",
      "path:/Users/alice/secret.ts",
      "/home/alice/project/src/secret.ts",
      "/Users/alice/private/config.json",
      "/var/log/app.log",
      "/tmp/worktree-123/file.ts",
      "C:\\Users\\Bob\\app.ts",
    ];
    const snapshot: ThreadLifecycleSnapshot = {
      threadId: "th-paths",
      phase: "awaiting_fix",
      clarifyingRounds: 0,
      turnsSinceFreshOrCompact: 0,
      isolatedTask: {
        mainThreadId: "th-paths",
        workerThreadId: "w-paths",
        brief: vectors.join(" | "),
        summary: "Refs https://example.com/a/b http://localhost:8080/api/v1/health wss://ws.example.com/live/feed ratio 1/2",
        status: "awaiting_fix",
        recentSteps: vectors,
        updatedAt: 100,
      },
    };
    const projected = projectLifecycleSnapshotForBroadcast(snapshot);
    const json = JSON.stringify(projected);

    for (const vec of [
      "/workspace/repo/secret.ts",
      "/app/src/auth.ts",
      "/usr/local/etc/token",
      "/Volumes/Disk/key.pem",
      "file:///Users/alice/secret.ts",
      "file:///workspace/app.ts",
      "/Users/alice/secret.ts",
      "/home/alice/project/src/secret.ts",
      "/Users/alice/private/config.json",
      "/var/log/app.log",
      "/tmp/worktree-123/file.ts",
      "C:\\\\Users\\\\Bob\\\\app.ts",
    ]) {
      expect(json).not.toContain(vec);
    }
    expect(projected.isolatedTask?.summary).toContain("https://example.com/a/b");
    expect(projected.isolatedTask?.summary).toContain("http://localhost:8080/api/v1/health");
    expect(projected.isolatedTask?.summary).toContain("wss://ws.example.com/live/feed");
    expect(projected.isolatedTask?.summary).toContain("ratio 1/2");
  });

  it("P1-4: projects and redacts snapshots across skip-clarify, stop-isolated, abandon-isolated, verify-isolated, and undo-fresh", async () => {
    const lc = createSessionLifecycle({
      dataDir: tempDirs.makeTempDir(),
      appVersion: () => "0.5.5",
      controlPlaneUrl: () => null,
      gatewayBaseUrl: () => null,
      userToken: () => null,
      defaultPolicy: makeCritiquePolicy(),
      getRecentExchanges: () => [],
      getThreadMeta: () => ({ driverKind: "driver-a", model: "model-alpha", place: "local", contextPct: 10 }),
      hasWorkspaceDiff: () => false,
      startFresh: () => ({ id: "fresh-1" }),
      spawnEphemeralWorker: async () => null,
      sendToWorker: async () => true,
      deleteWorkerTask: () => {},
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastLifecycle: () => {},
      botIdForMainThread: () => "bot-a",
      readBody: async (req) => JSON.parse(String((req as unknown as { rawBody?: string }).rawBody ?? "{}")),
      mayChat: () => true,
      isOwnerOrAdmin: () => true,
    });

    const seedSensitiveThread = (threadId: string, extra?: Partial<ThreadLifecycleSnapshot>) => {
      lc.store.patchThread(threadId, {
        phase: "awaiting_fix",
        isolatedTask: {
          mainThreadId: threadId,
          workerThreadId: `w-${threadId}`,
          brief: "Inspect /workspace/repo/secret.ts with sk-12345678901234567890",
          status: "running",
          recentSteps: ["Read file:///Users/alice/secret.ts"],
          critiqueVerdict: {
            verdict: "reject_draft",
            requiresRollback: true,
            attemptId: "att-1",
            evidenceDigest: "dig-1",
            verificationGeneration: 1,
            criticProvider: "provider-b",
            summary: "SECRET CRITIQUE PROSE leaked /app/src/auth.ts",
            findings: ["SENSITIVE_FINDING_EXCERPT"],
            diagnosticCode: MALFORMED_CONFLICTING_CRITIQUE_VERDICT,
            evaluatedAt: 100,
          },
          rollbackReceipt: {
            attemptId: "att-1",
            status: "quarantined",
            reason: "quarantined at /Volumes/Disk/key.pem",
            quarantinePath: "/data/quarantine/secret-dir",
            restoredFiles: ["/usr/local/etc/token"],
            at: 100,
          },
          updatedAt: 100,
        },
        ...extra,
      });
    };

    const callAction = async (path: string, threadId: string) => {
      let status = 0;
      let resBody: unknown;
      await lc.handleRoute({
        req: { rawBody: JSON.stringify({ botId: "bot-a", threadId }) } as never,
        res: {} as never,
        path,
        url: new URL(`http://localhost${path}`),
        method: "POST",
        auth: { userId: "u1" },
        json: (_r, s, b) => {
          status = s;
          resBody = b;
          return true;
        },
        pass: Symbol("pass"),
      });
      return { status, body: resBody as { snapshot: ThreadLifecycleSnapshot } };
    };

    const cases = [
      { path: "/api/ext/session-lifecycle/skip-clarify", tid: "th-act-skip" },
      { path: "/api/ext/session-lifecycle/stop-isolated", tid: "th-act-stop" },
      { path: "/api/ext/session-lifecycle/abandon-isolated", tid: "th-act-abandon" },
      { path: "/api/ext/session-lifecycle/verify-isolated", tid: "th-act-verify" },
      { path: "/api/ext/session-lifecycle/undo-fresh", tid: "th-act-undo" },
    ];
    for (const c of cases) {
      seedSensitiveThread(c.tid, c.path.endsWith("skip-clarify") ? { phase: "clarifying" } : undefined);
      if (c.path.endsWith("verify-isolated")) {
        const cur = lc.store.getThread(c.tid);
        lc.store.patchThread(c.tid, {
          phase: "awaiting_fix",
          isolatedTask: { ...cur.isolatedTask!, status: "awaiting_fix" },
        });
      }
      const res = await callAction(c.path, c.tid);
      const serialized = JSON.stringify(res.body);
      expect(serialized, c.path).not.toContain("SECRET CRITIQUE PROSE");
      expect(serialized, c.path).not.toContain("SENSITIVE_FINDING_EXCERPT");
      expect(serialized, c.path).not.toContain("/data/quarantine/secret-dir");
      expect(serialized, c.path).not.toContain("/workspace/repo/secret.ts");
      expect(serialized, c.path).not.toContain("/app/src/auth.ts");
      expect(serialized, c.path).not.toContain("/Volumes/Disk/key.pem");
      expect(serialized, c.path).not.toContain("/usr/local/etc/token");
      expect(serialized, c.path).not.toContain("file:///Users/alice/secret.ts");
      expect(serialized, c.path).not.toContain("sk-12345678901234567890");
      expect(res.body.snapshot.isolatedTask?.critiqueVerdict?.findings).toEqual([]);
      expect(res.body.snapshot.isolatedTask?.rollbackReceipt?.quarantinePath).toBeUndefined();
      expect(res.body.snapshot.isolatedTask?.rollbackReceipt?.restoredFiles).toBeUndefined();
    }
  });

  it("P2-3: allows workspace-less full_signoff standard acceptance while failing closed on required/legacy/incomplete evidence", async () => {
    const store = new SessionLifecycleStore(tempDirs.makeTempDir());
    const judge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => null,
      gatewayToken: () => null,
      defaultPolicy: makeCritiquePolicy({ mode: "single", critiqueEnabled: false }),
    });
    vi.spyOn(judge, "decidePreTurn").mockResolvedValue({
      layer: "layer1a_edge",
      provider: "test",
      latencyMs: 1,
      intentClarity: "clear_actionable",
      clarityP: 0.95,
      topicShiftP: 0,
      planConfirmedP: 1,
      needsIsolatedExecP: 0.99,
      taskDifficulty: "complex",
      taskDifficultyP: 0.9,
      executionKind: "research_or_audit",
      verificationTier: "full_signoff",
      verificationTierP: 0.95,
      circuitBroken: false,
    });
    let workerSeq = 0;
    const engine = new SessionLifecycleEngine({
      store,
      judge,
      getRecentExchanges: () => [{ role: "user", text: "Audit architecture" }],
      getContextUsagePct: () => ({ pct: 10 }),
      getThreadRuntime: () => ({
        driverKind: "driver-a",
        model: "model-alpha",
        place: "local",
        contextPct: 10,
      }),
      hasWorkspaceDiff: () => false,
      getWorkspaceDir: undefined,
      runIndependentAudit: async () => ({
        provider: "provider-a",
        model: "model-alpha",
        text: JSON.stringify({ verdict: "pass", summary: "Audit ok", checks: [], gaps: [] }),
      }),
      startFresh: () => null,
      spawnEphemeralWorker: async ({ onWorkerCreated }) => {
        workerSeq += 1;
        const workerThreadId = `w-nowork-${workerSeq}`;
        onWorkerCreated?.(workerThreadId);
        return { workerThreadId };
      },
      sendToWorker: async () => true,
      deleteWorkerTask: () => {},
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastState: () => {},
    });

    store.patchThread("th-nowork", { phase: "clarifying", clarifyingRounds: 1 });
    const spawnRes = await engine.beforeUserTurn({ botId: "b1", threadId: "th-nowork", text: "开始执行审计" });
    expect(spawnRes.kind).toBe("handled_by_worker");
    await engine.afterTurn({ botId: "b1", threadId: spawnRes.workerThreadId!, ok: true, stopped: false, replyText: "Audit complete" });

    const snap = store.getThread("th-nowork");
    expect(snap.phase).toBe("awaiting_acceptance");
    expect(snap.isolatedTask?.verificationReport?.evidenceState).toBe("unavailable");
    expect(snap.isolatedTask?.verificationReport?.workspaceEvidenceRequired).toBe(false);
    expect(snap.isolatedTask?.acceptanceMode).toBe("standard");
    const acceptOk = engine.tryAcceptIsolated("b1", "th-nowork");
    expect(acceptOk.ok).toBe(true);

    // Fail-closed matrix for unavailable/incomplete evidence
    const baseCard: IsolatedTaskCardState = {
      mainThreadId: "th-fc",
      workerThreadId: "w-fc",
      brief: "Build",
      status: "awaiting_acceptance",
      recentSteps: [],
      verificationTier: "full_signoff",
      acceptanceMode: "standard",
      updatedAt: 100,
    };
    expect(
      evaluateCardAcceptanceEligibility({
        ...baseCard,
        verificationReport: makePassingReport({ evidenceState: "unavailable", workspaceEvidenceRequired: true }),
      }).eligible,
    ).toBe(false);
    expect(
      evaluateCardAcceptanceEligibility({
        ...baseCard,
        verificationReport: makePassingReport({ evidenceState: "unavailable" }),
      }).eligible,
    ).toBe(false);
    expect(
      evaluateCardAcceptanceEligibility({
        ...baseCard,
        verificationReport: makePassingReport({
          evidenceState: "unavailable",
          workspaceEvidenceRequired: false,
          unverifiedScope: ["Missing check"],
        }),
      }).eligible,
    ).toBe(false);
    expect(
      evaluateCardAcceptanceEligibility({
        ...baseCard,
        verificationReport: makePassingReport({ evidenceState: "incomplete", workspaceEvidenceRequired: false }),
      }).eligible,
    ).toBe(false);

    // With non-existent cwd provided: unavailable must still stay degraded and fail-closed.
    const missingWs = join(tempDirs.makeTempDir(), "missing");
    const storeWs = new SessionLifecycleStore(tempDirs.makeTempDir());
    const judgeWs = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => null,
      gatewayToken: () => null,
      defaultPolicy: makeCritiquePolicy({ mode: "single", critiqueEnabled: false }),
    });
    vi.spyOn(judgeWs, "decidePreTurn").mockResolvedValue({
      layer: "layer1a_edge",
      provider: "test",
      latencyMs: 1,
      intentClarity: "clear_actionable",
      clarityP: 0.95,
      topicShiftP: 0,
      planConfirmedP: 1,
      needsIsolatedExecP: 0.99,
      taskDifficulty: "complex",
      taskDifficultyP: 0.9,
      executionKind: "research_or_audit",
      verificationTier: "full_signoff",
      verificationTierP: 0.95,
      circuitBroken: false,
    });
    const engineWs = new SessionLifecycleEngine({
      store: storeWs,
      judge: judgeWs,
      getRecentExchanges: () => [{ role: "user", text: "Audit repo" }],
      getContextUsagePct: () => ({ pct: 10 }),
      hasWorkspaceDiff: () => false,
      getWorkspaceDir: () => missingWs,
      runIndependentAudit: async () => ({
        provider: "provider-a",
        model: "model-alpha",
        text: JSON.stringify({ verdict: "pass", summary: "Audit ok", checks: [], gaps: [] }),
      }),
      startFresh: () => null,
      spawnEphemeralWorker: async ({ onWorkerCreated }) => {
        onWorkerCreated?.("w-missing-ws");
        return { workerThreadId: "w-missing-ws" };
      },
      sendToWorker: async () => true,
      deleteWorkerTask: () => {},
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastState: () => {},
    });
    storeWs.patchThread("th-mws", { phase: "clarifying", clarifyingRounds: 1 });
    await engineWs.beforeUserTurn({ botId: "b1", threadId: "th-mws", text: "开始执行" });
    await engineWs.afterTurn({ botId: "b1", threadId: "w-missing-ws", ok: true, stopped: false, replyText: "Done" });
    const mwsSnap = storeWs.getThread("th-mws");
    expect(mwsSnap.isolatedTask?.verificationReport?.verdict).toBe("degraded");
    expect(mwsSnap.isolatedTask?.verificationReport?.workspaceEvidenceRequired).toBe(true);
    expect(engineWs.tryAcceptIsolated("b1", "th-mws").ok).toBe(false);
  });

  it("P3-2 & dynamic regression: sets orchestrationBoundary=cascade_hop and aborts cascade before spawning when budget exhausted", async () => {
    const runCascadeScenario = async (maxTotalModelCalls: number) => {
      const ws = tempDirs.makeTempDir();
      const store = new SessionLifecycleStore(tempDirs.makeTempDir());
      const judge = new SessionLifecycleJudgeClient({
        gatewayBaseUrl: () => null,
        gatewayToken: () => null,
        defaultPolicy: makeCritiquePolicy({
          mode: "cascade",
          critiqueEnabled: false,
          maxTotalModelCalls,
          cascade: { enabled: true, maxCascadeHops: 1, allowOnCheckpoint: true, allowOnFullSignoff: true },
        }),
      });
      vi.spyOn(judge, "decidePreTurn").mockResolvedValue({
        layer: "layer1a_edge",
        provider: "test",
        latencyMs: 1,
        intentClarity: "clear_actionable",
        clarityP: 0.95,
        topicShiftP: 0,
        planConfirmedP: 1,
        needsIsolatedExecP: 0.99,
        taskDifficulty: "standard",
        taskDifficultyP: 0.9,
        executionKind: "workspace_build",
        verificationTier: "checkpoint",
        circuitBroken: false,
      });
      const spawnedIds: string[] = [];
      const engine = new SessionLifecycleEngine({
        store,
        judge,
        getRecentExchanges: () => [{ role: "user", text: "Create app.js" }],
        getContextUsagePct: () => ({ pct: 10 }),
        getThreadRuntime: () => ({
          driverKind: "driver-a",
          model: "model-alpha",
          place: "local",
          contextPct: 10,
          catalogModels: [
            { id: "model-alpha", provider: "provider-a", modelFamily: "family-alpha", tier: "balanced" },
            { id: "model-alpha-pro", provider: "provider-a", modelFamily: "family-alpha", tier: "flagship" },
          ],
        }),
        hasWorkspaceDiff: () => false,
        getWorkspaceDir: () => ws,
        startFresh: () => null,
        spawnEphemeralWorker: async ({ onWorkerCreated }) => {
          const workerThreadId = `w-cas-${spawnedIds.length + 1}`;
          spawnedIds.push(workerThreadId);
          onWorkerCreated?.(workerThreadId);
          return { workerThreadId };
        },
        sendToWorker: async () => true,
        deleteWorkerTask: () => {},
        appendMainNotice: () => {},
        scheduleWarmCompact: () => {},
        interruptWorker: async () => {},
        replayWithPriorContext: async () => {},
        broadcastState: () => {},
      });
      store.patchThread("th-cas", { phase: "clarifying", clarifyingRounds: 1 });
      const spawnRes = await engine.beforeUserTurn({ botId: "b1", threadId: "th-cas", text: "开始执行创建 app.js" });
      expect(spawnRes.kind).toBe("handled_by_worker");
      // Write nothing so required workspace diff fails L1 and triggers cascade path.
      await engine.afterTurn({ botId: "b1", threadId: spawnedIds[0]!, ok: true, stopped: false, replyText: "Done" });
      return { spawnedIds, snap: store.getThread("th-cas") };
    };

    // P3-2: sufficient budget -> spawns Worker 2 and stamps orchestrationBoundary="cascade_hop"
    const cascaded = await runCascadeScenario(12);
    expect(cascaded.spawnedIds).toHaveLength(2);
    expect(cascaded.snap.isolatedTask?.cascadeHops).toBe(1);
    expect(cascaded.snap.isolatedTask?.orchestrationBoundary).toBe("cascade_hop");

    // Dynamic regression: cascade_pre_budget_abort -> stays at 1 spawn and enters awaiting_fix
    const aborted = await runCascadeScenario(1);
    expect(aborted.spawnedIds).toHaveLength(1);
    expect(aborted.snap.phase).toBe("awaiting_fix");
    expect(aborted.snap.isolatedTask?.taskBudgetLedger?.exceededReason).toBe("max_total_model_calls");
  });

  it("P3-3: pre-aborts Critique when critiqueTokens >= maxCritiqueTokens and degrades when same family returned", async () => {
    const baseLedger = { totalModelCalls: 1, totalTokens: 500, critiqueTokens: 500, totalCostUsd: 0.01, deadlineAtMs: 9_999 };
    const budgetPolicy = makeCritiquePolicy({ maxCritiqueTokens: 500 }).orchestration!.budget!;
    expect(assertWithinBudget({ ledger: baseLedger, policy: budgetPolicy, nowMs: 1_000, requireCritiqueHeadroom: true })).toMatchObject({
      ok: false,
      exceededReason: "max_critique_tokens",
    });

    const runCritiqueCase = async (params: {
      requireDistinctFamily: boolean;
      initialCritiqueTokens: number;
      returnedFamily: string;
    }) => {
      const ws = tempDirs.makeTempDir();
      const store = new SessionLifecycleStore(tempDirs.makeTempDir());
      const judge = new SessionLifecycleJudgeClient({
        gatewayBaseUrl: () => null,
        gatewayToken: () => null,
        defaultPolicy: makeCritiquePolicy({
          maxCritiqueTokens: 500,
          requireDistinctFamily: params.requireDistinctFamily,
        }),
      });
      vi.spyOn(judge, "decidePreTurn").mockResolvedValue({
        layer: "layer1a_edge",
        provider: "test",
        latencyMs: 1,
        intentClarity: "clear_actionable",
        clarityP: 0.95,
        topicShiftP: 0,
        planConfirmedP: 1,
        needsIsolatedExecP: 0.99,
        taskDifficulty: "complex",
        taskDifficultyP: 0.9,
        executionKind: "workspace_build",
        verificationTier: "full_signoff",
      verificationTierP: 0.95,
        circuitBroken: false,
      });
      const critiqueSpy = vi.fn(async (input: ReadOnlyCritiqueInput): Promise<ReadOnlyCritiqueResult> => ({
        provider: "provider-b",
        model: "model-beta",
        modelFamily: params.returnedFamily,
        usage: { totalTokens: 50 },
        text: JSON.stringify({
          verdict: "approve",
          requiresRollback: false,
          attemptId: input.attemptId,
          evidenceDigest: input.evidenceDigest,
          verificationGeneration: input.verificationGeneration,
          summary: "Approved",
          findings: [],
        }),
      }));
      const engine = new SessionLifecycleEngine({
        store,
        judge,
        getRecentExchanges: () => [{ role: "user", text: "Create app.js" }],
        getContextUsagePct: () => ({ pct: 10 }),
        getThreadRuntime: () => ({
          driverKind: "driver-a",
          model: "model-alpha",
          place: "local",
          contextPct: 10,
          catalogModels: [
            { id: "model-alpha", provider: "provider-a", modelFamily: "family-alpha", tier: "balanced" },
            { id: "model-beta", provider: "provider-b", modelFamily: "family-beta", tier: "flagship" },
          ],
        }),
        hasWorkspaceDiff: () => true,
        getWorkspaceDir: () => ws,
        runIndependentAudit: async () => ({
          provider: "provider-a",
          model: "model-alpha",
          text: JSON.stringify({ verdict: "pass", summary: "L2 ok", checks: [], gaps: [] }),
        }),
        runReadOnlyCritique: critiqueSpy,
        startFresh: () => null,
        spawnEphemeralWorker: async ({ onWorkerCreated }) => {
          onWorkerCreated?.("w-p33");
          return { workerThreadId: "w-p33" };
        },
        sendToWorker: async () => true,
        deleteWorkerTask: () => {},
        appendMainNotice: () => {},
        scheduleWarmCompact: () => {},
        interruptWorker: async () => {},
        replayWithPriorContext: async () => {},
        broadcastState: () => {},
      });
      store.patchThread("th-p33", { phase: "clarifying", clarifyingRounds: 1 });
      await engine.beforeUserTurn({ botId: "b1", threadId: "th-p33", text: "开始执行" });
      if (params.initialCritiqueTokens > 0) {
        const cur = store.getThread("th-p33");
        store.patchThread("th-p33", {
          isolatedTask: {
            ...cur.isolatedTask!,
            taskBudgetLedger: { ...cur.isolatedTask!.taskBudgetLedger!, critiqueTokens: params.initialCritiqueTokens },
          },
        });
      }
      writeFileSync(join(ws, "app.js"), "export const ok = true;\n");
      await engine.afterTurn({ botId: "b1", threadId: "w-p33", ok: true, stopped: false, replyText: "Created `app.js`." });
      return { critiqueSpy, snap: store.getThread("th-p33") };
    };

    // ① Pre-abort when critiqueTokens == maxCritiqueTokens: 0 calls to runReadOnlyCritique
    const preAborted = await runCritiqueCase({
      requireDistinctFamily: false,
      initialCritiqueTokens: 500,
      returnedFamily: "family-beta",
    });
    expect(preAborted.critiqueSpy).toHaveBeenCalledTimes(0);
    expect(preAborted.snap.phase).toBe("awaiting_fix");
    expect(preAborted.snap.isolatedTask?.taskBudgetLedger?.exceededReason).toBe("max_critique_tokens");

    // ② Same-family returned under requireDistinctFamily:true -> degraded with critique_same_family_returned
    const sameFamily = await runCritiqueCase({
      requireDistinctFamily: true,
      initialCritiqueTokens: 0,
      returnedFamily: "family-alpha",
    });
    expect(sameFamily.critiqueSpy).toHaveBeenCalledTimes(1);
    expect(sameFamily.snap.phase).toBe("awaiting_acceptance");
    expect(sameFamily.snap.isolatedTask?.verificationReport?.verdict).toBe("degraded");
    expect(sameFamily.snap.isolatedTask?.verificationReport?.degradedReason).toBe("critique_same_family_returned");
    expect(sameFamily.snap.isolatedTask?.acceptanceMode).toBe("manual_exception_required");
  });

  it("dynamic regression: critique_never_bypasses_l2 skips Critique on L1 fail, L2 fail, and L2 degraded", async () => {
    const scenarios = [
      { name: "l1_fail", writeArtifact: false, auditResult: { provider: "provider-a", text: JSON.stringify({ verdict: "pass", summary: "ok", checks: [], gaps: [] }) } },
      { name: "l2_fail", writeArtifact: true, auditResult: { provider: "provider-a", text: JSON.stringify({ verdict: "fail", summary: "L2 fail", checks: [], gaps: ["gap"] }) } },
      { name: "l2_degraded", writeArtifact: true, auditResult: null },
    ];
    for (const sc of scenarios) {
      const ws = tempDirs.makeTempDir();
      const store = new SessionLifecycleStore(tempDirs.makeTempDir());
      const judge = new SessionLifecycleJudgeClient({
        gatewayBaseUrl: () => null,
        gatewayToken: () => null,
        defaultPolicy: makeCritiquePolicy(),
      });
      vi.spyOn(judge, "decidePreTurn").mockResolvedValue({
        layer: "layer1a_edge",
        provider: "test",
        latencyMs: 1,
        intentClarity: "clear_actionable",
        clarityP: 0.95,
        topicShiftP: 0,
        planConfirmedP: 1,
        needsIsolatedExecP: 0.99,
        taskDifficulty: "complex",
        taskDifficultyP: 0.9,
        executionKind: "workspace_build",
        verificationTier: "full_signoff",
      verificationTierP: 0.95,
        circuitBroken: false,
      });
      const critiqueSpy = vi.fn(async () => ({ provider: "provider-b", text: "{}" }));
      const engine = new SessionLifecycleEngine({
        store,
        judge,
        getRecentExchanges: () => [{ role: "user", text: "Create app.js" }],
        getContextUsagePct: () => ({ pct: 10 }),
        getThreadRuntime: () => ({
          driverKind: "driver-a",
          model: "model-alpha",
          place: "local",
          contextPct: 10,
          catalogModels: [
            { id: "model-alpha", provider: "provider-a", modelFamily: "family-alpha", tier: "balanced" },
            { id: "model-beta", provider: "provider-b", modelFamily: "family-beta", tier: "flagship" },
          ],
        }),
        hasWorkspaceDiff: () => sc.writeArtifact,
        getWorkspaceDir: () => ws,
        runIndependentAudit: async () => sc.auditResult,
        runReadOnlyCritique: critiqueSpy,
        startFresh: () => null,
        spawnEphemeralWorker: async ({ onWorkerCreated }) => {
          onWorkerCreated?.(`w-${sc.name}`);
          return { workerThreadId: `w-${sc.name}` };
        },
        sendToWorker: async () => true,
        deleteWorkerTask: () => {},
        appendMainNotice: () => {},
        scheduleWarmCompact: () => {},
        interruptWorker: async () => {},
        replayWithPriorContext: async () => {},
        broadcastState: () => {},
      });
      store.patchThread(`th-${sc.name}`, { phase: "clarifying", clarifyingRounds: 1 });
      await engine.beforeUserTurn({ botId: "b1", threadId: `th-${sc.name}`, text: "开始执行" });
      if (sc.writeArtifact) {
        writeFileSync(join(ws, "app.js"), "export const ok = true;\n");
      }
      await engine.afterTurn({
        botId: "b1",
        threadId: `w-${sc.name}`,
        ok: true,
        stopped: false,
        replyText: sc.writeArtifact ? "Created `app.js`." : "Done.",
      });
      expect(critiqueSpy, sc.name).toHaveBeenCalledTimes(0);
      const snap = store.getThread(`th-${sc.name}`);
      if (sc.name === "l2_degraded") {
        expect(snap.phase).toBe("awaiting_acceptance");
        expect(snap.isolatedTask?.verificationReport?.verdict).toBe("degraded");
      } else {
        expect(snap.phase).toBe("awaiting_fix");
      }
    }
  });

  it("dynamic regression: P3-1 gitTrustMode=untrusted_snapshot_only spawns zero git subprocesses (vs trusted_repo > 0)", async () => {
    const runWithTrustMode = async (gitTrustMode: "untrusted_snapshot_only" | "trusted_repo") => {
      const ws = tempDirs.makeTempDir();
      execFileSync("git", ["init"], { cwd: ws, stdio: "ignore" });
      writeFileSync(join(ws, "seed.txt"), "seed\n");
      execFileSync("git", ["add", "seed.txt"], { cwd: ws, stdio: "ignore" });
      execFileSync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", "init"], {
        cwd: ws,
        stdio: "ignore",
      });

      const store = new SessionLifecycleStore(tempDirs.makeTempDir());
      const judge = new SessionLifecycleJudgeClient({
        gatewayBaseUrl: () => null,
        gatewayToken: () => null,
        defaultPolicy: makeCritiquePolicy({ mode: "single", critiqueEnabled: false }),
      });
      vi.spyOn(judge, "decidePreTurn").mockResolvedValue({
        layer: "layer1a_edge",
        provider: "test",
        latencyMs: 1,
        intentClarity: "clear_actionable",
        clarityP: 0.95,
        topicShiftP: 0,
        planConfirmedP: 1,
        needsIsolatedExecP: 0.99,
        taskDifficulty: "standard",
        taskDifficultyP: 0.9,
        executionKind: "workspace_build",
        verificationTier: "checkpoint",
        circuitBroken: false,
      });
      const workerId = `w-git-${gitTrustMode}`;
      const engine = new SessionLifecycleEngine({
        store,
        judge,
        getRecentExchanges: () => [{ role: "user", text: "Create app.js" }],
        getContextUsagePct: () => ({ pct: 10 }),
        hasWorkspaceDiff: () => true,
        getWorkspaceDir: () => ws,
        gitTrustMode,
        startFresh: () => null,
        spawnEphemeralWorker: async ({ onWorkerCreated }) => {
          onWorkerCreated?.(workerId);
          return { workerThreadId: workerId };
        },
        sendToWorker: async () => true,
        deleteWorkerTask: () => {},
        appendMainNotice: () => {},
        scheduleWarmCompact: () => {},
        interruptWorker: async () => {},
        replayWithPriorContext: async () => {},
        broadcastState: () => {},
      });

      childProcessRecorder.clear();
      store.patchThread(`th-${gitTrustMode}`, { phase: "clarifying", clarifyingRounds: 1 });
      await engine.beforeUserTurn({ botId: "b1", threadId: `th-${gitTrustMode}`, text: "开始执行创建 app.js" });
      writeFileSync(join(ws, "app.js"), "export const ok = true;\n");
      await engine.afterTurn({ botId: "b1", threadId: workerId, ok: true, stopped: false, replyText: "Created `app.js`." });

      const gitCalls = childProcessRecorder.calls.filter((c) => /(?:^|[/\\])git(?:\.exe)?$/i.test(c.file));
      return { gitCalls, snap: store.getThread(`th-${gitTrustMode}`) };
    };

    const untrusted = await runWithTrustMode("untrusted_snapshot_only");
    expect(untrusted.gitCalls).toHaveLength(0);
    expect(untrusted.snap.isolatedTask?.verificationReport?.verdict).toBe("pass");

    const trusted = await runWithTrustMode("trusted_repo");
    expect(trusted.gitCalls.length).toBeGreaterThan(0);
    expect(trusted.snap.isolatedTask?.verificationReport?.verdict).toBe("pass");
  });
});
