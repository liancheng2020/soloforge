import { type ReviewDecisionNotificationSummary } from "./notificationSummary.js";
import type {
  CriterionReviewStatus, CandidateLifecycleRole, EvidenceImpactScope, DeliveryVerificationStatus,
  DeliveryReviewStatus,
} from "../../shared/contracts/review.js";
import type * as Review from "../../shared/contracts/review.js";
import type { ReadonlyDto } from "../../shared/contracts/readonly.js";
import { type ParsedDiffFileSummary, type ParsedUnifiedDiff } from "../workspace/diffParser.js";
import type {
  CandidateAuthorizationResult, CandidateStatus, EvidenceType, ExecutionAttemptRecord,
  ExecutionNodeRecord, NodeDependencyRecord, NodeRole, NodeType, OrchestrationEventRecord,
  RequirementVersionRecord,
} from "../storage/stateTypes.js";
import { type CrossModelIndependenceReport, type NumberedAcceptanceCriterion } from "../types.js";
import type { V02BMinimalFailureHandoff, V02BVerificationCaseResult } from "../verification/planVerifier.js";
import type {
  V02CDecisionRecord, V02CDisagreementRecord, V02CFailureObservation, V02CHardCheckResult,
  V02CPlanRevisionRecord,
} from "../orchestration/fourRole/types.js";
import { type EvidenceDiagnosticIssueKind } from "./evidenceValidator.js";
import { type WorkbenchTaskExecutionMode, type WorkbenchTaskView } from "./taskService.js";

export interface ReviewTimelineDependency {
  readonly dependsOnNodeId: string;
  readonly dependsOnNodeKey: string | null;
  readonly dependsOnNodeType: NodeType | null;
  readonly dependencyType: NodeDependencyRecord["dependencyType"];
  readonly requiredStatus: NodeDependencyRecord["requiredStatus"];
  readonly satisfied: boolean;
}

export interface ReviewTimelineAttempt {
  readonly attemptId: string;
  readonly attemptNo: number;
  readonly status: ExecutionAttemptRecord["status"];
  readonly executorKind: string;
  readonly executionMode: ExecutionAttemptRecord["executionMode"];
  readonly provenanceCategory: "mock_role" | "fake_cli_role" | "real_cli_role" | "programmatic_verifier";
  readonly provenanceLabel: string;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly durationMs: number | null;
  readonly requestedModel: string | null;
  readonly returnedModel: string | null;
  readonly verifiedUpstreamModel: string | null;
  readonly modelVerificationStatus: ExecutionAttemptRecord["modelVerificationStatus"];
  readonly usageSource: ExecutionAttemptRecord["usageSource"];
  readonly billingMode: ExecutionAttemptRecord["billingMode"];
  readonly cliLaunches?: number | null;
  readonly modelApiRequests?: number | null;
  readonly totalTokens?: number | null;
  readonly costUsd?: number | null;
  readonly costSource?: string | null;
  readonly reservedCostUsd?: number | null;
  readonly settlementStatus?: string | null;
  readonly exitConfirmed: boolean | null;
  readonly artifactSealed: boolean;
  readonly failureCode: string | null;
  readonly errorSummary: string | null;
  readonly evidenceIds: readonly string[];
}

export interface ReviewTimelineNode {
  readonly nodeId: string;
  readonly nodeKey: string;
  readonly nodeType: NodeType;
  readonly role: NodeRole;
  readonly actorCategory: "role_agent" | "programmatic_verifier";
  readonly requirementVersion: number;
  readonly round: number;
  readonly status: ExecutionNodeRecord["status"];
  readonly candidateId: string | null;
  readonly candidateDigest: string | null;
  readonly verificationPlanVersion: string | null;
  readonly isRework: boolean;
  readonly isSupplemental: boolean;
  readonly resultSummary: string | null;
  readonly failureCode: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly dependencies: readonly ReviewTimelineDependency[];
  readonly attempts: readonly ReviewTimelineAttempt[];
}

