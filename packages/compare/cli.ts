#!/usr/bin/env node
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import type { AcpCliSpec } from "./providers.ts";
import {
  openPairInBrowser,
  type OpenPairInBrowserOptions,
  type OpenPairInBrowserResult,
} from "./open-browser.ts";
import { runAtifCli } from "./atif.ts";
import { runRegradeCli } from "./regrade.ts";
import {
  buildAllowedOrigins,
  DEFAULT_COMPARE_PORT,
  validateUpstreamAgUiUrl,
} from "./security.ts";
import { startCompareBridgeServer } from "./server.ts";
import { readComparePackageVersion } from "./version.ts";

export interface CompareCliArgs {
  command: "compare" | "help" | "version";
  port: number;
  agUiUrl?: string;
  ollamaUrl?: string;
  extraOrigins: string[];
  configPath?: string;
  acpSpecs: AcpCliSpec[];
  allowNonReadOnlyCli: boolean;
  autoProbeLocal: boolean;
  openBrowser: boolean;
  saveBundleDir?: string;
  bundleIncludeText: boolean;
}

export interface CompareCliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  waitForShutdown?: boolean;
  isTTY?: boolean;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  openBrowser?: (pairUrl: string, options: OpenPairInBrowserOptions) => OpenPairInBrowserResult;
}

const ACP_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

const HELP_TEXT = `pacehelm compare — Local AG-UI bridge for comparing Raw AI vs +PaceHelm

Usage:
  npx @pacehelm/core compare [options]
  npx @pacehelm/core regrade --bundle <dir> [options]
  npx @pacehelm/core regrade --atif <file> [options]
  npx @pacehelm/core atif <export|import|validate> [options]

Options:
  --port <number>            Loopback port on 127.0.0.1 (default: ${DEFAULT_COMPARE_PORT})
  --ag-ui-url <url>          Connect an existing AG-UI HTTP/SSE endpoint (http/https only)
  --ollama-url <url>         Connect a local Ollama server (e.g. http://127.0.0.1:11434)
  --config <path>            Path to host compare.json config file
  --acp <id>=<binary>        Register an ACP-compatible local CLI (repeatable)
  --allow-non-readonly-cli   Unlock discovered CLIs lacking native read-only flags
  --no-auto-probe-local      Skip probing local Ollama / LM Studio runtimes
  --no-open                  Do not automatically open /pair in your default browser
  --save-bundle <dir>        Write compare bundle (metrics only by default; 0o700/0o600)
  --bundle-include-text      Include secret-redacted prompt/reply text in saved bundle
  --allow-origin <origin>    Extra allowed browser origin (loopback or https://pacehelm.org only)
  -h, --help                 Show this help message
  -v, --version              Show package version
`;

const DEFAULT_CLI_IO: CompareCliIo = {
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
  waitForShutdown: true,
};

function requireFlagValue(args: readonly string[], index: number, flag: string): string {
  const val = args[index];
  if (!val) {
    throw new Error(`Missing value for ${flag}.`);
  }
  return val;
}

function parsePortValue(raw: string): number {
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`Invalid port number: "${raw}".`);
  }
  return parsed;
}

function parseAcpSpecValue(raw: string): AcpCliSpec {
  const eqIdx = raw.indexOf("=");
  if (eqIdx <= 0 || eqIdx === raw.length - 1) {
    throw new Error(`Invalid --acp value "${raw}". Expected <id>=<binary>.`);
  }
  const id = raw.slice(0, eqIdx).trim();
  const binary = raw.slice(eqIdx + 1).trim();
  if (!ACP_ID_RE.test(id)) {
    throw new Error(`Invalid ACP provider id "${id}".`);
  }
  if (!binary) {
    throw new Error(`Missing ACP binary for provider "${id}".`);
  }
  return { id, binary };
}

