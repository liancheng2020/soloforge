import type {
  BudgetEnforcementMode, LedgerSettlementStatus, MonetaryBudgetSummary, UsageAttemptDetail,
  UsageCompleteness, UsageRoleBreakdown, UsageTokenTotals, V02CLimits,
} from "../../../shared/contracts/budget.js";
import type {
  CandidateAuthorizationResult, CandidateStatus, NodeRole, NodeType, TaskDetailSnapshot, TaskRecord,
  TaskStatus,
} from "../../storage/stateTypes.js";
import type {
  AgentRole, BillingMode, CostBasis, CrossModelIndependenceReport, IndependencePolicy,
  ModelVerificationStatus, NumberedAcceptanceCriterion, RunStatus, UsageDataSource,
} from "../../types.js";
import type { V02BMinimalFailureHandoff } from "../../verification/planVerifier.js";
export {
  BUDGET_ENFORCEMENT_MODES,
  LEDGER_SETTLEMENT_STATUSES,
  USAGE_COMPLETENESS_VALUES,
  USAGE_LEDGER_ROLES,
  V02C_LIMIT_DEFAULTS,
  type BudgetEnforcementMode,
  type BudgetGuardrailSummary,
  type BudgetPolicyConfig,
  type LedgerSettlementStatus,
  type MonetaryBudgetSummary,
  type UsageAttemptDetail,
  type UsageCompleteness,
  type UsageLedgerRole,
  type UsageRoleBreakdown,
  type UsageTokenTotals,
  type V02CLimits,
} from "../../../shared/contracts/budget.js";

export const V02C_SCENARIOS = [
  "normal",
  "authority_violation",
  "supplement_defect",
  "supplement_correct",
  "human_ambiguity",
  "human_ambiguity_test_plan",
  "human_ambiguity_develop",
  "human_ambiguity_review",
  "no_progress",
  "different_defects",
  "role_limit",
  "stage_timeout",
  "task_time_limit",
  "human_wait",
  "environment_error",
  "strict_independence",
] as const;
export type V02CScenario = (typeof V02C_SCENARIOS)[number];

export const V02C_DISAGREEMENT_CATEGORIES = [
  "hard_check_violation",
  "implementation_defect",
  "evidence_insufficient",
  "acceptance_ambiguity",
  "environment_error",
  "tool_missing",
  "permission_denied",
  "no_progress",
  "execution_limit",
  "independence_blocked",
  "candidate_passed",
] as const;
export type V02CDisagreementCategory = (typeof V02C_DISAGREEMENT_CATEGORIES)[number];

export const V02C_DECISION_STATUSES = [
  "pending",
  "resolved",
  "expired",
  "cancelled",
] as const;
export type V02CDecisionStatus = (typeof V02C_DECISION_STATUSES)[number];

export interface ExecutorBudgetCapability {
  readonly hardCapEnforced: boolean;
  readonly verified: boolean;
  readonly source: string;
  readonly executorKind?: string;
  readonly note?: string;
}

export interface V02CBudgetPolicyInput {
  readonly enforcementMode?: BudgetEnforcementMode;
  readonly maxBudgetUsd?: number | null;
  readonly estimatedAttemptCostUsd?: number | null;
  readonly hardCapEnforced?: boolean;
  readonly countAndTimeLimitsAccepted?: boolean;
}

