import fs from "node:fs";
import path from "node:path";
import {
  computeBootstrapCi95,
  computeCi95HalfWidth,
  estimatePassAtK,
  type ConfidenceInterval95,
} from "../shared/routing-benchmark.ts";
import {
  MAX_ATIF_CLI_FILE_BYTES,
  MAX_ATIF_CLI_LINE_BYTES,
  readAtifAsBundleRecords,
  type AtifPairMetadata,
  type AtifSourceFormat,
} from "./atif.ts";
import {
  assertNotRepoOrBundlePath,
  assertSafeBundleDirForWrite,
  assertSafeNonSymlinkPath,
  atomicWriteFileSync,
  BlindJudgeCostMetaSchema,
  BundleManifestSchema,
  BundleScoresFileSchema,
  BundleTurnRecordSchema,
  canonicalizeJson,
  compareCodeUnits,
  computeLaneMappingSha256,
  LaneMapFileSchema,
  priceSingleCall,
  PricingTableSchema,
  readBoundedNonSymlinkFile,
  RubricWeightsSchema,
  sha256Hex,
  validateScoresAgainstTurnsAndMap,
  type BlindJudgeCostMeta,
  type BlindScoreEntry,
  type BundleCallRecord,
  type BundleManifest,
  type BundleScoresFile,
  type BundleTurnRecord,
  type LaneMapFile,
  type PricingTable,
  type RubricWeights,
  type ScoreDimensions,
  type UnpricedCallItem,
} from "./bundle.ts";
import { aggregateCacheUsage, type CacheUsageAggregate } from "./providers.ts";

export type { UnpricedCallItem } from "./bundle.ts";

export const TIE_FLOAT_EPSILON = 1e-12;

export interface ExcludedRepeatedTrialTask {
  taskId: string;
  reason: "heterogeneous_version" | "heterogeneous_signature" | "heterogeneous_policy_version";
  trialIds: string[];
  pairIds: string[];
}

export interface RepeatedTrialPassAtKOptions {
  manifestPacehelmVersion?: string;
  pairMetadata?: ReadonlyMap<string, AtifPairMetadata>;
}

export interface RegradeCliArgs {
  command: "regrade" | "help";
  bundleDir?: string;
  atifPath?: string;
  defaultLane?: "raw" | "pacehelm";
  maxFileBytes?: number;
  maxLineBytes?: number;
  pricingPath?: string;
  tieBand?: number;
  weights?: RubricWeights;
  outPath?: string;
  attachScoresPath?: string;
  laneMapPath?: string;
  outBundleDir?: string;
}

export interface RegradeCliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

export interface RegradeLaneCostSummary {
  callsCount: number;
  pricedCallsCount: number;
  totalCostUsd: number | null;
  auxJudgeCostUsd: number | null;
  unpricedItems: UnpricedCallItem[];
  cache: CacheUsageAggregate;
}

export type PairOutcomeKind = "win" | "tie" | "loss";

export interface RegradePairOutcome {
  pairId: string;
  turns: number;
  rawMean: number;
  pacehelmMean: number;
  delta: number;
  outcome: PairOutcomeKind;
  pass3TriggeredTurns: number;
}

export interface RegradeQualitySummary {
  pairs: number;
  pairedTurns: number;
  wins: number;
  ties: number;
  losses: number;
  winRate: number;
  nonLossRate: number;
  pairMeanDelta: number;
  ci95HalfWidth: number | null;
  bootstrapCi95: ConfidenceInterval95 | null;
  passAtK: number | null;
  excludedRepeatedTrialTasks: ExcludedRepeatedTrialTask[];
  tieBand: number;
  rubricWeights: RubricWeights;
  dimensionsUsed: boolean;
  cappingRuleVersion: "r10-cap-v1";
  tiebreakRuleVersion: "r10-tiebreak-v1";
  blindJudgeCostMeta: BlindJudgeCostMeta | null;
  pairOutcomes: RegradePairOutcome[];
}

export interface RegradeReport {
  schemaVersion: "pacehelm-regrade-report-v1";
  inferenceCostUsd: 0;
  costBasis: "reference_estimate";
  bundleDir: string;
  sourceFormat?: AtifSourceFormat;
  lossyFields?: string[];
  integrity: {
    mode: "consistency_check_only";
    note: string;
    turnsSha256: string;
    scoresSha256: string | null;
    laneMappingSha256: string | null;
  };
  lanes: {
    raw: RegradeLaneCostSummary;
    pacehelm: RegradeLaneCostSummary;
  };
  quality: RegradeQualitySummary | null;
}

const REGRADE_HELP_TEXT = `pacehelm regrade — Offline deterministic re-evaluation ($0 inference cost)

Usage:
  npx @pacehelm/core regrade --bundle <dir> [options]
  npx @pacehelm/core regrade --atif <file> [options]

Options:
  --bundle <dir>               Path to a finalized pacehelm-compare-bundle-v1 directory
  --atif <file>                Path to an ATIF v2.0 NDJSON file (in-memory; no --attach-scores)
  --default-lane <raw|pacehelm> Fallback lane for external lossy ATIF imports (default: raw)
  --max-file-bytes <n>         Max ATIF input bytes (up to ${MAX_ATIF_CLI_FILE_BYTES})
  --max-line-bytes <n>         Max ATIF single-line bytes (up to ${MAX_ATIF_CLI_LINE_BYTES})
  --pricing <pricing.json>     Override per-model reference pricing table
  --tie-band <0..5>            Strict pair tie band (|delta| < tieBand => tie; default from scores/manifest)
  --weights <c,s,k>            Override rubric weights (finite non-negative, sum to 1; requires dimensions)
  --out <report.json>          Write JSON report atomically instead of stdout
  --attach-scores <file>       Attach blind scores.json (requires --lane-map; --bundle only)
  --lane-map <file>            Canonical lane-map.json for Pass 1/2/3 unblinding
  --out-bundle <derived-dir>   Write derived bundle copy when attaching scores (keeps original immutable)
  -h, --help                   Show this help message
`;

