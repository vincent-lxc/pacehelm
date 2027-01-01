import { existsSync } from "node:fs";
import {
  redactSensitiveText,
  type ClarifyingPlanAnchor,
  type IsolatedTaskCardState,
  type ModelTier,
  type VerificationCheckItem,
  type VerificationReport,
  type VerificationTier,
} from "../shared/contracts.ts";
import { stripForbiddenPrefixTokens } from "../shared/execution-trace.ts";
import {
  DELIVERABLE_SHAPE_PRESERVATION_RULE,
  EVIDENCE_BOUNDARY_DIRECTIVE,
  computeMarkdownFence,
  sanitizeInlineUntrustedText,
  sliceUtf8ToBytes,
} from "./readonly-policy.ts";
import {
  diffWorkspaceBaselineDetailed,
  readBoundedGitDiffStat,
  readGroundedFileExcerpts,
  type GitTrustMode,
  type WorkspaceBaseline,
} from "./verification-engine.ts";

export interface CascadeHandoffFileExcerpt {
  path: string;
  excerpt: string;
}

export interface CascadeHandoffPacket {
  hop: number;
  fromModel: string;
  fromTier: ModelTier;
  toModel: string;
  toTier: ModelTier;
  verificationTier: VerificationTier;
  verificationRound: number;
  originalUserGoal: string;
  acceptanceCriteria: string[];
  changedFiles: string[];
  deletedFiles?: string[];
  diffStatSummary?: string;
  fileExcerpts: CascadeHandoffFileExcerpt[];
  failedChecks: VerificationCheckItem[];
  residualGaps: string[];
  continuationDirective: string;
}

export interface BuildCascadeHandoffInput {
  hop: number;
  cwd?: string;
  baseline?: WorkspaceBaseline;
  fromModel: string;
  fromTier: ModelTier;
  toModel: string;
  toTier: ModelTier;
  card: IsolatedTaskCardState;
  planAnchor?: ClarifyingPlanAnchor | null;
  report: VerificationReport;
  acceptanceCriteria: readonly string[];
  maxExcerptFiles?: number;
  forbiddenIdPrefixes?: readonly string[];
  gitTrustMode?: GitTrustMode;
}

const DEFAULT_MAX_HANDOFF_BYTES = 12_288;
const MIN_HANDOFF_BYTES = 2_048;
const MAX_HANDOFF_BYTES = 24_576;
const MAX_HANDOFF_CHANGED_FILES = 24;
const DEFAULT_MAX_EXCERPT_FILES = 6;
const HANDOFF_CONTINUATION_DIRECTIVE =
  "Continue incrementally from the partial workspace edits already on disk. Preserve valid prior work, do not discard or restart finished files, and focus on fixing every failed verification check and residual gap listed below while preserving the user's requested deliverable paths, headers, columns, and schemas verbatim.";

const VALID_MODEL_TIERS: ReadonlySet<string> = new Set(["fast", "balanced", "flagship"]);
const VALID_VERIFICATION_TIERS: ReadonlySet<string> = new Set(["none", "checkpoint", "full_signoff"]);

function sanitizeExcerptText(
  raw: string,
  maxChars: number,
  forbiddenIdPrefixes?: readonly string[],
): string {
  const stripped = stripForbiddenPrefixTokens(raw, forbiddenIdPrefixes);
  return redactSensitiveText(stripped).replaceAll("\r\n", "\n").replaceAll("\r", "\n").trim().slice(0, maxChars);
}

