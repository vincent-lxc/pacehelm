import { z } from "zod";
import type { ExecutionTraceSummary, RouteSelectionSource } from "./execution-trace.ts";
import type { InstanceLocalUsageSnapshot } from "./local-usage.ts";
import type { ManagedRoutingStateView } from "./managed-routing.ts";
import type {
  AutoRouteDecision,
  CapabilityDomain,
  ExecutionKind,
  ModelTier,
  OrchestrationBoundary,
  OrchestrationMode,
  RoutingStrategy,
  TaskDifficulty,
  TaskDifficultyProbs,
  TurnExecutionPolicy,
  VerificationTier,
} from "./policy-schema.ts";

export {
  AutoRouteDecisionSchema,
  CAPABILITY_DOMAINS,
  CASCADE_SOURCE_TIERS,
  CascadePolicySchema,
  CritiquePolicySchema,
  CrossFamilyAffinityPolicySchema,
  DEFAULT_CASCADE_POLICY,
  DEFAULT_CRITIQUE_POLICY,
  DEFAULT_CROSS_FAMILY_AFFINITY_POLICY,
  DEFAULT_ORCHESTRATION_POLICY,
  DEFAULT_ROLLBACK_POLICY,
  DEFAULT_TASK_BUDGET_POLICY,
  DifficultyEffortRuleSchema,
  EFFORT_LEVELS,
  EXECUTION_KINDS,
  EngineGuardrailSchema,
  FAILURE_KINDS,
  HarnessPolicyBundleSchema,
  HarnessTelemetryEventSchema,
  MODEL_TIERS,
  ModelTierProfileSchema,
  ORCHESTRATION_BOUNDARIES,
  ORCHESTRATION_MODES,
  OrchestrationPolicySchema,
  ROUTING_STRATEGIES,
  RollbackPolicySchema,
  TASK_DIFFICULTIES,
  THINKING_BALANCES,
  TaskBudgetPolicySchema,
  TurnExecutionPolicySchema,
  VERIFICATION_TIERS,
  VerificationPolicySchema,
  resolveCascadePolicy,
  resolveOrchestrationPolicy,
} from "./policy-schema.ts";
export type {
  AutoRouteDecision,
  CapabilityDomain,
  CascadePolicy,
  CascadeSourceTier,
  CritiquePolicy,
  CrossFamilyAffinityPolicy,
  DifficultyEffortRule,
  EngineGuardrail,
  ExecutionKind,
  FailureKind,
  HarnessEffortLevel,
  HarnessPolicyBundle,
  HarnessTelemetryEvent,
  ModelTier,
  ModelTierProfile,
  OrchestrationBoundary,
  OrchestrationMode,
  OrchestrationPolicy,
  ResolvedOrchestrationPolicy,
  RollbackPolicy,
  RoutingStrategy,
  TaskBudgetPolicy,
  TaskDifficulty,
  TaskDifficultyProbs,
  ThinkingBalance,
  TurnExecutionPolicy,
  VerificationPolicy,
  VerificationTier,
} from "./policy-schema.ts";

export {
  MAX_LAYER0_CUSTOM_PREFIXES,
  MAX_LAYER0_CUSTOM_RULES,
  MAX_LAYER0_CUSTOM_TERMS,
  MAX_LAYER0_LIST_ITEMS,
  MAX_LAYER0_TERM_LEN,
  StructuredLayer0CustomRuleSchema,
  StructuredLayer0DecisionSchema,
  StructuredLayer0MatchSchema,
  StructuredLayer0RuleSetSchema,
} from "./signals.ts";
export type {
  ClarifyAction,
  PostTurnPhaseSignal,
  PostTurnSignalRequest,
  PreTurnSignalRequest,
  PreTurnSignalRuntimeContext,
  SignalExchange,
  SignalProvider,
  StructuredLayer0CustomRule,
  StructuredLayer0Decision,
  StructuredLayer0Match,
  StructuredLayer0RuleSet,
  TaskSignals,
} from "./signals.ts";

export type PaceHelmPolicyBundle = import("./policy-schema.ts").HarnessPolicyBundle;
export type PaceHelmTurnExecutionPolicy = TurnExecutionPolicy;
export type PaceHelmTelemetryEvent = import("./policy-schema.ts").HarnessTelemetryEvent;

export const LIFECYCLE_PHASES = [
  "direct",
  "clarifying",
  "executing_isolated",
  "verifying",
  "awaiting_fix",
  "awaiting_acceptance",
] as const;
export type LifecyclePhase = (typeof LIFECYCLE_PHASES)[number];

