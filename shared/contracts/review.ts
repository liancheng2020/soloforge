import type { AgentRole } from "./configuration.js";
import type { TaskExecutionMode, TaskView } from "./task.js";

export type CriterionReviewStatus =
  | "passed"
  | "failed"
  | "insufficient_evidence"
  | "not_executed"
  | "invalidated";

export type CandidateLifecycleRole =
  | "current_final"
  | "historical"
  | "superseded"
  | "invalidated"
  | "rejected";

export type EvidenceImpactScope = "final_candidate_critical" | "historical_non_critical";
export type EvidenceDiagnosticIssueKind = "missing" | "corrupted" | "historical_invalid";

export type DeliveryVerificationStatus = "passed" | "failed" | "not_executed" | "stale" | "missing" | "corrupted";

export type DeliveryReviewStatus =
  | "approved"
  | "request_changes"
  | "blocked"
  | "insufficient_evidence"
  | "not_executed"
  | "stale"
  | "missing"
  | "corrupted";


export interface ReviewTimelineDependency {
  dependsOnNodeId: string;
  dependsOnNodeKey: string | null;
  dependsOnNodeType: string | null;
  dependencyType: string;
  requiredStatus: string;
  satisfied: boolean;
}

export interface ReviewTimelineAttempt {
  attemptId: string;
  attemptNo: number;
  status: string;
  executorKind: string;
  executionMode: string;
  provenanceCategory: "mock_role" | "fake_cli_role" | "real_cli_role" | "programmatic_verifier";
  provenanceLabel: string;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  requestedModel: string | null;
  returnedModel: string | null;
  verifiedUpstreamModel: string | null;
  modelVerificationStatus: string | null;
  usageSource: string | null;
  billingMode: string | null;
  cliLaunches?: number | null;
  modelApiRequests?: number | null;
  totalTokens?: number | null;
  costUsd?: number | null;
  costSource?: string | null;
  reservedCostUsd?: number | null;
  settlementStatus?: string | null;
  exitConfirmed: boolean | null;
  artifactSealed: boolean;
  failureCode: string | null;
  errorSummary: string | null;
  evidenceIds: string[];
}

export interface ReviewTimelineNode {
  nodeId: string;
  nodeKey: string;
  nodeType: string;
  role: string;
  actorCategory: "role_agent" | "programmatic_verifier";
  requirementVersion: number;
  round: number;
  status: string;
  candidateId: string | null;
  candidateDigest: string | null;
  verificationPlanVersion: string | null;
  isRework: boolean;
  isSupplemental: boolean;
  resultSummary: string | null;
  failureCode: string | null;
  createdAt: string;
  updatedAt: string;
  dependencies: ReviewTimelineDependency[];
  attempts: ReviewTimelineAttempt[];
}

/** Legacy labels include the badge. Render it from the recommended flag only. */
export function decisionOptionDisplayLabel(label: string): string {
  return label.replace(/(?:（建议）\s*)+$/u, "").trimEnd();
}

export interface ReviewDecisionOption {
  option: string;
  label: string;
  impact: string;
  recommended: boolean;
  requirementChange?: {
    rawRequirement?: string;
    acceptanceCriteria?: Array<{ id: string; description: string }>;
    summary?: string;
  };
}

export type ReviewDecisionNotificationStatus =
  | "pending"
  | "sending"
  | "sent"
  | "retry_scheduled"
  | "stopped" // Read-only projection while the stale outbox row awaits invalidation.
  | "failed"
  | "needs_inspection"
  | "invalidated";

export type ReviewDecisionNotificationPresence = "present" | "missing" | "corrupted";

export type ReviewDecisionNotificationChannel = "local_outbox" | "feishu";

export type ReviewDecisionNotificationDeliveryMode =
  | "simulated_mock"
  | "api_accepted"
  | "real_verified"
  | "unverified";

export interface ReviewDecisionNotificationDeliveryReceipt {
  kind: "api_accepted" | "real_verified";
  verifiedAt: string | null;
  verifiedBy: string | null;
  receiptDigest: string;
}

