import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  isValidForwardedModelId,
  PROVIDER_USAGE_SOURCE_NOTE,
  parseAgUiSseChunk,
  type AgUiMessage,
  type AgUiRunInput,
  type CompareProviderUsage,
} from "../ag-ui/events.ts";
import { runAcpPrompt } from "./acp-client.ts";
import { loadCompareConfig, type CompareConfigProvider } from "./config.ts";
import {
  findExecutable,
  probeOllamaModels,
  probeOpenAiModels,
  readBoundedResponseText,
  resolveExecutableForSpawn,
  verifyCursorAgentFingerprint,
  type DiscoveredExecutable,
  type ExecutableDiscoveryOptions,
} from "./discovery.ts";
import {
  buildMinimalCliEnv,
  createStreamingSecretRedactor,
  extractProxyCredentialSecrets,
  MAX_CLI_STREAM_BYTES,
  MAX_UPSTREAM_RESPONSE_BYTES,
  redactBridgeSecrets,
  trimTrailingSlashes,
  validateUpstreamAgUiUrl,
} from "./security.ts";

export type CompareProviderKind =
  | "openai-compatible"
  | "anthropic"
  | "gemini"
  | "ollama"
  | "cli-agent"
  | "ag-ui-upstream";

export type CompareProviderTransport = "http" | "cli-oneshot" | "acp-stdio" | "ag-ui-sse";

export type CompareProviderSource =
  | "detected-cli"
  | "detected-runtime"
  | "env-api-key"
  | "config"
  | "cli-flag";

export type CompareProviderReadOnlyMode =
  | "enforced"
  | "best-effort"
  | "unrestricted"
  | "stateless-api";

export type BuiltinCliKey =
  | "claude"
  | "codex"
  | "gemini"
  | "qwen"
  | "kimi"
  | "cursor"
  | "aider"
  | "opencode"
  | "copilot"
  | "kiro"
  | "goose"
  | "amp";

export interface CompareProviderDescriptor {
  id: string;
  label: string;
  kind: CompareProviderKind;
  available: boolean;
  defaultModel: string;
  models: readonly string[];
  transport?: CompareProviderTransport;
  source?: CompareProviderSource;
  readOnlyMode?: CompareProviderReadOnlyMode;
  supportsModelSelect?: boolean;
  unavailableReason?: string;
}

export interface ProviderTurnInput {
  threadId: string;
  runId: string;
  messages: readonly AgUiMessage[];
  systemInstruction?: string;
  model?: string;
  effort?: string | null;
  signal: AbortSignal;
  timeoutMs: number;
  onDelta?: (delta: string) => void;
}

export interface ProviderTurnResult {
  text: string;
  modelLabel: string;
  durationMs: number;
  providerUsage: CompareProviderUsage | null;
}

export interface CompareProviderAdapter {
  descriptor: CompareProviderDescriptor;
  runTurn(input: ProviderTurnInput): Promise<ProviderTurnResult>;
}

export interface AcpCliSpec {
  id: string;
  binary: string;
}

export interface DetectLocalProvidersOptions {
  env?: NodeJS.ProcessEnv;
  agUiUrl?: string;
  ollamaUrl?: string;
  fetchImpl?: typeof fetch;
  cliBinaryOverrides?: Partial<Record<BuiltinCliKey, string | null>>;
  cliTimeoutMs?: number;
  allowNonReadOnlyCli?: boolean;
  autoProbeLocal?: boolean;
  probeTimeoutMs?: number;
  configPath?: string;
  acpSpecs?: readonly AcpCliSpec[];
  scanCommonDirs?: boolean;
  extraBinDirs?: readonly string[];
  platform?: NodeJS.Platform;
  execPath?: string;
  verifyAgentFingerprint?: (binaryPath: string) => Promise<boolean>;
}

export interface DetectedProvidersResult {
  adapters: CompareProviderAdapter[];
  descriptors: CompareProviderDescriptor[];
  secretValues: string[];
}

const DEFAULT_HTTP_TIMEOUT_MS = 60_000;
const DEFAULT_CLI_TIMEOUT_MS = 90_000;
const DEFAULT_PROBE_TIMEOUT_MS = 500;
const DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434";
const DEFAULT_LM_STUDIO_URL = "http://127.0.0.1:1234";
const LOCKED_CLI_REASON =
  "No native read-only flag; restart in terminal with --allow-non-readonly-cli to enable (runs in temp cwd only).";

function addUniqueSecret(secretValues: string[], value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  if (!secretValues.includes(trimmed)) {
    secretValues.push(trimmed);
  }
  return trimmed;
}

function trackEnvKeysAsSecrets(
  sourceEnv: NodeJS.ProcessEnv,
  keys: readonly string[],
  secretValues: string[],
): void {
  for (const key of keys) {
    if (/(?:KEY|TOKEN|SECRET|PASSWORD)/i.test(key)) {
      addUniqueSecret(secretValues, sourceEnv[key]);
    }
  }
}

function assertValidRequestedModel(model: string | undefined): string | undefined {
  if (model === undefined) return undefined;
  if (!isValidForwardedModelId(model)) {
    throw new Error("Invalid model identifier.");
  }
  return model;
}

function combineSignal(signal: AbortSignal, timeoutMs: number): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
}

function normalizeUsage(raw: {
  inputTokens?: unknown;
  outputTokens?: unknown;
  totalTokens?: unknown;
  cachedInputTokens?: unknown;
}): CompareProviderUsage | null {
  const num = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
  const inputTokens = num(raw.inputTokens);
  const outputTokens = num(raw.outputTokens);
  const totalTokens = num(raw.totalTokens);
  const cachedInputTokens = num(raw.cachedInputTokens);
  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    totalTokens === undefined &&
    cachedInputTokens === undefined
  ) {
    return null;
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    sourceNote: PROVIDER_USAGE_SOURCE_NOTE,
  };
}

function extractChatMessages(messages: readonly AgUiMessage[], systemInstruction?: string) {
  const out: Array<{ role: "system" | "user" | "assistant"; content: string }> = [];
  if (systemInstruction && systemInstruction.trim().length > 0) {
    out.push({ role: "system", content: systemInstruction });
  }
  for (const msg of messages) {
    out.push({ role: msg.role, content: msg.content });
  }
  return out;
}

function buildCliPrompt(messages: readonly AgUiMessage[], systemInstruction?: string): string {
  const parts: string[] = [];
  if (systemInstruction && systemInstruction.trim().length > 0) {
    parts.push(`[Instructions]\n${systemInstruction.trim()}`);
  }
  for (const msg of messages) {
    parts.push(`[${msg.role}]\n${msg.content}`);
  }
  return parts.join("\n\n");
}

function createUnavailableAdapter(descriptor: CompareProviderDescriptor): CompareProviderAdapter {
  const lockedDescriptor: CompareProviderDescriptor = { ...descriptor, available: false };
  return {
    descriptor: lockedDescriptor,
    async runTurn() {
      throw new Error(lockedDescriptor.unavailableReason ?? "Selected provider is unavailable.");
    },
  };
}