export const INTENT_CLARITIES = ["clear_small", "clear_actionable", "ambiguous_needs_plan"] as const;
export type IntentClarity = (typeof INTENT_CLARITIES)[number];

export const JUDGE_LAYERS = ["layer0", "layer1a_edge", "layer1b_local", "layer2_harness"] as const;
export type JudgeLayer = (typeof JUDGE_LAYERS)[number];

export interface SessionLifecycleToggles {
  enabled: boolean;
  clarify: boolean;
  isolatedExec: boolean;
  verify: boolean;
  warmCompact: boolean;
  autoFresh: boolean;
  autoRoute: boolean;
}

export const DEFAULT_LIFECYCLE_TOGGLES: SessionLifecycleToggles = {
  enabled: true,
  clarify: true,
  isolatedExec: true,
  verify: true,
  warmCompact: true,
  autoFresh: true,
  autoRoute: true,
};

export interface LifecycleThresholds {
  clarifyMinConfidence: number;
  planConfirmMinConfidence: number;
  topicShiftMinConfidence: number;
  warmCompactMinPct: number;
  warmCompactMinTurns: number;
  isolatedMinClarifyingRounds: number;
  isolatedMinTurns: number;
  isolatedMinContextPct: number;
  phaseCompleteMinConfidence: number;
  difficultyMinConfidence: number;
}

export const MAX_AUTO_FRESH_HISTORY = 5;

export const DEFAULT_LIFECYCLE_THRESHOLDS: LifecycleThresholds = {
  clarifyMinConfidence: 0.65,
  planConfirmMinConfidence: 0.65,
  topicShiftMinConfidence: 0.78,
  warmCompactMinPct: 35,
  warmCompactMinTurns: 6,
  isolatedMinClarifyingRounds: 2,
  isolatedMinTurns: 2,
  isolatedMinContextPct: 15,
  phaseCompleteMinConfidence: 0.75,
  difficultyMinConfidence: 0.5,
};

export interface SessionLifecycleDecision {
  at: number;
  layer: JudgeLayer;
  provider: string;
  model?: string;
  latencyMs: number;
  intentClarity: IntentClarity;
  clarityP: number;
  topicShiftP: number;
  planConfirmedP?: number;
  needsIsolatedExecP?: number;
  taskDifficulty?: TaskDifficulty;
  taskDifficultyP?: number;
  taskDifficultyProbs?: TaskDifficultyProbs;
  executionKind?: ExecutionKind;
  executionKindP?: number;
  verificationTier?: VerificationTier;
  verificationTierP?: number;
  policyVersion?: string;
  autoRoute?: AutoRouteDecision;
  clarifyAction?: "continue_clarifying" | "confirm_and_execute" | "exit_to_direct";
  clarifyContinueP?: number;
  clarifyExitP?: number;
  phaseCompletedP?: number;
  action:
    | "passthrough"
    | "enter_clarifying"
    | "stay_clarifying"
    | "spawn_isolated"
    | "resume_isolated"
    | "enter_verifying"
    | "verify_rework"
    | "cascade_escalate"
    | "audit_degraded"
    | "await_acceptance"
    | "accept_and_close"
    | "manual_verify"
    | "exit_clarifying_direct"
    | "auto_fresh"
    | "warm_compact";
  circuitBroken?: boolean;
}

export type IsolatedTaskStatus =
  | "running"
  | "verifying"
  | "awaiting_acceptance"
  | "awaiting_fix"
  | "completed"
  | "stopped"
  | "abandoned";

export interface VerificationCheckItem {
  id: string;
  label: string;
  category: "artifact" | "syntax" | "runtime" | "requirement" | "role_flow" | "viewport";
  status: "pass" | "fail" | "warn" | "skipped";
  detail?: string;
}

export type GitTrustMode = "trusted_repo" | "untrusted_snapshot_only";
export type EvidenceState = "complete" | "incomplete" | "unavailable";

export interface CacheStatsInput {
  input?: number;
  cachedInput?: number;
  output?: number;
}

export interface CacheHitRatioAssessment {
  cacheHitRatio: number | undefined;
  cachePrefixGuardDisabled: boolean;
  diagnostic?:
    | "cache_stats_missing"
    | "cache_input_invalid"
    | "cache_cached_input_invalid"
    | "cache_cached_exceeds_input";
}

/**
 * Computes inclusive cache hit ratio (`cachedInput / input`).
 * Returns `undefined` and flags `cachePrefixGuardDisabled: true` on any missing,
 * non-finite, negative, zero-denominator, or `cachedInput > input` anomaly.
 */