function sanitizeInlineHandoffField(
  raw: string,
  maxChars: number,
  forbiddenIdPrefixes?: readonly string[],
): string {
  const stripped = stripForbiddenPrefixTokens(raw, forbiddenIdPrefixes);
  return sanitizeInlineUntrustedText(stripped, maxChars).replace(/`+/g, "'").trim();
}

function sanitizeTierLabel(raw: string, allowed: ReadonlySet<string>): string {
  return allowed.has(raw) ? raw : "unknown";
}

function extractOriginalGoal(
  card: IsolatedTaskCardState,
  planAnchor: ClarifyingPlanAnchor | null | undefined,
  forbiddenIdPrefixes?: readonly string[],
): string {
  const anchoredReqs = (planAnchor?.userRequirements ?? [])
    .map((req) => sanitizeInlineHandoffField(req, 300, forbiddenIdPrefixes))
    .filter(Boolean);
  if (anchoredReqs.length > 0) {
    return anchoredReqs.join("; ").slice(0, 800).trim();
  }
  const trigger = card.triggerText?.trim();
  if (trigger) {
    return sanitizeInlineHandoffField(trigger, 600, forbiddenIdPrefixes) || "Complete the assigned workspace task.";
  }
  const cleanBrief = sanitizeInlineHandoffField(card.brief, 800, forbiddenIdPrefixes);
  return cleanBrief || "Complete the assigned workspace task.";
}

function prioritizeFilesForFailures(
  changedFiles: readonly string[],
  failedChecks: readonly VerificationCheckItem[],
  gaps: readonly string[],
  maxFiles: number,
): string[] {
  if (changedFiles.length === 0) return [];
  const failureCorpus = [
    ...failedChecks.map((c) => `${c.label} ${c.detail ?? ""}`),
    ...gaps,
  ]
    .join("\n")
    .toLowerCase();

  const mentioned: string[] = [];
  const rest: string[] = [];
  for (const rel of changedFiles) {
    const base = rel.split("/").pop()?.toLowerCase() ?? "";
    if (failureCorpus.includes(rel.toLowerCase()) || (base && failureCorpus.includes(base))) {
      mentioned.push(rel);
    } else {
      rest.push(rel);
    }
  }
  return [...mentioned, ...rest].slice(0, Math.max(1, Math.min(8, maxFiles)));
}

function sanitizeExcerptList(
  rawExcerpts: readonly { path: string; excerpt: string }[],
  forbiddenIdPrefixes?: readonly string[],
): CascadeHandoffFileExcerpt[] {
  const sanitized: CascadeHandoffFileExcerpt[] = [];
  for (const entry of rawExcerpts) {
    const cleanedExcerpt = sanitizeExcerptText(entry.excerpt, 3_200, forbiddenIdPrefixes);
    const cleanedPath = sanitizeInlineHandoffField(entry.path, 240, forbiddenIdPrefixes) || "unknown-file";
    if (!cleanedExcerpt) continue;
    sanitized.push({
      path: cleanedPath,
      excerpt: cleanedExcerpt,
    });
  }
  return sanitized;
}

/**
 * Collects a sanitized, pre-baseline-grounded handoff packet when escalating an
 * isolated task from a weaker tier to a clean `flagship` boundary.
 */
export async function buildCascadeHandoffPacket(
  input: BuildCascadeHandoffInput,
): Promise<CascadeHandoffPacket> {
  const prefixes = input.forbiddenIdPrefixes;
  const maxExcerptFiles = Math.max(1, Math.min(8, input.maxExcerptFiles ?? DEFAULT_MAX_EXCERPT_FILES));
  const cwd = input.cwd && existsSync(input.cwd) ? input.cwd : undefined;

  let changedFiles: string[] = [];
  let deletedFiles: string[] = [];
  let hasRootGit = false;
  if (cwd) {
    const diff = await diffWorkspaceBaselineDetailed(input.baseline, cwd, { gitTrustMode: input.gitTrustMode });
    changedFiles = diff.changedFiles.slice(0, MAX_HANDOFF_CHANGED_FILES);
    deletedFiles = diff.deletedFiles.slice(0, MAX_HANDOFF_CHANGED_FILES);
    hasRootGit = diff.hasRootGit;
  }

  const failedOnly = input.report.checks.filter((c) => c.status === "fail");
  const warnOnly = input.report.checks.filter((c) => c.status === "warn");
  const failedChecks = [...failedOnly, ...warnOnly]
    .slice(0, 10)
    .map((c) => ({
      ...c,
      id: sanitizeInlineHandoffField(c.id, 64, prefixes) || "check",
      label:
        sanitizeInlineHandoffField(c.label, 120, prefixes) ||
        sanitizeInlineHandoffField(c.id, 64, prefixes) ||
        "check",
      ...(c.detail ? { detail: sanitizeInlineHandoffField(c.detail, 240, prefixes) } : {}),
    }));

  const residualGaps = input.report.gaps
    .map((g) => sanitizeInlineHandoffField(g, 240, prefixes))
    .filter(Boolean)
    .slice(0, 8);

  const acceptanceCriteria = input.acceptanceCriteria
    .map((c) => sanitizeInlineHandoffField(c, 220, prefixes))
    .filter(Boolean)
    .slice(0, 8);

  const diffStatRaw =
    cwd && hasRootGit
      ? await readBoundedGitDiffStat(cwd, input.baseline?.gitHead, changedFiles, { gitTrustMode: input.gitTrustMode })
      : undefined;
  const diffStatSummary = diffStatRaw ? sanitizeExcerptText(diffStatRaw, 1_200, prefixes) : undefined;

  const prioritizedPaths = prioritizeFilesForFailures(changedFiles, failedChecks, residualGaps, maxExcerptFiles);
  const rawExcerpts =
    cwd && prioritizedPaths.length > 0
      ? readGroundedFileExcerpts(cwd, prioritizedPaths, 9_000, { preserveOrder: true })
      : [];

  return {
    hop: Math.max(1, Math.floor(input.hop)),
    fromModel: sanitizeInlineHandoffField(input.fromModel, 160, prefixes) || "unknown",
    fromTier: input.fromTier,
    toModel: sanitizeInlineHandoffField(input.toModel, 160, prefixes) || "unknown",
    toTier: input.toTier,
    verificationTier: input.report.tier,
    verificationRound: input.report.round,
    originalUserGoal: extractOriginalGoal(input.card, input.planAnchor, prefixes),
    acceptanceCriteria,
    changedFiles: changedFiles.map((f) => sanitizeInlineHandoffField(f, 240, prefixes)).filter(Boolean),
    ...(deletedFiles.length > 0
      ? { deletedFiles: deletedFiles.map((f) => sanitizeInlineHandoffField(f, 240, prefixes)).filter(Boolean) }
      : {}),
    ...(diffStatSummary ? { diffStatSummary } : {}),
    fileExcerpts: sanitizeExcerptList(rawExcerpts, prefixes),
    failedChecks,
    residualGaps,
    continuationDirective: HANDOFF_CONTINUATION_DIRECTIVE,
  };
}

function buildImmutableSecurityHeader(hop: number): string {
  const safeHop = Number.isFinite(hop) ? Math.max(1, Math.floor(hop)) : 1;
  return [
    `[Stateful Cascade Handoff — Hop ${safeHop}]`,
    "",
    "### Security & Evidence Boundary",
    EVIDENCE_BOUNDARY_DIRECTIVE,
    DELIVERABLE_SHAPE_PRESERVATION_RULE,
    "",
    "### Continuation Directive",
    HANDOFF_CONTINUATION_DIRECTIVE,
  ].join("\n");
}

function formatFailedCheckLine(
  chk: VerificationCheckItem,
  prefixes?: readonly string[],
  maxDetailChars = 240,
): string {
  const statusTag =
    chk.status === "fail" ? "FAIL" : chk.status === "warn" ? "WARN" : chk.status === "pass" ? "PASS" : "SKIPPED";
  const label =
    sanitizeInlineHandoffField(chk.label, 120, prefixes) ||
    sanitizeInlineHandoffField(chk.id, 64, prefixes) ||
    "check";
  const detail = chk.detail ? sanitizeInlineHandoffField(chk.detail, maxDetailChars, prefixes) : "";
  const detailSuffix = detail ? `: ${detail}` : "";
  return `[${statusTag}] ${label}${detailSuffix}`;
}

function appendBulletSection(
  lines: string[],
  heading: string,
  items: readonly string[],
  emptyFallback?: string,
): void {
  if (items.length === 0 && !emptyFallback) return;
  lines.push("", heading);
  if (items.length === 0 && emptyFallback) {
    lines.push(`- ${emptyFallback}`);
    return;
  }
  for (const item of items) {
    lines.push(`- ${item}`);
  }
}

function appendExcerptSection(
  lines: string[],
  excerpts: readonly CascadeHandoffFileExcerpt[],
  prefixes?: readonly string[],
): void {
  if (excerpts.length === 0) return;
  lines.push("", "### Grounded File Excerpts");
  for (const item of excerpts) {
    const safePath = sanitizeInlineHandoffField(item.path, 240, prefixes) || "unknown-file";
    const fence = computeMarkdownFence(item.excerpt);
    lines.push(`#### ${safePath}`, `${fence}text`, item.excerpt, fence);
  }
}

