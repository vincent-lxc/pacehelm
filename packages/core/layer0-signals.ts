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

const ZH_STOP_CHARS = ["。", "！", "？", "\n"] as const;
const ZH_BANG_STOP_CHARS = ["。", "！", "\n"] as const;
const LINE_STOP_CHARS = ["\n", "\r", "\u2028", "\u2029"] as const;
const EN_STOP_CHARS = [".", "!", "?", "\n"] as const;

function matchesAny(patterns: readonly RegExp[], text: string): boolean {
  for (const re of patterns) {
    if (re.test(text)) return true;
  }
  return false;
}

function includesAny(phrases: readonly string[], text: string): boolean {
  for (const phrase of phrases) {
    if (text.includes(phrase)) return true;
  }
  return false;
}

function startsWithAny(prefixes: readonly string[], text: string): boolean {
  for (const prefix of prefixes) {
    if (text.startsWith(prefix)) return true;
  }
  return false;
}

function isAsciiWordCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

function isWordCharAt(text: string, idx: number): boolean {
  return idx >= 0 && idx < text.length && isAsciiWordCode(text.codePointAt(idx) ?? 0);
}

function isBoundedSpan(text: string, start: number, end: number): boolean {
  return !isWordCharAt(text, start - 1) && !isWordCharAt(text, end);
}

function trimNonWord(token: string): string {
  let start = 0;
  let end = token.length;
  while (start < end && !isWordCharAt(token, start)) start += 1;
  while (end > start && !isWordCharAt(token, end - 1)) end -= 1;
  return token.slice(start, end);
}

function firstNonNegative(a: number, b: number): number {
  if (a === -1) return b;
  if (b === -1) return a;
  return Math.min(a, b);
}

function normalizeLowerSpaces(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ");
}

function hasBoundedPhrase(normLower: string, phrase: string): boolean {
  const pLen = phrase.length;
  let from = 0;
  while (from <= normLower.length - pLen) {
    const idx = normLower.indexOf(phrase, from);
    if (idx === -1) return false;
    if (isBoundedSpan(normLower, idx, idx + pLen)) return true;
    from = idx + 1;
  }
  return false;
}

function hasAnyBoundedPhrase(normLower: string, phrases: readonly string[]): boolean {
  for (const phrase of phrases) {
    if (hasBoundedPhrase(normLower, phrase)) return true;
  }
  return false;
}

function startsWithBoundedPhrase(normLowerTrimmed: string, phrases: readonly string[]): boolean {
  for (const phrase of phrases) {
    if (!normLowerTrimmed.startsWith(phrase)) continue;
    if (!isWordCharAt(normLowerTrimmed, phrase.length)) return true;
  }
  return false;
}

function hasSameLineOrderedPair(text: string, first: string, second: string): boolean {
  for (const line of text.split(/[\r\n\u2028\u2029]/)) {
    const idx = line.indexOf(first);
    if (idx !== -1 && line.includes(second, idx + first.length + 1)) {
      return true;
    }
  }
  return false;
}

function sliceUntilStop(text: string, start: number, maxLen: number, stops: readonly string[]): string {
  const rawSlice = text.slice(start, Math.min(text.length, start + maxLen));
  let stopAt = rawSlice.length;
  for (const stop of stops) {
    const pos = rawSlice.indexOf(stop);
    if (pos !== -1 && pos < stopAt) stopAt = pos;
  }
  return stopAt < rawSlice.length ? rawSlice.slice(0, stopAt) : rawSlice;
}

function matchesSuffixWithinGap(window: string, maxGap: number, suffixes: readonly string[]): boolean {
  for (const suffix of suffixes) {
    const pos = window.indexOf(suffix);
    if (pos !== -1 && pos <= maxGap) return true;
  }
  return false;
}

function hasWindowedMatch(
  text: string,
  prefixes: readonly string[],
  stopChars: readonly string[],
  maxGap: number,
  suffixes: readonly string[],
): boolean {
  let maxSuffixLen = 0;
  for (const suffix of suffixes) {
    if (suffix.length > maxSuffixLen) maxSuffixLen = suffix.length;
  }
  for (const prefix of prefixes) {
    let from = 0;
    while (from < text.length) {
      const idx = text.indexOf(prefix, from);
      if (idx === -1) break;
      const start = idx + prefix.length;
      const window = sliceUntilStop(text, start, maxGap + maxSuffixLen, stopChars);
      if (matchesSuffixWithinGap(window, maxGap, suffixes)) return true;
      from = start;
    }
  }
  return false;
}

function hasBoundedSuffixWithinGap(
  window: string,
  maxGap: number,
  suffixes: readonly string[],
): boolean {
  for (const suffix of suffixes) {
    const sLen = suffix.length;
    let from = 0;
    while (from <= maxGap && from <= window.length - sLen) {
      const idx = window.indexOf(suffix, from);
      if (idx === -1 || idx > maxGap) break;
      if (isBoundedSpan(window, idx, idx + sLen)) return true;
      from = idx + 1;
    }
  }
  return false;
}

function hasWindowedPrefixHit(
  normLower: string,
  prefix: string,
  maxGap: number,
  maxSuffixLen: number,
  suffixes: readonly string[],
): boolean {
  const pLen = prefix.length;
  let from = 0;
  while (from <= normLower.length - pLen) {
    const idx = normLower.indexOf(prefix, from);
    if (idx === -1) return false;
    const afterIdx = idx + pLen;
    if (isBoundedSpan(normLower, idx, afterIdx)) {
      const window = sliceUntilStop(normLower, afterIdx, maxGap + maxSuffixLen + 1, EN_STOP_CHARS);
      if (hasBoundedSuffixWithinGap(window, maxGap, suffixes)) return true;
    }
    from = idx + 1;
  }
  return false;
}

function hasWindowedEnPhrases(
  normLower: string,
  prefixes: readonly string[],
  maxGap: number,
  suffixes: readonly string[],
): boolean {
  let maxSuffixLen = 0;
  for (const suffix of suffixes) {
    if (suffix.length > maxSuffixLen) maxSuffixLen = suffix.length;
  }
  for (const prefix of prefixes) {
    if (hasWindowedPrefixHit(normLower, prefix, maxGap, maxSuffixLen, suffixes)) return true;
  }
  return false;
}

function hasTwoPartBoundedPhrase(
  normLower: string,
  leads: readonly string[],
  tails: readonly string[],
): boolean {
  for (const lead of leads) {
    for (const tail of tails) {
      if (hasBoundedPhrase(normLower, `${lead} ${tail}`)) return true;
    }
  }
  return false;
}

const EXPLICIT_TOPIC_SHIFT_PHRASES_EN = [
  "new topic", "unrelated question", "change the subject", "switching gears",
  "different topic", "off-topic", "off topic", "never mind",
  "forget that", "forget about that", "forget about this", "forget about it",
  "ignore that", "ignore the previous", "ignore what i said",
  "switch to something else", "move on to something else",
  "pivot to something else", "ask about something else", "talk about something else",
] as const;

const EXPLICIT_TOPIC_SHIFT_PHRASES_ZH = [
  "换个话题", "换一个话题", "另外问个无关",
  "无关的新任务", "无关的新话题", "无关的新问题",
  "无关的任务", "无关的话题", "无关的问题",
  "不说这个了", "聊点别的", "先别管", "不用管刚才", "忘掉刚才", "跳过上面",
] as const;

const EN_NEW_FRAME_PREP_RE = /^(?:in|for|with|regarding|about|under|on|using)\s+/i;
const EN_NEW_FRAME_TOKEN_RE = /^[a-z][\w.+-]*/i;
const EN_NEW_FRAME_PREP_TOKEN_RE = /^\s+(?:on|for|in)\s+[a-z][\w.+-]*/i;
const EN_NEW_FRAME_ANY_TOKEN_RE = /^\s+[\w.+-]+/i;
const EN_NEW_FRAME_PREP_TAIL_PATTERNS: readonly RegExp[] = [
  /^\s*,/,
  /^\s+how\s+do\s+i/i,
  /^\s+what\s+(?:is|does|formula|command)\b/i,
];
const EN_NEW_FRAME_BARE_TAIL_PATTERNS: readonly RegExp[] = [
  /^\s*:\s+\S/,
  /^\s*\.\s+one\s+command/i,
  /^\s*\.\s+(?:what|how|which)\b/i,
  /^\s*\.\s+(?:give|return|show|write|list)\b/i,
];
const EN_NEW_FRAME_LEAD_WORD_RE = /^\w+/;

const EN_NEW_FRAME_DENY_PREP = new Set([
  "this", "that", "these", "those", "it", "its", "they", "them",
  "the", "our", "my", "your", "each", "every", "both", "such",
]);
const EN_NEW_FRAME_DENY_BARE = new Set([
  "this", "that", "these", "those", "it", "its", "they", "them",
  "the", "our", "my", "your", "and", "also", "then", "but", "now",
  "only", "just", "still", "same", "if", "instead",
]);

function matchesBareFrameTail(rest: string, priorToken: string): boolean {
  if (matchesAny(EN_NEW_FRAME_BARE_TAIL_PATTERNS, rest)) return true;
  if (priorToken.endsWith(".")) {
    let dotIdx = priorToken.length;
    while (dotIdx > 0 && priorToken[dotIdx - 1] === ".") dotIdx -= 1;
    if (dotIdx > 0 && matchesAny(EN_NEW_FRAME_BARE_TAIL_PATTERNS, `${priorToken.slice(dotIdx)}${rest}`)) {
      return true;
    }
  }
  return false;
}

function matchesEnPrepNewFrame(trimmed: string): boolean {
  const prepMatch = EN_NEW_FRAME_PREP_RE.exec(trimmed);
  if (!prepMatch) return false;
  let rest = trimmed.slice(prepMatch[0].length);
  const lead = EN_NEW_FRAME_LEAD_WORD_RE.exec(rest)?.[0].toLowerCase() ?? "";
  if (EN_NEW_FRAME_DENY_PREP.has(lead)) return false;
  const first = EN_NEW_FRAME_TOKEN_RE.exec(rest);
  if (!first) return false;
  rest = rest.slice(first[0].length);
  for (let step = 0; step < 3; step += 1) {
    if (matchesAny(EN_NEW_FRAME_PREP_TAIL_PATTERNS, rest)) return true;
    if (step === 2) break;
    const next = EN_NEW_FRAME_PREP_TOKEN_RE.exec(rest);
    if (!next) break;
    rest = rest.slice(next[0].length);
  }
  return false;
}

function matchesEnBareNewFrame(trimmed: string): boolean {
  const lead = EN_NEW_FRAME_LEAD_WORD_RE.exec(trimmed)?.[0].toLowerCase() ?? "";
  if (EN_NEW_FRAME_DENY_BARE.has(lead)) return false;
  const first = EN_NEW_FRAME_TOKEN_RE.exec(trimmed);
  if (!first) return false;
  let rest = trimmed.slice(first[0].length);
  let lastTok = first[0];
  for (let step = 0; step < 3; step += 1) {
    if (matchesBareFrameTail(rest, lastTok)) return true;
    if (step === 2) break;
    const next = EN_NEW_FRAME_PREP_TOKEN_RE.exec(rest) ?? EN_NEW_FRAME_ANY_TOKEN_RE.exec(rest);
    if (!next) break;
    lastTok = next[0];
    rest = rest.slice(next[0].length);
  }
  return false;
}

function matchesEnNewFrame(stripped: string): boolean {
  const trimmed = stripped.trimStart();
  return matchesEnPrepNewFrame(trimmed) || matchesEnBareNewFrame(trimmed);
}

const ZH_NEW_FRAME_ABOUT_DENY = ["这", "那", "它", "该", "此", "上面", "刚才"] as const;
const ZH_NEW_FRAME_IN_DENY = ["此", "这", "那", "它", "上面", "刚才"] as const;
const ZH_NEW_FRAME_USE_DENY = ["这", "那", "它", "同样", "原来"] as const;
const ZH_NEW_FRAME_BARE_DENY = [
  "这", "那", "它", "该", "此", "上面", "刚才", "这里", "那里",
  "再", "还", "把", "先", "也", "另", "又", "改", "换", "除", "基", "按",
  "在此", "在这", "在那", "如",
] as const;

const ZH_NEW_FRAME_ABOUT_RE = /^(?:关于|对于|针对)\s*([\u4e00-\u9fff\w]{2,14})/;
const ZH_NEW_FRAME_IN_RE = /^在\s*([\u4e00-\u9fff\w.+-]{2,14})\s*[里中下]/;
const ZH_NEW_FRAME_USE_RE = /^用\s*([\u4e00-\u9fff\w.+-]{2,14})\s*(?:怎么|如何|统计|匹配|提取|限制|转换|[写查算])/;
const ZH_NEW_FRAME_BARE_RE = /^([\u4e00-\u9fff\w]{2,10})\s*[里中下](?:怎么|如何|可以|怎样|[的用要哪])/;