export function assessCacheHitRatio(cacheStats?: CacheStatsInput | null): CacheHitRatioAssessment {
  if (!cacheStats || typeof cacheStats !== "object") {
    return { cacheHitRatio: undefined, cachePrefixGuardDisabled: true, diagnostic: "cache_stats_missing" };
  }
  const { input, cachedInput } = cacheStats;
  if (typeof input !== "number" || !Number.isFinite(input) || input <= 0) {
    return { cacheHitRatio: undefined, cachePrefixGuardDisabled: true, diagnostic: "cache_input_invalid" };
  }
  if (typeof cachedInput !== "number" || !Number.isFinite(cachedInput) || cachedInput < 0) {
    return { cacheHitRatio: undefined, cachePrefixGuardDisabled: true, diagnostic: "cache_cached_input_invalid" };
  }
  if (cachedInput > input) {
    return { cacheHitRatio: undefined, cachePrefixGuardDisabled: true, diagnostic: "cache_cached_exceeds_input" };
  }
  return {
    cacheHitRatio: cachedInput / input,
    cachePrefixGuardDisabled: false,
  };
}

/** Returns `cachedInput / input` when valid, or `undefined` without clamping or zero-filling. */
export function computeCacheHitRatio(cacheStats?: CacheStatsInput | null): number | undefined {
  return assessCacheHitRatio(cacheStats).cacheHitRatio;
}

export const CRITIQUE_VERDICT_DECISIONS = ["approve", "revise", "reject_draft"] as const;
export type CritiqueVerdictDecision = (typeof CRITIQUE_VERDICT_DECISIONS)[number];
export type CritiqueBindingField = "attemptId" | "evidenceDigest" | "verificationGeneration";

export interface CritiqueVerdict {
  verdict: CritiqueVerdictDecision;
  requiresRollback?: boolean;
  attemptId: string;
  evidenceDigest: string;
  verificationGeneration: number;
  criticProvider: string;
  criticModel?: string;
  criticFamily?: string;
  summary: string;
  findings: string[];
  diagnosticCode?: string;
  bindingMismatchFields?: readonly CritiqueBindingField[];
  evaluatedAt: number;
}

export interface ReadOnlyCritiqueInput {
  botId: string;
  threadId: string;
  prompt: string;
  timeoutMs: number;
  attemptId: string;
  evidenceDigest: string;
  verificationGeneration: number;
  producerFamily?: string;
  producerModel?: string;
  recursionDepth: 0;
  readOnlyNoTools: true;
  maxTokens?: number;
}

export interface ReadOnlyCritiqueResult {
  text: string;
  provider: string;
  model?: string;
  modelFamily?: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    costUsd?: number;
  };
}

export type TaskBudgetExceededReason =
  | "max_total_model_calls"
  | "max_total_tokens"
  | "max_critique_tokens"
  | "max_total_cost_usd"
  | "task_deadline_exceeded";

export interface TaskBudgetLedger {
  totalModelCalls: number;
  totalTokens: number;
  critiqueTokens: number;
  totalCostUsd: number;
  deadlineAtMs?: number;
  exceededReason?: TaskBudgetExceededReason;
}

export type WorkspaceRollbackStatus =
  | "disabled"
  | "noop"
  | "restored"
  | "quarantined"
  | "partial_unrestorable"
  | "failed";

export interface WorkspaceRollbackReceipt {
  attemptId: string;
  status: WorkspaceRollbackStatus;
  reason?: string;
  restoredFiles?: string[];
  quarantinedFiles?: string[];
  quarantinePath?: string;
  unrestorableFiles?: string[];
  at: number;
}

export interface WorkspaceIsolationHooks {
  prepareAttempt?(input: {
    botId: string;
    mainThreadId: string;
    attemptId: string;
    workspaceDir: string;
    gitTrustMode?: GitTrustMode;
  }): Promise<{ isolatedCwd: string; strategy: "worktree" | "staging" | "in_place" | "none" } | null>;
  rollbackAttempt?(input: {
    botId: string;
    mainThreadId: string;
    attemptId: string;
    reason: string;
  }): Promise<WorkspaceRollbackReceipt>;
  commitAttempt?(input: {
    botId: string;
    mainThreadId: string;
    attemptId: string;
  }): Promise<{ ok: boolean; reason?: string }>;
  reconcileOrphanWorkspaces?(): Promise<{ frozenAttemptIds: string[]; recoveredAttemptIds: string[] }>;
}

export type AcceptanceMode = "standard" | "manual_exception_required";

