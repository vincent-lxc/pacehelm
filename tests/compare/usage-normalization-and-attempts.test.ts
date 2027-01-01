import { describe, expect, it } from "vitest";
import {
  CacheWriteBreakdownSchema,
  PROVIDER_USAGE_SOURCE_NOTE,
  type CompareProviderUsage,
} from "../../packages/ag-ui/index.ts";
import {
  aggregateCacheUsage,
  classifyUsageStatus,
  detectLocalProviders,
  DualCompareRunner,
  mergeAnthropicUsage,
  mergeGeminiUsageMetadata,
  mergeOpenAiUsage,
  normalizeProviderUsage,
  passthroughNormalizedUsage,
  type CompareProviderAdapter,
  type ProviderCallAttempt,
  type ProviderUsageFamily,
} from "../../packages/compare/index.ts";

describe("B+ cross-provider token normalization truth table", () => {
  it.each([
    {
      name: "openai complete with cached and reasoning tokens",
      family: "openai" as ProviderUsageFamily,
      raw: {
        prompt_tokens: 100,
        completion_tokens: 40,
        total_tokens: 140,
        prompt_tokens_details: { cached_tokens: 60 },
        completion_tokens_details: { reasoning_tokens: 15 },
      },
      expectedStatus: "complete",
      expected: {
        inputTokens: 100,
        outputTokens: 40,
        totalTokens: 140,
        cachedInputTokens: 60,
        totalInputTokens: 100,
        uncachedInputTokens: 40,
        reasoningOutputTokens: 15,
        canonicalOutputTokens: 40,
        canonicalTotalTokens: 140,
        cacheHitRate: 0.6,
        usageSemantics: "inclusive_prompt_tokens",
      },
    },
    {
      name: "openai with explicit cache write tokens verifies I = U + R + W",
      family: "openai" as ProviderUsageFamily,
      raw: {
        prompt_tokens: 100,
        completion_tokens: 10,
        total_tokens: 110,
        prompt_tokens_details: { cached_tokens: 30, cache_write_tokens: 20 },
      },
      expectedStatus: "complete",
      expected: {
        totalInputTokens: 100,
        cachedInputTokens: 30,
        cacheWriteInputTokens: 20,
        uncachedInputTokens: 50,
        canonicalOutputTokens: 10,
        canonicalTotalTokens: 110,
        cacheHitRate: 0.3,
        usageSemantics: "inclusive_prompt_tokens",
      },
    },
    {
      name: "openai-compat without cache details stays partial with undefined hit rate",
      family: "openai" as ProviderUsageFamily,
      raw: { prompt_tokens: 50, completion_tokens: 25, total_tokens: 75 },
      expectedStatus: "partial",
      expected: {
        inputTokens: 50,
        outputTokens: 25,
        totalTokens: 75,
        totalInputTokens: 50,
        canonicalOutputTokens: 25,
        canonicalTotalTokens: 75,
        usageSemantics: "inclusive_prompt_tokens",
      },
      absent: ["cachedInputTokens", "uncachedInputTokens", "cacheHitRate"],
    },
    {
      name: "deepseek hit + miss with matching prompt_tokens",
      family: "deepseek" as ProviderUsageFamily,
      raw: {
        prompt_tokens: 120,
        completion_tokens: 30,
        total_tokens: 150,
        prompt_cache_hit_tokens: 90,
        prompt_cache_miss_tokens: 30,
      },
      expectedStatus: "complete",
      expected: {
        totalInputTokens: 120,
        cachedInputTokens: 90,
        uncachedInputTokens: 30,
        canonicalOutputTokens: 30,
        canonicalTotalTokens: 150,
        cacheHitRate: 0.75,
        usageSemantics: "inclusive_prompt_tokens",
      },
    },
    {
      name: "deepseek derives totalInputTokens when prompt_tokens omitted",
      family: "deepseek" as ProviderUsageFamily,
      raw: { prompt_cache_hit_tokens: 40, prompt_cache_miss_tokens: 10, completion_tokens: 5 },
      expectedStatus: "complete",
      expected: {
        totalInputTokens: 50,
        cachedInputTokens: 40,
        uncachedInputTokens: 10,
        canonicalOutputTokens: 5,
        canonicalTotalTokens: 55,
        cacheHitRate: 0.8,
        usageSemantics: "inclusive_prompt_tokens",
      },
    },
    {
      name: "anthropic legacy partial (12/3/8/20) without cache_creation_input_tokens",
      family: "anthropic" as ProviderUsageFamily,
      raw: { input_tokens: 12, output_tokens: 8, cache_read_input_tokens: 3 },
      expectedStatus: "partial",
      expected: {
        inputTokens: 12,
        outputTokens: 8,
        totalTokens: 20,
        cachedInputTokens: 3,
        uncachedInputTokens: 12,
        canonicalOutputTokens: 8,
        usageSemantics: "exclusive_input_tokens",
      },
      absent: ["totalInputTokens", "canonicalTotalTokens", "cacheHitRate"],
    },
    {
      name: "anthropic complete with matching TTL breakdown",
      family: "anthropic" as ProviderUsageFamily,
      raw: {
        input_tokens: 20,
        output_tokens: 10,
        cache_read_input_tokens: 50,
        cache_creation_input_tokens: 30,
        cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 10 },
      },
      expectedStatus: "complete",
      expected: {
        inputTokens: 20,
        outputTokens: 10,
        totalTokens: 30,
        uncachedInputTokens: 20,
        cachedInputTokens: 50,
        cacheWriteInputTokens: 30,
        cacheWriteBreakdown: { ephemeral5mTokens: 20, ephemeral1hTokens: 10 },
        totalInputTokens: 100,
        canonicalOutputTokens: 10,
        canonicalTotalTokens: 110,
        cacheHitRate: 0.5,
        usageSemantics: "exclusive_input_tokens",
      },
    },
    {
      name: "gemini complete with toolUsePromptTokenCount and thoughtsTokenCount",
      family: "gemini" as ProviderUsageFamily,
      raw: {
        promptTokenCount: 100,
        cachedContentTokenCount: 40,
        toolUsePromptTokenCount: 15,
        candidatesTokenCount: 25,
        thoughtsTokenCount: 10,
        totalTokenCount: 150,
      },
      expectedStatus: "complete",
      expected: {
        inputTokens: 100,
        outputTokens: 25,
        totalTokens: 150,
        cachedInputTokens: 40,
        uncachedInputTokens: 60,
        totalInputTokens: 100,
        toolUsePromptTokens: 15,
        reasoningOutputTokens: 10,
        canonicalOutputTokens: 35,
        canonicalTotalTokens: 150,
        cacheHitRate: 0.4,
        usageSemantics: "inclusive_prompt_tokens",
      },
    },
  ])("$name", ({ family, raw, expectedStatus, expected, absent = [] }) => {
    const normalized = normalizeProviderUsage(family, raw);
    expect(normalized).not.toBeNull();
    expect(normalized).toMatchObject({ ...expected, sourceNote: PROVIDER_USAGE_SOURCE_NOTE });
    expect(classifyUsageStatus(normalized)).toBe(expectedStatus);
    for (const key of absent) {
      expect(Object.hasOwn(normalized!, key)).toBe(false);
    }
  });

  it.each([
    ["float prompt_tokens (no Math.round)", "openai", { prompt_tokens: 10.5, completion_tokens: 2 }],
    ["negative cached_tokens", "openai", { prompt_tokens: 10, prompt_tokens_details: { cached_tokens: -1 } }],
    ["NaN completion_tokens", "openai", { prompt_tokens: 10, completion_tokens: Number.NaN }],
    ["Infinity total_tokens", "openai", { prompt_tokens: 10, total_tokens: Number.POSITIVE_INFINITY }],
    ["unsafe integer", "openai", { prompt_tokens: Number.MAX_SAFE_INTEGER + 10, completion_tokens: 1 }],
    ["cached exceeds prompt", "openai", { prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 12 } }],
    ["reasoning exceeds completion", "openai", { prompt_tokens: 10, completion_tokens: 5, completion_tokens_details: { reasoning_tokens: 8 } }],
    ["openai total_tokens mismatch", "openai", { prompt_tokens: 10, completion_tokens: 5, total_tokens: 99 }],
    ["deepseek hit+miss mismatch", "deepseek", { prompt_tokens: 100, prompt_cache_hit_tokens: 60, prompt_cache_miss_tokens: 30 }],
    ["deepseek miss exceeds prompt (2A)", "deepseek", { prompt_tokens: 100, prompt_cache_miss_tokens: 120, completion_tokens: 10 }],
    ["deepseek miss + details.cached exceeds prompt (2B)", "deepseek", { prompt_tokens: 100, prompt_cache_miss_tokens: 120, prompt_tokens_details: { cached_tokens: 30 }, completion_tokens: 10 }],
    ["deepseek miss + details.cached sum mismatch (2C)", "deepseek", { prompt_tokens: 100, prompt_cache_miss_tokens: 40, prompt_tokens_details: { cached_tokens: 30 }, completion_tokens: 10 }],
    ["deepseek conflicting cached fields", "deepseek", { prompt_tokens: 100, prompt_cache_hit_tokens: 60, prompt_cache_miss_tokens: 40, prompt_tokens_details: { cached_tokens: 50 } }],
    ["anthropic TTL mismatch", "anthropic", { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 2, cache_creation_input_tokens: 10, cache_creation: { ephemeral_5m_input_tokens: 4, ephemeral_1h_input_tokens: 4 } }],
    ["anthropic TTL without total", "anthropic", { input_tokens: 10, output_tokens: 5, cache_creation: { ephemeral_5m_input_tokens: 4 } }],
    ["gemini total mismatch", "gemini", { promptTokenCount: 100, candidatesTokenCount: 20, thoughtsTokenCount: 5, totalTokenCount: 200 }],
    ["gemini cached exceeds prompt", "gemini", { promptTokenCount: 10, cachedContentTokenCount: 11, candidatesTokenCount: 1 }],
  ] as const)("flags anomaly without clamping: %s", (_label, family, raw) => {
    const normalized = normalizeProviderUsage(family, raw);
    expect(normalized?.usageSemantics).toBe("unknown");
    expect(typeof normalized?.usageAnomaly).toBe("string");
    expect(normalized?.cacheHitRate).toBeUndefined();
    expect(normalized?.uncachedInputTokens).toBeUndefined();
    expect(classifyUsageStatus(normalized)).toBe("anomaly");
  });

  it("merges SSE usage chunks field-wise, preserves canonical STATE_DELTA fields, and aggregates sum(R)/sum(I)", async () => {
    const openAiTarget: Record<string, unknown> = {};
    mergeOpenAiUsage(openAiTarget, { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 60 } });
    mergeOpenAiUsage(openAiTarget, { completion_tokens: 20, prompt_tokens_details: { cached_tokens: 0 } });
    expect(openAiTarget).toEqual({
      prompt_tokens: 100,
      completion_tokens: 20,
      prompt_tokens_details: { cached_tokens: 0 },
    });

    const anthTarget: Record<string, unknown> = {};
    mergeAnthropicUsage(anthTarget, {
      input_tokens: 10,
      cache_creation_input_tokens: 15,
      cache_creation: { ephemeral_5m_input_tokens: 15 },
    });
    mergeAnthropicUsage(anthTarget, {
      output_tokens: 8,
      cache_read_input_tokens: 5,
      cache_creation: { ephemeral_1h_input_tokens: 0 },
    });
    expect(normalizeProviderUsage("anthropic", anthTarget)).toMatchObject({
      totalInputTokens: 30,
      cachedInputTokens: 5,
      cacheWriteInputTokens: 15,
      cacheWriteBreakdown: { ephemeral5mTokens: 15, ephemeral1hTokens: 0 },
      canonicalTotalTokens: 38,
    });

    const gemTarget: Record<string, unknown> = {};
    mergeGeminiUsageMetadata(gemTarget, { promptTokenCount: 40, toolUsePromptTokenCount: 5 });
    mergeGeminiUsageMetadata(gemTarget, { candidatesTokenCount: 10, thoughtsTokenCount: 6, totalTokenCount: 61 });
    expect(normalizeProviderUsage("gemini", gemTarget)).toMatchObject({
      toolUsePromptTokens: 5,
      reasoningOutputTokens: 6,
      canonicalOutputTokens: 16,
      canonicalTotalTokens: 61,
    });

    const badPass = passthroughNormalizedUsage({
      totalInputTokens: 10,
      cachedInputTokens: 12,
      sourceNote: PROVIDER_USAGE_SOURCE_NOTE,
    });
    expect(badPass?.usageSemantics).toBe("unknown");

    const agg = aggregateCacheUsage([
      normalizeProviderUsage("openai", { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 80 } }),
      normalizeProviderUsage("openai", { prompt_tokens: 300, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 40 } }),
      normalizeProviderUsage("openai", { prompt_tokens: 50, completion_tokens: 5 }),
      normalizeProviderUsage("openai", { prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 20 } }),
    ]);
    expect(agg).toEqual({
      totalCachedInputTokens: 120,
      totalInputTokens: 400,
      cacheHitRate: 0.3,
      reportedTurns: 2,
      totalTurns: 4,
      cacheCoverage: 0.5,
    });

    const canonicalUsage: CompareProviderUsage = {
      inputTokens: 10,
      outputTokens: 5,
      totalInputTokens: 50,
      uncachedInputTokens: 10,
      cachedInputTokens: 30,
      cacheWriteInputTokens: 10,
      canonicalOutputTokens: 5,
      canonicalTotalTokens: 55,
      cacheHitRate: 0.6,
      usageSemantics: "exclusive_input_tokens",
      sourceNote: PROVIDER_USAGE_SOURCE_NOTE,
    };
    const upstream = detectLocalProviders({
      agUiUrl: "https://agent.example/ag-ui",
      cliBinaryOverrides: { claude: null, codex: null },
      fetchImpl: async () =>
        new Response(
          [
            `data: ${JSON.stringify({ type: "STATE_DELTA", delta: [{ op: "replace", path: "/providerUsage", value: canonicalUsage }, { op: "replace", path: "/modelLabel", value: "upstream-model-v2" }, { op: "replace", path: "/ignored", value: 123 }] })}\n\n`,
            `data: ${JSON.stringify({ type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "ok" })}\n\n`,
          ].join(""),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
    });
    const upRes = await upstream.adapters[0]!.runTurn({
      threadId: "u1",
      runId: "r1",
      messages: [{ role: "user", content: "hi" }],
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 5_000,
    });
    expect(upRes.modelLabel).toBe("upstream-model-v2");
    expect(upRes.providerUsage).toEqual(canonicalUsage);
  });

  it("ignores trailing null SSE usage fields while preserving explicit zero overrides", () => {
    const openAiTarget: Record<string, unknown> = {};
    mergeOpenAiUsage(openAiTarget, { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 60 } });
    mergeOpenAiUsage(openAiTarget, {
      prompt_tokens: null,
      completion_tokens: 15,
      prompt_tokens_details: null as unknown as Record<string, unknown>,
    });
    mergeOpenAiUsage(openAiTarget, { prompt_tokens_details: { cached_tokens: null } });
    expect(openAiTarget).toEqual({
      prompt_tokens: 100,
      completion_tokens: 15,
      prompt_tokens_details: { cached_tokens: 60 },
    });
    mergeOpenAiUsage(openAiTarget, { prompt_tokens_details: { cached_tokens: 0 } });
    expect(openAiTarget.prompt_tokens_details).toEqual({ cached_tokens: 0 });

    const anthTarget: Record<string, unknown> = {};
    mergeAnthropicUsage(anthTarget, {
      input_tokens: 20,
      cache_creation_input_tokens: 15,
      cache_creation: { ephemeral_5m_input_tokens: 15 },
    });
    mergeAnthropicUsage(anthTarget, {
      input_tokens: null,
      cache_creation_input_tokens: null,
      cache_creation: null as unknown as Record<string, unknown>,
      output_tokens: 8,
    });
    mergeAnthropicUsage(anthTarget, { cache_creation: { ephemeral_5m_input_tokens: null, ephemeral_1h_input_tokens: 0 } });
    expect(anthTarget).toEqual({
      input_tokens: 20,
      cache_creation_input_tokens: 15,
      output_tokens: 8,
      cache_creation: { ephemeral_5m_input_tokens: 15, ephemeral_1h_input_tokens: 0 },
    });

    const gemTarget: Record<string, unknown> = {};
    mergeGeminiUsageMetadata(gemTarget, { promptTokenCount: 40, cachedContentTokenCount: 12 });
    mergeGeminiUsageMetadata(gemTarget, { promptTokenCount: null, cachedContentTokenCount: null, candidatesTokenCount: 9 });
    expect(gemTarget).toEqual({ promptTokenCount: 40, cachedContentTokenCount: 12, candidatesTokenCount: 9 });
    mergeGeminiUsageMetadata(gemTarget, { cachedContentTokenCount: 0 });
    expect(gemTarget.cachedContentTokenCount).toBe(0);
  });

  it.each([
    {
      label: "empty cacheWriteBreakdown object",
      raw: { cacheWriteInputTokens: 100, cacheWriteBreakdown: {} },
      expectedAnomaly: "invalid_upstream_usage",
      schemaValid: false,
    },
    {
      label: "partial cacheWriteBreakdown missing 80 tokens",
      raw: { cacheWriteInputTokens: 100, cacheWriteBreakdown: { ephemeral5mTokens: 20 } },
      expectedAnomaly: "cache_creation_ttl_mismatch",
      schemaValid: true,
    },
    {
      label: "cacheWriteBreakdown without cacheWriteInputTokens total",
      raw: { cacheWriteBreakdown: { ephemeral5mTokens: 20 } },
      expectedAnomaly: "cache_creation_ttl_mismatch",
      schemaValid: true,
    },
  ])("rejects invalid cacheWriteBreakdown in schema/passthrough: $label", ({ raw, expectedAnomaly, schemaValid }) => {
    expect(CacheWriteBreakdownSchema.safeParse(raw.cacheWriteBreakdown).success).toBe(schemaValid);
    const passed = passthroughNormalizedUsage({ ...raw, sourceNote: PROVIDER_USAGE_SOURCE_NOTE });
    expect(passed?.usageSemantics).toBe("unknown");
    expect(passed?.usageAnomaly).toBe(expectedAnomaly);
  });

  it("passes through valid balanced cacheWriteBreakdown", () => {
    const valid: CompareProviderUsage = {
      inputTokens: 10,
      outputTokens: 5,
      totalInputTokens: 110,
      uncachedInputTokens: 10,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 100,
      cacheWriteBreakdown: { ephemeral5mTokens: 20, ephemeral1hTokens: 80 },
      canonicalOutputTokens: 5,
      canonicalTotalTokens: 115,
      usageSemantics: "exclusive_input_tokens",
      sourceNote: PROVIDER_USAGE_SOURCE_NOTE,
    };
    expect(passthroughNormalizedUsage(valid)).toEqual(valid);
  });
});

