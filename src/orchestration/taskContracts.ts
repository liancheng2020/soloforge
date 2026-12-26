import type {
  AttemptStatus,
  AttemptTelemetryInput,
  CandidateRecord,
  EventProcessingResult,
  EvidenceInput,
  ExecutionAttemptRecord,
  ExecutionNodeRecord,
  OrchestrationEventRecord,
  TaskRecord,
  WorkflowMode,
} from "../stateTypes.js";
import type { CandidateDigestVersion, ExecutionMode, NumberedAcceptanceCriterion } from "../types.js";

export interface CreateTaskInput {
  readonly taskId?: string;
  readonly collabId?: string | null;
  readonly workflowMode?: WorkflowMode;
  readonly workspaceKey?: string;
  readonly baselineRef?: string;
  readonly rawRequirement: string;
  readonly configSnapshot: Readonly<Record<string, unknown>>;
  readonly evidenceDir: string;
  readonly initialFrozenRequirement?: {
    readonly frozenRequirementSummary: string;
    readonly acceptanceCriteria: readonly NumberedAcceptanceCriterion[];
    readonly sourceDesignId?: string | null;
    readonly sourceReportPath?: string | null;
  };
}

export interface StartAttemptInput {
  readonly taskId: string;
  readonly nodeId: string;
  readonly executorKind: string;
  readonly executionMode: ExecutionMode | "programmatic";
  readonly holderPid?: number;
  readonly childPid?: number | null;
  readonly leaseTtlMs?: number;
  readonly workspaceLeaseToken?: string | null;
  readonly requireWorkspaceLease?: boolean;
}

export type StartAttemptResult =
  | {
      readonly started: true;
      readonly attempt: ExecutionAttemptRecord;
      readonly node: ExecutionNodeRecord;
      readonly task: TaskRecord;
    }
  | {
      readonly started: false;
      readonly failureCode: string;
      readonly reason: string;
    };

export interface FrozenDesignPayload {
  readonly requirementSummary: string;
  readonly acceptanceCriteria: readonly NumberedAcceptanceCriterion[];
  readonly sourceDesignId: string;
  readonly sourceReportPath: string;
}

export interface SealedCandidatePayload {
  readonly candidateId?: string;
  readonly sourceRunId: string;
  readonly diffSha256: string;
  readonly snapshotSha256: string;
  readonly diffText?: string;
  readonly allowedPaths?: readonly string[];
  readonly candidateDigest?: string;
  readonly candidateDigestVersion?: CandidateDigestVersion;
  readonly changedFiles: readonly string[];
  readonly diffPath: string;
  readonly reportPath: string;
}

export interface TestPlanPayload {
  readonly verificationPlanVersion: string;
  readonly summary?: string;
}

export interface VerificationOutcomePayload {
  readonly candidateId: string;
  readonly candidateDigest: string;
  readonly verificationPlanVersion: string;
  readonly passed: boolean;
  readonly summary?: string;
  readonly allowRework?: boolean;
  readonly maxReworkRounds?: number;
  readonly failedCriteria?: readonly string[];
  readonly reworkHandoffSummary?: string;
}

export interface ReviewOutcomePayload {
  readonly candidateId: string;
  readonly candidateDigest: string;
  readonly verificationPlanVersion?: string;
  readonly deliveryEligible: boolean;
  readonly summary?: string;
}

export interface SubmitCompletionInput {
  readonly eventId: string;
  readonly taskId: string;
  readonly requirementVersion: number;
  readonly nodeId: string;
  readonly round: number;
  readonly attemptId: string;
  readonly attemptNo: number;
  readonly leaseToken: string;
  readonly workspaceLeaseToken?: string | null;
  readonly outcome: Exclude<AttemptStatus, "running" | "superseded">;
  readonly businessCompletionKey?: string;
  readonly resultSummary?: string | null;
  readonly failureCode?: string | null;
  readonly errorSummary?: string | null;
  readonly artifactSealed?: boolean;
  readonly telemetry?: AttemptTelemetryInput;
  readonly evidences?: readonly EvidenceInput[];
  readonly frozenDesign?: FrozenDesignPayload;
  readonly sealedCandidate?: SealedCandidatePayload;
  readonly testPlan?: TestPlanPayload;
  readonly verificationOutcome?: VerificationOutcomePayload;
  readonly reviewOutcome?: ReviewOutcomePayload;
  readonly verificationPlanVersion?: string;
  readonly allowDiagnosticDispatchOnBlocked?: boolean;
  readonly faultInjectBeforeCommit?: () => void;
}

export interface SubmitCompletionResult {
  readonly accepted: boolean;
  readonly processingResult: EventProcessingResult;
  readonly failureCode: string | null;
  readonly reason: string;
  readonly event: OrchestrationEventRecord | null;
  readonly task: TaskRecord | null;
  readonly node: ExecutionNodeRecord | null;
  readonly attempt: ExecutionAttemptRecord | null;
  readonly candidate: CandidateRecord | null;
  readonly createdNextNodeIds: readonly string[];
}

export interface TransitionTaskResult {
  readonly transitioned: boolean;
  readonly failureCode: string | null;
  readonly reason: string;
  readonly task: TaskRecord | null;
}

export type CancellationState = "cancelled" | "cancelling" | "needs_inspection";

export interface CancelTaskResult {
  readonly cancelled: boolean;
  readonly alreadyCancelled: boolean;
  readonly cancellationRequested: boolean;
  readonly cancellationState: CancellationState;
  readonly activeHolderPid: number | null;
  readonly task: TaskRecord;
  readonly preservedEvidenceCount: number;
  readonly reason: string;
}