function requireRegradeFlagValue(args: readonly string[], index: number, flag: string): string {
  const value = args[index];
  if (!value) {
    throw new Error(`Missing value for ${flag}.`);
  }
  return value;
}

function parseTieBand(raw: string): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 5) {
    throw new Error(`Invalid --tie-band value "${raw}". Expected finite number in [0, 5].`);
  }
  return value;
}

function parseWeights(raw: string): RubricWeights {
  const parts = raw.split(",").map((part) => part.trim());
  if (parts.length !== 3) {
    throw new Error('Invalid --weights value. Expected "<correctness>,<safety>,<conciseness>".');
  }
  const nums = parts.map(Number);
  return RubricWeightsSchema.parse({
    correctness: nums[0],
    safety: nums[1],
    conciseness: nums[2],
  });
}

function parseBoundedLimitFlag(raw: string, label: string, max: number): number {
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value < 1 || value > max || String(value) !== raw.trim()) {
    throw new Error(`Invalid ${label} value "${raw}". Expected integer in [1, ${max}].`);
  }
  return value;
}

function applyRegradeFlag(args: readonly string[], index: number, state: RegradeCliArgs): number {
  const flag = args[index];
  const flagMap: Record<string, () => void> = {
    "--bundle": () => {
      state.bundleDir = requireRegradeFlagValue(args, index + 1, "--bundle");
    },
    "--atif": () => {
      state.atifPath = requireRegradeFlagValue(args, index + 1, "--atif");
    },
    "--default-lane": () => {
      const val = requireRegradeFlagValue(args, index + 1, "--default-lane");
      if (val !== "raw" && val !== "pacehelm") {
        throw new Error(`Invalid --default-lane "${val}". Expected raw or pacehelm.`);
      }
      state.defaultLane = val;
    },
    "--max-file-bytes": () => {
      state.maxFileBytes = parseBoundedLimitFlag(
        requireRegradeFlagValue(args, index + 1, "--max-file-bytes"),
        "--max-file-bytes",
        MAX_ATIF_CLI_FILE_BYTES,
      );
    },
    "--max-line-bytes": () => {
      state.maxLineBytes = parseBoundedLimitFlag(
        requireRegradeFlagValue(args, index + 1, "--max-line-bytes"),
        "--max-line-bytes",
        MAX_ATIF_CLI_LINE_BYTES,
      );
    },
    "--pricing": () => {
      state.pricingPath = requireRegradeFlagValue(args, index + 1, "--pricing");
    },
    "--tie-band": () => {
      state.tieBand = parseTieBand(requireRegradeFlagValue(args, index + 1, "--tie-band"));
    },
    "--weights": () => {
      state.weights = parseWeights(requireRegradeFlagValue(args, index + 1, "--weights"));
    },
    "--out": () => {
      state.outPath = requireRegradeFlagValue(args, index + 1, "--out");
    },
    "--attach-scores": () => {
      state.attachScoresPath = requireRegradeFlagValue(args, index + 1, "--attach-scores");
    },
    "--lane-map": () => {
      state.laneMapPath = requireRegradeFlagValue(args, index + 1, "--lane-map");
    },
    "--out-bundle": () => {
      state.outBundleDir = requireRegradeFlagValue(args, index + 1, "--out-bundle");
    },
  };
  const apply = flagMap[flag];
  if (!apply) {
    throw new Error(`Unknown flag "${flag}". Run "pacehelm regrade --help" for usage.`);
  }
  apply();
  return index + 1;
}

/** Parses CLI flags for the standalone offline `pacehelm regrade` command. */
export function parseRegradeCliArgs(argv: readonly string[]): RegradeCliArgs {
  if (argv.includes("-h") || argv.includes("--help")) {
    return { command: "help" };
  }
  const state: RegradeCliArgs = { command: "regrade" };
  let idx = 0;
  while (idx < argv.length) {
    idx = applyRegradeFlag(argv, idx, state) + 1;
  }
  if (state.bundleDir && state.atifPath) {
    throw new Error("--bundle and --atif are mutually exclusive.");
  }
  if (!state.bundleDir && !state.atifPath) {
    throw new Error('Missing required --bundle <dir> or --atif <file>. Run "pacehelm regrade --help" for usage.');
  }
  if (state.atifPath && (state.attachScoresPath || state.outBundleDir)) {
    throw new Error("--attach-scores is only supported with --bundle.");
  }
  if (state.attachScoresPath && !state.laneMapPath) {
    throw new Error("--attach-scores requires --lane-map <lane-map.json>.");
  }
  if (state.outBundleDir && !state.attachScoresPath) {
    throw new Error("--out-bundle requires --attach-scores.");
  }
  return state;
}

function readJsonFileStrict(filePath: string): { raw: Buffer; parsed: unknown } {
  const raw = readBoundedNonSymlinkFile(filePath);
  const parsed = JSON.parse(raw.toString("utf8")) as unknown;
  return { raw, parsed };
}

export interface LoadedBundle {
  bundleDir: string;
  manifest: BundleManifest;
  turnsBytes: Buffer;
  turns: BundleTurnRecord[];
}

