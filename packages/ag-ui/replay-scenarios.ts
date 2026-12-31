import type { AgUiEvent, CompareLane, CompareLaneState } from "./events.ts";

export interface CompareReplayTurn {
  id: string;
  userPrompt: { en: string; zhHans: string };
  events: {
    en: { raw: readonly AgUiEvent[]; pacehelm: readonly AgUiEvent[] };
    zhHans: { raw: readonly AgUiEvent[]; pacehelm: readonly AgUiEvent[] };
  };
}

export interface CompareReplayScenario {
  id: string;
  fixtureId: string;
  packageVersion: "0.5.4";
  provenance: "synthetic";
  modelCalled: false;
  badge: { en: "Example replay · no model was called"; zhHans: "预置回放 · 未调用模型" };
  title: { en: string; zhHans: string };
  summary: { en: string; zhHans: string };
  priorContext?: { en: string; zhHans: string };
  turns: readonly CompareReplayTurn[];
}

type LaneFlags = readonly [
  phase: string,
  action: string,
  contextBoundary: CompareLaneState["contextBoundary"],
  readOnly?: boolean,
  freshStarted?: boolean,
  canUndoFresh?: boolean,
  tier?: string | null,
  effort?: string | null,
];

type CopyTuple = readonly [summaryNote: string, chunks: readonly string[]];

const REPLAY_BADGE = {
  en: "Example replay · no model was called",
  zhHans: "预置回放 · 未调用模型",
} as const;

const RAW_DIRECT: LaneFlags = ["direct", "passthrough", "same_thread"];
const RAW_FIXED_HEAVY: LaneFlags = ["direct", "passthrough", "same_thread", false, false, false, "fixed", "fixed"];

function buildLaneEvents(
  threadId: string,
  lane: CompareLane,
  turnCount: number,
  flags: LaneFlags,
  copy: CopyTuple,
): readonly AgUiEvent[] {
  const [phase, action, contextBoundary, readOnly = false, freshStarted = false, canUndoFresh = false, tier = null, effort = null] = flags;
  const tag = lane === "raw" ? "raw" : "ph";
  const runId = `${tag}-t${turnCount}`;
  const messageId = `${tag}-m${turnCount}`;
  const snapshot: CompareLaneState = {
    lane,
    provenance: "synthetic",
    modelCalled: false,
    phase,
    action,
    readOnly,
    freshStarted,
    canUndoFresh,
    tier,
    effort,
    contextBoundary,
    modelLabel: null,
    durationMs: null,
    providerUsage: null,
    turnCount,
    summaryNote: copy[0],
  };
  return [
    { type: "RUN_STARTED", threadId, runId },
    { type: "STATE_SNAPSHOT", snapshot: { ...snapshot } },
    { type: "TEXT_MESSAGE_START", messageId, role: "assistant" },
    ...copy[1].map((delta): AgUiEvent => ({ type: "TEXT_MESSAGE_CONTENT", messageId, delta })),
    { type: "TEXT_MESSAGE_END", messageId },
    { type: "RUN_FINISHED", threadId, runId },
  ];
}

function makeTurn(
  prefix: string,
  turnCount: number,
  promptEn: string,
  promptZh: string,
  rawFlags: LaneFlags,
  rawEn: CopyTuple,
  rawZh: CopyTuple,
  phFlags: LaneFlags,
  phEn: CopyTuple,
  phZh: CopyTuple,
): CompareReplayTurn {
  const enTid = `${prefix}-en`;
  const zhTid = `${prefix}-zh`;
  return {
    id: `t${turnCount}`,
    userPrompt: { en: promptEn, zhHans: promptZh },
    events: {
      en: {
        raw: buildLaneEvents(enTid, "raw", turnCount, rawFlags, rawEn),
        pacehelm: buildLaneEvents(enTid, "pacehelm", turnCount, phFlags, phEn),
      },
      zhHans: {
        raw: buildLaneEvents(zhTid, "raw", turnCount, rawFlags, rawZh),
        pacehelm: buildLaneEvents(zhTid, "pacehelm", turnCount, phFlags, phZh),
      },
    },
  };
}

