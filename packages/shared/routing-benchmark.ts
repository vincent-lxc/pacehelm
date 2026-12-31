/** Offline, fully observed outcomes. Model indices follow one fixed pool order. */
export interface RoutingTrial {
  dataset: string;
  taskId?: string;
  difficulty?: string;
  correct: readonly boolean[];
  costs?: readonly number[];
  inputTokens?: readonly number[];
  cachedInputTokens?: readonly number[];
  cacheWriteInputTokens?: readonly number[];
  outputTokens?: readonly number[];
  selected: number;
}

export interface BootstrapOptions {
  resamples?: number;
  seed?: number;
}

export interface RoutingBenchmarkOptions {
  /** Weight applied to normalized cost in cost-weighted utility (`avgAcc - costWeight * normCost`). Default `0.25`. */
  costWeight?: number;
  /** Optional list of `k` values for unbiased `pass@k` when repeated independent trials per `taskId` exist. */
  passAtKValues?: readonly number[];
  /** Optional deterministic bootstrap configuration for clustered 95% confidence intervals. */
  bootstrap?: BootstrapOptions;
}

export interface ConfidenceInterval95 {
  low: number;
  high: number;
}

export interface PassAtKCoverage {
  eligibleTasks: number;
  totalTasks: number;
  coverageRate: number;
}

export interface RoutingStratumSummary {
  count: number;
  taskCount: number;
  avgAcc: number;
  taskWeightedAvgAcc: number;
  accuracyCi95HalfWidth: number | null;
  singleAcc: number[];
  bestIndex: number;
  randomAcc: number;
  oracleAcc: number;
  avgCost: number | null;
  singleCost: number[] | null;
  avgInputTokens: number | null;
  avgCachedInputTokens: number | null;
  avgUncachedInputTokens: number | null;
  cacheHitRate: number | null;
  singleCacheHitRate: Array<number | null> | null;
}

export interface ParetoPoint {
  kind: "router" | "model";
  modelIndex?: number;
  avgAcc: number;
  avgCost: number;
}

const DEFAULT_COST_WEIGHT = 0.25;
const DEFAULT_BOOTSTRAP_RESAMPLES = 2_000;
const DEFAULT_BOOTSTRAP_SEED = 20261231;
const MIN_BOOTSTRAP_RESAMPLES = 100;
const MAX_BOOTSTRAP_RESAMPLES = 50_000;
const MAX_PASS_AT_K = 1_000_000;
const DEFAULT_PASS_AT_K_VALUES = [1, 2, 3, 5] as const;
const NORMAL_95_Z = 1.959963984540054;
const T95_TABLE = [
  12.706204736432095, 4.302652729911275, 3.182446305284263, 2.7764451051977987, 2.5705818366147395,
  2.4469118487916806, 2.3646242510102993, 2.3060041350333704, 2.2621571627409915, 2.2281388519649385,
  2.200985160082949, 2.1788128296634177, 2.1603686564610127, 2.1447866879169273, 2.131449545559323,
  2.1199052992210112, 2.1098155778331806, 2.10092204024096, 2.093024054408263, 2.0859634472658364,
  2.079613844727662, 2.0738730679040147, 2.0686576104190406, 2.0638985616280205, 2.059538552753294,
  2.055529438642871, 2.0518305164802833, 2.048407141795244, 2.045229642132703, 2.0422724563012373,
] as const;

const mean = (xs: readonly number[]) => xs.reduce((sum, x) => sum + x, 0) / xs.length;

function addSafeInt(a: number, b: number, label: string): number {
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) {
    throw new RangeError(`Safe integer overflow in ${label}`);
  }
  return sum;
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function quantileSorted(sorted: readonly number[], q: number): number {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo]!;
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

function resolveT95Critical(df: number): number {
  if (df > 30) return NORMAL_95_Z;
  const idx = Math.max(1, Math.min(30, Math.floor(df)));
  return T95_TABLE[idx - 1]!;
}

function sampleVariance(values: readonly number[]): number {
  if (values.length < 2 || values.every((v) => v === values[0])) return 0;
  const avg = mean(values);
  let sumSq = 0;
  for (const v of values) {
    const diff = v - avg;
    sumSq += diff * diff;
  }
  return sumSq / (values.length - 1);
}

function validateFiniteArray(values: readonly number[], label: string): void {
  if (!Array.isArray(values)) throw new RangeError(`Expected array for ${label}`);
  for (let i = 0; i < values.length; i += 1) {
    if (!Object.hasOwn(values, i) || typeof values[i] !== "number" || !Number.isFinite(values[i]!)) {
      throw new RangeError(`Invalid value in ${label}`);
    }
  }
}

