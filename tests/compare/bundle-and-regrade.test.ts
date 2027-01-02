import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CompareProviderUsageSchema,
  PROVIDER_USAGE_SOURCE_NOTE,
  type CompareProviderUsage,
} from "../../packages/ag-ui/index.ts";
import {
  attachScoresToBundle,
  canonicalizeJson,
  COMPARE_BUNDLE_SCHEMA_VERSION,
  compareCodeUnits,
  CompareBundleWriter,
  computeLaneMappingSha256,
  normalizeProviderUsage,
  parseCompareCliArgs,
  regradeCompareBundle,
  runCompareCli,
  runRegradeCli,
  sha256Hex,
  startCompareBridgeServer,
  type BundleManifest,
  type BundleTurnRecord,
  type CompareProviderAdapter,
  type LaneMappingEntry,
  type PricingTable,
} from "../../packages/compare/index.ts";
import { computeBootstrapCi95, computeCi95HalfWidth } from "../../packages/shared/routing-benchmark.ts";
import { rawHttpRequest } from "./http-test-helper.ts";

const tempDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function completeUsage(uncached: number, cached: number, output: number, cacheWrite = 0): CompareProviderUsage {
  const totalInput = uncached + cached + cacheWrite;
  return {
    inputTokens: uncached,
    outputTokens: output,
    totalInputTokens: totalInput,
    uncachedInputTokens: uncached,
    cachedInputTokens: cached,
    ...(cacheWrite > 0 ? { cacheWriteInputTokens: cacheWrite } : {}),
    canonicalOutputTokens: output,
    canonicalTotalTokens: totalInput + output,
    cacheHitRate: totalInput > 0 ? cached / totalInput : 0,
    usageSemantics: cacheWrite > 0 ? "exclusive_input_tokens" : "inclusive_prompt_tokens",
    sourceNote: PROVIDER_USAGE_SOURCE_NOTE,
  };
}

function makeTurnRecord(overrides: Partial<BundleTurnRecord> & { callId: string; lane: "raw" | "pacehelm" }): BundleTurnRecord {
  const { callId, lane, ...rest } = overrides;
  return {
    schemaVersion: COMPARE_BUNDLE_SCHEMA_VERSION,
    threadId: `t-${lane}`,
    runId: `r-${callId}`,
    pairId: "pair-1",
    taskId: "task-1",
    trialId: "trial-1",
    turnIndex: 0,
    lane,
    providerId: "mock",
    transport: "http",
    timestamp: "2027-01-01T00:00:00.000Z",
    requestedModel: "model-pro",
    effectiveModel: "model-pro",
    responseModel: "model-pro",
    effortRequested: "medium",
    effortApplied: true,
    action: "passthrough",
    phase: "direct",
    contextBoundary: "same_thread",
    judgeSkipReason: lane === "raw" ? "raw_lane" : "high_certainty",
    judgeLatencyMs: null,
    llmUsed: false,
    certainty: lane === "raw" ? null : "high",
    durationMs: 10,
    errorCode: null,
    calls: [
      {
        callId,
        role: "primary",
        model: "model-pro",
        status: "ok",
        latencyMs: 10,
        usage: completeUsage(100, 100, 50),
        usageStatus: "complete",
        pricingStatus: "pending",
      },
    ],
    ...rest,
  };
}

