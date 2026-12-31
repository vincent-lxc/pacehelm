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
  maxTokens?: number;
  signal: AbortSignal;
  timeoutMs: number;
  onDelta?: (delta: string) => void;
}

export interface ProviderTurnResult {
  text: string;
  modelLabel: string;
  durationMs: number;
  providerUsage: CompareProviderUsage | null;
  effortRequested?: string | null;
  effortApplied?: boolean;
  responseModel?: string | null;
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
const STREAM_CAP_SCALING_THRESHOLD_MS = 10_000;
const STREAM_TOTAL_CAP_MIN_MS = 240_000;
const STREAM_TOTAL_CAP_MAX_MS = 300_000;
const STREAM_TOTAL_CAP_MULTIPLIER = 4;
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

/**
 * Resolves dual-budget timeouts for upstream SSE streams:
 * an idle/stall watchdog resetting on every upstream chunk, and a total wall-clock cap.
 * Values below 10s scale proportionally so small unit-test timeouts stay fast.
 */
export function resolveStreamTimeoutBudgets(rawTimeoutMs: number | undefined): {
  idleTimeoutMs: number;
  totalTimeoutMs: number;
} {
  const idleTimeoutMs =
    typeof rawTimeoutMs === "number" && Number.isFinite(rawTimeoutMs) && rawTimeoutMs > 0
      ? rawTimeoutMs
      : DEFAULT_HTTP_TIMEOUT_MS;
  const totalTimeoutMs =
    idleTimeoutMs >= STREAM_CAP_SCALING_THRESHOLD_MS
      ? Math.min(
          Math.max(idleTimeoutMs * STREAM_TOTAL_CAP_MULTIPLIER, STREAM_TOTAL_CAP_MIN_MS),
          STREAM_TOTAL_CAP_MAX_MS,
        )
      : Math.max(1, idleTimeoutMs * STREAM_TOTAL_CAP_MULTIPLIER);
  return { idleTimeoutMs, totalTimeoutMs };
}

interface StreamBudgetController {
  readonly signal: AbortSignal;
  resetIdle: () => void;
  abortReasonError: () => Error | null;
  dispose: () => void;
}

function toAbortError(reason: unknown, fallbackMessage: string): Error {
  if (reason instanceof Error) return reason;
  if (typeof reason === "string" && reason.trim().length > 0) return new Error(reason);
  return new Error(fallbackMessage);
}

function createStreamBudgetController(
  parentSignal: AbortSignal,
  rawTimeoutMs: number,
  errorPrefix: string,
): StreamBudgetController {
  const { idleTimeoutMs, totalTimeoutMs } = resolveStreamTimeoutBudgets(rawTimeoutMs);
  const controller = new AbortController();
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let totalTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  let abortError: Error | null = null;

  const clearTimers = () => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (totalTimer !== null) {
      clearTimeout(totalTimer);
      totalTimer = null;
    }
  };

  const triggerAbort = (err: Error) => {
    if (abortError === null) abortError = err;
    clearTimers();
    if (!controller.signal.aborted) {
      controller.abort(err);
    }
  };

  if (parentSignal.aborted) {
    triggerAbort(toAbortError(parentSignal.reason, `${errorPrefix} request aborted.`));
    return {
      signal: controller.signal,
      resetIdle: () => {},
      abortReasonError: () => abortError,
      dispose: () => {
        disposed = true;
      },
    };
  }

  const onParentAbort = () => {
    triggerAbort(toAbortError(parentSignal.reason, `${errorPrefix} request aborted.`));
  };

  const armIdleTimer = () => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
    }
    idleTimer = setTimeout(() => {
      idleTimer = null;
      triggerAbort(
        new Error(`${errorPrefix} stream stalled after ${idleTimeoutMs}ms without upstream data.`),
      );
    }, idleTimeoutMs);
    idleTimer.unref?.();
  };

  parentSignal.addEventListener("abort", onParentAbort, { once: true });
  totalTimer = setTimeout(() => {
    totalTimer = null;
    triggerAbort(
      new Error(`${errorPrefix} stream exceeded total timeout of ${totalTimeoutMs}ms.`),
    );
  }, totalTimeoutMs);
  totalTimer.unref?.();
  armIdleTimer();

  return {
    signal: controller.signal,
    resetIdle() {
      if (disposed || controller.signal.aborted) return;
      armIdleTimer();
    },
    abortReasonError: () => abortError,
    dispose() {
      if (disposed) return;
      disposed = true;
      clearTimers();
      parentSignal.removeEventListener("abort", onParentAbort);
    },
  };
}

function awaitWithBudget<T>(
  promise: Promise<T>,
  budget: StreamBudgetController,
  onAbort?: () => void,
): Promise<T> {
  if (budget.signal.aborted) {
    onAbort?.();
    void promise.catch(() => {});
    return Promise.reject(budget.abortReasonError() ?? new Error("Request aborted."));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbortEvent = () => {
      if (settled) return;
      settled = true;
      onAbort?.();
      void promise.catch(() => {});
      reject(budget.abortReasonError() ?? new Error("Request aborted."));
    };
    budget.signal.addEventListener("abort", onAbortEvent, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        budget.signal.removeEventListener("abort", onAbortEvent);
        resolve(value);
      },
      (err: unknown) => {
        if (settled) return;
        settled = true;
        budget.signal.removeEventListener("abort", onAbortEvent);
        reject(budget.abortReasonError() ?? err);
      },
    );
  });
}