/** Chen et al. unbiased `pass@k` estimator computed in log space (`log1p`/`expm1`) for numerical stability. */
export function estimatePassAtK(n: number, c: number, k: number): number {
  if (![n, c, k].every(Number.isSafeInteger) || n < 1 || c < 0 || c > n || k < 1 || k > n || k > MAX_PASS_AT_K) {
    throw new RangeError("Invalid pass@k parameters");
  }
  if (c === 0) return 0;
  if (n - c < k) return 1;
  let logFailProb = 0;
  for (let i = 0; i < k; i += 1) {
    logFailProb += Math.log1p(-c / (n - i));
  }
  return Math.min(1, Math.max(0, -Math.expm1(logFailProb)));
}

/** Two-sided 95% Student-t confidence-interval half-width (returns `null` for n < 2 and `0` for zero variance). */
export function computeCi95HalfWidth(values: readonly number[], options?: { df?: number }): number | null {
  validateFiniteArray(values, "CI values");
  if (options?.df !== undefined && (typeof options.df !== "number" || !Number.isFinite(options.df) || options.df < 1)) {
    throw new RangeError("Invalid degrees of freedom");
  }
  if (values.length < 2) return null;
  const variance = sampleVariance(values);
  if (variance === 0) return 0;
  const df = options?.df ?? values.length - 1;
  return resolveT95Critical(df) * Math.sqrt(variance / values.length);
}

function validateBootstrapOptions(options?: BootstrapOptions): { resamples: number; seed: number } {
  const resamples = options?.resamples ?? DEFAULT_BOOTSTRAP_RESAMPLES;
  const seed = options?.seed ?? DEFAULT_BOOTSTRAP_SEED;
  if (!Number.isSafeInteger(resamples) || resamples < MIN_BOOTSTRAP_RESAMPLES || resamples > MAX_BOOTSTRAP_RESAMPLES) {
    throw new RangeError("Invalid bootstrap resample count");
  }
  if (!Number.isSafeInteger(seed)) {
    throw new RangeError("Invalid bootstrap seed");
  }
  return { resamples, seed };
}

/** Deterministic percentile bootstrap 95% confidence interval for the mean (returns `null` for n < 2). */
export function computeBootstrapCi95(
  values: readonly number[],
  options?: BootstrapOptions,
): ConfidenceInterval95 | null {
  validateFiniteArray(values, "bootstrap values");
  const { resamples, seed } = validateBootstrapOptions(options);
  if (values.length < 2) return null;
  const rand = createMulberry32(seed);
  const n = values.length;
  const draws: number[] = [];
  for (let b = 0; b < resamples; b += 1) {
    let sum = 0;
    for (let i = 0; i < n; i += 1) {
      sum += values[Math.floor(rand() * n)]!;
    }
    draws.push(sum / n);
  }
  draws.sort((a, b) => a - b);
  return { low: quantileSorted(draws, 0.025), high: quantileSorted(draws, 0.975) };
}

interface TrialColumnFlags {
  hasCosts: boolean;
  hasTaskId: boolean;
  hasInputTokens: boolean;
  hasCachedTokens: boolean;
  hasCacheWriteTokens: boolean;
  hasOutputTokens: boolean;
}

function validateTokenColumn(column: readonly number[] | undefined, size: number, present: boolean, label: string): void {
  if (!present) return;
  if (!Array.isArray(column) || column.length !== size) {
    throw new RangeError(`Incomplete routing trial ${label}`);
  }
  let sum = 0;
  for (let i = 0; i < size; i += 1) {
    const value = column[i];
    if (!Object.hasOwn(column, i) || typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(`Invalid routing trial ${label}`);
    }
    sum = addSafeInt(sum, value, label);
  }
}

function validateCostsColumn(costs: readonly number[] | undefined, size: number): void {
  if (!Array.isArray(costs) || costs.length !== size) {
    throw new RangeError("Incomplete routing trial costs");
  }
  for (let i = 0; i < size; i += 1) {
    const c = costs[i];
    if (!Object.hasOwn(costs, i) || typeof c !== "number" || !Number.isFinite(c) || c < 0) {
      throw new RangeError("Incomplete routing trial costs");
    }
  }
}