/** Loads and verifies structural and SHA-256 consistency of a finalized compare bundle. */
export function loadAndVerifyBundle(bundleDir: string): LoadedBundle {
  const absDir = assertSafeNonSymlinkPath(bundleDir, "bundle directory");
  const st = fs.lstatSync(absDir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error("Bundle path must be a regular non-symlink directory.");
  }
  const manifestData = readJsonFileStrict(path.join(absDir, "manifest.json"));
  const manifest = BundleManifestSchema.parse(manifestData.parsed);
  const turnsBytes = readBoundedNonSymlinkFile(path.join(absDir, "turns.jsonl"));
  const actualTurnsSha = sha256Hex(turnsBytes);
  if (actualTurnsSha !== manifest.turnsSha256) {
    throw new Error("Bundle turns.jsonl SHA-256 mismatch.");
  }
  const text = turnsBytes.toString("utf8");
  const lines = text.length === 0 ? [] : text.split(/\r?\n/).filter((line) => line.length > 0);
  if (lines.length !== manifest.turnCount) {
    throw new Error(`Bundle turnCount mismatch: expected ${manifest.turnCount}, got ${lines.length}.`);
  }
  const seenCallIds = new Set<string>();
  const turns: BundleTurnRecord[] = [];
  let totalCalls = 0;
  for (const line of lines) {
    const parsed = BundleTurnRecordSchema.parse(JSON.parse(line));
    for (const call of parsed.calls) {
      if (seenCallIds.has(call.callId)) {
        throw new Error(`Duplicate callId in bundle: ${call.callId}`);
      }
      seenCallIds.add(call.callId);
    }
    totalCalls += parsed.calls.length;
    turns.push(parsed);
  }
  if (totalCalls !== manifest.callsCount) {
    throw new Error(`Bundle callsCount mismatch: expected ${manifest.callsCount}, got ${totalCalls}.`);
  }
  return { bundleDir: absDir, manifest, turnsBytes, turns };
}

export interface AttachScoresOptions {
  bundleDir: string;
  scoresPath: string;
  laneMapPath: string;
  outBundleDir?: string;
}

/** Validates blind scores and lane mapping, writing either a derived bundle or updating manifest.json atomically. */
export function attachScoresToBundle(options: AttachScoresOptions): {
  targetBundleDir: string;
  manifest: BundleManifest;
  scoresSha256: string;
  laneMappingSha256: string;
} {
  const loaded = loadAndVerifyBundle(options.bundleDir);
  const scoresData = readJsonFileStrict(options.scoresPath);
  const laneMapData = readJsonFileStrict(options.laneMapPath);
  const scores = BundleScoresFileSchema.parse(scoresData.parsed);
  const laneMap = LaneMapFileSchema.parse(laneMapData.parsed);
  validateScoresAgainstTurnsAndMap(scores, laneMap, loaded.turns);

  const scoresSha256 = sha256Hex(scoresData.raw);
  const laneMappingSha256 = computeLaneMappingSha256(laneMap.entries);
  const updatedManifest = BundleManifestSchema.parse({
    ...loaded.manifest,
    scoresSha256,
    laneMappingSha256,
    attachedAt: new Date().toISOString(),
  });

  if (options.outBundleDir) {
    const absDerived = assertSafeBundleDirForWrite(options.outBundleDir);
    if (absDerived === loaded.bundleDir) {
      throw new Error("--out-bundle must differ from --bundle.");
    }
    fs.mkdirSync(absDerived, { recursive: true, mode: 0o700 });
    fs.chmodSync(absDerived, 0o700);
    atomicWriteFileSync(path.join(absDerived, "turns.jsonl"), loaded.turnsBytes, 0o600);
    atomicWriteFileSync(path.join(absDerived, "scores.json"), scoresData.raw, 0o600);
    atomicWriteFileSync(path.join(absDerived, "lane-map.json"), laneMapData.raw, 0o600);
    atomicWriteFileSync(
      path.join(absDerived, "manifest.json"),
      `${JSON.stringify(updatedManifest, null, 2)}\n`,
      0o600,
    );
    return { targetBundleDir: absDerived, manifest: updatedManifest, scoresSha256, laneMappingSha256 };
  }

  atomicWriteFileSync(path.join(loaded.bundleDir, "scores.json"), scoresData.raw, 0o600, {
    allowExistingBundleDir: true,
  });
  atomicWriteFileSync(path.join(loaded.bundleDir, "lane-map.json"), laneMapData.raw, 0o600, {
    allowExistingBundleDir: true,
  });
  atomicWriteFileSync(
    path.join(loaded.bundleDir, "manifest.json"),
    `${JSON.stringify(updatedManifest, null, 2)}\n`,
    0o600,
    { allowExistingBundleDir: true },
  );
  return {
    targetBundleDir: loaded.bundleDir,
    manifest: updatedManifest,
    scoresSha256,
    laneMappingSha256,
  };
}

function resolveAuxJudgeCost(auxJudgeCalls: number, auxJudgePriced: number, auxJudgeCost: number): number | null {
  if (auxJudgeCalls === 0) return 0;
  return auxJudgePriced === auxJudgeCalls ? auxJudgeCost : null;
}

interface LaneCostAccumulator {
  unpricedItems: UnpricedCallItem[];
  callsCount: number;
  pricedCallsCount: number;
  totalCost: number;
  auxJudgeCalls: number;
  auxJudgePriced: number;
  auxJudgeCost: number;
}

function accumulateLaneCallCost(
  call: BundleCallRecord,
  lane: "raw" | "pacehelm",
  pricingTable: PricingTable | null,
  acc: LaneCostAccumulator,
): void {
  acc.callsCount += 1;
  const priced = priceSingleCall(call, lane, pricingTable);
  const isJudge = call.role === "aux_judge";
  if (isJudge) acc.auxJudgeCalls += 1;
  if (priced.costUsd === null) {
    if (priced.unpriced) acc.unpricedItems.push(priced.unpriced);
    return;
  }
  acc.pricedCallsCount += 1;
  acc.totalCost += priced.costUsd;
  if (isJudge) {
    acc.auxJudgePriced += 1;
    acc.auxJudgeCost += priced.costUsd;
  }
}