function makeScenario(
  id: string,
  fixtureId: string,
  titleEn: string,
  titleZh: string,
  summaryEn: string,
  summaryZh: string,
  turns: readonly CompareReplayTurn[],
  priorContext?: { en: string; zhHans: string },
): CompareReplayScenario {
  return {
    id,
    fixtureId,
    packageVersion: "0.5.4",
    provenance: "synthetic",
    modelCalled: false,
    badge: REPLAY_BADGE,
    title: { en: titleEn, zhHans: titleZh },
    summary: { en: summaryEn, zhHans: summaryZh },
    ...(priorContext ? { priorContext } : {}),
    turns,
  };
}

const clarifyTurn1 = makeTurn(
  "replay-clarify",
  1,
  "login sometimes 500s",
  "登录接口有时候报 500",
  RAW_DIRECT,
  [
    "Edits auth code immediately without checking runtime topology.",
    [
      "I will update `auth/login.ts` to wrap the session write in a try/catch ",
      "and return a fallback cookie when the session store throws.\n",
      "Patched files: `auth/login.ts`, `auth/middleware.ts`.",
    ],
  ],
  [
    "未核实运行链路即直接修改鉴权代码。",
    [
      "我先直接修改 `auth/login.ts`，给会话写入包一层 try/catch，",
      "失败时下发兜底 Cookie。\n",
      "已修改文件：`auth/login.ts`、`auth/middleware.ts`。",
    ],
  ],
  ["clarifying", "enter_clarifying", "same_thread", true, false, false, "balanced", "medium"],
  [
    "Read-only gate active: no files edited before confirming root cause.",
    [
      "Before editing any file, I inspected `auth/login.ts` in read-only mode.\n",
      "Two details determine the real fix:\n",
      "1. Do 500s happen behind nginx when the JWT header exceeds proxy buffer limits, or during Redis session reconnects?\n",
      "2. Should we keep cookie sessions or return structured 503 retry hints?",
    ],
  ],
  [
    "已开启只读门控：确认根因前禁止改动任何文件。",
    [
      "动手改代码前，我先以只读方式排查了 `auth/login.ts`。\n",
      "以下两点决定真正修法：\n",
      "1. 500 是出现在 nginx 转发 JWT 响应头超限，还是 Redis 会话重连阶段？\n",
      "2. 希望继续保留 Cookie 会话，还是在下游故障时返回 503 重试提示？",
    ],
  ],
);

const clarifyTurn2 = makeTurn(
  "replay-clarify",
  2,
  "Nginx logs show upstream sent too big header from JWT claims; Redis is healthy. Go ahead with the minimal fix.",
  "Nginx 日志报 upstream sent too big header（JWT claims 过大），Redis 正常。按最小改动修复。",
  RAW_DIRECT,
  [
    "Must revert speculative edits from turn 1 before fixing JWT claims.",
    [
      "Reverting the cookie fallback in `auth/middleware.ts` first, ",
      "then trimming duplicate permission claims from the JWT payload in `auth/login.ts`.",
    ],
  ],
  [
    "须先回滚第 1 轮猜错的改动，再修 JWT claims。",
    [
      "先回滚上一轮 `auth/middleware.ts` 的兜底 Cookie 改动，",
      "再精简 `auth/login.ts` 中重复写入 JWT 的权限字段。",
    ],
  ],
  ["direct", "spawn_isolated", "isolated_workspace", false, false, false, "balanced", "medium"],
  [
    "Confirmed plan carried into a clean execution boundary with zero prior revert churn.",
    [
      "Plan confirmed. Applying the minimal fix in a clean workspace:\n",
      "- Strip redundant role descriptions from the JWT claims in `auth/login.ts`.\n",
      "- Add a regression test verifying serialized header size stays below proxy limits.",
    ],
  ],
  [
    "带着已确认方案进入隔离工作区执行，无回滚返工。",
    [
      "方案已确认，在干净隔离工作区执行最小修复：\n",
      "- 移除 `auth/login.ts` 中 JWT 的冗余角色描述字段。\n",
      "- 补回归测试校验序列化后的响应头大小不超过代理上限。",
    ],
  ],
);

