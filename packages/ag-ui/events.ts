import { z } from "zod";

export const AG_UI_COMPARE_CONTRACT_VERSION = "ag-ui-compare-v1";
export const PROVIDER_USAGE_SOURCE_NOTE = "as reported by the provider for this run";

export const CompareLaneSchema = z.enum(["raw", "pacehelm"]);
export type CompareLane = z.infer<typeof CompareLaneSchema>;

export const CompareProvenanceSchema = z.enum(["synthetic", "live"]);
export type CompareProvenance = z.infer<typeof CompareProvenanceSchema>;

export const CompareContextBoundarySchema = z.enum([
  "same_thread",
  "fresh_turn",
  "isolated_workspace",
]);
export type CompareContextBoundary = z.infer<typeof CompareContextBoundarySchema>;

export const UsageSemanticsSchema = z.enum([
  "inclusive_prompt_tokens",
  "exclusive_input_tokens",
  "unknown",
]);
export type UsageSemantics = z.infer<typeof UsageSemanticsSchema>;

export const CacheWriteBreakdownSchema = z
  .object({
    ephemeral5mTokens: z.number().int().nonnegative().optional(),
    ephemeral1hTokens: z.number().int().nonnegative().optional(),
  })
  .strict()
  .refine(
    (value) => value.ephemeral5mTokens !== undefined || value.ephemeral1hTokens !== undefined,
    { message: "cacheWriteBreakdown requires at least one TTL field." },
  );
export type CacheWriteBreakdown = z.infer<typeof CacheWriteBreakdownSchema>;

export const CompareProviderUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  totalTokens: z.number().int().nonnegative().optional(),
  cachedInputTokens: z.number().int().nonnegative().optional(),
  totalInputTokens: z.number().int().nonnegative().optional(),
  uncachedInputTokens: z.number().int().nonnegative().optional(),
  cacheWriteInputTokens: z.number().int().nonnegative().optional(),
  cacheWriteBreakdown: CacheWriteBreakdownSchema.optional(),
  toolUsePromptTokens: z.number().int().nonnegative().optional(),
  reasoningOutputTokens: z.number().int().nonnegative().optional(),
  canonicalOutputTokens: z.number().int().nonnegative().optional(),
  canonicalTotalTokens: z.number().int().nonnegative().optional(),
  cacheHitRate: z.number().min(0).max(1).optional(),
  usageSemantics: UsageSemanticsSchema.optional(),
  usageAnomaly: z.string().min(1).max(120).optional(),
  sourceNote: z.literal(PROVIDER_USAGE_SOURCE_NOTE),
});
export type CompareProviderUsage = z.infer<typeof CompareProviderUsageSchema>;

export const CompareLaneStateSchema = z.object({
  lane: CompareLaneSchema,
  provenance: CompareProvenanceSchema,
  modelCalled: z.boolean(),
  phase: z.string(),
  action: z.string(),
  readOnly: z.boolean(),
  freshStarted: z.boolean(),
  canUndoFresh: z.boolean(),
  tier: z.string().nullable(),
  effort: z.string().nullable(),
  contextBoundary: CompareContextBoundarySchema,
  modelLabel: z.string().nullable(),
  durationMs: z.number().nonnegative().nullable(),
  providerUsage: CompareProviderUsageSchema.nullable(),
  turnCount: z.number().int().nonnegative(),
  summaryNote: z.string().nullable(),
});
export type CompareLaneState = z.infer<typeof CompareLaneStateSchema>;

export const JsonPatchOpSchema = z.object({
  op: z.enum(["add", "replace", "remove"]),
  path: z.string().min(1),
  value: z.unknown().optional(),
});
export type JsonPatchOp = z.infer<typeof JsonPatchOpSchema>;

export const AgUiMessageSchema = z.object({
  id: z.string().min(1).optional(),
  role: z.enum(["user", "assistant", "system"]),
  content: z.string(),
});
export type AgUiMessage = z.infer<typeof AgUiMessageSchema>;

export const SAFE_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/+-]{0,127}$/;
export const SAFE_CORRELATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** Returns true when a forwarded model identifier is safe to pass to APIs or CLI flags. */
export function isValidForwardedModelId(value: string): boolean {
  return SAFE_MODEL_ID_RE.test(value);
}

const CorrelationIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(SAFE_CORRELATION_ID_RE, "Invalid correlation identifier.");

export const AgUiForwardedPropsSchema = z
  .object({
    lane: CompareLaneSchema.optional(),
    providerId: z.string().min(1).optional(),
    model: z
      .string()
      .min(1)
      .max(128)
      .regex(SAFE_MODEL_ID_RE, "Invalid model identifier.")
      .optional(),
    scenarioId: z.string().min(1).optional(),
    pairId: CorrelationIdSchema.optional(),
    taskId: CorrelationIdSchema.optional(),
    trialId: CorrelationIdSchema.optional(),
  })
  .strict();
export type AgUiForwardedProps = z.infer<typeof AgUiForwardedPropsSchema>;

export const AgUiRunInputSchema = z.object({
  threadId: z.string().min(1).max(160),
  runId: z.string().min(1).max(160),
  messages: z.array(AgUiMessageSchema).min(1).max(100),
  state: z.record(z.string(), z.unknown()).optional(),
  forwardedProps: AgUiForwardedPropsSchema.optional(),
});
export type AgUiRunInput = z.infer<typeof AgUiRunInputSchema>;

const EventBaseFields = {
  timestamp: z.number().int().nonnegative().optional(),
};

