import type {
  CriterionReviewStatus,
  CandidateLifecycleRole,
  EvidenceImpactScope,
  DeliveryVerificationStatus,
  DeliveryReviewStatus,
} from "../shared/contracts/review.js";
import { projectNotificationSchedule } from "../shared/contracts/review.js";
import type * as Review from "../shared/contracts/review.js";
import type { ReadonlyDto } from "../shared/contracts/readonly.js";
import { parseUnifiedDiff, type ParsedDiffFileSummary, type ParsedUnifiedDiff } from "./diffParser.js";
import { buildDefaultDeliveryBranch } from "./delivery/gitPrimitives.js";
import {
  inspectDecisionNotificationsWithStateCheck,
  isCanonicalTimestamp,
  sanitizeNotificationErrorCode,
  sanitizeNotificationErrorSummary,
  type DecisionNotificationCorruptionCode,
  type DecisionNotificationInvalidationReason,
  type DecisionNotificationRecord,
} from "./notifications/index.js";
import { resolveTaskPathPolicy } from "./pathPolicy.js";
import { redactText, redactUnknown } from "./redaction.js";
import { InvalidUsageRowError, type SqliteStateStore } from "./stateStore.js";
import type {
  CandidateAuthorizationResult,
  CandidateRecord,
  CandidateStatus,
  EvidenceRecord,
  EvidenceType,
  ExecutionAttemptRecord,
  ExecutionNodeRecord,
  NodeDependencyRecord,
  NodeRole,
  NodeType,
  OrchestrationEventRecord,
  RequirementVersionRecord,
} from "./stateTypes.js";
import {
  isRecord,
  isSafeRelativePosixPath,
  type CrossModelIndependenceReport,
  type NumberedAcceptanceCriterion,
} from "./types.js";
import type {
  V02BMinimalFailureHandoff,
  V02BSealedTestPlan,
  V02BVerificationCaseResult,
} from "./v02bVerifier.js";
import { V02COrchestrator } from "./v02cOrchestrator.js";
import { inspectV02CHardChecks, sortEvidenceByExecutionOrder } from "./v02cPolicies.js";
import type {
  V02CDecisionRecord,
  V02CDisagreementRecord,
  V02CFailureObservation,
  V02CHardCheckResult,
  V02CPlanRevisionRecord,
} from "./v02cTypes.js";
import {
  auditTaskEvidences,
  createEvidenceValidationContext,
  getCachedCandidateDiffValidation,
  validateCandidateDiffEvidence,
  validateRegisteredEvidence,
  type EvidenceDiagnosticIssueKind,
} from "./workbenchEvidenceValidator.js";
import { WorkbenchTaskError, type WorkbenchTaskExecutionMode, type WorkbenchTaskService, type WorkbenchTaskView } from "./workbenchTaskService.js";

const SAFE_ID_PATTERN = /^[A-Za-z0-9._-]{1,120}$/;
const MAX_EVIDENCE_TEXT_CHARS = 120_000;

export type {
  CriterionReviewStatus,
  CandidateLifecycleRole,
  EvidenceImpactScope,
  DeliveryVerificationStatus,
  DeliveryReviewStatus,
} from "../shared/contracts/review.js";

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

export type ReviewDecisionNotificationSummary = ReadonlyDto<Review.ReviewDecisionNotificationSummary>;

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

export interface WorkbenchReviewServiceOptions {
  readonly stateStore: SqliteStateStore;
  readonly taskService: WorkbenchTaskService;
}

function assertSafeId(value: string, field: string): string {
  if (!SAFE_ID_PATTERN.test(value)) {
    throw new WorkbenchTaskError(400, "validation_error", `${field} 格式无效。`);
  }
  return value;
}

function notificationCorruptionSummary(code: DecisionNotificationCorruptionCode): string {
  switch (code) {
    case "notification_payload_digest_mismatch":
      return "通知记录完整性摘要校验失败（疑似损坏或被篡改），已隔离处理，不影响本地人工裁决。";
    case "notification_payload_corrupted":
      return "通知记录内容损坏或未通过脱敏校验，已隔离处理，不影响本地人工裁决。";
    case "notification_payload_version_unsupported":
      return "通知记录格式版本不受支持，已隔离处理，不影响本地人工裁决。";
    case "notification_payload_mismatch":
      return "通知记录与关联裁决身份不一致，已隔离处理，不影响本地人工裁决。";
    case "notification_schema_invalid":
    default:
      return "通知记录结构或字段异常，已隔离处理，不影响本地人工裁决。";
  }
}

function notificationInvalidationSummary(reason: DecisionNotificationInvalidationReason | null): string {
  switch (reason) {
    case "decision_resolved":
      return "关联裁决已在本地处理，未发通知已作废。";
    case "decision_expired":
      return "关联裁决已超过有效期，未发通知已作废。";
    case "decision_cancelled":
      return "关联任务或裁决已取消，未发通知已作废。";
    case "requirement_superseded":
      return "需求版本已升级，旧版本通知已作废。";
    default:
      return "关联裁决状态已变更，通知已作废。";
  }
}

function buildMissingNotificationSummary(): ReviewDecisionNotificationSummary {
  return {
    presence: "missing",
    status: null,
    channel: null,
    deliveryMode: "unverified",
    realDeliveryVerified: false,
    attemptCount: null,
    maxAttempts: null,
    nextAttemptAt: null,
    lastAttemptAt: null,
    sentAt: null,
    invalidatedAt: null,
    invalidationReason: null,
    reasonCode: "notification_missing",
    reasonSummary: "未查询到关联通知记录（历史数据或无通知记录），不影响本地人工裁决。",
    updatedAt: null,
  };
}

function buildCorruptedNotificationSummary(
  failureCode: DecisionNotificationCorruptionCode,
): ReviewDecisionNotificationSummary {
  return {
    presence: "corrupted",
    status: null,
    channel: null,
    deliveryMode: "unverified",
    realDeliveryVerified: false,
    attemptCount: null,
    maxAttempts: null,
    nextAttemptAt: null,
    lastAttemptAt: null,
    sentAt: null,
    invalidatedAt: null,
    invalidationReason: null,
    reasonCode: failureCode,
    reasonSummary: notificationCorruptionSummary(failureCode),
    updatedAt: null,
  };
}

function sanitizeNotificationReasonForDisplay(
  raw: string | null,
  store: SqliteStateStore,
): string | null {
  if (raw === null || raw.trim().length === 0) return null;
  const sanitized = sanitizeNotificationErrorSummary(raw, {
    extraRedactor: (text) => store.sanitizeText(text),
  });
  if (sanitized === null) return null;
  const redacted = redactText(sanitized);
  if (redacted === "[REDACTED]") {
    return "原因包含敏感或不可确认内容，已脱敏（[REDACTED]），不影响本地人工裁决。";
  }
  return redacted;
}

function resolveNotificationDeliveryMode(record: DecisionNotificationRecord): {
  readonly deliveryMode: Review.ReviewDecisionNotificationDeliveryMode;
  readonly realDeliveryVerified: boolean;
  readonly deliveryReceipt: Review.ReviewDecisionNotificationDeliveryReceipt | null;
} {
  if (record.channel === "local_outbox") {
    return { deliveryMode: "simulated_mock", realDeliveryVerified: false, deliveryReceipt: null };
  }
  if (record.externalMessageId !== null && record.externalMessageId.startsWith("mock:")) {
    return { deliveryMode: "simulated_mock", realDeliveryVerified: false, deliveryReceipt: null };
  }
  const receipt = record.deliveryReceipt;
  if (receipt !== null && (receipt.simulated || receipt.kind === "simulated_mock")) {
    return { deliveryMode: "simulated_mock", realDeliveryVerified: false, deliveryReceipt: null };
  }
  if (
    record.channel === "feishu" &&
    record.status === "sent" &&
    receipt !== null &&
    !receipt.simulated &&
    receipt.deliverySource === "real" &&
    receipt.transportMode === "authorized_real"
  ) {
    if (receipt.kind === "api_accepted") {
      return {
        deliveryMode: "api_accepted",
        realDeliveryVerified: false,
        deliveryReceipt: {
          kind: "api_accepted",
          verifiedAt: null,
          verifiedBy: null,
          receiptDigest: receipt.receiptDigest,
        },
      };
    }
    if (receipt.kind === "real_verified" && receipt.verifiedAt !== null && receipt.verifiedBy !== null) {
      return {
        deliveryMode: "real_verified",
        realDeliveryVerified: true,
        deliveryReceipt: {
          kind: "real_verified",
          verifiedAt: receipt.verifiedAt,
          verifiedBy: receipt.verifiedBy,
          receiptDigest: receipt.receiptDigest,
        },
      };
    }
  }
  // Never infer real external delivery from a non-mock external_message_id prefix.
  // Without a trusted persisted delivery receipt, external delivery remains unverified.
  return { deliveryMode: "unverified", realDeliveryVerified: false, deliveryReceipt: null };
}

export function projectDecisionNotificationSummary(
  store: SqliteStateStore,
  taskId: string,
  decision: V02CDecisionRecord,
): ReviewDecisionNotificationSummary {
  if (decision.taskId !== taskId) {
    return buildMissingNotificationSummary();
  }
  try {
    if (store.notificationSchemaInvalid) {
      return {
        ...buildCorruptedNotificationSummary("notification_schema_invalid"),
        reasonSummary: "通知表缺列，已暂停通知。可继续本地裁决，请修复通知表后重启工作台。",
      };
    }
    const inspected = inspectDecisionNotificationsWithStateCheck(store, {
      taskId,
      decisionId: decision.decisionId,
      requirementVersion: decision.requirementVersion,
    });
    if (inspected.corrupted.length > 0) {
      const firstCorrupted = inspected.corrupted[0]!;
      return buildCorruptedNotificationSummary(firstCorrupted.failureCode);
    }
    const matched = inspected.notifications.filter(
      (item) =>
        item.notificationType === "decision_requested" &&
        item.taskId === taskId &&
        item.decisionId === decision.decisionId &&
        item.requirementVersion === decision.requirementVersion,
    );
    if (matched.length === 0) {
      return buildMissingNotificationSummary();
    }
    if (matched.length > 1) {
      return buildCorruptedNotificationSummary("notification_schema_invalid");
    }
    const record = matched[0]!;
    if (
      record.payload.createdAt !== decision.createdAt ||
      record.payload.expiresAt !== decision.expiresAt
    ) {
      return buildCorruptedNotificationSummary("notification_payload_mismatch");
    }
    if (
      !isCanonicalTimestamp(record.createdAt) ||
      !isCanonicalTimestamp(record.updatedAt) ||
      (record.nextAttemptAt !== null && !isCanonicalTimestamp(record.nextAttemptAt)) ||
      (record.lastAttemptAt !== null && !isCanonicalTimestamp(record.lastAttemptAt)) ||
      (record.sentAt !== null && !isCanonicalTimestamp(record.sentAt)) ||
      (record.invalidatedAt !== null && !isCanonicalTimestamp(record.invalidatedAt))
    ) {
      return buildCorruptedNotificationSummary("notification_schema_invalid");
    }
    const { deliveryMode, realDeliveryVerified, deliveryReceipt } = resolveNotificationDeliveryMode(record);
    const sanitizeOptions = { extraRedactor: (text: string) => store.sanitizeText(text) };
    const safeErrorCode =
      record.lastErrorCode !== null
        ? sanitizeNotificationErrorCode(record.lastErrorCode, "notification_error", sanitizeOptions)
        : null;
    const safeErrorSummary = sanitizeNotificationReasonForDisplay(record.lastErrorSummary, store);

    let reasonCode: string | null = null;
    let reasonSummary: string | null = null;
    switch (record.status) {
      case "pending":
        reasonCode = null;
        reasonSummary = "通知已随裁决同事务落库，等待后台异步发送；不影响本地人工裁决。";
        break;
      case "sending":
        reasonCode = null;
        reasonSummary = "后台正在尝试发送通知，结果确认前不会重复派发；不影响本地人工裁决。";
        break;
      case "sent":
        reasonCode = null;
        reasonSummary =
          deliveryMode === "simulated_mock"
            ? "仅由本地模拟适配器完成发送演练，并非真实飞书送达。"
            : deliveryMode === "api_accepted"
              ? "飞书接口已受理，但真实送达尚未核实；请核实本人收到 @ 并返回本机工作台完成裁决。"
              : deliveryMode === "real_verified"
                ? "已核实本人收到飞书 @ 提醒；仍需回到本机工作台完成裁决。"
                : "已记录发送完成，但缺少可信持久化回执，送达未核实；仍需回到本机工作台完成裁决。";
        break;
      case "retry_scheduled":
        reasonCode = safeErrorCode;
        reasonSummary =
          safeErrorSummary ?? "通知发送暂时失败，已按持久化计划安排有限重试；不影响本地人工裁决。";
        break;
      case "failed":
        reasonCode = safeErrorCode;
        reasonSummary =
          safeErrorSummary ?? "通知发送失败或已达最大重试次数，已停止自动重试；不影响本地人工裁决。";
        break;
      case "needs_inspection":
        reasonCode = safeErrorCode;
        reasonSummary =
          safeErrorSummary ??
          "通知发送结果不明或重启恢复时租约已过期，已转入待核查且不会自动重发；不影响本地人工裁决。";
        break;
      case "invalidated":
        reasonCode = record.invalidationReason ?? safeErrorCode ?? "notification_invalidated";
        reasonSummary = notificationInvalidationSummary(record.invalidationReason);
        break;
    }

    return {
      presence: "present",
      status: record.status,
      channel: record.channel,
      deliveryMode,
      realDeliveryVerified,
      attemptCount: record.attemptCount,
      maxAttempts: record.maxAttempts,
      nextAttemptAt: record.status === "retry_scheduled" ? record.nextAttemptAt : null,
      lastAttemptAt: record.lastAttemptAt,
      sentAt: record.status === "sent" ? record.sentAt : null,
      invalidatedAt: record.status === "invalidated" ? record.invalidatedAt : null,
      invalidationReason: record.status === "invalidated" ? record.invalidationReason : null,
      reasonCode,
      reasonSummary,
      updatedAt: record.updatedAt,
      ...(deliveryReceipt !== null ? { deliveryReceipt } : {}),
    };
  } catch {
    return buildCorruptedNotificationSummary("notification_schema_invalid");
  }
}

