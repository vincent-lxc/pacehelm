import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionLifecycleJudgeClient } from "../../packages/core/judge-client.ts";
import { SessionLifecycleEngine } from "../../packages/core/lifecycle-engine.ts";
import { SessionLifecycleStore } from "../../packages/core/state-store.ts";
import type { TaskSignals } from "../../packages/shared/contracts.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createHarness(params: {
  workspaceDir: string;
  signal: TaskSignals;
  contextPct?: number;
}) {
  const contextPct = params.contextPct ?? 5;
  const dataDir = makeTempDir("pacehelm-empty-ws-data-");
  const store = new SessionLifecycleStore(dataDir, { flushDebounceMs: 250 });
  store.setBotEnabled("bot-1", true);

  let currentSignal = params.signal;
  let exchanges: Array<{ role: "user" | "assistant"; text: string }> = [];
  const spawnEphemeralWorker = vi.fn(async () => ({ workerThreadId: "worker-1" }));

  const judge = new SessionLifecycleJudgeClient({
    gatewayBaseUrl: () => null,
    gatewayToken: () => null,
    signalProvider: {
      resolvePreTurnSignals: async () => currentSignal,
    },
  });

  const engine = new SessionLifecycleEngine({
    store,
    judge,
    isBotEnabled: () => true,
    getRecentExchanges: () => exchanges,
    getContextUsagePct: () => ({ pct: contextPct, tokens: contextPct * 100, instanceId: "inst-1" }),
    getThreadRuntime: () => ({
      driverKind: "openai-compatible",
      instanceId: "inst-1",
      model: "ollama/deepseek-v4-pro:0813",
      place: "local",
      contextPct,
      offeredEffortLevels: ["low", "medium", "high"],
      supportsModelVariants: false,
      pinnedEffort: false,
      pinnedModel: false,
    }),
    hasWorkspaceDiff: () => false,
    getWorkspaceDir: () => params.workspaceDir,
    startFresh: () => ({ id: "fresh-1" }),
    spawnEphemeralWorker,
    sendToWorker: async () => true,
    deleteWorkerTask: () => {},
    appendMainNotice: () => {},
    scheduleWarmCompact: () => {},
    interruptWorker: async () => {},
    replayWithPriorContext: async () => {},
    broadcastState: () => {},
  });

  return {
    store,
    engine,
    spawnEphemeralWorker,
    setSignal: (next: TaskSignals) => {
      currentSignal = next;
    },
    setExchanges: (next: Array<{ role: "user" | "assistant"; text: string }>) => {
      exchanges = next;
    },
  };
}

const DEEP_BUILD_SIGNAL: TaskSignals = {
  layer: "layer1a_edge",
  provider: "mock",
  latencyMs: 10,
  intentClarity: "clear_actionable",
  clarityP: 0.94,
  topicShiftP: 0.05,
  planConfirmedP: 0,
  needsIsolatedExecP: 0.92,
  taskDifficulty: "deep_reasoning",
  taskDifficultyP: 0.9,
  executionKind: "workspace_build",
  executionKindP: 0.9,
  verificationTier: "full_signoff",
  verificationTierP: 0.85,
  circuitBroken: false,
};