export interface ReviewEventHighlight {
  readonly seq: number;
  readonly eventId: string;
  readonly eventType: OrchestrationEventRecord["eventType"];
  readonly requirementVersion: number;
  readonly round: number | null;
  readonly nodeId: string | null;
  readonly candidateId: string | null;
  readonly processingResult: OrchestrationEventRecord["processingResult"];
  readonly summary: string;
  readonly createdAt: string;
}

export interface ReviewVerificationRun {
  readonly evidenceId: string;
  readonly nodeId: string | null;
  readonly attemptId: string | null;
  readonly verificationPlanVersion: string | null;
  readonly planRevision: number | null;
  readonly isCurrentPlan: boolean;
  readonly isSupersededPlan: boolean;
  readonly integrityValid: boolean;
  readonly validationError: string | null;
  readonly status: string | null;
  readonly passed: boolean | null;
  readonly failureCode: string | null;
  readonly cleanReplayVerified: boolean | null;
  readonly protectedPathsUntouched: boolean | null;
  readonly totalTests: number | null;
  readonly passedTests: number | null;
  readonly failedTests: number | null;
  readonly durationMs: number | null;
  readonly summary: string | null;
  readonly sanitizedError: string | null;
  readonly cases: readonly V02BVerificationCaseResult[];
  readonly minimalFailureHandoff: V02BMinimalFailureHandoff | null;
  readonly createdAt: string;
}

export interface ReviewReviewerRun {
  readonly evidenceId: string;
  readonly nodeId: string | null;
  readonly attemptId: string | null;
  readonly reviewId: string | null;
  readonly verificationPlanVersion: string | null;
  readonly planRevision: number | null;
  readonly isCurrentPlan: boolean;
  readonly isSupersededPlan: boolean;
  readonly integrityValid: boolean;
  readonly validationError: string | null;
  readonly status: string | null;
  readonly verdict: "approve" | "request_changes" | "blocked" | null;
  readonly reviewerClaimedDeliveryEligible: boolean | null;
  readonly failureCode: string | null;
  readonly summary: string | null;
  readonly reviewerSessionId: string | null;
  readonly developerSessionId: string | null;
  readonly testerSessionId: string | null;
  readonly freshSessionVerified: boolean | null;
  readonly protectedPathsVerifiedUntouched: boolean | null;
  readonly independence: CrossModelIndependenceReport | null;
  readonly persistedIndependenceValid: boolean | null;
  readonly criteriaResults: readonly {
    readonly id: string;
    readonly status: "pass" | "fail" | "insufficient_evidence";
    readonly evidence: string;
  }[];
  readonly risks: readonly string[];
  readonly createdAt: string;
}

export interface ReviewCriterionTesterCase {
  readonly caseId: string;
  readonly title: string;
  readonly expectedBehavior: string;
  readonly verificationPlanVersion: string;
  readonly planRevision: number;
  readonly isCurrentPlan: boolean;
  readonly isAddedInRevision: boolean;
  readonly evidenceId: string;
}

export interface ReviewCriterionProgrammaticCase {
  readonly caseId: string;
  readonly name: string;
  readonly passed: boolean;
  readonly minimalRepro: string;
  readonly expected: string;
  readonly actual: string;
  readonly message: string | null;
  readonly verificationPlanVersion: string;
  readonly planRevision: number | null;
  readonly isCurrentPlan: boolean;
  readonly cleanReplayVerified: boolean;
  readonly protectedPathsUntouched: boolean;
  readonly evidenceId: string;
}

export interface ReviewCriterionReviewerRecord {
  readonly status: "pass" | "fail" | "insufficient_evidence";
  readonly evidence: string;
  readonly verdict: "approve" | "request_changes" | "blocked" | null;
  readonly reviewId: string | null;
  readonly verificationPlanVersion: string | null;
  readonly planRevision: number | null;
  readonly isCurrentPlan: boolean;
  readonly evidenceId: string;
}

