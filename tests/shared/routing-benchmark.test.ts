import { expect, it } from "vitest";
import {
  DEFAULT_MAX_SATURATION_RATIO,
  benchmarkRouting,
  computeBootstrapCi95,
  computeCi95HalfWidth,
  computeExactMcNemarFromCounts,
  computePairedMcNemarTest,
  estimatePassAtK,
  evaluateBenchmarkPairWithSaturationGate,
  evaluateReferenceBaselineSaturation,
  logGamma,
  logSumExp,
  replayQuota,
} from "../../packages/shared/routing-benchmark.ts";

const a = { dataset: "a", correct: [true, false], selected: 0 };
const b = { dataset: "b", correct: [false, true], selected: 1 };

it("weights datasets equally and selects one global best model", () => {
  const report = benchmarkRouting([a, b, { ...a, dataset: "b", selected: 1 }]);
  expect(report).toMatchObject({
    avgAcc: 0.75, singleAcc: [0.75, 0.25], bestIndex: 0, randomAcc: 0.5,
    oracleAcc: 1, gainAtR: 0.5, gainAtB: 0, gapAtO: 0.25,
  });
  expect(benchmarkRouting([a, b]).gainAtB).toBeNull();
  expect(benchmarkRouting([{ ...a, correct: [false, false] }])).toMatchObject({
    gainAtR: null, gainAtB: null, gapAtO: null,
  });
});

it("rejects missing outcomes and invalid selections", () => {
  expect(() => benchmarkRouting([])).toThrow();
  expect(() => benchmarkRouting([a, { ...b, correct: [true] }])).toThrow();
  expect(() => benchmarkRouting([{ ...a, selected: -1 }])).toThrow();
});

const short = { pool: "x", capacity: 2, remaining: 1, periodMs: 10, resetsAt: 10 };
const long = { ...short, remaining: 2, periodMs: 30, resetsAt: 30 };
const x = { model: "one", pool: "x", units: 1 };
const y = { model: "two", pool: "y", units: 1 };

it("shares windows across models and debits all windows atomically", () => {
  const report = replayQuota(0, [short, long, { ...short, pool: "y" }], [
    { at: 0, choices: [x] },
    { at: 0, choices: [{ ...x, model: "other" }, y] },
    { at: 10, choices: [x] },
    { at: 11, choices: [x] },
  ]);
  expect(report.decisions).toEqual(["one", "two", "one", null]);
  expect(report.blocked).toBe(1);
  expect(report.windows.map(w => w.remaining)).toEqual([1, 0, 2]);
  expect(short.remaining).toBe(1);
});

it("advances across idle periods including an exact reset", () => {
  const result = replayQuota(0, [short], [{ at: 100, choices: [{ ...x, units: 2 }] }]);
  expect(result.windows[0]).toMatchObject({ remaining: 0, resetsAt: 110 });
});

it("rejects stale snapshots, invalid demand, unknown pools and time reversal", () => {
  expect(() => replayQuota(10, [short], [])).toThrow();
  expect(() => replayQuota(0, [short], [{ at: 1, choices: [x, y] }])).toThrow();
  expect(() => replayQuota(0, [short], [{ at: 1, choices: [{ ...x, units: 0 }] }])).toThrow();
  expect(() => replayQuota(0, [short], [2, 1].map(at => ({ at, choices: [x] })))).toThrow();
});

it("balances by bottleneck fraction, preserves ties and protects critical work", () => {
  const windows = [long, { ...short, reserve: 1 }, { ...short, pool: "y" }];
  const choices = [x, y];
  const result = replayQuota(0, windows, [
    { at: 0, choices }, { at: 0, choices }, { at: 0, choices, critical: true },
    { at: 10, choices }, { at: 10, choices },
  ], "headroom");
  expect(result.decisions).toEqual(["two", null, "one", "two", "one"]);
  expect(result.windows.map(w => w.remaining)).toEqual([0, 1, 1]);
  expect(replayQuota(0, windows, [{ at: 0, choices: [x] }]).blocked).toBe(1);
});

it("validates window identity, bounds and complete inputs", () => {
  for (const patch of [{ reserve: -1 }, { reserve: 3 }, { reserve: 0.1 }, { remaining: 3 },
    { resetsAt: 11 }, { pool: " " }, { capacity: NaN }]) {
    expect(() => replayQuota(0, [{ ...short, ...patch }], [])).toThrow(RangeError);
  }
  expect(() => replayQuota(0, [short, short], [])).toThrow(RangeError);
  for (const choices of [[], [{ ...x, model: " " }], [{ ...x, units: 0.5 }]]) {
    expect(() => replayQuota(0, [short], [{ at: 0, choices }])).toThrow(RangeError);
  }
  for (const patch of [{ dataset: " " }, { selected: 2 }, { correct: Array<boolean>(2) }]) {
    expect(() => benchmarkRouting([{ ...a, ...patch }])).toThrow(RangeError);
  }
  const run = (at: number) => replayQuota(0, [short], [{ at, choices: [x] }]);
  expect(run(103).windows[0].resetsAt).toBe(110);
  expect(() => run(Number.MAX_SAFE_INTEGER)).toThrow(RangeError);
});