describe("P1 empty-workspace direct-isolated spawn guard", () => {
  it("blocks unanchored direct isolated spawn on an empty workspace while preserving high effort", async () => {
    const emptyWs = makeTempDir("pacehelm-empty-ws-");
    const h = createHarness({ workspaceDir: emptyWs, signal: DEEP_BUILD_SIGNAL });

    const outcome = await h.engine.beforeUserTurn({
      botId: "bot-1",
      threadId: "t-empty-direct",
      text: "Our login API occasionally returns 500, please debug and fix it",
    });

    expect(outcome.kind).toBe("proceed");
    expect(outcome.policy?.effortOverride).toBe("high");
    expect(h.spawnEphemeralWorker).not.toHaveBeenCalled();
  });

  it("blocks unanchored auto_fresh isolated spawn on an empty workspace while still splitting context", async () => {
    const emptyWs = makeTempDir("pacehelm-empty-fresh-");
    const h = createHarness({
      workspaceDir: emptyWs,
      signal: { ...DEEP_BUILD_SIGNAL, topicShiftP: 0.95 },
    });
    h.setExchanges([
      { role: "user", text: "What is HTTP 429?" },
      { role: "assistant", text: "Rate limiting status code." },
    ]);

    const outcome = await h.engine.beforeUserTurn({
      botId: "bot-1",
      threadId: "t-empty-fresh",
      text: "Investigate intermittent deadlock in our billing service",
    });

    expect(outcome.kind).toBe("proceed");
    expect(outcome.autoFreshDividerId).toBe("fresh-1");
    expect(h.spawnEphemeralWorker).not.toHaveBeenCalled();
  });

  it("still spawns an isolated worker for deep_reasoning inside an existing project workspace", async () => {
    const existingWs = makeTempDir("pacehelm-existing-ws-");
    writeFileSync(join(existingWs, "package.json"), '{"name":"demo"}\n');
    const h = createHarness({ workspaceDir: existingWs, signal: DEEP_BUILD_SIGNAL });

    const outcome = await h.engine.beforeUserTurn({
      botId: "bot-1",
      threadId: "t-existing-direct",
      text: "Debug the deadlock in the order worker and add a regression test",
    });

    expect(outcome.kind).toBe("handled_by_worker");
    expect(h.spawnEphemeralWorker).toHaveBeenCalledTimes(1);
  });

  it("still spawns an isolated worker on an empty workspace after an explicit confirmed plan", async () => {
    const emptyWs = makeTempDir("pacehelm-empty-confirmed-");
    const h = createHarness({
      workspaceDir: emptyWs,
      signal: {
        ...DEEP_BUILD_SIGNAL,
        intentClarity: "ambiguous_needs_plan",
        clarityP: 0.9,
      },
    });

    const t1 = await h.engine.beforeUserTurn({
      botId: "bot-1",
      threadId: "t-empty-plan",
      text: "Scaffold a small REST service",
    });
    expect(t1.planReadOnly).toBe(true);
    h.setExchanges([
      { role: "user", text: "Scaffold a small REST service" },
      { role: "assistant", text: "Proposed plan: create server.ts and tests." },
    ]);
    await h.engine.afterTurn({
      botId: "bot-1",
      threadId: "t-empty-plan",
      ok: true,
      stopped: false,
      replyText: "Proposed plan: create server.ts and tests.",
    });

    h.setSignal({
      ...DEEP_BUILD_SIGNAL,
      planConfirmedP: 0.95,
      clarifyAction: "confirm_and_execute",
    });
    const t2 = await h.engine.beforeUserTurn({
      botId: "bot-1",
      threadId: "t-empty-plan",
      text: "Confirmed, go ahead and start implementing now",
    });

    expect(t2.kind).toBe("handled_by_worker");
    expect(h.spawnEphemeralWorker).toHaveBeenCalledTimes(1);
  });

  it("still spawns an isolated worker on an empty workspace when forceVerify is explicitly true", async () => {
    const emptyWs = makeTempDir("pacehelm-empty-force-verify-");
    const h = createHarness({
      workspaceDir: emptyWs,
      signal: { ...DEEP_BUILD_SIGNAL, forceVerify: true },
    });

    const outcome = await h.engine.beforeUserTurn({
      botId: "bot-1",
      threadId: "t-empty-force",
      text: "Run full sign-off verification build",
    });

    expect(outcome.kind).toBe("handled_by_worker");
    expect(h.spawnEphemeralWorker).toHaveBeenCalledTimes(1);
  });

  it("still spawns an isolated worker on an empty workspace when contextPct is above the fresh-turn threshold", async () => {
    const emptyWs = makeTempDir("pacehelm-empty-nonfresh-");
    const h = createHarness({
      workspaceDir: emptyWs,
      signal: DEEP_BUILD_SIGNAL,
      contextPct: 25,
    });

    const outcome = await h.engine.beforeUserTurn({
      botId: "bot-1",
      threadId: "t-empty-nonfresh",
      text: "Create app.ts and write unit tests",
    });

    expect(outcome.kind).toBe("handled_by_worker");
    expect(h.spawnEphemeralWorker).toHaveBeenCalledTimes(1);
  });
});