export type ReviewDecisionNotificationInvalidationReason =
  | "decision_resolved"
  | "decision_expired"
  | "decision_cancelled"
  | "requirement_superseded";

export interface ReviewDecisionNotificationSummary {
  presence: ReviewDecisionNotificationPresence;
  status: ReviewDecisionNotificationStatus | null;
  channel: ReviewDecisionNotificationChannel | null;
  deliveryMode: ReviewDecisionNotificationDeliveryMode;
  realDeliveryVerified: boolean;
  attemptCount: number | null;
  maxAttempts: number | null;
  nextAttemptAt: string | null;
  lastAttemptAt: string | null;
  sentAt: string | null;
  invalidatedAt: string | null;
  invalidationReason: ReviewDecisionNotificationInvalidationReason | null;
  reasonCode: string | null;
  reasonSummary: string | null;
  updatedAt: string | null;
  deliveryReceipt?: ReviewDecisionNotificationDeliveryReceipt | null;
}

/** Never project an executable plan for a decision that can no longer be acted on. */
export function projectNotificationSchedule(
  summary: ReviewDecisionNotificationSummary,
  task: Pick<TaskView, "status" | "currentRequirementVersion">,
  decision: Pick<ReviewDecisionRecord, "status" | "requirementVersion" | "expiresAt" | "expired">,
  nowMs: number,
): ReviewDecisionNotificationSummary {
  if (summary.status !== "pending" && summary.status !== "retry_scheduled") return summary;
  if (
    task.status === "waiting_decision" &&
    task.currentRequirementVersion === decision.requirementVersion &&
    decision.status === "pending" &&
    decision.expired !== true &&
    Date.parse(decision.expiresAt) > nowMs
  ) return summary;
  return {
    ...summary,
    status: "stopped",
    nextAttemptAt: null,
    reasonCode: "notification_invalidation_pending",
    reasonSummary: "该裁决已不再等待处理，通知作废状态待同步。",
  };
}

export interface ReviewDecisionRecord {
  decisionId: string;
  taskId: string;
  issueKey: string;
  sourceRole: AgentRole | null;
  stageType: "design" | "test_plan" | "develop" | "verify" | "review" | null;
  round: number | null;
  nodeId: string | null;
  attemptId: string | null;
  requirementVersion: number;
  candidateId: string | null;
  status: "pending" | "resolved" | "expired" | "cancelled";
  expired?: boolean;
  question: string;
  description: string;
  options: ReviewDecisionOption[];
  recommendedOption: string;
  evidenceRefs: string[];
  createdAt: string;
  expiresAt: string;
  resolvedAt: string | null;
  chosenOption: string | null;
  userNote: string | null;
  finalDecisionSummary: string | null;
  resultingRequirementVersion: number | null;
  statusReason: string | null;
  notification: ReviewDecisionNotificationSummary;
}

export interface ReviewDisagreementRecord {
  decisionRecordId: number;
  taskId: string;
  requirementVersion: number;
  round: number | null;
  nodeId: string | null;
  attemptId: string | null;
  candidateId: string | null;
  candidateDigest: string | null;
  category: string;
  reason: string;
  criterionIds: string[];
  evidenceRefs: string[];
  failureSignature: string | null;
  nextAction: string;
  createdAt: string;
}

export interface ReviewPlanRevisionRecord {
  id: number;
  taskId: string;
  requirementVersion: number;
  revision: number;
  verificationPlanVersion: string;
  previousPlanVersion: string | null;
  planEvidenceId: string;
  testerSessionId: string;
  caseIds: string[];
  addedCaseIds: string[];
  correctedCaseIds: string[];
  changeReason: string;
  requestedByDecisionId: string | null;
  createdAt: string;
}

export interface ReviewFailureObservation {
  id: number;
  taskId: string;
  requirementVersion: number;
  developerRound: number;
  candidateId: string;
  verificationPlanVersion: string;
  verificationNodeId: string;
  verificationAttemptId: string;
  failureCategory: string;
  criteriaIds: string[];
  actualResults: { caseId: string; criterionId: string; actual: string }[];
  signature: string;
  createdAt: string;
}

