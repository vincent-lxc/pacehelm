import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import { parseAgUiSseChunk, PROVIDER_USAGE_SOURCE_NOTE, type AgUiEvent } from "../../packages/ag-ui/index.ts";
import {
  assertLoopbackBindHost,
  buildAllowedOrigins,
  buildCorsHeaders,
  createStreamingSecretRedactor,
  detectLocalProviders,
  DualCompareRunner,
  extractBearerToken,
  isAllowedHostHeader,
  parseCompareCliArgs,
  runCliSubprocess,
  runCompareCli,
  startCompareBridgeServer,
  timingSafeTokenEqual,
  trimTrailingSlashes,
  validateUpstreamAgUiUrl,
  type CompareBridgeServerHandle,
  type CompareProviderAdapter,
} from "../../packages/compare/index.ts";
import { LOCAL_UI_JS, PAIR_UI_JS, renderPairPageHtml } from "../../packages/compare/local-ui.ts";
import { rawHttpRequest } from "./http-test-helper.ts";

const activeHandles: CompareBridgeServerHandle[] = [];

afterEach(async () => {
  while (activeHandles.length > 0) {
    const handle = activeHandles.pop();
    if (handle) await handle.close();
  }
});

function createMockProvider(options?: {
  id?: string;
  reply?: (prompt: string) => string;
  failWith?: string;
  delayMs?: number;
}): CompareProviderAdapter {
  const id = options?.id ?? "mock-ai";
  return {
    descriptor: {
      id,
      label: "Mock AI",
      kind: "openai-compatible",
      available: true,
      defaultModel: "mock-model-1",
      models: ["mock-model-1"],
    },
    async runTurn(input) {
      if (options?.delayMs) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, options.delayMs);
          input.signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
      }
      if (options?.failWith) {
        throw new Error(options.failWith);
      }
      const prompt = input.messages.at(-1)?.content ?? "";
      const text = options?.reply ? options.reply(prompt) : `mock reply for: ${prompt}`;
      input.onDelta?.(text);
      return {
        text,
        modelLabel: "mock-model-1",
        durationMs: 12,
        providerUsage: {
          inputTokens: 10,
          outputTokens: 5,
          totalTokens: 15,
          sourceNote: PROVIDER_USAGE_SOURCE_NOTE,
        },
      };
    },
  };
}

describe("packages/compare security primitives", () => {
  it("enforces loopback bind host, constant-time bearer comparison, and Host validation", () => {
    expect(assertLoopbackBindHost("127.0.0.1")).toBe("127.0.0.1");
    expect(() => assertLoopbackBindHost("0.0.0.0")).toThrow();
    expect(() => assertLoopbackBindHost("localhost")).toThrow();

    expect(timingSafeTokenEqual("abc123", "abc123")).toBe(true);
    expect(timingSafeTokenEqual("abc123", "abc124")).toBe(false);
    expect(timingSafeTokenEqual("short", "much-longer-token")).toBe(false);
    expect(timingSafeTokenEqual("", "")).toBe(false);

    expect(extractBearerToken("Bearer my-token-val")).toBe("my-token-val");
    expect(extractBearerToken("bearer   padded-tok ")).toBe("padded-tok");
    expect(extractBearerToken("Basic abc")).toBeNull();
    expect(extractBearerToken(undefined)).toBeNull();

    expect(isAllowedHostHeader("127.0.0.1:4789", 4789)).toBe(true);
    expect(isAllowedHostHeader("localhost:4789", 4789)).toBe(true);
    expect(isAllowedHostHeader("evil.example:4789", 4789)).toBe(false);
    expect(isAllowedHostHeader("127.0.0.1:9999", 4789)).toBe(false);
    expect(isAllowedHostHeader(undefined, 4789)).toBe(false);
  });

  it("enforces strict CORS allowlist and conditional Private Network Access headers", () => {
    const allowed = buildAllowedOrigins(4789, ["http://127.0.0.1:3000"]);
    expect(allowed.has("https://pacehelm.org")).toBe(true);
    expect(allowed.has("http://127.0.0.1:3000")).toBe(true);
    expect(() => buildAllowedOrigins(4789, ["*"])).toThrow();
    expect(() => buildAllowedOrigins(4789, ["https://evil.example"])).toThrow();

    const pnaOk = buildCorsHeaders("https://pacehelm.org", true, allowed);
    expect(pnaOk["access-control-allow-origin"]).toBe("https://pacehelm.org");
    expect(pnaOk["access-control-allow-private-network"]).toBe("true");

    const noPnaFlag = buildCorsHeaders("https://pacehelm.org", false, allowed);
    expect(noPnaFlag["access-control-allow-origin"]).toBe("https://pacehelm.org");
    expect(noPnaFlag["access-control-allow-private-network"]).toBeUndefined();

    const disallowed = buildCorsHeaders("https://evil.example", true, allowed);
    expect(Object.keys(disallowed)).toHaveLength(0);
  });

  it("validates --ag-ui-url scheme and rejects embedded credentials", () => {
    expect(validateUpstreamAgUiUrl("https://agent.example/ag-ui").protocol).toBe("https:");
    expect(validateUpstreamAgUiUrl("http://127.0.0.1:8000/run").protocol).toBe("http:");
    expect(() => validateUpstreamAgUiUrl("file:///etc/passwd")).toThrow();
    expect(() => validateUpstreamAgUiUrl("javascript:alert(1)")).toThrow();
    expect(() => validateUpstreamAgUiUrl("https://user:pass@agent.example/run")).toThrow();
  });

  it("passes Gemini API key via x-goog-api-key header instead of URL query string", async () => {
    let seenUrl = "";
    let seenHeaders: Headers | undefined;
    const detected = detectLocalProviders({
      env: { GEMINI_API_KEY: "AIzaSecretTestKey12345" },
      cliBinaryOverrides: { claude: null, codex: null },
      fetchImpl: async (url, init) => {
        seenUrl = String(url);
        seenHeaders = new Headers(init?.headers);
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: "ok" }] } }],
            usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const gemini = detected.adapters.find((a) => a.descriptor.id === "gemini");
    expect(gemini).toBeDefined();
    expect(JSON.stringify(detected.descriptors)).not.toContain("AIzaSecretTestKey12345");

    const res = await gemini!.runTurn({
      threadId: "t1",
      runId: "r1",
      messages: [{ role: "user", content: "hi" }],
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 5_000,
    });
    expect(seenUrl).not.toContain("AIzaSecretTestKey12345");
    expect(seenUrl).not.toContain("key=");
    expect(seenHeaders?.get("x-goog-api-key")).toBe("AIzaSecretTestKey12345");
    expect(res.text).toBe("ok");
  });
});

