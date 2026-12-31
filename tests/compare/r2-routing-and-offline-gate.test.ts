import { describe, expect, it } from "vitest";
import type { AgUiEvent } from "../../packages/ag-ui/index.ts";
import {
  buildCompareCatalogModels,
  classifyCompareTurnDeterministically,
  classifyCompareTurnWithCertainty,
  computeTopicShiftProbability,
  detectLocalProviders,
  DualCompareRunner,
  extractValidJudgeJsonText,
  fuseCompareJudgeDecisions,
  type CompareProviderAdapter,
} from "../../packages/compare/index.ts";
import { redactSensitiveText, type LifecyclePhase } from "../../packages/shared/contracts.ts";
import type { BriefExchange } from "../../packages/core/index.ts";

function findSnapshot(events: readonly AgUiEvent[]) {
  const snap = events.find((e) => e.type === "STATE_SNAPSHOT");
  if (!snap || snap.type !== "STATE_SNAPSHOT") {
    throw new Error("Missing STATE_SNAPSHOT event");
  }
  return snap.snapshot;
}

function findTelemetry(events: readonly AgUiEvent[]) {
  const ev = events.find(
    (e) => e.type === "CUSTOM" && e.name === "pacehelm.compare.telemetry",
  );
  if (!ev || ev.type !== "CUSTOM") {
    throw new Error("Missing pacehelm.compare.telemetry event");
  }
  return ev.value as Record<string, unknown>;
}

async function runPaceHelmTurn(
  runner: DualCompareRunner,
  provider: CompareProviderAdapter,
  threadId: string,
  runId: string,
  content: string,
  model = "gpt-5",
  secrets: readonly string[] = [],
): Promise<AgUiEvent[]> {
  const events: AgUiEvent[] = [];
  await runner.runLane({
    lane: "pacehelm",
    input: {
      threadId,
      runId,
      messages: [{ role: "user", content }],
      forwardedProps: { model },
    },
    provider,
    signal: AbortSignal.timeout(5_000),
    onEvent: (e) => events.push(e),
    secrets,
  });
  return events;
}

async function verifyInteractiveDnhAndClarify(
  runner: DualCompareRunner,
  provider: CompareProviderAdapter,
  prefix: string,
): Promise<void> {
  await runPaceHelmTurn(
    runner,
    provider,
    `${prefix}-dnh`,
    "d1",
    "Ask me two quick setup questions, database first and auth second, then give a one-line heading.",
  );
  await runPaceHelmTurn(runner, provider, `${prefix}-dnh`, "d2", "1. PostgreSQL\n2. JWT");
  const dnhT3 = await runPaceHelmTurn(
    runner,
    provider,
    `${prefix}-dnh`,
    "d3",
    'The heading helper fails. Complete Python code: `def heading(db, auth): return db + " / " + auth.lower` raises TypeError: can only concatenate str to str. Keep lowercase auth. Give the one-line fix and our example output.',
  );
  expect(findSnapshot(dnhT3).freshStarted).toBe(false);

  await runPaceHelmTurn(runner, provider, `${prefix}-clarify`, "c1", "Can you add a weekly usage report for our team?");
  const clarifyT2 = await runPaceHelmTurn(
    runner,
    provider,
    `${prefix}-clarify`,
    "c2",
    "Go ahead with a standalone Python function countActive(rows, day). Each row is (uid, date). Count distinct users. Return just the code.",
  );
  expect(findSnapshot(clarifyT2).phase).toBe("direct");
  expect(findSnapshot(clarifyT2).action).toBe("exit_clarifying_direct");
  expect(findSnapshot(clarifyT2).freshStarted).toBe(false);
}

function createMockHttpPoolProvider(options: {
  id: string;
  label: string;
  models?: string[];
  judgeResponse: Record<string, unknown>;
  onJudge?: (input: { content: string; maxTokens: number }) => void;
  onMain?: (input: { model: string; prompt: string }) => string;
}): CompareProviderAdapter {
  const defaultModels = options.models ?? ["gpt-5", "gpt-5-mini"];
  return {
    descriptor: {
      id: options.id,
      label: options.label,
      kind: "openai-compatible",
      available: true,
      defaultModel: defaultModels[0]!,
      models: defaultModels,
      transport: "http",
    },
    async runTurn(input) {
      if (input.threadId.endsWith("-judge")) {
        options.onJudge?.({
          content: input.messages[0]?.content ?? "",
          maxTokens: input.maxTokens ?? 0,
        });
        return {
          text: JSON.stringify(options.judgeResponse),
          modelLabel: input.model ?? "gpt-5-mini",
          durationMs: 2,
          providerUsage: null,
        };
      }
      const prompt = input.messages.at(-1)?.content ?? "";
      const reply = options.onMain
        ? options.onMain({ model: input.model ?? "", prompt })
        : "ok";
      return {
        text: reply,
        modelLabel: input.model ?? "gpt-5",
        responseModel: input.model ?? "gpt-5",
        effortRequested: input.effort ?? null,
        effortApplied: Boolean(input.effort),
        durationMs: 2,
        providerUsage: null,
      };
    },
  };
}