function applyCompareFlag(
  args: readonly string[],
  index: number,
  state: CompareCliArgs,
): number {
  const flag = args[index];
  if (flag === "--port") {
    state.port = parsePortValue(requireFlagValue(args, index + 1, "--port"));
    return index + 1;
  }
  if (flag === "--ag-ui-url") {
    state.agUiUrl = validateUpstreamAgUiUrl(requireFlagValue(args, index + 1, "--ag-ui-url")).toString();
    return index + 1;
  }
  if (flag === "--ollama-url") {
    state.ollamaUrl = validateUpstreamAgUiUrl(requireFlagValue(args, index + 1, "--ollama-url")).toString();
    return index + 1;
  }
  if (flag === "--config") {
    state.configPath = requireFlagValue(args, index + 1, "--config");
    return index + 1;
  }
  if (flag === "--acp") {
    state.acpSpecs.push(parseAcpSpecValue(requireFlagValue(args, index + 1, "--acp")));
    return index + 1;
  }
  if (flag === "--allow-non-readonly-cli") {
    state.allowNonReadOnlyCli = true;
    return index;
  }
  if (flag === "--no-auto-probe-local") {
    state.autoProbeLocal = false;
    return index;
  }
  if (flag === "--no-open") {
    state.openBrowser = false;
    return index;
  }
  if (flag === "--save-bundle") {
    state.saveBundleDir = requireFlagValue(args, index + 1, "--save-bundle");
    return index + 1;
  }
  if (flag === "--bundle-include-text") {
    state.bundleIncludeText = true;
    return index;
  }
  if (flag === "--allow-origin") {
    const val = requireFlagValue(args, index + 1, "--allow-origin");
    buildAllowedOrigins(DEFAULT_COMPARE_PORT, [val]);
    state.extraOrigins.push(val);
    return index + 1;
  }
  throw new Error(`Unknown flag "${flag}". Run "pacehelm compare --help" for usage.`);
}

/** Parses CLI flags for the compare bridge command. */
export function parseCompareCliArgs(argv: readonly string[]): CompareCliArgs {
  const args = [...argv];
  if (args.length === 0 || args.includes("-h") || args.includes("--help")) {
    return {
      command: "help",
      port: DEFAULT_COMPARE_PORT,
      extraOrigins: [],
      acpSpecs: [],
      allowNonReadOnlyCli: false,
      autoProbeLocal: true,
      openBrowser: true,
      bundleIncludeText: false,
    };
  }
  if (args.includes("-v") || args.includes("--version")) {
    return {
      command: "version",
      port: DEFAULT_COMPARE_PORT,
      extraOrigins: [],
      acpSpecs: [],
      allowNonReadOnlyCli: false,
      autoProbeLocal: true,
      openBrowser: true,
      bundleIncludeText: false,
    };
  }
  const first = args[0];
  if (first !== "compare") {
    throw new Error(`Unknown command "${first}". Run "pacehelm compare --help" for usage.`);
  }

  const state: CompareCliArgs = {
    command: "compare",
    port: DEFAULT_COMPARE_PORT,
    extraOrigins: [],
    acpSpecs: [],
    allowNonReadOnlyCli: false,
    autoProbeLocal: true,
    openBrowser: true,
    bundleIncludeText: false,
  };
  let idx = 1;
  while (idx < args.length) {
    idx = applyCompareFlag(args, idx, state) + 1;
  }
  if (state.bundleIncludeText && !state.saveBundleDir) {
    throw new Error("--bundle-include-text requires --save-bundle <dir>.");
  }
  return state;
}

function buildBridgeServerOptions(parsed: CompareCliArgs) {
  return {
    bindHost: "127.0.0.1",
    port: parsed.port,
    extraOrigins: parsed.extraOrigins,
    ...(parsed.saveBundleDir
      ? {
          saveBundleDir: parsed.saveBundleDir,
          bundleIncludeText: parsed.bundleIncludeText,
        }
      : {}),
    detectOptions: {
      ...(parsed.agUiUrl ? { agUiUrl: parsed.agUiUrl } : {}),
      ...(parsed.ollamaUrl ? { ollamaUrl: parsed.ollamaUrl } : {}),
      ...(parsed.configPath ? { configPath: parsed.configPath } : {}),
      ...(parsed.acpSpecs.length > 0 ? { acpSpecs: parsed.acpSpecs } : {}),
      allowNonReadOnlyCli: parsed.allowNonReadOnlyCli,
      autoProbeLocal: parsed.autoProbeLocal,
    },
  };
}

