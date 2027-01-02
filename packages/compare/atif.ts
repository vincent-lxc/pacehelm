import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  CompareContextBoundarySchema,
  CompareLaneSchema,
  PROVIDER_USAGE_SOURCE_NOTE,
  SAFE_CORRELATION_ID_RE,
  type CompareProviderUsage,
} from "../ag-ui/events.ts";
import {
  assertNotRepoOrBundlePath,
  assertSafeBundleDirForWrite,
  assertSafeNonSymlinkPath,
  atomicWriteFileSync,
  BundleCallRecordSchema,
  BundleErrorCodeSchema,
  BundleManifestSchema,
  BundleScoresFileSchema,
  BundleTurnRecordSchema,
  canonicalizeJson,
  COMPARE_BUNDLE_SCHEMA_VERSION,
  compareCodeUnits,
  computeLaneMappingSha256,
  DEFAULT_RUBRIC_WEIGHTS,
  DEFAULT_TIE_BAND,
  LaneMapFileSchema,
  priceSingleCall,
  PricingTableSchema,
  readBoundedNonSymlinkFile,
  RubricWeightsSchema,
  sha256Hex,
  validateScoresAgainstTurnsAndMap,
  type BundleCallRecord,
  type BundleManifest,
  type BundleScoresFile,
  type BundleTurnRecord,
  type LaneMapFile,
} from "./bundle.ts";
import { classifyUsageStatus, initialPricingStatusForUsage } from "./providers.ts";
import { redactBridgeSecrets } from "./security.ts";
import { readComparePackageVersion } from "./version.ts";

export const ATIF_SCHEMA_VERSION = "ATIF-v2.0" as const;
export const ATIF_COMPARE_EXTENSION_NAMESPACE = "dev.pacehelm.compare.v1" as const;
export const ATIF_HARBOR_V1_EXTENSION_NAMESPACE = "com.harborframework.v1" as const;
export const ATIF_DEFAULT_REDACTION_CODE = "pacehelm_default_no_text" as const;

export const MAX_ATIF_FILE_BYTES = 64 * 1024 * 1024;
export const MAX_ATIF_CLI_FILE_BYTES = 256 * 1024 * 1024;
export const MAX_ATIF_LINE_BYTES = 1 * 1024 * 1024;
export const MAX_ATIF_CLI_LINE_BYTES = 16 * 1024 * 1024;
export const MAX_ATIF_CUMULATIVE_EXPANDED_BYTES = 128 * 1024 * 1024;
export const MAX_ATIF_RECORDS = 200_000;
export const MAX_OBJECTS_PER_RECORD = 50_000;
export const MAX_TOTAL_OBJECTS = 2_000_000;
export const MAX_CALLS_PER_TURN = 64;
export const MAX_TOTAL_CALLS = 500_000;
export const MAX_JSON_DEPTH = 64;
export const MAX_ATIF_OUTPUT_BYTES = 256 * 1024 * 1024;
export const ATIF_HEAP_SAMPLE_INTERVAL = 1_024;
export const DEFAULT_ATIF_HEAP_SOFT_LIMIT_BYTES = 512 * 1024 * 1024;

const ATIF_READ_CHUNK_BYTES = 64 * 1024;
const MAX_IMPORTED_TEXT_CHARS = 128 * 1024;
const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd] as const;
const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const RFC3339_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?([Zz]|[+-](\d{2}):(\d{2}))$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SHA256_URN_RE = /^urn:sha256:[0-9a-f]{64}$/;
const SENSITIVE_HEADER_NAMES = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
]);
const POSIX_REDACTED_ROOTS = new Set(["Users", "home", "data", "root", "var", "tmp"]);

export type AtifDocumentFormat = "trajectories" | "events";
export type AtifSourceFormat = "pacehelm_native" | "lossy_native";

export interface AtifFsConstantsOverride {
  O_RDONLY?: number;
  O_WRONLY?: number;
  O_CREAT?: number;
  O_EXCL?: number;
  O_NOFOLLOW?: number;
  O_NONBLOCK?: number;
}

export interface AtifParseLimits {
  maxFileBytes?: number;
  maxLineBytes?: number;
  maxCumulativeExpandedBytes?: number;
  maxRecords?: number;
  maxObjectsPerRecord?: number;
  maxTotalObjects?: number;
  maxCallsPerTurn?: number;
  maxTotalCalls?: number;
  maxJsonDepth?: number;
  heapSoftLimitBytes?: number;
  heapUsedFn?: () => number;
  allowDegradedPlatformSecurityForTests?: boolean;
  fsConstantsOverride?: AtifFsConstantsOverride;
  onBeforeJsonParse?: (line: string, lineNumber: number) => void;
}

interface ResolvedAtifLimits {
  maxFileBytes: number;
  maxLineBytes: number;
  maxCumulativeExpandedBytes: number;
  maxRecords: number;
  maxObjectsPerRecord: number;
  maxTotalObjects: number;
  maxCallsPerTurn: number;
  maxTotalCalls: number;
  maxJsonDepth: number;
  heapSoftLimitBytes: number;
  heapUsedFn: () => number;
  allowDegradedPlatformSecurityForTests: boolean;
  fsConstants: AtifFsConstantsOverride;
  onBeforeJsonParse?: (line: string, lineNumber: number) => void;
}

export interface AtifPairMetadata {
  pacehelmVersion?: string;
  policyVersion?: string;
}

export interface AtifLoadedBundle {
  sourcePath: string;
  documentType: AtifDocumentFormat;
  sourceFormat: AtifSourceFormat;
  manifest: BundleManifest;
  turnsBytes: Buffer;
  turns: BundleTurnRecord[];
  scores: BundleScoresFile | null;
  laneMap: LaneMapFile | null;
  lossyFields: string[];
  projectedSha256Match: boolean | null;
  platformSecurityDegraded: boolean;
  warnings: string[];
  pairMetadata: Map<string, AtifPairMetadata>;
}

export interface AtifValidationResult {
  valid: boolean;
  documentType: AtifDocumentFormat | null;
  recordCount: number;
  trajectoryCount: number;
  stepCount: number;
  hasPacehelmExtensions: boolean;
  projectedSha256Match: boolean | null;
  platformSecurityDegraded: boolean;
  errors: string[];
  warnings: string[];
}

export interface AtifExportOptions {
  bundleDir: string;
  outPath: string;
  format?: AtifDocumentFormat;
  includeText?: boolean;
  includeScores?: boolean;
  secrets?: readonly string[];
  maxOutputBytes?: number;
  allowDegradedPlatformSecurityForTests?: boolean;
  fsConstantsOverride?: AtifFsConstantsOverride;
}

export interface AtifExportResult {
  outPath: string;
  format: AtifDocumentFormat;
  recordCount: number;
  trajectoryCount: number;
  stepCount: number;
  turnCount: number;
  callsCount: number;
  bytesWritten: number;
  sourceSha256: string;
  projectedSha256: string;
  includesText: boolean;
  includesScores: boolean;
  platformSecurityDegraded: boolean;
}

export interface AtifReadOptions extends AtifParseLimits {
  defaultLane?: "raw" | "pacehelm";
  includeText?: boolean;
}

export interface AtifImportOptions extends AtifReadOptions {
  atifPath: string;
  outBundleDir: string;
}

export interface AtifImportResult {
  outBundleDir: string;
  sourceFormat: AtifSourceFormat;
  manifest: BundleManifest;
  turnCount: number;
  callsCount: number;
  lossyFields: string[];
  scoresRestored: boolean;
  platformSecurityDegraded: boolean;
}

export interface AtifCliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

export type AtifCliArgs =
  | { command: "help" }
  | {
      command: "export";
      bundleDir: string;
      outPath: string;
      format: AtifDocumentFormat;
      includeText: boolean;
      includeScores: boolean;
    }
  | {
      command: "import";
      atifPath: string;
      outBundleDir: string;
      defaultLane: "raw" | "pacehelm";
      includeText: boolean;
      maxFileBytes?: number;
      maxLineBytes?: number;
    }
  | {
      command: "validate";
      atifPath: string;
      strictPacehelm: boolean;
      maxFileBytes?: number;
      maxLineBytes?: number;
    };

// ============================================================================
// Timestamp & Official ATIF v2.0 Strict Zod Schemas (harbor-framework/atif@19b2ecc0)
// ============================================================================

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

/** Validates an RFC 3339 date-time string with explicit timezone offset and real calendar bounds. */
export function isValidRfc3339Timestamp(value: string): boolean {
  const m = RFC3339_RE.exec(value);
  if (!m) return false;
  const year = Number.parseInt(m[1]!, 10);
  const month = Number.parseInt(m[2]!, 10);
  const day = Number.parseInt(m[3]!, 10);
  const hour = Number.parseInt(m[4]!, 10);
  const minute = Number.parseInt(m[5]!, 10);
  const second = Number.parseInt(m[6]!, 10);
  if (month < 1 || month > 12) return false;
  if (day < 1 || day > daysInMonth(year, month)) return false;
  if (hour > 23 || minute > 59 || second > 60) return false;
  if (m[8] !== undefined && m[9] !== undefined) {
    const offHour = Number.parseInt(m[8], 10);
    const offMin = Number.parseInt(m[9], 10);
    if (offHour > 23 || offMin > 59) return false;
  }
  return true;
}

const NonNegSafeIntSchema = z
  .number()
  .refine((v) => Number.isSafeInteger(v) && v >= 0, "Expected non-negative safe integer.");
const PosSafeIntSchema = z
  .number()
  .refine((v) => Number.isSafeInteger(v) && v >= 1, "Expected positive safe integer.");
const NonNegFiniteSchema = z
  .number()
  .refine((v) => Number.isFinite(v) && v >= 0, "Expected non-negative finite number.");
const FiniteNumberSchema = z
  .number()
  .refine((v) => Number.isFinite(v), "Expected finite number.");
const SafeIntSchema = z
  .number()
  .refine((v) => Number.isSafeInteger(v), "Expected safe integer.");
const JsonObjectSchema = z.record(z.string(), z.unknown());

export const AtifTimestampSchema = z
  .string()
  .refine(isValidRfc3339Timestamp, "Expected valid RFC 3339 timestamp with explicit timezone offset.");

export const AtifExtensionsSchema = z.record(z.string().min(1), JsonObjectSchema);

const AtifSha256UrnSchema = z.string().regex(SHA256_URN_RE, "Expected urn:sha256:<64-hex>.");
const AtifSha256HexSchema = z.string().regex(SHA256_HEX_RE, "Expected 64-char lowercase hex SHA-256.");
const AtifActionExecutorSchema = z.enum(["client", "environment", "provider", "external"]);
const AtifStepSourceSchema = z.enum(["system", "user", "agent"]);
const AtifDocumentTypeSchema = z.enum(["events", "trajectories"]);
const AtifContentPartTypeSchema = z.enum([
  "text",
  "reasoning",
  "data",
  "image",
  "audio",
  "video",
  "document",
  "action",
]);
const AtifOutputContentPartTypeSchema = z.enum([
  "text",
  "reasoning",
  "data",
  "image",
  "audio",
  "video",
  "document",
]);

const AtifPrincipalSchema = z
  .object({
    identifier: z.string().min(1).optional(),
    extensions: AtifExtensionsSchema.optional(),
  })
  .strict();

const AtifErrorInfoSchema = z
  .object({
    code: z.string().optional(),
    message: z.string().optional(),
    extensions: AtifExtensionsSchema.optional(),
  })
  .strict();

const AtifBlobReferenceSchema = z
  .object({
    digest: AtifSha256UrnSchema.optional(),
    uri: z.string().min(1).optional(),
    media_type: z.string().min(1),
    size_bytes: NonNegSafeIntSchema.optional(),
    filename: z.string().optional(),
  })
  .strict()
  .refine((v) => v.digest !== undefined || v.uri !== undefined, "BlobReference requires digest or uri.");

const AtifTruncationInfoSchema = z
  .object({
    original_bytes: NonNegSafeIntSchema.optional(),
    strategy: z.enum(["head", "tail", "head_tail"]).optional(),
    blob: AtifBlobReferenceSchema.optional(),
    extensions: AtifExtensionsSchema.optional(),
  })
  .strict();

const AtifRedactionInfoSchema = z
  .object({
    strategy: z.string().min(1),
    reason: z.string().min(1),
    code: z.string().optional(),
    count: PosSafeIntSchema.optional(),
    extensions: AtifExtensionsSchema.optional(),
  })
  .strict();

const AtifFieldModificationSchema = z
  .object({
    truncation: AtifTruncationInfoSchema.optional(),
    redactions: z.array(AtifRedactionInfoSchema).min(1).optional(),
    extensions: AtifExtensionsSchema.optional(),
  })
  .strict()
  .refine(
    (v) => v.truncation !== undefined || v.redactions !== undefined || v.extensions !== undefined,
    "FieldModification must contain at least one property.",
  );

const AtifModifiedFieldsMapSchema = z.record(z.string(), AtifFieldModificationSchema);

const AtifMediaSourceSchema = z
  .object({
    digest: AtifSha256UrnSchema.optional(),
    uri: z.string().min(1).optional(),
    media_type: z.string().min(1),
    size_bytes: NonNegSafeIntSchema.optional(),
    filename: z.string().optional(),
    duration_sec: NonNegFiniteSchema.optional(),
  })
  .strict()
  .refine((v) => v.digest !== undefined || v.uri !== undefined, "MediaSource requires digest or uri.");

const AtifReasoningContentSchema = z
  .object({
    text: z.string().optional(),
    summarized: z.boolean().optional(),
    signature: z.string().optional(),
  })
  .strict();

function validateContentPartOneOf(
  part: {
    type?: string;
    text?: unknown;
    reasoning?: unknown;
    data?: unknown;
    source?: unknown;
    action_id?: unknown;
  },
  ctx: z.RefinementCtx,
  requireType: boolean,
  allowAction: boolean,
): void {
  const present: string[] = [];
  if (part.text !== undefined) present.push("text");
  if (part.reasoning !== undefined) present.push("reasoning");
  if (part.data !== undefined) present.push("data");
  if (part.source !== undefined) present.push("source");
  if (allowAction && part.action_id !== undefined) present.push("action_id");
  if (present.length !== 1) {
    ctx.addIssue({
      code: "custom",
      message: "ContentPart must contain exactly one payload field.",
    });
    return;
  }
  const kind = present[0]!;
  if (requireType && part.type === undefined) {
    ctx.addIssue({ code: "custom", message: "ContentPart requires explicit type." });
    return;
  }
  if (part.type === undefined) return;
  const isMedia =
    part.type === "image" ||
    part.type === "audio" ||
    part.type === "video" ||
    part.type === "document";
  let matches = part.type === kind;
  if (kind === "source") {
    matches = isMedia;
  } else if (kind === "action_id") {
    matches = part.type === "action";
  }
  if (!matches) {
    ctx.addIssue({
      code: "custom",
      message: `ContentPart type "${part.type}" does not match payload "${kind}".`,
    });
  }
}

function buildContentPartSchema(requireType: boolean) {
  return z
    .object({
      type: AtifContentPartTypeSchema.optional(),
      text: z.string().optional(),
      reasoning: AtifReasoningContentSchema.optional(),
      data: JsonObjectSchema.optional(),
      source: AtifMediaSourceSchema.optional(),
      action_id: z.string().min(1).optional(),
      modified_fields: AtifModifiedFieldsMapSchema.optional(),
      extensions: AtifExtensionsSchema.optional(),
    })
    .strict()
    .superRefine((part, ctx) => validateContentPartOneOf(part, ctx, requireType, true));
}

function buildOutputContentPartSchema(requireType: boolean) {
  return z
    .object({
      type: AtifOutputContentPartTypeSchema.optional(),
      text: z.string().optional(),
      reasoning: AtifReasoningContentSchema.optional(),
      data: JsonObjectSchema.optional(),
      source: AtifMediaSourceSchema.optional(),
      modified_fields: AtifModifiedFieldsMapSchema.optional(),
      extensions: AtifExtensionsSchema.optional(),
    })
    .strict()
    .superRefine((part, ctx) => validateContentPartOneOf(part, ctx, requireType, false));
}

export const AtifContentPartSchema = buildContentPartSchema(true);
export const AtifContentPartEventSchema = buildContentPartSchema(false);
export const AtifOutputContentPartSchema = buildOutputContentPartSchema(true);
export const AtifOutputContentPartEventSchema = buildOutputContentPartSchema(false);

const AtifCitationSchema = z
  .object({
    uri: z.string().optional(),
    title: z.string().optional(),
    cited_text: z.string().optional(),
    extensions: AtifExtensionsSchema.optional(),
  })
  .strict();

const AtifCompactionInfoSchema = z
  .object({
    trigger: z.string().min(1).optional(),
    boundary: z.string().min(1).optional(),
    event_id_start: z.string().optional(),
    event_id_end: z.string().optional(),
    step_id_start: PosSafeIntSchema.optional(),
    step_id_end: PosSafeIntSchema.optional(),
    summary: z.string().optional(),
    tokens_before: NonNegSafeIntSchema.optional(),
    tokens_after: NonNegSafeIntSchema.optional(),
    compaction_trajectory_id: z.string().optional(),
    extensions: AtifExtensionsSchema.optional(),
  })
  .strict();

function checkTokenInvariants(
  metrics: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    reasoning?: number;
  },
  labels: { input: string; output: string; cacheRead: string; cacheWrite: string; reasoning: string },
  ctx: z.RefinementCtx,
): void {
  if (metrics.cacheRead !== undefined && metrics.input === undefined) {
    ctx.addIssue({ code: "custom", message: `${labels.cacheRead} requires ${labels.input}.` });
  }
  if (metrics.cacheWrite !== undefined && metrics.input === undefined) {
    ctx.addIssue({ code: "custom", message: `${labels.cacheWrite} requires ${labels.input}.` });
  }
  if (metrics.reasoning !== undefined && metrics.output === undefined) {
    ctx.addIssue({ code: "custom", message: `${labels.reasoning} requires ${labels.output}.` });
  }
  if (metrics.input !== undefined) {
    const cacheSum = (metrics.cacheRead ?? 0) + (metrics.cacheWrite ?? 0);
    if (!Number.isSafeInteger(cacheSum) || cacheSum > metrics.input) {
      ctx.addIssue({
        code: "custom",
        message: `${labels.input} must be >= ${labels.cacheRead} + ${labels.cacheWrite}.`,
      });
    }
  }
  if (metrics.output !== undefined && (metrics.reasoning ?? 0) > metrics.output) {
    ctx.addIssue({
      code: "custom",
      message: `${labels.output} must be >= ${labels.reasoning}.`,
    });
  }
}

const STEP_TOKEN_LABELS = {
  input: "input_tokens",
  output: "output_tokens",
  cacheRead: "cache_read_tokens",
  cacheWrite: "cache_write_tokens",
  reasoning: "reasoning_tokens",
};

const FINAL_TOKEN_LABELS = {
  input: "total_input_tokens",
  output: "total_output_tokens",
  cacheRead: "total_cache_read_tokens",
  cacheWrite: "total_cache_write_tokens",
  reasoning: "total_reasoning_tokens",
};

export const AtifGranularTokenUsageSchema = z
  .object({
    model_name: z.string().optional(),
    modality: z.string().min(1).optional(),
    input_tokens: NonNegSafeIntSchema.optional(),
    output_tokens: NonNegSafeIntSchema.optional(),
    cache_read_tokens: NonNegSafeIntSchema.optional(),
    cache_write_tokens: NonNegSafeIntSchema.optional(),
    reasoning_tokens: NonNegSafeIntSchema.optional(),
    cost_usd: NonNegFiniteSchema.optional(),
  })
  .strict()
  .superRefine((m, ctx) =>
    checkTokenInvariants(
      {
        input: m.input_tokens,
        output: m.output_tokens,
        cacheRead: m.cache_read_tokens,
        cacheWrite: m.cache_write_tokens,
        reasoning: m.reasoning_tokens,
      },
      STEP_TOKEN_LABELS,
      ctx,
    ),
  );

