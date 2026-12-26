import { afterEach, describe, expect, it } from "vitest";
import { SessionLifecycleEngine, SessionLifecycleJudgeClient, SessionLifecycleStore } from "../../packages/core/index.ts";
import { MAX_AUTO_FRESH_HISTORY, type AutoFreshBannerMeta } from "../../packages/shared/index.ts";
import { createTempDirTracker } from "./lifecycle-test-helpers.ts";

const temps = createTempDirTracker("pacehelm-wave-a1-");
afterEach(() => temps.cleanup());

function createEngineHarness(options?: {
  getRecentExchanges?: (threadId: string) => Array<{ role: "user" | "assistant"; text: string }>;
  nextTopicShiftP?: () => number;
}) {
  const dir = temps.makeTempDir();
  const store = new SessionLifecycleStore(dir, { flushDebounceMs: 0 });
  let clock = 1_800_000_000_000;
  let dividerSeq = 0;
  const freshDividers: string[] = [];
  const exchanges = options?.getRecentExchanges ?? (() => [
    { role: "user" as const, text: "Earlier task message" },
    { role: "assistant" as const, text: "Earlier task reply" },
  ]);
  const topicShiftP = options?.nextTopicShiftP ?? (() => 0.8);

  const judge = new SessionLifecycleJudgeClient({
    gatewayBaseUrl: () => null,
    gatewayToken: () => null,
    now: () => clock,
    localDecide: async () => ({
      ok: true,
      provider: "test-local",
      answers: {
        intentClarity: { choice: "clear_actionable", pTop: 0.9 },
        topicShift: { p: topicShiftP() },
        needsIsolatedExec: { p: 0.1 },
        taskDifficulty: { choice: "standard", pTop: 0.85 },
        executionKind: { choice: "workspace_build", pTop: 0.9 },
      },
    }),
  });

  const engine = new SessionLifecycleEngine({
    store,
    judge,
    now: () => clock,
    getRecentExchanges: exchanges,
    getContextUsagePct: () => ({ pct: 12, instanceId: "inst-1" }),
    hasWorkspaceDiff: () => false,
    startFresh: () => {
      dividerSeq += 1;
      const id = `div-${dividerSeq}`;
      freshDividers.push(id);
      return { id };
    },
    spawnEphemeralWorker: async () => null,
    sendToWorker: async () => false,
    deleteWorkerTask: () => {},
    appendMainNotice: () => {},
    scheduleWarmCompact: () => {},
    interruptWorker: async () => {},
    replayWithPriorContext: async () => {},
    broadcastState: () => {},
  });

  return {
    dir,
    store,
    engine,
    freshDividers,
    advance: (ms = 1_000) => {
      clock += ms;
      return clock;
    },
  };
}