async function readBoundedTextWithBudget(
  response: Response,
  maxBytes: number,
  budget: StreamBudgetController | null,
): Promise<string> {
  if (!budget) {
    return readBoundedResponseText(response, maxBytes);
  }
  if (!response.body) {
    const text = await awaitWithBudget(response.text(), budget);
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`Upstream response exceeded ${maxBytes} byte limit.`);
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let cancelRequested = false;
  const cancelReader = () => {
    if (!cancelRequested) {
      cancelRequested = true;
      void reader.cancel().catch(() => {});
    }
  };
  try {
    while (true) {
      const { done, value } = await awaitWithBudget(reader.read(), budget, cancelReader);
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      budget.resetIdle();
      total += value.byteLength;
      if (total > maxBytes) {
        cancelRequested = true;
        await reader.cancel().catch(() => {});
        throw new Error(`Upstream response exceeded ${maxBytes} byte limit.`);
      }
      chunks.push(value);
    }
  } catch (err) {
    if (!cancelRequested) {
      cancelRequested = true;
      await reader.cancel().catch(() => {});
    }
    throw err;
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}

async function readBoundedSseLines(params: {
  body: ReadableStream<Uint8Array>;
  errorPrefix: string;
  budget: StreamBudgetController | null;
  onLine: (line: string) => void;
}): Promise<void> {
  const reader = params.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let totalBytes = 0;
  let cancelRequested = false;
  const cancelReader = () => {
    if (!cancelRequested) {
      cancelRequested = true;
      void reader.cancel().catch(() => {});
    }
  };
  try {
    while (true) {
      const { done, value } = params.budget
        ? await awaitWithBudget(reader.read(), params.budget, cancelReader)
        : await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      params.budget?.resetIdle();
      totalBytes += value.byteLength;
      if (totalBytes > MAX_UPSTREAM_SSE_BYTES) {
        cancelRequested = true;
        await reader.cancel().catch(() => {});
        throw new Error(`${params.errorPrefix} response exceeded size limit.`);
      }
      buffer += decoder.decode(value, { stream: true });
      let nlIdx = buffer.indexOf("\n");
      while (nlIdx >= 0) {
        params.onLine(buffer.slice(0, nlIdx));
        buffer = buffer.slice(nlIdx + 1);
        nlIdx = buffer.indexOf("\n");
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      for (const remLine of buffer.split("\n")) {
        params.onLine(remLine);
      }
    }
  } catch (err) {
    if (!cancelRequested) {
      cancelRequested = true;
      await reader.cancel().catch(() => {});
    }
    throw err;
  } finally {
    reader.releaseLock();
  }
}

interface TextSseAccum {
  text: string;
  textBytes: number;
  emittedDelta: boolean;
}

function appendSseTextDelta(
  state: TextSseAccum,
  delta: string,
  errorPrefix: string,
  onDelta?: (delta: string) => void,
): void {
  if (!delta) return;
  state.textBytes += Buffer.byteLength(delta, "utf8");
  if (state.textBytes > MAX_UPSTREAM_RESPONSE_BYTES) {
    throw new Error(`${errorPrefix} response exceeded size limit.`);
  }
  state.text += delta;
  if (onDelta) {
    state.emittedDelta = true;
    onDelta(delta);
  }
}

async function withProviderFetch<T>(params: {
  fetchImpl: typeof fetch;
  url: string;
  headers?: Record<string, string>;
  body: unknown;
  signal: AbortSignal;
  timeoutMs: number;
  useStreamBudget: boolean;
  errorPrefix: string;
  secrets: readonly string[];
  consume: (response: Response, budget: StreamBudgetController | null) => Promise<T>;
}): Promise<T> {
  const initHeaders = {
    "content-type": "application/json",
    ...params.headers,
  };
  const serializedBody = JSON.stringify(params.body);
  if (!params.useStreamBudget) {
    const response = await params.fetchImpl(params.url, {
      method: "POST",
      headers: initHeaders,
      redirect: "error",
      signal: combineSignal(params.signal, params.timeoutMs || DEFAULT_HTTP_TIMEOUT_MS),
      body: serializedBody,
    });
    if (!response.ok) {
      const rawBody = await readBoundedResponseText(response, MAX_UPSTREAM_RESPONSE_BYTES);
      const safeDetail = redactBridgeSecrets(rawBody.slice(0, 300), params.secrets);
      throw new HttpApiError(response.status, params.errorPrefix, safeDetail);
    }
    return await params.consume(response, null);
  }
  const budget = createStreamBudgetController(params.signal, params.timeoutMs, params.errorPrefix);
  try {
    const response = await awaitWithBudget(
      params.fetchImpl(params.url, {
        method: "POST",
        headers: initHeaders,
        redirect: "error",
        signal: budget.signal,
        body: serializedBody,
      }),
      budget,
    );
    budget.resetIdle();
    if (!response.ok) {
      const rawBody = await readBoundedTextWithBudget(response, MAX_UPSTREAM_RESPONSE_BYTES, budget);
      const safeDetail = redactBridgeSecrets(rawBody.slice(0, 300), params.secrets);
      throw new HttpApiError(response.status, params.errorPrefix, safeDetail);
    }
    return await params.consume(response, budget);
  } finally {
    budget.dispose();
  }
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

function createHttpApiDescriptor(params: {
  id: string;
  label: string;
  kind: "openai-compatible" | "anthropic" | "gemini" | "ollama";
  defaultModel: string;
  models?: readonly string[];
  source: CompareProviderSource;
  available?: boolean;
  supportsModelSelect?: boolean;
  unavailableReason?: string;
}): CompareProviderDescriptor {
  const models = params.models ?? [params.defaultModel];
  return {
    id: params.id,
    label: params.label,
    kind: params.kind,
    available: params.available ?? true,
    defaultModel: params.defaultModel,
    models,
    transport: "http",
    source: params.source,
    readOnlyMode: "stateless-api",
    supportsModelSelect: params.supportsModelSelect ?? models.length > 1,
    ...(params.unavailableReason ? { unavailableReason: params.unavailableReason } : {}),
  };
}

function splitSystemAndConversationMessages(
  messages: readonly AgUiMessage[],
  systemInstruction?: string,
): { systemText: string; conversation: AgUiMessage[] } {
  const systemParts: string[] = [];
  const conversation: AgUiMessage[] = [];
  for (const msg of messages) {
    if (msg.role === "system") {
      systemParts.push(msg.content);
    } else {
      conversation.push(msg);
    }
  }
  if (systemInstruction) systemParts.push(systemInstruction);
  return {
    systemText: systemParts.join("\n\n"),
    conversation,
  };
}

class HttpApiError extends Error {
  readonly status: number;
  readonly safeDetail: string;

  constructor(status: number, prefix: string, safeDetail: string) {
    super(`${prefix} HTTP ${status}: ${safeDetail}`);
    this.name = "HttpApiError";
    this.status = status;
    this.safeDetail = safeDetail;
  }
}

type ThreeLevelEffort = "low" | "medium" | "high";
type OpenAiTokenLimitField = "max_tokens" | "max_completion_tokens";

const PREFER_MAX_COMPLETION_TOKENS_RE =
  /(?:^|\/)(?:o[134](?:[-._]|$)|gpt-5(?:[-._]|$))/i;

const TOKEN_LIMIT_PARAM_ERROR_RE =
  /\b(?:max_tokens|max_completion_tokens|maxoutputtokens|max_output_tokens|stream_options|include_usage)\b/i;

function isUnsupportedStreamOptionsError(status: number, safeDetail: string): boolean {
  if (status !== 400 && status !== 422) return false;
  return /\b(?:stream_options|include_usage)\b/i.test(safeDetail);
}

interface OpenAiChatUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
}

interface OpenAiChatPayload {
  model?: string;
  choices?: Array<{
    message?: { content?: string };
    delta?: { content?: string };
    finish_reason?: string | null;
  }>;
  usage?: OpenAiChatUsage;
}

const MAX_UPSTREAM_SSE_BYTES = MAX_UPSTREAM_RESPONSE_BYTES * 8;

interface OpenAiSseAccum {
  model?: string;
  usage?: OpenAiChatUsage;
  text: string;
  textBytes: number;
  sawDoneOrFinish: boolean;
  emittedDelta: boolean;
}

function applyOpenAiSseLine(
  rawLine: string,
  state: OpenAiSseAccum,
  errorPrefix: string,
  onDelta?: (delta: string) => void,
): void {
  const line = rawLine.trim();
  if (!line.startsWith("data:")) return;
  const dataStr = line.slice(5).trim();
  if (!dataStr) return;
  if (dataStr === "[DONE]") {
    state.sawDoneOrFinish = true;
    return;
  }
  let chunk: OpenAiChatPayload;
  try {
    chunk = JSON.parse(dataStr) as OpenAiChatPayload;
  } catch {
    return;
  }
  if (typeof chunk.model === "string" && chunk.model.trim()) {
    state.model = chunk.model;
  }
  if (chunk.usage) {
    state.usage = chunk.usage;
  }
  const finishReason = chunk.choices?.[0]?.finish_reason;
  if (typeof finishReason === "string" && finishReason.length > 0) {
    state.sawDoneOrFinish = true;
  }
  const delta = chunk.choices?.[0]?.delta?.content ?? chunk.choices?.[0]?.message?.content;
  if (typeof delta === "string" && delta.length > 0) {
    appendSseTextDelta(state, delta, errorPrefix, onDelta);
  }
}

async function readOpenAiSseStream(
  body: ReadableStream<Uint8Array>,
  errorPrefix: string,
  budget: StreamBudgetController | null,
  onDelta?: (delta: string) => void,
): Promise<{
  model?: string;
  text: string;
  usage?: OpenAiChatUsage;
  streamed: boolean;
  incompleteStream: boolean;
  emittedDelta: boolean;
}> {
  const state: OpenAiSseAccum = { text: "", textBytes: 0, sawDoneOrFinish: false, emittedDelta: false };
  await readBoundedSseLines({
    body,
    errorPrefix,
    budget,
    onLine: (line) => applyOpenAiSseLine(line, state, errorPrefix, onDelta),
  });
  return {
    model: state.model,
    text: state.text,
    usage: state.usage,
    streamed: true,
    incompleteStream: !state.text.trim() || !state.sawDoneOrFinish,
    emittedDelta: state.emittedDelta,
  };
}

async function readOpenAiChatResponse(params: {
  response: Response;
  errorPrefix: string;
  budget: StreamBudgetController | null;
  onDelta?: (delta: string) => void;
}): Promise<{
  model?: string;
  text: string;
  usage?: OpenAiChatUsage;
  streamed: boolean;
  incompleteStream: boolean;
  emittedDelta: boolean;
}> {
  const contentType = params.response.headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("text/event-stream") && params.response.body) {
    return readOpenAiSseStream(params.response.body, params.errorPrefix, params.budget, params.onDelta);
  }
  const rawBody = await readBoundedTextWithBudget(
    params.response,
    MAX_UPSTREAM_RESPONSE_BYTES,
    params.budget,
  );
  const data = JSON.parse(rawBody) as OpenAiChatPayload;
  const text = data.choices?.[0]?.message?.content ?? "";
  return {
    model: data.model,
    text,
    usage: data.usage,
    streamed: false,
    incompleteStream: false,
    emittedDelta: false,
  };
}

const UNSUPPORTED_EFFORT_PARAM_RE =
  /reasoning_effort|thinkingconfig|thinkingbudget|budget_tokens|thinking|effort|unsupported parameter|unrecognized request argument|unknown field|unknown name|additional properties|extra inputs|extra_forbidden|not supported/i;

const UNSUPPORTED_CLI_EFFORT_RE =
  /unknown option|unexpected argument|unrecognized\s+(?:option|flag|argument)|invalid option|invalid.*reasoning_effort|--effort|model_reasoning_effort/i;

function mapThreeLevelEffort(raw: string | null | undefined): ThreeLevelEffort | undefined {
  if (typeof raw !== "string") return undefined;
  const norm = raw.trim().toLowerCase();
  if (norm === "minimal" || norm === "low") return "low";
  if (norm === "medium") return "medium";
  if (norm === "high" || norm === "xhigh" || norm === "max") return "high";
  return undefined;
}

function isUnsupportedEffortParamError(status: number, safeDetail: string): boolean {
  if (status !== 400 && status !== 422) return false;
  if (TOKEN_LIMIT_PARAM_ERROR_RE.test(safeDetail)) return false;
  return UNSUPPORTED_EFFORT_PARAM_RE.test(safeDetail);
}

function isUnsupportedCliEffortError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : "";
  if (/aborted|timed out/i.test(msg)) return false;
  return UNSUPPORTED_CLI_EFFORT_RE.test(msg);
}

