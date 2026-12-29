import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { SAFE_MODEL_ID_RE } from "../ag-ui/events.ts";
import {
  buildMinimalCliEnv,
  MAX_PROBE_RESPONSE_BYTES,
  trimTrailingSlashes,
  validateUpstreamAgUiUrl,
} from "./security.ts";

export interface ExecutableDiscoveryOptions {
  env: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  execPath?: string;
  scanCommonDirs?: boolean;
  extraBinDirs?: readonly string[];
}

export interface DiscoveredExecutable {
  path: string;
  realpath: string;
}

export interface ResolvedSpawnTarget {
  command: string;
  prefixArgs: string[];
}

export interface LocalModelProbeResult {
  reachable: boolean;
  models: string[];
}

const DEFAULT_PROBE_TIMEOUT_MS = 500;
const MAX_CMD_SHIM_BYTES = 16 * 1024;
const MAX_FINGERPRINT_STREAM_BYTES = 16 * 1024;
const MAX_PROBED_MODELS = 100;

const CMD_SHIM_TARGET_RE = /%~?dp0%?[\\/]?([^"'\r\n]+?\.(?:mjs|cjs|js))(?=["'\s]|$)/i;
const FORBIDDEN_SHIM_PATH_RE = /[\0&|;<>`$()\r\n%]/;

const OllamaTagsResponseSchema = z.object({
  models: z.array(z.object({ name: z.string().min(1) })).optional(),
});

const OpenAiModelsResponseSchema = z.object({
  data: z.array(z.object({ id: z.string().min(1) })).optional(),
});

function isWindowsAbsolutePath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\");
}

function isAbsoluteForPlatform(value: string, platform: NodeJS.Platform): boolean {
  if (platform === "win32") {
    return isWindowsAbsolutePath(value) || path.isAbsolute(value);
  }
  return path.posix.isAbsolute(value);
}

function stripSurroundingQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function isUnsafeWorldWritablePosixDir(dirPath: string): boolean {
  try {
    const stat = fs.statSync(dirPath);
    if (!stat.isDirectory()) return true;
    const isWorldWritable = (stat.mode & 0o002) !== 0;
    const hasStickyBit = (stat.mode & 0o1000) !== 0;
    return isWorldWritable && !hasStickyBit;
  } catch {
    return true;
  }
}

function collectCommonUserDirs(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  execPath: string,
): string[] {
  const dirs: string[] = [path.dirname(execPath)];
  if (platform === "win32") {
    if (env.PNPM_HOME) dirs.push(env.PNPM_HOME);
    if (env.APPDATA) dirs.push(path.join(env.APPDATA, "npm"));
    if (env.LOCALAPPDATA) dirs.push(path.join(env.LOCALAPPDATA, "pnpm"));
    if (env.USERPROFILE) {
      dirs.push(
        path.join(env.USERPROFILE, ".local", "bin"),
        path.join(env.USERPROFILE, ".cargo", "bin"),
        path.join(env.USERPROFILE, ".bun", "bin"),
      );
    }
    return dirs;
  }

  dirs.push("/opt/homebrew/bin", "/usr/local/bin");
  if (env.PNPM_HOME) dirs.push(env.PNPM_HOME);
  const home = env.HOME?.trim();
  if (home) {
    dirs.push(
      path.join(home, ".local", "bin"),
      path.join(home, ".npm-global", "bin"),
      path.join(home, ".bun", "bin"),
      path.join(home, ".cargo", "bin"),
      path.join(home, ".volta", "bin"),
      path.join(home, ".asdf", "shims"),
      path.join(home, ".local", "share", "mise", "shims"),
      path.join(home, ".opencode", "bin"),
      path.join(home, ".amp", "bin"),
      path.join(home, ".kimi", "bin"),
    );
  }
  return dirs;
}

function splitPathVar(rawPath: string | undefined, platform: NodeJS.Platform): string[] {
  if (!rawPath) return [];
  const delimiter = platform === "win32" ? (rawPath.includes(";") ? ";" : path.delimiter) : ":";
  return rawPath.split(delimiter).map((entry) => (platform === "win32" ? stripSurroundingQuotes(entry) : entry.trim()));
}

/** Collects deduplicated, absolute, safe binary search directories across platforms. */
export function collectCandidateBinDirs(options: ExecutableDiscoveryOptions): string[] {
  const platform = options.platform ?? process.platform;
  const execPath = options.execPath ?? process.execPath;
  const rawPath = platform === "win32" ? (options.env.PATH ?? options.env.Path) : options.env.PATH;

  const rawDirs: string[] = [
    ...(options.extraBinDirs ?? []),
    ...splitPathVar(rawPath, platform),
    ...(options.scanCommonDirs === false ? [] : collectCommonUserDirs(options.env, platform, execPath)),
  ];

  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of rawDirs) {
    const trimmed = entry.trim();
    if (!trimmed || !isAbsoluteForPlatform(trimmed, platform)) continue;
    const normalized = path.normalize(trimmed);
    if (seen.has(normalized)) continue;
    if (platform !== "win32" && isUnsafeWorldWritablePosixDir(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

function isRunnableFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    if (!fs.statSync(filePath).isFile()) return false;
    if (platform !== "win32") {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function safeRealpath(filePath: string): string {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return filePath;
  }
}

/** Finds an executable file by name or absolute path and returns both its path and realpath. */
export function findExecutable(
  binaryName: string,
  options: ExecutableDiscoveryOptions,
): DiscoveredExecutable | null {
  const platform = options.platform ?? process.platform;
  const trimmed = binaryName.trim();
  if (!trimmed) return null;

  if (trimmed.includes("/") || trimmed.includes("\\")) {
    if (!isAbsoluteForPlatform(trimmed, platform)) return null;
    if (!isRunnableFile(trimmed, platform)) return null;
    return { path: trimmed, realpath: safeRealpath(trimmed) };
  }

  const dirs = collectCandidateBinDirs(options);
  const exts = platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${trimmed}${ext}`);
      if (isRunnableFile(candidate, platform)) {
        return { path: candidate, realpath: safeRealpath(candidate) };
      }
    }
  }
  return null;
}

