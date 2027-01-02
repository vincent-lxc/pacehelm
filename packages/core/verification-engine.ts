import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import vm from "node:vm";
import {
  redactSensitiveText,
  type EvidenceState,
  type ExecutionKind,
  type GitTrustMode,
  type VerificationCheckItem,
  type VerificationDegradedReason,
  type VerificationReport,
  type VerificationTier,
} from "../shared/contracts.ts";
import { buildVerificationAuditPrompt, type WorkspaceProjectState } from "./readonly-policy.ts";

export type { EvidenceState, GitTrustMode, WorkspaceProjectState };

const execFileAsync = promisify(execFile);

export type WorkspaceSnapshot = Map<string, { size: number; mtimeMs: number }>;

export interface ControlledWorkspaceFileResult {
  ok: boolean;
  reason?: "outside" | "missing" | "symlink" | "non_regular" | "hardlink" | "raced" | "too_large" | "unreadable";
  abs?: string;
  rel?: string;
  bytes?: Buffer;
  stat?: Stats;
}

export interface GitDirtyEntry {
  status: string;
  size: number;
  mtimeMs: number;
  deleted?: boolean;
}

export interface GitRepoBaseline {
  relRoot: string;
  gitHead?: string;
  gitDirty?: Map<string, GitDirtyEntry>;
}

export interface WorkspaceBaseline {
  files: WorkspaceSnapshot;
  truncated?: boolean;
  truncateReason?: string;
  gitHead?: string;
  gitDirty?: Map<string, GitDirtyEntry>;
  nestedRepos?: GitRepoBaseline[];
}

export interface WorkspaceSnapshotResult {
  files: WorkspaceSnapshot;
  truncated: boolean;
  truncateReason?: string;
}

const SKIP_DIRS = new Set([
  ".git",
  ".worktrees",
  "node_modules",
  "dist",
  "dist-server",
  ".next",
  ".wrangler",
  ".cache",
  "build",
  "coverage",
  "target",
  ".venv",
  "venv",
  "__pycache__",
  ".turbo",
]);
const WORKSPACE_PROBE_IGNORE = new Set([
  ".git",
  ".worktrees",
  ".hg",
  ".svn",
  ".DS_Store",
  "Thumbs.db",
  "node_modules",
  ".cache",
  ".next",
  ".wrangler",
  "dist",
  "dist-server",
  "build",
  "coverage",
  "target",
  ".venv",
  "venv",
  "__pycache__",
  ".turbo",
]);
const EXCERPT_EXTS = new Set([".html", ".htm", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".css", ".json", ".py", ".md"]);
const FILE_EXT_TOKEN_RE =
  /^[\w./@-]+\.(?:html?|js|mjs|cjs|ts|tsx|jsx|css|json|py|md|txt|csv|svg|ya?ml|sh)$/i;