function matchesZhNewFrame(stripped: string): boolean {
  const trimmed = stripped.trimStart();
  const about = ZH_NEW_FRAME_ABOUT_RE.exec(trimmed);
  if (about && !startsWithAny(ZH_NEW_FRAME_ABOUT_DENY, about[1])) return true;
  const inside = ZH_NEW_FRAME_IN_RE.exec(trimmed);
  if (inside && !startsWithAny(ZH_NEW_FRAME_IN_DENY, inside[1])) return true;
  const using = ZH_NEW_FRAME_USE_RE.exec(trimmed);
  if (using && !startsWithAny(ZH_NEW_FRAME_USE_DENY, using[1])) return true;
  const bare = ZH_NEW_FRAME_BARE_RE.exec(trimmed);
  if (bare && !startsWithAny(ZH_NEW_FRAME_BARE_DENY, bare[1])) return true;
  return false;
}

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

const EN_PRIOR_AWAITS_PHRASES = [
  "before we start", "before doing anything", "before answering", "before analyzing",
  "do not analyze yet", "do not explain yet", "do not answer yet", "do not start yet", "do not solve yet",
  "don't analyze yet", "don't explain yet", "don't answer yet", "don't start yet", "don't solve yet",
  "dont analyze yet", "dont explain yet", "dont answer yet", "dont start yet", "dont solve yet",
  "hold off until", "hold off for",
  "in my next turn", "in my next message", "in the next turn", "in the next message",
  "next turn i'll", "next turn i will", "next message i'll", "next message i will",
  "wait for my next", "wait for my message", "wait for my paste", "wait for my code",
  "wait for my snippet", "wait for my input", "wait for my data", "wait for my log",
  "wait for my answer", "wait for my answers",
  "wait until my next", "wait until my message", "wait until my paste", "wait until my code",
  "wait until my snippet", "wait until my input", "wait until my data", "wait until my log",
  "wait until my answer", "wait until my answers",
  "wait for i paste", "wait for i send", "wait for i share", "wait for i provide", "wait for i give",
  "wait until i paste", "wait until i send", "wait until i share", "wait until i provide", "wait until i give",
  "i'll paste", "i'll send", "i'll share", "i'll provide", "i'll give", "i'll post", "i'll follow up with",
  "i will paste", "i will send", "i will share", "i will provide", "i will give", "i will post", "i will follow up with",
  "i'm going to paste", "i'm going to send", "i'm going to share", "i'm going to provide",
  "i'm going to give", "i'm going to post", "i'm going to follow up with",
  "i am going to paste", "i am going to send", "i am going to share", "i am going to provide",
  "i am going to give", "i am going to post", "i am going to follow up with",
] as const;

const EN_ASK_GIVE_LEAD_RE = /\b(?:ask|give)\s+me\s+/gi;
const EN_ASK_TAIL_WORDS = new Set(["question", "questions", "item", "items", "check", "checks"]);
const EN_GIVE_TAIL_WORDS = new Set(["question", "questions"]);
const EN_OPT_MOD_WORDS = new Set(["numbered", "short", "brief"]);

function matchesAskGiveTokens(tokens: readonly string[], isAsk: boolean): boolean {
  const idx = tokens[0] === "exactly" ? 1 : 0;
  const limit = Math.min(tokens.length, idx + 5);
  const tailSet = isAsk ? EN_ASK_TAIL_WORDS : EN_GIVE_TAIL_WORDS;
  for (let j = idx; j < limit; j += 1) {
    const raw = tokens[j] ?? "";
    const clean = trimNonWord(raw);
    const offset = j - idx;
    if (offset <= 3 && tailSet.has(clean)) return true;
    if (offset === 4 && EN_OPT_MOD_WORDS.has(trimNonWord(tokens[j - 1] ?? "")) && tailSet.has(clean)) {
      return true;
    }
    if (!/^\w+$/.test(raw)) break;
  }
  return false;
}

function hasAskOrGiveQuestions(normLower: string): boolean {
  EN_ASK_GIVE_LEAD_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = EN_ASK_GIVE_LEAD_RE.exec(normLower)) !== null) {
    const isAsk = match[0].toLowerCase().startsWith("ask");
    const tokens = sliceUntilStop(normLower, match.index + match[0].length, 80, ["\n"])
      .trim()
      .split(" ");
    if (matchesAskGiveTokens(tokens, isAsk)) {
      EN_ASK_GIVE_LEAD_RE.lastIndex = 0;
      return true;
    }
  }
  EN_ASK_GIVE_LEAD_RE.lastIndex = 0;
  return false;
}

const EN_ACK_SHORT_LEADS = ["reply with only", "reply with", "reply only", "reply"] as const;
const EN_ACK_EXT_LEADS = [
  "confirm with", "acknowledge with", "respond with",
  "just say with", "just reply with", "just respond with", "just acknowledge with",
  "only say with", "only reply with", "only respond with", "only acknowledge with",
  "just say", "just reply", "just respond", "just acknowledge",
  "only say", "only reply", "only respond", "only acknowledge",
] as const;
const EN_ACK_SHORT_WORDS = ["ok", "okay", "ready", "got it", "understood", "yes"] as const;
const EN_ACK_EXT_WORDS = ["ok", "okay", "ready", "got it", "understood", "yes", "ack"] as const;

function matchesAckTail(afterLead: string, words: readonly string[]): boolean {
  const rest = afterLead.startsWith("\"") || afterLead.startsWith("'") ? afterLead.slice(1) : afterLead;
  for (const w of words) {
    if (!rest.startsWith(w)) continue;
    let end = w.length;
    if (rest[end] === "\"" || rest[end] === "'") end += 1;
    if (isWordCharAt(rest, end - 1) !== isWordCharAt(rest, end)) return true;
  }
  return false;
}

function hasAckWithLeads(normLower: string, leads: readonly string[], words: readonly string[]): boolean {
  for (const lead of leads) {
    const lLen = lead.length;
    let from = 0;
    while (from <= normLower.length - lLen - 2) {
      const idx = normLower.indexOf(lead, from);
      if (idx === -1) break;
      const beforeOk = !isWordCharAt(normLower, idx - 1);
      const spaceIdx = idx + lLen;
      if (beforeOk && normLower[spaceIdx] === " ") {
        if (matchesAckTail(normLower.slice(spaceIdx + 1, spaceIdx + 24), words)) return true;
      }
      from = idx + 1;
    }
  }
  return false;
}

