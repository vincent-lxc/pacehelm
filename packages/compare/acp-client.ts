import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isValidForwardedModelId } from "../ag-ui/events.ts";
import { resolveExecutableForSpawn } from "./discovery.ts";
import {
  createStreamingSecretRedactor,
  MAX_CLI_STREAM_BYTES,
  redactBridgeSecrets,
} from "./security.ts";
import { readComparePackageVersion } from "./version.ts";

export interface RunAcpPromptOptions {
  binaryPath: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  prompt: string;
  model?: string;
  timeoutMs: number;
  signal: AbortSignal;
  secrets?: readonly string[];
  maxStreamBytes?: number;
  killGraceMs?: number;
  platform?: NodeJS.Platform;
  nodeExecPath?: string;
  onDelta?: (delta: string) => void;
}

export interface RunAcpPromptResult {
  text: string;
  modelLabel?: string;
}

interface JsonRpcResponseMessage {
  jsonrpc?: string;
  id?: number | string | null;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
  method?: string;
  params?: Record<string, unknown>;
}

/** Deterministically rejects every ACP permission request without approving file, network, or shell access. */
export function buildAcpPermissionRejectResult(
  params: Record<string, unknown> | undefined,
): { outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } } {
  const options = Array.isArray(params?.options) ? params.options : [];
  for (const preferredKind of ["reject_once", "reject_always"]) {
    for (const candidate of options) {
      if (
        typeof candidate === "object" &&
        candidate !== null &&
        (candidate as { kind?: unknown }).kind === preferredKind &&
        typeof (candidate as { optionId?: unknown }).optionId === "string"
      ) {
        return {
          outcome: {
            outcome: "selected",
            optionId: (candidate as { optionId: string }).optionId,
          },
        };
      }
    }
  }
  return { outcome: { outcome: "cancelled" } };
}

