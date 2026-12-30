import type { BriefExchange } from "../core/index.ts";
import type {
  ExecutionKind,
  HarnessCatalogModel,
  IntentClarity,
  LifecyclePhase,
  TaskDifficulty,
  VerificationTier,
} from "../shared/contracts.ts";
import { DEFAULT_HARNESS_POLICY } from "../shared/default-policy.ts";
import { findPolicyProfile, inferTierFromName, modelVendor } from "../shared/policy-eval.ts";
import type { CompareProviderDescriptor } from "./providers.ts";

export interface CompareJudgeJson {
  intentClarity: IntentClarity;
  clarityP: number;
  topicShiftP: number;
  planConfirmedP: number;
  needsIsolatedExecP: number;
  taskDifficulty: TaskDifficulty;
  taskDifficultyP: number;
  executionKind: ExecutionKind;
  executionKindP: number;
  verificationTier: VerificationTier;
  verificationTierP: number;
  clarifyAction?: "continue_clarifying" | "confirm_and_execute" | "exit_to_direct";
  clarifyContinueP?: number;
  clarifyExitP?: number;
}

export interface CompareDeterministicJudgeInput {
  message: string;
  phase: LifecyclePhase;
  recentExchanges: readonly BriefExchange[];
  clarifyingRounds?: number;
  turnsSinceFreshOrCompact?: number;
}

const VALID_CLARITIES = new Set<IntentClarity>([
  "clear_small",
  "clear_actionable",
  "ambiguous_needs_plan",
]);

const VALID_PHASES = new Set<LifecyclePhase>([
  "direct",
  "clarifying",
  "executing_isolated",
  "verifying",
  "awaiting_fix",
  "awaiting_acceptance",
]);

const FOLLOW_UP_RE =
  /^(?:continue|more details?|elaborate|why|what about|follow[- ]?up|for example|go on|and then|expand on|could you explain|继续|展开|详细(?:说|讲|一点)?|再举个?例(?:子)?|为什么|那(?:个|么|如果)?|上面|刚才|进一步|接着|补充)/i;

const EXPLICIT_TOPIC_SHIFT_RE =
  /(?:new topic|unrelated question|change the subject|switching gears|different topic|off[- ]topic|(?:(?:switch|move\s+on|pivot)\s+to|(?:ask|talk)\s+about)\s+something\s+else|换个话题|换一个话题|换个[^。！？\n]{0,8}(?:话题|主题|问题|任务)|另外问个无关|无关的(?:新)?(?:任务|话题|问题)|不说这个了|聊点别的)/i;

