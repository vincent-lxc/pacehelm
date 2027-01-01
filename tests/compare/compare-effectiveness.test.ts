import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PROVIDER_USAGE_SOURCE_NOTE, type AgUiEvent } from "../../packages/ag-ui/index.ts";
import {
  buildCompareCatalogModels,
  classifyCompareTurnDeterministically,
  computeTopicShiftProbability,
  detectLocalProviders,
  DualCompareRunner,
  extractValidJudgeJsonText,
  parseJudgeStateFromPrompt,
  pickFastJudgeModel,
  type CompareProviderAdapter,
} from "../../packages/compare/index.ts";

interface CapturedTurnCall {
  threadId: string;
  model?: string;
  effort?: string | null;
  maxTokens?: number;
  systemInstruction?: string;
  messagesCount: number;
  hasOnDelta: boolean;
}

function findSnapshot(events: readonly AgUiEvent[]) {
  const snap = events.find((e) => e.type === "STATE_SNAPSHOT");
  if (!snap || snap.type !== "STATE_SNAPSHOT") {
    throw new Error("Missing STATE_SNAPSHOT event");
  }
  return snap.snapshot;
}

describe("packages/compare local-judge helpers", () => {
  it("parses judge state prompts, extracts fenced JSON, picks fast models, and builds catalog entries", () => {
    const prompt =
      'Return strict JSON only.\n{"phase":"direct","turnsSinceFreshOrCompact":2,"recentExchanges":[{"role":"user","text":"hello"},{"role":"assistant","text":"hi"}],"currentMessage":"fix login 500"}';
    const parsed = parseJudgeStateFromPrompt(prompt);
    expect(parsed).toEqual({
      message: "fix login 500",
      phase: "direct",
      recentExchanges: [
        { role: "user", text: "hello" },
        { role: "assistant", text: "hi" },
      ],
      turnsSinceFreshOrCompact: 2,
    });
    expect(parseJudgeStateFromPrompt("no json here")).toBeNull();

    const extracted = extractValidJudgeJsonText(
      '```json\n{"intentClarity":"ambiguous_needs_plan","clarityP":0.9}\n```',
    );
    expect(extracted).toBe('{"intentClarity":"ambiguous_needs_plan","clarityP":0.9}');
    expect(extractValidJudgeJsonText('{"intentClarity":"invalid"}')).toBeNull();
    expect(extractValidJudgeJsonText("plain text")).toBeNull();

    const desc = {
      id: "openai-compatible",
      label: "Test Pool",
      kind: "openai-compatible" as const,
      available: true,
      defaultModel: "gpt-5",
      models: ["gpt-5", "gpt-4.1", "gpt-5-mini", "claude-haiku-4-5"],
      transport: "http" as const,
    };
    expect(pickFastJudgeModel(desc, "gpt-5")).toBe("gpt-5-mini");
    const catalog = buildCompareCatalogModels(desc, "gpt-5");
    expect(catalog.find((m) => m.id === "gpt-5")?.tier).toBe("flagship");
    expect(catalog.find((m) => m.id === "gpt-5-mini")?.tier).toBe("fast");
    expect(catalog.find((m) => m.id === "gpt-4.1")?.tier).toBe("balanced");
    expect(catalog.find((m) => m.id === "gpt-5")?.effortLevels).toEqual(["low", "medium", "high"]);

    const taggedDesc = {
      id: "gateway-pool",
      label: "Tagged Pool",
      kind: "openai-compatible" as const,
      available: true,
      defaultModel: "ollama/deepseek-v4-pro:0813",
      models: [
        "ollama/deepseek-v4-pro:0813",
        "ollama/deepseek-v4.1-flash:1214",
        "qwen4:35b-a3b-nvfp4",
      ],
      transport: "http" as const,
    };
    expect(pickFastJudgeModel(taggedDesc, "ollama/deepseek-v4-pro:0813")).toBe(
      "ollama/deepseek-v4.1-flash:1214",
    );
    const taggedCatalog = buildCompareCatalogModels(taggedDesc, "ollama/deepseek-v4-pro:0813");
    expect(taggedCatalog.find((m) => m.id === "ollama/deepseek-v4-pro:0813")?.tier).toBe("flagship");
    expect(taggedCatalog.find((m) => m.id === "ollama/deepseek-v4.1-flash:1214")?.tier).toBe("fast");
    expect(taggedCatalog.find((m) => m.id === "qwen4:35b-a3b-nvfp4")?.tier).toBe("balanced");
  });

  it("scores topic shift and bilingual clarifying transitions deterministically", () => {
    const authHistory = [
      { role: "user" as const, text: "What is the capital of France?" },
      { role: "assistant" as const, text: "The capital of France is Paris." },
    ];
    expect(computeTopicShiftProbability("Why is it famous for art?", authHistory)).toBeLessThan(0.2);
    expect(
      computeTopicShiftProbability(
        "Explain how PostgreSQL MVCC vacuum prevents transaction ID wraparound.",
        authHistory,
      ),
    ).toBeGreaterThanOrEqual(0.82);

    const ambiguousZh = classifyCompareTurnDeterministically({
      message: "我们的登录接口偶尔返回 500，帮我排查并修一下",
      phase: "direct",
      recentExchanges: [],
    });
    expect(ambiguousZh.intentClarity).toBe("ambiguous_needs_plan");
    expect(ambiguousZh.executionKind).toBe("workspace_build");

    const noEditZh = classifyCompareTurnDeterministically({
      message: "先不要改代码，给出最小排查步骤和修复方案即可",
      phase: "clarifying",
      recentExchanges: [
        { role: "user", text: "我们的登录接口偶尔返回 500，帮我排查并修一下" },
        { role: "assistant", text: "请先确认报错日志和复现条件。" },
      ],
    });
    expect(noEditZh.clarifyAction).toBe("exit_to_direct");
    expect(noEditZh.executionKind).toBe("research_or_audit");

    const confirmEn = classifyCompareTurnDeterministically({
      message: "Looks good, proceed and start implementing now.",
      phase: "clarifying",
      recentExchanges: [
        { role: "user", text: "Build me a web app with auth and billing" },
        { role: "assistant", text: "Proposed plan and acceptance criteria." },
      ],
    });
    expect(confirmEn.clarifyAction).toBe("confirm_and_execute");
    expect(confirmEn.needsIsolatedExecP).toBeGreaterThanOrEqual(0.8);

    const zhShiftSnippet = classifyCompareTurnDeterministically({
      message: "换个完全无关的新任务：写一个 10 行以内的 Python 函数，把 CSV 字符串转成 JSON 列表。",
      phase: "direct",
      recentExchanges: [
        { role: "user", text: "HTTP 429 和 503 有什么区别？用两句话回答。" },
        { role: "assistant", text: "429 是限流，503 是服务暂时不可用。" },
      ],
    });
    expect(zhShiftSnippet.topicShiftP).toBeGreaterThanOrEqual(0.9);
    expect(zhShiftSnippet.intentClarity).toBe("clear_actionable");
    expect(zhShiftSnippet.executionKind).not.toBe("workspace_build");
  });
});