function validateCacheTokenBounds(row: RoutingTrial, size: number, flags: TrialColumnFlags): void {
  if (!flags.hasCachedTokens && !flags.hasCacheWriteTokens) return;
  if (!flags.hasInputTokens) throw new RangeError("Cache token columns require inputTokens");
  for (let i = 0; i < size; i += 1) {
    const cached = flags.hasCachedTokens ? row.cachedInputTokens![i]! : 0;
    const write = flags.hasCacheWriteTokens ? row.cacheWriteInputTokens![i]! : 0;
    if (addSafeInt(cached, write, "cache input sum") > row.inputTokens![i]!) {
      throw new RangeError("Cache tokens exceed inputTokens");
    }
  }
}

function validateRoutingTrial(row: RoutingTrial, size: number, flags: TrialColumnFlags): void {
  if (
    !row.dataset.trim() ||
    !Array.isArray(row.correct) ||
    row.correct.length !== size ||
    !Number.isInteger(row.selected) ||
    row.selected < 0 ||
    row.selected >= size
  ) {
    throw new RangeError("Incomplete routing trial");
  }
  for (let i = 0; i < size; i += 1) {
    if (!Object.hasOwn(row.correct, i) || typeof row.correct[i] !== "boolean") {
      throw new RangeError("Incomplete routing trial");
    }
  }
  if (row.difficulty !== undefined && (typeof row.difficulty !== "string" || !row.difficulty.trim())) {
    throw new RangeError("Invalid trial difficulty");
  }
  if (flags.hasTaskId && (typeof row.taskId !== "string" || !row.taskId.trim())) {
    throw new RangeError("Invalid trial taskId");
  }
  if (flags.hasCosts) validateCostsColumn(row.costs, size);
  validateTokenColumn(row.inputTokens, size, flags.hasInputTokens, "inputTokens");
  validateTokenColumn(row.cachedInputTokens, size, flags.hasCachedTokens, "cachedInputTokens");
  validateTokenColumn(row.cacheWriteInputTokens, size, flags.hasCacheWriteTokens, "cacheWriteInputTokens");
  validateTokenColumn(row.outputTokens, size, flags.hasOutputTokens, "outputTokens");
  validateCacheTokenBounds(row, size, flags);
}

interface TaskCluster {
  selectedAcc: number;
  singleAcc: number[];
  rows: RoutingTrial[];
}

function groupIntoTaskClusters(rows: readonly RoutingTrial[], size: number, hasTaskId: boolean): TaskCluster[] {
  if (!hasTaskId) {
    return rows.map((row) => ({
      selectedAcc: Number(row.correct[row.selected]),
      singleAcc: Array.from({ length: size }, (_, i) => Number(row.correct[i])),
      rows: [row],
    }));
  }
  const byTask = new Map<string, RoutingTrial[]>();
  for (const row of rows) {
    const key = row.taskId!.trim();
    const bucket = byTask.get(key) ?? [];
    bucket.push(row);
    byTask.set(key, bucket);
  }
  return [...byTask.values()].map((bucket) => ({
    selectedAcc: mean(bucket.map((r) => Number(r.correct[r.selected]))),
    singleAcc: Array.from({ length: size }, (_, i) => mean(bucket.map((r) => Number(r.correct[i])))),
    rows: bucket,
  }));
}

function computeCacheMetrics(
  rows: readonly RoutingTrial[],
  size: number,
  flags: TrialColumnFlags,
): {
  avgInputTokens: number | null;
  avgCachedInputTokens: number | null;
  avgUncachedInputTokens: number | null;
  cacheHitRate: number | null;
  singleCacheHitRate: Array<number | null> | null;
} {
  if (!flags.hasInputTokens) {
    return {
      avgInputTokens: null,
      avgCachedInputTokens: null,
      avgUncachedInputTokens: null,
      cacheHitRate: null,
      singleCacheHitRate: null,
    };
  }
  let sumInput = 0;
  const singleSumInput = Array.from({ length: size }, () => 0);
  for (const row of rows) {
    sumInput = addSafeInt(sumInput, row.inputTokens![row.selected]!, "selected inputTokens sum");
    for (let i = 0; i < size; i += 1) {
      singleSumInput[i] = addSafeInt(singleSumInput[i]!, row.inputTokens![i]!, "single inputTokens sum");
    }
  }
  const avgInputTokens = sumInput / rows.length;
  if (!flags.hasCachedTokens) {
    return {
      avgInputTokens,
      avgCachedInputTokens: null,
      avgUncachedInputTokens: null,
      cacheHitRate: null,
      singleCacheHitRate: null,
    };
  }
  let sumCached = 0;
  const singleSumCached = Array.from({ length: size }, () => 0);
  for (const row of rows) {
    sumCached = addSafeInt(sumCached, row.cachedInputTokens![row.selected]!, "selected cachedInputTokens sum");
    for (let i = 0; i < size; i += 1) {
      singleSumCached[i] = addSafeInt(singleSumCached[i]!, row.cachedInputTokens![i]!, "single cachedInputTokens sum");
    }
  }
  const avgCachedInputTokens = mean(rows.map((row) => row.cachedInputTokens![row.selected]!));
  const avgUncachedInputTokens = mean(
    rows.map(
      (row) =>
        row.inputTokens![row.selected]! -
        row.cachedInputTokens![row.selected]! -
        (flags.hasCacheWriteTokens ? row.cacheWriteInputTokens![row.selected]! : 0),
    ),
  );
  return {
    avgInputTokens,
    avgCachedInputTokens,
    avgUncachedInputTokens,
    cacheHitRate: sumInput > 0 ? sumCached / sumInput : null,
    singleCacheHitRate: Array.from({ length: size }, (_, i) =>
      singleSumInput[i]! > 0 ? singleSumCached[i]! / singleSumInput[i]! : null,
    ),
  };
}