export interface ManualExceptionAuditRecord {
  acceptedAt: number;
  confirmedBy: string;
  reason?: string;
  previousVerdict?: VerificationVerdict;
  previousEvidenceState?: EvidenceState;
}

export interface AcceptIsolatedOptions {
  acceptDegradedException?: boolean;
  confirmedBy?: string;
  reason?: string;
  exceptionConfirmationEnabled?: boolean;
}

export type AcceptIsolatedErrorCode =
  | "degraded_or_incomplete_evidence"
  | "critique_approval_required"
  | "manual_exception_ui_not_enabled"
  | "manual_exception_confirmation_required"
  | "trusted_actor_required"
  | "workspace_frozen";

export type AcceptIsolatedResult =
  | { ok: true; snapshot: ThreadLifecycleSnapshot }
  | { ok: false; status: 409; code: AcceptIsolatedErrorCode; error: string; snapshot: ThreadLifecycleSnapshot };

export type VerificationVerdict = "pass" | "fail" | "degraded";

export type VerificationDegradedReason =
  | "auditor_unavailable"
  | "auditor_timeout"
  | "auditor_error"
  | "auditor_malformed"
  | "critique_unavailable"
  | "critique_timeout"
  | "critique_error"
  | "critique_malformed"
  | "critique_stale_binding"
  | "critique_no_distinct_family"
  | "critique_same_family_returned"
  | "evidence_incomplete";

export interface VerificationReport {
  tier: VerificationTier;
  verdict: VerificationVerdict;
  degradedReason?: VerificationDegradedReason;
  evidenceState?: EvidenceState;
  workspaceEvidenceRequired?: boolean;
  unverifiedScope?: string[];
  evidenceDigest?: string;
  round: number;
  maxAutoFixRounds: number;
  auditorProvider: string;
  auditorModel?: string;
  summary: string;
  checks: VerificationCheckItem[];
  gaps: string[];
  evaluatedAt: number;
}

export interface ClarifyingPlanAnchor {
  userRequirements: string[];
  planText: string;
  acceptanceCriteria?: string[];
  savedAtTurn: number;
  updatedAt: number;
}

export interface CascadeHopRecord {
  hop: number;
  fromModel: string;
  fromTier: ModelTier;
  toModel: string;
  toTier: ModelTier;
  reason: string;
  failedChecks: number;
  at: number;
}

export interface IsolatedTaskCardState {
  mainThreadId: string;
  workerThreadId: string;
  brief: string;
  triggerText?: string;
  executionKind?: ExecutionKind;
  startedAt?: number;
  status: IsolatedTaskStatus;
  checklist?: string | null;
  recentSteps: string[];
  blockerSummary?: string;
  summary?: string;
  verificationTier?: VerificationTier;
  verificationRound?: number;
  verificationReport?: VerificationReport | null;
  acceptanceCriteria?: string[];
  routeModel?: string;
  routeEffort?: string;
  routeVariant?: string;
  routeTier?: string;
  routeInstanceId?: string;
  cascadeHops?: number;
  cascadedFromModel?: string;
  cascadedFromTier?: ModelTier;
  cascadeReason?: string;
  cascadeHistory?: ReadonlyArray<CascadeHopRecord>;
  taskDifficulty?: TaskDifficulty;
  taskDifficultyP?: number;
  taskDifficultyProbs?: TaskDifficultyProbs;
  attemptId?: string;
  verificationGeneration?: number;
  orchestrationMode?: OrchestrationMode;
  orchestrationBoundary?: OrchestrationBoundary;
  critiqueRounds?: number;
  critiqueVerdict?: CritiqueVerdict | null;
  taskBudgetLedger?: TaskBudgetLedger;
  rollbackReceipt?: WorkspaceRollbackReceipt | null;
  acceptanceMode?: AcceptanceMode;
  manualExceptionAudit?: ManualExceptionAuditRecord;
  workspaceFrozen?: boolean;
  updatedAt: number;
}

export interface AutoFreshBannerMeta {
  threadId: string;
  dividerMessageId: string;
  originalUserText: string;
  priorSummary: string;
  createdAt: number;
  undone?: boolean;
}

export interface ThreadLifecycleSnapshot {
  threadId: string;
  phase: LifecyclePhase;
  clarifyingRounds: number;
  turnsSinceFreshOrCompact: number;
  lastDecision?: SessionLifecycleDecision;
  isolatedTask?: IsolatedTaskCardState | null;
  autoFresh?: AutoFreshBannerMeta | null;
  autoFreshHistory?: AutoFreshBannerMeta[];
  awaitingFirstTurnAfterFresh?: boolean;
  planAnchor?: ClarifyingPlanAnchor | null;
  abandonedTriggerTexts?: string[];
  lastTurnPolicy?: TurnExecutionPolicy;
}

