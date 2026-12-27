import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { redactSensitiveText } from "../shared/contracts.ts";

export const DEFAULT_COMPARE_BIND_HOST = "127.0.0.1";
export const DEFAULT_COMPARE_PORT = 4789;
export const DEFAULT_ALLOWED_ORIGIN = "https://pacehelm.org";
export const MAX_REQUEST_BODY_BYTES = 256 * 1024;
export const MAX_UPSTREAM_RESPONSE_BYTES = 4 * 1024 * 1024;
export const MAX_CLI_STREAM_BYTES = 1 * 1024 * 1024;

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

/** Creates a streaming redactor with a sliding holdback window to redact secrets split across chunks. */
export function createStreamingSecretRedactor(
  secrets: readonly string[],
  emit: (safeChunk: string) => void,
): { push: (chunk: string) => void; flush: () => void } {
  const maxSecretLen = secrets.reduce(
    (max, secret) => (typeof secret === "string" && secret.length > max ? secret.length : max),
    0,
  );
  const holdback = Math.max(96, maxSecretLen + 8);
  let pending = "";

  return {
    push(chunk: string) {
      if (!chunk) return;
      pending = redactBridgeSecrets(`${pending}${chunk}`, secrets);
      if (pending.length > holdback) {
        const emitLen = pending.length - holdback;
        emit(pending.slice(0, emitLen));
        pending = pending.slice(emitLen);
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