function createOpenAiCompatibleAdapter(params: {
  id: string;
  label: string;
  kind: "openai-compatible" | "ollama";
  baseUrl: string;
  apiKey?: string;
  defaultModel: string;
  models: readonly string[];
  fetchImpl: typeof fetch;
  secrets: readonly string[];
  source: CompareProviderSource;
  supportsModelSelect?: boolean;
}): CompareProviderAdapter {
  const endpoint = `${trimTrailingSlashes(params.baseUrl)}/chat/completions`;
  return {
    descriptor: {
      id: params.id,
      label: params.label,
      kind: params.kind,
      available: true,
      defaultModel: params.defaultModel,
      models: params.models,
      transport: "http",
      source: params.source,
      readOnlyMode: "stateless-api",
      supportsModelSelect: params.supportsModelSelect ?? params.models.length > 1,
    },
    async runTurn(input) {
      const started = Date.now();
      const model = assertValidRequestedModel(input.model) ?? params.defaultModel;
      const headers: Record<string, string> = {
        "content-type": "application/json",
      };
      if (params.apiKey) {
        headers.authorization = `Bearer ${params.apiKey}`;
      }
      const response = await params.fetchImpl(endpoint, {
        method: "POST",
        headers,
        redirect: "error",
        signal: combineSignal(input.signal, input.timeoutMs || DEFAULT_HTTP_TIMEOUT_MS),
        body: JSON.stringify({
          model,
          messages: extractChatMessages(input.messages, input.systemInstruction),
        }),
      });
      const rawBody = await readBoundedResponseText(response, MAX_UPSTREAM_RESPONSE_BYTES);
      if (!response.ok) {
        throw new Error(
          redactBridgeSecrets(`${params.label} HTTP ${response.status}: ${rawBody.slice(0, 300)}`, params.secrets),
        );
      }
      const data = JSON.parse(rawBody) as {
        model?: string;
        choices?: Array<{ message?: { content?: string } }>;
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          total_tokens?: number;
          prompt_tokens_details?: { cached_tokens?: number };
        };
      };
      const text = data.choices?.[0]?.message?.content ?? "";
      if (text) input.onDelta?.(text);
      return {
        text,
        modelLabel: data.model ?? model,
        durationMs: Date.now() - started,
        providerUsage: normalizeUsage({
          inputTokens: data.usage?.prompt_tokens,
          outputTokens: data.usage?.completion_tokens,
          totalTokens: data.usage?.total_tokens,
          cachedInputTokens: data.usage?.prompt_tokens_details?.cached_tokens,
        }),
      };
    },
  };
}

function createAnthropicAdapter(params: {
  apiKey: string;
  defaultModel: string;
  fetchImpl: typeof fetch;
  secrets: readonly string[];
}): CompareProviderAdapter {
  return {
    descriptor: {
      id: "anthropic",
      label: "Anthropic API",
      kind: "anthropic",
      available: true,
      defaultModel: params.defaultModel,
      models: [params.defaultModel],
      transport: "http",
      source: "env-api-key",
      readOnlyMode: "stateless-api",
      supportsModelSelect: false,
    },
    async runTurn(input) {
      const started = Date.now();
      const model = assertValidRequestedModel(input.model) ?? params.defaultModel;
      const nonSystem = input.messages
        .filter((msg) => msg.role !== "system")
        .map((msg) => ({ role: msg.role, content: msg.content }));
      const systemParts = input.messages
        .filter((msg) => msg.role === "system")
        .map((msg) => msg.content);
      if (input.systemInstruction) systemParts.push(input.systemInstruction);
      const response = await params.fetchImpl("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": params.apiKey,
          "anthropic-version": "2023-06-01",
        },
        redirect: "error",
        signal: combineSignal(input.signal, input.timeoutMs || DEFAULT_HTTP_TIMEOUT_MS),
        body: JSON.stringify({
          model,
          max_tokens: 1024,
          ...(systemParts.length > 0 ? { system: systemParts.join("\n\n") } : {}),
          messages: nonSystem,
        }),
      });
      const rawBody = await readBoundedResponseText(response, MAX_UPSTREAM_RESPONSE_BYTES);
      if (!response.ok) {
        throw new Error(
          redactBridgeSecrets(`Anthropic HTTP ${response.status}: ${rawBody.slice(0, 300)}`, params.secrets),
        );
      }
      const data = JSON.parse(rawBody) as {
        model?: string;
        content?: Array<{ type?: string; text?: string }>;
        usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number };
      };
      const text = (data.content ?? [])
        .filter((block) => block.type === "text" && typeof block.text === "string")
        .map((block) => block.text ?? "")
        .join("");
      if (text) input.onDelta?.(text);
      const total =
        typeof data.usage?.input_tokens === "number" && typeof data.usage?.output_tokens === "number"
          ? data.usage.input_tokens + data.usage.output_tokens
          : undefined;
      return {
        text,
        modelLabel: data.model ?? model,
        durationMs: Date.now() - started,
        providerUsage: normalizeUsage({
          inputTokens: data.usage?.input_tokens,
          outputTokens: data.usage?.output_tokens,
          totalTokens: total,
          cachedInputTokens: data.usage?.cache_read_input_tokens,
        }),
      };
    },
  };
}

function createGeminiAdapter(params: {
  apiKey: string;
  defaultModel: string;
  fetchImpl: typeof fetch;
  secrets: readonly string[];
}): CompareProviderAdapter {
  return {
    descriptor: {
      id: "gemini",
      label: "Gemini API",
      kind: "gemini",
      available: true,
      defaultModel: params.defaultModel,
      models: [params.defaultModel],
      transport: "http",
      source: "env-api-key",
      readOnlyMode: "stateless-api",
      supportsModelSelect: false,
    },
    async runTurn(input) {
      const started = Date.now();
      const model = assertValidRequestedModel(input.model) ?? params.defaultModel;
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
      const contents = input.messages
        .filter((msg) => msg.role !== "system")
        .map((msg) => ({
          role: msg.role === "assistant" ? "model" : "user",
          parts: [{ text: msg.content }],
        }));
      const sysParts = input.messages.filter((m) => m.role === "system").map((m) => m.content);
      if (input.systemInstruction) sysParts.push(input.systemInstruction);
      const response = await params.fetchImpl(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          // Pass API key via header instead of query string to prevent URL/log exposure.
          "x-goog-api-key": params.apiKey,
        },
        redirect: "error",
        signal: combineSignal(input.signal, input.timeoutMs || DEFAULT_HTTP_TIMEOUT_MS),
        body: JSON.stringify({
          ...(sysParts.length > 0
            ? { system_instruction: { parts: [{ text: sysParts.join("\n\n") }] } }
            : {}),
          contents,
        }),
      });
      const rawBody = await readBoundedResponseText(response, MAX_UPSTREAM_RESPONSE_BYTES);
      if (!response.ok) {
        throw new Error(
          redactBridgeSecrets(`Gemini HTTP ${response.status}: ${rawBody.slice(0, 300)}`, params.secrets),
        );
      }
      const data = JSON.parse(rawBody) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        usageMetadata?: {
          promptTokenCount?: number;
          candidatesTokenCount?: number;
          totalTokenCount?: number;
          cachedContentTokenCount?: number;
        };
      };
      const text = (data.candidates?.[0]?.content?.parts ?? [])
        .map((p) => p.text ?? "")
        .join("");
      if (text) input.onDelta?.(text);
      return {
        text,
        modelLabel: model,
        durationMs: Date.now() - started,
        providerUsage: normalizeUsage({
          inputTokens: data.usageMetadata?.promptTokenCount,
          outputTokens: data.usageMetadata?.candidatesTokenCount,
          totalTokens: data.usageMetadata?.totalTokenCount,
          cachedInputTokens: data.usageMetadata?.cachedContentTokenCount,
        }),
      };
    },
  };
}

interface UpstreamStreamState {
  text: string;
  providerUsage: CompareProviderUsage | null;
  modelLabel: string;
}

