import { describe, expect, it } from "vitest";
import {
  AG_UI_COMPARE_CONTRACT_VERSION,
  AgUiEventSchema,
  AgUiRunInputSchema,
  applyJsonPatch,
  COMPARE_REPLAY_SCENARIOS,
  CompareLaneStateSchema,
  CompareProviderUsageSchema,
  encodeAgUiSseEvent,
  parseAgUiSseChunk,
  PROVIDER_USAGE_SOURCE_NOTE,
  type AgUiEvent,
} from "../../packages/ag-ui/index.ts";

describe("packages/ag-ui event codec and JSON patch", () => {
  it("round-trips AG-UI SSE events across chunk boundaries, CRLF, comments, and malformed frames", () => {
    const events: AgUiEvent[] = [
      { type: "RUN_STARTED", threadId: "t1", runId: "r1" },
      {
        type: "STATE_SNAPSHOT",
        snapshot: { lane: "pacehelm", readOnly: true, modelCalled: false },
      },
      { type: "TEXT_MESSAGE_START", messageId: "m1", role: "assistant" },
      { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "line1\nline2" },
      { type: "TEXT_MESSAGE_END", messageId: "m1" },
      {
        type: "STATE_DELTA",
        delta: [{ op: "replace", path: "/modelCalled", value: true }],
      },
      { type: "CUSTOM", name: "notice", value: { ok: true } },
      { type: "RUN_FINISHED", threadId: "t1", runId: "r1" },
    ];

    const stream = [
      ": keepalive comment\r\n\r\n",
      encodeAgUiSseEvent(events[0]).replaceAll("\n", "\r\n"),
      "data: {not-valid-json}\n\n",
      "data: [DONE]\n\n",
      ...events.slice(1).map((ev) => encodeAgUiSseEvent(ev)),
    ].join("");

    const mid = Math.floor(stream.length / 2);
    const first = parseAgUiSseChunk(stream.slice(0, mid));
    const second = parseAgUiSseChunk(`${first.rest}${stream.slice(mid)}`);

    expect(second.rest).toBe("");
    expect([...first.events, ...second.events]).toEqual(events);
  });

  it("validates AgUiRunInput strictly and rejects unknown forwardedProps", () => {
    expect(AG_UI_COMPARE_CONTRACT_VERSION).toBe("ag-ui-compare-v1");
    expect(
      AgUiRunInputSchema.safeParse({
        threadId: "t1",
        runId: "r1",
        messages: [{ role: "user", content: "hello" }],
        forwardedProps: { lane: "pacehelm", providerId: "openai" },
      }).success,
    ).toBe(true);

    expect(
      AgUiRunInputSchema.safeParse({
        threadId: "t1",
        runId: "r1",
        messages: [{ role: "user", content: "hello" }],
        forwardedProps: { lane: "pacehelm", apiKey: "sk-should-not-exist" },
      }).success,
    ).toBe(false);

    expect(
      AgUiRunInputSchema.safeParse({
        threadId: "t1",
        runId: "r1",
        messages: [{ role: "user", content: "hello" }],
        forwardedProps: {
          lane: "raw",
          pairId: "pair-1",
          taskId: "task:alpha_1",
          trialId: "trial.2",
        },
      }).success,
    ).toBe(true);

    expect(
      AgUiRunInputSchema.safeParse({
        threadId: "t1",
        runId: "r1",
        messages: [{ role: "user", content: "hello" }],
        forwardedProps: { pairId: "../bad/id" },
      }).success,
    ).toBe(false);

    expect(
      CompareProviderUsageSchema.safeParse({
        inputTokens: 100,
        outputTokens: 20,
        totalInputTokens: 150,
        uncachedInputTokens: 50,
        cachedInputTokens: 60,
        cacheWriteInputTokens: 40,
        cacheWriteBreakdown: { ephemeral5mTokens: 30, ephemeral1hTokens: 10 },
        toolUsePromptTokens: 12,
        reasoningOutputTokens: 5,
        canonicalOutputTokens: 25,
        canonicalTotalTokens: 187,
        cacheHitRate: 0.4,
        usageSemantics: "exclusive_input_tokens",
        sourceNote: PROVIDER_USAGE_SOURCE_NOTE,
      }).success,
    ).toBe(true);
  });

  it("validates forwardedProps.model against CLI flag injection and invalid characters", () => {
    for (const validModel of [
      "gpt-4.1-mini",
      "openai/gpt-4.1-mini",
      "qwen2.5-coder:7b",
      "hf.co/org/model:Q4_K_M",
      "claude-sonnet-4-20250514",
    ]) {
      expect(
        AgUiRunInputSchema.safeParse({
          threadId: "t1",
          runId: "r1",
          messages: [{ role: "user", content: "hello" }],
          forwardedProps: { lane: "raw", providerId: "openai", model: validModel },
        }).success,
      ).toBe(true);
    }

    for (const badModel of [
      "--permission-mode=bypass",
      "-m",
      "gpt 4",
      "gpt-4\n--flag",
      "foo;id",
      "a$(b)",
      "a|b",
      "m".repeat(129),
    ]) {
      expect(
        AgUiRunInputSchema.safeParse({
          threadId: "t1",
          runId: "r1",
          messages: [{ role: "user", content: "hello" }],
          forwardedProps: { lane: "raw", providerId: "openai", model: badModel },
        }).success,
      ).toBe(false);
    }
  });

  it("applies RFC 6902 patch ops immutably and blocks prototype pollution keys", () => {
    const initial = { modelCalled: false, nested: { tier: "fast" }, removeMe: 1 };
    const next = applyJsonPatch(initial, [
      { op: "replace", path: "/modelCalled", value: true },
      { op: "replace", path: "/nested/tier", value: "flagship" },
      { op: "add", path: "/providerUsage/totalTokens", value: 42 },
      { op: "remove", path: "/removeMe" },
    ]);

    expect(initial.modelCalled).toBe(false);
    expect(initial.nested.tier).toBe("fast");
    expect(next).toEqual({
      modelCalled: true,
      nested: { tier: "flagship" },
      providerUsage: { totalTokens: 42 },
    });

    for (const badPath of ["/__proto__/polluted", "/constructor/prototype/x", "/a/prototype/b", "no-slash", "/a//b"]) {
      expect(() => applyJsonPatch({}, [{ op: "add", path: badPath, value: true }])).toThrow();
    }
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });
});

