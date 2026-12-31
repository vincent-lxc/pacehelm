import {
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
  isExplicitTopicShift,
  isPackagingOrSharedRefactor,
  isRequirementClosure,
  isSingleFactLookup,
  priorTurnAwaitsUserPayload,
  stripCodeForLexicon,
  type BriefExchange,
} from "../core/index.ts";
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

export type CompareJudgeCertainty = "high" | "medium" | "low";

export interface CompareDeterministicResult {
  verdict: CompareJudgeJson;
  certainty: CompareJudgeCertainty;
  reasons: string[];
  vetoAutoFresh: boolean;
  specScore: number;
  analytical: boolean;
  userOverlap: number;
  hasPriorExchanges: boolean;
  hasConcreteActionSpec: boolean;
  isPureContinuationTweak: boolean;
  isPureAnalyticalQuestion: boolean;
  blockClarifySafe: boolean;
  hasCreationOrBug: boolean;
  isPackaging: boolean;
  noEdit: boolean;
  awaitsPayload: boolean;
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

const matchesAny = (patterns: readonly RegExp[], text: string): boolean =>
  patterns.some((re) => re.test(text));
const includesAny = (phrases: readonly string[], text: string): boolean =>
  phrases.some((phrase) => text.includes(phrase));
const startsWithAny = (prefixes: readonly string[], text: string): boolean =>
  prefixes.some((prefix) => text.startsWith(prefix));

function hasFencedCodeBlock(text: string): boolean {
  const first = text.indexOf("```");
  return first !== -1 && text.includes("```", first + 3);
}

const NO_EDIT_PATTERNS: readonly RegExp[] = [
  /(?:don'?t|do not|never|avoid|without)\s+(?:edit|modify|change|touch|write|update)\s+(?:any\s+)?(?:code|files?)/i,
  /\bjust\s+(?:explain|outline|propose)\b/i,
  /\bjust\s+give\s+(?:me\s+)?steps\b/i,
  /\bplan\s+only\b/i,
  /(?:不要|别|不用|无需|暂不|先不要)(?:直接)?(?:修改|编辑|[改动写])(?:任何)?(?:代码|文件)/,
  /只[给要需列]出?(?:最小)?(?:排查)?(?:步骤|方案|建议|解释|思路)/,
];

function hasNoEditCue(stripped: string): boolean {
  return matchesAny(NO_EDIT_PATTERNS, stripped);
}

const EN_PLAN_ACK_PREFIX_RE =
  /^(?:okay|ok|yes|yep|sure|sounds good|looks good|lgtm|approved|confirmed|agreed)[,.!\s]*/i;
const EN_PLAN_CONFIRM_ACTION_RE =
  /^(?:go ahead|proceed|start implementing|execute(?: the plan)?|implement it|do it|apply (?:it|the fix)|ship it)\b/i;

const ZH_PLAN_ACK_PREFIXES = ["好的", "好", "可以", "行", "同意", "确认", "没问题"] as const;
const ZH_PLAN_SEP_CHARS = new Set(["，", ",", "。", "！", "!", " ", "\t", "\r", "\n"]);
const ZH_PLAN_OPT_CLAUSES = ["按这个方案", "按该方案", "按方案"] as const;
const ZH_PLAN_CONFIRM_ACTIONS = [
  "开始实施",
  "开始执行",
  "开始修改",
  "开始修复",
  "开始实现",
  "开始改",
  "直接实施",
  "直接执行",
  "直接修复",
  "直接改",
  "动手吧",
  "动手改",
  "动手",
  "执行吧",
  "修复吧",
  "开干",
] as const;

function skipZhPlanAckPrefixes(trimmed: string): string {
  let idx = 0;
  while (idx < trimmed.length) {
    let matched = false;
    for (const prefix of ZH_PLAN_ACK_PREFIXES) {
      if (trimmed.startsWith(prefix, idx)) {
        idx += prefix.length;
        while (idx < trimmed.length && ZH_PLAN_SEP_CHARS.has(trimmed[idx]!)) {
          idx += 1;
        }
        matched = true;
        break;
      }
    }
    if (!matched) {
      break;
    }
  }
  return trimmed.slice(idx);
}

function isPlanConfirm(trimmed: string): boolean {
  const afterEnAck = trimmed.replace(EN_PLAN_ACK_PREFIX_RE, "");
  if (EN_PLAN_CONFIRM_ACTION_RE.test(afterEnAck)) {
    return true;
  }
  let zhRest = skipZhPlanAckPrefixes(trimmed);
  for (const clause of ZH_PLAN_OPT_CLAUSES) {
    if (zhRest.startsWith(clause)) {
      zhRest = zhRest.slice(clause.length);
      break;
    }
  }
  return startsWithAny(ZH_PLAN_CONFIRM_ACTIONS, zhRest);
}

const AMBIGUOUS_BROAD_EN_WORDS = new Set([
  "auth", "billing", "architecture", "dashboard", "dashboards", "platform", "platforms",
  "system", "systems", "portal", "portals", "workflow", "workflows", "module", "modules",
  "service", "services", "reusable", "helper", "helpers", "library", "libraries",
  "package", "packages", "utility", "utilities", "util", "utils", "cli",
  "report", "reports", "exporter", "exporters", "importer", "importers",
  "notification", "notifications", "alert", "alerts", "scheduler", "schedulers",
  "pipeline", "pipelines", "kit", "kits", "sdk", "plugin", "plugins",
  "extension", "extensions", "script", "scripts", "tool", "tools",
  "component", "components", "template", "templates", "wrapper", "wrappers",
  "automation", "webhook", "webhooks", "integration", "integrations",
  "endpoint", "endpoints", "api", "apis", "feature", "features",
  "page", "pages", "screen", "screens", "view", "views", "form", "forms",
  "migration", "migrations", "monitoring", "logging", "analytics", "telemetry",
  "permission", "permissions", "role", "roles", "onboarding", "checkout",
  "payment", "payments", "invoice", "invoicing", "digest", "digests",
  "bot", "bots", "agent", "agents", "connector", "connectors",
  "bridge", "bridges", "adapter", "adapters", "client", "clients",
  "runner", "runners", "worker", "workers", "handler", "handlers",
  "job", "jobs", "task", "tasks", "configurable",
]);

const AMBIGUOUS_BROAD_EN_QUALIFIERS = new Set(["shared", "common", "public", "automated", "reusable"]);
const AMBIGUOUS_BROAD_EN_CADENCES = new Set([
  "daily", "weekly", "monthly", "hourly", "nightly", "scheduled", "cron", "background", "batch",
]);
const AMBIGUOUS_BROAD_EN_JOB_NOUNS = new Set([
  "job", "jobs", "task", "tasks", "script", "scripts", "sync", "syncs",
  "report", "reports", "export", "exports", "digest", "digests",
  "check", "checks", "runner", "runners", "worker", "workers",
]);
const AMBIGUOUS_BROAD_MULTI_SCOPES = new Set([
  "user", "tenant", "region", "repo", "service", "project", "env", "team", "file", "script",
]);

const AMBIGUOUS_BROAD_EN_PHRASES = [
  "web app",
  "from scratch",
  "production ready",
  "production-ready",
  "end to end",
  "end-to-end",
] as const;

const AMBIGUOUS_BROAD_ZH_TERMS = [
  "重构", "整个", "系统", "公共模块", "通用模块", "共享", "公共版本", "通用版本", "共享版本",
  "完整应用", "架构", "工具库", "工具包", "工具函数", "公共库", "组件", "插件", "报表",
  "通知", "告警", "定时任务", "流水线", "可复用", "通用",
  "定时跑", "定时脚本", "定时同步", "定时导出", "定时巡检", "定时报表", "定时推送", "定时发",
  "自动化", "自动同步", "自动导出", "自动推送", "自动巡检", "自动报表", "自动告警", "自动发",
  "批量处理", "批量导入", "批量导出", "批量同步", "批量脚本", "批量工具",
  "命令行", "脚手架", "中间件", "适配器", "客户端", "服务端", "后端", "前端",
  "接口", "页面", "功能", "流程", "工作流", "看板", "大盘", "后台", "管理端",
  "门户", "周报", "日报", "月报", "导出", "导入", "同步", "监控", "日志", "审计",
  "权限", "角色", "审批", "支付", "计费", "账单", "订阅", "推送", "机器人",
  "可配置", "生产可用", "正式版", "完整版", "跨项目", "多项目", "多服务", "多环境", "多租户",
] as const;

function isAmbiguousBroadEnPair(w: string, next: string): boolean {
  if (AMBIGUOUS_BROAD_EN_QUALIFIERS.has(w)) {
    return w !== "reusable" || next === "version" || next === "versions";
  }
  if (AMBIGUOUS_BROAD_EN_CADENCES.has(w) && AMBIGUOUS_BROAD_EN_JOB_NOUNS.has(next)) {
    return true;
  }
  return w === "multi" && AMBIGUOUS_BROAD_MULTI_SCOPES.has(next);
}

function hasAmbiguousBroadEnTokenPair(lower: string): boolean {
  const words = lower.match(/\w+/g) ?? [];
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i]!;
    if (AMBIGUOUS_BROAD_EN_WORDS.has(w)) return true;
    const next = words[i + 1];
    if (next && isAmbiguousBroadEnPair(w, next)) return true;
  }
  return false;
}

function hasAmbiguousBroadTerm(stripped: string): boolean {
  if (includesAny(AMBIGUOUS_BROAD_ZH_TERMS, stripped)) {
    return true;
  }
  const lower = stripped.toLowerCase();
  for (const phrase of AMBIGUOUS_BROAD_EN_PHRASES) {
    if (lower.includes(phrase)) {
      return true;
    }
  }
  return hasAmbiguousBroadEnTokenPair(lower);
}