function summarizeStratum(rows: readonly RoutingTrial[], size: number, flags: TrialColumnFlags): RoutingStratumSummary {
  const clusters = groupIntoTaskClusters(rows, size, flags.hasTaskId);
  const singleAcc = Array.from({ length: size }, (_, i) => mean(rows.map((row) => Number(row.correct[i]))));
  const bestIndex = singleAcc.indexOf(Math.max(...singleAcc));
  const avgAcc = mean(rows.map((row) => Number(row.correct[row.selected])));
  const taskWeightedAvgAcc = mean(clusters.map((cluster) => cluster.selectedAcc));
  const accuracyCi95HalfWidth = computeCi95HalfWidth(clusters.map((cluster) => cluster.selectedAcc));
  const randomAcc = mean(rows.map((row) => mean(row.correct.map(Number))));
  const oracleAcc = mean(rows.map((row) => Number(row.correct.includes(true))));
  const avgCost = flags.hasCosts ? mean(rows.map((row) => row.costs![row.selected]!)) : null;
  const singleCost = flags.hasCosts
    ? Array.from({ length: size }, (_, i) => mean(rows.map((row) => row.costs![i]!)))
    : null;
  const cacheMetrics = computeCacheMetrics(rows, size, flags);
  return {
    count: rows.length,
    taskCount: clusters.length,
    avgAcc,
    taskWeightedAvgAcc,
    accuracyCi95HalfWidth,
    singleAcc,
    bestIndex,
    randomAcc,
    oracleAcc,
    avgCost,
    singleCost,
    ...cacheMetrics,
  };
}

function computeStratifiedCi95HalfWidth(datasetClusters: ReadonlyArray<readonly TaskCluster[]>): number | null {
  if (datasetClusters.length === 0) return null;
  if (datasetClusters.some((clusters) => clusters.length < 2)) return null;
  const d = datasetClusters.length;
  let sumV = 0;
  let sumDenom = 0;
  for (const clusters of datasetClusters) {
    const vals = clusters.map((c) => c.selectedAcc);
    const variance = sampleVariance(vals);
    if (variance === 0) continue;
    const v = variance / vals.length;
    sumV += v;
    sumDenom += (v * v) / (vals.length - 1);
  }
  if (sumV === 0) return 0;
  const effectiveDf = sumDenom > 0 ? (sumV * sumV) / sumDenom : 1;
  const se = Math.sqrt(sumV) / d;
  return resolveT95Critical(effectiveDf) * se;
}

function sampleDatasetBootstrapCluster(
  clusters: readonly TaskCluster[],
  bestIndex: number,
  computeGain: boolean,
  rand: () => number,
): { acc: number; gain: number | null } {
  const m = clusters.length;
  let selSum = 0;
  let bestSum = 0;
  for (let i = 0; i < m; i += 1) {
    const picked = clusters[Math.floor(rand() * m)]!;
    selSum += picked.selectedAcc;
    if (computeGain) bestSum += picked.singleAcc[bestIndex]!;
  }
  const dSel = selSum / m;
  return { acc: dSel, gain: computeGain && bestSum > 0 ? dSel / (bestSum / m) - 1 : null };
}