it("rejects invalid policy values and enforces reserve=capacity, low remaining, and ordered critical bypass", () => {
  expect(() => replayQuota(0, [short], [], "invalid" as never)).toThrow(RangeError);

  const fullReserve = { pool: "x", capacity: 3, reserve: 3, remaining: 3, periodMs: 10, resetsAt: 10 };
  const lowRemaining = { pool: "x", capacity: 4, reserve: 2, remaining: 1, periodMs: 10, resetsAt: 10 };
  const nonCritical = replayQuota(0, [fullReserve], [{ at: 0, choices: [x] }], "ordered");
  expect(nonCritical.decisions).toEqual([null]);
  expect(nonCritical.blocked).toBe(1);

  const critical = replayQuota(0, [fullReserve], [{ at: 0, choices: [x], critical: true }], "ordered");
  expect(critical.decisions).toEqual(["one"]);
  expect(critical.windows[0].remaining).toBe(2);

  const belowReserve = replayQuota(
    0,
    [lowRemaining],
    [{ at: 0, choices: [x] }, { at: 0, choices: [x], critical: true }],
    "ordered",
  );
  expect(belowReserve.decisions).toEqual([null, "one"]);
  expect(belowReserve.windows[0].remaining).toBe(0);
});

it("computes cost-weighted utility, stratified breakdowns, and Pareto frontier in benchmarkRouting", () => {
  const trials = [
    { dataset: "ds1", difficulty: "trivial", correct: [true, true], costs: [1, 5], selected: 0 },
    { dataset: "ds1", difficulty: "complex", correct: [false, true], costs: [1, 5], selected: 1 },
    { dataset: "ds2", difficulty: "trivial", correct: [true, true], costs: [1, 5], selected: 0 },
    { dataset: "ds2", difficulty: "complex", correct: [false, true], costs: [1, 5], selected: 1 },
  ];
  const report = benchmarkRouting(trials, { costWeight: 0.25 });
  expect(report.avgAcc).toBe(1);
  expect(report.avgCost).toBe(3);
  expect(report.singleCost).toEqual([1, 5]);
  expect(report.bestIndex).toBe(1);
  expect(report.bestCost).toBe(5);
  expect(report.costSavingsVsBest).toBeCloseTo(0.4, 6);
  expect(report.costWeightedScore).toBeCloseTo(1 - 0.25 * (3 / 5), 6);
  expect(report.singleCostWeightedScore?.[0]).toBeCloseTo(0.5 - 0.25 * (1 / 5), 6);
  expect(report.singleCostWeightedScore?.[1]).toBeCloseTo(1 - 0.25 * 1, 6);
  expect(report.routerOnParetoFrontier).toBe(true);
  expect(report.paretoFrontier.map((p) => p.kind)).toEqual(["model", "router"]);
  expect(report.byDataset.ds1?.avgCost).toBe(3);
  expect(report.byDifficulty.trivial?.avgAcc).toBe(1);
  expect(report.byDifficulty.trivial?.avgCost).toBe(1);
  expect(report.byDifficulty.complex?.avgCost).toBe(5);

  // Dominated router is excluded from Pareto frontier
  const dominated = benchmarkRouting([
    { dataset: "ds1", correct: [true, true], costs: [1, 5], selected: 1 },
  ]);
  expect(dominated.routerOnParetoFrontier).toBe(false);
  expect(dominated.paretoFrontier).toEqual([{ kind: "model", modelIndex: 0, avgAcc: 1, avgCost: 1 }]);

  // Validation guards
  expect(() => benchmarkRouting([{ ...a, costs: [1, 2] }, b])).toThrow(RangeError);
  expect(() => benchmarkRouting([{ ...a, costs: [-1, 2] }])).toThrow(RangeError);
  expect(() => benchmarkRouting([{ ...a, costs: [NaN, 2] }])).toThrow(RangeError);
  expect(() => benchmarkRouting([{ ...a, difficulty: "  " }])).toThrow(RangeError);
  expect(() => benchmarkRouting([a], { costWeight: -0.1 })).toThrow(RangeError);
});