const NO_EDIT_CUE_RE =
  /(?:don'?t|do not|never|avoid|without)\s+(?:edit|modify|change|touch|write|update)\s+(?:any\s+)?(?:code|files?)|just\s+(?:explain|outline|propose|give\s+(?:me\s+)?steps)|plan\s+only|(?:不要|别|不用|无需|暂不|先不要)(?:直接)?(?:改|修改|动|编辑|写)(?:任何)?(?:代码|文件)|只(?:给|要|需|列)(?:出)?(?:最小)?(?:排查)?(?:步骤|方案|建议|解释|思路)/i;

const PLAN_CONFIRM_RE =
  /^(?:(?:ok(?:ay)?|yes|yep|sure|sounds good|looks good|lgtm|approved|confirmed|agreed)[,.!\s]*)?(?:go ahead|proceed|start implementing|execute(?: the plan)?|implement it|do it|apply (?:it|the fix)|ship it)\b|^(?:(?:好的?|可以|行|同意|确认|没问题)[，,。！!\s]*)*(?:按(?:这个|该)?方案)?(?:开始(?:实施|执行|改|修改|修复|实现)|直接(?:实施|执行|修复|改)|动手(?:吧|改)?|执行吧|修复吧|开干)/i;

const BUILD_OR_FIX_RE =
  /\b(?:build|create|implement|scaffold|refactor|migrate|fix|debug|patch|troubleshoot|redesign|rewrite)\b|排查并修|修复|修一下|重构|搭建|开发|实现|构建|改造|迁移|写一个[^。！\n]{0,24}(?:应用|系统|服务|接口|工具|模块)/i;

const SPECIFIC_TARGET_RE =
  /(?:[a-z0-9_.-]+\/)+[a-z0-9_.-]+\.[a-z0-9]{1,8}|[a-z0-9_-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|sql|json|yaml|yml|css|html)\b|```|(?:line|行)\s*\d+|stack\s*trace|traceback|error:\s+\S|rename\s+\S+\s+to\s+\S+|把\s*\S+\s*改成\s*\S+/i;

const AMBIGUOUS_BROAD_RE =
  /偶尔|间歇|随机|(?<!\d)500(?!\d)|\b(?:auth|billing|full\s+web\s+app|from\s+scratch|architecture|intermittent|sometimes)\b|重构|整个|系统/i;

const AUDIT_OR_EXPLAIN_RE =
  /\b(?:audit|review|analyze|analyse|architecture|investigate|explain|compare|diagnose)\b|排查|分析|审计|评估|方案|步骤|原因|对比|诊断|解释/i;

const DEEP_REASONING_CUE_RE =
  /\b(?:race\s+condition|deadlock|memory\s+leak|security\s+audit|architecture|root[- ]cause|distributed|concurrency)\b|竞态|死锁|内存泄漏|安全审计|架构|根因|分布式|并发|偶发|偶尔|(?<!\d)500(?!\d)/i;

const TRIVIAL_CUE_RE =
  /^(?:hi|hello|hey|yo|thanks|thank you|ok(?:ay)?|ping|test|你好|您好|嗨|谢谢|感谢|收到|好的|测试)\b|^\s*what\s+is\b|^\s*(?:请问|什么是|介绍一下|哪一年|谁发明|首都|换算|翻译)/i;

const ASCII_STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "have", "what", "when",
  "where", "which", "would", "could", "should", "about", "into", "your", "please",
  "just", "help", "need", "want", "make", "give", "tell", "how", "can", "are",
  "was", "were", "will", "not", "but", "our", "you", "they", "them", "been",
]);

const CJK_FILLER_BIGRAMS = new Set([
  "一下", "一个", "怎么", "什么", "可以", "请问", "帮我", "给我", "我们", "这个",
  "那个", "一句", "问题", "能否", "是否", "这里", "那里", "现在", "先不", "不要",
  "谢谢", "你好", "您好", "如果", "因为", "所以", "就是", "还是",
]);

const CJK_CHAR_RE = /[\u4e00-\u9fff]/;

function tokenizeDomainTerms(text: string): Set<string> {
  const tokens = new Set<string>();
  const asciiMatches = text.toLowerCase().match(/[a-z][a-z0-9_-]{1,}/g) ?? [];
  for (const word of asciiMatches) {
    if (word.length >= 2 && !ASCII_STOP_WORDS.has(word)) {
      tokens.add(word);
    }
  }
  const cjkRuns = text.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  for (const run of cjkRuns) {
    for (let i = 0; i <= run.length - 2; i += 1) {
      const gram = run.slice(i, i + 2);
      if (!CJK_FILLER_BIGRAMS.has(gram)) {
        tokens.add(gram);
      }
    }
  }
  return tokens;
}

/** Parses the sanitized JSON state appended by SessionLifecycleJudgeClient. */
export function parseJudgeStateFromPrompt(prompt: string): CompareDeterministicJudgeInput | null {
  const start = prompt.indexOf("{");
  if (start < 0) return null;
  try {
    const parsed = JSON.parse(prompt.slice(start)) as Record<string, unknown>;
    const message = typeof parsed.currentMessage === "string" ? parsed.currentMessage : "";
    const rawPhase = typeof parsed.phase === "string" ? parsed.phase : "direct";
    const phase: LifecyclePhase = VALID_PHASES.has(rawPhase as LifecyclePhase)
      ? (rawPhase as LifecyclePhase)
      : "direct";
    const recentExchanges: BriefExchange[] = [];
    if (Array.isArray(parsed.recentExchanges)) {
      for (const item of parsed.recentExchanges) {
        if (!item || typeof item !== "object") continue;
        const entry = item as Record<string, unknown>;
        if (
          (entry.role === "user" || entry.role === "assistant") &&
          typeof entry.text === "string"
        ) {
          recentExchanges.push({ role: entry.role, text: entry.text });
        }
      }
    }
    const clarifyingRounds =
      typeof parsed.clarifyingRounds === "number" && Number.isFinite(parsed.clarifyingRounds)
        ? parsed.clarifyingRounds
        : undefined;
    const turnsSinceFreshOrCompact =
      typeof parsed.turnsSinceFreshOrCompact === "number" &&
      Number.isFinite(parsed.turnsSinceFreshOrCompact)
        ? parsed.turnsSinceFreshOrCompact
        : undefined;
    return {
      message,
      phase,
      recentExchanges,
      ...(clarifyingRounds !== undefined ? { clarifyingRounds } : {}),
      ...(turnsSinceFreshOrCompact !== undefined ? { turnsSinceFreshOrCompact } : {}),
    };
  } catch {
    return null;
  }
}

/** Strips optional Markdown fences and validates that model judge output is well-formed JSON. */
export function extractValidJudgeJsonText(rawText: string): string | null {
  const stripped = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const start = stripped.indexOf("{");
  const end = stripped.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(stripped.slice(start, end + 1)) as Record<string, unknown>;
    const clarity = parsed.intentClarity;
    if (typeof clarity !== "string" || !VALID_CLARITIES.has(clarity as IntentClarity)) {
      return null;
    }
    return JSON.stringify(parsed);
  } catch {
    return null;
  }
}

/** Estimates mid-thread topic shift probability with zero cloud dependencies. */
export function computeTopicShiftProbability(
  message: string,
  recentExchanges: readonly BriefExchange[],
): number {
  if (recentExchanges.length < 2) return 0;
  const trimmed = message.trim();
  if (!trimmed) return 0;
  if (EXPLICIT_TOPIC_SHIFT_RE.test(trimmed)) return 0.92;
  if (FOLLOW_UP_RE.test(trimmed)) return 0.05;

  const msgTokens = tokenizeDomainTerms(trimmed);
  const priorText = recentExchanges
    .slice(-4)
    .map((entry) => entry.text)
    .join(" ");
  const priorTokens = tokenizeDomainTerms(priorText);

  if (msgTokens.size >= 3 && priorTokens.size >= 4) {
    let overlap = 0;
    for (const token of msgTokens) {
      if (priorTokens.has(token)) overlap += 1;
    }
    const minLen = CJK_CHAR_RE.test(trimmed) ? 12 : 20;
    if (overlap === 0 && trimmed.length >= minLen) {
      return 0.86;
    }
    if (overlap / msgTokens.size < 0.04 && msgTokens.size >= 6 && priorTokens.size >= 10) {
      return 0.82;
    }
  }
  return 0.08;
}

function estimateTaskDifficulty(
  trimmed: string,
  hasBuildOrFix: boolean,
  hasAuditOrExplain: boolean,
): { difficulty: TaskDifficulty; confidence: number } {
  if (DEEP_REASONING_CUE_RE.test(trimmed)) {
    return { difficulty: "deep_reasoning", confidence: 0.84 };
  }
  if (hasBuildOrFix && (AMBIGUOUS_BROAD_RE.test(trimmed) || trimmed.length >= 60)) {
    return { difficulty: "complex", confidence: 0.8 };
  }
  if (hasBuildOrFix || hasAuditOrExplain) {
    return { difficulty: "standard", confidence: 0.78 };
  }
  if (TRIVIAL_CUE_RE.test(trimmed) || trimmed.length < 48) {
    return { difficulty: "trivial", confidence: 0.82 };
  }
  return { difficulty: "standard", confidence: 0.7 };
}

function classifyDirectPhase(
  trimmed: string,
  topicShiftP: number,
  noEdit: boolean,
): CompareJudgeJson {
  const hasBuildOrFix = BUILD_OR_FIX_RE.test(trimmed);
  const hasAuditOrExplain = AUDIT_OR_EXPLAIN_RE.test(trimmed);
  const { difficulty, confidence } = estimateTaskDifficulty(
    trimmed,
    hasBuildOrFix,
    hasAuditOrExplain,
  );

  if (!noEdit && hasBuildOrFix) {
    const isUnderspecified =
      !SPECIFIC_TARGET_RE.test(trimmed) || AMBIGUOUS_BROAD_RE.test(trimmed);
    if (isUnderspecified) {
      return {
        intentClarity: "ambiguous_needs_plan",
        clarityP: 0.86,
        topicShiftP,
        planConfirmedP: 0,
        needsIsolatedExecP: 0.25,
        taskDifficulty: difficulty,
        taskDifficultyP: confidence,
        executionKind: "workspace_build",
        executionKindP: 0.88,
        verificationTier: "checkpoint",
        verificationTierP: 0.75,
      };
    }
    const isDeep = difficulty === "deep_reasoning";
    return {
      intentClarity: "clear_actionable",
      clarityP: 0.84,
      topicShiftP,
      planConfirmedP: 0,
      needsIsolatedExecP: isDeep ? 0.85 : 0.35,
      taskDifficulty: difficulty,
      taskDifficultyP: confidence,
      executionKind: "workspace_build",
      executionKindP: 0.86,
      verificationTier: isDeep ? "full_signoff" : "checkpoint",
      verificationTierP: 0.78,
    };
  }

  if (difficulty === "trivial") {
    return {
      intentClarity: "clear_small",
      clarityP: 0.88,
      topicShiftP,
      planConfirmedP: 0,
      needsIsolatedExecP: 0.05,
      taskDifficulty: "trivial",
      taskDifficultyP: confidence,
      executionKind: noEdit ? "research_or_audit" : "interactive_or_coordination",
      executionKindP: 0.8,
      verificationTier: "none",
      verificationTierP: 0.9,
    };
  }

  return {
    intentClarity: "clear_actionable",
    clarityP: 0.82,
    topicShiftP,
    planConfirmedP: 0,
    needsIsolatedExecP: difficulty === "deep_reasoning" && hasAuditOrExplain ? 0.82 : 0.1,
    taskDifficulty: difficulty,
    taskDifficultyP: confidence,
    executionKind:
      noEdit || hasAuditOrExplain ? "research_or_audit" : "interactive_or_coordination",
    executionKindP: 0.8,
    verificationTier: "none",
    verificationTierP: 0.85,
  };
}

function classifyClarifyingPhase(
  trimmed: string,
  topicShiftP: number,
  noEdit: boolean,
): CompareJudgeJson {
  if (!noEdit && PLAN_CONFIRM_RE.test(trimmed)) {
    return {
      intentClarity: "clear_actionable",
      clarityP: 0.9,
      topicShiftP: 0.05,
      planConfirmedP: 0.9,
      needsIsolatedExecP: 0.85,
      taskDifficulty: DEEP_REASONING_CUE_RE.test(trimmed) ? "deep_reasoning" : "complex",
      taskDifficultyP: 0.78,
      executionKind: "workspace_build",
      executionKindP: 0.9,
      verificationTier: "checkpoint",
      verificationTierP: 0.8,
      clarifyAction: "confirm_and_execute",
      clarifyContinueP: 0.05,
      clarifyExitP: 0.05,
    };
  }

  if (noEdit) {
    return {
      intentClarity: "clear_actionable",
      clarityP: 0.88,
      topicShiftP: 0.05,
      planConfirmedP: 0.05,
      needsIsolatedExecP: 0.05,
      taskDifficulty: "standard",
      taskDifficultyP: 0.8,
      executionKind: "research_or_audit",
      executionKindP: 0.88,
      verificationTier: "none",
      verificationTierP: 0.88,
      clarifyAction: "exit_to_direct",
      clarifyContinueP: 0.05,
      clarifyExitP: 0.9,
    };
  }

  if (topicShiftP >= 0.82) {
    const direct = classifyDirectPhase(trimmed, topicShiftP, false);
    return {
      ...direct,
      topicShiftP,
      clarifyAction: "exit_to_direct",
      clarifyContinueP: 0.05,
      clarifyExitP: 0.85,
    };
  }

  return {
    intentClarity: "ambiguous_needs_plan",
    clarityP: 0.8,
    topicShiftP,
    planConfirmedP: 0.15,
    needsIsolatedExecP: 0.2,
    taskDifficulty: "standard",
    taskDifficultyP: 0.72,
    executionKind: "workspace_build",
    executionKindP: 0.82,
    verificationTier: "none",
    verificationTierP: 0.8,
    clarifyAction: "continue_clarifying",
    clarifyContinueP: 0.8,
    clarifyExitP: 0.1,
  };
}

/** Deterministic bilingual pre-turn classifier used when no remote/local decider returns a verdict. */
export function classifyCompareTurnDeterministically(
  input: CompareDeterministicJudgeInput,
): CompareJudgeJson {
  const trimmed = input.message.trim();
  const topicShiftP = computeTopicShiftProbability(trimmed, input.recentExchanges);
  const noEdit = NO_EDIT_CUE_RE.test(trimmed);
  if (input.phase === "clarifying") {
    return classifyClarifyingPhase(trimmed, topicShiftP, noEdit);
  }
  return classifyDirectPhase(trimmed, topicShiftP, noEdit);
}

function stripModelTag(id: string): string {
  const lastSlash = id.lastIndexOf("/");
  const colonIdx = id.indexOf(":", lastSlash + 1);
  return colonIdx > lastSlash + 1 ? id.slice(0, colonIdx) : id;
}

function resolveModelTier(id: string) {
  const untagged = stripModelTag(id);
  return (
    findPolicyProfile(DEFAULT_HARNESS_POLICY, id)?.tier ??
    findPolicyProfile(DEFAULT_HARNESS_POLICY, untagged)?.tier ??
    inferTierFromName(untagged)
  );
}

/** Picks the best lightweight model in the provider pool for short JSON pre-turn judging. */
export function pickFastJudgeModel(
  descriptor: CompareProviderDescriptor,
  requestedModel?: string,
): string {
  const fallback = requestedModel ?? descriptor.defaultModel;
  const preferredVendor = modelVendor(fallback);
  const fastModels = descriptor.models.filter((id) => resolveModelTier(id) === "fast");
  if (fastModels.length > 0) {
    const sameVendor = preferredVendor
      ? fastModels.find((id) => modelVendor(id) === preferredVendor)
      : undefined;
    return sameVendor ?? fastModels[0];
  }
  return fallback;
}

/** Builds normalized catalog model entries from a compare provider descriptor for dual-axis routing. */
export function buildCompareCatalogModels(
  descriptor: CompareProviderDescriptor,
  currentModel: string,
): HarnessCatalogModel[] {
  const ids = new Set<string>();
  for (const id of descriptor.models) {
    const trimmed = id.trim();
    if (trimmed) ids.add(trimmed);
  }
  const active = currentModel.trim();
  if (active) ids.add(active);

  return [...ids].map((id) => ({
    id,
    provider: modelVendor(id) ?? descriptor.id,
    tier: resolveModelTier(id),
    effortLevels: ["low", "medium", "high"],
  }));
}