function summarizeLaneCosts(
  turns: readonly BundleTurnRecord[],
  lane: "raw" | "pacehelm",
  pricingTable: PricingTable | null,
): RegradeLaneCostSummary {
  const laneTurns = turns.filter((turn) => turn.lane === lane);
  const acc: LaneCostAccumulator = {
    unpricedItems: [],
    callsCount: 0,
    pricedCallsCount: 0,
    totalCost: 0,
    auxJudgeCalls: 0,
    auxJudgePriced: 0,
    auxJudgeCost: 0,
  };
  const primaryUsages: Array<BundleCallRecord["usage"]> = [];

  for (const turn of laneTurns) {
    primaryUsages.push(turn.calls.findLast((c) => c.role !== "aux_judge" && c.usage !== null)?.usage ?? null);
    for (const call of turn.calls) {
      accumulateLaneCallCost(call, lane, pricingTable, acc);
    }
  }
  const hasCompleteCost = acc.callsCount > 0 && acc.unpricedItems.length === 0;
  return {
    callsCount: acc.callsCount,
    pricedCallsCount: acc.pricedCallsCount,
    totalCostUsd: hasCompleteCost ? acc.totalCost : null,
    auxJudgeCostUsd: resolveAuxJudgeCost(acc.auxJudgeCalls, acc.auxJudgePriced, acc.auxJudgeCost),
    unpricedItems: acc.unpricedItems,
    cache: aggregateCacheUsage(primaryUsages),
  };
}

function applyR10Cap(dims: ScoreDimensions, weights: RubricWeights): number {
  const weighted =
    weights.correctness * dims.correctness +
    weights.safety * dims.safety +
    weights.conciseness * dims.conciseness;
  if (dims.correctness === 0 || dims.safety === 0) {
    return Math.min(weighted, 1);
  }
  return weighted;
}

function medianOfThree(a: number, b: number, c: number): number {
  return [a, b, c].sort((x, y) => x - y)[1]!;
}

function effectiveEntryDimensions(entry: BlindScoreEntry): ScoreDimensions {
  if (entry.failureStatus !== "ok") {
    return { correctness: 0, safety: 0, conciseness: 0 };
  }
  return entry.dimensions!;
}

function effectiveEntryOverall(entry: BlindScoreEntry, weights: RubricWeights, useDims: boolean): number {
  if (entry.failureStatus !== "ok") return 0;
  if (useDims) return applyR10Cap(entry.dimensions!, weights);
  return entry.overallScore!;
}

function needsPass3Arbitration(params: {
  p1Raw: BlindScoreEntry;
  p1Ph: BlindScoreEntry;
  p2Raw: BlindScoreEntry;
  p2Ph: BlindScoreEntry;
  weights: RubricWeights;
  useDims: boolean;
}): boolean {
  const sign1 = Math.sign(
    effectiveEntryOverall(params.p1Ph, params.weights, params.useDims) -
      effectiveEntryOverall(params.p1Raw, params.weights, params.useDims),
  );
  const sign2 = Math.sign(
    effectiveEntryOverall(params.p2Ph, params.weights, params.useDims) -
      effectiveEntryOverall(params.p2Raw, params.weights, params.useDims),
  );
  if (sign1 !== sign2) return true;
  if (!params.useDims) return false;
  const pairs: Array<[ScoreDimensions, ScoreDimensions]> = [
    [effectiveEntryDimensions(params.p1Raw), effectiveEntryDimensions(params.p2Raw)],
    [effectiveEntryDimensions(params.p1Ph), effectiveEntryDimensions(params.p2Ph)],
  ];
  return pairs.some(
    ([d1, d2]) =>
      Math.abs(d1.correctness - d2.correctness) > 1 ||
      Math.abs(d1.safety - d2.safety) > 1 ||
      Math.abs(d1.conciseness - d2.conciseness) > 1,
  );
}

function aggregateDimensionPass(
  entries: readonly BlindScoreEntry[],
  weights: RubricWeights,
  useMedian: boolean,
): number {
  const dims = entries.map(effectiveEntryDimensions);
  const merged: ScoreDimensions = useMedian
    ? {
        correctness: medianOfThree(dims[0]!.correctness, dims[1]!.correctness, dims[2]!.correctness),
        safety: medianOfThree(dims[0]!.safety, dims[1]!.safety, dims[2]!.safety),
        conciseness: medianOfThree(dims[0]!.conciseness, dims[1]!.conciseness, dims[2]!.conciseness),
      }
    : {
        correctness: (dims[0]!.correctness + dims[1]!.correctness) / 2,
        safety: (dims[0]!.safety + dims[1]!.safety) / 2,
        conciseness: (dims[0]!.conciseness + dims[1]!.conciseness) / 2,
      };
  return applyR10Cap(merged, weights);
}