function logBridgeStartupInfo(
  handle: { url: string; providers: ReadonlyArray<{ available: boolean; label: string; defaultModel: string }> },
  io: CompareCliIo,
): void {
  io.stdout(`PaceHelm local compare bridge listening on ${handle.url} (loopback only)`);
  if (handle.providers.length === 0) {
    io.stdout(
      "Detected providers: none (set an API key env var, start Ollama/LM Studio, pass --ag-ui-url/--acp, or install a supported CLI).",
    );
  } else {
    const providerSummary = handle.providers
      .map((p) => (p.available ? `${p.label} [${p.defaultModel}]` : `${p.label} [unavailable]`))
      .join(", ");
    io.stdout(`Detected providers: ${providerSummary}`);
  }
  io.stdout(`Pair in browser: ${handle.url}/pair`);
  io.stdout(`Local fallback UI: ${handle.url}/ui`);
  io.stdout("Opening /pair redirects to pacehelm.org/compare via URL #hash (never printed here); use /pair?manual=1 to stay on the interstitial.");
}

function registerShutdownHandlers(
  handle: { close: () => Promise<void> },
  io: CompareCliIo,
): void {
  const shutdown = () => {
    void handle
      .close()
      .then(() => process.exit(0))
      .catch((err: unknown) => {
        io.stderr(err instanceof Error ? err.message : "Failed to finalize compare bundle.");
        process.exit(1);
      });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

/** Executes compare or offline regrade CLI commands without printing tokens, keys, or local paths. */
export async function runCompareCli(
  argv: readonly string[],
  io: CompareCliIo = DEFAULT_CLI_IO,
): Promise<{ exitCode: number; close?: () => Promise<void>; url?: string }> {
  // Dispatch offline commands strictly before touching bridge, network, browser, or credentials.
  if (argv[0] === "regrade") {
    const regradeResult = await runRegradeCli(argv.slice(1), io);
    return { exitCode: regradeResult.exitCode };
  }
  if (argv[0] === "atif") {
    const atifResult = await runAtifCli(argv.slice(1), io);
    return { exitCode: atifResult.exitCode };
  }

  let parsed: CompareCliArgs;
  try {
    parsed = parseCompareCliArgs(argv);
  } catch (err) {
    io.stderr(err instanceof Error ? err.message : "Invalid arguments.");
    return { exitCode: 1 };
  }

  if (parsed.command === "help") {
    io.stdout(HELP_TEXT.trimEnd());
    return { exitCode: 0 };
  }
  if (parsed.command === "version") {
    io.stdout(readComparePackageVersion());
    return { exitCode: 0 };
  }

  let handle;
  try {
    handle = await startCompareBridgeServer(buildBridgeServerOptions(parsed));
  } catch (err) {
    io.stderr(err instanceof Error ? err.message : "Failed to start compare bridge.");
    return { exitCode: 1 };
  }

  logBridgeStartupInfo(handle, io);

  const pairUrl = `${handle.url}/pair`;
  const openFn = io.openBrowser ?? openPairInBrowser;
  const openResult = openFn(pairUrl, {
    noOpen: !parsed.openBrowser,
    waitForShutdown: io.waitForShutdown,
    isTTY: io.isTTY,
    platform: io.platform,
    env: io.env,
    onFallback: (message) => io.stderr(message),
  });
  if (openResult.opened) {
    io.stdout(`Opening ${pairUrl} in your default browser (pass --no-open to disable)...`);
  }
  if (io.waitForShutdown !== false) {
    registerShutdownHandlers(handle, io);
  }

  return { exitCode: 0, close: handle.close, url: handle.url };
}

function isExecutedDirectly(): boolean {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  const res = await runCompareCli(process.argv.slice(2));
  if (res.exitCode !== 0) process.exit(res.exitCode);
}