const BACKTICK_SPAN_RE = /`([^`\n\s]{1,240})`/g;
const BARE_TOKEN_RE = /(?:^|[\s([])([^\s()[\]`"']{1,240})/g;
const FENCED_CODE_RE = /```[\s\S]*?```/g;
const BACKTICK_SHELL_CMD_RE =
  /`(?:node|npx|npm|pnpm|yarn|bun|deno|python3?|bash|sh|zsh|chmod|ls|cat|curl|git|rm|cp|mv|mkdir|cd|tsx|ts-node|vitest|jest|pytest|tsc|oxlint|eslint|prettier|wrangler|gh|docker|kubectl|tar|unzip|zip|make|cargo|go)\s+[^`\n]+`/gi;
const ARCHIVE_REF_CONTEXT_RE =
  /(?:解压|压缩包|归档|打包产物|\.zip|\.tar(?:\.gz)?|\.tgz|\bextract(?:ed)?\b|\bunzip\b|\barchive\b)/i;
const RESPONSIVE_HINT_RE = /(?:移动|手机|响应式|多端|多终端|390|mobile|responsive|viewport|desktop)/i;
const CJK_CHAR_RE = /[\u4e00-\u9fff]/;
const AUTH_WAIT_RE =
  /(?:github\.com\/login\/device|\b(?:device|verification|one-time|user)\s+code\b|设备码|一次性验证码|授权码|登录验证码|请(?:你|您)?(?:先)?(?:打开|访问|点击|前往|完成)[^\n]{0,30}(?:授权|登录|认证|验证)|(?:打开|点击|访问|使用)[^\n]{0,20}(?:授权|登录)链接|请(?:先)?提供[^\n]{0,20}(?:密钥|token|凭证|密码|账号|api\s*key)|\b(?:sign|log)\s+in\s+(?:to|via|at)\b|\bcomplete\s+(?:the\s+)?(?:login|auth|oauth|authorization)\b|\bauthorize\s+(?:at|via|with)\s+https?:\/\/|\brequires?\s+(?:your\s+)?(?:login|authentication|authorization|credentials|2fa|mfa)\b)/i;
const DECISION_WAIT_RE =
  /(?:需要(?:你|您)(?:先)?(?:确认|拍板|决定|选择|授权|审批|批准)|请(?:你|您)?(?:确认|拍板|选择|决定)(?:后|以下|方案|是否)|等待(?:你|您)(?:的)?(?:确认|拍板|授权|回复|决定)|无法继续[^\n]{0,30}(?:确认|授权|决策)|\bneeds?\s+your\s+(?:approval|decision|confirmation|input|sign-?off)\s+(?:before|to\s+proceed)\b|\bwaiting\s+for\s+(?:your\s+)?(?:approval|decision|confirmation|authorization)\b|\bplease\s+(?:choose|confirm|decide|approve)\s+(?:before|which|whether|to\s+proceed)\b)/i;
const DEFAULT_MAX_SNAPSHOT_FILES = 5_000;
const DEFAULT_SYNC_SNAPSHOT_BUDGET_MS = 250;
const DEFAULT_ASYNC_SNAPSHOT_BUDGET_MS = 600;
const MAX_NESTED_REPOS = 24;
const NESTED_REPO_MAX_DEPTH = 2;
const POSIX_GIT_CANDIDATE_PATHS = ["/usr/bin/git", "/usr/local/bin/git", "/opt/homebrew/bin/git", "/bin/git"];
const WIN32_GIT_CANDIDATE_PATHS = [
  "C:\\Program Files\\Git\\cmd\\git.exe",
  "C:\\Program Files\\Git\\bin\\git.exe",
  "C:\\Program Files (x86)\\Git\\cmd\\git.exe",
];
const POSIX_PYTHON_CANDIDATE_PATHS = ["/usr/bin/python3", "/usr/local/bin/python3", "/opt/homebrew/bin/python3"];
const WIN32_PYTHON_CANDIDATE_PATHS = [
  "C:\\Python312\\python.exe",
  "C:\\Python311\\python.exe",
  "C:\\Windows\\py.exe",
];
const SAFE_GIT_REF_RE = /^[0-9a-f]{7,64}$/i;
const GIT_SAFE_CONFIG_ARGS = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.pager=cat",
  "-c",
  "core.quotepath=false",
  "-c",
  "diff.external=",
  "-c",
  "protocol.ext.allow=never",
] as const;
const MINIMAL_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TMPDIR",
  "TMP",
  "TEMP",
  "SYSTEMROOT",
  "SystemRoot",
  "COMSPEC",
  "ComSpec",
  "WINDIR",
  "PATHEXT",
] as const;
const GIT_EXEC_MAX_BUFFER = 1024 * 1024;
const CHECK_EXEC_MAX_BUFFER = 256 * 1024;
const MAX_EXCERPT_FILE_BYTES = 512 * 1024;
const MAX_CHECK_FILE_BYTES = 2 * 1024 * 1024;
const MAX_PACKAGE_JSON_BYTES = 256 * 1024;
const MAX_HTML_SCRIPT_BLOCKS = 64;
const MAX_HTML_CHECK_TIME_MS = 10_000;
const DISPLAY_FILE_CAP = 12;
const VERIFY_FILE_CAP = 64;
const READ_CHUNK_BYTES = 16_384;
const PYTHON_COMPILE_SCRIPT =
  "import sys; compile(sys.stdin.buffer.read(), sys.argv[1], 'exec', dont_inherit=True)";

let cachedGitExecutable: string | null | undefined;
let cachedPythonExecutable: { bin: string; prefixArgs: string[] } | null | undefined;

function buildMinimalCheckEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of MINIMAL_ENV_ALLOWLIST) {
    const val = baseEnv[key];
    if (typeof val === "string") env[key] = val;
  }
  return env;
}

function buildMinimalGitEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = buildMinimalCheckEnv(baseEnv);
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_CONFIG_NOSYSTEM = "1";
  if (process.platform !== "win32") {
    env.GIT_CONFIG_GLOBAL = "/dev/null";
  }
  return env;
}

function isTrustedPathDir(dir: string, platform: NodeJS.Platform): boolean {
  if (platform === "win32") {
    if (!/^(?:[A-Za-z]:[\\/]|\\\\)/.test(dir) && !path.isAbsolute(dir)) return false;
  } else if (!dir.startsWith("/")) {
    return false;
  }
  try {
    const st = statSync(dir);
    if (!st.isDirectory()) return false;
    if (platform !== "win32" && (st.mode & 0o002) !== 0 && (st.mode & 0o1000) === 0) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function isExecutableFile(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    const st = statSync(candidate);
    if (!st.isFile()) return false;
    if (platform !== "win32") {
      if ((st.mode & 0o002) !== 0) return false;
      accessSync(candidate, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function stripOuterQuotes(dir: string): string {
  if (dir.length >= 2 && dir.startsWith('"') && dir.endsWith('"')) {
    return dir.slice(1, -1).trim();
  }
  return dir;
}

type ExecutableEntry = { binName: string; prefixArgs: string[] };
type ResolvedExecutable = { bin: string; prefixArgs: string[] };

function findExecutableInTrustedPath(
  entriesForPlatform: (platform: NodeJS.Platform) => readonly ExecutableEntry[],
  fallbacksForPlatform: (platform: NodeJS.Platform) => readonly string[],
  options?: { envPath?: string; platform?: NodeJS.Platform },
): ResolvedExecutable | null {
  const platform = options?.platform ?? process.platform;
  const envPath = options?.envPath ?? process.env.PATH ?? "";
  const pathSep = platform === "win32" ? ";" : path.delimiter;
  const entries = entriesForPlatform(platform);

  for (const rawDir of envPath.split(pathSep)) {
    const dir = stripOuterQuotes(rawDir.trim());
    if (!dir || !isTrustedPathDir(dir, platform)) continue;
    for (const entry of entries) {
      const candidate = path.join(dir, entry.binName);
      if (isExecutableFile(candidate, platform)) {
        return { bin: candidate, prefixArgs: [...entry.prefixArgs] };
      }
    }
  }

  for (const candidate of fallbacksForPlatform(platform)) {
    if (isExecutableFile(candidate, platform)) {
      const prefixArgs = candidate.toLowerCase().endsWith("\\py.exe") ? ["-3"] : [];
      return { bin: candidate, prefixArgs };
    }
  }
  return null;
}

/** Resolves the git executable by scanning trusted absolute `PATH` entries first, then standard install locations. */
export function resolveGitExecutable(options?: {
  envPath?: string;
  platform?: NodeJS.Platform;
  bypassCache?: boolean;
}): string | null {
  const useCache =
    !options?.bypassCache && options?.envPath === undefined && options?.platform === undefined;
  if (useCache && cachedGitExecutable !== undefined) return cachedGitExecutable;

  const found = findExecutableInTrustedPath(
    (platform) => [{ binName: platform === "win32" ? "git.exe" : "git", prefixArgs: [] }],
    (platform) => (platform === "win32" ? WIN32_GIT_CANDIDATE_PATHS : POSIX_GIT_CANDIDATE_PATHS),
    options,
  );
  const result = found?.bin ?? null;
  if (useCache) cachedGitExecutable = result;
  return result;
}

/** Resolves a Python 3 interpreter from trusted absolute `PATH` entries or standard install locations. */
export function resolvePythonExecutable(options?: {
  envPath?: string;
  platform?: NodeJS.Platform;
  bypassCache?: boolean;
}): { bin: string; prefixArgs: string[] } | null {
  const useCache =
    !options?.bypassCache && options?.envPath === undefined && options?.platform === undefined;
  if (useCache && cachedPythonExecutable !== undefined) return cachedPythonExecutable;

  const result = findExecutableInTrustedPath(
    (platform) =>
      platform === "win32"
        ? [
            { binName: "python.exe", prefixArgs: [] },
            { binName: "py.exe", prefixArgs: ["-3"] },
          ]
        : [{ binName: "python3", prefixArgs: [] }],
    (platform) => (platform === "win32" ? WIN32_PYTHON_CANDIDATE_PATHS : POSIX_PYTHON_CANDIDATE_PATHS),
    options,
  );
  if (useCache) cachedPythonExecutable = result;
  return result;
}

function readSortedEntries(dir: string) {
  try {
    return readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return null;
  }
}

function statRegularFile(absPath: string): { size: number; mtimeMs: number } | null {
  try {
    const st = lstatSync(absPath);
    return st.isFile() ? { size: st.size, mtimeMs: Math.trunc(st.mtimeMs) } : null;
  } catch {
    return null;
  }
}

function isSameFileMeta(a?: { size: number; mtimeMs: number }, b?: { size: number; mtimeMs: number }): boolean {
  if (!a || !b) return false;
  return a.size === b.size && a.mtimeMs === b.mtimeMs;
}

function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}

function safeRealpath(target: string): string | null {
  try {
    return realpathSync(target);
  } catch {
    return null;
  }
}

function isWithinRealRoot(realPath: string, realRoot: string): boolean {
  return realPath === realRoot || realPath.startsWith(`${realRoot}${path.sep}`);
}

function isLexicallyUnderRoot(root: string, abs: string): boolean {
  return abs !== root && abs.startsWith(`${root}${path.sep}`);
}

function isEnoent(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === "ENOENT";
}

function isErrnoCode(err: unknown, code: string): boolean {
  return (err as NodeJS.ErrnoException)?.code === code;
}

function inspectWorkspaceLexicalPath(cwd: string, relOrAbs: string): ControlledWorkspaceFileResult {
  const root = path.resolve(cwd);
  const abs = path.isAbsolute(relOrAbs) ? path.resolve(relOrAbs) : path.resolve(root, relOrAbs);
  if (!isLexicallyUnderRoot(root, abs)) {
    return { ok: false, reason: "outside" };
  }
  const rel = toPosix(path.relative(root, abs));
  if (!rel || rel === "." || rel.startsWith("..")) {
    return { ok: false, reason: "outside" };
  }
  const segments = rel.split("/").filter(Boolean);
  let cursor = root;
  let leafStat: Stats | undefined;
  for (let i = 0; i < segments.length; i += 1) {
    cursor = path.join(cursor, segments[i]!);
    let st: Stats;
    try {
      st = lstatSync(cursor);
    } catch (err) {
      if (isEnoent(err)) return { ok: false, reason: "missing", abs, rel };
      if (isErrnoCode(err, "ENOTDIR")) return { ok: false, reason: "non_regular", abs, rel };
      return { ok: false, reason: "unreadable", abs, rel };
    }
    if (st.isSymbolicLink()) return { ok: false, reason: "symlink", abs, rel };
    const isLeaf = i === segments.length - 1;
    if (!isLeaf && !st.isDirectory()) return { ok: false, reason: "non_regular", abs, rel };
    if (isLeaf && !st.isFile()) return { ok: false, reason: "non_regular", abs, rel };
    if (isLeaf) leafStat = st;
  }
  const realRoot = safeRealpath(root) ?? root;
  const realTarget = safeRealpath(abs);
  if (!realTarget || !isWithinRealRoot(realTarget, realRoot)) {
    return { ok: false, reason: "symlink", abs, rel };
  }
  return { ok: true, abs, rel, stat: leafStat };
}

function readFdBoundedBytes(fd: number, maxBytes: number): { ok: true; bytes: Buffer } | { ok: false; reason: "too_large" | "unreadable" } {
  const chunks: Buffer[] = [];
  let total = 0;
  const limit = maxBytes + 1;
  while (total < limit) {
    const chunkSize = Math.min(READ_CHUNK_BYTES, limit - total);
    const buf = Buffer.allocUnsafe(chunkSize);
    let bytesRead: number;
    try {
      bytesRead = readSync(fd, buf, 0, chunkSize, null);
    } catch {
      return { ok: false, reason: "unreadable" };
    }
    if (bytesRead <= 0) break;
    total += bytesRead;
    if (total > maxBytes) {
      return { ok: false, reason: "too_large" };
    }
    chunks.push(bytesRead === chunkSize ? buf : buf.subarray(0, bytesRead));
  }
  return { ok: true, bytes: Buffer.concat(chunks, total) };
}

/** Reads a workspace regular file safely using internal-segment lstat checks, O_NOFOLLOW | O_NONBLOCK open, fstat verification, and bounded chunk reads. */
export function readBoundedRegularWorkspaceFile(
  cwd: string,
  relOrAbs: string,
  maxBytes: number,
  options?: { requireSingleLink?: boolean },
): ControlledWorkspaceFileResult {
  const safeMax = Number.isFinite(maxBytes) && maxBytes >= 0 ? Math.floor(maxBytes) : 0;
  const check = inspectWorkspaceLexicalPath(cwd, relOrAbs);
  if (!check.ok || !check.abs || !check.rel || !check.stat) return check;
  if (options?.requireSingleLink && process.platform !== "win32" && check.stat.nlink > 1) {
    return { ok: false, reason: "hardlink", abs: check.abs, rel: check.rel };
  }
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = openSync(check.abs, openFlags);
  } catch (err) {
    if (isErrnoCode(err, "ELOOP")) return { ok: false, reason: "symlink", abs: check.abs, rel: check.rel };
    if (isEnoent(err)) return { ok: false, reason: "missing", abs: check.abs, rel: check.rel };
    return { ok: false, reason: "unreadable", abs: check.abs, rel: check.rel };
  }
  try {
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile()) {
      return { ok: false, reason: "non_regular", abs: check.abs, rel: check.rel };
    }
    if (process.platform !== "win32" && (fdStat.dev !== check.stat.dev || fdStat.ino !== check.stat.ino)) {
      return { ok: false, reason: "raced", abs: check.abs, rel: check.rel };
    }
    if (options?.requireSingleLink && process.platform !== "win32" && fdStat.nlink > 1) {
      return { ok: false, reason: "hardlink", abs: check.abs, rel: check.rel };
    }
    const readRes = readFdBoundedBytes(fd, safeMax);
    if (!readRes.ok) {
      return { ok: false, reason: readRes.reason, abs: check.abs, rel: check.rel };
    }
    return { ok: true, abs: check.abs, rel: check.rel, bytes: readRes.bytes, stat: fdStat };
  } catch {
    return { ok: false, reason: "unreadable", abs: check.abs, rel: check.rel };
  } finally {
    closeSync(fd);
  }
}

function resolveUnderWorkspace(cwd: string, relOrAbs: string): { abs: string; rel: string } | null {
  const root = path.resolve(cwd);
  const abs = path.isAbsolute(relOrAbs) ? path.resolve(relOrAbs) : path.resolve(root, relOrAbs);
  if (abs !== root && !abs.startsWith(`${root}${path.sep}`)) return null;
  const rel = toPosix(path.relative(root, abs));
  if (!rel || rel === "." || rel.startsWith("..")) return null;

  const realRoot = safeRealpath(root) ?? root;
  let existsLexically = false;
  try {
    lstatSync(abs);
    existsLexically = true;
  } catch {
    existsLexically = false;
  }
  if (existsLexically) {
    const realTarget = safeRealpath(abs);
    if (!realTarget || !isWithinRealRoot(realTarget, realRoot)) return null;
    return { abs, rel };
  }

  let parent = path.dirname(abs);
  while (parent !== root && parent.startsWith(`${root}${path.sep}`)) {
    try {
      lstatSync(parent);
      break;
    } catch {
      const next = path.dirname(parent);
      if (next === parent) break;
      parent = next;
    }
  }
  const realParent = safeRealpath(parent);
  if (!realParent || !isWithinRealRoot(realParent, realRoot)) return null;
  return { abs, rel };
}

function probeDirectoryEntries(dir: string, depth: number, budget: { visited: number }): "existing" | "unknown" | null {
  if (depth > 3) return null;
  const entries = readSortedEntries(dir);
  if (!entries) return null;
  for (const entry of entries.filter((item) => !WORKSPACE_PROBE_IGNORE.has(item.name))) {
    if (budget.visited >= 100) return "unknown";
    budget.visited += 1;
    if (entry.isFile()) return "existing";
    if (!entry.isDirectory()) continue;
    const nested = probeDirectoryEntries(path.join(dir, entry.name), depth + 1, budget);
    if (nested) return nested;
  }
  return null;
}

/** Quickly detects whether cwd contains an existing project, is empty, or is unavailable. */
export function detectWorkspaceProjectState(cwd?: string): WorkspaceProjectState {
  if (!cwd || !existsSync(cwd)) return "unknown";
  const root = path.resolve(cwd);
  if (!readSortedEntries(root)) return "unknown";
  return probeDirectoryEntries(root, 0, { visited: 0 }) ?? "empty";
}

/** Detects whether an isolated worker reply is waiting on human login/device-code auth or a user decision. */
export function detectWorkerAwaitingUserInput(replyText: string): { awaiting: boolean; reason?: string } {
  const trimmed = replyText.trim();
  if (!trimmed) return { awaiting: false };
  const isZh = CJK_CHAR_RE.test(trimmed);
  if (AUTH_WAIT_RE.test(trimmed)) {
    return {
      awaiting: true,
      reason: isZh ? "等待用户完成授权或登录" : "Waiting for user authorization or login",
    };
  }
  if (DECISION_WAIT_RE.test(trimmed)) {
    return {
      awaiting: true,
      reason: isZh ? "等待用户确认或决策" : "Waiting for user confirmation or decision",
    };
  }
  return { awaiting: false };
}

function walkSnapshotSync(params: {
  root: string;
  dir: string;
  depth: number;
  maxFiles: number;
  deadline: number;
  out: WorkspaceSnapshot;
}): void {
  const { root, dir, depth, maxFiles, deadline, out } = params;
  if (depth > 8 || out.size >= maxFiles || Date.now() >= deadline) return;
  const entries = readSortedEntries(dir);
  if (!entries) return;
  for (const entry of entries) {
    if (out.size >= maxFiles || Date.now() >= deadline) return;
    if (SKIP_DIRS.has(entry.name)) continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSnapshotSync({ root, dir: abs, depth: depth + 1, maxFiles, deadline, out });
    } else if (entry.isFile()) {
      const meta = statRegularFile(abs);
      if (meta) out.set(toPosix(path.relative(root, abs)), meta);
    }
  }
}

/** Captures a lightweight size/mtime snapshot of files under cwd (depth <= 8, bounded count & time). */
export function snapshotWorkspaceFiles(
  cwd?: string,
  options?: { maxFiles?: number; timeBudgetMs?: number },
): WorkspaceSnapshot {
  const out: WorkspaceSnapshot = new Map();
  if (!cwd || !existsSync(cwd)) return out;
  const root = path.resolve(cwd);
  walkSnapshotSync({
    root,
    dir: root,
    depth: 0,
    maxFiles: options?.maxFiles ?? DEFAULT_MAX_SNAPSHOT_FILES,
    deadline: Date.now() + (options?.timeBudgetMs ?? DEFAULT_SYNC_SNAPSHOT_BUDGET_MS),
    out,
  });
  return out;
}

async function readSortedEntriesAsync(dir: string) {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return null;
  }
}

async function statRegularFileAsync(absPath: string): Promise<{ size: number; mtimeMs: number } | null> {
  try {
    const st = await lstat(absPath);
    return st.isFile() ? { size: st.size, mtimeMs: Math.trunc(st.mtimeMs) } : null;
  } catch {
    return null;
  }
}

interface AsyncSnapshotState {
  root: string;
  maxFiles: number;
  budgetMs: number;
  deadline: number;
  files: WorkspaceSnapshot;
  truncated: boolean;
  truncateReason?: string;
}

function checkSnapshotBudget(state: AsyncSnapshotState): boolean {
  if (state.files.size >= state.maxFiles) {
    state.truncated = true;
    state.truncateReason = `Workspace scan exceeded ${state.maxFiles} file limit`;
    return false;
  }
  if (Date.now() >= state.deadline) {
    state.truncated = true;
    state.truncateReason = `Workspace scan exceeded ${state.budgetMs}ms budget`;
    return false;
  }
  return true;
}

async function walkSnapshotAsync(state: AsyncSnapshotState, dir: string, depth: number): Promise<void> {
  if (depth > 8 || state.truncated || !checkSnapshotBudget(state)) return;
  const entries = await readSortedEntriesAsync(dir);
  if (!entries) return;
  for (const entry of entries) {
    if (!checkSnapshotBudget(state)) return;
    if (SKIP_DIRS.has(entry.name)) continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkSnapshotAsync(state, abs, depth + 1);
      continue;
    }
    if (!entry.isFile()) continue;
    const meta = await statRegularFileAsync(abs);
    if (meta) state.files.set(toPosix(path.relative(state.root, abs)), meta);
  }
}

/** Captures a bounded async workspace file snapshot without blocking the host event loop. */
export async function snapshotWorkspaceFilesAsync(
  cwd?: string,
  options?: { maxFiles?: number; timeBudgetMs?: number },
): Promise<WorkspaceSnapshotResult> {
  const files: WorkspaceSnapshot = new Map();
  if (!cwd || !existsSync(cwd)) return { files, truncated: false };
  const budgetMs = options?.timeBudgetMs ?? DEFAULT_ASYNC_SNAPSHOT_BUDGET_MS;
  const state: AsyncSnapshotState = {
    root: path.resolve(cwd),
    maxFiles: options?.maxFiles ?? DEFAULT_MAX_SNAPSHOT_FILES,
    budgetMs,
    deadline: Date.now() + budgetMs,
    files,
    truncated: false,
  };
  await walkSnapshotAsync(state, state.root, 0);
  return {
    files: state.files,
    truncated: state.truncated,
    ...(state.truncateReason ? { truncateReason: state.truncateReason } : {}),
  };
}

function parseGitPorcelainZ(stdout: string): Array<{ status: string; path: string }> {
  const out: Array<{ status: string; path: string }> = [];
  const parts = stdout.split("\0");
  for (let i = 0; i < parts.length; i += 1) {
    const entry = parts[i] ?? "";
    if (entry.length < 4 || entry[2] !== " ") continue;
    const status = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (status[0] === "R" || status[1] === "R" || status[0] === "C" || status[1] === "C") {
      // git status --porcelain -z emits destination first, then source as the next NUL token.
      i += 1;
    }
    if (filePath) out.push({ status, path: toPosix(filePath) });
  }
  return out;
}

function prefixRepoRel(repoRel: string, fileRel: string): string {
  return repoRel ? `${repoRel}/${fileRel}` : fileRel;
}

function walkNestedGitReposSync(
  root: string,
  dir: string,
  depth: number,
  deadline: number,
  repos: string[],
): void {
  if (depth > NESTED_REPO_MAX_DEPTH || repos.length >= MAX_NESTED_REPOS || Date.now() >= deadline) return;
  const entries = readSortedEntries(dir);
  if (!entries) return;
  for (const entry of entries) {
    if (repos.length >= MAX_NESTED_REPOS || Date.now() >= deadline) return;
    if (!entry.isDirectory() || entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
    const abs = path.join(dir, entry.name);
    if (existsSync(path.join(abs, ".git"))) {
      repos.push(toPosix(path.relative(root, abs)));
    } else if (depth < NESTED_REPO_MAX_DEPTH) {
      walkNestedGitReposSync(root, abs, depth + 1, deadline, repos);
    }
  }
}

function discoverNestedGitReposSync(cwd: string): string[] {
  const root = path.resolve(cwd);
  if (existsSync(path.join(root, ".git"))) return [""];
  const repos: string[] = [];
  walkNestedGitReposSync(root, root, 1, Date.now() + 150, repos);
  return repos.sort((a, b) => a.localeCompare(b));
}

async function walkNestedGitReposAsync(
  root: string,
  dir: string,
  depth: number,
  deadline: number,
  repos: string[],
): Promise<void> {
  if (depth > NESTED_REPO_MAX_DEPTH || repos.length >= MAX_NESTED_REPOS || Date.now() >= deadline) return;
  const entries = await readSortedEntriesAsync(dir);
  if (!entries) return;
  for (const entry of entries) {
    if (repos.length >= MAX_NESTED_REPOS || Date.now() >= deadline) return;
    if (!entry.isDirectory() || entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
    const abs = path.join(dir, entry.name);
    if (existsSync(path.join(abs, ".git"))) {
      repos.push(toPosix(path.relative(root, abs)));
    } else if (depth < NESTED_REPO_MAX_DEPTH) {
      await walkNestedGitReposAsync(root, abs, depth + 1, deadline, repos);
    }
  }
}

async function discoverNestedGitReposAsync(cwd: string): Promise<string[]> {
  const root = path.resolve(cwd);
  if (existsSync(path.join(root, ".git"))) return [""];
  const repos: string[] = [];
  await walkNestedGitReposAsync(root, root, 1, Date.now() + 250, repos);
  return repos.sort((a, b) => a.localeCompare(b));
}

async function listGitChangedEntries(
  repoCwd: string,
  gitTrustMode: GitTrustMode = "trusted_repo",
): Promise<Array<{ status: string; path: string }>> {
  if (gitTrustMode === "untrusted_snapshot_only") return [];
  const gitBin = resolveGitExecutable();
  if (!gitBin || !existsSync(path.join(repoCwd, ".git"))) return [];
  try {
    const { stdout } = await execFileAsync(
      gitBin,
      ["-C", repoCwd, ...GIT_SAFE_CONFIG_ARGS, "status", "--porcelain", "-uall", "-z"],
      { timeout: 2_500, env: buildMinimalGitEnv(), maxBuffer: GIT_EXEC_MAX_BUFFER, killSignal: "SIGKILL" },
    );
    return parseGitPorcelainZ(stdout);
  } catch {
    return [];
  }
}

function readGitHeadSync(gitBin: string, repoCwd: string): string | undefined {
  try {
    const headOut = execFileSync(gitBin, ["-C", repoCwd, ...GIT_SAFE_CONFIG_ARGS, "rev-parse", "HEAD"], {
      encoding: "utf8",
      timeout: 1_500,
      env: buildMinimalGitEnv(),
      maxBuffer: GIT_EXEC_MAX_BUFFER,
      killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return headOut && SAFE_GIT_REF_RE.test(headOut) ? headOut : undefined;
  } catch {
    return undefined;
  }
}

async function readGitHeadAsync(gitBin: string, repoCwd: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(gitBin, ["-C", repoCwd, ...GIT_SAFE_CONFIG_ARGS, "rev-parse", "HEAD"], {
      timeout: 1_500,
      env: buildMinimalGitEnv(),
      maxBuffer: GIT_EXEC_MAX_BUFFER,
      killSignal: "SIGKILL",
    });
    const headOut = stdout.trim();
    return headOut && SAFE_GIT_REF_RE.test(headOut) ? headOut : undefined;
  } catch {
    return undefined;
  }
}

function readGitDirtySync(
  gitBin: string,
  repoCwd: string,
  relRoot = "",
): Map<string, GitDirtyEntry> | undefined {
  try {
    const statusOut = execFileSync(
      gitBin,
      ["-C", repoCwd, ...GIT_SAFE_CONFIG_ARGS, "status", "--porcelain", "-uall", "-z"],
      {
        encoding: "utf8",
        timeout: 1_500,
        env: buildMinimalGitEnv(),
        maxBuffer: GIT_EXEC_MAX_BUFFER,
        killSignal: "SIGKILL",
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    const gitDirty = new Map<string, GitDirtyEntry>();
    for (const entry of parseGitPorcelainZ(statusOut)) {
      const resolved = resolveUnderWorkspace(repoCwd, entry.path);
      if (!resolved) continue;
      const meta = statRegularFile(resolved.abs);
      if (meta) {
        gitDirty.set(prefixRepoRel(relRoot, resolved.rel), { status: entry.status, ...meta });
      } else if (entry.status.includes("D")) {
        gitDirty.set(prefixRepoRel(relRoot, resolved.rel), {
          status: entry.status,
          size: -1,
          mtimeMs: -1,
          deleted: true,
        });
      }
    }
    return gitDirty;
  } catch {
    return undefined;
  }
}

async function readGitDirtyAsync(
  gitBin: string,
  repoCwd: string,
  relRoot = "",
): Promise<Map<string, GitDirtyEntry> | undefined> {
  try {
    const { stdout } = await execFileAsync(
      gitBin,
      ["-C", repoCwd, ...GIT_SAFE_CONFIG_ARGS, "status", "--porcelain", "-uall", "-z"],
      { timeout: 1_500, env: buildMinimalGitEnv(), maxBuffer: GIT_EXEC_MAX_BUFFER, killSignal: "SIGKILL" },
    );
    const gitDirty = new Map<string, GitDirtyEntry>();
    for (const entry of parseGitPorcelainZ(stdout)) {
      const resolved = resolveUnderWorkspace(repoCwd, entry.path);
      if (!resolved) continue;
      const meta = await statRegularFileAsync(resolved.abs);
      if (meta) {
        gitDirty.set(prefixRepoRel(relRoot, resolved.rel), { status: entry.status, ...meta });
      } else if (entry.status.includes("D")) {
        gitDirty.set(prefixRepoRel(relRoot, resolved.rel), {
          status: entry.status,
          size: -1,
          mtimeMs: -1,
          deleted: true,
        });
      }
    }
    return gitDirty;
  } catch {
    return undefined;
  }
}

/** Captures both a bounded file snapshot and pre-existing git HEAD / dirty baseline before execution. */
export function captureWorkspaceBaseline(
  cwd?: string,
  options?: { gitTrustMode?: GitTrustMode },
): WorkspaceBaseline {
  const files = snapshotWorkspaceFiles(cwd);
  if (!cwd || options?.gitTrustMode === "untrusted_snapshot_only") {
    return { files };
  }
  const gitBin = resolveGitExecutable();
  if (!gitBin) {
    return { files };
  }
  const root = path.resolve(cwd);
  if (existsSync(path.join(root, ".git"))) {
    const gitHead = readGitHeadSync(gitBin, root);
    const gitDirty = readGitDirtySync(gitBin, root);
    return {
      files,
      ...(gitHead ? { gitHead } : {}),
      ...(gitDirty ? { gitDirty } : {}),
    };
  }
  const repoRoots = discoverNestedGitReposSync(root);
  if (repoRoots.length === 0) return { files };
  const nestedRepos: GitRepoBaseline[] = repoRoots.map((relRoot) => {
    const repoAbs = path.join(root, relRoot);
    const gitHead = readGitHeadSync(gitBin, repoAbs);
    const gitDirty = readGitDirtySync(gitBin, repoAbs, relRoot);
    return {
      relRoot,
      ...(gitHead ? { gitHead } : {}),
      ...(gitDirty ? { gitDirty } : {}),
    };
  });
  return { files, nestedRepos };
}

/** Non-blocking async baseline capture supporting root git repos and shallow multi-repo directories. */
export async function captureWorkspaceBaselineAsync(
  cwd?: string,
  options?: { maxFiles?: number; timeBudgetMs?: number; gitTrustMode?: GitTrustMode },
): Promise<WorkspaceBaseline> {
  const snap = await snapshotWorkspaceFilesAsync(cwd, options);
  const base: WorkspaceBaseline = {
    files: snap.files,
    ...(snap.truncated ? { truncated: true, truncateReason: snap.truncateReason } : {}),
  };
  if (!cwd || options?.gitTrustMode === "untrusted_snapshot_only") return base;
  const gitBin = resolveGitExecutable();
  if (!gitBin) return base;
  const root = path.resolve(cwd);
  if (existsSync(path.join(root, ".git"))) {
    const [gitHead, gitDirty] = await Promise.all([readGitHeadAsync(gitBin, root), readGitDirtyAsync(gitBin, root)]);
    return {
      ...base,
      ...(gitHead ? { gitHead } : {}),
      ...(gitDirty ? { gitDirty } : {}),
    };
  }
  const repoRoots = await discoverNestedGitReposAsync(root);
  if (repoRoots.length === 0) return base;
  const nestedRepos: GitRepoBaseline[] = [];
  for (let i = 0; i < repoRoots.length; i += 4) {
    const chunk = repoRoots.slice(i, i + 4);
    const results = await Promise.all(
      chunk.map(async (relRoot): Promise<GitRepoBaseline> => {
        const repoAbs = path.join(root, relRoot);
        const [gitHead, gitDirty] = await Promise.all([
          readGitHeadAsync(gitBin, repoAbs),
          readGitDirtyAsync(gitBin, repoAbs, relRoot),
        ]);
        return {
          relRoot,
          ...(gitHead ? { gitHead } : {}),
          ...(gitDirty ? { gitDirty } : {}),
        };
      }),
    );
    nestedRepos.push(...results);
  }
  return { ...base, nestedRepos };
}

function collectSnapshotDiffs(
  before: WorkspaceSnapshot | undefined,
  after: WorkspaceSnapshot,
  changed: Set<string>,
  deleted: Set<string>,
  afterTruncated = false,
): void {
  for (const [rel, meta] of after.entries()) {
    if (!isSameFileMeta(before?.get(rel), meta)) {
      changed.add(rel);
    }
  }
  if (before && !afterTruncated) {
    for (const rel of before.keys()) {
      if (!after.has(rel)) {
        deleted.add(rel);
      }
    }
  }
}

async function collectSnapshotGitFallback(
  cwd: string,
  before: WorkspaceSnapshot | undefined,
  after: WorkspaceSnapshot,
  changed: Set<string>,
  deleted: Set<string> | undefined,
  gitTrustMode: GitTrustMode = "trusted_repo",
): Promise<void> {
  if (gitTrustMode === "untrusted_snapshot_only") return;
  for (const entry of await listGitChangedEntries(cwd, gitTrustMode)) {
    const resolved = resolveUnderWorkspace(cwd, entry.path);
    if (!resolved) continue;
    const meta = statRegularFile(resolved.abs);
    if (!meta) {
      if (deleted && entry.status.includes("D")) {
        deleted.add(resolved.rel);
      }
      continue;
    }
    if (isSameFileMeta(before?.get(resolved.rel), after.get(resolved.rel))) continue;
    changed.add(resolved.rel);
  }
}

/** Computes relative workspace files added or modified since baseline snapshot. */
export async function diffWorkspaceSnapshots(
  before: WorkspaceSnapshot | undefined,
  cwd?: string,
  options?: { maxFiles?: number; timeBudgetMs?: number; gitTrustMode?: GitTrustMode },
): Promise<string[]> {
  if (!cwd || !existsSync(cwd)) return [];
  const after = await snapshotWorkspaceFilesAsync(cwd, options);
  const changed = new Set<string>();
  const deleted = new Set<string>();
  if (before) {
    collectSnapshotDiffs(before, after.files, changed, deleted, after.truncated);
  }
  if ((!before || changed.size === 0) && options?.gitTrustMode !== "untrusted_snapshot_only") {
    await collectSnapshotGitFallback(cwd, before, after.files, changed, deleted, options?.gitTrustMode);
  }
  return [...changed].sort((a, b) => a.localeCompare(b));
}

function isUnchangedGitDirtyEntry(
  fullRel: string,
  status: string,
  meta: { size: number; mtimeMs: number },
  dirtyMap?: Map<string, GitDirtyEntry>,
  fileMap?: WorkspaceSnapshot,
): boolean {
  const prevGit = dirtyMap?.get(fullRel);
  if (prevGit) {
    return !prevGit.deleted && prevGit.status === status && isSameFileMeta(prevGit, meta);
  }
  if (dirtyMap) return false;
  return isSameFileMeta(fileMap?.get(fullRel), meta);
}

async function collectGitDirtyDiffsForRepo(params: {
  repoCwd: string;
  relRoot: string;
  dirtyMap?: Map<string, GitDirtyEntry>;
  fileMap?: WorkspaceSnapshot;
  changed: Set<string>;
  deleted: Set<string>;
  gitTrustMode: GitTrustMode;
}): Promise<void> {
  for (const entry of await listGitChangedEntries(params.repoCwd, params.gitTrustMode)) {
    const resolved = resolveUnderWorkspace(params.repoCwd, entry.path);
    if (!resolved) continue;
    const meta = await statRegularFileAsync(resolved.abs);
    const fullRel = prefixRepoRel(params.relRoot, resolved.rel);
    if (!meta) {
      if (entry.status.includes("D")) {
        const prev = params.dirtyMap?.get(fullRel);
        if (prev?.deleted && prev.status === entry.status) continue;
        params.deleted.add(fullRel);
      }
      continue;
    }
    if (isUnchangedGitDirtyEntry(fullRel, entry.status, meta, params.dirtyMap, params.fileMap)) {
      continue;
    }
    params.changed.add(fullRel);
  }
}

async function applyGitDiffEntry(params: {
  repoCwd: string;
  relRoot: string;
  status: string;
  oldPath?: string;
  filePath: string;
  changed: Set<string>;
  deleted: Set<string>;
}): Promise<void> {
  const { repoCwd, relRoot, status, oldPath, filePath, changed, deleted } = params;
  if (status.startsWith("R") && oldPath) {
    const oldResolved = resolveUnderWorkspace(repoCwd, toPosix(oldPath));
    if (oldResolved && !(await statRegularFileAsync(oldResolved.abs))) {
      deleted.add(prefixRepoRel(relRoot, oldResolved.rel));
    }
    const newResolved = resolveUnderWorkspace(repoCwd, toPosix(filePath));
    if (newResolved && (await statRegularFileAsync(newResolved.abs))) {
      changed.add(prefixRepoRel(relRoot, newResolved.rel));
    }
    return;
  }
  const resolved = resolveUnderWorkspace(repoCwd, toPosix(filePath));
  if (!resolved) return;
  const exists = Boolean(await statRegularFileAsync(resolved.abs));
  if (status.startsWith("D")) {
    if (!exists) deleted.add(prefixRepoRel(relRoot, resolved.rel));
  } else if (exists) {
    changed.add(prefixRepoRel(relRoot, resolved.rel));
  }
}

function parseGitDiffNameStatusZ(
  diffOut: string,
): Array<{ status: string; oldPath?: string; filePath: string }> {
  const parsed: Array<{ status: string; oldPath?: string; filePath: string }> = [];
  const tokens = diffOut.split("\0");
  for (let i = 0; i < tokens.length; i += 1) {
    const status = tokens[i] ?? "";
    if (!status) continue;
    if (status.startsWith("R") || status.startsWith("C")) {
      const oldPath = tokens[i + 1] ?? "";
      const newPath = tokens[i + 2] ?? "";
      i += 2;
      if (newPath) parsed.push({ status, oldPath, filePath: newPath });
      continue;
    }
    const filePath = tokens[i + 1] ?? "";
    i += 1;
    if (filePath) parsed.push({ status, filePath });
  }
  return parsed;
}

async function collectGitCommittedDiffsForRepo(
  repoCwd: string,
  relRoot: string,
  baseHead: string,
  changed: Set<string>,
  deleted: Set<string>,
  gitTrustMode: GitTrustMode = "trusted_repo",
): Promise<void> {
  if (gitTrustMode === "untrusted_snapshot_only" || !SAFE_GIT_REF_RE.test(baseHead)) return;
  const gitBin = resolveGitExecutable();
  if (!gitBin) return;
  try {
    const currentHead = await readGitHeadAsync(gitBin, repoCwd);
    if (!currentHead || currentHead === baseHead || !SAFE_GIT_REF_RE.test(currentHead)) return;
    const { stdout: diffOut } = await execFileAsync(
      gitBin,
      [
        "-C",
        repoCwd,
        ...GIT_SAFE_CONFIG_ARGS,
        "diff",
        "--name-status",
        "-z",
        "--no-ext-diff",
        "--no-textconv",
        baseHead,
        "HEAD",
      ],
      { timeout: 2_500, env: buildMinimalGitEnv(), maxBuffer: GIT_EXEC_MAX_BUFFER, killSignal: "SIGKILL" },
    );
    for (const entry of parseGitDiffNameStatusZ(diffOut)) {
      await applyGitDiffEntry({ repoCwd, relRoot, ...entry, changed, deleted });
    }
  } catch {
    // Ignore git commit comparison errors.
  }
}

export async function readBoundedGitDiffStat(
  cwd: string,
  baseGitHead?: string,
  relPaths?: readonly string[],
  options?: { gitTrustMode?: GitTrustMode },
): Promise<string | undefined> {
  if (options?.gitTrustMode === "untrusted_snapshot_only") return undefined;
  const gitBin = resolveGitExecutable();
  if (!gitBin || !existsSync(path.join(path.resolve(cwd), ".git"))) return undefined;
  const safeHead = baseGitHead && SAFE_GIT_REF_RE.test(baseGitHead) ? baseGitHead : "HEAD";
  const pathSpecs = (relPaths ?? [])
    .map((p) => p.trim())
    .filter((p) => p && !p.startsWith("-") && !p.startsWith(".worktrees/") && !p.startsWith("node_modules/"))
    .slice(0, 24);
  const args = [
    "-C",
    path.resolve(cwd),
    ...GIT_SAFE_CONFIG_ARGS,
    "diff",
    "--stat",
    "--no-ext-diff",
    "--no-textconv",
    safeHead,
  ];
  if (pathSpecs.length > 0) {
    args.push("--", ...pathSpecs);
  }
  try {
    const { stdout } = await execFileAsync(gitBin, args, {
      timeout: 1_500,
      env: buildMinimalGitEnv(),
      maxBuffer: GIT_EXEC_MAX_BUFFER,
      killSignal: "SIGKILL",
    });
    const trimmed = stdout.trim();
    return trimmed ? trimmed.slice(0, 1_200) : undefined;
  } catch {
    return undefined;
  }
}

export interface WorkspaceDiffDetails {
  changedFiles: string[];
  deletedFiles: string[];
  afterFiles: WorkspaceSnapshot;
  nestedRepoRoots: string[];
  hasRootGit: boolean;
  truncated: boolean;
  truncateReason?: string;
}

async function diffSingleNestedRepo(params: {
  root: string;
  relRoot: string;
  repoBaseline: GitRepoBaseline | undefined;
  baselineFiles: WorkspaceSnapshot | undefined;
  changed: Set<string>;
  deleted: Set<string>;
  gitTrustMode: GitTrustMode;
}): Promise<void> {
  const repoAbs = path.join(params.root, params.relRoot);
  if (!existsSync(path.join(repoAbs, ".git"))) return;
  await collectGitDirtyDiffsForRepo({
    repoCwd: repoAbs,
    relRoot: params.relRoot,
    dirtyMap: params.repoBaseline?.gitDirty,
    fileMap: params.baselineFiles,
    changed: params.changed,
    deleted: params.deleted,
    gitTrustMode: params.gitTrustMode,
  });
  if (params.repoBaseline?.gitHead) {
    await collectGitCommittedDiffsForRepo(
      repoAbs,
      params.relRoot,
      params.repoBaseline.gitHead,
      params.changed,
      params.deleted,
      params.gitTrustMode,
    );
  }
}

async function diffNestedRepos(params: {
  root: string;
  baseline: WorkspaceBaseline | undefined;
  changed: Set<string>;
  deleted: Set<string>;
  gitTrustMode: GitTrustMode;
}): Promise<string[]> {
  const baselineRepoMap = new Map((params.baseline?.nestedRepos ?? []).map((r) => [r.relRoot, r]));
  const discoveredRoots = await discoverNestedGitReposAsync(params.root);
  const nestedRepoRoots = [...new Set([...baselineRepoMap.keys(), ...discoveredRoots])].sort((a, b) =>
    a.localeCompare(b),
  );
  for (let i = 0; i < nestedRepoRoots.length; i += 4) {
    const chunk = nestedRepoRoots.slice(i, i + 4);
    await Promise.all(
      chunk.map((relRoot) =>
        diffSingleNestedRepo({
          root: params.root,
          relRoot,
          repoBaseline: baselineRepoMap.get(relRoot),
          baselineFiles: params.baseline?.files,
          changed: params.changed,
          deleted: params.deleted,
          gitTrustMode: params.gitTrustMode,
        }),
      ),
    );
  }
  return nestedRepoRoots;
}

export async function diffWorkspaceBaselineDetailed(
  baseline: WorkspaceBaseline | undefined,
  cwd: string,
  options?: { maxFiles?: number; timeBudgetMs?: number; gitTrustMode?: GitTrustMode },
): Promise<WorkspaceDiffDetails> {
  const root = path.resolve(cwd);
  const after = await snapshotWorkspaceFilesAsync(root, options);
  const changed = new Set<string>();
  const deleted = new Set<string>();
  collectSnapshotDiffs(baseline?.files, after.files, changed, deleted, after.truncated);

  const gitTrustMode: GitTrustMode = options?.gitTrustMode ?? "trusted_repo";
  let hasRootGit = false;
  let nestedRepoRoots: string[] = [];
  if (gitTrustMode !== "untrusted_snapshot_only") {
    hasRootGit = existsSync(path.join(root, ".git"));
    if (hasRootGit) {
      await collectGitDirtyDiffsForRepo({
        repoCwd: root,
        relRoot: "",
        dirtyMap: baseline?.gitDirty,
        fileMap: baseline?.files,
        changed,
        deleted,
        gitTrustMode,
      });
      if (baseline?.gitHead) {
        await collectGitCommittedDiffsForRepo(root, "", baseline.gitHead, changed, deleted, gitTrustMode);
      }
    } else {
      nestedRepoRoots = await diffNestedRepos({ root, baseline, changed, deleted, gitTrustMode });
    }
  }

  for (const rel of changed) {
    deleted.delete(rel);
  }

  return {
    changedFiles: [...changed].sort((a, b) => a.localeCompare(b)),
    deletedFiles: [...deleted].sort((a, b) => a.localeCompare(b)),
    afterFiles: after.files,
    nestedRepoRoots,
    hasRootGit,
    truncated: Boolean(after.truncated || baseline?.truncated),
    truncateReason: after.truncateReason ?? baseline?.truncateReason,
  };
}

/** Computes files added, modified, or committed since a WorkspaceBaseline without misattributing untouched dirty files. */
export async function diffWorkspaceBaseline(
  baseline: WorkspaceBaseline | undefined,
  cwd?: string,
  options?: { maxFiles?: number; timeBudgetMs?: number; gitTrustMode?: GitTrustMode },
): Promise<string[]> {
  if (!cwd || !existsSync(cwd)) return [];
  const details = await diffWorkspaceBaselineDetailed(baseline, cwd, options);
  return details.changedFiles;
}

const CLAUSE_SEPARATORS = new Set([",", "，", ";", "；", "。", "!", "！", "?", "？", "\n"]);

function isInArchiveMentionContext(text: string, matchIndex: number): boolean {
  const start = Math.max(0, matchIndex - 48);
  let clauseStart = start;
  for (let i = matchIndex - 1; i >= start; i -= 1) {
    if (CLAUSE_SEPARATORS.has(text[i]!)) {
      clauseStart = i + 1;
      break;
    }
  }
  const clauseBefore = text.slice(clauseStart, matchIndex);
  const lineEndIdx = text.indexOf("\n", matchIndex);
  const lineEnd = lineEndIdx >= 0 ? lineEndIdx : text.length;
  const immediateNote = text.slice(matchIndex, Math.min(lineEnd, matchIndex + 40));
  return ARCHIVE_REF_CONTEXT_RE.test(clauseBefore) || /^\S+\s*[（(]\s*(?:解压|extracted|from\s+archive)/i.test(immediateNote);
}

function normalizeClaimedCandidate(
  raw: string,
  matchIndex: number,
  text: string,
  cwd?: string,
): string | null {
  const cleaned = raw.trim().replace(/[),.;:'"`]+$/, "");
  if (!cleaned || /\s/.test(cleaned) || cleaned.startsWith("-") || /^https?:\/\//i.test(cleaned)) return null;
  if (/(?:providers\/antigravity\/|\/antigravity-acp\/brain\/|node_modules\/)/i.test(cleaned)) return null;
  if (cleaned.startsWith("/api/") || cleaned.startsWith("/v1/")) return null;
  if (cwd && path.isAbsolute(cleaned)) {
    const root = path.resolve(cwd);
    const abs = path.resolve(cleaned);
    if (!isLexicallyUnderRoot(root, abs)) return null;
    const relPosix = toPosix(path.relative(root, abs));
    return FILE_EXT_TOKEN_RE.test(relPosix) && !isInArchiveMentionContext(text, matchIndex) ? relPosix : null;
  }
  if (path.isAbsolute(cleaned) || cleaned.startsWith("..")) return null;
  const relPosix = toPosix(cleaned.replace(/^\.\//, ""));
  if (!FILE_EXT_TOKEN_RE.test(relPosix) || isInArchiveMentionContext(text, matchIndex)) return null;
  return relPosix;
}

const TRAILING_PATH_PUNCTUATION = new Set([")", ",", ".", ";", ":", "'", '"', "`"]);
const MAX_EXTERNAL_HASH_BYTES = 2 * 1024 * 1024;

function trimTrailingPathPunctuation(raw: string): string {
  const trimmed = raw.trim();
  let end = trimmed.length;
  while (end > 0 && TRAILING_PATH_PUNCTUATION.has(trimmed[end - 1]!)) {
    end -= 1;
  }
  return trimmed.slice(0, end);
}

export interface ExternalFileFingerprint {
  status?: "missing" | "file" | "unreadable";
  size: number;
  mtimeMs: number;
  sha256?: string;
}

function hashOpenExternalFd(fd: number, st: Stats): ExternalFileFingerprint {
  const fdStat = fstatSync(fd);
  if (!fdStat.isFile()) return { status: "unreadable", size: 0, mtimeMs: 0 };
  if (process.platform !== "win32" && (fdStat.dev !== st.dev || fdStat.ino !== st.ino)) {
    return { status: "unreadable", size: 0, mtimeMs: 0 };
  }
  if (fdStat.size > MAX_EXTERNAL_HASH_BYTES) {
    return { status: "file", size: fdStat.size, mtimeMs: fdStat.mtimeMs };
  }
  const readRes = readFdBoundedBytes(fd, MAX_EXTERNAL_HASH_BYTES);
  if (!readRes.ok) {
    return readRes.reason === "too_large"
      ? { status: "file", size: fdStat.size, mtimeMs: fdStat.mtimeMs }
      : { status: "unreadable", size: 0, mtimeMs: 0 };
  }
  return {
    status: "file",
    size: readRes.bytes.length,
    mtimeMs: fdStat.mtimeMs,
    sha256: createHash("sha256").update(readRes.bytes).digest("hex"),
  };
}

function readExternalFileFingerprint(absPath: string): ExternalFileFingerprint {
  let st: Stats;
  try {
    st = lstatSync(absPath);
  } catch (err) {
    return { status: isEnoent(err) ? "missing" : "unreadable", size: 0, mtimeMs: 0 };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { status: "unreadable", size: 0, mtimeMs: 0 };
  }
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = openSync(absPath, openFlags);
  } catch (err) {
    return { status: isEnoent(err) ? "missing" : "unreadable", size: 0, mtimeMs: 0 };
  }
  try {
    return hashOpenExternalFd(fd, st);
  } catch {
    return { status: "unreadable", size: 0, mtimeMs: 0 };
  } finally {
    closeSync(fd);
  }
}

/** Captures file fingerprints (including explicit `missing` state) for authorized external absolute paths outside `cwd`. */
export function captureExternalFileFingerprints(
  paths: readonly string[],
): Record<string, ExternalFileFingerprint> {
  const out: Record<string, ExternalFileFingerprint> = {};
  for (const absPath of paths) {
    if (!absPath || !path.isAbsolute(absPath) || Object.hasOwn(out, absPath)) continue;
    out[absPath] = readExternalFileFingerprint(absPath);
  }
  return out;
}

/** Extracts absolute file paths outside `cwd` mentioned in text or worker summary. */
export function extractExternalClaimedFilePaths(replyText: string, cwd?: string): string[] {
  const found = new Set<string>();
  const root = cwd ? path.resolve(cwd) : null;
  const sanitized = replyText
    .replace(FENCED_CODE_RE, " ")
    .replace(BACKTICK_SHELL_CMD_RE, " ");
  const inspect = (raw: string, matchIndex: number): void => {
    const cleaned = trimTrailingPathPunctuation(raw);
    if (!cleaned || /\s/.test(cleaned) || cleaned.startsWith("-") || /^https?:\/\//i.test(cleaned)) return;
    if (/(?:providers\/antigravity\/|\/antigravity-acp\/brain\/|node_modules\/)/i.test(cleaned)) return;
    if (cleaned.startsWith("/api/") || cleaned.startsWith("/v1/")) return;
    if (!path.isAbsolute(cleaned) || !FILE_EXT_TOKEN_RE.test(cleaned)) return;
    if (isInArchiveMentionContext(sanitized, matchIndex)) return;
    if (root && isLexicallyUnderRoot(root, path.resolve(cleaned))) return;
    if (cwd && resolveUnderWorkspace(cwd, cleaned)) return;
    found.add(cleaned);
  };
  for (const match of sanitized.matchAll(BACKTICK_SPAN_RE)) {
    if (match[1] && match.index !== undefined) inspect(match[1], match.index);
  }
  for (const match of sanitized.matchAll(BARE_TOKEN_RE)) {
    if (match[1] && match.index !== undefined) inspect(match[1], match.index);
  }
  return [...found].slice(0, 8);
}

function isExternalFingerprintMutated(
  current: ExternalFileFingerprint,
  prior: ExternalFileFingerprint,
): boolean {
  const priorStatus = prior.status ?? "file";
  if (priorStatus === "missing") return true;
  if (priorStatus !== "file") return false;
  if (current.sha256 && prior.sha256) {
    return current.sha256 !== prior.sha256;
  }
  return current.size !== prior.size;
}

function isAuthorizedExternalPathModified(
  absPath: string,
  priorFingerprints: Readonly<Record<string, ExternalFileFingerprint>> | undefined,
): boolean {
  if (!priorFingerprints || !Object.hasOwn(priorFingerprints, absPath)) return false;
  const current = readExternalFileFingerprint(absPath);
  if (current.status !== "file" || current.size <= 0) return false;
  return isExternalFingerprintMutated(current, priorFingerprints[absPath]!);
}

function filterAuthorizedExternalPaths(
  authorizedExternalPaths: readonly string[] | undefined,
  cwd: string,
): string[] {
  if (!authorizedExternalPaths || authorizedExternalPaths.length === 0) return [];
  const root = path.resolve(cwd);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of authorizedExternalPaths) {
    if (!raw || !path.isAbsolute(raw)) continue;
    const abs = path.resolve(raw);
    if (abs === root || isLexicallyUnderRoot(root, abs) || seen.has(abs)) continue;
    seen.add(abs);
    out.push(raw);
  }
  return out;
}

function evaluateExternalModifiedFiles(
  externalPaths: readonly string[],
  options: {
    priorFingerprints?: Readonly<Record<string, ExternalFileFingerprint>>;
  },
): string[] {
  if (externalPaths.length === 0) return [];
  const modified: string[] = [];
  for (const absPath of externalPaths) {
    if (isAuthorizedExternalPathModified(absPath, options.priorFingerprints)) {
      modified.push(absPath);
    }
  }
  return modified;
}

/** Extracts plausible file paths mentioned in the worker summary, ignoring URLs, shell cmds, and archive unpack hints. */
export function extractClaimedFilePaths(replyText: string, cwd?: string): string[] {
  const found = new Set<string>();
  const sanitized = replyText
    .replace(FENCED_CODE_RE, " ")
    .replace(BACKTICK_SHELL_CMD_RE, " ");

  for (const match of sanitized.matchAll(BACKTICK_SPAN_RE)) {
    if (!match[1] || match.index === undefined) continue;
    const candidate = normalizeClaimedCandidate(match[1], match.index, sanitized, cwd);
    if (candidate) found.add(candidate);
  }
  for (const match of sanitized.matchAll(BARE_TOKEN_RE)) {
    if (!match[1] || match.index === undefined) continue;
    const candidate = normalizeClaimedCandidate(match[1], match.index, sanitized, cwd);
    if (candidate) found.add(candidate);
  }
  return [...found].slice(0, 16);
}

function excerptPriority(rel: string): number {
  const ext = path.extname(rel).toLowerCase();
  if (ext === ".html" || ext === ".htm") return 0;
  if (ext === ".ts" || ext === ".tsx" || ext === ".js" || ext === ".mjs" || ext === ".cjs" || ext === ".jsx" || ext === ".py") {
    return 1;
  }
  if (ext === ".css" || ext === ".json") return 2;
  return 3;
}

/** Reads redacted excerpts of changed code/UI files via controlled non-blocking fd checks (`nlink === 1` on POSIX). */
export function readGroundedFileExcerpts(
  cwd: string,
  relPaths: readonly string[],
  maxTotalBytes = 18_000,
  options?: { preserveOrder?: boolean },
): Array<{ path: string; excerpt: string }> {
  const orderedPaths = options?.preserveOrder
    ? [...relPaths]
    : [...relPaths].sort((a, b) => excerptPriority(a) - excerptPriority(b) || a.localeCompare(b));
  const out: Array<{ path: string; excerpt: string }> = [];
  let remaining = maxTotalBytes;
  for (const rel of orderedPaths) {
    if (remaining <= 200) break;
    const ext = path.extname(rel).toLowerCase();
    if (!EXCERPT_EXTS.has(ext)) continue;
    const fileRes = readBoundedRegularWorkspaceFile(cwd, rel, MAX_EXCERPT_FILE_BYTES, { requireSingleLink: true });
    if (!fileRes.ok || !fileRes.bytes || !fileRes.rel) continue;
    try {
      const content = fileRes.bytes.toString("utf8");
      const perFileBudget = ext === ".md" ? 2_400 : 9_000;
      const maxSlice = Math.min(remaining, perFileBudget);
      const redacted = redactSensitiveText(content);
      const excerpt =
        redacted.length > maxSlice
          ? `${redacted.slice(0, Math.floor(maxSlice * 0.38))}\n/* ...truncated... */\n${redacted.slice(-Math.floor(maxSlice * 0.6))}`
          : redacted;
      out.push({ path: fileRes.rel, excerpt });
      remaining -= Buffer.byteLength(excerpt, "utf8");
    } catch {
      // Skip binary or unreadable files.
    }
  }
  return out;
}

async function withIsolatedCheckTempDir<T>(fn: (tempDir: string) => Promise<T>): Promise<T> {
  const tempDir = mkdtempSync(path.join(tmpdir(), "pacehelm-check-"));
  try {
    return await fn(tempDir);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function execFileWithStdin(
  file: string,
  args: readonly string[],
  options: {
    stdin: Buffer;
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeout: number;
    maxBuffer: number;
  },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, [...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    const finishError = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finishError(new Error(`Check process timed out after ${options.timeout}ms`));
    }, options.timeout);
    const collect = (chunks: Buffer[]) => (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > options.maxBuffer) {
        child.kill("SIGKILL");
        finishError(new Error("Check process output exceeded buffer limit"));
        return;
      }
      chunks.push(chunk);
    };
    child.stdout.on("data", collect(stdoutChunks));
    child.stderr.on("data", collect(stderrChunks));
    child.stdin.on("error", () => {});
    child.on("error", (err) => finishError(err));
    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        const msg = stderr.trim() || stdout.trim() || `Exited with code ${code ?? signal ?? "unknown"}`;
        reject(new Error(msg));
      }
    });
    child.stdin.end(options.stdin);
  });
}