it("applies cost penalty inside headroom policy without blocking quota-feasible choices", () => {
  const ample = [
    { pool: "cheap", capacity: 10, remaining: 10, periodMs: 10, resetsAt: 10 },
    { pool: "pricey", capacity: 10, remaining: 10, periodMs: 10, resetsAt: 10 },
  ];
  const choices = [
    { model: "flagship", pool: "pricey", units: 1, cost: 5 },
    { model: "fast", pool: "cheap", units: 1, cost: 1 },
  ];
  const withPenalty = replayQuota(0, ample, [{ at: 0, choices }], "headroom", { costPenaltyWeight: 0.25 });
  expect(withPenalty.decisions).toEqual(["fast"]);
  expect(withPenalty.totalCost).toBe(1);

  // When cheap pool headroom falls well below pricey pool beyond the penalty gap, switch to pricey
  const drained = [
    { pool: "cheap", capacity: 10, remaining: 2, periodMs: 10, resetsAt: 10 },
    { pool: "pricey", capacity: 10, remaining: 10, periodMs: 10, resetsAt: 10 },
  ];
  const switched = replayQuota(0, drained, [{ at: 0, choices }], "headroom", { costPenaltyWeight: 0.25 });
  expect(switched.decisions).toEqual(["flagship"]);
  expect(switched.totalCost).toBe(5);

  // Zero penalty restores pure headroom tie-breaking (input order)
  const zeroPenalty = replayQuota(0, ample, [{ at: 0, choices }], "headroom", { costPenaltyWeight: 0 });
  expect(zeroPenalty.decisions).toEqual(["flagship"]);

  // Cost penalty never blocks a quota-feasible sole candidate
  const soleExpensive = replayQuota(
    0,
    [{ pool: "pricey", capacity: 1, remaining: 1, periodMs: 10, resetsAt: 10 }],
    [{ at: 0, choices: [{ model: "flagship", pool: "pricey", units: 1, cost: 100 }] }],
    "headroom",
    { costPenaltyWeight: 10 },
  );
  expect(soleExpensive.decisions).toEqual(["flagship"]);
  expect(soleExpensive.blocked).toBe(0);

  expect(() =>
    replayQuota(0, ample, [{ at: 0, choices: [{ model: "bad", pool: "cheap", units: 1, cost: -1 }] }], "headroom"),
  ).toThrow(RangeError);
  expect(() => replayQuota(0, ample, [], "headroom", { costPenaltyWeight: -1 })).toThrow(RangeError);
});

it("gates headroom cost penalty on all eligible candidates being priced and returns null totalCost when selected cost is missing (P2-4)", () => {
  const equalWindows = [
    { pool: "a", capacity: 10, remaining: 10, periodMs: 10, resetsAt: 10 },
    { pool: "b", capacity: 10, remaining: 10, periodMs: 10, resetsAt: 10 },
  ];

  // Equal headroom [priced, unpriced] -> input order tie-break picks priced (no spurious zero-cost bonus for unpriced).
  const pricedFirst = replayQuota(
    0,
    equalWindows,
    [
      {
        at: 0,
        choices: [
          { model: "priced", pool: "a", units: 1, cost: 5 },
          { model: "unpriced", pool: "b", units: 1 },
        ],
      },
    ],
    "headroom",
    { costPenaltyWeight: 0.25 },
  );
  expect(pricedFirst.decisions).toEqual(["priced"]);
  expect(pricedFirst.totalCost).toBe(5);

  // Equal headroom [unpriced, priced] -> input order tie-break picks unpriced; totalCost stays null (not 0).
  const unpricedFirst = replayQuota(
    0,
    equalWindows,
    [
      {
        at: 0,
        choices: [
          { model: "unpriced", pool: "a", units: 1 },
          { model: "priced", pool: "b", units: 1, cost: 5 },
        ],
      },
    ],
    "headroom",
    { costPenaltyWeight: 0.25 },
  );
  expect(unpricedFirst.decisions).toEqual(["unpriced"]);
  expect(unpricedFirst.totalCost).toBeNull();

  // Higher-headroom unpriced beats lower-headroom priced purely by headroom.
  const unpricedMoreHeadroom = replayQuota(
    0,
    [
      { pool: "a", capacity: 10, remaining: 6, periodMs: 10, resetsAt: 10 },
      { pool: "b", capacity: 10, remaining: 9, periodMs: 10, resetsAt: 10 },
    ],
    [
      {
        at: 0,
        choices: [
          { model: "priced", pool: "a", units: 1, cost: 5 },
          { model: "unpriced", pool: "b", units: 1 },
        ],
      },
    ],
    "headroom",
    { costPenaltyWeight: 0.25 },
  );
  expect(unpricedMoreHeadroom.decisions).toEqual(["unpriced"]);
  expect(unpricedMoreHeadroom.totalCost).toBeNull();

  // Higher-headroom priced beats lower-headroom unpriced purely by headroom.
  const pricedMoreHeadroom = replayQuota(
    0,
    [
      { pool: "a", capacity: 10, remaining: 9, periodMs: 10, resetsAt: 10 },
      { pool: "b", capacity: 10, remaining: 6, periodMs: 10, resetsAt: 10 },
    ],
    [
      {
        at: 0,
        choices: [
          { model: "unpriced", pool: "b", units: 1 },
          { model: "priced", pool: "a", units: 1, cost: 5 },
        ],
      },
    ],
    "headroom",
    { costPenaltyWeight: 0.25 },
  );
  expect(pricedMoreHeadroom.decisions).toEqual(["priced"]);
  expect(pricedMoreHeadroom.totalCost).toBe(5);

  // Multi-task replay mixing priced selection and unpriced selection -> totalCost is null.
  const mixedTasks = replayQuota(
    0,
    equalWindows,
    [
      { at: 0, choices: [{ model: "priced", pool: "a", units: 1, cost: 5 }] },
      { at: 1, choices: [{ model: "unpriced", pool: "b", units: 1 }] },
    ],
    "headroom",
  );
  expect(mixedTasks.decisions).toEqual(["priced", "unpriced"]);
  expect(mixedTasks.totalCost).toBeNull();

  // Ineligible unpriced candidate does not suppress cost penalty among eligible priced candidates.
  const ineligibleUnpriced = replayQuota(
    0,
    [
      { pool: "empty", capacity: 10, remaining: 0, periodMs: 10, resetsAt: 10 },
      { pool: "pricey", capacity: 10, remaining: 10, periodMs: 10, resetsAt: 10 },
      { pool: "cheap", capacity: 10, remaining: 10, periodMs: 10, resetsAt: 10 },
    ],
    [
      {
        at: 0,
        choices: [
          { model: "unpriced-exhausted", pool: "empty", units: 1 },
          { model: "pricey", pool: "pricey", units: 1, cost: 5 },
          { model: "cheap", pool: "cheap", units: 1, cost: 1 },
        ],
      },
    ],
    "headroom",
    { costPenaltyWeight: 0.25 },
  );
  expect(ineligibleUnpriced.decisions).toEqual(["cheap"]);
  expect(ineligibleUnpriced.totalCost).toBe(1);
});