describe("packages/ag-ui synthetic replay scenarios", () => {
  it("provides 3 bilingual scenarios in the agreed order with valid isomorphic AG-UI event streams", () => {
    expect(COMPARE_REPLAY_SCENARIOS.map((s) => s.id)).toEqual([
      "ambiguous-bug-clarify",
      "mixed-difficulty-routing",
      "mid-thread-topic-shift-and-undo",
    ]);

    for (const scenario of COMPARE_REPLAY_SCENARIOS) {
      expect(scenario.provenance).toBe("synthetic");
      expect(scenario.modelCalled).toBe(false);
      expect(scenario.packageVersion).toBe("0.5.5");
      expect(scenario.badge.en).toBe("Example replay · no model was called");
      expect(scenario.badge.zhHans).toBe("预置回放 · 未调用模型");
      expect(scenario.turns).toHaveLength(2);

      for (const turn of scenario.turns) {
        for (const lang of ["en", "zhHans"] as const) {
          for (const lane of ["raw", "pacehelm"] as const) {
            const events = turn.events[lang][lane];
            expect(events[0]?.type).toBe("RUN_STARTED");
            expect(events.at(-1)?.type).toBe("RUN_FINISHED");

            for (const ev of events) {
              expect(AgUiEventSchema.safeParse(ev).success).toBe(true);
              if (ev.type === "STATE_SNAPSHOT") {
                const state = CompareLaneStateSchema.parse(ev.snapshot);
                expect(state.lane).toBe(lane);
                expect(state.provenance).toBe("synthetic");
                expect(state.modelCalled).toBe(false);
                expect(state.providerUsage).toBeNull();
                expect(state.durationMs).toBeNull();
              }
            }
          }
        }
      }
    }
  });

  it("shows both topic-shift split with Undo and related follow-up staying in-thread in scenario 3", () => {
    const scenario3 = COMPARE_REPLAY_SCENARIOS[2];
    const turn1Snap = scenario3.turns[0].events.en.pacehelm.find((ev) => ev.type === "STATE_SNAPSHOT");
    const turn2Snap = scenario3.turns[1].events.en.pacehelm.find((ev) => ev.type === "STATE_SNAPSHOT");

    expect(turn1Snap?.type).toBe("STATE_SNAPSHOT");
    expect(turn2Snap?.type).toBe("STATE_SNAPSHOT");
    if (turn1Snap?.type === "STATE_SNAPSHOT" && turn2Snap?.type === "STATE_SNAPSHOT") {
      expect(turn1Snap.snapshot.action).toBe("auto_fresh");
      expect(turn1Snap.snapshot.freshStarted).toBe(true);
      expect(turn1Snap.snapshot.canUndoFresh).toBe(true);
      expect(turn2Snap.snapshot.action).toBe("passthrough");
      expect(turn2Snap.snapshot.freshStarted).toBe(false);
      expect(turn2Snap.snapshot.contextBoundary).toBe("same_thread");
    }
  });

  it("contains no fabricated savings percentages, multipliers, or win/loss scores", () => {
    const serialized = JSON.stringify(COMPARE_REPLAY_SCENARIOS);
    expect(serialized).not.toMatch(/\d+(?:\.\d+)?%/);
    expect(serialized).not.toMatch(/\d+(?:\.\d+)?x\s*(?:faster|cheaper|savings)/i);
    expect(serialized).not.toMatch(/winner|score\s*:/i);
  });
});
