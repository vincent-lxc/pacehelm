import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { redactSensitiveText } from "../shared/contracts.ts";

export const DEFAULT_COMPARE_BIND_HOST = "127.0.0.1";
export const DEFAULT_COMPARE_PORT = 4789;
export const DEFAULT_ALLOWED_ORIGIN = "https://pacehelm.org";
export const MAX_REQUEST_BODY_BYTES = 256 * 1024;
export const MAX_UPSTREAM_RESPONSE_BYTES = 4 * 1024 * 1024;
export const MAX_CLI_STREAM_BYTES = 1 * 1024 * 1024;
export const MAX_PROBE_RESPONSE_BYTES = 256 * 1024;

export const MINIMAL_CLI_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TMPDIR",
  "NO_COLOR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "HOMEDRIVE",
  "HOMEPATH",
  "SystemRoot",
  "SYSTEMROOT",
  "PATHEXT",
  "TEMP",
  "TMP",
  "Path",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
] as const;

export const BLOCKED_CLI_ENV_KEYS: ReadonlySet<string> = new Set([
  "NODE_OPTIONS",
  "NODE_PATH",
  "NODE_REPL_EXTERNAL_MODULE",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "LD_AUDIT",
  "LD_DEBUG",
  "LD_ORIGIN_PATH",
  "PYTHONPATH",
  "PYTHONSTARTUP",
  "PYTHONHOME",
  "PYTHONUSERBASE",
  "RUBYOPT",
  "RUBYLIB",
  "PERL5OPT",
  "PERL5LIB",
  "PERLLIB",
  "BASH_ENV",
  "ENV",
  "CDPATH",
  "IFS",
  "PROMPT_COMMAND",
  "ZDOTDIR",
  "GIT_SSH_COMMAND",
  "GIT_EXEC_PATH",
  "GIT_EXTERNAL_DIFF",
  "GIT_ASKPASS",
  "SSH_ASKPASS",
  "JAVA_TOOL_OPTIONS",
  "_JAVA_OPTIONS",
  "MAVEN_OPTS",
  "GRADLE_OPTS",
  "COMSPEC",
  "SHELL",
]);

const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
] as const;

/** Returns true when an environment variable name is blocked to prevent subprocess hijacking. */
export function isBlockedCliEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return (
    BLOCKED_CLI_ENV_KEYS.has(upper) ||
    upper.startsWith("DYLD_") ||
    upper.startsWith("LD_") ||
    upper.startsWith("BASH_FUNC_")
  );
}

/** Builds a minimal allowlisted subprocess env while unconditionally dropping hijack variables. */
export function buildMinimalCliEnv(
  sourceEnv: NodeJS.ProcessEnv,
  allowedExtraKeys: readonly string[] = [],
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const key of MINIMAL_CLI_ENV_KEYS) {
    if (isBlockedCliEnvKey(key)) continue;
    if (sourceEnv[key] !== undefined) out[key] = sourceEnv[key];
  }
  for (const key of allowedExtraKeys) {
    if (isBlockedCliEnvKey(key)) continue;
    if (sourceEnv[key] !== undefined) out[key] = sourceEnv[key];
  }
  return out;
}