export interface ReviewCriterionEvidenceItem {
  readonly id: string;
  readonly description: string;
  readonly verificationMethod: string | null;
  readonly requirementVersion: number;
  readonly candidateId: string | null;
  readonly status: CriterionReviewStatus;
  readonly statusReason: string;
  readonly isHistoricalConclusion: boolean;
  readonly hardCheckBlocked: boolean;
  readonly verificationPlanVersion: string | null;
  readonly testerCases: readonly ReviewCriterionTesterCase[];
  readonly currentProgrammaticResults: readonly ReviewCriterionProgrammaticCase[];
  readonly historicalProgrammaticResults: readonly ReviewCriterionProgrammaticCase[];
  readonly verificationLayers: {
    readonly baselineVerification: { readonly recorded: boolean; readonly summary: string };
    readonly candidateVerification: { readonly executed: boolean; readonly stale: boolean; readonly passed: boolean | null; readonly summary: string };
    readonly cleanCopyReplay: { readonly executed: boolean; readonly stale: boolean; readonly passed: boolean | null; readonly summary: string };
    readonly hardChecks: { readonly executed: boolean; readonly stale: boolean; readonly passed: boolean | null; readonly failedIds: readonly string[]; readonly summary: string };
  };
  readonly reviewerCurrent: ReviewCriterionReviewerRecord | null;
  readonly reviewerHistorical: readonly ReviewCriterionReviewerRecord[];
  readonly reviewerRisks: readonly string[];
  readonly provenance: readonly string[];
}

export interface ReviewCandidateReworkTransition {
  readonly previousCandidateId: string;
  readonly previousRound: number;
  readonly previousCandidateDigest: string;
  readonly verificationPlanVersion: string;
  readonly failedCriteria: readonly string[];
  readonly minimalRepro: string;
  readonly expected: string;
  readonly actual: string;
  readonly handoffEvidenceRefs: readonly string[];
  readonly includesTestSourceCode: false;
  readonly changedFilesComparison: {
    readonly previousFiles: readonly string[];
    readonly currentFiles: readonly string[];
    readonly addedInCurrent: readonly string[];
    readonly removedFromPrevious: readonly string[];
    readonly presentInBoth: readonly string[];
  };
  readonly reverifiedUnderPlanVersion: string | null;
  readonly reverificationPassed: boolean | null;
  readonly rereviewVerdict: "approve" | "request_changes" | "blocked" | null;
  readonly reworkResolved: boolean;
}

export interface ReviewCandidateDetail {
  readonly candidateId: string;
  readonly round: number;
  readonly requirementVersion: number;
  readonly sourceRunId: string;
  readonly candidateDigest: string;
  readonly diffSha256: string;
  readonly snapshotSha256: string;
  readonly status: CandidateStatus;
  readonly lifecycleRole: CandidateLifecycleRole;
  readonly lifecycleLabel: string;
  readonly isCurrentRequirement: boolean;
  readonly isCurrentFinal: boolean;
  readonly changedFiles: readonly string[];
  readonly createdAt: string;
  readonly sealedAt: string | null;
  readonly developerSummary: {
    readonly evidenceId: string | null;
    readonly integrityValid: boolean;
    readonly diagnostic: string | null;
    readonly developerSessionId: string | null;
    readonly unauthorizedPaths: readonly string[];
    readonly symlinkViolations: readonly string[];
    readonly receivedReworkHandoff: V02BMinimalFailureHandoff | null;
  };
  readonly diffSummary: {
    readonly evidenceId: string | null;
    readonly integrityValid: boolean;
    readonly diagnostic: string | null;
    readonly baselineRef: string;
    readonly fileCount: number;
    readonly additions: number;
    readonly deletions: number;
    readonly files: readonly ParsedDiffFileSummary[];
  };
  readonly verificationPlanVersions: readonly string[];
  readonly currentPlanVersion: string | null;
  readonly verifications: readonly ReviewVerificationRun[];
  readonly hardChecks: readonly V02CHardCheckResult[];
  readonly historicalHardChecks: readonly V02CHardCheckResult[];
  readonly historicalHardChecksPlanVersion: string | null;
  readonly reviews: readonly ReviewReviewerRun[];
  readonly threeWayGate: {
    readonly programmaticVerification: {
      readonly status: "passed" | "failed" | "not_run" | "stale" | "invalid_evidence";
      readonly label: string;
      readonly planVersion: string | null;
      readonly summary: string;
    };
    readonly hardChecks: {
      readonly status: "passed" | "failed" | "not_run" | "stale" | "invalid_evidence";
      readonly label: string;
      readonly failedIds: readonly string[];
      readonly summary: string;
    };
    readonly reviewerJudgment: {
      readonly status: "approved" | "request_changes" | "blocked" | "insufficient_evidence" | "not_run" | "stale" | "invalid_evidence";
      readonly label: string;
      readonly verdict: "approve" | "request_changes" | "blocked" | null;
      readonly summary: string;
    };
    readonly orchestratorAuthorization: CandidateAuthorizationResult;
  };
  readonly reworkTransition: ReviewCandidateReworkTransition | null;
  readonly criteriaEvidence: readonly ReviewCriterionEvidenceItem[];
}

