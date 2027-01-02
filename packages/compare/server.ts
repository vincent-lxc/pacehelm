import http from "node:http";
import type { AddressInfo } from "node:net";
import { z } from "zod";
import {
  AG_UI_COMPARE_CONTRACT_VERSION,
  AgUiRunInputSchema,
  encodeAgUiSseEvent,
  type AgUiEvent,
  type CompareLane,
} from "../ag-ui/events.ts";
import { COMPARE_REPLAY_SCENARIOS } from "../ag-ui/replay-scenarios.ts";
import { CompareBundleWriter } from "./bundle.ts";
import { DualCompareRunner, type DualCompareRunnerOptions } from "./dual-runner.ts";
import {
  LOCAL_UI_CSS,
  LOCAL_UI_JS,
  PAIR_UI_JS,
  renderLocalUiHtml,
  renderPairPageHtml,
} from "./local-ui.ts";
import {
  detectLocalProvidersAsync,
  type CompareProviderAdapter,
  type CompareProviderDescriptor,
  type DetectedProvidersResult,
  type DetectLocalProvidersOptions,
} from "./providers.ts";
import {
  assertLoopbackBindHost,
  buildAllowedOrigins,
  buildCorsHeaders,
  DEFAULT_COMPARE_BIND_HOST,
  DEFAULT_COMPARE_PORT,
  extractBearerToken,
  generateSessionToken,
  isAllowedHostHeader,
  isAllowedRequestOrigin,
  MAX_REQUEST_BODY_BYTES,
  timingSafeTokenEqual,
} from "./security.ts";
import { readComparePackageVersion } from "./version.ts";

export interface CompareBridgeServerOptions {
  bindHost?: string;
  port?: number;
  extraOrigins?: readonly string[];
  sessionToken?: string;
  publicBaseUrl?: string;
  providers?: CompareProviderAdapter[];
  secretValues?: readonly string[];
  detectOptions?: DetectLocalProvidersOptions;
  runnerOptions?: DualCompareRunnerOptions;
  rescanProviders?: () => Promise<DetectedProvidersResult>;
  rescanCooldownMs?: number;
  saveBundleDir?: string;
  bundleIncludeText?: boolean;
}

export interface CompareBridgeServerHandle {
  url: string;
  port: number;
  sessionToken: string;
  allowedOrigins: ReadonlySet<string>;
  readonly providers: readonly CompareProviderDescriptor[];
  close: () => Promise<void>;
}

const DEFAULT_RESCAN_COOLDOWN_MS = 2_000;
/** HTTP request timeout for the loopback SSE bridge, kept above the 300s upstream stream wall-clock cap. */
export const COMPARE_BRIDGE_REQUEST_TIMEOUT_MS = 360_000;

const ThreadActionSchema = z.object({
  threadId: z.string().min(1).max(160),
});

class PayloadTooLargeError extends Error {
  constructor() {
    super(`Request body exceeded ${MAX_REQUEST_BODY_BYTES} byte limit.`);
  }
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > MAX_REQUEST_BODY_BYTES) {
      throw new PayloadTooLargeError();
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function writeJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...extraHeaders,
  });
  res.end(payload);
}

function isAllowedPairFetchSite(raw: string | undefined): boolean {
  if (!raw) return true;
  const val = raw.trim().toLowerCase();
  return val === "none" || val === "same-origin";
}

function sendPairPage(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  port: number,
  sessionToken: string,
  publicBaseUrl: string | undefined,
  manual: boolean,
): void {
  const fetchSite = typeof req.headers["sec-fetch-site"] === "string"
    ? req.headers["sec-fetch-site"]
    : undefined;
  if (!isAllowedPairFetchSite(fetchSite)) {
    writeJson(res, 403, { error: "Cross-site access to /pair is forbidden." });
    return;
  }
  const html = renderPairPageHtml({ port, sessionToken, publicBaseUrl, manual });
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "content-security-policy":
      "default-src 'none'; script-src 'self'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  });
  res.end(html);
}

function sendLocalUiAsset(
  res: http.ServerResponse,
  contentType: string,
  body: string,
): void {
  res.writeHead(200, {
    "content-type": contentType,
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "content-security-policy":
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  });
  res.end(body);
}

function parseRequestUrl(rawUrl: string | undefined, port: number): URL | null {
  try {
    return new URL(rawUrl ?? "/", `http://127.0.0.1:${port}`);
  } catch {
    return null;
  }
}

function isLocalAssetPath(pathname: string): boolean {
  return (
    pathname === "/pair" ||
    pathname === "/ui" ||
    pathname === "/ui/" ||
    pathname === "/ui/compare.css" ||
    pathname === "/ui/compare.js" ||
    pathname === "/ui/pair.js"
  );
}