function renderEvidenceBody(params: {
  packet: CascadeHandoffPacket;
  excerpts: readonly CascadeHandoffFileExcerpt[];
  diffStatSummary?: string;
  goal: string;
  criteria: readonly string[];
  changedFiles: readonly string[];
  deletedFiles: readonly string[];
  failedChecks: readonly VerificationCheckItem[];
  residualGaps: readonly string[];
  maxCheckDetailChars: number;
  prefixes?: readonly string[];
}): string {
  const {
    packet,
    excerpts,
    diffStatSummary,
    goal,
    criteria,
    changedFiles,
    deletedFiles,
    failedChecks,
    residualGaps,
    maxCheckDetailChars,
    prefixes,
  } = params;

  const safeFromTier = sanitizeTierLabel(packet.fromTier, VALID_MODEL_TIERS);
  const safeToTier = sanitizeTierLabel(packet.toTier, VALID_MODEL_TIERS);
  const safeFromModel = sanitizeInlineHandoffField(packet.fromModel, 160, prefixes) || "unknown";
  const safeToModel = sanitizeInlineHandoffField(packet.toModel, 160, prefixes) || "unknown";
  const safeVerifyTier = sanitizeTierLabel(packet.verificationTier, VALID_VERIFICATION_TIERS);
  const safeRound = Number.isFinite(packet.verificationRound) ? Math.max(0, Math.floor(packet.verificationRound)) : 0;

  const lines: string[] = [
    "### Escalation Route (untrusted metadata)",
    `From ${safeFromTier} (${safeFromModel}) -> ${safeToTier} (${safeToModel})`,
  ];

  if (goal) {
    lines.push("", "### Original Task Goal", goal);
  }

  appendBulletSection(
    lines,
    `### Failed Verification Checks (${safeVerifyTier}, round ${safeRound})`,
    failedChecks.map((c) => formatFailedCheckLine(c, prefixes, maxCheckDetailChars)),
    "Verification failed without structured check items.",
  );
  appendBulletSection(
    lines,
    "### Residual Gaps",
    residualGaps,
    "Resolve the failing verification items listed above.",
  );
  appendBulletSection(lines, "### Workspace Changed Files (since task start)", changedFiles);
  appendBulletSection(lines, "### Workspace Deleted Files (since task start)", deletedFiles);
  appendBulletSection(lines, "### Acceptance Criteria", criteria);

  if (diffStatSummary) {
    const fence = computeMarkdownFence(diffStatSummary);
    lines.push("", "### Git Diff Summary", `${fence}text`, diffStatSummary, fence);
  }
  appendExcerptSection(lines, excerpts, prefixes);

  return lines.join("\n").trim();
}