function resolveNearestWorkspacePackageType(cwd: string, relPath: string): "module" | "commonjs" | undefined {
  let dir = path.posix.dirname(toPosix(relPath));
  while (true) {
    const pkgRel = dir === "." ? "package.json" : `${dir}/package.json`;
    const fileRes = readBoundedRegularWorkspaceFile(cwd, pkgRel, MAX_PACKAGE_JSON_BYTES);
    if (fileRes.ok && fileRes.bytes) {
      try {
        const parsed = JSON.parse(fileRes.bytes.toString("utf8")) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const pkgType = (parsed as { type?: unknown }).type;
          if (pkgType === "module" || pkgType === "commonjs") return pkgType;
          return undefined;
        }
      } catch {
        // Ignore malformed package.json while walking up.
      }
    }
    if (dir === "." || dir === "/" || !dir) break;
    const parent = path.posix.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

async function checkJsBytesSyntax(bytes: Buffer, tempExt: ".js" | ".mjs" | ".cjs"): Promise<string | null> {
  return withIsolatedCheckTempDir(async (tempDir) => {
    const tempFile = path.join(tempDir, `check${tempExt}`);
    writeFileSync(tempFile, bytes, { mode: 0o600 });
    try {
      await execFileAsync(process.execPath, ["--check", tempFile], {
        cwd: tempDir,
        env: buildMinimalCheckEnv(),
        timeout: 5_000,
        maxBuffer: CHECK_EXEC_MAX_BUFFER,
        killSignal: "SIGKILL",
      });
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : "JS syntax error";
    }
  });
}

async function checkInlineHtmlScriptBlock(
  attrs: string,
  code: string,
  relPath: string,
  blockIndex: number,
): Promise<string | null> {
  if (/\bsrc\s*=/i.test(attrs) || !code.trim()) return null;
  const typeMatch = /\btype\s*=\s*["']([^"']+)["']/i.exec(attrs);
  const scriptType = (typeMatch?.[1] ?? "").trim().toLowerCase();
  if (
    scriptType &&
    scriptType !== "text/javascript" &&
    scriptType !== "application/javascript" &&
    scriptType !== "module"
  ) {
    return null;
  }
  if (scriptType === "module") {
    const modErr = await checkJsBytesSyntax(Buffer.from(code, "utf8"), ".mjs");
    return modErr ? `${relPath} (module script #${blockIndex}): ${modErr.split("\n")[0]}` : null;
  }
  try {
    new vm.Script(code, { filename: `${relPath}#script-${blockIndex}` });
    return null;
  } catch (err) {
    return `${relPath} (script #${blockIndex}): ${err instanceof Error ? err.message : String(err)}`;
  }
}

async function checkHtmlSyntaxFromText(html: string, relPath: string): Promise<string | null> {
  if (!html.trim()) return `${relPath}: HTML file is empty`;
  const openScripts = (html.match(/<script\b[^>]*>/gi) ?? []).length;
  const closeScripts = (html.match(/<\/script>/gi) ?? []).length;
  if (openScripts !== closeScripts) {
    return `${relPath}: unbalanced <script> tags (${openScripts} open vs ${closeScripts} close)`;
  }

  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let blockIndex = 0;
  const deadline = Date.now() + MAX_HTML_CHECK_TIME_MS;
  for (const match of html.matchAll(scriptRe)) {
    if (Date.now() >= deadline) return `${relPath}: HTML script validation exceeded time budget`;
    blockIndex += 1;
    if (blockIndex > MAX_HTML_SCRIPT_BLOCKS) {
      return `${relPath}: exceeded ${MAX_HTML_SCRIPT_BLOCKS} <script> block limit`;
    }
    const err = await checkInlineHtmlScriptBlock(match[1] ?? "", match[2] ?? "", relPath, blockIndex);
    if (err) return err;
  }
  return null;
}

type SyntaxFileOutcome = { error?: string; unverified?: string };

async function checkPythonBytesSyntax(
  bytes: Buffer,
  relPath: string,
  pythonBinOverride?: string | null,
): Promise<SyntaxFileOutcome> {
  if (pythonBinOverride === null) {
    return { unverified: `${relPath}: Python interpreter unavailable; syntax unverified` };
  }
  const resolved =
    typeof pythonBinOverride === "string"
      ? { bin: pythonBinOverride, prefixArgs: [] as string[] }
      : resolvePythonExecutable();
  if (!resolved) {
    return { unverified: `${relPath}: Python interpreter unavailable; syntax unverified` };
  }
  return withIsolatedCheckTempDir(async (tempDir) => {
    try {
      await execFileWithStdin(
        resolved.bin,
        [...resolved.prefixArgs, "-I", "-B", "-S", "-c", PYTHON_COMPILE_SCRIPT, relPath],
        {
          stdin: bytes,
          cwd: tempDir,
          env: buildMinimalCheckEnv(),
          timeout: 5_000,
          maxBuffer: CHECK_EXEC_MAX_BUFFER,
        },
      );
      return {};
    } catch (err) {
      if (isEnoent(err)) {
        return { unverified: `${relPath}: Python interpreter unavailable; syntax unverified` };
      }
      const msg = err instanceof Error ? err.message : "Python syntax error";
      return { error: `${relPath}: ${msg.split("\n").slice(0, 2).join(" ")}` };
    }
  });
}

const ESM_SYNTAX_ERROR_RE =
  /Cannot use import statement|Unexpected token ['"]export['"]|Failed to load the ES module|await is only valid in async/i;

async function checkDotJsSyntax(cwd: string, relPath: string, bytes: Buffer): Promise<string | null> {
  const pkgType = resolveNearestWorkspacePackageType(cwd, relPath);
  if (pkgType === "module") return checkJsBytesSyntax(bytes, ".mjs");
  if (pkgType === "commonjs") return checkJsBytesSyntax(bytes, ".cjs");
  const cjsErr = await checkJsBytesSyntax(bytes, ".cjs");
  if (!cjsErr) return null;
  if (ESM_SYNTAX_ERROR_RE.test(cjsErr)) return checkJsBytesSyntax(bytes, ".mjs");
  return cjsErr;
}

async function checkWorkspaceFileSyntax(params: {
  cwd: string;
  relPath: string;
  htmlTextCache: Map<string, string>;
  pythonBin?: string | null;
}): Promise<SyntaxFileOutcome> {
  const { cwd, relPath, htmlTextCache, pythonBin } = params;
  const fileRes = readBoundedRegularWorkspaceFile(cwd, relPath, MAX_CHECK_FILE_BYTES);
  if (!fileRes.ok) {
    if (fileRes.reason === "missing") return {};
    return { error: `${relPath}: disallowed or unreadable file (${fileRes.reason})` };
  }
  if (!fileRes.bytes || !fileRes.rel) return {};
  const ext = path.extname(fileRes.rel).toLowerCase();
  if (ext === ".json") {
    try {
      JSON.parse(fileRes.bytes.toString("utf8"));
      return {};
    } catch (err) {
      return { error: `${fileRes.rel}: ${err instanceof Error ? err.message : "Invalid JSON"}` };
    }
  }
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
    const err =
      ext === ".js"
        ? await checkDotJsSyntax(cwd, fileRes.rel, fileRes.bytes)
        : await checkJsBytesSyntax(fileRes.bytes, ext);
    return err ? { error: `${fileRes.rel}: ${err.split("\n").slice(0, 2).join(" ")}` } : {};
  }
  if (ext === ".html" || ext === ".htm") {
    const html = fileRes.bytes.toString("utf8");
    htmlTextCache.set(fileRes.rel, html);
    const err = await checkHtmlSyntaxFromText(html, fileRes.rel);
    return err ? { error: err } : {};
  }
  if (ext === ".py") {
    return checkPythonBytesSyntax(fileRes.bytes, fileRes.rel, pythonBin);
  }
  return {};
}

function classifyHtmlAssetRef(
  root: string,
  htmlDir: string,
  cleanRef: string,
): "ok" | "missing" | "escaping" {
  const rawCandidate = cleanRef.startsWith("/") ? path.resolve(root, `.${cleanRef}`) : path.resolve(htmlDir, cleanRef);
  if (!isLexicallyUnderRoot(root, rawCandidate)) {
    return rawCandidate === root ? "ok" : "escaping";
  }
  const rel = toPosix(path.relative(root, rawCandidate));
  const segments = rel.split("/").filter(Boolean);
  let cursor = root;
  for (let i = 0; i < segments.length; i += 1) {
    cursor = path.join(cursor, segments[i]!);
    let st: Stats;
    try {
      st = lstatSync(cursor);
    } catch (err) {
      return isEnoent(err) ? "missing" : "escaping";
    }
    if (st.isSymbolicLink()) return "escaping";
    const isLeaf = i === segments.length - 1;
    if (!isLeaf && !st.isDirectory()) return "escaping";
    if (isLeaf && !st.isFile() && !st.isDirectory()) return "escaping";
  }
  const realRoot = safeRealpath(root) ?? root;
  const realTarget = safeRealpath(rawCandidate);
  if (!realTarget || !isWithinRealRoot(realTarget, realRoot)) return "escaping";
  return "ok";
}

function findMissingHtmlAssets(
  cwd: string,
  htmlRelPath: string,
  html: string,
): { missing: string[]; escaping: string[] } {
  const missing: string[] = [];
  const escaping: string[] = [];
  const attrRe = /\b(?:src|href)\s*=\s*["']([^"']+)["']/gi;
  const root = path.resolve(cwd);
  const htmlDir = path.dirname(path.resolve(root, htmlRelPath));

  for (const match of html.matchAll(attrRe)) {
    const rawRef = (match[1] ?? "").trim();
    if (
      !rawRef ||
      rawRef === "/" ||
      rawRef === "./" ||
      rawRef.startsWith("#") ||
      rawRef.startsWith("data:") ||
      rawRef.startsWith("mailto:") ||
      rawRef.startsWith("tel:") ||
      rawRef.startsWith("javascript:") ||
      rawRef.startsWith("//") ||
      /^https?:/i.test(rawRef) ||
      rawRef.includes("${") ||
      rawRef.includes("{{")
    ) {
      continue;
    }
    const cleanRef = rawRef.split(/[?#]/)[0] ?? "";
    if (!cleanRef || cleanRef === "/" || cleanRef === "./") continue;
    const status = classifyHtmlAssetRef(root, htmlDir, cleanRef);
    if (status === "missing") missing.push(`${htmlRelPath} -> ${cleanRef}`);
    else if (status === "escaping") escaping.push(`${htmlRelPath} -> ${cleanRef}`);
  }
  return { missing: missing.slice(0, 6), escaping: escaping.slice(0, 6) };
}

function resolveClaimedCandidate(
  cwd: string,
  rel: string,
  diff: WorkspaceDiffDetails,
): { abs: string; rel: string } | null {
  const direct = resolveUnderWorkspace(cwd, rel);
  if (direct && existsSync(direct.abs)) return direct;

  const suffix = `/${rel}`;
  const changedMatch = diff.changedFiles.find((f) => f === rel || f.endsWith(suffix));
  if (changedMatch) {
    const resolved = resolveUnderWorkspace(cwd, changedMatch);
    if (resolved && existsSync(resolved.abs)) return resolved;
  }

  for (const repoRel of diff.nestedRepoRoots) {
    const candidate = resolveUnderWorkspace(cwd, prefixRepoRel(repoRel, rel));
    if (candidate && existsSync(candidate.abs)) return candidate;
  }

  for (const snapPath of diff.afterFiles.keys()) {
    if (snapPath === rel || snapPath.endsWith(suffix)) {
      const resolved = resolveUnderWorkspace(cwd, snapPath);
      if (resolved && existsSync(resolved.abs)) return resolved;
    }
  }
  return null;
}

type ClaimedFileClass =
  | { kind: "empty" | "missing" | "symlink" | "disallowed" | "deleted" }
  | { kind: "existing"; rel: string };

function mapLexicalClaimResult(res: ControlledWorkspaceFileResult): ClaimedFileClass | null {
  if (res.ok && res.rel && res.stat) {
    return res.stat.size === 0 ? { kind: "empty" } : { kind: "existing", rel: res.rel };
  }
  if (res.reason === "symlink") return { kind: "symlink" };
  if (res.reason === "non_regular") return { kind: "disallowed" };
  return null;
}

function classifySingleClaimedFile(cwd: string, rel: string, diff: WorkspaceDiffDetails): ClaimedFileClass {
  const direct = mapLexicalClaimResult(inspectWorkspaceLexicalPath(cwd, rel));
  if (direct) return direct;
  const resolved = resolveClaimedCandidate(cwd, rel, diff);
  if (!resolved) {
    const suffix = `/${rel}`;
    return diff.deletedFiles.some((f) => f === rel || f.endsWith(suffix))
      ? { kind: "deleted" }
      : { kind: "missing" };
  }
  return mapLexicalClaimResult(inspectWorkspaceLexicalPath(cwd, resolved.rel)) ?? { kind: "missing" };
}

function evaluateClaimedFiles(
  cwd: string,
  claimedPaths: readonly string[],
  diff: WorkspaceDiffDetails,
): {
  missingClaimed: string[];
  emptyClaimed: string[];
  symlinkClaimed: string[];
  disallowedClaimed: string[];
  existingClaimed: string[];
} {
  const missingClaimed: string[] = [];
  const emptyClaimed: string[] = [];
  const symlinkClaimed: string[] = [];
  const disallowedClaimed: string[] = [];
  const existingClaimed: string[] = [];

  for (const rel of claimedPaths) {
    const classified = classifySingleClaimedFile(cwd, rel, diff);
    if (classified.kind === "existing") existingClaimed.push(classified.rel);
    else if (classified.kind === "empty") emptyClaimed.push(rel);
    else if (classified.kind === "symlink") symlinkClaimed.push(rel);
    else if (classified.kind === "disallowed") disallowedClaimed.push(rel);
    else if (classified.kind === "missing") missingClaimed.push(rel);
  }
  return { missingClaimed, emptyClaimed, symlinkClaimed, disallowedClaimed, existingClaimed };
}

function formatArtifactDetail(targetFiles: readonly string[], deletedFiles: readonly string[]): string {
  if (targetFiles.length > 0 && deletedFiles.length > 0) {
    return `${targetFiles.length} file(s): ${targetFiles.slice(0, 4).join(", ")} (${deletedFiles.length} deleted: ${deletedFiles.slice(0, 4).join(", ")})`;
  }
  if (deletedFiles.length > 0) {
    return `${deletedFiles.length} deleted file(s): ${deletedFiles.slice(0, 4).join(", ")}`;
  }
  if (targetFiles.length > 0) {
    return `${targetFiles.length} file(s): ${targetFiles.slice(0, 4).join(", ")}`;
  }
  return "No workspace artifacts changed";
}

function buildArtifactCheck(params: {
  requireDiff: boolean;
  mutatedFiles: readonly string[];
  targetFiles: readonly string[];
  deletedFiles: readonly string[];
  emptyClaimed: readonly string[];
  symlinkClaimed: readonly string[];
  disallowedClaimed: readonly string[];
  missingClaimed: readonly string[];
  diff: WorkspaceDiffDetails;
  evidenceUnavailableReason?: string;
  hopDiffTruncateReason?: string;
  requireIncrementalMutation?: boolean;
  incrementalMutationCount?: number;
}): { check: VerificationCheckItem; failed: boolean } {
  const totalMutations = params.mutatedFiles.length + params.deletedFiles.length;
  const reportedFiles = params.requireDiff ? params.mutatedFiles : params.targetFiles;
  if (params.symlinkClaimed.length > 0) {
    return {
      failed: true,
      check: {
        id: "artifact",
        label: "Workspace artifacts",
        category: "artifact",
        status: "fail",
        detail: `disallowed symlink artifact(s): ${params.symlinkClaimed.join(", ")}`,
      },
    };
  }
  if (params.disallowedClaimed.length > 0) {
    return {
      failed: true,
      check: {
        id: "artifact",
        label: "Workspace artifacts",
        category: "artifact",
        status: "fail",
        detail: `disallowed non-regular artifact(s): ${params.disallowedClaimed.join(", ")}`,
      },
    };
  }
  if (params.emptyClaimed.length > 0) {
    return {
      failed: true,
      check: {
        id: "artifact",
        label: "Workspace artifacts",
        category: "artifact",
        status: "fail",
        detail: `empty: ${params.emptyClaimed.join(", ")}`,
      },
    };
  }
  if (params.evidenceUnavailableReason) {
    return {
      failed: true,
      check: {
        id: "artifact",
        label: "Workspace artifacts",
        category: "artifact",
        status: "fail",
        detail: params.evidenceUnavailableReason,
      },
    };
  }
  if (params.requireDiff && params.diff.truncated && !params.diff.hasRootGit) {
    return {
      failed: true,
      check: {
        id: "artifact",
        label: "Workspace artifacts",
        category: "artifact",
        status: "fail",
        detail: `${params.diff.truncateReason ?? "Workspace scan exceeded file/time budget"}; diff evidence incomplete`,
      },
    };
  }
  if (params.requireDiff && params.hopDiffTruncateReason) {
    return {
      failed: true,
      check: {
        id: "artifact",
        label: "Workspace artifacts",
        category: "artifact",
        status: "fail",
        detail: `${params.hopDiffTruncateReason}; cascade hop diff evidence incomplete`,
      },
    };
  }
  if (params.requireDiff && totalMutations === 0) {
    return {
      failed: true,
      check: {
        id: "artifact",
        label: "Workspace artifacts",
        category: "artifact",
        status: "fail",
        detail: "No created or modified files found in workspace",
      },
    };
  }
  if (params.requireIncrementalMutation && (params.incrementalMutationCount ?? 0) === 0) {
    return {
      failed: true,
      check: {
        id: "artifact",
        label: "Workspace artifacts",
        category: "artifact",
        status: "fail",
        detail: "No new created or modified files after previous verification failure",
      },
    };
  }
  if (params.missingClaimed.length > 0) {
    const detail = `unverified path mention(s): ${params.missingClaimed.join(", ")}`;
    return {
      failed: false,
      check: {
        id: "artifact",
        label: "Workspace artifacts",
        category: "artifact",
        status: "warn",
        detail,
      },
    };
  }
  return {
    failed: false,
    check: {
      id: "artifact",
      label: "Workspace artifacts",
      category: "artifact",
      status: reportedFiles.length + params.deletedFiles.length > 0 ? "pass" : "skipped",
      detail: formatArtifactDetail(reportedFiles, params.deletedFiles),
    },
  };
}

async function runSyntaxCheckItem(
  cwd: string,
  targetFiles: readonly string[],
  htmlTextCache: Map<string, string>,
  pythonBin?: string | null,
): Promise<{ check: VerificationCheckItem; failed: boolean; unverified: string[] }> {
  const syntaxTargets = targetFiles.filter((rel) => /\.(?:html?|js|mjs|cjs|json|py)$/i.test(rel));
  const syntaxErrors: string[] = [];
  const unverified: string[] = [];
  for (const rel of syntaxTargets) {
    const outcome = await checkWorkspaceFileSyntax({ cwd, relPath: rel, htmlTextCache, pythonBin });
    if (outcome.error) syntaxErrors.push(outcome.error);
    if (outcome.unverified) unverified.push(outcome.unverified);
  }
  if (syntaxErrors.length > 0) {
    return {
      failed: true,
      unverified,
      check: {
        id: "syntax",
        label: "Syntax & script validation",
        category: "syntax",
        status: "fail",
        detail: syntaxErrors.slice(0, 3).join("; "),
      },
    };
  }
  if (unverified.length > 0 && unverified.length === syntaxTargets.length) {
    return {
      failed: false,
      unverified,
      check: {
        id: "syntax",
        label: "Syntax & script validation",
        category: "syntax",
        status: "skipped",
        detail: unverified.slice(0, 2).join("; "),
      },
    };
  }
  if (unverified.length > 0) {
    return {
      failed: false,
      unverified,
      check: {
        id: "syntax",
        label: "Syntax & script validation",
        category: "syntax",
        status: "warn",
        detail: `Validated ${syntaxTargets.length - unverified.length} file(s); unverified: ${unverified.slice(0, 2).join("; ")}`,
      },
    };
  }
  return {
    failed: false,
    unverified,
    check: {
      id: "syntax",
      label: "Syntax & script validation",
      category: "syntax",
      status: syntaxTargets.length > 0 ? "pass" : "skipped",
      detail: syntaxTargets.length > 0 ? `Validated ${syntaxTargets.length} file(s)` : "No script/config files",
    },
  };
}

function getOrReadHtmlText(cwd: string, rel: string, htmlTextCache: Map<string, string>): string | null {
  const cached = htmlTextCache.get(rel);
  if (cached !== undefined) return cached;
  const res = readBoundedRegularWorkspaceFile(cwd, rel, MAX_CHECK_FILE_BYTES);
  if (!res.ok || !res.bytes) return null;
  const html = res.bytes.toString("utf8");
  htmlTextCache.set(rel, html);
  return html;
}

function runHtmlAssetCheckItem(
  cwd: string,
  htmlTargets: readonly string[],
  htmlTextCache: Map<string, string>,
): { check: VerificationCheckItem; failed: boolean } | null {
  if (htmlTargets.length === 0) return null;
  const missingAssets: string[] = [];
  const escapingAssets: string[] = [];
  for (const rel of htmlTargets) {
    const html = getOrReadHtmlText(cwd, rel, htmlTextCache);
    if (html === null) continue;
    const found = findMissingHtmlAssets(cwd, rel, html);
    missingAssets.push(...found.missing);
    escapingAssets.push(...found.escaping);
  }
  if (escapingAssets.length > 0 || missingAssets.length > 0) {
    const parts: string[] = [];
    if (escapingAssets.length > 0) {
      parts.push(`Disallowed/escaping local reference(s): ${escapingAssets.slice(0, 4).join(", ")}`);
    }
    if (missingAssets.length > 0) {
      parts.push(`Missing referenced file(s): ${missingAssets.slice(0, 4).join(", ")}`);
    }
    return {
      failed: true,
      check: {
        id: "html_assets",
        label: "HTML local asset references",
        category: "runtime",
        status: "fail",
        detail: parts.join("; "),
      },
    };
  }
  return {
    failed: false,
    check: {
      id: "html_assets",
      label: "HTML local asset references",
      category: "runtime",
      status: "pass",
      detail: `Checked ${htmlTargets.length} HTML file(s)`,
    },
  };
}

function runViewportCheckItem(params: {
  cwd: string;
  htmlTargets: readonly string[];
  tier: VerificationTier;
  corpus: string;
  htmlTextCache: Map<string, string>;
}): { check: VerificationCheckItem; failed: boolean } | null {
  if (params.tier !== "full_signoff" || params.htmlTargets.length === 0 || !RESPONSIVE_HINT_RE.test(params.corpus)) {
    return null;
  }
  const viewportFailures: string[] = [];
  for (const rel of params.htmlTargets) {
    const html = getOrReadHtmlText(params.cwd, rel, params.htmlTextCache);
    if (html === null) continue;
    const hasViewportMeta = /<meta\b[^>]*name=["']viewport["'][^>]*>/i.test(html);
    const hasResponsiveCss = /@media\b|flex-wrap\s*:|auto-fit|auto-fill|clamp\(/i.test(html);
    if (!hasViewportMeta) {
      viewportFailures.push(`${rel}: missing <meta name="viewport">`);
    } else if (!hasResponsiveCss) {
      viewportFailures.push(`${rel}: missing responsive layout CSS (@media / flex-wrap / auto-fit)`);
    }
  }
  if (viewportFailures.length > 0) {
    return {
      failed: true,
      check: {
        id: "viewport",
        label: "Mobile & responsive viewport setup",
        category: "viewport",
        status: "fail",
        detail: viewportFailures.join("; "),
      },
    };
  }
  return {
    failed: false,
    check: {
      id: "viewport",
      label: "Mobile & responsive viewport setup",
      category: "viewport",
      status: "pass",
      detail: `Statically verified viewport meta & responsive rules in ${params.htmlTargets.length} HTML file(s)`,
    },
  };
}

function resolveMissingCwdL1(requireDiff: boolean) {
  if (requireDiff) {
    const reason = "Workspace path unavailable; cannot verify required diff";
    return {
      checks: [
        { id: "artifact", label: "Workspace artifacts", category: "artifact" as const, status: "fail" as const, detail: reason },
      ],
      changedFiles: [],
      deletedFiles: [],
      passed: false,
      evidenceState: "unavailable" as EvidenceState,
      unverifiedScope: [reason],
    };
  }
  return {
    checks: [
      {
        id: "artifact",
        label: "Workspace artifacts",
        category: "artifact" as const,
        status: "skipped" as const,
        detail: "No workspace path provided",
      },
    ],
    changedFiles: [],
    deletedFiles: [],
    passed: true,
    evidenceState: "unavailable" as EvidenceState,
  };
}

function resolveBaselineGateReason(
  requireDiff: boolean,
  effectiveBaseline: WorkspaceBaseline | undefined,
  hopBaselineStatus: "ok" | "unavailable" | undefined,
): string | undefined {
  if (!requireDiff) return undefined;
  if (!effectiveBaseline) return "Workspace baseline unavailable; cannot verify required diff";
  if (hopBaselineStatus === "unavailable") return "Cascade hop baseline unavailable; cannot verify incremental edits";
  return undefined;
}

/** Runs low-latency deterministic L1 checks (artifacts, syntax, HTML assets, responsive viewport). */
export async function runL1DeterministicChecks(input: {
  cwd?: string;
  beforeSnapshot?: WorkspaceSnapshot;
  beforeBaseline?: WorkspaceBaseline;
  hopStartBaseline?: WorkspaceBaseline;
  hopBaselineStatus?: "ok" | "unavailable";
  beforeExternalFingerprints?: Readonly<Record<string, ExternalFileFingerprint>>;
  hopStartExternalFingerprints?: Readonly<Record<string, ExternalFileFingerprint>>;
  authorizedExternalPaths?: readonly string[];
  gitTrustMode?: GitTrustMode;
  pythonBin?: string | null;
  startedAtMs?: number;
  hopStartedAtMs?: number;
  replyText: string;
  tier: VerificationTier;
  acceptanceCriteria: readonly string[];
  userRequirements: readonly string[];
  requireDiff?: boolean;
  executionKind?: ExecutionKind;
  scanOptions?: { maxFiles?: number; timeBudgetMs?: number };
}): Promise<{
  checks: VerificationCheckItem[];
  changedFiles: string[];
  deletedFiles: string[];
  passed: boolean;
  evidenceState: EvidenceState;
  unverifiedScope?: string[];
}> {
  const {
    cwd,
    beforeSnapshot,
    beforeBaseline,
    hopStartBaseline,
    hopBaselineStatus,
    beforeExternalFingerprints,
    hopStartExternalFingerprints,
    authorizedExternalPaths,
    gitTrustMode,
    pythonBin,
    replyText,
    tier,
    acceptanceCriteria,
    userRequirements,
    requireDiff = true,
    executionKind = "workspace_build",
    scanOptions,
  } = input;
  if (!cwd || !existsSync(cwd)) return resolveMissingCwdL1(requireDiff);

  const unverifiedScope: string[] = [];
  let evidenceState: EvidenceState = "complete";
  const effectiveBaseline: WorkspaceBaseline | undefined =
    beforeBaseline ?? (beforeSnapshot ? { files: beforeSnapshot } : undefined);
  const evidenceUnavailableReason = resolveBaselineGateReason(requireDiff, effectiveBaseline, hopBaselineStatus);
  if (evidenceUnavailableReason) {
    evidenceState = "unavailable";
    unverifiedScope.push(evidenceUnavailableReason);
  }

  const diff = await diffWorkspaceBaselineDetailed(effectiveBaseline, cwd, { ...scanOptions, gitTrustMode });
  if (requireDiff && diff.truncated && !diff.hasRootGit) {
    const reason = diff.truncateReason ?? "Workspace scan exceeded file/time budget";
    if (evidenceState === "complete") evidenceState = "incomplete";
    unverifiedScope.push(reason);
  }

  const claimedPaths = extractClaimedFilePaths(replyText, cwd);
  const { missingClaimed, emptyClaimed, symlinkClaimed, disallowedClaimed, existingClaimed } = evaluateClaimedFiles(
    cwd,
    claimedPaths,
    diff,
  );
  const externalPaths = filterAuthorizedExternalPaths(authorizedExternalPaths, cwd);
  const verifiedExternalModified = evaluateExternalModifiedFiles(externalPaths, {
    priorFingerprints: beforeExternalFingerprints,
  });

  let incrementalMutationCount: number | undefined;
  let hopDiffTruncateReason: string | undefined;
  const requireIncrementalMutation = Boolean(
    requireDiff && (hopStartBaseline || hopBaselineStatus === "unavailable"),
  );
  if (requireDiff && hopStartBaseline) {
    const hopDiff = await diffWorkspaceBaselineDetailed(hopStartBaseline, cwd, { ...scanOptions, gitTrustMode });
    if (hopDiff.truncated && !hopDiff.hasRootGit) {
      hopDiffTruncateReason = hopDiff.truncateReason ?? "Cascade hop workspace scan exceeded file/time budget";
      if (evidenceState === "complete") evidenceState = "incomplete";
      if (!unverifiedScope.includes(hopDiffTruncateReason)) {
        unverifiedScope.push(hopDiffTruncateReason);
      }
    }
    const hopExternalModified = evaluateExternalModifiedFiles(externalPaths, {
      priorFingerprints: hopStartExternalFingerprints,
    });
    incrementalMutationCount =
      hopDiff.changedFiles.length + hopDiff.deletedFiles.length + hopExternalModified.length;
  }

  const allMutatedFiles = [...new Set([...diff.changedFiles, ...verifiedExternalModified])];
  let allTargetFiles = requireDiff
    ? [...diff.changedFiles]
    : [...new Set([...diff.changedFiles, ...existingClaimed])];
  if (!requireDiff && executionKind === "workspace_build" && allTargetFiles.length === 0 && diff.deletedFiles.length === 0) {
    allTargetFiles = [...diff.afterFiles.keys()]
      .filter((f) => /\.(?:html?|js|mjs|cjs|json|py|css|ts)$/i.test(f))
      .slice(0, 8);
  }

  if (allTargetFiles.length > VERIFY_FILE_CAP) {
    if (evidenceState === "complete") evidenceState = "incomplete";
    unverifiedScope.push(`Verification file cap (${VERIFY_FILE_CAP}) exceeded; ${allTargetFiles.length - VERIFY_FILE_CAP} file(s) unchecked`);
  }

  const verifiedTargetFiles = allTargetFiles.slice(0, VERIFY_FILE_CAP);
  const displayedFiles = (requireDiff ? allMutatedFiles : allTargetFiles).slice(0, DISPLAY_FILE_CAP);

  const checks: VerificationCheckItem[] = [];
  const artifact = buildArtifactCheck({
    requireDiff,
    mutatedFiles: allMutatedFiles,
    targetFiles: allTargetFiles,
    deletedFiles: diff.deletedFiles,
    emptyClaimed,
    symlinkClaimed,
    disallowedClaimed,
    missingClaimed,
    diff,
    evidenceUnavailableReason,
    hopDiffTruncateReason,
    requireIncrementalMutation,
    incrementalMutationCount,
  });
  checks.push(artifact.check);

  const htmlTextCache = new Map<string, string>();
  const syntax = await runSyntaxCheckItem(cwd, verifiedTargetFiles, htmlTextCache, pythonBin);
  checks.push(syntax.check);
  if (syntax.unverified.length > 0) {
    if (evidenceState === "complete") evidenceState = "incomplete";
    unverifiedScope.push(...syntax.unverified);
  }

  const htmlTargets = verifiedTargetFiles.filter((rel) => /\.html?$/i.test(rel));
  const htmlAssets = runHtmlAssetCheckItem(cwd, htmlTargets, htmlTextCache);
  if (htmlAssets) checks.push(htmlAssets.check);

  const viewport = runViewportCheckItem({
    cwd,
    htmlTargets,
    tier,
    corpus: [...userRequirements, ...acceptanceCriteria, replyText].join("\n"),
    htmlTextCache,
  });
  if (viewport) checks.push(viewport.check);

  const passed = !artifact.failed && !syntax.failed && !htmlAssets?.failed && !viewport?.failed;
  return {
    checks,
    changedFiles: displayedFiles,
    deletedFiles: diff.deletedFiles,
    passed,
    evidenceState,
    ...(unverifiedScope.length > 0 ? { unverifiedScope } : {}),
  };
}

const AUDIT_VALID_CATEGORIES = new Set(["artifact", "syntax", "runtime", "requirement", "role_flow", "viewport"]);
const AUDIT_VALID_STATUSES = new Set(["pass", "fail", "warn", "skipped"]);

function parseAuditCheckItem(item: unknown, index: number): VerificationCheckItem | null {
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  const obj = item as Record<string, unknown>;
  const label = typeof obj.label === "string" ? obj.label.trim().slice(0, 120) : "";
  if (!label) return null;
  if (typeof obj.status !== "string" || !AUDIT_VALID_STATUSES.has(obj.status)) return null;
  if (obj.category !== undefined && (typeof obj.category !== "string" || !AUDIT_VALID_CATEGORIES.has(obj.category))) {
    return null;
  }
  const category =
    typeof obj.category === "string" ? (obj.category as VerificationCheckItem["category"]) : "requirement";
  const status = obj.status as VerificationCheckItem["status"];
  const id =
    typeof obj.id === "string" && obj.id.trim() ? `audit_${obj.id.trim().slice(0, 40)}` : `audit_${index + 1}`;
  const detail = typeof obj.detail === "string" && obj.detail.trim() ? obj.detail.trim().slice(0, 220) : undefined;
  return { id, label, category, status, ...(detail ? { detail } : {}) };
}

function parseAuditGaps(rawGaps: unknown, verdict: "pass" | "fail", summary: string, checks: VerificationCheckItem[]): string[] | null {
  if (rawGaps !== undefined && !Array.isArray(rawGaps)) return null;
  const items = Array.isArray(rawGaps) ? rawGaps : [];
  if (items.some((g) => typeof g !== "string")) return null;
  const gaps = (items as string[])
    .filter((g) => g.trim().length > 0)
    .map((g) => g.trim().slice(0, 220))
    .slice(0, 8);
  if (verdict === "fail" && gaps.length === 0) {
    for (const c of checks) {
      if (c.status === "fail") gaps.push(c.detail ? `${c.label}: ${c.detail}` : c.label);
    }
    if (gaps.length === 0) gaps.push(summary);
  }
  return gaps;
}

/** Parses strict JSON returned by independent L2 verifier model. */
export function parseIndependentAuditResponse(raw: string): {
  verdict: "pass" | "fail";
  summary: string;
  checks: VerificationCheckItem[];
  gaps: string[];
} | null {
  const trimmedOuter = raw.trim();
  if (!trimmedOuter) return null;
  const fenceMatch = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmedOuter);
  const candidate = fenceMatch ? fenceMatch[1]!.trim() : trimmedOuter;

  let parsed: Record<string, unknown>;
  try {
    const json = JSON.parse(candidate) as unknown;
    if (!json || typeof json !== "object" || Array.isArray(json)) return null;
    parsed = json as Record<string, unknown>;
  } catch {
    return null;
  }

  const verdict = parsed.verdict === "pass" || parsed.verdict === "fail" ? parsed.verdict : null;
  if (!verdict || typeof parsed.summary !== "string" || !parsed.summary.trim()) return null;
  const summary = parsed.summary.trim().slice(0, 300);

  if (parsed.checks !== undefined && !Array.isArray(parsed.checks)) return null;
  const checks: VerificationCheckItem[] = [];
  for (let i = 0; i < (Array.isArray(parsed.checks) ? parsed.checks.length : 0); i += 1) {
    const parsedCheck = parseAuditCheckItem((parsed.checks as unknown[])[i], i);
    if (!parsedCheck) return null;
    if (verdict === "pass" && parsedCheck.status === "fail") return null;
    if (checks.length < 10) checks.push(parsedCheck);
  }

  const gaps = parseAuditGaps(parsed.gaps, verdict, summary, checks);
  return gaps ? { verdict, summary, checks, gaps } : null;
}

function classifyAuditError(err: unknown): VerificationDegradedReason {
  if (err instanceof Error) {
    if (err.name === "TimeoutError" || err.name === "AbortError") return "auditor_timeout";
    if (/timeout|timed\s*out|abort/i.test(err.message)) return "auditor_timeout";
  }
  return "auditor_error";
}

function canonicalizeDigestValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => canonicalizeDigestValue(item));
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort((a, b) => {
    if (a < b) return -1;
    return a > b ? 1 : 0;
  })) {
    sorted[key] = canonicalizeDigestValue((value as Record<string, unknown>)[key]);
  }
  return sorted;
}

/** Computes a deterministic SHA-256 digest binding verification evidence to a Critique verdict. */
export function computeVerificationEvidenceDigest(input: {
  tier: VerificationTier;
  round: number;
  verdict: VerificationReport["verdict"];
  evidenceState: EvidenceState;
  unverifiedScope?: readonly string[];
  changedFiles: readonly string[];
  deletedFiles: readonly string[];
  checks: readonly VerificationCheckItem[];
  summary: string;
  gaps: readonly string[];
}): string {
  const payload = canonicalizeDigestValue({
    tier: input.tier,
    round: input.round,
    verdict: input.verdict,
    evidenceState: input.evidenceState,
    unverifiedScope: input.unverifiedScope ?? [],
    changedFiles: input.changedFiles,
    deletedFiles: input.deletedFiles,
    checks: input.checks,
    summary: input.summary,
    gaps: input.gaps,
  });
  return createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex");
}

/** Executes tiered verification: L1 deterministic checks always, plus L2 read-only audit on full_signoff. */
export async function runVerificationPipeline(input: {
  botId: string;
  mainThreadId: string;
  tier: VerificationTier;
  round: number;
  maxAutoFixRounds: number;
  cwd?: string;
  beforeSnapshot?: WorkspaceSnapshot;
  beforeBaseline?: WorkspaceBaseline;
  hopStartBaseline?: WorkspaceBaseline;
  hopBaselineStatus?: "ok" | "unavailable";
  beforeExternalFingerprints?: Readonly<Record<string, ExternalFileFingerprint>>;
  hopStartExternalFingerprints?: Readonly<Record<string, ExternalFileFingerprint>>;
  authorizedExternalPaths?: readonly string[];
  gitTrustMode?: GitTrustMode;
  pythonBin?: string | null;
  startedAtMs?: number;
  hopStartedAtMs?: number;
  replyText: string;
  userRequirements: readonly string[];
  acceptanceCriteria: readonly string[];
  requireDiff?: boolean;
  executionKind?: ExecutionKind;
  scanOptions?: { maxFiles?: number; timeBudgetMs?: number };
  verifierTimeoutMs?: number;
  auditMaxRetries?: number;
  runIndependentAudit?: (args: {
    botId: string;
    threadId: string;
    prompt: string;
    timeoutMs: number;
  }) => Promise<{ text: string; provider: string; model?: string } | null>;
  now?: number;
}): Promise<VerificationReport> {
  const evaluatedAt = input.now ?? Date.now();
  const l1 = await runL1DeterministicChecks({
    cwd: input.cwd,
    beforeSnapshot: input.beforeSnapshot,
    beforeBaseline: input.beforeBaseline,
    hopStartBaseline: input.hopStartBaseline,
    hopBaselineStatus: input.hopBaselineStatus,
    beforeExternalFingerprints: input.beforeExternalFingerprints,
    hopStartExternalFingerprints: input.hopStartExternalFingerprints,
    authorizedExternalPaths: input.authorizedExternalPaths,
    gitTrustMode: input.gitTrustMode,
    pythonBin: input.pythonBin,
    startedAtMs: input.startedAtMs,
    hopStartedAtMs: input.hopStartedAtMs,
    replyText: input.replyText,
    tier: input.tier,
    acceptanceCriteria: input.acceptanceCriteria,
    userRequirements: input.userRequirements,
    requireDiff: input.requireDiff,
    executionKind: input.executionKind,
    scanOptions: input.scanOptions,
  });

  const evidenceFields = {
    evidenceState: l1.evidenceState,
    ...(l1.unverifiedScope && l1.unverifiedScope.length > 0 ? { unverifiedScope: l1.unverifiedScope } : {}),
  };

  if (!l1.passed) {
    const gaps = l1.checks
      .filter((c) => c.status === "fail")
      .map((c) => (c.detail ? `${c.label}: ${c.detail}` : c.label));
    const summary = gaps[0] ?? "Deterministic verification failed.";
    return {
      tier: input.tier,
      verdict: "fail",
      ...evidenceFields,
      evidenceDigest: computeVerificationEvidenceDigest({
        tier: input.tier,
        round: input.round,
        verdict: "fail",
        evidenceState: l1.evidenceState,
        unverifiedScope: l1.unverifiedScope,
        changedFiles: l1.changedFiles,
        deletedFiles: l1.deletedFiles,
        checks: l1.checks,
        summary,
        gaps,
      }),
      round: input.round,
      maxAutoFixRounds: input.maxAutoFixRounds,
      auditorProvider: "deterministic",
      summary,
      checks: l1.checks,
      gaps,
      evaluatedAt,
    };
  }

  if (input.tier !== "full_signoff") {
    const summary = "Deterministic checkpoint checks passed.";
    return {
      tier: input.tier,
      verdict: "pass",
      ...evidenceFields,
      evidenceDigest: computeVerificationEvidenceDigest({
        tier: input.tier,
        round: input.round,
        verdict: "pass",
        evidenceState: l1.evidenceState,
        unverifiedScope: l1.unverifiedScope,
        changedFiles: l1.changedFiles,
        deletedFiles: l1.deletedFiles,
        checks: l1.checks,
        summary,
        gaps: [],
      }),
      round: input.round,
      maxAutoFixRounds: input.maxAutoFixRounds,
      auditorProvider: "deterministic",
      summary,
      checks: l1.checks,
      gaps: [],
      evaluatedAt,
    };
  }

  let degradedReason: VerificationDegradedReason = "auditor_unavailable";
  if (input.runIndependentAudit) {
    const fileExcerpts =
      input.cwd && l1.changedFiles.length > 0 ? readGroundedFileExcerpts(input.cwd, l1.changedFiles) : [];
    const prompt = buildVerificationAuditPrompt({
      userRequirements: input.userRequirements,
      acceptanceCriteria: input.acceptanceCriteria,
      changedFiles: l1.changedFiles,
      deletedFiles: l1.deletedFiles,
      fileExcerpts,
      l1Checks: l1.checks,
      workerReplyText: input.replyText,
      executionKind: input.executionKind,
    });
    const maxRetries = Math.max(0, Math.min(1, Math.floor(input.auditMaxRetries ?? 1)));
    const totalTimeoutMs = Math.max(1_000, input.verifierTimeoutMs ?? 25_000);
    const deadline = Date.now() + totalTimeoutMs;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      const remainingMs = Math.max(1_000, deadline - Date.now());
      try {
        const auditResult = await input.runIndependentAudit({
          botId: input.botId,
          threadId: input.mainThreadId,
          prompt,
          timeoutMs: remainingMs,
        });
        if (!auditResult?.text) {
          degradedReason = "auditor_unavailable";
        } else {
          const parsed = parseIndependentAuditResponse(auditResult.text);
          if (parsed) {
            const seenIds = new Set(l1.checks.map((c) => c.id));
            const mergedChecks = [...l1.checks];
            for (const item of parsed.checks) {
              const uniqueId = seenIds.has(item.id) ? `${item.id}_${mergedChecks.length}` : item.id;
              seenIds.add(uniqueId);
              mergedChecks.push({ ...item, id: uniqueId });
            }
            return {
              tier: input.tier,
              verdict: parsed.verdict,
              ...evidenceFields,
              evidenceDigest: computeVerificationEvidenceDigest({
                tier: input.tier,
                round: input.round,
                verdict: parsed.verdict,
                evidenceState: l1.evidenceState,
                unverifiedScope: l1.unverifiedScope,
                changedFiles: l1.changedFiles,
                deletedFiles: l1.deletedFiles,
                checks: mergedChecks,
                summary: parsed.summary,
                gaps: parsed.gaps,
              }),
              round: input.round,
              maxAutoFixRounds: input.maxAutoFixRounds,
              auditorProvider: auditResult.provider,
              ...(auditResult.model ? { auditorModel: auditResult.model } : {}),
              summary: parsed.summary,
              checks: mergedChecks,
              gaps: parsed.gaps,
              evaluatedAt,
            };
          }
          degradedReason = "auditor_malformed";
        }
      } catch (err) {
        degradedReason = classifyAuditError(err);
      }
      if (attempt < maxRetries && deadline - Date.now() < 1_000) {
        break;
      }
    }
  }

  const degradedSummary = `Deterministic L1 checks passed; independent L2 audit degraded (${degradedReason}).`;
  const degradedChecks: VerificationCheckItem[] = [
    ...l1.checks,
    {
      id: "independent_audit",
      label: "Independent requirement audit",
      category: "requirement",
      status: "warn",
      detail: `Audit degraded (${degradedReason}) — manual review required`,
    },
  ];
  return {
    tier: input.tier,
    verdict: "degraded",
    degradedReason,
    ...evidenceFields,
    evidenceDigest: computeVerificationEvidenceDigest({
      tier: input.tier,
      round: input.round,
      verdict: "degraded",
      evidenceState: l1.evidenceState,
      unverifiedScope: l1.unverifiedScope,
      changedFiles: l1.changedFiles,
      deletedFiles: l1.deletedFiles,
      checks: degradedChecks,
      summary: degradedSummary,
      gaps: [],
    }),
    round: input.round,
    maxAutoFixRounds: input.maxAutoFixRounds,
    auditorProvider: "deterministic_fallback",
    summary: degradedSummary,
    checks: degradedChecks,
    gaps: [],
    evaluatedAt,
  };
}