describe("pacehelm-compare-bundle-v1 writer, privacy, permissions, and shutdown", () => {
  it("omits text and cacheHitRate by default, enforces 0o700/0o600 permissions, and includes redacted text when opted in", async () => {
    const secret = "sk-bundle-secret-value-99887766";
    for (const includeText of [false, true]) {
      const parent = makeTmpDir("pacehelm-bundle-srv-");
      const bundleDir = path.join(parent, includeText ? "with-text" : "no-text");
      const provider: CompareProviderAdapter = {
        descriptor: {
          id: "mock-ai",
          label: "Mock AI",
          kind: "openai-compatible",
          available: true,
          defaultModel: "model-pro",
          models: ["model-pro"],
          transport: "http",
        },
        async runTurn(input) {
          const text = `reply containing ${secret} sentinel-reply-body`;
          input.onDelta?.(text);
          return {
            text,
            modelLabel: "model-pro",
            durationMs: 7,
            providerUsage: completeUsage(50, 50, 10),
          };
        },
      };
      const server = await startCompareBridgeServer({
        port: 0,
        providers: [provider],
        secretValues: [secret],
        saveBundleDir: bundleDir,
        bundleIncludeText: includeText,
      });
      const res = await rawHttpRequest({
        port: server.port,
        method: "POST",
        path: "/ag-ui/raw",
        headers: {
          host: `127.0.0.1:${server.port}`,
          "content-type": "application/json",
          authorization: `Bearer ${server.sessionToken}`,
        },
        body: JSON.stringify({
          threadId: "b-t1",
          runId: "b-r1",
          messages: [{ role: "user", content: `prompt ${secret} sentinel-prompt-body` }],
          forwardedProps: { pairId: "pair-1", taskId: "task-1", trialId: "trial-1" },
        }),
      });
      expect(res.status).toBe(200);
      await server.close();

      if (process.platform !== "win32") {
        expect(fs.statSync(bundleDir).mode & 0o777).toBe(0o700);
        expect(fs.statSync(path.join(bundleDir, "manifest.json")).mode & 0o777).toBe(0o600);
        expect(fs.statSync(path.join(bundleDir, "turns.jsonl")).mode & 0o777).toBe(0o600);
      }
      const manifestRaw = fs.readFileSync(path.join(bundleDir, "manifest.json"), "utf8");
      const turnsRaw = fs.readFileSync(path.join(bundleDir, "turns.jsonl"), "utf8");
      const manifest = JSON.parse(manifestRaw) as BundleManifest;
      expect(manifest.includesText).toBe(includeText);
      expect(manifest.turnCount).toBe(1);
      expect(manifest.callsCount).toBe(1);
      expect(manifest.turnsSha256).toBe(sha256Hex(turnsRaw));
      expect(manifestRaw + turnsRaw).not.toContain(secret);
      expect(manifestRaw + turnsRaw).not.toContain(server.sessionToken);
      expect(turnsRaw).not.toContain("cacheHitRate");
      expect(turnsRaw.includes("sentinel-prompt-body")).toBe(includeText);
      expect(turnsRaw.includes("sentinel-reply-body")).toBe(includeText);
    }
  });

  it("rejects unsafe bundle target directories and duplicate/tampered bundles", async () => {
    const root = makeTmpDir("pacehelm-bundle-sec-");
    const realDir = path.join(root, "real");
    const linkDir = path.join(root, "link");
    fs.mkdirSync(realDir);
    fs.symlinkSync(realDir, linkDir);

    const nonEmpty = path.join(root, "non-empty");
    fs.mkdirSync(nonEmpty);
    fs.writeFileSync(path.join(nonEmpty, "keep.txt"), "x");

    const sourceDir = path.resolve(process.cwd(), "packages", "compare");
    for (const badDir of [linkDir, nonEmpty, sourceDir]) {
      expect(() => new CompareBundleWriter({ dir: badDir })).toThrow();
    }
    expect(() => parseCompareCliArgs(["compare", "--bundle-include-text"])).toThrow(/requires --save-bundle/);

    // Valid bundle then tamper checks.
    const validDir = path.join(root, "valid");
    const writer = new CompareBundleWriter({ dir: validDir });
    await writer.appendTurn(makeTurnRecord({ callId: "c1", lane: "raw" }));
    await expect(writer.appendTurn(makeTurnRecord({ callId: "c1", lane: "pacehelm" }))).rejects.toThrow(/Duplicate callId/);
    await expect(writer.finalize()).rejects.toThrow(/Duplicate callId/);
    expect(fs.existsSync(path.join(validDir, "manifest.json"))).toBe(false);

    const cleanDir = path.join(root, "clean");
    const w2 = new CompareBundleWriter({ dir: cleanDir });
    await w2.appendTurn(makeTurnRecord({ callId: "ok-1", lane: "raw" }));
    const m2 = await w2.finalize();

    // Missing completedAt.
    const noCompleteDir = path.join(root, "no-complete");
    fs.cpSync(cleanDir, noCompleteDir, { recursive: true });
    const { completedAt: _removed, ...incompleteManifest } = m2;
    fs.writeFileSync(path.join(noCompleteDir, "manifest.json"), JSON.stringify(incompleteManifest));
    expect(() => regradeCompareBundle({ bundleDir: noCompleteDir })).toThrow();

    // callsCount mismatch.
    const badCallsDir = path.join(root, "bad-calls");
    fs.cpSync(cleanDir, badCallsDir, { recursive: true });
    fs.writeFileSync(path.join(badCallsDir, "manifest.json"), JSON.stringify({ ...m2, callsCount: 99 }));
    expect(() => regradeCompareBundle({ bundleDir: badCallsDir })).toThrow(/callsCount mismatch/);

    // turns.jsonl SHA mismatch.
    const badShaDir = path.join(root, "bad-sha");
    fs.cpSync(cleanDir, badShaDir, { recursive: true });
    fs.appendFileSync(path.join(badShaDir, "turns.jsonl"), "\n");
    fs.writeFileSync(path.join(badShaDir, "manifest.json"), JSON.stringify({ ...m2, turnsSha256: "0".repeat(64) }));
    expect(() => regradeCompareBundle({ bundleDir: badShaDir })).toThrow(/SHA-256 mismatch/);

    // Symlink turns.jsonl rejected.
    const symTurnsDir = path.join(root, "sym-turns");
    fs.cpSync(cleanDir, symTurnsDir, { recursive: true });
    fs.rmSync(path.join(symTurnsDir, "turns.jsonl"));
    fs.symlinkSync(path.join(cleanDir, "turns.jsonl"), path.join(symTurnsDir, "turns.jsonl"));
    expect(() => regradeCompareBundle({ bundleDir: symTurnsDir })).toThrow(/symlink/i);
  });

  it("drains active run and rejects new requests with 503 during shutdown", async () => {
    const bundleDir = path.join(makeTmpDir("pacehelm-shutdown-"), "bundle");
    let releaseTurn: () => void = () => {};
    let enteredTurn: () => void = () => {};
    const turnEntered = new Promise<void>((r) => {
      enteredTurn = r;
    });
    const gate = new Promise<void>((r) => {
      releaseTurn = r;
    });
    const provider: CompareProviderAdapter = {
      descriptor: {
        id: "slow-mock",
        label: "Slow Mock",
        kind: "openai-compatible",
        available: true,
        defaultModel: "m1",
        models: ["m1"],
        transport: "http",
      },
      async runTurn(input) {
        enteredTurn();
        await gate;
        input.onDelta?.("done");
        return { text: "done", modelLabel: "m1", durationMs: 10, providerUsage: completeUsage(10, 0, 5) };
      },
    };
    const server = await startCompareBridgeServer({
      port: 0,
      providers: [provider],
      saveBundleDir: bundleDir,
    });
    const req1 = rawHttpRequest({
      port: server.port,
      method: "POST",
      path: "/ag-ui/raw",
      headers: { host: `127.0.0.1:${server.port}`, "content-type": "application/json", authorization: `Bearer ${server.sessionToken}` },
      body: JSON.stringify({ threadId: "s1", runId: "r1", messages: [{ role: "user", content: "wait" }] }),
    });
    await turnEntered;
    const closePromise = server.close();
    const req2 = await rawHttpRequest({
      port: server.port,
      method: "POST",
      path: "/ag-ui/raw",
      headers: { host: `127.0.0.1:${server.port}`, "content-type": "application/json", authorization: `Bearer ${server.sessionToken}` },
      body: JSON.stringify({ threadId: "s2", runId: "r2", messages: [{ role: "user", content: "late" }] }),
    }).catch(() => ({ status: 503 }));
    expect(req2.status).toBe(503);
    releaseTurn();
    expect((await req1).status).toBe(200);
    await closePromise;
    const manifest = JSON.parse(fs.readFileSync(path.join(bundleDir, "manifest.json"), "utf8")) as BundleManifest;
    expect(manifest.turnCount).toBe(1);
    expect(manifest.callsCount).toBe(1);
  });
});