function provenanceForAttempt(attempt: ExecutionAttemptRecord): {
  readonly category: ReviewTimelineAttempt["provenanceCategory"];
  readonly label: string;
} {
  if (attempt.executionMode === "programmatic" || attempt.role === "verifier") {
    return { category: "programmatic_verifier", label: "程序实测验证器（非 Agent）" };
  }
  if (attempt.executionMode === "real_cli") {
    return { category: "real_cli_role", label: "真实外部 CLI 角色" };
  }
  if (attempt.executionMode === "fake_cli") {
    return { category: "fake_cli_role", label: "离线替身 CLI 角色" };
  }
  return { category: "mock_role", label: "离线 Mock 角色" };
}

function lifecycleLabelFor(role: CandidateLifecycleRole): string {
  switch (role) {
    case "current_final":
      return "当前最终候选";
    case "historical":
      return "历史候选";
    case "superseded":
      return "已被替代";
    case "invalidated":
      return "已失效";
    case "rejected":
      return "已退回";
  }
}

function summarizeEvent(event: OrchestrationEventRecord): string {
  const payload = event.payload;
  if (event.eventType === "notification_delivery_confirmed") {
    const verifiedBy = typeof payload["verifiedBy"] === "string" ? redactText(payload["verifiedBy"]) : null;
    const parts: string[] = [event.eventType, "真实送达已人工确认（不构成远程审批）"];
    if (verifiedBy !== null) parts.push(`确认人=${verifiedBy}`);
    return parts.join(" · ");
  }
  const reason = typeof payload["reason"] === "string" ? redactText(payload["reason"]) : null;
  const status = typeof payload["to"] === "string" ? payload["to"] : typeof payload["status"] === "string" ? payload["status"] : null;
  const parts: string[] = [event.eventType];
  if (status !== null) parts.push(`状态=${status}`);
  if (event.candidateId !== null) parts.push(`候选=${event.candidateId}`);
  if (reason !== null) parts.push(reason.slice(0, 180));
  return parts.join(" · ");
}

function buildDeterministicCommitSuggestion(params: {
  readonly isProfileDrill: boolean;
  readonly executionMode: WorkbenchTaskExecutionMode | null;
  readonly title: string;
  readonly requirement: string | null;
  readonly requirementVersion: number;
  readonly candidate: ReviewCandidateDetail | null;
  readonly eligibleForUse: boolean;
  readonly reviewRecord: Readonly<Record<string, unknown>> | null;
}): ReviewCommitSuggestion {
  if (params.reviewRecord !== null) {
    const rawSuggested = params.reviewRecord["suggestedCommitMessage"] ?? params.reviewRecord["commitMessageDraft"];
    if (typeof rawSuggested === "string" && rawSuggested.trim().length > 0) {
      const cleaned = redactText(rawSuggested.trim());
      return {
        message: cleaned,
        source: "sealed_review_report",
        sourceLabel: "已封存 Reviewer 审阅报告",
        note: params.eligibleForUse
          ? "来自已通过 SHA-256 与结构校验的 Reviewer 审阅报告；仅展示与复制，不会执行 git add/commit/push。"
          : "来自已封存审阅报告，但当前候选尚未满足本地交付条件，仅作草案参考，不得用于提交。",
        eligibleForUse: params.eligibleForUse,
      };
    }
  }

  const rawSubject = redactText(params.title).replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  const alreadyConventional = /^(feat|fix|docs|refactor|test|chore)(\([^)]+\))?:\s+/.test(rawSubject);
  let subjectLine: string;
  if (alreadyConventional) {
    subjectLine = rawSubject.slice(0, 72);
  } else {
    const reqText = `${rawSubject} ${params.requirement ?? ""}`;
    const looksLikeFix = /(修复|缺陷|故障|bug|error|异常)/i.test(reqText) && !/^(增加|新增|支持|实现)/.test(rawSubject);
    const prefix = looksLikeFix ? "fix" : "feat";
    const body = rawSubject.length > 0 ? rawSubject : "完成本地验证候选改动";
    subjectLine = `${prefix}: ${body}`.slice(0, 72);
  }
  const changedFiles = params.candidate?.changedFiles ?? [];
  const changedCount = changedFiles.length;
  const fileScope = changedCount > 0
    ? changedFiles.slice(0, 5).join(", ") + (changedCount > 5 ? ` 等 ${String(changedCount)} 个文件` : "")
    : "尚无封存改动文件";
  let verificationScope = "任务绑定不可用，无法确认执行模式";
  if (params.executionMode === "supervised_delivery") {
    verificationScope = "受控项目交付（隔离副本验证，推送须单独确认）";
  } else if (params.executionMode === "isolated_project_practice") {
    verificationScope = "隔离项目演练（离线角色替身，验证范围限受控副本，未执行目标仓库脚本，未授权真实交付）";
  } else if (params.executionMode === "offline_mock_fixture") {
    verificationScope = params.isProfileDrill ? "项目档案离线演练（隔离副本，未授权真实交付）" : "离线 Mock 固定样例演练（非真实仓库交付）";
  }
  const detailLines = [
    subjectLine,
    "",
    `需求版本：R${String(params.requirementVersion)}${params.candidate !== null ? ` · 候选 ${params.candidate.candidateId}（第 ${String(params.candidate.round)} 轮）` : ""}`,
    `变更范围：${fileScope}`,
    `验证口径：${verificationScope}`,
  ];
  return {
    message: detailLines.join("\n"),
    source: "deterministic_local_fallback",
    sourceLabel: "本地确定性生成（非 Reviewer 原始输出）",
    note: params.eligibleForUse
      ? "当前封存审阅报告未包含提交建议字段；该建议基于冻结任务意图与已验证候选信息在本地确定性生成，未调用额外模型，也不会执行 git add/commit/push。"
      : "当前候选尚未满足本地交付条件，此建议仅基于冻结任务信息本地确定性生成供草案参考，不代表允许提交或推送。",
    eligibleForUse: params.eligibleForUse,
  };
}

export class WorkbenchReviewService {
  private readonly stateStore: SqliteStateStore;
  private readonly taskService: WorkbenchTaskService;

  constructor(options: WorkbenchReviewServiceOptions) {
    this.stateStore = options.stateStore;
    this.taskService = options.taskService;
  }