function readBoundedPrefixUtf8(filePath: string, maxBytes: number): string | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close failures on read-only shim files.
      }
    }
  }
}

/**
 * Statically resolves an npm/pnpm Windows .cmd/.bat shim to its target JS entrypoint
 * so it can be executed through Node with shell: false.
 */
export function resolveWindowsCmdShim(
  cmdFilePath: string,
  nodeExecPath: string = process.execPath,
): ResolvedSpawnTarget | null {
  const content = readBoundedPrefixUtf8(cmdFilePath, MAX_CMD_SHIM_BYTES);
  if (!content) return null;

  const match = CMD_SHIM_TARGET_RE.exec(content);
  if (!match) return null;

  const rawRel = match[1].trim();
  if (!rawRel || FORBIDDEN_SHIM_PATH_RE.test(rawRel)) return null;

  const normalizedRel = rawRel.replaceAll("\\", "/");
  const resolvedScript = path.resolve(path.dirname(cmdFilePath), normalizedRel);
  try {
    if (!fs.statSync(resolvedScript).isFile()) return null;
  } catch {
    return null;
  }
  return {
    command: nodeExecPath,
    prefixArgs: [resolvedScript],
  };
}

/** Resolves an executable path for spawning strictly with shell: false. */
export function resolveExecutableForSpawn(
  binaryPath: string,
  options?: { platform?: NodeJS.Platform; nodeExecPath?: string },
): ResolvedSpawnTarget {
  const isCmdShim = /\.(?:cmd|bat)$/i.test(binaryPath);
  if (!isCmdShim) {
    return { command: binaryPath, prefixArgs: [] };
  }
  const resolved = resolveWindowsCmdShim(binaryPath, options?.nodeExecPath ?? process.execPath);
  if (!resolved) {
    throw new Error(
      "Unable to statically resolve JavaScript entrypoint for Windows command shim; shell execution is disabled.",
    );
  }
  return resolved;
}