const DIRECT_META_EN_PATTERNS: readonly RegExp[] = [
  /\bi(?:'ll| will)\s+(?:paste|send|share|provide|give|post)\b/i,
  /\bi(?:'ll| will)\s+follow\s+up\s+with\b/i,
  /\bi(?:'m|\s+am)\s+going\s+to\s+(?:paste|send|share|provide|give|post)\b/i,
  /\bi(?:'m|\s+am)\s+going\s+to\s+follow\s+up\s+with\b/i,
  /\b(?:next|in\s+(?:my|the)\s+next)\s+(?:turn|message)\s+i(?:'ll| will)\b/i,
  /\bbefore\s+(?:we\s+start|doing\s+anything|answering|analyzing)\b/i,
  /\b(?:do\s+not|don'?t)\s+(?:analyze|explain|answer|start|solve)\s+yet\b/i,
  /\bhold\s+off\s+(?:until|for)\b/i,
  /\bwait\s+(?:for|until)\s+my\s+(?:next|message|paste|code|snippet|input|data|log|answers?)\b/i,
  /\bwait\s+(?:for|until)\s+i\s+(?:paste|send|share|provide|give)\b/i,
];

const DIRECT_META_ACK_WORDS = new Set(["ok", "okay", "ready", "understood", "yes", "ack"]);
const DIRECT_META_QUESTION_ADJS = new Set(["numbered", "short", "brief"]);
const ZH_FUTURE_ADVERBS = ["马上", "等下", "一会", "稍后", "下面", "接下来"] as const;
const ZH_FUTURE_VERBS = ["粘贴", "发来", "贴出", "提供", "发", "贴", "给"] as const;
const ZH_HOLD_PREFIXES = ["先别", "先不要", "先不用"] as const;
const ZH_HOLD_VERBS = ["分析", "解答", "回答", "展开", "写", "动手", "开始"] as const;
const ZH_ACK_WORDS = ["好的", "好", "okay", "ok", "收到", "明白", "ready", "懂了"] as const;
const ZH_WAIT_PHRASES = [
  "等我发", "等我贴", "等我粘贴", "等我发完", "等我贴完", "等我提供", "等我补充",
] as const;

function hasAskMeQuestionsCue(lower: string): boolean {
  const tokens = lower.match(/\w+/g) ?? [];
  for (let i = 0; i < tokens.length - 2; i += 1) {
    const verb = tokens[i];
    if ((verb !== "ask" && verb !== "give") || tokens[i + 1] !== "me") continue;
    let cursor = i + 2;
    if (tokens[cursor] === "exactly") cursor += 1;
    const maxStart = Math.min(cursor + 3, tokens.length - 1);
    for (let j = cursor; j <= maxStart; j += 1) {
      let qIdx = j;
      if (DIRECT_META_QUESTION_ADJS.has(tokens[qIdx] ?? "")) qIdx += 1;
      const tok = tokens[qIdx];
      if (tok === "question" || tok === "questions") {
        return true;
      }
    }
  }
  return false;
}

function isEnAckWordPair(tokens: readonly string[], idx: number): boolean {
  const tok = tokens[idx];
  if (!tok) return false;
  if (DIRECT_META_ACK_WORDS.has(tok)) return true;
  return tok === "got" && tokens[idx + 1] === "it";
}

const DIRECT_META_JUST_VERBS = new Set(["say", "reply", "respond", "acknowledge"]);
const DIRECT_META_CONFIRM_VERBS = new Set(["confirm", "acknowledge", "respond"]);

function matchesJustAck(tokens: readonly string[], i: number): boolean {
  const tok = tokens[i]!;
  if (tok !== "just" && tok !== "only") return false;
  if (!DIRECT_META_JUST_VERBS.has(tokens[i + 1]!)) return false;
  const targetIdx = tokens[i + 2] === "with" ? i + 3 : i + 2;
  return isEnAckWordPair(tokens, targetIdx);
}

function matchesConfirmAck(tokens: readonly string[], i: number): boolean {
  return (
    DIRECT_META_CONFIRM_VERBS.has(tokens[i]!) &&
    tokens[i + 1] === "with" &&
    isEnAckWordPair(tokens, i + 2)
  );
}

function matchesReplyAck(tokens: readonly string[], i: number): boolean {
  if (tokens[i] !== "reply") return false;
  let targetIdx = i + 1;
  if (tokens[targetIdx] === "with") targetIdx += 1;
  if (tokens[targetIdx] === "only") targetIdx += 1;
  return isEnAckWordPair(tokens, targetIdx) && tokens[targetIdx] !== "ack";
}

function hasEnAckInstruction(lower: string): boolean {
  const tokens = lower.match(/\w+/g) ?? [];
  for (let i = 0; i < tokens.length - 1; i += 1) {
    if (matchesJustAck(tokens, i) || matchesConfirmAck(tokens, i) || matchesReplyAck(tokens, i)) {
      return true;
    }
  }
  return false;
}

function hasZhFutureShareCue(trimmed: string): boolean {
  let idx = trimmed.indexOf("我");
  while (idx !== -1) {
    let cursor = idx + 1;
    for (const adv of ZH_FUTURE_ADVERBS) {
      if (trimmed.startsWith(adv, cursor)) {
        cursor += adv.length;
        break;
      }
    }
    const ch = trimmed[cursor];
    if (ch === "会" || ch === "来" || ch === "再") {
      cursor += 1;
    }
    if (ZH_FUTURE_VERBS.some((v) => trimmed.startsWith(v, cursor))) {
      return true;
    }
    idx = trimmed.indexOf("我", idx + 1);
  }
  return false;
}

function hasZhHoldCue(trimmed: string): boolean {
  for (const prefix of ZH_HOLD_PREFIXES) {
    let idx = trimmed.indexOf(prefix);
    while (idx !== -1) {
      const after = idx + prefix.length;
      if (ZH_HOLD_VERBS.some((v) => trimmed.startsWith(v, after))) {
        return true;
      }
      idx = trimmed.indexOf(prefix, after);
    }
  }
  return false;
}

const ZH_QUOTE_OPENERS = new Set(['"', "'", "“", "「"]);

function matchesZhAckAt(lower: string, start: number): boolean {
  let cursor = start;
  if (lower[cursor] === "我") cursor += 1;
  while (cursor < lower.length && /\s/.test(lower[cursor]!)) cursor += 1;
  if (cursor < lower.length && ZH_QUOTE_OPENERS.has(lower[cursor]!)) cursor += 1;
  return ZH_ACK_WORDS.some((w) => lower.startsWith(w, cursor));
}

function hasZhAckReplyCue(lower: string): boolean {
  const markers = ["只回复", "先回复", "只回", "先回"] as const;
  for (const marker of markers) {
    let idx = lower.indexOf(marker);
    while (idx !== -1) {
      const after = idx + marker.length;
      if (matchesZhAckAt(lower, after)) return true;
      idx = lower.indexOf(marker, after);
    }
  }
  return false;
}

function hasZhAskQuestionsCue(trimmed: string): boolean {
  let idx = trimmed.indexOf("问我");
  while (idx !== -1) {
    const window = trimmed.slice(idx + 2, idx + 15);
    if (window.includes("题")) {
      return true;
    }
    idx = trimmed.indexOf("问我", idx + 2);
  }
  return false;
}

function isDirectMetaInstruction(stripped: string): boolean {
  if (matchesAny(DIRECT_META_EN_PATTERNS, stripped)) {
    return true;
  }
  const lower = stripped.toLowerCase();
  return (
    hasAskMeQuestionsCue(lower) ||
    hasEnAckInstruction(lower) ||
    hasZhFutureShareCue(stripped) ||
    hasZhHoldCue(stripped) ||
    hasZhAckReplyCue(lower) ||
    hasZhAskQuestionsCue(stripped) ||
    includesAny(ZH_WAIT_PHRASES, stripped)
  );
}

const SHORT_DELTA_EN_WORDS = new Set([
  "only", "just", "also", "and", "plus", "now", "exclude", "include", "skip", "omit",
  "without", "reverse", "sort", "order", "group", "limit", "round", "same", "instead",
  "keep", "drop", "use", "change", "replace", "lock",
]);

const SHORT_DELTA_ZH_PREFIXES = [
  "只", "仅", "再", "还", "也", "加上", "加入", "附上", "排除", "过滤", "去掉", "忽略",
  "跳过", "改成", "换成", "不区分", "按", "倒序", "升序", "降序", "去重", "把", "保留",
] as const;

const LEADING_EN_WORD_RE = /^\s*([a-z]+)\b/i;

function isShortDeltaModifier(stripped: string): boolean {
  const enMatch = LEADING_EN_WORD_RE.exec(stripped);
  if (enMatch && SHORT_DELTA_EN_WORDS.has(enMatch[1]!.toLowerCase())) {
    return true;
  }
  return startsWithAny(SHORT_DELTA_ZH_PREFIXES, stripped.trimStart());
}

const CODE_LINE_PATTERNS: readonly RegExp[] = [
  /^(?:import|from|export|const|let|var|class|def|return)\b/,
  /^(?:async\s+)?function\b/,
  /^(?:if|for|while|catch)\s*\(/,
  /^try\s*\{/,
  /^(?:SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER|WITH)\b/,
  /^(?:print|fn|func|pub|val|mut)\b/,
  /^console\.\w+/,
  /^(?:\}|\);|\];|\/\/|#|@)/,
  /^\w+\s*(?:[+\-*/]?=)\s*/,
  /^\w+\[[^\]]+\]/,
  /^[\w.]+\([^)]*\)\s*[{:;]?/,
];

function isCodeLikeLine(line: string): boolean {
  if (/[{};]$/.test(line)) return true;
  return matchesAny(CODE_LINE_PATTERNS, line);
}

function hasRawCodePayload(trimmed: string, hasConcreteCode: boolean): boolean {
  if (hasConcreteCode && hasFencedCodeBlock(trimmed)) return true;
  if (!trimmed.includes("\n")) return false;
  const lines = trimmed
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return false;
  const codeLines = lines.filter(isCodeLikeLine).length;
  return codeLines >= 2 || codeLines >= Math.ceil(lines.length * 0.6);
}

const STANDALONE_NEW_TASK_EN_WORDS = new Set([
  "write", "give", "show", "list", "convert", "calculate", "compute", "sort", "format",
  "draft", "generate", "explain", "compare", "describe", "summarize", "define", "translate",
  "what", "how", "which", "why", "where", "when", "find", "extract", "parse", "create",
  "implement", "check", "verify",
]);

const STANDALONE_NEW_TASK_EN_PATTERNS: readonly RegExp[] = [
  /^\s*tell\s+me\b/i,
  /^\s*return\s+(?:just|only)\b/i,
  /^\s*(?:just|only)\s+(?:the\s+)?(?:sql|command|formula|code|regex)\b/i,
  /^\s*help\s+me\s+(?:write|draft|convert|format|calculate|create)\b/i,
];

const STANDALONE_NEW_TASK_ZH_PREFIXES = [
  "帮我写", "请帮我", "请问", "想问", "问一下", "帮我查", "帮我算", "帮我给", "帮我列",
  "帮我转", "帮我找", "帮我生成", "查一下", "算一下", "给我", "只给", "仅给", "只返回",
  "仅返回", "只输出", "仅输出", "一行", "给出", "列出", "把下面", "将下面", "计算",
  "转换", "生成", "总结", "对比", "解释", "如何", "怎么",
] as const;

const STANDALONE_NEW_TASK_ZH_PATTERNS: readonly RegExp[] = [
  /^写一?个/,
  /^请[写给列]/,
  /^用\s*[A-Za-z\u4e00-\u9fff]{2,12}\s*(?:怎么|如何|统计|匹配|提取|限制|转换|[写查算])/,
];

function isStandaloneNewTask(stripped: string): boolean {
  const enMatch = LEADING_EN_WORD_RE.exec(stripped);
  if (enMatch && STANDALONE_NEW_TASK_EN_WORDS.has(enMatch[1]!.toLowerCase())) {
    return true;
  }
  if (matchesAny(STANDALONE_NEW_TASK_EN_PATTERNS, stripped)) {
    return true;
  }
  const zhTrimmed = stripped.trimStart();
  if (startsWithAny(STANDALONE_NEW_TASK_ZH_PREFIXES, zhTrimmed)) {
    return true;
  }
  return matchesAny(STANDALONE_NEW_TASK_ZH_PATTERNS, zhTrimmed);
}

const AUDIT_OR_EXPLAIN_EN_RE =
  /\b(?:audit|review|analyze|analyse|architecture|investigate|explain|compare|diagnose)\b/i;
const AUDIT_OR_EXPLAIN_ZH = [
  "排查", "分析", "审计", "评估", "方案", "步骤", "原因", "对比", "诊断", "解释",
] as const;

function hasAuditOrExplainCue(stripped: string): boolean {
  return AUDIT_OR_EXPLAIN_EN_RE.test(stripped) || includesAny(AUDIT_OR_EXPLAIN_ZH, stripped);
}

const ASCII_STOP_WORDS = new Set([
  "a", "an", "the", "and", "or", "but", "if", "for", "with", "that", "this", "these", "those",
  "from", "have", "has", "had", "what", "when", "where", "which", "would", "could", "should",
  "about", "into", "your", "our", "my", "his", "her", "their", "its", "please", "just", "only",
  "help", "need", "want", "make", "give", "tell", "how", "can", "are", "is", "am", "be", "been",
  "was", "were", "will", "not", "no", "yes", "you", "they", "them", "we", "me", "it", "in", "on",
  "at", "to", "of", "by", "as", "up", "out", "do", "does", "did", "use", "using", "also", "then",
  "than", "any", "all", "some", "each", "both", "one", "two", "now", "here", "there", "very",
  "more", "most", "less", "still", "keep", "put", "get", "got", "let", "via", "per", "such",
  "output", "input", "result", "results", "value", "values", "format", "example", "return", "returns",
  "check", "code", "text", "data", "line", "lines", "item", "items", "used",
  "without", "within", "between", "before", "after", "under", "over", "through", "across",
  "around", "during", "since", "until", "while", "because", "although", "though", "whether",
  "however", "therefore", "rather", "already", "always", "never", "often", "usually", "even",
  "again", "once", "must", "might", "may", "shall", "like", "well", "other", "another",
  "different", "same", "new", "old", "first", "second", "third", "last", "next", "final",
  "short", "brief", "briefly", "simple", "single", "exact", "exactly", "plain", "clean",
  "clear", "quick", "good", "best", "better", "many", "much", "few", "several", "every",
  "either", "neither", "none", "way", "thing", "part", "case", "step", "given", "below",
  "above", "following", "based", "write", "writ", "show", "provide", "provid", "include",
  "includ", "exclude", "exclud", "work", "take", "tak", "set", "start", "end", "add",
  "remove", "remov", "create", "creat", "update", "updat", "change", "chang", "replace",
  "replac", "turn", "move", "mov", "send", "read", "open", "close", "clos", "pass", "try",
  "see", "look", "know", "mean", "say", "ask", "answer", "reply", "respond", "sentence",
  "word", "us", "giv", "mak", "hav",
]);

const CJK_FILLER_GRAMS = new Set([
  "一下", "一个", "怎么", "什么", "可以", "请问", "帮我", "给我", "我们", "这个",
  "那个", "一句", "问题", "能否", "是否", "这里", "那里", "现在", "先不", "不要",
  "谢谢", "你好", "您好", "如果", "因为", "所以", "就是", "还是", "几个", "以及",
  "怎么用", "是什么", "为什么", "可不可",
  "输出", "输入", "结果", "格式", "示例", "方法", "方式", "使用", "直接", "需要",
  "处理", "进行", "通过", "时候",
]);

const CJK_CHAR_RE = /[\u4e00-\u9fff]/;

const DIFFICULTY_RANK: Record<TaskDifficulty, number> = {
  trivial: 0,
  standard: 1,
  complex: 2,
  deep_reasoning: 3,
};

function stemToken(raw: string): string {
  const lower = raw.toLowerCase();
  if (lower.length <= 3) return lower;
  if (lower.endsWith("ies") && lower.length > 4) return `${lower.slice(0, -3)}y`;
  if (lower.endsWith("ing") && lower.length > 5) return lower.slice(0, -3);
  if (lower.endsWith("ers") && lower.length > 5) return lower.slice(0, -3);
  if (lower.endsWith("er") && lower.length > 4) return lower.slice(0, -2);
  if (lower.endsWith("ed") && lower.length > 4) return lower.slice(0, -2);
  if (lower.endsWith("es") && lower.length > 4) return lower.slice(0, -2);
  if (lower.endsWith("s") && lower.length > 3 && !lower.endsWith("ss")) return lower.slice(0, -1);
  return lower;
}

function addAsciiDomainTerms(text: string, tokens: Set<string>): void {
  const asciiMatches = text.toLowerCase().match(/[a-z][a-z0-9_-]+/g) ?? [];
  for (const word of asciiMatches) {
    if (ASCII_STOP_WORDS.has(word)) continue;
    const stemmed = stemToken(word);
    if (!ASCII_STOP_WORDS.has(stemmed)) tokens.add(stemmed);
  }
}

function addCjkRunGrams(run: string, gramLen: number, tokens: Set<string>): void {
  for (let i = 0; i <= run.length - gramLen; i += 1) {
    const gram = run.slice(i, i + gramLen);
    if (!CJK_FILLER_GRAMS.has(gram)) tokens.add(gram);
  }
}

function addCjkDomainTerms(text: string, tokens: Set<string>): void {
  const cjkRuns = text.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  for (const run of cjkRuns) {
    addCjkRunGrams(run, 2, tokens);
    addCjkRunGrams(run, 3, tokens);
  }
}

function tokenizeDomainTerms(text: string): Set<string> {
  const tokens = new Set<string>();
  addAsciiDomainTerms(text, tokens);
  addCjkDomainTerms(text, tokens);
  return tokens;
}

function parseBriefExchanges(raw: unknown): BriefExchange[] {
  if (!Array.isArray(raw)) return [];
  const out: BriefExchange[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    if ((entry.role === "user" || entry.role === "assistant") && typeof entry.text === "string") {
      out.push({ role: entry.role, text: entry.text });
    }
  }
  return out;
}

function readFiniteNumber(val: unknown): number | undefined {
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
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
    const recentExchanges = parseBriefExchanges(parsed.recentExchanges);
    const clarifyingRounds = readFiniteNumber(parsed.clarifyingRounds);
    const turnsSinceFreshOrCompact = readFiniteNumber(parsed.turnsSinceFreshOrCompact);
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

function stripOuterJsonFence(rawText: string): string {
  let s = rawText.trim();
  if (s.startsWith("```")) {
    let cursor = 3;
    if (s.slice(cursor, cursor + 4).toLowerCase() === "json") {
      cursor += 4;
    }
    s = s.slice(cursor).trimStart();
  }
  if (s.endsWith("```")) {
    s = s.slice(0, -3).trimEnd();
  }
  return s;
}

function isUnitProbability(val: unknown): val is number {
  return typeof val === "number" && Number.isFinite(val) && val >= 0 && val <= 1;
}

/** Strips optional Markdown fences and validates that model judge output is well-formed JSON. */
export function extractValidJudgeJsonText(rawText: string): string | null {
  const stripped = stripOuterJsonFence(rawText);
  const start = stripped.indexOf("{");
  const end = stripped.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(stripped.slice(start, end + 1)) as Record<string, unknown>;
    const clarity = parsed.intentClarity;
    if (typeof clarity !== "string" || !VALID_CLARITIES.has(clarity as IntentClarity)) {
      return null;
    }
    if (isUnitProbability(parsed.confidence)) {
      parsed.clarityP = parsed.confidence;
    } else if (parsed.clarityP === undefined && isUnitProbability(parsed.labelConfidence)) {
      parsed.clarityP = parsed.labelConfidence;
    }
    return JSON.stringify(parsed);
  } catch {
    return null;
  }
}

function weightedTokenOverlap(
  msgTokens: ReadonlySet<string>,
  userPriorTokens: ReadonlySet<string>,
  assistantPriorTokens: ReadonlySet<string>,
): number {
  if (msgTokens.size === 0) return 1;
  let score = 0;
  for (const tok of msgTokens) {
    if (userPriorTokens.has(tok)) {
      score += 1.0;
    } else if (assistantPriorTokens.has(tok)) {
      score += 0.3;
    }
  }
  return score / msgTokens.size;
}

const TECH_DOMAIN_CUE_EN_SET = new Set([
  "formula", "command", "regex", "cron", "sql", "css", "bash", "shell", "git", "docker",
  "python", "javascript", "typescript", "excel", "postgres", "postgresql", "mysql", "sqlite",
  "redis", "linux", "macos", "nginx", "awk", "sed", "jq", "curl", "grep", "find", "tar",
  "ssh", "http", "yaml", "json", "csv", "html", "xml", "toml", "dns", "tls", "tcp", "udp",
  "ssl", "jwt", "oauth", "chmod", "chown", "rsync", "openssl", "systemd", "systemctl",
  "kubernetes", "k8s", "kafka", "graphql", "rust", "java", "ruby", "php", "swift", "kotlin",
  "vim", "tmux", "pandas", "utc", "semver", "markdown", "unicode",
]);

const TECH_DOMAIN_CUE_ZH = ["公式", "命令", "正则", "语法"] as const;
const UTF8_CUE_RE = /\butf-8\b/i;

const GENERIC_TECH_CUE_TOKENS = new Set([
  "formula",
  "command",
  "find",
  "http",
  "公式",
  "命令",
  "正则",
  "语法",
]);

function hasPostgresPriorToken(
  userPriorTokens: ReadonlySet<string>,
  assistantPriorTokens: ReadonlySet<string>,
): boolean {
  return (
    userPriorTokens.has("postgre") ||
    userPriorTokens.has("postgres") ||
    userPriorTokens.has("postgresql") ||
    assistantPriorTokens.has("postgre") ||
    assistantPriorTokens.has("postgres") ||
    assistantPriorTokens.has("postgresql")
  );
}

function isNovelTechToken(
  rawTok: string,
  userPriorTokens: ReadonlySet<string>,
  assistantPriorTokens: ReadonlySet<string>,
): boolean {
  const isCjk = CJK_CHAR_RE.test(rawTok);
  const tok = isCjk ? rawTok : stemToken(rawTok);
  if (GENERIC_TECH_CUE_TOKENS.has(tok)) {
    return !userPriorTokens.has(tok);
  }
  const isPostgres = tok === "postgre" || tok === "postgres" || tok === "postgresql";
  if (isPostgres && hasPostgresPriorToken(userPriorTokens, assistantPriorTokens)) {
    return false;
  }
  return !userPriorTokens.has(tok) && !assistantPriorTokens.has(tok);
}

function hasNovelTechDomainCue(
  stripped: string,
  userPriorTokens: ReadonlySet<string>,
  assistantPriorTokens: ReadonlySet<string>,
): boolean {
  const words = stripped.toLowerCase().match(/\w+/g) ?? [];
  for (const word of words) {
    if (TECH_DOMAIN_CUE_EN_SET.has(word) && isNovelTechToken(word, userPriorTokens, assistantPriorTokens)) {
      return true;
    }
  }
  if (UTF8_CUE_RE.test(stripped) && isNovelTechToken("utf-8", userPriorTokens, assistantPriorTokens)) {
    return true;
  }
  for (const zhCue of TECH_DOMAIN_CUE_ZH) {
    if (stripped.includes(zhCue) && isNovelTechToken(zhCue, userPriorTokens, assistantPriorTokens)) {
      return true;
    }
  }
  return false;
}

function extractPriorTokenSets(recentExchanges: readonly BriefExchange[]): {
  recentSlice: readonly BriefExchange[];
  userPriorTokens: Set<string>;
  assistantPriorTokens: Set<string>;
} {
  const recentSlice = recentExchanges.slice(-6);
  const userPriorText = recentSlice
    .filter((entry) => entry.role === "user")
    .map((entry) => entry.text)
    .join(" ");
  const assistantPriorText = recentSlice
    .filter((entry) => entry.role === "assistant")
    .map((entry) => entry.text)
    .join(" ");
  return {
    recentSlice,
    userPriorTokens: tokenizeDomainTerms(userPriorText),
    assistantPriorTokens: tokenizeDomainTerms(assistantPriorText),
  };
}

function isCodeFollowUpTurn(params: {
  recentSlice: readonly BriefExchange[];
  hasErrorOrTrace: boolean;
  hasFencedCode: boolean;
  hasConcreteCode: boolean;
  rawCodePayload: boolean;
  userHits: number;
  assistantOnlyHits: number;
}): number | null {
  const priorHasCode = params.recentSlice.some(
    (entry) => hasConcreteCodeExpression(entry.text) || hasRawCodePayload(entry.text, false),
  );
  const matchesCodeFollowUp =
    params.hasErrorOrTrace ||
    params.rawCodePayload ||
    (params.hasFencedCode && priorHasCode) ||
    (params.hasConcreteCode &&
      priorHasCode &&
      (params.userHits >= 1 || params.assistantOnlyHits >= 2));
  if (!matchesCodeFollowUp) return null;
  return params.userHits >= 1 || params.assistantOnlyHits >= 1 || priorHasCode ? 0.12 : 0.18;
}

function isLowOverlapCandidate(params: {
  trimmed: string;
  hasMultiTurnContext: boolean;
  userHits: number;
  userOverlap: number;
  combinedOverlap: number;
  hasMultiHitOverlap: boolean;
}): boolean {
  if (params.hasMultiHitOverlap) return false;
  const minLen = CJK_CHAR_RE.test(params.trimmed) ? 10 : 18;
  if (params.trimmed.length < minLen) return false;
  if (params.userHits === 0 && params.combinedOverlap < 0.25) return true;
  if (params.userHits !== 1) return false;
  if (params.hasMultiTurnContext) {
    return params.userOverlap <= 0.16 && params.combinedOverlap < 0.2;
  }
  return params.userOverlap < 0.12 && params.combinedOverlap < 0.18;
}

function hasSelfContainedShiftSignal(params: {
  trimmed: string;
  stripped: string;
  hasMultiTurnContext: boolean;
  hasAnaphora: boolean;
  msgTokenCount: number;
  minTokens: number;
  hasErrorOrTrace: boolean;
  rawCodePayload: boolean;
  hasFencedCode: boolean;
  hasExplicitFormat: boolean;
  userPriorTokens: ReadonlySet<string>;
  assistantPriorTokens: ReadonlySet<string>;
}): boolean {
  if (params.hasAnaphora || params.msgTokenCount < params.minTokens) return false;
  const endsWithQ = /[?？]$/.test(params.trimmed);
  const containsCleanQ =
    params.hasMultiTurnContext &&
    /[?？]/.test(params.trimmed) &&
    !params.hasErrorOrTrace &&
    !params.rawCodePayload &&
    !params.hasFencedCode;
  if (endsWithQ || containsCleanQ || isAnalyticalDelivery(params.trimmed)) return true;
  if (params.hasExplicitFormat || isStandaloneNewTask(params.stripped)) return true;
  return (
    params.hasMultiTurnContext &&
    !hasCreationOrChangeIntent(params.trimmed) &&
    !params.hasErrorOrTrace &&
    !params.rawCodePayload &&
    !params.hasFencedCode &&
    params.trimmed.length <= 320 &&
    hasNovelTechDomainCue(params.stripped, params.userPriorTokens, params.assistantPriorTokens)
  );
}

/**
 * Estimates mid-thread topic shift probability using closed-class continuation vetoes,
 * user-weighted stemmed lexical overlap, and a 2-cue evidence gate.
 */
export function computeTopicShiftProbability(
  message: string,
  recentExchanges: readonly BriefExchange[],
  phase: LifecyclePhase = "direct",
): number {
  if (recentExchanges.length < 2) return 0;
  const trimmed = message.trim();
  if (!trimmed) return 0;

  if (isExplicitTopicShift(trimmed)) return 0.92;
  const cont = detectContinuationCues(trimmed, recentExchanges);
  if (
    cont.vetoAutoFresh ||
    (phase === "direct" && !cont.hasNewFrame && priorTurnAwaitsUserPayload(recentExchanges))
  ) {
    return 0.1;
  }

  const cueNewFrame = hasNewTopicFrame(trimmed);
  if (!cueNewFrame && isEllipticalFollowUp(trimmed)) {
    return 0.1;
  }
  const inInteractiveSetupThread = hasRecentInteractiveSetup(recentExchanges);
  if (phase === "direct" && !cueNewFrame && inInteractiveSetupThread && recentExchanges.length <= 4) {
    return 0.12;
  }

  const { recentSlice, userPriorTokens, assistantPriorTokens } = extractPriorTokenSets(recentExchanges);
  const msgTokens = tokenizeDomainTerms(trimmed);
  const hasPriorEnough = userPriorTokens.size >= 2 || assistantPriorTokens.size >= 4;
  if (!hasPriorEnough || (!cueNewFrame && msgTokens.size < 3)) return 0.12;

  let userHits = 0;
  let assistantOnlyHits = 0;
  for (const tok of msgTokens) {
    if (userPriorTokens.has(tok)) userHits += 1;
    else if (assistantPriorTokens.has(tok)) assistantOnlyHits += 1;
  }
  const userOverlap = userHits / msgTokens.size;
  const combinedOverlap = weightedTokenOverlap(msgTokens, userPriorTokens, assistantPriorTokens);
  const spec = estimateSpecDensity(trimmed);
  const stripped = stripCodeForLexicon(trimmed);
  const hasFencedCode = hasFencedCodeBlock(trimmed);
  const hasConcreteCode = hasConcreteCodeExpression(trimmed);
  const rawCodePayload = hasRawCodePayload(trimmed, hasConcreteCode);

  if (!cueNewFrame) {
    const codeScore = isCodeFollowUpTurn({
      recentSlice,
      hasErrorOrTrace: spec.hasErrorOrTrace,
      hasFencedCode,
      hasConcreteCode,
      rawCodePayload,
      userHits,
      assistantOnlyHits,
    });
    if (codeScore !== null) return codeScore;
  }

  const hasMultiTurnContext = recentExchanges.length >= 4 && !inInteractiveSetupThread;
  const hasMultiHitOverlap =
    !cueNewFrame &&
    (userHits >= 2 || (userHits >= 1 && assistantOnlyHits >= 3 && combinedOverlap >= 0.16));
  const cueLowOverlap = isLowOverlapCandidate({
    trimmed,
    hasMultiTurnContext,
    userHits,
    userOverlap,
    combinedOverlap,
    hasMultiHitOverlap,
  });
  if (!cueLowOverlap) return 0.08;

  const minTokens =
    hasMultiTurnContext && (cueNewFrame || spec.hasExplicitFormat || /[?？]/.test(trimmed)) ? 3 : 4;
  const hasSelfContained =
    cueNewFrame ||
    hasSelfContainedShiftSignal({
      trimmed,
      stripped,
      hasMultiTurnContext,
      hasAnaphora: cont.hasAnaphora,
      msgTokenCount: msgTokens.size,
      minTokens,
      hasErrorOrTrace: spec.hasErrorOrTrace,
      rawCodePayload,
      hasFencedCode,
      hasExplicitFormat: spec.hasExplicitFormat,
      userPriorTokens,
      assistantPriorTokens,
    });
  if (!hasSelfContained) {
    return hasMultiTurnContext ? 0.52 : 0.18;
  }
  if (cueNewFrame) return 0.88;
  if (hasMultiTurnContext) return 0.85;
  const minT2Len = CJK_CHAR_RE.test(trimmed) ? 18 : 38;
  return trimmed.length >= minT2Len ? 0.84 : 0.12;
}

function estimateDifficultyWithSignals(params: {
  trimmed: string;
  specScore: number;
  creation: boolean;
  hasAuditOrExplain: boolean;
  privRef: boolean;
  missingRepro: boolean;
  reasoningDeep: boolean;
  constraintLoad: number;
}): { difficulty: TaskDifficulty; confidence: number; certainty: CompareJudgeCertainty } {
  if (params.reasoningDeep) {
    return { difficulty: "deep_reasoning", confidence: 0.88, certainty: "high" };
  }
  const singleFact = isSingleFactLookup({
    text: params.trimmed,
    specDensityScore: params.specScore,
    constraintLoad: params.constraintLoad,
    creationIntent: params.creation,
    privateRef: params.privRef,
    reasoningDeep: params.reasoningDeep,
    missingRepro: params.missingRepro,
  });
  if (singleFact) {
    return { difficulty: "trivial", confidence: 0.88, certainty: "high" };
  }
  if (params.constraintLoad >= 3 || (params.creation && params.specScore >= 3)) {
    return { difficulty: "complex", confidence: 0.82, certainty: "high" };
  }
  if (params.creation || params.hasAuditOrExplain || params.specScore >= 2) {
    return { difficulty: "standard", confidence: 0.78, certainty: "medium" };
  }
  return { difficulty: "standard", confidence: 0.7, certainty: "low" };
}

function computeOverlapMeta(
  message: string,
  recentExchanges: readonly BriefExchange[],
): { userOverlap: number; hasPriorExchanges: boolean } {
  if (recentExchanges.length < 2) {
    return { userOverlap: 0, hasPriorExchanges: false };
  }
  const trimmed = message.trim();
  if (!trimmed) {
    return { userOverlap: 0, hasPriorExchanges: true };
  }
  const { userPriorTokens, assistantPriorTokens } = extractPriorTokenSets(recentExchanges);
  const msgTokens = tokenizeDomainTerms(trimmed);
  const hasPriorEnough = userPriorTokens.size >= 2 || assistantPriorTokens.size >= 4;
  if (!hasPriorEnough || msgTokens.size < 3) {
    return { userOverlap: 0, hasPriorExchanges: true };
  }
  return {
    userOverlap: weightedTokenOverlap(msgTokens, userPriorTokens, assistantPriorTokens),
    hasPriorExchanges: true,
  };
}

interface DeterministicMeta {
  vetoAutoFresh: boolean;
  specScore: number;
  analytical: boolean;
  userOverlap: number;
  hasPriorExchanges: boolean;
  hasConcreteActionSpec: boolean;
  isPureContinuationTweak: boolean;
  isPureAnalyticalQuestion: boolean;
  blockClarifySafe: boolean;
  hasCreationOrBug: boolean;
  isPackaging: boolean;
  noEdit: boolean;
  awaitsPayload: boolean;
}

function buildDeterministicResult(
  verdict: CompareJudgeJson,
  certainty: CompareJudgeCertainty,
  reasons: string[],
  meta: DeterministicMeta,
): CompareDeterministicResult {
  return { verdict, certainty, reasons, ...meta };
}

function computeDirectMeta(params: {
  trimmed: string;
  stripped: string;
  spec: ReturnType<typeof estimateSpecDensity>;
  creation: boolean;
  missingRepro: boolean;
  privRef: boolean;
  analytical: boolean;
  broadOnStripped: boolean;
  hasBroadDeliverable: boolean;
  isPackaging: boolean;
  isDirectMeta: boolean;
  isNumberedQaReply: boolean;
  hasConcreteCode: boolean;
  rawCodePayload: boolean;
  vetoAutoFresh: boolean;
  userOverlap: number;
  hasPriorExchanges: boolean;
  noEdit: boolean;
  awaitsPayload: boolean;
}): DeterministicMeta {
  const hasConcreteActionSpec =
    params.spec.hasSignatureOrTypes ||
    params.spec.hasErrorOrTrace ||
    params.spec.hasExplicitFormat ||
    params.spec.hasConcreteExampleOrTest ||
    params.hasConcreteCode;
  const blockClarifySafe =
    params.isDirectMeta ||
    params.isNumberedQaReply ||
    (params.rawCodePayload && !params.creation && !params.missingRepro && !params.isPackaging) ||
    (params.hasConcreteCode && !params.privRef && !params.missingRepro && !params.isPackaging) ||
    (params.spec.hasErrorOrTrace && !params.privRef && !params.missingRepro);
  const isPureContinuationTweak =
    params.vetoAutoFresh &&
    !params.creation &&
    !params.missingRepro &&
    !params.broadOnStripped &&
    !params.hasBroadDeliverable &&
    !params.isPackaging &&
    params.trimmed.length <= 72;
  return {
    vetoAutoFresh: params.vetoAutoFresh,
    specScore: params.spec.score,
    analytical: params.analytical,
    userOverlap: params.userOverlap,
    hasPriorExchanges: params.hasPriorExchanges,
    hasConcreteActionSpec,
    isPureContinuationTweak,
    isPureAnalyticalQuestion: params.analytical && !params.creation && !params.missingRepro,
    blockClarifySafe,
    hasCreationOrBug: params.creation || params.missingRepro,
    isPackaging: params.isPackaging,
    noEdit: params.noEdit,
    awaitsPayload: params.awaitsPayload,
  };
}

function isShortSingleExchangeFollowUpTurn(params: {
  trimmed: string;
  stripped: string;
  recentExchangesLength: number;
  explicitShift: boolean;
  needsClarify: boolean;
  creation: boolean;
  missingRepro: boolean;
  privRef: boolean;
  isPackaging: boolean;
  broadOnStripped: boolean;
  hasBroadDeliverable: boolean;
  reasoningDeep: boolean;
  hasAuditOrExplain: boolean;
  vetoAutoFresh: boolean;
  hasExplicitFormat: boolean;
}): boolean {
  if (
    params.recentExchangesLength !== 2 ||
    params.explicitShift ||
    params.needsClarify ||
    params.creation ||
    params.missingRepro ||
    params.privRef ||
    params.isPackaging ||
    params.broadOnStripped ||
    params.hasBroadDeliverable ||
    params.reasoningDeep ||
    params.hasAuditOrExplain ||
    params.trimmed.length > 100
  ) {
    return false;
  }
  return (
    params.vetoAutoFresh ||
    isEllipticalFollowUp(params.trimmed) ||
    params.hasExplicitFormat ||
    /[?？]/.test(params.trimmed) ||
    isShortDeltaModifier(params.stripped)
  );
}

function resolveDirectIsolatedExecP(isWorkspaceBuild: boolean, isDeepDirect: boolean): number {
  if (!isWorkspaceBuild) return 0.1;
  return isDeepDirect ? 0.85 : 0.35;
}

function resolveDirectExecutionKind(
  noEdit: boolean,
  analytical: boolean,
  hasAuditOrExplain: boolean,
  isWorkspaceBuild: boolean,
): ExecutionKind {
  if (noEdit || analytical || hasAuditOrExplain) return "research_or_audit";
  return isWorkspaceBuild ? "workspace_build" : "interactive_or_coordination";
}

function resolveDirectVerificationTier(
  isWorkspaceBuild: boolean,
  isDeepDirect: boolean,
): VerificationTier {
  if (!isWorkspaceBuild) return "none";
  return isDeepDirect ? "full_signoff" : "checkpoint";
}

function computeDirectCertainty(params: {
  trimmed: string;
  diffCertainty: CompareJudgeCertainty;
  isDeepDirect: boolean;
  specScore: number;
  explicitShift: boolean;
  creation: boolean;
  hasPriorExchanges: boolean;
  vetoAutoFresh: boolean;
  isClearStandaloneShift: boolean;
  isClearDirectNoJudge: boolean;
  hasConcreteActionSpec: boolean;
}): CompareJudgeCertainty {
  const promotedHigh =
    params.isDeepDirect ||
    params.specScore >= 3 ||
    (params.explicitShift && !params.creation) ||
    params.isClearStandaloneShift ||
    params.isClearDirectNoJudge ||
    (params.vetoAutoFresh && params.hasConcreteActionSpec);
  let certainty: CompareJudgeCertainty = promotedHigh ? "high" : params.diffCertainty;
  if (certainty !== "high") return certainty;
  const needsPriorDowngrade =
    params.hasPriorExchanges &&
    !params.vetoAutoFresh &&
    !params.explicitShift &&
    !params.isClearStandaloneShift &&
    !params.isClearDirectNoJudge;
  const needsLengthDowngrade =
    !params.isDeepDirect &&
    !params.isClearStandaloneShift &&
    !params.isClearDirectNoJudge &&
    (params.trimmed.length >= 90 || (params.creation && params.specScore < 2));
  if (needsPriorDowngrade || needsLengthDowngrade) {
    certainty = "medium";
  }
  return certainty;
}

function collectDirectReasons(params: {
  explicitShift: boolean;
  vetoAutoFresh: boolean;
  analytical: boolean;
  reasoningDeep: boolean;
  dimensionsHit: number;
  specScore: number;
  constraintLoad: number;
}): string[] {
  const reasons: string[] = [];
  if (params.explicitShift) reasons.push("explicit_shift");
  if (params.vetoAutoFresh) reasons.push("anaphora_veto");
  if (params.analytical) reasons.push("analytical_delivery");
  if (params.reasoningDeep) reasons.push(`deep_dims=${params.dimensionsHit}`);
  if (params.specScore > 0) reasons.push(`spec=${params.specScore}`);
  if (params.constraintLoad > 0) reasons.push(`constraints=${params.constraintLoad}`);
  return reasons;
}

interface DirectPhaseParams {
  trimmed: string;
  topicShiftP: number;
  noEdit: boolean;
  vetoAutoFresh: boolean;
  explicitShift: boolean;
  userOverlap: number;
  hasPriorExchanges: boolean;
  recentExchanges: readonly BriefExchange[];
  awaitsPayload: boolean;
}

interface TurnSignals {
  stripped: string;
  spec: ReturnType<typeof estimateSpecDensity>;
  creation: boolean;
  privRef: boolean;
  analytical: boolean;
  reasoning: ReturnType<typeof estimateReasoningDemand>;
  missingRepro: boolean;
  hasAuditOrExplain: boolean;
  broadOnStripped: boolean;
  hasBroadDeliverable: boolean;
  isPackaging: boolean;
  isDirectMeta: boolean;
  isNumberedQaReply: boolean;
  hasConcreteCode: boolean;
  rawCodePayload: boolean;
  meta: DeterministicMeta;
  diff: ReturnType<typeof estimateDifficultyWithSignals>;
}

function extractTurnSignals(params: {
  trimmed: string;
  recentExchanges: readonly BriefExchange[];
  noEdit: boolean;
  vetoAutoFresh: boolean;
  userOverlap: number;
  hasPriorExchanges: boolean;
  awaitsPayload: boolean;
  includeNumberedQa: boolean;
}): TurnSignals {
  const { trimmed, recentExchanges, noEdit, vetoAutoFresh, userOverlap, hasPriorExchanges, awaitsPayload } = params;
  const stripped = stripCodeForLexicon(trimmed);
  const spec = estimateSpecDensity(trimmed);
  const creation = hasCreationOrChangeIntent(trimmed);
  const privRef = hasPrivateContextRef(trimmed);
  const analytical = isAnalyticalDelivery(trimmed);
  const reasoning = estimateReasoningDemand(trimmed);
  const constraintLoad = estimateConstraintLoad(trimmed);
  const missingRepro = hasMissingReproBugCue(trimmed);
  const hasAuditOrExplain = hasAuditOrExplainCue(stripped);
  const broadOnStripped = hasAmbiguousBroadTerm(stripped);
  const hasBroadDeliverable = hasBroadDeliverableCue(trimmed);
  const isPackaging = isPackagingOrSharedRefactor(trimmed);
  const isDirectMeta =
    !creation && !missingRepro && !isPackaging && trimmed.length <= 220 && isDirectMetaInstruction(stripped);
  const isNumberedQaReply =
    params.includeNumberedQa &&
    !creation &&
    !missingRepro &&
    !isPackaging &&
    isRequirementClosure(trimmed, recentExchanges);
  const hasConcreteCode = hasConcreteCodeExpression(trimmed);
  const rawCodePayload = hasRawCodePayload(trimmed, hasConcreteCode);
  const meta = computeDirectMeta({
    trimmed,
    stripped,
    spec,
    creation,
    missingRepro,
    privRef,
    analytical,
    broadOnStripped,
    hasBroadDeliverable,
    isPackaging,
    isDirectMeta,
    isNumberedQaReply,
    hasConcreteCode,
    rawCodePayload,
    vetoAutoFresh,
    userOverlap,
    hasPriorExchanges,
    noEdit,
    awaitsPayload,
  });
  const diff = estimateDifficultyWithSignals({
    trimmed,
    specScore: spec.score,
    creation,
    hasAuditOrExplain,
    privRef,
    missingRepro,
    reasoningDeep: reasoning.isDeep,
    constraintLoad,
  });
  return {
    stripped,
    spec,
    creation,
    privRef,
    analytical,
    reasoning,
    missingRepro,
    hasAuditOrExplain,
    broadOnStripped,
    hasBroadDeliverable,
    isPackaging,
    isDirectMeta,
    isNumberedQaReply,
    hasConcreteCode,
    rawCodePayload,
    meta,
    diff,
  };
}

function shouldBlockClarifyForAnalytical(sig: TurnSignals): boolean {
  return (
    sig.reasoning.isDeep ||
    sig.meta.isPureAnalyticalQuestion ||
    (sig.analytical && sig.spec.score >= 1 && !sig.privRef && !sig.missingRepro)
  );
}

function shouldEnterDirectClarify(sig: TurnSignals, noEdit: boolean, hasPriorExchanges: boolean): boolean {
  if (noEdit || shouldBlockClarifyForAnalytical(sig) || sig.isDirectMeta || sig.isNumberedQaReply) {
    return false;
  }
  if (sig.meta.hasConcreteActionSpec || sig.spec.score > 2) return false;
  const hasScopeVerb =
    sig.creation || sig.missingRepro || sig.isPackaging || (hasPriorExchanges && sig.hasBroadDeliverable);
  const hasAmbiguousTarget =
    sig.privRef || sig.missingRepro || sig.broadOnStripped || sig.hasBroadDeliverable || sig.isPackaging;
  return hasScopeVerb && hasAmbiguousTarget;
}

function isClearStandaloneShiftTurn(
  sig: TurnSignals,
  trimmed: string,
  explicitShift: boolean,
  topicShiftP: number,
): boolean {
  if (topicShiftP < 0.84 || sig.missingRepro || sig.privRef || sig.isPackaging) return false;
  if (sig.spec.hasErrorOrTrace || sig.rawCodePayload) return false;
  if (hasFencedCodeBlock(trimmed) && !explicitShift && !hasNewTopicFrame(trimmed)) return false;
  return !(sig.creation && (sig.broadOnStripped || sig.hasBroadDeliverable) && sig.spec.score <= 2);
}

function isShortDeltaTurn(
  sig: TurnSignals,
  trimmed: string,
  hasPriorExchanges: boolean,
  vetoAutoFresh: boolean,
): boolean {
  if (!hasPriorExchanges || !vetoAutoFresh || trimmed.length > 50) return false;
  if (sig.creation || sig.missingRepro || sig.broadOnStripped || sig.hasBroadDeliverable) return false;
  if (sig.isPackaging || sig.analytical || sig.hasAuditOrExplain || sig.reasoning.isDeep) return false;
  return isShortDeltaModifier(sig.stripped);
}

function isClearDirectNoJudgeTurn(params: {
  sig: TurnSignals;
  isShortDelta: boolean;
  isShortSingleExchangeFollowUp: boolean;
  hasPriorExchanges: boolean;
  vetoAutoFresh: boolean;
  explicitShift: boolean;
  topicShiftP: number;
}): boolean {
  const { sig } = params;
  if (sig.isNumberedQaReply || sig.isDirectMeta || params.isShortDelta || params.isShortSingleExchangeFollowUp) {
    return true;
  }
  if (sig.rawCodePayload && !sig.creation && !sig.missingRepro && !sig.isPackaging) return true;
  const highSpec = sig.meta.hasConcreteActionSpec && sig.spec.score >= 3 && !sig.privRef && !sig.missingRepro && !sig.isPackaging;
  if (!highSpec) return false;
  return !params.hasPriorExchanges || params.vetoAutoFresh || params.explicitShift || params.topicShiftP <= 0.15 || params.topicShiftP >= 0.84;
}

function buildDirectClarifyResult(
  sig: TurnSignals,
  trimmed: string,
  topicShiftP: number,
  reasons: string[],
): CompareDeterministicResult {
  const clarifyKind = classifyClarifyKind(trimmed);
  const certainty: CompareJudgeCertainty =
    sig.privRef || sig.missingRepro || sig.isPackaging ? "high" : "medium";
  reasons.push(`clarify_${clarifyKind}`);
  return buildDeterministicResult(
    {
      intentClarity: "ambiguous_needs_plan",
      clarityP: 0.88,
      topicShiftP,
      planConfirmedP: 0,
      needsIsolatedExecP: 0.25,
      taskDifficulty: "standard",
      taskDifficultyP: 0.82,
      executionKind: "workspace_build",
      executionKindP: 0.88,
      verificationTier: "checkpoint",
      verificationTierP: 0.72,
    },
    certainty,
    reasons,
    sig.meta,
  );
}

function buildDirectTrivialResult(params: {
  sig: TurnSignals;
  topicShiftP: number;
  noEdit: boolean;
  hasPriorExchanges: boolean;
  vetoAutoFresh: boolean;
  explicitShift: boolean;
  isShortSingleExchangeFollowUp: boolean;
  reasons: string[];
}): CompareDeterministicResult {
  const { sig, topicShiftP, noEdit } = params;
  const trivialHigh =
    !params.hasPriorExchanges ||
    params.vetoAutoFresh ||
    params.explicitShift ||
    params.isShortSingleExchangeFollowUp ||
    topicShiftP >= 0.84 ||
    topicShiftP <= 0.15;
  return buildDeterministicResult(
    {
      intentClarity: "clear_small",
      clarityP: 0.88,
      topicShiftP,
      planConfirmedP: 0,
      needsIsolatedExecP: 0.05,
      taskDifficulty: "trivial",
      taskDifficultyP: sig.diff.confidence,
      executionKind: noEdit ? "research_or_audit" : "interactive_or_coordination",
      executionKindP: 0.82,
      verificationTier: "none",
      verificationTierP: 0.9,
    },
    trivialHigh ? "high" : "medium",
    params.reasons,
    sig.meta,
  );
}

function classifyDirectPhaseDetailed(params: DirectPhaseParams): CompareDeterministicResult {
  const { trimmed, topicShiftP, noEdit, vetoAutoFresh, explicitShift, userOverlap, hasPriorExchanges, recentExchanges, awaitsPayload } = params;
  const sig = extractTurnSignals({
    trimmed,
    recentExchanges,
    noEdit,
    vetoAutoFresh,
    userOverlap,
    hasPriorExchanges,
    awaitsPayload,
    includeNumberedQa: true,
  });
  const reasons = collectDirectReasons({
    explicitShift,
    vetoAutoFresh,
    analytical: sig.analytical,
    reasoningDeep: sig.reasoning.isDeep,
    dimensionsHit: sig.reasoning.dimensionsHit,
    specScore: sig.spec.score,
    constraintLoad: estimateConstraintLoad(trimmed),
  });
  if (shouldEnterDirectClarify(sig, noEdit, hasPriorExchanges)) {
    return buildDirectClarifyResult(sig, trimmed, topicShiftP, reasons);
  }
  const isShortSingleExchangeFollowUp = isShortSingleExchangeFollowUpTurn({
    trimmed,
    stripped: sig.stripped,
    recentExchangesLength: recentExchanges.length,
    explicitShift,
    needsClarify: false,
    creation: sig.creation,
    missingRepro: sig.missingRepro,
    privRef: sig.privRef,
    isPackaging: sig.isPackaging,
    broadOnStripped: sig.broadOnStripped,
    hasBroadDeliverable: sig.hasBroadDeliverable,
    reasoningDeep: sig.reasoning.isDeep,
    hasAuditOrExplain: sig.hasAuditOrExplain,
    vetoAutoFresh,
    hasExplicitFormat: sig.spec.hasExplicitFormat,
  });
  if (sig.diff.difficulty === "trivial") {
    return buildDirectTrivialResult({
      sig,
      topicShiftP,
      noEdit,
      hasPriorExchanges,
      vetoAutoFresh,
      explicitShift,
      isShortSingleExchangeFollowUp,
      reasons,
    });
  }
  const isWorkspaceBuild = !noEdit && sig.creation && !sig.analytical && !shouldBlockClarifyForAnalytical(sig);
  const isDeepDirect = sig.diff.difficulty === "deep_reasoning";
  const isClearStandaloneShift = isClearStandaloneShiftTurn(sig, trimmed, explicitShift, topicShiftP);
  const isShortDelta = isShortDeltaTurn(sig, trimmed, hasPriorExchanges, vetoAutoFresh);
  const isClearDirectNoJudge = isClearDirectNoJudgeTurn({
    sig,
    isShortDelta,
    isShortSingleExchangeFollowUp,
    hasPriorExchanges,
    vetoAutoFresh,
    explicitShift,
    topicShiftP,
  });
  const certainty = computeDirectCertainty({
    trimmed,
    diffCertainty: sig.diff.certainty,
    isDeepDirect,
    specScore: sig.spec.score,
    explicitShift,
    creation: sig.creation,
    hasPriorExchanges,
    vetoAutoFresh,
    isClearStandaloneShift,
    isClearDirectNoJudge,
    hasConcreteActionSpec: sig.meta.hasConcreteActionSpec,
  });
  return buildDeterministicResult(
    {
      intentClarity: "clear_actionable",
      clarityP: sig.spec.score >= 2 ? 0.9 : 0.82,
      topicShiftP,
      planConfirmedP: 0,
      needsIsolatedExecP: resolveDirectIsolatedExecP(isWorkspaceBuild, isDeepDirect),
      taskDifficulty: sig.diff.difficulty,
      taskDifficultyP: sig.diff.confidence,
      executionKind: resolveDirectExecutionKind(noEdit, sig.analytical, sig.hasAuditOrExplain, isWorkspaceBuild),
      executionKindP: 0.86,
      verificationTier: resolveDirectVerificationTier(isWorkspaceBuild, isDeepDirect),
      verificationTierP: 0.8,
    },
    certainty,
    reasons,
    sig.meta,
  );
}

function resolveClarifyExitReason(
  noEdit: boolean,
  closedBySpec: boolean,
  isInlineFormatDeliverable: boolean,
): string {
  if (noEdit) return "no_edit_exit";
  if (closedBySpec) return "spec_closure_exit";
  if (isInlineFormatDeliverable) return "inline_format_exit";
  return "question_exit";
}

interface ClarifyingPhaseParams {
  trimmed: string;
  recentExchanges: readonly BriefExchange[];
  topicShiftP: number;
  noEdit: boolean;
  vetoAutoFresh: boolean;
  explicitShift: boolean;
  userOverlap: number;
  hasPriorExchanges: boolean;
}

function isInlineFormatDeliverableTurn(sig: TurnSignals, closedBySpec: boolean): boolean {
  if (sig.hasBroadDeliverable || sig.isPackaging || sig.privRef) return false;
  return sig.spec.hasExplicitFormat || (closedBySpec && (sig.spec.hasSignatureOrTypes || sig.hasConcreteCode));
}

function buildClarifyingExitResult(params: {
  sig: TurnSignals;
  noEdit: boolean;
  explicitShift: boolean;
  topicShiftP: number;
  closedBySpec: boolean;
  isInlineFormatDeliverable: boolean;
}): CompareDeterministicResult {
  const { sig, noEdit, closedBySpec, isInlineFormatDeliverable } = params;
  return buildDeterministicResult(
    {
      intentClarity: "clear_actionable",
      clarityP: 0.9,
      topicShiftP: params.explicitShift ? params.topicShiftP : 0.05,
      planConfirmedP: closedBySpec && !noEdit ? 0.55 : 0.05,
      needsIsolatedExecP: 0.05,
      taskDifficulty: sig.diff.difficulty,
      taskDifficultyP: sig.diff.confidence,
      executionKind: noEdit || sig.analytical ? "research_or_audit" : "interactive_or_coordination",
      executionKindP: 0.88,
      verificationTier: "none",
      verificationTierP: 0.88,
      clarifyAction: "exit_to_direct",
      clarifyContinueP: 0.05,
      clarifyExitP: 0.92,
    },
    "high",
    [resolveClarifyExitReason(noEdit, closedBySpec, isInlineFormatDeliverable), `diff=${sig.diff.difficulty}`],
    sig.meta,
  );
}

function classifyClarifyingPhaseDetailed(
  params: ClarifyingPhaseParams,
): CompareDeterministicResult {
  const { trimmed, recentExchanges, topicShiftP, noEdit, vetoAutoFresh, explicitShift, userOverlap, hasPriorExchanges } = params;
  const sig = extractTurnSignals({
    trimmed,
    recentExchanges,
    noEdit,
    vetoAutoFresh,
    userOverlap,
    hasPriorExchanges,
    awaitsPayload: false,
    includeNumberedQa: false,
  });
  const closedBySpec = isRequirementClosure(trimmed, recentExchanges);
  const isInlineFormatDeliverable = isInlineFormatDeliverableTurn(sig, closedBySpec);

  if (!noEdit && !isInlineFormatDeliverable && isPlanConfirm(trimmed)) {
    return buildDeterministicResult(
      {
        intentClarity: "clear_actionable",
        clarityP: 0.92,
        topicShiftP: 0.05,
        planConfirmedP: 0.92,
        needsIsolatedExecP: 0.85,
        taskDifficulty: sig.reasoning.isDeep ? "deep_reasoning" : "complex",
        taskDifficultyP: 0.82,
        executionKind: "workspace_build",
        executionKindP: 0.9,
        verificationTier: "checkpoint",
        verificationTierP: 0.8,
        clarifyAction: "confirm_and_execute",
        clarifyContinueP: 0.05,
        clarifyExitP: 0.05,
      },
      "high",
      ["explicit_plan_confirm"],
      { ...sig.meta, vetoAutoFresh: true },
    );
  }

  const selfContainedQuestion = !sig.creation && (sig.analytical || /[?？]$/.test(trimmed)) && !sig.missingRepro;
  if (noEdit || closedBySpec || isInlineFormatDeliverable || selfContainedQuestion) {
    return buildClarifyingExitResult({
      sig,
      noEdit,
      explicitShift,
      topicShiftP,
      closedBySpec,
      isInlineFormatDeliverable,
    });
  }

  if (topicShiftP >= 0.82 && !vetoAutoFresh) {
    const direct = classifyDirectPhaseDetailed({
      trimmed,
      topicShiftP,
      noEdit: false,
      vetoAutoFresh: false,
      explicitShift,
      userOverlap,
      hasPriorExchanges,
      recentExchanges,
      awaitsPayload: false,
    });
    return {
      ...direct,
      verdict: {
        ...direct.verdict,
        topicShiftP,
        clarifyAction: "exit_to_direct",
        clarifyContinueP: 0.05,
        clarifyExitP: 0.88,
      },
      reasons: [...direct.reasons, "topic_shift_exit"],
    };
  }

  return buildDeterministicResult(
    {
      intentClarity: "ambiguous_needs_plan",
      clarityP: 0.8,
      topicShiftP,
      planConfirmedP: 0.12,
      needsIsolatedExecP: 0.2,
      taskDifficulty: sig.diff.difficulty,
      taskDifficultyP: sig.diff.confidence,
      executionKind: "workspace_build",
      executionKindP: 0.82,
      verificationTier: "none",
      verificationTierP: 0.8,
      clarifyAction: "continue_clarifying",
      clarifyContinueP: 0.82,
      clarifyExitP: 0.1,
    },
    "medium",
    ["continue_clarifying"],
    sig.meta,
  );
}

/** Deterministic bilingual pre-turn classifier returning both verdict and certainty for gated LLM fusion. */
export function classifyCompareTurnWithCertainty(
  input: CompareDeterministicJudgeInput,
): CompareDeterministicResult {
  const trimmed = input.message.trim();
  const explicitShift = isExplicitTopicShift(trimmed);
  const cont = detectContinuationCues(trimmed, input.recentExchanges);
  const topicShiftP = computeTopicShiftProbability(trimmed, input.recentExchanges, input.phase);
  const { userOverlap, hasPriorExchanges } = computeOverlapMeta(trimmed, input.recentExchanges);
  const awaitsPayloadInDirect =
    input.phase === "direct" &&
    !explicitShift &&
    !cont.hasNewFrame &&
    priorTurnAwaitsUserPayload(input.recentExchanges);
  const interactiveSetupContinuation =
    input.phase === "direct" &&
    !explicitShift &&
    !cont.hasNewFrame &&
    input.recentExchanges.length <= 4 &&
    hasRecentInteractiveSetup(input.recentExchanges);
  const effectiveVetoAutoFresh =
    hasPriorExchanges && (cont.vetoAutoFresh || awaitsPayloadInDirect || interactiveSetupContinuation);
  const noEdit = hasNoEditCue(stripCodeForLexicon(trimmed));
  if (input.phase === "clarifying") {
    return classifyClarifyingPhaseDetailed({
      trimmed,
      recentExchanges: input.recentExchanges,
      topicShiftP,
      noEdit,
      vetoAutoFresh: effectiveVetoAutoFresh,
      explicitShift,
      userOverlap,
      hasPriorExchanges,
    });
  }
  return classifyDirectPhaseDetailed({
    trimmed,
    topicShiftP,
    noEdit,
    vetoAutoFresh: effectiveVetoAutoFresh,
    explicitShift,
    userOverlap,
    hasPriorExchanges,
    recentExchanges: input.recentExchanges,
    awaitsPayload: awaitsPayloadInDirect,
  });
}

/** Deterministic bilingual pre-turn classifier used when no remote/local decider returns a verdict. */
export function classifyCompareTurnDeterministically(
  input: CompareDeterministicJudgeInput,
): CompareJudgeJson {
  return classifyCompareTurnWithCertainty(input).verdict;
}

function canLlmFlipToClarify(
  det: CompareDeterministicResult,
  out: CompareJudgeJson,
  llmP: number,
): boolean {
  if (
    det.blockClarifySafe ||
    det.hasConcreteActionSpec ||
    det.isPureAnalyticalQuestion ||
    det.isPureContinuationTweak ||
    det.noEdit ||
    det.awaitsPayload ||
    out.taskDifficulty === "deep_reasoning" ||
    out.intentClarity === "clear_small"
  ) {
    return false;
  }
  if (det.hasCreationOrBug || det.isPackaging) {
    return llmP >= 0.76 && det.specScore <= 2;
  }
  return llmP >= 0.82 && det.specScore <= 1;
}

function clampUnitProbability(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

function fuseTopicShift(
  det: CompareDeterministicResult,
  llm: Partial<CompareJudgeJson>,
  out: CompareJudgeJson,
): void {
  if (det.vetoAutoFresh) {
    out.topicShiftP = Math.min(out.topicShiftP, 0.15);
    return;
  }
  if (typeof llm.topicShiftP !== "number" || !Number.isFinite(llm.topicShiftP)) return;
  const llmShift = Math.min(1, Math.max(0, llm.topicShiftP));
  if (llmShift >= 0.85 && det.userOverlap < 0.25 && det.hasPriorExchanges) {
    out.topicShiftP = Math.max(out.topicShiftP, llmShift);
  } else if (llmShift <= 0.3 && !det.reasons.includes("explicit_shift")) {
    out.topicShiftP = Math.min(out.topicShiftP, llmShift);
  }
}

function fuseTaskDifficulty(llm: Partial<CompareJudgeJson>, out: CompareJudgeJson): void {
  if (!llm.taskDifficulty || !(llm.taskDifficulty in DIFFICULTY_RANK)) return;
  const llmRank = DIFFICULTY_RANK[llm.taskDifficulty];
  const detRank = DIFFICULTY_RANK[out.taskDifficulty];
  const diffP = clampUnitProbability(llm.taskDifficultyP, 0.78);
  if (llmRank > detRank && diffP >= 0.75) {
    out.taskDifficulty = llm.taskDifficulty;
    out.taskDifficultyP = Math.max(0.75, diffP);
  }
}

function fuseClarifyGate(
  det: CompareDeterministicResult,
  llm: Partial<CompareJudgeJson>,
  out: CompareJudgeJson,
  llmP: number,
): void {
  if (det.certainty === "high" || !llm.intentClarity || !VALID_CLARITIES.has(llm.intentClarity)) {
    return;
  }
  if (out.intentClarity === "ambiguous_needs_plan" && llm.intentClarity !== "ambiguous_needs_plan" && llmP >= 0.85) {
    out.intentClarity = llm.intentClarity;
    out.clarityP = llmP;
    return;
  }
  if (
    out.intentClarity !== "ambiguous_needs_plan" &&
    llm.intentClarity === "ambiguous_needs_plan" &&
    canLlmFlipToClarify(det, out, llmP)
  ) {
    out.intentClarity = "ambiguous_needs_plan";
    out.clarityP = Math.max(0.78, llmP);
    out.executionKind = "workspace_build";
  }
}

function fuseClarifyAction(
  llm: Partial<CompareJudgeJson>,
  out: CompareJudgeJson,
  llmP: number,
): void {
  if (
    out.clarifyAction !== "continue_clarifying" ||
    (llm.clarifyAction !== "exit_to_direct" && llm.clarifyAction !== "confirm_and_execute") ||
    llmP < 0.8
  ) {
    return;
  }
  out.clarifyAction = llm.clarifyAction;
  out.intentClarity = "clear_actionable";
  out.clarifyContinueP = 0.05;
  if (llm.clarifyAction === "exit_to_direct") {
    out.clarifyExitP = 0.88;
  } else {
    out.planConfirmedP = 0.88;
  }
}

/**
 * Safety-asymmetric fusion of deterministic signals and an optional lightweight LLM judge verdict.
 * Strong structural cues (continuation vetoes, high-certainty clarify gates, analytical deliveries)
 * cannot be silently undone by a weak fast-model judge; LLM calls can escalate difficulty upward.
 */
export function fuseCompareJudgeDecisions(
  det: CompareDeterministicResult,
  llmRawJsonText: string | null,
): { verdict: CompareJudgeJson; llmUsed: boolean } {
  if (!llmRawJsonText) {
    return { verdict: det.verdict, llmUsed: false };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(llmRawJsonText);
  } catch {
    return { verdict: det.verdict, llmUsed: false };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { verdict: det.verdict, llmUsed: false };
  }
  const llm = parsed as Partial<CompareJudgeJson>;

  const out: CompareJudgeJson = { ...det.verdict };
  const llmP = clampUnitProbability(llm.clarityP, 0.7);
  fuseTopicShift(det, llm, out);
  fuseTaskDifficulty(llm, out);
  fuseClarifyGate(det, llm, out, llmP);
  fuseClarifyAction(llm, out, llmP);
  return { verdict: out, llmUsed: true };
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

/**
 * Builds normalized catalog model entries from a compare provider descriptor for dual-axis routing.
 * Applies relative in-pool tiering when a vendor pool has fast + balanced entries with no flagship name cue.
 */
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

  const entries: HarnessCatalogModel[] = [...ids].map((id) => ({
    id,
    provider: modelVendor(id) ?? descriptor.id,
    tier: resolveModelTier(id),
    effortLevels: ["low", "medium", "high"],
  }));

  // Relative in-pool promotion: if a multi-model vendor pool has a fast tier but no named flagship,
  // treat the active requested model (when currently balanced) as that vendor's flagship anchor.
  const activeEntry = entries.find((e) => e.id === active);
  if (activeEntry?.tier === "balanced") {
    const peers = entries.filter((e) => e.provider === activeEntry.provider);
    const hasFlagship = peers.some((e) => e.tier === "flagship");
    const hasFast = peers.some((e) => e.tier === "fast");
    if (peers.length >= 2 && !hasFlagship && hasFast) {
      activeEntry.tier = "flagship";
    }
  }

  return entries;
}