function selectProviderForRun(
  adapters: readonly CompareProviderAdapter[],
  providerId: string | undefined,
): { adapter: CompareProviderAdapter } | { status: 400 | 403; error: string } {
  if (adapters.length === 0) {
    return { status: 400, error: "No matching local provider is configured." };
  }
  if (providerId) {
    const match = adapters.find((adapter) => adapter.descriptor.id === providerId);
    if (!match) {
      return { status: 400, error: "No matching local provider is configured." };
    }
    if (!match.descriptor.available) {
      return {
        status: 403,
        error: match.descriptor.unavailableReason ?? "Selected provider is unavailable.",
      };
    }
    return { adapter: match };
  }
  const firstAvailable = adapters.find((adapter) => adapter.descriptor.available);
  if (firstAvailable) {
    return { adapter: firstAvailable };
  }
  return {
    status: 403,
    error: adapters[0].descriptor.unavailableReason ?? "No available local provider is unlocked.",
  };
}

/**
 * Starts the hardened loopback-only AG-UI compare bridge server on 127.0.0.1.
 */
export async function startCompareBridgeServer(
  options: CompareBridgeServerOptions = {},
): Promise<CompareBridgeServerHandle> {
  const bindHost = assertLoopbackBindHost(options.bindHost ?? DEFAULT_COMPARE_BIND_HOST);
  const requestedPort = options.port ?? DEFAULT_COMPARE_PORT;
  const sessionToken = options.sessionToken ?? generateSessionToken();
  const rescanCooldownMs = options.rescanCooldownMs ?? DEFAULT_RESCAN_COOLDOWN_MS;
  const rescanFn =
    options.rescanProviders ?? (() => detectLocalProvidersAsync(options.detectOptions));
  const initial = options.providers
    ? {
        adapters: options.providers,
        descriptors: options.providers.map((p) => p.descriptor),
        secretValues: [...(options.secretValues ?? [])],
      }
    : await detectLocalProvidersAsync(options.detectOptions);

  let currentAdapters = [...initial.adapters];
  let currentDescriptors = [...initial.descriptors];
  let currentSecretValues = [...new Set([...initial.secretValues, sessionToken])];
  let inFlightRescan: Promise<DetectedProvidersResult> | null = null;
  let lastRescanCompletedAt = 0;

  const bundleWriter = options.saveBundleDir
    ? new CompareBundleWriter({
        dir: options.saveBundleDir,
        includesText: options.bundleIncludeText === true,
      })
    : null;
  const runner = new DualCompareRunner({
    ...options.runnerOptions,
    ...(bundleWriter
      ? {
          includeBundleText: options.bundleIncludeText === true,
          onTurnRecorded: (record) => bundleWriter.appendTurn(record),
        }
      : {}),
  });
  let acceptingRequests = true;
  const activeRuns = new Set<Promise<void>>();
  const activeHandlers = new Set<Promise<void>>();
  let activePort = requestedPort;
  let allowedOrigins: Set<string> = new Set();

  function trackActiveHandler(fn: () => Promise<void>): Promise<void> {
    const p = fn();
    activeHandlers.add(p);
    void p.finally(() => {
      activeHandlers.delete(p);
    });
    return p;
  }

  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch(() => {
      if (!res.headersSent) {
        writeJson(res, 500, { error: "Internal bridge error." });
        return;
      }
      if (!res.writableEnded) {
        res.end();
      }
    });
  });
  server.requestTimeout = COMPARE_BRIDGE_REQUEST_TIMEOUT_MS;

  async function handleAuthenticatedSse(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    laneOverride: CompareLane | undefined,
    corsHeaders: Record<string, string>,
  ): Promise<void> {
    let rawBody: unknown;
    try {
      rawBody = await readJsonBody(req);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        writeJson(res, 413, { error: err.message }, corsHeaders);
        return;
      }
      writeJson(res, 400, { error: "Invalid JSON request body." }, corsHeaders);
      return;
    }
    if (!acceptingRequests) {
      writeJson(res, 503, { error: "Bridge server is shutting down." }, corsHeaders);
      return;
    }

    const parsed = AgUiRunInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      writeJson(
        res,
        400,
        { error: "Invalid AG-UI run input.", issues: parsed.error.issues.slice(0, 5) },
        corsHeaders,
      );
      return;
    }

    const lane: CompareLane = laneOverride ?? parsed.data.forwardedProps?.lane ?? "pacehelm";
    const selected = selectProviderForRun(currentAdapters, parsed.data.forwardedProps?.providerId);
    if (!("adapter" in selected)) {
      writeJson(res, selected.status, { error: selected.error }, corsHeaders);
      return;
    }
    const provider = selected.adapter;
    const secretsSnapshot = currentSecretValues;

    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-content-type-options": "nosniff",
      ...corsHeaders,
    });

    const abortController = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    req.on("close", onClose);
    res.on("close", onClose);

    const emit = (event: AgUiEvent) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(encodeAgUiSseEvent(event));
    };

    const runPromise = runner.runLane({
      lane,
      input: parsed.data,
      provider,
      signal: abortController.signal,
      onEvent: emit,
      secrets: secretsSnapshot,
    });
    activeRuns.add(runPromise);
    try {
      await runPromise;
    } finally {
      activeRuns.delete(runPromise);
      req.removeListener("close", onClose);
      res.removeListener("close", onClose);
      if (!res.writableEnded) {
        res.end();
      }
    }
  }

  async function handleRescanRoute(
    res: http.ServerResponse,
    corsHeaders: Record<string, string>,
  ): Promise<void> {
    if (inFlightRescan) {
      try {
        await inFlightRescan;
        writeJson(
          res,
          200,
          { ok: true, providers: currentDescriptors, rescanned: true, coalesced: true },
          corsHeaders,
        );
      } catch {
        writeJson(res, 500, { error: "Provider rescan failed." }, corsHeaders);
      }
      return;
    }

    const elapsed = Date.now() - lastRescanCompletedAt;
    if (lastRescanCompletedAt > 0 && elapsed < rescanCooldownMs) {
      const retryAfterMs = Math.max(1, rescanCooldownMs - elapsed);
      writeJson(
        res,
        429,
        {
          error: "Provider rescan is cooling down.",
          retryAfterMs,
          providers: currentDescriptors,
        },
        {
          ...corsHeaders,
          "retry-after": String(Math.ceil(retryAfterMs / 1000)),
        },
      );
      return;
    }

    const scanPromise = rescanFn();
    inFlightRescan = scanPromise;
    try {
      const next = await scanPromise;
      currentAdapters = [...next.adapters];
      currentDescriptors = [...next.descriptors];
      currentSecretValues = [...new Set([...next.secretValues, sessionToken])];
      lastRescanCompletedAt = Date.now();
      writeJson(
        res,
        200,
        { ok: true, providers: currentDescriptors, rescanned: true },
        corsHeaders,
      );
    } catch {
      writeJson(res, 500, { error: "Provider rescan failed." }, corsHeaders);
    } finally {
      if (inFlightRescan === scanPromise) {
        inFlightRescan = null;
      }
    }
  }

  function handleOptionsRequest(
    res: http.ServerResponse,
    pathname: string,
    corsHeaders: Record<string, string>,
  ): void {
    if (isLocalAssetPath(pathname) || Object.keys(corsHeaders).length === 0) {
      res.writeHead(403, { "x-content-type-options": "nosniff" });
      res.end();
      return;
    }
    res.writeHead(204, { ...corsHeaders, "x-content-type-options": "nosniff" });
    res.end();
  }

  function tryHandleLocalAssetRoute(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
  ): boolean {
    if (url.pathname === "/pair") {
      const manual = url.searchParams.get("manual") === "1";
      sendPairPage(req, res, activePort, sessionToken, options.publicBaseUrl, manual);
      return true;
    }
    if (url.pathname === "/ui" || url.pathname === "/ui/") {
      sendLocalUiAsset(res, "text/html; charset=utf-8", renderLocalUiHtml());
      return true;
    }
    if (url.pathname === "/ui/compare.css") {
      sendLocalUiAsset(res, "text/css; charset=utf-8", LOCAL_UI_CSS);
      return true;
    }
    if (url.pathname === "/ui/compare.js") {
      sendLocalUiAsset(res, "application/javascript; charset=utf-8", LOCAL_UI_JS);
      return true;
    }
    if (url.pathname === "/ui/pair.js") {
      sendLocalUiAsset(res, "application/javascript; charset=utf-8", PAIR_UI_JS);
      return true;
    }
    return false;
  }

  function handleHealthRoute(
    res: http.ServerResponse,
    origin: string | undefined,
    corsHeaders: Record<string, string>,
  ): void {
    if (!isAllowedRequestOrigin(origin, allowedOrigins)) {
      writeJson(res, 403, { error: "Origin not allowed." });
      return;
    }
    writeJson(
      res,
      200,
      {
        ok: true,
        contractVersion: AG_UI_COMPARE_CONTRACT_VERSION,
        packageVersion: readComparePackageVersion(),
        capabilities: { rescan: true },
        providers: currentDescriptors,
        replayScenarios: COMPARE_REPLAY_SCENARIOS,
      },
      corsHeaders,
    );
  }

  async function handleThreadActionRoute(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: "/ag-ui/undo" | "/ag-ui/reset",
    corsHeaders: Record<string, string>,
  ): Promise<void> {
    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        writeJson(res, 413, { error: err.message }, corsHeaders);
        return;
      }
      writeJson(res, 400, { error: "Invalid JSON request body." }, corsHeaders);
      return;
    }
    if (!acceptingRequests) {
      writeJson(res, 503, { error: "Bridge server is shutting down." }, corsHeaders);
      return;
    }
    const parsed = ThreadActionSchema.safeParse(body);
    if (!parsed.success) {
      writeJson(res, 400, { error: "Invalid threadId." }, corsHeaders);
      return;
    }
    if (pathname === "/ag-ui/undo") {
      const result = await runner.undoAutoFresh(parsed.data.threadId);
      writeJson(res, 200, result, corsHeaders);
      return;
    }
    runner.resetThread(parsed.data.threadId);
    writeJson(res, 200, { ok: true }, corsHeaders);
  }

  async function handleAgUiPostRoute(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
    origin: string | undefined,
    corsHeaders: Record<string, string>,
  ): Promise<boolean> {
    if (!isAllowedRequestOrigin(origin, allowedOrigins)) {
      writeJson(res, 403, { error: "Origin not allowed." });
      return true;
    }
    const token = extractBearerToken(
      typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
    );
    if (!token || !timingSafeTokenEqual(token, sessionToken)) {
      writeJson(res, 401, { error: "Unauthorized." }, corsHeaders);
      return true;
    }
    if (!acceptingRequests) {
      writeJson(res, 503, { error: "Bridge server is shutting down." }, corsHeaders);
      return true;
    }
    if (pathname === "/ag-ui/run") {
      await trackActiveHandler(() => handleAuthenticatedSse(req, res, undefined, corsHeaders));
      return true;
    }
    if (pathname === "/ag-ui/raw") {
      await trackActiveHandler(() => handleAuthenticatedSse(req, res, "raw", corsHeaders));
      return true;
    }
    if (pathname === "/ag-ui/pacehelm") {
      await trackActiveHandler(() => handleAuthenticatedSse(req, res, "pacehelm", corsHeaders));
      return true;
    }
    if (pathname === "/ag-ui/providers/rescan") {
      await trackActiveHandler(() => handleRescanRoute(res, corsHeaders));
      return true;
    }
    if (pathname === "/ag-ui/undo" || pathname === "/ag-ui/reset") {
      await trackActiveHandler(() => handleThreadActionRoute(req, res, pathname, corsHeaders));
      return true;
    }
    return false;
  }

  async function handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (!isAllowedHostHeader(req.headers.host, activePort)) {
      writeJson(res, 403, { error: "Invalid Host header." });
      return;
    }

    const url = parseRequestUrl(req.url, activePort);
    if (!url) {
      writeJson(res, 400, { error: "Invalid request URL." });
      return;
    }

    const method = (req.method ?? "GET").toUpperCase();
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    const requestPna =
      String(req.headers["access-control-request-private-network"] ?? "").toLowerCase() === "true";
    const corsHeaders = buildCorsHeaders(origin, requestPna, allowedOrigins);

    if (method === "OPTIONS") {
      handleOptionsRequest(res, url.pathname, corsHeaders);
      return;
    }
    if (method === "GET" && tryHandleLocalAssetRoute(req, res, url)) {
      return;
    }
    if (method === "GET" && url.pathname === "/health") {
      handleHealthRoute(res, origin, corsHeaders);
      return;
    }
    if (
      method === "POST" &&
      url.pathname.startsWith("/ag-ui/") &&
      (await handleAgUiPostRoute(req, res, url.pathname, origin, corsHeaders))
    ) {
      return;
    }
    writeJson(res, 404, { error: "Not Found" }, corsHeaders);
  }

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(requestedPort, bindHost, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
  } catch (err) {
    bundleWriter?.abort();
    runner.dispose();
    throw err;
  }

  const address = server.address() as AddressInfo;
  activePort = address.port;
  allowedOrigins = buildAllowedOrigins(activePort, options.extraOrigins);

  let closePromise: Promise<void> | null = null;
  const close = () => {
    if (closePromise) return closePromise;
    acceptingRequests = false;
    closePromise = (async () => {
      const serverClosed = new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      await Promise.allSettled([...activeHandlers, ...activeRuns]);
      server.closeIdleConnections?.();
      await serverClosed;
      try {
        if (bundleWriter) {
          await bundleWriter.finalize();
        }
      } finally {
        runner.dispose();
      }
    })();
    return closePromise;
  };

  return {
    url: `http://${bindHost}:${activePort}`,
    port: activePort,
    sessionToken,
    allowedOrigins,
    get providers() {
      return currentDescriptors;
    },
    close,
  };
}
