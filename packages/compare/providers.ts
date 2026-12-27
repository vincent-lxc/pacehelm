import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  PROVIDER_USAGE_SOURCE_NOTE,
  parseAgUiSseChunk,
  type AgUiMessage,
  type AgUiRunInput,
  type CompareProviderUsage,
} from "../ag-ui/events.ts";
import {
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

export interface CompareProviderDescriptor {
  id: string;
  label: string;
  kind: CompareProviderKind;
  available: boolean;
  defaultModel: string;
  models: readonly string[];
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

export interface DetectLocalProvidersOptions {
  env?: NodeJS.ProcessEnv;
  agUiUrl?: string;
  ollamaUrl?: string;
  fetchImpl?: typeof fetch;
  cliBinaryOverrides?: {
    claude?: string | null;
    codex?: string | null;
  };
  cliTimeoutMs?: number;
}

export interface DetectedProvidersResult {
  adapters: CompareProviderAdapter[];
  descriptors: CompareProviderDescriptor[];
  secretValues: string[];
}

const DEFAULT_HTTP_TIMEOUT_MS = 60_000;
const DEFAULT_CLI_TIMEOUT_MS = 90_000;
const DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434";
const MINIMAL_ENV_KEYS = ["PATH", "HOME", "USER", "LANG", "TERM", "TMPDIR", "NO_COLOR"] as const;

function buildMinimalCliEnv(
  sourceEnv: NodeJS.ProcessEnv,
  allowedExtraKeys: readonly string[],
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const key of MINIMAL_ENV_KEYS) {
    if (sourceEnv[key] !== undefined) out[key] = sourceEnv[key];
  }
  for (const key of allowedExtraKeys) {
    if (sourceEnv[key] !== undefined) out[key] = sourceEnv[key];
  }
  return out;
}

function findExecutableOnPath(binaryName: string, pathVar: string | undefined): string | null {
  if (!pathVar) return null;
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathVar.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, `${binaryName}${ext}`);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        if (fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        // Continue scanning PATH entries.
      }
    }
  }
  return null;
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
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
    },
    async runTurn(input) {
      const started = Date.now();
      const model = input.model ?? params.defaultModel;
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
      const rawBody = await readBoundedText(response, MAX_UPSTREAM_RESPONSE_BYTES);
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
    },
    async runTurn(input) {
      const started = Date.now();
      const model = input.model ?? params.defaultModel;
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
      const rawBody = await readBoundedText(response, MAX_UPSTREAM_RESPONSE_BYTES);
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
    },
    async runTurn(input) {
      const started = Date.now();
      const model = input.model ?? params.defaultModel;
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
      const rawBody = await readBoundedText(response, MAX_UPSTREAM_RESPONSE_BYTES);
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
        const errBody = await readBoundedText(response, MAX_UPSTREAM_RESPONSE_BYTES);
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
 * explicit timeout termination (SIGTERM -> SIGKILL), and bounded stdout/stderr buffers.
 */
export async function runCliSubprocess(options: RunCliSubprocessOptions): Promise<string> {
  if (options.signal.aborted) {
    throw new Error("CLI execution aborted.");
  }

  const maxBytes = options.maxStreamBytes ?? MAX_CLI_STREAM_BYTES;
  const secrets = options.secrets ?? [];
  const killGraceMs = options.killGraceMs ?? 2_000;
  const tempCwd = fs.mkdtempSync(path.join(os.tmpdir(), "pacehelm-compare-cli-"));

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

      const child = spawn(options.binaryPath, [...options.args], {
        shell: false,
        cwd: tempCwd,
        env: options.env,
        stdio: ["ignore", "pipe", "pipe"],
      });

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
  id: "claude-cli" | "codex-cli";
  label: string;
  binaryPath: string;
  sourceEnv: NodeJS.ProcessEnv;
  authEnvKeys: readonly string[];
  buildArgs: (prompt: string) => readonly string[];
  timeoutMs: number;
  secrets: readonly string[];
}): CompareProviderAdapter {
  return {
    descriptor: {
      id: params.id,
      label: params.label,
      kind: "cli-agent",
      available: true,
      defaultModel: params.id,
      models: [params.id],
    },
    async runTurn(input) {
      const started = Date.now();
      const prompt = buildCliPrompt(input.messages, input.systemInstruction);
      const output = await runCliSubprocess({
        binaryPath: params.binaryPath,
        args: params.buildArgs(prompt),
        env: buildMinimalCliEnv(params.sourceEnv, params.authEnvKeys),
        timeoutMs: input.timeoutMs || params.timeoutMs,
        signal: input.signal,
        secrets: params.secrets,
      });
      if (output) input.onDelta?.(output);
      return {
        text: output,
        modelLabel: params.id,
        durationMs: Date.now() - started,
        providerUsage: null,
      };
    },
  };
}

function trackOptionalSecret(
  value: string | undefined,
  secretValues: string[],
): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  secretValues.push(trimmed);
  return trimmed;
}