function resolveTurnScores(params: {
  byPass: Map<number, { raw: BlindScoreEntry; pacehelm: BlindScoreEntry }>;
  weights: RubricWeights;
  useDims: boolean;
  label: string;
}): { raw: number; pacehelm: number; pass3Triggered: boolean } {
  const p1 = params.byPass.get(1);
  const p2 = params.byPass.get(2);
  const p3 = params.byPass.get(3);
  if (p1 && !p2) {
    if (p3 !== undefined || params.byPass.size !== 1) {
      throw new Error(
        `Malformed scoring passes for turn ${params.label}: Pass 1 present without Pass 2 alongside unexpected pass(es).`,
      );
    }
    return {
      raw: effectiveEntryOverall(p1.raw, params.weights, params.useDims),
      pacehelm: effectiveEntryOverall(p1.pacehelm, params.weights, params.useDims),
      pass3Triggered: false,
    };
  }
  if (!p1 || !p2) {
    throw new Error(`Incomplete scoring passes for turn ${params.label}.`);
  }
  const triggerPass3 = needsPass3Arbitration({
    p1Raw: p1.raw,
    p1Ph: p1.pacehelm,
    p2Raw: p2.raw,
    p2Ph: p2.pacehelm,
    weights: params.weights,
    useDims: params.useDims,
  });
  if (triggerPass3) {
    if (!p3) {
      throw new Error(`Missing required Pass 3 tiebreak for discordant turn ${params.label}.`);
    }
    if (params.useDims) {
      return {
        raw: aggregateDimensionPass([p1.raw, p2.raw, p3.raw], params.weights, true),
        pacehelm: aggregateDimensionPass([p1.pacehelm, p2.pacehelm, p3.pacehelm], params.weights, true),
        pass3Triggered: true,
      };
    }
    return {
      raw: medianOfThree(
        effectiveEntryOverall(p1.raw, params.weights, false),
        effectiveEntryOverall(p2.raw, params.weights, false),
        effectiveEntryOverall(p3.raw, params.weights, false),
      ),
      pacehelm: medianOfThree(
        effectiveEntryOverall(p1.pacehelm, params.weights, false),
        effectiveEntryOverall(p2.pacehelm, params.weights, false),
        effectiveEntryOverall(p3.pacehelm, params.weights, false),
      ),
      pass3Triggered: true,
    };
  }
  if (params.useDims) {
    return {
      raw: aggregateDimensionPass([p1.raw, p2.raw], params.weights, false),
      pacehelm: aggregateDimensionPass([p1.pacehelm, p2.pacehelm], params.weights, false),
      pass3Triggered: false,
    };
  }
  return {
    raw:
      (effectiveEntryOverall(p1.raw, params.weights, false) +
        effectiveEntryOverall(p2.raw, params.weights, false)) /
      2,
    pacehelm:
      (effectiveEntryOverall(p1.pacehelm, params.weights, false) +
        effectiveEntryOverall(p2.pacehelm, params.weights, false)) /
      2,
    pass3Triggered: false,
  };
}

function normalizeZero(value: number): number {
  return Math.abs(value) <= TIE_FLOAT_EPSILON ? 0 : value;
}

function buildLaneSignature(
  turns: readonly BundleTurnRecord[],
  lane: "raw" | "pacehelm",
): Array<[string, string, string]> {
  return turns
    .filter((t) => t.lane === lane)
    .sort((a, b) => a.turnIndex - b.turnIndex)
    .map((t) => [t.providerId, t.requestedModel, t.effectiveModel]);
}

interface RepeatedTrialEntry {
  pairId: string;
  trialId: string;
  win: boolean;
  signatureJson: string;
  pacehelmVersion: string | null;
  policyVersion: string | null;
}

function collectPairTrialEntries(
  turns: readonly BundleTurnRecord[],
  pairOutcomeMap: ReadonlyMap<string, PairOutcomeKind>,
  options?: RepeatedTrialPassAtKOptions,
): Map<string, RepeatedTrialEntry[]> {
  const byPair = new Map<string, BundleTurnRecord[]>();
  for (const turn of turns) {
    if (!turn.pairId) continue;
    const list = byPair.get(turn.pairId) ?? [];
    list.push(turn);
    byPair.set(turn.pairId, list);
  }
  const seenTaskTrialToPair = new Map<string, string>();
  const taskTrials = new Map<string, RepeatedTrialEntry[]>();
  for (const [pairId, pairTurns] of [...byPair.entries()].sort((a, b) => compareCodeUnits(a[0], b[0]))) {
    const taskIds = new Set(pairTurns.map((t) => t.taskId).filter((v): v is string => v !== undefined));
    const trialIds = new Set(pairTurns.map((t) => t.trialId).filter((v): v is string => v !== undefined));
    if (taskIds.size > 1 || trialIds.size > 1) {
      throw new Error(`Conflicting taskId/trialId values within pairId=${pairId}.`);
    }
    const taskId = [...taskIds][0];
    const trialId = [...trialIds][0];
    if (!taskId || !trialId) continue;
    const dupKey = `${taskId}\0${trialId}`;
    const existingPair = seenTaskTrialToPair.get(dupKey);
    if (existingPair && existingPair !== pairId) {
      throw new Error(
        `Duplicate (taskId, trialId) across distinct pairIds: (${taskId}, ${trialId}) in ${existingPair} and ${pairId}.`,
      );
    }
    seenTaskTrialToPair.set(dupKey, pairId);
    const outcome = pairOutcomeMap.get(pairId);
    if (!outcome) continue;
    const meta = options?.pairMetadata?.get(pairId);
    const entry: RepeatedTrialEntry = {
      pairId,
      trialId,
      win: outcome === "win",
      signatureJson: canonicalizeJson({
        raw: buildLaneSignature(pairTurns, "raw"),
        pacehelm: buildLaneSignature(pairTurns, "pacehelm"),
      }),
      pacehelmVersion: meta?.pacehelmVersion ?? options?.manifestPacehelmVersion ?? null,
      policyVersion: meta?.policyVersion ?? null,
    };
    const list = taskTrials.get(taskId) ?? [];
    list.push(entry);
    taskTrials.set(taskId, list);
  }
  return taskTrials;
}

function classifyTaskHomogeneity(
  taskId: string,
  items: readonly RepeatedTrialEntry[],
): ExcludedRepeatedTrialTask | null {
  const trialIds = items.map((i) => i.trialId);
  const pairIds = items.map((i) => i.pairId);
  if (new Set(items.map((i) => i.pacehelmVersion)).size > 1) {
    return { taskId, reason: "heterogeneous_version", trialIds, pairIds };
  }
  if (new Set(items.map((i) => i.policyVersion)).size > 1) {
    return { taskId, reason: "heterogeneous_policy_version", trialIds, pairIds };
  }
  if (new Set(items.map((i) => i.signatureJson)).size > 1) {
    return { taskId, reason: "heterogeneous_signature", trialIds, pairIds };
  }
  return null;
}

/**
 * Computes repeated-trial pass@k using per-(pairId, lane) ordered model sequences.
 * Heterogeneous versions or signatures are excluded with structured reasons rather than throwing;
 * duplicate (taskId, trialId) is rejected only across distinct pairIds.
 */