const ZH_PRIOR_AWAITS_PHRASES = ["发给你", "贴给你"] as const;
const ZH_PRIOR_AWAITS_PATTERNS: readonly RegExp[] = [
  /我(?:马上|等下|一会|稍后|下面|接下来)?[会来再]?[发贴给]/,
  /我(?:马上|等下|一会|稍后|下面|接下来)?[会来再]?(?:粘贴|提供)/,
  /先(?:别|不要|不用)(?:分析|解答|回答|展开|动手|开始|写)/,
  /[只先]回复?我?\s*[“"'「]?(?:好的|ok|okay|收到|明白|ready|懂了|好)/i,
  /等我(?:发完|贴完|粘贴|提供|补充|[发贴])/,
  /回复\s*(?:ok|好的|收到|准备好了)/i,
];

function priorUserAwaitsPayload(stripped: string): boolean {
  const normLower = normalizeLowerSpaces(stripped);
  return (
    hasAnyBoundedPhrase(normLower, EN_PRIOR_AWAITS_PHRASES) ||
    hasAskOrGiveQuestions(normLower) ||
    hasAckWithLeads(normLower, EN_ACK_SHORT_LEADS, EN_ACK_SHORT_WORDS) ||
    hasAckWithLeads(normLower, EN_ACK_EXT_LEADS, EN_ACK_EXT_WORDS) ||
    includesAny(ZH_PRIOR_AWAITS_PHRASES, stripped) ||
    matchesAny(ZH_PRIOR_AWAITS_PATTERNS, stripped) ||
    hasWindowedMatch(stripped, ["问我"], LINE_STOP_CHARS, 12, ["问题", "题", "个"])
  );
}

const EN_ASSISTANT_AWAITS_PHRASES = [
  "please reply", "please respond", "please choose", "please pick", "please select", "please confirm",
  "please share", "please provide", "please paste", "please send", "please let me know", "please tell me",
  "let me know", "which one", "which option", "which would you", "reply with", "waiting for your",
] as const;

const ZH_ASSISTANT_AWAITS_PHRASES = [
  "请回复", "请选择", "请提供", "请告诉", "请发", "请贴", "请确认",
  "你想", "你希望", "你需要", "你偏好", "你选",
] as const;

function assistantAwaitsReply(text: string): boolean {
  return (
    /[?？]/.test(text) ||
    hasAnyBoundedPhrase(normalizeLowerSpaces(text), EN_ASSISTANT_AWAITS_PHRASES) ||
    includesAny(ZH_ASSISTANT_AWAITS_PHRASES, text)
  );
}

/** Returns true when the immediately preceding exchange asked a question, listed numbered items, or primed the user to paste/send payload next. */
export function priorTurnAwaitsUserPayload(
  recentExchanges?: readonly BriefMessageRef[],
): boolean {
  if (!recentExchanges || recentExchanges.length === 0) return false;
  const lastAssistant =
    [...recentExchanges].reverse().find((m) => m.role === "assistant")?.text.trim() ?? "";
  if (lastAssistant) {
    if (/[?？]$/.test(lastAssistant)) return true;
    if (countDistinctNumberedItems(lastAssistant) >= 2 && assistantAwaitsReply(lastAssistant)) {
      return true;
    }
  }
  const lastUser =
    [...recentExchanges].reverse().find((m) => m.role === "user")?.text.trim() ?? "";
  if (lastUser && priorUserAwaitsPayload(stripCodeForLexicon(lastUser))) {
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
    if (entry.role === "user" && priorUserAwaitsPayload(stripCodeForLexicon(entry.text))) {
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
      assistantAwaitsReply(cur.text) &&
      next.role === "user" &&
      (countDistinctNumberedItems(next.text) >= 2 || userStartsNumbered)
    ) {
      return true;
    }
  }
  return false;
}

const EN_CONTINUATION_ANAPHORA_PHRASES = [
  "this", "that", "these", "those", "it", "its", "they", "them", "such", "former", "latter",
  "above", "previous", "prior", "existing", "same one", "instead",
  "from before", "from earlier", "as before", "as above",
  "the original", "the same", "our original", "our same", "my original", "my same",
  "that original", "that same", "this original", "this same",
  "mentioned earlier", "given earlier", "shown earlier", "listed earlier",
  "asked earlier", "answered earlier", "chosen earlier",
  "previously mentioned", "previously given", "previously shown", "previously listed",
  "previously asked", "previously answered", "previously defined",
  "my answer", "my answers", "my choice", "my choices", "my input", "my inputs",
  "my value", "my values", "my example", "my examples", "my setup", "my snippet",
  "my heading", "my output", "my result",
  "our answer", "our answers", "our choice", "our choices", "our input", "our inputs",
  "our value", "our values", "our example", "our examples", "our setup", "our snippet",
  "our heading", "our output", "our result",
] as const;

const EN_STANDALONE_QUESTION_OPEN_PATTERNS: readonly RegExp[] = [
  /^\s*how\s+(?:do\s+i|to|can\s+i)/i,
  /^\s*write\s+a\b/i,
  /^\s*give\s+(?:me\s+)?a\b/i,
  /^\s*what\s+(?:command|flag|regex|formula|sql|option|tool|syntax)/i,
  /^\s*what\s+does\s+the/i,
  /^\s*which\s+(?:command|flag|regex|formula|sql|option)/i,
  /^\s*return\s+(?:just|only)\s+(?:the\s+)?(?:command|sql|formula|regex|code)/i,
];

const EN_POSITIONAL_NUM_NOUNS = new Set([
  "line", "step", "row", "item", "option", "question", "answer", "part", "clause",
]);
const EN_POSITIONAL_ORDINALS = new Set([
  "first", "second", "third", "fourth", "fifth", "last", "final", "next",
]);
const EN_POSITIONAL_ORD_NOUNS = new Set([
  "line", "step", "row", "item", "option", "question", "answer", "part",
  "clause", "expression", "statement", "block", "call", "version", "example", "one",
]);
const EN_CATAPHORIC_DEICTIC = new Set(["this", "that", "it", "them", "these", "those", "my", "our"]);
const EN_GEN_ARTICLE = new Set(["a", "an", "each", "every"]);

function isNonCataphoricPositional(next1: string, next2: string): boolean {
  if (next1 === "per") return false;
  if (next1 === "of" && !EN_CATAPHORIC_DEICTIC.has(next2)) return false;
  if ((next1 === "in" || next1 === "from") && EN_GEN_ARTICLE.has(next2)) return false;
  return true;
}

function readNextTwoWords(text: string, start: number): [string, string] {
  const slice = text.slice(start, start + 48);
  const first = /^\s+([a-z]+)/i.exec(slice);
  if (!first) return ["", ""];
  const second = /^\s+([a-z]+)/i.exec(slice.slice(first[0].length));
  return [first[1].toLowerCase(), second ? second[1].toLowerCase() : ""];
}

function hasPositionalPriorRef(
  stripped: string,
  recentExchanges?: readonly BriefMessageRef[],
): boolean {
  if (!recentExchanges || recentExchanges.length === 0) return false;
  if (matchesAny(EN_STANDALONE_QUESTION_OPEN_PATTERNS, stripped)) return false;
  const numRe = /\b([a-z]+)\s+\d+\b/gi;
  let match: RegExpExecArray | null;
  while ((match = numRe.exec(stripped)) !== null) {
    if (!EN_POSITIONAL_NUM_NOUNS.has(match[1].toLowerCase())) continue;
    const [next1, next2] = readNextTwoWords(stripped, match.index + match[0].length);
    if (isNonCataphoricPositional(next1, next2)) return true;
  }
  const ordRe = /\bthe\s+([a-z]+)\s+([a-z]+)\b/gi;
  while ((match = ordRe.exec(stripped)) !== null) {
    if (
      !EN_POSITIONAL_ORDINALS.has(match[1].toLowerCase()) ||
      !EN_POSITIONAL_ORD_NOUNS.has(match[2].toLowerCase())
    ) {
      continue;
    }
    const [next1, next2] = readNextTwoWords(stripped, match.index + match[0].length);
    if (isNonCataphoricPositional(next1, next2)) return true;
  }
  return false;
}

const EN_LEADING_CONTINUATION_PHRASES = [
  "and", "also", "then", "but", "instead", "still", "plus", "otherwise", "only", "include", "exclude",
  "skip", "omit", "without", "reverse", "sort by", "order by", "group by", "limit to", "round to",
  "same for", "same thing", "same but", "what about", "what if", "how about", "how if",
  "if i also", "if i only", "if i want", "if i need",
  "if we also", "if we only", "if we want", "if we need",
  "if you also", "if you only", "if you want", "if you need",
  "now use", "now change", "now replace", "now lock", "now keep", "now update", "now add", "now make",
  "now filter", "now sort", "now with", "now without", "now only", "now include", "now exclude",
  "now show", "now limit", "now return",
  "using my", "using our", "using the same", "using those", "using these",
  "with my", "with our", "with the same", "with those", "with these",
  "based on my", "based on our", "based on the same", "based on those", "based on these",
  "if we change", "if we replace", "if we swap", "if we switch", "if we remove",
  "if we drop", "if we omit", "if we skip", "if we keep",
  "if it is", "if it has", "if it gets", "if it returns", "if it throws", "if it fails",
  "suppose we change", "suppose instead",
] as const;

const EN_LEADING_EDIT_VERBS = new Set([
  "change", "replace", "swap", "update", "modify", "edit", "keep",
  "drop", "remove", "rewrite", "adjust", "tweak",
]);
const EN_LEADING_EDIT_TARGET_RE = /^(?:line\s+\d+|lowercase|uppercase|input\s+order)\b/i;
const EN_LEADING_COND_LINE_RE = /^(?:if|suppose)\s+line\s+\d+\b/i;

function hasEnLeadingContinuation(stripped: string): boolean {
  const normLowerTrimmed = normalizeLowerSpaces(stripped).trimStart();
  if (startsWithBoundedPhrase(normLowerTrimmed, EN_LEADING_CONTINUATION_PHRASES)) return true;
  if (EN_LEADING_COND_LINE_RE.test(normLowerTrimmed)) return true;
  const firstSpace = normLowerTrimmed.indexOf(" ");
  if (firstSpace === -1) return false;
  const firstWord = normLowerTrimmed.slice(0, firstSpace);
  return EN_LEADING_EDIT_VERBS.has(firstWord) && EN_LEADING_EDIT_TARGET_RE.test(normLowerTrimmed.slice(firstSpace + 1));
}

const ZH_CONTINUATION_ANAPHORA_PHRASES = [
  "这个", "那个", "这些", "那些", "它们", "上面", "刚才", "前面", "之前",
  "原来", "同样", "还要", "再把", "改成", "换成", "把它", "剔除后", "保留",
  "去掉", "加上", "基于此", "在此基础上", "怎么改", "如何改", "它",
] as const;

const ZH_CONTINUATION_ANAPHORA_PATTERNS: readonly RegExp[] = [
  /该(?:函数|接口|变量|字段|表格|结果|方案)/,
  /该(?:列表|数组|命令|公式|代码|规则)/,
  /[这那][个段些条里种样]/,
];

const ZH_LEADING_CONTINUATION_PREFIXES = [
  "那", "还", "再", "也", "改成", "换成", "接着", "继续", "要是", "把",
  "加上", "加入", "附上", "附带", "排除", "过滤", "去掉", "忽略", "跳过",
  "不含", "不包括", "不区分大小写", "忽略大小写", "倒序", "升序", "降序",
  "去重", "同时",
] as const;

const ZH_LEADING_CONTINUATION_PATTERNS: readonly RegExp[] = [
  /^另外[把给帮再要加]/,
  /^如果(?:把|要求|只要|[改换需要想只不是])/,
  /^第[一二三四五六七八九十\d]+[行步项个条]/,
  /^[只仅](?:保留|[留含列看查])/,
  /^按(?:降序|升序|时间|大小|字母|倒序|正序)/,
];

function hasZhLeadingContinuation(stripped: string): boolean {
  const trimmed = stripped.trimStart();
  return (
    startsWithAny(ZH_LEADING_CONTINUATION_PREFIXES, trimmed) ||
    matchesAny(ZH_LEADING_CONTINUATION_PATTERNS, trimmed)
  );
}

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

const EN_ELLIPTICAL_PREFIXES = [
  "what if", "how about", "and if", "or if", "same for", "same with", "make it", "without mutating",
  "case-insensitive", "case insensitive", "descending", "ascending", "reverse order",
  "ignore case", "no duplicate", "no duplicates",
  "if empty", "if null", "if none", "if missing", "if zero", "if negative", "if duplicate", "if tied",
  "when empty", "when null", "when none", "when missing", "when zero", "when negative", "when duplicate", "when tied",
  "try with", "try it with", "test with", "test it with", "run with", "run it with",
] as const;

const EN_ELLIPTICAL_FOLLOW_UP_PATTERNS: readonly RegExp[] = [
  /^\s*explain\s+why[.?]?\s*$/i,
  /^\s*explain\s+why\s+(?:this|that|it|they|those|these)\b/i,
  /^\s*why\s+did\s+(?:this|that|it|they|those|these)\b/i,
  /^\s*why\s+did\s+the\s+(?:above|previous|same|original|first|second|third|last)\b/i,
];

function isEnEllipticalFollowUp(stripped: string): boolean {
  const normLower = normalizeLowerSpaces(stripped).trimStart();
  if (startsWithAny(EN_ELLIPTICAL_PREFIXES, normLower)) return true;
  return matchesAny(EN_ELLIPTICAL_FOLLOW_UP_PATTERNS, stripped);
}

const ZH_ELLIPTICAL_LEAD_PREFIXES = [
  "遇到", "碰到", "若是", "假如", "当", "带", "含", "按",
  "多个", "多段", "忽略", "保留", "限制", "支持", "兼容",
] as const;

const ZH_ELLIPTICAL_LEAD_PATTERNS: readonly RegExp[] = [
  /^有(?:多个|重复|[空缺失负特殊]|空格)/,
  /^不(?:修改|区分|包含|[改变算计])/,
  /^空(?:数组|列表|字符串|值)/,
  /^换[成作用]/,
  /^加[上入个]/,
  /^去[掉除重]/,
  /^排[序列除]/,
];

const ZH_ELLIPTICAL_TAIL_RE = /(?:怎么办|怎么(?:处理|[改换取拿算写办]))[?？\s]*$/;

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
  const strippedLead = stripped.trimStart();
  if (
    trimmed.length <= 28 &&
    (startsWithAny(ZH_ELLIPTICAL_LEAD_PREFIXES, strippedLead) ||
      matchesAny(ZH_ELLIPTICAL_LEAD_PATTERNS, strippedLead) ||
      ZH_ELLIPTICAL_TAIL_RE.test(stripped))
  ) {
    return true;
  }
  return trimmed.length <= 48 && isEnEllipticalFollowUp(stripped);
}

const EN_ERROR_LABEL_LEAD_RE =
  /^\s*(?:[\w.-]+\s+){0,2}(?:[a-z]*Error|Exception|Traceback|FATAL|PANIC)\s*[:：]/i;

/** Detects explicit new-domain framing at the start of a user turn. */
export function hasNewTopicFrame(text: string): boolean {
  const stripped = stripCodeForLexicon(text);
  if (
    hasZhLeadingContinuation(stripped) ||
    hasEnLeadingContinuation(stripped) ||
    EN_ERROR_LABEL_LEAD_RE.test(stripped)
  ) {
    return false;
  }
  return matchesEnNewFrame(stripped) || matchesZhNewFrame(stripped);
}

/** Returns true when a message explicitly requests switching away from the prior topic. */
export function isExplicitTopicShift(text: string): boolean {
  const stripped = stripCodeForLexicon(text);
  const normLower = normalizeLowerSpaces(stripped);
  return (
    includesAny(EXPLICIT_TOPIC_SHIFT_PHRASES_EN, normLower) ||
    includesAny(EXPLICIT_TOPIC_SHIFT_PHRASES_ZH, stripped) ||
    hasWindowedMatch(stripped, ["换个"], ZH_STOP_CHARS, 8, ["话题", "主题", "问题", "任务"])
  );
}

function isInDefSkipSet(word: string, set: ReadonlySet<string>): boolean {
  if (set.has(word)) return true;
  if (set.has(lightweightEnStem(word))) return true;
  if (word.endsWith("s") && word.length > 3 && set.has(word.slice(0, -1))) return true;
  return false;
}

const EN_DEF_ANAPHORA_MARKERS = new Set(["original", "previous", "above", "same"]);
const EN_CATAPHORIC_OF_RE = /^\s+of\s+([a-z]+)/i;

function extractLowerStems(text: string): Set<string> {
  return new Set((text.match(/[a-z][a-z0-9_-]{2,}/g) ?? []).map(lightweightEnStem));
}

function isCataphoricOf(afterNoun: string): boolean {
  const match = EN_CATAPHORIC_OF_RE.exec(afterNoun);
  return match !== null && !EN_CATAPHORIC_DEICTIC.has(match[1].toLowerCase());
}

function matchesDefiniteNoun1(
  noun1: string,
  afterNoun1: string,
  priorStems: ReadonlySet<string>,
): boolean {
  if (!noun1) return false;
  if (EN_DEF_ANAPHORA_MARKERS.has(noun1)) return true;
  return (
    !isCataphoricOf(afterNoun1) &&
    !isInDefSkipSet(noun1, EN_NON_ANAPHORIC_DEF_NOUNS) &&
    priorStems.has(lightweightEnStem(noun1))
  );
}

function matchesDefiniteNoun2(
  noun2: string,
  afterFull: string,
  priorUserStems: ReadonlySet<string>,
): boolean {
  if (!noun2) return false;
  return (
    !isCataphoricOf(afterFull) &&
    !isInDefSkipSet(noun2, EN_NON_ANAPHORIC_DEF_NOUNS) &&
    !isInDefSkipSet(noun2, EN_DEF_NP_SECOND_SKIP) &&
    priorUserStems.has(lightweightEnStem(noun2))
  );
}