it("keeps headroom cost-penalty ranking IIA-invariant when a pricey third pool exhausts (NEW-P2-4)", () => {
  // Pool A: headroom=0.5, cost=1; Pool B: headroom=0.6, cost=5; Pool C: headroom=0.8, cost=10 (exhausts on task 2).
  // With costPenaltyWeight=0.5 and full-candidate/reference maxCost=10:
  //   A = 0.5 - 0.5*(1/10) = 0.45; B = 0.6 - 0.5*(5/10) = 0.35 -> A beats B even after C exhausts.
  // Under old eligible-only maxCost=5: B = 0.6 - 0.5*(5/5) = 0.10, A = 0.5 - 0.5*(1/5) = 0.40 (or flip with different weights).
  // Specifically pick A=(0.7, cost=1), B=(0.9, cost=2), C=(0.2, cost=10), weight=0.5:
  //   maxCost=10 -> A=0.65, B=0.80 (B wins); old maxCost=2 -> A=0.45, B=0.40 (A flipped over B!).
  const windows = [
    { pool: "a", capacity: 10, remaining: 8, periodMs: 100, resetsAt: 100 },
    { pool: "b", capacity: 10, remaining: 10, periodMs: 100, resetsAt: 100 },
    { pool: "c", capacity: 10, remaining: 0, periodMs: 100, resetsAt: 100 },
  ];
  const resDefault = replayQuota(
    0,
    windows,
    [
      {
        at: 0,
        choices: [
          { model: "a", pool: "a", units: 1, cost: 1 },
          { model: "b", pool: "b", units: 1, cost: 2 },
          { model: "c", pool: "c", units: 1, cost: 10 },
        ],
      },
    ],
    "headroom",
    { costPenaltyWeight: 0.5 },
  );
  expect(resDefault.decisions).toEqual(["b"]);

  // Explicit referenceMaxCost overrides candidate maxCost cleanly and validates positivity.
  const resRef = replayQuota(
    0,
    [
      { pool: "a", capacity: 10, remaining: 8, periodMs: 100, resetsAt: 100 },
      { pool: "b", capacity: 10, remaining: 10, periodMs: 100, resetsAt: 100 },
    ],
    [
      {
        at: 0,
        choices: [
          { model: "a", pool: "a", units: 1, cost: 1 },
          { model: "b", pool: "b", units: 1, cost: 2 },
        ],
      },
    ],
    "headroom",
    { costPenaltyWeight: 0.5, referenceMaxCost: 10 },
  );
  expect(resRef.decisions).toEqual(["b"]);

  expect(() => replayQuota(0, windows, [], "headroom", { referenceMaxCost: 0 })).toThrow(RangeError);
  expect(() => replayQuota(0, windows, [], "headroom", { referenceMaxCost: -5 })).toThrow(RangeError);
});

