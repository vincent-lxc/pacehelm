#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildAllowedOrigins,
  DEFAULT_COMPARE_PORT,
  validateUpstreamAgUiUrl,
} from "./security.ts";
import { startCompareBridgeServer } from "./server.ts";

export interface CompareCliArgs {
  command: "compare" | "help" | "version";
  port: number;
  agUiUrl?: string;
  ollamaUrl?: string;
  extraOrigins: string[];
}

export interface CompareCliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  waitForShutdown?: boolean;
}

const HELP_TEXT = `pacehelm compare — Local AG-UI bridge for comparing Raw AI vs +PaceHelm

Usage:
  npx @pacehelm/core compare [options]

Options:
  --port <number>          Loopback port on 127.0.0.1 (default: ${DEFAULT_COMPARE_PORT})
  --ag-ui-url <url>        Connect an existing AG-UI HTTP/SSE endpoint (http/https only)
  --ollama-url <url>       Connect a local Ollama server (e.g. http://127.0.0.1:11434)
  --allow-origin <origin>  Extra allowed browser origin (loopback or https://pacehelm.org only)
  -h, --help               Show this help message
  -v, --version            Show package version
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
    return { command: "help", port: DEFAULT_COMPARE_PORT, extraOrigins: [] };
  }
  if (args.includes("-v") || args.includes("--version")) {
    return { command: "version", port: DEFAULT_COMPARE_PORT, extraOrigins: [] };
  }
  const first = args[0];
  if (first !== "compare") {
    throw new Error(`Unknown command "${first}". Run "pacehelm compare --help" for usage.`);
  }

  const state: CompareCliArgs = {
    command: "compare",
    port: DEFAULT_COMPARE_PORT,
    extraOrigins: [],
  };
  let idx = 1;
  while (idx < args.length) {
    idx = applyCompareFlag(args, idx, state) + 1;
  }
  return state;
}

function readPackageVersion(): string {
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "package.json");
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string };
    return parsed.version ?? "0.4.0";
  } catch {
    return "0.4.0";
  }
}

/** Executes the compare CLI command without printing session tokens or API keys to stdout/stderr. */
export async function runCompareCli(
  argv: readonly string[],
  io: CompareCliIo = DEFAULT_CLI_IO,
): Promise<{ exitCode: number; close?: () => Promise<void>; url?: string }> {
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
    io.stdout(readPackageVersion());
    return { exitCode: 0 };
  }

  const handle = await startCompareBridgeServer({
    bindHost: "127.0.0.1",
    port: parsed.port,
    extraOrigins: parsed.extraOrigins,
    detectOptions: {
      ...(parsed.agUiUrl ? { agUiUrl: parsed.agUiUrl } : {}),
      ...(parsed.ollamaUrl ? { ollamaUrl: parsed.ollamaUrl } : {}),
    },
  });

  io.stdout(`PaceHelm local compare bridge listening on ${handle.url} (loopback only)`);
  if (handle.providers.length === 0) {
    io.stdout("Detected providers: none (set an API key env var, --ollama-url, --ag-ui-url, or install claude/codex CLI).");
  } else {
    const providerSummary = handle.providers
      .map((p) => `${p.label} [${p.defaultModel}]`)
      .join(", ");
    io.stdout(`Detected providers: ${providerSummary}`);
  }
  io.stdout(`Pair in browser: ${handle.url}/pair`);
  io.stdout(`Local fallback UI: ${handle.url}/ui`);
  io.stdout("Session token is passed exclusively via URL #hash on /pair and never printed here.");

  if (io.waitForShutdown !== false) {
    const shutdown = () => {
      void handle.close().finally(() => process.exit(0));
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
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
