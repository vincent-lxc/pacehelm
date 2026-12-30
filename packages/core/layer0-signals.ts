import type {
  ExecutionKind,
  IntentClarity,
  LifecyclePhase,
  StructuredLayer0Match,
  StructuredLayer0RuleSet,
  TaskDifficulty,
  VerificationPolicy,
  VerificationTier,
} from "../shared/contracts.ts";

export interface BriefMessageRef {
  role: string;
  text: string;
}

const CODE_FENCE_RE = /```[\s\S]*?```/g;
const INLINE_CODE_RE = /`[^`\n]+`/g;
const DOUBLE_QUOTED_RE = /"(?:\\.|[^"\\]){1,160}"/g;
const SINGLE_QUOTED_RE = /'(?:\\.|[^'\\]){1,160}'/g;

/** Replaces fenced code, inline code, and short quoted literals so broad-term lexicons never match code identifiers. */
export function stripCodeForLexicon(text: string): string {
  return text
    .replace(CODE_FENCE_RE, " [CODE_BLOCK] ")
    .replace(INLINE_CODE_RE, " [CODE] ")
    .replace(DOUBLE_QUOTED_RE, " [STR] ")
    .replace(SINGLE_QUOTED_RE, " [STR] ");
}

const EXPLICIT_TOPIC_SHIFT_CUE_RE =
  /(?:new topic|unrelated question|change the subject|switching gears|different topic|off[- ]topic|never\s+mind|forget\s+(?:that|about\s+(?:that|this|it))|ignore\s+(?:that|the\s+previous|what\s+i\s+said)|(?:(?:switch|move\s+on|pivot)\s+to|(?:ask|talk)\s+about)\s+something\s+else|换个话题|换一个话题|换个[^。！？\n]{0,8}(?:话题|主题|问题|任务)|另外问个无关|无关的(?:新)?(?:任务|话题|问题)|不说这个了|聊点别的|先别管|不用管刚才|忘掉刚才|跳过上面)/i;

const EN_NEW_FRAME_RE =
  /^\s*(?:in|for|with|regarding|about|under|on|using)\s+(?!this\b|that\b|these\b|those\b|it\b|its\b|they\b|them\b|the\b|our\b|my\b|your\b|each\b|every\b|both\b|such\b)[A-Za-z][A-Za-z0-9_.+-]*(?:\s+(?:on|for|in)\s+[A-Za-z][A-Za-z0-9_.+-]*){0,2}(?:\s*,|\s+(?:how\s+do\s+i|what\s+(?:is|does|formula|command)\b))|^\s*(?!this\b|that\b|these\b|those\b|it\b|its\b|they\b|them\b|the\b|our\b|my\b|your\b|and\b|also\b|then\b|but\b|now\b|only\b|just\b|still\b|same\b|if\b|instead\b)[A-Za-z][A-Za-z0-9_.+-]*(?:\s+(?:on|in|for)\s+[A-Za-z][A-Za-z0-9_.+-]*|\s+[A-Za-z0-9_.+-]+){0,2}\s*(?::\s+\S|\.\s+(?:one\s+command|what\b|how\b|which\b|give\b|return\b|show\b|write\b|list\b))/i;

const ZH_NEW_FRAME_RE =
  /^\s*(?:关于|对于|针对)\s*(?!这|那|它|该|此|上面|刚才)[\u4e00-\u9fffA-Za-z0-9_]{2,14}|^\s*在\s*(?!此|这|那|它|上面|刚才)[\u4e00-\u9fffA-Za-z0-9_.+-]{2,14}\s*(?:里|中|下)|^\s*用\s*(?!这|那|它|同样|原来)[A-Za-z\u4e00-\u9fff0-9_.+-]{2,14}\s*(?:怎么|如何|写|查|算|统计|匹配|提取|限制|转换)|^\s*(?!这|那|它|该|此|上面|刚才|这里|那里|再|还|把|先|也|另|又|改|换|除|基|按|在此|在这|在那|如)[\u4e00-\u9fffA-Za-z0-9_]{2,10}\s*(?:里|中|下)(?:的|怎么|如何|用|要|可以|怎样|哪)/;

const NUMBERED_ITEM_RE = /(?:^|\n|\s{1,4})(?:\*\*)?(\d+)[.)、:：](?:\*\*)?\s+/g;

function countDistinctNumberedItems(text: string): number {
  if (!text) return 0;
  NUMBERED_ITEM_RE.lastIndex = 0;
  const nums = new Set<number>();
  let match: RegExpExecArray | null;
  while ((match = NUMBERED_ITEM_RE.exec(text)) !== null) {
    const n = Number(match[1]);
    if (Number.isInteger(n) && n >= 1 && n <= 20) {
      nums.add(n);
    }
  }
  return nums.size;
}

const PRIOR_USER_AWAITS_PAYLOAD_RE =
  /\b(?:i(?:'ll| will|'m\s+going\s+to|\s+am\s+going\s+to)\s+(?:paste|send|share|provide|give|post|follow\s+up\s+with)|next\s+(?:turn|message)\s+i(?:'ll| will)|in\s+(?:my|the)\s+next\s+(?:turn|message)|before\s+(?:we\s+start|doing\s+anything|answering|analyzing)|(?:do\s+not|don'?t)\s+(?:analyze|explain|answer|start|solve)\s+yet|hold\s+off\s+(?:until|for)|(?:ask\s+me\s+(?:exactly\s+)?(?:\w+\s+){0,3}(?:numbered\s+|short\s+|brief\s+)?(?:questions?|items?|checks?)|give\s+me\s+(?:exactly\s+)?(?:\w+\s+){0,3}(?:numbered\s+|short\s+|brief\s+)?questions?)|reply\s+(?:with\s+)?(?:only\s+)?["']?(?:ok(?:ay)?|ready|got\s+it|understood|yes)["']?|(?:confirm|acknowledge|respond)\s+with\s+["']?(?:ok(?:ay)?|ready|got\s+it|understood|yes|ack)["']?|wait\s+(?:for|until)\s+(?:my\s+(?:next|message|paste|code|snippet|input|data|log|answers?)|i\s+(?:paste|send|share|provide|give))|(?:just|only)\s+(?:say|reply|respond|acknowledge)(?:\s+with)?\s+["']?(?:ok(?:ay)?|ready|got\s+it|understood|yes|ack)["']?)\b|(?:(?:接下来|下面|下一轮|等下|稍后|马上|一会)?我(?:马上|等下|一会|稍后|下面|接下来)?(?:会|来|再)?(?:发|贴|粘贴|发来|贴出|提供|给)|发给你|贴给你|先(?:别|不要|不用)(?:分析|解答|回答|展开|写|动手|开始)|先?问我.{0,12}(?:问题|题|个)|(?:只|先)(?:回|回复)(?:我)?\s*[“"'「]?(?:好|好的|ok|okay|收到|明白|ready|懂了)[”"'」]?|等我(?:发|贴|粘贴|发完|贴完|提供|补充)|回复\s*(?:ok|好的|收到|准备好了))/i;

const ASSISTANT_AWAITS_REPLY_RE =
  /[?？]|\b(?:please\s+(?:reply|respond|choose|pick|select|confirm|share|provide|paste|send|let\s+me\s+know|tell\s+me)|let\s+me\s+know|which\s+(?:one|option|would\s+you)|reply\s+with|waiting\s+for\s+your)\b|请(?:回复|选择|提供|告诉|发|贴|确认)|你(?:想|希望|需要|偏好|选)/i;

/** Returns true when the immediately preceding exchange asked a question, listed numbered items, or primed the user to paste/send payload next. */
export function priorTurnAwaitsUserPayload(
  recentExchanges?: readonly BriefMessageRef[],
): boolean {
  if (!recentExchanges || recentExchanges.length === 0) return false;
  const lastAssistant =
    [...recentExchanges].reverse().find((m) => m.role === "assistant")?.text.trim() ?? "";
  if (lastAssistant) {
    if (/[?？]$/.test(lastAssistant)) return true;
    if (
      countDistinctNumberedItems(lastAssistant) >= 2 &&
      ASSISTANT_AWAITS_REPLY_RE.test(lastAssistant)
    ) {
      return true;
    }
  }
  const lastUser =
    [...recentExchanges].reverse().find((m) => m.role === "user")?.text.trim() ?? "";
  if (lastUser && PRIOR_USER_AWAITS_PAYLOAD_RE.test(stripCodeForLexicon(lastUser))) {
    return true;
  }
  return false;
}

/** Returns true when the recent window (up to 4 exchanges) contains an interactive setup exchange (paste-priming or numbered Q&A). */
export function hasRecentInteractiveSetup(
  recentExchanges?: readonly BriefMessageRef[],
): boolean {
  if (!recentExchanges || recentExchanges.length < 2) return false;
  const recent = recentExchanges.slice(-4);
  for (const entry of recent) {
    if (entry.role === "user" && PRIOR_USER_AWAITS_PAYLOAD_RE.test(stripCodeForLexicon(entry.text))) {
      return true;
    }
  }
  for (let i = 0; i < recent.length - 1; i += 1) {
    const cur = recent[i];
    const next = recent[i + 1];
    const userStartsNumbered = /^\s*(?:\*\*)?1[.)、:：]/.test(next.text);
    if (
      cur.role === "assistant" &&
      countDistinctNumberedItems(cur.text) >= 2 &&
      ASSISTANT_AWAITS_REPLY_RE.test(cur.text) &&
      next.role === "user" &&
      (countDistinctNumberedItems(next.text) >= 2 || userStartsNumbered)
    ) {
      return true;
    }
  }
  return false;
}

const EN_CONTINUATION_ANAPHORA_RE =
  /\b(?:this|that|these|those|it|its|they|them|such|former|latter|above|previous|prior|existing|(?:the|our|my|that|this)\s+(?:original|same)|same\s+one|instead|from\s+(?:before|earlier)|as\s+(?:before|above)|(?:mentioned|given|shown|listed|asked|answered|chosen)\s+earlier|previously\s+(?:mentioned|given|shown|listed|asked|answered|defined)|(?:my|our)\s+(?:answers?|choices?|inputs?|values?|examples?|setup|snippet|heading|output|result))\b/i;

const EN_STANDALONE_QUESTION_OPEN_RE =
  /^\s*(?:how\s+(?:do\s+i|to|can\s+i)|what\s+(?:command|flag|regex|formula|sql|option|tool|syntax|does\s+the)|which\s+(?:command|flag|regex|formula|sql|option)|write\s+a\b|give\s+(?:me\s+)?a\b|return\s+(?:just|only)\s+(?:the\s+)?(?:command|sql|formula|regex|code))/i;

const EN_POSITIONAL_REF_RE =
  /\b(?:(?:line|step|row|item|option|question|answer|part|clause)\s+\d+|the\s+(?:first|second|third|fourth|fifth|last|final|next)\s+(?:line|step|row|item|option|question|answer|part|clause|expression|statement|block|call|version|example|one))\b(?:\s+([a-z]+)(?:\s+([a-z]+))?)?/gi;

const EN_CATAPHORIC_DEICTIC_RE = /^(?:this|that|it|them|these|those|my|our)$/;

function hasPositionalPriorRef(
  stripped: string,
  recentExchanges?: readonly BriefMessageRef[],
): boolean {
  if (!recentExchanges || recentExchanges.length === 0) return false;
  if (EN_STANDALONE_QUESTION_OPEN_RE.test(stripped)) return false;
  EN_POSITIONAL_REF_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = EN_POSITIONAL_REF_RE.exec(stripped)) !== null) {
    const next1 = match[1]?.toLowerCase() ?? "";
    const next2 = match[2]?.toLowerCase() ?? "";
    if (next1 === "per") continue;
    if (next1 === "of" && !EN_CATAPHORIC_DEICTIC_RE.test(next2)) continue;
    if (
      (next1 === "in" || next1 === "from") &&
      (next2 === "a" || next2 === "an" || next2 === "each" || next2 === "every")
    ) {
      continue;
    }
    EN_POSITIONAL_REF_RE.lastIndex = 0;
    return true;
  }
  EN_POSITIONAL_REF_RE.lastIndex = 0;
  return false;
}

const EN_LEADING_CONTINUATION_RE =
  /^\s*(?:and|also|then|but|instead|still|plus|otherwise|only|include|exclude|skip|omit|without|reverse|sort\s+by|order\s+by|group\s+by|limit\s+to|round\s+to|same\s+(?:for|thing|but)|what\s+(?:about|if)|how\s+(?:about|if)|if\s+(?:i|we|you)\s+(?:also|only|want|need)|now\s+(?:use|change|replace|lock|keep|update|add|make|filter|sort|with|without|only|include|exclude|show|limit|return)|(?:change|replace|swap|update|modify|edit|keep|drop|remove|rewrite|adjust|tweak)\s+(?:line\s+\d+|lowercase|uppercase|input\s+order)|(?:using|with|based\s+on)\s+(?:my|our|the\s+same|those|these)|if\s+(?:line\s+\d+|we\s+(?:change|replace|swap|switch|remove|drop|omit|skip|keep)|it\s+(?:is|has|gets|returns|throws|fails))|suppose\s+(?:line\s+\d+|we\s+change|instead))\b/i;

const ZH_CONTINUATION_ANAPHORA_RE =
  /(?:这个|那个|这些|那些|它们|上面|刚才|前面|之前|原来|同样|还要|再把|改成|换成|把它|剔除后|保留|去掉|加上|基于此|在此基础上|怎么改|如何改|该(?:函数|接口|变量|字段|表格|结果|方案|列表|数组|命令|公式|代码|规则)|这(?:个|段|些|条|里|种|样)|那(?:个|段|些|条|里|种|样)|它)/;

const ZH_LEADING_CONTINUATION_RE =
  /^\s*(?:那|还|再|也|改成|换成|接着|继续|另外(?:把|给|帮|再|要|加)|如果(?:把|要求|改|换|需要|想|只要|只|要|不|是)|要是|第[一二三四五六七八九十\d]+[行步项个条]|把|只(?:留|保留|含|列|看|查)|仅(?:留|保留|含|列|看|查)|加上|加入|附上|附带|排除|过滤|去掉|忽略|跳过|不含|不包括|不区分大小写|忽略大小写|按(?:降序|升序|时间|大小|字母|倒序|正序)|倒序|升序|降序|去重|同时)/;

const EN_DEF_NP_RE = /\bthe\s+([a-z][a-z0-9_-]{2,})(?:\s+(?!the\b)([a-z][a-z0-9_-]{2,}))?\b/gi;
const EN_NON_ANAPHORIC_DEF_NOUNS = new Set([
  "best", "most", "same", "first", "last", "next", "only", "main", "whole", "entire",
  "user", "code", "file", "data", "time", "date", "week", "year", "day", "way", "end",
  "top", "bottom", "left", "right", "rest", "result", "output", "input", "value", "values",
  "default", "error", "page", "list", "table", "line", "name", "type", "size", "number",
  "original", "previous", "above", "following", "current", "new", "old", "other", "difference",
  "command", "format", "syntax", "step", "case", "part", "example", "version", "option", "mode",
  "answer", "question", "string", "text", "word", "sentence", "total", "count", "average", "sum",
  "length", "limit", "rate", "cost", "speed", "exact", "short", "brief", "simple", "single",
  "standard", "common", "plain", "full", "empty", "zero", "one", "two", "three", "second",
  "third", "fourth", "fifth", "final", "correct", "proper",
]);
const EN_DEF_NP_SECOND_SKIP = new Set([
  "of", "in", "on", "to", "for", "with", "from", "by", "at", "as", "is", "are", "was", "were",
  "be", "been", "has", "have", "had", "do", "does", "did", "can", "will", "would", "should",
  "could", "may", "might", "must", "that", "which", "who", "where", "when", "and", "or", "but",
  "not", "only", "just", "also", "then", "than", "into", "onto", "over", "under", "after",
  "before", "between", "without", "through", "using", "per", "via", "how", "what", "why",
  "return", "use", "us", "make", "mak", "take", "tak", "run", "work", "give", "giv", "show",
  "check", "need", "find", "keep", "set", "get", "add", "remove", "remov", "create", "creat",
  "update", "updat", "delete", "delet", "change", "chang", "replace", "replac", "start", "end",
  "call", "send", "read", "write", "writ", "allow", "prevent", "include", "includ", "exclude",
  "exclud", "require", "requir", "mean", "hold", "pass", "store", "stor", "handle", "handl",
  "support", "provide", "provid", "convert", "extract", "parse", "pars", "sort", "filter",
  "match", "print", "display", "open", "close", "clos", "stop", "fail", "throw", "raise", "rais",
  "emit", "wait", "block", "lock", "grow", "drop", "skip", "try", "look", "seem", "become",
  "becom", "begin", "leave", "leav", "contain", "depend", "differ", "compare", "compar",
  "explain", "describe", "describ", "still", "always", "never", "already", "even", "ever",
  "about", "while", "since", "until", "because", "although", "though", "whether", "instead",
  "rather", "here", "there", "once", "twice", "well", "both", "each", "every", "some", "any",
  "all", "many", "much", "few", "more", "most", "less", "least", "very", "too", "now", "often",
  "usually", "function", "method", "query", "script", "tool", "rule", "pattern", "group", "node",
  "state", "status", "field", "key", "item", "entry", "record", "object", "array", "element",
  "character", "section", "body", "content", "message", "response", "request", "process",
  "thread", "memory", "disk", "log", "port", "host", "path", "flag", "system", "server",
  "client", "browser", "behavior", "detail", "reason", "scope", "level", "point", "space",
  "kind", "form", "style", "index", "range", "pair", "unit", "issue", "problem", "fix", "test",
  "solution", "approach", "feature", "service", "app", "site", "network", "database",
  "environment", "config", "setting",
]);

function lightweightEnStem(word: string): string {
  const lower = word.toLowerCase();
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

const EN_ELLIPTICAL_FOLLOW_UP_RE =
  /^\s*(?:what\s+if|how\s+about|and\s+if|or\s+if|same\s+(?:for|with)|make\s+it|without\s+mutating|case[- ]insensitive|descending|ascending|reverse\s+order|(?:if|when)\s+(?:empty|null|none|missing|zero|negative|duplicate|tied)|(?:try|test|run)\s+(?:it\s+)?with|ignore\s+case|no\s+duplicates?|explain\s+why(?:\s+(?:this|that|it|they|those|these)\b|[.?]?\s*$)|why\s+did\s+(?:this|that|it|they|those|these|the\s+(?:above|previous|same|original|first|second|third|last))\b)/i;

const ZH_ELLIPTICAL_LEAD_RE =
  /^\s*(?:遇到|碰到|若是|假如|当|有(?:多个|重复|空|缺失|负|特殊|空格)|带(?:有)?|含(?:有)?|不(?:改|变|修改|区分|包含|算|计)|按(?:照)?|多个|多段|空(?:值|数组|列表|字符串)|换(?:成|作|用)|加(?:上|入|个)|去(?:掉|除|重)|排(?:序|列|除)|忽略|保留|限制|支持|兼容)/;

const ZH_ELLIPTICAL_TAIL_RE = /(?:怎么办|怎么(?:改|换|取|拿|算|处理|写|办))[?？\s]*$/;

/** Detects short bilingual elliptical follow-up turns that omit explicit pronouns but continue the prior exchange. */
export function isEllipticalFollowUp(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || isExplicitTopicShift(trimmed) || hasNewTopicFrame(trimmed)) {
    return false;
  }
  const stripped = stripCodeForLexicon(trimmed);
  if (trimmed.length <= 40 && /呢[?？!！。\s]*$/.test(stripped)) {
    return true;
  }
  if (
    trimmed.length <= 28 &&
    (ZH_ELLIPTICAL_LEAD_RE.test(stripped) || ZH_ELLIPTICAL_TAIL_RE.test(stripped))
  ) {
    return true;
  }
  if (trimmed.length <= 48 && EN_ELLIPTICAL_FOLLOW_UP_RE.test(stripped)) {
    return true;
  }
  return false;
}

const EN_ERROR_LABEL_LEAD_RE =
  /^\s*(?:[A-Za-z0-9_.-]+\s+){0,2}(?:[A-Za-z]*Error|Exception|Traceback|FATAL|PANIC)\s*[:：]/i;

/** Detects explicit new-domain framing at the start of a user turn. */
export function hasNewTopicFrame(text: string): boolean {
  const stripped = stripCodeForLexicon(text);
  if (
    ZH_LEADING_CONTINUATION_RE.test(stripped) ||
    EN_LEADING_CONTINUATION_RE.test(stripped) ||
    EN_ERROR_LABEL_LEAD_RE.test(stripped)
  ) {
    return false;
  }
  return EN_NEW_FRAME_RE.test(stripped) || ZH_NEW_FRAME_RE.test(stripped);
}

/** Returns true when a message explicitly requests switching away from the prior topic. */
export function isExplicitTopicShift(text: string): boolean {
  return EXPLICIT_TOPIC_SHIFT_CUE_RE.test(stripCodeForLexicon(text));
}

function isInDefSkipSet(word: string, set: ReadonlySet<string>): boolean {
  if (set.has(word)) return true;
  if (set.has(lightweightEnStem(word))) return true;
  if (word.endsWith("s") && word.length > 3 && set.has(word.slice(0, -1))) return true;
  return false;
}

function hasDefinitePriorNoun(stripped: string, recentExchanges?: readonly BriefMessageRef[]): boolean {
  if (!recentExchanges || recentExchanges.length === 0) return false;
  const recent = recentExchanges.slice(-4);
  const priorText = recent.map((m) => m.text.toLowerCase()).join(" ");
  if (!priorText) return false;
  const priorStems = new Set(
    (priorText.match(/[a-z][a-z0-9_-]{2,}/g) ?? []).map(lightweightEnStem),
  );
  const priorUserText = recent
    .filter((m) => m.role === "user")
    .map((m) => m.text.toLowerCase())
    .join(" ");
  const priorUserStems = new Set(
    (priorUserText.match(/[a-z][a-z0-9_-]{2,}/g) ?? []).map(lightweightEnStem),
  );
  EN_DEF_NP_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = EN_DEF_NP_RE.exec(stripped)) !== null) {
    const rawNoun1 = match[1] ?? "";
    const noun1 = rawNoun1.toLowerCase();
    const afterFull = stripped.slice(match.index + match[0].length);
    const afterNoun1 = rawNoun1
      ? stripped.slice(match.index + match[0].indexOf(rawNoun1, 3) + rawNoun1.length)
      : "";
    const cataphoric1 = /^\s+of\s+([a-z]+)/i.exec(afterNoun1);
    const isCataphoric1 =
      cataphoric1 !== null && !EN_CATAPHORIC_DEICTIC_RE.test(cataphoric1[1].toLowerCase());
    if (noun1) {
      if (noun1 === "original" || noun1 === "previous" || noun1 === "above" || noun1 === "same") {
        EN_DEF_NP_RE.lastIndex = 0;
        return true;
      }
      const stem1 = lightweightEnStem(noun1);
      if (
        !isCataphoric1 &&
        !isInDefSkipSet(noun1, EN_NON_ANAPHORIC_DEF_NOUNS) &&
        priorStems.has(stem1)
      ) {
        EN_DEF_NP_RE.lastIndex = 0;
        return true;
      }
    }
    const noun2 = match[2]?.toLowerCase() ?? "";
    if (noun2) {
      const cataphoric2 = /^\s+of\s+([a-z]+)/i.exec(afterFull);
      const isCataphoric2 =
        cataphoric2 !== null && !EN_CATAPHORIC_DEICTIC_RE.test(cataphoric2[1].toLowerCase());
      const stem2 = lightweightEnStem(noun2);
      if (
        !isCataphoric2 &&
        !isInDefSkipSet(noun2, EN_NON_ANAPHORIC_DEF_NOUNS) &&
        !isInDefSkipSet(noun2, EN_DEF_NP_SECOND_SKIP) &&
        priorUserStems.has(stem2)
      ) {
        EN_DEF_NP_RE.lastIndex = 0;
        return true;
      }
    }
  }
  EN_DEF_NP_RE.lastIndex = 0;
  return false;
}

/** Detects closed-class bilingual continuation cues and determines whether auto_fresh must be vetoed. */
export function detectContinuationCues(
  text: string,
  recentExchanges?: readonly BriefMessageRef[],
): { hasAnaphora: boolean; hasNewFrame: boolean; explicitShift: boolean; vetoAutoFresh: boolean } {
  const trimmed = text.trim();
  if (!trimmed) {
    return { hasAnaphora: false, hasNewFrame: false, explicitShift: false, vetoAutoFresh: false };
  }
  const explicitShift = isExplicitTopicShift(trimmed);
  if (explicitShift) {
    return { hasAnaphora: false, hasNewFrame: true, explicitShift: true, vetoAutoFresh: false };
  }
  const stripped = stripCodeForLexicon(trimmed);
  const newFrame = hasNewTopicFrame(trimmed);
  const hasAnaphora =
    EN_CONTINUATION_ANAPHORA_RE.test(stripped) ||
    EN_LEADING_CONTINUATION_RE.test(stripped) ||
    ZH_CONTINUATION_ANAPHORA_RE.test(stripped) ||
    ZH_LEADING_CONTINUATION_RE.test(stripped) ||
    hasPositionalPriorRef(stripped, recentExchanges) ||
    hasDefinitePriorNoun(stripped, recentExchanges);
  const vetoAutoFresh = hasAnaphora && !newFrame;
  return { hasAnaphora, hasNewFrame: newFrame, explicitShift: false, vetoAutoFresh };
}

const SPEC_SIGNATURE_RE = /\b[A-Za-z_][A-Za-z0-9_]*\s*\([^()\n]{0,80}\)\s*(?:->|:|\{)/;
const SPEC_PLAIN_FN_RE =
  /\b(?:implement|write|create|build|define|function|实现|编写|写出)\s+`?[A-Za-z_][A-Za-z0-9_]*\s*\([^()\n]{1,80}\)`?/i;
const SPEC_PATH_RE = /(?:[a-z0-9_.-]+\/)+[a-z0-9_.-]+\.[a-z0-9]{1,8}|[a-z0-9_-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|sql|json|yaml|yml|css|html|sh|toml)\b/i;
const SPEC_ERROR_RE = /\b(?:[A-Za-z]*Error|Exception|Traceback|FATAL|PANIC)\b[:：\s]/;
const SPEC_FORMAT_RE = /\b(?:return\s+(?:just|only)|just\s+(?:the\s+)?(?:code|sql|command|fix|formula|snippet|line)|only\s+(?:the\s+)?(?:code|sql|command|fix|formula|one[- ]line)|one[- ]line\s+fix|(?:standalone|pure)\s+(?:\w+\s+)?function)\b|(?:只(?:给|要|返回|输出|回)(?:出)?\s*(?:代码|SQL|命令|一行|结果|修复|公式|答案|一[句段行])|仅(?:给|返回|输出)\s*(?:代码|SQL|命令|结果|公式|一行)|纯函数)/i;
const SPEC_EXAMPLE_RE = /\b(?:assert|expect|example\s+output|test\s+with|tiny\s+test|given\s+input|sample\s+input)\b|断言|示例(?:输出|输入)?|测试用例|附上.{0,16}(?:断言|测试|示例)/i;
const SPEC_EXPR_RE = /\b(?:SELECT|UPDATE|INSERT|DELETE|FROM|WHERE|COUNT|SUM|AVG)\b|Path\([^)]+\)|\[[^\]]+\]\.[a-z_]+\(/i;

/** Estimates structural specification completeness of a user prompt without relying on domain keywords. */
export function estimateSpecDensity(text: string): {
  score: number;
  hasInlineOrFencedCode: boolean;
  hasSignatureOrTypes: boolean;
  hasErrorOrTrace: boolean;
  hasExplicitFormat: boolean;
  hasConcreteExampleOrTest: boolean;
} {
  const hasInlineOrFencedCode = CODE_FENCE_RE.test(text) || INLINE_CODE_RE.test(text);
  CODE_FENCE_RE.lastIndex = 0;
  INLINE_CODE_RE.lastIndex = 0;
  const hasSignatureOrTypes = SPEC_SIGNATURE_RE.test(text) || SPEC_PLAIN_FN_RE.test(text);
  const hasErrorOrTrace = SPEC_ERROR_RE.test(text);
  const hasExplicitFormat = SPEC_FORMAT_RE.test(text);
  const hasConcreteExampleOrTest = SPEC_EXAMPLE_RE.test(text);
  const hasPath = SPEC_PATH_RE.test(text);
  const hasExpr = SPEC_EXPR_RE.test(text);

  let score = 0;
  if (hasInlineOrFencedCode) score += 1;
  if (hasSignatureOrTypes) score += 2;
  if (hasErrorOrTrace) score += 2;
  if (hasExplicitFormat) score += 1;
  if (hasConcreteExampleOrTest) score += 1;
  if (hasPath) score += 1;
  if (hasExpr) score += 1;
  const constraintCount = estimateConstraintLoad(text);
  if (constraintCount >= 3) score += 1;

  return {
    score,
    hasInlineOrFencedCode,
    hasSignatureOrTypes,
    hasErrorOrTrace,
    hasExplicitFormat,
    hasConcreteExampleOrTest,
  };
}

const CONCRETE_CODE_SPAN_SYNTAX_RE =
  /[(){}=;]|=>|->|\+=|-=|\*=|\[[^\]]+\]|\b(?:SELECT|UPDATE|INSERT|DELETE|FROM|WHERE)\b/i;

/** Returns true when a prompt contains a fenced code block or inline backtick span with actual code syntax (not bare filenames, endpoints, or CLI flags). */
export function hasConcreteCodeExpression(text: string): boolean {
  if (/```[\s\S]*?```/.test(text)) return true;
  INLINE_CODE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INLINE_CODE_RE.exec(text)) !== null) {
    const inner = match[0].slice(1, -1);
    if (CONCRETE_CODE_SPAN_SYNTAX_RE.test(inner)) {
      INLINE_CODE_RE.lastIndex = 0;
      return true;
    }
  }
  INLINE_CODE_RE.lastIndex = 0;
  return false;
}

const CREATION_OR_CHANGE_INTENT_RE =
  /\b(?:add|build(?:\s+(?:out|up))?|create|implement|scaffold|refactor|extract|package|migrate|integrate|set\s+up|hook\s+up|plug\s+(?:(?:it|this|that)\s+)?into|connect\s+(?:(?:it|this|that)\s+)?to|adapt\s+(?:(?:it|this|that)\s+)?(?:for|to)|turn\s+(?:(?:it|this|that|these|those)|the\s+\w+)\s+into|convert\s+(?:(?:it|this|that|these|those)|the\s+\w+)\s+into|put\s+(?:(?:it|this|that|them|these|those)\s+)?into|make\s+(?:(?:it|this|that|them)\s+)?(?:work|run|usable|configurable|automated|production[- ]ready|general|generic|shared|reusable)|expose\s+(?:(?:it|this|that|them)\s+)?as|promote\s+(?:(?:it|this|that|them)\s+)?to|want\s+(?:to\s+)?(?:add|build|create|set\s+up|make|have|turn|automate|integrate|migrate|sync|export|send|track|monitor|schedule|ship|deploy|roll\s+out|move|extract|share|reuse|clean|fix|debug|improve|speed\s+up)|need\s+(?:to\s+)?(?:add|build|create|set\s+up|make|have|turn|automate|integrate|migrate|sync|export|send|track|monitor|schedule|ship|deploy|fix|debug|improve|speed\s+up)|need\s+(?:a|an)\s+(?:way\s+to\b|new\b|shared\b|common\b|reusable\b|automated\b|daily\b|weekly\b|monthly\b|scheduled\b|internal\b|custom\b)|fix|debug|patch|troubleshoot|redesign|rewrite|wire\s+up|support|automate|schedule|deploy|ship|sync|notify|alert|monitor|upgrade|extend|expand|speed\s+up|optimize|improve|clean\s+(?:(?:it|this|that|them)\s+)?up|organize|streamline|generalize|standardize|centralize|modularize|wrap\s+(?:(?:it|this|that)\s+)?(?:in|into|as)|split\s+(?:(?:it|this|that)\s+)?out|pull\s+(?:(?:it|this|that)\s+)?out|move\s+(?:(?:it|this|that)\s+)?into|share\s+(?:(?:it|this|that)\s+)?(?:across|with)|reuse\s+(?:(?:it|this|that)\s+)?(?:across|in)|roll\s+out|spin\s+up|stand\s+up|investigate\s+and\s+fix|look\s+into|sort\s+out|resolve|remediate|harden|productionize|publish|make\s+(?:a|an|this|that|it|our|my)\s+(?:new\s+)?(?:shared|reusable|generic|common|modular|configurable|production[- ]ready|tool|script|module|service|report|dashboard|pipeline|cli|app|system|portal|workflow|feature))\b|排查并修|排查(?:一下|下)|定位(?:并修|一下|下)|处理(?:一下|下)|解决(?:一下|下)|修个|帮我看看|修复|修一下|修好|重构|搭建|开发|实现|构建|改造一下|改造|迁移|升级|配置|部署|上线|整理成?|整理一?个|整理一下|梳理一下|抽成|封(?:装)?一个|封装成?|接入|接上|对接|打通|集成|新增|加个|加一个|加上|补一?个|补上|补齐|补全|建一?个|出一?份|出个|翻新|做个|做一个|搞个|搞一个|搞定|弄一?个|弄一下|改一下|优化|完善|改进|自动化|通用化|标准化|模块化|组件化|定时跑|自动跑|自动发|批量处理|同步到|导出到|推送到|发到|沉淀(?:成|为)?|抽象(?:成|为)?|提炼(?:成|为)?|拆分(?:出|成|为)?|拆成|独立(?:出|成|为)|改为(?:公共|通用|共享|可复用)|改成(?:公共|通用|共享|可复用)|想(?:把|做|加|搭|改|搞|弄|接|建|整|抽|封|迁移|升级|优化|自动化)|需要(?:把|做|加|搭|改|搞|弄|接|建|整|抽|封|一个|一套)|帮忙(?:做|加|改|修|查|看|搭|写|整|搞|弄|接|迁移|优化|处理|排查)|帮(?:我|我们)?(?:看下|查下|改下|修下|做下|加下|写下|调下|搞下|弄下|理下|排查下|定位下|处理下|解决下)|帮(?:我|我们)(?:把|做|加|搭|改|搞|弄|接|建|整|抽|封|修|排|优化|改造|升级|迁移|自动化)|复用(?:到|在|给)|大家都能用|给(?:团队|大家|其他(?:项目|脚本|服务|同学|同事)|各(?:个)?(?:服务|项目|脚本|仓库))用|做成|变成|写个(?:公共|通用|共享|可复用)|写(?:个|一个)[^。！\n]{0,24}(?:应用|系统|服务|接口|工具|模块|脚本|报表|看板|功能|流程|任务|机器人)/i;

const BROAD_DELIVERABLE_CUE_RE =
  /\b(?:(?:shared|common|reusable|generic|public)\s+(?:module|library|package|tool|script|helper|util(?:ity)?|component|service|version|wrapper|plugin|cli|workflow|pipeline)s?|dashboards?|portals?|platforms?|workflows?|pipelines?|schedulers?|notifications?|alerting|integrations?|webhooks?|automation|automated\s+(?:job|task|script|sync|report|digest|workflow|pipeline)s?|onboarding|billing\s+(?:system|pipeline)|(?:internal|admin)\s+(?:tool|portal|app|dashboard|panel)|(?:daily|weekly|monthly)\s+(?:report|digest|sync|job)s?|(?:full\s+)?web\s+app|cli\s+tool|batch\s+(?:job|script|processor|exporter|importer)s?)\b|(?:公共|通用|共享|可复用)(?:模块|工具库|工具包|工具|库|包|脚本|服务|组件|版本|插件|函数)|(?:完整|内部)?(?:系统|平台|门户|后台|管理端|看板|大盘|工作流|流水线|脚手架|命令行工具)|定时(?:任务|脚本|跑|同步|导出|推送|巡检|报表|汇总)|自动(?:化|跑|发|同步|导出|推送|汇总|巡检)|批量(?:处理|导入|导出|同步|脚本|工具)|(?:周报|日报|月报)(?:功能|系统|工具|脚本|模块)?|(?:通知|告警|审批|权限|报表)(?:功能|系统|模块|流程|工具)/i;

/** Detects broad multi-part engineering deliverables on non-code prose (never bare lookup terms). */
export function hasBroadDeliverableCue(text: string): boolean {
  return BROAD_DELIVERABLE_CUE_RE.test(stripCodeForLexicon(text));
}

const PACKAGING_OR_SHARED_REFACTOR_RE =
  /\b(?:(?:turn|convert|extract|package|wrap|split|pull|move|promote|put|generalize|standardize|centralize|modularize|refactor|bundle|expose|make)\b[^.!?\n]{0,64}\b(?:shared|common|reusable|generic|public|central|modular|unified|team[- ]wide|cross[- ](?:project|repo|service|team)|librar(?:y|ies)|packages?|modules?|toolkits?|utilit(?:y|ies)|utils?|helpers?|wrappers?|plugins?|extensions?|cli|tools?|frameworks?|templates?|sdk|components?|versions?)\b|(?:turn|convert|wire|hook|plug|adapt|expand|extend|upgrade|automate|schedule|productionize|make)\b[^.!?\n]{0,64}\b(?:automated|automatically|scheduled|daily|weekly|monthly|hourly|nightly|cron|background|batch|cli|command[- ]line|production[- ]ready|end[- ]to[- ]end|configurable|workflow|pipeline|job|service|integration|webhook|bot|alert|notification|monitoring|multi[- ](?:user|tenant|region|repo|service|project|env|team|file|script))s?\b|(?:make|have)\b[^.!?\n]{0,30}\bwork\s+(?:for|across)\s+(?:our\s+|the\s+)?(?:other|multiple|all|several|every|team)|(?:share|reuse)\b[^.!?\n]{0,36}\b(?:across|in\s+multiple|for\s+other|with\s+(?:the\s+|our\s+)?(?:team|everyone|other\s+(?:projects|repos|services|scripts|teams)))|(?:shared|common|reusable|public)\s+versions?\b)|(?:(?:抽|抽取|抽离|提炼|抽象|封装|整理|重构|拆|拆分|沉淀|改成|改为|做成|变成|写个|弄成|搞成)[^。！？\n]{0,20}(?:公共|通用|共享|可复用|统一|标准化|模块化|组件化|工具库|工具包|工具函数|工具脚本|模块|库|包|组件|脚手架|服务|模板|插件|接口|版本)|(?:改成|改为|做成|变成|升级成|扩展成|封装成|抽成|整理成|写成|弄成|接成|接入)[^。！？\n]{0,20}(?:定时|自动|批量|命令行|工作流|流水线|可配置|生产可用|正式版|完整版|服务|脚本|工具|告警|通知|监控|同步|导出|推送)|(?:让|给|供)(?:团队|大家|其他(?:项目|脚本|服务|同学|同事|仓库)|各(?:个)?(?:服务|项目|脚本|仓库)|多(?:个)?(?:脚本|服务|项目|仓库))(?:都)?(?:能)?(?:用|复用|共享|调用)|复用(?:到|在|给)(?:其他|多个|各)|定时跑|自动跑|自动发|批量处理|跨项目|多项目|多服务|多环境|给业务方用|大家都能用|公共版本|通用版本|共享版本)/i;

/** Detects EN+ZH cues for packaging prior logic into a shared, reusable, team-wide, or multi-script module/tool (never bare refactor on a concrete function). */
export function isPackagingOrSharedRefactor(text: string): boolean {
  return PACKAGING_OR_SHARED_REFACTOR_RE.test(stripCodeForLexicon(text));
}

/** Detects broad bilingual creation, refactoring, packaging, or modification intent. */
export function hasCreationOrChangeIntent(text: string): boolean {
  const sanitized = stripCodeForLexicon(text).replace(
    /\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g,
    " [HTTP_METHOD] ",
  );
  return CREATION_OR_CHANGE_INTENT_RE.test(sanitized);
}

const PRIVATE_CONTEXT_REF_RE =
  /\b(?:our|my)\s+(?:team|ops|eng|engineering|product|sales|support|finance|analytics|data|infra|devops|ci|cd|deploy|checkout|login|signup|search|export|import|sync|report|cron|worker|job|queue|cache|api|endpoint|server|site|store|shop|mobile|web|desktop|client|tool|cli|workflow|stack|env|environment|repo|repository|app|application|codebase|project|script|dashboard|service|backend|frontend|portal|admin|cluster|pipeline|database|db|prod|staging|user|customer|company|org|organization)s?\b|\b(?:this\s+repo|our\s+side)\b|\bin\s+(?:prod|production|staging|ci|our\s+repo|this\s+project|the\s+app|the\s+backend|the\s+frontend)\b|\bfor\s+(?:the\s+)?(?:ops|product|sales|support|finance|marketing|business|eng|engineering)\s+team\b|\bto\s+(?:slack|email|teams|discord|jira|linear|notion|webhook)\b|\b(?:the\s+(?:team|company|org|prod|production|staging|admin|portal|backend|frontend|dashboard|codebase|repo|workspace)|for\s+(?:everyone|the\s+group|other\s+(?:teams|projects|repos|services|scripts))|across\s+(?:our|the|multiple|all)\s+(?:repos|services|projects|scripts|teams|apps))\b|我们(?:的|几个|这边|团队|公司|项目|系统|后台)?|咱们|公司(?:的|内部)?|团队(?:的)?|组里|部门|内部|业务(?:方|侧|线|系统)|运营|客服|同事|同学|测试环境|测试服|预发|正式环境|管理端|工作台|客户端|服务端|仓库里|代码里|服务里|系统里|群里|发群|发邮件|发飞书|发钉钉|真实数据|各(?:个)?(?:服务|项目|脚本|仓库|端)|其他(?:项目|脚本|服务|模块|团队)|几个(?:脚本|服务|项目|仓库)|后台|线上|生产环境|项目里|现有(?:工程|项目|脚本|代码|接口|系统)|我这边|这边|网站|官网|小程序|列表页|详情页|表单|弹窗|用户反馈|客户反馈|上线后|发布后|发版后|现网|灰度|工单|报障/i;

/** Detects references to external/private context not provided in the prompt. */
export function hasPrivateContextRef(text: string): boolean {
  return PRIVATE_CONTEXT_REF_RE.test(stripCodeForLexicon(text));
}

const MISSING_REPRO_BUG_RE =
  /(?:偶尔|间歇|随机|有时(?:候)?|时不时|动不动|老是|经常|总是|频繁|莫名其妙|无缘无故|卡死|卡住|无响应|点完没反应|点了没反应|没反应|点不了|保存不了|提交不了|加载不出|导不出|发不出|打不开|登不上|连不上|不好使|对不上|不同步|漏发|丢数据|丢消息|不生效|抽风|失灵|不稳定|慢得很|越来越慢|变慢|特别慢|很慢|响应慢|加载慢|打开慢|转圈|一直加载|不跳转|刷不出|显示空白|样式乱了|闪退|掉线|收不到|查不到|搜不出|导出失败|上传失败|提交失败|保存失败|重复提交|数据不对|数字不对|统计不对|漏了|没更新|不刷新|没触发|没跑|没执行|说不上来|时好时坏)|\b(?:occasionally|intermittently?|randomly|sometimes|flaky|breaks?|sluggish|lag(?:gy|s|ging)?|stops?\s+(?:responding|working)|unresponsive|hangs?\s+sometimes|doesn'?t\s+work\s+sometimes|not\s+(?:saving|loading|updating|syncing|firing|triggering|sending|showing)|keeps?\s+(?:failing|hanging|freezing|timing\s+out|crashing|breaking|dropping|stalling)|acts?\s+(?:weird|up)|feels?\s+(?:slow|broken|wrong|off)|every\s+now\s+and\s+then|once\s+in\s+a\s+while|sporadic(?:ally)?|not\s+working\s+(?:right|properly)|gets?\s+stuck|won'?t\s+(?:work|run|start|finish|complete|export|import|deploy|connect|save|load|submit|open|sync|update|respond))\b/i;

const BARE_BUG_SYMPTOM_RE =
  /\b(?:fails?|failing|crashes?|times?\s+out|returns?\s+(?:500|502|503|504|empty|blank|null|wrong)|errors?\s+out|broken|mismatch(?:es|ed)?|out\s+of\s+sync|missing\s+(?:rows?|data|records?|events?|items?)|wrong\s+(?:data|numbers?|values?|totals?|counts?|results?)|issue\s+with|problem\s+with|bug\s+(?:in|with)|trouble\s+with)\b|报错|出错|失败|超时|异常|崩了|挂了|白屏|不对|不准|有误差|有问题|出问题/i;

const BUG_HELP_CUE_RE =
  /\b(?:fix|debug|patch|troubleshoot|investigate|look\s+into|help|resolve|sort\s+out|why|what'?s\s+wrong|check\s+why)\b|修|排查|定位|解决|看看|帮|怎么回事|为啥|为什么/i;

const STATUS_DRAFT_EXCLUSION_RE =
  /\b(?:draft|handoff|summarize|summary|release\s+note|status\s+update|table\s+of)\b|交接|汇总|盘点|整理表格/i;

/** Detects vague defect descriptions that lack concrete reproduction facts. */
export function hasMissingReproBugCue(text: string): boolean {
  const stripped = stripCodeForLexicon(text);
  const spec = estimateSpecDensity(text);
  if (
    spec.hasErrorOrTrace ||
    spec.hasSignatureOrTypes ||
    hasConcreteCodeExpression(text) ||
    spec.hasExplicitFormat ||
    spec.hasConcreteExampleOrTest
  ) {
    return false;
  }
  const hasStructuredConcurrency =
    REASONING_ACTORS_RE.test(stripped) &&
    REASONING_TEMPORAL_RE.test(stripped) &&
    REASONING_FAILURE_RE.test(stripped);
  if (hasStructuredConcurrency) return false;
  if (MISSING_REPRO_BUG_RE.test(stripped)) return true;
  if (
    !STATUS_DRAFT_EXCLUSION_RE.test(stripped) &&
    BARE_BUG_SYMPTOM_RE.test(stripped) &&
    BUG_HELP_CUE_RE.test(stripped)
  ) {
    return true;
  }
  return false;
}

const ANALYTICAL_DELIVERY_RE =
  /\b(?:show\s+(?:me\s+)?(?:two|three|a|an|the)?\s*(?:failure|concrete|minimal|possible)?\s*(?:schedules?|interleavings?|timelines?|counterexamples?|examples?|cases?)|give\s+(?:me\s+)?(?:the\s+)?(?:shortest\s+)?(?:counterexample|schedule|timeline|explanation|minimal\s+(?:reliable\s+)?fix|plan|steps|order|trade[- ]?offs)|explain\s+(?:why|how)|can\s+(?:an?|this|the|we|it)\s+[a-z0-9_-]+\s+(?:guarantee|ensure|prevent|avoid)|what\s+(?:does|will|is|are|formula|command|value)\b|how\s+(?:do\s+i|to|can\s+i)|compare\b|why\s+(?:does|is|do|did))\b|(?:给出|列出|展示|写出|说明|解释)(?:一个|两个|具体|最小|最短)?[^。！？\n]{0,18}(?:时序|交错|反例|原因|区别|步骤|排查顺序|思路|修复|方案|公式|命令)|(?:返回什么|是什么|怎么拿到|怎么用|如何(?:用|实现|限制|避免|防止|保证)|能否(?:保证|确保|防止|避免)|是否(?:可能|必须|保证|会(?:导致|出现|产生|覆盖|丢失))|为什么)/i;

/** Detects self-contained analytical, diagnostic-explanation, or Q&A delivery prompts. */
export function isAnalyticalDelivery(text: string): boolean {
  const stripped = stripCodeForLexicon(text);
  return ANALYTICAL_DELIVERY_RE.test(stripped);
}

const REASONING_ACTORS_RE =
  /\b(?:two|three|multiple|concurrent|parallel|several|both)\s+(?:workers?|writers?|readers?|clients?|nodes?|processes?|threads?|services?|replicas?|consumers?|producers?|handlers?|jobs?|tasks?|agents?|instances?|requests?|transactions?)\b|\b(?:workers?|writers?|readers?|clients?|nodes?|processes?|threads?|replicas?|consumers?|producers?|transactions?)\b|两个|多个|并发|并行|各自独立|双(?:端|节点|进程|线程|写)|主从(?:节点)?|多台|多实例|多副本|多消费者|多生产者|多线程|多进程|两台|双方|两边|节点|副本|实例|消费者|生产者|工作节点|事务|队列/i;

const REASONING_TEMPORAL_RE =
  /(?:→|->|\b(?:then|before|after|while|meanwhile|during|between|until|once|simultaneously|separately|commit(?:s|ted)?\s+separately)\b|之前|之后|还没|同时|期间|暂停|恢复|过期|一发出|先.+再|发生.+切换|随后|接着|此时|中途|尚未|未提交|提交前|提交后|写入前|写入后|落库前|落库后|断连|断网|重连|竞争|先后)/i;

const REASONING_FAILURE_RE =
  /\b(?:crash(?:es|ed)?|timeout|timed?\s+out|retry|retries|retried|pause[ds]?|stall(?:ed)?|partial|duplicate[ds]?|double[- ](?:write|charge|credit|apply|spend)|lost|stale|overwrite[sn]?|at[- ]least[- ]once|exactly[- ]once|idempoten\w*|atomi[cz]\w*|inconsisten\w*|out[- ]of[- ]order|split[- ]brain|fence|fencing|lease[ds]?|clock\s+skew|unobservable|no\s+lookup|no\s+idempotency|partition(?:ed|s)?)\b|崩溃|超时|重试|暂停|卡顿|重复|丢失|覆盖|过期|原子|不一致|乱序|栅栏|租约|幂等|补偿|漏记|多记|不可观察|各自独立|扣款|入账|双花|脏读|幻读|丢更新|回滚|部分失败|半完成|宕机|挂掉|分区|脑裂|漂移|活锁|饥饿|重放|漏处理|失步|最终一致|强一致|线性一致|恰好一次|至少一次|至多一次|隔离级别|版本冲突|乐观锁|悲观锁|分布式锁/i;

const REASONING_OPS_RE =
  /\b(?:schedule[ds]?|interleav\w*|timeline|sequence\s+of\s+events|counterexample|prove|proof|guarantee[ds]?|invariant|linearizab\w*|serializab\w*|safe\s+under|minimal\s+(?:reliable\s+)?fix|failure\s+(?:mode|schedule|case|window)|can\s+(?:an?|this|the|we|it)\s+\w+\s+guarantee|practical\s+fallback|must\s+(?:also\s+)?fail)\b|时序|交错|反例|证明|保证|不变式|最小(?:可靠)?修复|故障(?:时序|窗口|边界)|能否|是否(?:可能|能|必须)|必须失败|覆盖新结果|边界条件|漏洞|缺陷|推演|推导|论证|成立|违反|破坏|避免|确保|防止|兜底|改造方案|修复方案|最小改动|可行性|一定会|会不会|怎么保证|如何保证|如何避免|如何防止/i;

const DEEP_AUDIT_EXPLICIT_RE =
  /\b(?:race\s+condition|deadlock|memory\s+leak|security\s+audit|root[- ]cause|distributed\s+(?:lock|consensus|transaction)|TOCTOU)\b|竞态|死锁|内存泄漏|安全审计|排查根因|分布式(?:锁|事务|一致性)/i;

/**
 * Estimates multi-step reasoning demand from 3 independent structural dimensions
 * (multi-actor/temporal ordering, failure/consistency semantics, formal reasoning ops).
 * Frequency adverbs ("sometimes"/"偶尔") are intentionally excluded.
 */
export function estimateReasoningDemand(text: string): {
  score: number;
  isDeep: boolean;
  dimensionsHit: number;
} {
  const dimActorTemporal = REASONING_ACTORS_RE.test(text) && REASONING_TEMPORAL_RE.test(text);
  const dimFailure = REASONING_FAILURE_RE.test(text);
  const dimOps = REASONING_OPS_RE.test(text);
  const dimensionsHit =
    (dimActorTemporal ? 1 : 0) + (dimFailure ? 1 : 0) + (dimOps ? 1 : 0);
  const hasExplicitDeep = DEEP_AUDIT_EXPLICIT_RE.test(text) && !hasMissingReproBugCue(text);
  const isDeep = dimensionsHit >= 2 || hasExplicitDeep;
  const score = Math.min(1, dimensionsHit * 0.35 + (hasExplicitDeep ? 0.5 : 0));
  return { score, isDeep, dimensionsHit };
}

const CONSTRAINT_CLAUSE_RE =
  /\b(?:must|only|every|each|at\s+most|at\s+least|without|strictly|greater\s+than|less\s+than|equal\s+to|inclusive|exclusive|missing\s+last|highest\s+first|lowest\s+first|keep\s+(?:input\s+)?order|ties?\b|finite|non[- ]?null|distinct|unique|no\s+duplicate|lowercase|uppercase|relative|absolute|lock\s+only|exact(?:ly)?)\b|必须|只能|只(?:列|给|要|锁|保留|含|允许)|至少|至多|不超过|大于|小于|等于|包含|排除|不含|剔除|分别|合计|严格|唯一|去重|非空|保留|小写|大写|不修改|不要改|不得/gi;

/** Counts distinct constraint signals (comparators, modal bounds, uniqueness/order rules, quantitative thresholds). */
export function estimateConstraintLoad(text: string): number {
  CONSTRAINT_CLAUSE_RE.lastIndex = 0;
  const hits = new Set<string>();
  let match: RegExpExecArray | null;
  while ((match = CONSTRAINT_CLAUSE_RE.exec(text)) !== null) {
    hits.add(match[0].toLowerCase().replace(/\s+/g, " "));
  }
  const numericItems = (text.match(/\b\d+(?:[./:-]\d+)?\b/g) ?? []).length;
  return hits.size + (numericItems >= 4 ? 1 : 0);
}

const NON_TRIVIAL_ANALYTICAL_RE =
  /\b(?:explain\s+(?:how|why)|analy[sz]e|audit|review|diagnose|compare|contrast|trade[- ]?offs?|design|architect|prove|derive|evaluate|walk\s+through|step[- ]by[- ]step|deep\s+dive|elaborate)\b|分析|审计|评估|对比|权衡|诊断|排查|证明|推导|设计|架构|原理|详述|深入/i;

const NON_LOOKUP_BUILD_VERB_RE =
  /\b(?:refactor|extract|package|migrate|integrate|automate|schedule|deploy|ship|build\s+out|scaffold|redesign|rewrite|wire\s+up|productionize)\b|重构|抽成|抽离|封装|迁移|接入|对接|打通|集成|自动化|定时|部署|上线|改造/i;

/** Returns true for concise single-fact, expression, syntax, or command lookups. */
export function isSingleFactLookup(params: {
  text: string;
  specDensityScore: number;
  constraintLoad: number;
  creationIntent: boolean;
  privateRef: boolean;
  reasoningDeep: boolean;
  missingRepro: boolean;
}): boolean {
  if (params.privateRef || params.reasoningDeep || params.missingRepro) {
    return false;
  }
  const trimmed = params.text.trim();
  if (!trimmed || trimmed.length > 200) return false;
  if (
    hasBroadDeliverableCue(trimmed) ||
    SPEC_ERROR_RE.test(trimmed) ||
    SPEC_SIGNATURE_RE.test(trimmed) ||
    SPEC_PLAIN_FN_RE.test(trimmed)
  ) {
    return false;
  }
  const isTinyMicroLookup =
    (SPEC_FORMAT_RE.test(trimmed) ||
      /\b(?:one[- ]line(?:r)?|single[- ]line|command|regex|cron|formula|sql|snippet|expression)\b|一行|单行|命令|公式|正则|表达式|SQL/i.test(
        trimmed,
      )) &&
    !hasBroadDeliverableCue(trimmed) &&
    !isPackagingOrSharedRefactor(trimmed) &&
    !NON_LOOKUP_BUILD_VERB_RE.test(stripCodeForLexicon(trimmed)) &&
    trimmed.length <= 160;
  if (params.creationIntent && !isTinyMicroLookup) {
    return false;
  }
  const maxConstraints = SPEC_FORMAT_RE.test(trimmed) || /[?？]$/.test(trimmed) ? 3 : 2;
  if (params.constraintLoad > maxConstraints) return false;
  if (NON_TRIVIAL_ANALYTICAL_RE.test(stripCodeForLexicon(trimmed))) {
    return false;
  }
  const hasQuestionOrLookupCue =
    /[?？]$/.test(trimmed) ||
    SPEC_FORMAT_RE.test(trimmed) ||
    /^(?:hi|hello|hey|yo|thanks|thank you|ok(?:ay)?|ping|test)\b/i.test(trimmed) ||
    /^(?:你好|您好|嗨|谢谢|感谢|收到|好的|测试)(?:[！!。.,，\s]|$)/.test(trimmed) ||
    /\b(?:what'?s|how'?s|which\s+one|can\s+you\s+tell\s+me|state\s+(?:whether|the)|briefly|(?:output|print|reply\s+with)\s+(?:just|only)|one[- ]liner|short\s+command|what\s+(?:is|does|are|formula|command|syntax)|which\s+command|one\s+command|how\s+(?:do\s+i|to)|return\s+just|just\s+(?:the\s+)?(?:sql|command|code|formula|snippet|line)|one[- ]line|single[- ]line|translate|define|convert\s+[^.!?\n]{1,32}\s+to\b|give\s+(?:me\s+)?(?:the|a|an)|show\s+(?:me\s+)?(?:the|a|an)|list\s+(?:the\s+)?|tell\s+me|find\s+(?:the\s+)?|name\s+(?:the\s+)?|format|calculate|compute|sort|count|extract|decode|encode|regex\s+(?:for|to)|cron\s+(?:for|expression)|command\s+(?:for|to)|syntax\s+(?:for|to)|formula\s+(?:for|to)|difference\s+between|example\s+of|why\s+does|when\s+does)\b|一句(?:话)?(?:说明|解释|概括)|简要(?:说明|解释)|怎么|如何|什么|哪(?:个|一)|只给|仅给|仅输出|仅返回|只输出|只返回|只要|单行|一行|翻译|换算|现在只回|给出|列出|查一下|帮我查|帮我算|计算|转换|格式化|提取|区别|差异|含义|意思|默认|语法|命令|公式|正则|表达式|多少|几个|能不能|可以吗|是不是|有没有|为啥|为什么/i.test(
      trimmed,
    );
  const maxSpecScore =
    !params.creationIntent &&
    trimmed.length <= 180 &&
    (/[?？]/.test(trimmed) || SPEC_FORMAT_RE.test(trimmed))
      ? 4
      : 3;
  return hasQuestionOrLookupCue && params.specDensityScore <= maxSpecScore;
}

const DEFAULT_DELEGATION_RE =
  /\b(?:use\s+(?:sensible\s+)?defaults?|you\s+decide|up\s+to\s+you|pick\s+defaults?|whatever\s+is\s+standard)\b|按默认|用默认|你定|你决定|按常规|默认即可/i;

/** Returns true when a user turn inside clarifying mode resolves ambiguity and closes the specification. */
export function isRequirementClosure(
  text: string,
  recentExchanges?: readonly BriefMessageRef[],
): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (DEFAULT_DELEGATION_RE.test(trimmed)) return true;
  const spec = estimateSpecDensity(trimmed);
  if (spec.score >= 3 && (spec.hasSignatureOrTypes || spec.hasConcreteExampleOrTest || estimateConstraintLoad(trimmed) >= 2)) {
    return true;
  }
  // Detect user answering a majority of prior assistant numbered questions (e.g. "1. ... 2. ...", bold "**1.**", or single-line).
  const lastAssistant = [...(recentExchanges ?? [])].reverse().find((m) => m.role === "assistant")?.text ?? "";
  const askedCount = countDistinctNumberedItems(lastAssistant);
  const answeredCount = countDistinctNumberedItems(trimmed);
  if (askedCount >= 2 && answeredCount >= Math.ceil(askedCount / 2)) {
    return true;
  }
  return false;
}

/** Classifies a clarifying turn as missing reproduction facts vs open-ended scope/design ambiguity. */
export function classifyClarifyKind(text: string): "fact_gap" | "scope_design" {
  if (hasMissingReproBugCue(text)) return "fact_gap";
  const stripped = stripCodeForLexicon(text);
  if (/(?:没反应|报错|失败|崩了|卡住|白屏|不生效|异常|坏了)|\b(?:broken|failing|not\s+working|no\s+response|unresponsive|bug|error|crash(?:es|ing)?)\b/i.test(stripped)) {
    return "fact_gap";
  }
  return "scope_design";
}

export interface Layer0PreTurnDecision {
  intentClarity: IntentClarity;
  clarityP: number;
  topicShiftP: number;
  planConfirmedP: number;
  needsIsolatedExecP: number;
  taskDifficulty: TaskDifficulty;
  taskDifficultyP: number;
  executionKind?: ExecutionKind;
  verificationTier?: VerificationTier;
  verificationTierP?: number;
  forceVerify?: boolean;
  clarifyAction?: "continue_clarifying" | "confirm_and_execute" | "exit_to_direct";
  clarifyContinueP?: number;
}

export interface DeterministicTextSignals {
  trimmed: string;
  charCount: number;
  lineCount: number;
  hasCode: boolean;
  questionCount: number;
  hasActionVerb: boolean;
}

/**
 * Minimal, domain-agnostic open-source reference Layer 0 rule set.
 * Host adapters may override or extend this via `SignalProvider.getLayer0Rules()`
 * or `HarnessPolicyBundle.layer0Rules` using structured string lists only (no regex).
 */
export const DEFAULT_LAYER0_RULES: StructuredLayer0RuleSet = {
  version: "pacehelm-l0-default-v1",
  verifyPrefixes: ["/verify"],
  planPrefixes: ["/plan"],
  directPassthroughPrefixes: ["/compact", "/new", "/fresh", "/clear", "/help"],
  shortAckExactPhrases: [
    "ok",
    "okay",
    "yes",
    "yep",
    "yeah",
    "sure",
    "go ahead",
    "continue",
    "proceed",
    "thanks",
    "thank you",
    "thx",
    "ty",
    "cool",
    "nice",
    "great",
    "got it",
    "好",
    "好的",
    "可以",
    "行",
    "继续",
    "没问题",
    "谢谢",
    "明白",
    "知道了",
  ],
  shortGreetingExactPhrases: [
    "hi",
    "hello",
    "hey",
    "yo",
    "good morning",
    "good afternoon",
    "good evening",
    "who are you",
    "what can you do",
    "introduce yourself",
    "tell me about yourself",
    "你好",
    "您好",
    "哈喽",
    "嗨",
    "在吗",
    "在不在",
    "你是谁",
    "你叫什么",
    "你叫什么名字",
    "你能做什么",
    "你会做什么",
    "介绍一下你自己",
    "请介绍一下你自己",
    "简单介绍一下你自己",
  ],
  fullSignoffKeywords: [
    "production-ready",
    "production ready",
    "multi-role",
    "multi-tenant",
    "sign-off",
    "sign off",
    "full release",
    "acceptance audit",
    "多角色",
    "角色权限",
    "权限系统",
    "多租户",
    "完整方案",
    "准备上线",
    "正式发布",
    "最终版",
    "定稿",
    "完整验收",
    "端到端完整验收",
  ],
  explicitFullScopeKeywords: [
    "production-ready",
    "production ready",
    "multi-role",
    "multi-tenant",
    "full release",
    "多角色",
    "完整方案",
    "准备上线",
    "正式发布",
    "最终版",
    "定稿",
    "完整验收",
  ],
  checkpointKeywords: ["demo", "prototype", "mvp", "draft", "原型", "先搭", "先做个", "初步", "草稿", "中间版"],
  deepReasoningKeywords: [
    "root-cause",
    "root cause",
    "race condition",
    "concurrency",
    "deadlock",
    "security audit",
    "architecture",
    "multi-tenant",
    "multi-role",
    "排查根因",
    "并发",
    "竞态",
    "死锁",
    "安全审计",
    "架构设计",
    "多租户",
    "多角色",
  ],
};

export const SLASH_VERIFY_RE = /^\/verify\b/i;

export const ACCEPT_SIGNOFF_RE =
  /^(?:确认验收|验收通过|确认收口|通过验收|满意(?:[，,\s]*(?:收口|结束|完成))?|可以了(?:[，,\s]*(?:验收|收口|结束))|lgtm|accept(?:ed)?(?:\s+and\s+close)?|sign\s*off|approve(?:d)?(?:\s+and\s+close)?)[!！.。?？\s]*$/i;

export const FULL_SIGNOFF_HINT_RE =
  /(?:多角色|角色权限|权限系统|租户|完整方案|准备上线|正式发布|最终版|定稿|完整验收|(?:端到端|e2e)\s*(?:完整)?(?:验收|签收)|production[- ]?ready|multi-?role|multi-?tenant|sign[- ]?off|full\s+release|acceptance\s+audit)/i;

export const EXPLICIT_FULL_SCOPE_RE =
  /(?:多角色|完整方案|准备上线|正式发布|最终版|定稿|完整验收|production[- ]?ready|multi-?role|multi-?tenant|full\s+release)/i;

export const CHECKPOINT_HINT_RE = /(?:原型|先搭|先做个|初步|草稿|中间版|demo|prototype|mvp|draft)/i;

const CODE_HINT_RE =
  /```|`[^`\n]+`|\b(?:function|const|let|class|import|def|SELECT|FROM|interface|async)\b|\w+\.(?:ts|tsx|js|jsx|py|go|rs|json|md|sh|yml|yaml|sql|css|html)\b|https?:\/\/|(^|\s)[~.]?\/[\w.-]+\//m;
const ACTION_VERB_RE =
  /(?:\b(?:build|fix|debug|implement|refactor|write|create|generate|deploy|install|run|test|analy[sz]e|review|compare|architect|migrate|optimize)\b|实现|重构|排查|调试|编写|创建|搭建|部署|优化|分析|对比|设计架构)/i;

const TRAILING_PUNCT_RE = /[,，!！.。?？\s]+$/g;
const LEADING_PUNCT_RE = /^[,，!！.。?？\s]+/g;

function normalizeExactPhrase(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(LEADING_PUNCT_RE, "")
    .replace(TRAILING_PUNCT_RE, "")
    .replace(/\s+/g, " ");
}

function isTokenBoundaryChar(ch: string | undefined): boolean {
  if (!ch) return true;
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === ":" || ch === "：" || ch === "," || ch === "，";
}

function matchesStructuredPrefix(trimmedLower: string, prefixes: readonly string[] | undefined): boolean {
  if (!prefixes || prefixes.length === 0 || !trimmedLower) return false;
  for (const raw of prefixes) {
    const prefix = raw.trim().toLowerCase();
    if (!prefix) continue;
    if (trimmedLower === prefix) return true;
    if (trimmedLower.startsWith(prefix) && isTokenBoundaryChar(trimmedLower[prefix.length])) {
      return true;
    }
  }
  return false;
}

function matchesStructuredExactPhrase(normalizedLower: string, phrases: readonly string[] | undefined): boolean {
  if (!phrases || phrases.length === 0 || !normalizedLower) return false;
  for (const raw of phrases) {
    const target = normalizeExactPhrase(raw);
    if (target && normalizedLower === target) return true;
  }
  return false;
}

function matchesStructuredKeyword(lowerText: string, keywords: readonly string[] | undefined): boolean {
  if (!keywords || keywords.length === 0 || !lowerText) return false;
  for (const raw of keywords) {
    const keyword = raw.trim().toLowerCase();
    if (keyword && lowerText.includes(keyword)) return true;
  }
  return false;
}

function matchesStructuredRuleMatch(
  trimmedLower: string,
  normalizedLower: string,
  match: StructuredLayer0Match,
): boolean {
  return (
    matchesStructuredPrefix(trimmedLower, match.prefixes) ||
    matchesStructuredExactPhrase(normalizedLower, match.exactPhrases) ||
    matchesStructuredKeyword(trimmedLower, match.keywords)
  );
}

/** Matches compound short greeting + self-intro messages using structured phrase lists only (zero regex). */
function matchesGreetingPhrase(normalizedLower: string, phrases: readonly string[] | undefined): boolean {
  if (!phrases || phrases.length === 0 || !normalizedLower) return false;
  if (matchesStructuredExactPhrase(normalizedLower, phrases)) return true;
  // Handle simple two-part greeting+intro like "你好，你是谁" or "hi, who are you" using literal delimiter split.
  const parts = normalizedLower
    .split(/[,，!！.。?？]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length >= 2 && parts.length <= 3) {
    return parts.every((part) => matchesStructuredExactPhrase(part, phrases));
  }
  return false;
}

export function extractTextSignals(message: string): DeterministicTextSignals {
  const trimmed = message.trim();
  const qMatches = trimmed.match(/[?？]/g);
  return {
    trimmed,
    charCount: trimmed.length,
    lineCount: trimmed ? trimmed.split("\n").length : 0,
    hasCode: CODE_HINT_RE.test(trimmed),
    questionCount: qMatches ? qMatches.length : 0,
    hasActionVerb: ACTION_VERB_RE.test(trimmed),
  };
}

/**
 * Evaluates a host-supplied or default `StructuredLayer0RuleSet` deterministically in 0ms
 * using bounded literal prefixes, exact phrases, and keywords (never arbitrary regexes).
 */
export function evaluateStructuredLayer0(
  message: string,
  phase: LifecyclePhase,
  rules: StructuredLayer0RuleSet,
): Layer0PreTurnDecision | null {
  const trimmed = message.trim();
  if (!trimmed) return null;
  const trimmedLower = trimmed.toLowerCase();
  const normalizedLower = normalizeExactPhrase(trimmed);

  if (rules.customRules?.length) {
    for (const rule of rules.customRules) {
      if (rule.phases?.length && !rule.phases.includes(phase)) continue;
      if (matchesStructuredRuleMatch(trimmedLower, normalizedLower, rule.match)) {
        const d = rule.decision;
        return {
          intentClarity: d.intentClarity,
          clarityP: d.clarityP ?? 0.95,
          topicShiftP: d.topicShiftP ?? 0,
          planConfirmedP: d.planConfirmedP ?? 0,
          needsIsolatedExecP: d.needsIsolatedExecP ?? 0,
          taskDifficulty: d.taskDifficulty,
          taskDifficultyP: d.taskDifficultyP ?? 0.95,
          ...(d.executionKind !== undefined ? { executionKind: d.executionKind } : {}),
          ...(d.verificationTier !== undefined ? { verificationTier: d.verificationTier } : {}),
          ...(d.verificationTierP !== undefined ? { verificationTierP: d.verificationTierP } : {}),
          ...(d.forceVerify !== undefined ? { forceVerify: d.forceVerify } : {}),
          ...(d.clarifyAction !== undefined ? { clarifyAction: d.clarifyAction } : {}),
          ...(d.clarifyContinueP !== undefined ? { clarifyContinueP: d.clarifyContinueP } : {}),
        };
      }
    }
  }

  if (matchesStructuredPrefix(trimmedLower, rules.verifyPrefixes)) {
    return {
      intentClarity: "clear_actionable",
      clarityP: 1,
      topicShiftP: 0,
      planConfirmedP: 0,
      needsIsolatedExecP: 0,
      taskDifficulty: "complex",
      taskDifficultyP: 0.9,
      executionKind: "research_or_audit",
      verificationTier: "full_signoff",
      verificationTierP: 1,
      forceVerify: true,
    };
  }

  if (matchesStructuredPrefix(trimmedLower, rules.planPrefixes)) {
    return {
      intentClarity: "ambiguous_needs_plan",
      clarityP: 1,
      topicShiftP: 0,
      planConfirmedP: 0,
      needsIsolatedExecP: 0,
      taskDifficulty: "complex",
      taskDifficultyP: 0.9,
      verificationTier: "none",
      verificationTierP: 1,
    };
  }

  if (matchesStructuredPrefix(trimmedLower, rules.directPassthroughPrefixes)) {
    return {
      intentClarity: "clear_small",
      clarityP: 1,
      topicShiftP: 0,
      planConfirmedP: 0,
      needsIsolatedExecP: 0,
      taskDifficulty: "trivial",
      taskDifficultyP: 1,
      verificationTier: "none",
      verificationTierP: 1,
      clarifyAction: "exit_to_direct",
      clarifyContinueP: 0,
    };
  }

  if (phase !== "clarifying" && matchesStructuredExactPhrase(normalizedLower, rules.shortAckExactPhrases)) {
    return {
      intentClarity: "clear_small",
      clarityP: 0.95,
      topicShiftP: 0,
      planConfirmedP: 0,
      needsIsolatedExecP: 0,
      taskDifficulty: "trivial",
      taskDifficultyP: 0.98,
      executionKind: "interactive_or_coordination",
      verificationTier: "none",
      verificationTierP: 1,
    };
  }

  if (phase !== "clarifying" && matchesGreetingPhrase(normalizedLower, rules.shortGreetingExactPhrases)) {
    return {
      intentClarity: "clear_small",
      clarityP: 0.96,
      topicShiftP: 0,
      planConfirmedP: 0,
      needsIsolatedExecP: 0,
      taskDifficulty: "trivial",
      taskDifficultyP: 0.98,
      executionKind: "interactive_or_coordination",
      verificationTier: "none",
      verificationTierP: 1,
    };
  }

  return null;
}

function mergeLayer0RuleSet(override?: StructuredLayer0RuleSet | null): StructuredLayer0RuleSet {
  if (!override) return DEFAULT_LAYER0_RULES;
  return {
    version: override.version ?? DEFAULT_LAYER0_RULES.version,
    verifyPrefixes: override.verifyPrefixes ?? DEFAULT_LAYER0_RULES.verifyPrefixes,
    planPrefixes: override.planPrefixes ?? DEFAULT_LAYER0_RULES.planPrefixes,
    directPassthroughPrefixes: override.directPassthroughPrefixes ?? DEFAULT_LAYER0_RULES.directPassthroughPrefixes,
    shortAckExactPhrases: override.shortAckExactPhrases ?? DEFAULT_LAYER0_RULES.shortAckExactPhrases,
    shortGreetingExactPhrases: override.shortGreetingExactPhrases ?? DEFAULT_LAYER0_RULES.shortGreetingExactPhrases,
    fullSignoffKeywords: override.fullSignoffKeywords ?? DEFAULT_LAYER0_RULES.fullSignoffKeywords,
    explicitFullScopeKeywords: override.explicitFullScopeKeywords ?? DEFAULT_LAYER0_RULES.explicitFullScopeKeywords,
    checkpointKeywords: override.checkpointKeywords ?? DEFAULT_LAYER0_RULES.checkpointKeywords,
    deepReasoningKeywords: override.deepReasoningKeywords ?? DEFAULT_LAYER0_RULES.deepReasoningKeywords,
    ...(override.customRules ? { customRules: override.customRules } : {}),
  };
}

/**
 * Evaluates 0ms Layer 0 rules before invoking remote or auxiliary deciders:
 * slash commands, unambiguous short greetings, and non-clarifying short acknowledgements.
 */
export function evaluateLayer0PreTurn(
  message: string,
  phase: LifecyclePhase,
  rules?: StructuredLayer0RuleSet | null,
): Layer0PreTurnDecision | null {
  return evaluateStructuredLayer0(message, phase, mergeLayer0RuleSet(rules));
}

/**
 * Fallback task-difficulty heuristic when the edge/local decider is unavailable or skipped.
 */
export function fallbackDifficultyFromSignals(input: {
  message: string;
  intentClarity: IntentClarity;
  needsIsolatedExecP: number;
  hasWorkspaceDiff: boolean;
  layer0Rules?: StructuredLayer0RuleSet | null;
}): { difficulty: TaskDifficulty; confidence: number } {
  const s = extractTextSignals(input.message);
  if (input.intentClarity === "clear_small" && !s.hasCode && !s.hasActionVerb && s.charCount <= 120) {
    return { difficulty: "trivial", confidence: 0.85 };
  }
  const effectiveRules = mergeLayer0RuleSet(input.layer0Rules);
  const hasDeepHint = matchesStructuredKeyword(input.message.toLowerCase(), effectiveRules.deepReasoningKeywords);
  if (
    input.needsIsolatedExecP >= 0.8 &&
    (hasDeepHint || s.charCount >= 350 || (input.hasWorkspaceDiff && s.charCount >= 180))
  ) {
    return { difficulty: "deep_reasoning", confidence: 0.72 };
  }
  if (s.hasCode || s.hasActionVerb || input.intentClarity === "ambiguous_needs_plan" || s.lineCount >= 5) {
    return { difficulty: "complex", confidence: 0.7 };
  }
  return { difficulty: "standard", confidence: 0.65 };
}

/** Fuses cloud verificationTier signal with deterministic maturity/complexity cues from user intent. */
export function resolveVerificationTier(input: {
  verifyEnabled: boolean;
  verificationPolicy?: VerificationPolicy;
  forceVerify?: boolean;
  message: string;
  planAnchorText?: string;
  planRequirements?: readonly string[];
  acceptanceCriteria?: readonly string[];
  cloudTier?: VerificationTier;
  cloudTierP?: number;
  taskDifficulty: TaskDifficulty;
  executionKind?: ExecutionKind;
  layer0Rules?: StructuredLayer0RuleSet | null;
}): VerificationTier {
  if (!input.verifyEnabled || input.verificationPolicy?.enabled === false) {
    return "none";
  }
  if (input.forceVerify) return "full_signoff";
  if (input.executionKind === "interactive_or_coordination") {
    return "none";
  }

  const minConf = input.verificationPolicy?.fullSignoffMinConfidence ?? 0.55;
  const userCorpus = [input.message, ...(input.planRequirements ?? [])].join("\n");
  const lowerCorpus = userCorpus.toLowerCase();
  const effectiveRules = mergeLayer0RuleSet(input.layer0Rules);
  const hasFullHint =
    matchesStructuredKeyword(lowerCorpus, effectiveRules.fullSignoffKeywords) ||
    (!input.layer0Rules?.fullSignoffKeywords && FULL_SIGNOFF_HINT_RE.test(userCorpus));
  const hasExplicitFull =
    matchesStructuredKeyword(lowerCorpus, effectiveRules.explicitFullScopeKeywords) ||
    (!input.layer0Rules?.explicitFullScopeKeywords && EXPLICIT_FULL_SCOPE_RE.test(userCorpus));
  const hasCheckpointHint =
    matchesStructuredKeyword(lowerCorpus, effectiveRules.checkpointKeywords) ||
    (!input.layer0Rules?.checkpointKeywords && CHECKPOINT_HINT_RE.test(userCorpus));
  const criteriaGate =
    (!hasCheckpointHint || hasExplicitFull) &&
    (input.acceptanceCriteria?.length ?? 0) >= 6 &&
    input.taskDifficulty === "complex";

  if (
    (input.cloudTier === "full_signoff" && (input.cloudTierP ?? 0) >= minConf) ||
    input.taskDifficulty === "deep_reasoning" ||
    (hasFullHint && (!hasCheckpointHint || hasExplicitFull)) ||
    criteriaGate
  ) {
    return "full_signoff";
  }

  return "checkpoint";
}