const AtifStepMetricsStructSchema = z
  .object({
    input_tokens: NonNegSafeIntSchema.optional(),
    output_tokens: NonNegSafeIntSchema.optional(),
    cache_read_tokens: NonNegSafeIntSchema.optional(),
    cache_write_tokens: NonNegSafeIntSchema.optional(),
    reasoning_tokens: NonNegSafeIntSchema.optional(),
    cost_usd: NonNegFiniteSchema.optional(),
    cost_source: z.string().min(1).optional(),
    retry_count: NonNegSafeIntSchema.optional(),
    time_to_first_token_ms: NonNegFiniteSchema.optional(),
    duration_ms: NonNegFiniteSchema.optional(),
    response_id: z.string().optional(),
    prompt_token_ids: z.array(SafeIntSchema).optional(),
    completion_token_ids: z.array(SafeIntSchema).optional(),
    logprobs: z.array(FiniteNumberSchema).optional(),
    granular: z.array(AtifGranularTokenUsageSchema).optional(),
    extensions: AtifExtensionsSchema.optional(),
  })
  .strict();

export const AtifStepMetricsSchema = AtifStepMetricsStructSchema.superRefine((m, ctx) =>
  checkTokenInvariants(
    {
      input: m.input_tokens,
      output: m.output_tokens,
      cacheRead: m.cache_read_tokens,
      cacheWrite: m.cache_write_tokens,
      reasoning: m.reasoning_tokens,
    },
    STEP_TOKEN_LABELS,
    ctx,
  ),
);

const AtifFinalMetricsStructSchema = z
  .object({
    total_input_tokens: NonNegSafeIntSchema.optional(),
    total_output_tokens: NonNegSafeIntSchema.optional(),
    total_cache_read_tokens: NonNegSafeIntSchema.optional(),
    total_cache_write_tokens: NonNegSafeIntSchema.optional(),
    total_reasoning_tokens: NonNegSafeIntSchema.optional(),
    total_cost_usd: NonNegFiniteSchema.optional(),
    cost_source: z.string().min(1).optional(),
    total_steps: NonNegSafeIntSchema.optional(),
    total_llm_calls: NonNegSafeIntSchema.optional(),
    total_duration_ms: NonNegFiniteSchema.optional(),
    granular: z.array(AtifGranularTokenUsageSchema).optional(),
    extensions: AtifExtensionsSchema.optional(),
  })
  .strict();

export const AtifFinalMetricsSchema = AtifFinalMetricsStructSchema.superRefine((m, ctx) =>
  checkTokenInvariants(
    {
      input: m.total_input_tokens,
      output: m.total_output_tokens,
      cacheRead: m.total_cache_read_tokens,
      cacheWrite: m.total_cache_write_tokens,
      reasoning: m.total_reasoning_tokens,
    },
    FINAL_TOKEN_LABELS,
    ctx,
  ),
);

const AtifModelMetadataSchema = z
  .object({
    name: z.string().optional(),
    provider: z.string().optional(),
    version: z.string().optional(),
    reasoning_effort: z.string().optional(),
    reasoning_budget: NonNegFiniteSchema.optional(),
    context_window_tokens: NonNegSafeIntSchema.optional(),
    supported_modalities: z.array(z.string().min(1)).optional(),
    parameters: JsonObjectSchema.optional(),
    identifier: z.string().min(1).optional(),
    extensions: AtifExtensionsSchema.optional(),
  })
  .strict();

const AtifSkillDefinitionSchema = z
  .object({
    name: z.string().min(1),
    description: z.string().optional(),
    version: z.string().optional(),
    uri: z.string().optional(),
    identifier: z.string().min(1).optional(),
    type: z.string().optional(),
    source: AtifBlobReferenceSchema.optional(),
    extensions: AtifExtensionsSchema.optional(),
  })
  .strict();

const AtifMcpServerDefinitionSchema = z
  .object({
    name: z.string().min(1),
    transport: z.string().optional(),
    uri: z.string().optional(),
    command: z.string().optional(),
    args: z.array(z.string()).optional(),
    version: z.string().optional(),
    identifier: z.string().min(1).optional(),
    tools: z.array(z.string()).optional(),
    extensions: AtifExtensionsSchema.optional(),
  })
  .strict();

const AtifSubagentDefinitionSchema = z
  .object({
    name: z.string().min(1),
    description: z.string().optional(),
    model_name: z.string().optional(),
    system_instructions: z.string().optional(),
    allowed_tools: z.array(z.string()).optional(),
    identifier: z.string().min(1).optional(),
    modified_fields: AtifModifiedFieldsMapSchema.optional(),
    extensions: AtifExtensionsSchema.optional(),
  })
  .strict();

const AtifToolDefinitionSchema = z
  .object({
    name: z.string().min(1),
    title: z.string().optional(),
    description: z.string().optional(),
    input_schema: JsonObjectSchema.optional(),
    output_schema: JsonObjectSchema.optional(),
    annotations: JsonObjectSchema.optional(),
    executor: AtifActionExecutorSchema.optional(),
    mcp_server: z.string().optional(),
    identifier: z.string().min(1).optional(),
    extensions: AtifExtensionsSchema.optional(),
  })
  .strict();

const AtifAgentMetadataPatchSchema = z
  .object({
    name: z.string().min(1).optional(),
    version: z.string().optional(),
    role: z.string().optional(),
    identifier: z.string().min(1).optional(),
    model: AtifModelMetadataSchema.optional(),
    system_instructions: z.string().optional(),
    skills: z.array(AtifSkillDefinitionSchema).optional(),
    mcp_servers: z.array(AtifMcpServerDefinitionSchema).optional(),
    subagents: z.array(AtifSubagentDefinitionSchema).optional(),
    tools: z.array(AtifToolDefinitionSchema).optional(),
    modified_fields: AtifModifiedFieldsMapSchema.optional(),
    extensions: AtifExtensionsSchema.optional(),
  })
  .strict();

const AtifAgentMetadataSchema = AtifAgentMetadataPatchSchema.extend({
  name: z.string().min(1),
}).strict();

const AtifSandboxMetadataSchema = z
  .object({
    type: z.string().optional(),
    image: z.string().optional(),
    network_restricted: z.boolean().optional(),
    filesystem_restricted: z.boolean().optional(),
    writable_roots: z.array(z.string()).optional(),
    approval_mode: z.string().optional(),
    extensions: AtifExtensionsSchema.optional(),
  })
  .strict();

const AtifVcsMetadataSchema = z
  .object({
    system: z.string().optional(),
    repo_uri: z.string().optional(),
    root_dir: z.string().optional(),
    branch: z.string().optional(),
    commit: z.string().optional(),
    dirty: z.boolean().optional(),
    diff: AtifBlobReferenceSchema.optional(),
    extensions: AtifExtensionsSchema.optional(),
  })
  .strict();

const AtifEnvironmentDefinitionSchema = z
  .object({
    name: z.string().min(1).optional(),
    os: z.string().optional(),
    os_version: z.string().optional(),
    arch: z.string().optional(),
    cwd: z.string().optional(),
    shell: z.string().optional(),
    identifier: z.string().min(1).optional(),
    sandbox: AtifSandboxMetadataSchema.optional(),
    vcs: AtifVcsMetadataSchema.optional(),
    extensions: AtifExtensionsSchema.optional(),
  })
  .strict();

const AtifApprovalInfoSchema = z
  .object({
    decision: z.enum(["approved", "rejected", "timeout"]),
    authority: z.enum(["user", "agent", "policy"]),
    reason: z.string().optional(),
    reviewer: z.string().optional(),
    decision_time: AtifTimestampSchema.optional(),
    extensions: AtifExtensionsSchema.optional(),
  })
  .strict();

const AtifEventBranchSchema = z
  .object({
    after_event_id: z.string().min(1).optional(),
    reason: z.string().min(1).optional(),
  })
  .strict();

export const AtifExtensionPayloadSchema = z
  .object({
    namespace: z.string().min(1),
    data: JsonObjectSchema,
  })
  .strict();

export const AtifSessionSchema = z
  .object({
    title: z.string().optional(),
    principal: AtifPrincipalSchema.optional(),
    start_time: AtifTimestampSchema.optional(),
    end_time: AtifTimestampSchema.optional(),
    final_metrics: AtifFinalMetricsSchema.optional(),
    tags: z.array(z.string()).optional(),
    extensions: AtifExtensionsSchema.optional(),
  })
  .strict();

export const AtifSessionPatchSchema = z
  .object({
    title: z.string().optional(),
    principal: AtifPrincipalSchema.optional(),
    tags: z.array(z.string()).optional(),
    final_metrics: AtifFinalMetricsSchema.optional(),
    extensions: AtifExtensionsSchema.optional(),
  })
  .strict();

function buildTrajectoryBaseShape(
  finalMetricsSchema: typeof AtifFinalMetricsSchema | typeof AtifFinalMetricsStructSchema,
  agentSchema: typeof AtifAgentMetadataSchema | typeof AtifAgentMetadataPatchSchema,
) {
  return {
    parent_trajectory_id: z.string().min(1).optional(),
    parent_reason: z.string().min(1).optional(),
    parent_event_id: z.string().min(1).optional(),
    parent_action_id: z.string().min(1).optional(),
    parent_step_id: PosSafeIntSchema.optional(),
    parent_steps_excluded: z.boolean().optional(),
    ancestor_trajectory_ids: z.array(z.string().min(1)).optional(),
    child_trajectory_ids: z.array(z.string().min(1)).optional(),
    trajectory_depth: NonNegSafeIntSchema.optional(),
    version: z.string().optional(),
    title: z.string().optional(),
    principal: AtifPrincipalSchema.optional(),
    status: z.string().min(1).optional(),
    error: AtifErrorInfoSchema.optional(),
    start_time: AtifTimestampSchema.optional(),
    end_time: AtifTimestampSchema.optional(),
    agent: agentSchema,
    environments: z.array(AtifEnvironmentDefinitionSchema).optional(),
    step_count: NonNegSafeIntSchema.optional(),
    first_step_id: PosSafeIntSchema.optional(),
    final_metrics: finalMetricsSchema.optional(),
    tags: z.array(z.string()).optional(),
    notes: z.string().optional(),
    modified_fields: AtifModifiedFieldsMapSchema.optional(),
    extensions: AtifExtensionsSchema.optional(),
  };
}

export const AtifTrajectorySchema = z
  .object(buildTrajectoryBaseShape(AtifFinalMetricsSchema, AtifAgentMetadataSchema))
  .strict();

const AtifManifestTrajectorySchema = z
  .object({
    ...buildTrajectoryBaseShape(AtifFinalMetricsSchema, AtifAgentMetadataPatchSchema),
    agent: AtifAgentMetadataPatchSchema.optional(),
  })
  .strict();

export const AtifTrajectoryPatchSchema = z
  .object({
    parent_trajectory_id: z.string().min(1).optional(),
    parent_reason: z.string().min(1).optional(),
    parent_event_id: z.string().min(1).optional(),
    parent_action_id: z.string().min(1).optional(),
    parent_step_id: PosSafeIntSchema.optional(),
    parent_steps_excluded: z.boolean().optional(),
    version: z.string().optional(),
    title: z.string().optional(),
    principal: AtifPrincipalSchema.optional(),
    status: z.string().min(1).optional(),
    error: AtifErrorInfoSchema.optional(),
    agent: AtifAgentMetadataPatchSchema.optional(),
    environments: z.array(AtifEnvironmentDefinitionSchema).optional(),
    final_metrics: AtifFinalMetricsSchema.optional(),
    tags: z.array(z.string()).optional(),
    notes: z.string().optional(),
    modified_fields: AtifModifiedFieldsMapSchema.optional(),
    extensions: AtifExtensionsSchema.optional(),
  })
  .strict();

function buildActionBaseFields(
  metricsSchema: typeof AtifStepMetricsSchema | typeof AtifStepMetricsStructSchema,
) {
  return {
    action_id: z.string().min(1),
    event_ids: z.array(z.string().min(1)).optional(),
    type: z.string().min(1).optional(),
    parent_action_id: z.string().min(1).optional(),
    executor: AtifActionExecutorSchema.optional(),
    environment_name: z.string().min(1).optional(),
    task_id: z.string().optional(),
    task_detached: z.boolean().optional(),
    errored: z.boolean().optional(),
    error: AtifErrorInfoSchema.optional(),
    uri: z.string().min(1).optional(),
    arguments: JsonObjectSchema.optional(),
    approval: AtifApprovalInfoSchema.optional(),
    canonical: JsonObjectSchema.optional(),
    model: AtifModelMetadataSchema.optional(),
    metrics: metricsSchema.optional(),
    start_time: AtifTimestampSchema.optional(),
    end_time: AtifTimestampSchema.optional(),
    modified_fields: AtifModifiedFieldsMapSchema.optional(),
    extensions: AtifExtensionsSchema.optional(),
  };
}

function buildConsolidatedActionSchema(
  metricsSchema: typeof AtifStepMetricsSchema | typeof AtifStepMetricsStructSchema,
) {
  return z
    .object({
      ...buildActionBaseFields(metricsSchema),
      name: z.string().min(1),
      output: z.array(AtifOutputContentPartSchema).optional(),
    })
    .strict();
}

function buildEventActionSchema(
  metricsSchema: typeof AtifStepMetricsSchema | typeof AtifStepMetricsStructSchema,
) {
  return z
    .object({
      ...buildActionBaseFields(metricsSchema),
      name: z.string().min(1).optional(),
      output: z.array(AtifOutputContentPartEventSchema).optional(),
    })
    .strict();
}

export const AtifActionSchema = buildConsolidatedActionSchema(AtifStepMetricsSchema);
export const AtifActionEventSchema = buildEventActionSchema(AtifStepMetricsSchema);

function buildStepBaseFields(
  metricsSchema: typeof AtifStepMetricsSchema | typeof AtifStepMetricsStructSchema,
) {
  return {
    event_ids: z.array(z.string().min(1)).optional(),
    original_trajectory_id: z.string().min(1).optional(),
    original_trajectory_reason: z.string().min(1).optional(),
    source: AtifStepSourceSchema,
    agent_name: z.string().min(1).optional(),
    start_time: AtifTimestampSchema.optional(),
    end_time: AtifTimestampSchema.optional(),
    model: AtifModelMetadataSchema.optional(),
    compaction: AtifCompactionInfoSchema.optional(),
    citations: z.array(AtifCitationSchema).optional(),
    error: AtifErrorInfoSchema.optional(),
    stop_reason: z.string().min(1).optional(),
    metrics: metricsSchema.optional(),
    modified_fields: AtifModifiedFieldsMapSchema.optional(),
    extensions: AtifExtensionsSchema.optional(),
  };
}

function buildConsolidatedStepSchema(
  metricsSchema: typeof AtifStepMetricsSchema | typeof AtifStepMetricsStructSchema,
) {
  return z
    .object({
      ...buildStepBaseFields(metricsSchema),
      step_id: PosSafeIntSchema,
      content: z.array(AtifContentPartSchema).optional(),
      actions: z.array(buildConsolidatedActionSchema(metricsSchema)).optional(),
    })
    .strict();
}

function buildEventStepSchema(
  metricsSchema: typeof AtifStepMetricsSchema | typeof AtifStepMetricsStructSchema,
) {
  return z
    .object({
      ...buildStepBaseFields(metricsSchema),
      step_id: PosSafeIntSchema.optional(),
      content: z.array(AtifContentPartEventSchema).optional(),
      actions: z.array(buildEventActionSchema(metricsSchema)).optional(),
    })
    .strict();
}

export const AtifStepSchema = buildConsolidatedStepSchema(AtifStepMetricsSchema);
export const AtifStepEventSchema = buildEventStepSchema(AtifStepMetricsSchema);

function validateEventOneOf(
  event: {
    branch?: unknown;
    session?: unknown;
    trajectory?: unknown;
    step?: unknown;
    action?: unknown;
  },
  ctx: z.RefinementCtx,
): void {
  const hasSession = event.session !== undefined;
  const hasTraj = event.trajectory !== undefined;
  const hasStep = event.step !== undefined;
  const hasAction = event.action !== undefined;
  const hasBranch = event.branch !== undefined;
  const payloadCount =
    Number(hasSession) + Number(hasTraj) + Number(hasStep) + Number(hasAction);
  if (payloadCount === 0 && hasBranch) return;
  if (payloadCount !== 1) {
    ctx.addIssue({
      code: "custom",
      message: "TrajectoryEvent must contain exactly one payload (session, trajectory, step, action, or standalone branch).",
    });
    return;
  }
  if (hasBranch && !hasStep) {
    ctx.addIssue({
      code: "custom",
      message: "TrajectoryEvent branch may only stand alone or pair with step.",
    });
  }
}

function validateEventRouting(
  record: { session_id?: string; trajectory_id?: string; event: { session?: unknown } },
  ctx: z.RefinementCtx,
): void {
  if (record.event.session !== undefined) {
    if (!record.session_id) {
      ctx.addIssue({ code: "custom", message: "Session event requires session_id." });
    }
    if (record.trajectory_id !== undefined) {
      ctx.addIssue({ code: "custom", message: "Session event must not carry trajectory_id." });
    }
    return;
  }
  if (!record.trajectory_id) {
    ctx.addIssue({ code: "custom", message: "Non-session event requires trajectory_id." });
  }
}

export const AtifSessionRecordSchema = z
  .object({
    type: z.literal("session"),
    session_id: z.string().min(1),
    session: AtifSessionSchema,
  })
  .strict();

const AtifManifestTrajectoryRecordSchema = z
  .object({
    type: z.literal("trajectory"),
    session_id: z.string().min(1).optional(),
    trajectory_id: z.string().min(1),
    trajectory: AtifManifestTrajectorySchema,
  })
  .strict();

const AtifDocumentManifestSchema = z
  .object({
    sessions: z.array(AtifSessionRecordSchema).optional(),
    trajectories: z.array(AtifManifestTrajectoryRecordSchema).optional(),
  })
  .strict();

export const AtifDocumentMetaSchema = z
  .object({
    schema_version: z.literal(ATIF_SCHEMA_VERSION),
    document_type: AtifDocumentTypeSchema,
    create_time: AtifTimestampSchema.optional(),
    manifest: AtifDocumentManifestSchema.optional(),
    extensions: AtifExtensionsSchema.optional(),
  })
  .strict();

export const AtifMetaRecordSchema = z
  .object({
    type: z.literal("meta"),
    meta: AtifDocumentMetaSchema,
  })
  .strict();

export const AtifTrajectoryRecordSchema = z
  .object({
    type: z.literal("trajectory"),
    session_id: z.string().min(1).optional(),
    trajectory_id: z.string().min(1),
    trajectory: AtifTrajectorySchema,
  })
  .strict();

export const AtifStepRecordSchema = z
  .object({
    type: z.literal("step"),
    session_id: z.string().min(1).optional(),
    trajectory_id: z.string().min(1),
    step: AtifStepSchema,
  })
  .strict();

const AtifTrajectoryEventSchema = z
  .object({
    event_id: z.string().min(1),
    branch: AtifEventBranchSchema.optional(),
    seq: PosSafeIntSchema.optional(),
    timestamp: AtifTimestampSchema,
    response_id: z.string().min(1).optional(),
    session: AtifSessionPatchSchema.optional(),
    trajectory: AtifTrajectoryPatchSchema.optional(),
    step: AtifStepEventSchema.optional(),
    action: AtifActionEventSchema.optional(),
    extensions: AtifExtensionsSchema.optional(),
  })
  .strict()
  .superRefine(validateEventOneOf);

export const AtifEventRecordSchema = z
  .object({
    type: z.literal("event"),
    session_id: z.string().min(1).optional(),
    trajectory_id: z.string().min(1).optional(),
    event: AtifTrajectoryEventSchema,
  })
  .strict()
  .superRefine(validateEventRouting);

export const AtifExtensionRecordSchema = z
  .object({
    type: z.literal("extension"),
    session_id: z.string().min(1).optional(),
    trajectory_id: z.string().min(1).optional(),
    extension: AtifExtensionPayloadSchema,
  })
  .strict();

export const AtifRecordSchema = z.discriminatedUnion("type", [
  AtifMetaRecordSchema,
  AtifEventRecordSchema,
  AtifSessionRecordSchema,
  AtifTrajectoryRecordSchema,
  AtifStepRecordSchema,
  AtifExtensionRecordSchema,
]);
export type AtifRecord = z.infer<typeof AtifRecordSchema>;

// Lenient-metrics variant used solely to allow lossy_native import to classify invalid third-party metrics as anomaly.
const AtifStepRecordLenientMetricsSchema = z
  .object({
    type: z.literal("step"),
    session_id: z.string().min(1).optional(),
    trajectory_id: z.string().min(1),
    step: buildConsolidatedStepSchema(AtifStepMetricsStructSchema),
  })
  .strict();