function registerApiAdapters(params: {
  env: NodeJS.ProcessEnv;
  fetchImpl: typeof fetch;
  secretValues: string[];
  adapters: CompareProviderAdapter[];
}): void {
  const { env, fetchImpl, secretValues, adapters } = params;
  const openaiKey = trackOptionalSecret(env.OPENAI_API_KEY, secretValues);
  if (openaiKey) {
    const rawOpenAiBase = env.OPENAI_BASE_URL?.trim();
    const baseUrl = rawOpenAiBase
      ? validateUpstreamAgUiUrl(rawOpenAiBase).toString()
      : "https://api.openai.com/v1";
    const model = env.OPENAI_MODEL ?? "gpt-4.1-mini";
    adapters.push(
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
      }),
    );
  }

  const anthropicKey = trackOptionalSecret(env.ANTHROPIC_API_KEY, secretValues);
  if (anthropicKey) {
    adapters.push(
      createAnthropicAdapter({
        apiKey: anthropicKey,
        defaultModel: env.ANTHROPIC_MODEL ?? "claude-sonnet-4-20250514",
        fetchImpl,
        secrets: secretValues,
      }),
    );
  }

  const geminiKey = trackOptionalSecret(env.GEMINI_API_KEY ?? env.GOOGLE_API_KEY, secretValues);
  if (geminiKey) {
    adapters.push(
      createGeminiAdapter({
        apiKey: geminiKey,
        defaultModel: env.GEMINI_MODEL ?? "gemini-2.5-flash",
        fetchImpl,
        secrets: secretValues,
      }),
    );
  }

  const openRouterKey = trackOptionalSecret(env.OPENROUTER_API_KEY, secretValues);
  if (openRouterKey) {
    const model = env.OPENROUTER_MODEL ?? "openai/gpt-4.1-mini";
    adapters.push(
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
      }),
    );
  }

  const compatBaseUrl = env.OPENAI_COMPAT_BASE_URL?.trim();
  const compatKey = trackOptionalSecret(env.OPENAI_COMPAT_API_KEY, secretValues);
  if (compatBaseUrl && compatKey) {
    const validated = validateUpstreamAgUiUrl(compatBaseUrl);
    const model = env.OPENAI_COMPAT_MODEL ?? "default";
    adapters.push(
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
      }),
    );
  }
}

function registerOllamaAdapter(params: {
  ollamaUrl?: string;
  env: NodeJS.ProcessEnv;
  fetchImpl: typeof fetch;
  secretValues: string[];
  adapters: CompareProviderAdapter[];
}): void {
  const { ollamaUrl, env, fetchImpl, secretValues, adapters } = params;
  if (!ollamaUrl && !env.OLLAMA_HOST) return;
  const rawOllama = ollamaUrl ?? env.OLLAMA_HOST ?? DEFAULT_OLLAMA_URL;
  const validatedOllama = validateUpstreamAgUiUrl(
    rawOllama.includes("://") ? rawOllama : `http://${rawOllama}`,
  );
  const model = env.OLLAMA_MODEL ?? "llama3.2";
  adapters.push(
    createOpenAiCompatibleAdapter({
      id: "ollama",
      label: "Ollama (local)",
      kind: "ollama",
      baseUrl: `${validatedOllama.origin}/v1`,
      defaultModel: model,
      models: [model],
      fetchImpl,
      secrets: secretValues,
    }),
  );
}

function resolveCliBinary(
  overrides: DetectLocalProvidersOptions["cliBinaryOverrides"],
  key: "claude" | "codex",
  pathVar: string | undefined,
): string | null {
  if (overrides && key in overrides) {
    return overrides[key] ?? null;
  }
  return findExecutableOnPath(key, pathVar);
}

function registerCliAdapters(params: {
  options: DetectLocalProvidersOptions;
  env: NodeJS.ProcessEnv;
  cliTimeoutMs: number;
  secretValues: string[];
  adapters: CompareProviderAdapter[];
}): void {
  const { options, env, cliTimeoutMs, secretValues, adapters } = params;
  const claudeBin = resolveCliBinary(options.cliBinaryOverrides, "claude", env.PATH);
  if (claudeBin) {
    adapters.push(
      createCliAdapter({
        id: "claude-cli",
        label: "Claude CLI (read-only)",
        binaryPath: claudeBin,
        sourceEnv: env,
        authEnvKeys: ["ANTHROPIC_API_KEY"],
        buildArgs: (prompt) => ["-p", "--output-format", "text", "--permission-mode", "plan", "--", prompt],
        timeoutMs: cliTimeoutMs,
        secrets: secretValues,
      }),
    );
  }

  const codexBin = resolveCliBinary(options.cliBinaryOverrides, "codex", env.PATH);
  if (codexBin) {
    adapters.push(
      createCliAdapter({
        id: "codex-cli",
        label: "Codex CLI (read-only)",
        binaryPath: codexBin,
        sourceEnv: env,
        authEnvKeys: ["OPENAI_API_KEY"],
        buildArgs: (prompt) => ["exec", "--sandbox", "read-only", "--skip-git-repo-check", "--", prompt],
        timeoutMs: cliTimeoutMs,
        secrets: secretValues,
      }),
    );
  }
}

/**
 * Discovers locally configured providers without exposing secret values in descriptors.
 */
export function detectLocalProviders(
  options: DetectLocalProvidersOptions = {},
): DetectedProvidersResult {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const cliTimeoutMs = options.cliTimeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;
  const secretValues: string[] = [];
  const adapters: CompareProviderAdapter[] = [];

  if (options.agUiUrl) {
    adapters.push(
      createAgUiUpstreamAdapter({
        endpointUrl: options.agUiUrl,
        fetchImpl,
        secrets: secretValues,
      }),
    );
  }

  registerApiAdapters({ env, fetchImpl, secretValues, adapters });
  registerOllamaAdapter({ ollamaUrl: options.ollamaUrl, env, fetchImpl, secretValues, adapters });
  registerCliAdapters({ options, env, cliTimeoutMs, secretValues, adapters });

  return {
    adapters,
    descriptors: adapters.map((adapter) => adapter.descriptor),
    secretValues,
  };
}