function safeRemoveDir(dirPath: string): void {
  try {
    fs.rmSync(dirPath, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors on already-removed temp directories.
  }
}

/** Runs `<binary> --version` in an isolated temp directory to verify the generic `agent` binary belongs to Cursor. */
export async function verifyCursorAgentFingerprint(
  binaryPath: string,
  env: NodeJS.ProcessEnv,
  timeoutMs = 1_000,
): Promise<boolean> {
  let target: ResolvedSpawnTarget;
  try {
    target = resolveExecutableForSpawn(binaryPath);
  } catch {
    return false;
  }

  let tempCwd: string;
  try {
    tempCwd = fs.mkdtempSync(path.join(os.tmpdir(), "pacehelm-agent-fp-"));
    fs.chmodSync(tempCwd, 0o700);
  } catch {
    return false;
  }

  try {
    return await new Promise<boolean>((resolve) => {
      let settled = false;
      let totalBytes = 0;
      const chunks: Buffer[] = [];
      let killTimer: ReturnType<typeof setTimeout> | null = null;
      let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        resolve(ok);
      };

      const child = spawn(target.command, [...target.prefixArgs, "--version"], {
        shell: false,
        cwd: tempCwd,
        env: buildMinimalCliEnv(env, []),
        stdio: ["ignore", "pipe", "pipe"],
      });

      const terminate = () => {
        try {
          child.kill("SIGTERM");
        } catch {
          // Process may have already exited.
        }
        killTimer = setTimeout(() => {
          killTimer = null;
          try {
            child.kill("SIGKILL");
          } catch {
            // Process may have already exited.
          }
        }, 200);
        killTimer.unref?.();
        finish(false);
      };

      timeoutTimer = setTimeout(terminate, timeoutMs);
      timeoutTimer.unref?.();

      const onData = (chunk: Buffer) => {
        totalBytes += chunk.byteLength;
        if (totalBytes > MAX_FINGERPRINT_STREAM_BYTES) {
          terminate();
          return;
        }
        chunks.push(chunk);
      };

      child.stdout?.on("data", onData);
      child.stderr?.on("data", onData);
      child.once("exit", () => {
        if (killTimer) {
          clearTimeout(killTimer);
          killTimer = null;
        }
      });
      child.on("error", () => finish(false));
      child.on("close", (code) => {
        if (killTimer) {
          clearTimeout(killTimer);
          killTimer = null;
        }
        safeRemoveDir(tempCwd);
        if (settled) return;
        const output = Buffer.concat(chunks).toString("utf8");
        finish(code === 0 && /cursor/i.test(output));
      });
    });
  } finally {
    safeRemoveDir(tempCwd);
  }
}

/** Reads a fetch response body strictly bounded to maxBytes. */
export async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`Upstream response exceeded ${maxBytes} byte limit.`);
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(`Upstream response exceeded ${maxBytes} byte limit.`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}

function sanitizeModelList(candidates: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of candidates) {
    const trimmed = raw.trim();
    if (!SAFE_MODEL_ID_RE.test(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_PROBED_MODELS) break;
  }
  return out;
}

/** Probes a local Ollama runtime (`/api/tags`) with short timeout, no redirects, and strict size cap. */
export async function probeOllamaModels(params: {
  baseUrl: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<LocalModelProbeResult> {
  const fetchImpl = params.fetchImpl ?? globalThis.fetch;
  const timeoutMs = params.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  let validated: URL;
  try {
    validated = validateUpstreamAgUiUrl(params.baseUrl);
  } catch {
    return { reachable: false, models: [] };
  }
  const endpoint = `${trimTrailingSlashes(validated.origin)}/api/tags`;
  try {
    const response = await fetchImpl(endpoint, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return { reachable: false, models: [] };
    const text = await readBoundedResponseText(response, MAX_PROBE_RESPONSE_BYTES);
    const parsed = OllamaTagsResponseSchema.safeParse(JSON.parse(text));
    if (!parsed.success) return { reachable: false, models: [] };
    const names = (parsed.data.models ?? []).map((entry) => entry.name);
    return { reachable: true, models: sanitizeModelList(names) };
  } catch {
    return { reachable: false, models: [] };
  }
}

/** Probes an OpenAI-compatible `/models` endpoint with short timeout, no redirects, and strict size cap. */
export async function probeOpenAiModels(params: {
  modelsUrl: string;
  apiKey?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<LocalModelProbeResult> {
  const fetchImpl = params.fetchImpl ?? globalThis.fetch;
  const timeoutMs = params.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  let validated: URL;
  try {
    validated = validateUpstreamAgUiUrl(params.modelsUrl);
  } catch {
    return { reachable: false, models: [] };
  }
  const headers: Record<string, string> = {};
  if (params.apiKey) {
    headers.authorization = `Bearer ${params.apiKey}`;
  }
  try {
    const response = await fetchImpl(validated.toString(), {
      method: "GET",
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return { reachable: false, models: [] };
    const text = await readBoundedResponseText(response, MAX_PROBE_RESPONSE_BYTES);
    const parsed = OpenAiModelsResponseSchema.safeParse(JSON.parse(text));
    if (!parsed.success) return { reachable: false, models: [] };
    const ids = (parsed.data.data ?? []).map((entry) => entry.id);
    return { reachable: true, models: sanitizeModelList(ids) };
  } catch {
    return { reachable: false, models: [] };
  }
}