function applyUpstreamSnapshot(
  snapshot: Record<string, unknown>,
  state: UpstreamStreamState,
): void {
  const snapUsage = snapshot.providerUsage as Record<string, unknown> | undefined;
  const maybeUsage = snapUsage ? normalizeUsage(snapUsage) : null;
  if (maybeUsage) {
    state.providerUsage = maybeUsage;
  }
  if (typeof snapshot.modelLabel === "string" && snapshot.modelLabel.length > 0) {
    state.modelLabel = snapshot.modelLabel;
  }
}

function applyUpstreamAgUiEvents(
  events: ReturnType<typeof parseAgUiSseChunk>["events"],
  state: UpstreamStreamState,
  onDelta: ProviderTurnInput["onDelta"],
  secrets: readonly string[],
): void {
  for (const event of events) {
    if (event.type === "TEXT_MESSAGE_CONTENT") {
      state.text += event.delta;
      onDelta?.(event.delta);
    } else if (event.type === "STATE_SNAPSHOT") {
      applyUpstreamSnapshot(event.snapshot, state);
    } else if (event.type === "RUN_ERROR") {
      throw new Error(redactBridgeSecrets(event.message, secrets));
    }
  }
}

async function consumeAgUiSseStream(
  body: ReadableStream<Uint8Array>,
  onDelta: ProviderTurnInput["onDelta"],
  secrets: readonly string[],
  defaultModel: string,
): Promise<UpstreamStreamState> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let totalBytes = 0;
  const state: UpstreamStreamState = {
    text: "",
    providerUsage: null,
    modelLabel: defaultModel,
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > MAX_UPSTREAM_RESPONSE_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error(`AG-UI upstream exceeded ${MAX_UPSTREAM_RESPONSE_BYTES} byte limit.`);
    }
    buffer += decoder.decode(value, { stream: true });
    const parsed = parseAgUiSseChunk(buffer);
    buffer = parsed.rest;
    applyUpstreamAgUiEvents(parsed.events, state, onDelta, secrets);
  }

  const tail = decoder.decode();
  if (tail) buffer += tail;
  if (buffer.trim().length > 0) {
    const finalParsed = parseAgUiSseChunk(`${buffer}\n\n`);
    applyUpstreamAgUiEvents(finalParsed.events, state, onDelta, secrets);
  }
  return state;
}

function createAgUiUpstreamAdapter(params: {
  endpointUrl: string;
  fetchImpl: typeof fetch;
  secrets: readonly string[];
}): CompareProviderAdapter {
  const validated = validateUpstreamAgUiUrl(params.endpointUrl);
  return {
    descriptor: {
      id: "ag-ui-upstream",
      label: `AG-UI (${validated.host})`,
      kind: "ag-ui-upstream",
      available: true,
      defaultModel: validated.host,
      models: [validated.host],
      transport: "ag-ui-sse",
      source: "cli-flag",
      readOnlyMode: "stateless-api",
      supportsModelSelect: false,
    },
    async runTurn(input) {
      const started = Date.now();
      const payload: AgUiRunInput = {
        threadId: input.threadId,
        runId: input.runId,
        messages: extractChatMessages(input.messages, input.systemInstruction),
      };
      const response = await params.fetchImpl(validated.toString(), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
        },
        redirect: "error",
        signal: combineSignal(input.signal, input.timeoutMs || DEFAULT_HTTP_TIMEOUT_MS),
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        const errBody = await readBoundedResponseText(response, MAX_UPSTREAM_RESPONSE_BYTES);
        throw new Error(
          redactBridgeSecrets(`AG-UI upstream HTTP ${response.status}: ${errBody.slice(0, 300)}`, params.secrets),
        );
      }
      if (!response.body) {
        throw new Error("AG-UI upstream returned an empty response body.");
      }
      const state = await consumeAgUiSseStream(
        response.body,
        input.onDelta,
        params.secrets,
        validated.host,
      );
      return {
        text: state.text,
        modelLabel: state.modelLabel,
        durationMs: Date.now() - started,
        providerUsage: state.providerUsage,
      };
    },
  };
}

export interface RunCliSubprocessOptions {
  binaryPath: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal: AbortSignal;
  secrets?: readonly string[];
  maxStreamBytes?: number;
  killGraceMs?: number;
  stdinText?: string;
  onDelta?: (delta: string) => void;
  platform?: NodeJS.Platform;
  nodeExecPath?: string;
}

function safeRemoveDir(dirPath: string): void {
  try {
    fs.rmSync(dirPath, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors on already-removed temp directories.
  }
}

/**
 * Runs a local CLI agent strictly with shell: false, an isolated temp cwd removed on exit,
 * static .cmd shim resolution on Windows, explicit timeout termination (SIGTERM -> SIGKILL),
 * and bounded stdout/stderr buffers.
 */
export async function runCliSubprocess(options: RunCliSubprocessOptions): Promise<string> {
  if (options.signal.aborted) {
    throw new Error("CLI execution aborted.");
  }

  const target = resolveExecutableForSpawn(options.binaryPath, {
    platform: options.platform,
    nodeExecPath: options.nodeExecPath,
  });
  const maxBytes = options.maxStreamBytes ?? MAX_CLI_STREAM_BYTES;
  const secrets = options.secrets ?? [];
  const killGraceMs = options.killGraceMs ?? 2_000;
  const tempCwd = fs.mkdtempSync(path.join(os.tmpdir(), "pacehelm-compare-cli-"));
  fs.chmodSync(tempCwd, 0o700);

  try {
    return await new Promise<string>((resolve, reject) => {
      let settled = false;
      let terminating = false;
      let stdoutBytes = 0;
      let stderrBytes = 0;
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let killTimer: ReturnType<typeof setTimeout> | null = null;
      let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

      const streamRedactor = options.onDelta
        ? createStreamingSecretRedactor(secrets, options.onDelta)
        : null;

      const child = spawn(target.command, [...target.prefixArgs, ...options.args], {
        shell: false,
        cwd: tempCwd,
        env: options.env,
        stdio: options.stdinText !== undefined ? ["pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe"],
      });

      if (options.stdinText !== undefined && child.stdin) {
        child.stdin.on("error", () => {
          // Ignore broken pipe when child exits early without reading stdin.
        });
        child.stdin.end(options.stdinText, "utf8");
      }

      const clearKillTimer = () => {
        if (killTimer) {
          clearTimeout(killTimer);
          killTimer = null;
        }
      };

      const cleanupPendingTimers = () => {
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        options.signal.removeEventListener("abort", onAbort);
      };

      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanupPendingTimers();
        reject(err);
      };

      const terminateChild = (reason: string) => {
        if (!terminating) {
          terminating = true;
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
          }, killGraceMs);
          killTimer.unref?.();
        }
        finishReject(new Error(redactBridgeSecrets(reason, secrets)));
      };

      const onAbort = () => {
        terminateChild("CLI execution aborted.");
      };

      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });

      timeoutTimer = setTimeout(() => {
        terminateChild(`CLI execution timed out after ${options.timeoutMs}ms.`);
      }, options.timeoutMs);
      timeoutTimer.unref?.();

      const onStreamChunk = (chunks: Buffer[], isStdout: boolean) => (chunk: Buffer) => {
        if (isStdout) {
          stdoutBytes += chunk.byteLength;
          if (stdoutBytes > maxBytes) {
            terminateChild(`CLI stdout exceeded ${maxBytes} byte limit.`);
            return;
          }
          streamRedactor?.push(chunk.toString("utf8"));
        } else {
          stderrBytes += chunk.byteLength;
          if (stderrBytes > maxBytes) {
            terminateChild(`CLI stderr exceeded ${maxBytes} byte limit.`);
            return;
          }
        }
        chunks.push(chunk);
      };

      child.stdout?.on("data", onStreamChunk(stdoutChunks, true));
      child.stderr?.on("data", onStreamChunk(stderrChunks, false));

      child.once("exit", clearKillTimer);

      child.on("error", (err) => {
        clearKillTimer();
        finishReject(new Error(redactBridgeSecrets(`CLI launch failed: ${err.message}`, secrets)));
      });

      child.on("close", (code, sig) => {
        clearKillTimer();
        safeRemoveDir(tempCwd);
        if (settled) return;
        settled = true;
        cleanupPendingTimers();
        const stdoutText = Buffer.concat(stdoutChunks).toString("utf8").trim();
        const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();
        if (code === 0) {
          streamRedactor?.flush();
          resolve(redactBridgeSecrets(stdoutText, secrets));
          return;
        }
        const detail = stderrText || stdoutText || `exit code ${code ?? sig ?? "unknown"}`;
        reject(new Error(redactBridgeSecrets(`CLI failed: ${detail.slice(0, 300)}`, secrets)));
      });
    });
  } finally {
    safeRemoveDir(tempCwd);
  }
}