export interface ReviewEventHighlight {
  seq: number;
  eventId: string;
  eventType: string;
  requirementVersion: number;
  round: number | null;
  nodeId: string | null;
  candidateId: string | null;
  processingResult: string;
  summary: string;
  createdAt: string;
}

export interface ReviewHardCheckResult {
  id: string;
  passed: boolean;
  reason: string;
  evidenceRefs: string[];
}

export interface ReviewMinimalFailureHandoff {
  previousCandidateId: string;
  previousCandidateDigest: string;
  previousRound: number;
  verificationPlanVersion: string;
  failedCriteria: string[];
  minimalRepro: string;
  expected: string;
  actual: string;
  evidenceRefs: string[];
  includesTestSourceCode: false;
}

export interface ReviewVerificationCaseResult {
  caseId: string;
  criterionId: string;
  name: string;
  passed: boolean;
  minimalRepro: string;
  expected: string;
  actual: string;
  message: string | null;
}

export interface ReviewVerificationRun {
  evidenceId: string;
  nodeId: string | null;
  attemptId: string | null;
  verificationPlanVersion: string | null;
  planRevision: number | null;
  isCurrentPlan: boolean;
  isSupersededPlan: boolean;
  integrityValid: boolean;
  validationError: string | null;
  status: string | null;
  passed: boolean | null;
  failureCode: string | null;
  cleanReplayVerified: boolean | null;
  protectedPathsUntouched: boolean | null;
  totalTests: number | null;
  passedTests: number | null;
  failedTests: number | null;
  durationMs: number | null;
  summary: string | null;
  sanitizedError: string | null;
  cases: ReviewVerificationCaseResult[];
  minimalFailureHandoff: ReviewMinimalFailureHandoff | null;
  createdAt: string;
}

export interface ReviewIndependenceReport {
  policy: string;
  effectiveLevel: string;
  passed: boolean;
  autoDowngraded: boolean;
  differentTools: boolean;
  differentSessions: boolean;
  differentModels: boolean | null;
  differentModelFamilies: boolean | null;
  developerModelVerified: boolean;
  reviewerModelVerified: boolean;
  developerCanonicalFamily: string | null;
  reviewerCanonicalFamily: string | null;
  failureCode: string | null;
  reason: string;
}

export interface ReviewReviewerRun {
  evidenceId: string;
  nodeId: string | null;
  attemptId: string | null;
  reviewId: string | null;
  verificationPlanVersion: string | null;
  planRevision: number | null;
  isCurrentPlan: boolean;
  isSupersededPlan: boolean;
  integrityValid: boolean;
  validationError: string | null;
  status: string | null;
  verdict: "approve" | "request_changes" | "blocked" | null;
  reviewerClaimedDeliveryEligible: boolean | null;
  failureCode: string | null;
  summary: string | null;
  reviewerSessionId: string | null;
  developerSessionId: string | null;
  testerSessionId: string | null;
  freshSessionVerified: boolean | null;
  protectedPathsVerifiedUntouched: boolean | null;
  independence: ReviewIndependenceReport | null;
  persistedIndependenceValid: boolean | null;
  criteriaResults: { id: string; status: "pass" | "fail" | "insufficient_evidence"; evidence: string }[];
  risks: string[];
  createdAt: string;
}

export interface ReviewCriterionTesterCase {
  caseId: string;
  title: string;
  expectedBehavior: string;
  verificationPlanVersion: string;
  planRevision: number;
  isCurrentPlan: boolean;
  isAddedInRevision: boolean;
  evidenceId: string;
}

export interface ReviewCriterionProgrammaticCase {
  caseId: string;
  name: string;
  passed: boolean;
  minimalRepro: string;
  expected: string;
  actual: string;
  message: string | null;
  verificationPlanVersion: string;
  planRevision: number | null;
  isCurrentPlan: boolean;
  cleanReplayVerified: boolean;
  protectedPathsUntouched: boolean;
  evidenceId: string;
}