describe("Provider attempt ledger and aux_judge accounting", () => {
  it("records effort_retry, token_limit_retry, primary_fallback, and failed attempts with unique callIds", async () => {
    let step = 0;
    const detected = detectLocalProviders({
      env: { OPENAI_API_KEY: "sk-test-attempts-123456", OPENAI_MODEL: "gpt-4.1-mini" },
      cliBinaryOverrides: { claude: null, codex: null },
      fetchImpl: async (_url, init) => {
        step += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        if (step === 1) {
          expect(body.reasoning_effort).toBe("high");
          return new Response('{"error":{"message":"Unsupported parameter: reasoning_effort"}}', { status: 400 });
        }
        if (step === 2) {
          return new Response('{"error":{"message":"Unsupported parameter: max_tokens; use max_completion_tokens"}}', { status: 400 });
        }
        if (step === 3) {
          return new Response("", { status: 200, headers: { "content-type": "text/event-stream" } });
        }
        return new Response(
          JSON.stringify({
            model: "gpt-4.1-mini",
            choices: [{ message: { content: "recovered" } }],
            usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25, prompt_tokens_details: { cached_tokens: 10 } },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const adapter = detected.adapters.find((a) => a.descriptor.id === "openai")!;
    const emitted: ProviderCallAttempt[] = [];
    const res = await adapter.runTurn({
      threadId: "t1",
      runId: "r1",
      messages: [{ role: "user", content: "hi" }],
      effort: "high",
      maxTokens: 256,
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 5_000,
      onDelta: () => {},
      onCallAttempt: (a) => emitted.push(a),
    });

    expect(res.text).toBe("recovered");
    expect(res.effortApplied).toBe(false);
    expect(emitted).toHaveLength(4);
    expect(emitted.map((a) => a.role)).toEqual(["primary", "effort_retry", "token_limit_retry", "primary_fallback"]);
    expect(emitted.map((a) => a.status)).toEqual(["error", "error", "error", "ok"]);
    expect(new Set(emitted.map((a) => a.callId)).size).toBe(4);
  });

  it("captures aux_judge invalid_output and primary calls in DualCompareRunner bundle callback", async () => {
    const records: Array<{ lane: string; calls: Array<{ role: string; status: string; callId: string }> }> = [];
    const runner = new DualCompareRunner({
      enableHttpModelJudge: true,
      onTurnRecorded: (record) => {
        records.push(record);
      },
    });
    const provider: CompareProviderAdapter = {
      descriptor: {
        id: "mock-http",
        label: "Mock HTTP",
        kind: "openai-compatible",
        available: true,
        defaultModel: "mock-fast",
        models: ["mock-fast", "mock-pro"],
        transport: "http",
      },
      async runTurn(input) {
        const isJudge = input.threadId.endsWith("-judge");
        return {
          text: isJudge ? "not json at all" : "answer",
          modelLabel: input.model ?? "mock-fast",
          durationMs: 5,
          providerUsage: {
            inputTokens: 10,
            outputTokens: 2,
            totalInputTokens: 10,
            uncachedInputTokens: 10,
            cachedInputTokens: 0,
            canonicalOutputTokens: 2,
            canonicalTotalTokens: 12,
            usageSemantics: "inclusive_prompt_tokens",
            sourceNote: PROVIDER_USAGE_SOURCE_NOTE,
          },
        };
      },
    };
    try {
      await runner.runLane({
        lane: "pacehelm",
        input: {
          threadId: "j-t1",
          runId: "r-j1",
          messages: [{ role: "user", content: "Please elaborate on autovacuum freeze limits." }],
          forwardedProps: { pairId: "p1", taskId: "task1", trialId: "tr1", model: "mock-pro" },
        },
        provider,
        signal: AbortSignal.timeout(5_000),
        onEvent: () => {},
        secrets: [],
      });
      expect(records).toHaveLength(1);
      const calls = records[0]!.calls;
      expect(calls.some((c) => c.role === "aux_judge" && c.status === "invalid_output")).toBe(true);
      expect(calls.some((c) => c.role === "primary" && c.status === "ok")).toBe(true);
      expect(new Set(calls.map((c) => c.callId)).size).toBe(calls.length);
    } finally {
      runner.dispose();
    }
  });
});