it("computes unbiased pass@k, Student-t CI95, and deterministic bootstrap CI95 helpers", () => {
  expect(estimatePassAtK(10, 0, 3)).toBe(0);
  expect(estimatePassAtK(5, 4, 2)).toBe(1);
  expect(estimatePassAtK(10, 3, 1)).toBeCloseTo(0.3, 10);
  expect(estimatePassAtK(4, 2, 2)).toBeCloseTo(5 / 6, 10);
  for (const [n, c, k] of [
    [0, 0, 1],
    [5, 6, 1],
    [5, 2, 6],
    [5, 2, 0],
    [5.5, 2, 1],
  ] as ReadonlyArray<readonly [number, number, number]>) {
    expect(() => estimatePassAtK(n, c, k)).toThrow(RangeError);
  }

  expect(computeCi95HalfWidth([1])).toBeNull();
  expect(computeCi95HalfWidth([0.5, 0.5, 0.5])).toBe(0);
  expect(computeCi95HalfWidth([0.1, 0.1, 0.1])).toBe(0);
  expect(computeCi95HalfWidth([0, 1])).toBeCloseTo(12.706204736432095 * 0.5, 8);
  expect(computeCi95HalfWidth([0, 1], { df: 40 })).toBeCloseTo(1.959963984540054 * 0.5, 8);
  expect(() => computeCi95HalfWidth([NaN, 1])).toThrow(RangeError);
  expect(() => computeCi95HalfWidth([0, 1], { df: 0 })).toThrow(RangeError);

  expect(computeBootstrapCi95([1])).toBeNull();
  const ci1 = computeBootstrapCi95([0, 0.5, 1, 1], { resamples: 500, seed: 42 });
  const ci2 = computeBootstrapCi95([0, 0.5, 1, 1], { resamples: 500, seed: 42 });
  expect(ci1).toEqual(ci2);
  expect(ci1!.low).toBeLessThanOrEqual(ci1!.high);
  expect(() => computeBootstrapCi95([1, 2], { resamples: 10 })).toThrow(RangeError);
});

it("aligns taskWeightedAvgAcc with Welch-Satterthwaite stratified CI and guards R10 pass@k misuse", () => {
  // Unbalanced trials per task inside d1 + balanced d2 (task-weighted != row-weighted avgAcc).
  const trials = [
    { dataset: "d1", taskId: "t1", correct: [true, true], selected: 0 },
    { dataset: "d1", taskId: "t1", correct: [false, true], selected: 0 },
    { dataset: "d1", taskId: "t1", correct: [false, true], selected: 0 },
    { dataset: "d1", taskId: "t2", correct: [true, true], selected: 0 },
    { dataset: "d2", taskId: "u1", correct: [true, false], selected: 0 },
    { dataset: "d2", taskId: "u2", correct: [false, true], selected: 0 },
  ];
  const report = benchmarkRouting(trials, {
    passAtKValues: [1, 2, 3],
    bootstrap: { resamples: 400, seed: 20261231 },
  });
  expect(report.avgAcc).toBeCloseTo(0.5, 8);
  expect(report.taskWeightedAvgAcc).toBeCloseTo(7 / 12, 8);
  expect(report.accuracyCi95HalfWidth).not.toBeNull();
  expect(report.accuracyCi95HalfWidth!).toBeGreaterThan(0);
  expect(report.accuracyBootstrapCi95).not.toBeNull();
  expect(report.passAtK?.["1"]).toBeCloseTo(7 / 12, 8);
  expect(report.passAtK?.["2"]).toBeCloseTo(2 / 3, 8);
  expect(report.passAtK?.["3"]).toBeCloseTo(1, 8);
  expect(report.passAtKCoverage?.["2"]).toEqual({ eligibleTasks: 1, totalTasks: 4, coverageRate: 0.25 });
  expect(report.passAtKCoverage?.["3"]).toEqual({ eligibleTasks: 1, totalTasks: 4, coverageRate: 0.25 });

  // Single trial per task (R10 anti-misuse) or absent taskId MUST return passAtK: null.
  const singleTrial = benchmarkRouting([
    { dataset: "r10", taskId: "q1", correct: [true, false], selected: 0 },
    { dataset: "r10", taskId: "q2", correct: [false, true], selected: 1 },
  ]);
  expect(singleTrial.passAtK).toBeNull();
  expect(singleTrial.passAtKCoverage).toBeNull();
  expect(benchmarkRouting([a, b]).passAtK).toBeNull();
  expect(benchmarkRouting([a, b]).accuracyCi95HalfWidth).toBeNull();
  expect(benchmarkRouting([a, a, b, b]).accuracyCi95HalfWidth).toBe(0);

  const eqPointOneTrials = ["t1", "t2", "t3", "t4"].flatMap((taskId) =>
    Array.from({ length: 10 }, (_, idx) => ({
      dataset: taskId === "t1" || taskId === "t2" ? "d1" : "d2",
      taskId,
      correct: [idx === 0, false] as [boolean, boolean],
      selected: 0,
    })),
  );
  const eqPointOne = benchmarkRouting(eqPointOneTrials);
  expect(eqPointOne.taskWeightedAvgAcc).toBeCloseTo(0.1, 12);
  expect(eqPointOne.accuracyCi95HalfWidth).toBe(0);
  expect(eqPointOne.byDataset.d1?.accuracyCi95HalfWidth).toBe(0);
  expect(eqPointOne.byDataset.d2?.accuracyCi95HalfWidth).toBe(0);
});