function sampleBootstrapDraw(
  datasetClusters: ReadonlyArray<readonly TaskCluster[]>,
  bestIndex: number,
  gainValid: boolean,
  rand: () => number,
): { acc: number; gain: number | null } {
  let accSum = 0;
  let gainSum = 0;
  let nextGainValid = gainValid;
  for (const clusters of datasetClusters) {
    const draw = sampleDatasetBootstrapCluster(clusters, bestIndex, nextGainValid, rand);
    accSum += draw.acc;
    if (draw.gain === null) nextGainValid = false;
    else gainSum += draw.gain;
  }
  const dCount = datasetClusters.length;
  return { acc: accSum / dCount, gain: nextGainValid ? gainSum / dCount : null };
}

function computeStratifiedPairedBootstrap(
  datasetClusters: ReadonlyArray<readonly TaskCluster[]>,
  bestIndex: number,
  computeGain: boolean,
  options?: BootstrapOptions,
): { accuracyBootstrapCi95: ConfidenceInterval95 | null; gainVsBestBootstrapCi95: ConfidenceInterval95 | null } {
  const { resamples, seed } = validateBootstrapOptions(options);
  if (datasetClusters.length === 0 || datasetClusters.some((clusters) => clusters.length < 2)) {
    return { accuracyBootstrapCi95: null, gainVsBestBootstrapCi95: null };
  }
  const rand = createMulberry32(seed);
  const accDraws: number[] = [];
  const gainDraws: number[] = [];
  let gainValid = computeGain;

  for (let b = 0; b < resamples; b += 1) {
    const draw = sampleBootstrapDraw(datasetClusters, bestIndex, gainValid, rand);
    accDraws.push(draw.acc);
    if (draw.gain === null) gainValid = false;
    else gainDraws.push(draw.gain);
  }
  accDraws.sort((a, b) => a - b);
  let gainVsBestBootstrapCi95: ConfidenceInterval95 | null = null;
  if (gainValid && gainDraws.length === resamples) {
    gainDraws.sort((a, b) => a - b);
    gainVsBestBootstrapCi95 = { low: quantileSorted(gainDraws, 0.025), high: quantileSorted(gainDraws, 0.975) };
  }
  return {
    accuracyBootstrapCi95: { low: quantileSorted(accDraws, 0.025), high: quantileSorted(accDraws, 0.975) },
    gainVsBestBootstrapCi95,
  };
}

function computePassAtKSummary(
  datasetClusters: ReadonlyArray<readonly TaskCluster[]>,
  hasTaskId: boolean,
  requestedKs?: readonly number[],
): {
  passAtK: Record<string, number | null> | null;
  passAtKCoverage: Record<string, PassAtKCoverage> | null;
} {
  if (!hasTaskId) return { passAtK: null, passAtKCoverage: null };
  const allClusters = datasetClusters.flat();
  if (!allClusters.some((cluster) => cluster.rows.length >= 2)) {
    return { passAtK: null, passAtKCoverage: null };
  }
  const ks = requestedKs ?? DEFAULT_PASS_AT_K_VALUES;
  if (!Array.isArray(ks) || ks.length === 0) throw new RangeError("Invalid passAtKValues");
  const passAtK: Record<string, number | null> = Object.create(null);
  const passAtKCoverage: Record<string, PassAtKCoverage> = Object.create(null);
  const totalTasks = allClusters.length;
  for (const k of ks) {
    if (!Number.isSafeInteger(k) || k < 1 || k > MAX_PASS_AT_K) {
      throw new RangeError("Invalid pass@k value");
    }
    const eligible = allClusters.filter((cluster) => cluster.rows.length >= k);
    const key = String(k);
    passAtKCoverage[key] = {
      eligibleTasks: eligible.length,
      totalTasks,
      coverageRate: totalTasks > 0 ? eligible.length / totalTasks : 0,
    };
    passAtK[key] =
      eligible.length > 0
        ? mean(
            eligible.map((cluster) =>
              estimatePassAtK(
                cluster.rows.length,
                cluster.rows.filter((row) => row.correct[row.selected]).length,
                k,
              ),
            ),
          )
        : null;
  }
  return { passAtK, passAtKCoverage };
}

function computeParetoFrontier(points: readonly ParetoPoint[]): ParetoPoint[] {
  const nonDominated = points.filter(
    (candidate, idx) =>
      !points.some(
        (other, otherIdx) =>
          otherIdx !== idx &&
          other.avgAcc >= candidate.avgAcc &&
          other.avgCost <= candidate.avgCost &&
          (other.avgAcc > candidate.avgAcc || other.avgCost < candidate.avgCost),
      ),
  );
  return nonDominated.sort((a, b) => {
    if (a.avgCost !== b.avgCost) return a.avgCost - b.avgCost;
    if (a.avgAcc !== b.avgAcc) return b.avgAcc - a.avgAcc;
    if (a.kind !== b.kind) return a.kind === "router" ? -1 : 1;
    return (a.modelIndex ?? -1) - (b.modelIndex ?? -1);
  });
}

