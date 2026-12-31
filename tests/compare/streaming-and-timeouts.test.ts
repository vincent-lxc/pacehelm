import { afterEach, describe, expect, it } from "vitest";
import { parseAgUiSseChunk, type AgUiEvent } from "../../packages/ag-ui/index.ts";
import {
  COMPARE_BRIDGE_REQUEST_TIMEOUT_MS,
  detectLocalProviders,
  DualCompareRunner,
  resolveStreamTimeoutBudgets,
  startCompareBridgeServer,
  type CompareBridgeServerHandle,
} from "../../packages/compare/index.ts";
import { rawHttpRequest } from "./http-test-helper.ts";

const activeHandles: CompareBridgeServerHandle[] = [];

afterEach(async () => {
  while (activeHandles.length > 0) {
    const handle = activeHandles.pop();
    if (handle) await handle.close();
  }
});

function createTimedSseResponse(params: {
  chunks: ReadonlyArray<{ delayMs: number; frame: string }>;
  hangAfterChunks?: boolean;
  errorAfterChunks?: Error;
  onCancel?: () => void;
}): Response {
  const encoder = new TextEncoder();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let elapsed = 0;
      for (const item of params.chunks) {
        elapsed += item.delayMs;
        const timer = setTimeout(() => {
          timers.delete(timer);
          try {
            controller.enqueue(encoder.encode(item.frame));
          } catch {
            // Stream was already cancelled or closed.
          }
        }, elapsed);
        timers.add(timer);
      }
      if (params.errorAfterChunks) {
        const err = params.errorAfterChunks;
        const timer = setTimeout(() => {
          timers.delete(timer);
          try {
            controller.error(err);
          } catch {
            // Stream was already cancelled or closed.
          }
        }, elapsed + 10);
        timers.add(timer);
      } else if (!params.hangAfterChunks) {
        const timer = setTimeout(() => {
          timers.delete(timer);
          try {
            controller.close();
          } catch {
            // Stream was already cancelled or closed.
          }
        }, elapsed + 5);
        timers.add(timer);
      }
    },
    cancel() {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      params.onCancel?.();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

function createPeriodicSseResponse(params: {
  intervalMs: number;
  frameFactory: (seq: number) => string;
  onCancel?: () => void;
}): Response {
  const encoder = new TextEncoder();
  let interval: ReturnType<typeof setInterval> | null = null;
  let seq = 0;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(params.frameFactory(seq++)));
      interval = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(params.frameFactory(seq++)));
        } catch {
          if (interval !== null) clearInterval(interval);
          interval = null;
        }
      }, params.intervalMs);
    },
    cancel() {
      if (interval !== null) clearInterval(interval);
      interval = null;
      params.onCancel?.();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

async function withLeakTracker<T>(
  parentController: AbortController,
  run: () => Promise<T>,
): Promise<{
  outcome: { ok: true; value: T } | { ok: false; error: unknown };
  leakedTimers: number;
  leakedAbortListeners: number;
}> {
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const origAddListener = parentController.signal.addEventListener.bind(parentController.signal);
  const origRemoveListener = parentController.signal.removeEventListener.bind(parentController.signal);

  const pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  type AbortListener = Parameters<AbortSignal["addEventListener"]>[1];
  const activeAbortListeners = new Set<AbortListener>();

  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    const handle = origSetTimeout(() => {
      pendingTimers.delete(handle);
      fn(...args);
    }, delay);
    pendingTimers.add(handle);
    return handle;
  }) as unknown as typeof setTimeout;

  globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout> | undefined) => {
    if (id !== undefined) pendingTimers.delete(id);
    return origClearTimeout(id);
  }) as typeof clearTimeout;

  parentController.signal.addEventListener = ((
    type: string,
    listener: AbortListener,
    options?: Parameters<AbortSignal["addEventListener"]>[2],
  ) => {
    if (type === "abort" && listener) activeAbortListeners.add(listener);
    return origAddListener(type, listener, options);
  }) as AbortSignal["addEventListener"];

  parentController.signal.removeEventListener = ((
    type: string,
    listener: AbortListener,
    options?: Parameters<AbortSignal["removeEventListener"]>[2],
  ) => {
    if (type === "abort" && listener) activeAbortListeners.delete(listener);
    return origRemoveListener(type, listener, options);
  }) as AbortSignal["removeEventListener"];

  try {
    const value = await run();
    return {
      outcome: { ok: true, value },
      leakedTimers: pendingTimers.size,
      leakedAbortListeners: activeAbortListeners.size,
    };
  } catch (error) {
    return {
      outcome: { ok: false, error },
      leakedTimers: pendingTimers.size,
      leakedAbortListeners: activeAbortListeners.size,
    };
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    parentController.signal.addEventListener = origAddListener;
    parentController.signal.removeEventListener = origRemoveListener;
    for (const timer of pendingTimers) origClearTimeout(timer);
    pendingTimers.clear();
  }
}