it("aggregates token cache hit rate by ratio of sums, preserves missing cache as null, and defends dynamic keys", () => {
  const withCache = benchmarkRouting([
    {
      dataset: "__proto__",
      difficulty: "constructor",
      correct: [true, false],
      selected: 0,
      inputTokens: [100, 100],
      cachedInputTokens: [90, 10],
      cacheWriteInputTokens: [5, 0],
      outputTokens: [20, 20],
    },
    {
      dataset: "__proto__",
      difficulty: "constructor",
      correct: [true, true],
      selected: 0,
      inputTokens: [900, 100],
      cachedInputTokens: [90, 90],
      cacheWriteInputTokens: [0, 0],
      outputTokens: [40, 20],
    },
  ]);
  expect(Object.getPrototypeOf(withCache.byDataset)).toBeNull();
  expect(Object.getPrototypeOf(withCache.byDifficulty)).toBeNull();
  expect(withCache.cacheHitRate).toBeCloseTo(180 / 1000, 8);
  expect(withCache.singleCacheHitRate?.[0]).toBeCloseTo(180 / 1000, 8);
  expect(withCache.singleCacheHitRate?.[1]).toBeCloseTo(100 / 200, 8);
  expect(withCache.avgUncachedInputTokens).toBeCloseTo((5 + 810) / 2, 8);

  const withoutCache = benchmarkRouting([
    { dataset: "d1", correct: [true, false], selected: 0, inputTokens: [100, 200] },
  ]);
  expect(withoutCache.avgInputTokens).toBe(100);
  expect(withoutCache.cacheHitRate).toBeNull();
  expect(withoutCache.singleCacheHitRate).toBeNull();

  expect(() =>
    benchmarkRouting([{ dataset: "d1", correct: [true, false], selected: 0, cachedInputTokens: [10, 0] }]),
  ).toThrow(RangeError);
  expect(() =>
    benchmarkRouting([
      {
        dataset: "d1",
        correct: [true, false],
        selected: 0,
        inputTokens: [100, 100],
        cachedInputTokens: [80, 0],
        cacheWriteInputTokens: [30, 0],
      },
    ]),
  ).toThrow(RangeError);
  const sparse: number[] = [10];
  sparse.length = 2;
  expect(() =>
    benchmarkRouting([{ dataset: "d1", correct: [true, false], selected: 0, inputTokens: sparse }]),
  ).toThrow(RangeError);

  expect(() =>
    benchmarkRouting([
      { dataset: "d1", correct: [true, false], selected: 0, inputTokens: [Number.MAX_SAFE_INTEGER, 0] },
      { dataset: "d1", correct: [true, false], selected: 0, inputTokens: [1, 0] },
    ]),
  ).toThrow(RangeError);
  expect(() =>
    benchmarkRouting([
      { dataset: "d1", correct: [true, false], selected: 0, inputTokens: [0, Number.MAX_SAFE_INTEGER] },
      { dataset: "d1", correct: [true, false], selected: 0, inputTokens: [0, 1] },
    ]),
  ).toThrow(RangeError);
});