function createCliAdapter(params: {
  id: string;
  label: string;
  binaryPath: string;
  sourceEnv: NodeJS.ProcessEnv;
  authEnvKeys: readonly string[];
  buildArgs: (prompt: string, model: string | undefined) => readonly string[];
  stdinPrompt?: boolean;
  timeoutMs: number;
  secrets: readonly string[];
  source: CompareProviderSource;
  readOnlyMode: CompareProviderReadOnlyMode;
  available?: boolean;
  unavailableReason?: string;
  defaultModel?: string;
  models?: readonly string[];
  platform?: NodeJS.Platform;
}): CompareProviderAdapter {
  const defaultModel = params.defaultModel ?? params.id;
  const models = params.models && params.models.length > 0 ? params.models : [defaultModel];
  const available = params.available ?? true;
  const descriptor: CompareProviderDescriptor = {
    id: params.id,
    label: params.label,
    kind: "cli-agent",
    available,
    defaultModel,
    models,
    transport: "cli-oneshot",
    source: params.source,
    readOnlyMode: params.readOnlyMode,
    supportsModelSelect: models.length > 1,
    ...(params.unavailableReason ? { unavailableReason: params.unavailableReason } : {}),
  };

  if (!available) {
    return createUnavailableAdapter(descriptor);
  }

  return {
    descriptor,
    async runTurn(input) {
      const started = Date.now();
      const requestedModel = assertValidRequestedModel(input.model);
      const effectiveModel = requestedModel && requestedModel !== params.id ? requestedModel : undefined;
      const prompt = buildCliPrompt(input.messages, input.systemInstruction);
      const output = await runCliSubprocess({
        binaryPath: params.binaryPath,
        args: params.buildArgs(prompt, effectiveModel),
        env: buildMinimalCliEnv(params.sourceEnv, params.authEnvKeys),
        timeoutMs: input.timeoutMs || params.timeoutMs,
        signal: input.signal,
        secrets: params.secrets,
        ...(params.stdinPrompt ? { stdinText: prompt } : {}),
        ...(input.onDelta ? { onDelta: input.onDelta } : {}),
        platform: params.platform,
      });
      return {
        text: output,
        modelLabel: effectiveModel ?? defaultModel,
        durationMs: Date.now() - started,
        providerUsage: null,
      };
    },
  };
}

function createAcpAdapter(params: {
  id: string;
  label: string;
  binaryPath: string;
  args: readonly string[];
  sourceEnv: NodeJS.ProcessEnv;
  authEnvKeys: readonly string[];
  timeoutMs: number;
  secrets: readonly string[];
  source: CompareProviderSource;
  defaultModel?: string;
  models?: readonly string[];
  platform?: NodeJS.Platform;
}): CompareProviderAdapter {
  const defaultModel = params.defaultModel ?? params.id;
  const models = params.models && params.models.length > 0 ? params.models : [defaultModel];
  return {
    descriptor: {
      id: params.id,
      label: params.label,
      kind: "cli-agent",
      available: true,
      defaultModel,
      models,
      transport: "acp-stdio",
      source: params.source,
      readOnlyMode: "enforced",
      supportsModelSelect: models.length > 1,
    },
    async runTurn(input) {
      const started = Date.now();
      const requestedModel = assertValidRequestedModel(input.model);
      const effectiveModel = requestedModel && requestedModel !== params.id ? requestedModel : undefined;
      const prompt = buildCliPrompt(input.messages, input.systemInstruction);
      const result = await runAcpPrompt({
        binaryPath: params.binaryPath,
        args: params.args,
        env: buildMinimalCliEnv(params.sourceEnv, params.authEnvKeys),
        prompt,
        ...(effectiveModel ? { model: effectiveModel } : {}),
        timeoutMs: input.timeoutMs || params.timeoutMs,
        signal: input.signal,
        secrets: params.secrets,
        onDelta: input.onDelta,
        platform: params.platform,
      });
      return {
        text: result.text,
        modelLabel: result.modelLabel ?? effectiveModel ?? defaultModel,
        durationMs: Date.now() - started,
        providerUsage: null,
      };
    },
  };
}

interface DetectionContext {
  options: DetectLocalProvidersOptions;
  env: NodeJS.ProcessEnv;
  fetchImpl: typeof fetch;
  cliTimeoutMs: number;
  probeTimeoutMs: number;
  discoveryOpts: ExecutableDiscoveryOptions;
  secretValues: string[];
  adapters: CompareProviderAdapter[];
  seenIds: Set<string>;
  seenRealpaths: Set<string>;
}

function createDetectionContext(options: DetectLocalProvidersOptions): DetectionContext {
  const env = options.env ?? process.env;
  const secretValues: string[] = [...extractProxyCredentialSecrets(env)];
  const discoveryOpts: ExecutableDiscoveryOptions = {
    env,
    platform: options.platform ?? process.platform,
    execPath: options.execPath ?? process.execPath,
    scanCommonDirs: options.scanCommonDirs ?? (options.env === undefined),
    extraBinDirs: options.extraBinDirs,
  };
  return {
    options,
    env,
    fetchImpl: options.fetchImpl ?? globalThis.fetch,
    cliTimeoutMs: options.cliTimeoutMs ?? DEFAULT_CLI_TIMEOUT_MS,
    probeTimeoutMs: options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
    discoveryOpts,
    secretValues,
    adapters: [],
    seenIds: new Set(),
    seenRealpaths: new Set(),
  };
}

function registerAdapter(
  ctx: DetectionContext,
  adapter: CompareProviderAdapter,
  realpath?: string,
): boolean {
  if (ctx.seenIds.has(adapter.descriptor.id)) return false;
  if (realpath && ctx.seenRealpaths.has(realpath)) return false;
  ctx.seenIds.add(adapter.descriptor.id);
  if (realpath) ctx.seenRealpaths.add(realpath);
  ctx.adapters.push(adapter);
  return true;
}

function buildConfigArgs(
  cfg: Extract<CompareConfigProvider, { type: "cli" }>,
  prompt: string,
  model: string | undefined,
): string[] {
  let replacedModel = false;
  const out = cfg.argsTemplate.map((slot) => {
    let next = slot;
    if (cfg.promptMode !== "stdin" && next.includes("{{prompt}}")) {
      next = next.replaceAll("{{prompt}}", prompt);
    }
    if (next.includes("{{model}}")) {
      replacedModel = true;
      next = next.replaceAll("{{model}}", model ?? cfg.defaultModel ?? "");
    }
    return next;
  });
  if (cfg.modelFlag && model && !replacedModel) {
    const sepIdx = out.indexOf("--");
    if (sepIdx !== -1) {
      out.splice(sepIdx, 0, cfg.modelFlag, model);
    } else {
      out.push(cfg.modelFlag, model);
    }
  }
  return out;
}