function computeCostSummary(params: {
  hasCosts: boolean;
  scores: (score: (row: RoutingTrial) => number) => number[];
  size: number;
  averages: number[];
  avgAcc: number;
  bestIndex: number;
  costWeight: number;
}) {
  if (!params.hasCosts) {
    return {
      avgCost: null as number | null,
      singleCost: null as number[] | null,
      bestCost: null as number | null,
      costSavingsVsBest: null as number | null,
      costWeightedScore: null as number | null,
      singleCostWeightedScore: null as number[] | null,
      paretoFrontier: [] as ParetoPoint[],
      routerOnParetoFrontier: null as boolean | null,
    };
  }
  const avgCost = mean(params.scores((row) => row.costs![row.selected]!));
  const singleCost = Array.from({ length: params.size }, (_, i) => mean(params.scores((row) => row.costs![i]!)));
  const bestCost = singleCost[params.bestIndex]!;
  const costSavingsVsBest = bestCost > 0 ? 1 - avgCost / bestCost : null;
  const maxCost = Math.max(avgCost, ...singleCost);
  const normCost = (c: number) => (maxCost > 0 ? c / maxCost : 0);
  const costWeightedScore = params.avgAcc - params.costWeight * normCost(avgCost);
  const singleCostWeightedScore = params.averages.map((acc, i) => acc - params.costWeight * normCost(singleCost[i]!));
  const points: ParetoPoint[] = [
    ...params.averages.map((acc, i) => ({ kind: "model" as const, modelIndex: i, avgAcc: acc, avgCost: singleCost[i]! })),
    { kind: "router" as const, avgAcc: params.avgAcc, avgCost },
  ];
  const paretoFrontier = computeParetoFrontier(points);
  return {
    avgCost,
    singleCost,
    bestCost,
    costSavingsVsBest,
    costWeightedScore,
    singleCostWeightedScore,
    paretoFrontier,
    routerOnParetoFrontier: paretoFrontier.some((point) => point.kind === "router"),
  };
}