const AtifEventRecordLenientMetricsSchema = z
  .object({
    type: z.literal("event"),
    session_id: z.string().min(1).optional(),
    trajectory_id: z.string().min(1).optional(),
    event: z
      .object({
        event_id: z.string().min(1),
        branch: AtifEventBranchSchema.optional(),
        seq: PosSafeIntSchema.optional(),
        timestamp: AtifTimestampSchema,
        response_id: z.string().min(1).optional(),
        session: AtifSessionPatchSchema.optional(),
        trajectory: AtifTrajectoryPatchSchema.optional(),
        step: buildEventStepSchema(AtifStepMetricsStructSchema).optional(),
        action: buildEventActionSchema(AtifStepMetricsStructSchema).optional(),
        extensions: AtifExtensionsSchema.optional(),
      })
      .strict()
      .superRefine(validateEventOneOf),
  })
  .strict()
  .superRefine(validateEventRouting);

const AtifRecordLenientMetricsSchema = z.discriminatedUnion("type", [
  AtifMetaRecordSchema,
  AtifEventRecordLenientMetricsSchema,
  AtifSessionRecordSchema,
  AtifTrajectoryRecordSchema,
  AtifStepRecordLenientMetricsSchema,
  AtifExtensionRecordSchema,
]);

// ============================================================================
// PaceHelm Extension Schemas (namespace: "dev.pacehelm.compare.v1")
// ============================================================================

const CorrelationIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(SAFE_CORRELATION_ID_RE, "Invalid correlation identifier.");

export const AtifPaceHelmBundleManifestDataSchema = z
  .object({
    kind: z.literal("bundle_manifest"),
    schemaVersion: z.literal(COMPARE_BUNDLE_SCHEMA_VERSION),
    pacehelmVersion: z.string().min(1).max(64),
    policyVersion: z.string().min(1).max(64).optional(),
    canaryGuid: z.string().min(1).max(160),
    createdAt: AtifTimestampSchema,
    completedAt: AtifTimestampSchema,
    suiteHash: z.string().min(1).max(128).nullable(),
    providersSeen: z.array(z.string().min(1).max(128)),
    includesText: z.boolean(),
    pricingTable: PricingTableSchema.nullable(),
    rubricWeights: RubricWeightsSchema,
    tieBand: z.number().finite().min(0).max(5),
    turnCount: NonNegSafeIntSchema,
    callsCount: NonNegSafeIntSchema,
    sourceSha256: AtifSha256HexSchema.optional(),
    projectedSha256: AtifSha256HexSchema,
    scoresSha256: AtifSha256HexSchema.optional(),
    laneMappingSha256: AtifSha256HexSchema.optional(),
    attachedAt: AtifTimestampSchema.optional(),
  })
  .strict();
export type AtifPaceHelmBundleManifestData = z.infer<typeof AtifPaceHelmBundleManifestDataSchema>;

export const AtifPaceHelmTurnLedgerDataSchema = z
  .object({
    kind: z.literal("turn_ledger"),
    threadId: z.string().min(1).max(160),
    runId: z.string().min(1).max(160),
    pairId: CorrelationIdSchema.optional(),
    taskId: CorrelationIdSchema.optional(),
    trialId: CorrelationIdSchema.optional(),
    turnIndex: NonNegSafeIntSchema,
    lane: CompareLaneSchema,
    providerId: z.string().min(1).max(128),
    transport: z.string().min(1).max(64).nullable(),
    timestamp: AtifTimestampSchema,
    requestedModel: z.string().min(1).max(160),
    effectiveModel: z.string().min(1).max(160),
    responseModel: z.string().min(1).max(160).nullable(),
    effortRequested: z.string().min(1).max(64).nullable(),
    effortApplied: z.boolean(),
    action: z.string().min(1).max(64),
    phase: z.string().min(1).max(64),
    contextBoundary: CompareContextBoundarySchema,
    judgeSkipReason: z.string().min(1).max(64).nullable(),
    judgeLatencyMs: NonNegFiniteSchema.nullable(),
    llmUsed: z.boolean(),
    certainty: z.enum(["low", "medium", "high"]).nullable(),
    durationMs: NonNegFiniteSchema.nullable(),
    errorCode: BundleErrorCodeSchema.nullable(),
    textOmitted: z.boolean(),
    calls: z.array(BundleCallRecordSchema).max(MAX_CALLS_PER_TURN),
  })
  .strict();
export type AtifPaceHelmTurnLedgerData = z.infer<typeof AtifPaceHelmTurnLedgerDataSchema>;

export const AtifPaceHelmBlindScoresDataSchema = z
  .object({
    kind: z.literal("blind_scores"),
    scores: BundleScoresFileSchema,
  })
  .strict();

export const AtifPaceHelmLaneMapDataSchema = z
  .object({
    kind: z.literal("lane_map"),
    laneMap: LaneMapFileSchema,
  })
  .strict();

// ============================================================================
// Pre-JSON.parse Iterative Lexical Pre-Scanner (ZERO recursion, ZERO JS alloc)
// ============================================================================

export interface AtifPreScanCounters {
  totalObjects: number;
  totalCalls: number;
}

interface ScannerFrame {
  kind: "object" | "array";
  expect: "key_or_end" | "colon" | "value" | "comma_or_end" | "value_or_end";
  keys: Set<string> | null;
  lastKey: string | null;
  isCallsArray: boolean;
  elements: number;
}

function isJsonWs(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function skipWs(input: string, pos: number): number {
  let i = pos;
  while (i < input.length && isJsonWs(input.charCodeAt(i))) {
    i += 1;
  }
  return i;
}

function parseHex4(input: string, start: number): number {
  if (start + 4 > input.length) {
    throw new Error("Truncated Unicode escape in JSON string.");
  }
  let code = 0;
  for (let i = 0; i < 4; i += 1) {
    const c = input.charCodeAt(start + i);
    let digit = -1;
    if (c >= 48 && c <= 57) digit = c - 48;
    else if (c >= 65 && c <= 70) digit = c - 55;
    else if (c >= 97 && c <= 102) digit = c - 87;
    if (digit === -1) {
      throw new Error("Invalid Unicode escape hex digit in JSON string.");
    }
    code = (code << 4) | digit;
  }
  return code;
}

const SIMPLE_ESCAPES: Record<number, string> = {
  34: '"',
  92: "\\",
  47: "/",
  98: "\b",
  102: "\f",
  110: "\n",
  114: "\r",
  116: "\t",
};

function scanJsonString(input: string, start: number): { value: string; nextPos: number } {
  let i = start + 1;
  let out = "";
  let chunkStart = i;
  while (i < input.length) {
    const code = input.charCodeAt(i);
    if (code === 34) {
      out += input.slice(chunkStart, i);
      return { value: out, nextPos: i + 1 };
    }
    if (code < 0x20) {
      throw new Error("Unescaped control character in JSON string.");
    }
    if (code === 92) {
      out += input.slice(chunkStart, i);
      i += 1;
      if (i >= input.length) throw new Error("Unterminated escape sequence in JSON string.");
      const esc = input.charCodeAt(i);
      if (esc === 117) {
        out += String.fromCharCode(parseHex4(input, i + 1));
        i += 5;
      } else {
        const mapped = SIMPLE_ESCAPES[esc];
        if (mapped === undefined) {
          throw new Error("Invalid escape sequence in JSON string.");
        }
        out += mapped;
        i += 1;
      }
      chunkStart = i;
      continue;
    }
    i += 1;
  }
  throw new Error("Unterminated JSON string.");
}

function consumeDigits(input: string, start: number): number {
  let i = start;
  while (i < input.length) {
    const c = input.charCodeAt(i);
    if (c < 48 || c > 57) break;
    i += 1;
  }
  return i;
}

function scanJsonNumber(input: string, start: number): number {
  let i = start;
  if (input.charCodeAt(i) === 45) {
    i += 1;
    if (input.startsWith("Infinity", i)) {
      throw new Error("Rejected non-standard numeric literal -Infinity.");
    }
  }
  if (i >= input.length) throw new Error("Invalid JSON number.");
  const first = input.charCodeAt(i);
  if (first === 48) {
    i += 1;
  } else if (first >= 49 && first <= 57) {
    i = consumeDigits(input, i + 1);
  } else {
    throw new Error("Invalid JSON number.");
  }
  if (i < input.length && input.charCodeAt(i) === 46) {
    const fracEnd = consumeDigits(input, i + 1);
    if (fracEnd === i + 1) throw new Error("Invalid fractional part in JSON number.");
    i = fracEnd;
  }
  if (i < input.length && (input.charCodeAt(i) === 69 || input.charCodeAt(i) === 101)) {
    i += 1;
    if (i < input.length && (input.charCodeAt(i) === 43 || input.charCodeAt(i) === 45)) {
      i += 1;
    }
    const expEnd = consumeDigits(input, i);
    if (expEnd === i) throw new Error("Invalid exponent in JSON number.");
    i = expEnd;
  }
  return i;
}

function scanJsonKeyword(input: string, start: number): number {
  if (input.startsWith("true", start)) return start + 4;
  if (input.startsWith("false", start)) return start + 5;
  if (input.startsWith("null", start)) return start + 4;
  if (
    input.startsWith("NaN", start) ||
    input.startsWith("Infinity", start) ||
    input.startsWith("+Infinity", start)
  ) {
    throw new Error("Rejected non-standard numeric literal (NaN/Infinity).");
  }
  throw new Error("Invalid token in JSON record.");
}

function pushContainer(
  stack: ScannerFrame[],
  kind: "object" | "array",
  limits: {
    maxJsonDepth: number;
    maxObjectsPerRecord: number;
    maxTotalObjects: number;
  },
  recordState: { recordObjects: number },
  counters: AtifPreScanCounters,
): void {
  const depth = stack.length + 1;
  if (depth > limits.maxJsonDepth) {
    throw new Error(`ATIF JSON nesting depth exceeded limit (${limits.maxJsonDepth}).`);
  }
  recordState.recordObjects += 1;
  counters.totalObjects += 1;
  if (recordState.recordObjects > limits.maxObjectsPerRecord) {
    throw new Error(`ATIF record object/array count exceeded limit (${limits.maxObjectsPerRecord}).`);
  }
  if (counters.totalObjects > limits.maxTotalObjects) {
    throw new Error(`ATIF cumulative object/array count exceeded limit (${limits.maxTotalObjects}).`);
  }
  const parent = stack.at(-1);
  const isCallsArray = kind === "array" && parent?.kind === "object" && parent.lastKey === "calls";
  stack.push({
    kind,
    expect: kind === "object" ? "key_or_end" : "value_or_end",
    keys: kind === "object" ? new Set<string>() : null,
    lastKey: null,
    isCallsArray,
    elements: 0,
  });
}

function registerArrayElement(
  parent: ScannerFrame | undefined,
  limits: { maxCallsPerTurn: number; maxTotalCalls: number },
  counters: AtifPreScanCounters,
): void {
  if (!parent || parent.kind !== "array") return;
  parent.elements += 1;
  if (!parent.isCallsArray) return;
  counters.totalCalls += 1;
  if (parent.elements > limits.maxCallsPerTurn) {
    throw new Error(`ATIF calls[] count exceeded per-turn limit (${limits.maxCallsPerTurn}).`);
  }
  if (counters.totalCalls > limits.maxTotalCalls) {
    throw new Error(`ATIF cumulative calls[] count exceeded limit (${limits.maxTotalCalls}).`);
  }
}

function consumeScalarValue(input: string, pos: number): number {
  const c = input.charCodeAt(pos);
  if (c === 34) return scanJsonString(input, pos).nextPos;
  if (c === 45 || (c >= 48 && c <= 57)) return scanJsonNumber(input, pos);
  return scanJsonKeyword(input, pos);
}

type PreScanLimits = Pick<
  ResolvedAtifLimits,
  "maxJsonDepth" | "maxObjectsPerRecord" | "maxTotalObjects" | "maxCallsPerTurn" | "maxTotalCalls"
>;

interface PreScanContext {
  stack: ScannerFrame[];
  recordState: { recordObjects: number };
  counters: AtifPreScanCounters;
  limits: PreScanLimits;
  rootDone: boolean;
}

function stepContainerOrScalar(line: string, pos: number, ch: number, ctx: PreScanContext): number {
  if (ch === 123) {
    pushContainer(ctx.stack, "object", ctx.limits, ctx.recordState, ctx.counters);
    return skipWs(line, pos + 1);
  }
  if (ch === 91) {
    pushContainer(ctx.stack, "array", ctx.limits, ctx.recordState, ctx.counters);
    return skipWs(line, pos + 1);
  }
  const next = skipWs(line, consumeScalarValue(line, pos));
  if (ctx.stack.length === 0) ctx.rootDone = true;
  return next;
}

function popFrame(ctx: PreScanContext, line: string, pos: number): number {
  ctx.stack.pop();
  if (ctx.stack.length === 0) ctx.rootDone = true;
  return skipWs(line, pos + 1);
}

function stepObjectFrame(
  frame: ScannerFrame,
  line: string,
  pos: number,
  ch: number,
  ctx: PreScanContext,
): number | null {
  if (frame.expect === "key_or_end") {
    if (ch === 125) return popFrame(ctx, line, pos);
    if (ch !== 34) throw new Error("Expected string key in JSON object.");
    const { value: key, nextPos } = scanJsonString(line, pos);
    if (frame.keys!.has(key)) {
      throw new Error(`Duplicate JSON object key detected: "${key}".`);
    }
    frame.keys!.add(key);
    frame.lastKey = key;
    frame.expect = "colon";
    return skipWs(line, nextPos);
  }
  if (frame.expect === "colon") {
    if (ch !== 58) throw new Error("Expected ':' after JSON object key.");
    frame.expect = "value";
    return skipWs(line, pos + 1);
  }
  if (frame.expect === "comma_or_end") {
    if (ch === 125) return popFrame(ctx, line, pos);
    if (ch !== 44) throw new Error("Expected ',' or '}' in JSON object.");
    frame.expect = "key_or_end";
    const next = skipWs(line, pos + 1);
    if (next < line.length && line.charCodeAt(next) === 125) {
      throw new Error("Trailing comma in JSON object.");
    }
    return next;
  }
  frame.expect = "comma_or_end";
  return null;
}

function stepArrayFrame(
  frame: ScannerFrame,
  line: string,
  pos: number,
  ch: number,
  ctx: PreScanContext,
): number | null {
  if (frame.expect === "value_or_end" && ch === 93) {
    return popFrame(ctx, line, pos);
  }
  if (frame.expect === "comma_or_end") {
    if (ch === 93) return popFrame(ctx, line, pos);
    if (ch !== 44) throw new Error("Expected ',' or ']' in JSON array.");
    frame.expect = "value";
    const next = skipWs(line, pos + 1);
    if (next < line.length && line.charCodeAt(next) === 93) {
      throw new Error("Trailing comma in JSON array.");
    }
    return next;
  }
  registerArrayElement(frame, ctx.limits, ctx.counters);
  frame.expect = "comma_or_end";
  return null;
}

/**
 * Iterative lexical pre-scanner run strictly BEFORE JSON.parse.
 * Enforces duplicate-key rejection (including Unicode escapes), nesting depth, object/array
 * counts, calls[] counts, and rejects NaN/Infinity literals without allocating parsed JS objects.
 */
export function preScanAtifJsonLine(
  line: string,
  counters: AtifPreScanCounters,
  limits: PreScanLimits,
): void {
  const ctx: PreScanContext = {
    stack: [],
    recordState: { recordObjects: 0 },
    counters,
    limits,
    rootDone: false,
  };
  let pos = skipWs(line, 0);

  while (pos < line.length) {
    const ch = line.charCodeAt(pos);
    const frame = ctx.stack.at(-1);
    if (!frame) {
      if (ctx.rootDone) throw new Error("Trailing characters after JSON record.");
      pos = stepContainerOrScalar(line, pos, ch, ctx);
      continue;
    }
    const handled =
      frame.kind === "object"
        ? stepObjectFrame(frame, line, pos, ch, ctx)
        : stepArrayFrame(frame, line, pos, ch, ctx);
    pos = handled ?? stepContainerOrScalar(line, pos, ch, ctx);
  }

  if (ctx.stack.length !== 0 || !ctx.rootDone) {
    throw new Error("Incomplete or invalid JSON record.");
  }
}

// ============================================================================
// Post-JSON.parse Explicit-Stack Iterative Validator (ZERO recursion)
// ============================================================================

type IterativeStackNode = { value: unknown; depth: number; isCallsArray: boolean };

function pushArrayItems(
  stack: IterativeStackNode[],
  arr: readonly unknown[],
  nextDepth: number,
  isCallsArray: boolean,
  maxCallsPerTurn: number,
): void {
  if (isCallsArray && arr.length > maxCallsPerTurn) {
    throw new Error(`ATIF calls[] count exceeded per-turn limit (${maxCallsPerTurn}).`);
  }
  for (let i = arr.length - 1; i >= 0; i -= 1) {
    stack.push({ value: arr[i], depth: nextDepth, isCallsArray: false });
  }
}

function pushObjectEntries(
  stack: IterativeStackNode[],
  record: Record<string, unknown>,
  nextDepth: number,
): number {
  const ownKeys = Object.getOwnPropertyNames(record);
  let keyBytes = 0;
  for (let i = ownKeys.length - 1; i >= 0; i -= 1) {
    const key = ownKeys[i]!;
    if (FORBIDDEN_PROTO_KEYS.has(key)) {
      throw new Error(`Disallowed prototype key "${key}" detected in ATIF JSON record.`);
    }
    keyBytes += key.length * 2 + 16;
    const child = record[key];
    stack.push({
      value: child,
      depth: nextDepth,
      isCallsArray: key === "calls" && Array.isArray(child),
    });
  }
  return keyBytes;
}

function estimatePrimitiveBytes(value: unknown): number | null {
  if (value === null || value === undefined || typeof value === "boolean") return 4;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("Non-finite number detected in ATIF JSON record.");
    }
    return 8;
  }
  if (typeof value === "string") return value.length * 2 + 16;
  return typeof value === "object" ? null : 0;
}

/**
 * Secondary iterative validator run right after JSON.parse using a single explicit stack.
 * Blocks prototype-pollution keys, non-finite numbers (e.g. 1e400 overflow), and re-asserts limits.
 */
export function validateParsedAtifTreeIterative(
  root: unknown,
  limits: Pick<ResolvedAtifLimits, "maxJsonDepth" | "maxObjectsPerRecord" | "maxCallsPerTurn">,
): { estimatedExpandedBytes: number } {
  const stack: IterativeStackNode[] = [{ value: root, depth: 0, isCallsArray: false }];
  let objectCount = 0;
  let estimatedExpandedBytes = 0;

  while (stack.length > 0) {
    const { value, depth, isCallsArray } = stack.pop()!;
    const primBytes = estimatePrimitiveBytes(value);
    if (primBytes !== null) {
      estimatedExpandedBytes += primBytes;
      continue;
    }
    const nextDepth = depth + 1;
    if (nextDepth > limits.maxJsonDepth) {
      throw new Error(`ATIF JSON nesting depth exceeded limit (${limits.maxJsonDepth}).`);
    }
    objectCount += 1;
    if (objectCount > limits.maxObjectsPerRecord) {
      throw new Error(`ATIF record object/array count exceeded limit (${limits.maxObjectsPerRecord}).`);
    }
    estimatedExpandedBytes += 32;
    if (Array.isArray(value)) {
      pushArrayItems(stack, value, nextDepth, isCallsArray, limits.maxCallsPerTurn);
    } else {
      estimatedExpandedBytes += pushObjectEntries(stack, value as Record<string, unknown>, nextDepth);
    }
  }

  return { estimatedExpandedBytes };
}

// ============================================================================
// Security Flags, Zstd Rejection, Chunked Streaming Reader & Atomic Writer
// ============================================================================