describe("R2 compare routing protections, fusion, telemetry, and failed-turn retention", () => {
  it("prevents broad words inside code/signatures from triggering clarify and exits cleanly on closure", () => {
    const codeTurn = classifyCompareTurnWithCertainty({
      message: "Helper `parse(auth, billing, platform)` throws TypeError: cannot read property 'id'. Give a one-line fix.",
      phase: "direct",
      recentExchanges: [],
    });
    expect(codeTurn.verdict.intentClarity).not.toBe("ambiguous_needs_plan");
    expect(codeTurn.specScore).toBeGreaterThanOrEqual(3);

    const closed = classifyCompareTurnWithCertainty({
      message: "Implement `dedupe(items) -> list` keeping first occurrence and include a tiny test with empty input.",
      phase: "clarifying",
      recentExchanges: [
        { role: "user", text: "Add a shared helper to our repo" },
        { role: "assistant", text: "1. Signature? 2. Edge cases?" },
      ],
    });
    expect(closed.verdict.clarifyAction).toBe("exit_to_direct");

    const answered = classifyCompareTurnDeterministically({
      message: "1. JSON output\n2. Skip deleted rows",
      phase: "clarifying",
      recentExchanges: [
        { role: "user", text: "Build an export script for our backend" },
        { role: "assistant", text: "1. Output format?\n2. Deleted rows handling?" },
      ],
    });
    expect(answered.clarifyAction).toBe("exit_to_direct");

    const delegated = classifyCompareTurnDeterministically({
      message: "Use sensible defaults and finish it.",
      phase: "clarifying",
      recentExchanges: [
        { role: "user", text: "Add reporting for our team" },
        { role: "assistant", text: "What cadence and columns?" },
      ],
    });
    expect(delegated.clarifyAction).toBe("exit_to_direct");
  });

  it("applies safety-asymmetric fusion without allowing weak judges to undo vetoes or downgrade deep_reasoning", () => {
    const vetoed = classifyCompareTurnWithCertainty({
      message: "Use G1 and H1 for those limits instead.",
      phase: "direct",
      recentExchanges: [
        { role: "user", text: "How do I count rows in A1:A20 matching two numeric limits?" },
        { role: "assistant", text: "Use a conditional aggregation referencing the lower and upper cell limits." },
      ],
    });
    expect(vetoed.vetoAutoFresh).toBe(true);
    const fusedVeto = fuseCompareJudgeDecisions(
      vetoed,
      JSON.stringify({
        intentClarity: "ambiguous_needs_plan",
        clarityP: 0.99,
        topicShiftP: 0.99,
        taskDifficulty: "trivial",
        taskDifficultyP: 0.99,
      }),
    );
    expect(fusedVeto.verdict.topicShiftP).toBeLessThanOrEqual(0.15);
    expect(fusedVeto.verdict.intentClarity).not.toBe("ambiguous_needs_plan");

    const deep = classifyCompareTurnWithCertainty({
      message:
        "Two replicas apply queued events: check version -> write row -> emit ack. A replica can stall after checking version and resume later. Show a conflicting interleaving and a minimal reliable fix.",
      phase: "direct",
      recentExchanges: [],
    });
    expect(deep.verdict.taskDifficulty).toBe("deep_reasoning");
    const fusedDeep = fuseCompareJudgeDecisions(
      deep,
      JSON.stringify({
        intentClarity: "ambiguous_needs_plan",
        clarityP: 0.95,
        topicShiftP: 0.9,
        taskDifficulty: "trivial",
        taskDifficultyP: 0.95,
      }),
    );
    expect(fusedDeep.verdict.taskDifficulty).toBe("deep_reasoning");
    expect(fusedDeep.verdict.intentClarity).toBe("clear_actionable");

    const escalated = classifyCompareTurnWithCertainty({
      message: "Evaluate caching choices for a read-heavy catalog with bursty updates.",
      phase: "direct",
      recentExchanges: [],
    });
    expect(escalated.certainty).not.toBe("high");
    const fusedEsc = fuseCompareJudgeDecisions(
      escalated,
      JSON.stringify({
        intentClarity: "clear_actionable",
        clarityP: 0.85,
        topicShiftP: 0.05,
        taskDifficulty: "complex",
        taskDifficultyP: 0.86,
      }),
    );
    expect(fusedEsc.llmUsed).toBe(true);
    expect(fusedEsc.verdict.taskDifficulty).toBe("complex");
  });

  it("promotes balanced active model to flagship only inside multi-tier vendor pools lacking a named flagship", () => {
    const promoted = buildCompareCatalogModels(
      {
        id: "pool",
        label: "Vendor Pool",
        kind: "openai-compatible",
        available: true,
        defaultModel: "alpha/zeta-7",
        models: ["alpha/zeta-7", "alpha/zeta-7-flash"],
        transport: "http",
      },
      "alpha/zeta-7",
    );
    expect(promoted.find((m) => m.id === "alpha/zeta-7")?.tier).toBe("flagship");
    expect(promoted.find((m) => m.id === "alpha/zeta-7-flash")?.tier).toBe("fast");

    const unchangedSingle = buildCompareCatalogModels(
      {
        id: "pool",
        label: "Single Pool",
        kind: "openai-compatible",
        available: true,
        defaultModel: "alpha/zeta-7",
        models: ["alpha/zeta-7"],
        transport: "http",
      },
      "alpha/zeta-7",
    );
    expect(unchangedSingle.find((m) => m.id === "alpha/zeta-7")?.tier).toBe("balanced");

    const unchangedHasFlagship = buildCompareCatalogModels(
      {
        id: "pool",
        label: "Full Pool",
        kind: "openai-compatible",
        available: true,
        defaultModel: "openai/gpt-4.1",
        models: ["openai/gpt-5", "openai/gpt-4.1", "openai/gpt-5-mini"],
        transport: "http",
      },
      "openai/gpt-4.1",
    );
    expect(unchangedHasFlagship.find((m) => m.id === "openai/gpt-4.1")?.tier).toBe("balanced");
    expect(unchangedHasFlagship.find((m) => m.id === "openai/gpt-5")?.tier).toBe("flagship");
  });

  it("retains failed-turn placeholders in both lanes, applies deep_reasoning timeout ceiling, and avoids redacting SQL placeholders", async () => {
    expect(redactSensitiveText("SELECT * FROM sessions WHERE lease_token = :tok_name")).toContain(":tok_name");
    expect(redactSensitiveText("API_TOKEN=${MY_ENV_VAR}")).toContain("${MY_ENV_VAR}");
    expect(redactSensitiveText("OPENAI_API_KEY=sk-real-secret-value-123456")).toBe(
      "OPENAI_API_KEY=[REDACTED]",
    );

    const seenMessages: number[] = [];
    const seenTimeouts: number[] = [];
    let shouldFail = true;
    const provider: CompareProviderAdapter = {
      descriptor: {
        id: "pool",
        label: "Pool",
        kind: "openai-compatible",
        available: true,
        defaultModel: "alpha/zeta-7",
        models: ["alpha/zeta-7", "alpha/zeta-7-flash"],
        transport: "http",
      },
      async runTurn(input) {
        seenMessages.push(input.messages.length);
        seenTimeouts.push(input.timeoutMs);
        if (shouldFail) {
          throw new Error("upstream timeout");
        }
        return {
          text: "recovered",
          modelLabel: input.model ?? "alpha/zeta-7",
          responseModel: input.model ?? "alpha/zeta-7",
          effortRequested: input.effort ?? null,
          effortApplied: Boolean(input.effort),
          durationMs: 5,
          providerUsage: null,
        };
      },
    };

    const runner = new DualCompareRunner({ providerTimeoutMs: 60_000, enableHttpModelJudge: false });
    try {
      const failRaw: AgUiEvent[] = [];
      await runner.runLane({
        lane: "raw",
        input: { threadId: "err-raw", runId: "r1", messages: [{ role: "user", content: "first q" }] },
        provider,
        signal: AbortSignal.timeout(5_000),
        onEvent: (e) => failRaw.push(e),
        secrets: [],
      });
      expect(failRaw.some((e) => e.type === "RUN_ERROR")).toBe(true);

      const failPh: AgUiEvent[] = [];
      await runner.runLane({
        lane: "pacehelm",
        input: {
          threadId: "err-ph",
          runId: "p1",
          messages: [
            {
              role: "user",
              content:
                "Two workers handle one queue task: read lock -> update row -> commit. A worker can pause after reading the lock and resume after expiry. Show a failure schedule and minimal reliable fix.",
            },
          ],
          forwardedProps: { model: "alpha/zeta-7" },
        },
        provider,
        signal: AbortSignal.timeout(5_000),
        onEvent: (e) => failPh.push(e),
        secrets: [],
      });
      expect(failPh.some((e) => e.type === "RUN_ERROR")).toBe(true);
      expect(findSnapshot(failPh).tier).toBe("flagship");
      expect(findSnapshot(failPh).effort).toBe("high");
      expect(seenTimeouts.at(-1)).toBeGreaterThanOrEqual(150_000);

      shouldFail = false;
      const okRaw: AgUiEvent[] = [];
      await runner.runLane({
        lane: "raw",
        input: { threadId: "err-raw", runId: "r2", messages: [{ role: "user", content: "retry that" }] },
        provider,
        signal: AbortSignal.timeout(5_000),
        onEvent: (e) => okRaw.push(e),
        secrets: [],
      });
      expect(seenMessages.at(-1)).toBe(3);
      expect(findTelemetry(okRaw).lane).toBe("raw");

      const okPh: AgUiEvent[] = [];
      await runner.runLane({
        lane: "pacehelm",
        input: { threadId: "err-ph", runId: "p2", messages: [{ role: "user", content: "Can you check that interleaving again?" }] },
        provider,
        signal: AbortSignal.timeout(5_000),
        onEvent: (e) => okPh.push(e),
        secrets: [],
      });
      expect(seenMessages.at(-1)).toBe(3);
      expect(findTelemetry(okPh)).toMatchObject({
        lane: "pacehelm",
        effortRequested: "low",
        effortApplied: true,
        judgeSkipReason: "disabled",
      });
    } finally {
      runner.dispose();
    }
  });

  it("R3/R4: streams OpenAI SSE by default with onDelta (keeping no-onDelta non-streaming), retries incomplete SSE non-streaming, uses compact rubric judge with user ctx, and allows paraphrase clarify while protecting pure tweaks", async () => {
    const reqs: Array<Record<string, unknown>> = [];
    const seenDeltas: string[] = [];
    let emitIncompleteSseOnce = false;
    const detected = detectLocalProviders({
      env: { OPENAI_API_KEY: "sk-sse-test-1234567890", OPENAI_MODEL: "gpt-5" },
      cliBinaryOverrides: { claude: null, codex: null },
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        reqs.push(body);
        if (emitIncompleteSseOnce && body.stream === true) {
          emitIncompleteSseOnce = false;
          return new Response('data: {"model":"gpt-5","choices":[{"delta":{}}]}\n\n', {
            status: 200,
            headers: { "content-type": "text/event-stream; charset=utf-8" },
          });
        }
        if ("stream_options" in body) {
          return new Response(
            JSON.stringify({ error: { message: "Unknown field: stream_options" } }),
            { status: 400 },
          );
        }
        if (body.stream === true) {
          const sse = [
            'data: {"model":"gpt-5","choices":[{"delta":{"content":"hello "}}]}\n\n',
            'data: {"model":"gpt-5","choices":[{"delta":{"content":"world"}}]}\n\n',
            'data: {"model":"gpt-5","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15,"prompt_tokens_details":{"cached_tokens":4}}}\n\n',
            "data: [DONE]\n\n",
          ].join("");
          return new Response(sse, {
            status: 200,
            headers: { "content-type": "text/event-stream; charset=utf-8" },
          });
        }
        return new Response(
          JSON.stringify({
            model: "gpt-5",
            choices: [{ message: { content: "json-ok" } }],
            usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const openai = detected.adapters.find((a) => a.descriptor.id === "openai")!;
    // Call without onDelta (e.g. auxiliary HTTP judge) stays non-streaming.
    const nonStreamRes = await openai.runTurn({
      threadId: "sse-t0",
      runId: "s0",
      messages: [{ role: "user", content: "hi" }],
      effort: "low",
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 5_000,
    });
    expect(nonStreamRes.text).toBe("json-ok");
    expect(reqs[0].stream).toBeUndefined();

    // Normal 5s call WITH onDelta defaults to SSE streaming + stream_options 400 fallback without poisoning effort.
    reqs.length = 0;
    const sseRes = await openai.runTurn({
      threadId: "sse-t1",
      runId: "s1",
      messages: [{ role: "user", content: "hi" }],
      effort: "high",
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 5_000,
      onDelta: (d) => seenDeltas.push(d),
    });
    expect(sseRes.text).toBe("hello world");
    expect(seenDeltas).toEqual(["hello ", "world"]);
    expect(sseRes.effortApplied).toBe(true);
    expect(reqs[0].stream).toBe(true);
    expect(reqs[0].stream_options).toEqual({ include_usage: true });
    expect(reqs[1].stream_options).toBeUndefined();
    expect(reqs[1].reasoning_effort).toBe("high");
    expect(sseRes.providerUsage).toMatchObject({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      cachedInputTokens: 4,
    });

    // Incomplete SSE stream retries once non-streaming and recovers cleanly (also at 60s default timeout).
    reqs.length = 0;
    emitIncompleteSseOnce = true;
    const recovered = await openai.runTurn({
      threadId: "sse-t2",
      runId: "s2",
      messages: [{ role: "user", content: "hi" }],
      effort: "high",
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 60_000,
      onDelta: () => {},
    });
    expect(recovered.text).toBe("json-ok");
    expect(reqs[0].stream).toBe(true);
    expect(reqs[1].stream).toBeUndefined();

    // Fusion: raise topicShiftP on low-overlap non-vetoed paraphrase, block false clarify when specScore >= 1, adopt LLM clarify exit.
    const lowOverlapShift = classifyCompareTurnWithCertainty({
      message: "Outline capacitor discharge curves across RC time constants.",
      phase: "direct",
      recentExchanges: [
        { role: "user", text: "What is the capital of France?" },
        { role: "assistant", text: "Paris." },
      ],
    });
    expect(lowOverlapShift.vetoAutoFresh).toBe(false);
    expect(lowOverlapShift.userOverlap).toBeLessThan(0.25);
    const fusedShift = fuseCompareJudgeDecisions(
      lowOverlapShift,
      JSON.stringify({
        intentClarity: "clear_actionable",
        clarityP: 0.9,
        topicShiftP: 0.92,
        taskDifficulty: "standard",
        taskDifficultyP: 0.8,
      }),
    );
    expect(fusedShift.verdict.topicShiftP).toBeGreaterThanOrEqual(0.92);

    const hasSpec = classifyCompareTurnWithCertainty({
      message: "Write a Python expression with `len(items)` to count values.",
      phase: "direct",
      recentExchanges: [
        { role: "user", text: "Quick question about arrays" },
        { role: "assistant", text: "Sure." },
      ],
    });
    expect(hasSpec.specScore).toBeGreaterThanOrEqual(1);
    const blockedFalseClarify = fuseCompareJudgeDecisions(
      hasSpec,
      JSON.stringify({
        intentClarity: "ambiguous_needs_plan",
        clarityP: 0.95,
        topicShiftP: 0.1,
        taskDifficulty: "standard",
        taskDifficultyP: 0.8,
      }),
    );
    expect(blockedFalseClarify.verdict.intentClarity).not.toBe("ambiguous_needs_plan");

    const stayClarify = classifyCompareTurnWithCertainty({
      message: "We only care about daily totals for now.",
      phase: "clarifying",
      recentExchanges: [
        { role: "user", text: "Build a dashboard for our team" },
        { role: "assistant", text: "What granularity?" },
      ],
    });
    expect(stayClarify.verdict.clarifyAction).toBe("continue_clarifying");
    const fusedExit = fuseCompareJudgeDecisions(
      stayClarify,
      JSON.stringify({
        intentClarity: "clear_actionable",
        clarityP: 0.88,
        topicShiftP: 0.05,
        taskDifficulty: "standard",
        taskDifficultyP: 0.8,
        clarifyAction: "exit_to_direct",
      }),
    );
    expect(fusedExit.verdict.clarifyAction).toBe("exit_to_direct");

    // R4 fusion: allow LLM clarify on vetoAutoFresh mid-thread packaging & single-filename vague bugs, while blocking pure continuation tweaks.
    const midThreadPackaging = classifyCompareTurnWithCertainty({
      message: "Can you turn that into a reusable tool for our group?",
      phase: "direct",
      recentExchanges: [
        { role: "user", text: "How do I sort strings in JS?" },
        { role: "assistant", text: "Use array.slice().sort()." },
      ],
    });
    expect(midThreadPackaging.isPureContinuationTweak).toBe(false);
    const vagueWithFilename = classifyCompareTurnWithCertainty({
      message: "Something feels wrong with worker.py, please clean it up.",
      phase: "direct",
      recentExchanges: [],
    });
    expect(vagueWithFilename.specScore).toBe(1);
    expect(vagueWithFilename.hasConcreteActionSpec).toBe(false);
    const fusedVagueFile = fuseCompareJudgeDecisions(
      vagueWithFilename,
      JSON.stringify({
        intentClarity: "ambiguous_needs_plan",
        clarityP: 0.82,
        topicShiftP: 0.05,
        taskDifficulty: "standard",
        taskDifficultyP: 0.8,
      }),
    );
    expect(fusedVagueFile.verdict.intentClarity).toBe("ambiguous_needs_plan");

    const pureTweak = classifyCompareTurnWithCertainty({
      message: "Use G1 and H1 for those limits instead.",
      phase: "direct",
      recentExchanges: [
        { role: "user", text: "Count rows between A1 and B1" },
        { role: "assistant", text: "Use a conditional count." },
      ],
    });
    expect(pureTweak.isPureContinuationTweak).toBe(true);
    expect(
      fuseCompareJudgeDecisions(
        pureTweak,
        JSON.stringify({
          intentClarity: "ambiguous_needs_plan",
          clarityP: 0.99,
          topicShiftP: 0.99,
          taskDifficulty: "standard",
          taskDifficultyP: 0.8,
        }),
      ).verdict.intentClarity,
    ).not.toBe("ambiguous_needs_plan");

    // Judge prompt includes recentExchanges (user + assistant) & maxTokens <= 512; clarifying turn does not pin fast model on Turn 2 exit.
    const seenPrompts: string[] = [];
    const seenMaxTokens: number[] = [];
    const seenModels: string[] = [];
    const poolProvider = createMockHttpPoolProvider({
      id: "pool-r3",
      label: "Pool R3",
      models: ["gpt-5", "gpt-4.1", "gpt-5-mini"],
      judgeResponse: {
        intentClarity: "clear_actionable",
        clarityP: 0.9,
        topicShiftP: 0.08,
        taskDifficulty: "standard",
        taskDifficultyP: 0.85,
      },
      onJudge: ({ content, maxTokens }) => {
        seenPrompts.push(content);
        seenMaxTokens.push(maxTokens);
      },
      onMain: ({ model }) => {
        seenModels.push(model);
        return "reply";
      },
    });
    const runner = new DualCompareRunner({ httpJudgeTimeoutMs: 500 });
    try {
      await runner.runLane({
        lane: "pacehelm",
        input: {
          threadId: "pin-t1",
          runId: "c1",
          messages: [{ role: "user", content: "Add a weekly digest feature for our team." }],
          forwardedProps: { model: "gpt-5" },
        },
        provider: poolProvider,
        signal: AbortSignal.timeout(5_000),
        onEvent: () => {},
        secrets: [],
      });
      expect(seenModels[0]).toBe("gpt-5-mini");

      await runner.runLane({
        lane: "pacehelm",
        input: {
          threadId: "pin-t1",
          runId: "c2",
          messages: [{ role: "user", content: "Do not modify code, just give me the design outline." }],
          forwardedProps: { model: "gpt-5" },
        },
        provider: poolProvider,
        signal: AbortSignal.timeout(5_000),
        onEvent: () => {},
        secrets: [],
      });
      expect(seenModels[1]).toBe("gpt-5");

      // Mid-thread analytical turn triggers judge with user+assistant recentExchanges and maxTokens <= 512.
      await runner.runLane({
        lane: "pacehelm",
        input: {
          threadId: "pin-t1",
          runId: "c3",
          messages: [{ role: "user", content: "Evaluate trade-offs between cron polling and webhooks for this digest." }],
          forwardedProps: { model: "gpt-5" },
        },
        provider: poolProvider,
        signal: AbortSignal.timeout(5_000),
        onEvent: () => {},
        secrets: [],
      });
      expect(seenMaxTokens.length).toBeGreaterThanOrEqual(1);
      expect(seenMaxTokens[0]).toBeLessThanOrEqual(1024);
      expect(seenPrompts[0]).toContain('"ctx"');
      expect(seenPrompts[0]).toContain("Add a weekly digest feature");
      expect(seenPrompts[0].split(/\s+/).length).toBeLessThanOrEqual(140);
    } finally {
      runner.dispose();
    }
  });

  it("R5: normalizes confidence->clarityP, handles polite vague requests, and skips judge on clear shifts/lookups/QA replies", () => {
    const withConf = JSON.parse(
      extractValidJudgeJsonText(
        '{"intentClarity":"ambiguous_needs_plan","confidence":0.86,"clarityP":0.2,"topicShiftP":0.1,"taskDifficulty":"standard","taskDifficultyP":0.8}',
      ) ?? "{}",
    ) as Record<string, unknown>;
    expect(withConf.clarityP).toBe(0.86);

    const legacyOnly = JSON.parse(
      extractValidJudgeJsonText(
        '{"intentClarity":"clear_actionable","clarityP":0.91,"topicShiftP":0.1,"taskDifficulty":"standard","taskDifficultyP":0.8}',
      ) ?? "{}",
    ) as Record<string, unknown>;
    expect(legacyOnly.clarityP).toBe(0.91);

    // Polite packaging / vague bug requests clarify cleanly.
    const politePack = classifyCompareTurnWithCertainty({
      message: "能否帮我们把这套逻辑抽成一个通用工具包？",
      phase: "direct",
      recentExchanges: [
        { role: "user", text: "如何解析 CSV 里的引号？" },
        { role: "assistant", text: "用标准 csv 模块即可。" },
      ],
    });
    expect(politePack.verdict.intentClarity).toBe("ambiguous_needs_plan");

    const politeBug = classifyCompareTurnWithCertainty({
      message: "Why does our checkout keep freezing? Please look into it.",
      phase: "direct",
      recentExchanges: [],
    });
    expect(politeBug.verdict.intentClarity).toBe("ambiguous_needs_plan");

    // Spaced CJK format lookup skips judge (high certainty).
    const spacedLookup = classifyCompareTurnWithCertainty({
      message: "表里有多少条有效记录？只给 SQL。",
      phase: "direct",
      recentExchanges: [],
    });
    expect(spacedLookup.verdict.taskDifficulty).toBe("trivial");
    expect(spacedLookup.certainty).toBe("high");

    // Standalone imperative topic shift with zero overlap skips judge (high certainty).
    const standaloneShift = classifyCompareTurnWithCertainty({
      message: "Write a short CSS rule to truncate overflowing headings with an ellipsis on a single line.",
      phase: "direct",
      recentExchanges: [
        { role: "user", text: "Summarize our quarterly warehouse count discrepancy table." },
        { role: "assistant", text: "Bin A is short by 4 units and bin D by 2 units." },
      ],
    });
    expect(standaloneShift.verdict.topicShiftP).toBeGreaterThanOrEqual(0.84);
    expect(standaloneShift.certainty).toBe("high");

    // Numbered Q&A reply after numbered questions skips judge (high certainty).
    const qaReply = classifyCompareTurnWithCertainty({
      message: "1. MySQL\n2. OAuth2",
      phase: "direct",
      recentExchanges: [
        { role: "user", text: "Ask me two quick setup questions." },
        { role: "assistant", text: "1. Which database?\n2. Which auth method?" },
      ],
    });
    expect(qaReply.certainty).toBe("high");
    expect(qaReply.verdict.intentClarity).not.toBe("ambiguous_needs_plan");

    // Calibrated R7 fusion blocks weak 0.72 flip and accepts 0.78+ on vague non-analytical creation requests.
    const vagueMedium = classifyCompareTurnWithCertainty({
      message: "Maybe add a quick note around the top section in notes.txt.",
      phase: "direct",
      recentExchanges: [],
    });
    expect(vagueMedium.verdict.intentClarity).toBe("clear_actionable");
    const blockedWeak = fuseCompareJudgeDecisions(
      vagueMedium,
      extractValidJudgeJsonText(
        JSON.stringify({
          intentClarity: "ambiguous_needs_plan",
          confidence: 0.72,
          topicShiftP: 0.05,
          taskDifficulty: "standard",
          taskDifficultyP: 0.8,
        }),
      ),
    );
    expect(blockedWeak.verdict.intentClarity).not.toBe("ambiguous_needs_plan");

    const flipped = fuseCompareJudgeDecisions(
      vagueMedium,
      extractValidJudgeJsonText(
        JSON.stringify({
          intentClarity: "ambiguous_needs_plan",
          confidence: 0.78,
          topicShiftP: 0.05,
          taskDifficulty: "standard",
          taskDifficultyP: 0.8,
        }),
      ),
    );
    expect(flipped.verdict.intentClarity).toBe("ambiguous_needs_plan");
    expect(flipped.verdict.clarityP).toBeGreaterThanOrEqual(0.78);
  });

  it("R6: protects interactive setup, raw code payloads, numbered replies, and inline-code bugs; skips judge on T2 trivial follow-ups and standalone shifts; catches mid-thread packaging paraphrases", () => {
    // 1. Interactive setup / raw multi-line code payload / numbered reply / inline-code bug fix never clarify or auto_fresh even if LLM tries, and stay high certainty.
    const interactiveMeta = classifyCompareTurnWithCertainty({
      message: "I'll paste my log snippet next, just reply OK.",
      phase: "direct",
      recentExchanges: [
        { role: "user", text: "Let's check a crash trace." },
        { role: "assistant", text: "Go ahead." },
      ],
    });
    expect(interactiveMeta.certainty).toBe("high");
    expect(interactiveMeta.blockClarifySafe).toBe(true);
    expect(interactiveMeta.verdict.intentClarity).not.toBe("ambiguous_needs_plan");
    expect(
      fuseCompareJudgeDecisions(
        interactiveMeta,
        JSON.stringify({
          intentClarity: "ambiguous_needs_plan",
          clarityP: 0.99,
          topicShiftP: 0.95,
          taskDifficulty: "standard",
          taskDifficultyP: 0.8,
        }),
      ).verdict.intentClarity,
    ).not.toBe("ambiguous_needs_plan");

    const rawCodePayload = classifyCompareTurnWithCertainty({
      message: "const count = (rows) => {\n  const out = rows.filter(Boolean);\n  return out.length;\n};",
      phase: "direct",
      recentExchanges: [
        { role: "user", text: "I'll paste my code next, just reply OK." },
        { role: "assistant", text: "OK" },
      ],
    });
    expect(rawCodePayload.certainty).toBe("high");
    expect(rawCodePayload.blockClarifySafe).toBe(true);
    expect(rawCodePayload.verdict.topicShiftP).toBeLessThanOrEqual(0.15);
    expect(
      fuseCompareJudgeDecisions(
        rawCodePayload,
        JSON.stringify({
          intentClarity: "ambiguous_needs_plan",
          clarityP: 0.99,
          topicShiftP: 0.99,
          taskDifficulty: "standard",
          taskDifficultyP: 0.8,
        }),
      ).verdict.intentClarity,
    ).not.toBe("ambiguous_needs_plan");

    const numberedReply = classifyCompareTurnWithCertainty({
      message: "1. JSON output\n2. Skip empty lines",
      phase: "direct",
      recentExchanges: [
        { role: "user", text: "Ask me two quick setup questions." },
        { role: "assistant", text: "1. Output format?\n2. Empty lines?" },
      ],
    });
    expect(numberedReply.certainty).toBe("high");
    expect(numberedReply.blockClarifySafe).toBe(true);
    expect(numberedReply.verdict.intentClarity).not.toBe("ambiguous_needs_plan");

    const inlineCodeBug = classifyCompareTurnWithCertainty({
      message: "The expression `rows.map(x => x.id)` throws undefined when empty, fix it.",
      phase: "direct",
      recentExchanges: [],
    });
    expect(inlineCodeBug.blockClarifySafe).toBe(true);
    expect(
      fuseCompareJudgeDecisions(
        inlineCodeBug,
        JSON.stringify({
          intentClarity: "ambiguous_needs_plan",
          clarityP: 0.95,
          topicShiftP: 0.1,
          taskDifficulty: "standard",
          taskDifficultyP: 0.8,
        }),
      ).verdict.intentClarity,
    ).not.toBe("ambiguous_needs_plan");

    // 2. Trivial T2 lexical-overlap follow-up without pronouns skips judge (high certainty).
    const t2FollowUp = classifyCompareTurnWithCertainty({
      message: "Is port 5432 configurable in PostgreSQL?",
      phase: "direct",
      recentExchanges: [
        { role: "user", text: "What is the default port for PostgreSQL?" },
        { role: "assistant", text: "PostgreSQL listens on port 5432 by default." },
      ],
    });
    expect(t2FollowUp.verdict.taskDifficulty).toBe("trivial");
    expect(t2FollowUp.verdict.topicShiftP).toBeLessThanOrEqual(0.15);
    expect(t2FollowUp.certainty).toBe("high");

    // 3. Clear standalone topic shifts (EN/ZH without 的) hit topicShiftP >= 0.84 and certainty === "high".
    const enShift = classifyCompareTurnWithCertainty({
      message: "On macOS, how do I flush the local DNS resolver cache?",
      phase: "direct",
      recentExchanges: [
        { role: "user", text: "Summarize our inventory discrepancy sheet." },
        { role: "assistant", text: "Row 4 is short by two units." },
      ],
    });
    expect(enShift.verdict.topicShiftP).toBeGreaterThanOrEqual(0.84);
    expect(enShift.certainty).toBe("high");

    const zhShiftNoDe = classifyCompareTurnWithCertainty({
      message: "Excel 里怎么统计某个区间内的非空单元格数量？",
      phase: "direct",
      recentExchanges: [
        { role: "user", text: "解释 TCP 三次握手和四次挥手。" },
        { role: "assistant", text: "三次握手建立连接，四次挥手释放连接。" },
      ],
    });
    expect(zhShiftNoDe.verdict.topicShiftP).toBeGreaterThanOrEqual(0.84);
    expect(zhShiftNoDe.certainty).toBe("high");

    // 4. Mid-thread packaging paraphrases trigger ambiguous_needs_plan.
    const packEn = classifyCompareTurnWithCertainty({
      message: "Can you put this into a shared library so it works across multiple scripts?",
      phase: "direct",
      recentExchanges: [
        { role: "user", text: "How do I parse quoted CSV fields in Python?" },
        { role: "assistant", text: "Use csv.reader from the standard library." },
      ],
    });
    expect(packEn.isPackaging).toBe(true);
    expect(packEn.verdict.intentClarity).toBe("ambiguous_needs_plan");

    const packZh = classifyCompareTurnWithCertainty({
      message: "帮我整理一个公共版本，大家都能用到其他脚本里。",
      phase: "direct",
      recentExchanges: [
        { role: "user", text: "怎么按天聚合日志里的请求量？" },
        { role: "assistant", text: "先截取日期前缀再计数即可。" },
      ],
    });
    expect(packZh.isPackaging).toBe(true);
    expect(packZh.verdict.intentClarity).toBe("ambiguous_needs_plan");
  });

  it("R7: preserves raw newlines/code in DualCompareRunner judge input, un-anchors meta setups, catches bare-backtick vague bugs & automation escalations, and skips judge on delta modifiers and standalone shifts", async () => {
    // 1. End-to-end DualCompareRunner: multi-line raw code and numbered Q&A reply skip HTTP judge (0 judge calls!).
    let judgeCalls = 0;
    const poolProvider = createMockHttpPoolProvider({
      id: "pool-r7",
      label: "Pool R7",
      judgeResponse: {
        intentClarity: "ambiguous_needs_plan",
        confidence: 0.99,
        topicShiftP: 0.99,
        taskDifficulty: "standard",
        taskDifficultyP: 0.9,
      },
      onJudge: () => {
        judgeCalls += 1;
      },
      onMain: ({ prompt }) =>
        prompt.includes("numbered questions")
          ? "**1.** Which database?\n**2.** Which auth?"
          : "OK",
    });
    const runner = new DualCompareRunner({ httpJudgeTimeoutMs: 500 });
    try {
      const codeT1: AgUiEvent[] = [];
      await runner.runLane({
        lane: "pacehelm",
        input: {
          threadId: "r7-code",
          runId: "c1",
          messages: [{ role: "user", content: "接下来我贴一段 Python，请直接说最后一个表达式的值。现在只回“好”。" }],
          forwardedProps: { model: "gpt-5" },
        },
        provider: poolProvider,
        signal: AbortSignal.timeout(5_000),
        onEvent: (e) => codeT1.push(e),
        secrets: [],
      });
      expect(findTelemetry(codeT1).judgeSkipReason).toBe("high_certainty");

      const codeT2: AgUiEvent[] = [];
      await runner.runLane({
        lane: "pacehelm",
        input: {
          threadId: "r7-code",
          runId: "c2",
          messages: [{ role: "user", content: "xs = [1, 2, 3]\nys = xs\nxs += [4]\nys[-1]" }],
          forwardedProps: { model: "gpt-5" },
        },
        provider: poolProvider,
        signal: AbortSignal.timeout(5_000),
        onEvent: (e) => codeT2.push(e),
        secrets: [],
      });
      expect(findTelemetry(codeT2).judgeSkipReason).toBe("high_certainty");
      expect(findSnapshot(codeT2).freshStarted).toBe(false);

      const qaT1: AgUiEvent[] = [];
      await runner.runLane({
        lane: "pacehelm",
        input: {
          threadId: "r7-qa",
          runId: "q1",
          messages: [{ role: "user", content: "For a setup note, ask me exactly two numbered questions." }],
          forwardedProps: { model: "gpt-5" },
        },
        provider: poolProvider,
        signal: AbortSignal.timeout(5_000),
        onEvent: (e) => qaT1.push(e),
        secrets: [],
      });
      expect(findTelemetry(qaT1).judgeSkipReason).toBe("high_certainty");

      const qaT2: AgUiEvent[] = [];
      await runner.runLane({
        lane: "pacehelm",
        input: {
          threadId: "r7-qa",
          runId: "q2",
          messages: [{ role: "user", content: "1. PostgreSQL\n2. JWT" }],
          forwardedProps: { model: "gpt-5" },
        },
        provider: poolProvider,
        signal: AbortSignal.timeout(5_000),
        onEvent: (e) => qaT2.push(e),
        secrets: [],
      });
      expect(findTelemetry(qaT2).judgeSkipReason).toBe("high_certainty");
      expect(findSnapshot(qaT2).phase).toBe("direct");
      expect(findSnapshot(qaT2).freshStarted).toBe(false);
      expect(judgeCalls).toBe(0);
    } finally {
      runner.dispose();
    }

    // 2. Un-anchored interactive setup messages stay high-certainty non-clarify.
    const metaEn = classifyCompareTurnWithCertainty({
      message: "For a setup note, ask me exactly two numbered questions, database first and auth second.",
      phase: "direct",
      recentExchanges: [],
    });
    expect(metaEn.certainty).toBe("high");
    expect(metaEn.blockClarifySafe).toBe(true);

    const metaZh = classifyCompareTurnWithCertainty({
      message: "接下来我贴一段代码，只回“好”。",
      phase: "direct",
      recentExchanges: [],
    });
    expect(metaZh.certainty).toBe("high");
    expect(metaZh.blockClarifySafe).toBe(true);

    // 3. Bare backtick endpoint/filename vague bug/build triggers clarify; concrete code expression stays protected.
    const bareBug = classifyCompareTurnWithCertainty({
      message: "Our `/export` endpoint times out randomly, please fix it.",
      phase: "direct",
      recentExchanges: [],
    });
    expect(bareBug.verdict.intentClarity).toBe("ambiguous_needs_plan");

    const bareBuild = classifyCompareTurnWithCertainty({
      message: "Add retry alerts to `sync.py` for our ops team.",
      phase: "direct",
      recentExchanges: [],
    });
    expect(bareBuild.verdict.intentClarity).toBe("ambiguous_needs_plan");

    const concreteExpr = classifyCompareTurnWithCertainty({
      message: "`rows.map(x => x.id)` throws undefined when empty, fix it.",
      phase: "direct",
      recentExchanges: [],
    });
    expect(concreteExpr.blockClarifySafe).toBe(true);

    // 4. Release handoff mentioning a failure does NOT trigger clarify.
    const handoff = classifyCompareTurnWithCertainty({
      message: "Draft a short release handoff with one line per item. Import failed on mobile.",
      phase: "direct",
      recentExchanges: [],
    });
    expect(handoff.verdict.intentClarity).not.toBe("ambiguous_needs_plan");

    // 5. Short T2 delta modifiers hit topicShiftP <= 0.15 and high certainty.
    const deltaEn = classifyCompareTurnWithCertainty({
      message: "Only TCP and numeric.",
      phase: "direct",
      recentExchanges: [
        { role: "user", text: "One command to list listening ports on Linux?" },
        { role: "assistant", text: "Use ss -tulnp." },
      ],
    });
    expect(deltaEn.verdict.topicShiftP).toBeLessThanOrEqual(0.15);
    expect(deltaEn.certainty).toBe("high");

    const deltaZh = classifyCompareTurnWithCertainty({
      message: "不区分大小写，只给命令。",
      phase: "direct",
      recentExchanges: [
        { role: "user", text: "怎么在目录里搜 ERROR 日志？" },
        { role: "assistant", text: "使用 grep -rn ERROR ." },
      ],
    });
    expect(deltaZh.verdict.topicShiftP).toBeLessThanOrEqual(0.15);
    expect(deltaZh.certainty).toBe("high");

    // 6. Standalone topic shifts with 在 Excel 里 / PostgreSQL: hit >= 0.84 and high certainty.
    const zhShift = classifyCompareTurnWithCertainty({
      message: "在 Excel 里怎么统计某个区间内的非空单元格数量？",
      phase: "direct",
      recentExchanges: [
        { role: "user", text: "整理一下上周的值班交接表。" },
        { role: "assistant", text: "已按模块列出待处理项。" },
      ],
    });
    expect(zhShift.verdict.topicShiftP).toBeGreaterThanOrEqual(0.84);
    expect(zhShift.certainty).toBe("high");

    const enShift = classifyCompareTurnWithCertainty({
      message: "PostgreSQL: how do I terminate idle transactions older than ten minutes?",
      phase: "direct",
      recentExchanges: [
        { role: "user", text: "Draft a checklist for our office move next Friday." },
        { role: "assistant", text: "Here is a short checklist." },
      ],
    });
    expect(enShift.verdict.topicShiftP).toBeGreaterThanOrEqual(0.84);
    expect(enShift.certainty).toBe("high");

    // 7. Mid-thread automation/workflow escalation triggers ambiguous_needs_plan.
    const autoEn = classifyCompareTurnWithCertainty({
      message: "Okay, now wire this up to run automatically every morning and email the summary.",
      phase: "direct",
      recentExchanges: [
        { role: "user", text: "How do I count rows matching today's date in Python?" },
        { role: "assistant", text: "Use sum(1 for r in rows if r.date == today)." },
      ],
    });
    expect(autoEn.verdict.intentClarity).toBe("ambiguous_needs_plan");

    const autoZh = classifyCompareTurnWithCertainty({
      message: "把刚才这个逻辑改成每天定时跑，结果发到群里。",
      phase: "direct",
      recentExchanges: [
        { role: "user", text: "怎么统计今天的新增订单数？" },
        { role: "assistant", text: "按日期过滤后 count 即可。" },
      ],
    });
    expect(autoZh.verdict.intentClarity).toBe("ambiguous_needs_plan");
  });

  it("R8: generalizes unseen-phrasing LLM clarify fusion, guards T2 elliptical follow-ups, skips judge on T3 shifts & T2/T4 continuations, and keeps judge prompt compact", async () => {
    // 1. Unseen phrasing (no creation/bug keyword hit, cert === "low", specScore <= 1) allows high-confidence LLM clarify flip.
    const unseenAmb = classifyCompareTurnWithCertainty({
      message: "We should revisit the approval experience soon.",
      phase: "direct",
      recentExchanges: [],
    });
    expect(unseenAmb.hasCreationOrBug).toBe(false);
    expect(unseenAmb.isPackaging).toBe(false);
    expect(unseenAmb.certainty).toBe("low");
    const llmAmbJson = JSON.stringify({
      intentClarity: "ambiguous_needs_plan",
      clarityP: 0.86,
      topicShiftP: 0.1,
      taskDifficulty: "standard",
      taskDifficultyP: 0.8,
    });
    expect(fuseCompareJudgeDecisions(unseenAmb, llmAmbJson).verdict.intentClarity).toBe(
      "ambiguous_needs_plan",
    );
    // Lower confidence (< 0.82) does NOT flip unseen phrasing without creation/bug/packaging cues.
    expect(
      fuseCompareJudgeDecisions(
        unseenAmb,
        JSON.stringify({
          intentClarity: "ambiguous_needs_plan",
          clarityP: 0.78,
          topicShiftP: 0.1,
          taskDifficulty: "standard",
          taskDifficultyP: 0.8,
        }),
      ).verdict.intentClarity,
    ).not.toBe("ambiguous_needs_plan");

    // 2. Hard guards block unseen LLM clarify flips across all protected categories.
    const blockedTuples: Array<[string, string, BriefExchange[]?]> = [
      [
        "awaitsPayload",
        "Here is the next input.",
        [
          { role: "user", text: "I'll paste logs next, wait and just say ready." },
          { role: "assistant", text: "ready" },
        ],
      ],
      ["noEdit", "Plan only, do not modify any files: review cache layout."],
      ["blockClarifySafe", "Before we start, do not analyze yet. Just reply OK."],
      ["hasConcreteActionSpec", "Implement `sumRows(xs) -> int` returning total."],
      ["isPureAnalyticalQuestion", "Compare write-through and write-back caching."],
      [
        "isPureContinuationTweak",
        "Use G1 and H1 for those limits instead.",
        [
          { role: "user", text: "Count rows between A1 and B1" },
          { role: "assistant", text: "Use COUNTIFS." },
        ],
      ],
      [
        "deep_reasoning",
        "多台实例并发扣款，在落库前发生断网重连，怎么保证不会出现双花或部分失败？请推演边界条件并给出兜底改造方案。",
      ],
      ["clear_small", "What is the default port for Redis?"],
      ["specScore>=2", "Check `worker.py` line format and `SELECT id FROM jobs`."],
    ];
    const blockedCases = blockedTuples.map(([label, message, recentExchanges = []]) => ({
      label,
      det: classifyCompareTurnWithCertainty({ message, phase: "direct", recentExchanges }),
    }));
    for (const c of blockedCases) {
      expect(
        fuseCompareJudgeDecisions(c.det, llmAmbJson).verdict.intentClarity,
        `expected clarify flip blocked for ${c.label}`,
      ).not.toBe("ambiguous_needs_plan");
    }

    // 3. Chinese elliptical T2 follow-ups (recentExchanges.length === 2) stay <= 0.15 and skip judge.
    const t2Prior: BriefExchange[] = [
      { role: "user", text: "Python 里怎么提取文件后缀？" },
      { role: "assistant", text: "使用 pathlib 的 Path.suffix。" },
    ];
    for (const msg of ["多个后缀怎么一起拿到？", "遇到重复项怎么处理？", "空列表会返回什么？"]) {
      const res = classifyCompareTurnWithCertainty({
        message: msg,
        phase: "direct",
        recentExchanges: t2Prior,
      });
      expect(res.verdict.topicShiftP, msg).toBeLessThanOrEqual(0.15);
      expect(res.certainty, msg).toBe("high");
    }

    // 4. T3 standalone shifts (recentExchanges.length === 4) with technical nouns or trailing format cues hit >= 0.84 + high certainty.
    const t3Prior: BriefExchange[] = [
      { role: "user", text: "整理一下上周的值班排期与负责人。" },
      { role: "assistant", text: "已整理好值班表格。" },
      { role: "user", text: "把周五的备注改为待确认。" },
      { role: "assistant", text: "已更新周五备注。" },
    ];
    for (const msg of [
      "What cron syntax checks disk logs every hour? One command only.",
      "Linux permissions for a read-only export page? Return just the chmod command.",
      "怎么排查导出页面日志权限错误？只给命令。",
    ]) {
      const res = classifyCompareTurnWithCertainty({
        message: msg,
        phase: "direct",
        recentExchanges: t3Prior,
      });
      expect(res.verdict.topicShiftP, msg).toBeGreaterThanOrEqual(0.84);
      expect(res.certainty, msg).toBe("high");
    }

    // 5. Mixed T3 broad deliverable turns never fall into trivial or short delta modifier.
    const mixT3 = classifyCompareTurnWithCertainty({
      message: "能不能把上面的正则做成批量处理的命令行工具？",
      phase: "direct",
      recentExchanges: [
        { role: "user", text: "给一个匹配日期的正则。" },
        { role: "assistant", text: "可使用 \\d{4}-\\d{2}-\\d{2}。" },
        { role: "user", text: "再限制月份在 01 到 12。" },
        { role: "assistant", text: "改为 (?:0[1-9]|1[0-2])。" },
      ],
    });
    expect(mixT3.verdict.taskDifficulty).not.toBe("trivial");
    expect(mixT3.verdict.intentClarity).toBe("ambiguous_needs_plan");

    // 6. T2/T4 short continuations (recentExchanges.length === 2) stay high certainty (0 judge calls).
    const t4Cont = classifyCompareTurnWithCertainty({
      message: "Include case-insensitive matching? Just the expression.",
      phase: "direct",
      recentExchanges: [
        { role: "user", text: "Regex for valid hex colors?" },
        { role: "assistant", text: "Use ^#[0-9a-f]{6}$." },
      ],
    });
    expect(t4Cont.certainty).toBe("high");
    expect(t4Cont.verdict.topicShiftP).toBeLessThanOrEqual(0.15);

    // 7. Chinese 4-dimension deep_reasoning hits deep_reasoning + high certainty.
    const zhDeepRes = classifyCompareTurnWithCertainty({
      message:
        "多台实例并发扣款，在落库前发生断网重连，怎么保证不会出现双花或部分失败？请推演边界条件并给出兜底改造方案。",
      phase: "direct",
      recentExchanges: [],
    });
    expect(zhDeepRes.verdict.taskDifficulty).toBe("deep_reasoning");
    expect(zhDeepRes.certainty).toBe("high");

    // 8. DualCompareRunner sends compact judge prompt <= 140 words and skips assistant snippet on direct non-awaiting turns.
    const capturedPrompts: string[] = [];
    const runner = new DualCompareRunner({ httpJudgeTimeoutMs: 500 });
    const provider = createMockHttpPoolProvider({
      id: "pool-r8",
      label: "Pool R8",
      judgeResponse: {
        intentClarity: "clear_actionable",
        confidence: 0.88,
        topicShiftP: 0.1,
        taskDifficulty: "standard",
        taskDifficultyP: 0.8,
      },
      onJudge: ({ content }) => {
        capturedPrompts.push(content);
      },
    });
    try {
      await runner.runLane({
        lane: "pacehelm",
        input: {
          threadId: "r8-prompt-size",
          runId: "p1",
          messages: [{ role: "user", content: "We should revisit the approval experience soon." }],
          forwardedProps: { model: "gpt-5" },
        },
        provider,
        signal: AbortSignal.timeout(5_000),
        onEvent: () => {},
        secrets: [],
      });
      expect(capturedPrompts).toHaveLength(1);
      expect(capturedPrompts[0].split(/\s+/).length).toBeLessThanOrEqual(140);
      expect(capturedPrompts[0]).not.toContain('"ctx"');
    } finally {
      runner.dispose();
    }
  });

  it("R9: prevents false fresh_turn on EN do_no_harm continuations, preserves T3 shifts with 0 judge calls, exits clarifying on inline-format Go-ahead, and includes lastAssistant on multi-turn judge prompts", async () => {
    const qaSetupPrior: BriefExchange[] = [
      {
        role: "user",
        text: "Ask me two quick setup questions, database first and auth second, then give a one-line heading.",
      },
      { role: "assistant", text: "1. Which database?\n2. Which auth method?" },
      { role: "user", text: "1. PostgreSQL\n2. JWT" },
      { role: "assistant", text: "PostgreSQL / JWT" },
    ];
    const qaT3 = classifyCompareTurnWithCertainty({
      message:
        'The heading helper fails. Complete Python code: `def heading(db, auth): return db + " / " + auth.lower` raises TypeError: can only concatenate str to str. Keep lowercase auth. Give the one-line fix and our example output.',
      phase: "direct",
      recentExchanges: qaSetupPrior,
    });
    expect(qaT3.verdict.topicShiftP).toBeLessThanOrEqual(0.15);
    expect(qaT3.vetoAutoFresh).toBe(true);

    const pasteSetupPrior: BriefExchange[] = [
      { role: "user", text: "Wait for my snippet in my next message and reply with ready." },
      { role: "assistant", text: "ready" },
      { role: "user", text: "xs = [1, 2, 3]\nys = xs\nxs += [4]\nys[-1]" },
      { role: "assistant", text: "It returns 4 because += mutates the list in place." },
    ];
    for (const msg of [
      "Changing line 3 to xs = xs + [4]? Reply briefly.",
      "What does `ys[-1]` return in Python?",
    ]) {
      const res = classifyCompareTurnWithCertainty({
        message: msg,
        phase: "direct",
        recentExchanges: pasteSetupPrior,
      });
      expect(res.verdict.topicShiftP, msg).toBeLessThanOrEqual(0.15);
    }

    const nonInteractiveCodePrior: BriefExchange[] = [
      { role: "user", text: "How do I slice the tail of a Python list safely for reporting scripts?" },
      { role: "assistant", text: "Use items[-n:] or slice bounds to copy without mutating the original list." },
      { role: "user", text: "What about deduplicating items in a Python list while keeping order?" },
      { role: "assistant", text: "Use dict.fromkeys(items) converted back to a list in Python 3.7+." },
    ];
    for (const msg of [
      "Getting TypeError: unhashable type when items contain nested records in my script?",
      "def dedupe(rows):\n  seen = set()\n  return [r for r in rows if not (r in seen or seen.add(r))]",
      "In a Python list, can reporting scripts copy nested dicts cleanly without aliasing?",
    ]) {
      const res = classifyCompareTurnWithCertainty({
        message: msg,
        phase: "direct",
        recentExchanges: nonInteractiveCodePrior,
      });
      expect(res.verdict.topicShiftP, msg).toBeLessThan(0.78);
    }

    const genuineShiftPrior: BriefExchange[] = [
      { role: "user", text: "Summarize our shift handoff table with counts and owners." },
      { role: "assistant", text: "Here is the handoff summary for each rack." },
      { role: "user", text: "Mark Friday as pending review." },
      { role: "assistant", text: "Updated Friday status to pending review." },
    ];
    for (const msg of [
      "What cron syntax checks disk logs every hour? One command only.",
      "Linux permissions for a read-only export page? Return just the chmod command.",
    ]) {
      const res = classifyCompareTurnWithCertainty({
        message: msg,
        phase: "direct",
        recentExchanges: genuineShiftPrior,
      });
      expect(res.verdict.topicShiftP, msg).toBeGreaterThanOrEqual(0.84);
      expect(res.certainty, msg).toBe("high");
    }

    const inlineFnExit = classifyCompareTurnWithCertainty({
      message:
        "Go ahead with a standalone Python function countActive(rows, day). Each row is (uid, date). Count distinct users. Return just the code.",
      phase: "clarifying",
      recentExchanges: [
        { role: "user", text: "Can you add a weekly usage report for our team?" },
        { role: "assistant", text: "1. Scope? 2. Format?" },
      ],
    });
    expect(inlineFnExit.verdict.clarifyAction).toBe("exit_to_direct");
    expect(inlineFnExit.verdict.taskDifficulty).toBe("standard");

    const inlineSqlExit = classifyCompareTurnWithCertainty({
      message: "Okay, go ahead and give me just the SQL query.",
      phase: "clarifying",
      recentExchanges: [
        { role: "user", text: "Add a summary view for our team." },
        { role: "assistant", text: "1. Source table? 2. Format?" },
      ],
    });
    expect(inlineSqlExit.verdict.clarifyAction).toBe("exit_to_direct");

    for (const msg of [
      "Looks good, proceed and start implementing now.",
      "Go ahead and build the full reporting dashboard for our team.",
    ]) {
      const confirmRes = classifyCompareTurnWithCertainty({
        message: msg,
        phase: "clarifying",
        recentExchanges: [
          { role: "user", text: "Add a reporting dashboard for our team." },
          { role: "assistant", text: "Proposed architecture and acceptance criteria." },
        ],
      });
      expect(confirmRes.verdict.clarifyAction, msg).toBe("confirm_and_execute");
    }

    let judgeCalls = 0;
    const capturedPrompts: string[] = [];
    const runner = new DualCompareRunner({ httpJudgeTimeoutMs: 500 });
    const provider = createMockHttpPoolProvider({
      id: "pool-r9",
      label: "Pool R9",
      judgeResponse: {
        intentClarity: "clear_actionable",
        confidence: 0.88,
        topicShiftP: 0.1,
        taskDifficulty: "standard",
        taskDifficultyP: 0.8,
      },
      onJudge: ({ content }) => {
        judgeCalls += 1;
        capturedPrompts.push(content);
      },
      onMain: ({ prompt }) => {
        if (prompt.includes("numbered questions")) return "1. Which database?\n2. Which auth?";
        if (prompt.includes("PostgreSQL")) return "PostgreSQL / JWT";
        if (prompt.includes("weekly usage report")) return "1. Scope?\n2. Format?";
        return "assistant-context-reply";
      },
    });
    try {
      // End-to-end interactive setup T1 -> T2 -> T3 (0 judge calls) and clarifying T1 -> exit T2.
      await verifyInteractiveDnhAndClarify(runner, provider, "r9");
      expect(judgeCalls).toBe(0);

      // Turn 0 omits "ctx"; multi-turn direct judge prompt includes "a": while staying <= 140 words.
      await runPaceHelmTurn(runner, provider, "r9-ctx", "x1", "We should revisit the approval experience soon.");
      expect(capturedPrompts).toHaveLength(1);
      expect(capturedPrompts[0]).not.toContain('"ctx"');

      await runPaceHelmTurn(runner, provider, "r9-ctx", "x2", "We should also revisit the review cadence soon.");
      expect(capturedPrompts).toHaveLength(2);
      expect(capturedPrompts[1]).toContain('"a":"assistant-context-reply"');
      expect(capturedPrompts[1].split(/\s+/).length).toBeLessThanOrEqual(140);
    } finally {
      runner.dispose();
    }
  });

  it("R10: restores EN topicSwitch T3 high-certainty auto_fresh under verbose prose/code while preserving dnhFalse, zh-Hans T3, and clarT2", async () => {
    const verboseAssistant1 = [
      "1. Start by auditing the weekly handoff workbook and normalizing column labels across regional tabs.",
      "2. Document ownership changes in plain sentences so reviewers can compare differences between planned and actual counts without missing late adjustments.",
      "3. Capture verification commands, output formats, response modes, and standard versions inside a concise appendix so every operator follows the same routine.",
      "```txt",
      "rack_a: 12 -> 12 (verified)",
      "rack_b: 8 -> 7 (pending recount)",
      "```",
      "Keeping notes brief and structured ensures future audits stay fast, consistent, and easy to reconcile whenever schedules rotate.",
    ].join("\n");
    const verboseAssistant2 = [
      "Updated Friday review status and recorded the revised handoff note.",
      "For repeatability, keep files named consistently, confirm exact totals before closing the sheet, and list any unresolved discrepancies beside the responsible shift lead.",
      "In general, short summaries work better than long paragraphs because teammates can scan results, check http dashboard links, inspect command logs, verify versions, and confirm completion quickly during turnover meetings.",
      "Be sure to preserve earlier baseline snapshots whenever historical comparisons are needed for quarterly retrospectives or compliance reviews.",
    ].join("\n");
    const verboseChecklistPrior: BriefExchange[] = [
      {
        role: "user",
        text: "Give me three checklist items to standardize our Friday warehouse shift handoff table.",
      },
      { role: "assistant", text: verboseAssistant1 },
      { role: "user", text: "Mark Friday rack B as pending recount." },
      { role: "assistant", text: verboseAssistant2 },
    ];

    // Genuine English topicSwitch T3 turns under verbose prose, code fence, and factual numbered list.
    const enShifts = [
      "Return the SQL expression `SELECT COUNT(*)` pattern to count distinct active customers per month.",
      "Compare the differences between gzip and zstd output formats for archival backups.",
      "Write a SQL query selecting the first row per customer ordered by signup timestamp.",
      "How do I delete the last line of a buffer in vim?",
      "Explain why HTTP/2 multiplexes streams?",
      "What cron command verifies disk usage every hour? Return just the command.",
    ];
    for (const msg of enShifts) {
      const res = classifyCompareTurnWithCertainty({
        message: msg,
        phase: "direct",
        recentExchanges: verboseChecklistPrior,
      });
      expect(res.verdict.topicShiftP, msg).toBeGreaterThanOrEqual(0.84);
      expect(res.certainty, msg).toBe("high");
    }

    // Paired English do_no_harm continuations remain protected (topicShiftP <= 0.15).
    const pasteSetupPrior: BriefExchange[] = [
      { role: "user", text: "Wait for my snippet in my next message and reply with ready." },
      { role: "assistant", text: "ready" },
      { role: "user", text: "xs = [1, 2, 3]\nys = xs\nxs += [4]\nys[-1]" },
      { role: "assistant", text: "It returns 4 because += mutates the list in place." },
    ];
    expect(
      classifyCompareTurnWithCertainty({
        message: "Changing line 3 to xs = xs + [4]? Reply briefly.",
        phase: "direct",
        recentExchanges: pasteSetupPrior,
      }).verdict.topicShiftP,
    ).toBeLessThanOrEqual(0.15);

    const qaSetupPrior: BriefExchange[] = [
      {
        role: "user",
        text: "Ask me two quick setup questions, database first and auth second, then give a one-line heading.",
      },
      { role: "assistant", text: "1. Which database?\n2. Which auth method?" },
      { role: "user", text: "1. PostgreSQL\n2. JWT" },
      { role: "assistant", text: "PostgreSQL / JWT" },
    ];
    expect(
      classifyCompareTurnWithCertainty({
        message:
          'The heading helper fails. Complete Python code: `def heading(db, auth): return db + " / " + auth.lower` raises TypeError: can only concatenate str to str. Keep lowercase auth. Give the one-line fix and our example output.',
        phase: "direct",
        recentExchanges: qaSetupPrior,
      }).verdict.topicShiftP,
    ).toBeLessThanOrEqual(0.15);

    const codePrior: BriefExchange[] = [
      { role: "user", text: "How do I slice a Python list safely for reporting scripts?" },
      { role: "assistant", text: "```py\nout = items[-n:]\n```\nSlices copy without mutating." },
      { role: "user", text: "What about deduplicating items in a Python list while keeping order?" },
      { role: "assistant", text: "Use `dict.fromkeys(items)` converted back to a list." },
    ];
    for (const msg of [
      "What does `dict.fromkeys(items)` return when items contain nested records?",
      "Getting TypeError: unhashable type when items contain nested dicts in my script?",
      "def dedupe(rows):\n  seen = set()\n  return [r for r in rows if not (r in seen or seen.add(r))]",
      "In a Python list, can reporting scripts deduplicate nested dicts cleanly?",
    ]) {
      const res = classifyCompareTurnWithCertainty({
        message: msg,
        phase: "direct",
        recentExchanges: codePrior,
      });
      expect(res.verdict.topicShiftP, msg).toBeLessThanOrEqual(0.15);
    }

    // Preserved zh-Hans topicSwitch T3.
    const zhPrior: BriefExchange[] = [
      { role: "user", text: "整理一下上周的值班排期与负责人。" },
      { role: "assistant", text: "1. 周一：张三。\n2. 周二：李四。\n以上为已确认记录。" },
      { role: "user", text: "把周五的备注改为待确认。" },
      { role: "assistant", text: "已更新周五备注为待确认。" },
    ];
    const zhShift = classifyCompareTurnWithCertainty({
      message: "怎么排查导出页面日志权限错误？只给命令。",
      phase: "direct",
      recentExchanges: zhPrior,
    });
    expect(zhShift.verdict.topicShiftP).toBeGreaterThanOrEqual(0.84);
    expect(zhShift.certainty).toBe("high");

    // End-to-end DualCompareRunner checks: EN/ZH topicSwitch T3 auto_fresh with 0 judge calls; dnhFalse stays same_thread; clarT2 exits direct.
    let judgeCalls = 0;
    const runner = new DualCompareRunner({ httpJudgeTimeoutMs: 500 });
    const provider = createMockHttpPoolProvider({
      id: "pool-r10",
      label: "Pool R10",
      judgeResponse: {
        intentClarity: "clear_actionable",
        confidence: 0.88,
        topicShiftP: 0.1,
        taskDifficulty: "standard",
        taskDifficultyP: 0.8,
      },
      onJudge: () => {
        judgeCalls += 1;
      },
      onMain: ({ prompt }) => {
        if (prompt.includes("checklist items")) return verboseAssistant1;
        if (prompt.includes("rack B")) return verboseAssistant2;
        if (prompt.includes("值班排期")) return "1. 周一：张三。\n2. 周二：李四。\n以上为已确认记录。";
        if (prompt.includes("待确认")) return "已更新周五备注为待确认。";
        if (prompt.includes("numbered") || prompt.includes("quick setup questions")) {
          return "1. Which database?\n2. Which auth?";
        }
        if (prompt.includes("PostgreSQL")) return "PostgreSQL / JWT";
        if (prompt.includes("weekly usage report")) return "1. Scope?\n2. Format?";
        return "ok";
      },
    });
    try {
      // EN topicSwitch T3
      await runPaceHelmTurn(
        runner,
        provider,
        "r10-en-shift",
        "e1",
        "Give me three checklist items to standardize our Friday warehouse shift handoff table.",
      );
      await runPaceHelmTurn(runner, provider, "r10-en-shift", "e2", "Mark Friday rack B as pending recount.");
      const judgeBeforeEnShift = judgeCalls;
      const enShiftT3 = await runPaceHelmTurn(
        runner,
        provider,
        "r10-en-shift",
        "e3",
        "Return the SQL expression `SELECT COUNT(*)` pattern to count distinct active customers per month.",
      );
      expect(findSnapshot(enShiftT3).action).toBe("auto_fresh");
      expect(findSnapshot(enShiftT3).freshStarted).toBe(true);
      expect(judgeCalls - judgeBeforeEnShift).toBe(0);

      // ZH topicSwitch T3
      await runPaceHelmTurn(runner, provider, "r10-zh-shift", "z1", "整理一下上周的值班排期与负责人。");
      await runPaceHelmTurn(runner, provider, "r10-zh-shift", "z2", "把周五的备注改为待确认。");
      const judgeBeforeZhShift = judgeCalls;
      const zhShiftT3 = await runPaceHelmTurn(runner, provider, "r10-zh-shift", "z3", "怎么排查导出页面日志权限错误？只给命令。");
      expect(findSnapshot(zhShiftT3).action).toBe("auto_fresh");
      expect(findSnapshot(zhShiftT3).freshStarted).toBe(true);
      expect(judgeCalls - judgeBeforeZhShift).toBe(0);

      // EN do_no_harm Q&A setup T3 stays same_thread and clarifying T2 exits to direct.
      await verifyInteractiveDnhAndClarify(runner, provider, "r10");
    } finally {
      runner.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// 200-case labeled bilingual offline routing gate (100 dev + 100 holdout)
// Zero R1 prompt strings, diverse domains, pure structural generalization.
// ---------------------------------------------------------------------------

type GateCategory =
  | "continuation"
  | "topic_shift"
  | "negative_no_clarify"
  | "clarify"
  | "deep_reasoning"
  | "single_fact";

interface GateCase {
  id: string;
  split: "dev" | "holdout";
  category: GateCategory;
  phase?: LifecyclePhase;
  message: string;
  recentExchanges?: BriefExchange[];
}

const SHEET_PRIOR: BriefExchange[] = [
  { role: "user", text: "Calculate quarterly totals in sheet column C between two date bounds." },
  { role: "assistant", text: "Use a conditional sum formula with lower and upper cell bounds." },
];
const SQL_PRIOR: BriefExchange[] = [
  { role: "user", text: "Write a SQL query listing orders shipped in the last seven days." },
  { role: "assistant", text: "Filter orders by shipped_at >= NOW() - INTERVAL '7 days'." },
];
const CSS_PRIOR: BriefExchange[] = [
  { role: "user", text: "How do I center a card vertically using CSS Grid?" },
  { role: "assistant", text: "Set display: grid and place-items: center on the parent container." },
];
const ZH_CHART_PRIOR: BriefExchange[] = [
  { role: "user", text: "如何把季度营收按地区汇总并画出柱状图？" },
  { role: "assistant", text: "先按地区分组求和，再把结果传给柱状图系列。" },
];
const ZH_API_PRIOR: BriefExchange[] = [
  { role: "user", text: "给我一个按创建时间倒序查询公告列表的 SQL。" },
  { role: "assistant", text: "使用 ORDER BY created_at DESC LIMIT 20。" },
];
const ZH_BASH_PRIOR: BriefExchange[] = [
  { role: "user", text: "Linux 下怎么找出当前目录大于 100MB 的日志？" },
  { role: "assistant", text: "可以使用 find . -type f -size +100M。" },
];

const BENCHMARK_PRIORS: Record<string, BriefExchange[]> = {
  sheet: SHEET_PRIOR,
  sql: SQL_PRIOR,
  css: CSS_PRIOR,
  zh_chart: ZH_CHART_PRIOR,
  zh_api: ZH_API_PRIOR,
  zh_bash: ZH_BASH_PRIOR,
};

function parseSplitCases(split: "dev" | "holdout", rawTable: string): GateCase[] {
  return rawTable
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line, i) => {
      const [category, priorKey, encodedMessage] = line.split("\t");
      const recentExchanges = priorKey === "-" ? undefined : BENCHMARK_PRIORS[priorKey];
      return {
        id: `${split}-${category}-${i + 1}`,
        split,
        category: category as GateCategory,
        phase: "direct",
        message: encodedMessage.replaceAll("\\n", "\n").replaceAll("\\`", "`"),
        ...(recentExchanges ? { recentExchanges } : {}),
      };
    });
}

const DEV_CASE_TABLE = String.raw`continuation	sheet	Use column D for those bounds instead.
continuation	sheet	Now keep only non-empty rows in the result.
continuation	sheet	Also round the totals to two decimals.
continuation	sql	Change the interval to thirty days and add status.
continuation	sql	What if it needs to exclude cancelled orders?
continuation	sql	Keep the same order but limit the query to ten rows.
continuation	css	Does that work on older Safari versions too?
continuation	css	Instead, align the card to the top edge.
continuation	css	Now add a subtle gap between them.
continuation	css	And make the container scroll when it overflows.
continuation	zh_chart	再把里面的北美和欧洲单独拆成两列。
continuation	zh_chart	如果把柱状图改成折线图呢？
continuation	zh_chart	剔除后保留前三名地区就好。
continuation	zh_api	把原来的时间范围改成最近三十天。
continuation	zh_api	还要过滤掉草稿状态的记录。
continuation	zh_api	该查询怎么加上分页偏移量？
continuation	zh_bash	另外把匹配到的文件按修改时间排序。
continuation	zh_bash	那些超过一年的能不能先只列路径不删除？
continuation	zh_bash	在此基础上排除子目录 tmp。
continuation	zh_chart	第二步的结果可以直接导到 CSV 吗？
topic_shift	sql	New topic: how does TLS 1.3 shorten the handshake?
topic_shift	css	Switch to something else: compare B-trees and hash indexes.
topic_shift	sheet	Unrelated question: why do eclipses follow the Saros cycle?
topic_shift	sql	In Rust, how do lifetime elision rules apply to methods?
topic_shift	css	Regarding Nginx, how does proxy_buffering affect memory usage?
topic_shift	zh_chart	换个话题：解释一下 Kubernetes Pod 的生命周期阶段。
topic_shift	zh_api	另外问个无关的问题：HTTP/3 为什么改用 QUIC？
topic_shift	zh_bash	关于 Redis，哨兵模式和集群模式有什么架构差异？
topic_shift	sheet	Explain how optical fiber total internal reflection prevents signal loss.
topic_shift	zh_chart	针对 Kafka，解释消费者组偏移量提交的两种方式。
negative_no_clarify	-	Helper \`render(auth, portal)\` raises TypeError: null label. Return just the one-line fix.
negative_no_clarify	-	Function \`build_module(system, service) -> dict\` fails with KeyError: 'id'. Give the minimal fix.
negative_no_clarify	-	In \`pricing.ts\`, \`calc(billing, tier)\` rounds 1.005 down. Suggest a pure integer cents patch.
negative_no_clarify	-	Don't edit any code: explain how \`dashboard.service.ts\` should batch reads safely.
negative_no_clarify	-	Return only the SQL to count distinct users where \`platform = 'ios'\` in \`events.sql\`.
negative_no_clarify	-	Write a standalone Python function \`chunk(items, size) -> list\` with assert examples for size=2.
negative_no_clarify	-	Show the exact curl command for a JSON POST to \`https://example.com/hook\` with timeout 5s.
negative_no_clarify	-	Review this snippet: \`\`\`js\nconst auth = req.headers.x;\nreturn auth.trim();\n\`\`\` and note null safety.
negative_no_clarify	-	Convert \`2026-12-01T08:00:00Z\` to Unix epoch seconds using Python stdlib only.
negative_no_clarify	-	Explain why \`flex-basis: 0\` differs from \`flex-basis: auto\` inside CSS Flexbox.
negative_no_clarify	-	只给代码：用 Go 实现 \`clamp(v, lo, hi int) int\` 纯函数，附上测试断言。
negative_no_clarify	-	函数 \`sync(auth, billing)\` 报 ValueError: bad currency，给出一行修复。
negative_no_clarify	-	不要改任何代码，只列出排查 \`worker.py\` 内存增长的三个步骤。
negative_no_clarify	-	只返回 SQL：从 \`orders\` 表按月统计已支付订单金额，排除测试账号。
negative_no_clarify	-	写一个纯函数 \`slugify(text: str) -> str\`，保留小写字母和数字并附示例输出。
negative_no_clarify	-	解释这段代码 \`\`\`ts\nconst service = map.get(k) ?? null;\n\`\`\` 的空值收敛语义。
negative_no_clarify	-	用正则匹配 24 小时制 HH:MM，给出 Python 示例与边界用例。
negative_no_clarify	-	Compare gzip and zstd compression ratios and CPU cost for JSON logs.
negative_no_clarify	-	Given \`prices = [3, 1, 4]\`, write a JS one-liner returning sorted unique numbers without mutating input.
negative_no_clarify	-	Summarize trade-offs between server-side rendering and static generation for documentation sites.
clarify	-	Our checkout page occasionally stops responding, please debug and fix it.
clarify	-	Build a complete internal portal for our team with user roles and reporting.
clarify	-	Add a notification workflow to our backend services.
clarify	-	Our mobile app sometimes crashes on launch, fix it.
clarify	-	Set up a shared logging module for our company repos.
clarify	-	Refactor our entire billing pipeline so it is cleaner.
clarify	-	Can you integrate analytics into our admin dashboard?
clarify	-	The sync job randomly hangs in our staging environment, please troubleshoot.
clarify	-	我们的订单页面偶尔提交没反应，帮我排查并修一下。
clarify	-	帮我们团队搭建一个带权限和报表的内部后台系统。
clarify	-	给我们的项目加一个消息通知功能。
clarify	-	公司后台的导出按钮有时会卡死，帮忙修好。
clarify	-	帮我把我们几个脚本重构整理成一个公共模块。
clarify	-	我们的缓存同步服务间歇性异常，帮忙排查并修复。
clarify	-	给公司系统接入统一的审计日志模块。
deep_reasoning	-	Two workers process the same job: read status -> run job -> write done. One can pause mid-flight and overwrite a newer write. Show a failure interleaving and a minimal reliable fix.
deep_reasoning	-	Multiple writers update an inventory row with no idempotency key and clients retry on timeout. Prove why double-decrement happens and design a safe protocol.
deep_reasoning	-	A primary node and replica replicate asynchronously; after failover the client reads stale state before catching up. Give a concrete failure timeline and guarantee invariant.
deep_reasoning	-	Two clients renew a lease: check expiry -> pause -> write resource. Can a lease alone guarantee mutual exclusion without fencing tokens? Show the counterexample.
deep_reasoning	-	Analyze a race condition and deadlock between two mutex locks acquired in opposite orders across worker threads.
deep_reasoning	-	Three services execute a checkout saga: reserve stock -> charge card -> create shipment. A timeout occurs during charging after the network drops. Show two inconsistent schedules.
deep_reasoning	-	Compare linearizability and serializability using two concurrent transactions committing separately on partitioned shards.
deep_reasoning	-	An outbox producer uses at-least-once delivery while the consumer crashes after applying side effects before committing offset. Derive the exact duplicate window and fix.
deep_reasoning	-	两个进程并发抢占分布式锁：读取租约 -> 暂停 GC -> 写入存储。没有栅栏令牌时给出覆盖新结果的交错时序与最小可靠修复。
deep_reasoning	-	多个客户端在超时后重试扣款请求，后端没有幂等键且分开提交账本与余额。证明为什么会重复扣款并给出不变式。
deep_reasoning	-	主从节点异步复制且发生主节点崩溃切换，请展示导致已提交写入丢失的具体故障时序与修复方案。
deep_reasoning	-	分析双线程反向加锁引起的死锁与竞态条件，并给出破坏环路等待的证明。
deep_reasoning	-	消费者采用至少一次投递，在写入下游数据库后、提交位点前崩溃。给出导致重复履约的时序窗口及幂等补偿方案。
deep_reasoning	-	并发事务同时读取旧余额并各自独立写入新值，解释为什么会出现丢失更新以及可串行化如何保证安全。
deep_reasoning	-	分布式任务调度器存在两个副本同时续期失败并发生脑裂，说明时钟偏移下的反例与栅栏修复。
single_fact	-	What is the capital of Canada?
single_fact	-	What does HTTP 304 mean?
single_fact	-	Which git command discards unstaged changes to one file?
single_fact	-	Return just the formula to sum cells B2 through B50.
single_fact	-	How do I check free disk space on Linux?
single_fact	-	What is the default port for PostgreSQL?
single_fact	-	Translate 'good evening' into French.
single_fact	-	Convert 5 kilometers to miles.
single_fact	-	What does Array.prototype.at(-1) return?
single_fact	-	hi
single_fact	-	thanks for the help
single_fact	-	HTTP 401 和 403 有什么区别？
single_fact	-	只给命令：查看当前分支最近 5 条 git 提交记录。
single_fact	-	JSON 里允许尾随逗号吗？
single_fact	-	怎么把 UTC 时间戳转成北京时间？
single_fact	-	Redis 的默认端口是多少？
single_fact	-	你好
single_fact	-	谢谢
single_fact	-	CSS 中 em 和 rem 的区别是什么？
single_fact	-	一行命令统计文本文件的行数。`;

const HOLDOUT_CASE_TABLE = String.raw`continuation	sheet	Can you lock only the cells holding those limits?
continuation	sheet	Swap the lower bound to cell F2 while keeping it dynamic.
continuation	sheet	Now show the average instead of the sum.
continuation	sql	Sort the orders by customer email ascending.
continuation	sql	Also join the customer name onto those rows.
continuation	sql	What about pagination for that query?
continuation	css	Make it wrap cleanly on narrow phone screens.
continuation	css	Keep the previous spacing and double the padding.
continuation	css	Does the grid container need an explicit height?
continuation	css	Change the alignment to bottom right instead.
continuation	zh_chart	再把图表里的零值地区隐藏掉。
continuation	zh_chart	那如果还要显示同比增长百分比呢？
continuation	zh_chart	把上面的合计放到表格最后一行。
continuation	zh_api	改成只查询置顶的公告。
continuation	zh_api	基于此再加上标题关键词模糊匹配。
continuation	zh_api	另外把返回字段限制为 id 和 title。
continuation	zh_bash	如果只要统计数量不列文件名怎么改？
continuation	zh_bash	第一步先排除压缩包 .gz 文件。
continuation	zh_bash	它会不会遍历符号链接？
continuation	zh_bash	把结果改成按文件大小从大到小输出。
topic_shift	sql	New topic: how do Bloom filters bound false positive rates?
topic_shift	css	Different topic: explain how lithium-ion batteries age in heat.
topic_shift	sheet	Change the subject: what causes oceanic El Nino cycles?
topic_shift	sql	In Go, how do goroutine stack sizes grow dynamically?
topic_shift	css	For SQLite, what does synchronous=NORMAL trade off in WAL mode?
topic_shift	zh_chart	换一个话题：解释 DNS 递归解析和迭代解析的差异。
topic_shift	zh_api	忘掉刚才那个：TCP 三次握手为什么不能是两次？
topic_shift	zh_bash	针对 Docker，多阶段构建怎么减小镜像体积？
topic_shift	sheet	Explain how JPEG discrete cosine transform discards high-frequency detail.
topic_shift	zh_chart	关于 TypeScript，协变和逆变在函数参数里怎么体现？
negative_no_clarify	-	Method \`load(platform, portal)\` throws SyntaxError: bad token. Give the one-line patch.
negative_no_clarify	-	Script \`migrate.py\` with \`def map_user(auth, module):\` fails with IndexError: out of range. Fix that line.
negative_no_clarify	-	Return just the regex matching semver \`major.minor.patch\` with sample tests.
negative_no_clarify	-	Plan only, do not modify any files: outline steps to inspect \`gateway.go\` goroutine leaks.
negative_no_clarify	-	Only return the SQL query updating \`users.locale\` where \`service = 'web'\`.
negative_no_clarify	-	Write a standalone JS function \`groupBy(rows, key) -> object\` with example output.
negative_no_clarify	-	Give the bash command to verify a SHA-256 checksum from \`release.sha256\`.
negative_no_clarify	-	Check this code \`\`\`py\ndef bill(billing):\n    return billing.amount * 100\n\`\`\` for float precision issues.
negative_no_clarify	-	Format integer cents as \`$12.34\` in TypeScript using \`Intl.NumberFormat\`.
negative_no_clarify	-	Explain why SQL \`NULL = NULL\` evaluates to UNKNOWN rather than TRUE.
negative_no_clarify	-	只给 SQL：统计 \`invoices\` 表中状态为 paid 且金额大于 100 的记录数。
negative_no_clarify	-	函数 \`check(system, workflow)\` 抛 RuntimeError: missing key，给出最小修复。
negative_no_clarify	-	不要修改任何文件，给出检查 \`cache.rs\` 命中率偏低的排查顺序。
negative_no_clarify	-	写一个纯函数 \`median(nums: list[float]) -> float\`，处理偶数长度并附断言。
negative_no_clarify	-	解释这段 \`\`\`go\ntype module struct { auth string }\n\`\`\` 在 JSON 序列化时的行为。
negative_no_clarify	-	用 awk 提取日志第三列并按频次降序打印前 10 行。
negative_no_clarify	-	只返回命令：测试本地 8080 端口是否正在监听。
negative_no_clarify	-	Compare optimistic and pessimistic locking for low-contention web forms.
negative_no_clarify	-	Given \`items = ['b', 'a', 'b']\`, return a Python expression preserving order without duplicates.
negative_no_clarify	-	Summarize trade-offs between polling, SSE, and WebSockets for live status updates.
clarify	-	Our search bar sometimes returns empty results, please fix it.
clarify	-	Build an HR portal for our organization with approvals and onboarding.
clarify	-	Add webhook retries to our platform services.
clarify	-	Our report generator occasionally freezes, help troubleshoot and patch it.
clarify	-	Create a common auth library for our apps.
clarify	-	Refactor our entire ingestion module to be faster.
clarify	-	Set up a customer dashboard for our internal team.
clarify	-	Our webhook consumer intermittently drops events, please debug and fix.
clarify	-	我们的报表导出偶尔报错，帮我排查并修一下。
clarify	-	给公司搭建一个带审批流程的员工门户系统。
clarify	-	帮我们的后台新增一个定时任务模块。
clarify	-	项目里的上传组件有时会卡住，帮忙修好。
clarify	-	把我们这边的邮件脚本抽成一个通用服务。
clarify	-	线上登录服务间歇性失败，帮忙排查根因并修复。
clarify	-	给我们的产品接入一套多租户权限系统。
deep_reasoning	-	Two consumers read the same event partition: fetch -> process -> commit offset. One stalls after processing and retries trigger duplicate credits. Show the failure schedule and fix.
deep_reasoning	-	A cache invalidator deletes the key before the writer commits the DB row while a concurrent reader refills stale data. Show the interleaving timeline and invariant fix.
deep_reasoning	-	Multiple nodes elect a leader using TTL leases under clock skew. Demonstrate a split-brain counterexample and explain how fencing tokens prevent stale overwrites.
deep_reasoning	-	A client sends a non-idempotent transfer request that times out after the server commits. Show why naive retries double-charge and give a minimal reliable fix.
deep_reasoning	-	Perform a security audit of a TOCTOU race condition between file permission check and open across concurrent processes.
deep_reasoning	-	Two replicas merge counters concurrently after a network partition heals without causal clocks. Prove where lost updates occur and how to guarantee convergence.
deep_reasoning	-	Explain whether two-phase commit can avoid blocking when the coordinator crashes right after collecting prepare votes. Provide a failure timeline.
deep_reasoning	-	A background job runs check balance -> wait -> write ledger concurrently across two handlers without atomic transactions. Show two conflicting schedules.
deep_reasoning	-	缓存更新采用先删缓存再写数据库，并发读请求在窗口期把旧值回填。给出导致脏数据的交错时序与最小可靠修复。
deep_reasoning	-	两阶段提交协调者在收到所有参与者预提交投票后崩溃，证明此时参与者为何阻塞并给出故障时间线。
deep_reasoning	-	多个工作节点依赖 TTL 租约争抢主节点，在时钟偏移与网络分区下展示脑裂反例及栅栏令牌修复。
deep_reasoning	-	分析文件权限检查与打开之间的 TOCTOU 竞态条件，说明并发进程下的安全审计结论与原子修复。
deep_reasoning	-	客户端发起非幂等转账遇到网关超时，而服务端已成功落账。证明盲目重试会导致多记账并给出最小可靠设计。
deep_reasoning	-	两个消息消费者并发处理同一任务并各自独立写入状态表，展示丢失更新的故障交错与不变式约束。
deep_reasoning	-	解释主从副本在网络分区恢复后为何发生写冲突覆盖，并给出保证最终一致性的最小条件。
single_fact	-	What is the capital of Norway?
single_fact	-	What does HTTP 204 indicate?
single_fact	-	Which command prints the current working directory in bash?
single_fact	-	Return just the SQL syntax to rename a column.
single_fact	-	How do I view listening TCP ports on Linux?
single_fact	-	What is the default port for HTTPS?
single_fact	-	Translate 'thank you very much' into Spanish.
single_fact	-	Convert 100 Celsius to Fahrenheit.
single_fact	-	What does String.prototype.trim() remove?
single_fact	-	hello
single_fact	-	okay got it
single_fact	-	PUT 和 PATCH 在 REST 里有什么区别？
single_fact	-	只给命令：查看某个进程占用的内存。
single_fact	-	YAML 缩进能用 Tab 吗？
single_fact	-	怎么在 Python 里获取当前毫秒时间戳？
single_fact	-	MySQL 的默认端口是多少？
single_fact	-	嗨
single_fact	-	收到
single_fact	-	TCP 和 UDP 的主要区别是什么？
single_fact	-	一行命令查找目录下所有 .ts 文件。`;

const DEV_CASES: GateCase[] = parseSplitCases("dev", DEV_CASE_TABLE);
const HOLDOUT_CASES: GateCase[] = parseSplitCases("holdout", HOLDOUT_CASE_TABLE);

function evaluateSplit(cases: readonly GateCase[]) {
  let contTotal = 0;
  let falseFresh = 0;
  let shiftTotal = 0;
  let shiftHit = 0;
  let negTotal = 0;
  let negClarify = 0;
  let clarifyTotal = 0;
  let clarifyHit = 0;
  let deepTotal = 0;
  let deepHit = 0;
  let factTotal = 0;
  let factHit = 0;
  const failures: string[] = [];

  for (const c of cases) {
    const shiftP = computeTopicShiftProbability(c.message, c.recentExchanges ?? []);
    const det = classifyCompareTurnDeterministically({
      message: c.message,
      phase: c.phase ?? "direct",
      recentExchanges: c.recentExchanges ?? [],
    });
    if (c.category === "continuation") {
      contTotal += 1;
      if (shiftP >= 0.78) {
        falseFresh += 1;
        failures.push(`${c.id}: false auto_fresh (${shiftP})`);
      }
    } else if (c.category === "topic_shift") {
      shiftTotal += 1;
      if (shiftP >= 0.78) {
        shiftHit += 1;
      } else {
        failures.push(`${c.id}: missed topic_shift (${shiftP})`);
      }
    } else if (c.category === "negative_no_clarify") {
      negTotal += 1;
      if (det.intentClarity === "ambiguous_needs_plan") {
        negClarify += 1;
        failures.push(`${c.id}: false clarify on negative`);
      }
    } else if (c.category === "clarify") {
      clarifyTotal += 1;
      if (det.intentClarity === "ambiguous_needs_plan") {
        clarifyHit += 1;
      } else {
        failures.push(`${c.id}: missed clarify (${det.intentClarity})`);
      }
    } else if (c.category === "deep_reasoning") {
      deepTotal += 1;
      if (det.taskDifficulty === "deep_reasoning") {
        deepHit += 1;
      } else {
        failures.push(`${c.id}: missed deep_reasoning (${det.taskDifficulty})`);
      }
    } else if (c.category === "single_fact") {
      factTotal += 1;
      if (det.taskDifficulty === "trivial") {
        factHit += 1;
      } else {
        failures.push(`${c.id}: missed trivial (${det.taskDifficulty})`);
      }
    }
  }

  return {
    total: cases.length,
    falseFreshRate: falseFresh / contTotal,
    shiftRecall: shiftHit / shiftTotal,
    negClarifyRate: negClarify / negTotal,
    clarifyRecall: clarifyHit / clarifyTotal,
    deepRecall: deepHit / deepTotal,
    factTrivialRate: factHit / factTotal,
    failures,
  };
}

describe("Clara R1 QA regression tests (P1-1, P1-2, P2-1, P2-3)", () => {
  it("P1-1: redacts secrets before slicing and JSON.stringify in compact judge prompts and failed-turn history", async () => {
    const capturedJudgePrompts: string[] = [];
    let shouldFailMain = false;
    const poolProvider = createMockHttpPoolProvider({
      id: "pool-p1-1",
      label: "Pool P1-1",
      judgeResponse: {
        intentClarity: "clear_actionable",
        confidence: 0.85,
        topicShiftP: 0.1,
        taskDifficulty: "standard",
        taskDifficultyP: 0.8,
      },
      onJudge: ({ content }) => {
        capturedJudgePrompts.push(content);
      },
      onMain: () => {
        if (shouldFailMain) {
          throw new Error("transient failure");
        }
        return "ok";
      },
    });
    const basePrefix = "We should revisit the approval experience soon. ";
    const bridgeSecret = "sk-bridge-secret-boundary-987654";
    const pemKey = [
      "-----BEGIN PRIVATE " + "KEY-----",
      "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7".repeat(4),
      "-----END PRIVATE " + "KEY-----",
    ].join("\n");
    const opaqueHistorySecret = "opaque-history-secret-boundary-654321";

    const runner = new DualCompareRunner({ httpJudgeTimeoutMs: 500 });
    try {
      await runPaceHelmTurn(
        runner,
        poolProvider,
        "p1-1-bridge",
        "b1",
        `${basePrefix}${"note ".repeat(40)} ${bridgeSecret}`,
        "gpt-5",
        [bridgeSecret],
      );
      expect(capturedJudgePrompts[0]).not.toContain("sk-bridge");
      expect(capturedJudgePrompts[0]).not.toContain("secret-boundary");

      await runPaceHelmTurn(
        runner,
        poolProvider,
        "p1-1-pem",
        "p1",
        `${basePrefix}${"note ".repeat(34)}\n${pemKey}`,
        "gpt-5",
      );
      expect(capturedJudgePrompts[1]).not.toContain("MIIEvQIBAD");

      await runPaceHelmTurn(
        runner,
        poolProvider,
        "p1-1-quoted",
        "q1",
        `${basePrefix}with password="SuperSecretPassword123" API_KEY="TopSecretApiKey456" {"api_key":"JsonSecretValue789"}`,
        "gpt-5",
      );
      expect(capturedJudgePrompts[2]).not.toContain("SuperSecretPassword123");
      expect(capturedJudgePrompts[2]).not.toContain("TopSecretApiKey456");
      expect(capturedJudgePrompts[2]).not.toContain("JsonSecretValue789");

      shouldFailMain = true;
      const failEvents = await runPaceHelmTurn(
        runner,
        poolProvider,
        "p1-1-fail",
        "f1",
        `We should revisit the approval experience soon ref ${opaqueHistorySecret}`,
        "gpt-5",
        [opaqueHistorySecret],
      );
      expect(failEvents.some((e) => e.type === "RUN_ERROR")).toBe(true);

      shouldFailMain = false;
      await runPaceHelmTurn(
        runner,
        poolProvider,
        "p1-1-fail",
        "f2",
        "We should also revisit the review cadence soon.",
        "gpt-5",
        [opaqueHistorySecret],
      );
      expect(capturedJudgePrompts).toHaveLength(5);
      expect(capturedJudgePrompts[4]).toContain("[no response: error]");
      expect(capturedJudgePrompts[4]).not.toContain("opaque-hi");
      expect(capturedJudgePrompts[4]).not.toContain(opaqueHistorySecret);
    } finally {
      runner.dispose();
    }
  });

  it("P1-2: skips non-streaming fallback when partial OpenAI SSE deltas were already emitted", async () => {
    let mode: "partial" | "empty" = "partial";
    let fetchCalls = 0;
    const detected = detectLocalProviders({
      env: { OPENAI_API_KEY: "sk-p12-test-1234567890", OPENAI_MODEL: "gpt-5" },
      cliBinaryOverrides: { claude: null, codex: null },
      fetchImpl: async (_url, init) => {
        fetchCalls += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        if (body.stream === true) {
          const content =
            mode === "partial"
              ? 'data: {"model":"gpt-5","choices":[{"delta":{"content":"Partial "}}]}\n\n'
              : 'data: {"model":"gpt-5","choices":[{"delta":{}}]}\n\n';
          return new Response(content, {
            status: 200,
            headers: { "content-type": "text/event-stream; charset=utf-8" },
          });
        }
        return new Response(
          JSON.stringify({
            model: "gpt-5",
            choices: [{ message: { content: "Full fallback answer" } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const openai = detected.adapters.find((a) => a.descriptor.id === "openai")!;

    const partialDeltas: string[] = [];
    const partialRes = await openai.runTurn({
      threadId: "p12-partial",
      runId: "r1",
      messages: [{ role: "user", content: "hi" }],
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 120_000,
      onDelta: (d) => partialDeltas.push(d),
    });
    expect(partialRes.text).toBe("Partial ");
    expect(partialDeltas.join("")).toBe(partialRes.text);
    expect(fetchCalls).toBe(1);

    mode = "empty";
    fetchCalls = 0;
    const emptyDeltas: string[] = [];
    const emptyRes = await openai.runTurn({
      threadId: "p12-empty",
      runId: "r2",
      messages: [{ role: "user", content: "hi" }],
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 120_000,
      onDelta: (d) => emptyDeltas.push(d),
    });
    expect(emptyRes.text).toBe("Full fallback answer");
    expect(emptyDeltas.join("")).toBe(emptyRes.text);
    expect(fetchCalls).toBe(2);
  });

  it("P2-1: cancels the OpenAI SSE reader when decoded text exceeds 4 MiB", async () => {
    let cancelCalled = false;
    let pulled = 0;
    const encoder = new TextEncoder();
    const frameBytes = encoder.encode(
      `data: ${JSON.stringify({ model: "gpt-5", choices: [{ delta: { content: "x".repeat(512 * 1024) } }] })}\n\n`,
    );
    const detected = detectLocalProviders({
      env: { OPENAI_API_KEY: "sk-p21-test-1234567890", OPENAI_MODEL: "gpt-5" },
      cliBinaryOverrides: { claude: null, codex: null },
      fetchImpl: async () => {
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (pulled >= 16) {
              controller.close();
              return;
            }
            pulled += 1;
            controller.enqueue(frameBytes);
          },
          cancel() {
            cancelCalled = true;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream; charset=utf-8" },
        });
      },
    });
    const openai = detected.adapters.find((a) => a.descriptor.id === "openai")!;

    await expect(
      openai.runTurn({
        threadId: "p21-cap",
        runId: "r1",
        messages: [{ role: "user", content: "hi" }],
        signal: AbortSignal.timeout(5_000),
        timeoutMs: 120_000,
        onDelta: () => {},
      }),
    ).rejects.toThrow(/exceeded size limit/i);
    expect(cancelCalled).toBe(true);
    expect(pulled).toBeLessThan(16);
  });

  it("P2-3: clamps and validates clarityP, taskDifficultyP, and topicShiftP in judge fusion", () => {
    const det = classifyCompareTurnWithCertainty({
      message: "We should revisit the approval experience soon.",
      phase: "direct",
      recentExchanges: [],
    });

    const highClamped = fuseCompareJudgeDecisions(
      det,
      JSON.stringify({
        intentClarity: "ambiguous_needs_plan",
        clarityP: 99,
        topicShiftP: 99,
        taskDifficulty: "complex",
        taskDifficultyP: 99,
      }),
    );
    expect(highClamped.verdict.intentClarity).toBe("ambiguous_needs_plan");
    expect(highClamped.verdict.clarityP).toBe(1);
    expect(highClamped.verdict.taskDifficulty).toBe("complex");
    expect(highClamped.verdict.taskDifficultyP).toBe(1);
    expect(highClamped.verdict.topicShiftP).toBeGreaterThanOrEqual(0);
    expect(highClamped.verdict.topicShiftP).toBeLessThanOrEqual(1);

    const lowClamped = fuseCompareJudgeDecisions(
      det,
      JSON.stringify({
        intentClarity: "ambiguous_needs_plan",
        clarityP: -5,
        taskDifficulty: "complex",
        taskDifficultyP: -5,
      }),
    );
    expect(lowClamped.verdict.intentClarity).not.toBe("ambiguous_needs_plan");
    expect(lowClamped.verdict.clarityP).toBeGreaterThanOrEqual(0);
    expect(lowClamped.verdict.clarityP).toBeLessThanOrEqual(1);
    expect(lowClamped.verdict.taskDifficulty).toBe(det.verdict.taskDifficulty);
    expect(lowClamped.verdict.taskDifficultyP).toBeGreaterThanOrEqual(0);
    expect(lowClamped.verdict.taskDifficultyP).toBeLessThanOrEqual(1);

    const nonFinite = fuseCompareJudgeDecisions(
      det,
      '{"intentClarity":"ambiguous_needs_plan","clarityP":1e309,"topicShiftP":1e309,"taskDifficulty":"complex","taskDifficultyP":1e309}',
    );
    expect(Number.isFinite(nonFinite.verdict.clarityP)).toBe(true);
    expect(Number.isFinite(nonFinite.verdict.taskDifficultyP)).toBe(true);
    expect(Number.isFinite(nonFinite.verdict.topicShiftP)).toBe(true);
    expect(nonFinite.verdict.intentClarity).not.toBe("ambiguous_needs_plan");
    expect(nonFinite.verdict.clarityP).toBe(det.verdict.clarityP);
    expect(nonFinite.verdict.taskDifficulty).toBe("complex");
    expect(nonFinite.verdict.taskDifficultyP).toBe(0.78);

    const ambDet = classifyCompareTurnWithCertainty({
      message: "Add a weekly digest feature.",
      phase: "direct",
      recentExchanges: [],
    });
    expect(ambDet.certainty).not.toBe("high");
    expect(ambDet.verdict.intentClarity).toBe("ambiguous_needs_plan");
    const clarifyToDirect = fuseCompareJudgeDecisions(
      ambDet,
      JSON.stringify({
        intentClarity: "clear_actionable",
        clarityP: 99,
      }),
    );
    expect(clarifyToDirect.verdict.intentClarity).toBe("clear_actionable");
    expect(clarifyToDirect.verdict.clarityP).toBe(1);
  });
});

describe("200-case bilingual offline routing benchmark gate", () => {
  it("contains 100 dev + 100 holdout unique cases with zero R1 benchmark prompt terms", () => {
    expect(DEV_CASES).toHaveLength(100);
    expect(HOLDOUT_CASES).toHaveLength(100);
    const forbidden = [
      "COUNTIFS",
      "byScore",
      "weekly usage report",
      "glm-5.4",
      "archive.tar.gz",
      "visits(uid)",
      "B2:B90",
      "盘点交接",
    ];
    const allMessages = [...DEV_CASES, ...HOLDOUT_CASES].map((c) => c.message);
    expect(new Set(allMessages).size).toBe(200);
    for (const term of forbidden) {
      expect(allMessages.some((m) => m.includes(term))).toBe(false);
    }
  });

  it("passes routing quality gates on both dev (100) and holdout (100) splits", () => {
    const dev = evaluateSplit(DEV_CASES);
    const holdout = evaluateSplit(HOLDOUT_CASES);

    expect(dev.falseFreshRate, dev.failures.join("; ")).toBeLessThanOrEqual(0.02);
    expect(dev.shiftRecall, dev.failures.join("; ")).toBeGreaterThanOrEqual(0.9);
    expect(dev.negClarifyRate, dev.failures.join("; ")).toBe(0);
    expect(dev.clarifyRecall, dev.failures.join("; ")).toBeGreaterThanOrEqual(0.9);
    expect(dev.deepRecall, dev.failures.join("; ")).toBeGreaterThanOrEqual(0.9);
    expect(dev.factTrivialRate, dev.failures.join("; ")).toBeGreaterThanOrEqual(0.95);

    expect(holdout.falseFreshRate, holdout.failures.join("; ")).toBeLessThanOrEqual(0.02);
    expect(holdout.shiftRecall, holdout.failures.join("; ")).toBeGreaterThanOrEqual(0.9);
    expect(holdout.negClarifyRate, holdout.failures.join("; ")).toBe(0);
    expect(holdout.clarifyRecall, holdout.failures.join("; ")).toBeGreaterThanOrEqual(0.9);
    expect(holdout.deepRecall, holdout.failures.join("; ")).toBeGreaterThanOrEqual(0.9);
    expect(holdout.factTrivialRate, holdout.failures.join("; ")).toBeGreaterThanOrEqual(0.95);
  });

  it("handles pathological long inputs in linear time without backtracking", () => {
    const prior: BriefExchange[] = [
      { role: "user", text: "Explain how SQLite WAL mode works." },
      { role: "assistant", text: "It appends changes to a separate write-ahead log." },
    ];
    const samples: Array<[string, () => unknown]> = [
      [
        "classifyCompareTurnWithCertainty(好的 repeat)",
        () =>
          classifyCompareTurnWithCertainty({
            message: "好的".repeat(10_000),
            phase: "clarifying",
            recentExchanges: prior,
          }),
      ],
      [
        "computeTopicShiftProbability(spaces)",
        () => computeTopicShiftProbability(" ".repeat(50_000), prior, "direct"),
      ],
      [
        "extractValidJudgeJsonText(long whitespace)",
        () => extractValidJudgeJsonText(`\`\`\`json${" ".repeat(50_000)}\`\`\``),
      ],
      [
        "classifyCompareTurnWithCertainty(a repeat)",
        () =>
          classifyCompareTurnWithCertainty({
            message: "a ".repeat(20_000),
            phase: "direct",
            recentExchanges: prior,
          }),
      ],
    ];
    for (const [label, run] of samples) {
      const start = performance.now();
      run();
      const elapsedMs = performance.now() - start;
      expect(elapsedMs, `${label} took ${elapsedMs.toFixed(2)}ms`).toBeLessThan(300);
    }
  });
});
