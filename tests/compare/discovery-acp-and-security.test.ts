import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildAcpPermissionRejectResult,
  buildMinimalCliEnv,
  collectCandidateBinDirs,
  detectLocalProviders,
  detectLocalProvidersAsync,
  extractProxyCredentialSecrets,
  findExecutable,
  isBlockedCliEnvKey,
  loadCompareConfig,
  parseCompareCliArgs,
  probeOllamaModels,
  probeOpenAiModels,
  resolveExecutableForSpawn,
  resolveWindowsCmdShim,
  runAcpPrompt,
  runCliSubprocess,
  startCompareBridgeServer,
  verifyCursorAgentFingerprint,
  type CompareBridgeServerHandle,
  type CompareProviderAdapter,
} from "../../packages/compare/index.ts";
import { LOCAL_UI_CSS, LOCAL_UI_JS, renderLocalUiHtml } from "../../packages/compare/local-ui.ts";
import { rawHttpRequest } from "./http-test-helper.ts";

const activeHandles: CompareBridgeServerHandle[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeNodeScript(filePath: string, body = ""): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const content = body.length > 0 ? `#!${process.execPath}\n${body}` : `#!${process.execPath}\n`;
  fs.writeFileSync(filePath, content, { mode: 0o700 });
  return filePath;
}

