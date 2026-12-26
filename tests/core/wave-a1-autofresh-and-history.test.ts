import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  collectSessionLifecycleContext,
  SessionLifecycleEngine,
  SessionLifecycleJudgeClient,
  SessionLifecycleStore,
} from "../../packages/core/index.ts";
import { MAX_AUTO_FRESH_HISTORY, type AutoFreshBannerMeta } from "../../packages/shared/index.ts";
import { createTempDirTracker } from "./lifecycle-test-helpers.ts";

const temps = createTempDirTracker("pacehelm-wave-a1-");
afterEach(() => temps.cleanup());

function createEngineHarness(options?: {
  getRecentExchanges?: (threadId: string) => Array<{ role: "user" | "assistant"; text: string }>;
  nextTopicShiftP?: () => number;
  nextPhaseCompletedP?: () => number;
  getContextUsagePct?: (botId: string, threadId: string) => { pct: number | null; tokens?: number; instanceId?: string };
  replayWithPriorContext?: (input: { botId: string; threadId: string; text: string }) => Promise<void>;
}) {
  const dir = temps.makeTempDir();
  const store = new SessionLifecycleStore(dir, { flushDebounceMs: 0 });
  let clock = 1_800_000_000_000;
  let dividerSeq = 0;
  const freshDividers: string[] = [];
  const replayedPrompts: string[] = [];
  const exchanges = options?.getRecentExchanges ?? (() => [
    { role: "user" as const, text: "Earlier task message" },
    { role: "assistant" as const, text: "Earlier task reply" },
  ]);
  const topicShiftP = options?.nextTopicShiftP ?? (() => 0.8);
  const phaseCompletedP = options?.nextPhaseCompletedP ?? (() => 0.1);

  const judge = new SessionLifecycleJudgeClient({
    gatewayBaseUrl: () => null,
    gatewayToken: () => null,
    now: () => clock,
    ...(options?.nextPhaseCompletedP
      ? {
          signalProvider: {
            resolvePostTurnPhaseCompleted: async () => ({
              phaseCompletedP: phaseCompletedP(),
              layer: "layer1a_edge" as const,
            }),
          },
        }
      : {}),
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
    getContextUsagePct: options?.getContextUsagePct ?? (() => ({ pct: 12, instanceId: "inst-1" })),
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
    replayWithPriorContext: async (input) => {
      replayedPrompts.push(input.text);
      if (options?.replayWithPriorContext) {
        await options.replayWithPriorContext(input);
      }
    },
    broadcastState: () => {},
  });

  return {
    dir,
    store,
    engine,
    freshDividers,
    replayedPrompts,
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

  it("guards undoAutoFresh against re-entrant and prefixed async replays (P1-1)", async () => {
    for (const turnsBeforeUndo of [0, 1]) {
      let engineRef: SessionLifecycleEngine | null = null;
      const h = createEngineHarness({
        nextTopicShiftP: () => 0.85,
        replayWithPriorContext: async (input) => {
          await engineRef!.beforeUserTurn({
            botId: input.botId,
            threadId: input.threadId,
            text: input.text,
          });
        },
      });
      engineRef = h.engine;
      const threadId = `t-undo-${turnsBeforeUndo}`;

      const first = await h.engine.beforeUserTurn({
        botId: "b1",
        threadId,
        text: "Original topic switch",
      });
      expect(first.autoFreshDividerId).toBe("div-1");

      if (turnsBeforeUndo === 1) {
        await h.engine.afterTurn({
          botId: "b1",
          threadId,
          ok: true,
          stopped: false,
          replyText: "First reply settled",
        });
        expect(h.store.getThread(threadId).turnsSinceFreshOrCompact).toBe(1);
      }

      const undone = await h.engine.undoAutoFresh("b1", threadId);
      expect(undone.ok).toBe(true);
      expect(h.freshDividers).toEqual(["div-1"]);
      expect(undone.snapshot.autoFresh?.dividerMessageId).toBe("div-1");
      expect(undone.snapshot.autoFresh?.undone).toBe(true);
      expect(undone.snapshot.autoFresh?.originalUserText).toBe("Original topic switch");
      expect(undone.snapshot.autoFreshHistory?.map((item) => item.dividerMessageId)).toEqual(["div-1"]);

      // Also verify async queued replay carrying the restored-context prefix does not double-trigger.
      const queuedReplay = await h.engine.beforeUserTurn({
        botId: "b1",
        threadId,
        text: "[Prior context restored by user]\nUser: Earlier\n\n[Request]\nOriginal topic switch",
      });
      expect(queuedReplay.autoFreshDividerId).toBeUndefined();
      expect(h.freshDividers).toEqual(["div-1"]);
    }

    // Empty priorSummary re-entrant replay is protected by skipAutoFreshOnceTokens as well.
    let emptyRef: SessionLifecycleEngine | null = null;
    const hEmpty = createEngineHarness({
      nextTopicShiftP: () => 0.9,
      replayWithPriorContext: async (input) => {
        await emptyRef!.beforeUserTurn({
          botId: input.botId,
          threadId: input.threadId,
          text: input.text,
        });
      },
    });
    emptyRef = hEmpty.engine;
    hEmpty.store.setAutoFresh("t-empty-summary", {
      threadId: "t-empty-summary",
      dividerMessageId: "div-1",
      originalUserText: "Raw request without prior summary",
      priorSummary: "",
      createdAt: hEmpty.advance(),
    });
    hEmpty.store.patchThread("t-empty-summary", { turnsSinceFreshOrCompact: 1, awaitingFirstTurnAfterFresh: false });
    const emptyUndone = await hEmpty.engine.undoAutoFresh("b1", "t-empty-summary");
    expect(emptyUndone.ok).toBe(true);
    expect(hEmpty.freshDividers).toHaveLength(0);
    expect(emptyUndone.snapshot.autoFresh?.dividerMessageId).toBe("div-1");
    expect(emptyUndone.snapshot.autoFresh?.undone).toBe(true);
  });

  it("allows auto_fresh after warm_compact while preserving legacy snapshot debounce (P2-1)", async () => {
    const h = createEngineHarness({
      nextTopicShiftP: () => 0.92,
      nextPhaseCompletedP: () => 0.9,
      getContextUsagePct: () => ({ pct: 40, instanceId: "inst-1" }),
    });

    const first = await h.engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-compact",
      text: "Switch to task B",
    });
    expect(first.autoFreshDividerId).toBe("div-1");

    await h.engine.afterTurn({
      botId: "b1",
      threadId: "t-compact",
      ok: true,
      stopped: false,
      replyText: "Completed task B",
    });
    const afterCompact = h.store.getThread("t-compact");
    expect(afterCompact.turnsSinceFreshOrCompact).toBe(0);
    expect(afterCompact.awaitingFirstTurnAfterFresh).toBe(false);
    expect(afterCompact.autoFresh?.dividerMessageId).toBe("div-1");
    expect(afterCompact.autoFresh?.undone).toBeUndefined();

    const second = await h.engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-compact",
      text: "Switch to task C",
    });
    expect(second.autoFreshDividerId).toBe("div-2");

    // Legacy snapshot without awaitingFirstTurnAfterFresh and active autoFresh still debounces.
    const legacyDir = temps.makeTempDir();
    mkdirSync(join(legacyDir, "session-lifecycle"), { recursive: true });
    writeFileSync(
      join(legacyDir, "session-lifecycle", "state.json"),
      JSON.stringify({
        threads: {
          "t-legacy": {
            threadId: "t-legacy",
            phase: "direct",
            clarifyingRounds: 0,
            turnsSinceFreshOrCompact: 0,
            autoFresh: {
              threadId: "t-legacy",
              dividerMessageId: "div-legacy",
              originalUserText: "Legacy switch",
              priorSummary: "Old",
              createdAt: 100,
            },
          },
        },
      }),
      "utf8",
    );
    const legacyStore = new SessionLifecycleStore(legacyDir, { flushDebounceMs: 0 });
    const legacyJudge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => null,
      gatewayToken: () => null,
      localDecide: async () => ({
        ok: true,
        provider: "test-local",
        answers: {
          intentClarity: { choice: "clear_actionable", pTop: 0.9 },
          topicShift: { p: 0.95 },
          needsIsolatedExec: { p: 0.1 },
          taskDifficulty: { choice: "standard", pTop: 0.85 },
          executionKind: { choice: "workspace_build", pTop: 0.9 },
        },
      }),
    });
    const legacyEngine = new SessionLifecycleEngine({
      store: legacyStore,
      judge: legacyJudge,
      getRecentExchanges: () => [
        { role: "user", text: "Legacy Q" },
        { role: "assistant", text: "Legacy A" },
      ],
      getContextUsagePct: () => ({ pct: 10, instanceId: "inst-1" }),
      hasWorkspaceDiff: () => false,
      startFresh: () => ({ id: "should-not-spawn" }),
      spawnEphemeralWorker: async () => null,
      sendToWorker: async () => false,
      deleteWorkerTask: () => {},
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastState: () => {},
    });
    const legacyBlocked = await legacyEngine.beforeUserTurn({
      botId: "b1",
      threadId: "t-legacy",
      text: "Follow-up before first turn settles",
    });
    expect(legacyBlocked.autoFreshDividerId).toBeUndefined();
  });

  it("resolves autoFreshUndone by messageId from autoFresh and autoFreshHistory (P2-2)", () => {
    const div1: AutoFreshBannerMeta = {
      threadId: "t-eval",
      dividerMessageId: "div-1",
      originalUserText: "One",
      priorSummary: "S0",
      createdAt: 1,
      undone: false,
    };
    const div2: AutoFreshBannerMeta = {
      threadId: "t-eval",
      dividerMessageId: "div-2",
      originalUserText: "Two",
      priorSummary: "S1",
      createdAt: 2,
    };
    const div3: AutoFreshBannerMeta = {
      threadId: "t-eval",
      dividerMessageId: "div-3",
      originalUserText: "Three",
      priorSummary: "S2",
      createdAt: 3,
      undone: true,
    };
    const baseInput = {
      appVersion: "0.3.0",
      releaseVersion: "0.3.0",
      driverKind: "codex",
      model: "gpt-4.1",
      place: "local",
      targetKind: "auto_fresh" as const,
      contextMode: "metadata_only" as const,
      recentExchanges: [],
    };
    const snapshot = {
      threadId: "t-eval",
      phase: "direct" as const,
      clarifyingRounds: 0,
      turnsSinceFreshOrCompact: 1,
      autoFresh: div3,
      autoFreshHistory: [div1, div2, div3],
    };

    const histActive = collectSessionLifecycleContext({ ...baseInput, snapshot, messageId: "div-2" }) as {
      meta: { messageId?: string };
      lifecycle: { autoFreshUndone: boolean | null };
    };
    expect(histActive.meta.messageId).toBe("div-2");
    expect(histActive.lifecycle.autoFreshUndone).toBe(false);

    const latestUndone = collectSessionLifecycleContext({ ...baseInput, snapshot, messageId: "div-3" }) as {
      lifecycle: { autoFreshUndone: boolean | null };
    };
    expect(latestUndone.lifecycle.autoFreshUndone).toBe(true);

    const manualSnap = { ...snapshot, autoFresh: null };
    const afterManual = collectSessionLifecycleContext({ ...baseInput, snapshot: manualSnap, messageId: "div-1" }) as {
      lifecycle: { autoFreshUndone: boolean | null };
    };
    expect(afterManual.lifecycle.autoFreshUndone).toBe(false);

    const afterManualUndone = collectSessionLifecycleContext({ ...baseInput, snapshot: manualSnap, messageId: "div-3" }) as {
      lifecycle: { autoFreshUndone: boolean | null };
    };
    expect(afterManualUndone.lifecycle.autoFreshUndone).toBe(true);

    const missing = collectSessionLifecycleContext({ ...baseInput, snapshot, messageId: "div-missing" }) as {
      lifecycle: { autoFreshUndone: boolean | null };
    };
    expect(missing.lifecycle.autoFreshUndone).toBeNull();

    const omitted = collectSessionLifecycleContext({ ...baseInput, snapshot }) as {
      lifecycle: { autoFreshUndone: boolean | null };
    };
    expect(omitted.lifecycle.autoFreshUndone).toBe(true);
  });

  it("skips malformed prev.autoFresh migration and deduplicates loaded autoFreshHistory by dividerMessageId (P3-2)", () => {
    const dir = temps.makeTempDir();
    mkdirSync(join(dir, "session-lifecycle"), { recursive: true });
    writeFileSync(
      join(dir, "session-lifecycle", "state.json"),
      JSON.stringify({
        threads: {
          "t-malformed": {
            threadId: "t-malformed",
            phase: "direct",
            clarifyingRounds: 0,
            turnsSinceFreshOrCompact: 0,
            autoFresh: { broken: true },
          },
          "t-dup": {
            threadId: "t-dup",
            phase: "direct",
            clarifyingRounds: 0,
            turnsSinceFreshOrCompact: 0,
            autoFreshHistory: [
              {
                threadId: "t-dup",
                dividerMessageId: "dup-1",
                originalUserText: "Old dup",
                priorSummary: "S0",
                createdAt: 10,
              },
              {
                threadId: "t-dup",
                dividerMessageId: "div-2",
                originalUserText: "Middle",
                priorSummary: "S1",
                createdAt: 20,
              },
              {
                threadId: "t-dup",
                dividerMessageId: "dup-1",
                originalUserText: "New dup",
                priorSummary: "S2",
                createdAt: 30,
                undone: true,
              },
            ],
          },
        },
      }),
      "utf8",
    );

    const store = new SessionLifecycleStore(dir, { flushDebounceMs: 0 });
    store.patchThread("t-malformed", { autoFresh: null });
    expect(store.getThread("t-malformed").autoFreshHistory).toBeUndefined();

    const validNext: AutoFreshBannerMeta = {
      threadId: "t-malformed",
      dividerMessageId: "div-clean",
      originalUserText: "Clean",
      priorSummary: "S",
      createdAt: 40,
    };
    store.setAutoFresh("t-malformed", validNext);
    expect(store.getThread("t-malformed").autoFreshHistory?.map((item) => item.dividerMessageId)).toEqual(["div-clean"]);

    const dupHistory = store.getThread("t-dup").autoFreshHistory;
    expect(dupHistory?.map((item) => item.dividerMessageId)).toEqual(["div-2", "dup-1"]);
    expect(dupHistory?.at(-1)?.originalUserText).toBe("New dup");
    expect(dupHistory?.at(-1)?.undone).toBe(true);
  });
});
