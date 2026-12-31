import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildClarifyingProtocol,
  buildExecutionBrief,
  classifyClarifyKind,
  detectContinuationCues,
  estimateConstraintLoad,
  estimateReasoningDemand,
  estimateSpecDensity,
  hasBroadDeliverableCue,
  hasConcreteCodeExpression,
  hasCreationOrChangeIntent,
  hasMissingReproBugCue,
  hasNewTopicFrame,
  hasPrivateContextRef,
  hasRecentInteractiveSetup,
  isAnalyticalDelivery,
  isEllipticalFollowUp,
  isPackagingOrSharedRefactor,
  isRequirementClosure,
  isSingleFactLookup,
  priorTurnAwaitsUserPayload,
  SessionLifecycleEngine,
  SessionLifecycleJudgeClient,
  SessionLifecycleStore,
  stripCodeForLexicon,
  VOLATILE_CLARIFYING_PROTOCOL_CHAT_FACT_GAP,
  VOLATILE_CLARIFYING_PROTOCOL_CHAT_SCOPE_DESIGN,
} from "../../packages/core/index.ts";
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

describe("R2 core layer0 signals, adaptive chat clarifying protocols, and auto_fresh veto", () => {
  it("strips code spans before broad-term checks and detects structural signals accurately", () => {
    const snippet = "Helper `def fmt(auth, billing): return auth.lower` raises TypeError: bad operand";
    const stripped = stripCodeForLexicon(snippet);
    expect(stripped).not.toContain("auth");
    expect(stripped).not.toContain("billing");
    const spec = estimateSpecDensity(snippet);
    expect(spec.hasInlineOrFencedCode).toBe(true);
    expect(spec.hasErrorOrTrace).toBe(true);
    expect(spec.score).toBeGreaterThanOrEqual(3);
  });

  it("detects continuation cues and vetoes false auto_fresh while allowing explicit topic shifts and new frames", () => {
    const prior = [
      { role: "user", text: "Calculate moving averages between rows using bounds in B1 and C1." },
      { role: "assistant", text: "Use a window frame over the range." },
    ];
    expect(detectContinuationCues("Use D1 and E1 for those bounds instead.", prior).vetoAutoFresh).toBe(true);
    expect(detectContinuationCues("把原来的第三行换成另一写法呢？", prior).vetoAutoFresh).toBe(true);
    expect(detectContinuationCues("In PostgreSQL, how do I list active locks?", prior).vetoAutoFresh).toBe(false);
    expect(detectContinuationCues("New topic: explain TLS handshakes.", prior).vetoAutoFresh).toBe(false);
  });

  it("evaluates reasoning demand from independent structural dimensions without frequency adverbs", () => {
    expect(estimateReasoningDemand("Our save button occasionally stops responding.").isDeep).toBe(false);
    expect(
      estimateReasoningDemand(
        "Two nodes process the same job: read -> compute -> commit. A node can pause after checking ownership. Show the conflicting interleaving and a minimal reliable fix.",
      ).isDeep,
    ).toBe(true);
    expect(estimateConstraintLoad("Must keep input order, exclude null values, highest first, at most 10 rows.")).toBeGreaterThanOrEqual(3);
    expect(hasCreationOrChangeIntent("Can you set up a shared formatter for our services?")).toBe(true);
    expect(hasPrivateContextRef("Can you set up a shared formatter for our services?")).toBe(true);
    expect(isAnalyticalDelivery("Show two failure schedules when writes commit separately.")).toBe(true);
    expect(
      isRequirementClosure("Implement `fmt(rows) -> list` with ties preserving input order. Include a tiny test with zero."),
    ).toBe(true);
    expect(
      isRequirementClosure("Implement sortRows(items) for ES2020. Keep input order for ties and include a tiny test with empty input."),
    ).toBe(true);
    const chatBrief = buildExecutionBrief({
      exchanges: [],
      latestUserText: "Return just the function code.",
      workspaceMode: "none",
      verificationTier: "checkpoint",
    });
    expect(chatBrief).toContain("No workspace, filesystem, or code runner");
    expect(chatBrief).toContain("Do NOT fabricate test runs, verification results");
    expect(chatBrief).not.toContain("run relevant checks/tests");
    expect(chatBrief).not.toContain("return a concise summary of changed files");
    expect(chatBrief).not.toContain("Target Verification Tier");
    expect(chatBrief).not.toContain("remaining risks");
  });

  it("selects concise chat-only clarifying protocols when workspaceMode is none", () => {
    expect(classifyClarifyKind("页面这两天偶尔提交没反应，帮我修一下。")).toBe("fact_gap");
    expect(classifyClarifyKind("Can you add a weekly summary export for our team?")).toBe("scope_design");
    expect(buildClarifyingProtocol("empty", { workspaceMode: "none", clarifyKind: "fact_gap" })).toBe(
      VOLATILE_CLARIFYING_PROTOCOL_CHAT_FACT_GAP,
    );
    expect(buildClarifyingProtocol("empty", { workspaceMode: "none", clarifyKind: "scope_design" })).toBe(
      VOLATILE_CLARIFYING_PROTOCOL_CHAT_SCOPE_DESIGN,
    );
  });

  it("vetoes auto_fresh inside SessionLifecycleEngine when continuation cues are present, even if judge reports high topicShiftP", async () => {
    const dataDir = makeTempDir("pacehelm-r2-veto-data-");
    const wsDir = makeTempDir("pacehelm-r2-veto-ws-");
    const store = new SessionLifecycleStore(dataDir, { flushDebounceMs: 250 });
    store.setBotEnabled("bot-1", true);

    const startFresh = vi.fn(() => ({ id: "fresh-should-not-happen" }));
    const highShiftSignal: TaskSignals = {
      layer: "layer1a_edge",
      provider: "mock",
      latencyMs: 5,
      intentClarity: "clear_small",
      clarityP: 0.9,
      topicShiftP: 0.95,
      planConfirmedP: 0,
      needsIsolatedExecP: 0.05,
      taskDifficulty: "standard",
      taskDifficultyP: 0.85,
      executionKind: "interactive_or_coordination",
      executionKindP: 0.9,
      verificationTier: "none",
      verificationTierP: 0.9,
      circuitBroken: false,
    };
    const judge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => null,
      gatewayToken: () => null,
      signalProvider: { resolvePreTurnSignals: async () => highShiftSignal },
    });
    const engine = new SessionLifecycleEngine({
      store,
      judge,
      isBotEnabled: () => true,
      workspaceMode: "none",
      getRecentExchanges: () => [
        { role: "user", text: "What expression counts entries inside A2:A50 between two limits?" },
        { role: "assistant", text: "Use a conditional aggregation with lower and upper thresholds." },
      ],
      getContextUsagePct: () => ({ pct: 8, tokens: 400, instanceId: "inst-1" }),
      hasWorkspaceDiff: () => false,
      getWorkspaceDir: () => wsDir,
      startFresh,
      spawnEphemeralWorker: async () => null,
      sendToWorker: async () => true,
      deleteWorkerTask: () => {},
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastState: () => {},
    });

    const out = await engine.beforeUserTurn({
      botId: "bot-1",
      threadId: "t-veto",
      text: "Use G1 and H1 for those thresholds and lock only the cells.",
    });
    expect(out.autoFreshDividerId).toBeUndefined();
    expect(startFresh).not.toHaveBeenCalled();
  });

  it("routes clean-thread chat clarifying turns to fast tier and allows small-context exit escalation", async () => {
    const dataDir = makeTempDir("pacehelm-r2-clarify-data-");
    const wsDir = makeTempDir("pacehelm-r2-clarify-ws-");
    const store = new SessionLifecycleStore(dataDir, { flushDebounceMs: 250 });
    store.setBotEnabled("bot-1", true);

    let signal: TaskSignals = {
      layer: "layer1a_edge",
      provider: "mock",
      latencyMs: 5,
      intentClarity: "ambiguous_needs_plan",
      clarityP: 0.9,
      topicShiftP: 0,
      planConfirmedP: 0,
      needsIsolatedExecP: 0.2,
      taskDifficulty: "standard",
      taskDifficultyP: 0.85,
      executionKind: "workspace_build",
      executionKindP: 0.9,
      verificationTier: "none",
      verificationTierP: 0.85,
      circuitBroken: false,
    };
    let exchanges: Array<{ role: "user" | "assistant"; text: string }> = [];
    let activeModel = "flagship-model";
    const judge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => null,
      gatewayToken: () => null,
      signalProvider: { resolvePreTurnSignals: async () => signal },
    });
    const engine = new SessionLifecycleEngine({
      store,
      judge,
      isBotEnabled: () => true,
      workspaceMode: "none",
      getRecentExchanges: () => exchanges,
      getContextUsagePct: () => ({ pct: 4, tokens: 300, instanceId: "inst-1" }),
      getThreadRuntime: () => ({
        driverKind: "openai-compatible",
        instanceId: "inst-1",
        model: activeModel,
        place: "compare-local",
        contextPct: 4,
        contextTokens: 300,
        offeredEffortLevels: ["low", "medium", "high"],
        catalogModels: [
          { id: "flagship-model", provider: "openai", tier: "flagship", effortLevels: ["low", "medium", "high"] },
          { id: "fast-model", provider: "openai", tier: "fast", effortLevels: ["low", "medium", "high"] },
        ],
      }),
      hasWorkspaceDiff: () => false,
      getWorkspaceDir: () => wsDir,
      startFresh: () => ({ id: "fresh-1" }),
      spawnEphemeralWorker: async () => null,
      sendToWorker: async () => true,
      deleteWorkerTask: () => {},
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastState: () => {},
    });

    const t1 = await engine.beforeUserTurn({
      botId: "bot-1",
      threadId: "t-clarify",
      text: "Can you add a summary export for our team?",
    });
    expect(t1.decision?.action).toBe("enter_clarifying");
    expect(t1.volatileInstruction).toBe(VOLATILE_CLARIFYING_PROTOCOL_CHAT_SCOPE_DESIGN);
    expect(t1.policy?.modelOverride?.model).toBe("fast-model");
    expect(t1.policy?.modelOverride?.tier).toBe("fast");
    activeModel = t1.policy!.modelOverride!.model;

    exchanges = [
      { role: "user", text: "Can you add a summary export for our team?" },
      { role: "assistant", text: "1. Format? 2. Fields?" },
    ];
    await engine.afterTurn({
      botId: "bot-1",
      threadId: "t-clarify",
      ok: true,
      stopped: false,
      replyText: "1. Format? 2. Fields?",
    });
    signal = {
      ...signal,
      intentClarity: "clear_actionable",
      clarifyAction: "exit_to_direct",
      taskDifficulty: "deep_reasoning",
      taskDifficultyP: 0.9,
      executionKind: "research_or_audit",
    };
    const t2 = await engine.beforeUserTurn({
      botId: "bot-1",
      threadId: "t-clarify",
      text: "Show the failure interleaving for concurrent writers.",
    });
    expect(t2.decision?.action).toBe("exit_clarifying_direct");
    expect(t2.policy?.modelOverride?.model).toBe("flagship-model");
    expect(t2.policy?.modelOverride?.tier).toBe("flagship");
    expect(t2.policy?.effortOverride).toBe("high");
  });

  it("propagates ownEngineJudgeTimeoutMs and falls back on non-positive or non-finite values in pre/post judges", async () => {
    const preInput = {
      botId: "bot-1",
      threadId: "t-timeout",
      phase: "direct" as const,
      message: "Compare trade-offs between two caching strategies for our catalog.",
      recentExchanges: [],
      clarifyingRounds: 0,
      turnsSinceFreshOrCompact: 0,
      hasWorkspaceDiff: false,
      hasIsolatedExecutionActive: false,
      contextUsagePct: 0,
    };
    const postInput = {
      botId: "bot-1",
      threadId: "t-timeout",
      turnsSinceFreshOrCompact: 3,
      contextUsagePct: 50,
      recentExchanges: [{ role: "user" as const, text: "Done." }],
    };
    for (const [configured, expected] of [
      [4_500, 4_500],
      [0, 2_500],
      [-100, 2_500],
      [Number.NaN, 2_500],
      [Number.POSITIVE_INFINITY, 2_500],
    ] as const) {
      const seenTimeouts: number[] = [];
      const judge = new SessionLifecycleJudgeClient({
        gatewayBaseUrl: () => null,
        gatewayToken: () => null,
        ownEngineJudgeTimeoutMs: configured,
        ownEngineJudge: () => ({
          lightweight: true,
          generateText: async (_prompt, opts) => {
            seenTimeouts.push(opts?.timeoutMs ?? 0);
            return '{"intentClarity":"clear_actionable","clarityP":0.9,"topicShiftP":0.1,"planConfirmedP":0,"needsIsolatedExecP":0.1,"taskDifficulty":"standard","taskDifficultyP":0.9,"phaseCompletedP":0.8}';
          },
        }),
      });
      await judge.decidePreTurn(preInput);
      await judge.decidePostTurnPhaseCompleted(postInput);
      expect(seenTimeouts).toEqual([expected, expected]);
    }
  });

  it("handles spaced CJK format directives and polite/paraphrased build or bug cues without false positives", () => {
    expect(estimateSpecDensity("只需要一个答案，只给 SQL。").hasExplicitFormat).toBe(true);
    expect(estimateSpecDensity("仅返回 公式").hasExplicitFormat).toBe(true);
    expect(hasCreationOrChangeIntent("能否帮我们把这套逻辑抽成一个通用工具包？")).toBe(true);
    expect(hasCreationOrChangeIntent("Why does our checkout keep freezing? Please look into it.")).toBe(true);
    expect(isAnalyticalDelivery("能否帮我们把这套逻辑抽成一个通用工具包？")).toBe(false);
    expect(isAnalyticalDelivery("是否会导致重复扣费？")).toBe(true);
    expect(hasCreationOrChangeIntent("请给出排查顺序")).toBe(false);
    expect(hasCreationOrChangeIntent("请列出处理建议")).toBe(false);
  });

  it("R6: detects priorTurnAwaitsUserPayload, packaging/shared refactors, ZH new frames without 的, and concise output-only lookups", () => {
    expect(
      priorTurnAwaitsUserPayload([
        { role: "user", text: "Help me review a function." },
        { role: "assistant", text: "Sure, which language is it written in?" },
      ]),
    ).toBe(true);
    expect(
      priorTurnAwaitsUserPayload([
        { role: "user", text: "Ask me two quick setup questions." },
        { role: "assistant", text: "1. Which DB?\n2. Which auth?" },
      ]),
    ).toBe(true);
    expect(
      priorTurnAwaitsUserPayload([
        { role: "user", text: "I'll paste my snippet next, just reply OK." },
        { role: "assistant", text: "OK" },
      ]),
    ).toBe(true);
    expect(
      priorTurnAwaitsUserPayload([
        { role: "user", text: "What is the capital of France?" },
        { role: "assistant", text: "Paris." },
      ]),
    ).toBe(false);

    expect(isPackagingOrSharedRefactor("Can you put this into a shared library for other scripts?")).toBe(true);
    expect(isPackagingOrSharedRefactor("Make this work across multiple repos.")).toBe(true);
    expect(isPackagingOrSharedRefactor("把这段整理一个通用版本给其他脚本复用。")).toBe(true);
    expect(isPackagingOrSharedRefactor("Refactor `parseRow()` to use destructuring.")).toBe(false);

    expect(hasNewTopicFrame("Excel 里怎么统计非空单元格？")).toBe(true);
    expect(hasNewTopicFrame("Linux 下如何查看端口占用？")).toBe(true);
    expect(hasNewTopicFrame("On macOS, how do I flush the DNS cache?")).toBe(true);
    expect(hasNewTopicFrame("Using awk how do I print the second column?")).toBe(true);

    expect(
      isSingleFactLookup({
        text: "仅输出 SQL。",
        specDensityScore: 1,
        constraintLoad: 1,
        creationIntent: false,
        privateRef: false,
        reasoningDeep: false,
        missingRepro: false,
      }),
    ).toBe(true);
    expect(
      isSingleFactLookup({
        text: "只返回一行命令。",
        specDensityScore: 1,
        constraintLoad: 1,
        creationIntent: false,
        privateRef: false,
        reasoningDeep: false,
        missingRepro: false,
      }),
    ).toBe(true);
  });

  it("R7: distinguishes code syntax from bare paths, handles bold/single-line numbered lists, catches bare-backtick vague bugs vs release handoffs, and supports micro-lookups", () => {
    expect(hasConcreteCodeExpression("`worker.py`")).toBe(false);
    expect(hasConcreteCodeExpression("`/api/export`")).toBe(false);
    expect(hasConcreteCodeExpression("`--dry-run`")).toBe(false);
    expect(hasConcreteCodeExpression("`rows.map(x => x.id)`")).toBe(true);
    expect(hasConcreteCodeExpression("`SELECT * FROM logs`")).toBe(true);

    expect(
      priorTurnAwaitsUserPayload([
        { role: "user", text: "Ask two questions." },
        { role: "assistant", text: "**1.** Database? **2.** Auth?" },
      ]),
    ).toBe(true);
    expect(
      isRequirementClosure("1: PostgreSQL 2: JWT", [
        { role: "user", text: "Ask two questions." },
        { role: "assistant", text: "1. Which database? 2. Which auth?" },
      ]),
    ).toBe(true);

    expect(hasNewTopicFrame("在 Excel 里怎么统计非空单元格？")).toBe(true);
    expect(hasNewTopicFrame("用 awk 怎么打印第三列？")).toBe(true);
    expect(hasNewTopicFrame("PostgreSQL: how do I inspect active queries?")).toBe(true);
    expect(hasNewTopicFrame("GNU tar on Linux. One command to list files?")).toBe(true);

    expect(hasMissingReproBugCue("Our `/export` endpoint times out randomly, please fix it.")).toBe(true);
    expect(hasMissingReproBugCue("Draft a short release handoff. Import failed on mobile.")).toBe(false);
    expect(isPackagingOrSharedRefactor("Wire this up to run automatically every morning as a scheduled job.")).toBe(true);
    expect(isPackagingOrSharedRefactor("把这个脚本改成每天定时跑并同步到业务群。")).toBe(true);

    expect(
      isSingleFactLookup({
        text: "Give me the one-line regex for IPv4 addresses.",
        specDensityScore: 0,
        constraintLoad: 1,
        creationIntent: true,
        privateRef: false,
        reasoningDeep: false,
        missingRepro: false,
      }),
    ).toBe(true);
  });

  function checkLookup(
    text: string,
    overrides: Partial<Parameters<typeof isSingleFactLookup>[0]> = {},
  ): boolean {
    return isSingleFactLookup({
      text,
      specDensityScore: 0,
      constraintLoad: 0,
      creationIntent: false,
      privateRef: false,
      reasoningDeep: false,
      missingRepro: false,
      ...overrides,
    });
  }

  const SNIPPET_SETUP_EXCHANGES = [
    { role: "user", text: "Wait for my snippet in my next message and reply with ready." },
    { role: "assistant", text: "ready" },
    { role: "user", text: "x = [1, 2]\nx += [3]" },
    { role: "assistant", text: "It mutates the list in place." },
  ] as const;

  const NUMBERED_QA_SETUP_EXCHANGES = [
    { role: "user", text: "Ask me two quick setup questions." },
    { role: "assistant", text: "1. Which database?\n2. Which auth?" },
    { role: "user", text: "1. Postgres\n2. Token" },
    { role: "assistant", text: "Postgres / Token" },
  ] as const;

  const EXPECTED_CONTINUATION_FOLLOWUPS = [
    "Change line 3 to xs = xs + [4]",
    "What if the second line is empty?",
    "The broken heading fails to render.",
    "Using my answers from earlier, format the header.",
    "Give the fix and our example output.",
  ] as const;

  it("R8: detects broad deliverables, elliptical follow-ups, interactive setups, broader ZH bugs/reasoning, and excludes broad/error prompts from single-fact lookup", () => {
    expect(hasBroadDeliverableCue("Turn this into a shared module for our scripts")).toBe(true);
    expect(hasBroadDeliverableCue("把上面的正则做成批量处理的命令行工具")).toBe(true);
    expect(hasBroadDeliverableCue("Give me one regex for ISO dates")).toBe(false);
    expect(hasBroadDeliverableCue("Return just the SQL command")).toBe(false);

    expect(isEllipticalFollowUp("多个后缀怎么一起拿到？")).toBe(true);
    expect(isEllipticalFollowUp("遇到重复项怎么处理？")).toBe(true);
    expect(isEllipticalFollowUp("空列表呢？")).toBe(true);
    expect(isEllipticalFollowUp("What if it has duplicates?")).toBe(true);
    expect(isEllipticalFollowUp("New topic: what about TLS 1.3?")).toBe(false);
    expect(isEllipticalFollowUp("在 Excel 里怎么求均值？")).toBe(false);

    expect(checkLookup("能不能把上面的逻辑做成批量命令行工具？", { creationIntent: true })).toBe(false);
    expect(
      checkLookup("Why does `TypeError: undefined` happen here? One-line fix only.", {
        specDensityScore: 3,
        constraintLoad: 1,
      }),
    ).toBe(false);
    expect(checkLookup("What's the short command to check disk usage? Briefly.")).toBe(true);
    expect(checkLookup("用一句话说明 `Array.from()` 和展开运算符的区别？", { specDensityScore: 4 })).toBe(true);

    expect(
      priorTurnAwaitsUserPayload([
        { role: "user", text: "Before we start, do not analyze yet. Wait for my next paste and just reply ready." },
        { role: "assistant", text: "ready" },
      ]),
    ).toBe(true);
    expect(
      priorTurnAwaitsUserPayload([
        { role: "user", text: "先别分析，等我发完再看，先回收到。" },
        { role: "assistant", text: "收到" },
      ]),
    ).toBe(true);

    expect(hasCreationOrChangeIntent("帮我看下这个表单")).toBe(true);
    expect(hasPrivateContextRef("上线后详情页弹窗用户反馈异常")).toBe(true);
    expect(hasMissingReproBugCue("官网列表页点完没反应，帮忙排查下。")).toBe(true);

    const zhDeep = estimateReasoningDemand(
      "多台实例并发扣款，在落库前发生断网重连，怎么保证不会出现双花或部分失败？请推演边界条件并给出兜底改造方案。",
    );
    expect(zhDeep.isDeep).toBe(true);
    expect(zhDeep.dimensionsHit).toBeGreaterThanOrEqual(2);
  });

  it("R9: detects interactive setup continuity, English positional/discourse/definite-NP continuations, and excludes function signatures from single-fact lookup", () => {
    expect(hasRecentInteractiveSetup(SNIPPET_SETUP_EXCHANGES)).toBe(true);
    expect(hasRecentInteractiveSetup(NUMBERED_QA_SETUP_EXCHANGES)).toBe(true);
    expect(
      hasRecentInteractiveSetup([
        { role: "user", text: "What is the capital of France?" },
        { role: "assistant", text: "ok" },
        { role: "user", text: "Why is it famous for art?" },
        { role: "assistant", text: "ok" },
      ]),
    ).toBe(false);

    const headingPrior = [
      { role: "user", text: "For a setup note, give me a heading." },
      { role: "assistant", text: "Postgres / Token" },
    ];
    for (const followUp of EXPECTED_CONTINUATION_FOLLOWUPS) {
      expect(detectContinuationCues(followUp, headingPrior).vetoAutoFresh).toBe(true);
    }
    expect(detectContinuationCues("In Excel, what formula counts non-empty cells?", headingPrior).vetoAutoFresh).toBe(false);
    expect(detectContinuationCues("New topic: explain TLS 1.3.", headingPrior).vetoAutoFresh).toBe(false);
    expect(hasNewTopicFrame("Getting TypeError: unhashable type in script?")).toBe(false);
    expect(hasNewTopicFrame("PostgreSQL: how do I inspect active queries?")).toBe(true);

    expect(
      checkLookup("Go ahead with a standalone Python function countActive(rows, day). Return just the code.", {
        specDensityScore: 3,
        constraintLoad: 1,
      }),
    ).toBe(false);
    expect(checkLookup("Write a pure function sumRows(xs) -> int", { specDensityScore: 3 })).toBe(false);
    expect(checkLookup("What does Array.prototype.at(-1) return?")).toBe(true);
    expect(checkLookup("用一句话说明 `Array.from()` 和展开运算符的区别？", { specDensityScore: 4 })).toBe(true);
  });

  it("R10: calibrates interactive setup, positional refs, definite-NP noun2, and elliptical checks against verbose assistant prose", () => {
    const factualChecklistPrior = [
      { role: "user", text: "Give me three checklist items for deploying a static site." },
      {
        role: "assistant",
        text: "1. Build hashed assets and verify output files.\n2. Upload files to object storage.\n3. Purge CDN cache edges and verify response status.",
      },
      { role: "user", text: "Check step 2: cache headers for assets." },
      {
        role: "assistant",
        text: "Set immutable max-age on fingerprinted bundles and short TTL on HTML documents so repeated visits fetch fresh manifests cleanly.",
      },
    ];
    expect(priorTurnAwaitsUserPayload(factualChecklistPrior.slice(0, 2))).toBe(false);
    expect(hasRecentInteractiveSetup(factualChecklistPrior)).toBe(false);
    expect(hasRecentInteractiveSetup(SNIPPET_SETUP_EXCHANGES)).toBe(true);
    expect(hasRecentInteractiveSetup(NUMBERED_QA_SETUP_EXCHANGES)).toBe(true);

    const verboseHeadingPrior = [
      { role: "user", text: "For a setup note, give me a heading." },
      {
        role: "assistant",
        text:
          "Postgres / Token. Keep your setup note concise by recording environment files, command invocations, output formats, standard versions, exact options, and verification steps. When comparing results across multiple lines, note any subtle differences in defaults, response modes, string lengths, or limits. Avoid repeating boilerplate examples or generic answers inside each section; instead group configuration entries by purpose so teammates can read the full text quickly. You can also mention expected costs, speed expectations, and simple fallback rules in plain prose while keeping the exact syntax documented right beside the relevant commands and patterns.",
      },
    ];
    // True continuations remain vetoed.
    for (const followUp of EXPECTED_CONTINUATION_FOLLOWUPS) {
      expect(detectContinuationCues(followUp, verboseHeadingPrior).vetoAutoFresh).toBe(true);
    }

    // Standalone English topic shifts are no longer vetoed by verbose assistant prose or generic constructions.
    expect(detectContinuationCues("Return just the exact command to verify a SHA-256 checksum.", verboseHeadingPrior).vetoAutoFresh).toBe(false);
    expect(detectContinuationCues("How do I remove the first line of a CSV file in bash?", verboseHeadingPrior).vetoAutoFresh).toBe(false);
    expect(detectContinuationCues("Write a SQL query selecting the first row per customer.", verboseHeadingPrior).vetoAutoFresh).toBe(false);
    expect(detectContinuationCues("How do I delete the last line in vim?", verboseHeadingPrior).vetoAutoFresh).toBe(false);
    expect(detectContinuationCues("Explain why TLS 1.3 is faster than earlier versions.", verboseHeadingPrior).vetoAutoFresh).toBe(false);
    expect(detectContinuationCues("Compare the differences between gzip and zstd output formats.", verboseHeadingPrior).vetoAutoFresh).toBe(false);
    expect(detectContinuationCues("How does the browser handle HTTP/2 streams?", verboseHeadingPrior).vetoAutoFresh).toBe(false);
    expect(detectContinuationCues("Remove the trailing newline from a text file using sed.", verboseHeadingPrior).vetoAutoFresh).toBe(false);

    // Elliptical follow-up checks distinguish bare/deictic prompts from standalone explanations.
    expect(isEllipticalFollowUp("Explain why.")).toBe(true);
    expect(isEllipticalFollowUp("Explain why it failed.")).toBe(true);
    expect(isEllipticalFollowUp("Why did that happen?")).toBe(true);
    expect(isEllipticalFollowUp("Explain why HTTP/2 multiplexes streams.")).toBe(false);
    expect(isEllipticalFollowUp("Why did Python 3 change division?")).toBe(false);
  });

  it("handles pathological long inputs in linear time without catastrophic backtracking", () => {
    const cases: Array<[string, () => unknown]> = [
      ["estimateSpecDensity slashes", () => estimateSpecDensity("a/".repeat(25_000))],
      ["estimateSpecDensity brackets", () => estimateSpecDensity("[".repeat(50_000))],
      ["estimateSpecDensity Path(", () => estimateSpecDensity("Path(".repeat(10_000))],
      ["hasConcreteCodeExpression", () => hasConcreteCodeExpression(`\`${"[".repeat(50_000)}\``)],
      ["isAnalyticalDelivery", () => isAnalyticalDelivery(`show${" ".repeat(50_000)}x`)],
      ["estimateReasoningDemand 先", () => estimateReasoningDemand("先".repeat(50_000))],
      ["estimateReasoningDemand 发生", () => estimateReasoningDemand("发生".repeat(25_000))],
      ["checkLookup", () => checkLookup(`convert${" ".repeat(50_000)}x`)],
      ["hasCreationOrChangeIntent make a x", () => hasCreationOrChangeIntent("make a x ".repeat(10_000))],
      ["hasCreationOrChangeIntent make x", () => hasCreationOrChangeIntent("make x ".repeat(12_000))],
    ];
    let totalMs = 0;
    for (const [label, run] of cases) {
      const caseStart = performance.now();
      run();
      const caseElapsedMs = performance.now() - caseStart;
      totalMs += caseElapsedMs;
      expect(caseElapsedMs, `${label} took ${caseElapsedMs.toFixed(2)}ms`).toBeLessThan(100);
    }
    expect(totalMs, `total elapsed ${totalMs.toFixed(2)}ms`).toBeLessThan(400);
  });

  it("R2 P2-4: matches Chinese plain function signature declarations without word-boundary failure", () => {
    expect(estimateSpecDensity("实现 sumRows(xs)").hasSignatureOrTypes).toBe(true);
    expect(estimateSpecDensity("编写 parse(input)").hasSignatureOrTypes).toBe(true);
    expect(estimateSpecDensity("写出 merge(a, b)").hasSignatureOrTypes).toBe(true);
  });
});