  getReview(taskId: string): TaskReviewBundle {
    assertSafeId(taskId, "taskId");
    const task = this.taskService.getTaskRecord(taskId);
    let taskView = this.taskService.get(taskId);
    const orchestrator = new V02COrchestrator(this.stateStore, task.evidenceDir, { now: () => this.taskService.nowMs() });
    const detail = orchestrator.getBaseOrchestrator().getTaskDetail(taskId);
    if (detail === null) {
      throw new WorkbenchTaskError(500, "task_detail_unavailable", "任务运行明细不可读取，无法构建审阅视图。");
    }
    const decisions = this.stateStore.listV02CDecisions(taskId);
    const disagreements = this.stateStore.listV02CDisagreements(taskId);
    const planRevisions = this.stateStore.listV02CPlanRevisions(taskId);
    const failureObservations = this.stateStore.listV02CFailureObservations(taskId);
    let usageEntries: ReturnType<SqliteStateStore["listV02CUsage"]>;
    try { usageEntries = this.stateStore.listV02CUsage(taskId); }
    catch (error) {
      if (!(error instanceof InvalidUsageRowError)) throw error;
      throw new WorkbenchTaskError(409, "budget_ledger_mismatch", "任务用量台账损坏，请核查原始记录。");
    }

    const validationCtx = createEvidenceValidationContext(task, detail, orchestrator, planRevisions);
    const { reqByVersion, nodeById } = validationCtx;
    const usageMsByAttemptId = new Map<string, number>();
    const usageEntryByAttemptId = new Map<string, (typeof usageEntries)[number]>();
    for (const entry of usageEntries) {
      if (entry.attemptId !== null) {
        usageMsByAttemptId.set(entry.attemptId, (usageMsByAttemptId.get(entry.attemptId) ?? 0) + entry.elapsedMs);
        usageEntryByAttemptId.set(entry.attemptId, entry);
      }
    }

    const allCandidates = [...detail.candidates].sort(
      (a, b) =>
        a.requirementVersion - b.requirementVersion ||
        a.round - b.round ||
        a.createdAt.localeCompare(b.createdAt) ||
        a.candidateId.localeCompare(b.candidateId),
    );
    const currentReqCandidates = allCandidates.filter(
      (c) => c.requirementVersion === task.currentRequirementVersion,
    );
    const finalCandidate = currentReqCandidates.at(-1) ?? null;

    const planRevByKey = new Map<string, V02CPlanRevisionRecord>();
    const latestPlanVersionByReq = new Map<number, string>();
    const sortedPlanRevs = [...planRevisions].sort(
      (a, b) => a.requirementVersion - b.requirementVersion || a.revision - b.revision || a.id - b.id,
    );
    for (const rev of sortedPlanRevs) {
      planRevByKey.set(`${String(rev.requirementVersion)}::${rev.verificationPlanVersion}`, rev);
      latestPlanVersionByReq.set(rev.requirementVersion, rev.verificationPlanVersion);
    }

    const plansByReq = new Map<
      number,
      { readonly evidence: EvidenceRecord; readonly valid: boolean; readonly plan: V02BSealedTestPlan | null; readonly reason: string; readonly revision: number }[]
    >();
    const planByKey = new Map<
      string,
      { readonly evidence: EvidenceRecord; readonly valid: boolean; readonly plan: V02BSealedTestPlan | null; readonly reason: string; readonly revision: number }
    >();

    for (const ev of detail.evidences) {
      if (ev.evidenceType !== "test_plan" || ev.verificationPlanVersion === null) continue;
      const checked = validateRegisteredEvidence(validationCtx, ev);
      const revRec = planRevByKey.get(`${String(ev.requirementVersion)}::${ev.verificationPlanVersion}`);
      const revision = revRec?.revision ?? checked.plan?.planRevision ?? (ev.nodeId ? nodeById.get(ev.nodeId)?.round : undefined) ?? 1;
      const entry = { evidence: ev, valid: checked.valid, plan: checked.plan, reason: checked.reason, revision };
      planByKey.set(`${String(ev.requirementVersion)}::${ev.verificationPlanVersion}`, entry);
      const list = plansByReq.get(ev.requirementVersion) ?? [];
      list.push(entry);
      plansByReq.set(ev.requirementVersion, list);
    }
    for (const list of plansByReq.values()) {
      list.sort((a, b) => a.revision - b.revision || a.evidence.createdAt.localeCompare(b.evidence.createdAt));
      const latest = list.at(-1);
      if (latest !== undefined && latest.evidence.verificationPlanVersion !== null && !latestPlanVersionByReq.has(latest.evidence.requirementVersion)) {
        latestPlanVersionByReq.set(latest.evidence.requirementVersion, latest.evidence.verificationPlanVersion);
      }
    }
    const audit = auditTaskEvidences(validationCtx, {
      finalCandidate,
      failureObservations,
      disagreements,
    });
    const currentReqLatestPlanVersion = audit.currentPlanVersion;
    const { collabReport, collabReportError, designReportError, criticalInvalidCount, historicalInvalidCount } = audit;
    const rawV02cSnapshot = task.configSnapshot["v02c"];
    const persistedV02cScenario = isRecord(rawV02cSnapshot) && typeof rawV02cSnapshot["scenario"] === "string"
      ? rawV02cSnapshot["scenario"]
      : null;

    if ((criticalInvalidCount > 0 || collabReportError !== null || designReportError !== null) && taskView.result.fixtureDeliveryEligible) {
      const failure = audit.criticalFailure;
      taskView = {
        ...taskView,
        result: {
          ...taskView.result,
          integrityValid: false,
          fixtureStatus: null,
          fixtureDeliveryEligible: false,
          realDeliveryAuthorized: false,
          diagnostic: {
            code: failure?.code ?? (designReportError !== null
              ? "design_report_validation_failed"
              : collabReportError !== null
                ? "report_validation_failed"
                : "critical_evidence_integrity_failed"),
            message: failure?.message ?? designReportError ?? collabReportError ?? "最终候选必要证据缺失、被篡改或包含非法符号链接，已撤销当前有效结论展示。",
          },
        },
      };
    }

    const candidateDetails: ReviewCandidateDetail[] = [];
    const candidateReviewRawById = new Map<string, Readonly<Record<string, unknown>> | null>();

    for (const candidate of allCandidates) {
      const isCurrentReq = candidate.requirementVersion === task.currentRequirementVersion;
      const isCurrentFinal = finalCandidate?.candidateId === candidate.candidateId;
      let lifecycleRole: CandidateLifecycleRole;
      if (!isCurrentReq || candidate.status === "invalidated") {
        lifecycleRole = "invalidated";
      } else if (candidate.status === "superseded") {
        lifecycleRole = "superseded";
      } else if (candidate.status === "rejected") {
        lifecycleRole = "rejected";
      } else if (isCurrentFinal) {
        lifecycleRole = "current_final";
      } else {
        lifecycleRole = "historical";
      }

      const req = reqByVersion.get(candidate.requirementVersion);
      const reqCriteria: readonly NumberedAcceptanceCriterion[] =
        req !== undefined && req.acceptanceCriteria.length > 0
          ? req.acceptanceCriteria
          : (taskView.binding?.fixture.acceptanceCriteria ?? []);
      const latestPlanForReq = isCurrentReq ? currentReqLatestPlanVersion : latestPlanVersionByReq.get(candidate.requirementVersion) ?? null;

      // 1. Developer report via unified validator
      const devEv = detail.evidences.find(
        (ev) =>
          ev.evidenceType === "developer_report" &&
          ev.candidateId === candidate.candidateId &&
          ev.candidateDigest === candidate.candidateDigest &&
          ev.requirementVersion === candidate.requirementVersion,
      );
      let devIntegrityValid = false;
      let devDiagnostic: string | null = null;
      let devSessionId: string | null = null;
      let devUnauthorizedPaths: readonly string[] = [];
      let devSymlinkViolations: readonly string[] = [];
      let devReceivedHandoff: V02BMinimalFailureHandoff | null = null;
      if (devEv === undefined) {
        devDiagnostic = "缺少开发报告证据记录。";
      } else {
        const devCheck = audit.validationByEvidenceId.get(devEv.evidenceId) ?? validateRegisteredEvidence(validationCtx, devEv);
        if (devCheck.valid && devCheck.parsedJson !== null) {
          devIntegrityValid = true;
          devSessionId = devCheck.developerSessionId;
          devReceivedHandoff = devCheck.receivedReworkHandoff;
          devUnauthorizedPaths = Array.isArray(devCheck.parsedJson["unauthorizedPaths"])
            ? devCheck.parsedJson["unauthorizedPaths"].filter((x): x is string => typeof x === "string")
            : [];
          devSymlinkViolations = Array.isArray(devCheck.parsedJson["symlinkViolations"])
            ? devCheck.parsedJson["symlinkViolations"].filter((x): x is string => typeof x === "string")
            : [];
        } else {
          devDiagnostic = devCheck.reason;
        }
      }

      // 2. Sealed candidate diff summary via unified candidate_diff validator (requires unique registered evidence)
      const diffCheck = getCachedCandidateDiffValidation(validationCtx, candidate);
      const diffIntegrityValid = diffCheck.valid && diffCheck.diffText !== null;
      const diffDiagnostic: string | null = diffIntegrityValid ? null : diffCheck.reason;
      let diffFiles: readonly ParsedDiffFileSummary[] = [];
      let diffAdditions = 0;
      let diffDeletions = 0;
      if (diffIntegrityValid && diffCheck.diffText !== null) {
        const parsedDiff = parseUnifiedDiff(diffCheck.diffText, {
          maxTotalLines: 0,
          maxLinesPerFile: 0,
          maxTotalHunks: 0,
          maxHunksPerFile: 0,
        });
        diffFiles = parsedDiff.fileSummaries;
        diffAdditions = parsedDiff.additions;
        diffDeletions = parsedDiff.deletions;
      }

      // 3. Verifications for this candidate via unified validator
      const candidateVerEvs = sortEvidenceByExecutionOrder(
        this.stateStore,
        detail.evidences.filter(
          (ev) =>
            ev.evidenceType === "verification_report" &&
            ev.candidateId === candidate.candidateId &&
            ev.requirementVersion === candidate.requirementVersion,
        ),
      );

      const verifications: ReviewVerificationRun[] = [];
      for (const verEv of candidateVerEvs) {
        const planKey = verEv.verificationPlanVersion !== null
          ? `${String(verEv.requirementVersion)}::${verEv.verificationPlanVersion}`
          : null;
        const planEntry = planKey !== null ? planByKey.get(planKey) : undefined;
        const planRevision = planEntry?.revision ?? (planKey !== null ? planRevByKey.get(planKey)?.revision ?? null : null);
        const isCurrentPlan = latestPlanForReq !== null && verEv.verificationPlanVersion === latestPlanForReq;
        const isSupersededPlan = latestPlanForReq !== null && verEv.verificationPlanVersion !== null && verEv.verificationPlanVersion !== latestPlanForReq;
        const checked = audit.validationByEvidenceId.get(verEv.evidenceId) ?? validateRegisteredEvidence(validationCtx, verEv);
        if (!checked.valid || checked.verificationReport === null) {
          verifications.push({
            evidenceId: verEv.evidenceId,
            nodeId: verEv.nodeId,
            attemptId: verEv.attemptId,
            verificationPlanVersion: verEv.verificationPlanVersion,
            planRevision,
            isCurrentPlan,
            isSupersededPlan,
            integrityValid: false,
            validationError: redactText(checked.reason),
            status: null,
            passed: null,
            failureCode: null,
            cleanReplayVerified: null,
            protectedPathsUntouched: null,
            totalTests: null,
            passedTests: null,
            failedTests: null,
            durationMs: null,
            summary: null,
            sanitizedError: null,
            cases: [],
            minimalFailureHandoff: null,
            createdAt: verEv.createdAt,
          });
          continue;
        }
        const report = checked.verificationReport;
        verifications.push({
          evidenceId: verEv.evidenceId,
          nodeId: verEv.nodeId,
          attemptId: verEv.attemptId,
          verificationPlanVersion: report.verificationPlanVersion,
          planRevision,
          isCurrentPlan,
          isSupersededPlan,
          integrityValid: true,
          validationError: null,
          status: report.status,
          passed: report.passed,
          failureCode: report.failureCode,
          cleanReplayVerified: report.cleanReplayVerified,
          protectedPathsUntouched: report.protectedPathsUntouched,
          totalTests: report.totalTests,
          passedTests: report.passedTests,
          failedTests: report.failedTests,
          durationMs: report.durationMs,
          summary: redactText(report.summary),
          sanitizedError: report.sanitizedError !== null ? redactText(report.sanitizedError) : null,
          cases: report.cases.map((c) => ({
            ...c,
            name: redactText(c.name),
            minimalRepro: redactText(c.minimalRepro),
            expected: redactText(c.expected),
            actual: redactText(c.actual),
            message: c.message !== null ? redactText(c.message) : null,
          })),
          minimalFailureHandoff: report.minimalFailureHandoff,
          createdAt: verEv.createdAt,
        });
      }

      // 4. Hard checks: STRICTLY bound to current plan; historical plan hard checks stored separately
      const latestCurrentVer = verifications.filter((v) => v.isCurrentPlan).at(-1) ?? null;
      const latestHistoricalValidVer = verifications.filter((v) => !v.isCurrentPlan && v.integrityValid).at(-1) ?? null;
      const pathPolicy = resolveTaskPathPolicy(task);
      let hardChecks: readonly V02CHardCheckResult[] = [];
      if (latestCurrentVer !== null && latestCurrentVer.integrityValid && diffIntegrityValid && diffCheck.diffText !== null) {
        const verChecked = audit.validationByEvidenceId.get(latestCurrentVer.evidenceId);
        if (verChecked?.verificationReport !== null && verChecked?.verificationReport !== undefined) {
          hardChecks = inspectV02CHardChecks({
            candidate,
            diffText: diffCheck.diffText,
            verifierReport: verChecked.verificationReport,
            allowedPaths: pathPolicy.allowedPaths,
            forbiddenPaths: pathPolicy.forbiddenPaths,
            protectedPaths: pathPolicy.protectedPaths,
            effectiveAllowedPaths: pathPolicy.effectiveAllowedPaths,
            effectiveForbiddenPaths: pathPolicy.effectiveForbiddenPaths,
            hasAllowlistConstraint: pathPolicy.hasAllowlistConstraint,
            constraintError: pathPolicy.constraintError,
            constraints: pathPolicy.constraints,
            isIsolatedProject: pathPolicy.isIsolatedProject,
          });
        }
      }
      let historicalHardChecks: readonly V02CHardCheckResult[] = [];
      let historicalHardChecksPlanVersion: string | null = null;
      if (latestCurrentVer === null && latestHistoricalValidVer !== null && diffIntegrityValid && diffCheck.diffText !== null) {
        const histChecked = audit.validationByEvidenceId.get(latestHistoricalValidVer.evidenceId);
        if (histChecked?.verificationReport !== null && histChecked?.verificationReport !== undefined) {
          historicalHardChecks = inspectV02CHardChecks({
            candidate,
            diffText: diffCheck.diffText,
            verifierReport: histChecked.verificationReport,
            allowedPaths: pathPolicy.allowedPaths,
            forbiddenPaths: pathPolicy.forbiddenPaths,
            protectedPaths: pathPolicy.protectedPaths,
            effectiveAllowedPaths: pathPolicy.effectiveAllowedPaths,
            effectiveForbiddenPaths: pathPolicy.effectiveForbiddenPaths,
            hasAllowlistConstraint: pathPolicy.hasAllowlistConstraint,
            constraintError: pathPolicy.constraintError,
            constraints: pathPolicy.constraints,
            isIsolatedProject: pathPolicy.isIsolatedProject,
          });
          historicalHardChecksPlanVersion = latestHistoricalValidVer.verificationPlanVersion;
        }
      }

      // 5. Reviews for this candidate via unified validator
      const candidateReviewEvs = sortEvidenceByExecutionOrder(
        this.stateStore,
        detail.evidences.filter(
          (ev) =>
            ev.evidenceType === "review_report" &&
            ev.candidateId === candidate.candidateId &&
            ev.requirementVersion === candidate.requirementVersion,
        ),
      );
      const reviews: ReviewReviewerRun[] = [];
      let latestValidCurrentReviewRaw: Readonly<Record<string, unknown>> | null = null;

      for (const revEv of candidateReviewEvs) {
        const planKey = revEv.verificationPlanVersion !== null
          ? `${String(revEv.requirementVersion)}::${revEv.verificationPlanVersion}`
          : null;
        const planEntry = planKey !== null ? planByKey.get(planKey) : undefined;
        const planRevision = planEntry?.revision ?? (planKey !== null ? planRevByKey.get(planKey)?.revision ?? null : null);
        const isCurrentPlan = latestPlanForReq !== null && revEv.verificationPlanVersion === latestPlanForReq;
        const isSupersededPlan = latestPlanForReq !== null && revEv.verificationPlanVersion !== null && revEv.verificationPlanVersion !== latestPlanForReq;
        const checked = audit.validationByEvidenceId.get(revEv.evidenceId) ?? validateRegisteredEvidence(validationCtx, revEv);
        if (!checked.valid || checked.parsedJson === null) {
          reviews.push({
            evidenceId: revEv.evidenceId,
            nodeId: revEv.nodeId,
            attemptId: revEv.attemptId,
            reviewId: null,
            verificationPlanVersion: revEv.verificationPlanVersion,
            planRevision,
            isCurrentPlan,
            isSupersededPlan,
            integrityValid: false,
            validationError: redactText(checked.reason),
            status: null,
            verdict: null,
            reviewerClaimedDeliveryEligible: null,
            failureCode: null,
            summary: null,
            reviewerSessionId: null,
            developerSessionId: null,
            testerSessionId: null,
            freshSessionVerified: null,
            protectedPathsVerifiedUntouched: null,
            independence: null,
            persistedIndependenceValid: false,
            criteriaResults: [],
            risks: [],
            createdAt: revEv.createdAt,
          });
          continue;
        }
        const parsed = checked.parsedJson;
        if (isCurrentPlan) {
          latestValidCurrentReviewRaw = parsed;
        }
        const rawCriteria = Array.isArray(parsed["criteriaResults"]) ? parsed["criteriaResults"] : [];
        const criteriaResults = rawCriteria
          .filter((item): item is Record<string, unknown> => isRecord(item))
          .map((item) => ({
            id: String(item["id"]),
            status: item["status"] as "pass" | "fail" | "insufficient_evidence",
            evidence: redactText(String(item["evidence"])),
          }));
        const independence = isRecord(parsed["independence"])
          ? (parsed["independence"] as unknown as CrossModelIndependenceReport)
          : null;
        const isolationProof = isRecord(parsed["isolationProof"]) ? parsed["isolationProof"] : null;
        const freshSessionVerified = isolationProof?.["freshSession"] === true;
        const verdict = parsed["verdict"] as "approve" | "request_changes" | "blocked";
        const risks: string[] = [];
        if (Array.isArray(parsed["risks"])) {
          for (const item of parsed["risks"]) {
            if (typeof item === "string" && item.trim().length > 0) risks.push(redactText(item.trim()));
          }
        }
        if (independence !== null && independence.effectiveLevel === "independent_session_only") {
          risks.push("独立性仅停留在离线/独立会话层级，未构成严格跨模型真实核验。");
        }
        if (independence !== null && !independence.passed) {
          risks.push(`独立性策略未满足：${redactText(independence.reason)}`);
        }
        if (verdict !== "approve") {
          risks.push(`Reviewer 结论为 ${verdict}，未批准该候选。`);
        }
        for (const item of criteriaResults) {
          if (item.status !== "pass") {
            risks.push(`${item.id} 审阅结论为 ${item.status}：${item.evidence}`);
          }
        }
        reviews.push({
          evidenceId: revEv.evidenceId,
          nodeId: revEv.nodeId,
          attemptId: revEv.attemptId,
          reviewId: typeof parsed["reviewId"] === "string" ? parsed["reviewId"] : null,
          verificationPlanVersion: typeof parsed["verificationPlanVersion"] === "string" ? parsed["verificationPlanVersion"] : revEv.verificationPlanVersion,
          planRevision,
          isCurrentPlan,
          isSupersededPlan,
          integrityValid: true,
          validationError: null,
          status: typeof parsed["status"] === "string" ? parsed["status"] : null,
          verdict,
          reviewerClaimedDeliveryEligible: parsed["deliveryEligible"] === true,
          failureCode: typeof parsed["failureCode"] === "string" ? parsed["failureCode"] : null,
          summary: typeof parsed["summary"] === "string" ? redactText(parsed["summary"]) : null,
          reviewerSessionId: typeof parsed["reviewerSessionId"] === "string" ? parsed["reviewerSessionId"] : null,
          developerSessionId: typeof parsed["developerSessionId"] === "string" ? parsed["developerSessionId"] : null,
          testerSessionId: typeof parsed["testerSessionId"] === "string" ? parsed["testerSessionId"] : null,
          freshSessionVerified,
          protectedPathsVerifiedUntouched: typeof parsed["protectedPathsVerifiedUntouched"] === "boolean" ? parsed["protectedPathsVerifiedUntouched"] : null,
          independence,
          persistedIndependenceValid: true,
          criteriaResults,
          risks: [...new Set(risks)],
          createdAt: revEv.createdAt,
        });
      }
      candidateReviewRawById.set(candidate.candidateId, latestValidCurrentReviewRaw);

      // 6. Four-way gate (Programmatic vs Hard Checks vs Reviewer vs Orchestrator Authorization)
      const latestCurrentReview = reviews.filter((r) => r.isCurrentPlan).at(-1) ?? null;
      const latestAnyReview = reviews.at(-1) ?? null;
      const latestAnyVer = verifications.at(-1) ?? null;

      let progGate: ReviewCandidateDetail["threeWayGate"]["programmaticVerification"];
      if (latestCurrentVer !== null) {
        if (!latestCurrentVer.integrityValid) {
          progGate = {
            status: "invalid_evidence",
            label: "证据损坏",
            planVersion: latestCurrentVer.verificationPlanVersion,
            summary: latestCurrentVer.validationError ?? "当前方案验证报告损坏。",
          };
        } else if (latestCurrentVer.passed === true) {
          progGate = {
            status: "passed",
            label: "程序验证通过",
            planVersion: latestCurrentVer.verificationPlanVersion,
            summary: `计划 ${latestCurrentVer.verificationPlanVersion ?? "-"}：${String(latestCurrentVer.passedTests ?? 0)}/${String(latestCurrentVer.totalTests ?? 0)} 项用例通过${latestCurrentVer.cleanReplayVerified ? "（干净副本重放已核验）" : ""}。`,
          };
        } else {
          progGate = {
            status: "failed",
            label: "程序验证失败",
            planVersion: latestCurrentVer.verificationPlanVersion,
            summary: `计划 ${latestCurrentVer.verificationPlanVersion ?? "-"}：${String(latestCurrentVer.failedTests ?? 0)}/${String(latestCurrentVer.totalTests ?? 0)} 项用例失败。`,
          };
        }
      } else if (isCurrentFinal && audit.missingFinalVerificationReport) {
        progGate = {
          status: "invalid_evidence",
          label: "验证证据缺失",
          planVersion: latestPlanForReq,
          summary: "当前最终候选已完成程序验证或声称可交付，但缺少已登记的 verification_report 必要证据记录。",
        };
      } else if (latestAnyVer !== null) {
        progGate = {
          status: "stale",
          label: "仅含旧计划验证（已过期）",
          planVersion: latestAnyVer.verificationPlanVersion,
          summary: `仅有旧方案 ${latestAnyVer.verificationPlanVersion ?? "-"} 的验证记录；当前方案 ${latestPlanForReq ?? "-"} 尚未完成重测。`,
        };
      } else {
        progGate = {
          status: "not_run",
          label: "尚未执行程序验证",
          planVersion: latestPlanForReq,
          summary: "当前候选尚无程序验证记录。",
        };
      }

      let hardGate: ReviewCandidateDetail["threeWayGate"]["hardChecks"];
      if (!diffIntegrityValid) {
        hardGate = {
          status: "invalid_evidence",
          label: "Diff 证据异常",
          failedIds: [],
          summary: diffDiagnostic ?? "候选封存 Diff 缺失、未登记或摘要不一致，无法核验硬性检查。",
        };
      } else if (latestCurrentVer !== null && !latestCurrentVer.integrityValid) {
        hardGate = {
          status: "invalid_evidence",
          label: "验证证据异常",
          failedIds: [],
          summary: latestCurrentVer.validationError ?? "当前方案程序验证报告损坏，无法核验硬性检查。",
        };
      } else if (isCurrentFinal && audit.missingFinalVerificationReport) {
        hardGate = {
          status: "invalid_evidence",
          label: "验证证据缺失",
          failedIds: [],
          summary: "缺少当前测试方案的 verification_report 必要证据记录，无法完成硬性检查核验。",
        };
      } else if (latestCurrentVer === null && latestAnyVer !== null) {
        hardGate = {
          status: "stale",
          label: "仅含旧方案硬性检查（已过期）",
          failedIds: [],
          summary: `仅有旧方案 ${latestAnyVer.verificationPlanVersion ?? "-"} 的历史硬性检查；当前方案 ${latestPlanForReq ?? "-"} 尚未完成重测，不得冒充当前通过。`,
        };
      } else if (hardChecks.length === 0) {
        hardGate = {
          status: "not_run",
          label: "尚未完成硬性检查",
          failedIds: [],
          summary: "需要当前测试方案的程序验证与封存 Diff 齐全后才可完成硬性检查。",
        };
      } else {
        const failedHard = hardChecks.filter((item) => !item.passed);
        if (failedHard.length === 0) {
          hardGate = {
            status: "passed",
            label: "硬性检查全部通过",
            failedIds: [],
            summary: `${String(hardChecks.length)}/${String(hardChecks.length)} 项硬性检查通过（允许路径、受保护路径、禁止行为静态检查）。`,
          };
        } else {
          hardGate = {
            status: "failed",
            label: "硬性检查失败（阻断交付）",
            failedIds: failedHard.map((item) => item.id),
            summary: failedHard.map((item) => `${item.id}: ${item.reason}`).join("；"),
          };
        }
      }

      let reviewGate: ReviewCandidateDetail["threeWayGate"]["reviewerJudgment"];
      if (latestCurrentReview !== null) {
        if (!latestCurrentReview.integrityValid) {
          reviewGate = {
            status: "invalid_evidence",
            label: "审阅证据损坏",
            verdict: null,
            summary: latestCurrentReview.validationError ?? "审阅报告损坏。",
          };
        } else if (latestCurrentReview.verdict === "approve" && latestCurrentReview.reviewerClaimedDeliveryEligible === true) {
          reviewGate = {
            status: "approved",
            label: "Reviewer 同意",
            verdict: "approve",
            summary: latestCurrentReview.summary ?? "Reviewer 同意当前候选（仍需编排器最终授权）。",
          };
        } else if (latestCurrentReview.verdict === "request_changes") {
          reviewGate = {
            status: "request_changes",
            label: "Reviewer 要求修改",
            verdict: "request_changes",
            summary: latestCurrentReview.summary ?? "Reviewer 指出实现缺陷并退回。",
          };
        } else if (latestCurrentReview.criteriaResults.some((c) => c.status === "insufficient_evidence")) {
          reviewGate = {
            status: "insufficient_evidence",
            label: "Reviewer 判定证据不足",
            verdict: latestCurrentReview.verdict,
            summary: latestCurrentReview.summary ?? "Reviewer 要求补充验证证据或澄清需求。",
          };
        } else {
          reviewGate = {
            status: "blocked",
            label: "Reviewer 阻断",
            verdict: latestCurrentReview.verdict,
            summary: latestCurrentReview.summary ?? "Reviewer 阻断当前候选。",
          };
        }
      } else if (isCurrentFinal && audit.missingFinalReviewReport) {
        reviewGate = {
          status: "invalid_evidence",
          label: "审阅证据缺失",
          verdict: null,
          summary: "当前最终候选已完成独立审阅或声称可交付，但缺少已登记的 review_report 必要证据记录。",
        };
      } else if (latestAnyReview !== null) {
        reviewGate = {
          status: "stale",
          label: "仅含旧计划审阅（已过期）",
          verdict: latestAnyReview.verdict,
          summary: `仅有旧方案 ${latestAnyReview.verificationPlanVersion ?? "-"} 的审阅记录；当前方案 ${latestPlanForReq ?? "-"} 尚未重新审阅。`,
        };
      } else {
        reviewGate = {
          status: "not_run",
          label: "Reviewer 未执行",
          verdict: null,
          summary: hardGate.status === "failed"
            ? "硬性检查已失败阻断流程，Reviewer 未执行。"
            : progGate.status === "failed"
              ? "程序验证未通过，候选已直接退回返工，Reviewer 未执行。"
              : "当前候选尚未进入独立审阅。",
        };
      }

      let authResult = orchestrator.verifyCandidateAuthorization(taskId, candidate.candidateId);
      if (task.status === "completed" && taskView.executionMode === "supervised_delivery" && !authResult.authorized) {
        authResult = { ...authResult, reason: taskView.result.diagnostic?.message ?? "任务已结束，不再授予重复交付权限。" };
      }
      if (authResult.authorized) {
        if (!diffIntegrityValid) {
          authResult = {
            ...authResult,
            authorized: false,
            failureCode: diffCheck.code ?? "candidate_diff_evidence_missing",
            reason: diffCheck.reason,
            matchedEvidenceIds: [],
          };
        } else if (isCurrentFinal && taskView.bindingIntegrity !== "valid") {
          authResult = {
            ...authResult,
            authorized: false,
            failureCode: "binding_integrity_failed",
            reason: "任务冻结绑定校验失败，编排器已拒绝采信当前授权。",
            matchedEvidenceIds: [],
          };
        } else if (isCurrentFinal && !taskView.configuration.valid) {
          authResult = {
            ...authResult,
            authorized: false,
            failureCode: "configuration_snapshot_invalid",
            reason: "冻结配置快照缺失或完整性校验失败，编排器已拒绝采信当前授权。",
            matchedEvidenceIds: [],
          };
        } else if (isCurrentFinal && (!taskView.result.fixtureDeliveryEligible || criticalInvalidCount > 0)) {
          authResult = {
            ...authResult,
            authorized: false,
            failureCode: taskView.result.diagnostic?.code ?? audit.criticalFailure?.code ?? "evidence_integrity_failed",
            reason: taskView.result.diagnostic?.message ?? audit.criticalFailure?.message ?? "最终候选必要证据或报告完整性校验未通过，授权已撤销。",
            matchedEvidenceIds: [],
          };
        }
      }

      // 7. Rework transition (A -> B)
      let reworkTransition: ReviewCandidateReworkTransition | null = null;
      if (candidate.round > 1) {
        const prevCandidate = allCandidates.find(
          (c) => c.requirementVersion === candidate.requirementVersion && c.round === candidate.round - 1,
        );
        const handoff = devReceivedHandoff ?? (() => {
          try {
            return orchestrator.resolveReworkHandoff(taskId, candidate.requirementVersion, candidate.round);
          } catch {
            return null;
          }
        })();
        if (prevCandidate !== undefined && handoff !== null) {
          const prevSet = new Set(prevCandidate.changedFiles);
          const currSet = new Set(candidate.changedFiles);
          reworkTransition = {
            previousCandidateId: prevCandidate.candidateId,
            previousRound: prevCandidate.round,
            previousCandidateDigest: prevCandidate.candidateDigest,
            verificationPlanVersion: handoff.verificationPlanVersion,
            failedCriteria: handoff.failedCriteria,
            minimalRepro: redactText(handoff.minimalRepro),
            expected: redactText(handoff.expected),
            actual: redactText(handoff.actual),
            handoffEvidenceRefs: handoff.evidenceRefs,
            includesTestSourceCode: false,
            changedFilesComparison: {
              previousFiles: prevCandidate.changedFiles,
              currentFiles: candidate.changedFiles,
              addedInCurrent: candidate.changedFiles.filter((f) => !prevSet.has(f)),
              removedFromPrevious: prevCandidate.changedFiles.filter((f) => !currSet.has(f)),
              presentInBoth: candidate.changedFiles.filter((f) => prevSet.has(f)),
            },
            reverifiedUnderPlanVersion: latestCurrentVer?.verificationPlanVersion ?? null,
            reverificationPassed: latestCurrentVer?.integrityValid ? latestCurrentVer.passed : null,
            rereviewVerdict: latestCurrentReview?.integrityValid ? latestCurrentReview.verdict : null,
            reworkResolved:
              latestCurrentVer?.integrityValid === true &&
              latestCurrentVer.passed === true &&
              hardGate.status === "passed" &&
              latestCurrentReview?.integrityValid === true &&
              latestCurrentReview.verdict === "approve",
          };
        }
      }

      // 8. Per-AC acceptance criteria evidence matrix
      const plansForReq = plansByReq.get(candidate.requirementVersion) ?? [];
      const criteriaEvidence = this.buildCriteriaMatrix({
        criteria: reqCriteria,
        requirementVersion: candidate.requirementVersion,
        baselineRef: task.baselineRef,
        candidate,
        lifecycleRole,
        plansForReq,
        latestPlanForReq,
        planRevByKey,
        verifications,
        hardChecks,
        hardGate,
        reviews,
        hasBaselineVerifierEvidence: detail.evidences.some(
          (ev) => ev.evidenceType === "baseline_verifier" && ev.requirementVersion === candidate.requirementVersion,
        ),
        finalCriticalInvalid: isCurrentFinal && (criticalInvalidCount > 0 || !diffIntegrityValid || taskView.bindingIntegrity !== "valid" || !taskView.configuration.valid),
        finalCriticalReason: isCurrentFinal ? (audit.criticalFailure?.message ?? (!diffIntegrityValid ? diffDiagnostic : null)) : null,
      });

      candidateDetails.push({
        candidateId: candidate.candidateId,
        round: candidate.round,
        requirementVersion: candidate.requirementVersion,
        sourceRunId: candidate.sourceRunId,
        candidateDigest: candidate.candidateDigest,
        diffSha256: candidate.diffSha256,
        snapshotSha256: candidate.snapshotSha256,
        status: candidate.status,
        lifecycleRole,
        lifecycleLabel: lifecycleLabelFor(lifecycleRole),
        isCurrentRequirement: isCurrentReq,
        isCurrentFinal,
        changedFiles: candidate.changedFiles,
        createdAt: candidate.createdAt,
        sealedAt: candidate.sealedAt,
        developerSummary: {
          evidenceId: devEv?.evidenceId ?? null,
          integrityValid: devIntegrityValid,
          diagnostic: devDiagnostic !== null ? redactText(devDiagnostic) : null,
          developerSessionId: devSessionId,
          unauthorizedPaths: devUnauthorizedPaths,
          symlinkViolations: devSymlinkViolations,
          receivedReworkHandoff: devReceivedHandoff,
        },
        diffSummary: {
          evidenceId: diffCheck.evidence?.evidenceId ?? null,
          integrityValid: diffIntegrityValid,
          diagnostic: diffDiagnostic !== null ? redactText(diffDiagnostic) : null,
          baselineRef: task.baselineRef,
          fileCount: diffFiles.length,
          additions: diffAdditions,
          deletions: diffDeletions,
          files: diffFiles,
        },
        verificationPlanVersions: [...new Set(verifications.map((v) => v.verificationPlanVersion).filter((v): v is string => v !== null))],
        currentPlanVersion: latestPlanForReq,
        verifications,
        hardChecks,
        historicalHardChecks,
        historicalHardChecksPlanVersion,
        reviews,
        threeWayGate: {
          programmaticVerification: progGate,
          hardChecks: hardGate,
          reviewerJudgment: reviewGate,
          orchestratorAuthorization: authResult,
        },
        reworkTransition,
        criteriaEvidence,
      });
    }

    const currentReq = reqByVersion.get(task.currentRequirementVersion);
    const fallbackCriteria: readonly NumberedAcceptanceCriterion[] =
      currentReq !== undefined && currentReq.acceptanceCriteria.length > 0
        ? currentReq.acceptanceCriteria
        : (taskView.binding?.fixture.acceptanceCriteria ?? []);
    const fallbackCriteriaEvidence = this.buildCriteriaMatrix({
      criteria: fallbackCriteria,
      requirementVersion: task.currentRequirementVersion,
      baselineRef: task.baselineRef,
      candidate: null,
      lifecycleRole: "current_final",
      plansForReq: plansByReq.get(task.currentRequirementVersion) ?? [],
      latestPlanForReq: currentReqLatestPlanVersion,
      planRevByKey,
      verifications: [],
      hardChecks: [],
      hardGate: { status: "not_run", label: "尚未执行硬性检查", failedIds: [], summary: "尚无封存候选。" },
      reviews: [],
      hasBaselineVerifierEvidence: detail.evidences.some(
        (ev) => ev.evidenceType === "baseline_verifier" && ev.requirementVersion === task.currentRequirementVersion,
      ),
      finalCriticalInvalid: criticalInvalidCount > 0 || taskView.bindingIntegrity !== "valid" || !taskView.configuration.valid,
      finalCriticalReason: audit.criticalFailure?.message ?? null,
    });

    // Execution timeline
    const depsByNodeId = new Map<string, NodeDependencyRecord[]>();
    for (const dep of detail.dependencies) {
      const list = depsByNodeId.get(dep.nodeId) ?? [];
      list.push(dep);
      depsByNodeId.set(dep.nodeId, list);
    }
    const attemptsByNodeId = new Map<string, ExecutionAttemptRecord[]>();
    for (const att of detail.attempts) {
      const list = attemptsByNodeId.get(att.nodeId) ?? [];
      list.push(att);
      attemptsByNodeId.set(att.nodeId, list);
    }
    const evidenceIdsByAttemptId = new Map<string, string[]>();
    for (const ev of detail.evidences) {
      if (ev.attemptId !== null) {
        const list = evidenceIdsByAttemptId.get(ev.attemptId) ?? [];
        list.push(ev.evidenceId);
        evidenceIdsByAttemptId.set(ev.attemptId, list);
      }
    }
    const orderedNodes = [...detail.nodes].sort(
      (a, b) =>
        a.requirementVersion - b.requirementVersion ||
        a.createdAt.localeCompare(b.createdAt) ||
        a.round - b.round ||
        a.nodeId.localeCompare(b.nodeId),
    );
    const timelineNodes: ReviewTimelineNode[] = orderedNodes.map((node) => {
      const nodeDeps = (depsByNodeId.get(node.nodeId) ?? []).map((dep) => {
        const upstream = nodeById.get(dep.dependsOnNodeId);
        return {
          dependsOnNodeId: dep.dependsOnNodeId,
          dependsOnNodeKey: upstream?.nodeKey ?? null,
          dependsOnNodeType: upstream?.nodeType ?? null,
          dependencyType: dep.dependencyType,
          requiredStatus: dep.requiredStatus,
          satisfied: upstream?.status === dep.requiredStatus,
        };
      });
      const nodeAttempts = [...(attemptsByNodeId.get(node.nodeId) ?? [])]
        .sort((a, b) => a.attemptNo - b.attemptNo || a.startedAt.localeCompare(b.startedAt))
        .map((att) => {
          const prov = provenanceForAttempt(att);
          const ledgerMs = usageMsByAttemptId.get(att.attemptId);
          const ledgerEntry = usageEntryByAttemptId.get(att.attemptId);
          const computedMs = att.finishedAt !== null
            ? Math.max(0, Date.parse(att.finishedAt) - Date.parse(att.startedAt))
            : null;
          return {
            attemptId: att.attemptId,
            attemptNo: att.attemptNo,
            status: att.status,
            executorKind: att.executorKind,
            executionMode: att.executionMode,
            provenanceCategory: prov.category,
            provenanceLabel: prov.label,
            startedAt: att.startedAt,
            finishedAt: att.finishedAt,
            durationMs: ledgerMs ?? computedMs,
            requestedModel: ledgerEntry?.requestedModel ?? att.requestedModel,
            returnedModel: ledgerEntry?.returnedModel ?? att.returnedModel,
            verifiedUpstreamModel: ledgerEntry?.verifiedUpstreamModel ?? att.verifiedUpstreamModel,
            modelVerificationStatus: ledgerEntry?.modelVerificationStatus ?? att.modelVerificationStatus,
            usageSource: ledgerEntry?.usageSource ?? att.usageSource,
            billingMode: ledgerEntry?.billingMode ?? att.billingMode,
            cliLaunches: ledgerEntry !== undefined ? ledgerEntry.cliLaunches : att.cliLaunchCount,
            modelApiRequests: ledgerEntry !== undefined ? ledgerEntry.modelApiRequests : null,
            totalTokens: ledgerEntry !== undefined ? ledgerEntry.totalTokens : att.totalTokens,
            costUsd: ledgerEntry !== undefined ? ledgerEntry.settledCostUsd : att.costUsd,
            costSource: ledgerEntry?.costSource ?? null,
            reservedCostUsd: ledgerEntry?.reservedCostUsd ?? null,
            settlementStatus: ledgerEntry?.settlementStatus ?? null,
            exitConfirmed: att.exitConfirmed,
            artifactSealed: att.artifactSealed,
            failureCode: att.failureCode,
            errorSummary: att.errorSummary !== null ? redactText(att.errorSummary) : null,
            evidenceIds: evidenceIdsByAttemptId.get(att.attemptId) ?? [],
          };
        });
      const planRev = node.verificationPlanVersion !== null
        ? planRevByKey.get(`${String(node.requirementVersion)}::${node.verificationPlanVersion}`)?.revision ?? null
        : null;
      return {
        nodeId: node.nodeId,
        nodeKey: node.nodeKey,
        nodeType: node.nodeType,
        role: node.role,
        actorCategory: node.role === "verifier" || node.nodeType === "verify" ? "programmatic_verifier" : "role_agent",
        requirementVersion: node.requirementVersion,
        round: node.round,
        status: node.status,
        candidateId: node.candidateId,
        candidateDigest: node.candidateDigest,
        verificationPlanVersion: node.verificationPlanVersion,
        isRework: node.nodeType === "develop" && node.round > 1,
        isSupplemental: (node.nodeType === "test_plan" && node.round > 1) || (planRev !== null && planRev > 1),
        resultSummary: node.resultSummary !== null ? redactText(node.resultSummary) : null,
        failureCode: node.failureCode,
        createdAt: node.createdAt,
        updatedAt: node.updatedAt,
        dependencies: nodeDeps,
        attempts: nodeAttempts,
      };
    });

    const interestingEventTypes = new Set<OrchestrationEventRecord["eventType"]>([
      "task_created",
      "requirement_frozen",
      "requirement_superseded",
      "candidate_sealed",
      "candidate_status_changed",
      "disagreement_classified",
      "supplement_requested",
      "decision_requested",
      "decision_resolved",
      "decision_expired",
      "notification_delivery_confirmed",
      "execution_limit_reached",
      "safe_retry_scheduled",
      "task_status_changed",
      "task_cancel_requested",
      "task_cancelled",
    ]);
    const events: ReviewEventHighlight[] = detail.events
      .filter((ev) => interestingEventTypes.has(ev.eventType) && ev.processingResult === "applied")
      .slice(-60)
      .map((ev) => ({
        seq: ev.seq,
        eventId: ev.eventId,
        eventType: ev.eventType,
        requirementVersion: ev.requirementVersion,
        round: ev.round,
        nodeId: ev.nodeId,
        candidateId: ev.candidateId,
        processingResult: ev.processingResult,
        summary: summarizeEvent(ev),
        createdAt: ev.createdAt,
      }));
    const deduplicatedEventCount = detail.events.filter((ev) => ev.processingResult === "deduplicated").length;
    const rejectedEventCount = detail.events.filter((ev) => ev.processingResult.startsWith("rejected_")).length;

    const finalCandidateDetail = finalCandidate !== null
      ? (candidateDetails.find((c) => c.candidateId === finalCandidate.candidateId) ?? null)
      : null;
    const defaultCandidateDetail = finalCandidateDetail ?? candidateDetails.at(-1) ?? null;

    const activeBlockers: string[] = [];
    if (taskView.bindingIntegrity !== "valid") {
      activeBlockers.push("任务冻结绑定完整性校验失败，当前结果不可采信。");
    }
    if (!taskView.configuration.valid) {
      activeBlockers.push(`冻结四角色配置快照异常：${redactText(String(taskView.configuration.diagnostic?.["message"] ?? "快照不可用"))}`);
    }
    if (criticalInvalidCount > 0) {
      activeBlockers.push(
        `最终候选必要证据链存在 ${String(audit.missingCount)} 项缺失、${String(audit.corruptedCount)} 项损坏或身份不匹配，已撤销有效授权展示。`,
      );
    }
    if (collabReportError !== null) {
      activeBlockers.push(`汇总报告校验异常：${redactText(collabReportError)}`);
    }
    if (designReportError !== null) {
      activeBlockers.push(`设计报告校验异常：${redactText(designReportError)}`);
    }
    if (
      !taskView.result.fixtureDeliveryEligible &&
      taskView.result.diagnostic !== null &&
      [
        "project_unregistered",
        "project_permissions_changed",
        "project_unavailable",
        "repository_identity_mismatch",
        "project_head_changed",
        "project_branch_changed",
        "project_baseline_missing",
        "delivery_record_corrupted",
      ].includes(taskView.result.diagnostic.code)
    ) {
      activeBlockers.push(redactText(taskView.result.diagnostic.message));
    }
    const pendingDecisions = decisions.filter((d) => d.status === "pending");
    const nowMs = this.taskService.nowMs();
    for (const pending of pendingDecisions) {
      const expired = Date.parse(pending.expiresAt) <= nowMs;
      activeBlockers.push(
        expired
          ? `人工裁决已过期（不会自动批准）：${redactText(pending.question)}`
          : `等待本地人工裁决：${redactText(pending.question)}`,
      );
    }
    if (taskView.recovery.viewOnlyAfterRestart) {
      activeBlockers.push(
        taskView.controls.canResume
          ? "服务重启后不会自动续跑；已通过只读恢复检查，可由用户手动确认安全恢复。"
          : "服务重启后不会自动续跑；当前存在未解决的恢复阻断，仅支持只读查看。",
      );
    }
    const completedDelivery = taskView.executionMode === "supervised_delivery" && task.status === "completed";
    if (task.status !== "ready_for_delivery" && !completedDelivery && pendingDecisions.length === 0) {
      activeBlockers.push(`当前任务状态为 ${task.status}${task.failureCode !== null ? `（${task.failureCode}）` : ""}：${redactText(task.statusReason ?? "尚未达到本地可交付状态。")}`);
    }
    if (finalCandidateDetail !== null) {
      if (!finalCandidateDetail.diffSummary.integrityValid) {
        activeBlockers.push(`候选 Diff 证据校验失败：${finalCandidateDetail.diffSummary.diagnostic ?? "缺少有效的 candidate_diff 登记证据。"}`);
      }
      if (finalCandidateDetail.threeWayGate.hardChecks.status === "failed") {
        activeBlockers.push(`硬性检查未通过：${finalCandidateDetail.threeWayGate.hardChecks.summary}`);
      } else if (finalCandidateDetail.threeWayGate.hardChecks.status === "stale") {
        activeBlockers.push(`硬性检查已过期：${finalCandidateDetail.threeWayGate.hardChecks.summary}`);
      }
      if (finalCandidateDetail.threeWayGate.programmaticVerification.status === "failed") {
        activeBlockers.push(`程序验证未通过：${finalCandidateDetail.threeWayGate.programmaticVerification.summary}`);
      } else if (finalCandidateDetail.threeWayGate.programmaticVerification.status === "stale") {
        activeBlockers.push(`程序验证已过期：${finalCandidateDetail.threeWayGate.programmaticVerification.summary}`);
      }
      if (
        finalCandidateDetail.threeWayGate.reviewerJudgment.status !== "approved" &&
        finalCandidateDetail.threeWayGate.hardChecks.status !== "failed" &&
        finalCandidateDetail.threeWayGate.programmaticVerification.status === "passed"
      ) {
        activeBlockers.push(`Reviewer 未批准：${finalCandidateDetail.threeWayGate.reviewerJudgment.summary}`);
      }
      if (!finalCandidateDetail.threeWayGate.orchestratorAuthorization.authorized && task.status === "ready_for_delivery") {
        activeBlockers.push(`编排器授权未通过：${redactText(finalCandidateDetail.threeWayGate.orchestratorAuthorization.reason)}`);
      }
    } else if (task.status === "ready_for_delivery") {
      activeBlockers.push("当前需求版本尚无封存候选。");
    }

    const fixtureDeliveryEligible = taskView.result.fixtureDeliveryEligible && finalCandidateDetail?.threeWayGate.orchestratorAuthorization.authorized === true;
    if (taskView.result.fixtureDeliveryEligible && !fixtureDeliveryEligible) {
      taskView = {
        ...taskView,
        result: {
          ...taskView.result,
          integrityValid: false,
          fixtureStatus: null,
          fixtureDeliveryEligible: false,
          realDeliveryAuthorized: false,
          diagnostic: {
            code: finalCandidateDetail?.threeWayGate.orchestratorAuthorization.failureCode ?? "candidate_authorization_revoked",
            message: finalCandidateDetail?.threeWayGate.orchestratorAuthorization.reason ?? "最终候选未通过授权复核。",
          },
        },
      };
    }

    const isProfileDrill = taskView.binding?.fixture.kind === "project_profile_offline_drill";
    const isIsolatedPractice = taskView.executionMode === "isolated_project_practice";
    const isSupervisedDelivery = taskView.executionMode === "supervised_delivery";
    const isSupervisedFakeCli = isSupervisedDelivery && task.configSnapshot["sourceMode"] === "fake_cli";
    const remainingRisks: string[] = isSupervisedDelivery
      ? isSupervisedFakeCli
        ? [
            "受控交付任务使用可信宿主配置的 fake_cli 离线角色替身（simulated=true），未调用付费模型；仅允许交付到本地临时裸仓库。",
            "Token 与实际模型费用保持 unknown；独立性仅停留在会话与配置层级，不代表严格跨模型真实核验。",
          ]
        : []
      : isIsolatedPractice
        ? [
            "当前任务为隔离项目端到端演练（isolated_project_practice），在受控临时副本上由离线角色替身与受控本地 Vite + Playwright 工具链实测，未修改原登记仓库，未执行目标仓库脚本，realDeliveryAuthorized 固定为 false。",
            "Token 与实际模型费用保持 unknown；独立性仅停留在离线配置/会话层级，不代表严格跨模型真实核验。",
          ]
        : [
            isProfileDrill
              ? "项目档案演练使用离线角色和隔离副本。交付仅限测试进程指定的临时裸库，真实交付权限关闭。"
              : "当前任务为离线 Mock 固定样例演练（offline_mock_fixture），未在真实登记仓库执行，realDeliveryAuthorized 固定为 false。",
            "Token 与实际模型费用保持 unknown；独立性仅停留在离线配置/会话层级，不代表严格跨模型真实核验。",
          ];
    if (historicalInvalidCount > 0) {
      remainingRisks.push(`存在 ${String(historicalInvalidCount)} 项历史非必要证据异常（不影响当前最终候选授权链，但建议复核原因）。`);
    }
    if (finalCandidateDetail !== null) {
      const latestRev = finalCandidateDetail.reviews.filter((r) => r.isCurrentPlan && r.integrityValid).at(-1);
      if (latestRev !== undefined) {
        for (const risk of latestRev.risks) remainingRisks.push(risk);
      }
      if (finalCandidateDetail.reworkTransition !== null && !finalCandidateDetail.reworkTransition.reworkResolved) {
        remainingRisks.push("返工后尚未完成全量重测与重新审阅。");
      }
    }
    const unmetConditions = fixtureDeliveryEligible || (completedDelivery && taskView.result.integrityValid && !activeBlockers.length)
      ? []
      : (activeBlockers.length > 0 ? [...new Set(activeBlockers)] : ["当前任务尚未满足本地离线交付条件。"]);

    // P1-4: Current delivery verification & review summary MUST strictly use current-plan valid evidence only.
    const finalCurrentVerRaw = finalCandidateDetail?.verifications.filter((v) => v.isCurrentPlan).at(-1) ?? null;
    const finalCurrentVerValid = finalCurrentVerRaw !== null && finalCurrentVerRaw.integrityValid ? finalCurrentVerRaw : null;
    const finalHistoricalVerValid = finalCandidateDetail?.verifications.filter((v) => !v.isCurrentPlan && v.integrityValid).at(-1) ?? null;

    let deliveryVerStatus: DeliveryVerificationStatus;
    let deliveryVerDiagnostic: string | null = null;
    if (finalCurrentVerRaw !== null && !finalCurrentVerRaw.integrityValid) {
      deliveryVerStatus = "corrupted";
      deliveryVerDiagnostic = finalCurrentVerRaw.validationError ?? "当前测试方案的验证报告校验失败。";
    } else if (finalCurrentVerValid !== null) {
      deliveryVerStatus = finalCurrentVerValid.passed === true ? "passed" : "failed";
      if (finalCurrentVerValid.passed !== true) {
        deliveryVerDiagnostic = finalCurrentVerValid.sanitizedError ?? finalCurrentVerValid.summary;
      }
    } else if (audit.missingFinalVerificationReport) {
      deliveryVerStatus = "missing";
      deliveryVerDiagnostic = "当前最终候选已完成验证或声称可交付，但缺少已登记的 verification_report 必要证据记录。";
    } else if (finalHistoricalVerValid !== null) {
      deliveryVerStatus = "stale";
      deliveryVerDiagnostic = `当前测试方案 ${currentReqLatestPlanVersion ?? "-"} 尚未完成重测；旧方案 ${finalHistoricalVerValid.verificationPlanVersion ?? "-"} 的历史记录已过期，不得冒充当前验证结论。`;
    } else {
      deliveryVerStatus = "not_executed";
      deliveryVerDiagnostic = null;
    }

    const verificationHistoricalFallback: ReviewHistoricalVerificationFallback | null =
      finalCurrentVerRaw === null && !audit.missingFinalVerificationReport && finalHistoricalVerValid !== null
        ? {
            planVersion: finalHistoricalVerValid.verificationPlanVersion,
            passed: finalHistoricalVerValid.passed,
            totalCases: finalHistoricalVerValid.totalTests ?? 0,
            passedCases: finalHistoricalVerValid.passedTests ?? 0,
            failedCases: finalHistoricalVerValid.failedTests ?? 0,
            cleanReplayVerified: finalHistoricalVerValid.cleanReplayVerified,
            hardChecksPassed: finalCandidateDetail?.historicalHardChecks.filter((item) => item.passed).length ?? 0,
            hardChecksTotal: finalCandidateDetail?.historicalHardChecks.length ?? 0,
            statusLabel: "已过期（旧测试方案）",
          }
        : null;

    const finalCurrentRevRaw = finalCandidateDetail?.reviews.filter((r) => r.isCurrentPlan).at(-1) ?? null;
    const finalCurrentRevValid = finalCurrentRevRaw !== null && finalCurrentRevRaw.integrityValid ? finalCurrentRevRaw : null;
    const finalHistoricalRevValid = finalCandidateDetail?.reviews.filter((r) => !r.isCurrentPlan && r.integrityValid).at(-1) ?? null;

    let deliveryRevStatus: DeliveryReviewStatus;
    let deliveryRevDiagnostic: string | null = null;
    if (finalCurrentRevRaw !== null && !finalCurrentRevRaw.integrityValid) {
      deliveryRevStatus = "corrupted";
      deliveryRevDiagnostic = finalCurrentRevRaw.validationError ?? "当前测试方案的审阅报告校验失败。";
    } else if (finalCurrentRevValid !== null) {
      if (finalCurrentRevValid.verdict === "approve" && finalCurrentRevValid.reviewerClaimedDeliveryEligible === true) {
        deliveryRevStatus = "approved";
      } else if (finalCurrentRevValid.verdict === "request_changes") {
        deliveryRevStatus = "request_changes";
        deliveryRevDiagnostic = finalCurrentRevValid.summary;
      } else if (finalCurrentRevValid.criteriaResults.some((c) => c.status === "insufficient_evidence")) {
        deliveryRevStatus = "insufficient_evidence";
        deliveryRevDiagnostic = finalCurrentRevValid.summary;
      } else {
        deliveryRevStatus = "blocked";
        deliveryRevDiagnostic = finalCurrentRevValid.summary;
      }
    } else if (audit.missingFinalReviewReport) {
      deliveryRevStatus = "missing";
      deliveryRevDiagnostic = "当前最终候选已完成审阅或声称可交付，但缺少已登记的 review_report 必要证据记录。";
    } else if (finalHistoricalRevValid !== null) {
      deliveryRevStatus = "stale";
      deliveryRevDiagnostic = `当前测试方案 ${currentReqLatestPlanVersion ?? "-"} 尚未重新审阅；旧方案 ${finalHistoricalRevValid.verificationPlanVersion ?? "-"} 的审阅结论已过期。`;
    } else {
      deliveryRevStatus = "not_executed";
      deliveryRevDiagnostic = null;
    }

    const reviewHistoricalFallback: ReviewHistoricalReviewFallback | null =
      finalCurrentRevRaw === null && !audit.missingFinalReviewReport && finalHistoricalRevValid !== null
        ? {
            planVersion: finalHistoricalRevValid.verificationPlanVersion,
            verdict: finalHistoricalRevValid.verdict,
            summary: finalHistoricalRevValid.summary,
            statusLabel: "已过期（旧测试方案）",
          }
        : null;

    const commitSuggestion = buildDeterministicCommitSuggestion({
      isProfileDrill,
      executionMode: taskView.binding?.executionMode ?? null,
      title: taskView.binding?.title ?? taskView.title,
      requirement: taskView.binding?.requirement ?? currentReq?.rawRequirement ?? null,
      requirementVersion: task.currentRequirementVersion,
      candidate: finalCandidateDetail,
      eligibleForUse: fixtureDeliveryEligible,
      reviewRecord: finalCandidateDetail !== null ? (candidateReviewRawById.get(finalCandidateDetail.candidateId) ?? null) : null,
    });

    const v02cSourceMode = typeof task.configSnapshot["sourceMode"] === "string" ? task.configSnapshot["sourceMode"] : "mock";
    const evidenceDiagnostics: ReviewEvidenceDiagnosticItem[] = audit.diagnostics.map((item) => ({
      evidenceId: item.evidenceId,
      evidenceType: item.evidenceType,
      requirementVersion: item.requirementVersion,
      candidateId: item.candidateId,
      verificationPlanVersion: item.verificationPlanVersion,
      filePath: item.filePath,
      valid: item.valid,
      scope: item.scope,
      issueKind: item.issueKind,
      affectedScopeLabel: item.affectedScopeLabel,
      reason: item.reason,
    }));
    const evidenceSummary = evidenceDiagnostics.length === 0
      ? `全部 ${String(audit.total)} 项登记证据通过路径隔离、防符号链接、报告身份合同与 SHA-256 完整性校验，且当前生命周期必要证据齐全。`
      : criticalInvalidCount > 0
        ? `检测到 ${String(audit.missingCount)} 项必要证据缺失、${String(audit.corruptedCount)} 项必要证据损坏/身份异常、${String(historicalInvalidCount)} 项历史非必要证据异常；已撤销当前有效授权展示。`
        : `检测到 ${String(historicalInvalidCount)} 项历史非必要证据异常；当前最终候选必要证据链完整，未误伤最终候选授权。`;

    return {
      schemaVersion: "v03b2.task-review.1",
      task: taskView,
      header: {
        stopReason: collabReport !== null ? redactText(collabReport.stopReason) : (task.statusReason !== null ? redactText(task.statusReason) : null),
        orchestratorDecision: collabReport !== null ? redactText(collabReport.orchestratorDecision) : null,
        activeBlockers: [...new Set(activeBlockers)],
        currentRequirementVersion: task.currentRequirementVersion,
        finalCandidateId: finalCandidate?.candidateId ?? null,
        defaultCandidateId: defaultCandidateDetail?.candidateId ?? null,
        v02cScenario: persistedV02cScenario,
        executionProvenance: {
          simulated: !isSupervisedDelivery || isSupervisedFakeCli,
          workbenchMode: taskView.executionMode,
          v02cSourceMode,
          verifierIsAgent: false,
          roleActorLabel:
            v02cSourceMode === "real_cli"
              ? "真实外部 CLI 角色"
              : isSupervisedFakeCli ? "模拟 CLI 角色（仅临时裸库）"
              : isIsolatedPractice
                ? "离线角色替身（隔离项目演练，非真实模型）"
                : "离线 Mock 角色（非真实模型）",
          verifierLabel: isIsolatedPractice
            ? "程序验证器（SoloForge 受控 Vite + Playwright 干净副本浏览器实测，非 Agent）"
            : "程序验证器（Node.js 干净副本实测，非 Agent）",
          reviewerLabel: "Reviewer 角色判断（独立会话，不替代程序验证与编排器授权）",
        },
      },
      requirementVersions: [...detail.requirementVersions]
        .sort((a, b) => a.version - b.version)
        .map((item) => ({
          version: item.version,
          status: item.status,
          rawRequirement: redactText(item.rawRequirement),
          frozenRequirementSummary: item.frozenRequirementSummary !== null ? redactText(item.frozenRequirementSummary) : null,
          requirementDigest: item.requirementDigest,
          sourceDesignId: item.sourceDesignId,
          parentVersion: item.parentVersion,
          createdAt: item.createdAt,
          frozenAt: item.frozenAt,
          acceptanceCriteria: item.acceptanceCriteria,
        })),
      timeline: {
        nodes: timelineNodes,
        decisions: decisions.map((decision) => {
          const expired = decision.status === "expired" || (decision.status === "pending" && Date.parse(decision.expiresAt) <= nowMs);
          return {
            ...decision,
            expired,
            notification: projectNotificationSchedule(
              projectDecisionNotificationSummary(this.stateStore, taskId, decision),
              task,
              { ...decision, expired },
              nowMs,
            ),
          };
        }),
        disagreements,
        planRevisions: sortedPlanRevs,
        failureObservations,
        events,
        deduplicatedEventCount,
        rejectedEventCount,
      },
      candidates: candidateDetails,
      fallbackCriteriaEvidence,
      evidenceIntegrity: {
        total: audit.total,
        valid: audit.valid,
        invalid: audit.invalid,
        criticalInvalidCount,
        missingCount: audit.missingCount,
        corruptedCount: audit.corruptedCount,
        historicalInvalidCount,
        diagnostics: evidenceDiagnostics,
        summary: evidenceSummary,
      },
      deliverySummary: {
        currentCandidateId: finalCandidateDetail?.candidateId ?? null,
        currentCandidateRound: finalCandidateDetail?.round ?? null,
        currentCandidateDigest: finalCandidateDetail?.candidateDigest ?? null,
        baselineRef: task.baselineRef,
        changedFiles: finalCandidateDetail?.changedFiles ?? [],
        additions: finalCandidateDetail?.diffSummary.additions ?? 0,
        deletions: finalCandidateDetail?.diffSummary.deletions ?? 0,
        verificationSummary: {
          status: deliveryVerStatus,
          executed: finalCurrentVerValid !== null,
          passed: finalCurrentVerValid?.passed ?? null,
          planVersion: currentReqLatestPlanVersion,
          totalCases: finalCurrentVerValid?.totalTests ?? 0,
          passedCases: finalCurrentVerValid?.passedTests ?? 0,
          failedCases: finalCurrentVerValid?.failedTests ?? 0,
          cleanReplayVerified: finalCurrentVerValid?.cleanReplayVerified ?? null,
          hardChecksStatus: finalCandidateDetail?.threeWayGate.hardChecks.status ?? "not_run",
          hardChecksPassed: finalCandidateDetail?.hardChecks.filter((item) => item.passed).length ?? 0,
          hardChecksTotal: finalCandidateDetail?.hardChecks.length ?? 0,
          diagnostic: deliveryVerDiagnostic,
          historicalFallback: verificationHistoricalFallback,
        },
        reviewSummary: {
          status: deliveryRevStatus,
          executed: finalCurrentRevValid !== null,
          verdict: finalCurrentRevValid?.verdict ?? null,
          planVersion: currentReqLatestPlanVersion,
          reviewerSessionId: finalCurrentRevValid?.reviewerSessionId ?? null,
          freshSessionVerified: finalCurrentRevValid?.freshSessionVerified ?? null,
          independencePolicy: taskView.configuration.independencePolicy,
          independenceEffectiveLevel: finalCurrentRevValid?.independence?.effectiveLevel ?? null,
          independencePassed: finalCurrentRevValid?.independence?.passed ?? null,
          diagnostic: deliveryRevDiagnostic,
          historicalFallback: reviewHistoricalFallback,
        },
        remainingRisks: [...new Set(remainingRisks)],
        unmetConditions,
        authorizationBasis: completedDelivery
          ? taskView.result.diagnostic?.message ?? "交付已完成，历史回执不授予再次推送权限。"
          : taskView.result.diagnostic?.code === "delivery_record_corrupted"
          ? taskView.result.diagnostic.message
          : finalCandidateDetail !== null
            ? redactText(finalCandidateDetail.threeWayGate.orchestratorAuthorization.reason)
            : "当前需求版本尚未生成封存候选，无有效授权依据。",
        targetBranch: completedDelivery ? null : isSupervisedDelivery
          ? buildDefaultDeliveryBranch(task.taskId, taskView.title)
          : isIsolatedPractice
            ? `soloforge/${task.taskId.replace(/[^a-zA-Z0-9._-]/g, "-").slice(-16)}-r${String(task.currentRequirementVersion)}`
            : null,
        reworkReason:
          finalCandidateDetail?.reworkTransition !== null && finalCandidateDetail?.reworkTransition !== undefined
            ? redactText(
                `第 ${String(finalCandidateDetail.reworkTransition.previousRound)} 轮候选 ${finalCandidateDetail.reworkTransition.previousCandidateId} 触发 ${finalCandidateDetail.reworkTransition.failedCriteria.join(", ")} 失败：${finalCandidateDetail.reworkTransition.actual}`,
              )
            : null,
        unverifiedItems: isSupervisedDelivery
          ? isSupervisedFakeCli
            ? ["使用 fake_cli 离线角色替身（未调用付费模型）", "仅允许交付到本地临时裸仓库，未推送真实网络远端"]
            : []
          : isProfileDrill
            ? ["未调用真实模型或外部 CLI", "未推送真实网络远端"]
          : isIsolatedPractice
            ? [
                "未执行目标仓库自带脚本（package.json 中的 typecheck / test / build），仅使用 SoloForge 受控本地工具链验证",
                "未调用真实付费模型或外部 CLI，严格跨模型独立性未核验",
                "未执行 git commit 或 git push（realDeliveryAuthorized=false）",
              ]
            : [
                "仅运行内置虚构 deliveryFilter 样例，未在登记项目代码上执行",
                "未调用真实付费模型或外部 CLI，严格跨模型独立性未核验",
                "未执行 git commit 或 git push（realDeliveryAuthorized=false）",
              ],
        fixtureDeliveryEligible,
        realDeliveryAuthorized: isSupervisedDelivery && taskView.result.realDeliveryAuthorized === true,
        commitSuggestion: completedDelivery ? { ...commitSuggestion, note: "历史提交建议仅供核对，实际提交与分支见交付回执。" } : commitSuggestion,
      },
    };
  }