function registerConfigProviderSync(
  ctx: DetectionContext,
  cfg: CompareConfigProvider,
): void {
  if (cfg.type === "openai-compatible") {
    const apiKey = cfg.apiKeyEnv ? addUniqueSecret(ctx.secretValues, ctx.env[cfg.apiKeyEnv]) : undefined;
    const models = cfg.models && cfg.models.length > 0
      ? cfg.models
      : cfg.defaultModel
        ? [cfg.defaultModel]
        : ["default"];
    const defaultModel = cfg.defaultModel ?? models[0];
    registerAdapter(
      ctx,
      createOpenAiCompatibleAdapter({
        id: cfg.id,
        label: cfg.label,
        kind: "openai-compatible",
        baseUrl: cfg.baseUrl,
        apiKey,
        defaultModel,
        models,
        fetchImpl: ctx.fetchImpl,
        secrets: ctx.secretValues,
        source: "config",
        supportsModelSelect: models.length > 1,
      }),
    );
    return;
  }

  const found = findExecutable(cfg.command, ctx.discoveryOpts);
  if (!found) {
    registerAdapter(
      ctx,
      createUnavailableAdapter({
        id: cfg.id,
        label: cfg.label,
        kind: "cli-agent",
        available: false,
        defaultModel: cfg.defaultModel ?? cfg.id,
        models: cfg.models ?? [cfg.defaultModel ?? cfg.id],
        transport: cfg.type === "acp" ? "acp-stdio" : "cli-oneshot",
        source: "config",
        readOnlyMode: cfg.type === "acp" ? "enforced" : cfg.readOnlyMode,
        unavailableReason: "Configured executable not found on host.",
      }),
    );
    return;
  }

  const envKeys = cfg.envKeys ?? [];
  trackEnvKeysAsSecrets(ctx.env, envKeys, ctx.secretValues);

  if (cfg.type === "acp") {
    registerAdapter(
      ctx,
      createAcpAdapter({
        id: cfg.id,
        label: cfg.label,
        binaryPath: found.path,
        args: cfg.args ?? [],
        sourceEnv: ctx.env,
        authEnvKeys: envKeys,
        timeoutMs: ctx.cliTimeoutMs,
        secrets: ctx.secretValues,
        source: "config",
        defaultModel: cfg.defaultModel,
        models: cfg.models,
        platform: ctx.discoveryOpts.platform,
      }),
      found.realpath,
    );
    return;
  }

  const unlocked =
    cfg.readOnlyMode === "enforced" ||
    Boolean(cfg.allowNonReadOnly || ctx.options.allowNonReadOnlyCli);
  registerAdapter(
    ctx,
    createCliAdapter({
      id: cfg.id,
      label: cfg.label,
      binaryPath: found.path,
      sourceEnv: ctx.env,
      authEnvKeys: envKeys,
      buildArgs: (prompt, model) => buildConfigArgs(cfg, prompt, model),
      stdinPrompt: cfg.promptMode === "stdin",
      timeoutMs: ctx.cliTimeoutMs,
      secrets: ctx.secretValues,
      source: "config",
      readOnlyMode: cfg.readOnlyMode,
      available: unlocked,
      unavailableReason: unlocked ? undefined : LOCKED_CLI_REASON,
      defaultModel: cfg.defaultModel,
      models: cfg.models,
      platform: ctx.discoveryOpts.platform,
    }),
    found.realpath,
  );
}

async function registerConfigProvidersAsync(ctx: DetectionContext): Promise<void> {
  const cfg = loadCompareConfig({
    configPath: ctx.options.configPath,
    env: ctx.env,
    platform: ctx.discoveryOpts.platform,
  });
  if (!cfg) return;

  for (const provider of cfg.providers) {
    if (provider.type === "openai-compatible" && provider.discoverModels) {
      const apiKey = provider.apiKeyEnv
        ? addUniqueSecret(ctx.secretValues, ctx.env[provider.apiKeyEnv])
        : undefined;
      const modelsUrl = `${trimTrailingSlashes(provider.baseUrl)}/models`;
      const probe = await probeOpenAiModels({
        modelsUrl,
        apiKey,
        fetchImpl: ctx.fetchImpl,
        timeoutMs: ctx.probeTimeoutMs,
      });
      const fallbackModels = provider.models && provider.models.length > 0
        ? provider.models
        : provider.defaultModel
          ? [provider.defaultModel]
          : [];
      const models = probe.models.length > 0 ? probe.models : fallbackModels;
      if (models.length === 0) {
        registerAdapter(
          ctx,
          createUnavailableAdapter({
            id: provider.id,
            label: provider.label,
            kind: "openai-compatible",
            available: false,
            defaultModel: provider.defaultModel ?? "none",
            models: [],
            transport: "http",
            source: "config",
            readOnlyMode: "stateless-api",
            supportsModelSelect: false,
            unavailableReason: probe.reachable
              ? "No models reported by endpoint."
              : "Configured endpoint is unreachable.",
          }),
        );
        continue;
      }
      const defaultModel =
        provider.defaultModel && models.includes(provider.defaultModel)
          ? provider.defaultModel
          : models[0];
      registerAdapter(
        ctx,
        createOpenAiCompatibleAdapter({
          id: provider.id,
          label: provider.label,
          kind: "openai-compatible",
          baseUrl: provider.baseUrl,
          apiKey,
          defaultModel,
          models,
          fetchImpl: ctx.fetchImpl,
          secrets: ctx.secretValues,
          source: "config",
          supportsModelSelect: models.length > 1,
        }),
      );
      continue;
    }
    registerConfigProviderSync(ctx, provider);
  }
}

function registerExplicitAcpSpecs(ctx: DetectionContext): void {
  for (const spec of ctx.options.acpSpecs ?? []) {
    const found = findExecutable(spec.binary, ctx.discoveryOpts);
    if (!found) {
      registerAdapter(
        ctx,
        createUnavailableAdapter({
          id: spec.id,
          label: `ACP (${spec.id})`,
          kind: "cli-agent",
          available: false,
          defaultModel: spec.id,
          models: [spec.id],
          transport: "acp-stdio",
          source: "cli-flag",
          readOnlyMode: "enforced",
          unavailableReason: "Specified ACP executable not found on host.",
        }),
      );
      continue;
    }
    registerAdapter(
      ctx,
      createAcpAdapter({
        id: spec.id,
        label: `ACP (${spec.id})`,
        binaryPath: found.path,
        args: [],
        sourceEnv: ctx.env,
        authEnvKeys: [],
        timeoutMs: ctx.cliTimeoutMs,
        secrets: ctx.secretValues,
        source: "cli-flag",
        platform: ctx.discoveryOpts.platform,
      }),
      found.realpath,
    );
  }
}

