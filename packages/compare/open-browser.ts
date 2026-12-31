import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { BLOCKED_CLI_ENV_KEYS } from "./security.ts";

export type AutoOpenSkipReason =
  | "flag_disabled"
  | "non_interactive_run"
  | "not_tty"
  | "ci"
  | "ssh"
  | "headless_linux"
  | "unsupported_platform";

export interface AutoOpenCheckOptions {
  noOpen?: boolean;
  waitForShutdown?: boolean;
  isTTY?: boolean;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

export type AutoOpenDecision =
  | { shouldOpen: true }
  | { shouldOpen: false; reason: AutoOpenSkipReason };

export interface BrowserOpenCommand {
  command: string;
  args: string[];
}

export interface BrowserSpawnLike {
  once: (event: "error", listener: (err: Error) => void) => unknown;
  unref?: () => void;
}

export type BrowserSpawnFn = (
  command: string,
  args: readonly string[],
  options: {
    detached: true;
    stdio: "ignore";
    shell: false;
    windowsHide: true;
    env: NodeJS.ProcessEnv;
  },
) => BrowserSpawnLike;

export interface OpenPairInBrowserOptions extends AutoOpenCheckOptions {
  spawnFn?: BrowserSpawnFn;
  resolveLinuxOpener?: (env: NodeJS.ProcessEnv) => string | null;
  onFallback?: (message: string) => void;
}

export type OpenPairInBrowserResult =
  | { opened: true; url: string; command: string; args: readonly string[] }
  | { opened: false; skipped: true; reason: AutoOpenSkipReason }
  | { opened: false; skipped: false; reason: "invalid_url" | "opener_not_found" | "spawn_error" };

const TRUSTED_LINUX_OPENER_PATHS = [
  "/usr/bin/xdg-open",
  "/usr/local/bin/xdg-open",
  "/bin/xdg-open",
] as const;

const PORT_DIGITS_RE = /^[1-9]\d{0,4}$/;
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:[\\/]/;
const INJECTION_ENV_PREFIX_RE = /^(?:LD|DYLD)_/i;
const SENSITIVE_ENV_NAME_RE =
  /(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_KEY)/i;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.codePointAt(i) ?? 0;
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function isTruthyCiFlag(raw: string | undefined): boolean {
  const normalized = (raw ?? "").trim().toLowerCase();
  return normalized.length > 0 && normalized !== "0" && normalized !== "false";
}

function isSshSession(env: NodeJS.ProcessEnv): boolean {
  return (
    (env.SSH_CONNECTION ?? "").trim().length > 0 ||
    (env.SSH_CLIENT ?? "").trim().length > 0 ||
    (env.SSH_TTY ?? "").trim().length > 0
  );
}

function isExecutableRegularFile(filePath: string): boolean {
  try {
    if (!fs.statSync(filePath).isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isSafeLinuxDir(dirPath: string): boolean {
  try {
    const stat = fs.statSync(dirPath);
    if (!stat.isDirectory()) return false;
    const worldWritable = (stat.mode & 0o002) !== 0;
    const sticky = (stat.mode & 0o1000) !== 0;
    return !worldWritable || sticky;
  } catch {
    return false;
  }
}

/** Validates that a pairing URL is strictly canonical http://127.0.0.1:<port>/pair with no credentials, query, or hash. */
export function validateLocalPairUrl(rawUrl: string): string {
  if (typeof rawUrl !== "string" || rawUrl.length === 0 || hasControlChar(rawUrl)) {
    throw new Error("Invalid local pairing URL.");
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid local pairing URL.");
  }

  if (
    parsed.protocol !== "http:" ||
    parsed.hostname !== "127.0.0.1" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== "/pair" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new Error("Local pairing URL must be http://127.0.0.1:<port>/pair without query or hash.");
  }

  const effectivePort =
    parsed.port === ""
      ? rawUrl.startsWith("http://127.0.0.1:80/")
        ? "80"
        : ""
      : parsed.port;
  if (!PORT_DIGITS_RE.test(effectivePort)) {
    throw new Error("Local pairing URL must specify an explicit valid port.");
  }

  const portNum = Number.parseInt(effectivePort, 10);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new Error("Local pairing URL port out of range.");
  }

  const canonical = `http://127.0.0.1:${portNum}/pair`;
  if (rawUrl !== canonical) {
    throw new Error("Local pairing URL must be in canonical form.");
  }
  return canonical;
}

/** Decides whether the CLI should automatically open /pair in the user's default browser. */
export function shouldAutoOpenBrowser(options: AutoOpenCheckOptions = {}): AutoOpenDecision {
  if (options.noOpen === true) {
    return { shouldOpen: false, reason: "flag_disabled" };
  }
  if (options.waitForShutdown === false) {
    return { shouldOpen: false, reason: "non_interactive_run" };
  }
  const isTTY = options.isTTY ?? Boolean(process.stdout.isTTY);
  if (!isTTY) {
    return { shouldOpen: false, reason: "not_tty" };
  }

  const env = options.env ?? process.env;
  if (isTruthyCiFlag(env.CI)) {
    return { shouldOpen: false, reason: "ci" };
  }
  if (isSshSession(env)) {
    return { shouldOpen: false, reason: "ssh" };
  }

  const platform = options.platform ?? process.platform;
  if (platform !== "darwin" && platform !== "linux" && platform !== "win32") {
    return { shouldOpen: false, reason: "unsupported_platform" };
  }
  if (
    platform === "linux" &&
    (env.DISPLAY ?? "").trim().length === 0 &&
    (env.WAYLAND_DISPLAY ?? "").trim().length === 0
  ) {
    return { shouldOpen: false, reason: "headless_linux" };
  }

  return { shouldOpen: true };
}

/** Filters loader-injection and sensitive credential variables before spawning the OS browser opener. */
export function buildBrowserLaunchEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (BLOCKED_CLI_ENV_KEYS.has(key) || BLOCKED_CLI_ENV_KEYS.has(key.toUpperCase())) continue;
    if (INJECTION_ENV_PREFIX_RE.test(key)) continue;
    if (SENSITIVE_ENV_NAME_RE.test(key)) continue;
    clean[key] = value;
  }
  return clean;
}

/** Resolves an absolute, safe xdg-open binary on Linux without trusting relative or unsafe PATH directories. */
export function findLinuxXdgOpen(
  env: NodeJS.ProcessEnv,
  trustedPaths: readonly string[] = TRUSTED_LINUX_OPENER_PATHS,
): string | null {
  for (const candidate of trustedPaths) {
    if (isExecutableRegularFile(candidate)) {
      return candidate;
    }
  }
  const pathValue = env.PATH ?? "";
  for (const dir of pathValue.split(":")) {
    if (dir.length === 0 || !path.posix.isAbsolute(dir) || !isSafeLinuxDir(dir)) {
      continue;
    }
    const candidate = path.posix.join(dir, "xdg-open");
    if (isExecutableRegularFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

function resolveWindowsRundll32(env: NodeJS.ProcessEnv): string {
  const raw = (env.SystemRoot ?? env.SYSTEMROOT ?? "").trim();
  const isSafeRoot =
    raw.length > 0 &&
    WINDOWS_DRIVE_PREFIX_RE.test(raw) &&
    !hasControlChar(raw) &&
    !raw.split(/[\\/]+/).includes("..");
  const base = isSafeRoot ? raw : "C:\\Windows";
  return path.win32.join(base, "System32", "rundll32.exe");
}

/** Builds a shell-free OS command to open a validated local /pair URL. */
export function resolveBrowserOpenCommand(
  pairUrl: string,
  options?: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    resolveLinuxOpener?: (env: NodeJS.ProcessEnv) => string | null;
  },
): BrowserOpenCommand | null {
  const safeUrl = validateLocalPairUrl(pairUrl);
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;

  if (platform === "darwin") {
    return { command: "/usr/bin/open", args: [safeUrl] };
  }
  if (platform === "win32") {
    return {
      command: resolveWindowsRundll32(env),
      args: ["url.dll,FileProtocolHandler", safeUrl],
    };
  }
  if (platform === "linux") {
    const opener = (options?.resolveLinuxOpener ?? findLinuxXdgOpen)(env);
    if (!opener) return null;
    return { command: opener, args: [safeUrl] };
  }
  return null;
}

const defaultBrowserSpawn: BrowserSpawnFn = (command, args, options) =>
  spawn(command, [...args], options);

/** Best-effort, detached, shell-free launch of the validated local /pair URL in the default OS browser. */
export function openPairInBrowser(
  pairUrl: string,
  options: OpenPairInBrowserOptions = {},
): OpenPairInBrowserResult {
  const decision = shouldAutoOpenBrowser(options);
  if (!decision.shouldOpen) {
    return { opened: false, skipped: true, reason: decision.reason };
  }

  let fallbackReported = false;
  const reportFallback = (message: string): void => {
    if (fallbackReported) return;
    fallbackReported = true;
    options.onFallback?.(message);
  };

  let safeUrl: string;
  try {
    safeUrl = validateLocalPairUrl(pairUrl);
  } catch {
    reportFallback("Could not open browser automatically; open the /pair URL printed above.");
    return { opened: false, skipped: false, reason: "invalid_url" };
  }

  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const spec = resolveBrowserOpenCommand(safeUrl, {
    platform,
    env,
    resolveLinuxOpener: options.resolveLinuxOpener,
  });
  if (!spec) {
    reportFallback(`Could not open browser automatically; open ${safeUrl} manually.`);
    return { opened: false, skipped: false, reason: "opener_not_found" };
  }

  const fallbackMessage = `Could not open browser automatically; open ${safeUrl} manually.`;
  const spawnFn = options.spawnFn ?? defaultBrowserSpawn;

  try {
    const child = spawnFn(spec.command, spec.args, {
      detached: true,
      stdio: "ignore",
      shell: false,
      windowsHide: true,
      env: buildBrowserLaunchEnv(env),
    });
    child.once("error", () => {
      reportFallback(fallbackMessage);
    });
    child.unref?.();
    return { opened: true, url: safeUrl, command: spec.command, args: spec.args };
  } catch {
    reportFallback(fallbackMessage);
    return { opened: false, skipped: false, reason: "spawn_error" };
  }
}