export interface ReviewCriterionReviewerRecord {
  status: "pass" | "fail" | "insufficient_evidence";
  evidence: string;
  verdict: "approve" | "request_changes" | "blocked" | null;
  reviewId: string | null;
  verificationPlanVersion: string | null;
  planRevision: number | null;
  isCurrentPlan: boolean;
  evidenceId: string;
}

export interface ReviewCriterionEvidenceItem {
  id: string;
  description: string;
  verificationMethod: string | null;
  requirementVersion: number;
  candidateId: string | null;
  status: CriterionReviewStatus;
  statusReason: string;
  isHistoricalConclusion: boolean;
  hardCheckBlocked: boolean;
  verificationPlanVersion: string | null;
  testerCases: ReviewCriterionTesterCase[];
  currentProgrammaticResults: ReviewCriterionProgrammaticCase[];
  historicalProgrammaticResults: ReviewCriterionProgrammaticCase[];
  verificationLayers: {
    baselineVerification: { recorded: boolean; summary: string };
    candidateVerification: { executed: boolean; stale: boolean; passed: boolean | null; summary: string };
    cleanCopyReplay: { executed: boolean; stale: boolean; passed: boolean | null; summary: string };
    hardChecks: { executed: boolean; stale: boolean; passed: boolean | null; failedIds: string[]; summary: string };
  };
  reviewerCurrent: ReviewCriterionReviewerRecord | null;
  reviewerHistorical: ReviewCriterionReviewerRecord[];
  reviewerRisks: string[];
  provenance: string[];
}

export interface ReviewCandidateReworkTransition {
  previousCandidateId: string;
  previousRound: number;
  previousCandidateDigest: string;
  verificationPlanVersion: string;
  failedCriteria: string[];
  minimalRepro: string;
  expected: string;
  actual: string;
  handoffEvidenceRefs: string[];
  includesTestSourceCode: false;
  changedFilesComparison: {
    previousFiles: string[];
    currentFiles: string[];
    addedInCurrent: string[];
    removedFromPrevious: string[];
    presentInBoth: string[];
  };
  reverifiedUnderPlanVersion: string | null;
  reverificationPassed: boolean | null;
  rereviewVerdict: "approve" | "request_changes" | "blocked" | null;
  reworkResolved: boolean;
}

export interface ParsedDiffFileSummary {
  path: string;
  oldPath: string | null;
  newPath: string | null;
  status: "added" | "modified" | "deleted" | "renamed" | "binary";
  isBinary: boolean;
  additions: number;
  deletions: number;
  totalLines: number;
}

export interface ParsedDiffLine {
  kind: "context" | "add" | "delete" | "meta";
  oldLineNumber: number | null;
  newLineNumber: number | null;
  content: string;
  lineTruncated: boolean;
}

export interface ParsedDiffHunk {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: ParsedDiffLine[];
}

export interface ParsedDiffFile extends ParsedDiffFileSummary {
  hunks: ParsedDiffHunk[];
  truncated: boolean;
  omittedLines: number;
  omittedHunks: number;
}

export interface ParsedUnifiedDiff {
  totalBytes: number;
  totalLines: number;
  additions: number;
  deletions: number;
  truncated: boolean;
  omittedLines: number;
  omittedHunks: number;
  omittedFiles: number;
  files: ParsedDiffFile[];
  fileSummaries: ParsedDiffFileSummary[];
  selectedFile: string | null;
  selectedFileFound: boolean;
}

export interface ReviewCandidateAuthorizationResult {
  authorized: boolean;
  taskId: string;
  candidateId: string;
  candidateDigest: string;
  requirementVersion: number;
  verificationPlanVersion: string | null;
  failureCode: string | null;
  reason: string;
  profileEvidenceId?: string;
  matchedEvidenceIds: string[];
}