const routingTurn1 = makeTurn(
  "replay-routing",
  1,
  "Fix the typo 'recieve' -> 'receive' in docs/getting-started.md",
  "把 docs/getting-started.md 里的拼写错误 'recieve' 改成 'receive'",
  RAW_FIXED_HEAVY,
  ["Uses the same fixed heavy tier for both typos and migrations.", ["Updated `docs/getting-started.md` line 18: replaced `recieve` with `receive`."]],
  ["无论错别字还是数据库迁移，全程固定高档。", ["已修改 `docs/getting-started.md` 第 18 行：`recieve` → `receive`。"]],
  ["direct", "passthrough", "same_thread", false, false, false, "fast", "low"],
  ["Low-difficulty edit stays on the active fast tier inside the same thread.", ["Updated `docs/getting-started.md` line 18: replaced `recieve` with `receive`."]],
  ["简单文案修改留在当前线程的快档/低思考强度执行。", ["已修改 `docs/getting-started.md` 第 18 行：`recieve` → `receive`。"]],
);

const routingTurn2 = makeTurn(
  "replay-routing",
  2,
  "Migrate users.email uniqueness to a case-insensitive index with zero downtime and write the rollback plan.",
  "将 users.email 唯一约束迁移为大小写不敏感索引，要求零停机并写出回滚方案。",
  RAW_FIXED_HEAVY,
  [
    "Runs directly in the same thread alongside unrelated doc-edit history.",
    [
      "Create a unique index on `LOWER(email)` and drop the old constraint in one migration file.\n",
      "Rollback: recreate the old unique index on `email`.",
    ],
  ],
  [
    "混在文档编辑历史里原地执行，未做隔离边界。",
    [
      "在同一个迁移文件中给 `LOWER(email)` 建唯一索引并删除旧约束。\n",
      "回滚方案：重新建立 `email` 唯一索引。",
    ],
  ],
  ["direct", "spawn_isolated", "isolated_workspace", false, false, false, "flagship", "high"],
  [
    "Stepped up to flagship/high only at the clean isolated-workspace boundary; active thread prefix stays intact.",
    [
      "Routed to an isolated workspace at higher reasoning depth:\n",
      "1. Pre-check duplicate `LOWER(email)` rows without locking writes.\n",
      "2. Build `CREATE UNIQUE INDEX CONCURRENTLY` before swapping constraints.\n",
      "3. Dual-validate application writes, then drop the legacy constraint.\n",
      "4. Keep explicit rollback steps restoring the prior index concurrently.",
    ],
  ],
  [
    "仅在干净隔离工作区边界升至旗舰档/高思考深度，原线程前缀保持完整。",
    [
      "已在隔离工作区升档执行：\n",
      "1. 先只读扫描是否存在 `LOWER(email)` 冲突行。\n",
      "2. 使用 `CREATE UNIQUE INDEX CONCURRENTLY` 并发建新索引，避免锁写。\n",
      "3. 应用层双校验稳定后再移除旧约束。\n",
      "4. 附并发重建旧索引的显式回滚步骤。",
    ],
  ],
);