export interface ReviewEvidenceDiagnosticItem {
  readonly evidenceId: string;
  readonly evidenceType: EvidenceType;
  readonly requirementVersion: number;
  readonly candidateId: string | null;
  readonly verificationPlanVersion: string | null;
  readonly filePath: string;
  readonly valid: boolean;
  readonly scope: EvidenceImpactScope;
  readonly issueKind: EvidenceDiagnosticIssueKind;
  readonly affectedScopeLabel: string;
  readonly reason: string;
}

export type ReviewCommitSuggestion = ReadonlyDto<Review.ReviewCommitSuggestion>;

export type ReviewHistoricalVerificationFallback = ReadonlyDto<Review.ReviewHistoricalVerificationFallback>;

export type ReviewHistoricalReviewFallback = ReadonlyDto<Review.ReviewHistoricalReviewFallback>;

export interface ReviewDeliverySummary {
  readonly currentCandidateId: string | null;
  readonly currentCandidateRound: number | null;
  readonly currentCandidateDigest: string | null;
  readonly baselineRef: string;
  readonly changedFiles: readonly string[];
  readonly additions: number;
  readonly deletions: number;
  readonly verificationSummary: {
    readonly status: DeliveryVerificationStatus;
    readonly executed: boolean;
    readonly passed: boolean | null;
    readonly planVersion: string | null;
    readonly totalCases: number;
    readonly passedCases: number;
    readonly failedCases: number;
    readonly cleanReplayVerified: boolean | null;
    readonly hardChecksStatus: "passed" | "failed" | "not_run" | "stale" | "invalid_evidence";
    readonly hardChecksPassed: number;
    readonly hardChecksTotal: number;
    readonly diagnostic: string | null;
    readonly historicalFallback: ReviewHistoricalVerificationFallback | null;
  };
  readonly reviewSummary: {
    readonly status: DeliveryReviewStatus;
    readonly executed: boolean;
    readonly verdict: "approve" | "request_changes" | "blocked" | null;
    readonly planVersion: string | null;
    readonly reviewerSessionId: string | null;
    readonly freshSessionVerified: boolean | null;
    readonly independencePolicy: string;
    readonly independenceEffectiveLevel: string | null;
    readonly independencePassed: boolean | null;
    readonly diagnostic: string | null;
    readonly historicalFallback: ReviewHistoricalReviewFallback | null;
  };
  readonly remainingRisks: readonly string[];
  readonly unmetConditions: readonly string[];
  readonly authorizationBasis: string;
  readonly targetBranch: string | null;
  readonly reworkReason: string | null;
  readonly unverifiedItems: readonly string[];
  readonly fixtureDeliveryEligible: boolean;
  readonly realDeliveryAuthorized: boolean;
  readonly commitSuggestion: ReviewCommitSuggestion;
}