describe("resolveStreamTimeoutBudgets", () => {
  it("keeps >=10s idle budgets capped at 240s-300s and scales <10s proportionally", () => {
    expect(resolveStreamTimeoutBudgets(undefined)).toEqual({
      idleTimeoutMs: 60_000,
      totalTimeoutMs: 240_000,
    });
    expect(resolveStreamTimeoutBudgets(0)).toEqual({
      idleTimeoutMs: 60_000,
      totalTimeoutMs: 240_000,
    });
    expect(resolveStreamTimeoutBudgets(100)).toEqual({
      idleTimeoutMs: 100,
      totalTimeoutMs: 400,
    });
    expect(resolveStreamTimeoutBudgets(5_000)).toEqual({
      idleTimeoutMs: 5_000,
      totalTimeoutMs: 20_000,
    });
    expect(resolveStreamTimeoutBudgets(9_999)).toEqual({
      idleTimeoutMs: 9_999,
      totalTimeoutMs: 39_996,
    });
    expect(resolveStreamTimeoutBudgets(10_000)).toEqual({
      idleTimeoutMs: 10_000,
      totalTimeoutMs: 240_000,
    });
    expect(resolveStreamTimeoutBudgets(60_000)).toEqual({
      idleTimeoutMs: 60_000,
      totalTimeoutMs: 240_000,
    });
    expect(resolveStreamTimeoutBudgets(150_000)).toEqual({
      idleTimeoutMs: 150_000,
      totalTimeoutMs: 300_000,
    });
    expect(resolveStreamTimeoutBudgets(200_000)).toEqual({
      idleTimeoutMs: 200_000,
      totalTimeoutMs: 300_000,
    });
  });
});