function registerApiAdapters(ctx: DetectionContext): void {
  const { env, fetchImpl, secretValues } = ctx;
  const openaiKey = addUniqueSecret(secretValues, env.OPENAI_API_KEY);
  if (openaiKey) {
    const rawOpenAiBase = env.OPENAI_BASE_URL?.trim();
    const baseUrl = rawOpenAiBase
      ? validateUpstreamAgUiUrl(rawOpenAiBase).toString()
      : "https://api.openai.com/v1";
    const model = env.OPENAI_MODEL ?? "gpt-4.1-mini";
    registerAdapter(
      ctx,
      createOpenAiCompatibleAdapter({
        id: "openai",
        label: "OpenAI API",
        kind: "openai-compatible",
        baseUrl,
        apiKey: openaiKey,
        defaultModel: model,
        models: [model],
        fetchImpl,
        secrets: secretValues,
        source: "env-api-key",
        supportsModelSelect: false,
      }),
    );
  }

  const anthropicKey = addUniqueSecret(secretValues, env.ANTHROPIC_API_KEY);
  if (anthropicKey) {
    registerAdapter(
      ctx,
      createAnthropicAdapter({
        apiKey: anthropicKey,
        defaultModel: env.ANTHROPIC_MODEL ?? "claude-sonnet-4-20250514",
        fetchImpl,
        secrets: secretValues,
      }),
    );
  }

  const geminiKey = addUniqueSecret(secretValues, env.GEMINI_API_KEY ?? env.GOOGLE_API_KEY);
  if (geminiKey) {
    registerAdapter(
      ctx,
      createGeminiAdapter({
        apiKey: geminiKey,
        defaultModel: env.GEMINI_MODEL ?? "gemini-2.5-flash",
        fetchImpl,
        secrets: secretValues,
      }),
    );
  }

  const openRouterKey = addUniqueSecret(secretValues, env.OPENROUTER_API_KEY);
  if (openRouterKey) {
    const model = env.OPENROUTER_MODEL ?? "openai/gpt-4.1-mini";
    registerAdapter(
      ctx,
      createOpenAiCompatibleAdapter({
        id: "openrouter",
        label: "OpenRouter API",
        kind: "openai-compatible",
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: openRouterKey,
        defaultModel: model,
        models: [model],
        fetchImpl,
        secrets: secretValues,
        source: "env-api-key",
        supportsModelSelect: false,
      }),
    );
  }

  const compatBaseUrl = env.OPENAI_COMPAT_BASE_URL?.trim();
  const compatKey = addUniqueSecret(secretValues, env.OPENAI_COMPAT_API_KEY);
  if (compatBaseUrl && compatKey) {
    const validated = validateUpstreamAgUiUrl(compatBaseUrl);
    const model = env.OPENAI_COMPAT_MODEL ?? "default";
    registerAdapter(
      ctx,
      createOpenAiCompatibleAdapter({
        id: "openai-compatible",
        label: `OpenAI-compatible (${validated.host})`,
        kind: "openai-compatible",
        baseUrl: validated.toString(),
        apiKey: compatKey,
        defaultModel: model,
        models: [model],
        fetchImpl,
        secrets: secretValues,
        source: "env-api-key",
        supportsModelSelect: false,
      }),
    );
  }
}

function normalizeHostUrl(raw: string): URL {
  return validateUpstreamAgUiUrl(raw.includes("://") ? raw : `http://${raw}`);
}

function buildModelsEndpointFromBase(rawUrl: string): { baseUrl: string; modelsUrl: string } {
  const validated = normalizeHostUrl(rawUrl);
  const trimmed = trimTrailingSlashes(validated.toString());
  if (trimmed.endsWith("/models")) {
    return { baseUrl: trimTrailingSlashes(trimmed.slice(0, -"/models".length)), modelsUrl: trimmed };
  }
  if (trimmed.endsWith("/v1")) {
    return { baseUrl: trimmed, modelsUrl: `${trimmed}/models` };
  }
  return { baseUrl: `${trimmed}/v1`, modelsUrl: `${trimmed}/v1/models` };
}

function registerOllamaAdapterSync(ctx: DetectionContext): void {
  const { ollamaUrl } = ctx.options;
  const { env, fetchImpl, secretValues } = ctx;
  if (!ollamaUrl && !env.OLLAMA_HOST) return;
  const rawOllama = ollamaUrl ?? env.OLLAMA_HOST ?? DEFAULT_OLLAMA_URL;
  const validatedOllama = normalizeHostUrl(rawOllama);
  const model = env.OLLAMA_MODEL ?? "llama3.2";
  registerAdapter(
    ctx,
    createOpenAiCompatibleAdapter({
      id: "ollama",
      label: "Ollama (local)",
      kind: "ollama",
      baseUrl: `${validatedOllama.origin}/v1`,
      defaultModel: model,
      models: [model],
      fetchImpl,
      secrets: secretValues,
      source: "detected-runtime",
      supportsModelSelect: false,
    }),
  );
}

async function registerLocalRuntimesAsync(ctx: DetectionContext): Promise<void> {
  const shouldProbe = ctx.options.autoProbeLocal !== false;
  const explicitOllama = ctx.options.ollamaUrl?.trim() || ctx.env.OLLAMA_HOST?.trim() || undefined;
  const explicitLmStudio = ctx.env.LM_STUDIO_HOST?.trim() || undefined;
  const explicitLlamaServer = ctx.env.LLAMA_SERVER_URL?.trim() || undefined;
  const explicitVllm = ctx.env.VLLM_BASE_URL?.trim() || undefined;

  if (!shouldProbe) {
    registerOllamaAdapterSync(ctx);
    return;
  }

  const ollamaTarget = normalizeHostUrl(explicitOllama ?? DEFAULT_OLLAMA_URL);
  const lmStudioTarget = normalizeHostUrl(explicitLmStudio ?? DEFAULT_LM_STUDIO_URL);

  const tasks: Array<Promise<void>> = [
    (async () => {
      const probe = await probeOllamaModels({
        baseUrl: ollamaTarget.origin,
        fetchImpl: ctx.fetchImpl,
        timeoutMs: ctx.probeTimeoutMs,
      });
      if (!probe.reachable) {
        if (explicitOllama) {
          registerAdapter(
            ctx,
            createUnavailableAdapter({
              id: "ollama",
              label: "Ollama (local)",
              kind: "ollama",
              available: false,
              defaultModel: ctx.env.OLLAMA_MODEL ?? "none",
              models: [],
              transport: "http",
              source: "detected-runtime",
              readOnlyMode: "stateless-api",
              supportsModelSelect: false,
              unavailableReason: "Local Ollama server is unreachable.",
            }),
          );
        }
        return;
      }
      if (probe.models.length === 0) {
        registerAdapter(
          ctx,
          createUnavailableAdapter({
            id: "ollama",
            label: "Ollama (local)",
            kind: "ollama",
            available: false,
            defaultModel: "none",
            models: [],
            transport: "http",
            source: "detected-runtime",
            readOnlyMode: "stateless-api",
            supportsModelSelect: false,
            unavailableReason: "No models pulled (run ollama pull <model>).",
          }),
        );
        return;
      }
      const preferred = ctx.env.OLLAMA_MODEL?.trim();
      const defaultModel = preferred && probe.models.includes(preferred) ? preferred : probe.models[0];
      registerAdapter(
        ctx,
        createOpenAiCompatibleAdapter({
          id: "ollama",
          label: "Ollama (local)",
          kind: "ollama",
          baseUrl: `${ollamaTarget.origin}/v1`,
          defaultModel,
          models: probe.models,
          fetchImpl: ctx.fetchImpl,
          secrets: ctx.secretValues,
          source: "detected-runtime",
          supportsModelSelect: probe.models.length > 1,
        }),
      );
    })(),
    (async () => {
      const probe = await probeOpenAiModels({
        modelsUrl: `${lmStudioTarget.origin}/v1/models`,
        fetchImpl: ctx.fetchImpl,
        timeoutMs: ctx.probeTimeoutMs,
      });
      if (!probe.reachable) {
        if (explicitLmStudio) {
          registerAdapter(
            ctx,
            createUnavailableAdapter({
              id: "lm-studio",
              label: "LM Studio (local)",
              kind: "openai-compatible",
              available: false,
              defaultModel: "none",
              models: [],
              transport: "http",
              source: "detected-runtime",
              readOnlyMode: "stateless-api",
              supportsModelSelect: false,
              unavailableReason: "Local LM Studio server is unreachable.",
            }),
          );
        }
        return;
      }
      if (probe.models.length === 0) {
        registerAdapter(
          ctx,
          createUnavailableAdapter({
            id: "lm-studio",
            label: "LM Studio (local)",
            kind: "openai-compatible",
            available: false,
            defaultModel: "none",
            models: [],
            transport: "http",
            source: "detected-runtime",
            readOnlyMode: "stateless-api",
            supportsModelSelect: false,
            unavailableReason: "No models loaded in LM Studio.",
          }),
        );
        return;
      }
      registerAdapter(
        ctx,
        createOpenAiCompatibleAdapter({
          id: "lm-studio",
          label: "LM Studio (local)",
          kind: "openai-compatible",
          baseUrl: `${lmStudioTarget.origin}/v1`,
          defaultModel: probe.models[0],
          models: probe.models,
          fetchImpl: ctx.fetchImpl,
          secrets: ctx.secretValues,
          source: "detected-runtime",
          supportsModelSelect: probe.models.length > 1,
        }),
      );
    })(),
  ];

  // Explicit opt-in only for llama-server / vLLM — never blind scan ports 8080/8000.
  for (const [id, label, rawUrl] of [
    ["llama-server", "llama.cpp server (local)", explicitLlamaServer],
    ["vllm", "vLLM (local)", explicitVllm],
  ] as const) {
    if (!rawUrl) continue;
    const { baseUrl, modelsUrl } = buildModelsEndpointFromBase(rawUrl);
    tasks.push(
      (async () => {
        const probe = await probeOpenAiModels({
          modelsUrl,
          fetchImpl: ctx.fetchImpl,
          timeoutMs: ctx.probeTimeoutMs,
        });
        if (!probe.reachable || probe.models.length === 0) {
          registerAdapter(
            ctx,
            createUnavailableAdapter({
              id,
              label,
              kind: "openai-compatible",
              available: false,
              defaultModel: "none",
              models: [],
              transport: "http",
              source: "detected-runtime",
              readOnlyMode: "stateless-api",
              supportsModelSelect: false,
              unavailableReason: probe.reachable
                ? `No models reported by ${label}.`
                : `${label} is unreachable.`,
            }),
          );
          return;
        }
        registerAdapter(
          ctx,
          createOpenAiCompatibleAdapter({
            id,
            label,
            kind: "openai-compatible",
            baseUrl,
            defaultModel: probe.models[0],
            models: probe.models,
            fetchImpl: ctx.fetchImpl,
            secrets: ctx.secretValues,
            source: "detected-runtime",
            supportsModelSelect: probe.models.length > 1,
          }),
        );
      })(),
    );
  }

  await Promise.all(tasks);
}