const freshTurn1 = makeTurn(
  "replay-fresh",
  1,
  "Write the v0.3 release notes",
  "帮我写 v0.3 的发布说明",
  RAW_DIRECT,
  ["Carries the unrelated refresh-token debugging transcript into the release-notes prompt.", ["Here is a draft for v0.3 release notes (note: the prior refresh-token race log remains in context and may leak into the draft wording)."]],
  ["把无关的 refresh-token 排障上下文一并带入发布说明。", ["已起草 v0.3 发布说明草稿（注意：前文的 refresh-token 排障记录仍留在上下文中，可能串味）。"]],
  ["direct", "auto_fresh", "fresh_turn", false, true, true, "balanced", "low"],
  [
    "Topic shift detected: opened a fresh boundary with one-click Undo to restore prior context.",
    [
      "Started a fresh context boundary (Undo available to restore the refresh-token thread).\n",
      "Drafting v0.3 release notes from the release highlights only.",
    ],
  ],
  [
    "识别为新话题：已另开干净上下文，并保留一键撤销以恢复原背景。",
    [
      "已自动另开新话题上下文（可点击撤销恢复 refresh-token 排障记录）。\n",
      "以下仅基于版本变更点起草 v0.3 发布说明。",
    ],
  ],
);

const freshTurn2 = makeTurn(
  "replay-fresh",
  2,
  "Also cover clock skew on the refresh-token bug",
  "顺便也把那个 refresh-token 问题的时钟偏差情况加上",
  RAW_DIRECT,
  ["Continues in the single mixed thread containing both debugging and release notes.", ["Added a note about clock skew leeway alongside the earlier release-notes draft and token rotation logs."]],
  ["在混杂了发布说明与排障记录的原线程里继续作答。", ["已在包含发布说明与旧日志的同一线程里补充时钟偏差说明。"]],
  ["direct", "passthrough", "same_thread", false, false, false, "balanced", "medium"],
  [
    "References the active refresh-token issue: kept in the same thread without splitting again.",
    [
      "Recognized as a continuation of the refresh-token topic — stayed in the same thread.\n",
      "Add a bounded clock-skew leeway (for example, 30s) when validating the previous rotation timestamp.",
    ],
  ],
  [
    "判定仍属 refresh-token 同一件事：留在原线程，不重复切分。",
    [
      "识别为原 refresh-token 问题的延续——已保留在当前线程，未重复切分。\n",
      "校验上一代轮换时间戳时建议预留有界时钟偏差容忍窗口（如 30 秒）。",
    ],
  ],
);

export const COMPARE_REPLAY_SCENARIOS: readonly CompareReplayScenario[] = [
  makeScenario(
    "ambiguous-bug-clarify",
    "synthetic-ambiguous-bug-v1",
    "Ambiguous bug: read the repo before writing line 1",
    "模糊缺陷：先只读仓库，再写第一行",
    "Shows read-only clarifying on an underspecified bug report vs immediate speculative file edits.",
    "展示模糊缺陷下先只读排查与澄清，对比直接猜错并反复修改文件。",
    [clarifyTurn1, clarifyTurn2],
  ),
  makeScenario(
    "mixed-difficulty-routing",
    "synthetic-mixed-difficulty-v1",
    "Fix a typo, then run a schema migration: tier up only at clean boundaries",
    "先改错别字，再做迁移：按难度换档，不拆当前缓存",
    "Shows keeping trivial edits on the fast tier in-thread and stepping up to a stronger tier only at an isolated boundary.",
    "展示简单修改留在当前快档线程，重型迁移只在隔离工作区边界升档，不破坏热缓存。",
    [routingTurn1, routingTurn2],
  ),
  makeScenario(
    "mid-thread-topic-shift-and-undo",
    "synthetic-topic-shift-undo-v1",
    "New ticket mid-thread: split cleanly, and undo if wrong",
    "线程中途来了新单：另开一轮，认错还能撤",
    "Demonstrates both halves: splitting an unrelated release-notes ticket into a fresh boundary with Undo, and keeping a related follow-up in-thread.",
    "同时演示两面：不相关的发布说明新单自动切开并提供撤销；相关的时钟偏差追问仍保留在原线程。",
    [freshTurn1, freshTurn2],
    {
      en: "Prior thread context: debugging refresh-token rotation race conditions when two browser tabs refresh simultaneously.",
      zhHans: "前置线程背景：正在排查两个浏览器标签页同时刷新时的 refresh-token 轮换竞态。",
    },
  ),
];