function hasDefinitePriorNoun(stripped: string, recentExchanges?: readonly BriefMessageRef[]): boolean {
  if (!recentExchanges || recentExchanges.length === 0) return false;
  const recent = recentExchanges.slice(-4);
  const priorText = recent.map((m) => m.text.toLowerCase()).join(" ");
  if (!priorText) return false;
  const priorStems = extractLowerStems(priorText);
  const priorUserStems = extractLowerStems(
    recent.filter((m) => m.role === "user").map((m) => m.text.toLowerCase()).join(" "),
  );
  EN_DEF_NP_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = EN_DEF_NP_RE.exec(stripped)) !== null) {
    const rawNoun1 = match[1] ?? "";
    const afterFullPos = match.index + match[0].length;
    const afterFull = stripped.slice(afterFullPos, afterFullPos + 48);
    const afterNoun1Pos = rawNoun1
      ? match.index + match[0].indexOf(rawNoun1, 3) + rawNoun1.length
      : -1;
    const afterNoun1 = afterNoun1Pos >= 0 ? stripped.slice(afterNoun1Pos, afterNoun1Pos + 48) : "";
    if (
      matchesDefiniteNoun1(rawNoun1.toLowerCase(), afterNoun1, priorStems) ||
      matchesDefiniteNoun2(match[2]?.toLowerCase() ?? "", afterFull, priorUserStems)
    ) {
      EN_DEF_NP_RE.lastIndex = 0;
      return true;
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
  const normLower = normalizeLowerSpaces(stripped);
  const newFrame = hasNewTopicFrame(trimmed);
  const hasAnaphora =
    hasAnyBoundedPhrase(normLower, EN_CONTINUATION_ANAPHORA_PHRASES) ||
    hasEnLeadingContinuation(stripped) ||
    includesAny(ZH_CONTINUATION_ANAPHORA_PHRASES, stripped) ||
    matchesAny(ZH_CONTINUATION_ANAPHORA_PATTERNS, stripped) ||
    hasZhLeadingContinuation(stripped) ||
    hasPositionalPriorRef(stripped, recentExchanges) ||
    hasDefinitePriorNoun(stripped, recentExchanges);
  const vetoAutoFresh = hasAnaphora && !newFrame;
  return { hasAnaphora, hasNewFrame: newFrame, explicitShift: false, vetoAutoFresh };
}

const SPEC_SIGNATURE_RE = /\b[A-Za-z_]\w*\s*\([^()\n]{0,80}\)\s*(?:->|[:{])/;
const SPEC_PLAIN_FN_EN_RE =
  /\b(?:implement|write|create|build|define|function)\s+`?[a-z_]\w*\s*\([^()\n]{1,80}\)`?/i;
const SPEC_PLAIN_FN_ZH_RE = /(?:实现|编写|写出)\s+`?[a-z_]\w*\s*\([^()\n]{1,80}\)`?/i;

function hasSpecPlainFn(text: string): boolean {
  return SPEC_PLAIN_FN_EN_RE.test(text) || SPEC_PLAIN_FN_ZH_RE.test(text);
}
const SPEC_BARE_EXTS = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "go", "rs",
  "java", "sql", "json", "yaml", "yml", "css", "html", "sh", "toml",
]);

function hasBareFileExt(text: string): boolean {
  const lower = text.toLowerCase();
  let from = 1;
  while (from < lower.length - 1) {
    const dot = lower.indexOf(".", from);
    if (dot === -1 || dot >= lower.length - 1) return false;
    if (isWordCharAt(lower, dot - 1) || lower[dot - 1] === "-") {
      let extEnd = dot + 1;
      while (extEnd < lower.length && isWordCharAt(lower, extEnd)) extEnd += 1;
      if (SPEC_BARE_EXTS.has(lower.slice(dot + 1, extEnd))) return true;
    }
    from = dot + 1;
  }
  return false;
}

const SPEC_SLASH_SEG_TAIL_RE = /^[\w.-]+\.[a-z\d]{1,8}/i;
const SPEC_PATH_CHAR_RE = /^[\w./-]+$/i;

function hasSlashFilePath(text: string): boolean {
  let i = 0;
  while (i < text.length) {
    if (!SPEC_PATH_CHAR_RE.test(text[i])) {
      i += 1;
      continue;
    }
    const start = i;
    while (i < text.length && SPEC_PATH_CHAR_RE.test(text[i])) i += 1;
    const run = text.slice(start, i);
    if (!run.includes("/")) continue;
    const parts = run.split("/");
    for (let j = 1; j < parts.length; j += 1) {
      if (parts[j - 1].length > 0 && SPEC_SLASH_SEG_TAIL_RE.test(parts[j])) {
        return true;
      }
    }
  }
  return false;
}

function hasSpecPath(text: string): boolean {
  return hasSlashFilePath(text) || hasBareFileExt(text);
}

const SPEC_ERROR_RE = /\b(?:[A-Za-z]*Error|Exception|Traceback|FATAL|PANIC)\b[:：\s]/;
const SPEC_FORMAT_EN_PHRASES = [
  "return just", "return only",
  "just code", "just sql", "just command", "just fix", "just formula", "just snippet", "just line",
  "just the code", "just the sql", "just the command", "just the fix",
  "just the formula", "just the snippet", "just the line",
  "only code", "only sql", "only command", "only fix", "only formula", "only one-line", "only one line",
  "only the code", "only the sql", "only the command", "only the fix",
  "only the formula", "only the one-line", "only the one line",
  "one-line fix", "one line fix",
] as const;
const SPEC_FORMAT_FN_RE = /\b(?:standalone|pure)\s+(?:\w+\s+)?function\b/i;
const SPEC_FORMAT_ZH_PATTERNS: readonly RegExp[] = [
  /只(?:返回|输出|[给要回])出?\s*(?:代码|sql|命令|一行|结果)/i,
  /只(?:返回|输出|[给要回])出?\s*(?:修复|公式|答案|一[句段行])/i,
  /仅(?:返回|输出|给)\s*(?:代码|sql|命令|结果|公式|一行)/i,
];

function hasSpecFormat(text: string): boolean {
  return (
    text.includes("纯函数") ||
    hasAnyBoundedPhrase(normalizeLowerSpaces(text), SPEC_FORMAT_EN_PHRASES) ||
    SPEC_FORMAT_FN_RE.test(text) ||
    matchesAny(SPEC_FORMAT_ZH_PATTERNS, text)
  );
}

const SPEC_EXAMPLE_EN_PHRASES = [
  "assert", "expect", "example output", "test with", "tiny test", "given input", "sample input",
] as const;
const SPEC_EXAMPLE_ZH_PHRASES = ["断言", "示例", "测试用例"] as const;

function hasSpecExample(text: string): boolean {
  return (
    hasAnyBoundedPhrase(normalizeLowerSpaces(text), SPEC_EXAMPLE_EN_PHRASES) ||
    includesAny(SPEC_EXAMPLE_ZH_PHRASES, text) ||
    hasWindowedMatch(text, ["附上"], LINE_STOP_CHARS, 16, ["断言", "测试", "示例"])
  );
}

const SPEC_SQL_WORDS = [
  "select", "update", "insert", "delete", "from", "where", "count", "sum", "avg",
] as const;
const SPEC_METHOD_CALL_PREFIX_RE = /^\.\s*[a-z_]+\(/i;

function hasPathCall(lowerText: string): boolean {
  let from = 0;
  while (from < lowerText.length) {
    const open = lowerText.indexOf("path(", from);
    if (open === -1) return false;
    const argStart = open + 5;
    if (argStart >= lowerText.length) return false;
    if (lowerText[argStart] !== ")" && lowerText.includes(")", argStart)) {
      return true;
    }
    from = argStart + 1;
  }
  return false;
}

function hasBracketMethodCall(lowerText: string): boolean {
  let from = 0;
  while (from < lowerText.length) {
    const open = lowerText.indexOf("[", from);
    if (open === -1) return false;
    const close = lowerText.indexOf("]", open + 1);
    if (close === -1) return false;
    if (close > open + 1 && SPEC_METHOD_CALL_PREFIX_RE.test(lowerText.slice(close + 1, close + 65))) {
      return true;
    }
    from = close + 1;
  }
  return false;
}

function hasSpecExpr(text: string): boolean {
  const lower = text.toLowerCase();
  return hasAnyBoundedPhrase(lower, SPEC_SQL_WORDS) || hasPathCall(lower) || hasBracketMethodCall(lower);
}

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
  const hasSignatureOrTypes = SPEC_SIGNATURE_RE.test(text) || hasSpecPlainFn(text);
  const hasErrorOrTrace = SPEC_ERROR_RE.test(text);
  const hasExplicitFormat = hasSpecFormat(text);
  const hasConcreteExampleOrTest = hasSpecExample(text);
  const hasPath = hasSpecPath(text);
  const hasExpr = hasSpecExpr(text);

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

const CODE_SPAN_PUNCT_RE = /[(){}=;]/;
const CODE_SPAN_OP_RE = /=>|->|[+\-*]=/;
const CODE_SPAN_SQL_WORDS = ["select", "update", "insert", "delete", "from", "where"] as const;

function hasNonEmptyBracketSpan(text: string): boolean {
  let from = 0;
  while (from < text.length) {
    const open = text.indexOf("[", from);
    if (open === -1) return false;
    const close = text.indexOf("]", open + 1);
    if (close === -1) return false;
    if (close > open + 1) return true;
    from = close + 1;
  }
  return false;
}

/** Returns true when a prompt contains a fenced code block or inline backtick span with actual code syntax (not bare filenames, endpoints, or CLI flags). */
export function hasConcreteCodeExpression(text: string): boolean {
  if (text.includes("```") && /```[\s\S]*?```/.test(text)) return true;
  INLINE_CODE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INLINE_CODE_RE.exec(text)) !== null) {
    const inner = match[0].slice(1, -1);
    if (
      CODE_SPAN_PUNCT_RE.test(inner) ||
      CODE_SPAN_OP_RE.test(inner) ||
      hasAnyBoundedPhrase(inner.toLowerCase(), CODE_SPAN_SQL_WORDS) ||
      hasNonEmptyBracketSpan(inner)
    ) {
      INLINE_CODE_RE.lastIndex = 0;
      return true;
    }
  }
  INLINE_CODE_RE.lastIndex = 0;
  return false;
}

const EN_CREATION_PHRASES = [
  "add", "build", "build out", "build up", "create", "implement", "scaffold", "refactor",
  "extract", "package", "migrate", "integrate", "set up", "hook up",
  "plug into", "plug it into", "plug this into", "plug that into",
  "connect to", "connect it to", "connect this to", "connect that to",
  "adapt for", "adapt to", "adapt it for", "adapt it to", "adapt this for", "adapt this to",
  "adapt that for", "adapt that to",
  "put into", "put it into", "put this into", "put that into", "put them into", "put these into", "put those into",
  "move into", "move it into", "move this into", "move that into", "move them into", "move these into", "move those into",
  "expose as", "expose it as", "expose this as", "expose that as", "expose them as",
  "promote to", "promote it to", "promote this to", "promote that to", "promote them to",
  "wrap in", "wrap into", "wrap as", "wrap it in", "wrap it into", "wrap it as",
  "wrap this in", "wrap this into", "wrap this as", "wrap that in", "wrap that into", "wrap that as",
  "clean up", "clean it up", "clean this up", "clean that up", "clean them up",
  "split out", "split it out", "split this out", "split that out",
  "pull out", "pull it out", "pull this out", "pull that out",
  "share across", "share with", "share it across", "share it with", "share this across", "share this with", "share that across", "share that with",
  "reuse across", "reuse in", "reuse it across", "reuse it in", "reuse this across", "reuse this in", "reuse that across", "reuse that in",
  "fix", "debug", "patch", "troubleshoot", "redesign", "rewrite", "wire up", "support",
  "automate", "schedule", "deploy", "ship", "sync", "notify", "alert", "monitor",
  "upgrade", "extend", "expand", "speed up", "optimize", "improve", "organize", "streamline",
  "generalize", "standardize", "centralize", "modularize",
  "roll out", "spin up", "stand up", "investigate and fix", "look into", "sort out",
  "resolve", "remediate", "harden", "productionize", "publish",
] as const;

const EN_CREATION_TURN_RE = /\b(?:turn|convert)\s+(?:it|this|that|these|those|the\s+\w+)\s+into\b/i;
const EN_CREATION_MAKE_VERBS = new Set([
  "work", "run", "usable", "configurable", "automated", "production-ready", "production ready",
  "general", "generic", "shared", "reusable",
]);
const EN_CREATION_OBJ_WORDS = new Set(["it", "this", "that", "them"]);
const EN_CREATION_WANT_VERBS = [
  "add", "build", "create", "set up", "make", "have", "turn", "automate",
  "integrate", "migrate", "sync", "export", "send", "track", "monitor", "schedule",
  "ship", "deploy", "roll out", "move", "extract", "share", "reuse", "clean",
  "fix", "debug", "improve", "speed up",
] as const;
const EN_CREATION_NEED_VERBS = [
  "add", "build", "create", "set up", "make", "have", "turn", "automate",
  "integrate", "migrate", "sync", "export", "send", "track", "monitor", "schedule",
  "ship", "deploy", "fix", "debug", "improve", "speed up",
] as const;
const EN_CREATION_NEED_NOUNS = [
  "way to", "new", "shared", "common", "reusable", "automated",
  "daily", "weekly", "monthly", "scheduled", "internal", "custom",
] as const;
const EN_CREATION_MAKE_LEAD_RE = /\bmake\s+(?:an?|this|that|it|our|my)\s+/gi;
const EN_CREATION_MAKE_NOUNS = new Set([
  "shared", "reusable", "generic", "common", "modular", "configurable", "production-ready",
  "tool", "script", "module", "service", "report", "dashboard", "pipeline", "cli",
  "app", "system", "portal", "workflow", "feature",
]);