function resolveBuiltinCli(
  ctx: DetectionContext,
  key: BuiltinCliKey,
  binaryNames: readonly string[],
): DiscoveredExecutable | null {
  const overrides = ctx.options.cliBinaryOverrides;
  if (overrides && key in overrides) {
    const val = overrides[key];
    if (!val) return null;
    try {
      return { path: val, realpath: fs.realpathSync(val) };
    } catch {
      return { path: val, realpath: val };
    }
  }
  for (const name of binaryNames) {
    const found = findExecutable(name, ctx.discoveryOpts);
    if (found) return found;
  }
  return null;
}

interface NativeCliSpec {
  key: BuiltinCliKey;
  id: string;
  label: string;
  binaries: readonly string[];
  authEnvKeys: readonly string[];
  buildArgs: (prompt: string, model: string | undefined) => readonly string[];
}

const NATIVE_READONLY_CLI_SPECS: readonly NativeCliSpec[] = [
  {
    key: "claude",
    id: "claude-cli",
    label: "Claude CLI (read-only)",
    binaries: ["claude"],
    authEnvKeys: ["ANTHROPIC_API_KEY"],
    buildArgs: (prompt, model) => [
      "-p",
      "--output-format",
      "text",
      "--permission-mode",
      "plan",
      ...(model ? ["--model", model] : []),
      "--",
      prompt,
    ],
  },
  {
    key: "codex",
    id: "codex-cli",
    label: "Codex CLI (read-only)",
    binaries: ["codex"],
    authEnvKeys: ["OPENAI_API_KEY"],
    buildArgs: (prompt, model) => [
      "exec",
      "--sandbox",
      "read-only",
      "--skip-git-repo-check",
      ...(model ? ["-m", model] : []),
      "--",
      prompt,
    ],
  },
  {
    key: "gemini",
    id: "gemini-cli",
    label: "Gemini CLI (read-only)",
    binaries: ["gemini"],
    authEnvKeys: ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_CLOUD_PROJECT", "GEMINI_CLI_HOME"],
    buildArgs: (prompt, model) => [
      ...(model ? ["-m", model] : []),
      "--approval-mode",
      "plan",
      "-p",
      prompt,
    ],
  },
  {
    key: "qwen",
    id: "qwen-cli",
    label: "Qwen CLI (read-only)",
    binaries: ["qwen"],
    authEnvKeys: ["OPENAI_API_KEY", "DASHSCOPE_API_KEY", "QWEN_API_KEY"],
    buildArgs: (prompt, model) => [
      ...(model ? ["-m", model] : []),
      "--approval-mode",
      "plan",
      "-p",
      prompt,
    ],
  },
  {
    key: "kimi",
    id: "kimi-cli",
    label: "Kimi CLI (read-only)",
    binaries: ["kimi"],
    authEnvKeys: ["MOONSHOT_API_KEY", "KIMI_API_KEY"],
    buildArgs: (prompt, model) => [
      ...(model ? ["-m", model] : []),
      "--plan",
      "-p",
      prompt,
    ],
  },
  {
    key: "cursor",
    id: "cursor-cli",
    label: "Cursor CLI (read-only)",
    binaries: ["cursor-agent"],
    authEnvKeys: ["CURSOR_API_KEY"],
    buildArgs: (prompt, model) => [
      "-p",
      "--mode=plan",
      "--output-format",
      "text",
      ...(model ? ["--model", model] : []),
      "--",
      prompt,
    ],
  },
  {
    key: "aider",
    id: "aider-cli",
    label: "Aider CLI (read-only)",
    binaries: ["aider"],
    authEnvKeys: ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY"],
    buildArgs: (prompt, model) => [
      "--chat-mode",
      "ask",
      "--no-git",
      "--no-auto-commits",
      "--yes",
      ...(model ? ["--model", model] : []),
      "--message",
      prompt,
    ],
  },
];

interface BuiltinAcpCliSpec {
  key: BuiltinCliKey;
  id: string;
  label: string;
  binary: string;
  args: readonly string[];
  authEnvKeys: readonly string[];
}