describe("OpenAI-compatible / Ollama default SSE streaming & dual-budget timeouts", () => {
  it("defaults to SSE at 5s/60s with onDelta, handles Ollama, stream_options 422 cache, JSON fallback, incomplete retry, and partial no-retry", async () => {
    const reqs: Array<{ url: string; body: Record<string, unknown> }> = [];
    let mode: "sse" | "stream_opts_422" | "json" | "reasoning_only" | "partial_error" = "sse";

    const detected = detectLocalProviders({
      env: {
        OPENAI_API_KEY: "sk-stream-default-123456",
        OPENAI_MODEL: "gpt-5",
        OLLAMA_HOST: "http://127.0.0.1:11434",
        OLLAMA_MODEL: "qwen2.5:7b",
      },
      autoProbeLocal: false,
      cliBinaryOverrides: { claude: null, codex: null },
      fetchImpl: async (url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        reqs.push({ url: String(url), body });
        if (mode === "stream_opts_422" && "stream_options" in body) {
          return new Response(
            JSON.stringify({ error: { message: "stream_options include_usage unsupported" } }),
            { status: 422 },
          );
        }
        if (mode === "json") {
          return new Response(
            JSON.stringify({
              model: body.model,
              choices: [{ message: { content: "json-fallback-reply" } }],
              usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (mode === "reasoning_only" && body.stream === true) {
          return new Response(
            [
              'data: {"model":"gpt-5","choices":[{"delta":{"reasoning_content":"thinking..."}}]}\n\n',
              "data: [DONE]\n\n",
            ].join(""),
            { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } },
          );
        }
        if (mode === "partial_error" && body.stream === true) {
          return createTimedSseResponse({
            chunks: [
              {
                delayMs: 5,
                frame: 'data: {"model":"gpt-5","choices":[{"delta":{"content":"Part1 "}}]}\n\n',
              },
            ],
            errorAfterChunks: new Error("socket reset mid-stream"),
          });
        }
        if (body.stream === true) {
          return new Response(
            [
              'data: {"model":"gpt-5","choices":[{"delta":{"content":"Hi "}}]}\n\n',
              'data: {"model":"gpt-5","choices":[{"delta":{"content":"there"}}]}\n\n',
              'data: {"model":"gpt-5","choices":[],"usage":{"prompt_tokens":8,"completion_tokens":4,"total_tokens":12}}\n\n',
              "data: [DONE]\n\n",
            ].join(""),
            { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } },
          );
        }
        return new Response(
          JSON.stringify({
            model: body.model,
            choices: [{ message: { content: "non-stream-recovery" } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const openai = detected.adapters.find((a) => a.descriptor.id === "openai")!;
    const ollama = detected.adapters.find((a) => a.descriptor.id === "ollama")!;

    // 5s and 60s with onDelta default to stream: true.
    for (const timeoutMs of [5_000, 60_000]) {
      reqs.length = 0;
      const deltas: string[] = [];
      const res = await openai.runTurn({
        threadId: `oa-${timeoutMs}`,
        runId: `r-${timeoutMs}`,
        messages: [{ role: "user", content: "hi" }],
        signal: AbortSignal.timeout(5_000),
        timeoutMs,
        onDelta: (d) => deltas.push(d),
      });
      expect(reqs[0].body.stream).toBe(true);
      expect(reqs[0].body.stream_options).toEqual({ include_usage: true });
      expect(deltas).toEqual(["Hi ", "there"]);
      expect(res.text).toBe("Hi there");
    }

    // Ollama defaults to SSE too.
    reqs.length = 0;
    const ollamaDeltas: string[] = [];
    const ollamaRes = await ollama.runTurn({
      threadId: "ol-1",
      runId: "r-ol",
      messages: [{ role: "user", content: "hi" }],
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 60_000,
      onDelta: (d) => ollamaDeltas.push(d),
    });
    expect(reqs[0].url).toContain("11434/v1/chat/completions");
    expect(reqs[0].body.stream).toBe(true);
    expect(ollamaDeltas).toEqual(["Hi ", "there"]);
    expect(ollamaRes.text).toBe("Hi there");

    // 422 stream_options negative cache does not poison effort or token limit field.
    reqs.length = 0;
    mode = "stream_opts_422";
    const cachedRes = await openai.runTurn({
      threadId: "oa-422",
      runId: "r-422",
      messages: [{ role: "user", content: "hi" }],
      effort: "medium",
      maxTokens: 256,
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 60_000,
      onDelta: () => {},
    });
    expect(reqs).toHaveLength(2);
    expect(reqs[0].body.stream_options).toEqual({ include_usage: true });
    expect(reqs[1].body.stream_options).toBeUndefined();
    expect(reqs[1].body.reasoning_effort).toBe("medium");
    expect(reqs[1].body.max_completion_tokens).toBe(256);
    expect(cachedRes.effortApplied).toBe(true);

    // Next call skips stream_options immediately.
    reqs.length = 0;
    mode = "sse";
    await openai.runTurn({
      threadId: "oa-422-next",
      runId: "r-422-next",
      messages: [{ role: "user", content: "hi" }],
      effort: "medium",
      maxTokens: 256,
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 60_000,
      onDelta: () => {},
    });
    expect(reqs).toHaveLength(1);
    expect(reqs[0].body.stream_options).toBeUndefined();

    // Non-SSE JSON response emits text once.
    reqs.length = 0;
    mode = "json";
    const jsonDeltas: string[] = [];
    const jsonRes = await openai.runTurn({
      threadId: "oa-json",
      runId: "r-json",
      messages: [{ role: "user", content: "hi" }],
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 60_000,
      onDelta: (d) => jsonDeltas.push(d),
    });
    expect(jsonRes.text).toBe("json-fallback-reply");
    expect(jsonDeltas).toEqual(["json-fallback-reply"]);
    expect(reqs).toHaveLength(1);

    // Reasoning-only SSE (!emittedDelta) retries once non-streaming.
    reqs.length = 0;
    mode = "reasoning_only";
    const recDeltas: string[] = [];
    const recRes = await openai.runTurn({
      threadId: "oa-reason-only",
      runId: "r-ro",
      messages: [{ role: "user", content: "hi" }],
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 60_000,
      onDelta: (d) => recDeltas.push(d),
    });
    expect(reqs).toHaveLength(2);
    expect(reqs[0].body.stream).toBe(true);
    expect(reqs[1].body.stream).toBeUndefined();
    expect(recRes.text).toBe("non-stream-recovery");
    expect(recDeltas).toEqual(["non-stream-recovery"]);

    // Mid-stream error after partial delta NEVER retries.
    reqs.length = 0;
    mode = "partial_error";
    const partialDeltas: string[] = [];
    await expect(
      openai.runTurn({
        threadId: "oa-part-err",
        runId: "r-pe",
        messages: [{ role: "user", content: "hi" }],
        signal: AbortSignal.timeout(5_000),
        timeoutMs: 60_000,
        onDelta: (d) => partialDeltas.push(d),
      }),
    ).rejects.toThrow(/socket reset mid-stream/);
    expect(reqs).toHaveLength(1);
    expect(partialDeltas).toEqual(["Part1 "]);
  });

  it("enforces idle watchdog, total cap, parent abort, and zero timer/listener leaks across stream outcomes", async () => {
    let scenario: "active" | "stall" | "slow_drip" | "parent_abort" = "active";
    let cancelCount = 0;

    const detected = detectLocalProviders({
      env: { OPENAI_API_KEY: "sk-budget-test-123456", OPENAI_MODEL: "gpt-5" },
      cliBinaryOverrides: { claude: null, codex: null },
      fetchImpl: async () => {
        if (scenario === "active") {
          return createTimedSseResponse({
            chunks: [
              { delayMs: 40, frame: 'data: {"model":"gpt-5","choices":[{"delta":{"reasoning_content":"r1"}}]}\n\n' },
              { delayMs: 45, frame: 'data: {"model":"gpt-5","choices":[{"delta":{"content":"A"}}]}\n\n' },
              { delayMs: 45, frame: 'data: {"model":"gpt-5","choices":[{"delta":{"content":"B"}}]}\n\n' },
              { delayMs: 45, frame: 'data: {"model":"gpt-5","choices":[{"delta":{"content":"C"}}]}\n\n' },
              { delayMs: 35, frame: "data: [DONE]\n\n" },
            ],
            onCancel: () => {
              cancelCount += 1;
            },
          });
        }
        if (scenario === "stall") {
          return createTimedSseResponse({
            chunks: [
              { delayMs: 10, frame: 'data: {"model":"gpt-5","choices":[{"delta":{"content":"first"}}]}\n\n' },
            ],
            hangAfterChunks: true,
            onCancel: () => {
              cancelCount += 1;
            },
          });
        }
        return createPeriodicSseResponse({
          intervalMs: 45,
          frameFactory: (seq) =>
            `data: {"model":"gpt-5","choices":[{"delta":{"content":"t${seq}"}}]}\n\n`,
          onCancel: () => {
            cancelCount += 1;
          },
        });
      },
    });
    const openai = detected.adapters.find((a) => a.descriptor.id === "openai")!;

    // 1. Active slow stream (> idleTimeoutMs = 100ms, < totalTimeoutMs = 400ms) succeeds with zero leaks.
    scenario = "active";
    const activeParent = new AbortController();
    const activeStart = Date.now();
    const activeCheck = await withLeakTracker(activeParent, () =>
      openai.runTurn({
        threadId: "b-active",
        runId: "r1",
        messages: [{ role: "user", content: "slow active" }],
        signal: activeParent.signal,
        timeoutMs: 100,
        onDelta: () => {},
      }),
    );
    const activeElapsed = Date.now() - activeStart;
    expect(activeCheck.outcome.ok).toBe(true);
    if (activeCheck.outcome.ok) {
      expect(activeCheck.outcome.value.text).toBe("ABC");
    }
    expect(activeElapsed).toBeGreaterThanOrEqual(180);
    expect(activeCheck.leakedTimers).toBe(0);
    expect(activeCheck.leakedAbortListeners).toBe(0);

    // 2. Idle stall triggers around idleTimeoutMs (~100ms) and cancels reader with zero leaks.
    scenario = "stall";
    cancelCount = 0;
    const stallParent = new AbortController();
    const stallStart = Date.now();
    const stallCheck = await withLeakTracker(stallParent, () =>
      openai.runTurn({
        threadId: "b-stall",
        runId: "r2",
        messages: [{ role: "user", content: "stall" }],
        signal: stallParent.signal,
        timeoutMs: 100,
        onDelta: () => {},
      }),
    );
    const stallElapsed = Date.now() - stallStart;
    expect(stallCheck.outcome.ok).toBe(false);
    if (!stallCheck.outcome.ok) {
      expect(String(stallCheck.outcome.error)).toMatch(/stalled/i);
    }
    expect(stallElapsed).toBeLessThan(320);
    expect(cancelCount).toBe(1);
    expect(stallCheck.leakedTimers).toBe(0);
    expect(stallCheck.leakedAbortListeners).toBe(0);

    // 3. Slow-drip infinite stream hits total cap (~400ms) and cancels reader with zero leaks.
    scenario = "slow_drip";
    cancelCount = 0;
    const dripParent = new AbortController();
    const dripStart = Date.now();
    const dripCheck = await withLeakTracker(dripParent, () =>
      openai.runTurn({
        threadId: "b-drip",
        runId: "r3",
        messages: [{ role: "user", content: "drip" }],
        signal: dripParent.signal,
        timeoutMs: 100,
        onDelta: () => {},
      }),
    );
    const dripElapsed = Date.now() - dripStart;
    expect(dripCheck.outcome.ok).toBe(false);
    if (!dripCheck.outcome.ok) {
      expect(String(dripCheck.outcome.error)).toMatch(/total timeout/i);
    }
    expect(dripElapsed).toBeGreaterThanOrEqual(350);
    expect(dripElapsed).toBeLessThan(1_000);
    expect(cancelCount).toBe(1);
    expect(dripCheck.leakedTimers).toBe(0);
    expect(dripCheck.leakedAbortListeners).toBe(0);

    // 4. External parent abort terminates immediately and cancels reader with zero leaks.
    scenario = "parent_abort";
    cancelCount = 0;
    const abortParent = new AbortController();
    const abortTimer = setTimeout(() => abortParent.abort(new Error("user cancelled")), 60);
    const abortStart = Date.now();
    const abortCheck = await withLeakTracker(abortParent, () =>
      openai.runTurn({
        threadId: "b-abort",
        runId: "r4",
        messages: [{ role: "user", content: "abort" }],
        signal: abortParent.signal,
        timeoutMs: 500,
        onDelta: () => {},
      }),
    );
    clearTimeout(abortTimer);
    const abortElapsed = Date.now() - abortStart;
    expect(abortCheck.outcome.ok).toBe(false);
    if (!abortCheck.outcome.ok) {
      expect(String(abortCheck.outcome.error)).toMatch(/user cancelled/i);
    }
    expect(abortElapsed).toBeLessThan(350);
    expect(cancelCount).toBe(1);
    expect(abortCheck.leakedTimers).toBe(0);
    expect(abortCheck.leakedAbortListeners).toBe(0);
  });

  it("keeps DualCompareRunner judge non-streaming while Raw and non-deep_reasoning +PaceHelm stream past providerTimeoutMs", async () => {
    const seenRequests: Array<{ stream?: boolean; isJudge: boolean }> = [];
    const detected = detectLocalProviders({
      env: { OPENAI_API_KEY: "sk-runner-sse-123456", OPENAI_MODEL: "gpt-5" },
      cliBinaryOverrides: { claude: null, codex: null },
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          stream?: boolean;
          messages?: Array<{ content?: string }>;
        };
        const isJudge = (body.messages ?? []).some((m) =>
          (m.content ?? "").includes("Classify turn. Raw JSON only"),
        );
        seenRequests.push({ stream: body.stream, isJudge });
        if (isJudge) {
          return new Response(
            JSON.stringify({
              model: "gpt-5",
              choices: [
                {
                  message: {
                    content:
                      '{"intentClarity":"clear_actionable","confidence":0.9,"topicShiftP":0.05,"taskDifficulty":"standard","taskDifficultyP":0.9}',
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return createTimedSseResponse({
          chunks: [
            { delayMs: 45, frame: 'data: {"model":"gpt-5","choices":[{"delta":{"content":"one "}}]}\n\n' },
            { delayMs: 45, frame: 'data: {"model":"gpt-5","choices":[{"delta":{"content":"two "}}]}\n\n' },
            { delayMs: 45, frame: 'data: {"model":"gpt-5","choices":[{"delta":{"content":"three"}}]}\n\n' },
            { delayMs: 45, frame: "data: [DONE]\n\n" },
          ],
        });
      },
    });
    const openai = detected.adapters.find((a) => a.descriptor.id === "openai")!;
    const runner = new DualCompareRunner({ providerTimeoutMs: 120, enableHttpModelJudge: true });
    try {
      const rawEvents: AgUiEvent[] = [];
      await runner.runLane({
        lane: "raw",
        input: { threadId: "live-raw", runId: "r1", messages: [{ role: "user", content: "Hello" }] },
        provider: openai,
        signal: AbortSignal.timeout(5_000),
        onEvent: (e) => rawEvents.push(e),
        secrets: [],
      });
      expect(rawEvents.some((e) => e.type === "RUN_FINISHED")).toBe(true);
      expect(
        rawEvents
          .filter((e) => e.type === "TEXT_MESSAGE_CONTENT")
          .map((e) => e.delta)
          .join(""),
      ).toBe("one two three");

      const phEvents: AgUiEvent[] = [];
      await runner.runLane({
        lane: "pacehelm",
        input: {
          threadId: "live-ph",
          runId: "p1",
          messages: [
            {
              role: "user",
              content: "Evaluate caching choices for a read-heavy catalog with bursty updates.",
            },
          ],
        },
        provider: openai,
        signal: AbortSignal.timeout(5_000),
        onEvent: (e) => phEvents.push(e),
        secrets: [],
      });
      expect(phEvents.some((e) => e.type === "RUN_FINISHED")).toBe(true);
      expect(seenRequests.some((r) => r.isJudge && r.stream === undefined)).toBe(true);
      expect(seenRequests.filter((r) => !r.isJudge).every((r) => r.stream === true)).toBe(true);
    } finally {
      runner.dispose();
    }
  });
});

describe("Anthropic & Gemini upstream SSE streaming", () => {
  it("streams Anthropic SSE, ignores thinking_delta while resetting idle watchdog, merges usage, falls back safely, and protects effort cache on SSE error", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const secret = "sk-ant-sse-secret-987654";
    let mode: "sse" | "json" | "incomplete" | "partial" | "effort_400" | "sse_error" | "oversize" = "sse";
    let cancelCalled = false;

    const detected = detectLocalProviders({
      env: { ANTHROPIC_API_KEY: secret, ANTHROPIC_MODEL: "claude-sonnet-4-20250514" },
      cliBinaryOverrides: { claude: null, codex: null },
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        bodies.push(body);
        if (mode === "effort_400" && "thinking" in body) {
          return new Response(
            JSON.stringify({ error: { message: "thinking is not supported" } }),
            { status: 400 },
          );
        }
        if (mode === "json" || (mode === "incomplete" && body.stream !== true)) {
          return new Response(
            JSON.stringify({
              model: "claude-sonnet-4-20250514",
              content: [{ type: "text", text: "anth-json-ok" }],
              usage: { input_tokens: 9, output_tokens: 4, cache_read_input_tokens: 2 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (mode === "incomplete") {
          return new Response(
            'data: {"type":"message_start","message":{"model":"claude-sonnet-4-20250514","usage":{"input_tokens":5,"output_tokens":0}}}\n\n',
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }
        if (mode === "partial") {
          return new Response(
            'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Half "}}\n\n',
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }
        if (mode === "sse_error") {
          return new Response(
            `data: {"type":"error","error":{"message":"boom ${secret}"}}\n\n`,
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }
        if (mode === "oversize") {
          const encoder = new TextEncoder();
          let sent = 0;
          const big = encoder.encode(
            `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "y".repeat(512 * 1024) } })}\n\n`,
          );
          return new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                if (sent >= 12) {
                  controller.close();
                  return;
                }
                sent += 1;
                controller.enqueue(big);
              },
              cancel() {
                cancelCalled = true;
              },
            }),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }
        return createTimedSseResponse({
          chunks: [
            {
              delayMs: 10,
              frame:
                'data: {"type":"message_start","message":{"model":"claude-sonnet-4-20250514","usage":{"input_tokens":12,"output_tokens":0,"cache_read_input_tokens":3}}}\n\n',
            },
            {
              delayMs: 45,
              frame:
                'data: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"hidden1"}}\n\n',
            },
            {
              delayMs: 45,
              frame:
                'data: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"hidden2"}}\n\n',
            },
            {
              delayMs: 45,
              frame:
                'data: {"type":"content_block_start","content_block":{"type":"text","text":"Hello "}}\n\n',
            },
            {
              delayMs: 15,
              frame:
                'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Anthropic"}}\n\n',
            },
            {
              delayMs: 10,
              frame:
                'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":8}}\n\n',
            },
            { delayMs: 5, frame: 'data: {"type":"message_stop"}\n\n' },
          ],
        });
      },
    });
    const anthropic = detected.adapters.find((a) => a.descriptor.id === "anthropic")!;

    // Streaming with thinking_delta keeping idle watchdog alive (>100ms).
    const deltas: string[] = [];
    const res = await anthropic.runTurn({
      threadId: "a-sse",
      runId: "r1",
      messages: [{ role: "user", content: "hi" }],
      effort: "medium",
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 100,
      onDelta: (d) => deltas.push(d),
    });
    expect(bodies[0].stream).toBe(true);
    expect(deltas).toEqual(["Hello ", "Anthropic"]);
    expect(res.text).toBe("Hello Anthropic");
    expect(res.providerUsage).toMatchObject({
      inputTokens: 12,
      outputTokens: 8,
      totalTokens: 20,
      cachedInputTokens: 3,
    });

    // Without onDelta -> non-streaming JSON.
    bodies.length = 0;
    mode = "json";
    const nonStream = await anthropic.runTurn({
      threadId: "a-json",
      runId: "r2",
      messages: [{ role: "user", content: "hi" }],
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 5_000,
    });
    expect(bodies[0].stream).toBeUndefined();
    expect(nonStream.text).toBe("anth-json-ok");

    // Incomplete SSE retries once non-streaming.
    bodies.length = 0;
    mode = "incomplete";
    const rec = await anthropic.runTurn({
      threadId: "a-inc",
      runId: "r3",
      messages: [{ role: "user", content: "hi" }],
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 5_000,
      onDelta: () => {},
    });
    expect(bodies).toHaveLength(2);
    expect(bodies[0].stream).toBe(true);
    expect(bodies[1].stream).toBeUndefined();
    expect(rec.text).toBe("anth-json-ok");

    // Partial SSE does NOT retry.
    bodies.length = 0;
    mode = "partial";
    const partDeltas: string[] = [];
    const partRes = await anthropic.runTurn({
      threadId: "a-part",
      runId: "r4",
      messages: [{ role: "user", content: "hi" }],
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 5_000,
      onDelta: (d) => partDeltas.push(d),
    });
    expect(bodies).toHaveLength(1);
    expect(partDeltas).toEqual(["Half "]);
    expect(partRes.text).toBe("Half ");

    // SSE error redacts secrets and does not poison effort cache.
    bodies.length = 0;
    mode = "sse_error";
    await expect(
      anthropic.runTurn({
        threadId: "a-err",
        runId: "r5",
        messages: [{ role: "user", content: "hi" }],
        effort: "medium",
        signal: AbortSignal.timeout(5_000),
        timeoutMs: 5_000,
        onDelta: () => {},
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const msg = String(err);
      return (
        msg.includes("Anthropic stream error:") &&
        !msg.includes(secret) &&
        /\[REDACTED(?:_[A-Z]+)?\]/.test(msg)
      );
    });

    // Next call still sends thinking, and 400 downgrades once cleanly under streaming.
    bodies.length = 0;
    mode = "effort_400";
    const downRes = await anthropic.runTurn({
      threadId: "a-down",
      runId: "r6",
      messages: [{ role: "user", content: "hi" }],
      effort: "medium",
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 5_000,
      onDelta: () => {},
    });
    expect(bodies).toHaveLength(2);
    expect(bodies[0].thinking).toBeDefined();
    expect(bodies[0].stream).toBe(true);
    expect(bodies[1].thinking).toBeUndefined();
    expect(bodies[1].stream).toBe(true);
    expect(downRes.effortApplied).toBe(false);

    // Oversize stream cancels reader.
    mode = "oversize";
    cancelCalled = false;
    await expect(
      anthropic.runTurn({
        threadId: "a-big",
        runId: "r7",
        messages: [{ role: "user", content: "hi" }],
        signal: AbortSignal.timeout(5_000),
        timeoutMs: 5_000,
        onDelta: () => {},
      }),
    ).rejects.toThrow(/exceeded size limit/i);
    expect(cancelCalled).toBe(true);
  });

  it("streams Gemini SSE via header-only auth, filters thought parts while resetting watchdog, falls back safely, and handles effort downgrade", async () => {
    const apiKey = "AIzaStreamSecretKeyOnlyHeader999";
    const calls: Array<{ url: string; headerKey: string | null; body: Record<string, unknown> }> = [];
    let mode: "sse" | "json" | "incomplete" | "partial" | "effort_422" | "oversize" = "sse";
    let cancelCalled = false;

    const detected = detectLocalProviders({
      env: { GEMINI_API_KEY: apiKey, GEMINI_MODEL: "gemini-2.5-flash" },
      cliBinaryOverrides: { claude: null, codex: null },
      fetchImpl: async (url, init) => {
        const u = String(url);
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        calls.push({ url: u, headerKey: new Headers(init?.headers).get("x-goog-api-key"), body });
        const gc = body.generationConfig as Record<string, unknown> | undefined;
        if (mode === "effort_422" && gc && "thinkingConfig" in gc) {
          return new Response(
            JSON.stringify({ error: { message: "Unknown name thinkingConfig" } }),
            { status: 422 },
          );
        }
        if (mode === "json" || (mode === "incomplete" && !u.includes("streamGenerateContent"))) {
          return new Response(
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: "gem-json-ok" }] } }],
              usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (mode === "incomplete") {
          return new Response(
            'data: {"candidates":[{"content":{"parts":[{"text":"hidden","thought":true}]}}]}\n\n',
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }
        if (mode === "partial") {
          return new Response(
            'data: {"candidates":[{"content":{"parts":[{"text":"PartialGem "}]}}]}\n\n',
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }
        if (mode === "oversize") {
          const encoder = new TextEncoder();
          let sent = 0;
          const big = encoder.encode(
            `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "z".repeat(512 * 1024) }] } }] })}\n\n`,
          );
          return new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                if (sent >= 12) {
                  controller.close();
                  return;
                }
                sent += 1;
                controller.enqueue(big);
              },
              cancel() {
                cancelCalled = true;
              },
            }),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }
        return createTimedSseResponse({
          chunks: [
            {
              delayMs: 45,
              frame:
                'data: {"candidates":[{"content":{"parts":[{"text":"thought1","thought":true}]}}]}\n\n',
            },
            {
              delayMs: 45,
              frame:
                'data: {"candidates":[{"content":{"parts":[{"text":"thought2","thought":true}]}}]}\n\n',
            },
            {
              delayMs: 45,
              frame:
                'data: {"candidates":[{"content":{"parts":[{"text":"Hello "}]}}]}\n\n',
            },
            {
              delayMs: 15,
              frame:
                'data: {"candidates":[{"content":{"parts":[{"text":"Gemini"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":14,"candidatesTokenCount":6,"totalTokenCount":20,"cachedContentTokenCount":5}}\n\n',
            },
          ],
        });
      },
    });
    const gemini = detected.adapters.find((a) => a.descriptor.id === "gemini")!;

    // Streaming with header-only API key and thought filtering + idle watchdog reset.
    const deltas: string[] = [];
    const res = await gemini.runTurn({
      threadId: "g-sse",
      runId: "r1",
      messages: [{ role: "user", content: "hi" }],
      effort: "medium",
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 100,
      onDelta: (d) => deltas.push(d),
    });
    expect(calls[0].url).toContain(":streamGenerateContent?alt=sse");
    expect(calls[0].url).not.toContain(apiKey);
    expect(calls[0].url).not.toContain("key=");
    expect(calls[0].headerKey).toBe(apiKey);
    expect(deltas).toEqual(["Hello ", "Gemini"]);
    expect(res.text).toBe("Hello Gemini");
    expect(res.providerUsage).toMatchObject({
      inputTokens: 14,
      outputTokens: 6,
      totalTokens: 20,
      cachedInputTokens: 5,
    });

    // Without onDelta -> :generateContent non-streaming.
    calls.length = 0;
    mode = "json";
    const nonStream = await gemini.runTurn({
      threadId: "g-json",
      runId: "r2",
      messages: [{ role: "user", content: "hi" }],
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 5_000,
    });
    expect(calls[0].url).toContain(":generateContent");
    expect(calls[0].url).not.toContain("alt=sse");
    expect(nonStream.text).toBe("gem-json-ok");

    // Incomplete thought-only SSE retries once against :generateContent.
    calls.length = 0;
    mode = "incomplete";
    const rec = await gemini.runTurn({
      threadId: "g-inc",
      runId: "r3",
      messages: [{ role: "user", content: "hi" }],
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 5_000,
      onDelta: () => {},
    });
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toContain(":streamGenerateContent?alt=sse");
    expect(calls[1].url).toContain(":generateContent");
    expect(rec.text).toBe("gem-json-ok");

    // Partial SSE never retries.
    calls.length = 0;
    mode = "partial";
    const partDeltas: string[] = [];
    const partRes = await gemini.runTurn({
      threadId: "g-part",
      runId: "r4",
      messages: [{ role: "user", content: "hi" }],
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 5_000,
      onDelta: (d) => partDeltas.push(d),
    });
    expect(calls).toHaveLength(1);
    expect(partDeltas).toEqual(["PartialGem "]);
    expect(partRes.text).toBe("PartialGem ");

    // Effort 422 downgrade under streaming.
    calls.length = 0;
    mode = "effort_422";
    const downRes = await gemini.runTurn({
      threadId: "g-down",
      runId: "r5",
      messages: [{ role: "user", content: "hi" }],
      effort: "high",
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 5_000,
      onDelta: () => {},
    });
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toContain(":streamGenerateContent?alt=sse");
    expect(calls[1].url).toContain(":streamGenerateContent?alt=sse");
    expect((calls[1].body.generationConfig as Record<string, unknown> | undefined)?.thinkingConfig).toBeUndefined();
    expect(downRes.effortApplied).toBe(false);

    // Oversize stream cancels reader.
    mode = "oversize";
    cancelCalled = false;
    await expect(
      gemini.runTurn({
        threadId: "g-big",
        runId: "r6",
        messages: [{ role: "user", content: "hi" }],
        signal: AbortSignal.timeout(5_000),
        timeoutMs: 5_000,
        onDelta: () => {},
      }),
    ).rejects.toThrow(/exceeded size limit/i);
    expect(cancelCalled).toBe(true);
  });
});

describe("Compare bridge server requestTimeout & end-to-end SSE streaming", () => {
  it("sets COMPARE_BRIDGE_REQUEST_TIMEOUT_MS >= 360_000 and streams redacted SSE deltas on /ag-ui/raw and /ag-ui/pacehelm", async () => {
    expect(COMPARE_BRIDGE_REQUEST_TIMEOUT_MS).toBeGreaterThanOrEqual(360_000);
    const apiKey = "sk-bridge-e2e-secret-987654";
    const detected = detectLocalProviders({
      env: { OPENAI_API_KEY: apiKey, OPENAI_MODEL: "gpt-5" },
      cliBinaryOverrides: { claude: null, codex: null },
      fetchImpl: async () =>
        createTimedSseResponse({
          chunks: [
            {
              delayMs: 10,
              frame: `data: ${JSON.stringify({ model: "gpt-5", choices: [{ delta: { content: "safe " } }] })}\n\n`,
            },
            {
              delayMs: 10,
              frame: `data: ${JSON.stringify({ model: "gpt-5", choices: [{ delta: { content: `key=${apiKey} ` } }] })}\n\n`,
            },
            {
              delayMs: 10,
              frame: `data: ${JSON.stringify({ model: "gpt-5", choices: [{ delta: { content: "done" } }] })}\n\n`,
            },
            { delayMs: 5, frame: "data: [DONE]\n\n" },
          ],
        }),
    });

    const handle = await startCompareBridgeServer({
      port: 0,
      providers: detected.adapters,
      secretValues: detected.secretValues,
      runnerOptions: { enableHttpModelJudge: false },
    });
    activeHandles.push(handle);

    for (const lanePath of ["/ag-ui/raw", "/ag-ui/pacehelm"] as const) {
      const res = await rawHttpRequest({
        port: handle.port,
        method: "POST",
        path: lanePath,
        headers: {
          host: `127.0.0.1:${handle.port}`,
          authorization: `Bearer ${handle.sessionToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          threadId: `e2e-${lanePath}`,
          runId: "r1",
          messages: [{ role: "user", content: "What is 2 + 2?" }],
          forwardedProps: { providerId: "openai" },
        }),
      });
      expect(res.status).toBe(200);
      expect(res.body).not.toContain(apiKey);
      const parsed = parseAgUiSseChunk(`${res.body}\n\n`);
      const text = parsed.events
        .filter((e) => e.type === "TEXT_MESSAGE_CONTENT")
        .map((e) => e.delta)
        .join("");
      expect(text).toContain("safe ");
      expect(text).toContain("done");
      expect(text).toMatch(/\[REDACTED(?:_[A-Z]+)?\]/);
      expect(parsed.events.at(-1)?.type).toBe("RUN_FINISHED");
    }
  });
});