function resolveOpenAiTokenLimitField(
  model: string,
  maxCompletionTokensModels: ReadonlySet<string>,
  legacyMaxTokensModels: ReadonlySet<string>,
): OpenAiTokenLimitField {
  if (maxCompletionTokensModels.has(model)) return "max_completion_tokens";
  if (legacyMaxTokensModels.has(model)) return "max_tokens";
  return PREFER_MAX_COMPLETION_TOKENS_RE.test(model)
    ? "max_completion_tokens"
    : "max_tokens";
}

function getAlternateOpenAiTokenLimitField(
  currentField: OpenAiTokenLimitField,
  status: number,
  safeDetail: string,
): OpenAiTokenLimitField | null {
  if (status !== 400 && status !== 422) return null;
  if (currentField === "max_tokens") {
    if (
      /\bmax_tokens\b/i.test(safeDetail) &&
      /\bmax_completion_tokens\b|unsupported|not supported|unknown|unrecognized|extra_forbidden|extra inputs|additional properties/i.test(
        safeDetail,
      )
    ) {
      return "max_completion_tokens";
    }
    return null;
  }
  if (
    /\bmax_completion_tokens\b/i.test(safeDetail) &&
    /\bmax_tokens\b|unsupported|not supported|unknown|unrecognized|extra_forbidden|extra inputs|additional properties/i.test(
      safeDetail,
    )
  ) {
    return "max_tokens";
  }
  return null;
}

async function runWithEffortFallback<T>(params: {
  model: string;
  unsupportedModels: Set<string>;
  hasEffort: boolean;
  runWithEffort: () => Promise<T>;
  runWithoutEffort: () => Promise<T>;
}): Promise<{ value: T; effortApplied: boolean }> {
  if (!params.hasEffort || params.unsupportedModels.has(params.model)) {
    return { value: await params.runWithoutEffort(), effortApplied: false };
  }
  try {
    return { value: await params.runWithEffort(), effortApplied: true };
  } catch (err) {
    if (err instanceof HttpApiError && isUnsupportedEffortParamError(err.status, err.safeDetail)) {
      const value = await params.runWithoutEffort();
      params.unsupportedModels.add(params.model);
      return { value, effortApplied: false };
    }
    throw err;
  }
}

interface OpenAiRequestContext {
  fetchImpl: typeof fetch;
  endpoint: string;
  headers: Record<string, string>;
  label: string;
  secrets: readonly string[];
  model: string;
  messages: Array<{ role: string; content: string }>;
  mappedEffort?: ThreeLevelEffort;
  maxTokens?: number;
  signal: AbortSignal;
  timeoutMs: number;
  onDelta?: (delta: string) => void;
  wantStream: boolean;
  unsupportedStreamOptionsModels: Set<string>;
  maxCompletionTokensModels: Set<string>;
  legacyMaxTokensModels: Set<string>;
}

async function postOpenAiChat(
  ctx: OpenAiRequestContext,
  includeEffort: boolean,
  tokenLimitField: OpenAiTokenLimitField,
  useStream: boolean,
  includeStreamOptions: boolean,
) {
  return withProviderFetch({
    fetchImpl: ctx.fetchImpl,
    url: ctx.endpoint,
    headers: ctx.headers,
    body: {
      model: ctx.model,
      messages: ctx.messages,
      ...(useStream ? { stream: true } : {}),
      ...(useStream && includeStreamOptions ? { stream_options: { include_usage: true } } : {}),
      ...(ctx.maxTokens ? { [tokenLimitField]: ctx.maxTokens } : {}),
      ...(includeEffort && ctx.mappedEffort ? { reasoning_effort: ctx.mappedEffort } : {}),
    },
    signal: ctx.signal,
    timeoutMs: ctx.timeoutMs,
    useStreamBudget: useStream,
    errorPrefix: ctx.label,
    secrets: ctx.secrets,
    consume: (response, budget) =>
      readOpenAiChatResponse({
        response,
        errorPrefix: ctx.label,
        budget,
        onDelta: useStream ? ctx.onDelta : undefined,
      }),
  });
}