export interface V02CTaskPolicy extends V02CLimits {
  readonly profileBinding: string | null;
  readonly taskId: string;
  readonly budgetMode: BudgetEnforcementMode;
  readonly maxBudgetUsd: number | null;
  readonly estimatedAttemptCostUsd: number | null;
  readonly hardCapEnforced: boolean;
  readonly countAndTimeLimitsAccepted: boolean;
  readonly legacyPreV04CPolicy?: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface V02CRequirementChange {
  readonly reason: string;
  readonly rawRequirementSuffix: string;
  readonly frozenRequirementSummary: string;
  readonly acceptanceCriteria: readonly NumberedAcceptanceCriterion[];
}

export interface V02CDecisionOption {
  readonly option: string;
  readonly label: string;
  readonly impact: string;
  readonly recommended: boolean;
  readonly requirementChange?: V02CRequirementChange;
}

export interface V02CDecisionRecord {
  readonly decisionId: string;
  readonly taskId: string;
  readonly issueKey: string;
  readonly sourceRole: AgentRole | null;
  readonly stageType: NodeType | null;
  readonly round: number | null;
  readonly nodeId: string | null;
  readonly attemptId: string | null;
  readonly requirementVersion: number;
  readonly candidateId: string | null;
  readonly status: V02CDecisionStatus;
  readonly question: string;
  readonly description: string;
  readonly options: readonly V02CDecisionOption[];
  readonly recommendedOption: string;
  readonly evidenceRefs: readonly string[];
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly resolvedAt: string | null;
  readonly chosenOption: string | null;
  readonly userNote: string | null;
  readonly finalDecisionSummary: string | null;
  readonly resultingRequirementVersion: number | null;
  readonly statusReason: string | null;
}

export interface V02CResolvedDecisionConclusion {
  readonly decisionId: string;
  readonly issueKey: string;
  readonly sourceRole: AgentRole | null;
  readonly stageType: NodeType | null;
  readonly round: number | null;
  readonly requirementVersion: number;
  readonly resultingRequirementVersion: number | null;
  readonly chosenOption: string;
  readonly chosenLabel: string;
  readonly chosenImpact: string;
  readonly requirementUpgraded: boolean;
}

export interface V02CDecisionRequestInput {
  readonly taskId: string;
  readonly issueKey: string;
  readonly sourceRole?: AgentRole | null;
  readonly stageType?: NodeType | null;
  readonly round?: number | null;
  readonly nodeId?: string | null;
  readonly attemptId?: string | null;
  readonly candidateId?: string | null;
  readonly requirementVersion?: number;
  readonly question: string;
  readonly description: string;
  readonly options: readonly V02CDecisionOption[];
  readonly recommendedOption: string;
  readonly evidenceRefs: readonly string[];
  readonly beforeCommitHook?: () => void;
}

export interface V02CDecisionRequestResult {
  readonly ok: boolean;
  readonly deduplicated: boolean;
  readonly decision: V02CDecisionRecord | null;
  readonly failureCode: string | null;
  readonly reason: string;
}

export interface V02CDecideInput {
  readonly taskId: string;
  readonly decisionId: string;
  readonly option: string;
  readonly note?: string | null;
}

export interface V02CDecideResult {
  readonly accepted: boolean;
  readonly idempotent: boolean;
  readonly failureCode: string | null;
  readonly reason: string;
  readonly decision: V02CDecisionRecord | null;
  readonly task: TaskRecord | null;
  readonly resultingRequirementVersion: number | null;
}

export interface V02CUsageLedgerEntry {
  readonly quotaKey: string;
  readonly taskId: string;
  readonly nodeId: string | null;
  readonly attemptId: string | null;
  readonly role: NodeRole | null;
  readonly category: "role_start" | "programmatic_verify";
  readonly units: number;
  readonly cliLaunches: number | null;
  readonly modelApiRequests: number | null;
  readonly safeRetry: boolean;
  readonly logicalRound: number | null;
  readonly requestedModel: string | null;
  readonly returnedModel: string | null;
  readonly verifiedUpstreamModel: string | null;
  readonly modelVerificationStatus: ModelVerificationStatus | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheCreationTokens: number | null;
  readonly totalTokens: number | null;
  readonly usageSource: UsageDataSource | null;
  readonly billingMode: BillingMode | null;
  readonly costSource: CostBasis | UsageDataSource | null;
  readonly reservedCostUsd: number | null;
  readonly settledCostUsd: number | null;
  readonly settlementStatus: LedgerSettlementStatus;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly elapsedMs: number;
  readonly unknownCost: boolean;
  readonly createdAt: string;
}

export type V02CUsageSummaryCostBasis =
  | "verified_actual"
  | "cli_reported"
  | "cli_estimated"
  | "partial_subtotal"
  | "simulated"
  | "unknown";

export interface V02CUsageSummary {
  readonly roleStarts: number;
  readonly roleStartsByRole: Readonly<Record<NodeRole, number>>;
  readonly roleLaunchLimits: Readonly<Record<NodeRole, number | null>>;
  readonly remainingRoleLaunches: Readonly<Record<NodeRole, number | null>>;
  readonly developerReworkRounds: number;
  readonly programmaticVerifications: number;
  readonly safeRetryAttempts: number;
  readonly cliLaunches: number | null;
  readonly modelApiRequests: number | null;
  readonly knownModelApiRequestsSubtotal: number | null;
  readonly modelApiRequestsCompleteness: UsageCompleteness;
  readonly elapsedExecutionMs: number;
  readonly tokens: UsageTokenTotals;
  readonly costUsd: number | null;
  readonly knownCostSubtotalUsd: number | null;
  readonly costCompleteness: UsageCompleteness;
  readonly costKnownAttemptCount: number;
  readonly costUnknownAttemptCount: number;
  readonly costSources: readonly string[];
  readonly costBasis: V02CUsageSummaryCostBasis;
  readonly costNote: string;
  readonly monetary: MonetaryBudgetSummary;
  readonly byRole: readonly UsageRoleBreakdown[];
  readonly entries: readonly UsageAttemptDetail[];
  readonly limits: V02CLimits;
  readonly remaining: {
    readonly taskExecutionMs: number;
    readonly reworkRounds: number;
    readonly roleStarts: number;
    readonly safeRetries: number;
  };
}

export interface V02CDisagreementRecord {
  readonly decisionRecordId: number;
  readonly taskId: string;
  readonly requirementVersion: number;
  readonly round: number | null;
  readonly nodeId: string | null;
  readonly attemptId: string | null;
  readonly candidateId: string | null;
  readonly candidateDigest: string | null;
  readonly category: V02CDisagreementCategory;
  readonly reason: string;
  readonly criterionIds: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly failureSignature: string | null;
  readonly nextAction: string;
  readonly createdAt: string;
}

export interface V02CPlanRevisionRecord {
  readonly id: number;
  readonly taskId: string;
  readonly requirementVersion: number;
  readonly revision: number;
  readonly verificationPlanVersion: string;
  readonly previousPlanVersion: string | null;
  readonly planEvidenceId: string;
  readonly testerSessionId: string;
  readonly caseIds: readonly string[];
  readonly addedCaseIds: readonly string[];
  readonly correctedCaseIds: readonly string[];
  readonly changeReason: string;
  readonly requestedByDecisionId: string | null;
  readonly createdAt: string;
}

export interface V02CFailureObservation {
  readonly id: number;
  readonly taskId: string;
  readonly requirementVersion: number;
  readonly developerRound: number;
  readonly candidateId: string;
  readonly verificationPlanVersion: string;
  readonly verificationNodeId: string;
  readonly verificationAttemptId: string;
  readonly failureCategory: string;
  readonly criteriaIds: readonly string[];
  readonly actualResults: readonly {
    readonly caseId: string;
    readonly criterionId: string;
    readonly actual: string;
  }[];
  readonly signature: string;
  readonly createdAt: string;
}

export interface V02CStageTelemetryOverride {
  readonly requestedModel?: string | null;
  readonly returnedModel?: string | null;
  readonly verifiedUpstreamModel?: string | null;
  readonly modelVerificationStatus?: ModelVerificationStatus | null;
  readonly cliLaunches?: number | null;
  readonly modelApiRequests?: number | null;
  readonly inputTokens?: number | null;
  readonly outputTokens?: number | null;
  readonly cacheReadTokens?: number | null;
  readonly cacheCreationTokens?: number | null;
  readonly totalTokens?: number | null;
  readonly usageSource?: UsageDataSource | null;
  readonly billingMode?: BillingMode | null;
  readonly costSource?: CostBasis | UsageDataSource | null;
  readonly estimatedReserveCostUsd?: number | null;
  readonly settledCostUsd?: number | null;
}

export interface V02CFaults {
  readonly ambiguityAt?: "design" | "test_plan" | "develop" | "review";
  readonly verifierTransientFailures?: number;
  readonly environmentFailureKind?: "environment_error" | "permission_denied" | "tool_missing";
  readonly stageDurationsMs?: Partial<Record<"design" | "test_plan" | "develop" | "verify" | "review", number>>;
  readonly roleDelaysMs?: Partial<Record<"design" | "test_plan" | "develop" | "review", number>>;
  readonly stageTelemetry?: Partial<Record<"design" | "test_plan" | "develop" | "review", V02CStageTelemetryOverride>>;
  readonly simulatedHumanWaitMs?: number;
  readonly unconfirmedTimeout?: boolean;
  readonly developerReplayFault?:
    | "cancelled_confirmed"
    | "cancelled_unconfirmed"
    | "failed"
    | "unconfirmed_exit";
  readonly verifierCancellationFault?: "cancelled_confirmed" | "cancelled_unconfirmed";
  readonly verifierWorkDelayMs?: number;
  readonly beforeReviewCommit?: (context: {
    readonly taskId: string;
    readonly nodeId: string;
    readonly attemptId: string;
    readonly candidateId: string;
    readonly reviewReportPath: string;
  }) => Promise<void> | void;
}

export interface V02CClock {
  now(): number;
  advance?(ms: number): void;
}

export interface SupervisedRepositoryRoleSnapshot {
  readonly toolKind: "codex_cli" | "claude_code_cli";
  readonly executionMode: "fake_cli" | "real_cli";
  readonly requestedModel: string;
  readonly fingerprint: string;
}

export interface SupervisedRepositoryRunInput {
  readonly sourceMode: "fake_cli" | "real_cli";
  readonly hostAuthorized: boolean;
  readonly isAuthorized: () => boolean;
  readonly binding: import("../../verification/projectProfileVerifier.js").ProjectProfileTaskBinding;
  readonly roles: Readonly<Record<import("../../types.js").AgentRole, SupervisedRepositoryRoleSnapshot>>;
  readonly roleProvider?: import("../../verification/projectProfileVerifier.js").ProjectProfileOfflineRoleProvider;
  readonly external?: import("../../roles/executor.js").ExternalOptions;
  readonly workbenchBinding?: Readonly<Record<string, unknown>>;
  readonly supervisedHostAuth: Readonly<Record<string, unknown>>;
  readonly commandTimeoutMs?: number;
  readonly casesTimeoutMs?: number;
  readonly extraEnv?: Readonly<Record<string, string>>;
}

export interface V02CRunOptions {
  readonly external?: import("../../roles/executor.js").ExternalOptions;
  readonly taskId?: string;
  readonly resumeOnly?: boolean;
  readonly evidenceBaseDir?: string;
  readonly evidenceBaseDirExplicit?: boolean;
  readonly stateDbPath?: string;
  readonly workspaceKey?: string;
  readonly workspaceKeyExplicit?: boolean;
  readonly requirement?: string;
  readonly independencePolicy?: IndependencePolicy;
  readonly independencePolicyExplicit?: boolean;
  readonly timeoutMs?: number;
  readonly timeoutMsExplicit?: boolean;
  readonly maxStagesToExecute?: number;
  readonly repoPath?: string;
  readonly scenario?: V02CScenario;
  readonly limits?: Partial<V02CLimits>;
  readonly budgetPolicy?: V02CBudgetPolicyInput;
  readonly roleMaxLaunches?: Readonly<Partial<Record<"designer" | "tester" | "developer" | "reviewer", number>>>;
  readonly tempWorkspaceParent?: string;
  readonly faults?: V02CFaults;
  readonly clock?: V02CClock;
  readonly signal?: AbortSignal;
  readonly preAcquiredWorkspaceLeaseToken?: string;
  readonly feishuDispatchPolicy?: import("../../notifications/types.js").FeishuNotificationDispatchPolicy;
  readonly projectProfileRun?: import("../../verification/projectProfileVerifier.js").ProjectProfileRunInput;
  readonly supervisedRun?: SupervisedRepositoryRunInput;
  readonly testHooks?: V02CRunTestHooks;
}

export interface V02CStageHookInfo {
  readonly taskId: string;
  readonly nodeId: string;
  readonly nodeKey: string;
  readonly nodeType: NodeType;
  readonly round: number;
  readonly requirementVersion: number;
  readonly attemptId: string;
}

export interface V02CRunTestHooks {
  readonly onStageStarted?: (info: V02CStageHookInfo) => void | Promise<void>;
  readonly beforeDecisionPauseCommit?: (info: V02CStageHookInfo) => void;
  readonly afterStageCommitted?: (info: V02CStageHookInfo) => void | Promise<void>;
}

export interface V02CHardCheckResult {
  readonly id: string;
  readonly passed: boolean;
  readonly reason: string;
  readonly evidenceRefs: readonly string[];
}

export interface V02CCandidateTrace {
  readonly candidateId: string;
  readonly round: number;
  readonly sourceRunId: string;
  readonly candidateDigest: string;
  readonly diffPath: string;
  readonly developerReportPath: string;
  readonly status: CandidateStatus;
  readonly verificationPlanVersions: readonly string[];
  readonly verificationPassed: boolean | null;
  readonly reviewReportPaths: readonly string[];
  readonly failedCriteria: readonly string[];
  readonly authorization: CandidateAuthorizationResult;
}

export type V02CRunStatus = RunStatus | "waiting_decision";

export interface V02CFourRoleReport {
  readonly schemaVersion: "v02c-four-role-report.1";
  readonly workflowMode: "four_role_v02c";
  readonly collabId: string;
  readonly taskId: string;
  readonly simulated: boolean;
  readonly executionMode: "mock" | "fake_cli" | "real_cli";
  readonly participants?: readonly import("../../types.js").RoleParticipantSummary[];
  readonly verifierIsAgent: false;
  readonly scenario: V02CScenario;
  readonly stateDbPath: string;
  readonly evidenceDir: string;
  readonly status: V02CRunStatus;
  readonly taskStatus: TaskStatus;
  readonly deliveryEligible: boolean;
  readonly failureCode: string | null;
  readonly stopReason: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  readonly requestedIndependencePolicy: IndependencePolicy;
  readonly independence: CrossModelIndependenceReport | null;
  readonly requirementVersion: number;
  readonly baselineRef: string;
  readonly designReportPath: string | null;
  readonly testPlanPath: string | null;
  readonly verificationPlanVersion: string | null;
  readonly candidates: readonly V02CCandidateTrace[];
  readonly reworkHandoff: V02BMinimalFailureHandoff | null;
  readonly finalCandidateId: string | null;
  readonly finalAuthorization: CandidateAuthorizationResult | null;
  readonly criteriaResults: readonly {
    readonly id: string;
    readonly status: "pass" | "fail" | "insufficient_evidence";
    readonly evidence: string;
  }[];
  readonly hardChecks: readonly V02CHardCheckResult[];
  readonly disagreements: readonly V02CDisagreementRecord[];
  readonly decisions: readonly V02CDecisionRecord[];
  readonly pendingDecisionId: string | null;
  readonly planRevisions: readonly V02CPlanRevisionRecord[];
  readonly supplementRecords: readonly {
    readonly verificationPlanVersion: string;
    readonly previousPlanVersion: string | null;
    readonly reason: string;
    readonly preservedCaseCount: number;
    readonly addedCaseIds: readonly string[];
  }[];
  readonly failureObservations: readonly V02CFailureObservation[];
  readonly developerReworkRounds: number;
  readonly usage: V02CUsageSummary;
  readonly progressQueryCount: 0;
  readonly orchestratorDecision: string;
  readonly sanitizedError: string | null;
  readonly reportPath: string;
}

export interface V02CRunResult {
  readonly taskId: string;
  readonly stateDbPath: string;
  readonly evidenceDir: string;
  readonly paused: boolean;
  readonly waitingForDecision: boolean;
  readonly resumed: boolean;
  readonly report: V02CFourRoleReport | null;
  readonly detail: TaskDetailSnapshot | null;
}