const BUILTIN_ACP_CLI_SPECS: readonly BuiltinAcpCliSpec[] = [
  {
    key: "opencode",
    id: "opencode-acp",
    label: "OpenCode CLI (ACP read-only)",
    binary: "opencode",
    args: ["acp"],
    authEnvKeys: ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY", "OPENCODE_API_KEY"],
  },
  {
    key: "copilot",
    id: "copilot-acp",
    label: "Copilot CLI (ACP read-only)",
    binary: "copilot",
    args: ["--acp", "--stdio"],
    authEnvKeys: ["GITHUB_TOKEN", "COPILOT_GITHUB_TOKEN", "GH_TOKEN"],
  },
  {
    key: "kiro",
    id: "kiro-acp",
    label: "Kiro CLI (ACP read-only)",
    binary: "kiro-cli",
    args: ["acp"],
    authEnvKeys: ["AWS_PROFILE", "AWS_REGION", "AWS_DEFAULT_REGION", "KIRO_API_KEY"],
  },
  {
    key: "goose",
    id: "goose-acp",
    label: "Goose CLI (ACP read-only)",
    binary: "goose",
    args: ["acp"],
    authEnvKeys: ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GOOGLE_API_KEY", "OPENROUTER_API_KEY", "GOOSE_PROVIDER", "GOOSE_MODEL"],
  },
];

function registerNativeCliSpec(
  ctx: DetectionContext,
  spec: NativeCliSpec,
  found: DiscoveredExecutable,
  skipRealpathDedup = false,
): void {
  trackEnvKeysAsSecrets(ctx.env, spec.authEnvKeys, ctx.secretValues);
  registerAdapter(
    ctx,
    createCliAdapter({
      id: spec.id,
      label: spec.label,
      binaryPath: found.path,
      sourceEnv: ctx.env,
      authEnvKeys: spec.authEnvKeys,
      buildArgs: spec.buildArgs,
      timeoutMs: ctx.cliTimeoutMs,
      secrets: ctx.secretValues,
      source: "detected-cli",
      readOnlyMode: "enforced",
      platform: ctx.discoveryOpts.platform,
    }),
    skipRealpathDedup ? undefined : found.realpath,
  );
}

function registerNonReadOnlyAmp(ctx: DetectionContext): void {
  const ampFound = resolveBuiltinCli(ctx, "amp", ["amp"]);
  if (!ampFound) return;
  const isOverride = Boolean(ctx.options.cliBinaryOverrides && "amp" in ctx.options.cliBinaryOverrides);
  const authEnvKeys = ["AMP_API_KEY"];
  trackEnvKeysAsSecrets(ctx.env, authEnvKeys, ctx.secretValues);
  const unlocked = Boolean(ctx.options.allowNonReadOnlyCli);
  registerAdapter(
    ctx,
    createCliAdapter({
      id: "amp-cli",
      label: "Amp CLI",
      binaryPath: ampFound.path,
      sourceEnv: ctx.env,
      authEnvKeys,
      buildArgs: (prompt) => ["-x", prompt],
      timeoutMs: ctx.cliTimeoutMs,
      secrets: ctx.secretValues,
      source: "detected-cli",
      readOnlyMode: "best-effort",
      available: unlocked,
      unavailableReason: unlocked ? undefined : LOCKED_CLI_REASON,
      platform: ctx.discoveryOpts.platform,
    }),
    isOverride ? undefined : ampFound.realpath,
  );
}

function registerBuiltinAcpClis(ctx: DetectionContext): void {
  for (const spec of BUILTIN_ACP_CLI_SPECS) {
    const found = resolveBuiltinCli(ctx, spec.key, [spec.binary]);
    if (!found) continue;
    const isOverride = Boolean(ctx.options.cliBinaryOverrides && spec.key in ctx.options.cliBinaryOverrides);
    trackEnvKeysAsSecrets(ctx.env, spec.authEnvKeys, ctx.secretValues);
    registerAdapter(
      ctx,
      createAcpAdapter({
        id: spec.id,
        label: spec.label,
        binaryPath: found.path,
        args: spec.args,
        sourceEnv: ctx.env,
        authEnvKeys: spec.authEnvKeys,
        timeoutMs: ctx.cliTimeoutMs,
        secrets: ctx.secretValues,
        source: "detected-cli",
        platform: ctx.discoveryOpts.platform,
      }),
      isOverride ? undefined : found.realpath,
    );
  }
}

function registerCliAdaptersSync(ctx: DetectionContext): void {
  for (const spec of NATIVE_READONLY_CLI_SPECS) {
    const found = resolveBuiltinCli(ctx, spec.key, spec.binaries);
    const isOverride = Boolean(ctx.options.cliBinaryOverrides && spec.key in ctx.options.cliBinaryOverrides);
    if (found) registerNativeCliSpec(ctx, spec, found, isOverride);
  }
  registerBuiltinAcpClis(ctx);
  registerNonReadOnlyAmp(ctx);
}

async function registerCliAdaptersAsync(ctx: DetectionContext): Promise<void> {
  const verifyFn =
    ctx.options.verifyAgentFingerprint ??
    ((binaryPath: string) => verifyCursorAgentFingerprint(binaryPath, ctx.env));

  for (const spec of NATIVE_READONLY_CLI_SPECS) {
    const isOverride = Boolean(ctx.options.cliBinaryOverrides && spec.key in ctx.options.cliBinaryOverrides);
    let found = resolveBuiltinCli(ctx, spec.key, spec.binaries);
    if (!found && spec.key === "cursor" && !isOverride) {
      const genericAgent = findExecutable("agent", ctx.discoveryOpts);
      if (genericAgent && (await verifyFn(genericAgent.path))) {
        found = genericAgent;
      }
    }
    if (found) registerNativeCliSpec(ctx, spec, found, isOverride);
  }
  registerBuiltinAcpClis(ctx);
  registerNonReadOnlyAmp(ctx);
}

/**
 * Synchronously discovers locally configured providers without probing network ports
 * or executing binaries, preserving backward compatibility.
 */
export function detectLocalProviders(
  options: DetectLocalProvidersOptions = {},
): DetectedProvidersResult {
  const ctx = createDetectionContext(options);

  if (options.agUiUrl) {
    registerAdapter(
      ctx,
      createAgUiUpstreamAdapter({
        endpointUrl: options.agUiUrl,
        fetchImpl: ctx.fetchImpl,
        secrets: ctx.secretValues,
      }),
    );
  }

  const cfg = loadCompareConfig({
    configPath: options.configPath,
    env: ctx.env,
    platform: ctx.discoveryOpts.platform,
  });
  if (cfg) {
    for (const provider of cfg.providers) {
      registerConfigProviderSync(ctx, provider);
    }
  }

  registerExplicitAcpSpecs(ctx);
  registerApiAdapters(ctx);
  registerOllamaAdapterSync(ctx);
  registerCliAdaptersSync(ctx);

  return {
    adapters: ctx.adapters,
    descriptors: ctx.adapters.map((adapter) => adapter.descriptor),
    secretValues: ctx.secretValues,
  };
}

/**
 * Asynchronously discovers local CLIs (including fingerprinted `agent`), host config,
 * API keys, and local model runtimes (Ollama & LM Studio; never blind-scanning 8080/8000).
 */
export async function detectLocalProvidersAsync(
  options: DetectLocalProvidersOptions = {},
): Promise<DetectedProvidersResult> {
  const ctx = createDetectionContext(options);

  if (options.agUiUrl) {
    registerAdapter(
      ctx,
      createAgUiUpstreamAdapter({
        endpointUrl: options.agUiUrl,
        fetchImpl: ctx.fetchImpl,
        secrets: ctx.secretValues,
      }),
    );
  }

  await registerConfigProvidersAsync(ctx);
  registerExplicitAcpSpecs(ctx);
  registerApiAdapters(ctx);
  await registerLocalRuntimesAsync(ctx);
  await registerCliAdaptersAsync(ctx);

  return {
    adapters: ctx.adapters,
    descriptors: ctx.adapters.map((adapter) => adapter.descriptor),
    secretValues: ctx.secretValues,
  };
}