async function sendOpenAiWithStreamFallback(
  ctx: OpenAiRequestContext,
  includeEffort: boolean,
  tokenLimitField: OpenAiTokenLimitField,
) {
  const includeStreamOptions = ctx.wantStream && !ctx.unsupportedStreamOptionsModels.has(ctx.model);
  let res;
  try {
    res = await postOpenAiChat(ctx, includeEffort, tokenLimitField, ctx.wantStream, includeStreamOptions);
  } catch (err) {
    if (
      includeStreamOptions &&
      err instanceof HttpApiError &&
      isUnsupportedStreamOptionsError(err.status, err.safeDetail)
    ) {
      res = await postOpenAiChat(ctx, includeEffort, tokenLimitField, ctx.wantStream, false);
      ctx.unsupportedStreamOptionsModels.add(ctx.model);
    } else {
      throw err;
    }
  }
  if (ctx.wantStream && res.incompleteStream && !res.emittedDelta) {
    return postOpenAiChat(ctx, includeEffort, tokenLimitField, false, false);
  }
  return res;
}

async function sendOpenAiWithTokenLimitFallback(
  ctx: OpenAiRequestContext,
  includeEffort: boolean,
) {
  const field = resolveOpenAiTokenLimitField(
    ctx.model,
    ctx.maxCompletionTokensModels,
    ctx.legacyMaxTokensModels,
  );
  try {
    return await sendOpenAiWithStreamFallback(ctx, includeEffort, field);
  } catch (err) {
    if (!ctx.maxTokens || !(err instanceof HttpApiError)) throw err;
    const altField = getAlternateOpenAiTokenLimitField(field, err.status, err.safeDetail);
    if (!altField) throw err;
    const res = await sendOpenAiWithStreamFallback(ctx, includeEffort, altField);
    if (altField === "max_completion_tokens") {
      ctx.maxCompletionTokensModels.add(ctx.model);
      ctx.legacyMaxTokensModels.delete(ctx.model);
    } else {
      ctx.legacyMaxTokensModels.add(ctx.model);
      ctx.maxCompletionTokensModels.delete(ctx.model);
    }
    return res;
  }
}

function resolveAnthropicThinkingBudget(effort: ThreeLevelEffort | undefined): number | undefined {
  if (effort === "high") return 4096;
  if (effort === "medium") return 1024;
  return undefined;
}

function resolveAnthropicMaxTokens(
  useThinking: boolean,
  thinkingBudget: number | undefined,
  requestedMaxTokens: number | undefined,
): number {
  if (!useThinking) return requestedMaxTokens ?? 1024;
  const minBudgetFloor = thinkingBudget === 4096 ? 6144 : 2048;
  return Math.max(requestedMaxTokens ?? minBudgetFloor, minBudgetFloor);
}