export interface SessionLifecycleMetrics {
  clarifySkippedCount: number;
  clarifyTotalCount: number;
  autoFreshUndoneCount: number;
  autoFreshTotalCount: number;
  isolatedSuccessCount: number;
  isolatedResumedCount: number;
  isolatedTotalCount: number;
  isolatedCascadeCount?: number;
  isolatedCascadeSuccessCount?: number;
  verifyCheckpointPassCount?: number;
  verifyFullSignoffPassCount?: number;
  verifyAuditDegradedCount?: number;
  verifyAutoReworkCount?: number;
  verifyUserAcceptedCount?: number;
  verifyUserReworkCount?: number;
}

export const EMPTY_LIFECYCLE_METRICS: SessionLifecycleMetrics = {
  clarifySkippedCount: 0,
  clarifyTotalCount: 0,
  autoFreshUndoneCount: 0,
  autoFreshTotalCount: 0,
  isolatedSuccessCount: 0,
  isolatedResumedCount: 0,
  isolatedTotalCount: 0,
  isolatedCascadeCount: 0,
  isolatedCascadeSuccessCount: 0,
  verifyCheckpointPassCount: 0,
  verifyFullSignoffPassCount: 0,
  verifyAuditDegradedCount: 0,
  verifyAutoReworkCount: 0,
  verifyUserAcceptedCount: 0,
  verifyUserReworkCount: 0,
};

export interface HarnessCatalogModel {
  id: string;
  label?: string;
  provider?: string;
  modelFamily?: string;
  tier?: ModelTier;
  capabilityAffinities?: Partial<Record<CapabilityDomain, number>>;
  custom?: boolean;
  contextWindow?: number;
  effortLevels?: readonly string[];
  variants?: ReadonlyArray<{ id: string; label?: string }>;
}

export type PaceHelmCatalogModel = HarnessCatalogModel;

export interface HarnessThreadRuntimeContext {
  driverKind: string;
  instanceId?: string;
  model: string;
  tierHint?: ModelTier;
  effort?: string;
  variant?: string;
  pinnedEffort?: boolean;
  pinnedModel?: boolean;
  threadPinnedModel?: boolean;
  approvalMode?: string;
  place: string;
  contextTokens?: number;
  windowTokens?: number;
  contextPct: number | null;
  cacheStats?: { input?: number; cachedInput?: number; output?: number };
  offeredEffortLevels?: readonly string[];
  offeredVariants?: readonly string[];
  supportsModelVariants?: boolean;
  catalogModels?: readonly HarnessCatalogModel[];
}

export type PaceHelmThreadRuntimeContext = HarnessThreadRuntimeContext;

export interface RetryModelSelection {
  instanceId: string;
  model: string;
  variant?: string;
  effort?: string;
}

export interface RetryReadOnlyReplyInput {
  botId: string;
  threadId: string;
  messageId: string;
  modelSelection: RetryModelSelection;
  routeKey?: string;
  auth: unknown;
}

export type RetryReadOnlyReplyErrorStatus = 400 | 404 | 409;

export type RetryReadOnlyReplyResult =
  | { ok: true; parentId: string | null; messageId: string; retryMessageId?: string; branchCreated: true }
  | {
      ok: false;
      status: RetryReadOnlyReplyErrorStatus;
      error: string;
      code?: string;
      reasons?: readonly string[];
      blockingTools?: readonly string[];
    };

export interface WorkerResolvedRoute {
  routeModel?: string;
  routeInstanceId?: string;
  routeTier?: ModelTier;
  routeEffort?: string;
  routeVariant?: string;
  policy?: TurnExecutionPolicy;
}

/**
 * Clean, minimal boundary contract every host runtime (desktop, server, CLI, or mobile)
 * implements once so PaceHelm stays decoupled and independently upgradeable.
 */