function hasMakeVerbTarget(rest: string): boolean {
  const words = rest.slice(0, 64).split(" ", 4);
  const w0 = trimNonWord(words[0] ?? "");
  const w1 = trimNonWord(words[1] ?? "");
  if (EN_CREATION_MAKE_VERBS.has(w0) || (EN_CREATION_OBJ_WORDS.has(w0) && EN_CREATION_MAKE_VERBS.has(w1))) {
    return true;
  }
  if (w0 === "production" && w1 === "ready") return true;
  const w2 = trimNonWord(words[2] ?? "");
  return EN_CREATION_OBJ_WORDS.has(w0) && w1 === "production" && w2 === "ready";
}

function hasMakeNounTarget(normLower: string): boolean {
  EN_CREATION_MAKE_LEAD_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = EN_CREATION_MAKE_LEAD_RE.exec(normLower)) !== null) {
    const start = match.index + match[0].length;
    const rest = normLower.slice(start, start + 64);
    const words = (rest.startsWith("new ") ? rest.slice(4) : rest).split(" ", 3);
    const w0 = trimNonWord(words[0] ?? "");
    const w1 = trimNonWord(words[1] ?? "");
    if (EN_CREATION_MAKE_NOUNS.has(w0) || (w0 === "production" && w1 === "ready")) {
      EN_CREATION_MAKE_LEAD_RE.lastIndex = 0;
      return true;
    }
  }
  EN_CREATION_MAKE_LEAD_RE.lastIndex = 0;
  return false;
}

function hasEnCreationComposite(normLower: string): boolean {
  if (EN_CREATION_TURN_RE.test(normLower)) return true;
  if (
    hasTwoPartBoundedPhrase(normLower, ["want", "want to"], EN_CREATION_WANT_VERBS) ||
    hasTwoPartBoundedPhrase(normLower, ["need", "need to"], EN_CREATION_NEED_VERBS) ||
    hasTwoPartBoundedPhrase(normLower, ["need a", "need an"], EN_CREATION_NEED_NOUNS)
  ) {
    return true;
  }
  const makeRe = /\bmake\s+/gi;
  let match: RegExpExecArray | null;
  while ((match = makeRe.exec(normLower)) !== null) {
    const start = match.index + match[0].length;
    if (hasMakeVerbTarget(normLower.slice(start, start + 64))) return true;
  }
  return hasMakeNounTarget(normLower);
}

const ZH_CREATION_PHRASES = [
  "排查并修", "排查一下", "排查下", "定位并修", "定位一下", "定位下",
  "处理一下", "处理下", "解决一下", "解决下", "修个", "帮我看看",
  "修复", "修一下", "修好", "重构", "搭建", "开发", "实现", "构建",
  "改造", "迁移", "升级", "配置", "部署", "上线", "整理", "梳理一下",
  "抽成", "封装", "接入", "接上", "对接", "打通", "集成", "新增",
  "加个", "加一个", "加上", "补个", "补一个", "补上", "补齐", "补全",
  "建个", "建一个", "出份", "出一份", "出个", "翻新", "做个", "做一个",
  "搞个", "搞一个", "搞定", "弄个", "弄一个", "弄一下", "改一下",
  "优化", "完善", "改进", "自动化", "通用化", "标准化", "模块化", "组件化",
  "定时跑", "自动跑", "自动发", "批量处理", "同步到", "导出到", "推送到", "发到",
  "沉淀", "抽象", "提炼", "拆分", "拆成", "独立出", "独立成", "独立为",
  "改为公共", "改为通用", "改为共享", "改为可复用",
  "改成公共", "改成通用", "改成共享", "改成可复用",
  "大家都能用", "做成", "变成",
  "写个公共", "写个通用", "写个共享", "写个可复用",
] as const;

const ZH_CREATION_PATTERNS: readonly RegExp[] = [
  /想(?:迁移|升级|优化|自动化|[把做加搭改搞弄接建整抽封])/,
  /需要(?:一个|一套|[把做加搭改搞弄接建整抽封])/,
  /帮忙(?:迁移|优化|处理|排查|[做加改修查看搭写整搞弄接])/,
  /帮(?:我们|我)?(?:排查下|定位下|处理下|解决下|[看查改修做加写调搞弄理]下)/,
  /帮(?:我们|我)(?:优化|改造|升级|迁移|自动化|[把做加搭改搞弄接建整抽封修排])/,
  /复用[到在给]/,
  /给(?:团队|大家)用/,
  /给其他(?:项目|脚本|服务|同学|同事)用/,
  /给各个?(?:服务|项目|脚本|仓库)用/,
];

const ZH_CREATION_WRITE_SUFFIXES = [
  "应用", "系统", "服务", "接口", "工具", "模块", "脚本", "报表", "看板", "功能", "流程", "任务", "机器人",
] as const;

function crossPhrases(prefixes: readonly string[], nouns: readonly string[]): string[] {
  const out: string[] = [];
  for (const prefix of prefixes) {
    for (const noun of nouns) out.push(`${prefix} ${noun}`);
  }
  return out;
}

const EN_BROAD_DELIVERABLE_PHRASES: readonly string[] = [
  "dashboard", "dashboards", "portal", "portals", "platform", "platforms",
  "workflow", "workflows", "pipeline", "pipelines", "scheduler", "schedulers",
  "notification", "notifications", "alerting", "integration", "integrations",
  "webhook", "webhooks", "automation", "onboarding",
  "billing system", "billing pipeline", "web app", "full web app", "cli tool",
  ...crossPhrases(
    ["shared", "common", "reusable", "generic", "public"],
    [
      "module", "modules", "library", "package", "packages", "tool", "tools", "script", "scripts",
      "helper", "helpers", "util", "utils", "utility", "component", "components",
      "service", "services", "version", "versions", "wrapper", "wrappers",
      "plugin", "plugins", "cli", "workflow", "workflows", "pipeline", "pipelines",
    ],
  ),
  ...crossPhrases(
    ["automated"],
    [
      "job", "jobs", "task", "tasks", "script", "scripts", "sync", "syncs",
      "report", "reports", "digest", "digests", "workflow", "workflows", "pipeline", "pipelines",
    ],
  ),
  ...crossPhrases(["internal", "admin"], ["tool", "portal", "app", "dashboard", "panel"]),
  ...crossPhrases(["daily", "weekly", "monthly"], ["report", "reports", "digest", "digests", "sync", "syncs", "job", "jobs"]),
  ...crossPhrases(["batch"], ["job", "jobs", "script", "scripts", "processor", "processors", "exporter", "exporters", "importer", "importers"]),
];

const ZH_BROAD_DELIVERABLE_PHRASES = [
  "系统", "平台", "门户", "后台", "管理端", "看板", "大盘", "工作流", "流水线", "脚手架", "命令行工具",
  "周报", "日报", "月报",
] as const;

const ZH_BROAD_DELIVERABLE_PATTERNS: readonly RegExp[] = [
  /(?:公共|通用|共享|可复用)(?:工具库|工具包|模块|工具|脚本|服务|组件|版本|插件|函数|[库包])/,
  /定时(?:任务|脚本|同步|导出|推送|巡检|报表|汇总|跑)/,
  /自动(?:化|同步|导出|推送|汇总|巡检|[跑发])/,
  /批量(?:处理|导入|导出|同步|脚本|工具)/,
  /(?:通知|告警|审批|权限|报表)(?:功能|系统|模块|流程|工具)/,
];

/** Detects broad multi-part engineering deliverables on non-code prose (never bare lookup terms). */
export function hasBroadDeliverableCue(text: string): boolean {
  const stripped = stripCodeForLexicon(text);
  return (
    hasAnyBoundedPhrase(normalizeLowerSpaces(stripped), EN_BROAD_DELIVERABLE_PHRASES) ||
    includesAny(ZH_BROAD_DELIVERABLE_PHRASES, stripped) ||
    matchesAny(ZH_BROAD_DELIVERABLE_PATTERNS, stripped)
  );
}

const EN_PKG_PREFIX_SHARED = [
  "turn", "convert", "extract", "package", "wrap", "split", "pull", "move", "promote", "put",
  "generalize", "standardize", "centralize", "modularize", "refactor", "bundle", "expose", "make",
] as const;
const EN_PKG_SUFFIX_SHARED = [
  "shared", "common", "reusable", "generic", "public", "central", "modular", "unified",
  "team-wide", "team wide", "cross-project", "cross-repo", "cross-service", "cross-team",
  "library", "libraries", "package", "packages", "module", "modules", "toolkit", "toolkits",
  "utility", "utilities", "util", "utils", "helper", "helpers", "wrapper", "wrappers",
  "plugin", "plugins", "extension", "extensions", "cli", "tool", "tools",
  "framework", "frameworks", "template", "templates", "sdk", "component", "components",
  "version", "versions",
] as const;

const EN_PKG_PREFIX_AUTO = [
  "turn", "convert", "wire", "hook", "plug", "adapt", "expand", "extend",
  "upgrade", "automate", "schedule", "productionize", "make",
] as const;
const EN_PKG_SUFFIX_AUTO = [
  "automated", "automatically", "scheduled", "daily", "weekly", "monthly", "hourly", "nightly",
  "cron", "background", "batch", "cli", "command-line", "command line",
  "production-ready", "production ready", "end-to-end", "end to end", "configurable",
  "workflow", "workflows", "pipeline", "pipelines", "job", "jobs", "service", "services",
  "integration", "integrations", "webhook", "webhooks", "bot", "bots",
  "alert", "alerts", "notification", "notifications", "monitoring",
  "multi-user", "multi-tenant", "multi-region", "multi-repo", "multi-service",
  "multi-project", "multi-env", "multi-team", "multi-file", "multi-script",
] as const;

const EN_PKG_WORK_FOR = [
  "work for our other", "work for the other", "work for other",
  "work for our multiple", "work for multiple", "work for our all", "work for all",
  "work for our several", "work for several", "work for our every", "work for every",
  "work for our team", "work for the team", "work for team",
  "work across our other", "work across the other", "work across other",
  "work across our multiple", "work across multiple", "work across our all", "work across all",
  "work across our several", "work across several", "work across our every", "work across every",
  "work across our team", "work across the team", "work across team",
] as const;

const EN_PKG_SHARE_TARGETS = [
  "across", "in multiple", "for other",
  "with team", "with the team", "with our team",
  "with everyone", "with the everyone", "with our everyone",
  "with other projects", "with other repos", "with other services", "with other scripts", "with other teams",
  "with the other projects", "with the other repos", "with the other services", "with the other scripts", "with the other teams",
  "with our other projects", "with our other repos", "with our other services", "with our other scripts", "with our other teams",
] as const;

const EN_PKG_SHARED_VERSION_PHRASES = [
  "shared version", "shared versions", "common version", "common versions",
  "reusable version", "reusable versions", "public version", "public versions",
] as const;

const ZH_PKG_SHARED_PREFIXES = [
  "抽", "抽取", "抽离", "提炼", "抽象", "封装", "整理", "重构",
  "拆", "拆分", "沉淀", "改成", "改为", "做成", "变成", "写个", "弄成", "搞成",
] as const;
const ZH_PKG_SHARED_SUFFIXES = [
  "公共", "通用", "共享", "可复用", "统一", "标准化", "模块化", "组件化",
  "工具库", "工具包", "工具函数", "工具脚本", "模块", "库", "包", "组件",
  "脚手架", "服务", "模板", "插件", "接口", "版本",
] as const;

const ZH_PKG_AUTO_PREFIXES = [
  "改成", "改为", "做成", "变成", "升级成", "扩展成", "封装成", "抽成", "整理成", "写成", "弄成", "接成", "接入",
] as const;
const ZH_PKG_AUTO_SUFFIXES = [
  "定时", "自动", "批量", "命令行", "工作流", "流水线", "可配置", "生产可用",
  "正式版", "完整版", "服务", "脚本", "工具", "告警", "通知", "监控", "同步", "导出", "推送",
] as const;

const ZH_PKG_PHRASES = [
  "定时跑", "自动跑", "自动发", "批量处理", "跨项目", "多项目", "多服务", "多环境",
  "给业务方用", "大家都能用", "公共版本", "通用版本", "共享版本",
] as const;

const ZH_PKG_TEAM_AUDIENCE_PATTERNS: readonly RegExp[] = [
  /[让给供](?:团队|大家)/g,
  /[让给供]其他(?:项目|脚本|服务|同学|同事|仓库)/g,
  /[让给供](?:各个?|多个?)(?:服务|项目|脚本|仓库)/g,
];
const ZH_PKG_TEAM_ACTION_RE = /^都?能?(?:复用|共享|调用|用)/;
const ZH_PKG_REUSE_RE = /复用[到在给](?:其他|多个|各)/;

