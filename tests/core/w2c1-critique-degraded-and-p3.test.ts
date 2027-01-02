import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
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
  rollbackEnabled?: boolean;
  requireDistinctFamily?: boolean;
  maxCritiqueTokens?: number;
  maxTotalModelCalls?: number;
  maxTotalTokens?: number;
  maxTotalCostUsd?: number;
  taskDeadlineMs?: number;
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
        enabled: false,
        maxCascadeHops: 0,
        eligibleSourceTiers: ["fast", "balanced"],
        targetTier: "flagship",
        maxHandoffBytes: 8_192,
        maxExcerptFiles: 4,
        allowOnCheckpoint: false,
        allowOnFullSignoff: false,
      },
    },
    orchestration: {
      mode: "critique",
      crossFamilyAffinity: {
        enabled: false,
        allowCrossFamily: false,
        balancedAffinityWeight: 0.15,
        qualityAffinityWeight: 0.15,
        speedAffinityWeight: 0.05,
        distinctFamilyBonus: 0.08,
      },
      critique: {
        enabled: true,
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
});
