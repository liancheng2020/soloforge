import type {
  AgentRole,
  BillingMode,
  CandidateDigestVersion,
  ExecutionMode,
  FailureCode,
  ModelVerificationStatus,
  NumberedAcceptanceCriterion,
  UsageDataSource,
} from "./types.js";

export const CURRENT_STATE_SCHEMA_VERSION = 1;

export const WORKFLOW_MODES = [
  "collab_v01",
  "fan_in_verify",
  "four_role_v02b",
  "four_role_v02c",
] as const;
export type WorkflowMode = (typeof WORKFLOW_MODES)[number];

export const TASK_STATUSES = [
  "queued",
  "running",
  "waiting_decision",
  "ready_for_delivery",
  "delivering",
  "needs_inspection",
  "completed",
  "failed",
  "blocked",
  "cancelling",
  "cancelled",
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const REQUIREMENT_VERSION_STATUSES = [
  "draft",
  "frozen",
  "superseded",
  "needs_clarification",
] as const;
export type RequirementVersionStatus = (typeof REQUIREMENT_VERSION_STATUSES)[number];

export const NODE_TYPES = ["design", "develop", "test_plan", "verify", "review"] as const;
export type NodeType = (typeof NODE_TYPES)[number];

export const NODE_ROLES = ["designer", "developer", "tester", "reviewer", "verifier"] as const;
export type NodeRole = (typeof NODE_ROLES)[number];

export const NODE_STATUSES = [
  "pending",
  "ready",
  "running",
  "completed",
  "failed",
  "blocked",
  "needs_inspection",
  "cancelled",
  "superseded",
] as const;
export type NodeStatus = (typeof NODE_STATUSES)[number];

export const DEPENDENCY_TYPES = [
  "requirement",
  "candidate",
  "test_plan",
  "verification",
  "gate",
] as const;
export type DependencyType = (typeof DEPENDENCY_TYPES)[number];

export const ATTEMPT_STATUSES = [
  "running",
  "completed",
  "failed",
  "blocked",
  "timed_out",
  "cancelled",
  "unconfirmed_exit",
  "unknown_outcome",
  "superseded",
] as const;
export type AttemptStatus = (typeof ATTEMPT_STATUSES)[number];

export const LEASE_STATUSES = [
  "active",
  "released",
  "expired",
  "revoked",
  "unconfirmed_exit",
] as const;
export type LeaseStatus = (typeof LEASE_STATUSES)[number];

export const CANDIDATE_STATUSES = [
  "sealing",
  "sealed",
  "verified",
  "rejected",
  "superseded",
  "invalidated",
] as const;
export type CandidateStatus = (typeof CANDIDATE_STATUSES)[number];

export const EVIDENCE_TYPES = [
  "design_report",
  "developer_report",
  "candidate_diff",
  "baseline_verifier",
  "candidate_verifier",
  "clean_replay_verifier",
  "test_plan",
  "independent_cases",
  "verification_report",
  "profile_verification_evidence",
  "review_report",
  "collab_report",
] as const;
export type EvidenceType = (typeof EVIDENCE_TYPES)[number];

export const EVENT_TYPES = [
  "task_created",
  "requirement_created",
  "requirement_frozen",
  "requirement_superseded",
  "node_created",
  "node_dispatched",
  "node_status_changed",
  "attempt_started",
  "attempt_completed",
  "attempt_failed",
  "candidate_sealed",
  "candidate_status_changed",
  "evidence_recorded",
  "task_status_changed",
  "task_cancel_requested",
  "task_cancelled",
  "lease_acquired",
  "lease_released",
  "lease_blocked",
  "recovery_checked",
  "recovery_blocked",
  "event_deduplicated",
  "event_rejected",
  "decision_requested",
  "decision_resolved",
  "decision_rejected",
  "decision_expired",
  "notification_delivery_confirmed",
  "disagreement_classified",
  "supplement_requested",
  "execution_limit_reached",
  "safe_retry_scheduled",
  "delivery_intent_created",
  "delivery_commit_created",
  "delivery_pushed",
  "delivery_failed",
  "delivery_reconciled",
  "delivery_needs_inspection",
] as const;
export type OrchestrationEventType = (typeof EVENT_TYPES)[number];

export const EVENT_PROCESSING_RESULTS = [
  "applied",
  "deduplicated",
  "rejected_stale",
  "rejected_lease_invalid",
  "rejected_invalid_transition",
  "rejected_evidence_invalid",
  "rejected_cancelled",
  "rejected_conflict",
] as const;
export type EventProcessingResult = (typeof EVENT_PROCESSING_RESULTS)[number];

export const WORKSPACE_LEASE_STATUSES = [
  "active",
  "blocked_unconfirmed_exit",
  "waiting_decision",
] as const;
export type WorkspaceLeaseStatus = (typeof WORKSPACE_LEASE_STATUSES)[number];

export const RECOVERY_VERDICTS = [
  "resumable",
  "blocked_active_writer",
  "needs_inspection",
  "already_terminal",
  "cancelled",
  "waiting_decision",
] as const;
export type RecoveryVerdict = (typeof RECOVERY_VERDICTS)[number];

export const ORCHESTRATION_FAILURE_CODES = [
  "invalid_state_transition",
  "stale_requirement_version",
  "stale_round",
  "stale_attempt",
  "invalid_or_expired_lease",
  "task_cancelled",
  "duplicate_event_id",
  "duplicate_business_completion",
  "evidence_missing",
  "evidence_digest_mismatch",
  "evidence_version_mismatch",
  "candidate_digest_mismatch",
  "candidate_evidence_mismatch",
  "candidate_not_authorized",
  "unsealed_attempt_artifact",
  "exit_unconfirmed",
  "unknown_process_state",
  "writer_lease_busy",
  "writer_lease_blocked",
  "paid_call_authorization_required",
  "dependencies_incomplete",
  "task_not_found",
  "config_snapshot_mismatch",
  "requirement_mismatch",
  "workflow_mode_unsupported",
  "hard_check_violation",
  "requirement_ambiguous",
  "decision_pending",
  "decision_expired",
  "decision_cancelled",
  "decision_cross_task",
  "decision_stale",
  "decision_conflict",
  "decision_invalid_option",
  "no_progress_detected",
  "execution_limit_exceeded",
  "budget_limit_exceeded",
  "strict_monetary_budget_unsupported",
  "count_and_time_acceptance_required",
  "monetary_cost_unverifiable",
  "stage_timeout",
  "task_time_limit",
  "environment_error",
  "tool_missing",
  "transient_readonly_failure",
  "delivery_not_authorized",
  "delivery_snapshot_changed",
  "delivery_branch_conflict",
  "delivery_push_unknown",
  "delivery_remote_conflict",
  "delivery_failed",
] as const;
export type OrchestrationFailureCode = (typeof ORCHESTRATION_FAILURE_CODES)[number];

export type CombinedFailureCode = FailureCode | OrchestrationFailureCode;

export const VALID_TASK_TRANSITIONS: Readonly<Record<TaskStatus, ReadonlySet<TaskStatus>>> = {
  queued: new Set<TaskStatus>([
    "running",
    "waiting_decision",
    "blocked",
    "needs_inspection",
    "cancelling",
    "cancelled",
  ]),
  running: new Set<TaskStatus>([
    "waiting_decision",
    "ready_for_delivery",
    "needs_inspection",
    "completed",
    "failed",
    "blocked",
    "cancelling",
    "cancelled",
  ]),
  waiting_decision: new Set<TaskStatus>([
    "running",
    "needs_inspection",
    "blocked",
    "cancelling",
    "cancelled",
  ]),
  ready_for_delivery: new Set<TaskStatus>(["delivering", "completed", "running", "cancelling", "cancelled", "needs_inspection"]),
  delivering: new Set<TaskStatus>(["completed", "ready_for_delivery", "needs_inspection"]),
  needs_inspection: new Set<TaskStatus>(["running", "ready_for_delivery", "delivering", "completed", "blocked", "failed", "cancelling", "cancelled"]),
  blocked: new Set<TaskStatus>([
    "running",
    "waiting_decision",
    "needs_inspection",
    "cancelling",
    "cancelled",
    "failed",
  ]),
  completed: new Set<TaskStatus>([]),
  failed: new Set<TaskStatus>(["running", "cancelling", "cancelled"]),
  cancelling: new Set<TaskStatus>(["cancelled", "needs_inspection"]),
  cancelled: new Set<TaskStatus>([]),
};

export const VALID_NODE_TRANSITIONS: Readonly<Record<NodeStatus, ReadonlySet<NodeStatus>>> = {
  pending: new Set<NodeStatus>(["ready", "cancelled", "superseded"]),
  ready: new Set<NodeStatus>(["running", "blocked", "needs_inspection", "cancelled", "superseded"]),
  running: new Set<NodeStatus>([
    "completed",
    "failed",
    "blocked",
    "needs_inspection",
    "cancelled",
    "superseded",
  ]),
  needs_inspection: new Set<NodeStatus>(["ready", "blocked", "failed", "cancelled", "superseded"]),
  blocked: new Set<NodeStatus>(["ready", "needs_inspection", "cancelled", "superseded"]),
  completed: new Set<NodeStatus>(["superseded"]),
  failed: new Set<NodeStatus>(["ready", "superseded"]),
  cancelled: new Set<NodeStatus>([]),
  superseded: new Set<NodeStatus>([]),
};

export const VALID_ATTEMPT_TRANSITIONS: Readonly<Record<AttemptStatus, ReadonlySet<AttemptStatus>>> = {
  running: new Set<AttemptStatus>([
    "completed",
    "failed",
    "blocked",
    "timed_out",
    "cancelled",
    "unconfirmed_exit",
    "unknown_outcome",
    "superseded",
  ]),
  completed: new Set<AttemptStatus>([]),
  failed: new Set<AttemptStatus>([]),
  blocked: new Set<AttemptStatus>([]),
  timed_out: new Set<AttemptStatus>([]),
  cancelled: new Set<AttemptStatus>([]),
  unconfirmed_exit: new Set<AttemptStatus>([]),
  unknown_outcome: new Set<AttemptStatus>([]),
  superseded: new Set<AttemptStatus>([]),
};

export const VALID_CANDIDATE_TRANSITIONS: Readonly<
  Record<CandidateStatus, ReadonlySet<CandidateStatus>>
> = {
  sealing: new Set<CandidateStatus>(["sealed", "invalidated"]),
  sealed: new Set<CandidateStatus>(["verified", "rejected", "superseded", "invalidated"]),
  verified: new Set<CandidateStatus>(["superseded", "invalidated"]),
  rejected: new Set<CandidateStatus>(["superseded", "invalidated"]),
  superseded: new Set<CandidateStatus>([]),
  invalidated: new Set<CandidateStatus>([]),
};

export function canTransitionTask(from: TaskStatus, to: TaskStatus): boolean {
  return VALID_TASK_TRANSITIONS[from].has(to);
}

export function canTransitionNode(from: NodeStatus, to: NodeStatus): boolean {
  return VALID_NODE_TRANSITIONS[from].has(to);
}

export function canTransitionAttempt(from: AttemptStatus, to: AttemptStatus): boolean {
  return VALID_ATTEMPT_TRANSITIONS[from].has(to);
}

export function canTransitionCandidate(from: CandidateStatus, to: CandidateStatus): boolean {
  return VALID_CANDIDATE_TRANSITIONS[from].has(to);
}

export function isTaskStatus(value: unknown): value is TaskStatus {
  return typeof value === "string" && (TASK_STATUSES as readonly string[]).includes(value);
}

export function isNodeStatus(value: unknown): value is NodeStatus {
  return typeof value === "string" && (NODE_STATUSES as readonly string[]).includes(value);
}

export function isNodeType(value: unknown): value is NodeType {
  return typeof value === "string" && (NODE_TYPES as readonly string[]).includes(value);
}

export function isNodeRole(value: unknown): value is NodeRole {
  return typeof value === "string" && (NODE_ROLES as readonly string[]).includes(value);
}

export function isAttemptStatus(value: unknown): value is AttemptStatus {
  return typeof value === "string" && (ATTEMPT_STATUSES as readonly string[]).includes(value);
}

export function isCandidateStatus(value: unknown): value is CandidateStatus {
  return typeof value === "string" && (CANDIDATE_STATUSES as readonly string[]).includes(value);
}

export function isEvidenceType(value: unknown): value is EvidenceType {
  return typeof value === "string" && (EVIDENCE_TYPES as readonly string[]).includes(value);
}

export function isWorkflowMode(value: unknown): value is WorkflowMode {
  return typeof value === "string" && (WORKFLOW_MODES as readonly string[]).includes(value);
}

export interface TaskRecord {
  readonly taskId: string;
  readonly collabId: string | null;
  readonly workflowMode: WorkflowMode;
  readonly workspaceKey: string;
  readonly baselineRef: string;
  readonly currentRequirementVersion: number;
  readonly status: TaskStatus;
  readonly stateVersion: number;
  readonly configSnapshot: Readonly<Record<string, unknown>>;
  readonly evidenceDir: string;
  readonly statusReason: string | null;
  readonly failureCode: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface RequirementVersionRecord {
  readonly id: number;
  readonly taskId: string;
  readonly version: number;
  readonly status: RequirementVersionStatus;
  readonly rawRequirement: string;
  readonly frozenRequirementSummary: string | null;
  readonly acceptanceCriteria: readonly NumberedAcceptanceCriterion[];
  readonly requirementDigest: string | null;
  readonly sourceDesignId: string | null;
  readonly sourceReportPath: string | null;
  readonly parentVersion: number | null;
  readonly createdAt: string;
  readonly frozenAt: string | null;
}

export interface ExecutionNodeRecord {
  readonly nodeId: string;
  readonly taskId: string;
  readonly nodeKey: string;
  readonly nodeType: NodeType;
  readonly role: NodeRole;
  readonly requirementVersion: number;
  readonly round: number;
  readonly status: NodeStatus;
  readonly inputVersion: string;
  readonly candidateId: string | null;
  readonly candidateDigest: string | null;
  readonly verificationPlanVersion: string | null;
  readonly dispatchDedupKey: string;
  readonly latestAttemptNo: number;
  readonly activeAttemptId: string | null;
  readonly resultSummary: string | null;
  readonly failureCode: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface NodeDependencyRecord {
  readonly id: number;
  readonly taskId: string;
  readonly nodeId: string;
  readonly dependsOnNodeId: string;
  readonly dependencyType: DependencyType;
  readonly requiredStatus: NodeStatus;
}

export interface ExecutionAttemptRecord {
  readonly attemptId: string;
  readonly taskId: string;
  readonly nodeId: string;
  readonly attemptNo: number;
  readonly requirementVersion: number;
  readonly round: number;
  readonly role: NodeRole;
  readonly executorKind: string;
  readonly executionMode: ExecutionMode | "programmatic";
  readonly leaseToken: string;
  readonly holderPid: number | null;
  readonly childPid: number | null;
  readonly leaseExpiresAt: string;
  readonly leaseStatus: LeaseStatus;
  readonly inputVersion: string;
  readonly status: AttemptStatus;
  readonly completionFingerprint: string | null;
  readonly cliVersion: string | null;
  readonly requestedModel: string | null;
  readonly returnedModel: string | null;
  readonly verifiedUpstreamModel: string | null;
  readonly modelVerificationStatus: ModelVerificationStatus | null;
  readonly usageSource: UsageDataSource | null;
  readonly billingMode: BillingMode | null;
  readonly cliLaunchCount: number | null;
  readonly totalTokens: number | null;
  readonly costUsd: number | null;
  readonly exitConfirmed: boolean | null;
  readonly artifactSealed: boolean;
  readonly artifactRefs: Readonly<Record<string, string | null>>;
  readonly failureCode: string | null;
  readonly errorSummary: string | null;
  readonly startedAt: string;
  readonly finishedAt: string | null;
}

export interface CandidateRecord {
  readonly candidateId: string;
  readonly taskId: string;
  readonly requirementVersion: number;
  readonly round: number;
  readonly nodeId: string;
  readonly attemptId: string;
  readonly sourceRunId: string;
  readonly candidateDigest: string;
  readonly candidateDigestVersion: CandidateDigestVersion;
  readonly diffSha256: string;
  readonly snapshotSha256: string;
  readonly changedFiles: readonly string[];
  readonly diffPath: string;
  readonly reportPath: string;
  readonly status: CandidateStatus;
  readonly createdAt: string;
  readonly sealedAt: string | null;
}

export interface EvidenceRecord {
  readonly evidenceId: string;
  readonly taskId: string;
  readonly nodeId: string | null;
  readonly attemptId: string | null;
  readonly candidateId: string | null;
  readonly candidateDigest: string | null;
  readonly requirementVersion: number;
  readonly verificationPlanVersion: string | null;
  readonly evidenceType: EvidenceType;
  readonly contentSha256: string;
  readonly filePath: string;
  readonly summary: Readonly<Record<string, unknown>>;
  readonly valid: boolean;
  readonly createdAt: string;
}

export interface OrchestrationEventRecord {
  readonly seq: number;
  readonly eventId: string;
  readonly taskId: string;
  readonly requirementVersion: number;
  readonly nodeId: string | null;
  readonly round: number | null;
  readonly attemptId: string | null;
  readonly attemptNo: number | null;
  readonly leaseToken: string | null;
  readonly candidateId: string | null;
  readonly eventType: OrchestrationEventType;
  readonly businessDedupKey: string | null;
  readonly processingResult: EventProcessingResult;
  readonly rejectionReason: string | null;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly createdAt: string;
}

export interface WorkspaceLeaseRecord {
  readonly workspaceKey: string;
  readonly taskId: string;
  readonly nodeId: string | null;
  readonly attemptId: string | null;
  readonly leaseToken: string;
  readonly holderPid: number;
  readonly childPid: number | null;
  readonly status: WorkspaceLeaseStatus;
  readonly acquiredAt: string;
  readonly expiresAt: string;
  readonly updatedAt: string;
  readonly reason: string;
}

export interface EvidenceIntegrityCheck {
  readonly evidenceId: string;
  readonly evidenceType: EvidenceType;
  readonly filePath: string;
  readonly expectedSha256: string;
  readonly actualSha256: string | null;
  readonly exists: boolean;
  readonly digestMatches: boolean;
  readonly valid: boolean;
  readonly reason: string;
}

export interface TaskDetailSnapshot {
  readonly task: TaskRecord;
  readonly requirementVersions: readonly RequirementVersionRecord[];
  readonly nodes: readonly ExecutionNodeRecord[];
  readonly dependencies: readonly NodeDependencyRecord[];
  readonly attempts: readonly ExecutionAttemptRecord[];
  readonly candidates: readonly CandidateRecord[];
  readonly evidences: readonly EvidenceRecord[];
  readonly events: readonly OrchestrationEventRecord[];
  readonly workspaceLease: WorkspaceLeaseRecord | null;
  readonly evidenceIntegrity: readonly EvidenceIntegrityCheck[];
}

export interface EvidenceInput {
  readonly evidenceType: EvidenceType;
  readonly filePath: string;
  readonly contentSha256: string;
  readonly candidateId?: string | null;
  readonly candidateDigest?: string | null;
  readonly requirementVersion?: number;
  readonly verificationPlanVersion?: string | null;
  readonly summary?: Readonly<Record<string, unknown>>;
}

export interface AttemptTelemetryInput {
  readonly cliVersion?: string | null;
  readonly requestedModel?: string | null;
  readonly returnedModel?: string | null;
  readonly verifiedUpstreamModel?: string | null;
  readonly modelVerificationStatus?: ModelVerificationStatus | null;
  readonly usageSource?: UsageDataSource | null;
  readonly billingMode?: BillingMode | null;
  readonly cliLaunchCount?: number | null;
  readonly totalTokens?: number | null;
  readonly costUsd?: number | null;
  readonly exitConfirmed?: boolean | null;
  readonly artifactRefs?: Readonly<Record<string, string | null>>;
}

export interface RecoveryInspectionResult {
  readonly taskId: string;
  readonly verdict: RecoveryVerdict;
  readonly canResume: boolean;
  readonly taskStatus: TaskStatus;
  readonly requiresExplicitPaidAuthorization: boolean;
  readonly nextReadyNodeIds: readonly string[];
  readonly blockers: readonly string[];
  readonly failureCodes: readonly string[];
  readonly workspaceLease: WorkspaceLeaseRecord | null;
  readonly writerLockPresent: boolean;
  readonly writerLockStatus: string | null;
  readonly unsealedAttemptIds: readonly string[];
  readonly evidenceFailures: readonly EvidenceIntegrityCheck[];
  readonly summary: string;
}

export interface CandidateAuthorizationResult {
  readonly authorized: boolean;
  readonly taskId: string;
  readonly candidateId: string;
  readonly candidateDigest: string;
  readonly requirementVersion: number;
  readonly verificationPlanVersion: string | null;
  readonly failureCode: string | null;
  readonly reason: string;
  readonly profileEvidenceId?: string;
  readonly matchedEvidenceIds: readonly string[];
}

export type RoleProfileKind = AgentRole;