function hasZhPkgTeamUse(text: string): boolean {
  if (ZH_PKG_REUSE_RE.test(text)) return true;
  for (const re of ZH_PKG_TEAM_AUDIENCE_PATTERNS) {
    re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(text)) !== null) {
      const afterPos = match.index + match[0].length;
      if (ZH_PKG_TEAM_ACTION_RE.test(text.slice(afterPos, afterPos + 8))) {
        re.lastIndex = 0;
        return true;
      }
    }
  }
  return false;
}

/** Detects EN+ZH cues for packaging prior logic into a shared, reusable, team-wide, or multi-script module/tool (never bare refactor on a concrete function). */
export function isPackagingOrSharedRefactor(text: string): boolean {
  const stripped = stripCodeForLexicon(text);
  const normLower = normalizeLowerSpaces(stripped);
  if (
    hasAnyBoundedPhrase(normLower, EN_PKG_SHARED_VERSION_PHRASES) ||
    hasWindowedEnPhrases(normLower, EN_PKG_PREFIX_SHARED, 64, EN_PKG_SUFFIX_SHARED) ||
    hasWindowedEnPhrases(normLower, EN_PKG_PREFIX_AUTO, 64, EN_PKG_SUFFIX_AUTO) ||
    hasWindowedEnPhrases(normLower, ["make", "have"], 30, EN_PKG_WORK_FOR) ||
    hasWindowedEnPhrases(normLower, ["share", "reuse"], 36, EN_PKG_SHARE_TARGETS)
  ) {
    return true;
  }
  return (
    includesAny(ZH_PKG_PHRASES, stripped) ||
    hasZhPkgTeamUse(stripped) ||
    hasWindowedMatch(stripped, ZH_PKG_SHARED_PREFIXES, ZH_STOP_CHARS, 20, ZH_PKG_SHARED_SUFFIXES) ||
    hasWindowedMatch(stripped, ZH_PKG_AUTO_PREFIXES, ZH_STOP_CHARS, 20, ZH_PKG_AUTO_SUFFIXES)
  );
}

/** Detects broad bilingual creation, refactoring, packaging, or modification intent. */
export function hasCreationOrChangeIntent(text: string): boolean {
  const sanitized = stripCodeForLexicon(text).replace(
    /\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g,
    " [HTTP_METHOD] ",
  );
  const normLower = normalizeLowerSpaces(sanitized);
  return (
    hasAnyBoundedPhrase(normLower, EN_CREATION_PHRASES) ||
    hasEnCreationComposite(normLower) ||
    includesAny(ZH_CREATION_PHRASES, sanitized) ||
    matchesAny(ZH_CREATION_PATTERNS, sanitized) ||
    hasWindowedMatch(sanitized, ["写个", "写一个"], ZH_BANG_STOP_CHARS, 24, ZH_CREATION_WRITE_SUFFIXES)
  );
}

const EN_PRIVATE_OWNER_NOUNS = [
  "team", "ops", "eng", "engineering", "product", "sales", "support", "finance", "analytics", "data",
  "infra", "devops", "ci", "cd", "deploy", "checkout", "login", "signup", "search", "export",
  "import", "sync", "report", "cron", "worker", "job", "queue", "cache", "api", "endpoint",
  "server", "site", "store", "shop", "mobile", "web", "desktop", "client", "tool", "cli",
  "workflow", "stack", "env", "environment", "repo", "repository", "app", "application", "codebase", "project",
  "script", "dashboard", "service", "backend", "frontend", "portal", "admin", "cluster", "pipeline", "database",
  "db", "prod", "staging", "user", "customer", "company", "org", "organization",
] as const;

const EN_PRIVATE_CONTEXT_PHRASES = [
  "this repo", "our side",
  "in prod", "in production", "in staging", "in ci", "in our repo",
  "in this project", "in the app", "in the backend", "in the frontend",
  "for ops team", "for product team", "for sales team", "for support team",
  "for finance team", "for marketing team", "for business team", "for eng team", "for engineering team",
  "for the ops team", "for the product team", "for the sales team", "for the support team",
  "for the finance team", "for the marketing team", "for the business team", "for the eng team", "for the engineering team",
  "to slack", "to email", "to teams", "to discord", "to jira", "to linear", "to notion", "to webhook",
  "the team", "the company", "the org", "the prod", "the production", "the staging",
  "the admin", "the portal", "the backend", "the frontend", "the dashboard", "the codebase",
  "the repo", "the workspace",
  "for everyone", "for the group",
  "for other teams", "for other projects", "for other repos", "for other services", "for other scripts",
  "across our repos", "across our services", "across our projects", "across our scripts", "across our teams", "across our apps",
  "across the repos", "across the services", "across the projects", "across the scripts", "across the teams", "across the apps",
  "across multiple repos", "across multiple services", "across multiple projects", "across multiple scripts", "across multiple teams", "across multiple apps",
  "across all repos", "across all services", "across all projects", "across all scripts", "across all teams", "across all apps",
] as const;

const EN_PRIVATE_OWNER_NOUN_SET = new Set<string>(EN_PRIVATE_OWNER_NOUNS);

function isOwnedPrivateNounAt(normLower: string, idx: number, ownerLen: number): boolean {
  if (isWordCharAt(normLower, idx - 1)) return false;
  const start = idx + ownerLen + 1;
  const match = /^([a-z]+)/.exec(normLower.slice(start, start + 24));
  if (!match) return false;
  const word = match[1];
  const singular = word.endsWith("s") ? word.slice(0, -1) : word;
  return EN_PRIVATE_OWNER_NOUN_SET.has(word) || EN_PRIVATE_OWNER_NOUN_SET.has(singular);
}

function hasEnOwnedPrivateNoun(normLower: string): boolean {
  for (const owner of ["our", "my"]) {
    const token = `${owner} `;
    let from = 0;
    while (from < normLower.length) {
      const idx = normLower.indexOf(token, from);
      if (idx === -1) break;
      if (isOwnedPrivateNounAt(normLower, idx, owner.length)) return true;
      from = idx + token.length;
    }
  }
  return false;
}

const ZH_PRIVATE_CONTEXT_PHRASES = [
  "我们", "咱们", "公司", "团队", "组里", "部门", "内部", "业务方", "业务侧", "业务线", "业务系统",
  "运营", "客服", "同事", "同学", "测试环境", "测试服", "预发", "正式环境", "管理端", "工作台",
  "客户端", "服务端", "仓库里", "代码里", "服务里", "系统里", "群里", "发群", "发邮件", "发飞书",
  "发钉钉", "真实数据", "后台", "线上", "生产环境", "项目里", "我这边", "这边", "网站", "官网",
  "小程序", "列表页", "详情页", "表单", "弹窗", "用户反馈", "客户反馈", "上线后", "发布后", "发版后",
  "现网", "灰度", "工单", "报障",
] as const;

const ZH_PRIVATE_CONTEXT_PATTERNS: readonly RegExp[] = [
  /各个?(?:服务|项目|脚本|仓库|端)/,
  /(?:其他|几个)(?:项目|脚本|服务|模块|团队|仓库)/,
  /现有(?:工程|项目|脚本|代码|接口|系统)/,
];

/** Detects references to external/private context not provided in the prompt. */
export function hasPrivateContextRef(text: string): boolean {
  const stripped = stripCodeForLexicon(text);
  const normLower = normalizeLowerSpaces(stripped);
  return (
    hasEnOwnedPrivateNoun(normLower) ||
    hasAnyBoundedPhrase(normLower, EN_PRIVATE_CONTEXT_PHRASES) ||
    includesAny(ZH_PRIVATE_CONTEXT_PHRASES, stripped) ||
    matchesAny(ZH_PRIVATE_CONTEXT_PATTERNS, stripped)
  );
}

const ZH_MISSING_REPRO_PHRASES = [
  "偶尔", "间歇", "随机", "有时", "时不时", "动不动", "老是", "经常", "总是", "频繁",
  "莫名其妙", "无缘无故", "卡死", "卡住", "无响应", "点完没反应", "点了没反应", "没反应",
  "点不了", "保存不了", "提交不了", "加载不出", "导不出", "发不出", "打不开", "登不上",
  "连不上", "不好使", "对不上", "不同步", "漏发", "丢数据", "丢消息", "不生效", "抽风",
  "失灵", "不稳定", "慢得很", "越来越慢", "变慢", "特别慢", "很慢", "响应慢", "加载慢",
  "打开慢", "转圈", "一直加载", "不跳转", "刷不出", "显示空白", "样式乱了", "闪退", "掉线",
  "收不到", "查不到", "搜不出", "导出失败", "上传失败", "提交失败", "保存失败", "重复提交",
  "数据不对", "数字不对", "统计不对", "漏了", "没更新", "不刷新", "没触发", "没跑", "没执行",
  "说不上来", "时好时坏",
] as const;

const EN_MISSING_REPRO_PHRASES = [
  "occasionally", "intermittent", "intermittently", "randomly", "sometimes", "flaky",
  "break", "breaks", "sluggish", "lag", "laggy", "lags", "lagging",
  "stop responding", "stops responding", "stop working", "stops working",
  "unresponsive", "hang sometimes", "hangs sometimes",
  "doesn't work sometimes", "doesnt work sometimes",
  "not saving", "not loading", "not updating", "not syncing",
  "not firing", "not triggering", "not sending", "not showing",
  "keep failing", "keeps failing", "keep hanging", "keeps hanging",
  "keep freezing", "keeps freezing", "keep timing out", "keeps timing out",
  "keep crashing", "keeps crashing", "keep breaking", "keeps breaking",
  "keep dropping", "keeps dropping", "keep stalling", "keeps stalling",
  "act weird", "acts weird", "act up", "acts up",
  "feel slow", "feels slow", "feel broken", "feels broken", "feel wrong", "feels wrong", "feel off", "feels off",
  "every now and then", "once in a while", "sporadic", "sporadically",
  "not working right", "not working properly", "get stuck", "gets stuck",
  "won't work", "wont work", "won't run", "wont run", "won't start", "wont start",
  "won't finish", "wont finish", "won't complete", "wont complete", "won't export", "wont export",
  "won't import", "wont import", "won't deploy", "wont deploy", "won't connect", "wont connect",
  "won't save", "wont save", "won't load", "wont load", "won't submit", "wont submit",
  "won't open", "wont open", "won't sync", "wont sync", "won't update", "wont update",
  "won't respond", "wont respond",
] as const;

const EN_BARE_BUG_PHRASES = [
  "fail", "fails", "failing", "crash", "crashes", "time out", "times out",
  "error out", "errors out", "broken", "mismatch", "mismatches", "mismatched", "out of sync",
  "returns 500", "returns 502", "returns 503", "returns 504",
  "return 500", "return 502", "return 503", "return 504",
  "returns empty", "returns blank", "returns null", "returns wrong",
  "return empty", "return blank", "return null", "return wrong",
  "missing row", "missing rows", "missing data", "missing record", "missing records",
  "missing event", "missing events", "missing item", "missing items",
  "wrong data", "wrong number", "wrong numbers", "wrong value", "wrong values",
  "wrong total", "wrong totals", "wrong count", "wrong counts", "wrong result", "wrong results",
  "issue with", "problem with", "bug in", "bug with", "trouble with",
] as const;

const ZH_BARE_BUG_PHRASES = [
  "报错", "出错", "失败", "超时", "异常", "崩了", "挂了", "白屏", "不对", "不准", "有误差", "有问题", "出问题",
] as const;

const EN_BUG_HELP_PHRASES = [
  "fix", "debug", "patch", "troubleshoot", "investigate", "look into", "help",
  "resolve", "sort out", "why", "what's wrong", "whats wrong", "check why",
] as const;
const ZH_BUG_HELP_PHRASES = ["修", "排查", "定位", "解决", "看看", "帮", "怎么回事", "为啥", "为什么"] as const;

const STATUS_DRAFT_EN_PHRASES = [
  "draft", "handoff", "summarize", "summary", "release note", "status update", "table of",
] as const;
const STATUS_DRAFT_ZH_PHRASES = ["交接", "汇总", "盘点", "整理表格"] as const;

function isBareBugWithHelp(stripped: string, normLower: string): boolean {
  const hasSymptom =
    hasAnyBoundedPhrase(normLower, EN_BARE_BUG_PHRASES) || includesAny(ZH_BARE_BUG_PHRASES, stripped);
  const hasHelp =
    hasAnyBoundedPhrase(normLower, EN_BUG_HELP_PHRASES) || includesAny(ZH_BUG_HELP_PHRASES, stripped);
  return hasSymptom && hasHelp;
}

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
    hasReasoningActors(stripped) &&
    hasReasoningTemporal(stripped) &&
    hasReasoningFailure(stripped);
  if (hasStructuredConcurrency) return false;
  const normLower = normalizeLowerSpaces(stripped);
  if (
    includesAny(ZH_MISSING_REPRO_PHRASES, stripped) ||
    hasAnyBoundedPhrase(normLower, EN_MISSING_REPRO_PHRASES)
  ) {
    return true;
  }
  const excluded =
    hasAnyBoundedPhrase(normLower, STATUS_DRAFT_EN_PHRASES) ||
    includesAny(STATUS_DRAFT_ZH_PHRASES, stripped);
  return !excluded && isBareBugWithHelp(stripped, normLower);
}