function safeDecodeComponent(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function addIfLongEnough(set: Set<string>, value: string | null | undefined): void {
  if (typeof value === "string" && value.length >= 6) {
    set.add(value);
  }
}

/** Extracts proxy URLs and embedded credentials from proxy environment variables for redaction. */
export function extractProxyCredentialSecrets(env: NodeJS.ProcessEnv): string[] {
  const collected = new Set<string>();
  for (const key of PROXY_ENV_KEYS) {
    const raw = env[key]?.trim();
    if (!raw) continue;
    try {
      const parsed = new URL(raw);
      if (!parsed.username && !parsed.password) continue;
      addIfLongEnough(collected, raw);
      if (parsed.password) {
        addIfLongEnough(collected, parsed.password);
        addIfLongEnough(collected, safeDecodeComponent(parsed.password));
      }
      const userPass = `${parsed.username}:${parsed.password}`;
      addIfLongEnough(collected, userPass);
      const decodedUser = safeDecodeComponent(parsed.username);
      const decodedPass = safeDecodeComponent(parsed.password);
      if (decodedUser !== null && decodedPass !== null) {
        addIfLongEnough(collected, `${decodedUser}:${decodedPass}`);
      }
    } catch {
      const fallbackMatch = /:\/\/([^/\s:@]{1,128}):([^/\s@]{1,256})@/.exec(raw);
      if (fallbackMatch) {
        addIfLongEnough(collected, raw);
        addIfLongEnough(collected, fallbackMatch[2]);
        addIfLongEnough(collected, `${fallbackMatch[1]}:${fallbackMatch[2]}`);
      }
    }
  }
  return [...collected];
}

const LOCALHOST_ORIGIN_RE = /^http:\/\/(?:127\.0\.0\.1|localhost):\d{1,5}$/i;
const HOST_HEADER_PORT_RE = /^(127\.0\.0\.1|localhost):(\d{1,5})$/i;

/** Ensures the compare bridge never binds to a non-loopback network interface. */
export function assertLoopbackBindHost(host: string): "127.0.0.1" {
  if (host !== DEFAULT_COMPARE_BIND_HOST) {
    throw new Error(`Compare bridge must bind strictly to ${DEFAULT_COMPARE_BIND_HOST}; received "${host}".`);
  }
  return DEFAULT_COMPARE_BIND_HOST;
}

/** Generates a 256-bit cryptographically random session token for the local bridge. */
export function generateSessionToken(): string {
  return randomBytes(32).toString("base64url");
}

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/** Compares two tokens in constant time regardless of input length. */
export function timingSafeTokenEqual(provided: string, expected: string): boolean {
  if (typeof provided !== "string" || typeof expected !== "string") return false;
  if (provided.length === 0 || expected.length === 0) return false;
  return timingSafeEqual(sha256Digest(provided), sha256Digest(expected));
}

/** Extracts a Bearer token from an Authorization header value. */
export function extractBearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (trimmed.length < 8) return null;
  const prefix = trimmed.slice(0, 7).toLowerCase();
  if (prefix !== "bearer ") return null;
  const token = trimmed.slice(7).trim();
  return token.length > 0 ? token : null;
}

/** Validates Host header strictly against loopback and active port to mitigate DNS rebinding. */
export function isAllowedHostHeader(hostHeader: string | undefined, port: number): boolean {
  if (!hostHeader) return false;
  const match = HOST_HEADER_PORT_RE.exec(hostHeader.trim());
  if (!match) return false;
  const parsedPort = Number.parseInt(match[2], 10);
  return parsedPort === port;
}

function normalizeExtraOrigin(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "*" || trimmed.length === 0) {
    throw new Error(`Disallowed --allow-origin value: "${raw}".`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid --allow-origin URL: "${raw}".`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(`--allow-origin must be a bare origin without credentials, query, or hash: "${raw}".`);
  }
  if (parsed.pathname !== "/" && parsed.pathname !== "") {
    throw new Error(`--allow-origin must not include a path: "${raw}".`);
  }
  const normalized = parsed.origin;
  if (normalized === DEFAULT_ALLOWED_ORIGIN || LOCALHOST_ORIGIN_RE.test(normalized)) {
    return normalized;
  }
  throw new Error(
    `--allow-origin only accepts ${DEFAULT_ALLOWED_ORIGIN} or loopback origins (http://127.0.0.1:<port> / http://localhost:<port>): "${raw}".`,
  );
}

/** Builds the strict CORS origin allowlist for a running bridge port. */
export function buildAllowedOrigins(
  port: number,
  extraOrigins?: readonly string[],
): Set<string> {
  const origins = new Set<string>([
    DEFAULT_ALLOWED_ORIGIN,
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
  ]);
  for (const extra of extraOrigins ?? []) {
    origins.add(normalizeExtraOrigin(extra));
  }
  return origins;
}

/** Strips trailing ASCII forward slashes in O(n) time without backtracking regexes. */
export function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.codePointAt(end - 1) === 47) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