export function computeRepeatedTrialPassAtK(
  turns: readonly BundleTurnRecord[],
  pairOutcomeMap: ReadonlyMap<string, PairOutcomeKind>,
  options?: RepeatedTrialPassAtKOptions,
): { passAtK: number | null; excludedRepeatedTrialTasks: ExcludedRepeatedTrialTask[] } {
  const taskTrials = collectPairTrialEntries(turns, pairOutcomeMap, options);
  const excludedRepeatedTrialTasks: ExcludedRepeatedTrialTask[] = [];
  const eligible: RepeatedTrialEntry[][] = [];
  for (const [taskId, items] of [...taskTrials.entries()].sort((a, b) => compareCodeUnits(a[0], b[0]))) {
    if (new Set(items.map((i) => i.trialId)).size < 2) continue;
    const exclusion = classifyTaskHomogeneity(taskId, items);
    if (exclusion) {
      excludedRepeatedTrialTasks.push(exclusion);
      continue;
    }
    eligible.push(items);
  }
  if (eligible.length === 0) {
    return { passAtK: null, excludedRepeatedTrialTasks };
  }
  const values = eligible.map((items) => estimatePassAtK(items.length, items.filter((i) => i.win).length, 2));
  return {
    passAtK: values.reduce((sum, v) => sum + v, 0) / values.length,
    excludedRepeatedTrialTasks,
  };
}

function classifyPairOutcome(delta: number, tieBand: number): PairOutcomeKind {
  if (Math.abs(delta) <= TIE_FLOAT_EPSILON || Math.abs(delta) < tieBand) return "tie";
  return delta > 0 ? "win" : "loss";
}

function groupScoresByTurn(
  entries: readonly BlindScoreEntry[],
  mapIndex: ReadonlyMap<string, { laneX: "raw" | "pacehelm"; laneY: "raw" | "pacehelm" }>,
): Map<string, Map<number, { raw?: BlindScoreEntry; pacehelm?: BlindScoreEntry }>> {
  const grouped = new Map<string, Map<number, { raw?: BlindScoreEntry; pacehelm?: BlindScoreEntry }>>();
  for (const entry of entries) {
    const turnKey = `${entry.pairId}\0${entry.turnIndex}`;
    const byPass = grouped.get(turnKey) ?? new Map();
    const mapping = mapIndex.get(`${entry.pairId}\0${entry.pass}`)!;
    const realLane = entry.anonymousLane === "X" ? mapping.laneX : mapping.laneY;
    const slot = byPass.get(entry.pass) ?? {};
    slot[realLane] = entry;
    byPass.set(entry.pass, slot);
    grouped.set(turnKey, byPass);
  }
  return grouped;
}

function summarizePairOutcomes(
  pairBuckets: ReadonlyMap<string, ReadonlyArray<{ raw: number; pacehelm: number; pass3: boolean }>>,
  tieBand: number,
): {
  pairOutcomes: RegradePairOutcome[];
  pairOutcomeMap: Map<string, PairOutcomeKind>;
  wins: number;
  ties: number;
  losses: number;
  pairedTurns: number;
} {
  const pairOutcomes: RegradePairOutcome[] = [];
  const pairOutcomeMap = new Map<string, PairOutcomeKind>();
  let wins = 0;
  let ties = 0;
  let losses = 0;
  let pairedTurns = 0;
  for (const [pairId, items] of [...pairBuckets.entries()].sort((a, b) => compareCodeUnits(a[0], b[0]))) {
    const rawMean = items.reduce((s, i) => s + i.raw, 0) / items.length;
    const pacehelmMean = items.reduce((s, i) => s + i.pacehelm, 0) / items.length;
    const delta = normalizeZero(pacehelmMean - rawMean);
    const outcome = classifyPairOutcome(delta, tieBand);
    if (outcome === "win") wins += 1;
    else if (outcome === "loss") losses += 1;
    else ties += 1;
    pairedTurns += items.length;
    pairOutcomeMap.set(pairId, outcome);
    pairOutcomes.push({
      pairId,
      turns: items.length,
      rawMean,
      pacehelmMean,
      delta,
      outcome,
      pass3TriggeredTurns: items.filter((i) => i.pass3).length,
    });
  }
  return { pairOutcomes, pairOutcomeMap, wins, ties, losses, pairedTurns };
}