function resolveGeminiThinkingBudget(effort: ThreeLevelEffort | undefined): number | undefined {
  if (effort === "high") return 4096;
  if (effort === "medium") return 1024;
  if (effort === "low") return 256;
  return undefined;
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
  const unsupportedEffortModels = new Set<string>();
  const unsupportedStreamOptionsModels = new Set<string>();
  const maxCompletionTokensModels = new Set<string>();
  const legacyMaxTokensModels = new Set<string>();
  return {
    descriptor: createHttpApiDescriptor({
      id: params.id,
      label: params.label,
      kind: params.kind,
      defaultModel: params.defaultModel,
      models: params.models,
      source: params.source,
      supportsModelSelect: params.supportsModelSelect,
    }),
    async runTurn(input) {
      const started = Date.now();
      const model = assertValidRequestedModel(input.model) ?? params.defaultModel;
      const mappedEffort = mapThreeLevelEffort(input.effort);
      const wantStream = Boolean(input.onDelta);
      const headers: Record<string, string> = {};
      if (params.apiKey) {
        headers.authorization = `Bearer ${params.apiKey}`;
      }
      const messages = extractChatMessages(input.messages, input.systemInstruction);
      const reqCtx: OpenAiRequestContext = {
        fetchImpl: params.fetchImpl,
        endpoint,
        headers,
        label: params.label,
        secrets: params.secrets,
        model,
        messages,
        mappedEffort,
        maxTokens: input.maxTokens,
        signal: input.signal,
        timeoutMs: input.timeoutMs,
        onDelta: input.onDelta,
        wantStream,
        unsupportedStreamOptionsModels,
        maxCompletionTokensModels,
        legacyMaxTokensModels,
      };
      const { value: data, effortApplied } = await runWithEffortFallback({
        model,
        unsupportedModels: unsupportedEffortModels,
        hasEffort: mappedEffort !== undefined,
        runWithEffort: () => sendOpenAiWithTokenLimitFallback(reqCtx, true),
        runWithoutEffort: () => sendOpenAiWithTokenLimitFallback(reqCtx, false),
      });
      const text = data.text;
      if (!data.streamed && text) input.onDelta?.(text);
      return {
        text,
        modelLabel: data.model ?? model,
        responseModel: data.model ?? null,
        effortRequested: input.effort ?? null,
        effortApplied,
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

interface AnthropicUsagePayload {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
}

interface AnthropicResponsePayload {
  model?: string;
  content?: Array<{ type?: string; text?: string }>;
  usage?: AnthropicUsagePayload;
}

interface AnthropicSseEvent {
  type?: string;
  message?: { model?: string; usage?: AnthropicUsagePayload };
  content_block?: { type?: string; text?: string };
  delta?: { type?: string; text?: string; stop_reason?: string | null };
  usage?: AnthropicUsagePayload;
  error?: { message?: string };
}

interface AnthropicSseAccum {
  model?: string;
  usage: AnthropicUsagePayload;
  text: string;
  textBytes: number;
  sawStop: boolean;
  emittedDelta: boolean;
}

function mergeAnthropicUsage(target: AnthropicUsagePayload, incoming: AnthropicUsagePayload | undefined): void {
  if (!incoming) return;
  if (typeof incoming.input_tokens === "number") target.input_tokens = incoming.input_tokens;
  if (typeof incoming.output_tokens === "number") target.output_tokens = incoming.output_tokens;
  if (typeof incoming.cache_read_input_tokens === "number") {
    target.cache_read_input_tokens = incoming.cache_read_input_tokens;
  }
}

function applyAnthropicSseLine(
  rawLine: string,
  state: AnthropicSseAccum,
  secrets: readonly string[],
  onDelta?: (delta: string) => void,
): void {
  const line = rawLine.trim();
  if (!line.startsWith("data:")) return;
  const dataStr = line.slice(5).trim();
  if (!dataStr || dataStr === "[DONE]") return;
  let chunk: AnthropicSseEvent;
  try {
    chunk = JSON.parse(dataStr) as AnthropicSseEvent;
  } catch {
    return;
  }
  if (chunk.type === "error") {
    const detail = redactBridgeSecrets(
      String(chunk.error?.message ?? "stream error").slice(0, 300),
      secrets,
    );
    throw new Error(`Anthropic stream error: ${detail}`);
  }
  if (chunk.type === "message_start") {
    if (typeof chunk.message?.model === "string" && chunk.message.model.trim()) {
      state.model = chunk.message.model;
    }
    mergeAnthropicUsage(state.usage, chunk.message?.usage);
    return;
  }
  if (chunk.type === "content_block_start") {
    if (chunk.content_block?.type === "text" && typeof chunk.content_block.text === "string") {
      appendSseTextDelta(state, chunk.content_block.text, "Anthropic", onDelta);
    }
    return;
  }
  if (chunk.type === "content_block_delta") {
    if (chunk.delta?.type === "text_delta" && typeof chunk.delta.text === "string") {
      appendSseTextDelta(state, chunk.delta.text, "Anthropic", onDelta);
    }
    return;
  }
  if (chunk.type === "message_delta") {
    mergeAnthropicUsage(state.usage, chunk.usage);
    if (typeof chunk.delta?.stop_reason === "string" && chunk.delta.stop_reason.length > 0) {
      state.sawStop = true;
    }
    return;
  }
  if (chunk.type === "message_stop") {
    state.sawStop = true;
  }
}

async function readAnthropicResponse(params: {
  response: Response;
  budget: StreamBudgetController | null;
  secrets: readonly string[];
  onDelta?: (delta: string) => void;
}): Promise<{
  model?: string;
  text: string;
  usage?: AnthropicUsagePayload;
  streamed: boolean;
  incompleteStream: boolean;
  emittedDelta: boolean;
}> {
  const contentType = params.response.headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("text/event-stream") && params.response.body) {
    const state: AnthropicSseAccum = { usage: {}, text: "", textBytes: 0, sawStop: false, emittedDelta: false };
    await readBoundedSseLines({
      body: params.response.body,
      errorPrefix: "Anthropic",
      budget: params.budget,
      onLine: (line) => applyAnthropicSseLine(line, state, params.secrets, params.onDelta),
    });
    return {
      model: state.model,
      text: state.text,
      usage: Object.keys(state.usage).length > 0 ? state.usage : undefined,
      streamed: true,
      incompleteStream: !state.text.trim() || !state.sawStop,
      emittedDelta: state.emittedDelta,
    };
  }
  const rawBody = await readBoundedTextWithBudget(
    params.response,
    MAX_UPSTREAM_RESPONSE_BYTES,
    params.budget,
  );
  const data = JSON.parse(rawBody) as AnthropicResponsePayload;
  const text = (data.content ?? [])
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text ?? "")
    .join("");
  return {
    model: data.model,
    text,
    usage: data.usage,
    streamed: false,
    incompleteStream: false,
    emittedDelta: false,
  };
}

function createAnthropicAdapter(params: {
  apiKey: string;
  defaultModel: string;
  fetchImpl: typeof fetch;
  secrets: readonly string[];
}): CompareProviderAdapter {
  const unsupportedEffortModels = new Set<string>();
  return {
    descriptor: createHttpApiDescriptor({
      id: "anthropic",
      label: "Anthropic API",
      kind: "anthropic",
      defaultModel: params.defaultModel,
      source: "env-api-key",
      supportsModelSelect: false,
    }),
    async runTurn(input) {
      const started = Date.now();
      const model = assertValidRequestedModel(input.model) ?? params.defaultModel;
      const mappedEffort = mapThreeLevelEffort(input.effort);
      const thinkingBudget = resolveAnthropicThinkingBudget(mappedEffort);
      const wantStream = Boolean(input.onDelta);
      const { systemText, conversation } = splitSystemAndConversationMessages(
        input.messages,
        input.systemInstruction,
      );
      const formattedMessages = conversation.map((msg) => ({
        role: msg.role,
        content: msg.content,
      }));
      const postMessage = (includeThinking: boolean, useStream: boolean) => {
        const useThinking = includeThinking && thinkingBudget !== undefined;
        const maxTokens = resolveAnthropicMaxTokens(useThinking, thinkingBudget, input.maxTokens);
        return withProviderFetch({
          fetchImpl: params.fetchImpl,
          url: "https://api.anthropic.com/v1/messages",
          headers: {
            "x-api-key": params.apiKey,
            "anthropic-version": "2023-06-01",
          },
          body: {
            model,
            max_tokens: maxTokens,
            ...(useStream ? { stream: true } : {}),
            ...(useThinking ? { thinking: { type: "enabled", budget_tokens: thinkingBudget } } : {}),
            ...(systemText ? { system: systemText } : {}),
            messages: formattedMessages,
          },
          signal: input.signal,
          timeoutMs: input.timeoutMs,
          useStreamBudget: useStream,
          errorPrefix: "Anthropic",
          secrets: params.secrets,
          consume: (response, budget) =>
            readAnthropicResponse({
              response,
              budget,
              secrets: params.secrets,
              onDelta: useStream ? input.onDelta : undefined,
            }),
        });
      };
      const sendWithStreamFallback = async (includeThinking: boolean) => {
        const res = await postMessage(includeThinking, wantStream);
        if (wantStream && res.incompleteStream && !res.emittedDelta) {
          return postMessage(includeThinking, false);
        }
        return res;
      };
      const { value: data, effortApplied } = await runWithEffortFallback({
        model,
        unsupportedModels: unsupportedEffortModels,
        hasEffort: thinkingBudget !== undefined,
        runWithEffort: () => sendWithStreamFallback(true),
        runWithoutEffort: () => sendWithStreamFallback(false),
      });
      const text = data.text;
      if (!data.streamed && text) input.onDelta?.(text);
      const total =
        typeof data.usage?.input_tokens === "number" && typeof data.usage?.output_tokens === "number"
          ? data.usage.input_tokens + data.usage.output_tokens
          : undefined;
      return {
        text,
        modelLabel: data.model ?? model,
        responseModel: data.model ?? null,
        effortRequested: input.effort ?? null,
        effortApplied,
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

interface GeminiUsageMetadata {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  totalTokenCount?: number;
  cachedContentTokenCount?: number;
}

interface GeminiResponsePayload {
  candidates?: Array<{
    content?: { parts?: Array<{ text?: string; thought?: boolean }> };
    finishReason?: string | null;
  }>;
  usageMetadata?: GeminiUsageMetadata;
  error?: { message?: string };
}

interface GeminiSseAccum {
  text: string;
  textBytes: number;
  usageMetadata?: GeminiUsageMetadata;
  sawFinish: boolean;
  emittedDelta: boolean;
}

function extractGeminiVisibleText(payload: GeminiResponsePayload): string {
  return (payload.candidates?.[0]?.content?.parts ?? [])
    .filter((p) => p.thought !== true && typeof p.text === "string")
    .map((p) => p.text ?? "")
    .join("");
}

function applyGeminiSseLine(
  rawLine: string,
  state: GeminiSseAccum,
  secrets: readonly string[],
  onDelta?: (delta: string) => void,
): void {
  const line = rawLine.trim();
  if (!line.startsWith("data:")) return;
  const dataStr = line.slice(5).trim();
  if (!dataStr) return;
  if (dataStr === "[DONE]") {
    state.sawFinish = true;
    return;
  }
  let chunk: GeminiResponsePayload;
  try {
    chunk = JSON.parse(dataStr) as GeminiResponsePayload;
  } catch {
    return;
  }
  if (chunk.error) {
    const detail = redactBridgeSecrets(
      String(chunk.error.message ?? "stream error").slice(0, 300),
      secrets,
    );
    throw new Error(`Gemini stream error: ${detail}`);
  }
  if (chunk.usageMetadata) {
    state.usageMetadata = chunk.usageMetadata;
  }
  const finishReason = chunk.candidates?.[0]?.finishReason;
  if (typeof finishReason === "string" && finishReason.length > 0) {
    state.sawFinish = true;
  }
  const visibleText = extractGeminiVisibleText(chunk);
  if (visibleText) {
    appendSseTextDelta(state, visibleText, "Gemini", onDelta);
  }
}

async function readGeminiResponse(params: {
  response: Response;
  budget: StreamBudgetController | null;
  secrets: readonly string[];
  onDelta?: (delta: string) => void;
}): Promise<{
  text: string;
  usageMetadata?: GeminiUsageMetadata;
  streamed: boolean;
  incompleteStream: boolean;
  emittedDelta: boolean;
}> {
  const contentType = params.response.headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("text/event-stream") && params.response.body) {
    const state: GeminiSseAccum = { text: "", textBytes: 0, sawFinish: false, emittedDelta: false };
    await readBoundedSseLines({
      body: params.response.body,
      errorPrefix: "Gemini",
      budget: params.budget,
      onLine: (line) => applyGeminiSseLine(line, state, params.secrets, params.onDelta),
    });
    return {
      text: state.text,
      usageMetadata: state.usageMetadata,
      streamed: true,
      incompleteStream: !state.text.trim() || !state.sawFinish,
      emittedDelta: state.emittedDelta,
    };
  }
  const rawBody = await readBoundedTextWithBudget(
    params.response,
    MAX_UPSTREAM_RESPONSE_BYTES,
    params.budget,
  );
  const data = JSON.parse(rawBody) as GeminiResponsePayload;
  return {
    text: extractGeminiVisibleText(data),
    usageMetadata: data.usageMetadata,
    streamed: false,
    incompleteStream: false,
    emittedDelta: false,
  };
}

function createGeminiAdapter(params: {
  apiKey: string;
  defaultModel: string;
  fetchImpl: typeof fetch;
  secrets: readonly string[];
}): CompareProviderAdapter {
  const unsupportedEffortModels = new Set<string>();
  return {
    descriptor: createHttpApiDescriptor({
      id: "gemini",
      label: "Gemini API",
      kind: "gemini",
      defaultModel: params.defaultModel,
      source: "env-api-key",
      supportsModelSelect: false,
    }),
    async runTurn(input) {
      const started = Date.now();
      const model = assertValidRequestedModel(input.model) ?? params.defaultModel;
      const mappedEffort = mapThreeLevelEffort(input.effort);
      const thinkingBudget = resolveGeminiThinkingBudget(mappedEffort);
      const wantStream = Boolean(input.onDelta);
      const requestedMaxTokens =
        typeof input.maxTokens === "number" && input.maxTokens > 0 ? input.maxTokens : undefined;
      const effectiveThinkingBudget =
        thinkingBudget !== undefined &&
        !(
          mappedEffort === "low" &&
          requestedMaxTokens !== undefined &&
          thinkingBudget >= requestedMaxTokens
        )
          ? thinkingBudget
          : undefined;
      const encodedModel = encodeURIComponent(model);
      const nonStreamEndpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodedModel}:generateContent`;
      const streamEndpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodedModel}:streamGenerateContent?alt=sse`;
      const { systemText, conversation } = splitSystemAndConversationMessages(
        input.messages,
        input.systemInstruction,
      );
      const contents = conversation.map((msg) => ({
        role: msg.role === "assistant" ? "model" : "user",
        parts: [{ text: msg.content }],
      }));
      const postContent = (includeThinking: boolean, useStream: boolean) => {
        const useThinking = includeThinking && effectiveThinkingBudget !== undefined;
        const generationConfig: Record<string, unknown> = {};
        if (requestedMaxTokens !== undefined) {
          generationConfig.maxOutputTokens =
            useThinking && effectiveThinkingBudget >= requestedMaxTokens
              ? effectiveThinkingBudget + requestedMaxTokens
              : requestedMaxTokens;
        }
        if (useThinking) {
          generationConfig.thinkingConfig = { thinkingBudget: effectiveThinkingBudget };
        }
        return withProviderFetch({
          fetchImpl: params.fetchImpl,
          url: useStream ? streamEndpoint : nonStreamEndpoint,
          headers: {
            // Pass API key via header instead of query string to prevent URL/log exposure.
            "x-goog-api-key": params.apiKey,
          },
          body: {
            ...(systemText ? { system_instruction: { parts: [{ text: systemText }] } } : {}),
            ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
            contents,
          },
          signal: input.signal,
          timeoutMs: input.timeoutMs,
          useStreamBudget: useStream,
          errorPrefix: "Gemini",
          secrets: params.secrets,
          consume: (response, budget) =>
            readGeminiResponse({
              response,
              budget,
              secrets: params.secrets,
              onDelta: useStream ? input.onDelta : undefined,
            }),
        });
      };
      const sendWithStreamFallback = async (includeThinking: boolean) => {
        const res = await postContent(includeThinking, wantStream);
        if (wantStream && res.incompleteStream && !res.emittedDelta) {
          return postContent(includeThinking, false);
        }
        return res;
      };
      const { value: data, effortApplied } = await runWithEffortFallback({
        model,
        unsupportedModels: unsupportedEffortModels,
        hasEffort: effectiveThinkingBudget !== undefined,
        runWithEffort: () => sendWithStreamFallback(true),
        runWithoutEffort: () => sendWithStreamFallback(false),
      });
      const text = data.text;
      if (!data.streamed && text) input.onDelta?.(text);
      return {
        text,
        modelLabel: model,
        responseModel: model,
        effortRequested: input.effort ?? null,
        effortApplied,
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
  budget: StreamBudgetController,
): Promise<UpstreamStreamState> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let totalBytes = 0;
  let cancelRequested = false;
  const cancelReader = () => {
    if (!cancelRequested) {
      cancelRequested = true;
      void reader.cancel().catch(() => {});
    }
  };
  const state: UpstreamStreamState = {
    text: "",
    providerUsage: null,
    modelLabel: defaultModel,
  };

  try {
    while (true) {
      const { done, value } = await awaitWithBudget(reader.read(), budget, cancelReader);
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      budget.resetIdle();
      totalBytes += value.byteLength;
      if (totalBytes > MAX_UPSTREAM_RESPONSE_BYTES) {
        cancelRequested = true;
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
  } catch (err) {
    if (!cancelRequested) {
      cancelRequested = true;
      await reader.cancel().catch(() => {});
    }
    throw err;
  } finally {
    reader.releaseLock();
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
      const budget = createStreamBudgetController(input.signal, input.timeoutMs, "AG-UI upstream");
      let state: UpstreamStreamState;
      try {
        const response = await awaitWithBudget(
          params.fetchImpl(validated.toString(), {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "text/event-stream",
            },
            redirect: "error",
            signal: budget.signal,
            body: JSON.stringify(payload),
          }),
          budget,
        );
        budget.resetIdle();
        if (!response.ok) {
          const errBody = await readBoundedTextWithBudget(
            response,
            MAX_UPSTREAM_RESPONSE_BYTES,
            budget,
          );
          throw new Error(
            redactBridgeSecrets(`AG-UI upstream HTTP ${response.status}: ${errBody.slice(0, 300)}`, params.secrets),
          );
        }
        if (!response.body) {
          throw new Error("AG-UI upstream returned an empty response body.");
        }
        state = await consumeAgUiSseStream(
          response.body,
          input.onDelta,
          params.secrets,
          validated.host,
          budget,
        );
      } finally {
        budget.dispose();
      }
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
  buildArgs: (
    prompt: string,
    model: string | undefined,
    effort?: ThreeLevelEffort,
  ) => readonly string[];
  supportsEffort?: boolean;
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
  let effortFlagUnsupported = false;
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
      const mappedEffort =
        params.supportsEffort && !effortFlagUnsupported ? mapThreeLevelEffort(input.effort) : undefined;
      const prompt = buildCliPrompt(input.messages, input.systemInstruction);
      const runWith = (effort?: ThreeLevelEffort) =>
        runCliSubprocess({
          binaryPath: params.binaryPath,
          args: params.buildArgs(prompt, effectiveModel, effort),
          env: buildMinimalCliEnv(params.sourceEnv, params.authEnvKeys),
          timeoutMs: input.timeoutMs || params.timeoutMs,
          signal: input.signal,
          secrets: params.secrets,
          ...(params.stdinPrompt ? { stdinText: prompt } : {}),
          ...(input.onDelta ? { onDelta: input.onDelta } : {}),
          platform: params.platform,
        });
      let output: string;
      if (mappedEffort) {
        try {
          output = await runWith(mappedEffort);
        } catch (err) {
          if (isUnsupportedCliEffortError(err)) {
            output = await runWith(undefined);
            effortFlagUnsupported = true;
          } else {
            throw err;
          }
        }
      } else {
        output = await runWith(undefined);
      }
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
  seenExecutableKeys: Set<string>;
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
    seenExecutableKeys: new Set(),
  };
}

interface RegisterAdapterOptions {
  executableKey?: string;
  allowSharedExecutable?: boolean;
}

function buildExecutableDedupKey(
  found: DiscoveredExecutable,
  platform: NodeJS.Platform | undefined,
): string {
  const base = path.basename(found.path);
  if (platform === "win32") {
    return `${base.toLowerCase()}\0${found.realpath.toLowerCase()}`;
  }
  return `${base}\0${found.realpath}`;
}

function registerAdapter(
  ctx: DetectionContext,
  adapter: CompareProviderAdapter,
  options?: RegisterAdapterOptions,
): boolean {
  if (ctx.seenIds.has(adapter.descriptor.id)) return false;
  const key = options?.executableKey;
  if (key && !options?.allowSharedExecutable && ctx.seenExecutableKeys.has(key)) {
    return false;
  }
  ctx.seenIds.add(adapter.descriptor.id);
  if (key) ctx.seenExecutableKeys.add(key);
  ctx.adapters.push(adapter);
  return true;
}

function buildConfigArgs(
  cfg: Extract<CompareConfigProvider, { type: "cli" }>,
  prompt: string,
  model: string | undefined,
): string[] {
  let replacedModel = false;
  const templateSepIdx = cfg.argsTemplate.indexOf("--");
  const allowPromptSub = cfg.promptMode !== "stdin";
  const out = cfg.argsTemplate.map((slot) =>
    slot.replace(/\{\{(prompt|model)\}\}/g, (match, token: string) => {
      if (token === "prompt") {
        return allowPromptSub ? prompt : match;
      }
      replacedModel = true;
      return model ?? cfg.defaultModel ?? "";
    }),
  );
  if (cfg.modelFlag && model && !replacedModel) {
    if (templateSepIdx !== -1) {
      out.splice(templateSepIdx, 0, cfg.modelFlag, model);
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
      {
        executableKey: buildExecutableDedupKey(found, ctx.discoveryOpts.platform),
        allowSharedExecutable: true,
      },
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
    {
      executableKey: buildExecutableDedupKey(found, ctx.discoveryOpts.platform),
      allowSharedExecutable: true,
    },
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
          createUnavailableAdapter(
            createHttpApiDescriptor({
              id: provider.id,
              label: provider.label,
              kind: "openai-compatible",
              available: false,
              defaultModel: provider.defaultModel ?? "none",
              models: [],
              source: "config",
              supportsModelSelect: false,
              unavailableReason: probe.reachable
                ? "No models reported by endpoint."
                : "Configured endpoint is unreachable.",
            }),
          ),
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
      {
        executableKey: buildExecutableDedupKey(found, ctx.discoveryOpts.platform),
        allowSharedExecutable: true,
      },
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

interface ProbedRuntimeSpec {
  id: string;
  label: string;
  kind: "openai-compatible" | "ollama";
  baseUrl: string;
  explicit: boolean;
  preferredModel?: string;
  unreachableDefaultModel?: string;
  unreachableReason: string;
  emptyModelsReason: string;
  probe: () => Promise<{ reachable: boolean; models: string[] }>;
}

async function registerProbedRuntime(
  ctx: DetectionContext,
  spec: ProbedRuntimeSpec,
): Promise<void> {
  const probe = await spec.probe();
  if (!probe.reachable) {
    if (spec.explicit) {
      registerAdapter(
        ctx,
        createUnavailableAdapter(
          createHttpApiDescriptor({
            id: spec.id,
            label: spec.label,
            kind: spec.kind,
            available: false,
            defaultModel: spec.unreachableDefaultModel ?? "none",
            models: [],
            source: "detected-runtime",
            supportsModelSelect: false,
            unavailableReason: spec.unreachableReason,
          }),
        ),
      );
    }
    return;
  }
  if (probe.models.length === 0) {
    registerAdapter(
      ctx,
      createUnavailableAdapter(
        createHttpApiDescriptor({
          id: spec.id,
          label: spec.label,
          kind: spec.kind,
          available: false,
          defaultModel: "none",
          models: [],
          source: "detected-runtime",
          supportsModelSelect: false,
          unavailableReason: spec.emptyModelsReason,
        }),
      ),
    );
    return;
  }
  const defaultModel =
    spec.preferredModel && probe.models.includes(spec.preferredModel)
      ? spec.preferredModel
      : probe.models[0];
  registerAdapter(
    ctx,
    createOpenAiCompatibleAdapter({
      id: spec.id,
      label: spec.label,
      kind: spec.kind,
      baseUrl: spec.baseUrl,
      defaultModel,
      models: probe.models,
      fetchImpl: ctx.fetchImpl,
      secrets: ctx.secretValues,
      source: "detected-runtime",
      supportsModelSelect: probe.models.length > 1,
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
    registerProbedRuntime(ctx, {
      id: "ollama",
      label: "Ollama (local)",
      kind: "ollama",
      baseUrl: `${ollamaTarget.origin}/v1`,
      explicit: Boolean(explicitOllama),
      preferredModel: ctx.env.OLLAMA_MODEL?.trim(),
      unreachableDefaultModel: ctx.env.OLLAMA_MODEL ?? "none",
      unreachableReason: "Local Ollama server is unreachable.",
      emptyModelsReason: "No models pulled (run ollama pull <model>).",
      probe: () =>
        probeOllamaModels({
          baseUrl: ollamaTarget.origin,
          fetchImpl: ctx.fetchImpl,
          timeoutMs: ctx.probeTimeoutMs,
        }),
    }),
    registerProbedRuntime(ctx, {
      id: "lm-studio",
      label: "LM Studio (local)",
      kind: "openai-compatible",
      baseUrl: `${lmStudioTarget.origin}/v1`,
      explicit: Boolean(explicitLmStudio),
      unreachableReason: "Local LM Studio server is unreachable.",
      emptyModelsReason: "No models loaded in LM Studio.",
      probe: () =>
        probeOpenAiModels({
          modelsUrl: `${lmStudioTarget.origin}/v1/models`,
          fetchImpl: ctx.fetchImpl,
          timeoutMs: ctx.probeTimeoutMs,
        }),
    }),
  ];

  // Explicit opt-in only for llama-server / vLLM — never blind scan ports 8080/8000.
  for (const [id, label, rawUrl] of [
    ["llama-server", "llama.cpp server (local)", explicitLlamaServer],
    ["vllm", "vLLM (local)", explicitVllm],
  ] as const) {
    if (!rawUrl) continue;
    const { baseUrl, modelsUrl } = buildModelsEndpointFromBase(rawUrl);
    tasks.push(
      registerProbedRuntime(ctx, {
        id,
        label,
        kind: "openai-compatible",
        baseUrl,
        explicit: true,
        unreachableReason: `${label} is unreachable.`,
        emptyModelsReason: `No models reported by ${label}.`,
        probe: () =>
          probeOpenAiModels({
            modelsUrl,
            fetchImpl: ctx.fetchImpl,
            timeoutMs: ctx.probeTimeoutMs,
          }),
      }),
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
  buildArgs: (
    prompt: string,
    model: string | undefined,
    effort?: ThreeLevelEffort,
  ) => readonly string[];
  supportsEffort?: boolean;
}

function defineNativeCliSpec(
  key: BuiltinCliKey,
  label: string,
  binaries: readonly string[],
  authEnvKeys: readonly string[],
  baseArgs: readonly string[],
  modelFlag: string,
  promptFlag: string,
  modelBeforeBaseArgs = false,
  buildEffortArgs?: (effort: ThreeLevelEffort) => readonly string[],
): NativeCliSpec {
  return {
    key,
    id: `${key}-cli`,
    label,
    binaries,
    authEnvKeys,
    supportsEffort: buildEffortArgs !== undefined,
    buildArgs: (prompt, model, effort) => {
      const modelArgs = model ? [modelFlag, model] : [];
      const effortArgs = effort && buildEffortArgs ? buildEffortArgs(effort) : [];
      return modelBeforeBaseArgs
        ? [...modelArgs, ...baseArgs, ...effortArgs, promptFlag, prompt]
        : [...baseArgs, ...modelArgs, ...effortArgs, promptFlag, prompt];
    },
  };
}

const NATIVE_READONLY_CLI_SPECS: readonly NativeCliSpec[] = [
  defineNativeCliSpec(
    "claude",
    "Claude CLI (read-only)",
    ["claude"],
    ["ANTHROPIC_API_KEY"],
    ["-p", "--output-format", "text", "--permission-mode", "plan"],
    "--model",
    "--",
    false,
    (effort) => ["--effort", effort],
  ),
  defineNativeCliSpec(
    "codex",
    "Codex CLI (read-only)",
    ["codex"],
    ["OPENAI_API_KEY"],
    ["exec", "--sandbox", "read-only", "--skip-git-repo-check"],
    "-m",
    "--",
    false,
    (effort) => ["-c", `model_reasoning_effort=${effort}`],
  ),
  defineNativeCliSpec(
    "gemini",
    "Gemini CLI (read-only)",
    ["gemini"],
    ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_CLOUD_PROJECT", "GEMINI_CLI_HOME"],
    ["--approval-mode", "plan"],
    "-m",
    "-p",
    true,
  ),
  defineNativeCliSpec(
    "qwen",
    "Qwen CLI (read-only)",
    ["qwen"],
    ["OPENAI_API_KEY", "DASHSCOPE_API_KEY", "QWEN_API_KEY"],
    ["--approval-mode", "plan"],
    "-m",
    "-p",
    true,
  ),
  defineNativeCliSpec(
    "kimi",
    "Kimi CLI (read-only)",
    ["kimi"],
    ["MOONSHOT_API_KEY", "KIMI_API_KEY"],
    ["--plan"],
    "-m",
    "-p",
    true,
  ),
  defineNativeCliSpec(
    "cursor",
    "Cursor CLI (read-only)",
    ["cursor-agent"],
    ["CURSOR_API_KEY"],
    ["-p", "--mode=plan", "--output-format", "text"],
    "--model",
    "--",
  ),
  defineNativeCliSpec(
    "aider",
    "Aider CLI (read-only)",
    ["aider"],
    ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY"],
    ["--chat-mode", "ask", "--no-git", "--no-auto-commits", "--yes"],
    "--model",
    "--message",
  ),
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
      supportsEffort: spec.supportsEffort,
      timeoutMs: ctx.cliTimeoutMs,
      secrets: ctx.secretValues,
      source: "detected-cli",
      readOnlyMode: "enforced",
      platform: ctx.discoveryOpts.platform,
    }),
    skipRealpathDedup
      ? undefined
      : { executableKey: buildExecutableDedupKey(found, ctx.discoveryOpts.platform) },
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
    isOverride
      ? undefined
      : { executableKey: buildExecutableDedupKey(ampFound, ctx.discoveryOpts.platform) },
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
      isOverride
        ? undefined
        : { executableKey: buildExecutableDedupKey(found, ctx.discoveryOpts.platform) },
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

function registerAgUiIfConfigured(ctx: DetectionContext): void {
  if (!ctx.options.agUiUrl) return;
  registerAdapter(
    ctx,
    createAgUiUpstreamAdapter({
      endpointUrl: ctx.options.agUiUrl,
      fetchImpl: ctx.fetchImpl,
      secrets: ctx.secretValues,
    }),
  );
}

function finalizeDetectionResult(ctx: DetectionContext): DetectedProvidersResult {
  return {
    adapters: ctx.adapters,
    descriptors: ctx.adapters.map((adapter) => adapter.descriptor),
    secretValues: ctx.secretValues,
  };
}

/**
 * Synchronously discovers locally configured providers without probing network ports
 * or executing binaries, preserving backward compatibility.
 */
export function detectLocalProviders(
  options: DetectLocalProvidersOptions = {},
): DetectedProvidersResult {
  const ctx = createDetectionContext(options);
  registerAgUiIfConfigured(ctx);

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

  return finalizeDetectionResult(ctx);
}

/**
 * Asynchronously discovers local CLIs (including fingerprinted `agent`), host config,
 * API keys, and local model runtimes (Ollama & LM Studio; never blind-scanning 8080/8000).
 */
export async function detectLocalProvidersAsync(
  options: DetectLocalProvidersOptions = {},
): Promise<DetectedProvidersResult> {
  const ctx = createDetectionContext(options);
  registerAgUiIfConfigured(ctx);

  await registerConfigProvidersAsync(ctx);
  registerExplicitAcpSpecs(ctx);
  registerApiAdapters(ctx);
  await registerLocalRuntimesAsync(ctx);
  await registerCliAdaptersAsync(ctx);

  return finalizeDetectionResult(ctx);
}
