import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseAgUiSseChunk, PROVIDER_USAGE_SOURCE_NOTE, type AgUiEvent } from "../../packages/ag-ui/index.ts";
import {
  assertLoopbackBindHost,
  buildAllowedOrigins,
  buildCorsHeaders,
  detectLocalProviders,
  DualCompareRunner,
  extractBearerToken,
  isAllowedHostHeader,
  parseCompareCliArgs,
  runCliSubprocess,
  runCompareCli,
  startCompareBridgeServer,
  timingSafeTokenEqual,
  validateUpstreamAgUiUrl,
  type CompareBridgeServerHandle,
  type CompareProviderAdapter,
} from "../../packages/compare/index.ts";
import { LOCAL_UI_JS } from "../../packages/compare/local-ui.ts";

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

function rawHttpRequest(params: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: params.port,
        method: params.method,
        path: params.path,
        headers: params.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (params.body !== undefined) req.write(params.body);
    req.end();
  });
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
    expect(directPair.headers["access-control-allow-origin"]).toBeUndefined();
    expect(String(directPair.headers["content-security-policy"])).toContain("default-src 'none'");
    expect(directPair.body).toContain("#bridge=");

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
      expect(parsed.events.length).toBe(rawEvents.length);
    } finally {
      runner.dispose();
    }
  });
});