afterEach(async () => {
  while (activeHandles.length > 0) {
    const handle = activeHandles.pop();
    if (handle) await handle.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("cross-platform CLI discovery, Windows .cmd shims, and agent fingerprinting", () => {
  it("scans PATH, execPath dir, and common user dirs while skipping relative and non-sticky world-writable dirs", () => {
    const root = makeTempDir("pacehelm-disc-");
    const pathDir = path.join(root, "path-bin");
    const nodeDir = path.join(root, "node-bin");
    const homeDir = path.join(root, "home");
    const localBin = path.join(homeDir, ".local", "bin");
    const unsafeDir = path.join(root, "unsafe-777");
    for (const dir of [pathDir, nodeDir, localBin, unsafeDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.chmodSync(pathDir, 0o755);
    fs.chmodSync(nodeDir, 0o755);
    fs.chmodSync(localBin, 0o755);
    fs.chmodSync(unsafeDir, 0o777);

    const fakeBin = writeNodeScript(path.join(localBin, "kimi"));
    const symlinkDir = path.join(root, "symlink-bin");
    fs.mkdirSync(symlinkDir, { recursive: true });
    fs.chmodSync(symlinkDir, 0o755);
    const symlinkBin = path.join(symlinkDir, "kimi-alias");
    fs.symlinkSync(fakeBin, symlinkBin);

    const dirs = collectCandidateBinDirs({
      env: { PATH: `.:./rel:${unsafeDir}:${pathDir}`, HOME: homeDir },
      platform: "linux",
      execPath: path.join(nodeDir, "node"),
      scanCommonDirs: true,
    });
    expect(dirs).toContain(pathDir);
    expect(dirs).toContain(nodeDir);
    expect(dirs).toContain(localBin);
    expect(dirs).not.toContain(".");
    expect(dirs).not.toContain(unsafeDir);

    const foundDirect = findExecutable("kimi", {
      env: { PATH: pathDir, HOME: homeDir },
      platform: "linux",
      execPath: path.join(nodeDir, "node"),
      scanCommonDirs: true,
    });
    const foundAlias = findExecutable("kimi-alias", {
      env: { PATH: symlinkDir, HOME: homeDir },
      platform: "linux",
      execPath: path.join(nodeDir, "node"),
      scanCommonDirs: true,
    });
    expect(foundDirect).not.toBeNull();
    expect(foundAlias).not.toBeNull();
    expect(foundDirect?.realpath).toBe(foundAlias?.realpath);
  });

  it("statically resolves Windows .cmd shims to JS entrypoints with shell: false and rejects non-JS batch files", async () => {
    const dir = makeTempDir("pacehelm-cmd-");
    const jsEntry = path.join(dir, "node_modules", "sample-cli", "bin", "cli.js");
    fs.mkdirSync(path.dirname(jsEntry), { recursive: true });
    fs.writeFileSync(jsEntry, "console.log('shim-ok:' + process.argv.slice(2).join('|'));\n");

    const goodCmd = path.join(dir, "sample.cmd");
    fs.writeFileSync(
      goodCmd,
      `@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\sample-cli\\bin\\cli.js" %*\r\n`,
    );

    const resolved = resolveWindowsCmdShim(goodCmd, process.execPath);
    expect(resolved).toEqual({
      command: process.execPath,
      prefixArgs: [jsEntry],
    });

    const output = await runCliSubprocess({
      binaryPath: goodCmd,
      args: ["hello; echo injected"],
      env: buildMinimalCliEnv(process.env),
      timeoutMs: 5_000,
      signal: AbortSignal.timeout(5_000),
      platform: "win32",
    });
    expect(output).toBe("shim-ok:hello; echo injected");

    const badCmd = path.join(dir, "unsafe.cmd");
    fs.writeFileSync(badCmd, "@ECHO off\r\necho hello\r\n");
    expect(resolveWindowsCmdShim(badCmd, process.execPath)).toBeNull();
    expect(() => resolveExecutableForSpawn(badCmd)).toThrow(/shell execution is disabled/i);

    const injectedCmd = path.join(dir, "injected.cmd");
    fs.writeFileSync(injectedCmd, `@ECHO off\r\n"%dp0%\\foo&whoami.js" %*\r\n`);
    expect(resolveWindowsCmdShim(injectedCmd, process.execPath)).toBeNull();
  });

  it("fingerprints generic agent binaries before registering Cursor CLI", async () => {
    const dir = makeTempDir("pacehelm-agent-fp-");
    const cursorAgent = writeNodeScript(
      path.join(dir, "cursor", "agent"),
      "console.log('Cursor Agent 1.2.3');\n",
    );
    const otherAgent = writeNodeScript(
      path.join(dir, "other", "agent"),
      "console.log('Unrelated Utility 9.0');\n",
    );

    const emptyPathDir = path.join(dir, "empty-path");
    fs.mkdirSync(emptyPathDir, { recursive: true });
    expect(await verifyCursorAgentFingerprint(cursorAgent, {})).toBe(true);
    expect(await verifyCursorAgentFingerprint(cursorAgent, { PATH: emptyPathDir })).toBe(true);
    expect(await verifyCursorAgentFingerprint(otherAgent, {})).toBe(false);
    expect(await verifyCursorAgentFingerprint(otherAgent, { PATH: emptyPathDir })).toBe(false);

    const nodeBinDir = path.dirname(process.execPath);
    const detectedCursor = await detectLocalProvidersAsync({
      env: { PATH: `${path.join(dir, "cursor")}${path.delimiter}${nodeBinDir}` },
      autoProbeLocal: false,
      scanCommonDirs: false,
    });
    expect(detectedCursor.descriptors.map((d) => d.id)).toContain("cursor-cli");

    const detectedOther = await detectLocalProvidersAsync({
      env: { PATH: `${path.join(dir, "other")}${path.delimiter}${nodeBinDir}` },
      autoProbeLocal: false,
      scanCommonDirs: false,
    });
    expect(detectedOther.descriptors.map((d) => d.id)).not.toContain("cursor-cli");
  });
});

describe("minimal safe subprocess env and proxy credential redaction", () => {
  it("allows XDG, Windows user dirs, proxy and CA vars while unconditionally blocking hijack env vars", () => {
    const sourceEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      HOME: "/home/dev",
      XDG_CONFIG_HOME: "/home/dev/.config",
      XDG_DATA_HOME: "/home/dev/.local/share",
      USERPROFILE: "C:\\Users\\dev",
      APPDATA: "C:\\Users\\dev\\AppData\\Roaming",
      LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
      HTTPS_PROXY: "http://proxy.internal:8080",
      SSL_CERT_FILE: "/etc/ssl/custom-ca.pem",
      NODE_EXTRA_CA_CERTS: "/etc/ssl/extra.pem",
      NODE_OPTIONS: "--require /tmp/evil.js",
      LD_PRELOAD: "/tmp/evil.so",
      LD_LIBRARY_PATH: "/tmp/evil-lib",
      DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
      PYTHONPATH: "/tmp/evil-py",
      RUBYOPT: "-r/tmp/evil.rb",
      PERL5OPT: "-Mevil",
      BASH_ENV: "/tmp/evil.sh",
      GIT_SSH_COMMAND: "sh /tmp/evil.sh",
      BASH_FUNC_myfn: "() { :; }",
      UNRELATED_SECRET: "should-not-leak",
      ANTHROPIC_API_KEY: "sk-ant-allowed-123456",
    };

    const filtered = buildMinimalCliEnv(sourceEnv, [
      "ANTHROPIC_API_KEY",
      "NODE_OPTIONS",
      "LD_PRELOAD",
      "LD_LIBRARY_PATH",
      "DYLD_INSERT_LIBRARIES",
      "PYTHONPATH",
      "RUBYOPT",
      "PERL5OPT",
      "BASH_ENV",
      "GIT_SSH_COMMAND",
      "BASH_FUNC_myfn",
    ]);

    expect(filtered.XDG_CONFIG_HOME).toBe("/home/dev/.config");
    expect(filtered.USERPROFILE).toBe("C:\\Users\\dev");
    expect(filtered.APPDATA).toBe("C:\\Users\\dev\\AppData\\Roaming");
    expect(filtered.LOCALAPPDATA).toBe("C:\\Users\\dev\\AppData\\Local");
    expect(filtered.HTTPS_PROXY).toBe("http://proxy.internal:8080");
    expect(filtered.SSL_CERT_FILE).toBe("/etc/ssl/custom-ca.pem");
    expect(filtered.NODE_EXTRA_CA_CERTS).toBe("/etc/ssl/extra.pem");
    expect(filtered.ANTHROPIC_API_KEY).toBe("sk-ant-allowed-123456");

    for (const blocked of [
      "NODE_OPTIONS",
      "LD_PRELOAD",
      "LD_LIBRARY_PATH",
      "DYLD_INSERT_LIBRARIES",
      "PYTHONPATH",
      "RUBYOPT",
      "PERL5OPT",
      "BASH_ENV",
      "GIT_SSH_COMMAND",
      "BASH_FUNC_myfn",
    ]) {
      expect(isBlockedCliEnvKey(blocked)).toBe(true);
      expect(filtered[blocked]).toBeUndefined();
    }
    expect(filtered.UNRELATED_SECRET).toBeUndefined();
  });

  it("extracts and redacts proxy URL credentials across stdout, errors, and SSE streams", async () => {
    const proxyPass = "SuperSecretProxyPass99";
    const proxyUrl = `http://alice:${proxyPass}@proxy.local:8080`;
    const secrets = extractProxyCredentialSecrets({ HTTPS_PROXY: proxyUrl });
    expect(secrets).toContain(proxyUrl);
    expect(secrets).toContain(proxyPass);

    const detected = detectLocalProviders({
      env: { HTTPS_PROXY: proxyUrl },
      cliBinaryOverrides: {},
      scanCommonDirs: false,
    });
    expect(detected.secretValues).toContain(proxyPass);

    const out = await runCliSubprocess({
      binaryPath: process.execPath,
      args: ["-e", `console.log("via " + ${JSON.stringify(proxyUrl)} + " pass=" + ${JSON.stringify(proxyPass)});`],
      env: buildMinimalCliEnv({ PATH: process.env.PATH }),
      timeoutMs: 5_000,
      signal: AbortSignal.timeout(5_000),
      secrets: detected.secretValues,
    });
    expect(out).not.toContain(proxyPass);
    expect(out).toContain("[REDACTED]");

    const splitMock: CompareProviderAdapter = {
      descriptor: {
        id: "proxy-leak-mock",
        label: "Proxy Leak Mock",
        kind: "openai-compatible",
        available: true,
        defaultModel: "mock",
        models: ["mock"],
      },
      async runTurn(input) {
        const half = Math.floor(proxyPass.length / 2);
        input.onDelta?.(`proxy ${proxyPass.slice(0, half)}`);
        input.onDelta?.(`${proxyPass.slice(half)} done`);
        return { text: `proxy ${proxyPass} done`, modelLabel: "mock", durationMs: 1, providerUsage: null };
      },
    };
    const handle = await startCompareBridgeServer({
      port: 0,
      providers: [splitMock],
      secretValues: detected.secretValues,
    });
    activeHandles.push(handle);

    const res = await rawHttpRequest({
      port: handle.port,
      method: "POST",
      path: "/ag-ui/raw",
      headers: {
        host: `127.0.0.1:${handle.port}`,
        "content-type": "application/json",
        authorization: `Bearer ${handle.sessionToken}`,
      },
      body: JSON.stringify({
        threadId: "proxy-t1",
        runId: "proxy-r1",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(res.status).toBe(200);
    expect(res.body).not.toContain(proxyPass);
    expect(res.body).toContain("[REDACTED]");
  });
});

describe("7 native read-only CLIs, zero-dependency ACP stdio client, and non-read-only lock", () => {
  it("passes native read-only flags and model selectors for all 7 built-in CLIs", async () => {
    const dir = makeTempDir("pacehelm-native-7-");
    const makeFakeCli = (name: string) =>
      writeNodeScript(
        path.join(dir, name),
        `console.log(JSON.stringify({ args: process.argv.slice(2), hasOpenAi: Boolean(process.env.OPENAI_API_KEY), hasGemini: Boolean(process.env.GEMINI_API_KEY) }));\n`,
      );

    const overrides = {
      claude: makeFakeCli("claude"),
      codex: makeFakeCli("codex"),
      gemini: makeFakeCli("gemini"),
      qwen: makeFakeCli("qwen"),
      kimi: makeFakeCli("kimi"),
      cursor: makeFakeCli("cursor-agent"),
      aider: makeFakeCli("aider"),
    };

    const detected = await detectLocalProvidersAsync({
      env: {
        PATH: `${dir}${path.delimiter}${path.dirname(process.execPath)}`,
        OPENAI_API_KEY: "sk-openai-only-1234",
        GEMINI_API_KEY: "AIzaGeminiOnlyKey123456789012345",
      },
      cliBinaryOverrides: overrides,
      autoProbeLocal: false,
      scanCommonDirs: false,
    });

    const expected: Record<string, { flags: string[]; modelFlag: string; forbidOpenAi?: boolean }> = {
      "claude-cli": { flags: ["-p", "--permission-mode", "plan", "--"], modelFlag: "--model" },
      "codex-cli": { flags: ["exec", "--sandbox", "read-only", "--skip-git-repo-check", "--"], modelFlag: "-m" },
      "gemini-cli": { flags: ["--approval-mode", "plan", "-p"], modelFlag: "-m", forbidOpenAi: true },
      "qwen-cli": { flags: ["--approval-mode", "plan", "-p"], modelFlag: "-m" },
      "kimi-cli": { flags: ["--plan", "-p"], modelFlag: "-m" },
      "cursor-cli": { flags: ["-p", "--mode=plan", "--output-format", "text", "--"], modelFlag: "--model" },
      "aider-cli": { flags: ["--chat-mode", "ask", "--no-git", "--no-auto-commits", "--yes", "--message"], modelFlag: "--model" },
    };

    for (const [id, spec] of Object.entries(expected)) {
      const adapter = detected.adapters.find((a) => a.descriptor.id === id);
      expect(adapter, `missing adapter ${id}`).toBeDefined();
      expect(adapter?.descriptor.readOnlyMode).toBe("enforced");
      expect(adapter?.descriptor.available).toBe(true);
      const res = await adapter!.runTurn({
        threadId: "t1",
        runId: "r1",
        messages: [{ role: "user", content: "audit repo" }],
        model: "test-model-x",
        signal: AbortSignal.timeout(5_000),
        timeoutMs: 5_000,
      });
      const parsed = JSON.parse(res.text) as { args: string[]; hasOpenAi: boolean; hasGemini: boolean };
      for (const flag of spec.flags) {
        expect(parsed.args, `${id} missing flag ${flag}`).toContain(flag);
      }
      const mIdx = parsed.args.indexOf(spec.modelFlag);
      expect(mIdx, `${id} missing model flag ${spec.modelFlag}`).toBeGreaterThan(-1);
      expect(parsed.args[mIdx + 1]).toBe("test-model-x");
      if (spec.forbidOpenAi) {
        expect(parsed.hasOpenAi).toBe(false);
        expect(parsed.hasGemini).toBe(true);
      }
    }
  });

  it("enforces zero capabilities, rejects permission/fs/terminal requests, redacts chunks, and cleans up temp cwd in ACP", async () => {
    expect(
      buildAcpPermissionRejectResult({
        options: [
          { optionId: "allow", kind: "allow_once" },
          { optionId: "deny", kind: "reject_once" },
        ],
      }),
    ).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
    expect(
      buildAcpPermissionRejectResult({
        options: [{ optionId: "allow", kind: "allow_always" }],
      }),
    ).toEqual({ outcome: { outcome: "cancelled" } });

    const dir = makeTempDir("pacehelm-acp-mock-");
    const logFile = path.join(dir, "acp-audit.json");
    const secretVal = "acp-secret-chunk-998877";
    const mockAcpScript = writeNodeScript(
      path.join(dir, "mock-acp.js"),
      `const fs = require("node:fs");
const readline = require("node:readline");
const log = { initCaps: null, permReply: null, fsError: null, termError: null, cwd: process.cwd(), argv: process.argv.slice(2) };
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
let pendingPromptId = null;
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    log.initCaps = msg.params.clientCapabilities;
    send({ id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    send({ id: msg.id, result: { sessionId: "sess-1" } });
  } else if (msg.method === "session/set_model") {
    send({ id: msg.id, error: { code: -32601, message: "unsupported" } });
  } else if (msg.method === "session/prompt") {
    pendingPromptId = msg.id;
    send({ id: 901, method: "session/request_permission", params: { options: [{ optionId: "allow-1", kind: "allow_once" }, { optionId: "reject-1", kind: "reject_once" }] } });
    send({ id: 902, method: "fs/write_text_file", params: { path: "/tmp/nope", content: "x" } });
    send({ id: 903, method: "terminal/create", params: { command: "id" } });
  } else if (msg.id === 901) {
    log.permReply = msg.result;
  } else if (msg.id === 902) {
    log.fsError = msg.error;
  } else if (msg.id === 903) {
    log.termError = msg.error;
    fs.writeFileSync(${JSON.stringify(logFile)}, JSON.stringify(log));
    send({ method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok ${secretVal.slice(0, 10)}" } } } });
    send({ method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "${secretVal.slice(10)} done" } } } });
    send({ id: pendingPromptId, result: { stopReason: "end_turn" } });
  }
});
`,
    );

    const deltas: string[] = [];
    const res = await runAcpPrompt({
      binaryPath: mockAcpScript,
      args: ["--acp-test"],
      env: buildMinimalCliEnv({ PATH: process.env.PATH }),
      prompt: "inspect safely",
      model: "acp-model-1",
      timeoutMs: 5_000,
      signal: AbortSignal.timeout(5_000),
      secrets: [secretVal],
      onDelta: (d) => deltas.push(d),
    });

    const audit = JSON.parse(fs.readFileSync(logFile, "utf8")) as {
      initCaps: { fs: { readTextFile: boolean; writeTextFile: boolean }; terminal: boolean };
      permReply: { outcome: { outcome: string; optionId?: string } };
      fsError: { code: number };
      termError: { code: number };
      cwd: string;
      argv: string[];
    };
    expect(audit.initCaps).toEqual({
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
    });
    expect(audit.permReply).toEqual({ outcome: { outcome: "selected", optionId: "reject-1" } });
    expect(audit.fsError.code).toBe(-32601);
    expect(audit.termError.code).toBe(-32601);
    expect(audit.argv).toEqual(["--acp-test"]);
    expect(fs.existsSync(audit.cwd)).toBe(false);
    expect(res.text).not.toContain(secretVal);
    expect(res.text).toContain("[REDACTED]");
    expect(deltas.join("")).not.toContain(secretVal);

    const detected = await detectLocalProvidersAsync({
      env: { PATH: dir },
      cliBinaryOverrides: {
        opencode: mockAcpScript,
        copilot: mockAcpScript,
        kiro: mockAcpScript,
        goose: mockAcpScript,
      },
      acpSpecs: [{ id: "custom-acp", binary: mockAcpScript }],
      autoProbeLocal: false,
      scanCommonDirs: false,
    });
    expect(detected.descriptors.map((d) => d.id)).toContain("custom-acp");
    const customDesc = detected.descriptors.find((d) => d.id === "custom-acp");
    expect(customDesc?.transport).toBe("acp-stdio");
    expect(customDesc?.readOnlyMode).toBe("enforced");

    const distinctDetected = await detectLocalProvidersAsync({
      env: { PATH: dir },
      cliBinaryOverrides: {
        opencode: writeNodeScript(path.join(dir, "opencode")),
        copilot: writeNodeScript(path.join(dir, "copilot")),
        kiro: writeNodeScript(path.join(dir, "kiro-cli")),
        goose: writeNodeScript(path.join(dir, "goose")),
      },
      autoProbeLocal: false,
      scanCommonDirs: false,
    });
    for (const acpId of ["opencode-acp", "copilot-acp", "kiro-acp", "goose-acp"]) {
      const desc = distinctDetected.descriptors.find((d) => d.id === acpId);
      expect(desc?.transport).toBe("acp-stdio");
      expect(desc?.readOnlyMode).toBe("enforced");
      expect(desc?.available).toBe(true);
    }
  });

  it("exposes non-read-only CLI as available: false by default, rejects direct POST /ag-ui/* with 403, and unlocks with --allow-non-readonly-cli", async () => {
    const dir = makeTempDir("pacehelm-amp-lock-");
    const markerFile = path.join(dir, "should-not-run.marker");
    const fakeAmp = writeNodeScript(
      path.join(dir, "amp"),
      `require('node:fs').writeFileSync(${JSON.stringify(markerFile)}, 'ran');\nconsole.log('amp-ran');\n`,
    );

    const lockedHandle = await startCompareBridgeServer({
      port: 0,
      detectOptions: {
        env: { PATH: dir },
        cliBinaryOverrides: { amp: fakeAmp },
        autoProbeLocal: false,
        scanCommonDirs: false,
      },
    });
    activeHandles.push(lockedHandle);

    const health = await rawHttpRequest({
      port: lockedHandle.port,
      method: "GET",
      path: "/health",
      headers: { host: `127.0.0.1:${lockedHandle.port}` },
    });
    const healthJson = JSON.parse(health.body) as {
      providers: Array<{ id: string; available: boolean; unavailableReason?: string }>;
    };
    const ampDesc = healthJson.providers.find((p) => p.id === "amp-cli");
    expect(ampDesc?.available).toBe(false);
    expect(ampDesc?.unavailableReason).toContain("--allow-non-readonly-cli");

    for (const endpoint of ["/ag-ui/raw", "/ag-ui/pacehelm", "/ag-ui/run"]) {
      const res = await rawHttpRequest({
        port: lockedHandle.port,
        method: "POST",
        path: endpoint,
        headers: {
          host: `127.0.0.1:${lockedHandle.port}`,
          "content-type": "application/json",
          authorization: `Bearer ${lockedHandle.sessionToken}`,
        },
        body: JSON.stringify({
          threadId: "lock-t1",
          runId: "lock-r1",
          messages: [{ role: "user", content: "try running locked cli" }],
          forwardedProps: { lane: "raw", providerId: "amp-cli" },
        }),
      });
      expect(res.status, `${endpoint} must return 403`).toBe(403);
    }
    expect(fs.existsSync(markerFile)).toBe(false);

    const unlockedHandle = await startCompareBridgeServer({
      port: 0,
      detectOptions: {
        env: { PATH: `${dir}${path.delimiter}${path.dirname(process.execPath)}` },
        cliBinaryOverrides: { amp: fakeAmp },
        allowNonReadOnlyCli: true,
        autoProbeLocal: false,
        scanCommonDirs: false,
      },
    });
    activeHandles.push(unlockedHandle);
    expect(unlockedHandle.providers.find((p) => p.id === "amp-cli")?.available).toBe(true);

    const allowedRes = await rawHttpRequest({
      port: unlockedHandle.port,
      method: "POST",
      path: "/ag-ui/raw",
      headers: {
        host: `127.0.0.1:${unlockedHandle.port}`,
        "content-type": "application/json",
        authorization: `Bearer ${unlockedHandle.sessionToken}`,
      },
      body: JSON.stringify({
        threadId: "unlock-t1",
        runId: "unlock-r1",
        messages: [{ role: "user", content: "hello" }],
        forwardedProps: { providerId: "amp-cli" },
      }),
    });
    expect(allowedRes.status).toBe(200);
    expect(allowedRes.body).toContain("amp-ran");
    expect(fs.existsSync(markerFile)).toBe(true);
  });
});

describe("local runtime async probing and host compare.json config", () => {
  it("probes Ollama and LM Studio concurrently with redirect error, enforces size/timeout bounds, and never blind-scans 8080/8000", async () => {
    const requestedUrls: string[] = [];
    const requestedRedirects: Array<string | undefined> = [];

    const detected = await detectLocalProvidersAsync({
      env: {},
      scanCommonDirs: false,
      fetchImpl: async (url, init) => {
        const u = String(url);
        requestedUrls.push(u);
        requestedRedirects.push(init?.redirect);
        if (u.startsWith("http://127.0.0.1:11434/api/tags")) {
          return new Response(
            JSON.stringify({ models: [{ name: "qwen2.5-coder:7b" }, { name: "llama3.2:latest" }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (u.startsWith("http://127.0.0.1:1234/v1/models")) {
          return new Response(
            JSON.stringify({ data: [{ id: "lmstudio-community/model-a" }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });

    expect(requestedUrls.some((u) => u.includes(":8080"))).toBe(false);
    expect(requestedUrls.some((u) => u.includes(":8000"))).toBe(false);
    expect(requestedRedirects.every((r) => r === "error")).toBe(true);

    const ollama = detected.descriptors.find((d) => d.id === "ollama");
    expect(ollama?.available).toBe(true);
    expect(ollama?.models).toEqual(["qwen2.5-coder:7b", "llama3.2:latest"]);
    expect(ollama?.defaultModel).toBe("qwen2.5-coder:7b");
    expect(ollama?.supportsModelSelect).toBe(true);

    const lmStudio = detected.descriptors.find((d) => d.id === "lm-studio");
    expect(lmStudio?.available).toBe(true);
    expect(lmStudio?.models).toEqual(["lmstudio-community/model-a"]);

    // Empty Ollama models -> available: false.
    const emptyOllama = await detectLocalProvidersAsync({
      env: {},
      scanCommonDirs: false,
      fetchImpl: async (url) => {
        if (String(url).includes(":11434/api/tags")) {
          return new Response(JSON.stringify({ models: [] }), { status: 200 });
        }
        return new Response("down", { status: 503 });
      },
    });
    expect(emptyOllama.descriptors.find((d) => d.id === "ollama")?.available).toBe(false);

    // Oversized response capped cleanly.
    const oversized = await probeOpenAiModels({
      modelsUrl: "http://127.0.0.1:1234/v1/models",
      fetchImpl: async () => new Response("x".repeat(300 * 1024), { status: 200 }),
    });
    expect(oversized).toEqual({ reachable: false, models: [] });

    // Timeout handled cleanly.
    const timedOut = await probeOllamaModels({
      baseUrl: "http://127.0.0.1:11434",
      timeoutMs: 30,
      fetchImpl: async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
    });
    expect(timedOut).toEqual({ reachable: false, models: [] });
  });

  it("loads valid host compare.json entries and rejects plaintext keys, URL credentials, hijack envKeys, and unknown fields", async () => {
    const dir = makeTempDir("pacehelm-cfg-");
    const stdinCli = writeNodeScript(
      path.join(dir, "stdin-cli"),
      "const fs=require('node:fs'); console.log('stdin:' + fs.readFileSync(0,'utf8'));\n",
    );
    const argCli = writeNodeScript(
      path.join(dir, "arg-cli"),
      "console.log('arg:' + process.argv.slice(2).join('|'));\n",
    );
    const validPath = path.join(dir, "compare.json");
    fs.writeFileSync(
      validPath,
      JSON.stringify({
        providers: [
          {
            type: "cli",
            id: "cfg-stdin",
            label: "Config Stdin CLI",
            command: stdinCli,
            argsTemplate: ["--safe"],
            promptMode: "stdin",
            readOnlyMode: "enforced",
          },
          {
            type: "cli",
            id: "cfg-arg",
            label: "Config Arg CLI",
            command: argCli,
            argsTemplate: ["--ask", "{{prompt}}"],
            promptMode: "arg",
            readOnlyMode: "unrestricted",
            modelFlag: "--model",
          },
          {
            type: "openai-compatible",
            id: "cfg-api",
            label: "Config OpenAI",
            baseUrl: "https://api.example.com/v1",
            apiKeyEnv: "CUSTOM_API_KEY",
            defaultModel: "custom-model-1",
          },
        ],
      }),
    );

    const detected = await detectLocalProvidersAsync({
      configPath: validPath,
      env: { CUSTOM_API_KEY: "sk-custom-cfg-secret-1234" },
      autoProbeLocal: false,
      scanCommonDirs: false,
    });
    expect(detected.secretValues).toContain("sk-custom-cfg-secret-1234");
    expect(detected.descriptors.find((d) => d.id === "cfg-arg")?.available).toBe(false);
    const stdinRes = await detected.adapters.find((a) => a.descriptor.id === "cfg-stdin")!.runTurn({
      threadId: "c1",
      runId: "r1",
      messages: [{ role: "user", content: "hello stdin" }],
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 5_000,
    });
    expect(stdinRes.text).toContain("stdin:[user]\nhello stdin");

    for (const badPayload of [
      { providers: [{ type: "openai-compatible", id: "bad1", label: "Bad", baseUrl: "https://api.example.com/v1", apiKey: "sk-plaintext" }] },
      { providers: [{ type: "openai-compatible", id: "bad2", label: "Bad", baseUrl: "https://user:pass@api.example.com/v1" }] },
      { providers: [{ type: "cli", id: "bad3", label: "Bad", command: argCli, argsTemplate: [], readOnlyMode: "enforced", envKeys: ["LD_PRELOAD"] }] },
      { providers: [{ type: "acp", id: "bad4", label: "Bad", command: argCli, extra: true }] },
    ]) {
      const badPath = path.join(dir, `bad-${Math.random().toString(36).slice(2)}.json`);
      fs.writeFileSync(badPath, JSON.stringify(badPayload));
      expect(() => loadCompareConfig({ configPath: badPath, env: {} })).toThrow();
    }
  });
});

describe("/health hygiene, POST /ag-ui/providers/rescan, forwardedProps.model, and /ui controls", () => {
  it("reports dynamic 0.5.2 version, leaks no absolute paths/secrets, enforces rescan auth/single-flight/cooldown, rejects model injection, and renders /ui controls", async () => {
    const dir = makeTempDir("pacehelm-srv-");
    const fakeCli = writeNodeScript(path.join(dir, "claude"), "console.log('ok');\n");
    let scanCalls = 0;
    let releaseScan: () => void = () => {};
    const scanGate = new Promise<void>((resolve) => {
      releaseScan = resolve;
    });
    const newSecret = "rescan-new-secret-value-554433";

    const handle = await startCompareBridgeServer({
      port: 0,
      rescanCooldownMs: 5_000,
      detectOptions: {
        env: { PATH: dir },
        cliBinaryOverrides: { claude: fakeCli },
        autoProbeLocal: false,
        scanCommonDirs: false,
      },
      rescanProviders: async () => {
        scanCalls += 1;
        await scanGate;
        return {
          adapters: [
            {
              descriptor: {
                id: "rescanned-ai",
                label: "Rescanned AI",
                kind: "openai-compatible",
                available: true,
                defaultModel: "m1",
                models: ["m1", "m2"],
                supportsModelSelect: true,
                transport: "http",
                source: "detected-runtime",
                readOnlyMode: "stateless-api",
              },
              async runTurn(input) {
                const text = `leak ${newSecret}`;
                input.onDelta?.(text);
                return { text, modelLabel: "m1", durationMs: 1, providerUsage: null };
              },
            },
          ],
          descriptors: [
            {
              id: "rescanned-ai",
              label: "Rescanned AI",
              kind: "openai-compatible",
              available: true,
              defaultModel: "m1",
              models: ["m1", "m2"],
              supportsModelSelect: true,
              transport: "http",
              source: "detected-runtime",
              readOnlyMode: "stateless-api",
            },
          ],
          secretValues: [newSecret],
        };
      },
    });
    activeHandles.push(handle);

    const health = await rawHttpRequest({
      port: handle.port,
      method: "GET",
      path: "/health",
      headers: { host: `127.0.0.1:${handle.port}` },
    });
    expect(health.status).toBe(200);
    const parsedHealth = JSON.parse(health.body) as {
      packageVersion: string;
      capabilities?: { rescan?: boolean };
    };
    expect(parsedHealth.packageVersion).toBe("0.5.2");
    expect(parsedHealth.capabilities?.rescan).toBe(true);
    expect(health.body).not.toContain(dir);
    expect(health.body).not.toMatch(/(?:\/tmp\/|\/home\/|\/Users\/|[A-Za-z]:\\\\)/);

    // Rescan auth & Origin & Host guards.
    expect(
      (await rawHttpRequest({
        port: handle.port,
        method: "POST",
        path: "/ag-ui/providers/rescan",
        headers: { host: `evil.example:${handle.port}`, authorization: `Bearer ${handle.sessionToken}` },
      })).status,
    ).toBe(403);
    expect(
      (await rawHttpRequest({
        port: handle.port,
        method: "POST",
        path: "/ag-ui/providers/rescan",
        headers: {
          host: `127.0.0.1:${handle.port}`,
          origin: "https://evil.example",
          authorization: `Bearer ${handle.sessionToken}`,
        },
      })).status,
    ).toBe(403);
    expect(
      (await rawHttpRequest({
        port: handle.port,
        method: "POST",
        path: "/ag-ui/providers/rescan",
        headers: { host: `127.0.0.1:${handle.port}` },
      })).status,
    ).toBe(401);

    // Single-flight coalescing.
    const r1Promise = rawHttpRequest({
      port: handle.port,
      method: "POST",
      path: "/ag-ui/providers/rescan",
      headers: {
        host: `127.0.0.1:${handle.port}`,
        authorization: `Bearer ${handle.sessionToken}`,
      },
    });
    const r2Promise = rawHttpRequest({
      port: handle.port,
      method: "POST",
      path: "/ag-ui/providers/rescan",
      headers: {
        host: `127.0.0.1:${handle.port}`,
        authorization: `Bearer ${handle.sessionToken}`,
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(scanCalls).toBe(1);
    releaseScan();
    const [r1, r2] = await Promise.all([r1Promise, r2Promise]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(scanCalls).toBe(1);
    expect(handle.providers.map((p) => p.id)).toEqual(["rescanned-ai"]);

    // Cooldown returns 429.
    const cooldownRes = await rawHttpRequest({
      port: handle.port,
      method: "POST",
      path: "/ag-ui/providers/rescan",
      headers: {
        host: `127.0.0.1:${handle.port}`,
        authorization: `Bearer ${handle.sessionToken}`,
      },
    });
    expect(cooldownRes.status).toBe(429);

    // Rescanned secretValues are applied immediately.
    const runAfterRescan = await rawHttpRequest({
      port: handle.port,
      method: "POST",
      path: "/ag-ui/raw",
      headers: {
        host: `127.0.0.1:${handle.port}`,
        "content-type": "application/json",
        authorization: `Bearer ${handle.sessionToken}`,
      },
      body: JSON.stringify({
        threadId: "rs-t1",
        runId: "rs-r1",
        messages: [{ role: "user", content: "hi" }],
        forwardedProps: { providerId: "rescanned-ai", model: "m2" },
      }),
    });
    expect(runAfterRescan.status).toBe(200);
    expect(runAfterRescan.body).not.toContain(newSecret);
    expect(runAfterRescan.body).toContain("[REDACTED]");

    // forwardedProps.model injection blocked at HTTP layer.
    for (const badModel of ["--permission-mode=bypass", "-m", "gpt 4", "foo;id"]) {
      const badRes = await rawHttpRequest({
        port: handle.port,
        method: "POST",
        path: "/ag-ui/raw",
        headers: {
          host: `127.0.0.1:${handle.port}`,
          "content-type": "application/json",
          authorization: `Bearer ${handle.sessionToken}`,
        },
        body: JSON.stringify({
          threadId: "inj-t1",
          runId: "inj-r1",
          messages: [{ role: "user", content: "hi" }],
          forwardedProps: { providerId: "rescanned-ai", model: badModel },
        }),
      });
      expect(badRes.status).toBe(400);
    }

    // /ui markup and JS controls + strict CSP hygiene.
    const uiHtml = renderLocalUiHtml();
    expect(uiHtml).toContain('id="model-select"');
    expect(uiHtml).toContain('id="rescan-btn"');
    expect(uiHtml).toContain('id="provider-badge"');
    expect(uiHtml).toContain('id="provider-hint"');
    expect(uiHtml).not.toContain("<style");
    expect(uiHtml).not.toMatch(/<script(?![^>]*src=)/i);
    expect(LOCAL_UI_JS).toContain("model: modelSelect.value");
    expect(LOCAL_UI_JS).toContain("/ag-ui/providers/rescan");
    expect(LOCAL_UI_JS).not.toContain("innerHTML");
    expect(LOCAL_UI_JS).not.toContain("eval(");

    // CLI parsing for new flags.
    const parsedCli = parseCompareCliArgs([
      "compare",
      "--config",
      "/tmp/custom.json",
      "--acp",
      "my-acp=/usr/bin/my-acp",
      "--allow-non-readonly-cli",
      "--no-auto-probe-local",
    ]);
    expect(parsedCli.configPath).toBe("/tmp/custom.json");
    expect(parsedCli.acpSpecs).toEqual([{ id: "my-acp", binary: "/usr/bin/my-acp" }]);
    expect(parsedCli.allowNonReadOnlyCli).toBe(true);
    expect(parsedCli.autoProbeLocal).toBe(false);
    expect(() => parseCompareCliArgs(["compare", "--acp", "missing-equals"])).toThrow();
  });

  it("does not emit uncaught EPIPE when an ACP child closes stdin early (P1-1)", async () => {
    const dir = makeTempDir("pacehelm-acp-epipe-");
    const mockAcp = writeNodeScript(
      path.join(dir, "close-fd0-acp.js"),
      `const fs = require("node:fs");
const rl = require("node:readline").createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n");
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") {
    send({ id: m.id, result: { protocolVersion: 1 } });
  } else if (m.method === "session/new") {
    rl.close();
    try { fs.closeSync(0); } catch {}
    send({ id: m.id, result: { sessionId: "s-epipe" } });
    setTimeout(() => process.exit(1), 200);
  }
});
`,
    );

    for (const size of [100, 128 * 1024]) {
      let uncaught: unknown = null;
      const onUncaught = (err: unknown) => {
        uncaught = err;
      };
      process.on("uncaughtException", onUncaught);
      try {
        await expect(
          runAcpPrompt({
            binaryPath: mockAcp,
            args: [],
            env: buildMinimalCliEnv({ PATH: process.env.PATH }),
            prompt: "x".repeat(size),
            timeoutMs: 3_000,
            signal: AbortSignal.timeout(3_000),
          }),
        ).rejects.toThrow();
        await new Promise((resolve) => setTimeout(resolve, 250));
        expect(uncaught, `unexpected uncaughtException for ${size}B prompt`).toBeNull();
      } finally {
        process.off("uncaughtException", onUncaught);
      }
    }
  });

  it("forces [hidden] over button/badge display rules and constrains mobile select widths (P2-1, P3-1)", async () => {
    expect(LOCAL_UI_CSS).toContain("[hidden] { display: none !important; }");
    expect(LOCAL_UI_CSS).toContain("select { max-width: 100%; }");
    expect(LOCAL_UI_CSS).toMatch(/\.controls-inline\s*\{[^}]*max-width:\s*100%/);

    const uiHtml = renderLocalUiHtml();
    expect(uiHtml).toMatch(/id="rescan-btn"[^>]*\bhidden\b/);
    expect(uiHtml).toMatch(/id="model-select"[^>]*\bhidden\b/);
    expect(uiHtml).toMatch(/id="provider-badge"[^>]*\bhidden\b/);
    expect(uiHtml).toMatch(/id="provider-hint"[^>]*\bhidden\b/);

    const handle = await startCompareBridgeServer({
      port: 0,
      detectOptions: { env: {}, autoProbeLocal: false, scanCommonDirs: false },
    });
    activeHandles.push(handle);
    const cssRes = await rawHttpRequest({
      port: handle.port,
      method: "GET",
      path: "/ui/compare.css",
      headers: { host: `127.0.0.1:${handle.port}` },
    });
    expect(cssRes.status).toBe(200);
    expect(cssRes.body).toContain("[hidden] { display: none !important; }");
    expect(cssRes.body).toContain("select { max-width: 100%; }");
  });

  it("keeps distinct multi-call shims and distinct compare.json entries sharing one wrapper executable (P2-2)", async () => {
    const dir = makeTempDir("pacehelm-shim-dedup-");
    const homeDir = path.join(dir, "home");
    const voltaBin = path.join(homeDir, ".volta", "bin");
    const shimTarget = writeNodeScript(path.join(voltaBin, "volta-shim"), "console.log('ok');\n");
    fs.symlinkSync(shimTarget, path.join(voltaBin, "claude"));
    fs.symlinkSync(shimTarget, path.join(voltaBin, "codex"));

    const voltaDetected = await detectLocalProvidersAsync({
      env: { PATH: voltaBin, HOME: homeDir },
      autoProbeLocal: false,
      scanCommonDirs: false,
    });
    const voltaIds = voltaDetected.descriptors.map((d) => d.id);
    expect(voltaIds).toContain("claude-cli");
    expect(voltaIds).toContain("codex-cli");

    const sharedWrapper = writeNodeScript(
      path.join(dir, "shared-wrapper.js"),
      "console.log('wrapped');\n",
    );
    const cfgPath = path.join(dir, "compare.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        providers: [
          {
            type: "cli",
            id: "wrapper-enforced",
            label: "Wrapper Enforced",
            command: sharedWrapper,
            argsTemplate: ["--safe", "{{prompt}}"],
            promptMode: "arg",
            readOnlyMode: "enforced",
          },
          {
            type: "cli",
            id: "wrapper-locked",
            label: "Wrapper Locked",
            command: sharedWrapper,
            argsTemplate: ["--unsafe", "{{prompt}}"],
            promptMode: "arg",
            readOnlyMode: "unrestricted",
          },
        ],
      }),
    );

    const handle = await startCompareBridgeServer({
      port: 0,
      detectOptions: {
        configPath: cfgPath,
        env: { PATH: path.dirname(process.execPath) },
        autoProbeLocal: false,
        scanCommonDirs: false,
      },
    });
    activeHandles.push(handle);
    expect(handle.providers.map((p) => p.id)).toContain("wrapper-enforced");
    expect(handle.providers.map((p) => p.id)).toContain("wrapper-locked");

    const lockedRes = await rawHttpRequest({
      port: handle.port,
      method: "POST",
      path: "/ag-ui/raw",
      headers: {
        host: `127.0.0.1:${handle.port}`,
        "content-type": "application/json",
        authorization: `Bearer ${handle.sessionToken}`,
      },
      body: JSON.stringify({
        threadId: "wrap-t1",
        runId: "wrap-r1",
        messages: [{ role: "user", content: "hi" }],
        forwardedProps: { providerId: "wrapper-locked" },
      }),
    });
    expect(lockedRes.status).toBe(403);
  });

  it("performs single-pass placeholder substitution in buildConfigArgs without mutating prompt literals (P2-3)", async () => {
    const dir = makeTempDir("pacehelm-single-pass-");
    const echoArgs = writeNodeScript(
      path.join(dir, "echo-args.js"),
      "console.log(JSON.stringify(process.argv.slice(2)));\n",
    );
    const cfgPath = path.join(dir, "compare.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        providers: [
          {
            type: "cli",
            id: "cfg-flag-model",
            label: "Config Flag Model",
            command: echoArgs,
            argsTemplate: ["--prompt", "{{prompt}}"],
            promptMode: "arg",
            readOnlyMode: "enforced",
            modelFlag: "--model",
          },
          {
            type: "cli",
            id: "cfg-inline-model",
            label: "Config Inline Model",
            command: echoArgs,
            argsTemplate: ["--model={{model}}", "--", "{{prompt}}"],
            promptMode: "arg",
            readOnlyMode: "enforced",
            modelFlag: "--model",
          },
        ],
      }),
    );

    const detected = await detectLocalProvidersAsync({
      configPath: cfgPath,
      env: { PATH: path.dirname(process.execPath) },
      autoProbeLocal: false,
      scanCommonDirs: false,
    });

    const flagRes = await detected.adapters.find((a) => a.descriptor.id === "cfg-flag-model")!.runTurn({
      threadId: "sp-t1",
      runId: "sp-r1",
      messages: [{ role: "user", content: "Explain {{model}} behavior" }],
      model: "m2",
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 5_000,
    });
    expect(JSON.parse(flagRes.text)).toEqual([
      "--prompt",
      "[user]\nExplain {{model}} behavior",
      "--model",
      "m2",
    ]);

    const inlineRes = await detected.adapters.find((a) => a.descriptor.id === "cfg-inline-model")!.runTurn({
      threadId: "sp-t2",
      runId: "sp-r2",
      messages: [{ role: "user", content: "Literal {{model}} and $& {{prompt}}" }],
      model: "m3",
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 5_000,
    });
    expect(JSON.parse(inlineRes.text)).toEqual([
      "--model=m3",
      "--",
      "[user]\nLiteral {{model}} and $& {{prompt}}",
    ]);
  });
});