describe("DualCompareRunner zero-config effectiveness & dual-axis routing", () => {
  it("triggers clarifying with empty-workspace protocol, no-edit exit, confirm spawn, and auto_fresh with undo without localDecide", async () => {
    const calls: CapturedTurnCall[] = [];
    const cliProvider: CompareProviderAdapter = {
      descriptor: {
        id: "mock-cli",
        label: "Mock CLI",
        kind: "cli-agent",
        available: true,
        defaultModel: "mock-cli",
        models: ["mock-cli"],
        transport: "cli-oneshot",
      },
      async runTurn(input) {
        calls.push({
          threadId: input.threadId,
          model: input.model,
          effort: input.effort,
          maxTokens: input.maxTokens,
          systemInstruction: input.systemInstruction,
          messagesCount: input.messages.length,
          hasOnDelta: Boolean(input.onDelta),
        });
        const text = "reply";
        input.onDelta?.(text);
        return { text, modelLabel: "mock-cli", durationMs: 5, providerUsage: null };
      },
    };

    const runner = new DualCompareRunner();
    try {
      // Thread A: ambiguous ZH bug -> clarifying (empty workspace protocol, zero host paths) -> no-edit exit.
      const a1: AgUiEvent[] = [];
      await runner.runLane({
        lane: "pacehelm",
        input: {
          threadId: "zero-a",
          runId: "a1",
          messages: [{ role: "user", content: "我们的登录接口偶尔返回 500，帮我排查并修一下" }],
        },
        provider: cliProvider,
        signal: AbortSignal.timeout(5_000),
        onEvent: (ev) => a1.push(ev),
        secrets: [],
      });
      const a1Snap = findSnapshot(a1);
      expect(a1Snap.phase).toBe("clarifying");
      expect(a1Snap.readOnly).toBe(true);
      expect(a1Snap.effort).not.toBeNull();
      expect(calls).toHaveLength(1);
      expect(calls[0].systemInstruction).toContain("no workspace, files, or tools are attached");
      expect(calls[0].systemInstruction).not.toContain(os.tmpdir());
      expect(a1Snap.summaryNote).not.toContain(os.tmpdir());

      const a2: AgUiEvent[] = [];
      await runner.runLane({
        lane: "pacehelm",
        input: {
          threadId: "zero-a",
          runId: "a2",
          messages: [{ role: "user", content: "先不要改代码，给出最小排查步骤和修复方案即可" }],
        },
        provider: cliProvider,
        signal: AbortSignal.timeout(5_000),
        onEvent: (ev) => a2.push(ev),
        secrets: [],
      });
      const a2Snap = findSnapshot(a2);
      expect(a2Snap.phase).toBe("direct");
      expect(a2Snap.action).toBe("exit_clarifying_direct");
      expect(a2Snap.readOnly).toBe(false);
      expect(calls).toHaveLength(2);

      // Thread B: ambiguous -> confirm -> spawn_isolated on clean boundary.
      const b1: AgUiEvent[] = [];
      await runner.runLane({
        lane: "pacehelm",
        input: {
          threadId: "zero-b",
          runId: "b1",
          messages: [{ role: "user", content: "Build me a web app with auth and billing" }],
        },
        provider: cliProvider,
        signal: AbortSignal.timeout(5_000),
        onEvent: (ev) => b1.push(ev),
        secrets: [],
      });
      expect(findSnapshot(b1).phase).toBe("clarifying");

      const b2: AgUiEvent[] = [];
      await runner.runLane({
        lane: "pacehelm",
        input: {
          threadId: "zero-b",
          runId: "b2",
          messages: [{ role: "user", content: "Looks good, proceed and start implementing now." }],
        },
        provider: cliProvider,
        signal: AbortSignal.timeout(5_000),
        onEvent: (ev) => b2.push(ev),
        secrets: [],
      });
      const b2Snap = findSnapshot(b2);
      expect(b2Snap.action).toBe("spawn_isolated");
      expect(b2Snap.contextBoundary).toBe("isolated_workspace");
      expect(calls.at(-1)?.messagesCount).toBe(1);

      // Thread C: trivia -> follow-up (same thread) -> unrelated shift (auto_fresh + undo).
      const c1: AgUiEvent[] = [];
      await runner.runLane({
        lane: "pacehelm",
        input: {
          threadId: "zero-c",
          runId: "c1",
          messages: [{ role: "user", content: "What is the capital of France?" }],
        },
        provider: cliProvider,
        signal: AbortSignal.timeout(5_000),
        onEvent: (ev) => c1.push(ev),
        secrets: [],
      });
      expect(findSnapshot(c1).freshStarted).toBe(false);

      const c2: AgUiEvent[] = [];
      await runner.runLane({
        lane: "pacehelm",
        input: {
          threadId: "zero-c",
          runId: "c2",
          messages: [{ role: "user", content: "Why is it famous for art?" }],
        },
        provider: cliProvider,
        signal: AbortSignal.timeout(5_000),
        onEvent: (ev) => c2.push(ev),
        secrets: [],
      });
      expect(findSnapshot(c2).freshStarted).toBe(false);

      const c3: AgUiEvent[] = [];
      await runner.runLane({
        lane: "pacehelm",
        input: {
          threadId: "zero-c",
          runId: "c3",
          messages: [
            {
              role: "user",
              content: "Explain how PostgreSQL MVCC vacuum prevents transaction ID wraparound.",
            },
          ],
        },
        provider: cliProvider,
        signal: AbortSignal.timeout(5_000),
        onEvent: (ev) => c3.push(ev),
        secrets: [],
      });
      const c3Snap = findSnapshot(c3);
      expect(c3Snap.action).toBe("auto_fresh");
      expect(c3Snap.freshStarted).toBe(true);
      expect(c3Snap.canUndoFresh).toBe(true);

      const undone = await runner.undoAutoFresh("zero-c");
      expect(undone).toEqual({ ok: true, canUndoFresh: false });
      expect(calls).toHaveLength(7);
    } finally {
      runner.dispose();
    }
  });

  it("gates HTTP fast judge by certainty, avoids leaking deltas/secrets, cools down after 3 failures, and applies KV-cache-safe dual-axis routing", async () => {
    const secret = "sk-judge-secret-1234567890";
    const calls: CapturedTurnCall[] = [];
    const seenJudgePrompts: string[] = [];
    let judgeMode: "valid" | "fail" = "valid";

    const httpPoolProvider: CompareProviderAdapter = {
      descriptor: {
        id: "openai-pool",
        label: "OpenAI Pool",
        kind: "openai-compatible",
        available: true,
        defaultModel: "gpt-5",
        models: ["gpt-5", "gpt-4.1", "gpt-5-mini"],
        transport: "http",
      },
      async runTurn(input) {
        calls.push({
          threadId: input.threadId,
          model: input.model,
          effort: input.effort,
          maxTokens: input.maxTokens,
          systemInstruction: input.systemInstruction,
          messagesCount: input.messages.length,
          hasOnDelta: Boolean(input.onDelta),
        });
        if (input.threadId.endsWith("-judge")) {
          const promptText = input.messages[0]?.content ?? "";
          seenJudgePrompts.push(promptText);
          if (promptText.includes("secret-check")) {
            expect(promptText).not.toContain(secret);
          }
          if (judgeMode === "fail") {
            throw new Error(`judge boom ${secret}`);
          }
          return {
            text: JSON.stringify({
              intentClarity: "clear_actionable",
              clarityP: 0.9,
              topicShiftP: promptText.includes("PostgreSQL") ? 0.9 : 0.1,
              taskDifficulty: promptText.includes("PostgreSQL") ? "standard" : "trivial",
              taskDifficultyP: 0.9,
            }),
            modelLabel: input.model ?? "gpt-5-mini",
            durationMs: 3,
            providerUsage: null,
          };
        }
        const reply = "ok";
        input.onDelta?.(reply);
        return {
          text: reply,
          modelLabel: input.model ?? "gpt-5",
          responseModel: input.model ?? "gpt-5",
          effortRequested: input.effort ?? null,
          effortApplied: Boolean(input.effort),
          durationMs: 10,
          providerUsage: {
            inputTokens: 12,
            outputTokens: 4,
            totalTokens: 16,
            sourceNote: PROVIDER_USAGE_SOURCE_NOTE,
          },
        };
      },
    };

    const findTelemetry = (events: readonly AgUiEvent[]) => {
      const ev = events.find(
        (e) => e.type === "CUSTOM" && e.name === "pacehelm.compare.telemetry",
      );
      if (!ev || ev.type !== "CUSTOM") {
        throw new Error("Missing pacehelm.compare.telemetry event");
      }
      return ev.value as Record<string, unknown>;
    };

    const runner = new DualCompareRunner({ httpJudgeTimeoutMs: 500 });
    try {
      // Turn 0 (high-certainty trivial greeting): skips HTTP judge completely (0 extra calls) and routes cleanly to gpt-5-mini + low.
      const t1: AgUiEvent[] = [];
      await runner.runLane({
        lane: "pacehelm",
        input: {
          threadId: "http-t1",
          runId: "r1",
          messages: [{ role: "user", content: "What is the capital of France?" }],
          forwardedProps: { model: "gpt-5" },
        },
        provider: httpPoolProvider,
        signal: AbortSignal.timeout(5_000),
        onEvent: (ev) => t1.push(ev),
        secrets: [secret],
      });
      expect(calls).toHaveLength(1);
      expect(calls[0].threadId).toBe("http-t1");
      expect(calls[0].model).toBe("gpt-5-mini");
      expect(calls[0].effort).toBe("low");
      expect(findSnapshot(t1).tier).toBe("fast");
      expect(findSnapshot(t1).effort).toBe("low");
      expect(findTelemetry(t1)).toMatchObject({
        judgeSkipReason: "high_certainty",
        llmUsed: false,
        certainty: "high",
        effortRequested: "low",
        effortApplied: true,
        responseModel: "gpt-5-mini",
      });

      // Turn 1 (high-certainty follow-up): skips HTTP judge and preserves activePacehelmModel (gpt-5-mini) for KV-cache.
      const beforeT2 = calls.length;
      const t2: AgUiEvent[] = [];
      await runner.runLane({
        lane: "pacehelm",
        input: {
          threadId: "http-t1",
          runId: "r2",
          messages: [{ role: "user", content: "Why is it famous for art?" }],
          forwardedProps: { model: "gpt-5" },
        },
        provider: httpPoolProvider,
        signal: AbortSignal.timeout(5_000),
        onEvent: (ev) => t2.push(ev),
        secrets: [secret],
      });
      expect(calls.length - beforeT2).toBe(1);
      expect(calls[beforeT2].model).toBe("gpt-5-mini");
      expect(findTelemetry(t2).judgeSkipReason).toBe("high_certainty");

      // Turn 2 (medium-certainty analytical topic shift -> auto_fresh): invokes compact HTTP judge without onDelta/secrets.
      const beforeT3 = calls.length;
      const t3: AgUiEvent[] = [];
      await runner.runLane({
        lane: "pacehelm",
        input: {
          threadId: "http-t1",
          runId: "r3",
          messages: [
            {
              role: "user",
              content: `Clean up a PostgreSQL MVCC vacuum maintenance checklist. secret-check ${secret}`,
            },
          ],
          forwardedProps: { model: "gpt-5" },
        },
        provider: httpPoolProvider,
        signal: AbortSignal.timeout(5_000),
        onEvent: (ev) => t3.push(ev),
        secrets: [secret],
      });
      expect(calls.length - beforeT3).toBe(2);
      expect(calls[beforeT3].threadId).toBe("http-t1-judge");
      expect(calls[beforeT3].model).toBe("gpt-5-mini");
      expect(calls[beforeT3].effort).toBe("low");
      expect(calls[beforeT3].maxTokens).toBeLessThanOrEqual(1024);
      expect(calls[beforeT3].hasOnDelta).toBe(false);
      expect(seenJudgePrompts.at(-1)).not.toContain(secret);
      expect(findSnapshot(t3).action).toBe("auto_fresh");
      expect(findSnapshot(t3).freshStarted).toBe(true);
      expect(calls[beforeT3 + 1].model).toBe("gpt-4.1");
      expect(findTelemetry(t3)).toMatchObject({
        llmUsed: true,
        judgeSkipReason: null,
        certainty: "medium",
        responseModel: "gpt-4.1",
      });

      // Turns 3-5: 3 consecutive judge failures trigger cooldown while falling back deterministically.
      judgeMode = "fail";
      const failPrompts = [
        "Clean up a SQLite WAL checkpointing maintenance checklist.",
        "Organize a Raft log compaction snapshot maintenance checklist.",
        "Streamline a Kafka consumer group rebalance maintenance checklist.",
      ];
      let lastFailTelemetry: Record<string, unknown> = {};
      for (let i = 0; i < failPrompts.length; i += 1) {
        const before = calls.length;
        const evs: AgUiEvent[] = [];
        await runner.runLane({
          lane: "pacehelm",
          input: {
            threadId: "http-t1",
            runId: `fail-${i}`,
            messages: [{ role: "user", content: failPrompts[i] }],
            forwardedProps: { model: "gpt-5" },
          },
          provider: httpPoolProvider,
          signal: AbortSignal.timeout(5_000),
          onEvent: (ev) => evs.push(ev),
          secrets: [secret],
        });
        expect(calls.length - before).toBe(2);
        expect(calls[before].threadId).toBe("http-t1-judge");
        lastFailTelemetry = findTelemetry(evs);
      }
      expect(lastFailTelemetry.judgeSkipReason).toBe("judge_failed_cooldown");

      // Turn 6: 3-strike cooldown skips HTTP judge completely (only 1 runTurn call).
      const beforeCooldown = calls.length;
      const tCooldown: AgUiEvent[] = [];
      await runner.runLane({
        lane: "pacehelm",
        input: {
          threadId: "http-t1",
          runId: "r-cooldown",
          messages: [{ role: "user", content: "Please elaborate on autovacuum freeze limits." }],
          forwardedProps: { model: "gpt-5" },
        },
        provider: httpPoolProvider,
        signal: AbortSignal.timeout(5_000),
        onEvent: (ev) => tCooldown.push(ev),
        secrets: [secret],
      });
      expect(calls.length - beforeCooldown).toBe(1);
      expect(calls[beforeCooldown].threadId).toBe("http-t1");
      expect(findTelemetry(tCooldown).judgeSkipReason).toBe("cooldown");
    } finally {
      runner.dispose();
    }
  });

  it("removes both state dataDir and isolated emptyWorkspaceDir on dispose()", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pacehelm-dispose-root-"));
    try {
      const runner = new DualCompareRunner({ tempRootDir: tmpRoot });
      const created = fs.readdirSync(tmpRoot);
      expect(created.some((n) => n.startsWith("pacehelm-compare-state-"))).toBe(true);
      expect(created.some((n) => n.startsWith("pacehelm-compare-workspace-"))).toBe(true);
      runner.dispose();
      for (const name of created) {
        expect(fs.existsSync(path.join(tmpRoot, name))).toBe(false);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe("providers.ts effort mapping and single-retry 400/422 downgrade", () => {
  it("maps effort for OpenAI-compatible, Anthropic, and Gemini, caches unsupported 400/422 per model, filters Gemini thought parts, and never retries 401/500", async () => {
    const openAiBodies: Array<Record<string, unknown>> = [];
    const anthropicBodies: Array<Record<string, unknown>> = [];
    const geminiBodies: Array<Record<string, unknown>> = [];
    let openAiMode: "downgrade" | "unauthorized" | "server_err" = "downgrade";

    const detected = detectLocalProviders({
      env: {
        OPENAI_API_KEY: "sk-openai-test-123456",
        OPENAI_MODEL: "gpt-5",
        ANTHROPIC_API_KEY: "sk-ant-test-123456",
        GEMINI_API_KEY: "AIzaGeminiTest123456",
      },
      cliBinaryOverrides: { claude: null, codex: null },
      fetchImpl: async (url, init) => {
        const target = String(url);
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        if (target.includes("api.openai.com")) {
          openAiBodies.push(body);
          if (openAiMode === "unauthorized") {
            return new Response('{"error":"bad key sk-openai-test-123456"}', { status: 401 });
          }
          if (openAiMode === "server_err") {
            return new Response('{"error":"internal error"}', { status: 500 });
          }
          if ("reasoning_effort" in body) {
            return new Response(
              JSON.stringify({ error: { message: "Unsupported parameter: 'reasoning_effort'" } }),
              { status: 400 },
            );
          }
          return new Response(
            JSON.stringify({ model: body.model, choices: [{ message: { content: "openai-ok" } }] }),
            { status: 200 },
          );
        }
        if (target.includes("api.anthropic.com")) {
          anthropicBodies.push(body);
          if ("thinking" in body) {
            return new Response(
              JSON.stringify({ error: { message: "thinking is not supported for this model" } }),
              { status: 400 },
            );
          }
          return new Response(
            JSON.stringify({ model: body.model, content: [{ type: "text", text: "anth-ok" }] }),
            { status: 200 },
          );
        }
        geminiBodies.push(body);
        const genCfg = body.generationConfig as Record<string, unknown> | undefined;
        if (genCfg && "thinkingConfig" in genCfg && body.contents && JSON.stringify(body.contents).includes("downgrade-me")) {
          return new Response(
            JSON.stringify({ error: { message: "Unknown name thinkingConfig" } }),
            { status: 422 },
          );
        }
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    { text: "internal reasoning", thought: true },
                    { text: "visible answer" },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        );
      },
    });

    const openai = detected.adapters.find((a) => a.descriptor.id === "openai")!;
    // First call sends reasoning_effort, gets 400, retries once without.
    const oa1 = await openai.runTurn({
      threadId: "t1",
      runId: "r1",
      messages: [{ role: "user", content: "hi" }],
      effort: "high",
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 5_000,
    });
    expect(oa1.text).toBe("openai-ok");
    expect(openAiBodies[0].reasoning_effort).toBe("high");
    expect(openAiBodies[1].reasoning_effort).toBeUndefined();
    // Second call skips reasoning_effort due to negative cache.
    await openai.runTurn({
      threadId: "t1",
      runId: "r2",
      messages: [{ role: "user", content: "hi again" }],
      effort: "medium",
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 5_000,
    });
    expect(openAiBodies).toHaveLength(3);
    expect(openAiBodies[2].reasoning_effort).toBeUndefined();

    // 401 and 500 must NOT retry and must redact secrets.
    openAiMode = "unauthorized";
    const before401 = openAiBodies.length;
    await expect(
      openai.runTurn({
        threadId: "t1",
        runId: "r3",
        model: "gpt-4.1",
        messages: [{ role: "user", content: "hi" }],
        effort: "low",
        signal: AbortSignal.timeout(5_000),
        timeoutMs: 5_000,
      }),
    ).rejects.toThrow(/401/);
    expect(openAiBodies.length - before401).toBe(1);

    openAiMode = "server_err";
    const before500 = openAiBodies.length;
    await expect(
      openai.runTurn({
        threadId: "t1",
        runId: "r4",
        model: "gpt-4.1-mini",
        messages: [{ role: "user", content: "hi" }],
        effort: "medium",
        signal: AbortSignal.timeout(5_000),
        timeoutMs: 5_000,
      }),
    ).rejects.toThrow(/500/);
    expect(openAiBodies.length - before500).toBe(1);

    // Anthropic: medium/high enable thinking budget, retry once on 400.
    const anthropic = detected.adapters.find((a) => a.descriptor.id === "anthropic")!;
    const aRes = await anthropic.runTurn({
      threadId: "t1",
      runId: "a1",
      messages: [{ role: "user", content: "analyze" }],
      effort: "high",
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 5_000,
    });
    expect(aRes.text).toBe("anth-ok");
    expect(anthropicBodies[0].thinking).toEqual({ type: "enabled", budget_tokens: 4096 });
    expect(anthropicBodies[0].max_tokens).toBe(6144);
    expect(anthropicBodies[1].thinking).toBeUndefined();

    // Gemini: thinkingBudget + thought part filtering + 422 downgrade.
    const gemini = detected.adapters.find((a) => a.descriptor.id === "gemini")!;
    const g1 = await gemini.runTurn({
      threadId: "t1",
      runId: "g1",
      messages: [{ role: "user", content: "hello" }],
      effort: "medium",
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 5_000,
    });
    expect(g1.text).toBe("visible answer");
    expect((geminiBodies[0].generationConfig as Record<string, unknown>).thinkingConfig).toEqual({
      thinkingBudget: 1024,
    });
    await gemini.runTurn({
      threadId: "t1",
      runId: "g2",
      messages: [{ role: "user", content: "downgrade-me" }],
      effort: "low",
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 5_000,
    });
    expect(geminiBodies).toHaveLength(3);
    expect((geminiBodies[2].generationConfig as Record<string, unknown> | undefined)?.thinkingConfig).toBeUndefined();
  });

  it("passes Claude and Codex CLI effort flags before -- and downgrades once when rejected", async () => {
    const tmpBinDir = fs.mkdtempSync(path.join(os.tmpdir(), "pacehelm-cli-effort-"));
    const argsLog = path.join(tmpBinDir, "calls.jsonl");
    const fakeCli = path.join(tmpBinDir, "fake-cli");
    fs.writeFileSync(
      fakeCli,
      [
        "#!/usr/bin/env node",
        "const fs = require('node:fs');",
        "const args = process.argv.slice(2);",
        `fs.appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args) + '\\n');`,
        "if (args.includes('--effort')) { console.error('error: unknown option --effort'); process.exit(1); }",
        "console.log('cli-ok');",
      ].join("\n"),
      { mode: 0o700 },
    );

    try {
      const detected = detectLocalProviders({
        env: { PATH: process.env.PATH },
        cliBinaryOverrides: { claude: fakeCli, codex: fakeCli },
      });
      const codex = detected.adapters.find((a) => a.descriptor.id === "codex-cli")!;
      await codex.runTurn({
        threadId: "t1",
        runId: "c1",
        messages: [{ role: "user", content: "check" }],
        effort: "high",
        signal: AbortSignal.timeout(5_000),
        timeoutMs: 5_000,
      });

      const claude = detected.adapters.find((a) => a.descriptor.id === "claude-cli")!;
      await claude.runTurn({
        threadId: "t1",
        runId: "l1",
        messages: [{ role: "user", content: "check" }],
        effort: "medium",
        signal: AbortSignal.timeout(5_000),
        timeoutMs: 5_000,
      });
      await claude.runTurn({
        threadId: "t1",
        runId: "l2",
        messages: [{ role: "user", content: "check again" }],
        effort: "low",
        signal: AbortSignal.timeout(5_000),
        timeoutMs: 5_000,
      });

      const logged = fs
        .readFileSync(argsLog, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[]);
      expect(logged).toHaveLength(4);
      const codexSep = logged[0].indexOf("--");
      expect(logged[0].indexOf("model_reasoning_effort=high")).toBeGreaterThan(-1);
      expect(logged[0].indexOf("model_reasoning_effort=high")).toBeLessThan(codexSep);

      const claudeSep1 = logged[1].indexOf("--");
      expect(logged[1].indexOf("--effort")).toBeGreaterThan(-1);
      expect(logged[1].indexOf("--effort")).toBeLessThan(claudeSep1);
      expect(logged[2].indexOf("--effort")).toBe(-1);
      expect(logged[3].indexOf("--effort")).toBe(-1);
    } finally {
      fs.rmSync(tmpBinDir, { recursive: true, force: true });
    }
  });

  it("P1-1: preserves routed clean-boundary model on same-tier auto_fresh (1a) and isolated_workspace (1b)", async () => {
    const called: string[] = [];
    const provider: CompareProviderAdapter = {
      descriptor: {
        id: "pool",
        label: "Pool",
        kind: "openai-compatible",
        available: true,
        defaultModel: "gpt-5",
        models: ["gpt-5", "gpt-4.1", "gpt-5-mini"],
        transport: "http",
      },
      async runTurn(input) {
        called.push(input.model ?? "");
        return { text: "ok", modelLabel: input.model ?? "gpt-5", durationMs: 1, providerUsage: null };
      },
    };
    const runner = new DualCompareRunner({ enableHttpModelJudge: false });
    try {
      const run = async (tid: string, id: string, content: string, model = "gpt-5") => {
        const evs: AgUiEvent[] = [];
        await runner.runLane({
          lane: "pacehelm",
          input: { threadId: tid, runId: id, messages: [{ role: "user", content }], forwardedProps: { model } },
          provider,
          signal: AbortSignal.timeout(5_000),
          onEvent: (e) => evs.push(e),
          secrets: [],
        });
        return findSnapshot(evs);
      };

      // Vector 1a (auto_fresh -> fast) + intra-thread follow-up stays on fast model.
      await run("t-af", "r0", "What is the capital of France?");
      await run("t-af", "r1", "Why is it famous for art?");
      const s2 = await run("t-af", "r2", "New topic: what is the capital of Japan?");
      expect(s2.tier).toBe("fast");
      expect(s2.freshStarted).toBe(true);
      expect(called.at(-1)).toBe("gpt-5-mini");

      const s2Follow = await run("t-af", "r3", "Why is it famous for food?");
      expect(s2Follow.freshStarted).toBe(false);
      expect(called.at(-1)).toBe("gpt-5-mini");

      // Vector 1b (isolated_workspace -> balanced).
      await run("t-iso", "i0", "What is the capital of France?");
      await run("t-iso", "i1", "Why is it famous for art?");
      await run("t-iso", "i2", "New topic: build me a web app with auth and billing");
      const s3 = await run("t-iso", "i3", "Looks good, proceed and start implementing now.");
      expect(s3.tier).toBe("balanced");
      expect(s3.effort).toBe("medium");
      expect(called.at(-1)).toBe("gpt-4.1");
    } finally {
      runner.dispose();
    }

    // Tagged model pool preserves fast model across same-tier auto_fresh.
    const taggedCalled: string[] = [];
    const taggedProvider: CompareProviderAdapter = {
      descriptor: {
        id: "tagged-pool",
        label: "Tagged Pool",
        kind: "openai-compatible",
        available: true,
        defaultModel: "ollama/deepseek-v4-pro:0813",
        models: [
          "ollama/deepseek-v4-pro:0813",
          "ollama/deepseek-v4.1-flash:1214",
          "qwen4:35b-a3b-nvfp4",
        ],
        transport: "http",
      },
      async runTurn(input) {
        taggedCalled.push(input.model ?? "");
        return {
          text: "ok",
          modelLabel: input.model ?? "ollama/deepseek-v4-pro:0813",
          durationMs: 1,
          providerUsage: null,
        };
      },
    };
    const taggedRunner = new DualCompareRunner({ enableHttpModelJudge: false });
    try {
      const runTagged = async (id: string, content: string) => {
        const evs: AgUiEvent[] = [];
        await taggedRunner.runLane({
          lane: "pacehelm",
          input: {
            threadId: "t-tagged",
            runId: id,
            messages: [{ role: "user", content }],
            forwardedProps: { model: "ollama/deepseek-v4-pro:0813" },
          },
          provider: taggedProvider,
          signal: AbortSignal.timeout(5_000),
          onEvent: (e) => evs.push(e),
          secrets: [],
        });
        return findSnapshot(evs);
      };
      await runTagged("t0", "What is the capital of France?");
      await runTagged("t1", "Why is it famous for art?");
      const snap2 = await runTagged("t2", "New topic: what is the capital of Japan?");
      expect(snap2.tier).toBe("fast");
      expect(snap2.freshStarted).toBe(true);
      expect(taggedCalled.at(-1)).toBe("ollama/deepseek-v4.1-flash:1214");
    } finally {
      taggedRunner.dispose();
    }
  });

  it("P1-2: avoids effort cache poisoning on OpenAI gpt-5-mini (2a) and Gemini gemini-2.5-flash (2b), and only caches after fallback succeeds", async () => {
    // Vector 2a: OpenAI gpt-5-mini uses max_completion_tokens so max_tokens 400 never poisons reasoning_effort.
    const reqs: Array<Record<string, unknown>> = [];
    const detected = detectLocalProviders({
      env: { OPENAI_API_KEY: "sk-repro-1234567890", OPENAI_MODEL: "gpt-5-mini" },
      cliBinaryOverrides: { claude: null, codex: null },
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        reqs.push(body);
        if ("max_tokens" in body) {
          return new Response(
            JSON.stringify({
              error: {
                message:
                  "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
              },
            }),
            { status: 400 },
          );
        }
        return new Response(
          JSON.stringify({ model: body.model, choices: [{ message: { content: "ok" } }] }),
          { status: 200 },
        );
      },
    });
    const runner = new DualCompareRunner();
    try {
      await runner.runLane({
        lane: "pacehelm",
        input: {
          threadId: "oa",
          runId: "r1",
          messages: [{ role: "user", content: "What is the capital of France?" }],
        },
        provider: detected.adapters.find((a) => a.descriptor.id === "openai")!,
        signal: AbortSignal.timeout(5_000),
        onEvent: () => {},
        secrets: detected.secretValues,
      });
      expect(reqs.some((r) => "max_tokens" in r)).toBe(false);
      expect(reqs.at(-1)?.reasoning_effort).toBe("low");
    } finally {
      runner.dispose();
    }

    // Non-gpt-5 model swaps max_tokens -> max_completion_tokens and failed fallback does not poison effort cache.
    const customReqs: Array<Record<string, unknown>> = [];
    let failBothOnce = false;
    const customDetected = detectLocalProviders({
      env: { OPENAI_API_KEY: "sk-custom-1234567890", OPENAI_MODEL: "custom-reasoner" },
      cliBinaryOverrides: { claude: null, codex: null },
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        customReqs.push(body);
        if ("max_tokens" in body) {
          return new Response(
            JSON.stringify({
              error: {
                message:
                  "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
              },
            }),
            { status: 400 },
          );
        }
        if (failBothOnce) {
          return new Response(
            JSON.stringify({ error: { message: "Unsupported parameter: 'reasoning_effort'" } }),
            { status: 400 },
          );
        }
        return new Response(
          JSON.stringify({ model: body.model, choices: [{ message: { content: "ok" } }] }),
          { status: 200 },
        );
      },
    });
    const customOpenAi = customDetected.adapters.find((a) => a.descriptor.id === "openai")!;
    await customOpenAi.runTurn({
      threadId: "c",
      runId: "c1",
      messages: [{ role: "user", content: "hi" }],
      effort: "low",
      maxTokens: 180,
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 5_000,
    });
    expect(customReqs[0].max_tokens).toBe(180);
    expect(customReqs[1].max_completion_tokens).toBe(180);
    expect(customReqs[1].reasoning_effort).toBe("low");

    failBothOnce = true;
    await expect(
      customOpenAi.runTurn({
        threadId: "c",
        runId: "c2",
        messages: [{ role: "user", content: "hi" }],
        effort: "medium",
        signal: AbortSignal.timeout(5_000),
        timeoutMs: 5_000,
      }),
    ).rejects.toThrow(/400/);

    failBothOnce = false;
    await customOpenAi.runTurn({
      threadId: "c",
      runId: "c3",
      messages: [{ role: "user", content: "hi" }],
      effort: "high",
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 5_000,
    });
    expect(customReqs.at(-1)?.reasoning_effort).toBe("high");

    // Vector 2b: Gemini judge never sends thinkingBudget >= maxOutputTokens, preserving high effort thinkingConfig.
    const gemReqs: Array<{
      maxOutputTokens?: number;
      thinkingConfig?: { thinkingBudget?: number };
    }> = [];
    const gemDetected = detectLocalProviders({
      env: { GEMINI_API_KEY: "AIzaReproGeminiKey1234567890", GEMINI_MODEL: "gemini-2.5-flash" },
      cliBinaryOverrides: { claude: null, codex: null },
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        const gc = (body.generationConfig ?? {}) as {
          maxOutputTokens?: number;
          thinkingConfig?: { thinkingBudget?: number };
        };
        gemReqs.push(gc);
        if (
          gc.thinkingConfig?.thinkingBudget &&
          gc.maxOutputTokens &&
          gc.thinkingConfig.thinkingBudget >= gc.maxOutputTokens
        ) {
          return new Response(
            JSON.stringify({
              error: { message: "Invalid value: thinkingBudget must be less than maxOutputTokens" },
            }),
            { status: 400 },
          );
        }
        return new Response(
          JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }),
          { status: 200 },
        );
      },
    });
    const gemRunner = new DualCompareRunner();
    try {
      const gem = gemDetected.adapters.find((a) => a.descriptor.id === "gemini")!;
      await gemRunner.runLane({
        lane: "pacehelm",
        input: {
          threadId: "g",
          runId: "r0",
          messages: [{ role: "user", content: "What is the capital of France?" }],
        },
        provider: gem,
        signal: AbortSignal.timeout(5_000),
        onEvent: () => {},
        secrets: gemDetected.secretValues,
      });
      await gemRunner.runLane({
        lane: "pacehelm",
        input: {
          threadId: "g",
          runId: "r1",
          messages: [{ role: "user", content: "Analyze this race condition and deadlock" }],
        },
        provider: gem,
        signal: AbortSignal.timeout(5_000),
        onEvent: () => {},
        secrets: gemDetected.secretValues,
      });
      expect(gemReqs.at(-1)?.thinkingConfig?.thinkingBudget).toBe(4096);

      await gem.runTurn({
        threadId: "g",
        runId: "r2",
        messages: [{ role: "user", content: "Analyze deeply with cap" }],
        effort: "high",
        maxTokens: 180,
        signal: AbortSignal.timeout(5_000),
        timeoutMs: 5_000,
      });
      expect(gemReqs.at(-1)?.thinkingConfig?.thinkingBudget).toBe(4096);
      expect(gemReqs.at(-1)?.maxOutputTokens).toBe(4276);
    } finally {
      gemRunner.dispose();
    }
  });

  it("P2-1: does not retry or disable CLI --effort on unrecognized api key errors", async () => {
    const tmpBinDir = fs.mkdtempSync(path.join(os.tmpdir(), "pacehelm-cli-auth-"));
    const argsLog = path.join(tmpBinDir, "calls.jsonl");
    const fakeCli = path.join(tmpBinDir, "fake-claude");
    fs.writeFileSync(
      fakeCli,
      [
        "#!/usr/bin/env node",
        "const fs = require('node:fs');",
        "const args = process.argv.slice(2);",
        `fs.appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args) + '\\n');`,
        "if (args.some((a) => a.includes('auth-fail'))) { console.error('401 Unauthorized: unrecognized api key'); process.exit(1); }",
        "console.log('cli-ok');",
      ].join("\n"),
      { mode: 0o700 },
    );

    try {
      const detected = detectLocalProviders({
        env: { PATH: process.env.PATH },
        cliBinaryOverrides: { claude: fakeCli, codex: null },
      });
      const claude = detected.adapters.find((a) => a.descriptor.id === "claude-cli")!;
      await expect(
        claude.runTurn({
          threadId: "t1",
          runId: "a1",
          messages: [{ role: "user", content: "auth-fail" }],
          effort: "high",
          signal: AbortSignal.timeout(5_000),
          timeoutMs: 5_000,
        }),
      ).rejects.toThrow(/401/);

      await claude.runTurn({
        threadId: "t1",
        runId: "a2",
        messages: [{ role: "user", content: "valid-call" }],
        effort: "medium",
        signal: AbortSignal.timeout(5_000),
        timeoutMs: 5_000,
      });

      const logged = fs
        .readFileSync(argsLog, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[]);
      expect(logged).toHaveLength(2);
      expect(logged[0]).toContain("--effort");
      expect(logged[1]).toContain("--effort");
    } finally {
      fs.rmSync(tmpBinDir, { recursive: true, force: true });
    }
  });

  it("P2-2: prioritizes explicit topic shift over follow-up prefix, matches 不要改任何代码, and narrows something else", () => {
    const prior = [
      { role: "user" as const, text: "How does our login handler validate session tokens?" },
      { role: "assistant" as const, text: "The login handler checks the signed session cookie." },
    ];
    expect(
      computeTopicShiftProbability(
        "那换个话题，解释一下 PostgreSQL MVCC 怎么防止事务 ID 回卷",
        prior,
      ),
    ).toBeGreaterThanOrEqual(0.9);
    expect(
      computeTopicShiftProbability(
        "Can you also check something else in the login handler?",
        prior,
      ),
    ).toBeLessThan(0.2);
    expect(
      computeTopicShiftProbability(
        "Let's switch to something else: explain Redis persistence",
        prior,
      ),
    ).toBe(0.92);

    const noEditAny = classifyCompareTurnDeterministically({
      message: "不要改任何代码，先告诉我哪里有问题",
      phase: "clarifying",
      recentExchanges: prior,
    });
    expect(noEditAny.clarifyAction).toBe("exit_to_direct");
    expect(noEditAny.executionKind).toBe("research_or_audit");
  });
});