const EN_SHOW_COUNTS = new Set(["two", "three", "a", "an", "the"]);
const EN_SHOW_ADJS = new Set(["failure", "concrete", "minimal", "possible"]);
const EN_SHOW_NOUNS = new Set([
  "schedule", "schedules", "interleaving", "interleavings", "timeline", "timelines",
  "counterexample", "counterexamples", "example", "examples", "case", "cases",
]);
const EN_GIVE_NOUNS = new Set([
  "counterexample", "schedule", "timeline", "explanation", "plan", "steps", "order",
  "trade-off", "trade-offs", "tradeoff", "tradeoffs",
]);

function isShowDeliveryTail(normLower: string, start: number): boolean {
  const words = normLower.slice(start, start + 75).split(" ");
  let i = words[0] === "me" ? 1 : 0;
  if (EN_SHOW_COUNTS.has(words[i] ?? "")) i += 1;
  if (EN_SHOW_ADJS.has(words[i] ?? "")) i += 1;
  return EN_SHOW_NOUNS.has(trimNonWord(words[i] ?? ""));
}

function hasShowDelivery(normLower: string): boolean {
  let from = 0;
  while (from < normLower.length) {
    const idx = normLower.indexOf("show ", from);
    if (idx === -1) return false;
    const beforeOk = !isWordCharAt(normLower, idx - 1);
    if (beforeOk && isShowDeliveryTail(normLower, idx + 5)) return true;
    from = idx + 5;
  }
  return false;
}

function isGiveDeliveryTail(normLower: string, start: number): boolean {
  const words = normLower.slice(start, start + 85).split(" ");
  let i = words[0] === "me" ? 1 : 0;
  if (words[i] === "the") i += 1;
  if (words[i] === "shortest") i += 1;
  const w0 = trimNonWord(words[i] ?? "");
  const w1 = trimNonWord(words[i + 1] ?? "");
  const w2 = trimNonWord(words[i + 2] ?? "");
  return (
    EN_GIVE_NOUNS.has(w0) ||
    (w0 === "trade" && (w1 === "off" || w1 === "offs")) ||
    (w0 === "minimal" && (w1 === "fix" || (w1 === "reliable" && w2 === "fix")))
  );
}

function hasGiveDelivery(normLower: string): boolean {
  let from = 0;
  while (from < normLower.length) {
    const idx = normLower.indexOf("give ", from);
    if (idx === -1) return false;
    const beforeOk = !isWordCharAt(normLower, idx - 1);
    if (beforeOk && isGiveDeliveryTail(normLower, idx + 5)) return true;
    from = idx + 5;
  }
  return false;
}

const EN_ANALYTICAL_PHRASES = [
  "explain why", "explain how",
  "what does", "what will", "what is", "what are", "what formula", "what command", "what value",
  "how do i", "how to", "how can i", "compare",
  "why does", "why is", "why do", "why did",
] as const;

const EN_CAN_GUARANTEE_RE = /\bcan\s+(?:an?|this|the|we|it)\s+[\w-]+\s+(?:guarantee|ensure|prevent|avoid)\b/i;

const ZH_ANALYTICAL_PREFIXES = ["给出", "列出", "展示", "写出", "说明", "解释"] as const;
const ZH_ANALYTICAL_OPT_MODS = ["一个", "两个", "具体", "最小", "最短"] as const;
const ZH_ANALYTICAL_SUFFIXES = [
  "时序", "交错", "反例", "原因", "区别", "步骤", "排查顺序", "思路", "修复", "方案", "公式", "命令",
] as const;
const ZH_ANALYTICAL_MOD_PREFIXES = ZH_ANALYTICAL_PREFIXES.flatMap((p) =>
  ZH_ANALYTICAL_OPT_MODS.map((m) => `${p}${m}`),
);

const ZH_ANALYTICAL_PHRASES = [
  "返回什么", "是什么", "怎么拿到", "怎么用",
  "如何用", "如何实现", "如何限制", "如何避免", "如何防止", "如何保证",
  "能否保证", "能否确保", "能否防止", "能否避免",
  "是否可能", "是否必须", "是否保证",
  "是否会导致", "是否会出现", "是否会产生", "是否会覆盖", "是否会丢失",
  "为什么",
] as const;

function hasZhAnalyticalDelivery(text: string): boolean {
  return (
    includesAny(ZH_ANALYTICAL_PHRASES, text) ||
    hasWindowedMatch(text, ZH_ANALYTICAL_PREFIXES, ZH_STOP_CHARS, 18, ZH_ANALYTICAL_SUFFIXES) ||
    hasWindowedMatch(text, ZH_ANALYTICAL_MOD_PREFIXES, ZH_STOP_CHARS, 18, ZH_ANALYTICAL_SUFFIXES)
  );
}

/** Detects self-contained analytical, diagnostic-explanation, or Q&A delivery prompts. */
export function isAnalyticalDelivery(text: string): boolean {
  const stripped = stripCodeForLexicon(text);
  const normLower = normalizeLowerSpaces(stripped);
  return (
    hasShowDelivery(normLower) ||
    hasGiveDelivery(normLower) ||
    hasAnyBoundedPhrase(normLower, EN_ANALYTICAL_PHRASES) ||
    EN_CAN_GUARANTEE_RE.test(stripped) ||
    hasZhAnalyticalDelivery(stripped)
  );
}

const EN_ACTOR_SINGULAR_WORDS = [
  "worker", "workers", "writer", "writers", "reader", "readers",
  "client", "clients", "node", "nodes", "process", "processes",
  "thread", "threads", "replica", "replicas",
  "consumer", "consumers", "producer", "producers", "transaction", "transactions",
] as const;
const EN_ACTOR_QUANTIFIERS = ["two", "three", "multiple", "concurrent", "parallel", "several", "both"] as const;
const EN_ACTOR_GROUP_NOUNS = [
  "service", "services", "handler", "handlers", "job", "jobs", "task", "tasks",
  "agent", "agents", "instance", "instances", "request", "requests",
] as const;

const ZH_REASONING_ACTOR_PHRASES = [
  "两个", "多个", "并发", "并行", "各自独立", "双端", "双节点", "双进程", "双线程", "双写",
  "主从", "多台", "多实例", "多副本", "多消费者", "多生产者", "多线程", "多进程",
  "两台", "双方", "两边", "节点", "副本", "实例", "消费者", "生产者", "工作节点", "事务", "队列",
] as const;

function hasReasoningActors(text: string): boolean {
  const normLower = normalizeLowerSpaces(text);
  return (
    hasAnyBoundedPhrase(normLower, EN_ACTOR_SINGULAR_WORDS) ||
    hasTwoPartBoundedPhrase(normLower, EN_ACTOR_QUANTIFIERS, EN_ACTOR_GROUP_NOUNS) ||
    includesAny(ZH_REASONING_ACTOR_PHRASES, text)
  );
}

const EN_REASONING_TEMPORAL_PHRASES = [
  "then", "before", "after", "while", "meanwhile", "during", "between", "until", "once",
  "simultaneously", "separately", "commit separately", "commits separately", "committed separately",
] as const;

const ZH_REASONING_TEMPORAL_PHRASES = [
  "→", "->", "之前", "之后", "还没", "同时", "期间", "暂停", "恢复", "过期", "一发出",
  "随后", "接着", "此时", "中途", "尚未", "未提交", "提交前", "提交后",
  "写入前", "写入后", "落库前", "落库后", "断连", "断网", "重连", "竞争", "先后",
] as const;

function hasReasoningTemporal(text: string): boolean {
  return (
    hasAnyBoundedPhrase(normalizeLowerSpaces(text), EN_REASONING_TEMPORAL_PHRASES) ||
    includesAny(ZH_REASONING_TEMPORAL_PHRASES, text) ||
    hasSameLineOrderedPair(text, "先", "再") ||
    hasSameLineOrderedPair(text, "发生", "切换")
  );
}

const EN_REASONING_FAILURE_PHRASES = [
  "crash", "crashes", "crashed", "timeout", "time out", "timed out",
  "retry", "retries", "retried", "pause", "paused", "pauses", "stall", "stalled", "partial",
  "duplicate", "duplicated", "duplicates",
  "double-write", "double write", "double-charge", "double charge",
  "double-credit", "double credit", "double-apply", "double apply",
  "double-spend", "double spend", "lost", "stale", "overwrite", "overwrites", "overwritten",
  "at-least-once", "at least once", "exactly-once", "exactly once",
  "out-of-order", "out of order", "split-brain", "split brain",
  "fence", "fencing", "lease", "leased", "leases", "clock skew",
  "unobservable", "no lookup", "no idempotency", "partition", "partitioned", "partitions",
] as const;

const EN_REASONING_FAILURE_STEM_RE = /\b(?:idempoten|atomi[cz]|inconsisten)\w*\b/i;

const ZH_REASONING_FAILURE_PHRASES = [
  "崩溃", "超时", "重试", "暂停", "卡顿", "重复", "丢失", "覆盖", "过期", "原子",
  "不一致", "乱序", "栅栏", "租约", "幂等", "补偿", "漏记", "多记", "不可观察", "各自独立",
  "扣款", "入账", "双花", "脏读", "幻读", "丢更新", "回滚", "部分失败", "半完成",
  "宕机", "挂掉", "分区", "脑裂", "漂移", "活锁", "饥饿", "重放", "漏处理", "失步",
  "最终一致", "强一致", "线性一致", "恰好一次", "至少一次", "至多一次", "隔离级别",
  "版本冲突", "乐观锁", "悲观锁", "分布式锁",
] as const;

function hasReasoningFailure(text: string): boolean {
  return (
    hasAnyBoundedPhrase(normalizeLowerSpaces(text), EN_REASONING_FAILURE_PHRASES) ||
    EN_REASONING_FAILURE_STEM_RE.test(text) ||
    includesAny(ZH_REASONING_FAILURE_PHRASES, text)
  );
}

const EN_REASONING_OPS_PHRASES = [
  "schedule", "scheduled", "schedules", "timeline", "sequence of events", "counterexample",
  "prove", "proof", "guarantee", "guaranteed", "guarantees", "invariant", "safe under",
  "minimal fix", "minimal reliable fix",
  "failure mode", "failure schedule", "failure case", "failure window",
  "practical fallback", "must fail", "must also fail",
] as const;
const EN_REASONING_OPS_STEM_RE = /\b(?:interleav|linearizab|serializab)\w*\b/i;
const EN_REASONING_CAN_GUARANTEE_RE = /\bcan\s+(?:an?|this|the|we|it)\s+\w+\s+guarantee\b/i;

const ZH_REASONING_OPS_PHRASES = [
  "时序", "交错", "反例", "证明", "保证", "不变式", "最小可靠修复", "最小修复",
  "故障时序", "故障窗口", "故障边界", "能否", "是否可能", "是否能", "是否必须",
  "必须失败", "覆盖新结果", "边界条件", "漏洞", "缺陷", "推演", "推导", "论证",
  "成立", "违反", "破坏", "避免", "确保", "防止", "兜底", "改造方案", "修复方案",
  "最小改动", "可行性", "一定会", "会不会", "怎么保证", "如何保证", "如何避免", "如何防止",
] as const;

function hasReasoningOps(text: string): boolean {
  return (
    hasAnyBoundedPhrase(normalizeLowerSpaces(text), EN_REASONING_OPS_PHRASES) ||
    EN_REASONING_OPS_STEM_RE.test(text) ||
    EN_REASONING_CAN_GUARANTEE_RE.test(text) ||
    includesAny(ZH_REASONING_OPS_PHRASES, text)
  );
}

const EN_DEEP_AUDIT_PHRASES = [
  "race condition", "deadlock", "memory leak", "security audit", "root-cause", "root cause",
  "toctou", "distributed lock", "distributed consensus", "distributed transaction",
] as const;
const ZH_DEEP_AUDIT_PHRASES = [
  "竞态", "死锁", "内存泄漏", "安全审计", "排查根因", "分布式锁", "分布式事务", "分布式一致性",
] as const;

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
  const dimActorTemporal = hasReasoningActors(text) && hasReasoningTemporal(text);
  const dimFailure = hasReasoningFailure(text);
  const dimOps = hasReasoningOps(text);
  const dimensionsHit =
    (dimActorTemporal ? 1 : 0) + (dimFailure ? 1 : 0) + (dimOps ? 1 : 0);
  const hasExplicitDeep =
    (hasAnyBoundedPhrase(normalizeLowerSpaces(text), EN_DEEP_AUDIT_PHRASES) ||
      includesAny(ZH_DEEP_AUDIT_PHRASES, text)) &&
    !hasMissingReproBugCue(text);
  const isDeep = dimensionsHit >= 2 || hasExplicitDeep;
  const score = Math.min(1, dimensionsHit * 0.35 + (hasExplicitDeep ? 0.5 : 0));
  return { score, isDeep, dimensionsHit };
}