function compactListWithRemainder(items: readonly string[], limit: number): string[] {
  if (items.length <= limit) return [...items];
  return [...items.slice(0, limit), `... (+${items.length - limit} more)`];
}

function prioritizeChecks(checks: readonly VerificationCheckItem[]): VerificationCheckItem[] {
  return [...checks].sort((a, b) => {
    const rank = (status: VerificationCheckItem["status"]) =>
      status === "fail" ? 0 : status === "warn" ? 1 : status === "pass" ? 2 : 3;
    return rank(a.status) - rank(b.status);
  });
}

/**
 * Formats a `CascadeHandoffPacket` into a bounded, redacted prompt with an immutable
 * leading security header and priority preservation for minimum goal and key failures.
 */
export function formatCascadeHandoffBrief(
  packet: CascadeHandoffPacket,
  options?: { maxBytes?: number; forbiddenIdPrefixes?: readonly string[] },
): string {
  const rawMax = options?.maxBytes ?? DEFAULT_MAX_HANDOFF_BYTES;
  const maxBytes = Math.max(MIN_HANDOFF_BYTES, Math.min(MAX_HANDOFF_BYTES, Math.floor(rawMax)));
  const prefixes = options?.forbiddenIdPrefixes;

  const immutableHeader = buildImmutableSecurityHeader(packet.hop);
  const evidenceBudget = Math.max(0, maxBytes - Buffer.byteLength(`${immutableHeader}\n\n`, "utf8"));

  let excerpts = packet.fileExcerpts
    .map((e) => ({
      path: sanitizeInlineHandoffField(e.path, 240, prefixes) || "unknown-file",
      excerpt: sanitizeExcerptText(e.excerpt, 3_200, prefixes),
    }))
    .filter((e) => e.excerpt.length > 0);
  let diffStatSummary = packet.diffStatSummary
    ? sanitizeExcerptText(packet.diffStatSummary, 1_200, prefixes)
    : undefined;
  let goal = sanitizeInlineHandoffField(packet.originalUserGoal, 800, prefixes);
  let criteria = packet.acceptanceCriteria
    .map((c) => sanitizeInlineHandoffField(c, 220, prefixes))
    .filter(Boolean);
  let changedFiles = packet.changedFiles
    .map((f) => sanitizeInlineHandoffField(f, 240, prefixes))
    .filter(Boolean);
  let deletedFiles = (packet.deletedFiles ?? [])
    .map((f) => sanitizeInlineHandoffField(f, 240, prefixes))
    .filter(Boolean);
  let failedChecks = prioritizeChecks(packet.failedChecks);
  let residualGaps = packet.residualGaps
    .map((g) => sanitizeInlineHandoffField(g, 240, prefixes))
    .filter(Boolean);
  let maxCheckDetailChars = 240;

  const renderBody = () =>
    renderEvidenceBody({
      packet,
      excerpts,
      diffStatSummary,
      goal,
      criteria,
      changedFiles,
      deletedFiles,
      failedChecks,
      residualGaps,
      maxCheckDetailChars,
      prefixes,
    });

  const fitsBudget = (body: string) => Buffer.byteLength(body, "utf8") <= evidenceBudget;

  // Stage 1: trim individual excerpts down then drop trailing excerpts.
  let body = renderBody();
  if (!fitsBudget(body) && excerpts.length > 0) {
    excerpts = excerpts.map((e) => ({ path: e.path, excerpt: e.excerpt.slice(0, 1_400) }));
    body = renderBody();
  }
  if (!fitsBudget(body) && excerpts.length > 0) {
    excerpts = excerpts.map((e) => ({ path: e.path, excerpt: e.excerpt.slice(0, 600) }));
    body = renderBody();
  }
  while (!fitsBudget(body) && excerpts.length > 0) {
    excerpts.pop();
    body = renderBody();
  }

  // Stage 2: drop git diff summary if still above budget.
  if (!fitsBudget(body) && diffStatSummary) {
    diffStatSummary = undefined;
    body = renderBody();
  }

  // Stage 3: compact criteria, file lists, and trim goal while holding a minimum goal floor.
  if (!fitsBudget(body) && criteria.length > 4) {
    criteria = criteria.slice(0, 4);
    body = renderBody();
  }
  if (!fitsBudget(body) && criteria.length > 0) {
    criteria = [];
    body = renderBody();
  }
  for (const limit of [8, 4, 2]) {
    if (fitsBudget(body)) break;
    if (changedFiles.length > limit) {
      changedFiles = compactListWithRemainder(changedFiles, limit);
      body = renderBody();
    }
    if (!fitsBudget(body) && deletedFiles.length > limit) {
      deletedFiles = compactListWithRemainder(deletedFiles, limit);
      body = renderBody();
    }
  }
  if (!fitsBudget(body) && goal.length > 180) {
    goal = `${goal.slice(0, 177)}...`;
    body = renderBody();
  }

  // Stage 4: compact gaps and checks (keep failing checks first) and lower goal floor only if needed.
  for (const [gapCount, gapChars] of [
    [3, 140],
    [2, 90],
    [1, 80],
  ] as const) {
    if (fitsBudget(body)) break;
    residualGaps = residualGaps.slice(0, gapCount).map((g) => (g.length > gapChars ? `${g.slice(0, gapChars - 3)}...` : g));
    body = renderBody();
  }
  for (const [checkCount, detailChars] of [
    [6, 120],
    [3, 80],
    [2, 60],
    [1, 60],
  ] as const) {
    if (fitsBudget(body)) break;
    failedChecks = failedChecks.slice(0, checkCount);
    maxCheckDetailChars = detailChars;
    body = renderBody();
  }
  if (!fitsBudget(body) && goal.length > 120) {
    goal = `${goal.slice(0, 117)}...`;
    body = renderBody();
  }
  if (!fitsBudget(body) && deletedFiles.length > 0) {
    deletedFiles = [];
    body = renderBody();
  }
  if (!fitsBudget(body) && changedFiles.length > 1) {
    changedFiles = compactListWithRemainder(changedFiles, 1);
    body = renderBody();
  }

  if (!fitsBudget(body)) {
    const slicedBody = sliceUtf8ToBytes(body, evidenceBudget).trim();
    return slicedBody ? `${immutableHeader}\n\n${slicedBody}` : sliceUtf8ToBytes(immutableHeader, maxBytes);
  }
  return body ? `${immutableHeader}\n\n${body}` : immutableHeader;
}