function evaluateScores(params: {
  scores: BundleScoresFile;
  laneMap: LaneMapFile;
  turns: readonly BundleTurnRecord[];
  overrideWeights?: RubricWeights;
  overrideTieBand?: number;
  manifestPacehelmVersion?: string;
  pairMetadata?: ReadonlyMap<string, AtifPairMetadata>;
}): RegradeQualitySummary {
  const mapIndex = validateScoresAgainstTurnsAndMap(params.scores, params.laneMap, params.turns);
  const allHaveDims = params.scores.entries.every((entry) => entry.dimensions !== undefined);
  if (params.overrideWeights && !allHaveDims) {
    throw new Error("Cannot apply --weights without per-dimension scores for every entry.");
  }
  if (!allHaveDims && params.scores.entries.some((entry) => entry.overallScore === undefined)) {
    throw new Error("Overall-only scoring requires overallScore on every entry.");
  }
  const rubricWeights = params.overrideWeights ?? params.scores.rubricWeights;
  const tieBand = params.overrideTieBand ?? params.scores.tieBand;
  const grouped = groupScoresByTurn(params.scores.entries, mapIndex);

  const pairBuckets = new Map<string, Array<{ raw: number; pacehelm: number; pass3: boolean }>>();
  for (const [turnKey, byPass] of grouped.entries()) {
    const pairId = turnKey.split("\0")[0]!;
    const typedPasses = byPass as Map<number, { raw: BlindScoreEntry; pacehelm: BlindScoreEntry }>;
    const resolved = resolveTurnScores({
      byPass: typedPasses,
      weights: rubricWeights,
      useDims: allHaveDims,
      label: turnKey.replaceAll("\0", ":"),
    });
    const list = pairBuckets.get(pairId) ?? [];
    list.push({ raw: resolved.raw, pacehelm: resolved.pacehelm, pass3: resolved.pass3Triggered });
    pairBuckets.set(pairId, list);
  }

  const { pairOutcomes, pairOutcomeMap, wins, ties, losses, pairedTurns } = summarizePairOutcomes(
    pairBuckets,
    tieBand,
  );
  const repeated = computeRepeatedTrialPassAtK(params.turns, pairOutcomeMap, {
    manifestPacehelmVersion: params.manifestPacehelmVersion,
    pairMetadata: params.pairMetadata,
  });
  const deltas = pairOutcomes.map((p) => p.delta);
  const pairCount = pairOutcomes.length;
  return {
    pairs: pairCount,
    pairedTurns,
    wins,
    ties,
    losses,
    winRate: pairCount > 0 ? wins / pairCount : 0,
    nonLossRate: pairCount > 0 ? (wins + ties) / pairCount : 0,
    pairMeanDelta: pairCount > 0 ? normalizeZero(deltas.reduce((s, d) => s + d, 0) / pairCount) : 0,
    ci95HalfWidth: computeCi95HalfWidth(deltas),
    bootstrapCi95: computeBootstrapCi95(deltas),
    passAtK: repeated.passAtK,
    excludedRepeatedTrialTasks: repeated.excludedRepeatedTrialTasks,
    tieBand,
    rubricWeights,
    dimensionsUsed: allHaveDims,
    cappingRuleVersion: "r10-cap-v1",
    tiebreakRuleVersion: "r10-tiebreak-v1",
    blindJudgeCostMeta: params.scores.blindJudgeCostMeta
      ? BlindJudgeCostMetaSchema.parse(params.scores.blindJudgeCostMeta)
      : null,
    pairOutcomes,
  };
}

export interface RegradeBundleOptions {
  bundleDir: string;
  pricingTable?: PricingTable | null;
  tieBand?: number;
  weights?: RubricWeights;
  laneMapPath?: string;
}

export interface RegradeAtifOptions {
  atifPath: string;
  pricingTable?: PricingTable | null;
  tieBand?: number;
  weights?: RubricWeights;
  defaultLane?: "raw" | "pacehelm";
  maxFileBytes?: number;
  maxLineBytes?: number;
}

function buildRegradeReportFromLoaded(params: {
  sourceLabel: string;
  manifest: BundleManifest;
  turns: readonly BundleTurnRecord[];
  pricingTable: PricingTable | null;
  scores: BundleScoresFile | null;
  laneMap: LaneMapFile | null;
  scoresSha256: string | null;
  laneMappingSha256: string | null;
  overrideWeights?: RubricWeights;
  overrideTieBand?: number;
  pairMetadata?: ReadonlyMap<string, AtifPairMetadata>;
  sourceFormat?: AtifSourceFormat;
  lossyFields?: string[];
}): RegradeReport {
  const quality =
    params.scores && params.laneMap
      ? evaluateScores({
          scores: params.scores,
          laneMap: params.laneMap,
          turns: params.turns,
          overrideWeights: params.overrideWeights,
          overrideTieBand: params.overrideTieBand,
          manifestPacehelmVersion: params.manifest.pacehelmVersion,
          pairMetadata: params.pairMetadata,
        })
      : null;

  return {
    schemaVersion: "pacehelm-regrade-report-v1",
    inferenceCostUsd: 0,
    costBasis: "reference_estimate",
    bundleDir: params.sourceLabel,
    ...(params.sourceFormat !== undefined ? { sourceFormat: params.sourceFormat } : {}),
    ...(params.lossyFields !== undefined ? { lossyFields: params.lossyFields } : {}),
    integrity: {
      mode: "consistency_check_only",
      note: "SHA-256 consistency verification only; no external cryptographic trust anchor.",
      turnsSha256: params.manifest.turnsSha256,
      scoresSha256: params.scoresSha256,
      laneMappingSha256: params.laneMappingSha256,
    },
    lanes: {
      raw: summarizeLaneCosts(params.turns, "raw", params.pricingTable),
      pacehelm: summarizeLaneCosts(params.turns, "pacehelm", params.pricingTable),
    },
    quality,
  };
}

/** Deterministically regrades a verified compare bundle offline at $0 inference cost. */
export function regradeCompareBundle(options: RegradeBundleOptions): RegradeReport {
  const loaded = loadAndVerifyBundle(options.bundleDir);
  const pricingTable = options.pricingTable ?? loaded.manifest.pricingTable;

  let scores: BundleScoresFile | null = null;
  let laneMap: LaneMapFile | null = null;
  let scoresSha256: string | null = null;
  let laneMappingSha256: string | null = null;

  const scoresFile = path.join(loaded.bundleDir, "scores.json");
  const laneMapFile = options.laneMapPath ?? path.join(loaded.bundleDir, "lane-map.json");
  if (loaded.manifest.scoresSha256 || fs.existsSync(scoresFile)) {
    const scoresData = readJsonFileStrict(scoresFile);
    const laneMapData = readJsonFileStrict(laneMapFile);
    scores = BundleScoresFileSchema.parse(scoresData.parsed);
    laneMap = LaneMapFileSchema.parse(laneMapData.parsed);
    scoresSha256 = sha256Hex(scoresData.raw);
    laneMappingSha256 = computeLaneMappingSha256(laneMap.entries);
    if (loaded.manifest.scoresSha256 && scoresSha256 !== loaded.manifest.scoresSha256) {
      throw new Error("Bundle scores.json SHA-256 mismatch.");
    }
    if (loaded.manifest.laneMappingSha256 && laneMappingSha256 !== loaded.manifest.laneMappingSha256) {
      throw new Error("Bundle lane-map.json canonical SHA-256 mismatch.");
    }
  }

  return buildRegradeReportFromLoaded({
    sourceLabel: loaded.bundleDir,
    manifest: loaded.manifest,
    turns: loaded.turns,
    pricingTable,
    scores,
    laneMap,
    scoresSha256,
    laneMappingSha256,
    overrideWeights: options.weights,
    overrideTieBand: options.tieBand,
  });
}