export interface ReviewCandidateDetail {
  candidateId: string;
  round: number;
  requirementVersion: number;
  sourceRunId: string;
  candidateDigest: string;
  diffSha256: string;
  snapshotSha256: string;
  status: string;
  lifecycleRole: CandidateLifecycleRole;
  lifecycleLabel: string;
  isCurrentRequirement: boolean;
  isCurrentFinal: boolean;
  changedFiles: string[];
  createdAt: string;
  sealedAt: string | null;
  developerSummary: {
    evidenceId: string | null;
    integrityValid: boolean;
    diagnostic: string | null;
    developerSessionId: string | null;
    unauthorizedPaths: string[];
    symlinkViolations: string[];
    receivedReworkHandoff: ReviewMinimalFailureHandoff | null;
  };
  diffSummary: {
    evidenceId: string | null;
    integrityValid: boolean;
    diagnostic: string | null;
    baselineRef: string;
    fileCount: number;
    additions: number;
    deletions: number;
    files: ParsedDiffFileSummary[];
  };
  verificationPlanVersions: string[];
  currentPlanVersion: string | null;
  verifications: ReviewVerificationRun[];
  hardChecks: ReviewHardCheckResult[];
  historicalHardChecks: ReviewHardCheckResult[];
  historicalHardChecksPlanVersion: string | null;
  reviews: ReviewReviewerRun[];
  threeWayGate: {
    programmaticVerification: {
      status: "passed" | "failed" | "not_run" | "stale" | "invalid_evidence";
      label: string;
      planVersion: string | null;
      summary: string;
    };
    hardChecks: {
      status: "passed" | "failed" | "not_run" | "stale" | "invalid_evidence";
      label: string;
      failedIds: string[];
      summary: string;
    };
    reviewerJudgment: {
      status: "approved" | "request_changes" | "blocked" | "insufficient_evidence" | "not_run" | "stale" | "invalid_evidence";
      label: string;
      verdict: "approve" | "request_changes" | "blocked" | null;
      summary: string;
    };
    orchestratorAuthorization: ReviewCandidateAuthorizationResult;
  };
  reworkTransition: ReviewCandidateReworkTransition | null;
  criteriaEvidence: ReviewCriterionEvidenceItem[];
}

export interface ReviewEvidenceDiagnosticItem {
  evidenceId: string;
  evidenceType: string;
  requirementVersion: number;
  candidateId: string | null;
  verificationPlanVersion: string | null;
  filePath: string;
  valid: boolean;
  scope: EvidenceImpactScope;
  issueKind: EvidenceDiagnosticIssueKind;
  affectedScopeLabel: string;
  reason: string;
}

export interface ReviewCommitSuggestion {
  message: string;
  source: "sealed_review_report" | "deterministic_local_fallback";
  sourceLabel: string;
  note: string;
  eligibleForUse: boolean;
}

export interface ReviewHistoricalVerificationFallback {
  planVersion: string | null;
  passed: boolean | null;
  totalCases: number;
  passedCases: number;
  failedCases: number;
  cleanReplayVerified: boolean | null;
  hardChecksPassed: number;
  hardChecksTotal: number;
  statusLabel: string;
}

export interface ReviewHistoricalReviewFallback {
  planVersion: string | null;
  verdict: "approve" | "request_changes" | "blocked" | null;
  summary: string | null;
  statusLabel: string;
}