/** Evaluates offline routing accuracy, confidence intervals, cost-weighted utility, stratified breakdowns, and Pareto frontier. */
export function benchmarkRouting(trials: readonly RoutingTrial[], options?: RoutingBenchmarkOptions) {
  const size = trials[0]?.correct?.length;
  if (!size) throw new RangeError("Expected a nonempty outcome matrix");
  const costWeight = options?.costWeight ?? DEFAULT_COST_WEIGHT;
  if (!Number.isFinite(costWeight) || costWeight < 0) throw new RangeError("Invalid cost weight");

  const flags: TrialColumnFlags = {
    hasCosts: trials.some((row) => row.costs !== undefined),
    hasTaskId: trials.some((row) => row.taskId !== undefined),
    hasInputTokens: trials.some((row) => row.inputTokens !== undefined),
    hasCachedTokens: trials.some((row) => row.cachedInputTokens !== undefined),
    hasCacheWriteTokens: trials.some((row) => row.cacheWriteInputTokens !== undefined),
    hasOutputTokens: trials.some((row) => row.outputTokens !== undefined),
  };
  const hasDifficulty = trials.some((row) => row.difficulty !== undefined);
  const groups = new Map<string, RoutingTrial[]>();
  const difficultyGroups = new Map<string, RoutingTrial[]>();

  for (const row of trials) {
    validateRoutingTrial(row, size, flags);
    const rows = groups.get(row.dataset) ?? [];
    rows.push(row);
    groups.set(row.dataset, rows);
    if (hasDifficulty) {
      const diffKey = row.difficulty?.trim() || "unspecified";
      const diffRows = difficultyGroups.get(diffKey) ?? [];
      diffRows.push(row);
      difficultyGroups.set(diffKey, diffRows);
    }
  }

  const datasets = [...groups.values()];
  const datasetClusters = datasets.map((rows) => groupIntoTaskClusters(rows, size, flags.hasTaskId));
  const scores = (score: (row: RoutingTrial) => number) => datasets.map((rows) => mean(rows.map(score)));
  const singles = Array.from({ length: size }, (_, i) => scores((row) => Number(row.correct[i])));
  const averages = singles.map(mean);
  const bestIndex = averages.indexOf(Math.max(...averages));
  const selected = scores((row) => Number(row.correct[row.selected]));
  const avgAcc = mean(selected);
  const taskWeightedAvgAcc = mean(datasetClusters.map((clusters) => mean(clusters.map((c) => c.selectedAcc))));
  const accuracyCi95HalfWidth = computeStratifiedCi95HalfWidth(datasetClusters);
  // Exact expected accuracy under uniform random selection, without sampling noise.
  const random = scores((row) => mean(row.correct.map(Number)));
  const oracle = scores((row) => Number(row.correct.includes(true)));
  const relative = (base: number[], sign = 1) =>
    base.includes(0) ? null : mean(base.map((value, i) => sign * (selected[i]! / value - 1)));
  const gainAtB = relative(singles[bestIndex]!);
  const { accuracyBootstrapCi95, gainVsBestBootstrapCi95 } = computeStratifiedPairedBootstrap(
    datasetClusters,
    bestIndex,
    gainAtB !== null,
    options?.bootstrap,
  );
  const { passAtK, passAtKCoverage } = computePassAtKSummary(datasetClusters, flags.hasTaskId, options?.passAtKValues);

  const byDataset: Record<string, RoutingStratumSummary> = Object.create(null);
  for (const [datasetKey, rows] of groups.entries()) {
    byDataset[datasetKey] = summarizeStratum(rows, size, flags);
  }
  const byDifficulty: Record<string, RoutingStratumSummary> = Object.create(null);
  if (hasDifficulty) {
    for (const [diffKey, rows] of difficultyGroups.entries()) {
      byDifficulty[diffKey] = summarizeStratum(rows, size, flags);
    }
  }

  const cacheSummary = computeCacheMetrics(trials, size, flags);
  const costSummary = computeCostSummary({
    hasCosts: flags.hasCosts,
    scores,
    size,
    averages,
    avgAcc,
    bestIndex,
    costWeight,
  });

  return {
    avgAcc,
    taskWeightedAvgAcc,
    accuracyCi95HalfWidth,
    accuracyBootstrapCi95,
    gainVsBestBootstrapCi95,
    passAtK,
    passAtKCoverage,
    bestIndex,
    singleAcc: averages,
    randomAcc: mean(random),
    oracleAcc: mean(oracle),
    gainAtR: relative(random),
    gainAtB,
    gapAtO: relative(oracle, -1),
    byDataset,
    byDifficulty,
    ...costSummary,
    ...cacheSummary,
  };
}

/** Independent fixed windows. A pool may represent several models sharing an account. */
export interface QuotaWindow {
  pool: string;
  reserve?: number;
  capacity: number;
  remaining: number;
  resetsAt: number;
  periodMs: number;
}

export interface ReplayChoice {
  model: string;
  pool: string;
  units: number;
  /** Optional relative or monetary cost per invocation used for headroom cost-penalty ranking. */
  cost?: number;
}

export interface ReplayTask {
  critical?: boolean;
  at: number;
  /** Ordered model candidates, with demand in the pool's own integer units. */
  choices: readonly ReplayChoice[];
}

export interface ReplayQuotaOptions {
  /** Relative cost penalty weight subtracted from normalized headroom score under `"headroom"` policy. Default `0.25`. */
  costPenaltyWeight?: number;
  /** Optional fixed cost denominator for stable IIA headroom ranking across tasks. */
  referenceMaxCost?: number;
}

function resolveHeadroomMaxCost(
  candidates: ReadonlyArray<{ choice: ReplayChoice }>,
  eligible: ReadonlyArray<{ choice: ReplayChoice }>,
  referenceMaxCost: number | undefined,
): number {
  if (!eligible.every((candidate) => candidate.choice.cost !== undefined)) return 0;
  if (referenceMaxCost !== undefined) return referenceMaxCost;
  if (candidates.every((candidate) => candidate.choice.cost !== undefined)) {
    return Math.max(...candidates.map((candidate) => candidate.choice.cost!));
  }
  return Math.max(...eligible.map((candidate) => candidate.choice.cost!));
}

function validateWindow(w: QuotaWindow, start: number) {
  const reserve = w.reserve ?? 0;
  if (!Number.isSafeInteger(reserve) || reserve < 0 || reserve > w.capacity) {
    throw new RangeError("Invalid reserve");
  }
  if (!w.pool.trim() || ![w.capacity, w.remaining, w.resetsAt, w.periodMs].every(Number.isSafeInteger) ||
      w.capacity <= 0 || w.remaining < 0 || w.remaining > w.capacity ||
      w.periodMs <= 0 || w.resetsAt <= start || w.resetsAt - start > w.periodMs) {
    throw new RangeError("Invalid quota snapshot");
  }
}