export interface ReviewDecisionRecord extends V02CDecisionRecord {
  readonly expired?: boolean;
  readonly notification: ReviewDecisionNotificationSummary;
}

export interface TaskReviewBundle {
  readonly schemaVersion: "v03b2.task-review.1";
  readonly task: WorkbenchTaskView;
  readonly header: {
    readonly stopReason: string | null;
    readonly orchestratorDecision: string | null;
    readonly activeBlockers: readonly string[];
    readonly currentRequirementVersion: number;
    readonly finalCandidateId: string | null;
    readonly defaultCandidateId: string | null;
    readonly v02cScenario: string | null;
    readonly executionProvenance: {
      readonly simulated: boolean;
      readonly workbenchMode: WorkbenchTaskExecutionMode;
      readonly v02cSourceMode: string;
      readonly verifierIsAgent: false;
      readonly roleActorLabel: string;
      readonly verifierLabel: string;
      readonly reviewerLabel: string;
    };
  };
  readonly requirementVersions: readonly {
    readonly version: number;
    readonly status: RequirementVersionRecord["status"];
    readonly rawRequirement: string;
    readonly frozenRequirementSummary: string | null;
    readonly requirementDigest: string | null;
    readonly sourceDesignId: string | null;
    readonly parentVersion: number | null;
    readonly createdAt: string;
    readonly frozenAt: string | null;
    readonly acceptanceCriteria: readonly NumberedAcceptanceCriterion[];
  }[];
  readonly timeline: {
    readonly nodes: readonly ReviewTimelineNode[];
    readonly decisions: readonly ReviewDecisionRecord[];
    readonly disagreements: readonly V02CDisagreementRecord[];
    readonly planRevisions: readonly V02CPlanRevisionRecord[];
    readonly failureObservations: readonly V02CFailureObservation[];
    readonly events: readonly ReviewEventHighlight[];
    readonly deduplicatedEventCount: number;
    readonly rejectedEventCount: number;
  };
  readonly candidates: readonly ReviewCandidateDetail[];
  readonly fallbackCriteriaEvidence: readonly ReviewCriterionEvidenceItem[];
  readonly evidenceIntegrity: {
    readonly total: number;
    readonly valid: number;
    readonly invalid: number;
    readonly criticalInvalidCount: number;
    readonly missingCount: number;
    readonly corruptedCount: number;
    readonly historicalInvalidCount: number;
    readonly diagnostics: readonly ReviewEvidenceDiagnosticItem[];
    readonly summary: string;
  };
  readonly deliverySummary: ReviewDeliverySummary;
}

export interface CandidateDiffResponse {
  readonly taskId: string;
  readonly candidateId: string;
  readonly round: number;
  readonly requirementVersion: number;
  readonly candidateDigest: string;
  readonly diffSha256: string;
  readonly baselineRef: string;
  readonly diffBasisNote: string;
  readonly integrityValid: boolean;
  readonly diagnostic: string | null;
  readonly diff: ParsedUnifiedDiff | null;
}

export interface ControlledEvidenceResponse {
  readonly taskId: string;
  readonly evidenceId: string;
  readonly evidenceType: EvidenceType;
  readonly requirementVersion: number;
  readonly candidateId: string | null;
  readonly candidateDigest: string | null;
  readonly verificationPlanVersion: string | null;
  readonly nodeId: string | null;
  readonly attemptId: string | null;
  readonly filePath: string;
  readonly contentSha256: string;
  readonly createdAt: string;
  readonly integrity: {
    readonly valid: boolean;
    readonly code: string | null;
    readonly exists: boolean;
    readonly symlinkRejected: boolean;
    readonly digestMatches: boolean;
    readonly reason: string;
  };
  readonly contentFormat: "json" | "text" | "unavailable";
  readonly truncated: boolean;
  readonly content: unknown;
}