export interface HarnessHostAdapter {
  getAuthContext(): {
    gatewayBaseUrl: string | null;
    controlPlaneUrl: string | null;
    userToken: string | null;
    appVersion?: string;
  };
  getThreadContext(botId: string, threadId: string): HarnessThreadRuntimeContext;
  getRecentExchanges(threadId: string): Array<{ role: "user" | "assistant"; text: string }>;
  getMessageExecution?(botId: string, threadId: string, messageId: string): ExecutionTraceSummary | undefined;
  retryReadOnlyReply?(input: RetryReadOnlyReplyInput): Promise<RetryReadOnlyReplyResult>;
  getManagedRoutingConfig?(botId: string, threadId?: string): ManagedRoutingStateView | null | undefined;
  getLocalUsageSnapshots?(
    instanceId?: string,
  ): readonly InstanceLocalUsageSnapshot[] | Promise<readonly InstanceLocalUsageSnapshot[]>;
  canReadLocalUsage?(auth: unknown): boolean;
  forbiddenEvalIdPrefixes?: readonly string[];
  hasWorkspaceDiff(botId: string, threadId: string): boolean;
  getWorkspaceDir?(botId: string, threadId: string): string | undefined;
  gitTrustMode?: GitTrustMode;
  getAuthorizedExternalPaths?(botId: string, threadId: string): readonly string[] | undefined;
  workspaceIsolation?: WorkspaceIsolationHooks;
  isThreadBusy?(botId: string, threadId: string): boolean;
  isWorkerAlive?(botId: string, workerThreadId: string): boolean;
  hasWorkerTask?(botId: string, workerThreadId: string): boolean;
  runIndependentAudit?(input: {
    botId: string;
    threadId: string;
    prompt: string;
    timeoutMs: number;
  }): Promise<{ text: string; provider: string; model?: string } | null>;
  runReadOnlyCritique?(input: ReadOnlyCritiqueInput): Promise<ReadOnlyCritiqueResult | null>;
  resolveTrustedActorId?(auth: unknown): string | undefined;
  filterCascadeCandidates?(input: {
    botId: string;
    threadId: string;
    instanceId?: string;
    currentModel: string;
    candidates: readonly HarnessCatalogModel[];
  }): readonly HarnessCatalogModel[] | Promise<readonly HarnessCatalogModel[]>;
  startFresh(botId: string, threadId: string): { id: string } | null;
  spawnIsolatedWorker(input: {
    botId: string;
    mainThreadId: string;
    brief: string;
    policy: TurnExecutionPolicy;
    onWorkerCreated?: (workerThreadId: string, resolvedRoute?: WorkerResolvedRoute) => void;
  }): Promise<{ workerThreadId: string; resolvedRoute?: WorkerResolvedRoute } | null>;
  sendToWorker(input: { botId: string; workerThreadId: string; text: string; policy?: TurnExecutionPolicy }): Promise<boolean>;
  deleteWorkerTask(botId: string, workerThreadId: string): void;
  interruptWorker(botId: string, workerThreadId: string): Promise<void>;
  scheduleWarmCompact(target: { botId: string; threadId: string; instanceId: string }, contextTokens?: number): void;
  appendMainNotice(
    botId: string,
    threadId: string,
    text: string,
    meta?: {
      kind?: "activity" | "text";
      turnSucceeded?: boolean;
      workerThreadId?: string;
      execution?: ExecutionTraceSummary;
      modelSelectionSource?: RouteSelectionSource;
    },
  ): void;
  broadcastLifecycle(event: {
    type: "lifecycle.state" | "lifecycle.decision" | "lifecycle.bot_toggle";
    threadId: string;
    snapshot?: ThreadLifecycleSnapshot;
    decision?: SessionLifecycleDecision;
    botId?: string;
    botEnabled?: boolean;
    botOverride?: boolean | null;
    botStrategy?: RoutingStrategy | null;
    managedRouting?: ManagedRoutingStateView;
  }): void;
}

export type PaceHelmHostAdapter = HarnessHostAdapter;

export interface FeatureEvalAssignment {
  featureKey: string;
  enabled: boolean;
  evalMode: boolean;
  releaseVersion: string;
  releaseId?: string | null;
  config: Record<string, unknown>;
}

export type FeatureEvalTargetKind = "message" | "isolated_task" | "auto_fresh" | "warm_compact" | "other";
export type FeatureEvalRating = "good" | "bad" | "suggestion";
export type FeatureEvalContextMode = "full_redacted" | "metadata_only";

export const FeatureEvalFeedbackInputSchema = z.strictObject({
  featureKey: z.string().trim().min(2).max(64),
  releaseVersion: z.string().trim().min(1).max(64),
  targetKind: z.enum(["message", "isolated_task", "auto_fresh", "warm_compact", "other"]),
  rating: z.enum(["good", "bad", "suggestion"]),
  quickTags: z.array(z.string().trim().min(1).max(48)).max(12).default([]),
  userComment: z.string().trim().max(2_000).default(""),
  contextMode: z.enum(["full_redacted", "metadata_only"]),
  capturedContext: z.record(z.string(), z.unknown()).default({}),
});