const CONSTRAINT_EN_PHRASES = [
  "must", "only", "every", "each", "at most", "at least", "without", "strictly",
  "greater than", "less than", "equal to", "inclusive", "exclusive", "missing last",
  "highest first", "lowest first", "keep input order", "keep order", "tie", "ties",
  "finite", "non-null", "nonnull", "non null", "distinct", "unique", "no duplicate",
  "lowercase", "uppercase", "relative", "absolute", "lock only", "exact", "exactly",
] as const;

const CONSTRAINT_ZH_PHRASES = [
  "必须", "只能", "只保留", "至少", "至多", "不超过", "大于", "小于", "等于",
  "包含", "排除", "不含", "剔除", "分别", "合计", "严格", "唯一", "去重",
  "非空", "保留", "小写", "大写", "不修改", "不要改", "不得",
] as const;

const CONSTRAINT_ZH_ONLY_RE = /只[列给要锁含允许]/g;

/** Counts distinct constraint signals (comparators, modal bounds, uniqueness/order rules, quantitative thresholds). */
export function estimateConstraintLoad(text: string): number {
  const normLower = normalizeLowerSpaces(text);
  const normForOnly = normLower.replace(/\block only\b/g, "");
  const textForKeep = text.replaceAll("只保留", "");
  const hits = new Set<string>();
  for (const phrase of CONSTRAINT_EN_PHRASES) {
    const target = phrase === "only" ? normForOnly : normLower;
    if (hasBoundedPhrase(target, phrase)) hits.add(phrase);
  }
  for (const phrase of CONSTRAINT_ZH_PHRASES) {
    const target = phrase === "保留" ? textForKeep : text;
    if (target.includes(phrase)) hits.add(phrase);
  }
  CONSTRAINT_ZH_ONLY_RE.lastIndex = 0;
  let zhMatch: RegExpExecArray | null;
  while ((zhMatch = CONSTRAINT_ZH_ONLY_RE.exec(text)) !== null) {
    hits.add(zhMatch[0]);
  }
  const numericItems = (text.match(/\b\d+(?:[./:-]\d+)?\b/g) ?? []).length;
  return hits.size + (numericItems >= 4 ? 1 : 0);
}

const EN_NON_TRIVIAL_ANALYTICAL_PHRASES = [
  "explain how", "explain why", "analyze", "analyse", "audit", "review", "diagnose",
  "compare", "contrast", "trade-off", "trade-offs", "tradeoff", "tradeoffs", "trade off", "trade offs",
  "design", "architect", "prove", "derive", "evaluate", "walk through", "step-by-step", "step by step",
  "deep dive", "elaborate",
] as const;
const ZH_NON_TRIVIAL_ANALYTICAL_PHRASES = [
  "分析", "审计", "评估", "对比", "权衡", "诊断", "排查", "证明", "推导", "设计", "架构", "原理", "详述", "深入",
] as const;

const EN_NON_LOOKUP_BUILD_PHRASES = [
  "refactor", "extract", "package", "migrate", "integrate", "automate", "schedule",
  "deploy", "ship", "build out", "scaffold", "redesign", "rewrite", "wire up", "productionize",
] as const;
const ZH_NON_LOOKUP_BUILD_PHRASES = [
  "重构", "抽成", "抽离", "封装", "迁移", "接入", "对接", "打通", "集成", "自动化", "定时", "部署", "上线", "改造",
] as const;

const MICRO_LOOKUP_FORMAT_EN_PHRASES = [
  "one-line", "one line", "one-liner", "one liner", "single-line", "single line",
  "command", "regex", "cron", "formula", "snippet", "expression",
] as const;
const MICRO_LOOKUP_FORMAT_ZH_PHRASES = ["一行", "单行", "命令", "公式", "正则", "表达式"] as const;

const EN_LOOKUP_GREETING_PHRASES = [
  "hi", "hello", "hey", "yo", "thanks", "thank you", "ok", "okay", "ping", "test",
] as const;
const ZH_LOOKUP_GREETING_RE = /^(?:你好|您好|嗨|谢谢|感谢|收到|好的|测试)(?:[！!。.,，\s]|$)/;

const EN_LOOKUP_CUE_PHRASES = [
  "what's", "whats", "how's", "hows", "which one", "can you tell me",
  "state whether", "state the", "briefly",
  "output just", "output only", "print just", "print only", "reply with just", "reply with only",
  "one-liner", "one liner", "one-line", "one line", "single-line", "single line",
  "short command", "one command", "return just",
  "what is", "what does", "what are", "what formula", "what command", "what syntax",
  "which command", "how do i", "how to",
  "just sql", "just command", "just code", "just formula", "just snippet", "just line",
  "just the sql", "just the command", "just the code", "just the formula", "just the snippet", "just the line",
  "translate", "define", "tell me", "format", "calculate", "compute", "sort", "count",
  "extract", "decode", "encode",
  "give the", "give a", "give an", "give me the", "give me a", "give me an",
  "show the", "show a", "show an", "show me the", "show me a", "show me an",
  "regex for", "regex to", "cron for", "cron expression",
  "command for", "command to", "syntax for", "syntax to", "formula for", "formula to",
  "difference between", "example of", "why does", "when does",
] as const;

const EN_LOOKUP_LIST_FIND_RE = /\b(?:list|find|name)\s+(?:the\s+)?\b/i;

const ZH_LOOKUP_CUE_PHRASES = [
  "一句说明", "一句解释", "一句概括", "一句话说明", "一句话解释", "一句话概括",
  "简要说明", "简要解释", "怎么", "如何", "什么", "哪个", "哪一",
  "只给", "仅给", "仅输出", "仅返回", "只输出", "只返回", "只要",
  "单行", "一行", "翻译", "换算", "现在只回", "给出", "列出", "查一下",
  "帮我查", "帮我算", "计算", "转换", "格式化", "提取", "区别", "差异",
  "含义", "意思", "默认", "语法", "命令", "公式", "正则", "表达式",
  "多少", "几个", "能不能", "可以吗", "是不是", "有没有", "为啥", "为什么",
] as const;

function isInlineWs(ch: string | undefined): boolean {
  return ch === " " || ch === "\t";
}

function hasWsToInBoundedWindow(bounded: string): boolean {
  let scan = 1;
  while (scan < bounded.length && scan <= 33) {
    const wsIdx = bounded.indexOf(" ", scan);
    const tabIdx = bounded.indexOf("\t", scan);
    const spaceIdx = firstNonNegative(wsIdx, tabIdx);
    if (spaceIdx === -1 || spaceIdx > 32) return false;
    const afterWs = bounded.slice(spaceIdx).trimStart();
    if (afterWs.startsWith("to") && !isWordCharAt(afterWs, 2)) {
      return true;
    }
    scan = spaceIdx + 1;
  }
  return false;
}

function hasConvertToCue(lowerText: string): boolean {
  let from = 0;
  while (from < lowerText.length) {
    const idx = lowerText.indexOf("convert", from);
    if (idx === -1) return false;
    const afterIdx = idx + 7;
    const beforeOk = !isWordCharAt(lowerText, idx - 1);
    if (beforeOk && (isInlineWs(lowerText[afterIdx]) || lowerText[afterIdx] === "\n")) {
      let start = afterIdx;
      while (isInlineWs(lowerText[start]) || lowerText[start] === "\n") start += 1;
      if (hasWsToInBoundedWindow(sliceUntilStop(lowerText, start, 38, EN_STOP_CHARS))) {
        return true;
      }
    }
    from = afterIdx;
  }
  return false;
}

function hasLookupCue(trimmed: string): boolean {
  const lower = trimmed.toLowerCase();
  const normLower = normalizeLowerSpaces(trimmed);
  return (
    /[?？]$/.test(trimmed) ||
    hasSpecFormat(trimmed) ||
    startsWithBoundedPhrase(normLower, EN_LOOKUP_GREETING_PHRASES) ||
    ZH_LOOKUP_GREETING_RE.test(trimmed) ||
    hasAnyBoundedPhrase(normLower, EN_LOOKUP_CUE_PHRASES) ||
    EN_LOOKUP_LIST_FIND_RE.test(trimmed) ||
    includesAny(ZH_LOOKUP_CUE_PHRASES, lower) ||
    hasConvertToCue(lower)
  );
}

function hasLookupExclusion(trimmed: string): boolean {
  return (
    hasBroadDeliverableCue(trimmed) ||
    SPEC_ERROR_RE.test(trimmed) ||
    SPEC_SIGNATURE_RE.test(trimmed) ||
    hasSpecPlainFn(trimmed)
  );
}

function isTinyMicroLookupPrompt(trimmed: string, stripped: string, normStripped: string): boolean {
  if (trimmed.length > 160) return false;
  const normTrimmed = normalizeLowerSpaces(trimmed);
  const hasMicroCue =
    hasSpecFormat(trimmed) ||
    hasAnyBoundedPhrase(normTrimmed, MICRO_LOOKUP_FORMAT_EN_PHRASES) ||
    includesAny(MICRO_LOOKUP_FORMAT_ZH_PHRASES, trimmed) ||
    normTrimmed.includes("sql");
  return (
    hasMicroCue &&
    !isPackagingOrSharedRefactor(trimmed) &&
    !hasAnyBoundedPhrase(normStripped, EN_NON_LOOKUP_BUILD_PHRASES) &&
    !includesAny(ZH_NON_LOOKUP_BUILD_PHRASES, stripped)
  );
}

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
  if (params.privateRef || params.reasoningDeep || params.missingRepro) return false;
  const trimmed = params.text.trim();
  if (!trimmed || trimmed.length > 200 || hasLookupExclusion(trimmed)) return false;
  const stripped = stripCodeForLexicon(trimmed);
  const normStripped = normalizeLowerSpaces(stripped);
  if (params.creationIntent && !isTinyMicroLookupPrompt(trimmed, stripped, normStripped)) {
    return false;
  }
  const hasFmtOrQ = hasSpecFormat(trimmed) || /[?？]$/.test(trimmed);
  if (params.constraintLoad > (hasFmtOrQ ? 3 : 2)) return false;
  if (
    hasAnyBoundedPhrase(normStripped, EN_NON_TRIVIAL_ANALYTICAL_PHRASES) ||
    includesAny(ZH_NON_TRIVIAL_ANALYTICAL_PHRASES, stripped)
  ) {
    return false;
  }
  const allowScore4 = !params.creationIntent && trimmed.length <= 180 && (/[?？]/.test(trimmed) || hasSpecFormat(trimmed));
  return hasLookupCue(trimmed) && params.specDensityScore <= (allowScore4 ? 4 : 3);
}

const DEFAULT_DELEGATION_EN_PHRASES = [
  "use default", "use defaults", "use sensible default", "use sensible defaults",
  "you decide", "up to you", "pick default", "pick defaults", "whatever is standard",
] as const;
const DEFAULT_DELEGATION_ZH_PHRASES = ["按默认", "用默认", "你定", "你决定", "按常规", "默认即可"] as const;

/** Returns true when a user turn inside clarifying mode resolves ambiguity and closes the specification. */
export function isRequirementClosure(
  text: string,
  recentExchanges?: readonly BriefMessageRef[],
): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (
    hasAnyBoundedPhrase(normalizeLowerSpaces(trimmed), DEFAULT_DELEGATION_EN_PHRASES) ||
    includesAny(DEFAULT_DELEGATION_ZH_PHRASES, trimmed)
  ) {
    return true;
  }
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

const ZH_FACT_GAP_PHRASES = ["没反应", "报错", "失败", "崩了", "卡住", "白屏", "不生效", "异常", "坏了"] as const;
const EN_FACT_GAP_PHRASES = [
  "broken", "failing", "not working", "no response", "unresponsive",
  "bug", "error", "crash", "crashes", "crashing",
] as const;

/** Classifies a clarifying turn as missing reproduction facts vs open-ended scope/design ambiguity. */
export function classifyClarifyKind(text: string): "fact_gap" | "scope_design" {
  if (hasMissingReproBugCue(text)) return "fact_gap";
  const stripped = stripCodeForLexicon(text);
  if (
    includesAny(ZH_FACT_GAP_PHRASES, stripped) ||
    hasAnyBoundedPhrase(normalizeLowerSpaces(stripped), EN_FACT_GAP_PHRASES)
  ) {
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