function advance(window: QuotaWindow, at: number) {
  if (at < window.resetsAt) return;
  const periods = Math.floor((at - window.resetsAt) / window.periodMs) + 1;
  window.resetsAt += periods * window.periodMs;
  if (!Number.isSafeInteger(window.resetsAt)) throw new RangeError("Reset time overflow");
  window.remaining = window.capacity;
}

/** Charge at arrival. A blocked request is recorded once and never silently retried. */
export function replayQuota(
  start: number,
  initial: readonly QuotaWindow[],
  tasks: readonly ReplayTask[],
  policy: "ordered" | "headroom" = "ordered",
  options?: ReplayQuotaOptions,
) {
  if (!Number.isSafeInteger(start) || start < 0) throw new RangeError("Invalid start");
  if (policy !== "ordered" && policy !== "headroom") throw new RangeError("Invalid quota policy");
  const costPenaltyWeight = options?.costPenaltyWeight ?? DEFAULT_COST_WEIGHT;
  if (!Number.isFinite(costPenaltyWeight) || costPenaltyWeight < 0) {
    throw new RangeError("Invalid cost penalty weight");
  }
  const referenceMaxCost = options?.referenceMaxCost;
  if (referenceMaxCost !== undefined && (!Number.isFinite(referenceMaxCost) || referenceMaxCost <= 0)) {
    throw new RangeError("Invalid reference max cost");
  }
  const windows = initial.map((w) => ({ ...w }));
  const pools = new Map<string, QuotaWindow[]>();
  for (const window of windows) {
    validateWindow(window, start);
    const pool = pools.get(window.pool) ?? [];
    if (pool.some((w) => w.periodMs === window.periodMs)) throw new RangeError("Duplicate window");
    pool.push(window);
    pools.set(window.pool, pool);
  }
  let clock = start;
  let hasAnyCost = false;
  let missingSelectedCost = false;
  let totalCost = 0;
  const decisions = tasks.map((task) => {
    if (!Number.isSafeInteger(task.at) || task.at < clock || !task.choices.length) {
      throw new RangeError("Expected ordered requests with candidates");
    }
    clock = task.at;
    for (const w of windows) advance(w, clock);
    const candidates = task.choices.map((choice) => {
      const pool = pools.get(choice.pool);
      if (!pool || !choice.model.trim() || !Number.isSafeInteger(choice.units) || choice.units <= 0) {
        throw new RangeError("Invalid quota candidate");
      }
      if (choice.cost !== undefined && (typeof choice.cost !== "number" || !Number.isFinite(choice.cost) || choice.cost < 0)) {
        throw new RangeError("Invalid quota candidate cost");
      }
      if (choice.cost !== undefined) hasAnyCost = true;
      const headroom = Math.min(
        ...pool.map((w) => {
          const floor = task.critical === true ? 0 : (w.reserve ?? 0);
          return (w.remaining - choice.units - floor) / w.capacity;
        }),
      );
      return { choice, pool, headroom };
    });
    const eligible = candidates.filter((candidate) => candidate.headroom >= 0);
    if (policy === "headroom" && eligible.length > 1) {
      // Apply cost-penalty ranking only when every eligible candidate in the round has an explicit cost;
      // use referenceMaxCost (or full candidate set maxCost when all candidates are priced) for IIA stability.
      const maxCost = resolveHeadroomMaxCost(candidates, eligible, referenceMaxCost);
      const scored = eligible.map((candidate) => ({
        candidate,
        effectiveScore:
          maxCost > 0
            ? candidate.headroom - costPenaltyWeight * (candidate.choice.cost! / maxCost)
            : candidate.headroom,
      }));
      scored.sort((a, b) => b.effectiveScore - a.effectiveScore);
      eligible.splice(0, eligible.length, ...scored.map((entry) => entry.candidate));
    }
    const match = eligible[0];
    if (!match) return null;
    for (const w of match.pool) w.remaining -= match.choice.units;
    // Total cost is reported only when every executed decision has a defined cost; missing cost stays unknown (null).
    if (match.choice.cost === undefined) {
      missingSelectedCost = true;
    } else {
      totalCost += match.choice.cost;
    }
    return match.choice.model;
  });
  return {
    decisions,
    blocked: decisions.filter((model) => model === null).length,
    totalCost: hasAnyCost && !missingSelectedCost ? totalCost : null,
    windows,
  };
}