export type FeatureEvalFeedbackPayload = z.infer<typeof FeatureEvalFeedbackInputSchema>;

export interface FeatureEvalRegistration {
  featureKey: string;
  /** Flat quick tags fallback when `quickTagsByRating` does not specify the active rating. */
  quickTags: readonly string[];
  /** Optional per-rating quick tags so positive, negative, and suggestion feedback never mix contradictory tags. */
  quickTagsByRating?: Partial<Record<FeatureEvalRating, readonly string[]>>;
  collectContext: (target: {
    kind: FeatureEvalTargetKind;
    botId: string;
    threadId: string;
    messageId?: string;
    mode: FeatureEvalContextMode;
  }) => Promise<Record<string, unknown>> | Record<string, unknown>;
}

const SENSITIVE_FIELD_RE =
  /(?:api[_-]?key|secret|token|password|passphrase|authorization|cookie|private[_-]?key)/i;
const STRICT_SENSITIVE_FIELD_RE =
  /(?:api[_-]?key|secret|password|passphrase|authorization|cookie|private[_-]?key)/i;
const TOKEN_COUNT_FIELD_RE =
  /(?:^tokens$|tokens$|(?:context|window|input|output|total|prompt|completion|reasoning|cached?|budget|max)[_-]?tokens?$)/i;

function shouldRedactField(key: string, value: unknown): boolean {
  if (STRICT_SENSITIVE_FIELD_RE.test(key)) return true;
  if (!SENSITIVE_FIELD_RE.test(key)) return false;
  const isSafeNumericStat = (typeof value === "number" && Number.isFinite(value)) || value === null;
  return !(isSafeNumericStat && TOKEN_COUNT_FIELD_RE.test(key));
}

function isAsciiLetter(ch: string): boolean {
  const code = ch.codePointAt(0) ?? -1;
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiAlnum(ch: string): boolean {
  const code = ch.codePointAt(0) ?? -1;
  return isAsciiLetter(ch) || (code >= 48 && code <= 57);
}

function isEmailLocalChar(ch: string): boolean {
  return isAsciiAlnum(ch) || ch === "." || ch === "_" || ch === "%" || ch === "+" || ch === "-";
}

function isEmailDomainChar(ch: string): boolean {
  return isAsciiAlnum(ch) || ch === "." || ch === "-";
}

function isValidEmailDomain(domain: string): boolean {
  if (!domain.includes(".")) return false;
  const labels = domain.split(".");
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (!label || label.startsWith("-") || label.endsWith("-")) return false;
  }
  const tld = labels.at(-1)!;
  if (tld.length < 2) return false;
  for (const ch of tld) {
    if (!isAsciiLetter(ch)) return false;
  }
  return true;
}

function findEmailRangeAt(text: string, atIndex: number): readonly [number, number] | null {
  let start = atIndex;
  while (start > 0 && isEmailLocalChar(text[start - 1]!)) {
    start -= 1;
  }
  while (start < atIndex && text[start] === ".") {
    start += 1;
  }
  if (start === atIndex) return null;

  let end = atIndex + 1;
  while (end < text.length && isEmailDomainChar(text[end]!)) {
    end += 1;
  }
  while (end > atIndex + 1 && (text[end - 1] === "." || text[end - 1] === "-")) {
    end -= 1;
  }
  if (!isValidEmailDomain(text.slice(atIndex + 1, end))) {
    return null;
  }

  while (start > 0 && text[start - 1] === "@") {
    start -= 1;
  }
  return [start, end];
}

/** Linear-time email address stripper safe against ReDoS and partial `@` patterns. */
export function stripEmails(text: string): string {
  if (!text.includes("@")) return text;
  const chunks: string[] = [];
  let cursor = 0;
  let i = 0;
  while (i < text.length) {
    if (text[i] === "@") {
      const range = findEmailRangeAt(text, i);
      if (range) {
        const rangeStart = Math.max(cursor, range[0]);
        if (rangeStart > cursor) {
          chunks.push(text.slice(cursor, rangeStart));
        }
        cursor = Math.max(cursor, range[1]);
        i = cursor;
        continue;
      }
    }
    i += 1;
  }
  if (cursor < text.length) {
    chunks.push(text.slice(cursor));
  }
  return chunks.join("");
}