export const AgUiRunStartedEventSchema = z.object({
  type: z.literal("RUN_STARTED"),
  threadId: z.string().min(1),
  runId: z.string().min(1),
  ...EventBaseFields,
});

export const AgUiTextMessageStartEventSchema = z.object({
  type: z.literal("TEXT_MESSAGE_START"),
  messageId: z.string().min(1),
  role: z.literal("assistant"),
  ...EventBaseFields,
});

export const AgUiTextMessageContentEventSchema = z.object({
  type: z.literal("TEXT_MESSAGE_CONTENT"),
  messageId: z.string().min(1),
  delta: z.string(),
  ...EventBaseFields,
});

export const AgUiTextMessageEndEventSchema = z.object({
  type: z.literal("TEXT_MESSAGE_END"),
  messageId: z.string().min(1),
  ...EventBaseFields,
});

export const AgUiStateSnapshotEventSchema = z.object({
  type: z.literal("STATE_SNAPSHOT"),
  snapshot: z.record(z.string(), z.unknown()),
  ...EventBaseFields,
});

export const AgUiStateDeltaEventSchema = z.object({
  type: z.literal("STATE_DELTA"),
  delta: z.array(JsonPatchOpSchema),
  ...EventBaseFields,
});

export const AgUiCustomEventSchema = z.object({
  type: z.literal("CUSTOM"),
  name: z.string().min(1),
  value: z.unknown(),
  ...EventBaseFields,
});

export const AgUiRunFinishedEventSchema = z.object({
  type: z.literal("RUN_FINISHED"),
  threadId: z.string().min(1),
  runId: z.string().min(1),
  ...EventBaseFields,
});

export const AgUiRunErrorEventSchema = z.object({
  type: z.literal("RUN_ERROR"),
  message: z.string(),
  code: z.string().optional(),
  ...EventBaseFields,
});

export const AgUiEventSchema = z.discriminatedUnion("type", [
  AgUiRunStartedEventSchema,
  AgUiTextMessageStartEventSchema,
  AgUiTextMessageContentEventSchema,
  AgUiTextMessageEndEventSchema,
  AgUiStateSnapshotEventSchema,
  AgUiStateDeltaEventSchema,
  AgUiCustomEventSchema,
  AgUiRunFinishedEventSchema,
  AgUiRunErrorEventSchema,
]);
export type AgUiEvent = z.infer<typeof AgUiEventSchema>;

const FORBIDDEN_PATCH_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function unescapePointerSegment(segment: string): string {
  return segment.replaceAll("~1", "/").replaceAll("~0", "~");
}

function parseJsonPointer(path: string): string[] {
  if (!path.startsWith("/")) {
    throw new Error(`Invalid JSON Pointer path (must start with "/"): ${path}`);
  }
  const segments = path.slice(1).split("/").map(unescapePointerSegment);
  for (const segment of segments) {
    if (segment.length === 0) {
      throw new Error(`Invalid empty JSON Pointer segment in path: ${path}`);
    }
    if (FORBIDDEN_PATCH_KEYS.has(segment)) {
      throw new Error(`Disallowed JSON Pointer key "${segment}" in path: ${path}`);
    }
  }
  return segments;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneRecord<T>(value: T): T {
  return structuredClone(value);
}

/** Encodes a single AG-UI event as an HTTP Server-Sent Events frame. */
export function encodeAgUiSseEvent(event: AgUiEvent): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

function parseSseBlock(block: string): AgUiEvent | null {
  const dataLines: string[] = [];
  for (const line of block.split("\n")) {
    if (line.length === 0 || line.startsWith(":")) continue;
    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  if (dataLines.length === 0) return null;
  const rawPayload = dataLines.join("\n").trim();
  if (rawPayload.length === 0 || rawPayload === "[DONE]") return null;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawPayload);
  } catch {
    return null;
  }
  const validated = AgUiEventSchema.safeParse(parsedJson);
  return validated.success ? validated.data : null;
}

/** Parses complete SSE event frames from a streaming chunk buffer, retaining any incomplete tail. */
export function parseAgUiSseChunk(buffer: string): { events: AgUiEvent[]; rest: string } {
  const normalized = buffer.replaceAll("\r\n", "\n");
  const events: AgUiEvent[] = [];
  let cursor = 0;

  while (cursor < normalized.length) {
    const boundary = normalized.indexOf("\n\n", cursor);
    if (boundary === -1) break;
    const block = normalized.slice(cursor, boundary);
    const event = parseSseBlock(block);
    if (event !== null) {
      events.push(event);
    }
    cursor = boundary + 2;
  }

  return { events, rest: normalized.slice(cursor) };
}

function applySinglePatchOp(root: Record<string, unknown>, op: JsonPatchOp): void {
  const segments = parseJsonPointer(op.path);
  let current: Record<string, unknown> = root;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const key = segments[i];
    const next = current[key];
    if (!isPlainRecord(next)) {
      if (op.op === "remove") return;
      const created: Record<string, unknown> = {};
      current[key] = created;
      current = created;
    } else {
      current = next;
    }
  }
  const leaf = segments.at(-1);
  if (!leaf) return;
  if (op.op === "remove") {
    delete current[leaf];
  } else {
    current[leaf] = op.value;
  }
}

/** Applies RFC 6902-style add/replace/remove operations immutably with prototype-pollution guards. */
export function applyJsonPatch<T extends Record<string, unknown>>(
  target: T,
  ops: readonly JsonPatchOp[],
): T {
  const next = cloneRecord(target);
  for (const op of ops) {
    applySinglePatchOp(next, op);
  }
  return next;
}