it.each([
  { b: 0, c: 0, n: 0, expectedP: null, expectedLogP: null, direction: "tie" as const },
  { b: 0, c: 0, n: 18, expectedP: 1, expectedLogP: 0, direction: "tie" as const },
  { b: 1, c: 0, n: 1, expectedP: 1, expectedLogP: 0, direction: "candidate" as const },
  { b: 2, c: 0, n: 2, expectedP: 0.5, expectedLogP: Math.log(0.5), direction: "candidate" as const },
  { b: 5, c: 0, n: 5, expectedP: 0.0625, expectedLogP: Math.log(0.0625), direction: "candidate" as const },
  { b: 6, c: 0, n: 6, expectedP: 0.03125, expectedLogP: Math.log(0.03125), direction: "candidate" as const },
  { b: 9, c: 1, n: 10, expectedP: 22 / 1024, expectedLogP: Math.log(22 / 1024), direction: "candidate" as const },
  { b: 1, c: 9, n: 10, expectedP: 22 / 1024, expectedLogP: Math.log(22 / 1024), direction: "baseline" as const },
  { b: 8, c: 2, n: 10, expectedP: 112 / 1024, expectedLogP: Math.log(112 / 1024), direction: "candidate" as const },
  { b: 5, c: 5, n: 10, expectedP: 1, expectedLogP: 0, direction: "tie" as const },
])("computes exact log-domain McNemar p-value for (b=$b, c=$c, n=$n)", ({
  b,
  c,
  n,
  expectedP,
  expectedLogP,
  direction,
}) => {
  const result = computeExactMcNemarFromCounts(b, c, n);
  expect(result.discordant).toBe(b + c);
  expect(result.ties).toBe(n - (b + c));
  expect(result.direction).toBe(direction);
  if (expectedP === null) {
    expect(result.pValue).toBeNull();
    expect(result.logPValue).toBeNull();
  } else {
    expect(result.pValue).toBeCloseTo(expectedP, 12);
    expect(result.logPValue).toBeCloseTo(expectedLogP!, 12);
  }
});

it("avoids overflow and NaN in log-domain McNemar for large m >= 1500 and m = 5000", () => {
  expect(logGamma(1)).toBe(0);
  expect(logGamma(2)).toBe(0);
  expect(logGamma(6)).toBeCloseTo(Math.log(120), 12);
  expect(logSumExp([-1000, -1000])).toBeCloseTo(-1000 + Math.LN2, 12);
  expect(logSumExp([])).toBe(-Infinity);

  const m1500 = computeExactMcNemarFromCounts(800, 700, 1800);
  expect(Number.isFinite(m1500.pValue!)).toBe(true);
  expect(Number.isFinite(m1500.logPValue!)).toBe(true);
  expect(m1500.pValue!).toBeGreaterThan(0);
  expect(m1500.pValue!).toBeLessThan(0.02);

  // For m=5000, (2600, 2400): normal z = (2600-2400)/sqrt(5000) = 2.8284, two-sided p ~= 0.00468.
  const m5000 = computeExactMcNemarFromCounts(2600, 2400, 5000);
  expect(Number.isFinite(m5000.pValue!)).toBe(true);
  expect(Number.isFinite(m5000.logPValue!)).toBe(true);
  expect(m5000.pValue!).toBeCloseTo(0.00468, 3);

  const extreme = computeExactMcNemarFromCounts(5000, 0, 5000);
  expect(extreme.pValue).toBe(0);
  expect(Number.isFinite(extreme.logPValue!)).toBe(true);
  expect(extreme.logPValue!).toBeLessThan(-3000);

  expect(() => logGamma(0)).toThrow(RangeError);
  expect(() => logGamma(NaN)).toThrow(RangeError);
  expect(() => logSumExp([NaN])).toThrow(RangeError);
  expect(() => computeExactMcNemarFromCounts(-1, 2)).toThrow(RangeError);
  expect(() => computeExactMcNemarFromCounts(5, 5, 9)).toThrow(RangeError);
});

it("computes paired McNemar stats over aligned boolean vectors", () => {
  const empty = computePairedMcNemarTest([], []);
  expect(empty).toMatchObject({
    totalSamples: 0,
    pValue: null,
    logPValue: null,
    candidateAcc: null,
    baselineAcc: null,
    deltaAcc: null,
  });

  const paired = computePairedMcNemarTest(
    [true, true, true, true, false, false],
    [false, false, false, true, false, false],
  );
  expect(paired).toMatchObject({
    totalSamples: 6,
    b: 3,
    c: 0,
    bothPass: 1,
    bothFail: 2,
    ties: 3,
    direction: "candidate",
  });
  expect(paired.pValue).toBeCloseTo(0.25, 12);
  expect(paired.deltaAcc).toBeCloseTo(0.5, 12);
  expect(() => computePairedMcNemarTest([true], [true, false])).toThrow(RangeError);
});