const URI_CREDENTIALS_RE = /\b([a-z][a-z0-9+.-]{1,15}:\/\/)[^/\s:@]{1,64}:[^/\s@]{1,128}@/gi;
const JSON_STRING_FIELD_RE = /"([^"\r\n]{1,64})"\s*:\s*"[^"\r\n]{6,}"/g;
const SENSITIVE_KEY_NAME_RE = /(?:api[_-]?key|secret|token|password|passphrase)/i;

function redactUriCredentials(text: string): string {
  return text.replace(URI_CREDENTIALS_RE, "$1[REDACTED]@");
}

function redactCloudAndProviderTokens(text: string): string {
  return text
    .replace(/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9._-]{8,}\b/g, "[REDACTED_KEY]")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g, "[REDACTED_KEY]")
    .replace(/\bgithub_pat_\w{20,}\b/g, "[REDACTED_KEY]")
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[REDACTED_KEY]")
    .replace(/\bAIza[0-9A-Za-z_-]{30,}\b/g, "[REDACTED_KEY]")
    .replace(/\bhf_[A-Za-z0-9]{20,}\b/g, "[REDACTED_KEY]")
    .replace(/\bnpm_[A-Za-z0-9]{20,}\b/g, "[REDACTED_KEY]")
    .replace(/\b(?:ph|pg|tok|key)_[a-z0-9._+-]{12,}\b/gi, "[REDACTED_TOKEN]");
}

function redactJsonSecretValues(text: string): string {
  return text.replace(JSON_STRING_FIELD_RE, (match, key: string) =>
    SENSITIVE_KEY_NAME_RE.test(key) ? `"${key}":"[REDACTED]"` : match,
  );
}

const PLACEHOLDER_VALUE_PATTERNS: readonly RegExp[] = [
  /^:[a-z_][a-z0-9_]*$/,
  /^\$[A-Z_][A-Z0-9_]*$/,
  /^\?\d*$/,
  /^<[^>]+>$/,
  /^\$\{[^}]+\}$/,
  /^%\w+%$/,
];

function isPlaceholderValue(val: string): boolean {
  for (const re of PLACEHOLDER_VALUE_PATTERNS) {
    if (re.test(val)) return true;
  }
  return false;
}

const UPPER_ENV_SECRET_RE = /\b([A-Z][A-Z0-9_]*)\s*=\s*(['"]?)([^\s'"]{6,})\2/g;
const QUOTED_SECRET_ASSIGN_RE = /\b([a-z]\w*)\s*=\s*(['"])([^\r\n'"]{6,})\2/gi;

function redactSecretAssignment(
  match: string,
  key: string,
  quote: string,
  val: string,
  preserveQuote: boolean,
): string {
  if (!SENSITIVE_KEY_NAME_RE.test(key) || isPlaceholderValue(val)) {
    return match;
  }
  return preserveQuote && quote ? `${key}=${quote}[REDACTED]${quote}` : `${key}=[REDACTED]`;
}

/** Strips URI credentials, emails, credential-like tokens, JSON secret values, and env assignments before telemetry leaves the host. */
export function redactSensitiveText(raw: string): string {
  // Run URI credential redaction before stripEmails so dotless and dotted internal hosts stay intact.
  const withoutEmails = stripEmails(redactUriCredentials(raw));
  return redactJsonSecretValues(redactCloudAndProviderTokens(withoutEmails))
    .replace(/\bBearer\s+[A-Za-z0-9._+/=-]{8,}\b/gi, "Bearer [REDACTED]")
    .replace(
      /(-----BEGIN [A-Z0-9 ]{0,48}PRIVATE KEY-----)[\s\S]*?(-----END [A-Z0-9 ]{0,48}PRIVATE KEY-----)/g,
      "$1[REDACTED]$2",
    )
    .replace(UPPER_ENV_SECRET_RE, (match, key: string, quote: string, val: string) =>
      redactSecretAssignment(match, key, quote, val, false),
    )
    .replace(QUOTED_SECRET_ASSIGN_RE, (match, key: string, quote: string, val: string) =>
      redactSecretAssignment(match, key, quote, val, true),
    );
}

/** Recursively redacts sensitive fields and strings in captured evaluation context objects. */
export function redactSensitivePayload<T>(value: T, depth = 0): T {
  if (value === null || value === undefined) return value;
  if (depth > 6) return "[TRUNCATED]" as unknown as T;
  if (typeof value === "string") return redactSensitiveText(value).slice(0, 4_000) as unknown as T;
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    return value.slice(0, 40).map((item) => redactSensitivePayload(item, depth + 1)) as unknown as T;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = shouldRedactField(k, v) ? "[REDACTED]" : redactSensitivePayload(v, depth + 1);
    }
    return out as T;
  }
  return String(value) as unknown as T;
}