  private buildCriteriaMatrix(params: {
    readonly criteria: readonly NumberedAcceptanceCriterion[];
    readonly requirementVersion: number;
    readonly baselineRef: string;
    readonly candidate: CandidateRecord | null;
    readonly lifecycleRole: CandidateLifecycleRole;
    readonly plansForReq: readonly { readonly evidence: EvidenceRecord; readonly valid: boolean; readonly plan: V02BSealedTestPlan | null; readonly reason: string; readonly revision: number }[];
    readonly latestPlanForReq: string | null;
    readonly planRevByKey: ReadonlyMap<string, V02CPlanRevisionRecord>;
    readonly verifications: readonly ReviewVerificationRun[];
    readonly hardChecks: readonly V02CHardCheckResult[];
    readonly hardGate: ReviewCandidateDetail["threeWayGate"]["hardChecks"];
    readonly reviews: readonly ReviewReviewerRun[];
    readonly hasBaselineVerifierEvidence: boolean;
    readonly finalCriticalInvalid: boolean;
    readonly finalCriticalReason: string | null;
  }): readonly ReviewCriterionEvidenceItem[] {
    const { criteria, requirementVersion, candidate, lifecycleRole, plansForReq, latestPlanForReq, planRevByKey, verifications, hardChecks, hardGate, reviews, finalCriticalInvalid, finalCriticalReason } = params;
    const latestCurrentVer = verifications.filter((v) => v.isCurrentPlan).at(-1) ?? null;
    const latestHistoricalValidVer = verifications.filter((v) => !v.isCurrentPlan && v.integrityValid).at(-1) ?? null;
    const latestCurrentRev = reviews.filter((r) => r.isCurrentPlan).at(-1) ?? null;
    const isHistoricalCandidate = lifecycleRole !== "current_final";

    return criteria.map((ac) => {
      const acId = ac.id.trim();
      const testerCases: ReviewCriterionTesterCase[] = [];
      for (const planEntry of plansForReq) {
        if (!planEntry.valid || planEntry.plan === null) continue;
        const planVersion = planEntry.plan.verificationPlanVersion;
        const revRec = planRevByKey.get(`${String(requirementVersion)}::${planVersion}`);
        const addedSet = new Set(revRec?.addedCaseIds ?? []);
        for (const item of planEntry.plan.expectedCases) {
          if (item.criterionId.trim() !== acId) continue;
          testerCases.push({
            caseId: item.caseId,
            title: redactText(item.title),
            expectedBehavior: redactText(item.expectedBehavior),
            verificationPlanVersion: planVersion,
            planRevision: planEntry.revision,
            isCurrentPlan: latestPlanForReq === planVersion,
            isAddedInRevision: planEntry.revision > 1 && addedSet.has(item.caseId),
            evidenceId: planEntry.evidence.evidenceId,
          });
        }
      }

      const currentProgrammaticResults: ReviewCriterionProgrammaticCase[] = [];
      const historicalProgrammaticResults: ReviewCriterionProgrammaticCase[] = [];
      for (const ver of verifications) {
        if (!ver.integrityValid || ver.verificationPlanVersion === null) continue;
        for (const c of ver.cases) {
          if (c.criterionId.trim() !== acId) continue;
          const mapped: ReviewCriterionProgrammaticCase = {
            caseId: c.caseId,
            name: c.name,
            passed: c.passed,
            minimalRepro: c.minimalRepro,
            expected: c.expected,
            actual: c.actual,
            message: c.message,
            verificationPlanVersion: ver.verificationPlanVersion,
            planRevision: ver.planRevision,
            isCurrentPlan: ver.isCurrentPlan,
            cleanReplayVerified: ver.cleanReplayVerified === true,
            protectedPathsUntouched: ver.protectedPathsUntouched === true,
            evidenceId: ver.evidenceId,
          };
          if (ver.isCurrentPlan) currentProgrammaticResults.push(mapped);
          else historicalProgrammaticResults.push(mapped);
        }
      }

      let reviewerCurrent: ReviewCriterionReviewerRecord | null = null;
      const reviewerHistorical: ReviewCriterionReviewerRecord[] = [];
      const reviewerRisks: string[] = [];
      for (const rev of reviews) {
        if (!rev.integrityValid) continue;
        const found = rev.criteriaResults.find((item) => item.id.trim() === acId);
        if (found === undefined) continue;
        const mapped: ReviewCriterionReviewerRecord = {
          status: found.status,
          evidence: found.evidence,
          verdict: rev.verdict,
          reviewId: rev.reviewId,
          verificationPlanVersion: rev.verificationPlanVersion,
          planRevision: rev.planRevision,
          isCurrentPlan: rev.isCurrentPlan,
          evidenceId: rev.evidenceId,
        };
        if (rev.isCurrentPlan) {
          reviewerCurrent = mapped;
          if (found.status !== "pass") reviewerRisks.push(`${acId}: ${found.evidence}`);
        } else {
          reviewerHistorical.push(mapped);
        }
      }
      if (latestCurrentRev !== null && latestCurrentRev.integrityValid) {
        for (const risk of latestCurrentRev.risks) {
          if (risk.includes(acId) || risk.includes("独立性")) reviewerRisks.push(risk);
        }
      }

      const currentCasesPass = currentProgrammaticResults.length > 0 && currentProgrammaticResults.every((c) => c.passed);
      const currentCasesFail = currentProgrammaticResults.some((c) => !c.passed);
      const historicalCasesFail = historicalProgrammaticResults.some((c) => !c.passed);
      const hardCheckFailed = hardGate.status === "failed";
      const hardCheckAffectsThisAc = hardCheckFailed && (acId === "AC-4" || hardGate.failedIds.includes("allowed_paths_only"));

      let status: CriterionReviewStatus;
      let statusReason: string;
      if (candidate === null) {
        if (finalCriticalInvalid) {
          status = "invalidated";
          statusReason = finalCriticalReason !== null
            ? `当前任务必要证据缺失或校验失败，验收结论不可采信：${finalCriticalReason}`
            : "当前任务必要证据缺失或校验失败，验收结论不可采信。";
        } else {
          status = "not_executed";
          statusReason = "尚无封存候选与程序验证记录，不得视为通过。";
        }
      } else if (lifecycleRole === "invalidated") {
        status = "invalidated";
        statusReason = "该候选属于旧需求版本或已失效，所有历史验收结论均已作废。";
      } else if (finalCriticalInvalid) {
        status = "invalidated";
        statusReason = finalCriticalReason !== null
          ? `当前最终候选必要证据缺失或校验失败，该验收项结论不可采信：${finalCriticalReason}`
          : "当前最终候选必要证据、配置快照或任务绑定校验失败，该验收项结论不可采信。";
      } else if (latestCurrentVer !== null && !latestCurrentVer.integrityValid) {
        status = "invalidated";
        statusReason = `当前测试方案下的验证证据校验失败：${latestCurrentVer.validationError ?? "证据损坏"}`;
      } else if (latestCurrentRev !== null && !latestCurrentRev.integrityValid) {
        status = "invalidated";
        statusReason = `当前测试方案下的审阅证据校验失败：${latestCurrentRev.validationError ?? "证据损坏"}`;
      } else if (currentCasesFail || (currentProgrammaticResults.length === 0 && isHistoricalCandidate && historicalCasesFail)) {
        status = "failed";
        statusReason = isHistoricalCandidate
          ? "历史候选在该验收项的程序验证中失败，并已触发返工或阻断。"
          : "当前测试方案下的程序实测未通过。";
      } else if (hardCheckAffectsThisAc) {
        status = "failed";
        statusReason = `程序用例虽未直接报错，但硬性检查失败（${hardGate.failedIds.join(", ")}）阻断该项。`;
      } else if (isHistoricalCandidate) {
        status = "invalidated";
        statusReason = "历史候选已被后续返工候选替代或退回；其历史测试通过记录不能作为当前有效验收结论。";
      } else if (currentProgrammaticResults.length === 0) {
        if (historicalProgrammaticResults.length > 0) {
          status = "invalidated";
          statusReason = "测试方案已修订，旧方案下的验证记录已失效，当前方案尚未完成重测。";
        } else {
          status = "not_executed";
          statusReason = "当前候选尚未执行该验收项的程序验证。";
        }
      } else if (hardCheckFailed) {
        status = "insufficient_evidence";
        statusReason = `程序用例通过，但全局硬性检查失败（${hardGate.failedIds.join(", ")}）已阻断独立审阅与交付授权。`;
      } else if (reviewerCurrent === null) {
        status = "insufficient_evidence";
        statusReason = reviewerHistorical.length > 0
          ? "程序已按最新测试方案重测通过，但 Reviewer 尚未按最新方案重新审阅（旧方案审阅已失效）。"
          : "程序实测已通过，但 Reviewer 尚未执行独立审阅，不得将未审阅视为最终通过。";
      } else if (reviewerCurrent.status === "fail") {
        status = "failed";
        statusReason = `Reviewer 独立判定不通过：${reviewerCurrent.evidence}`;
      } else if (reviewerCurrent.status === "insufficient_evidence") {
        status = "insufficient_evidence";
        statusReason = `Reviewer 判定证据不足：${reviewerCurrent.evidence}`;
      } else if (currentCasesPass && reviewerCurrent.status === "pass" && hardGate.status === "passed") {
        status = "passed";
        statusReason = `当前方案 ${latestPlanForReq ?? "-"} 程序实测、硬性检查与 Reviewer 独立审阅均已通过。`;
      } else {
        status = "insufficient_evidence";
        statusReason = "尚缺少完整的程序验证、硬性检查或独立审阅闭环证据。";
      }

      const provenance: string[] = [];
      if (testerCases.length > 0) provenance.push(`Tester 独立用例 (${String(testerCases.filter((c) => c.isCurrentPlan).length)} 项当前 / ${String(testerCases.length)} 项总计)`);
      if (currentProgrammaticResults.length > 0) provenance.push(`程序验证 (${latestPlanForReq ?? "-"})`);
      else if (historicalProgrammaticResults.length > 0) provenance.push("仅历史方案程序验证（已过期）");
      if (hardChecks.length > 0) provenance.push(`硬性检查 (${String(hardChecks.filter((h) => h.passed).length)}/${String(hardChecks.length)})`);
      else if (hardGate.status === "stale") provenance.push("硬性检查（旧方案已过期）");
      if (reviewerCurrent !== null) provenance.push(`Reviewer 独立审阅 (${reviewerCurrent.verificationPlanVersion ?? "-"})`);
      else if (reviewerHistorical.length > 0) provenance.push("仅历史方案审阅（已过期）");
      if (provenance.length === 0) provenance.push("尚无实测或审阅记录");

      const candidateVerStale = currentProgrammaticResults.length === 0 && historicalProgrammaticResults.length > 0;
      const cleanReplayStale = latestCurrentVer === null && latestHistoricalValidVer !== null;
      const hardChecksStale = hardGate.status === "stale";

      return {
        id: acId,
        description: redactText(ac.description),
        verificationMethod: ac.verificationMethod !== undefined ? redactText(ac.verificationMethod) : null,
        requirementVersion,
        candidateId: candidate?.candidateId ?? null,
        status,
        statusReason,
        isHistoricalConclusion: isHistoricalCandidate,
        hardCheckBlocked: hardCheckFailed,
        verificationPlanVersion: latestPlanForReq,
        testerCases,
        currentProgrammaticResults,
        historicalProgrammaticResults,
        verificationLayers: {
          baselineVerification: {
            recorded: params.hasBaselineVerifierEvidence,
            summary: params.hasBaselineVerifierEvidence
              ? `已记录独立基线验证证据（基线 ${params.baselineRef.slice(0, 12)}）。`
              : `未记录独立 baseline_verifier 报告（仅冻结基线摘要 ${params.baselineRef.slice(0, 12)}，不伪造基线通过）。`,
          },
          candidateVerification: {
            executed: currentProgrammaticResults.length > 0,
            stale: candidateVerStale,
            passed: currentProgrammaticResults.length > 0 ? currentCasesPass : null,
            summary: currentProgrammaticResults.length > 0
              ? `当前方案 ${latestPlanForReq ?? "-"} 执行 ${String(currentProgrammaticResults.length)} 项用例，通过 ${String(currentProgrammaticResults.filter((c) => c.passed).length)} 项。`
              : candidateVerStale
                ? `仅有旧方案验证记录（${String(historicalProgrammaticResults.length)} 项已过期），当前方案 ${latestPlanForReq ?? "-"} 尚未重测。`
                : "当前候选尚无程序验证记录。",
          },
          cleanCopyReplay: {
            executed: latestCurrentVer?.integrityValid === true,
            stale: cleanReplayStale,
            passed: latestCurrentVer?.integrityValid === true ? latestCurrentVer.cleanReplayVerified : null,
            summary: latestCurrentVer?.integrityValid === true
              ? (latestCurrentVer.cleanReplayVerified ? "干净副本应用补丁重放已验证通过。" : "干净副本重放未通过。")
              : cleanReplayStale
                ? `旧方案 ${latestHistoricalValidVer?.verificationPlanVersion ?? "-"} 的干净副本重放已过期；当前方案尚未重放验证。`
                : "尚无当前方案干净副本重放记录。",
          },
          hardChecks: {
            executed: hardChecks.length > 0,
            stale: hardChecksStale,
            passed: hardChecks.length > 0 ? hardChecks.every((h) => h.passed) : null,
            failedIds: hardChecks.filter((h) => !h.passed).map((h) => h.id),
            summary: hardGate.summary,
          },
        },
        reviewerCurrent,
        reviewerHistorical,
        reviewerRisks: [...new Set(reviewerRisks)],
        provenance,
      };
    });
  }