function safeRemoveDir(dirPath: string): void {
  try {
    fs.rmSync(dirPath, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors on already-removed temp directories.
  }
}

function extractAgentMessageDelta(params: Record<string, unknown> | undefined): string | null {
  const update = params?.update;
  if (typeof update !== "object" || update === null) return null;
  const sessionUpdate = (update as { sessionUpdate?: unknown }).sessionUpdate;
  if (sessionUpdate !== "agent_message_chunk") return null;
  const content = (update as { content?: unknown }).content;
  if (typeof content !== "object" || content === null) return null;
  if ((content as { type?: unknown }).type !== "text") return null;
  const text = (content as { text?: unknown }).text;
  return typeof text === "string" && text.length > 0 ? text : null;
}

function writeJsonRpcMessage(
  stream: NodeJS.WritableStream | null,
  payload: Record<string, unknown>,
): void {
  if (
    !stream ||
    ("writableEnded" in stream && (stream as { writableEnded?: boolean }).writableEnded) ||
    ("destroyed" in stream && (stream as { destroyed?: boolean }).destroyed)
  ) {
    return;
  }
  try {
    stream.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
  } catch {
    // Ignore write failures when the child exited concurrently.
  }
}

interface PendingRpc {
  resolve: (result: Record<string, unknown>) => void;
  reject: (err: Error) => void;
}

/**
 * Runs a single turn against an Agent Client Protocol (ACP) stdio server using zero external dependencies.
 * Declares zero fs/terminal capabilities and deterministically rejects all permission requests.
 */
export async function runAcpPrompt(options: RunAcpPromptOptions): Promise<RunAcpPromptResult> {
  if (options.signal.aborted) {
    throw new Error("ACP execution aborted.");
  }
  if (options.model !== undefined && !isValidForwardedModelId(options.model)) {
    throw new Error("Invalid model identifier.");
  }

  const target = resolveExecutableForSpawn(options.binaryPath, {
    platform: options.platform,
    nodeExecPath: options.nodeExecPath,
  });
  const maxBytes = options.maxStreamBytes ?? MAX_CLI_STREAM_BYTES;
  const secrets = options.secrets ?? [];
  const killGraceMs = options.killGraceMs ?? 1_500;
  const tempCwd = fs.mkdtempSync(path.join(os.tmpdir(), "pacehelm-compare-acp-"));
  fs.chmodSync(tempCwd, 0o700);

  try {
    return await new Promise<RunAcpPromptResult>((resolve, reject) => {
      let settled = false;
      let terminating = false;
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let stdoutLineBuffer = "";
      let activeSessionId: string | null = null;
      let accumulatedText = "";
      const stderrChunks: Buffer[] = [];
      let nextId = 1;
      const pending = new Map<number, PendingRpc>();
      let killTimer: ReturnType<typeof setTimeout> | null = null;
      let exitTimer: ReturnType<typeof setTimeout> | null = null;
      let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

      const redactor = createStreamingSecretRedactor(secrets, (safeChunk) => {
        options.onDelta?.(safeChunk);
      });

      const child = spawn(target.command, [...target.prefixArgs, ...options.args], {
        shell: false,
        cwd: tempCwd,
        env: options.env,
        stdio: ["pipe", "pipe", "pipe"],
      });

      child.stdin?.on("error", () => {
        // Ignore broken pipe (EPIPE) when child closes stdin or exits early.
      });

      const clearTimers = () => {
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        if (exitTimer) {
          clearTimeout(exitTimer);
          exitTimer = null;
        }
        if (killTimer) {
          clearTimeout(killTimer);
          killTimer = null;
        }
        options.signal.removeEventListener("abort", onAbort);
      };

      const rejectAllPending = (err: Error) => {
        for (const entry of pending.values()) {
          entry.reject(err);
        }
        pending.clear();
      };

      const terminateProcess = () => {
        if (terminating) return;
        terminating = true;
        try {
          child.stdin?.end();
        } catch {
          // Ignore stdin close errors.
        }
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
      };

      const failRun = (reason: string) => {
        const safeErr = new Error(redactBridgeSecrets(reason, secrets));
        if (!settled) {
          settled = true;
          clearTimers();
          rejectAllPending(safeErr);
          terminateProcess();
          reject(safeErr);
        }
      };

      const finishRun = (result: RunAcpPromptResult) => {
        if (settled) return;
        settled = true;
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        options.signal.removeEventListener("abort", onAbort);
        redactor.flush();
        try {
          child.stdin?.end();
        } catch {
          // Ignore stdin close errors.
        }
        exitTimer = setTimeout(() => {
          exitTimer = null;
          terminateProcess();
        }, 250);
        exitTimer.unref?.();
        resolve({
          text: redactBridgeSecrets(result.text, secrets),
          ...(result.modelLabel ? { modelLabel: result.modelLabel } : {}),
        });
      };

      const onAbort = () => {
        if (activeSessionId) {
          writeJsonRpcMessage(child.stdin, {
            method: "session/cancel",
            params: { sessionId: activeSessionId },
          });
        }
        failRun("ACP execution aborted.");
      };

      const sendRequest = (
        method: string,
        params: Record<string, unknown>,
      ): Promise<Record<string, unknown>> =>
        new Promise((reqResolve, reqReject) => {
          if (settled) {
            reqReject(new Error("ACP session already closed."));
            return;
          }
          const id = nextId++;
          pending.set(id, { resolve: reqResolve, reject: reqReject });
          writeJsonRpcMessage(child.stdin, { id, method, params });
        });

      const handleServerMessage = (rawLine: string) => {
        const line = rawLine.trim();
        if (!line) return;
        let msg: JsonRpcResponseMessage;
        try {
          msg = JSON.parse(line) as JsonRpcResponseMessage;
        } catch {
          return;
        }

        if (typeof msg.method === "string") {
          if (msg.method === "session/update") {
            const delta = extractAgentMessageDelta(msg.params);
            if (delta) {
              accumulatedText += delta;
              redactor.push(delta);
            }
            return;
          }
          if (msg.id !== undefined && msg.id !== null) {
            if (msg.method === "session/request_permission") {
              writeJsonRpcMessage(child.stdin, {
                id: msg.id,
                result: buildAcpPermissionRejectResult(msg.params),
              });
              return;
            }
            writeJsonRpcMessage(child.stdin, {
              id: msg.id,
              error: {
                code: -32601,
                message: "Disabled in PaceHelm read-only compare mode.",
              },
            });
          }
          return;
        }

        if (typeof msg.id === "number" && pending.has(msg.id)) {
          const waiter = pending.get(msg.id)!;
          pending.delete(msg.id);
          if (msg.error) {
            const rpcErr = new Error(
              redactBridgeSecrets(
                `ACP RPC error (${msg.error.code ?? -32000}): ${msg.error.message ?? "unknown"}`,
                secrets,
              ),
            );
            (rpcErr as Error & { rpcCode?: number }).rpcCode = msg.error.code;
            waiter.reject(rpcErr);
            return;
          }
          waiter.resolve(msg.result ?? {});
        }
      };

      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });

      timeoutTimer = setTimeout(() => {
        failRun(`ACP execution timed out after ${options.timeoutMs}ms.`);
      }, options.timeoutMs);
      timeoutTimer.unref?.();

      child.stdout?.on("data", (chunk: Buffer) => {
        stdoutBytes += chunk.byteLength;
        if (stdoutBytes > maxBytes) {
          failRun(`ACP stdout exceeded ${maxBytes} byte limit.`);
          return;
        }
        stdoutLineBuffer += chunk.toString("utf8");
        let newlineIdx = stdoutLineBuffer.indexOf("\n");
        while (newlineIdx !== -1) {
          const line = stdoutLineBuffer.slice(0, newlineIdx);
          stdoutLineBuffer = stdoutLineBuffer.slice(newlineIdx + 1);
          handleServerMessage(line);
          newlineIdx = stdoutLineBuffer.indexOf("\n");
        }
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        stderrBytes += chunk.byteLength;
        if (stderrBytes > maxBytes) {
          failRun(`ACP stderr exceeded ${maxBytes} byte limit.`);
          return;
        }
        stderrChunks.push(chunk);
      });

      child.once("exit", () => {
        if (exitTimer) {
          clearTimeout(exitTimer);
          exitTimer = null;
        }
        if (killTimer) {
          clearTimeout(killTimer);
          killTimer = null;
        }
      });

      child.on("error", (err) => {
        failRun(`ACP launch failed: ${err.message}`);
      });

      child.on("close", (code, sig) => {
        clearTimers();
        safeRemoveDir(tempCwd);
        if (stdoutLineBuffer.trim().length > 0) {
          handleServerMessage(stdoutLineBuffer);
          stdoutLineBuffer = "";
        }
        if (!settled) {
          const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();
          const detail = stderrText || `exit code ${code ?? sig ?? "unknown"}`;
          failRun(`ACP process exited before completing prompt: ${detail.slice(0, 300)}`);
        }
      });

      void (async () => {
        await sendRequest("initialize", {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: {
            name: "pacehelm-compare",
            version: readComparePackageVersion(),
          },
        });

        const sessionResult = await sendRequest("session/new", {
          cwd: tempCwd,
          mcpServers: [],
        });
        const sessionId = sessionResult.sessionId;
        if (typeof sessionId !== "string" || sessionId.length === 0) {
          throw new Error("ACP server returned invalid sessionId.");
        }
        activeSessionId = sessionId;

        let effectiveModelLabel: string | undefined;
        if (options.model) {
          try {
            await sendRequest("session/set_model", {
              sessionId,
              modelId: options.model,
            });
            effectiveModelLabel = options.model;
          } catch (err) {
            const rpcCode = (err as Error & { rpcCode?: number }).rpcCode;
            if (rpcCode !== -32601) {
              throw err;
            }
          }
        }

        await sendRequest("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: options.prompt }],
        });

        finishRun({
          text: accumulatedText.trim(),
          ...(effectiveModelLabel ? { modelLabel: effectiveModelLabel } : {}),
        });
      })().catch((err) => {
        failRun(err instanceof Error ? err.message : "ACP protocol error.");
      });
    });
  } finally {
    safeRemoveDir(tempCwd);
  }
}