describe("packages/compare HTTP bridge server", () => {
  it("blocks DNS rebinding Host headers, unauthorized requests, cross-site /pair, and oversized bodies", async () => {
    const secretKey = "sk-super-secret-provider-key-987654";
    const opaqueSecret = "opaque-bridge-secret-value-xyz";
    const handle = await startCompareBridgeServer({
      port: 0,
      providers: [createMockProvider({ failWith: `boom ${secretKey} ${opaqueSecret}` })],
      secretValues: [secretKey, opaqueSecret],
    });
    activeHandles.push(handle);

    const badHost = await rawHttpRequest({
      port: handle.port,
      method: "GET",
      path: "/health",
      headers: { host: `attacker.example:${handle.port}` },
    });
    expect(badHost.status).toBe(403);

    const goodHealth = await rawHttpRequest({
      port: handle.port,
      method: "GET",
      path: "/health",
      headers: { host: `127.0.0.1:${handle.port}`, origin: "https://pacehelm.org" },
    });
    expect(goodHealth.status).toBe(200);
    expect(goodHealth.headers["access-control-allow-origin"]).toBe("https://pacehelm.org");
    expect(goodHealth.body).not.toContain(handle.sessionToken);
    expect(goodHealth.body).not.toContain(secretKey);

    const pnaPreflight = await rawHttpRequest({
      port: handle.port,
      method: "OPTIONS",
      path: "/ag-ui/pacehelm",
      headers: {
        host: `127.0.0.1:${handle.port}`,
        origin: "https://pacehelm.org",
        "access-control-request-private-network": "true",
      },
    });
    expect(pnaPreflight.status).toBe(204);
    expect(pnaPreflight.headers["access-control-allow-private-network"]).toBe("true");

    const evilPreflight = await rawHttpRequest({
      port: handle.port,
      method: "OPTIONS",
      path: "/ag-ui/pacehelm",
      headers: {
        host: `127.0.0.1:${handle.port}`,
        origin: "https://evil.example",
        "access-control-request-private-network": "true",
      },
    });
    expect(evilPreflight.status).toBe(403);
    expect(evilPreflight.headers["access-control-allow-private-network"]).toBeUndefined();

    const crossSitePair = await rawHttpRequest({
      port: handle.port,
      method: "GET",
      path: "/pair",
      headers: {
        host: `127.0.0.1:${handle.port}`,
        "sec-fetch-site": "cross-site",
      },
    });
    expect(crossSitePair.status).toBe(403);

    const directPair = await rawHttpRequest({
      port: handle.port,
      method: "GET",
      path: "/pair",
      headers: { host: `127.0.0.1:${handle.port}`, "sec-fetch-site": "none" },
    });
    expect(directPair.status).toBe(200);
    expect(directPair.headers["x-frame-options"]).toBe("DENY");
    expect(directPair.headers["referrer-policy"]).toBe("no-referrer");
    expect(directPair.headers["cache-control"]).toBe("no-store");
    expect(directPair.headers["access-control-allow-origin"]).toBeUndefined();
    const pairCsp = String(directPair.headers["content-security-policy"]);
    expect(pairCsp).toContain("default-src 'none'");
    expect(pairCsp).toContain("script-src 'self'");
    expect(pairCsp).not.toContain("'unsafe-inline'");
    expect(pairCsp).not.toContain("'unsafe-eval'");
    expect(directPair.body).toContain('id="pair-public-link"');
    expect(directPair.body).toContain('data-auto-redirect="true"');
    expect(directPair.body).toContain('<script type="module" src="/ui/pair.js"></script>');
    expect(directPair.body).toContain("#bridge=");
    expect(directPair.body).toContain("/ui#token=");

    const manualPair = await rawHttpRequest({
      port: handle.port,
      method: "GET",
      path: "/pair?manual=1",
      headers: { host: `127.0.0.1:${handle.port}`, "sec-fetch-site": "none" },
    });
    expect(manualPair.status).toBe(200);
    expect(manualPair.body).not.toContain('data-auto-redirect="true"');
    expect(manualPair.body).toContain("?manual=1");
    expect(manualPair.body).toContain("#bridge=");
    expect(manualPair.body).toContain("/ui#token=");

    const crossSiteManualPair = await rawHttpRequest({
      port: handle.port,
      method: "GET",
      path: "/pair?manual=1",
      headers: { host: `127.0.0.1:${handle.port}`, "sec-fetch-site": "cross-site" },
    });
    expect(crossSiteManualPair.status).toBe(403);

    const pairJs = await rawHttpRequest({
      port: handle.port,
      method: "GET",
      path: "/ui/pair.js",
      headers: { host: `127.0.0.1:${handle.port}` },
    });
    expect(pairJs.status).toBe(200);
    expect(String(pairJs.headers["content-type"])).toContain("application/javascript");
    expect(pairJs.headers["cache-control"]).toBe("no-store");
    expect(pairJs.headers["x-frame-options"]).toBe("DENY");
    expect(pairJs.headers["access-control-allow-origin"]).toBeUndefined();
    expect(pairJs.body).toContain("window.location.replace");
    expect(pairJs.body).not.toContain(handle.sessionToken);
    expect(pairJs.body).not.toContain("innerHTML");
    expect(pairJs.body).not.toContain("eval(");

    const pairJsOptions = await rawHttpRequest({
      port: handle.port,
      method: "OPTIONS",
      path: "/ui/pair.js",
      headers: {
        host: `127.0.0.1:${handle.port}`,
        origin: "https://pacehelm.org",
      },
    });
    expect(pairJsOptions.status).toBe(403);

    const localUi = await rawHttpRequest({
      port: handle.port,
      method: "GET",
      path: "/ui",
      headers: { host: `127.0.0.1:${handle.port}` },
    });
    expect(localUi.status).toBe(200);
    expect(localUi.headers["x-frame-options"]).toBe("DENY");
    expect(String(localUi.headers["content-security-policy"])).toContain("script-src 'self'");
    expect(LOCAL_UI_JS).toContain("history.replaceState");
    expect(LOCAL_UI_JS).not.toContain("innerHTML");
    expect(LOCAL_UI_JS).not.toContain("eval(");

    const unauth = await rawHttpRequest({
      port: handle.port,
      method: "POST",
      path: "/ag-ui/raw",
      headers: {
        host: `127.0.0.1:${handle.port}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        threadId: "t1",
        runId: "r1",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(unauth.status).toBe(401);

    const tooLarge = await rawHttpRequest({
      port: handle.port,
      method: "POST",
      path: "/ag-ui/raw",
      headers: {
        host: `127.0.0.1:${handle.port}`,
        "content-type": "application/json",
        authorization: `Bearer ${handle.sessionToken}`,
      },
      body: JSON.stringify({ pad: "a".repeat(270 * 1024) }),
    });
    expect(tooLarge.status).toBe(413);

    // Ensure literal secrets and session token are redacted from SSE RUN_ERROR events.
    const errRun = await rawHttpRequest({
      port: handle.port,
      method: "POST",
      path: "/ag-ui/raw",
      headers: {
        host: `127.0.0.1:${handle.port}`,
        "content-type": "application/json",
        authorization: `Bearer ${handle.sessionToken}`,
      },
      body: JSON.stringify({
        threadId: "t-err",
        runId: "r-err",
        messages: [{ role: "user", content: "trigger error" }],
      }),
    });
    expect(errRun.status).toBe(200);
    expect(errRun.body).not.toContain(secretKey);
    expect(errRun.body).not.toContain(opaqueSecret);
    expect(errRun.body).not.toContain(handle.sessionToken);
    expect(errRun.body).toContain("[REDACTED_KEY]");
    expect(errRun.body).toContain("[REDACTED]");
  });

  it("never prints session tokens to stdout/stderr when started via runCompareCli", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const res = await runCompareCli(["compare", "--port", "0"], {
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
      waitForShutdown: false,
    });
    try {
      expect(res.exitCode).toBe(0);
      expect(err).toEqual([]);
      const joined = out.join("\n");
      expect(joined).toContain("/pair");
      expect(joined).toContain("/ui");
      expect(joined).not.toMatch(/token=[A-Za-z0-9_-]{16,}/);
    } finally {
      await res.close?.();
    }

    expect(parseCompareCliArgs(["compare", "--port", "4790"]).port).toBe(4790);
    expect(() => parseCompareCliArgs(["compare", "--allow-origin", "https://evil.example"])).toThrow();
    expect(() => parseCompareCliArgs(["compare", "--ag-ui-url", "file:///etc/passwd"])).toThrow();
  });
});

describe("packages/compare CLI subprocess isolation", () => {
  it("runs with shell: false, minimal env, temp cwd cleanup, and rejects shell metacharacter injection", async () => {
    const markerPath = path.join(os.tmpdir(), `pacehelm-injection-check-${Date.now()}`);
    try {
      const output = await runCliSubprocess({
        binaryPath: process.execPath,
        args: [
          "-e",
          `const fs=require('node:fs'); console.log(JSON.stringify({ cwd: process.cwd(), arg: process.argv[1], hasLeak: Boolean(process.env.UNRELATED_SECRET) }));`,
          `hello; touch ${markerPath} $(id)`,
        ],
        env: { PATH: process.env.PATH, HOME: process.env.HOME },
        timeoutMs: 5_000,
        signal: AbortSignal.timeout(5_000),
      });
      const parsed = JSON.parse(output) as { cwd: string; arg: string; hasLeak: boolean };
      expect(parsed.arg).toBe(`hello; touch ${markerPath} $(id)`);
      expect(parsed.hasLeak).toBe(false);
      expect(fs.existsSync(markerPath)).toBe(false);
      // Temp cwd must have been removed in finally.
      expect(fs.existsSync(parsed.cwd)).toBe(false);
    } finally {
      fs.rmSync(markerPath, { force: true });
    }
  });

  it("terminates subprocess cleanly on timeout", async () => {
    await expect(
      runCliSubprocess({
        binaryPath: process.execPath,
        args: ["-e", "setTimeout(() => console.log('late'), 5000);"],
        env: { PATH: process.env.PATH },
        timeoutMs: 120,
        signal: AbortSignal.timeout(5_000),
      }),
    ).rejects.toThrow(/timed out/i);
  });
});

describe("packages/compare DualCompareRunner", () => {
  it("runs authentic raw vs pacehelm lanes including clarifying, auto_fresh, undo, and provider usage", async () => {
    let callIdx = 0;
    const runner = new DualCompareRunner({
      localDecide: async () => {
        callIdx += 1;
        if (callIdx === 1) {
          return {
            ok: true,
            provider: "mock-local",
            answers: {
              intentClarity: { choice: "ambiguous_needs_plan", pTop: 0.9 },
              topicShift: { p: 0.05 },
              needsIsolatedExec: { p: 0.1 },
              executionKind: { choice: "workspace_build", pTop: 0.9 },
            },
          };
        }
        return {
          ok: true,
          provider: "mock-local",
          answers: {
            intentClarity: { choice: "clear_small", pTop: 0.9 },
            topicShift: { p: 0.92 },
            needsIsolatedExec: { p: 0.05 },
            clarifyAction: { choice: "exit_to_direct", continueP: 0.05, exitP: 0.9 },
          },
        };
      },
    });
    const provider = createMockProvider();

    try {
      const rawEvents: AgUiEvent[] = [];
      await runner.runLane({
        lane: "raw",
        input: {
          threadId: "dual-t1",
          runId: "r1",
          messages: [{ role: "user", content: "build me a full web app with auth and billing" }],
        },
        provider,
        signal: AbortSignal.timeout(5_000),
        onEvent: (ev) => rawEvents.push(ev),
        secrets: [],
      });
      const rawSnap = rawEvents.find((ev) => ev.type === "STATE_SNAPSHOT");
      expect(rawSnap?.type).toBe("STATE_SNAPSHOT");
      if (rawSnap?.type === "STATE_SNAPSHOT") {
        expect(rawSnap.snapshot.provenance).toBe("live");
        expect(rawSnap.snapshot.readOnly).toBe(false);
      }

      const phTurn1: AgUiEvent[] = [];
      await runner.runLane({
        lane: "pacehelm",
        input: {
          threadId: "dual-t1",
          runId: "p1",
          messages: [{ role: "user", content: "build me a full web app with auth and billing" }],
        },
        provider,
        signal: AbortSignal.timeout(5_000),
        onEvent: (ev) => phTurn1.push(ev),
        secrets: [],
      });
      const phSnap1 = phTurn1.find((ev) => ev.type === "STATE_SNAPSHOT");
      expect(phSnap1?.type).toBe("STATE_SNAPSHOT");
      if (phSnap1?.type === "STATE_SNAPSHOT") {
        expect(phSnap1.snapshot.readOnly).toBe(true);
        expect(phSnap1.snapshot.phase).toBe("clarifying");
      }

      const phDelta1 = phTurn1.find((ev) => ev.type === "STATE_DELTA");
      expect(phDelta1?.type).toBe("STATE_DELTA");
      if (phDelta1?.type === "STATE_DELTA") {
        const usageOp = phDelta1.delta.find((d) => d.path === "/providerUsage");
        expect(usageOp?.value).toEqual({
          inputTokens: 10,
          outputTokens: 5,
          totalTokens: 15,
          sourceNote: PROVIDER_USAGE_SOURCE_NOTE,
        });
      }

      // Second unrelated turn triggers auto_fresh and allows undoAutoFresh.
      const phTurn2: AgUiEvent[] = [];
      await runner.runLane({
        lane: "pacehelm",
        input: {
          threadId: "dual-t1",
          runId: "p2",
          messages: [{ role: "user", content: "write release notes for version 0.3" }],
        },
        provider,
        signal: AbortSignal.timeout(5_000),
        onEvent: (ev) => phTurn2.push(ev),
        secrets: [],
      });
      const phSnap2 = phTurn2.find((ev) => ev.type === "STATE_SNAPSHOT");
      expect(phSnap2?.type).toBe("STATE_SNAPSHOT");
      if (phSnap2?.type === "STATE_SNAPSHOT") {
        expect(phSnap2.snapshot.action).toBe("auto_fresh");
        expect(phSnap2.snapshot.freshStarted).toBe(true);
        expect(phSnap2.snapshot.canUndoFresh).toBe(true);
      }

      const undone = await runner.undoAutoFresh("dual-t1");
      expect(undone.ok).toBe(true);
      expect(undone.canUndoFresh).toBe(false);

      // Verify SSE parser consumes encoded live events cleanly.
      const parsed = parseAgUiSseChunk(rawEvents.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""));
      expect(parsed.events).toHaveLength(rawEvents.length);
    } finally {
      runner.dispose();
    }
  });
});

describe("Harbor R1 regression tests (P1/P2/P3)", () => {
  it("P1-1: sends SIGKILL after killGraceMs to terminate SIGTERM-ignoring subprocesses", async () => {
    const pidFile = path.join(os.tmpdir(), `pacehelm-sigkill-${Date.now()}.pid`);
    try {
      await expect(
        runCliSubprocess({
          binaryPath: process.execPath,
          args: [
            "-e",
            `const fs=require('node:fs'); fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);`,
          ],
          env: { PATH: process.env.PATH },
          timeoutMs: 200,
          killGraceMs: 200,
          signal: AbortSignal.timeout(5_000),
        }),
      ).rejects.toThrow(/timed out/i);

      const pid = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      try {
        const pid = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
        process.kill(pid, "SIGKILL");
      } catch {
        // Already exited.
      }
      fs.rmSync(pidFile, { force: true });
    }
  });

  it("P1-2: redacts secrets across raw/pacehelm SSE streams, split chunks, history, and CLI exit-0 stdout", async () => {
    const skSecret = "sk-live-secret-abcdef123456";
    const geminiSecret = "AIzaSySecretKeyForStreamCheck99";
    const opaqueSecret = "opaque-split-secret-token-7890";
    const seenHistory: string[] = [];

    const chunkedProvider: CompareProviderAdapter = {
      descriptor: {
        id: "chunked-secret",
        label: "Chunked Secret Mock",
        kind: "openai-compatible",
        available: true,
        defaultModel: "mock",
        models: ["mock"],
      },
      async runTurn(input) {
        seenHistory.push(JSON.stringify(input.messages));
        const half = Math.floor(opaqueSecret.length / 2);
        const full = `keys: ${skSecret} ${geminiSecret} ${opaqueSecret}`;
        input.onDelta?.(`keys: ${skSecret} ${geminiSecret} ${opaqueSecret.slice(0, half)}`);
        input.onDelta?.(opaqueSecret.slice(half));
        return {
          text: full,
          modelLabel: "mock",
          durationMs: 5,
          providerUsage: null,
        };
      },
    };

    const handle = await startCompareBridgeServer({
      port: 0,
      providers: [chunkedProvider],
      secretValues: [skSecret, geminiSecret, opaqueSecret],
    });
    activeHandles.push(handle);

    const runPost = (endpoint: string, threadId: string, runId: string, text: string) =>
      rawHttpRequest({
        port: handle.port,
        method: "POST",
        path: endpoint,
        headers: {
          host: `127.0.0.1:${handle.port}`,
          "content-type": "application/json",
          authorization: `Bearer ${handle.sessionToken}`,
        },
        body: JSON.stringify({ threadId, runId, messages: [{ role: "user", content: text }] }),
      });

    const rawRes = await runPost("/ag-ui/raw", "sec-t1", "r1", `prompt ${handle.sessionToken}`);
    expect(rawRes.status).toBe(200);
    expect(rawRes.body).not.toContain(skSecret);
    expect(rawRes.body).not.toContain(geminiSecret);
    expect(rawRes.body).not.toContain(opaqueSecret);
    expect(rawRes.body).toContain("[REDACTED]");

    const phRes = await runPost("/ag-ui/pacehelm", "sec-t1", "p1", `prompt ${skSecret}`);
    expect(phRes.status).toBe(200);
    expect(phRes.body).not.toContain(skSecret);
    expect(phRes.body).not.toContain(geminiSecret);
    expect(phRes.body).not.toContain(opaqueSecret);

    // Follow-up turns must receive redacted prior history only.
    await runPost("/ag-ui/raw", "sec-t1", "r2", "follow-up");
    await runPost("/ag-ui/pacehelm", "sec-t1", "p2", "follow-up");
    const lastTwoHistories = seenHistory.slice(-2).join("\n");
    expect(lastTwoHistories).not.toContain(skSecret);
    expect(lastTwoHistories).not.toContain(geminiSecret);
    expect(lastTwoHistories).not.toContain(opaqueSecret);
    expect(lastTwoHistories).not.toContain(handle.sessionToken);

    const cliOut = await runCliSubprocess({
      binaryPath: process.execPath,
      args: ["-e", `console.log("ok ${skSecret} ${opaqueSecret}");`],
      env: { PATH: process.env.PATH },
      timeoutMs: 5_000,
      signal: AbortSignal.timeout(5_000),
      secrets: [skSecret, opaqueSecret],
    });
    expect(cliOut).not.toContain(skSecret);
    expect(cliOut).not.toContain(opaqueSecret);
    expect(cliOut).toContain("[REDACTED]");
  });

  it("P1-3 & P3-1: rejects malformed request URL with 400 without crashing and rejects OPTIONS /pair with 403", async () => {
    const handle = await startCompareBridgeServer({
      port: 0,
      providers: [createMockProvider()],
    });
    activeHandles.push(handle);

    const malformed = await rawHttpRequest({
      port: handle.port,
      method: "GET",
      path: "//127.0.0.1:99999/health",
      headers: { host: `127.0.0.1:${handle.port}` },
    });
    expect(malformed.status).toBe(400);

    const pairOptions = await rawHttpRequest({
      port: handle.port,
      method: "OPTIONS",
      path: "/pair",
      headers: {
        host: `127.0.0.1:${handle.port}`,
        origin: "https://pacehelm.org",
        "access-control-request-private-network": "true",
      },
    });
    expect(pairOptions.status).toBe(403);
    expect(pairOptions.headers["access-control-allow-origin"]).toBeUndefined();

    const alive = await rawHttpRequest({
      port: handle.port,
      method: "GET",
      path: "/health",
      headers: { host: `127.0.0.1:${handle.port}` },
    });
    expect(alive.status).toBe(200);
  });

  it("PAIR_UI_JS auto-redirects only allowed schemes when not in ?manual=1 mode", () => {
    const runPairScript = (opts: {
      search: string;
      autoRedirectAttr: string | null;
      href: string | null;
    }): string[] => {
      const replaced: string[] = [];
      const link = {
        getAttribute(name: string) {
          if (name === "data-auto-redirect") return opts.autoRedirectAttr;
          if (name === "href") return opts.href;
          return null;
        },
      };
      vm.runInNewContext(PAIR_UI_JS, {
        URLSearchParams,
        window: {
          location: {
            search: opts.search,
            replace(target: string) {
              replaced.push(target);
            },
          },
        },
        document: {
          getElementById(id: string) {
            return id === "pair-public-link" ? link : null;
          },
        },
      });
      return replaced;
    };

    const target = "https://pacehelm.org/compare/#bridge=http%3A%2F%2F127.0.0.1%3A4789&token=abc";
    expect(runPairScript({ search: "", autoRedirectAttr: "true", href: target })).toEqual([target]);
    expect(
      runPairScript({
        search: "",
        autoRedirectAttr: "true",
        href: "http://127.0.0.1:4789/ui#token=abc",
      }),
    ).toEqual(["http://127.0.0.1:4789/ui#token=abc"]);
    expect(runPairScript({ search: "?manual=1", autoRedirectAttr: "true", href: target })).toEqual([]);
    expect(runPairScript({ search: "", autoRedirectAttr: null, href: target })).toEqual([]);
    expect(runPairScript({ search: "", autoRedirectAttr: "true", href: "javascript:alert(1)" })).toEqual([]);
    expect(renderPairPageHtml({ port: 4789, sessionToken: "tok", manual: true })).not.toContain(
      'data-auto-redirect="true"',
    );
  });

  it("P2-1..P2-6 & P3-2/P3-4: verifies -- separator, OPENAI_BASE_URL validation, afterTurn on error, pre-abort, SSE EOF flush, linear trim, and error hygiene", async () => {
    // P2-1: CLI adapters include "--" before prompt.
    const tmpBinDir = fs.mkdtempSync(path.join(os.tmpdir(), "pacehelm-bin-args-"));
    const argsLog = path.join(tmpBinDir, "args.json");
    const fakeCli = path.join(tmpBinDir, "fake-cli");
    fs.writeFileSync(
      fakeCli,
      `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)));\nconsole.log('ok');\n`,
      { mode: 0o700 },
    );
    try {
      const cliDetected = detectLocalProviders({
        env: { PATH: process.env.PATH },
        cliBinaryOverrides: { claude: fakeCli, codex: fakeCli },
      });
      for (const id of ["claude-cli", "codex-cli"]) {
        const adapter = cliDetected.adapters.find((a) => a.descriptor.id === id);
        expect(adapter).toBeDefined();
        await adapter!.runTurn({
          threadId: "t1",
          runId: "r1",
          messages: [{ role: "user", content: "--help" }],
          signal: AbortSignal.timeout(5_000),
          timeoutMs: 5_000,
        });
        const captured = JSON.parse(fs.readFileSync(argsLog, "utf8")) as string[];
        const sepIdx = captured.indexOf("--");
        expect(sepIdx).toBeGreaterThan(-1);
        expect(captured[sepIdx + 1]).toContain("--help");
      }
    } finally {
      fs.rmSync(tmpBinDir, { recursive: true, force: true });
    }

    // P2-2: OPENAI_BASE_URL is validated.
    expect(() =>
      detectLocalProviders({
        env: { OPENAI_API_KEY: "sk-test-123456", OPENAI_BASE_URL: "file:///etc/passwd" },
        cliBinaryOverrides: { claude: null, codex: null },
      }),
    ).toThrow();

    // P2-3: executePaceHelmLane settles engine state cleanly via afterTurn on provider failure.
    const failRunner = new DualCompareRunner({
      localDecide: async () => ({
        ok: true,
        provider: "mock-local",
        answers: {
          intentClarity: { choice: "ambiguous_needs_plan", pTop: 0.9 },
          topicShift: { p: 0.05 },
          needsIsolatedExec: { p: 0.1 },
          executionKind: { choice: "workspace_build", pTop: 0.9 },
        },
      }),
    });
    try {
      const failEvents: AgUiEvent[] = [];
      await failRunner.runLane({
        lane: "pacehelm",
        input: {
          threadId: "fail-t1",
          runId: "r1",
          messages: [{ role: "user", content: "build auth and billing" }],
        },
        provider: createMockProvider({ failWith: "upstream failed" }),
        signal: AbortSignal.timeout(5_000),
        onEvent: (ev) => failEvents.push(ev),
        secrets: [],
      });
      expect(failEvents.at(-1)?.type).toBe("RUN_ERROR");
    } finally {
      failRunner.dispose();
    }

    // P2-4: pre-aborted runCliSubprocess rejects immediately without spawning.
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      runCliSubprocess({
        binaryPath: "/nonexistent/binary/path",
        args: [],
        env: {},
        timeoutMs: 5_000,
        signal: aborted.signal,
      }),
    ).rejects.toThrow(/aborted/i);

    // P2-5: AG-UI upstream flushes trailing SSE event without terminating \n\n.
    const upstreamDetected = detectLocalProviders({
      agUiUrl: "https://agent.example/ag-ui",
      cliBinaryOverrides: { claude: null, codex: null },
      fetchImpl: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  `data: ${JSON.stringify({ type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "tail-event" })}`,
                ),
              );
              controller.close();
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
    });
    const upstreamRes = await upstreamDetected.adapters[0].runTurn({
      threadId: "t1",
      runId: "r1",
      messages: [{ role: "user", content: "hi" }],
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 5_000,
    });
    expect(upstreamRes.text).toBe("tail-event");

    // P2-6: trimTrailingSlashes runs linearly even on 30,000 trailing slashes.
    const t0 = performance.now();
    expect(trimTrailingSlashes(`https://example.com${"/".repeat(30_000)}`)).toBe("https://example.com");
    expect(performance.now() - t0).toBeLessThan(200);

    // P3-2: LOCAL_UI_JS blocks prototype-pollution keys on STATE_DELTA.
    expect(LOCAL_UI_JS).toContain("__proto__");
    expect(LOCAL_UI_JS).toContain("FORBIDDEN_KEYS.has(key)");

    // P3-4: invalid upstream URL error does not echo raw credentials/string.
    expect(() => validateUpstreamAgUiUrl("not a url secret-token-value")).toThrow(
      "Invalid upstream URL syntax.",
    );
  });
});