function resolveCanonicalAllowedOrigin(
  origin: string | undefined,
  allowedOrigins: ReadonlySet<string>,
): string | null {
  if (!origin) return null;
  for (const candidate of allowedOrigins) {
    if (candidate === origin) {
      return candidate;
    }
  }
  return null;
}

/** Builds CORS and conditional Private Network Access headers only for allowlisted origins. */
export function buildCorsHeaders(
  origin: string | undefined,
  requestPna: boolean,
  allowedOrigins: ReadonlySet<string>,
): Record<string, string> {
  const matchedOrigin = resolveCanonicalAllowedOrigin(origin, allowedOrigins);
  if (!matchedOrigin) {
    return {};
  }
  const headers: Record<string, string> = {
    "access-control-allow-origin": matchedOrigin,
    vary: "Origin, Access-Control-Request-Private-Network",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "Authorization, Content-Type, Accept",
  };
  if (requestPna) {
    headers["access-control-allow-private-network"] = "true";
  }
  return headers;
}

/** Validates an upstream AG-UI endpoint URL (http/https only, no embedded credentials). */
export function validateUpstreamAgUiUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("Invalid upstream URL syntax.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Upstream AG-UI URL must use http: or https:, got "${parsed.protocol}".`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Upstream AG-UI URL must not embed credentials.");
  }
  return parsed;
}

/** Redacts both known secret patterns and literal bridge/API secret values. */
export function redactBridgeSecrets(text: string, secrets: readonly string[]): string {
  let out = redactSensitiveText(text);
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 6) {
      out = out.replaceAll(secret, "[REDACTED]");
    }
  }
  return out;
}

const STREAM_PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]{0,48}PRIVATE KEY-----/g;
const STREAM_PEM_END_RE = /-----END [A-Z0-9 ]{0,48}PRIVATE KEY-----/g;
const MIN_STREAM_HOLDBACK = 256;
const MIN_STREAM_MAX_BUFFER = 64 * 1024;

function isWhitespaceChar(code: number): boolean {
  return (
    code === 32 ||
    code === 9 ||
    code === 10 ||
    code === 13 ||
    code === 12 ||
    code === 11 ||
    code === 0x3000
  );
}

function isWordCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

function endsWithBearerWord(text: string, endExclusive: number): boolean {
  if (endExclusive < 6) return false;
  const start = endExclusive - 6;
  if (text.slice(start, endExclusive).toLowerCase() !== "bearer") return false;
  if (start === 0) return true;
  return !isWordCode(text.codePointAt(start - 1) ?? 0);
}

function hasOddDoubleQuotesOnLine(text: string, cut: number): boolean {
  let quotes = 0;
  for (let i = cut - 1; i >= 0; i -= 1) {
    const code = text.codePointAt(i) ?? 0;
    if (code === 10 || code === 13) break;
    if (code === 34 && (i === 0 || (text.codePointAt(i - 1) ?? 0) !== 92)) {
      quotes += 1;
    }
  }
  return quotes % 2 === 1;
}

function straddlesLiteralSecret(
  text: string,
  cut: number,
  secrets: readonly string[],
): boolean {
  for (const secret of secrets) {
    if (typeof secret !== "string" || secret.length < 6) continue;
    const searchStart = Math.max(0, cut - secret.length + 1);
    const idx = text.indexOf(secret, searchStart);
    if (idx !== -1 && idx < cut && idx + secret.length > cut) {
      return true;
    }
  }
  return false;
}