  getCandidateDiff(
    taskId: string,
    candidateId: string,
    options?: { readonly file?: string | null; readonly requirementVersion?: number | null },
  ): CandidateDiffResponse {
    assertSafeId(taskId, "taskId");
    assertSafeId(candidateId, "candidateId");
    const task = this.taskService.getTaskRecord(taskId);
    const candidate = this.stateStore.getCandidate(candidateId);
    if (candidate === null) {
      throw new WorkbenchTaskError(404, "candidate_not_found", "候选版本不存在。");
    }
    if (candidate.taskId !== task.taskId) {
      throw new WorkbenchTaskError(403, "candidate_cross_task", "候选不属于当前任务，已拒绝跨任务访问。");
    }
    if (
      options?.requirementVersion !== undefined &&
      options.requirementVersion !== null &&
      candidate.requirementVersion !== options.requirementVersion
    ) {
      throw new WorkbenchTaskError(403, "requirement_version_mismatch", "候选需求版本与请求版本不一致，已拒绝跨版本引用。");
    }
    let fileFilter: string | null = null;
    if (options?.file !== undefined && options.file !== null && options.file.length > 0) {
      if (!isSafeRelativePosixPath(options.file)) {
        throw new WorkbenchTaskError(400, "invalid_file_path", "请求的文件过滤路径不安全。");
      }
      fileFilter = options.file;
    }

    const reqByVersion = new Map(
      this.stateStore.listRequirementVersions(task.taskId).map((item) => [item.version, item]),
    );
    const diffCheck = validateCandidateDiffEvidence(
      task,
      candidate,
      this.stateStore.listEvidences(task.taskId),
      undefined,
      reqByVersion,
    );
    if (!diffCheck.valid || diffCheck.diffText === null) {
      return {
        taskId: task.taskId,
        candidateId: candidate.candidateId,
        round: candidate.round,
        requirementVersion: candidate.requirementVersion,
        candidateDigest: candidate.candidateDigest,
        diffSha256: candidate.diffSha256,
        baselineRef: task.baselineRef,
        diffBasisNote: `该 Diff 为候选 ${candidate.candidateId} 相对于冻结基线 ${task.baselineRef.slice(0, 12)} 的封存差异。`,
        integrityValid: false,
        diagnostic: redactText(diffCheck.reason),
        diff: null,
      };
    }
    const parsed = parseUnifiedDiff(diffCheck.diffText, { fileFilter });
    return {
      taskId: task.taskId,
      candidateId: candidate.candidateId,
      round: candidate.round,
      requirementVersion: candidate.requirementVersion,
      candidateDigest: candidate.candidateDigest,
      diffSha256: candidate.diffSha256,
      baselineRef: task.baselineRef,
      diffBasisNote: `该 Diff 为候选 ${candidate.candidateId}（第 ${String(candidate.round)} 轮 · R${String(candidate.requirementVersion)}）相对于冻结基线 ${task.baselineRef.slice(0, 12)} 的真实封存差异。`,
      integrityValid: true,
      diagnostic: null,
      diff: parsed,
    };
  }