function collectStreamRedaction(
  chunks: readonly string[],
  secrets: readonly string[],
): { emittedBeforeFlush: string[]; fullOutput: string } {
  const emitted: string[] = [];
  const redactor = createStreamingSecretRedactor(secrets, (safe) => emitted.push(safe));
  for (const chunk of chunks) {
    redactor.push(chunk);
  }
  const emittedBeforeFlush = [...emitted];
  redactor.flush();
  return { emittedBeforeFlush, fullOutput: emitted.join("") };
}

function splitIntoFixedChunks(text: string, size: number): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += size) {
    chunks.push(text.slice(i, i + size));
  }
  return chunks;
}

describe("Harbor R2 regression tests (streaming split-chunk redaction P1)", () => {
  it("redacts split sk-, Bearer, AIza, PEM, JSON, and spaced env secrets without losing tails and still streams clean prose", () => {
    const skPrefix = "sk-1111222233334444AAAA";
    const skTail = "EEEEFFFFGGGGHHHHIIIIJJJJ";
    const skFull = `${skPrefix}${skTail}`;
    const bearerHead = "AbCdEfGhIjKl";
    const bearerTail = "3ZrFd3DyB_Er7PVLoXAvh8ZFdwY9tFA";
    const bearerFull = `${bearerHead}${bearerTail}`;
    const geminiHead = "AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz0123";
    const geminiTail = "45678";
    const geminiFull = `${geminiHead}${geminiTail}`;
    const prosePad = "Safe summary sentence for streaming output. ".repeat(10);

    // 1. sk- 48-char key: 2-chunk and 6-char BPE, short and padded, with and without secretValues.
    for (const secrets of [[skFull], []] as const) {
      for (const pad of ["", prosePad]) {
        const twoChunk = collectStreamRedaction(
          [`${pad}Key: ${skPrefix}`, `${skTail}${pad}`],
          secrets,
        );
        expect(twoChunk.fullOutput).not.toContain(skPrefix);
        expect(twoChunk.fullOutput).not.toContain(skTail);
        expect(twoChunk.fullOutput).toContain("[REDACTED_KEY]");

        const bpeChunk = collectStreamRedaction(
          splitIntoFixedChunks(`${pad}Key: ${skFull}${pad}`, 6),
          secrets,
        );
        expect(bpeChunk.fullOutput).not.toContain(skPrefix);
        expect(bpeChunk.fullOutput).not.toContain(skTail);
        expect(bpeChunk.fullOutput).toContain("[REDACTED_KEY]");
      }
    }

    // 2. Bearer 43-char sessionToken split at char 12 (short and padded, with and without secretValues).
    for (const secrets of [[bearerFull], []] as const) {
      for (const pad of ["", prosePad]) {
        const bearerRes = collectStreamRedaction(
          [`${pad}Auth: Bearer ${bearerHead}`, `${bearerTail}${pad}`],
          secrets,
        );
        expect(bearerRes.fullOutput).not.toContain(bearerHead);
        expect(bearerRes.fullOutput).not.toContain(bearerTail);
        expect(bearerRes.fullOutput).toContain("Bearer [REDACTED]");
      }
    }

    // 3. 39-char AIza key split at char 34 (short and padded, with and without secretValues).
    for (const secrets of [[geminiFull], []] as const) {
      for (const pad of ["", prosePad]) {
        const gemRes = collectStreamRedaction(
          [`${pad}Gem: ${geminiHead}`, `${geminiTail}${pad}`],
          secrets,
        );
        expect(gemRes.fullOutput).not.toContain(geminiHead);
        expect(gemRes.fullOutput).not.toContain(geminiTail);
        expect(gemRes.fullOutput).toContain("[REDACTED_KEY]");
      }
    }

    // 4. Multi-line PEM private key (> 300-byte body) split across chunks with prose before/after.
    const pemBody = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7".repeat(8);
    const pemRes = collectStreamRedaction(
      [
        `${prosePad}Intro before key.\n`,
        "-----BEGIN PRIVATE ",
        "KEY-----\n",
        pemBody.slice(0, 180),
        "\n",
        pemBody.slice(180),
        "\n-----END PRIVATE KEY-----\n",
        `${prosePad}Outro.`,
      ],
      [],
    );
    expect(pemRes.emittedBeforeFlush.length).toBeGreaterThan(0);
    expect(pemRes.fullOutput).not.toContain(pemBody.slice(0, 40));
    expect(pemRes.fullOutput).not.toContain(pemBody.slice(-40));
    expect(pemRes.fullOutput).toContain("[REDACTED]");

    // 5. JSON secret with spaces and spaced env assignment split across chunks.
    const jsonRes = collectStreamRedaction(
      [`${prosePad}{"apiKey": `, `"my secret `, `value 123456"}${prosePad}`],
      [],
    );
    expect(jsonRes.fullOutput).not.toContain("my secret");
    expect(jsonRes.fullOutput).not.toContain("123456");
    expect(jsonRes.fullOutput).toContain('"apiKey":"[REDACTED]"');

    const envRes = collectStreamRedaction(
      [`${prosePad}OPENAI_API_KEY = `, `split-secret-`, `val-999${prosePad}`],
      [],
    );
    expect(envRes.fullOutput).not.toContain("split-secret-");
    expect(envRes.fullOutput).not.toContain("val-999");
    expect(envRes.fullOutput).toContain("OPENAI_API_KEY=[REDACTED]");

    // 6. Clean prose (> 600 chars) in 40-char chunks still emits incrementally before flush().
    const cleanText = "Clean streaming output line without any sensitive values. ".repeat(12);
    const cleanRes = collectStreamRedaction(splitIntoFixedChunks(cleanText, 40), []);
    expect(cleanRes.emittedBeforeFlush.length).toBeGreaterThan(0);
    expect(cleanRes.fullOutput).toBe(cleanText);
  });

  it("redacts split regex secrets end-to-end across /ag-ui/raw, /ag-ui/pacehelm, and ag-ui-upstream SSE", async () => {
    const skPrefix = "sk-1111222233334444AAAA";
    const skTail = "EEEEFFFFGGGGHHHHIIIIJJJJ";
    const skFull = `${skPrefix}${skTail}`;
    const geminiHead = "AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz0123";
    const geminiTail = "45678";
    const geminiFull = `${geminiHead}${geminiTail}`;

    let capturedSessionToken = "";
    const splitProvider: CompareProviderAdapter = {
      descriptor: {
        id: "split-regex-mock",
        label: "Split Regex Mock",
        kind: "openai-compatible",
        available: true,
        defaultModel: "mock",
        models: ["mock"],
      },
      async runTurn(input) {
        const tokHead = capturedSessionToken.slice(0, 12);
        const tokTail = capturedSessionToken.slice(12);
        input.onDelta?.(`Key: ${skPrefix}`);
        input.onDelta?.(`${skTail}\n`);
        for (const piece of splitIntoFixedChunks(`BPE: ${skFull}\n`, 6)) {
          input.onDelta?.(piece);
        }
        input.onDelta?.(`Auth: Bearer ${tokHead}`);
        input.onDelta?.(`${tokTail}\n`);
        input.onDelta?.(`Gem: ${geminiHead}`);
        input.onDelta?.(`${geminiTail}\n`);
        return {
          text: `done ${skFull} Bearer ${capturedSessionToken} ${geminiFull}`,
          modelLabel: "mock",
          durationMs: 4,
          providerUsage: null,
        };
      },
    };

    const handle = await startCompareBridgeServer({
      port: 0,
      providers: [splitProvider],
      secretValues: [skFull, geminiFull],
    });
    activeHandles.push(handle);
    capturedSessionToken = handle.sessionToken;
    const sessionTail = handle.sessionToken.slice(12);

    const postLane = (targetPort: number, token: string, endpoint: string, runId: string) =>
      rawHttpRequest({
        port: targetPort,
        method: "POST",
        path: endpoint,
        headers: {
          host: `127.0.0.1:${targetPort}`,
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          threadId: `r2-split-${runId}`,
          runId,
          messages: [{ role: "user", content: "emit split secrets" }],
        }),
      });

    for (const [endpoint, runId] of [
      ["/ag-ui/raw", "raw-1"],
      ["/ag-ui/pacehelm", "ph-1"],
    ] as const) {
      const res = await postLane(handle.port, handle.sessionToken, endpoint, runId);
      expect(res.status).toBe(200);
      expect(res.body).not.toContain(skPrefix);
      expect(res.body).not.toContain(skTail);
      expect(res.body).not.toContain(sessionTail);
      expect(res.body).not.toContain(geminiTail);
      expect(res.body).toContain("[REDACTED_KEY]");
      expect(res.body).toContain("Bearer [REDACTED]");
    }

    const upstreamDetected = detectLocalProviders({
      agUiUrl: "https://agent.example/ag-ui",
      cliBinaryOverrides: { claude: null, codex: null },
      fetchImpl: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              const enc = new TextEncoder();
              controller.enqueue(
                enc.encode(
                  `data: ${JSON.stringify({ type: "TEXT_MESSAGE_CONTENT", messageId: "u1", delta: `Key: ${skPrefix}` })}\n\n`,
                ),
              );
              controller.enqueue(
                enc.encode(
                  `data: ${JSON.stringify({ type: "TEXT_MESSAGE_CONTENT", messageId: "u1", delta: skTail })}\n\n`,
                ),
              );
              controller.enqueue(
                enc.encode(
                  `data: ${JSON.stringify({ type: "RUN_FINISHED", threadId: "t1", runId: "up-1" })}\n\n`,
                ),
              );
              controller.close();
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
    });
    const upstreamHandle = await startCompareBridgeServer({
      port: 0,
      providers: upstreamDetected.adapters,
      secretValues: [skFull],
    });
    activeHandles.push(upstreamHandle);

    const upRes = await postLane(upstreamHandle.port, upstreamHandle.sessionToken, "/ag-ui/raw", "up-1");
    expect(upRes.status).toBe(200);
    expect(upRes.body).not.toContain(skPrefix);
    expect(upRes.body).not.toContain(skTail);
    expect(upRes.body).toContain("[REDACTED_KEY]");
  });
});
