import fs from "node:fs";
import path from "node:path";
import {
  computeBootstrapCi95,
  computeCi95HalfWidth,
  estimatePassAtK,
  type ConfidenceInterval95,
} from "../shared/routing-benchmark.ts";
import {
  assertNotRepoOrBundlePath,
  assertSafeBundleDirForWrite,
  assertSafeNonSymlinkPath,
  atomicWriteFileSync,
  BlindJudgeCostMetaSchema,
  BundleManifestSchema,
  BundleScoresFileSchema,
  BundleTurnRecordSchema,
  compareCodeUnits,
  computeLaneMappingSha256,
  LaneMapFileSchema,
  PricingTableSchema,
  readBoundedNonSymlinkFile,
  RubricWeightsSchema,
  sha256Hex,
  type BlindJudgeCostMeta,
  type BlindScoreEntry,
  type BundleCallRecord,
  type BundleManifest,
  type BundleScoresFile,
  type BundleTurnRecord,
  type LaneMapFile,
  type PricingRateEntry,
  type PricingTable,
  type RubricWeights,
  type ScoreDimensions,
} from "./bundle.ts";
import { aggregateCacheUsage, type CacheUsageAggregate, type ProviderPricingStatus } from "./providers.ts";

export interface RegradeCliArgs {
  command: "regrade" | "help";
  bundleDir?: string;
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

export interface UnpricedCallItem {
  callId: string;
  lane: "raw" | "pacehelm";
  role: BundleCallRecord["role"];
  model: string | null;
  reason: Exclude<ProviderPricingStatus, "priced" | "pending">;
  missingRates: string[];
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

Options:
  --bundle <dir>               Path to a finalized pacehelm-compare-bundle-v1 directory
  --pricing <pricing.json>     Override per-model reference pricing table
  --tie-band <0..5>            Strict pair tie band (|delta| < tieBand => tie; default from scores/manifest)
  --weights <c,s,k>            Override rubric weights (finite non-negative, sum to 1; requires dimensions)
  --out <report.json>          Write JSON report atomically instead of stdout
  --attach-scores <file>       Attach blind scores.json (requires --lane-map)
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

function applyRegradeFlag(args: readonly string[], index: number, state: RegradeCliArgs): number {
  const flag = args[index];
  const flagMap: Record<string, () => void> = {
    "--bundle": () => {
      state.bundleDir = requireRegradeFlagValue(args, index + 1, "--bundle");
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
  if (!state.bundleDir) {
    throw new Error('Missing required --bundle <dir>. Run "pacehelm regrade --help" for usage.');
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

function indexLaneMap(laneMap: LaneMapFile): Map<string, { laneX: "raw" | "pacehelm"; laneY: "raw" | "pacehelm" }> {
  const index = new Map<string, { laneX: "raw" | "pacehelm"; laneY: "raw" | "pacehelm" }>();
  for (const entry of laneMap.entries) {
    const key = `${entry.pairId}\0${entry.pass}`;
    if (index.has(key)) {
      throw new Error(`Duplicate lane-map entry for pairId=${entry.pairId}, pass=${entry.pass}.`);
    }
    index.set(key, { laneX: entry.laneX, laneY: entry.laneY });
  }
  return index;
}

function validateScoresAgainstTurnsAndMap(
  scores: BundleScoresFile,
  laneMap: LaneMapFile,
  turns: readonly BundleTurnRecord[],
): Map<string, { laneX: "raw" | "pacehelm"; laneY: "raw" | "pacehelm" }> {
  const mapSha = computeLaneMappingSha256(laneMap.entries);
  if (mapSha !== scores.laneMappingSha256) {
    throw new Error("lane-map.json canonical SHA-256 does not match scores.laneMappingSha256.");
  }
  const mapIndex = indexLaneMap(laneMap);
  const turnKeys = new Set(
    turns
      .filter((t) => t.pairId !== undefined)
      .map((t) => `${t.pairId}\0${t.lane}\0${t.turnIndex}`),
  );
  const seenEntries = new Set<string>();
  const pairPassLanes = new Map<string, Set<"X" | "Y">>();

  for (const entry of scores.entries) {
    const mapKey = `${entry.pairId}\0${entry.pass}`;
    const mapping = mapIndex.get(mapKey);
    if (!mapping) {
      throw new Error(`Missing lane-map entry for pairId=${entry.pairId}, pass=${entry.pass}.`);
    }
    const realLane = entry.anonymousLane === "X" ? mapping.laneX : mapping.laneY;
    if (!turnKeys.has(`${entry.pairId}\0${realLane}\0${entry.turnIndex}`)) {
      throw new Error(
        `Score references unknown turn (pairId=${entry.pairId}, lane=${realLane}, turnIndex=${entry.turnIndex}).`,
      );
    }
    const entryKey = `${entry.pairId}\0${entry.turnIndex}\0${entry.pass}\0${entry.anonymousLane}`;
    if (seenEntries.has(entryKey)) {
      throw new Error(`Duplicate score entry for ${entryKey}.`);
    }
    seenEntries.add(entryKey);
    const groupKey = `${entry.pairId}\0${entry.turnIndex}\0${entry.pass}`;
    const laneSet = pairPassLanes.get(groupKey) ?? new Set<"X" | "Y">();
    laneSet.add(entry.anonymousLane);
    pairPassLanes.set(groupKey, laneSet);
  }
  for (const [groupKey, laneSet] of pairPassLanes.entries()) {
    if (!laneSet.has("X") || !laneSet.has("Y")) {
      throw new Error(`Incomplete paired anonymous lanes for ${groupKey.replaceAll("\0", ":")}.`);
    }
  }
  return mapIndex;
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

function addComponentCost(
  tokens: number,
  rate: number | undefined,
  label: string,
  missingRates: string[],
): number {
  if (tokens <= 0) return 0;
  if (rate === undefined) {
    missingRates.push(label);
    return 0;
  }
  return (tokens / 1_000_000) * rate;
}

function priceCacheWriteComponent(
  usage: NonNullable<BundleCallRecord["usage"]>,
  rates: PricingRateEntry,
  missingRates: string[],
): number {
  const breakdown = usage.cacheWriteBreakdown;
  if (!breakdown) {
    return addComponentCost(
      usage.cacheWriteInputTokens ?? 0,
      rates.cacheWriteInputPerMillionUsd,
      "cacheWriteInputPerMillionUsd",
      missingRates,
    );
  }
  const rate5m = rates.cacheWrite5mPerMillionUsd ?? rates.cacheWriteInputPerMillionUsd;
  return (
    addComponentCost(breakdown.ephemeral5mTokens ?? 0, rate5m, "cacheWrite5mPerMillionUsd", missingRates) +
    addComponentCost(breakdown.ephemeral1hTokens ?? 0, rates.cacheWrite1hPerMillionUsd, "cacheWrite1hPerMillionUsd", missingRates)
  );
}

function computeCompleteCallCost(
  usage: NonNullable<BundleCallRecord["usage"]>,
  rates: PricingRateEntry,
): { cost: number; missingRates: string[] } {
  const missingRates: string[] = [];
  const cost =
    addComponentCost(usage.uncachedInputTokens ?? 0, rates.uncachedInputPerMillionUsd, "uncachedInputPerMillionUsd", missingRates) +
    addComponentCost(usage.cachedInputTokens ?? 0, rates.cachedInputPerMillionUsd, "cachedInputPerMillionUsd", missingRates) +
    addComponentCost(usage.toolUsePromptTokens ?? 0, rates.toolUseInputPerMillionUsd, "toolUseInputPerMillionUsd", missingRates) +
    addComponentCost(usage.canonicalOutputTokens ?? 0, rates.outputPerMillionUsd, "outputPerMillionUsd", missingRates) +
    priceCacheWriteComponent(usage, rates, missingRates);
  return { cost, missingRates };
}

function hasInvalidCacheWriteBreakdown(usage: NonNullable<BundleCallRecord["usage"]>): boolean {
  const breakdown = usage.cacheWriteBreakdown;
  if (!breakdown) return false;
  const hasAnyField =
    breakdown.ephemeral5mTokens !== undefined || breakdown.ephemeral1hTokens !== undefined;
  if (!hasAnyField || usage.cacheWriteInputTokens === undefined) return true;
  const e5m = breakdown.ephemeral5mTokens ?? 0;
  const e1h = breakdown.ephemeral1hTokens ?? 0;
  const sum = e5m + e1h;
  return !Number.isSafeInteger(sum) || sum !== usage.cacheWriteInputTokens;
}

function priceSingleCall(
  call: BundleCallRecord,
  lane: "raw" | "pacehelm",
  pricingTable: PricingTable | null,
): { costUsd: number | null; unpriced?: UnpricedCallItem } {
  const usage = call.usage;
  if (
    call.usageStatus === "anomaly" ||
    usage?.usageSemantics === "unknown" ||
    usage?.usageAnomaly ||
    (usage && hasInvalidCacheWriteBreakdown(usage))
  ) {
    return {
      costUsd: null,
      unpriced: { callId: call.callId, lane, role: call.role, model: call.model, reason: "anomaly", missingRates: [] },
    };
  }
  if (!usage || call.usageStatus === "missing" || call.usageStatus === "partial") {
    return {
      costUsd: null,
      unpriced: {
        callId: call.callId,
        lane,
        role: call.role,
        model: call.model,
        reason: "incomplete_usage",
        missingRates: [],
      },
    };
  }
  const rates = call.model && pricingTable ? pricingTable[call.model] : undefined;
  if (!rates) {
    return {
      costUsd: null,
      unpriced: {
        callId: call.callId,
        lane,
        role: call.role,
        model: call.model,
        reason: "unpriced_model",
        missingRates: ["model_entry"],
      },
    };
  }
  const { cost, missingRates } = computeCompleteCallCost(usage, rates);
  if (missingRates.length > 0) {
    return {
      costUsd: null,
      unpriced: { callId: call.callId, lane, role: call.role, model: call.model, reason: "unpriced_model", missingRates },
    };
  }
  return { costUsd: cost };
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
  if (p1 && !p2) {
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
    const p3 = params.byPass.get(3);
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

function computeRepeatedTrialPassAtK(
  turns: readonly BundleTurnRecord[],
  pairOutcomeMap: ReadonlyMap<string, PairOutcomeKind>,
): number | null {
  const taskTrials = new Map<string, Array<{ trialId: string; win: boolean }>>();
  const seenPair = new Set<string>();
  for (const turn of turns) {
    if (!turn.pairId || !turn.taskId || !turn.trialId || seenPair.has(turn.pairId)) continue;
    const outcome = pairOutcomeMap.get(turn.pairId);
    if (!outcome) continue;
    seenPair.add(turn.pairId);
    const list = taskTrials.get(turn.taskId) ?? [];
    list.push({ trialId: turn.trialId, win: outcome === "win" });
    taskTrials.set(turn.taskId, list);
  }
  const eligible = [...taskTrials.values()].filter((items) => new Set(items.map((i) => i.trialId)).size >= 2);
  if (eligible.length === 0) return null;
  const values = eligible.map((items) => estimatePassAtK(items.length, items.filter((i) => i.win).length, 2));
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

function classifyPairOutcome(delta: number, tieBand: number): PairOutcomeKind {
  if (delta === 0 || Math.abs(delta) < tieBand) return "tie";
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
    const delta = pacehelmMean - rawMean;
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
    pairMeanDelta: pairCount > 0 ? deltas.reduce((s, d) => s + d, 0) / pairCount : 0,
    ci95HalfWidth: computeCi95HalfWidth(deltas),
    bootstrapCi95: computeBootstrapCi95(deltas),
    passAtK: computeRepeatedTrialPassAtK(params.turns, pairOutcomeMap),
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

  const quality =
    scores && laneMap
      ? evaluateScores({
          scores,
          laneMap,
          turns: loaded.turns,
          overrideWeights: options.weights,
          overrideTieBand: options.tieBand,
        })
      : null;

  return {
    schemaVersion: "pacehelm-regrade-report-v1",
    inferenceCostUsd: 0,
    costBasis: "reference_estimate",
    bundleDir: loaded.bundleDir,
    integrity: {
      mode: "consistency_check_only",
      note: "SHA-256 consistency verification only; no external cryptographic trust anchor.",
      turnsSha256: loaded.manifest.turnsSha256,
      scoresSha256,
      laneMappingSha256,
    },
    lanes: {
      raw: summarizeLaneCosts(loaded.turns, "raw", pricingTable),
      pacehelm: summarizeLaneCosts(loaded.turns, "pacehelm", pricingTable),
    },
    quality,
  };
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
  const protectedDirs = [parsed.bundleDir!, parsed.outBundleDir].filter(
    (dir): dir is string => typeof dir === "string" && dir.length > 0,
  );
  for (const dir of protectedDirs) {
    const absDir = path.resolve(dir);
    const realDir = tryRealpath(absDir);
    if (isPathInsideDir(absOut, absDir) || isPathInsideDir(realOut, realDir)) {
      throw new Error("Refusing to write --out report inside a bundle directory.");
    }
  }
  const protectedInputs = [parsed.pricingPath, parsed.attachScoresPath, parsed.laneMapPath].filter(
    (p): p is string => typeof p === "string" && p.length > 0,
  );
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
    const pricingTable = parsed.pricingPath
      ? PricingTableSchema.parse(readJsonFileStrict(parsed.pricingPath).parsed)
      : undefined;
    const report = regradeCompareBundle({
      bundleDir: targetBundleDir,
      pricingTable,
      tieBand: parsed.tieBand,
      weights: parsed.weights,
      laneMapPath: parsed.attachScoresPath ? undefined : parsed.laneMapPath,
    });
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
