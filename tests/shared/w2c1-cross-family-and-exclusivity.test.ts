import { describe, expect, it } from "vitest";
import {
  AutoRouteDecisionSchema,
  CAPABILITY_DOMAINS,
  DEFAULT_HARNESS_POLICY,
  HarnessCapabilitiesResponseSchema,
  HarnessDecideResponseSchema,
  HarnessPolicyBundleSchema,
  TurnExecutionPolicySchema,
  assessCacheHitRatio,
  computeCacheHitRatio,
  evaluateCachePrefixGuard,
  evaluateTurnExecutionPolicy,
  filterByExclusivityGroup,
  rankLogicalModels,
  resolveAllowSameGroupSwitch,
  resolveOrchestrationPolicy,
  scoreRouteCandidates,
  selectCascadeEscalationPolicy,
  verifyFinalRouteSelection,
  type HarnessPolicyBundle,
  type LogicalModelRankingCandidateInput,
  type OrchestrationBoundary,
  type RouteCandidate,
} from "../../packages/shared/index.ts";

describe("PR-W2C-1 shared red-team matrix (MB-01..MB-05)", () => {
  it.each([
    { strategy: "balanced" as const, expectedDefaultWeight: 0.15 },
    { strategy: "quality" as const, expectedDefaultWeight: 0.15 },
    { strategy: "speed" as const, expectedDefaultWeight: 0.05 },
  ])(
    "MB-01: blends capability affinities with neutral 0.5 default, degrades to bit-identical when taskDomain/priors absent ($strategy)",
    ({ strategy, expectedDefaultWeight }) => {
      expect(CAPABILITY_DOMAINS).toEqual([
        "general",
        "code_edit",
        "deep_reasoning",
        "long_context",
        "multimodal_vision",
        "frontend_ui",
        "audit_review",
        "fast_qa",
      ]);

      const baseModels: LogicalModelRankingCandidateInput[] = [
        {
          model: {
            canonicalModelId: "model-alpha",
            modelFamily: "family-alpha",
            tier: "balanced",
            baselineRelativeCost: 0.5,
          },
          prior: { qualityScore: 0.8, ttftMs: 1_000, durationMs: 8_000, costScore: 0.7 },
        },
        {
          model: {
            canonicalModelId: "model-beta",
            modelFamily: "family-beta",
            tier: "balanced",
            baselineRelativeCost: 0.5,
          },
          prior: { qualityScore: 0.8, ttftMs: 1_000, durationMs: 8_000, costScore: 0.7 },
        },
      ];

      const withoutDomain = rankLogicalModels({ models: baseModels, strategy, difficulty: "standard" });
      const withDomainNoPriors = rankLogicalModels({
        models: baseModels,
        strategy,
        difficulty: "standard",
        taskDomain: "code_edit",
      });
      expect(withDomainNoPriors.ranked.map((r) => r.score.modelLayerScore)).toEqual(
        withoutDomain.ranked.map((r) => r.score.modelLayerScore),
      );
      expect(withDomainNoPriors.ranked[0]?.score.components.affinityFit).toBeUndefined();

      const withAffinity: LogicalModelRankingCandidateInput[] = [
        {
          ...baseModels[0]!,
          model: { ...baseModels[0]!.model, capabilityAffinities: { code_edit: 1 } },
        },
        {
          ...baseModels[1]!,
          // Missing prior defaults neutrally to 0.5
          model: { ...baseModels[1]!.model },
        },
      ];
      const rankedAff = rankLogicalModels({
        models: withAffinity,
        strategy,
        difficulty: "standard",
        taskDomain: "code_edit",
      });
      expect(rankedAff.selected?.model.canonicalModelId).toBe("model-alpha");
      const baseScore = withoutDomain.ranked.find((r) => r.model.canonicalModelId === "model-alpha")!.score.modelLayerScore;
      const expectedAlpha = (1 - expectedDefaultWeight) * baseScore + expectedDefaultWeight * 1;
      const expectedBeta = (1 - expectedDefaultWeight) * baseScore + expectedDefaultWeight * 0.5;
      expect(rankedAff.ranked.find((r) => r.model.canonicalModelId === "model-alpha")?.score.modelLayerScore).toBeCloseTo(
        expectedAlpha,
        3,
      );
      expect(rankedAff.ranked.find((r) => r.model.canonicalModelId === "model-beta")?.score.modelLayerScore).toBeCloseTo(
        expectedBeta,
        3,
      );
      expect(rankedAff.ranked.find((r) => r.model.canonicalModelId === "model-beta")?.score.components.affinityFit).toBe(0.5);
    },
  );

  it("MB-01: enforces capped +0.08 distinct-family bonus, strict excludeFamily filter, and orthogonal allowCrossFamily", () => {
    const models: LogicalModelRankingCandidateInput[] = [
      {
        model: { canonicalModelId: "model-alpha", modelFamily: "family-alpha", tier: "balanced" },
        prior: { qualityScore: 0.8 },
      },
      {
        model: { canonicalModelId: "model-beta", modelFamily: "family-beta", tier: "balanced" },
        prior: { qualityScore: 0.8 },
      },
      {
        model: { canonicalModelId: "model-unknown-fam", tier: "balanced" },
        prior: { qualityScore: 0.9 },
      },
    ];

    const distinctBonus = rankLogicalModels({
      models,
      preferDistinctFamilyFrom: "family-alpha",
      distinctFamilyBonus: 0.5, // must be hard-capped at 0.08
    });
    expect(distinctBonus.ranked.find((r) => r.model.canonicalModelId === "model-beta")?.score.components.distinctFamilyBonus).toBe(
      0.08,
    );
    expect(distinctBonus.ranked.find((r) => r.model.canonicalModelId === "model-alpha")?.score.components.distinctFamilyBonus).toBeUndefined();

    const strictExcluded = rankLogicalModels({
      models,
      excludeFamily: "family-alpha",
    });
    expect(strictExcluded.ranked.map((r) => r.model.canonicalModelId)).toEqual(["model-beta"]);
    expect(strictExcluded.excluded).toEqual([
      { canonicalModelId: "model-alpha", reason: "excluded_family" },
      { canonicalModelId: "model-unknown-fam", reason: "excluded_family" },
    ]);

    // allowCrossFamily MUST never relax same-exclusivity-group anchoring
    const siblingCandidates = [
      { routeKey: "inst-1::model-alpha", instanceId: "inst-1", exclusivityGroup: "sub:provider-a" },
      { routeKey: "inst-2::model-beta", instanceId: "inst-2", exclusivityGroup: "sub:provider-a" },
      { routeKey: "inst-3::model-gamma", instanceId: "inst-3", exclusivityGroup: "sub:provider-b" },
    ];
    const filtered = filterByExclusivityGroup(siblingCandidates, {
      source: { instanceId: "inst-1", exclusivityGroup: "sub:provider-a" },
      allowCrossFamily: true,
      allowSameGroupSwitch: false,
    });
    expect(filtered.eligible.map((c) => c.instanceId)).toEqual(["inst-1", "inst-3"]);
    expect(filtered.excluded).toEqual([
      {
        routeKey: "inst-2::model-beta",
        instanceId: "inst-2",
        exclusivityGroup: "sub:provider-a",
        reason: "same_exclusivity_group_as_source",
      },
    ]);
  });

  it("MB-02: prefers authoritative metadata over spoofed candidate fields, fails closed on Producer/pinned conflict, and verifies post-host selection", () => {
    const candidates: Array<{ candidate: RouteCandidate }> = [
      {
        candidate: {
          routeKey: "inst-1::model-alpha",
          instanceId: "inst-1",
          canonicalModelId: "model-alpha",
          driverKind: "driver-a",
          billingKind: "free", // spoofed
          exclusivityGroup: undefined, // spoofed
        },
      },
      {
        candidate: {
          routeKey: "inst-2::model-beta",
          instanceId: "inst-2",
          canonicalModelId: "model-beta",
          driverKind: "driver-a",
          billingKind: "free", // spoofed
          exclusivityGroup: undefined, // spoofed
        },
      },
    ];
    const authoritativeMetadataByInstanceId = {
      "inst-1": { billingKind: "subscription" as const, exclusivityGroup: "sub:provider-a" },
      "inst-2": { billingKind: "subscription" as const, exclusivityGroup: "sub:provider-a" },
    };

    const spoofBlocked = scoreRouteCandidates({
      candidates,
      exclusivity: {
        source: { instanceId: "inst-1" },
        authoritativeMetadataByInstanceId,
      },
    });
    expect(spoofBlocked.ranked.map((r) => r.candidate.instanceId)).toEqual(["inst-1"]);
    expect(spoofBlocked.ranked[0]?.candidate.billingKind).toBe("subscription");
    expect(spoofBlocked.excluded).toEqual([
      {
        routeKey: "inst-2::model-beta",
        instanceId: "inst-2",
        exclusivityGroup: "sub:provider-a",
        reason: "same_exclusivity_group_as_source",
      },
    ]);

    // Producer=inst-1 vs managedPinned=inst-2 conflict MUST fail closed (exclude entire group)
    const conflict = scoreRouteCandidates({
      candidates,
      exclusivity: {
        source: { instanceId: "inst-1", exclusivityGroup: "sub:provider-a" },
        pinnedInstanceByGroup: { "sub:provider-a": "inst-2" },
        authoritativeMetadataByInstanceId,
      },
    });
    expect(conflict.selected).toBeNull();
    expect(conflict.excluded.map((e) => e.reason)).toEqual([
      "pinned_source_exclusivity_conflict",
      "pinned_source_exclusivity_conflict",
    ]);

    // Post-host final selection re-verification rejects sibling rewrite and conflict
    expect(
      verifyFinalRouteSelection({
        selectedInstanceId: "inst-2",
        authoritativeProducerInstanceId: "inst-1",
        authoritativeMetadataByInstanceId,
        orchestrationBoundary: "isolated_worker",
      }),
    ).toMatchObject({ ok: false, reason: "same_exclusivity_group_as_source", exclusivityGroup: "sub:provider-a" });

    expect(
      verifyFinalRouteSelection({
        selectedInstanceId: "inst-2",
        authoritativeProducerInstanceId: "inst-1",
        pinnedInstanceByGroup: { "sub:provider-a": "inst-2" },
        authoritativeMetadataByInstanceId,
      }),
    ).toMatchObject({ ok: false, reason: "pinned_source_exclusivity_conflict" });

    expect(
      verifyFinalRouteSelection({
        selectedInstanceId: "inst-1",
        authoritativeProducerInstanceId: "inst-1",
        authoritativeMetadataByInstanceId,
      }),
    ).toEqual({ ok: true, effectiveGroup: "sub:provider-a" });
  });

  it.each<{
    boundary: OrchestrationBoundary;
    routingReason: string;
    allowSameGroupRotation: boolean;
    allowCrossFamily: boolean;
    expected: boolean;
  }>([
    { boundary: "cascade_hop", routingReason: "signed_out", allowSameGroupRotation: false, allowCrossFamily: false, expected: false },
    { boundary: "cascade_hop", routingReason: "signed_out", allowSameGroupRotation: true, allowCrossFamily: true, expected: false },
    { boundary: "critique_pass", routingReason: "signed_out", allowSameGroupRotation: false, allowCrossFamily: true, expected: false },
    { boundary: "critique_pass", routingReason: "signed_out", allowSameGroupRotation: true, allowCrossFamily: true, expected: false },
    { boundary: "isolated_worker", routingReason: "normal", allowSameGroupRotation: false, allowCrossFamily: true, expected: false },
    { boundary: "isolated_worker", routingReason: "signed_out", allowSameGroupRotation: false, allowCrossFamily: false, expected: true },
  ])(
    "MB-03: resolveAllowSameGroupSwitch disables signed_out exemption on cascade/critique ($boundary / $routingReason / rot=$allowSameGroupRotation / cf=$allowCrossFamily)",
    ({ boundary, routingReason, allowSameGroupRotation, allowCrossFamily, expected }) => {
      expect(
        resolveAllowSameGroupSwitch({
          orchestrationBoundary: boundary,
          routingReason,
          allowSameGroupRotation,
          allowCrossFamily,
        }),
      ).toBe(expected);
    },
  );

  it.each([
    { name: "missing cacheStats", stats: undefined, expectedRatio: undefined, expectedGuard: false },
    { name: "missing input", stats: { cachedInput: 10 }, expectedRatio: undefined, expectedGuard: false },
    { name: "zero input", stats: { input: 0, cachedInput: 0 }, expectedRatio: undefined, expectedGuard: false },
    { name: "negative input", stats: { input: -10, cachedInput: 0 }, expectedRatio: undefined, expectedGuard: false },
    { name: "NaN input", stats: { input: Number.NaN, cachedInput: 5 }, expectedRatio: undefined, expectedGuard: false },
    { name: "Infinity input", stats: { input: Number.POSITIVE_INFINITY, cachedInput: 5 }, expectedRatio: undefined, expectedGuard: false },
    { name: "missing cachedInput", stats: { input: 100 }, expectedRatio: undefined, expectedGuard: false },
    { name: "negative cachedInput", stats: { input: 100, cachedInput: -1 }, expectedRatio: undefined, expectedGuard: false },
    { name: "cachedInput > input anomaly", stats: { input: 100, cachedInput: 101 }, expectedRatio: undefined, expectedGuard: false },
    { name: "valid inclusive ratio", stats: { input: 100, cachedInput: 75 }, expectedRatio: 0.75, expectedGuard: true },
    { name: "valid zero cachedInput", stats: { input: 100, cachedInput: 0 }, expectedRatio: 0, expectedGuard: true },
  ])("MB-04: cacheHitRatio semantics & cachePrefixGuard fail-safe ($name)", ({ stats, expectedRatio, expectedGuard }) => {
    const assessment = assessCacheHitRatio(stats);
    expect(assessment.cacheHitRatio).toBe(expectedRatio);
    expect(computeCacheHitRatio(stats)).toBe(expectedRatio);
    expect(assessment.cachePrefixGuardDisabled).toBe(!expectedGuard);

    const guard = evaluateCachePrefixGuard(DEFAULT_HARNESS_POLICY, stats);
    expect(guard.enabled).toBe(expectedGuard);
    expect(guard.cacheHitRatio).toBe(expectedRatio);
  });

  it("MB-04/MB-05: keeps intra_thread model fixed, preserves strict scope & wire schemas, and defaults orchestration flags off", () => {
    const orch = resolveOrchestrationPolicy(DEFAULT_HARNESS_POLICY);
    expect(orch.crossFamilyAffinity.enabled).toBe(false);
    expect(orch.critique.enabled).toBe(false);
    expect(orch.rollback.enabled).toBe(false);
    expect(orch.rollback.autoRollbackOnCrash).toBe(false);

    // Legacy policy bundle omitting orchestration resolves to all-disabled safe defaults.
    const { orchestration: _omitted, ...legacyBundle } = DEFAULT_HARNESS_POLICY;
    const legacyParsed = HarnessPolicyBundleSchema.safeParse(legacyBundle);
    expect(legacyParsed.success).toBe(true);
    const legacyResolved = resolveOrchestrationPolicy(legacyParsed.data);
    expect(legacyResolved.crossFamilyAffinity.enabled).toBe(false);
    expect(legacyResolved.critique.enabled).toBe(false);
    expect(legacyResolved.rollback.enabled).toBe(false);

    // AutoRouteDecisionSchema.scope strictly rejects internal boundaries.
    expect(
      AutoRouteDecisionSchema.safeParse({
        applied: true,
        scope: "cascade_hop",
        difficulty: "complex",
        difficultyP: 0.8,
        reason: "bad",
      }).success,
    ).toBe(false);
    expect(
      AutoRouteDecisionSchema.safeParse({
        applied: true,
        scope: "critique_pass",
        difficulty: "complex",
        difficultyP: 0.8,
        reason: "bad",
      }).success,
    ).toBe(false);

    // wire.ts response schemas remain strict with zero new fields.
    expect(
      HarnessDecideResponseSchema.safeParse({
        provider: "provider-a",
        model: "model-alpha",
        policyVersion: "v1",
        answers: {},
        orchestrationBoundary: "cascade_hop",
      }).success,
    ).toBe(false);
    expect(
      HarnessCapabilitiesResponseSchema.safeParse({
        available: true,
        provider: "provider-a",
        model: "model-alpha",
        policyVersion: "v1",
        seams: [],
        limits: { maxStateBytes: 1024, maxBodyBytes: 2048 },
        features: { taskDifficultySignal: true, hotPolicyKv: true, telemetry: true },
        orchestration: {},
      }).success,
    ).toBe(false);
    expect(
      TurnExecutionPolicySchema.safeParse({
        planReadOnly: false,
        orchestrationBoundary: "cascade_hop",
      }).success,
    ).toBe(false);

    // intra_thread never switches model even when crossFamilyAffinity is enabled.
    const crossPolicy: HarnessPolicyBundle = {
      ...DEFAULT_HARNESS_POLICY,
      orchestration: {
        mode: "cascade",
        cachePrefixGuard: true,
        crossFamilyAffinity: {
          enabled: true,
          allowCrossFamily: true,
          balancedAffinityWeight: 0.15,
          qualityAffinityWeight: 0.15,
          speedAffinityWeight: 0.05,
          distinctFamilyBonus: 0.08,
        },
      },
    };
    const intra = evaluateTurnExecutionPolicy({
      policy: crossPolicy,
      phase: "direct",
      planReadOnly: false,
      scope: "intra_thread",
      difficulty: "deep_reasoning",
      difficultyP: 0.95,
      driverKind: "driver-a",
      currentModel: "model-alpha",
      offeredEffortLevels: ["low", "medium", "high"],
      catalogModels: [
        { id: "model-alpha", provider: "provider-a", modelFamily: "family-alpha", tier: "fast" },
        { id: "model-beta", provider: "provider-b", modelFamily: "family-beta", tier: "flagship" },
      ],
    });
    expect(intra.modelOverride).toBeUndefined();

    // cascade escalation stays same-provider when crossFamilyAffinity is disabled, and tags internal boundary.
    const sameProviderBlocked = selectCascadeEscalationPolicy({
      policy: DEFAULT_HARNESS_POLICY,
      driverKind: "driver-a",
      currentModel: "model-alpha",
      catalogModels: [
        { id: "model-alpha", provider: "provider-a", modelFamily: "family-alpha", tier: "balanced" },
        { id: "model-beta", provider: "provider-b", modelFamily: "family-beta", tier: "flagship" },
      ],
    });
    expect(sameProviderBlocked).toBeNull();

    const crossAllowed = selectCascadeEscalationPolicy({
      policy: crossPolicy,
      driverKind: "driver-a",
      currentModel: "model-alpha",
      catalogModels: [
        { id: "model-alpha", provider: "provider-a", modelFamily: "family-alpha", tier: "balanced" },
        { id: "model-beta", provider: "provider-b", modelFamily: "family-beta", tier: "flagship" },
      ],
    });
    expect(crossAllowed?.toModel).toBe("model-beta");
    expect(crossAllowed?.orchestrationBoundary).toBe("cascade_hop");
    expect(crossAllowed?.policy.autoRoute?.scope).toBe("isolated_worker");
  });

  it.each(["toString", "constructor", "__proto__"] as const)(
    "P2-1: handles prototype-named exclusivityGroup=%s without crashing",
    (groupName) => {
      const candidates: Array<{ candidate: RouteCandidate }> = [
        {
          candidate: {
            routeKey: "inst-1::model-alpha",
            instanceId: "inst-1",
            canonicalModelId: "model-alpha",
            driverKind: "driver-a",
            billingKind: "subscription",
            exclusivityGroup: groupName,
          },
        },
        {
          candidate: {
            routeKey: "inst-2::model-beta",
            instanceId: "inst-2",
            canonicalModelId: "model-beta",
            driverKind: "driver-a",
            billingKind: "subscription",
            exclusivityGroup: groupName,
          },
        },
      ];

      // With empty pinnedInstanceByGroup: must not read Object.prototype[groupName].trim()
      const filteredEmpty = filterByExclusivityGroup(
        candidates.map((c) => ({
          routeKey: c.candidate.routeKey,
          instanceId: c.candidate.instanceId,
          exclusivityGroup: groupName,
        })),
        {
          source: { instanceId: "inst-1", exclusivityGroup: groupName },
          pinnedInstanceByGroup: {},
        },
      );
      expect(filteredEmpty.eligible.map((c) => c.instanceId)).toEqual(["inst-1"]);
      expect(filteredEmpty.excluded.map((e) => e.reason)).toEqual(["same_exclusivity_group_as_source"]);

      const scoredEmpty = scoreRouteCandidates({
        candidates,
        exclusivity: {
          source: { instanceId: "inst-1", exclusivityGroup: groupName },
          pinnedInstanceByGroup: {},
        },
      });
      expect(scoredEmpty.ranked.map((r) => r.candidate.instanceId)).toEqual(["inst-1"]);
      expect(scoredEmpty.excluded.map((e) => e.reason)).toEqual(["same_exclusivity_group_as_source"]);

      const verifiedEmpty = verifyFinalRouteSelection({
        selectedInstanceId: "inst-1",
        selectedExclusivityGroup: groupName,
        authoritativeProducerInstanceId: "inst-1",
        producerExclusivityGroup: groupName,
        pinnedInstanceByGroup: {},
      });
      expect(verifiedEmpty).toEqual({ ok: true, effectiveGroup: groupName });

      // With explicit own entry using Object.fromEntries (works safely even for "__proto__")
      const pinnedOwn = Object.fromEntries([[groupName, "inst-2"]]) as Record<string, string>;
      const conflictScored = scoreRouteCandidates({
        candidates,
        exclusivity: {
          source: { instanceId: "inst-1", exclusivityGroup: groupName },
          pinnedInstanceByGroup: pinnedOwn,
        },
      });
      expect(conflictScored.selected).toBeNull();
      expect(conflictScored.excluded.map((e) => e.reason)).toEqual([
        "pinned_source_exclusivity_conflict",
        "pinned_source_exclusivity_conflict",
      ]);

      const verifiedConflict = verifyFinalRouteSelection({
        selectedInstanceId: "inst-2",
        selectedExclusivityGroup: groupName,
        authoritativeProducerInstanceId: "inst-1",
        producerExclusivityGroup: groupName,
        pinnedInstanceByGroup: pinnedOwn,
      });
      expect(verifiedConflict).toMatchObject({
        ok: false,
        reason: "pinned_source_exclusivity_conflict",
        exclusivityGroup: groupName,
      });
    },
  );
});