function resolveAtifLimits(options?: AtifParseLimits): ResolvedAtifLimits {
  const maxFileBytes = options?.maxFileBytes ?? MAX_ATIF_FILE_BYTES;
  const maxLineBytes = options?.maxLineBytes ?? MAX_ATIF_LINE_BYTES;
  if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes < 1 || maxFileBytes > MAX_ATIF_CLI_FILE_BYTES) {
    throw new Error(`maxFileBytes must be in [1, ${MAX_ATIF_CLI_FILE_BYTES}].`);
  }
  if (!Number.isSafeInteger(maxLineBytes) || maxLineBytes < 1 || maxLineBytes > MAX_ATIF_CLI_LINE_BYTES) {
    throw new Error(`maxLineBytes must be in [1, ${MAX_ATIF_CLI_LINE_BYTES}].`);
  }
  return {
    maxFileBytes,
    maxLineBytes,
    maxCumulativeExpandedBytes:
      options?.maxCumulativeExpandedBytes ?? MAX_ATIF_CUMULATIVE_EXPANDED_BYTES,
    maxRecords: options?.maxRecords ?? MAX_ATIF_RECORDS,
    maxObjectsPerRecord: options?.maxObjectsPerRecord ?? MAX_OBJECTS_PER_RECORD,
    maxTotalObjects: options?.maxTotalObjects ?? MAX_TOTAL_OBJECTS,
    maxCallsPerTurn: options?.maxCallsPerTurn ?? MAX_CALLS_PER_TURN,
    maxTotalCalls: options?.maxTotalCalls ?? MAX_TOTAL_CALLS,
    maxJsonDepth: options?.maxJsonDepth ?? MAX_JSON_DEPTH,
    heapSoftLimitBytes: options?.heapSoftLimitBytes ?? DEFAULT_ATIF_HEAP_SOFT_LIMIT_BYTES,
    heapUsedFn: options?.heapUsedFn ?? (() => process.memoryUsage().heapUsed),
    allowDegradedPlatformSecurityForTests: options?.allowDegradedPlatformSecurityForTests === true,
    fsConstants: options?.fsConstantsOverride ?? fs.constants,
    onBeforeJsonParse: options?.onBeforeJsonParse,
  };
}

function isPositiveFlag(flag: number | undefined): flag is number {
  return typeof flag === "number" && Number.isInteger(flag) && flag > 0;
}

function resolveSafeReadOpenFlags(
  constants: AtifFsConstantsOverride,
  allowDegraded: boolean,
): { openFlags: number; degraded: boolean } {
  const rdonly = typeof constants.O_RDONLY === "number" ? constants.O_RDONLY : fs.constants.O_RDONLY;
  const hasNoFollow = isPositiveFlag(constants.O_NOFOLLOW);
  const hasNonBlock = isPositiveFlag(constants.O_NONBLOCK);
  if (hasNoFollow && hasNonBlock) {
    return { openFlags: rdonly | constants.O_NOFOLLOW! | constants.O_NONBLOCK!, degraded: false };
  }
  if (!allowDegraded) {
    throw new Error(
      "Platform lacks required O_NOFOLLOW/O_NONBLOCK flags; refusing unsafe non-hardened ATIF file read.",
    );
  }
  let flags = rdonly;
  if (hasNoFollow) flags |= constants.O_NOFOLLOW!;
  if (hasNonBlock) flags |= constants.O_NONBLOCK!;
  return { openFlags: flags, degraded: true };
}

function resolveSafeWriteOpenFlags(
  constants: AtifFsConstantsOverride,
  allowDegraded: boolean,
): { openFlags: number; degraded: boolean } {
  const wronly = typeof constants.O_WRONLY === "number" ? constants.O_WRONLY : fs.constants.O_WRONLY;
  const creat = typeof constants.O_CREAT === "number" ? constants.O_CREAT : fs.constants.O_CREAT;
  const excl = typeof constants.O_EXCL === "number" ? constants.O_EXCL : fs.constants.O_EXCL;
  const hasNoFollow = isPositiveFlag(constants.O_NOFOLLOW);
  if (hasNoFollow) {
    return { openFlags: wronly | creat | excl | constants.O_NOFOLLOW!, degraded: false };
  }
  if (!allowDegraded) {
    throw new Error(
      "Platform lacks required O_NOFOLLOW flag; refusing unsafe non-hardened ATIF file write.",
    );
  }
  return { openFlags: wronly | creat | excl, degraded: true };
}

function assertNotZstdExtension(filePath: string): void {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".atif.tar.zst") || lower.endsWith(".zst")) {
    throw new Error(
      "Compressed Zstd ATIF archives (.atif.tar.zst / .zst) are not supported; supply uncompressed .atif.jsonl or .atif-e.jsonl.",
    );
  }
}

function hasZstdMagic(buf: Buffer, length: number): boolean {
  return (
    length >= 4 &&
    buf[0] === ZSTD_MAGIC[0] &&
    buf[1] === ZSTD_MAGIC[1] &&
    buf[2] === ZSTD_MAGIC[2] &&
    buf[3] === ZSTD_MAGIC[3]
  );
}

interface StreamReadState {
  recordCount: number;
  totalBytes: number;
  lineBytes: number;
  cumulativeExpandedBytes: number;
  pendingText: string;
  checkedMagic: boolean;
  counters: AtifPreScanCounters;
  decoder: TextDecoder;
}

function processDecodedSegment(
  segment: string,
  state: StreamReadState,
  limits: ResolvedAtifLimits,
  onRecord: (parsed: unknown, lineNumber: number, estimatedBytes: number) => void,
): void {
  state.pendingText += segment;
  let newlineIdx = state.pendingText.indexOf("\n");
  while (newlineIdx !== -1) {
    let rawLine = state.pendingText.slice(0, newlineIdx);
    state.pendingText = state.pendingText.slice(newlineIdx + 1);
    if (rawLine.endsWith("\r")) rawLine = rawLine.slice(0, -1);
    if (rawLine.length > 0) {
      consumeAtifLine(rawLine, state, limits, onRecord);
    }
    newlineIdx = state.pendingText.indexOf("\n");
  }
}

function consumeAtifLine(
  rawLine: string,
  state: StreamReadState,
  limits: ResolvedAtifLimits,
  onRecord: (parsed: unknown, lineNumber: number, estimatedBytes: number) => void,
): void {
  state.recordCount += 1;
  if (state.recordCount > limits.maxRecords) {
    throw new Error(`ATIF record count exceeded limit (${limits.maxRecords}).`);
  }
  if (state.recordCount % ATIF_HEAP_SAMPLE_INTERVAL === 0) {
    const heapUsed = limits.heapUsedFn();
    if (heapUsed > limits.heapSoftLimitBytes) {
      throw new Error(
        `ATIF heap soft circuit breaker triggered (heapUsed=${heapUsed} > ${limits.heapSoftLimitBytes}).`,
      );
    }
  }
  preScanAtifJsonLine(rawLine, state.counters, limits);
  limits.onBeforeJsonParse?.(rawLine, state.recordCount);
  const parsed = JSON.parse(rawLine) as unknown;
  const { estimatedExpandedBytes } = validateParsedAtifTreeIterative(parsed, limits);
  state.cumulativeExpandedBytes += estimatedExpandedBytes;
  if (state.cumulativeExpandedBytes > limits.maxCumulativeExpandedBytes) {
    throw new Error(
      `ATIF cumulative expanded bytes exceeded budget (${limits.maxCumulativeExpandedBytes}).`,
    );
  }
  onRecord(parsed, state.recordCount, estimatedExpandedBytes);
}

function updateRawLineBytes(chunk: Buffer, bytesRead: number, state: StreamReadState, maxLineBytes: number): void {
  let cursor = 0;
  while (cursor < bytesRead) {
    const nl = chunk.indexOf(0x0a, cursor);
    if (nl === -1 || nl >= bytesRead) {
      state.lineBytes += bytesRead - cursor;
      if (state.lineBytes > maxLineBytes) {
        throw new Error(`ATIF line exceeded ${maxLineBytes} byte limit.`);
      }
      return;
    }
    state.lineBytes += nl - cursor;
    if (state.lineBytes > maxLineBytes) {
      throw new Error(`ATIF line exceeded ${maxLineBytes} byte limit.`);
    }
    state.lineBytes = 0;
    cursor = nl + 1;
  }
}

function streamAtifRecords(
  filePath: string,
  limits: ResolvedAtifLimits,
  onRecord: (parsed: unknown, lineNumber: number, estimatedBytes: number) => void,
): { absPath: string; recordCount: number; platformSecurityDegraded: boolean; warnings: string[] } {
  assertNotZstdExtension(filePath);
  const absPath = assertSafeNonSymlinkPath(filePath, "ATIF input file");
  const initialStat = fs.lstatSync(absPath);
  if (initialStat.isSymbolicLink() || !initialStat.isFile()) {
    throw new Error("ATIF input path must be a regular non-symlink file.");
  }
  const { openFlags, degraded } = resolveSafeReadOpenFlags(
    limits.fsConstants,
    limits.allowDegradedPlatformSecurityForTests,
  );
  const warnings: string[] = [];
  if (degraded) {
    warnings.push(
      "platformSecurityDegraded: O_NOFOLLOW/O_NONBLOCK unavailable (explicit test mode).",
    );
  }
  const fd = fs.openSync(absPath, openFlags);
  try {
    const openedStat = fs.fstatSync(fd);
    if (
      !openedStat.isFile() ||
      openedStat.dev !== initialStat.dev ||
      openedStat.ino !== initialStat.ino
    ) {
      throw new Error("ATIF input file changed while opening.");
    }
    if (openedStat.size > limits.maxFileBytes) {
      throw new Error(`ATIF input file exceeded ${limits.maxFileBytes} byte limit.`);
    }
    const state: StreamReadState = {
      recordCount: 0,
      totalBytes: 0,
      lineBytes: 0,
      cumulativeExpandedBytes: 0,
      pendingText: "",
      checkedMagic: false,
      counters: { totalObjects: 0, totalCalls: 0 },
      decoder: new TextDecoder("utf-8", { fatal: true }),
    };
    const scratch = Buffer.allocUnsafe(ATIF_READ_CHUNK_BYTES);
    while (true) {
      const remaining = limits.maxFileBytes + 1 - state.totalBytes;
      const toRead = Math.min(scratch.length, remaining);
      const bytesRead = fs.readSync(fd, scratch, 0, toRead, null);
      if (bytesRead === 0) break;
      if (!state.checkedMagic) {
        state.checkedMagic = true;
        if (hasZstdMagic(scratch, bytesRead)) {
          throw new Error(
            "Detected Zstd magic bytes (28 b5 2f fd); compressed ATIF archives are not supported.",
          );
        }
      }
      state.totalBytes += bytesRead;
      if (state.totalBytes > limits.maxFileBytes) {
        throw new Error(`ATIF input file exceeded ${limits.maxFileBytes} byte limit.`);
      }
      updateRawLineBytes(scratch, bytesRead, state, limits.maxLineBytes);
      const decoded = state.decoder.decode(scratch.subarray(0, bytesRead), { stream: true });
      if (decoded.length > 0) {
        processDecodedSegment(decoded, state, limits, onRecord);
      }
    }
    const tail = state.decoder.decode();
    if (tail.length > 0) {
      processDecodedSegment(tail, state, limits, onRecord);
    }
    let lastLine = state.pendingText;
    if (lastLine.endsWith("\r")) lastLine = lastLine.slice(0, -1);
    if (lastLine.length > 0) {
      consumeAtifLine(lastLine, state, limits, onRecord);
    }
    return {
      absPath,
      recordCount: state.recordCount,
      platformSecurityDegraded: degraded,
      warnings,
    };
  } finally {
    fs.closeSync(fd);
  }
}

interface AtomicStreamWriter {
  writeLine: (line: string) => void;
  finish: () => number;
  abort: () => void;
  platformSecurityDegraded: boolean;
  absPath: string;
}