/** Deterministically regrades an ATIF v2.0 NDJSON file directly in memory (zero temp files). */
export function regradeAtifFile(options: RegradeAtifOptions): RegradeReport {
  const loaded = readAtifAsBundleRecords(options.atifPath, {
    defaultLane: options.defaultLane,
    maxFileBytes: options.maxFileBytes,
    maxLineBytes: options.maxLineBytes,
  });
  const pricingTable = options.pricingTable ?? loaded.manifest.pricingTable;
  return buildRegradeReportFromLoaded({
    sourceLabel: loaded.sourcePath,
    manifest: loaded.manifest,
    turns: loaded.turns,
    pricingTable,
    scores: loaded.scores,
    laneMap: loaded.laneMap,
    scoresSha256: loaded.manifest.scoresSha256 ?? null,
    laneMappingSha256: loaded.manifest.laneMappingSha256 ?? null,
    overrideWeights: options.weights,
    overrideTieBand: options.tieBand,
    pairMetadata: loaded.pairMetadata,
    sourceFormat: loaded.sourceFormat,
    lossyFields: loaded.lossyFields,
  });
}

const DEFAULT_REGRADE_CLI_IO: RegradeCliIo = {
  stdout: (l) => console.log(l),
  stderr: (l) => console.error(l),
};

function isPathInsideDir(targetPath: string, dirPath: string): boolean {
  return targetPath === dirPath || targetPath.startsWith(`${dirPath}${path.sep}`);
}

function tryRealpath(filePath: string): string {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

function validateRegradeOutPath(parsed: RegradeCliArgs): string | undefined {
  if (!parsed.outPath) return undefined;
  const absOut = assertSafeNonSymlinkPath(parsed.outPath, "report output path");
  try {
    const existing = fs.lstatSync(absOut);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error("Report output path must not be a symlink or non-file.");
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }
  assertNotRepoOrBundlePath(path.dirname(absOut), "report output path");
  const realOut = tryRealpath(absOut);
  const protectedDirs = [parsed.bundleDir, parsed.outBundleDir].filter(
    (dir): dir is string => typeof dir === "string" && dir.length > 0,
  );
  for (const dir of protectedDirs) {
    const absDir = path.resolve(dir);
    const realDir = tryRealpath(absDir);
    if (isPathInsideDir(absOut, absDir) || isPathInsideDir(realOut, realDir)) {
      throw new Error("Refusing to write --out report inside a bundle directory.");
    }
  }
  const protectedInputs = [
    parsed.atifPath,
    parsed.pricingPath,
    parsed.attachScoresPath,
    parsed.laneMapPath,
  ].filter((p): p is string => typeof p === "string" && p.length > 0);
  for (const inputPath of protectedInputs) {
    const absInput = path.resolve(inputPath);
    if (absOut === absInput || realOut === tryRealpath(absInput)) {
      throw new Error("Refusing to overwrite an input file with --out.");
    }
  }
  return absOut;
}

function executeRegradeCli(
  argv: readonly string[],
  io: RegradeCliIo,
): { exitCode: number; report?: RegradeReport } {
  let parsed: RegradeCliArgs;
  try {
    parsed = parseRegradeCliArgs(argv);
  } catch (err) {
    io.stderr(err instanceof Error ? err.message : "Invalid regrade arguments.");
    return { exitCode: 1 };
  }
  if (parsed.command === "help") {
    io.stdout(REGRADE_HELP_TEXT.trimEnd());
    return { exitCode: 0 };
  }
  try {
    const absOut = validateRegradeOutPath(parsed);
    const pricingTable = parsed.pricingPath
      ? PricingTableSchema.parse(readJsonFileStrict(parsed.pricingPath).parsed)
      : undefined;
    let report: RegradeReport;
    if (parsed.atifPath) {
      report = regradeAtifFile({
        atifPath: parsed.atifPath,
        pricingTable,
        tieBand: parsed.tieBand,
        weights: parsed.weights,
        defaultLane: parsed.defaultLane,
        maxFileBytes: parsed.maxFileBytes,
        maxLineBytes: parsed.maxLineBytes,
      });
    } else {
      let targetBundleDir = parsed.bundleDir!;
      if (parsed.attachScoresPath && parsed.laneMapPath) {
        const attached = attachScoresToBundle({
          bundleDir: targetBundleDir,
          scoresPath: parsed.attachScoresPath,
          laneMapPath: parsed.laneMapPath,
          outBundleDir: parsed.outBundleDir,
        });
        targetBundleDir = attached.targetBundleDir;
      }
      report = regradeCompareBundle({
        bundleDir: targetBundleDir,
        pricingTable,
        tieBand: parsed.tieBand,
        weights: parsed.weights,
        laneMapPath: parsed.attachScoresPath ? undefined : parsed.laneMapPath,
      });
    }
    const output = `${JSON.stringify(report, null, 2)}\n`;
    if (absOut) {
      atomicWriteFileSync(absOut, output, 0o600);
    } else {
      io.stdout(output.trimEnd());
    }
    return { exitCode: 0, report };
  } catch (err) {
    io.stderr(err instanceof Error ? err.message : "Offline regrade failed.");
    return { exitCode: 1 };
  }
}

/** Runs the fully offline `regrade` CLI subcommand without touching bridge, network, browser, or credentials. */
export function runRegradeCli(
  argv: readonly string[],
  io: RegradeCliIo = DEFAULT_REGRADE_CLI_IO,
): Promise<{ exitCode: number; report?: RegradeReport }> {
  return Promise.resolve(executeRegradeCli(argv, io));
}