function clampBeforeOpenPem(text: string, maxCut: number): number {
  if (!text.includes("-----BEGIN ")) return maxCut;
  const beginRe = new RegExp(STREAM_PEM_BEGIN_RE.source, "g");
  const endRe = new RegExp(STREAM_PEM_END_RE.source, "g");
  let match = beginRe.exec(text);
  while (match !== null && match.index <= maxCut) {
    endRe.lastIndex = match.index + match[0].length;
    const endMatch = endRe.exec(text);
    if (!endMatch || endMatch.index + endMatch[0].length > maxCut) {
      return match.index;
    }
    beginRe.lastIndex = endMatch.index + endMatch[0].length;
    match = beginRe.exec(text);
  }
  return maxCut;
}

function isSafeDelimiterCut(
  text: string,
  cut: number,
  secrets: readonly string[],
): boolean {
  let prevEnd = cut;
  while (prevEnd > 0 && isWhitespaceChar(text.codePointAt(prevEnd - 1) ?? 0)) {
    prevEnd -= 1;
  }
  if (prevEnd > 0) {
    const prevCode = text.codePointAt(prevEnd - 1) ?? 0;
    if (prevCode === 61 || prevCode === 58 || endsWithBearerWord(text, prevEnd)) {
      return false;
    }
  }
  let nextStart = cut;
  while (nextStart < text.length && isWhitespaceChar(text.codePointAt(nextStart) ?? 0)) {
    nextStart += 1;
  }
  if (nextStart < text.length) {
    const nextCode = text.codePointAt(nextStart) ?? 0;
    if (nextCode === 61 || nextCode === 58) {
      return false;
    }
  }
  if (hasOddDoubleQuotesOnLine(text, cut)) return false;
  return !straddlesLiteralSecret(text, cut, secrets);
}

function findSafeStreamCut(
  text: string,
  holdback: number,
  maxBuffer: number,
  secrets: readonly string[],
): number {
  if (text.length <= holdback) return 0;
  const effectiveMaxCut = clampBeforeOpenPem(text, text.length - holdback);
  for (let i = effectiveMaxCut - 1; i >= 0; i -= 1) {
    if (isWhitespaceChar(text.codePointAt(i) ?? 0) && isSafeDelimiterCut(text, i + 1, secrets)) {
      return i + 1;
    }
  }
  if (text.length > maxBuffer && effectiveMaxCut > 0) {
    return straddlesLiteralSecret(text, effectiveMaxCut, secrets) ? 0 : effectiveMaxCut;
  }
  return 0;
}

/** Creates a streaming redactor that buffers raw text and only redacts prefixes at safe delimiter boundaries. */
export function createStreamingSecretRedactor(
  secrets: readonly string[],
  emit: (safeChunk: string) => void,
): { push: (chunk: string) => void; flush: () => void } {
  const maxSecretLen = secrets.reduce(
    (max, secret) => (typeof secret === "string" && secret.length > max ? secret.length : max),
    0,
  );
  const holdback = Math.max(MIN_STREAM_HOLDBACK, maxSecretLen + 32);
  const maxBuffer = Math.max(MIN_STREAM_MAX_BUFFER, holdback * 4);
  let pending = "";

  return {
    push(chunk: string) {
      if (!chunk) return;
      pending += chunk;
      const cut = findSafeStreamCut(pending, holdback, maxBuffer, secrets);
      if (cut > 0) {
        const prefix = pending.slice(0, cut);
        pending = pending.slice(cut);
        const safe = redactBridgeSecrets(prefix, secrets);
        if (safe) emit(safe);
      }
    },
    flush() {
      if (!pending) return;
      const safe = redactBridgeSecrets(pending, secrets);
      pending = "";
      if (safe) emit(safe);
    },
  };
}

/** Escapes text for safe embedding inside HTML elements or double-quoted attributes. */
export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** Returns true when a URL origin belongs to the allowed set (or is absent for non-browser callers). */
export function isAllowedRequestOrigin(
  origin: string | undefined,
  allowedOrigins: ReadonlySet<string>,
): boolean {
  if (origin === undefined) return true;
  return allowedOrigins.has(origin);
}