function createAtomicAtifWriter(
  filePath: string,
  maxOutputBytes: number,
  fsConstants: AtifFsConstantsOverride,
  allowDegraded: boolean,
): AtomicStreamWriter {
  const absPath = assertSafeNonSymlinkPath(filePath, "ATIF output file");
  assertNotRepoOrBundlePath(path.dirname(absPath), "ATIF output file");
  try {
    const existing = fs.lstatSync(absPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error("ATIF output path must not be a symlink or non-file.");
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }
  const { openFlags, degraded } = resolveSafeWriteOpenFlags(fsConstants, allowDegraded);
  const tmpPath = `${absPath}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  let fd: number | null = fs.openSync(tmpPath, openFlags, 0o600);
  let bytesWritten = 0;

  const cleanup = () => {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors during cleanup.
      }
      fd = null;
    }
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Ignore temp removal errors during cleanup.
    }
  };

  return {
    absPath,
    platformSecurityDegraded: degraded,
    writeLine(line: string) {
      if (fd === null) throw new Error("ATIF output writer is closed.");
      const buf = Buffer.from(`${line}\n`, "utf8");
      if (bytesWritten + buf.byteLength > maxOutputBytes) {
        cleanup();
        throw new Error(`ATIF export exceeded maxOutputBytes (${maxOutputBytes}).`);
      }
      fs.writeFileSync(fd, buf);
      bytesWritten += buf.byteLength;
    },
    finish() {
      if (fd === null) throw new Error("ATIF output writer is closed.");
      const handle = fd;
      fd = null;
      try {
        fs.fsyncSync(handle);
        fs.closeSync(handle);
        fs.chmodSync(tmpPath, 0o600);
        fs.renameSync(tmpPath, absPath);
        return bytesWritten;
      } catch (err) {
        try {
          fs.rmSync(tmpPath, { force: true });
        } catch {
          // Ignore temp removal errors during rename failure.
        }
        throw err;
      }
    },
    abort: cleanup,
  };
}

// ============================================================================
// Export Redaction (paths, HTTP headers, exception stacks, literal secrets)
// ============================================================================

function isJsStackFrameLine(line: string): boolean {
  const trimmed = line.trimStart();
  if (!trimmed.startsWith("at ")) return false;
  return trimmed.includes(":") && (trimmed.includes("/") || trimmed.includes("\\"));
}

function isGoStackHeader(line: string): boolean {
  return /^goroutine\s+\d+\s+\[/.test(line.trimStart());
}

function isGoStackFrame(line: string): boolean {
  const trimmed = line.trimStart();
  return /\.go:\d+/.test(trimmed) || trimmed.startsWith("created by ");
}

interface StackRedactState {
  mode: "none" | "python" | "go";
  emitted: boolean;
}

function advanceStackMode(state: StackRedactState, line: string, trimmed: string): "skip" | "emit_marker" | "emit_line" {
  if (trimmed.startsWith("Traceback (most recent call last):")) {
    state.mode = "python";
    return "emit_marker";
  }
  if (state.mode === "python") {
    if (line.startsWith(" ") || line.startsWith("\t")) return "skip";
    state.mode = "none";
    state.emitted = false;
  }
  if (isGoStackHeader(line)) {
    state.mode = "go";
    return "emit_marker";
  }
  if (state.mode === "go") {
    if (trimmed.length === 0) {
      state.mode = "none";
      state.emitted = false;
      return "emit_line";
    }
    if (isGoStackFrame(line) || line.startsWith("\t") || trimmed.includes("(")) return "skip";
    state.mode = "none";
    state.emitted = false;
  }
  if (isJsStackFrameLine(line)) return "emit_marker";
  state.emitted = false;
  return "emit_line";
}

function redactExceptionStacks(text: string): string {
  const out: string[] = [];
  const state: StackRedactState = { mode: "none", emitted: false };
  for (const line of text.split("\n")) {
    const action = advanceStackMode(state, line, line.trimStart());
    if (action === "emit_marker" && !state.emitted) {
      out.push("[STACK_REDACTED]");
      state.emitted = true;
    } else if (action === "emit_line") {
      out.push(line);
    }
  }
  return out.join("\n");
}

function redactHeaderKeyValueJson(text: string): string {
  return text.replace(
    /(["'])(authorization|proxy-authorization|cookie|set-cookie|x-api-key)\1\s*:\s*(["'])([^"'\r\n]*)\3/gi,
    (_m, q1: string, name: string, q2: string) => `${q1}${name}${q1}: ${q2}[HEADER_REDACTED]${q2}`,
  );
}

function redactHeaderLines(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      const colonIdx = line.indexOf(":");
      if (colonIdx <= 0) return line;
      const prefix = line.slice(0, colonIdx).trim();
      if (!SENSITIVE_HEADER_NAMES.has(prefix.toLowerCase())) return line;
      const leading = line.slice(0, line.indexOf(prefix));
      return `${leading}${prefix}: [HEADER_REDACTED]`;
    })
    .join("\n");
}

function isTokenStopChar(code: number): boolean {
  return (
    code <= 32 ||
    code === 34 ||
    code === 39 ||
    code === 40 ||
    code === 41 ||
    code === 60 ||
    code === 62 ||
    code === 91 ||
    code === 93 ||
    code === 44 ||
    code === 59
  );
}

function isAbsoluteWindowsPathAt(text: string, idx: number): boolean {
  if (idx + 3 >= text.length) return false;
  const c = text.charCodeAt(idx);
  const isLetter = (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
  if (!isLetter || text.charCodeAt(idx + 1) !== 58 || text.charCodeAt(idx + 2) !== 92) {
    return false;
  }
  if (idx === 0) return true;
  const prev = text.charCodeAt(idx - 1);
  return isTokenStopChar(prev) || prev === 61 || prev === 58;
}

function matchPosixRootAt(text: string, idx: number): boolean {
  if (text.charCodeAt(idx) !== 47) return false;
  if (idx > 0) {
    const prev = text.charCodeAt(idx - 1);
    const okBoundary = isTokenStopChar(prev) || prev === 61 || prev === 58;
    if (!okBoundary) return false;
    if (prev === 47) return false;
  }
  const slash2 = text.indexOf("/", idx + 1);
  if (slash2 === -1) return false;
  const root = text.slice(idx + 1, slash2);
  return POSIX_REDACTED_ROOTS.has(root);
}

function tokenHasUrlSchemeBefore(text: string, idx: number): boolean {
  let start = idx;
  while (start > 0 && !isTokenStopChar(text.charCodeAt(start - 1))) {
    start -= 1;
  }
  return text.slice(start, idx).includes("://");
}

function redactLocalAbsolutePaths(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (
      (matchPosixRootAt(text, i) && !tokenHasUrlSchemeBefore(text, i)) ||
      isAbsoluteWindowsPathAt(text, i)
    ) {
      let end = i;
      while (end < text.length && !isTokenStopChar(text.charCodeAt(end))) {
        end += 1;
      }
      out += "[PATH_REDACTED]";
      i = end;
      continue;
    }
    out += text[i]!;
    i += 1;
  }
  return out;
}

/**
 * Redacts exported ATIF text: existing secret patterns + literal secrets, exception stacks,
 * sensitive HTTP headers (raw & JSON), and local POSIX/Windows absolute paths (preserving URLs).
 */
export function redactAtifExportText(raw: string, secrets: readonly string[] = []): string {
  let out = redactBridgeSecrets(raw, secrets);
  out = redactExceptionStacks(out);
  out = redactHeaderKeyValueJson(out);
  out = redactHeaderLines(out);
  out = redactLocalAbsolutePaths(out);
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 6) {
      out = out.replaceAll(secret, "[REDACTED]");
    }
  }
  return out;
}

// ============================================================================
// Timestamp Arithmetic & Metrics Aggregation Helpers
// ============================================================================

function addMsToIso(timestamp: string, deltaMs: number): string {
  const base = Date.parse(timestamp);
  if (!Number.isFinite(base)) return timestamp;
  const safeDelta = Number.isFinite(deltaMs) && deltaMs > 0 ? deltaMs : 0;
  return new Date(base + safeDelta).toISOString().replace(".000Z", "Z");
}

function normalizeUtcZ(timestamp: string): string {
  const ms = Date.parse(timestamp);
  if (!Number.isFinite(ms)) return timestamp;
  return new Date(ms).toISOString().replace(".000Z", "Z");
}

function roundUsd(value: number): number {
  return Math.round(value * 1e12) / 1e12;
}

interface TurnMetricsSummary {
  stepMetrics?: z.infer<typeof AtifStepMetricsSchema>;
  tokensComplete: boolean;
  priced: boolean;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  costUsd: number;
}

interface CallMetricsAcc {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  hasCacheRead: boolean;
  hasCacheWrite: boolean;
  hasReasoning: boolean;
  costUsd: number;
  allPriced: boolean;
}

function accumulateCallMetrics(
  call: BundleCallRecord,
  lane: BundleTurnRecord["lane"],
  pricingTable: BundleManifest["pricingTable"],
  acc: CallMetricsAcc,
): boolean {
  const usage = call.usage;
  if (
    !usage ||
    call.usageStatus !== "complete" ||
    usage.usageSemantics === "unknown" ||
    usage.usageAnomaly !== undefined ||
    usage.totalInputTokens === undefined ||
    usage.canonicalOutputTokens === undefined
  ) {
    return false;
  }
  const cr = usage.cachedInputTokens ?? 0;
  const cw = usage.cacheWriteInputTokens ?? 0;
  const rs = usage.reasoningOutputTokens ?? 0;
  if (cr + cw > usage.totalInputTokens || rs > usage.canonicalOutputTokens) return false;
  if (usage.cachedInputTokens !== undefined) acc.hasCacheRead = true;
  if (usage.cacheWriteInputTokens !== undefined) acc.hasCacheWrite = true;
  if (usage.reasoningOutputTokens !== undefined) acc.hasReasoning = true;
  acc.inputTokens += usage.totalInputTokens;
  acc.outputTokens += usage.canonicalOutputTokens;
  acc.cacheReadTokens += cr;
  acc.cacheWriteTokens += cw;
  acc.reasoningTokens += rs;
  const priced = priceSingleCall(call, lane, pricingTable);
  if (priced.costUsd === null) {
    acc.allPriced = false;
  } else {
    acc.costUsd += priced.costUsd;
  }
  return true;
}

function areSafeTokenTotals(acc: CallMetricsAcc): boolean {
  return (
    Number.isSafeInteger(acc.inputTokens) &&
    Number.isSafeInteger(acc.outputTokens) &&
    Number.isSafeInteger(acc.cacheReadTokens) &&
    Number.isSafeInteger(acc.cacheWriteTokens) &&
    Number.isSafeInteger(acc.reasoningTokens)
  );
}

function summarizeTurnMetrics(
  turn: BundleTurnRecord,
  pricingTable: BundleManifest["pricingTable"],
): TurnMetricsSummary {
  const empty: TurnMetricsSummary = {
    tokensComplete: false,
    priced: false,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    costUsd: 0,
  };
  if (turn.calls.length === 0) return empty;
  const acc: CallMetricsAcc = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    hasCacheRead: false,
    hasCacheWrite: false,
    hasReasoning: false,
    costUsd: 0,
    allPriced: true,
  };
  for (const call of turn.calls) {
    if (!accumulateCallMetrics(call, turn.lane, pricingTable, acc)) return empty;
  }
  if (!areSafeTokenTotals(acc)) return empty;

  const roundedCost = roundUsd(acc.costUsd);
  const stepMetrics: z.infer<typeof AtifStepMetricsSchema> = {
    input_tokens: acc.inputTokens,
    output_tokens: acc.outputTokens,
    ...(acc.hasCacheRead ? { cache_read_tokens: acc.cacheReadTokens } : {}),
    ...(acc.hasCacheWrite ? { cache_write_tokens: acc.cacheWriteTokens } : {}),
    ...(acc.hasReasoning ? { reasoning_tokens: acc.reasoningTokens } : {}),
    ...(acc.allPriced ? { cost_usd: roundedCost, cost_source: "estimated" } : {}),
    ...(turn.durationMs !== null ? { duration_ms: turn.durationMs } : {}),
  };
  return {
    stepMetrics,
    tokensComplete: true,
    priced: acc.allPriced,
    inputTokens: acc.inputTokens,
    outputTokens: acc.outputTokens,
    cacheReadTokens: acc.cacheReadTokens,
    cacheWriteTokens: acc.cacheWriteTokens,
    reasoningTokens: acc.reasoningTokens,
    costUsd: roundedCost,
  };
}

interface ScopeFinalMetricsAccumulator {
  totalSteps: number;
  totalLlmCalls: number;
  totalDurationMs: number;
  allTokensComplete: boolean;
  allPriced: boolean;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  costUsd: number;
  hasCacheRead: boolean;
  hasCacheWrite: boolean;
  hasReasoning: boolean;
}

function createScopeAcc(): ScopeFinalMetricsAccumulator {
  return {
    totalSteps: 0,
    totalLlmCalls: 0,
    totalDurationMs: 0,
    allTokensComplete: true,
    allPriced: true,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    costUsd: 0,
    hasCacheRead: false,
    hasCacheWrite: false,
    hasReasoning: false,
  };
}

function addTurnToScopeAcc(
  acc: ScopeFinalMetricsAccumulator,
  turn: BundleTurnRecord,
  summary: TurnMetricsSummary,
): void {
  acc.totalSteps += 2;
  acc.totalLlmCalls += turn.calls.length;
  acc.totalDurationMs += turn.durationMs ?? 0;
  if (!summary.tokensComplete) {
    acc.allTokensComplete = false;
    acc.allPriced = false;
    return;
  }
  acc.inputTokens += summary.inputTokens;
  acc.outputTokens += summary.outputTokens;
  acc.cacheReadTokens += summary.cacheReadTokens;
  acc.cacheWriteTokens += summary.cacheWriteTokens;
  acc.reasoningTokens += summary.reasoningTokens;
  if (summary.stepMetrics?.cache_read_tokens !== undefined) acc.hasCacheRead = true;
  if (summary.stepMetrics?.cache_write_tokens !== undefined) acc.hasCacheWrite = true;
  if (summary.stepMetrics?.reasoning_tokens !== undefined) acc.hasReasoning = true;
  if (!summary.priced) {
    acc.allPriced = false;
  } else {
    acc.costUsd += summary.costUsd;
  }
}

function finalizeScopeMetrics(
  acc: ScopeFinalMetricsAccumulator,
): z.infer<typeof AtifFinalMetricsSchema> {
  return {
    ...(acc.allTokensComplete
      ? {
          total_input_tokens: acc.inputTokens,
          total_output_tokens: acc.outputTokens,
          ...(acc.hasCacheRead ? { total_cache_read_tokens: acc.cacheReadTokens } : {}),
          ...(acc.hasCacheWrite ? { total_cache_write_tokens: acc.cacheWriteTokens } : {}),
          ...(acc.hasReasoning ? { total_reasoning_tokens: acc.reasoningTokens } : {}),
          ...(acc.allPriced
            ? { total_cost_usd: roundUsd(acc.costUsd), cost_source: "estimated" }
            : {}),
        }
      : {}),
    total_steps: acc.totalSteps,
    total_llm_calls: acc.totalLlmCalls,
    total_duration_ms: acc.totalDurationMs,
  };
}

// ============================================================================
// Allowlisted Export: Bundle -> ATIF v2.0 (.atif.jsonl / .atif-e.jsonl)
// ============================================================================

function loadBundleSnapshotForExport(bundleDir: string): {
  absDir: string;
  manifest: BundleManifest;
  turns: BundleTurnRecord[];
} {
  const absDir = assertSafeNonSymlinkPath(bundleDir, "bundle directory");
  const st = fs.lstatSync(absDir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error("Bundle path must be a regular non-symlink directory.");
  }
  const manifest = BundleManifestSchema.parse(
    JSON.parse(readBoundedNonSymlinkFile(path.join(absDir, "manifest.json")).toString("utf8")),
  );
  const turnsBytes = readBoundedNonSymlinkFile(path.join(absDir, "turns.jsonl"));
  if (sha256Hex(turnsBytes) !== manifest.turnsSha256) {
    throw new Error("Bundle turns.jsonl SHA-256 mismatch.");
  }
  const lines = turnsBytes
    .toString("utf8")
    .split(/\r?\n/)
    .filter((l) => l.length > 0);
  if (lines.length !== manifest.turnCount) {
    throw new Error(`Bundle turnCount mismatch: expected ${manifest.turnCount}, got ${lines.length}.`);
  }
  const seenCalls = new Set<string>();
  const turns: BundleTurnRecord[] = [];
  let callsCount = 0;
  for (const line of lines) {
    const turn = BundleTurnRecordSchema.parse(JSON.parse(line));
    for (const c of turn.calls) {
      if (seenCalls.has(c.callId)) throw new Error(`Duplicate callId in bundle: ${c.callId}`);
      seenCalls.add(c.callId);
    }
    callsCount += turn.calls.length;
    turns.push(turn);
  }
  if (callsCount !== manifest.callsCount) {
    throw new Error(`Bundle callsCount mismatch: expected ${manifest.callsCount}, got ${callsCount}.`);
  }
  return { absDir, manifest, turns };
}

function projectCallAllowlisted(call: BundleCallRecord): BundleCallRecord {
  const usage: CompareProviderUsage | null = call.usage
    ? {
        ...(call.usage.inputTokens !== undefined ? { inputTokens: call.usage.inputTokens } : {}),
        ...(call.usage.outputTokens !== undefined ? { outputTokens: call.usage.outputTokens } : {}),
        ...(call.usage.totalTokens !== undefined ? { totalTokens: call.usage.totalTokens } : {}),
        ...(call.usage.cachedInputTokens !== undefined ? { cachedInputTokens: call.usage.cachedInputTokens } : {}),
        ...(call.usage.totalInputTokens !== undefined ? { totalInputTokens: call.usage.totalInputTokens } : {}),
        ...(call.usage.uncachedInputTokens !== undefined ? { uncachedInputTokens: call.usage.uncachedInputTokens } : {}),
        ...(call.usage.cacheWriteInputTokens !== undefined ? { cacheWriteInputTokens: call.usage.cacheWriteInputTokens } : {}),
        ...(call.usage.cacheWriteBreakdown !== undefined
          ? {
              cacheWriteBreakdown: {
                ...(call.usage.cacheWriteBreakdown.ephemeral5mTokens !== undefined
                  ? { ephemeral5mTokens: call.usage.cacheWriteBreakdown.ephemeral5mTokens }
                  : {}),
                ...(call.usage.cacheWriteBreakdown.ephemeral1hTokens !== undefined
                  ? { ephemeral1hTokens: call.usage.cacheWriteBreakdown.ephemeral1hTokens }
                  : {}),
              },
            }
          : {}),
        ...(call.usage.toolUsePromptTokens !== undefined ? { toolUsePromptTokens: call.usage.toolUsePromptTokens } : {}),
        ...(call.usage.reasoningOutputTokens !== undefined ? { reasoningOutputTokens: call.usage.reasoningOutputTokens } : {}),
        ...(call.usage.canonicalOutputTokens !== undefined ? { canonicalOutputTokens: call.usage.canonicalOutputTokens } : {}),
        ...(call.usage.canonicalTotalTokens !== undefined ? { canonicalTotalTokens: call.usage.canonicalTotalTokens } : {}),
        ...(call.usage.usageSemantics !== undefined ? { usageSemantics: call.usage.usageSemantics } : {}),
        ...(call.usage.usageAnomaly !== undefined ? { usageAnomaly: call.usage.usageAnomaly } : {}),
        sourceNote: PROVIDER_USAGE_SOURCE_NOTE,
      }
    : null;
  return {
    callId: call.callId,
    role: call.role,
    model: call.model,
    status: call.status,
    latencyMs: call.latencyMs,
    usage,
    usageStatus: call.usageStatus,
    pricingStatus: call.pricingStatus,
  };
}

function projectTurnAllowlisted(
  turn: BundleTurnRecord,
  emitText: boolean,
  secrets: readonly string[],
): BundleTurnRecord {
  const projected: BundleTurnRecord = {
    schemaVersion: COMPARE_BUNDLE_SCHEMA_VERSION,
    threadId: turn.threadId,
    runId: turn.runId,
    ...(turn.pairId !== undefined ? { pairId: turn.pairId } : {}),
    ...(turn.taskId !== undefined ? { taskId: turn.taskId } : {}),
    ...(turn.trialId !== undefined ? { trialId: turn.trialId } : {}),
    turnIndex: turn.turnIndex,
    lane: turn.lane,
    providerId: turn.providerId,
    transport: turn.transport,
    timestamp: normalizeUtcZ(turn.timestamp),
    requestedModel: turn.requestedModel,
    effectiveModel: turn.effectiveModel,
    responseModel: turn.responseModel,
    effortRequested: turn.effortRequested,
    effortApplied: turn.effortApplied,
    action: turn.action,
    phase: turn.phase,
    contextBoundary: turn.contextBoundary,
    judgeSkipReason: turn.judgeSkipReason,
    judgeLatencyMs: turn.judgeLatencyMs,
    llmUsed: turn.llmUsed,
    certainty: turn.certainty,
    durationMs: turn.durationMs,
    errorCode: turn.errorCode,
    calls: turn.calls.map(projectCallAllowlisted),
  };
  if (emitText) {
    if (turn.userTextRedacted !== undefined) {
      projected.userTextRedacted = redactAtifExportText(turn.userTextRedacted, secrets).slice(
        0,
        MAX_IMPORTED_TEXT_CHARS,
      );
    }
    if (turn.replyTextRedacted !== undefined) {
      projected.replyTextRedacted = redactAtifExportText(turn.replyTextRedacted, secrets).slice(
        0,
        MAX_IMPORTED_TEXT_CHARS,
      );
    }
  }
  return projected;
}

function sortTurnsDeterministic(turns: readonly BundleTurnRecord[]): BundleTurnRecord[] {
  return [...turns].sort((a, b) => {
    if (a.threadId !== b.threadId) return compareCodeUnits(a.threadId, b.threadId);
    if (a.lane !== b.lane) return compareCodeUnits(a.lane, b.lane);
    return a.turnIndex - b.turnIndex;
  });
}

function buildTurnLedgerExtension(turn: BundleTurnRecord, textOmitted: boolean): AtifPaceHelmTurnLedgerData {
  return {
    kind: "turn_ledger",
    threadId: turn.threadId,
    runId: turn.runId,
    ...(turn.pairId !== undefined ? { pairId: turn.pairId } : {}),
    ...(turn.taskId !== undefined ? { taskId: turn.taskId } : {}),
    ...(turn.trialId !== undefined ? { trialId: turn.trialId } : {}),
    turnIndex: turn.turnIndex,
    lane: turn.lane,
    providerId: turn.providerId,
    transport: turn.transport,
    timestamp: turn.timestamp,
    requestedModel: turn.requestedModel,
    effectiveModel: turn.effectiveModel,
    responseModel: turn.responseModel,
    effortRequested: turn.effortRequested,
    effortApplied: turn.effortApplied,
    action: turn.action,
    phase: turn.phase,
    contextBoundary: turn.contextBoundary,
    judgeSkipReason: turn.judgeSkipReason,
    judgeLatencyMs: turn.judgeLatencyMs,
    llmUsed: turn.llmUsed,
    certainty: turn.certainty,
    durationMs: turn.durationMs,
    errorCode: turn.errorCode,
    textOmitted,
    calls: turn.calls,
  };
}

function omittedContentModification() {
  return {
    content: {
      redactions: [
        {
          strategy: "omitted",
          reason: "policy",
          code: ATIF_DEFAULT_REDACTION_CODE,
        },
      ],
    },
  };
}

function loadValidatedScoresIfRequested(
  absDir: string,
  manifest: BundleManifest,
  turns: readonly BundleTurnRecord[],
  includeScores: boolean,
): {
  scores: BundleScoresFile;
  laneMap: LaneMapFile;
  scoresSha256: string;
  laneMappingSha256: string;
  attachedAt?: string;
} | null {
  if (!includeScores) return null;
  const scoresPath = path.join(absDir, "scores.json");
  const laneMapPath = path.join(absDir, "lane-map.json");
  const scoresRaw = readBoundedNonSymlinkFile(scoresPath);
  const laneMapRaw = readBoundedNonSymlinkFile(laneMapPath);
  const scores = BundleScoresFileSchema.parse(JSON.parse(scoresRaw.toString("utf8")));
  const laneMap = LaneMapFileSchema.parse(JSON.parse(laneMapRaw.toString("utf8")));
  validateScoresAgainstTurnsAndMap(scores, laneMap, turns);
  const scoresSha256 = sha256Hex(scoresRaw);
  const laneMappingSha256 = computeLaneMappingSha256(laneMap.entries);
  if (manifest.scoresSha256 && scoresSha256 !== manifest.scoresSha256) {
    throw new Error("Bundle scores.json SHA-256 mismatch.");
  }
  if (manifest.laneMappingSha256 && laneMappingSha256 !== manifest.laneMappingSha256) {
    throw new Error("Bundle lane-map.json canonical SHA-256 mismatch.");
  }
  return {
    scores,
    laneMap,
    scoresSha256,
    laneMappingSha256,
    ...(manifest.attachedAt ? { attachedAt: normalizeUtcZ(manifest.attachedAt) } : {}),
  };
}

interface TrajectoryGroup {
  trajectoryId: string;
  sessionId: string;
  turns: BundleTurnRecord[];
  summaries: TurnMetricsSummary[];
  acc: ScopeFinalMetricsAccumulator;
  startTime: string;
  endTime: string;
}

function buildTrajectoryGroups(
  sortedTurns: readonly BundleTurnRecord[],
  pricingTable: BundleManifest["pricingTable"],
): { groups: TrajectoryGroup[]; sessions: Map<string, { acc: ScopeFinalMetricsAccumulator; startTime: string; endTime: string }> } {
  const groupMap = new Map<string, TrajectoryGroup>();
  const sessions = new Map<string, { acc: ScopeFinalMetricsAccumulator; startTime: string; endTime: string }>();
  for (const turn of sortedTurns) {
    const trajectoryId = `${turn.threadId}::${turn.lane}`;
    const sessionId = turn.pairId ?? turn.threadId;
    const summary = summarizeTurnMetrics(turn, pricingTable);
    const turnEnd = addMsToIso(turn.timestamp, turn.durationMs ?? 0);
    let group = groupMap.get(trajectoryId);
    if (!group) {
      group = {
        trajectoryId,
        sessionId,
        turns: [],
        summaries: [],
        acc: createScopeAcc(),
        startTime: turn.timestamp,
        endTime: turnEnd,
      };
      groupMap.set(trajectoryId, group);
    }
    group.turns.push(turn);
    group.summaries.push(summary);
    addTurnToScopeAcc(group.acc, turn, summary);
    if (Date.parse(turn.timestamp) < Date.parse(group.startTime)) group.startTime = turn.timestamp;
    if (Date.parse(turnEnd) > Date.parse(group.endTime)) group.endTime = turnEnd;

    let session = sessions.get(sessionId);
    if (!session) {
      session = { acc: createScopeAcc(), startTime: turn.timestamp, endTime: turnEnd };
      sessions.set(sessionId, session);
    }
    addTurnToScopeAcc(session.acc, turn, summary);
    if (Date.parse(turn.timestamp) < Date.parse(session.startTime)) session.startTime = turn.timestamp;
    if (Date.parse(turnEnd) > Date.parse(session.endTime)) session.endTime = turnEnd;
  }
  return { groups: [...groupMap.values()], sessions };
}

function buildManifestExtensionRecord(
  manifest: BundleManifest,
  projectedSha256: string,
  emitText: boolean,
  callsCount: number,
  turnCount: number,
  singleSessionId: string | undefined,
  scoresBundle: ReturnType<typeof loadValidatedScoresIfRequested>,
): z.infer<typeof AtifExtensionRecordSchema> {
  const data: AtifPaceHelmBundleManifestData = {
    kind: "bundle_manifest",
    schemaVersion: COMPARE_BUNDLE_SCHEMA_VERSION,
    pacehelmVersion: manifest.pacehelmVersion,
    canaryGuid: manifest.canaryGuid,
    createdAt: normalizeUtcZ(manifest.createdAt),
    completedAt: normalizeUtcZ(manifest.completedAt),
    suiteHash: manifest.suiteHash,
    providersSeen: [...manifest.providersSeen].sort(compareCodeUnits),
    includesText: emitText,
    pricingTable: manifest.pricingTable,
    rubricWeights: manifest.rubricWeights,
    tieBand: manifest.tieBand,
    turnCount,
    callsCount,
    sourceSha256: manifest.turnsSha256,
    projectedSha256,
    ...(scoresBundle
      ? {
          scoresSha256: scoresBundle.scoresSha256,
          laneMappingSha256: scoresBundle.laneMappingSha256,
          ...(scoresBundle.attachedAt ? { attachedAt: scoresBundle.attachedAt } : {}),
        }
      : {}),
  };
  return AtifExtensionRecordSchema.parse({
    type: "extension",
    ...(singleSessionId ? { session_id: singleSessionId } : {}),
    extension: {
      namespace: ATIF_COMPARE_EXTENSION_NAMESPACE,
      data,
    },
  });
}

function emitScoreExtensions(
  scoresBundle: NonNullable<ReturnType<typeof loadValidatedScoresIfRequested>>,
  singleSessionId: string | undefined,
  write: (rec: AtifRecord) => void,
): void {
  write(
    AtifExtensionRecordSchema.parse({
      type: "extension",
      ...(singleSessionId ? { session_id: singleSessionId } : {}),
      extension: {
        namespace: ATIF_COMPARE_EXTENSION_NAMESPACE,
        data: { kind: "blind_scores", scores: scoresBundle.scores },
      },
    }),
  );
  write(
    AtifExtensionRecordSchema.parse({
      type: "extension",
      ...(singleSessionId ? { session_id: singleSessionId } : {}),
      extension: {
        namespace: ATIF_COMPARE_EXTENSION_NAMESPACE,
        data: { kind: "lane_map", laneMap: scoresBundle.laneMap },
      },
    }),
  );
}

function buildStepExtensionsForTurn(
  turn: BundleTurnRecord,
  textOmitted: boolean,
): Record<string, Record<string, unknown>> {
  const extensions: Record<string, Record<string, unknown>> = {};
  if (turn.calls.length !== 1) {
    extensions[ATIF_HARBOR_V1_EXTENSION_NAMESPACE] = { llm_call_count: turn.calls.length };
  }
  extensions[ATIF_COMPARE_EXTENSION_NAMESPACE] = buildTurnLedgerExtension(
    turn,
    textOmitted,
  ) as unknown as Record<string, unknown>;
  return extensions;
}

function buildStepContentFields(
  text: string | undefined,
  textOmitted: boolean,
): Record<string, unknown> {
  if (textOmitted) return { modified_fields: omittedContentModification() };
  if (text !== undefined) return { content: [{ type: "text", text }] };
  return {};
}

function emitTrajectorySteps(
  group: TrajectoryGroup,
  emitText: boolean,
  writeRecord: (record: AtifRecord) => void,
): number {
  const textOmitted = !emitText;
  let emitted = 0;
  for (let k = 0; k < group.turns.length; k += 1) {
    const turn = group.turns[k]!;
    const summary = group.summaries[k]!;
    const endTime = addMsToIso(turn.timestamp, turn.durationMs ?? 0);
    writeRecord(
      AtifStepRecordSchema.parse({
        type: "step",
        session_id: group.sessionId,
        trajectory_id: group.trajectoryId,
        step: {
          step_id: 2 * k + 1,
          source: "user",
          start_time: turn.timestamp,
          end_time: turn.timestamp,
          ...buildStepContentFields(turn.userTextRedacted, textOmitted),
        },
      }),
    );
    writeRecord(
      AtifStepRecordSchema.parse({
        type: "step",
        session_id: group.sessionId,
        trajectory_id: group.trajectoryId,
        step: {
          step_id: 2 * k + 2,
          source: "agent",
          start_time: turn.timestamp,
          end_time: endTime,
          model: { name: turn.effectiveModel, provider: turn.providerId },
          ...buildStepContentFields(turn.replyTextRedacted, textOmitted),
          ...(turn.errorCode ? { error: { code: turn.errorCode } } : {}),
          stop_reason: turn.errorCode ? "errored" : "completed",
          ...(summary.stepMetrics ? { metrics: summary.stepMetrics } : {}),
          extensions: buildStepExtensionsForTurn(turn, textOmitted),
        },
      }),
    );
    emitted += 2;
  }
  return emitted;
}

function emitTrajectoriesDocument(params: {
  manifest: BundleManifest;
  projectedSha256: string;
  emitText: boolean;
  singleSessionId: string | undefined;
  scoresBundle: ReturnType<typeof loadValidatedScoresIfRequested>;
  sessions: Map<string, { acc: ScopeFinalMetricsAccumulator; startTime: string; endTime: string }>;
  groups: readonly TrajectoryGroup[];
  writeRecord: (record: AtifRecord) => void;
}): number {
  params.writeRecord(
    buildManifestExtensionRecord(
      params.manifest,
      params.projectedSha256,
      params.emitText,
      params.manifest.callsCount,
      params.manifest.turnCount,
      params.singleSessionId,
      params.scoresBundle,
    ),
  );
  for (const [sessionId, session] of [...params.sessions.entries()].sort((a, b) =>
    compareCodeUnits(a[0], b[0]),
  )) {
    params.writeRecord(
      AtifSessionRecordSchema.parse({
        type: "session",
        session_id: sessionId,
        session: {
          start_time: session.startTime,
          end_time: session.endTime,
          final_metrics: finalizeScopeMetrics(session.acc),
        },
      }),
    );
  }
  let stepCount = 0;
  for (const group of params.groups) {
    const firstTurn = group.turns[0]!;
    const trajStepCount = group.turns.length * 2;
    params.writeRecord(
      AtifTrajectoryRecordSchema.parse({
        type: "trajectory",
        session_id: group.sessionId,
        trajectory_id: group.trajectoryId,
        trajectory: {
          ancestor_trajectory_ids: [],
          trajectory_depth: 0,
          status: "completed",
          step_count: trajStepCount,
          ...(trajStepCount > 0 ? { first_step_id: 1 } : {}),
          start_time: group.startTime,
          end_time: group.endTime,
          agent: {
            name: "pacehelm-compare",
            version: params.manifest.pacehelmVersion,
            model: { name: firstTurn.effectiveModel, provider: firstTurn.providerId },
          },
          final_metrics: finalizeScopeMetrics(group.acc),
        },
      }),
    );
    stepCount += emitTrajectorySteps(group, params.emitText, params.writeRecord);
  }
  return stepCount;
}

function emitTrajectoryEvents(
  group: TrajectoryGroup,
  pacehelmVersion: string,
  emitText: boolean,
  seqRef: { value: number },
  writeRecord: (record: AtifRecord) => void,
): number {
  const firstTurn = group.turns[0]!;
  const startEventId = `ev-${seqRef.value}`;
  seqRef.value += 1;
  writeRecord(
    AtifEventRecordSchema.parse({
      type: "event",
      session_id: group.sessionId,
      trajectory_id: group.trajectoryId,
      event: {
        event_id: startEventId,
        seq: seqRef.value,
        timestamp: group.startTime,
        trajectory: {
          status: "running",
          agent: {
            name: "pacehelm-compare",
            version: pacehelmVersion,
            model: { name: firstTurn.effectiveModel, provider: firstTurn.providerId },
          },
        },
      },
    }),
  );
  const textOmitted = !emitText;
  let stepCount = 0;
  for (let k = 0; k < group.turns.length; k += 1) {
    const turn = group.turns[k]!;
    const summary = group.summaries[k]!;
    const endTime = addMsToIso(turn.timestamp, turn.durationMs ?? 0);
    const userEvId = `ev-${seqRef.value}`;
    seqRef.value += 1;
    writeRecord(
      AtifEventRecordSchema.parse({
        type: "event",
        session_id: group.sessionId,
        trajectory_id: group.trajectoryId,
        event: {
          event_id: userEvId,
          seq: seqRef.value,
          timestamp: turn.timestamp,
          step: {
            source: "user",
            ...buildStepContentFields(turn.userTextRedacted, textOmitted),
          },
        },
      }),
    );
    const agentEvId = `ev-${seqRef.value}`;
    seqRef.value += 1;
    writeRecord(
      AtifEventRecordSchema.parse({
        type: "event",
        session_id: group.sessionId,
        trajectory_id: group.trajectoryId,
        event: {
          event_id: agentEvId,
          seq: seqRef.value,
          timestamp: endTime,
          step: {
            source: "agent",
            model: { name: turn.effectiveModel, provider: turn.providerId },
            ...buildStepContentFields(turn.replyTextRedacted, textOmitted),
            ...(turn.errorCode ? { error: { code: turn.errorCode } } : {}),
            stop_reason: turn.errorCode ? "errored" : "completed",
            ...(summary.stepMetrics ? { metrics: summary.stepMetrics } : {}),
            extensions: buildStepExtensionsForTurn(turn, textOmitted),
          },
        },
      }),
    );
    stepCount += 2;
  }
  const closeEvId = `ev-${seqRef.value}`;
  seqRef.value += 1;
  writeRecord(
    AtifEventRecordSchema.parse({
      type: "event",
      session_id: group.sessionId,
      trajectory_id: group.trajectoryId,
      event: {
        event_id: closeEvId,
        seq: seqRef.value,
        timestamp: group.endTime,
        trajectory: {
          status: "completed",
          final_metrics: finalizeScopeMetrics(group.acc),
        },
      },
    }),
  );
  return stepCount;
}

function emitEventsDocument(params: {
  manifest: BundleManifest;
  projectedSha256: string;
  emitText: boolean;
  singleSessionId: string | undefined;
  scoresBundle: ReturnType<typeof loadValidatedScoresIfRequested>;
  groups: readonly TrajectoryGroup[];
  writeRecord: (record: AtifRecord) => void;
}): number {
  const seqRef = { value: 0 };
  let stepCount = 0;
  for (const group of params.groups) {
    stepCount += emitTrajectoryEvents(
      group,
      params.manifest.pacehelmVersion,
      params.emitText,
      seqRef,
      params.writeRecord,
    );
  }
  params.writeRecord(
    buildManifestExtensionRecord(
      params.manifest,
      params.projectedSha256,
      params.emitText,
      params.manifest.callsCount,
      params.manifest.turnCount,
      params.singleSessionId,
      params.scoresBundle,
    ),
  );
  return stepCount;
}

/** Exports a finalized pacehelm-compare-bundle-v1 directory to ATIF v2.0 NDJSON atomically. */
export function exportBundleToAtif(options: AtifExportOptions): AtifExportResult {
  const format = options.format ?? "trajectories";
  const secrets = options.secrets ?? [];
  const maxOutputBytes = options.maxOutputBytes ?? MAX_ATIF_OUTPUT_BYTES;
  const fsConstants = options.fsConstantsOverride ?? fs.constants;
  const allowDegraded = options.allowDegradedPlatformSecurityForTests === true;
  assertNotZstdExtension(options.outPath);

  const snapshot = loadBundleSnapshotForExport(options.bundleDir);
  const emitText = options.includeText === true && snapshot.manifest.includesText === true;
  const scoresBundle = loadValidatedScoresIfRequested(
    snapshot.absDir,
    snapshot.manifest,
    snapshot.turns,
    options.includeScores === true,
  );

  const projectedTurns = sortTurnsDeterministic(
    snapshot.turns.map((turn) => projectTurnAllowlisted(turn, emitText, secrets)),
  );
  const projectedBytes = projectedTurns.map((t) => `${canonicalizeJson(t)}\n`).join("");
  const projectedSha256 = sha256Hex(projectedBytes);
  const { groups, sessions } = buildTrajectoryGroups(projectedTurns, snapshot.manifest.pricingTable);
  const singleSessionId = sessions.size === 1 ? [...sessions.keys()][0] : undefined;

  const writer = createAtomicAtifWriter(options.outPath, maxOutputBytes, fsConstants, allowDegraded);
  let recordCount = 0;
  const writeRecord = (record: AtifRecord) => {
    writer.writeLine(JSON.stringify(record));
    recordCount += 1;
  };

  try {
    writeRecord(
      AtifMetaRecordSchema.parse({
        type: "meta",
        meta: {
          schema_version: ATIF_SCHEMA_VERSION,
          document_type: format,
          create_time: normalizeUtcZ(snapshot.manifest.createdAt),
        },
      }),
    );
    const stepCount =
      format === "trajectories"
        ? emitTrajectoriesDocument({
            manifest: snapshot.manifest,
            projectedSha256,
            emitText,
            singleSessionId,
            scoresBundle,
            sessions,
            groups,
            writeRecord,
          })
        : emitEventsDocument({
            manifest: snapshot.manifest,
            projectedSha256,
            emitText,
            singleSessionId,
            scoresBundle,
            groups,
            writeRecord,
          });
    if (scoresBundle) {
      emitScoreExtensions(scoresBundle, singleSessionId, writeRecord);
    }
    const bytesWritten = writer.finish();
    return {
      outPath: writer.absPath,
      format,
      recordCount,
      trajectoryCount: groups.length,
      stepCount,
      turnCount: projectedTurns.length,
      callsCount: snapshot.manifest.callsCount,
      bytesWritten,
      sourceSha256: snapshot.manifest.turnsSha256,
      projectedSha256,
      includesText: emitText,
      includesScores: scoresBundle !== null,
      platformSecurityDegraded: writer.platformSecurityDegraded,
    };
  } catch (err) {
    writer.abort();
    throw err;
  }
}

// ============================================================================
// Document Tracking, Validation & Bidirectional Read / Import
// ============================================================================

interface TrackedStep {
  stepId: number;
  source: "system" | "user" | "agent";
  startTime?: string;
  endTime?: string;
  eventTimestamp?: string;
  modelName?: string;
  provider?: string;
  contentText?: string;
  actions?: Array<{
    action_id: string;
    metrics?: z.infer<typeof AtifStepMetricsStructSchema>;
  }>;
  citationsCount: number;
  hasCompaction: boolean;
  hasStopReason: boolean;
  metrics?: z.infer<typeof AtifStepMetricsStructSchema>;
  extensions?: Record<string, Record<string, unknown>>;
}

interface TrackedTrajectory {
  index: number;
  trajectoryId: string;
  sessionId?: string;
  agentName?: string;
  agentVersion?: string;
  modelName?: string;
  provider?: string;
  startTime?: string;
  endTime?: string;
  declaredStepCount?: number;
  declaredFirstStepId?: number;
  finalMetrics?: z.infer<typeof AtifFinalMetricsStructSchema>;
  steps: TrackedStep[];
  lastStepId: number | null;
  countedLlmCalls: number;
}

interface TrackedSession {
  sessionId: string;
  startTime?: string;
  endTime?: string;
  finalMetrics?: z.infer<typeof AtifFinalMetricsStructSchema>;
}

function extractTextFromContent(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const item of content) {
    if (item && typeof item === "object" && (item as { type?: unknown }).type === "text") {
      const txt = (item as { text?: unknown }).text;
      if (typeof txt === "string") parts.push(txt);
    } else if (
      item &&
      typeof item === "object" &&
      (item as { type?: unknown }).type === undefined &&
      typeof (item as { text?: unknown }).text === "string"
    ) {
      parts.push((item as { text: string }).text);
    }
  }
  return parts.length > 0 ? parts.join("") : undefined;
}

function hasNonActionContent(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  return content.some(
    (part) =>
      part &&
      typeof part === "object" &&
      (part as { type?: unknown }).type !== "action" &&
      (part as { action_id?: unknown }).action_id === undefined,
  );
}

function computeStepLlmCallCount(
  step: TrackedStep,
  rawContent: unknown,
  errors: string[],
): number {
  const harborExt = step.extensions?.[ATIF_HARBOR_V1_EXTENSION_NAMESPACE];
  const explicitCount = harborExt?.llm_call_count;
  let baseCount: number;
  if (explicitCount !== undefined) {
    if (typeof explicitCount !== "number" || !Number.isSafeInteger(explicitCount) || explicitCount < 0) {
      errors.push(`Invalid com.harborframework.v1.llm_call_count on step ${step.stepId}.`);
      baseCount = 0;
    } else {
      baseCount = explicitCount;
    }
  } else if (
    step.metrics !== undefined ||
    (step.source === "agent" && (hasNonActionContent(rawContent) || step.hasStopReason))
  ) {
    baseCount = 1;
  } else {
    baseCount = 0;
  }
  const actionMetricCalls = (step.actions ?? []).filter((a) => a.metrics !== undefined).length;
  return baseCount + actionMetricCalls;
}

function recordLlmCallCheck(
  trajectories: Map<string, TrackedTrajectory>,
  sessions: Map<string, TrackedSession>,
  errors: string[],
): void {
  const sessionCalls = new Map<string, number>();
  for (const traj of trajectories.values()) {
    if (
      traj.finalMetrics?.total_llm_calls !== undefined &&
      traj.finalMetrics.total_llm_calls !== traj.countedLlmCalls
    ) {
      errors.push(
        `Trajectory "${traj.trajectoryId}" total_llm_calls (${traj.finalMetrics.total_llm_calls}) does not match summed step calls (${traj.countedLlmCalls}).`,
      );
    }
    if (traj.sessionId) {
      sessionCalls.set(traj.sessionId, (sessionCalls.get(traj.sessionId) ?? 0) + traj.countedLlmCalls);
    }
  }
  for (const [sessionId, session] of sessions.entries()) {
    const actual = sessionCalls.get(sessionId) ?? 0;
    if (session.finalMetrics?.total_llm_calls !== undefined && session.finalMetrics.total_llm_calls !== actual) {
      errors.push(
        `Session "${sessionId}" total_llm_calls (${session.finalMetrics.total_llm_calls}) does not match summed trajectory calls (${actual}).`,
      );
    }
  }
}

function convertStepMetricsToUsage(
  metrics: z.infer<typeof AtifStepMetricsStructSchema>,
): { usage: CompareProviderUsage; status: "complete" | "partial" | "anomaly" } {
  const inputTokens = metrics.input_tokens;
  const outputTokens = metrics.output_tokens;
  const cacheRead = metrics.cache_read_tokens;
  const cacheWrite = metrics.cache_write_tokens;
  const reasoning = metrics.reasoning_tokens;
  const invariantBad =
    (cacheRead !== undefined && inputTokens === undefined) ||
    (cacheWrite !== undefined && inputTokens === undefined) ||
    (reasoning !== undefined && outputTokens === undefined) ||
    (inputTokens !== undefined && (cacheRead ?? 0) + (cacheWrite ?? 0) > inputTokens) ||
    (outputTokens !== undefined && (reasoning ?? 0) > outputTokens);
  if (invariantBad) {
    return {
      usage: {
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        usageSemantics: "unknown",
        usageAnomaly: "atif_inclusive_invariant_violation",
        sourceNote: PROVIDER_USAGE_SOURCE_NOTE,
      },
      status: "anomaly",
    };
  }
  const hasCache = cacheRead !== undefined || cacheWrite !== undefined;
  const uncachedInputTokens =
    inputTokens !== undefined && hasCache
      ? inputTokens - (cacheRead ?? 0) - (cacheWrite ?? 0)
      : undefined;
  const usage: CompareProviderUsage = {
    ...(inputTokens !== undefined ? { inputTokens, totalInputTokens: inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens, canonicalOutputTokens: outputTokens } : {}),
    ...(cacheRead !== undefined ? { cachedInputTokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWriteInputTokens: cacheWrite } : {}),
    ...(uncachedInputTokens !== undefined ? { uncachedInputTokens } : {}),
    ...(reasoning !== undefined ? { reasoningOutputTokens: reasoning } : {}),
    ...(inputTokens !== undefined && outputTokens !== undefined
      ? { canonicalTotalTokens: inputTokens + outputTokens }
      : {}),
    usageSemantics: "inclusive_prompt_tokens",
    sourceNote: PROVIDER_USAGE_SOURCE_NOTE,
  };
  const status = classifyUsageStatus(usage);
  return { usage, status: status === "missing" ? "partial" : status };
}

interface ParsedDocumentState {
  documentType: AtifDocumentFormat | null;
  metaCreateTime?: string;
  recordCount: number;
  stepCount: number;
  sessions: Map<string, TrackedSession>;
  seenTrajectorySessionIds: Set<string>;
  trajectories: Map<string, TrackedTrajectory>;
  manifestData: AtifPaceHelmBundleManifestData | null;
  blindScores: BundleScoresFile | null;
  laneMap: LaneMapFile | null;
  hasPacehelmExtensions: boolean;
  errors: string[];
  warnings: string[];
  trajCounter: number;
}

function createParsedDocState(): ParsedDocumentState {
  return {
    documentType: null,
    recordCount: 0,
    stepCount: 0,
    sessions: new Map(),
    seenTrajectorySessionIds: new Set(),
    trajectories: new Map(),
    manifestData: null,
    blindScores: null,
    laneMap: null,
    hasPacehelmExtensions: false,
    errors: [],
    warnings: [],
    trajCounter: 0,
  };
}

function handlePaceHelmExtensionRecord(
  data: Record<string, unknown>,
  state: ParsedDocumentState,
): void {
  state.hasPacehelmExtensions = true;
  const kind = data.kind;
  if (kind === "bundle_manifest") {
    const parsed = AtifPaceHelmBundleManifestDataSchema.safeParse(data);
    if (!parsed.success) {
      state.errors.push(`Invalid dev.pacehelm.compare.v1 bundle_manifest: ${parsed.error.issues[0]?.message}`);
      return;
    }
    if (state.manifestData !== null) {
      state.errors.push("Duplicate dev.pacehelm.compare.v1 bundle_manifest extension.");
      return;
    }
    state.manifestData = parsed.data;
    return;
  }
  if (kind === "blind_scores") {
    const parsed = AtifPaceHelmBlindScoresDataSchema.safeParse(data);
    if (!parsed.success) {
      state.errors.push(`Invalid blind_scores extension: ${parsed.error.issues[0]?.message}`);
      return;
    }
    state.blindScores = parsed.data.scores;
    return;
  }
  if (kind === "lane_map") {
    const parsed = AtifPaceHelmLaneMapDataSchema.safeParse(data);
    if (!parsed.success) {
      state.errors.push(`Invalid lane_map extension: ${parsed.error.issues[0]?.message}`);
      return;
    }
    state.laneMap = parsed.data.laneMap;
    return;
  }
  state.errors.push(`Unknown dev.pacehelm.compare.v1 extension kind: ${String(kind)}.`);
}

function getOrCreateTrajectory(
  state: ParsedDocumentState,
  trajectoryId: string,
  sessionId?: string,
): TrackedTrajectory {
  let traj = state.trajectories.get(trajectoryId);
  if (!traj) {
    traj = {
      index: state.trajCounter,
      trajectoryId,
      sessionId,
      steps: [],
      lastStepId: null,
      countedLlmCalls: 0,
    };
    state.trajCounter += 1;
    state.trajectories.set(trajectoryId, traj);
  } else if (sessionId && !traj.sessionId) {
    traj.sessionId = sessionId;
  }
  return traj;
}

function ingestTrajectoriesModeRecord(
  record: z.infer<typeof AtifRecordLenientMetricsSchema>,
  lineNumber: number,
  state: ParsedDocumentState,
): void {
  if (record.type === "event") {
    state.errors.push(`Event record disallowed in trajectories document at line ${lineNumber}.`);
    return;
  }
  if (record.type === "session") {
    if (state.seenTrajectorySessionIds.has(record.session_id)) {
      state.errors.push(`Session "${record.session_id}" must precede trajectories referencing it.`);
      return;
    }
    if (state.sessions.has(record.session_id)) {
      state.errors.push(`Duplicate session record "${record.session_id}".`);
      return;
    }
    state.sessions.set(record.session_id, {
      sessionId: record.session_id,
      startTime: record.session.start_time,
      endTime: record.session.end_time,
      finalMetrics: record.session.final_metrics,
    });
    return;
  }
  if (record.type === "trajectory") {
    if (state.trajectories.has(record.trajectory_id)) {
      state.errors.push(`Duplicate trajectory record "${record.trajectory_id}".`);
      return;
    }
    if (record.session_id) state.seenTrajectorySessionIds.add(record.session_id);
    const traj = getOrCreateTrajectory(state, record.trajectory_id, record.session_id);
    traj.agentName = record.trajectory.agent.name;
    traj.agentVersion = record.trajectory.agent.version;
    traj.modelName = record.trajectory.agent.model?.name;
    traj.provider = record.trajectory.agent.model?.provider;
    traj.startTime = record.trajectory.start_time;
    traj.endTime = record.trajectory.end_time;
    traj.declaredStepCount = record.trajectory.step_count;
    traj.declaredFirstStepId = record.trajectory.first_step_id;
    traj.finalMetrics = record.trajectory.final_metrics;
    return;
  }
  if (record.type !== "step") return;
  const traj = state.trajectories.get(record.trajectory_id);
  if (!traj) {
    state.errors.push(`Step at line ${lineNumber} references unknown trajectory "${record.trajectory_id}".`);
    return;
  }
  const stepId = record.step.step_id;
  if (traj.lastStepId === null) {
    if (traj.declaredFirstStepId !== undefined && stepId !== traj.declaredFirstStepId) {
      state.errors.push(
        `Trajectory "${record.trajectory_id}" first step_id (${stepId}) != declared first_step_id (${traj.declaredFirstStepId}).`,
      );
    }
  } else if (stepId !== traj.lastStepId + 1) {
    state.errors.push(
      `Non-contiguous step_id ${stepId} after ${traj.lastStepId} in trajectory "${record.trajectory_id}".`,
    );
  }
  traj.lastStepId = stepId;
  const tracked: TrackedStep = {
    stepId,
    source: record.step.source,
    startTime: record.step.start_time,
    endTime: record.step.end_time,
    modelName: record.step.model?.name,
    provider: record.step.model?.provider,
    contentText: extractTextFromContent(record.step.content),
    actions: record.step.actions?.map((a) => ({ action_id: a.action_id, metrics: a.metrics })),
    citationsCount: record.step.citations?.length ?? 0,
    hasCompaction: record.step.compaction !== undefined,
    hasStopReason: record.step.stop_reason !== undefined,
    metrics: record.step.metrics,
    extensions: record.step.extensions,
  };
  if (tracked.extensions?.[ATIF_COMPARE_EXTENSION_NAMESPACE]) state.hasPacehelmExtensions = true;
  traj.countedLlmCalls += computeStepLlmCallCount(tracked, record.step.content, state.errors);
  traj.steps.push(tracked);
  state.stepCount += 1;
}

function ingestEventsModeRecord(
  record: z.infer<typeof AtifRecordLenientMetricsSchema>,
  lineNumber: number,
  state: ParsedDocumentState,
): void {
  if (record.type !== "event") {
    state.errors.push(`Record type "${record.type}" disallowed in events document at line ${lineNumber}.`);
    return;
  }
  if (record.event.session !== undefined && record.session_id) {
    const existing = state.sessions.get(record.session_id) ?? { sessionId: record.session_id };
    if (record.event.session.final_metrics) existing.finalMetrics = record.event.session.final_metrics;
    state.sessions.set(record.session_id, existing);
    return;
  }
  if (!record.trajectory_id) return;
  const traj = getOrCreateTrajectory(state, record.trajectory_id, record.session_id);
  if (record.event.trajectory !== undefined) {
    const agent = record.event.trajectory.agent;
    if (agent?.name) traj.agentName = agent.name;
    if (agent?.version) traj.agentVersion = agent.version;
    if (agent?.model?.name) traj.modelName = agent.model.name;
    if (agent?.model?.provider) traj.provider = agent.model.provider;
    if (!traj.startTime) traj.startTime = record.event.timestamp;
    traj.endTime = record.event.timestamp;
    if (record.event.trajectory.final_metrics) traj.finalMetrics = record.event.trajectory.final_metrics;
    return;
  }
  if (record.event.step === undefined) return;
  const assignedId = record.event.step.step_id ?? (traj.lastStepId ?? 0) + 1;
  traj.lastStepId = assignedId;
  const tracked: TrackedStep = {
    stepId: assignedId,
    source: record.event.step.source,
    startTime: record.event.step.start_time,
    endTime: record.event.step.end_time,
    eventTimestamp: record.event.timestamp,
    modelName: record.event.step.model?.name,
    provider: record.event.step.model?.provider,
    contentText: extractTextFromContent(record.event.step.content),
    actions: record.event.step.actions?.map((a) => ({ action_id: a.action_id, metrics: a.metrics })),
    citationsCount: record.event.step.citations?.length ?? 0,
    hasCompaction: record.event.step.compaction !== undefined,
    hasStopReason: record.event.step.stop_reason !== undefined,
    metrics: record.event.step.metrics,
    extensions: record.event.step.extensions,
  };
  if (tracked.extensions?.[ATIF_COMPARE_EXTENSION_NAMESPACE]) state.hasPacehelmExtensions = true;
  traj.countedLlmCalls += computeStepLlmCallCount(tracked, record.event.step.content, state.errors);
  traj.steps.push(tracked);
  state.stepCount += 1;
}

function ingestParsedAtifRecord(
  record: z.infer<typeof AtifRecordLenientMetricsSchema>,
  lineNumber: number,
  state: ParsedDocumentState,
): void {
  state.recordCount += 1;
  if (lineNumber === 1) {
    if (record.type !== "meta") {
      state.errors.push("Line 1 must be a meta record.");
      return;
    }
    state.documentType = record.meta.document_type;
    state.metaCreateTime = record.meta.create_time;
    return;
  }
  if (record.type === "meta") {
    state.errors.push(`Duplicate meta record at line ${lineNumber}.`);
    return;
  }
  if (record.type === "extension") {
    if (record.extension.namespace === ATIF_COMPARE_EXTENSION_NAMESPACE) {
      handlePaceHelmExtensionRecord(record.extension.data, state);
    }
    return;
  }
  if (state.documentType === "trajectories") {
    ingestTrajectoriesModeRecord(record, lineNumber, state);
  } else if (state.documentType === "events") {
    ingestEventsModeRecord(record, lineNumber, state);
  }
}

function finalizeDocumentChecks(state: ParsedDocumentState): void {
  if (state.recordCount === 0) {
    state.errors.push("ATIF file is empty.");
    return;
  }
  if (state.documentType === "trajectories") {
    for (const traj of state.trajectories.values()) {
      if (traj.declaredStepCount !== undefined && traj.steps.length !== traj.declaredStepCount) {
        state.errors.push(
          `Trajectory "${traj.trajectoryId}" step_count (${traj.declaredStepCount}) != actual steps (${traj.steps.length}).`,
        );
      }
    }
  }
  recordLlmCallCheck(state.trajectories, state.sessions, state.errors);
}

function buildImportedTextFields(
  prevStep: TrackedStep | undefined,
  step: TrackedStep,
  includeText: boolean,
): { userTextRedacted?: string; replyTextRedacted?: string } {
  if (!includeText) return {};
  return {
    ...(prevStep?.source === "user" && prevStep.contentText !== undefined
      ? { userTextRedacted: prevStep.contentText.slice(0, MAX_IMPORTED_TEXT_CHARS) }
      : {}),
    ...(step.contentText !== undefined
      ? { replyTextRedacted: step.contentText.slice(0, MAX_IMPORTED_TEXT_CHARS) }
      : {}),
  };
}

function reconstructSinglePaceHelmTurn(params: {
  step: TrackedStep;
  prevStep: TrackedStep | undefined;
  manifest: AtifPaceHelmBundleManifestData;
  seenCalls: Set<string>;
  verifyAgainstManifestText: boolean;
  errors: string[];
}): { turn: BundleTurnRecord; pairId?: string } | null {
  const { step, prevStep, manifest, seenCalls, verifyAgainstManifestText, errors } = params;
  const ext = step.extensions?.[ATIF_COMPARE_EXTENSION_NAMESPACE];
  if (!ext) {
    if (step.source === "agent") {
      errors.push(`Agent step ${step.stepId} is missing dev.pacehelm.compare.v1 turn_ledger.`);
    }
    return null;
  }
  if (step.source !== "agent") {
    errors.push(`turn_ledger extension must live on agent step (got ${step.source}).`);
    return null;
  }
  const parsedLedger = AtifPaceHelmTurnLedgerDataSchema.safeParse(ext);
  if (!parsedLedger.success) {
    errors.push(`Invalid turn_ledger on step ${step.stepId}: ${parsedLedger.error.issues[0]?.message}`);
    return null;
  }
  const ledger = parsedLedger.data;
  const harborCount = step.extensions?.[ATIF_HARBOR_V1_EXTENSION_NAMESPACE]?.llm_call_count;
  if (ledger.calls.length !== 1 && harborCount !== ledger.calls.length) {
    errors.push(
      `Step ${step.stepId} with calls.length=${ledger.calls.length} must declare com.harborframework.v1.llm_call_count=${ledger.calls.length}.`,
    );
  } else if (ledger.calls.length === 1 && harborCount !== undefined && harborCount !== 1) {
    errors.push(`Step ${step.stepId} com.harborframework.v1.llm_call_count (${String(harborCount)}) != calls.length (1).`);
  }
  for (const call of ledger.calls) {
    if (seenCalls.has(call.callId)) errors.push(`Duplicate callId in ATIF document: ${call.callId}`);
    seenCalls.add(call.callId);
  }
  const fileHasText = manifest.includesText && !ledger.textOmitted;
  const turn = BundleTurnRecordSchema.parse({
    schemaVersion: COMPARE_BUNDLE_SCHEMA_VERSION,
    threadId: ledger.threadId,
    runId: ledger.runId,
    ...(ledger.pairId !== undefined ? { pairId: ledger.pairId } : {}),
    ...(ledger.taskId !== undefined ? { taskId: ledger.taskId } : {}),
    ...(ledger.trialId !== undefined ? { trialId: ledger.trialId } : {}),
    turnIndex: ledger.turnIndex,
    lane: ledger.lane,
    providerId: ledger.providerId,
    transport: ledger.transport,
    timestamp: ledger.timestamp,
    requestedModel: ledger.requestedModel,
    effectiveModel: ledger.effectiveModel,
    responseModel: ledger.responseModel,
    effortRequested: ledger.effortRequested,
    effortApplied: ledger.effortApplied,
    action: ledger.action,
    phase: ledger.phase,
    contextBoundary: ledger.contextBoundary,
    judgeSkipReason: ledger.judgeSkipReason,
    judgeLatencyMs: ledger.judgeLatencyMs,
    llmUsed: ledger.llmUsed,
    certainty: ledger.certainty,
    durationMs: ledger.durationMs,
    errorCode: ledger.errorCode,
    calls: ledger.calls,
    ...buildImportedTextFields(prevStep, step, fileHasText && verifyAgainstManifestText),
  });
  return { turn, pairId: ledger.pairId };
}

function verifyEmbeddedScores(state: ParsedDocumentState, turns: readonly BundleTurnRecord[]): void {
  if (!state.blindScores && !state.laneMap) return;
  if (!state.blindScores || !state.laneMap) {
    state.errors.push("ATIF blind_scores and lane_map extensions must be supplied as a pair.");
    return;
  }
  const manifest = state.manifestData;
  if (manifest?.laneMappingSha256) {
    const actualMapSha = computeLaneMappingSha256(state.laneMap.entries);
    if (actualMapSha !== manifest.laneMappingSha256) {
      state.errors.push("ATIF lane_map canonical SHA-256 does not match bundle_manifest.laneMappingSha256.");
      return;
    }
  }
  try {
    validateScoresAgainstTurnsAndMap(state.blindScores, state.laneMap, turns);
  } catch (err) {
    state.errors.push(err instanceof Error ? err.message : "Embedded blind scores validation failed.");
  }
}

function reconstructPaceHelmTurns(
  state: ParsedDocumentState,
  includeTextOnRead: boolean,
  verifyAgainstManifestText: boolean,
): {
  turns: BundleTurnRecord[];
  projectedSha256Match: boolean;
  pairMetadata: Map<string, AtifPairMetadata>;
} {
  const manifest = state.manifestData!;
  const pairMetadata = new Map<string, AtifPairMetadata>();
  const seenCalls = new Set<string>();
  const rawTurns: BundleTurnRecord[] = [];
  let callsCount = 0;

  for (const traj of state.trajectories.values()) {
    for (let i = 0; i < traj.steps.length; i += 1) {
      const rebuilt = reconstructSinglePaceHelmTurn({
        step: traj.steps[i]!,
        prevStep: i > 0 ? traj.steps[i - 1] : undefined,
        manifest,
        seenCalls,
        verifyAgainstManifestText,
        errors: state.errors,
      });
      if (!rebuilt) continue;
      if (rebuilt.pairId) {
        pairMetadata.set(rebuilt.pairId, {
          pacehelmVersion: manifest.pacehelmVersion,
          ...(manifest.policyVersion ? { policyVersion: manifest.policyVersion } : {}),
        });
      }
      callsCount += rebuilt.turn.calls.length;
      rawTurns.push(rebuilt.turn);
    }
  }

  if (rawTurns.length !== manifest.turnCount) {
    state.errors.push(`ATIF turnCount mismatch: expected ${manifest.turnCount}, got ${rawTurns.length}.`);
  }
  if (callsCount !== manifest.callsCount) {
    state.errors.push(`ATIF callsCount mismatch: expected ${manifest.callsCount}, got ${callsCount}.`);
  }

  const sortedForHash = sortTurnsDeterministic(rawTurns);
  const actualProjectedSha = sha256Hex(sortedForHash.map((t) => `${canonicalizeJson(t)}\n`).join(""));
  const projectedSha256Match = actualProjectedSha === manifest.projectedSha256;
  if (!projectedSha256Match) {
    state.errors.push(
      `ATIF projectedSha256 mismatch: expected ${manifest.projectedSha256}, got ${actualProjectedSha}.`,
    );
  }

  const finalTurns = sortedForHash.map((t) => {
    if (includeTextOnRead && manifest.includesText) {
      const safeUser =
        t.userTextRedacted !== undefined
          ? redactAtifExportText(t.userTextRedacted).slice(0, MAX_IMPORTED_TEXT_CHARS)
          : undefined;
      const safeReply =
        t.replyTextRedacted !== undefined
          ? redactAtifExportText(t.replyTextRedacted).slice(0, MAX_IMPORTED_TEXT_CHARS)
          : undefined;
      return BundleTurnRecordSchema.parse({
        ...t,
        ...(safeUser !== undefined ? { userTextRedacted: safeUser } : {}),
        ...(safeReply !== undefined ? { replyTextRedacted: safeReply } : {}),
      });
    }
    const { userTextRedacted: _u, replyTextRedacted: _r, ...rest } = t;
    return BundleTurnRecordSchema.parse(rest);
  });
  verifyEmbeddedScores(state, finalTurns);
  return { turns: finalTurns, projectedSha256Match, pairMetadata };
}

function buildLossyCallsForStep(
  trajIndex: number,
  step: TrackedStep,
  modelName: string,
  durationMs: number | null,
  lossySet: Set<string>,
): BundleCallRecord[] {
  const calls: BundleCallRecord[] = [];
  if (!step.metrics) {
    lossySet.add(`step.metrics(step_id=${step.stepId})`);
    calls.push({
      callId: `atif-${trajIndex}-${step.stepId}-0`,
      role: "primary",
      model: modelName,
      status: "ok",
      latencyMs: durationMs !== null ? Math.round(durationMs) : 0,
      usage: null,
      usageStatus: "missing",
      pricingStatus: "incomplete_usage",
    });
  } else {
    const converted = convertStepMetricsToUsage(step.metrics);
    calls.push({
      callId: `atif-${trajIndex}-${step.stepId}-0`,
      role: "primary",
      model: modelName,
      status: "ok",
      latencyMs: durationMs !== null ? Math.round(durationMs) : 0,
      usage: converted.usage,
      usageStatus: converted.status,
      pricingStatus: initialPricingStatusForUsage(converted.status),
    });
  }
  for (let aIdx = 0; aIdx < (step.actions?.length ?? 0); aIdx += 1) {
    const action = step.actions![aIdx]!;
    if (!action.metrics) continue;
    const converted = convertStepMetricsToUsage(action.metrics);
    calls.push({
      callId: `atif-${trajIndex}-${step.stepId}-${aIdx + 1}`,
      role: "primary",
      model: modelName,
      status: "ok",
      latencyMs: 0,
      usage: converted.usage,
      usageStatus: converted.status,
      pricingStatus: initialPricingStatusForUsage(converted.status),
    });
  }
  return calls;
}

function buildLossyTurnRecord(params: {
  traj: TrackedTrajectory;
  session: TrackedSession | undefined;
  metaCreateTime: string | undefined;
  step: TrackedStep;
  prevStep: TrackedStep | undefined;
  agentTurnIndex: number;
  defaultLane: "raw" | "pacehelm";
  includeTextOnRead: boolean;
  lossySet: Set<string>;
}): { turn: BundleTurnRecord; hasProvider: boolean } {
  const { traj, session, metaCreateTime, step, prevStep, agentTurnIndex, defaultLane, includeTextOnRead, lossySet } = params;
  const resolvedTs =
    step.startTime ??
    step.endTime ??
    step.eventTimestamp ??
    traj.startTime ??
    session?.startTime ??
    metaCreateTime ??
    "1970-01-01T00:00:00Z";
  if (!step.startTime && !step.endTime && !step.eventTimestamp) lossySet.add("timestamp");
  const durationMs =
    step.startTime && step.endTime
      ? Math.max(0, Date.parse(step.endTime) - Date.parse(step.startTime))
      : step.metrics?.duration_ms ?? null;
  const hasProvider = Boolean(step.provider ?? traj.provider);
  const providerId = step.provider ?? traj.provider ?? "unknown";
  const modelName = step.modelName ?? traj.modelName ?? "unknown";
  if (step.actions && step.actions.length > 0) lossySet.add("actions");
  if (step.citationsCount > 0) lossySet.add("citations");
  if (step.hasCompaction) lossySet.add("compaction");
  if (step.metrics?.cost_usd !== undefined) lossySet.add("cost_usd");
  const rawText = buildImportedTextFields(prevStep, step, includeTextOnRead);
  const turn = BundleTurnRecordSchema.parse({
    schemaVersion: COMPARE_BUNDLE_SCHEMA_VERSION,
    threadId: traj.trajectoryId,
    runId: `atif-run-${traj.index}-${agentTurnIndex}`,
    turnIndex: agentTurnIndex,
    lane: defaultLane,
    providerId,
    transport: null,
    timestamp: normalizeUtcZ(resolvedTs),
    requestedModel: modelName,
    effectiveModel: modelName,
    responseModel: null,
    effortRequested: null,
    effortApplied: false,
    action: "passthrough",
    phase: "direct",
    contextBoundary: "same_thread",
    judgeSkipReason: "lossy_native",
    judgeLatencyMs: null,
    llmUsed: false,
    certainty: null,
    durationMs,
    errorCode: null,
    calls: buildLossyCallsForStep(traj.index, step, modelName, durationMs, lossySet),
    ...(rawText.userTextRedacted !== undefined
      ? { userTextRedacted: redactAtifExportText(rawText.userTextRedacted).slice(0, MAX_IMPORTED_TEXT_CHARS) }
      : {}),
    ...(rawText.replyTextRedacted !== undefined
      ? { replyTextRedacted: redactAtifExportText(rawText.replyTextRedacted).slice(0, MAX_IMPORTED_TEXT_CHARS) }
      : {}),
  });
  return { turn, hasProvider };
}

function reconstructLossyTurns(
  state: ParsedDocumentState,
  defaultLane: "raw" | "pacehelm",
  includeTextOnRead: boolean,
): { turns: BundleTurnRecord[]; lossyFields: string[] } {
  const lossySet = new Set<string>(["lane", "pairId", "requestedModel", "responseModel"]);
  const turns: BundleTurnRecord[] = [];
  let sawAnyProvider = true;
  for (const traj of state.trajectories.values()) {
    const session = traj.sessionId ? state.sessions.get(traj.sessionId) : undefined;
    let agentTurnIndex = 0;
    for (let i = 0; i < traj.steps.length; i += 1) {
      const step = traj.steps[i]!;
      if (step.source !== "agent") continue;
      const built = buildLossyTurnRecord({
        traj,
        session,
        metaCreateTime: state.metaCreateTime,
        step,
        prevStep: i > 0 ? traj.steps[i - 1] : undefined,
        agentTurnIndex,
        defaultLane,
        includeTextOnRead,
        lossySet,
      });
      if (!built.hasProvider) sawAnyProvider = false;
      turns.push(built.turn);
      agentTurnIndex += 1;
    }
  }
  const ordered: string[] = [];
  for (const key of [
    "lane",
    "pairId",
    "providerId",
    "requestedModel",
    "responseModel",
    "timestamp",
    "actions",
    "citations",
    "compaction",
    "cost_usd",
  ]) {
    if (key === "providerId" ? !sawAnyProvider : lossySet.has(key)) ordered.push(key);
  }
  for (const key of lossySet) {
    if (!ordered.includes(key)) ordered.push(key);
  }
  return { turns, lossyFields: ordered };
}

/**
 * Validates an ATIF v2.0 NDJSON file strictly against the official RFC 0004 schemas
 * and document-level invariants (and optionally strict PaceHelm extension invariants).
 */
export function validateAtifFile(
  filePath: string,
  options?: AtifParseLimits & { strictPacehelm?: boolean },
): AtifValidationResult {
  const limits = resolveAtifLimits(options);
  const state = createParsedDocState();
  let streamResult: {
    absPath: string;
    recordCount: number;
    platformSecurityDegraded: boolean;
    warnings: string[];
  };
  try {
    streamResult = streamAtifRecords(filePath, limits, (parsed, lineNumber) => {
      const strictRes = AtifRecordSchema.safeParse(parsed);
      if (!strictRes.success) {
        state.errors.push(
          `Line ${lineNumber} failed ATIF v2.0 schema: ${strictRes.error.issues[0]?.message ?? "invalid record"}`,
        );
        return;
      }
      ingestParsedAtifRecord(strictRes.data, lineNumber, state);
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // Security/IO errors (missing flags, FIFO, symlink, Zstd) always throw fail-closed.
    if (
      /O_NOFOLLOW|O_NONBLOCK|symlink|regular non-symlink|Zstd|ENOENT|EAGAIN|changed while opening/i.test(
        msg,
      )
    ) {
      throw err;
    }
    return {
      valid: false,
      documentType: state.documentType,
      recordCount: state.recordCount,
      trajectoryCount: state.trajectories.size,
      stepCount: state.stepCount,
      hasPacehelmExtensions: state.hasPacehelmExtensions,
      projectedSha256Match: null,
      platformSecurityDegraded: false,
      errors: [...state.errors, msg],
      warnings: state.warnings,
    };
  }

  finalizeDocumentChecks(state);
  let projectedSha256Match: boolean | null = null;
  if (state.manifestData) {
    const recon = reconstructPaceHelmTurns(state, false, true);
    projectedSha256Match = recon.projectedSha256Match;
  } else if (options?.strictPacehelm) {
    state.errors.push("Missing required dev.pacehelm.compare.v1 bundle_manifest extension.");
  }

  return {
    valid: state.errors.length === 0,
    documentType: state.documentType,
    recordCount: streamResult.recordCount,
    trajectoryCount: state.trajectories.size,
    stepCount: state.stepCount,
    hasPacehelmExtensions: state.hasPacehelmExtensions,
    projectedSha256Match,
    platformSecurityDegraded: streamResult.platformSecurityDegraded,
    errors: state.errors,
    warnings: [...streamResult.warnings, ...state.warnings],
  };
}

/**
 * Reads an ATIF v2.0 NDJSON file directly into an in-memory LoadedBundle structure (zero temp files).
 * Supports both lossless pacehelm_native documents and external third-party lossy_native imports.
 */
export function readAtifAsBundleRecords(
  filePath: string,
  options?: AtifReadOptions,
): AtifLoadedBundle {
  const limits = resolveAtifLimits(options);
  const state = createParsedDocState();
  const streamResult = streamAtifRecords(filePath, limits, (parsed, lineNumber) => {
    const lenientRes = AtifRecordLenientMetricsSchema.safeParse(parsed);
    if (!lenientRes.success) {
      throw new Error(
        `Line ${lineNumber} failed ATIF v2.0 schema: ${lenientRes.error.issues[0]?.message ?? "invalid record"}`,
      );
    }
    ingestParsedAtifRecord(lenientRes.data, lineNumber, state);
  });
  finalizeDocumentChecks(state);

  if (state.manifestData) {
    // Re-enforce strict inclusive & dependentRequired metrics checks for pacehelm_native documents.
    for (const traj of state.trajectories.values()) {
      for (const step of traj.steps) {
        if (step.metrics !== undefined) {
          AtifStepMetricsSchema.parse(step.metrics);
        }
        for (const action of step.actions ?? []) {
          if (action.metrics !== undefined) {
            AtifStepMetricsSchema.parse(action.metrics);
          }
        }
      }
      if (traj.finalMetrics !== undefined) {
        AtifFinalMetricsSchema.parse(traj.finalMetrics);
      }
    }
    const recon = reconstructPaceHelmTurns(state, options?.includeText === true, true);
    if (state.errors.length > 0) {
      throw new Error(`Invalid PaceHelm ATIF document: ${state.errors.join("; ")}`);
    }
    const turnsBytes = Buffer.from(
      recon.turns.map((t) => `${JSON.stringify(BundleTurnRecordSchema.parse(t))}\n`).join(""),
      "utf8",
    );
    const m = state.manifestData;
    const includesTextOut = options?.includeText === true && m.includesText;
    const manifest = BundleManifestSchema.parse({
      schemaVersion: COMPARE_BUNDLE_SCHEMA_VERSION,
      pacehelmVersion: m.pacehelmVersion,
      canaryGuid: m.canaryGuid,
      createdAt: m.createdAt,
      completedAt: m.completedAt,
      suiteHash: m.suiteHash,
      providersSeen: [...m.providersSeen].sort(compareCodeUnits),
      includesText: includesTextOut,
      pricingTable: m.pricingTable,
      rubricWeights: m.rubricWeights,
      tieBand: m.tieBand,
      turnCount: recon.turns.length,
      callsCount: recon.turns.reduce((sum, t) => sum + t.calls.length, 0),
      turnsSha256: sha256Hex(turnsBytes),
      ...(m.scoresSha256 && state.blindScores ? { scoresSha256: m.scoresSha256 } : {}),
      ...(m.laneMappingSha256 && state.laneMap ? { laneMappingSha256: m.laneMappingSha256 } : {}),
      ...(m.attachedAt && state.blindScores ? { attachedAt: m.attachedAt } : {}),
    });
    return {
      sourcePath: streamResult.absPath,
      documentType: state.documentType!,
      sourceFormat: "pacehelm_native",
      manifest,
      turnsBytes,
      turns: recon.turns,
      scores: state.blindScores,
      laneMap: state.laneMap,
      lossyFields: [],
      projectedSha256Match: recon.projectedSha256Match,
      platformSecurityDegraded: streamResult.platformSecurityDegraded,
      warnings: [...streamResult.warnings, ...state.warnings],
      pairMetadata: recon.pairMetadata,
    };
  }

  if (state.errors.length > 0) {
    throw new Error(`Invalid ATIF document: ${state.errors.join("; ")}`);
  }
  const defaultLane = options?.defaultLane ?? "raw";
  const lossy = reconstructLossyTurns(state, defaultLane, options?.includeText === true);
  const turnsBytes = Buffer.from(
    lossy.turns.map((t) => `${JSON.stringify(BundleTurnRecordSchema.parse(t))}\n`).join(""),
    "utf8",
  );
  const providersSeen = [...new Set(lossy.turns.map((t) => t.providerId))].sort(compareCodeUnits);
  const createdAt = state.metaCreateTime ?? lossy.turns[0]?.timestamp ?? "1970-01-01T00:00:00Z";
  const completedAt = lossy.turns.at(-1)?.timestamp ?? createdAt;
  const manifest = BundleManifestSchema.parse({
    schemaVersion: COMPARE_BUNDLE_SCHEMA_VERSION,
    pacehelmVersion: readComparePackageVersion(),
    canaryGuid: "imported-external-atif",
    createdAt,
    completedAt,
    suiteHash: null,
    providersSeen,
    includesText: options?.includeText === true,
    pricingTable: null,
    rubricWeights: { ...DEFAULT_RUBRIC_WEIGHTS },
    tieBand: DEFAULT_TIE_BAND,
    turnCount: lossy.turns.length,
    callsCount: lossy.turns.reduce((sum, t) => sum + t.calls.length, 0),
    turnsSha256: sha256Hex(turnsBytes),
  });

  return {
    sourcePath: streamResult.absPath,
    documentType: state.documentType!,
    sourceFormat: "lossy_native",
    manifest,
    turnsBytes,
    turns: lossy.turns,
    scores: null,
    laneMap: null,
    lossyFields: lossy.lossyFields,
    projectedSha256Match: null,
    platformSecurityDegraded: streamResult.platformSecurityDegraded,
    warnings: [...streamResult.warnings, ...state.warnings],
    pairMetadata: new Map(),
  };
}

/** Imports an ATIF v2.0 NDJSON file into a newly created compare bundle directory (0o700/0o600). */
export function importAtifToBundle(options: AtifImportOptions): AtifImportResult {
  const absOut = assertSafeBundleDirForWrite(options.outBundleDir);
  const loaded = readAtifAsBundleRecords(options.atifPath, options);
  fs.mkdirSync(absOut, { recursive: true, mode: 0o700 });
  fs.chmodSync(absOut, 0o700);

  const turnsPath = path.join(absOut, "turns.jsonl");
  atomicWriteFileSync(turnsPath, loaded.turnsBytes, 0o600);
  const actualTurnsSha = sha256Hex(readBoundedNonSymlinkFile(turnsPath));

  let scoresRestored = false;
  let scoresSha256: string | undefined;
  let laneMappingSha256: string | undefined;
  if (loaded.scores && loaded.laneMap) {
    const scoresBuf = Buffer.from(`${JSON.stringify(loaded.scores, null, 2)}\n`, "utf8");
    const laneMapBuf = Buffer.from(`${JSON.stringify(loaded.laneMap, null, 2)}\n`, "utf8");
    atomicWriteFileSync(path.join(absOut, "scores.json"), scoresBuf, 0o600);
    atomicWriteFileSync(path.join(absOut, "lane-map.json"), laneMapBuf, 0o600);
    scoresSha256 = sha256Hex(scoresBuf);
    laneMappingSha256 = loaded.scores.laneMappingSha256;
    scoresRestored = true;
  }

  const manifest = BundleManifestSchema.parse({
    ...loaded.manifest,
    turnsSha256: actualTurnsSha,
    ...(scoresRestored && scoresSha256 && laneMappingSha256
      ? {
          scoresSha256,
          laneMappingSha256,
          attachedAt: loaded.manifest.attachedAt ?? new Date().toISOString(),
        }
      : {}),
  });
  atomicWriteFileSync(path.join(absOut, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, 0o600);

  return {
    outBundleDir: absOut,
    sourceFormat: loaded.sourceFormat,
    manifest,
    turnCount: loaded.turns.length,
    callsCount: manifest.callsCount,
    lossyFields: loaded.lossyFields,
    scoresRestored,
    platformSecurityDegraded: loaded.platformSecurityDegraded,
  };
}

// ============================================================================
// Offline CLI: pacehelm atif <export|import|validate>
// ============================================================================

const ATIF_HELP_TEXT = `pacehelm atif — Offline ATIF v2.0 (RFC 0004) converter and validator

Usage:
  npx @pacehelm/core atif export --bundle <dir> --out <file> [--format trajectories|events] [--include-text] [--include-scores]
  npx @pacehelm/core atif import --in <file> --out-bundle <dir> [--default-lane raw|pacehelm] [--include-text] [--max-file-bytes <n>] [--max-line-bytes <n>]
  npx @pacehelm/core atif validate --in <file> [--strict-pacehelm] [--max-file-bytes <n>] [--max-line-bytes <n>]
`;

function requireAtifFlagValue(args: readonly string[], index: number, flag: string): string {
  const val = args[index];
  if (!val) throw new Error(`Missing value for ${flag}.`);
  return val;
}

function parseBoundedPositiveInt(raw: string, label: string, max: number): number {
  const num = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(num) || num < 1 || num > max || String(num) !== raw.trim()) {
    throw new Error(`Invalid ${label} "${raw}". Expected integer in [1, ${max}].`);
  }
  return num;
}

function parseAtifExportArgs(argv: readonly string[]): AtifCliArgs {
  let bundleDir: string | undefined;
  let outPath: string | undefined;
  let format: AtifDocumentFormat = "trajectories";
  let includeText = false;
  let includeScores = false;
  for (let i = 1; i < argv.length; i += 1) {
    const f = argv[i]!;
    if (f === "--bundle") bundleDir = requireAtifFlagValue(argv, ++i, f);
    else if (f === "--out") outPath = requireAtifFlagValue(argv, ++i, f);
    else if (f === "--format") {
      const val = requireAtifFlagValue(argv, ++i, f);
      if (val !== "trajectories" && val !== "events") {
        throw new Error(`Invalid --format "${val}". Expected trajectories or events.`);
      }
      format = val;
    } else if (f === "--include-text") includeText = true;
    else if (f === "--include-scores") includeScores = true;
    else throw new Error(`Unknown flag "${f}".`);
  }
  if (!bundleDir || !outPath) {
    throw new Error("atif export requires --bundle <dir> and --out <file>.");
  }
  return { command: "export", bundleDir, outPath, format, includeText, includeScores };
}

function parseAtifImportArgs(argv: readonly string[]): AtifCliArgs {
  let atifPath: string | undefined;
  let outBundleDir: string | undefined;
  let defaultLane: "raw" | "pacehelm" = "raw";
  let includeText = false;
  let maxFileBytes: number | undefined;
  let maxLineBytes: number | undefined;
  for (let i = 1; i < argv.length; i += 1) {
    const f = argv[i]!;
    if (f === "--in") atifPath = requireAtifFlagValue(argv, ++i, f);
    else if (f === "--out-bundle") outBundleDir = requireAtifFlagValue(argv, ++i, f);
    else if (f === "--default-lane") {
      const val = requireAtifFlagValue(argv, ++i, f);
      if (val !== "raw" && val !== "pacehelm") {
        throw new Error(`Invalid --default-lane "${val}". Expected raw or pacehelm.`);
      }
      defaultLane = val;
    } else if (f === "--include-text") includeText = true;
    else if (f === "--max-file-bytes") {
      maxFileBytes = parseBoundedPositiveInt(requireAtifFlagValue(argv, ++i, f), "--max-file-bytes", MAX_ATIF_CLI_FILE_BYTES);
    } else if (f === "--max-line-bytes") {
      maxLineBytes = parseBoundedPositiveInt(requireAtifFlagValue(argv, ++i, f), "--max-line-bytes", MAX_ATIF_CLI_LINE_BYTES);
    } else throw new Error(`Unknown flag "${f}".`);
  }
  if (!atifPath || !outBundleDir) {
    throw new Error("atif import requires --in <file> and --out-bundle <dir>.");
  }
  return { command: "import", atifPath, outBundleDir, defaultLane, includeText, maxFileBytes, maxLineBytes };
}

function parseAtifValidateArgs(argv: readonly string[]): AtifCliArgs {
  let atifPath: string | undefined;
  let strictPacehelm = false;
  let maxFileBytes: number | undefined;
  let maxLineBytes: number | undefined;
  for (let i = 1; i < argv.length; i += 1) {
    const f = argv[i]!;
    if (f === "--in") atifPath = requireAtifFlagValue(argv, ++i, f);
    else if (f === "--strict-pacehelm") strictPacehelm = true;
    else if (f === "--max-file-bytes") {
      maxFileBytes = parseBoundedPositiveInt(requireAtifFlagValue(argv, ++i, f), "--max-file-bytes", MAX_ATIF_CLI_FILE_BYTES);
    } else if (f === "--max-line-bytes") {
      maxLineBytes = parseBoundedPositiveInt(requireAtifFlagValue(argv, ++i, f), "--max-line-bytes", MAX_ATIF_CLI_LINE_BYTES);
    } else throw new Error(`Unknown flag "${f}".`);
  }
  if (!atifPath) throw new Error("atif validate requires --in <file>.");
  return { command: "validate", atifPath, strictPacehelm, maxFileBytes, maxLineBytes };
}

/** Parses CLI flags for the standalone offline `pacehelm atif` subcommand. */
export function parseAtifCliArgs(argv: readonly string[]): AtifCliArgs {
  if (argv.length === 0 || argv.includes("-h") || argv.includes("--help")) {
    return { command: "help" };
  }
  const sub = argv[0];
  if (sub === "export") return parseAtifExportArgs(argv);
  if (sub === "import") return parseAtifImportArgs(argv);
  if (sub === "validate") return parseAtifValidateArgs(argv);
  throw new Error(`Unknown atif subcommand "${sub}". Run "pacehelm atif --help" for usage.`);
}

const DEFAULT_ATIF_CLI_IO: AtifCliIo = {
  stdout: (l) => console.log(l),
  stderr: (l) => console.error(l),
};

/** Executes the fully offline `atif` CLI subcommand without starting bridge, network, or browser. */
export function runAtifCli(
  argv: readonly string[],
  io: AtifCliIo = DEFAULT_ATIF_CLI_IO,
): Promise<{ exitCode: number }> {
  let parsed: AtifCliArgs;
  try {
    parsed = parseAtifCliArgs(argv);
  } catch (err) {
    io.stderr(err instanceof Error ? err.message : "Invalid atif arguments.");
    return Promise.resolve({ exitCode: 1 });
  }
  if (parsed.command === "help") {
    io.stdout(ATIF_HELP_TEXT.trimEnd());
    return Promise.resolve({ exitCode: 0 });
  }
  try {
    if (parsed.command === "export") {
      const res = exportBundleToAtif(parsed);
      io.stdout(JSON.stringify(res, null, 2));
      return Promise.resolve({ exitCode: 0 });
    }
    if (parsed.command === "import") {
      const res = importAtifToBundle(parsed);
      io.stdout(JSON.stringify(res, null, 2));
      return Promise.resolve({ exitCode: 0 });
    }
    const res = validateAtifFile(parsed.atifPath, {
      strictPacehelm: parsed.strictPacehelm,
      maxFileBytes: parsed.maxFileBytes,
      maxLineBytes: parsed.maxLineBytes,
    });
    io.stdout(JSON.stringify(res, null, 2));
    return Promise.resolve({ exitCode: res.valid ? 0 : 1 });
  } catch (err) {
    io.stderr(err instanceof Error ? err.message : "ATIF command failed.");
    return Promise.resolve({ exitCode: 1 });
  }
}