  getEvidence(
    taskId: string,
    evidenceId: string,
    checks?: {
      readonly candidateId?: string | null;
      readonly requirementVersion?: number | null;
      readonly verificationPlanVersion?: string | null;
    },
  ): ControlledEvidenceResponse {
    assertSafeId(taskId, "taskId");
    assertSafeId(evidenceId, "evidenceId");
    const task = this.taskService.getTaskRecord(taskId);
    const evidence = this.stateStore.getEvidence(evidenceId);
    if (evidence === null) {
      throw new WorkbenchTaskError(404, "evidence_not_found", "登记证据不存在。");
    }
    if (evidence.taskId !== task.taskId) {
      throw new WorkbenchTaskError(403, "evidence_cross_task", "证据不属于当前任务，已拒绝跨任务引用。");
    }
    if (checks?.candidateId !== undefined && checks.candidateId !== null) {
      assertSafeId(checks.candidateId, "candidateId");
      const candidate = this.stateStore.getCandidate(checks.candidateId);
      if (candidate === null || candidate.taskId !== task.taskId) {
        throw new WorkbenchTaskError(403, "candidate_cross_task", "请求的候选不存在或不属于当前任务。");
      }
      if (evidence.candidateId !== candidate.candidateId || evidence.candidateDigest !== candidate.candidateDigest) {
        throw new WorkbenchTaskError(403, "evidence_cross_candidate", "证据与目标候选或候选摘要不匹配，已拒绝跨候选复用。");
      }
    }
    if (checks?.requirementVersion !== undefined && checks.requirementVersion !== null) {
      if (evidence.requirementVersion !== checks.requirementVersion) {
        throw new WorkbenchTaskError(403, "evidence_version_mismatch", "证据所属需求版本与请求版本不一致，已拒绝跨版本复用。");
      }
    }
    if (checks?.verificationPlanVersion !== undefined && checks.verificationPlanVersion !== null) {
      if (evidence.verificationPlanVersion !== checks.verificationPlanVersion) {
        throw new WorkbenchTaskError(403, "evidence_plan_version_mismatch", "证据所属测试方案版本与请求版本不一致，已拒绝错配引用。");
      }
    }

    const orchestrator = new V02COrchestrator(this.stateStore, task.evidenceDir);
    const detail = orchestrator.getBaseOrchestrator().getTaskDetail(task.taskId);
    if (detail === null) {
      throw new WorkbenchTaskError(500, "task_detail_unavailable", "任务运行明细不可读取，无法校验证据完整性与身份合同。");
    }
    const validationCtx = createEvidenceValidationContext(task, detail, orchestrator);
    const validated = validateRegisteredEvidence(validationCtx, evidence);

    if (!validated.valid || validated.disk.text === null) {
      return {
        taskId: task.taskId,
        evidenceId: evidence.evidenceId,
        evidenceType: evidence.evidenceType,
        requirementVersion: evidence.requirementVersion,
        candidateId: evidence.candidateId,
        candidateDigest: evidence.candidateDigest,
        verificationPlanVersion: evidence.verificationPlanVersion,
        nodeId: evidence.nodeId,
        attemptId: evidence.attemptId,
        filePath: evidence.filePath,
        contentSha256: evidence.contentSha256,
        createdAt: evidence.createdAt,
        integrity: {
          valid: false,
          code: validated.code ?? "evidence_validation_failed",
          exists: validated.disk.exists,
          symlinkRejected: validated.disk.symlinkRejected,
          digestMatches: validated.disk.digestMatches,
          reason: validated.reason,
        },
        contentFormat: "unavailable",
        truncated: false,
        content: null,
      };
    }

    if (validated.parsedJson !== null) {
      return {
        taskId: task.taskId,
        evidenceId: evidence.evidenceId,
        evidenceType: evidence.evidenceType,
        requirementVersion: evidence.requirementVersion,
        candidateId: evidence.candidateId,
        candidateDigest: evidence.candidateDigest,
        verificationPlanVersion: evidence.verificationPlanVersion,
        nodeId: evidence.nodeId,
        attemptId: evidence.attemptId,
        filePath: evidence.filePath,
        contentSha256: evidence.contentSha256,
        createdAt: evidence.createdAt,
        integrity: {
          valid: true,
          code: null,
          exists: true,
          symlinkRejected: false,
          digestMatches: true,
          reason: validated.supersededByRequirementUpgrade ? "ok（历史需求版本已作废）" : "ok",
        },
        contentFormat: "json",
        truncated: false,
        content: redactUnknown(validated.parsedJson),
      };
    }
    const redactedText = redactText(validated.disk.text);
    const truncated = redactedText.length > MAX_EVIDENCE_TEXT_CHARS;
    return {
      taskId: task.taskId,
      evidenceId: evidence.evidenceId,
      evidenceType: evidence.evidenceType,
      requirementVersion: evidence.requirementVersion,
      candidateId: evidence.candidateId,
      candidateDigest: evidence.candidateDigest,
      verificationPlanVersion: evidence.verificationPlanVersion,
      nodeId: evidence.nodeId,
      attemptId: evidence.attemptId,
      filePath: evidence.filePath,
      contentSha256: evidence.contentSha256,
      createdAt: evidence.createdAt,
      integrity: {
        valid: true,
        code: null,
        exists: true,
        symlinkRejected: false,
        digestMatches: true,
        reason: validated.supersededByRequirementUpgrade ? "ok（历史需求版本已作废）" : "ok",
      },
      contentFormat: "text",
      truncated,
      content: truncated ? `${redactedText.slice(0, MAX_EVIDENCE_TEXT_CHARS)}\n… [已截断]` : redactedText,
    };
  }
}