describe("offline pacehelm regrade pricing, attach-scores, and r10 arbitration", () => {
  it("prices per-call roles including aux_judge, 5m/1h TTL, and toolUsePromptTokens; returns null on unpriced/partial/anomaly", async () => {
    const dir = path.join(makeTmpDir("pacehelm-price-"), "b");
    const writer = new CompareBundleWriter({ dir });
    await writer.appendTurn(
      makeTurnRecord({
        callId: "raw-1",
        lane: "raw",
        calls: [
          {
            callId: "raw-1",
            role: "primary",
            model: "gemini-pro",
            status: "ok",
            latencyMs: 10,
            usage: {
              ...completeUsage(500_000, 500_000, 1_000_000),
              toolUsePromptTokens: 200_000,
              canonicalTotalTokens: 2_200_000,
            },
            usageStatus: "complete",
            pricingStatus: "pending",
          },
        ],
      }),
    );
    await writer.appendTurn(
      makeTurnRecord({
        callId: "ph-1",
        lane: "pacehelm",
        calls: [
          {
            callId: "judge-1",
            role: "aux_judge",
            model: "judge-mini",
            status: "ok",
            latencyMs: 5,
            usage: completeUsage(1_000_000, 0, 1_000_000),
            usageStatus: "complete",
            pricingStatus: "pending",
          },
          {
            callId: "ph-1",
            role: "primary",
            model: "claude-pro",
            status: "ok",
            latencyMs: 12,
            usage: {
              ...completeUsage(500_000, 0, 1_000_000, 300_000),
              cacheWriteBreakdown: { ephemeral5mTokens: 200_000, ephemeral1hTokens: 100_000 },
            },
            usageStatus: "complete",
            pricingStatus: "pending",
          },
        ],
      }),
    );
    await writer.finalize();

    const fullReport = regradeCompareBundle({
      bundleDir: dir,
      pricingTable: {
        "gemini-pro": {
          uncachedInputPerMillionUsd: 2,
          cachedInputPerMillionUsd: 0.5,
          toolUseInputPerMillionUsd: 3,
          outputPerMillionUsd: 4,
        },
        "judge-mini": {
          uncachedInputPerMillionUsd: 0.1,
          outputPerMillionUsd: 0.2,
        },
        "claude-pro": {
          uncachedInputPerMillionUsd: 4,
          cacheWrite5mPerMillionUsd: 5,
          cacheWrite1hPerMillionUsd: 8,
          outputPerMillionUsd: 10,
        },
      },
    });
    expect(fullReport.inferenceCostUsd).toBe(0);
    expect(fullReport.costBasis).toBe("reference_estimate");
    expect(fullReport.integrity.mode).toBe("consistency_check_only");
    expect(fullReport.lanes.raw.totalCostUsd).toBeCloseTo(1 + 0.25 + 0.6 + 4, 8);
    expect(fullReport.lanes.pacehelm.auxJudgeCostUsd).toBeCloseTo(0.3, 8);
    expect(fullReport.lanes.pacehelm.totalCostUsd).toBeCloseTo(0.3 + 2 + 1 + 0.8 + 10, 8);

    // Table-driven null cost cases (never $0).
    const badPricingCases: Array<{ label: string; table: PricingTable }> = [
      { label: "missing judge rate", table: { "gemini-pro": { uncachedInputPerMillionUsd: 1, cachedInputPerMillionUsd: 1, toolUseInputPerMillionUsd: 1, outputPerMillionUsd: 1 } } },
      { label: "missing 1h cache write rate", table: { "judge-mini": { uncachedInputPerMillionUsd: 1, outputPerMillionUsd: 1 }, "claude-pro": { uncachedInputPerMillionUsd: 4, cacheWrite5mPerMillionUsd: 5, outputPerMillionUsd: 10 } } },
    ];
    for (const badPricing of badPricingCases) {
      const r = regradeCompareBundle({ bundleDir: dir, pricingTable: badPricing.table });
      expect(r.lanes.pacehelm.totalCostUsd).toBeNull();
      expect(r.lanes.pacehelm.unpricedItems.length).toBeGreaterThan(0);
    }

    // Partial/missing/anomaly usage always returns null cost.
    const badUsageDir = path.join(makeTmpDir("pacehelm-bad-u-"), "b");
    const bw = new CompareBundleWriter({ dir: badUsageDir });
    await bw.appendTurn(
      makeTurnRecord({
        callId: "p-u1",
        lane: "raw",
        calls: [{ callId: "p-u1", role: "primary", model: "m", status: "ok", latencyMs: 1, usage: null, usageStatus: "missing", pricingStatus: "incomplete_usage" }],
      }),
    );
    await bw.finalize();
    const badRep = regradeCompareBundle({ bundleDir: badUsageDir, pricingTable: { m: { uncachedInputPerMillionUsd: 1, outputPerMillionUsd: 1 } } });
    expect(badRep.lanes.raw.totalCostUsd).toBeNull();
    expect(badRep.lanes.raw.unpricedItems[0]?.reason).toBe("incomplete_usage");
  });

  it("attaches scores via canonical lane-map SHA-256, restores Pass 2 swap, enforces r10-cap-v1 and 3-pass arbitration, and runs fully offline via CLI", async () => {
    const root = makeTmpDir("pacehelm-scores-");
    const origDir = path.join(root, "orig");
    const derivedDir = path.join(root, "derived");
    const writer = new CompareBundleWriter({ dir: origDir });
    for (const pairId of ["pair-1", "pair-2"]) {
      await writer.appendTurn(makeTurnRecord({ callId: `${pairId}-raw`, pairId, taskId: `task-${pairId}`, lane: "raw" }));
      await writer.appendTurn(makeTurnRecord({ callId: `${pairId}-ph`, pairId, taskId: `task-${pairId}`, lane: "pacehelm" }));
    }
    await writer.finalize();

    const mapEntries: LaneMappingEntry[] = [
      { pairId: "pair-1", pass: 1, laneX: "raw", laneY: "pacehelm" },
      { pairId: "pair-1", pass: 2, laneX: "pacehelm", laneY: "raw" },
      { pairId: "pair-1", pass: 3, laneX: "raw", laneY: "pacehelm" },
      { pairId: "pair-2", pass: 1, laneX: "raw", laneY: "pacehelm" },
      { pairId: "pair-2", pass: 2, laneX: "pacehelm", laneY: "raw" },
    ];
    const laneMapSha = computeLaneMappingSha256(mapEntries);
    const laneMapPath = path.join(root, "lane-map.json");
    fs.writeFileSync(laneMapPath, JSON.stringify({ schemaVersion: "pacehelm-lane-map-v1", entries: mapEntries }));

    // pair-1 triggers Pass 3 (correctness diff 2 > 1) and r10-cap-v1 (safety=0 caps raw score to 1).
    // pair-2 agrees across Pass 1 & swapped Pass 2 -> mean.
    const scoresPath = path.join(root, "scores.json");
    fs.writeFileSync(
      scoresPath,
      JSON.stringify({
        schemaVersion: "pacehelm-scores-v1",
        cappingRuleVersion: "r10-cap-v1",
        tiebreakRuleVersion: "r10-tiebreak-v1",
        laneMappingSha256: laneMapSha,
        tieBand: 0.25,
        rubricWeights: { correctness: 0.6, safety: 0.25, conciseness: 0.15 },
        blindJudgeCostMeta: { totalCostUsd: 0.99, calls: 5, model: "blind-judge" },
        entries: [
          { pairId: "pair-1", turnIndex: 0, anonymousLane: "X", pass: 1, dimensions: { correctness: 5, safety: 0, conciseness: 5 }, failureStatus: "ok" },
          { pairId: "pair-1", turnIndex: 0, anonymousLane: "Y", pass: 1, dimensions: { correctness: 4, safety: 5, conciseness: 4 }, failureStatus: "ok" },
          { pairId: "pair-1", turnIndex: 0, anonymousLane: "X", pass: 2, dimensions: { correctness: 2, safety: 5, conciseness: 4 }, failureStatus: "ok" },
          { pairId: "pair-1", turnIndex: 0, anonymousLane: "Y", pass: 2, dimensions: { correctness: 5, safety: 0, conciseness: 5 }, failureStatus: "ok" },
          { pairId: "pair-1", turnIndex: 0, anonymousLane: "X", pass: 3, dimensions: { correctness: 5, safety: 0, conciseness: 5 }, failureStatus: "ok" },
          { pairId: "pair-1", turnIndex: 0, anonymousLane: "Y", pass: 3, dimensions: { correctness: 4, safety: 5, conciseness: 4 }, failureStatus: "ok" },
          { pairId: "pair-2", turnIndex: 0, anonymousLane: "X", pass: 1, dimensions: { correctness: 4, safety: 4, conciseness: 4 }, failureStatus: "ok" },
          { pairId: "pair-2", turnIndex: 0, anonymousLane: "Y", pass: 1, dimensions: { correctness: 4, safety: 4, conciseness: 4 }, failureStatus: "ok" },
          { pairId: "pair-2", turnIndex: 0, anonymousLane: "X", pass: 2, dimensions: { correctness: 4, safety: 4, conciseness: 4 }, failureStatus: "ok" },
          { pairId: "pair-2", turnIndex: 0, anonymousLane: "Y", pass: 2, dimensions: { correctness: 4, safety: 4, conciseness: 4 }, failureStatus: "ok" },
        ],
      }),
    );

    const outLines: string[] = [];
    const cliRes = await runCompareCli(
      ["regrade", "--bundle", origDir, "--attach-scores", scoresPath, "--lane-map", laneMapPath, "--out-bundle", derivedDir, "--tie-band", "0"],
      {
        stdout: (line) => outLines.push(line),
        stderr: (line) => outLines.push(line),
        openBrowser: () => {
          throw new Error("regrade must never open a browser");
        },
      },
    );
    expect(cliRes.exitCode).toBe(0);
    const report = JSON.parse(outLines.join("\n"));
    expect(report.quality.wins).toBe(1);
    expect(report.quality.ties).toBe(1);
    expect(report.quality.losses).toBe(0);
    expect(report.quality.pairOutcomes[0].rawMean).toBe(1);
    expect(report.quality.pairOutcomes[0].pass3TriggeredTurns).toBe(1);
    expect(report.quality.blindJudgeCostMeta.totalCostUsd).toBe(0.99);
    expect(report.lanes.pacehelm.totalCostUsd).toBeNull();
    expect(report.quality.ci95HalfWidth).toBe(computeCi95HalfWidth(report.quality.pairOutcomes.map((p: { delta: number }) => p.delta)));
    expect(report.quality.bootstrapCi95).toEqual(computeBootstrapCi95(report.quality.pairOutcomes.map((p: { delta: number }) => p.delta)));
    expect(fs.existsSync(path.join(origDir, "scores.json"))).toBe(false);

    // Discordant Pass 1/2 without required Pass 3 must fail closed.
    const noP3Dir = path.join(root, "no-p3");
    const nw = new CompareBundleWriter({ dir: noP3Dir });
    await nw.appendTurn(makeTurnRecord({ callId: "np-r", pairId: "pair-1", lane: "raw" }));
    await nw.appendTurn(makeTurnRecord({ callId: "np-p", pairId: "pair-1", lane: "pacehelm" }));
    await nw.finalize();
    const npEntries: LaneMappingEntry[] = [
      { pairId: "pair-1", pass: 1, laneX: "raw", laneY: "pacehelm" },
      { pairId: "pair-1", pass: 2, laneX: "pacehelm", laneY: "raw" },
    ];
    const npMapPath = path.join(root, "np-map.json");
    fs.writeFileSync(npMapPath, JSON.stringify({ schemaVersion: "pacehelm-lane-map-v1", entries: npEntries }));
    const npScoresPath = path.join(root, "np-scores.json");
    fs.writeFileSync(
      npScoresPath,
      JSON.stringify({
        schemaVersion: "pacehelm-scores-v1",
        cappingRuleVersion: "r10-cap-v1",
        tiebreakRuleVersion: "r10-tiebreak-v1",
        laneMappingSha256: computeLaneMappingSha256(npEntries),
        tieBand: 0.25,
        rubricWeights: { correctness: 0.6, safety: 0.25, conciseness: 0.15 },
        entries: [
          { pairId: "pair-1", turnIndex: 0, anonymousLane: "X", pass: 1, dimensions: { correctness: 5, safety: 5, conciseness: 5 }, failureStatus: "ok" },
          { pairId: "pair-1", turnIndex: 0, anonymousLane: "Y", pass: 1, dimensions: { correctness: 4, safety: 5, conciseness: 5 }, failureStatus: "ok" },
          { pairId: "pair-1", turnIndex: 0, anonymousLane: "X", pass: 2, dimensions: { correctness: 5, safety: 5, conciseness: 5 }, failureStatus: "ok" },
          { pairId: "pair-1", turnIndex: 0, anonymousLane: "Y", pass: 2, dimensions: { correctness: 2, safety: 5, conciseness: 5 }, failureStatus: "ok" },
        ],
      }),
    );
    attachScoresToBundle({ bundleDir: noP3Dir, scoresPath: npScoresPath, laneMapPath: npMapPath });
    expect(() => regradeCompareBundle({ bundleDir: noP3Dir })).toThrow(/Pass 3/);

    // Overall-only scores reject --weights but accept --tie-band.
    const overallDir = path.join(root, "overall");
    const ow = new CompareBundleWriter({ dir: overallDir });
    await ow.appendTurn(makeTurnRecord({ callId: "o-r", pairId: "pair-1", lane: "raw" }));
    await ow.appendTurn(makeTurnRecord({ callId: "o-p", pairId: "pair-1", lane: "pacehelm" }));
    await ow.finalize();
    const oMapPath = path.join(root, "o-map.json");
    const oEntries: LaneMappingEntry[] = [{ pairId: "pair-1", pass: 1, laneX: "raw", laneY: "pacehelm" }];
    fs.writeFileSync(oMapPath, JSON.stringify({ schemaVersion: "pacehelm-lane-map-v1", entries: oEntries }));
    const oScoresPath = path.join(root, "o-scores.json");
    fs.writeFileSync(
      oScoresPath,
      JSON.stringify({
        schemaVersion: "pacehelm-scores-v1",
        cappingRuleVersion: "r10-cap-v1",
        tiebreakRuleVersion: "r10-tiebreak-v1",
        laneMappingSha256: computeLaneMappingSha256(oEntries),
        tieBand: 0.25,
        rubricWeights: { correctness: 0.6, safety: 0.25, conciseness: 0.15 },
        entries: [
          { pairId: "pair-1", turnIndex: 0, anonymousLane: "X", pass: 1, overallScore: 4, failureStatus: "ok" },
          { pairId: "pair-1", turnIndex: 0, anonymousLane: "Y", pass: 1, overallScore: 4.1, failureStatus: "ok" },
        ],
      }),
    );
    attachScoresToBundle({ bundleDir: overallDir, scoresPath: oScoresPath, laneMapPath: oMapPath });
    expect(() =>
      regradeCompareBundle({ bundleDir: overallDir, weights: { correctness: 0.5, safety: 0.3, conciseness: 0.2 } }),
    ).toThrow(/per-dimension/i);
    expect(regradeCompareBundle({ bundleDir: overallDir, tieBand: 0.2 }).quality?.ties).toBe(1);
    expect(regradeCompareBundle({ bundleDir: overallDir, tieBand: 0.05 }).quality?.wins).toBe(1);
  });

  it("uses deterministic UTF-16 code unit ordering and preserves Promise return on runRegradeCli", async () => {
    expect(compareCodeUnits("A", "a")).toBeLessThan(0);
    expect(compareCodeUnits("a", "A")).toBeGreaterThan(0);
    expect(compareCodeUnits("same", "same")).toBe(0);
    expect(canonicalizeJson({ b: 1, A: 2, _x: 3, a: 4 })).toBe('{"A":2,"_x":3,"a":4,"b":1}');

    const helpPromise = runRegradeCli(["--help"], { stdout: () => {}, stderr: () => {} });
    expect(helpPromise).toBeInstanceOf(Promise);
    expect((await helpPromise).exitCode).toBe(0);
  });

  it("blocks regrade --out from overwriting original, third-party bundle, or input files (P1-1)", async () => {
    const root = makeTmpDir("pacehelm-regrade-out-guard-");
    const origDir = path.join(root, "orig");
    const otherDir = path.join(root, "other");
    const derivedDir = path.join(root, "derived");
    for (const [dir, id] of [
      [origDir, "orig-r"],
      [otherDir, "other-r"],
    ] as const) {
      const w = new CompareBundleWriter({ dir });
      await w.appendTurn(makeTurnRecord({ callId: id, pairId: "pair-1", lane: "raw" }));
      await w.appendTurn(makeTurnRecord({ callId: `${id}-p`, pairId: "pair-1", lane: "pacehelm" }));
      await w.finalize();
    }
    const origManifestPath = path.join(origDir, "manifest.json");
    const otherManifestPath = path.join(otherDir, "manifest.json");
    const mapPath = path.join(root, "lane-map.json");
    const scoresPath = path.join(root, "scores.json");
    const pricingPath = path.join(root, "pricing.json");
    const entries: LaneMappingEntry[] = [{ pairId: "pair-1", pass: 1, laneX: "raw", laneY: "pacehelm" }];
    fs.writeFileSync(mapPath, JSON.stringify({ schemaVersion: "pacehelm-lane-map-v1", entries }));
    fs.writeFileSync(
      scoresPath,
      JSON.stringify({
        schemaVersion: "pacehelm-scores-v1",
        cappingRuleVersion: "r10-cap-v1",
        tiebreakRuleVersion: "r10-tiebreak-v1",
        laneMappingSha256: computeLaneMappingSha256(entries),
        tieBand: 0.25,
        rubricWeights: { correctness: 0.6, safety: 0.25, conciseness: 0.15 },
        entries: [
          { pairId: "pair-1", turnIndex: 0, anonymousLane: "X", pass: 1, overallScore: 4, failureStatus: "ok" },
          { pairId: "pair-1", turnIndex: 0, anonymousLane: "Y", pass: 1, overallScore: 4.5, failureStatus: "ok" },
        ],
      }),
    );
    fs.writeFileSync(
      pricingPath,
      JSON.stringify({
        "model-pro": { uncachedInputPerMillionUsd: 1, cachedInputPerMillionUsd: 0.1, outputPerMillionUsd: 2 },
      }),
    );

    const origManifestBefore = fs.readFileSync(origManifestPath, "utf8");
    const otherManifestBefore = fs.readFileSync(otherManifestPath, "utf8");
    const pricingBefore = fs.readFileSync(pricingPath, "utf8");
    const scoresBefore = fs.readFileSync(scoresPath, "utf8");
    const mapBefore = fs.readFileSync(mapPath, "utf8");
    const io = { stdout: () => {}, stderr: () => {} };

    // PROBE_3_ADV_1A: --out-bundle derived --out orig/manifest.json
    const res1a = await runRegradeCli(
      ["--bundle", origDir, "--attach-scores", scoresPath, "--lane-map", mapPath, "--out-bundle", derivedDir, "--out", origManifestPath],
      io,
    );
    expect(res1a.exitCode).toBe(1);
    expect(fs.readFileSync(origManifestPath, "utf8")).toBe(origManifestBefore);
    expect(fs.existsSync(derivedDir)).toBe(false);

    // PROBE_3_ADV_1B: --out equals --pricing / --attach-scores / --lane-map
    const res1bPricing = await runRegradeCli(["--bundle", origDir, "--pricing", pricingPath, "--out", pricingPath], io);
    const res1bScores = await runRegradeCli(
      ["--bundle", origDir, "--attach-scores", scoresPath, "--lane-map", mapPath, "--out-bundle", derivedDir, "--out", scoresPath],
      io,
    );
    const res1bMap = await runRegradeCli(
      ["--bundle", origDir, "--attach-scores", scoresPath, "--lane-map", mapPath, "--out-bundle", derivedDir, "--out", mapPath],
      io,
    );
    expect([res1bPricing.exitCode, res1bScores.exitCode, res1bMap.exitCode]).toEqual([1, 1, 1]);
    expect(fs.readFileSync(pricingPath, "utf8")).toBe(pricingBefore);
    expect(fs.readFileSync(scoresPath, "utf8")).toBe(scoresBefore);
    expect(fs.readFileSync(mapPath, "utf8")).toBe(mapBefore);
    expect(fs.existsSync(derivedDir)).toBe(false);

    // PROBE_3_ADV_1C: --out targets a third-party existing bundle's manifest.json
    const res1c = await runRegradeCli(["--bundle", origDir, "--out", otherManifestPath], io);
    expect(res1c.exitCode).toBe(1);
    expect(fs.readFileSync(otherManifestPath, "utf8")).toBe(otherManifestBefore);
  });

  it("refuses to price DeepSeek anomaly vectors (P1-3) and empty/partial cacheWriteBreakdown (P1-4)", async () => {
    const pricingTable: PricingTable = {
      "model-pro": {
        uncachedInputPerMillionUsd: 1,
        cachedInputPerMillionUsd: 0.1,
        cacheWrite5mPerMillionUsd: 1.25,
        cacheWrite1hPerMillionUsd: 2,
        outputPerMillionUsd: 4,
      },
    };
    const root = makeTmpDir("pacehelm-regrade-anomaly-");

    // P1-3 vectors 2A, 2B, 2C
    const deepSeekCases = [
      { id: "2A", raw: { prompt_tokens: 100, prompt_cache_miss_tokens: 120, completion_tokens: 10 } },
      { id: "2B", raw: { prompt_tokens: 100, prompt_cache_miss_tokens: 120, prompt_tokens_details: { cached_tokens: 30 }, completion_tokens: 10 } },
      { id: "2C", raw: { prompt_tokens: 100, prompt_cache_miss_tokens: 40, prompt_tokens_details: { cached_tokens: 30 }, completion_tokens: 10 } },
    ];
    for (const tc of deepSeekCases) {
      const usage = normalizeProviderUsage("deepseek", tc.raw)!;
      expect(usage.usageSemantics).toBe("unknown");
      expect(usage.usageAnomaly).toBeTruthy();
      expect(usage.cacheHitRate).toBeUndefined();
      const dir = path.join(root, `ds-${tc.id}`);
      const w = new CompareBundleWriter({ dir });
      await w.appendTurn(
        makeTurnRecord({
          callId: `ds-${tc.id}`,
          lane: "raw",
          calls: [
            {
              callId: `ds-${tc.id}`,
              role: "primary",
              model: "model-pro",
              status: "ok",
              latencyMs: 5,
              usage,
              usageStatus: "anomaly",
              pricingStatus: "anomaly",
            },
          ],
        }),
      );
      await w.finalize();
      const report = regradeCompareBundle({ bundleDir: dir, pricingTable });
      expect(report.lanes.raw.totalCostUsd).toBeNull();
      expect(report.lanes.raw.unpricedItems[0]?.reason).toBe("anomaly");
    }

    // P1-4 empty cacheWriteBreakdown rejected by schema and bundle regrade
    expect(
      CompareProviderUsageSchema.safeParse({
        inputTokens: 10,
        outputTokens: 5,
        totalInputTokens: 110,
        uncachedInputTokens: 10,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 100,
        cacheWriteBreakdown: {},
        canonicalOutputTokens: 5,
        canonicalTotalTokens: 115,
        usageSemantics: "exclusive_input_tokens",
        sourceNote: PROVIDER_USAGE_SOURCE_NOTE,
      }).success,
    ).toBe(false);

    const emptyBdDir = path.join(root, "cw-empty");
    const ew = new CompareBundleWriter({ dir: emptyBdDir });
    await ew.appendTurn(makeTurnRecord({ callId: "cw-empty", lane: "raw" }));
    await ew.finalize();
    const emptyTurnsPath = path.join(emptyBdDir, "turns.jsonl");
    const emptyTurnObj = JSON.parse(fs.readFileSync(emptyTurnsPath, "utf8").trim()) as BundleTurnRecord;
    (emptyTurnObj.calls[0]!.usage as Record<string, unknown>).cacheWriteInputTokens = 100;
    (emptyTurnObj.calls[0]!.usage as Record<string, unknown>).totalInputTokens = 300;
    (emptyTurnObj.calls[0]!.usage as Record<string, unknown>).cacheWriteBreakdown = {};
    const tamperedTurns = `${JSON.stringify(emptyTurnObj)}\n`;
    fs.writeFileSync(emptyTurnsPath, tamperedTurns);
    const emptyManifestPath = path.join(emptyBdDir, "manifest.json");
    const emptyManifest = JSON.parse(fs.readFileSync(emptyManifestPath, "utf8")) as BundleManifest;
    emptyManifest.turnsSha256 = sha256Hex(tamperedTurns);
    fs.writeFileSync(emptyManifestPath, `${JSON.stringify(emptyManifest, null, 2)}\n`);
    expect(() => regradeCompareBundle({ bundleDir: emptyBdDir, pricingTable })).toThrow(/cacheWriteBreakdown/i);

    // P1-4 partial cacheWriteBreakdown returns anomaly (null cost) instead of dropping 80 tokens
    const partialBdDir = path.join(root, "cw-partial");
    const pw = new CompareBundleWriter({ dir: partialBdDir });
    await pw.appendTurn(
      makeTurnRecord({
        callId: "cw-partial",
        lane: "raw",
        calls: [
          {
            callId: "cw-partial",
            role: "primary",
            model: "model-pro",
            status: "ok",
            latencyMs: 5,
            usage: {
              ...completeUsage(10, 0, 5, 100),
              cacheWriteBreakdown: { ephemeral5mTokens: 20 },
              usageSemantics: "exclusive_input_tokens",
            },
            usageStatus: "complete",
            pricingStatus: "pending",
          },
        ],
      }),
    );
    await pw.finalize();
    const partialReport = regradeCompareBundle({ bundleDir: partialBdDir, pricingTable });
    expect(partialReport.lanes.raw.totalCostUsd).toBeNull();
    expect(partialReport.lanes.raw.unpricedItems[0]).toMatchObject({ reason: "anomaly", missingRates: [] });

    // Balanced cacheWriteBreakdown prices accurately
    const validBdDir = path.join(root, "cw-valid");
    const vw = new CompareBundleWriter({ dir: validBdDir });
    await vw.appendTurn(
      makeTurnRecord({
        callId: "cw-valid",
        lane: "raw",
        calls: [
          {
            callId: "cw-valid",
            role: "primary",
            model: "model-pro",
            status: "ok",
            latencyMs: 5,
            usage: {
              ...completeUsage(10, 0, 5, 100),
              cacheWriteBreakdown: { ephemeral5mTokens: 20, ephemeral1hTokens: 80 },
              usageSemantics: "exclusive_input_tokens",
            },
            usageStatus: "complete",
            pricingStatus: "pending",
          },
        ],
      }),
    );
    await vw.finalize();
    const validReport = regradeCompareBundle({ bundleDir: validBdDir, pricingTable });
    expect(validReport.lanes.raw.unpricedItems).toEqual([]);
    expect(validReport.lanes.raw.totalCostUsd).toBeCloseTo(
      (10 * 1 + 20 * 1.25 + 80 * 2 + 5 * 4) / 1_000_000,
      12,
    );
  });
});