export interface ReviewDeliverySummary {
  currentCandidateId: string | null;
  currentCandidateRound: number | null;
  currentCandidateDigest: string | null;
  baselineRef: string;
  changedFiles: string[];
  additions: number;
  deletions: number;
  verificationSummary: {
    status: DeliveryVerificationStatus;
    executed: boolean;
    passed: boolean | null;
    planVersion: string | null;
    totalCases: number;
    passedCases: number;
    failedCases: number;
    cleanReplayVerified: boolean | null;
    hardChecksStatus: "passed" | "failed" | "not_run" | "stale" | "invalid_evidence";
    hardChecksPassed: number;
    hardChecksTotal: number;
    diagnostic: string | null;
    historicalFallback: ReviewHistoricalVerificationFallback | null;
  };
  reviewSummary: {
    status: DeliveryReviewStatus;
    executed: boolean;
    verdict: "approve" | "request_changes" | "blocked" | null;
    planVersion: string | null;
    reviewerSessionId: string | null;
    freshSessionVerified: boolean | null;
    independencePolicy: string;
    independenceEffectiveLevel: string | null;
    independencePassed: boolean | null;
    diagnostic: string | null;
    historicalFallback: ReviewHistoricalReviewFallback | null;
  };
  remainingRisks: string[];
  unmetConditions: string[];
  authorizationBasis: string;
  targetBranch: string | null;
  reworkReason: string | null;
  unverifiedItems: string[];
  fixtureDeliveryEligible: boolean;
  realDeliveryAuthorized: boolean;
  commitSuggestion: ReviewCommitSuggestion;
}

export interface TaskReviewBundle {
  schemaVersion: "v03b2.task-review.1";
  task: TaskView;
  header: {
    stopReason: string | null;
    orchestratorDecision: string | null;
    activeBlockers: string[];
    currentRequirementVersion: number;
    finalCandidateId: string | null;
    defaultCandidateId: string | null;
    v02cScenario: string | null;
    executionProvenance: {
      simulated: boolean;
      workbenchMode: TaskExecutionMode;
      v02cSourceMode: string;
      verifierIsAgent: false;
      roleActorLabel: string;
      verifierLabel: string;
      reviewerLabel: string;
    };
  };
  requirementVersions: {
    version: number;
    status: string;
    rawRequirement: string;
    frozenRequirementSummary: string | null;
    requirementDigest: string | null;
    sourceDesignId: string | null;
    parentVersion: number | null;
    createdAt: string;
    frozenAt: string | null;
    acceptanceCriteria: { id: string; description: string; verificationMethod?: string }[];
  }[];
  timeline: {
    nodes: ReviewTimelineNode[];
    decisions: ReviewDecisionRecord[];
    disagreements: ReviewDisagreementRecord[];
    planRevisions: ReviewPlanRevisionRecord[];
    failureObservations: ReviewFailureObservation[];
    events: ReviewEventHighlight[];
    deduplicatedEventCount: number;
    rejectedEventCount: number;
  };
  candidates: ReviewCandidateDetail[];
  fallbackCriteriaEvidence: ReviewCriterionEvidenceItem[];
  evidenceIntegrity: {
    total: number;
    valid: number;
    invalid: number;
    criticalInvalidCount: number;
    missingCount: number;
    corruptedCount: number;
    historicalInvalidCount: number;
    diagnostics: ReviewEvidenceDiagnosticItem[];
    summary: string;
  };
  deliverySummary: ReviewDeliverySummary;
}

export interface CandidateDiffResponse {
  taskId: string;
  candidateId: string;
  round: number;
  requirementVersion: number;
  candidateDigest: string;
  diffSha256: string;
  baselineRef: string;
  diffBasisNote: string;
  integrityValid: boolean;
  diagnostic: string | null;
  diff: ParsedUnifiedDiff | null;
}

export interface ControlledEvidenceResponse {
  taskId: string;
  evidenceId: string;
  evidenceType: string;
  requirementVersion: number;
  candidateId: string | null;
  candidateDigest: string | null;
  verificationPlanVersion: string | null;
  nodeId: string | null;
  attemptId: string | null;
  filePath: string;
  contentSha256: string;
  createdAt: string;
  integrity: {
    valid: boolean;
    code: string | null;
    exists: boolean;
    symlinkRejected: boolean;
    digestMatches: boolean;
    reason: string;
  };
  contentFormat: "json" | "text" | "unavailable";
  truncated: boolean;
  content: unknown;
}

export interface EvidenceInspectRequest {
  evidenceId: string;
  candidateId?: string | null;
  requirementVersion?: number | null;
  verificationPlanVersion?: string | null;
}