describe("Wave A-1: auto_fresh gating, calibrated threshold, debounce, and history", () => {
  it("triggers auto_fresh when turnsSinceFreshOrCompact === 0 and recentExchanges >= 2 at calibrated 0.78 threshold", async () => {
    let shiftP = 0.79;
    const h = createEngineHarness({ nextTopicShiftP: () => shiftP });

    // Below calibrated 0.78 threshold stays on current context.
    shiftP = 0.77;
    const below = await h.engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-threshold",
      text: "Switch to a completely unrelated task",
    });
    expect(below.autoFreshDividerId).toBeUndefined();
    expect(h.freshDividers).toHaveLength(0);

    // At 0.79 (>= 0.78) with turnsSinceFreshOrCompact === 0 and >= 2 exchanges, triggers auto_fresh.
    shiftP = 0.79;
    const triggered = await h.engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-threshold",
      text: "Switch to analyzing billing invoice reconciliation",
    });
    expect(triggered.autoFreshDividerId).toBe("div-1");
    expect(triggered.decision?.action).toBe("auto_fresh");
    expect(h.store.getThread("t-threshold").awaitingFirstTurnAfterFresh).toBe(true);
    expect(h.store.getThread("t-threshold").autoFresh?.dividerMessageId).toBe("div-1");
  });

  it("blocks auto_fresh when recentExchanges has fewer than 2 messages even if turnsSinceFreshOrCompact >= 1", async () => {
    let history: Array<{ role: "user" | "assistant"; text: string }> = [];
    const h = createEngineHarness({
      getRecentExchanges: () => history,
      nextTopicShiftP: () => 0.95,
    });
    h.store.patchThread("t-short", { turnsSinceFreshOrCompact: 3 });

    const zero = await h.engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-short",
      text: "First turn with no prior exchanges",
    });
    expect(zero.autoFreshDividerId).toBeUndefined();

    history = [{ role: "user", text: "Only one prior line" }];
    const one = await h.engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-short",
      text: "Second turn with only one exchange",
    });
    expect(one.autoFreshDividerId).toBeUndefined();
    expect(h.freshDividers).toHaveLength(0);
  });

  it("debounces back-to-back auto_fresh with empty or stale host history until a turn settles", async () => {
    let history: Array<{ role: "user" | "assistant"; text: string }> = [
      { role: "user", text: "Old topic A" },
      { role: "assistant", text: "Old answer A" },
    ];
    const h = createEngineHarness({
      getRecentExchanges: () => history,
      nextTopicShiftP: () => 0.92,
    });

    const first = await h.engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-debounce",
      text: "Topic B completely unrelated",
    });
    expect(first.autoFreshDividerId).toBe("div-1");

    // 1. Even if a host returns stale recentExchanges (>= 2) before afterTurn settles, debounce blocks a 2nd auto_fresh.
    const staleRetry = await h.engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-debounce",
      text: "Another message before turn finishes",
    });
    expect(staleRetry.autoFreshDividerId).toBeUndefined();
    expect(h.freshDividers).toHaveLength(1);

    // 2. Empty/truncated history right after auto_fresh also blocks.
    history = [];
    const emptyRetry = await h.engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-debounce",
      text: "Follow-up with truncated history",
    });
    expect(emptyRetry.autoFreshDividerId).toBeUndefined();
    expect(h.freshDividers).toHaveLength(1);

    // 3. Once the turn settles via afterTurn, turnsSinceFreshOrCompact increments and debounce clears.
    await h.engine.afterTurn({
      botId: "b1",
      threadId: "t-debounce",
      ok: true,
      stopped: false,
      replyText: "Handled topic B",
    });
    expect(h.store.getThread("t-debounce").turnsSinceFreshOrCompact).toBe(1);
    expect(h.store.getThread("t-debounce").awaitingFirstTurnAfterFresh).toBe(false);

    history = [
      { role: "user", text: "Topic B completely unrelated" },
      { role: "assistant", text: "Handled topic B" },
    ];
    const second = await h.engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-debounce",
      text: "Topic C completely unrelated",
    });
    expect(second.autoFreshDividerId).toBe("div-2");
    const snap = h.store.getThread("t-debounce");
    expect(snap.autoFresh?.dividerMessageId).toBe("div-2");
    expect(snap.autoFreshHistory?.map((item) => item.dividerMessageId)).toEqual(["div-1", "div-2"]);
  });

  it("debounces immediately after onManualFreshStart and preserves autoFreshHistory while clearing autoFresh", async () => {
    const h = createEngineHarness({ nextTopicShiftP: () => 0.95 });

    const auto = await h.engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-manual",
      text: "Auto-detected new topic",
    });
    expect(auto.autoFreshDividerId).toBe("div-1");

    h.engine.onManualFreshStart("t-manual", "b1");
    const afterManual = h.store.getThread("t-manual");
    expect(afterManual.autoFresh).toBeNull();
    expect(afterManual.awaitingFirstTurnAfterFresh).toBe(true);
    expect(afterManual.autoFreshHistory?.map((item) => item.dividerMessageId)).toEqual(["div-1"]);

    // Even with stale recentExchanges >= 2, auto_fresh must NOT fire immediately after manual fresh start.
    const blocked = await h.engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-manual",
      text: "First message after manual fresh start",
    });
    expect(blocked.autoFreshDividerId).toBeUndefined();
    expect(h.freshDividers).toHaveLength(1);
  });

  it("caps autoFreshHistory at MAX_AUTO_FRESH_HISTORY, syncs undoAutoFresh, and persists across reload", async () => {
    const h = createEngineHarness();
    for (let i = 1; i <= MAX_AUTO_FRESH_HISTORY + 1; i += 1) {
      const banner: AutoFreshBannerMeta = {
        threadId: "t-hist",
        dividerMessageId: `div-${i}`,
        originalUserText: `req-${i}`,
        priorSummary: `summary-${i}`,
        createdAt: h.advance(1_000),
      };
      h.store.setAutoFresh("t-hist", banner);
    }

    const capped = h.store.getThread("t-hist");
    expect(capped.autoFresh?.dividerMessageId).toBe(`div-${MAX_AUTO_FRESH_HISTORY + 1}`);
    expect(capped.autoFreshHistory?.map((item) => item.dividerMessageId)).toEqual([
      "div-2",
      "div-3",
      "div-4",
      "div-5",
      "div-6",
    ]);

    const undone = await h.engine.undoAutoFresh("b1", "t-hist");
    expect(undone.ok).toBe(true);
    expect(undone.snapshot.awaitingFirstTurnAfterFresh).toBe(false);
    expect(undone.snapshot.autoFresh?.undone).toBe(true);
    expect(undone.snapshot.autoFreshHistory?.at(-1)?.undone).toBe(true);
    expect(undone.snapshot.autoFreshHistory?.at(0)?.undone).toBeUndefined();

    await h.store.flush();
    const reloaded = new SessionLifecycleStore(h.dir);
    const reloadedSnap = reloaded.getThread("t-hist");
    expect(reloadedSnap.autoFreshHistory?.map((item) => item.dividerMessageId)).toEqual([
      "div-2",
      "div-3",
      "div-4",
      "div-5",
      "div-6",
    ]);
    expect(reloadedSnap.autoFreshHistory?.at(-1)?.undone).toBe(true);
  });
});