it.each([
  {
    name: "empty reference suite returns null saturation and fails gate",
    rows: [] as boolean[][],
    expectedRatio: null,
    expectedDiscriminative: 0,
    expectedSnr: null,
    expectedPass: false,
  },
  {
    name: "18-task suite with 0/18 saturated passes with null SNR",
    rows: Array.from({ length: 18 }, () => [true, false]),
    expectedRatio: 0,
    expectedDiscriminative: 18,
    expectedSnr: null,
    expectedPass: true,
  },
  {
    name: "18-task suite with 4/18 saturated passes (14 discriminative)",
    rows: [
      ...Array.from({ length: 2 }, () => [true, true]),
      ...Array.from({ length: 2 }, () => [false, false]),
      ...Array.from({ length: 14 }, () => [true, false]),
    ],
    expectedRatio: 4 / 18,
    expectedDiscriminative: 14,
    expectedSnr: 14 / 4,
    expectedPass: true,
  },
  {
    name: "18-task suite with 5/18 saturated fails default 0.25 gate",
    rows: [
      ...Array.from({ length: 3 }, () => [true, true]),
      ...Array.from({ length: 2 }, () => [false, false]),
      ...Array.from({ length: 13 }, () => [true, false]),
    ],
    expectedRatio: 5 / 18,
    expectedDiscriminative: 13,
    expectedSnr: 13 / 5,
    expectedPass: false,
  },
  {
    name: "exact boundary 4/16 = 0.25 passes",
    rows: [
      ...Array.from({ length: 4 }, () => [true, true]),
      ...Array.from({ length: 12 }, () => [false, true]),
    ],
    expectedRatio: 0.25,
    expectedDiscriminative: 12,
    expectedSnr: 3,
    expectedPass: true,
  },
  {
    name: "just above boundary 5/16 fails",
    rows: [
      ...Array.from({ length: 5 }, () => [false, false]),
      ...Array.from({ length: 11 }, () => [false, true]),
    ],
    expectedRatio: 5 / 16,
    expectedDiscriminative: 11,
    expectedSnr: 11 / 5,
    expectedPass: false,
  },
])("enforces fixed reference baseline desaturation gate: $name", ({
  rows,
  expectedRatio,
  expectedDiscriminative,
  expectedSnr,
  expectedPass,
}) => {
  expect(DEFAULT_MAX_SATURATION_RATIO).toBe(0.25);
  const report = evaluateReferenceBaselineSaturation(rows);
  expect(report.discriminativeCount).toBe(expectedDiscriminative);
  expect(report.gatePassed).toBe(expectedPass);
  if (expectedRatio === null) {
    expect(report.saturationRatio).toBeNull();
    expect(report.discriminativeRatio).toBeNull();
  } else {
    expect(report.saturationRatio).toBeCloseTo(expectedRatio, 12);
    expect(report.discriminativeRatio).toBeCloseTo(1 - expectedRatio, 12);
  }
  if (expectedSnr === null) {
    expect(report.signalToNoiseRatio).toBeNull();
  } else {
    expect(report.signalToNoiseRatio).toBeCloseTo(expectedSnr, 12);
  }
});

it("keeps saturation gate invariant to candidate outcomes and rejects invalid inputs", () => {
  const referenceOutcomes = [
    ...Array.from({ length: 2 }, () => [true, true]),
    ...Array.from({ length: 2 }, () => [false, false]),
    ...Array.from({ length: 14 }, () => [true, false]),
  ];
  const baseline = referenceOutcomes.map((row) => row[0]!);
  const allPassCandidate = referenceOutcomes.map(() => true);
  const allFailCandidate = referenceOutcomes.map(() => false);

  const reportPass = evaluateBenchmarkPairWithSaturationGate({
    candidate: allPassCandidate,
    baseline,
    referenceOutcomes,
  });
  const reportFail = evaluateBenchmarkPairWithSaturationGate({
    candidate: allFailCandidate,
    baseline,
    referenceOutcomes,
  });
  expect(reportPass.saturationRatio).toBeCloseTo(4 / 18, 12);
  expect(reportFail.saturationRatio).toBeCloseTo(4 / 18, 12);
  expect(reportPass.saturationGatePassed).toBe(true);
  expect(reportFail.saturationGatePassed).toBe(true);
  expect(reportPass.pValue).not.toBe(reportFail.pValue);

  expect(() => evaluateReferenceBaselineSaturation([[true]])).toThrow(RangeError);
  expect(() => evaluateReferenceBaselineSaturation([[true, false], [true]])).toThrow(RangeError);
  expect(() =>
    evaluateReferenceBaselineSaturation([[true, false]], { maxSaturationRatio: 1.1 }),
  ).toThrow(RangeError);
  expect(() =>
    evaluateBenchmarkPairWithSaturationGate({
      candidate: [true],
      baseline: [true],
      referenceOutcomes: [],
    }),
  ).toThrow(RangeError);
});
