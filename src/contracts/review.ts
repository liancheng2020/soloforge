import {
  type AgentRole, type BillingMode, INDEPENDENCE_POLICIES, type IndependencePolicy,
} from "../../shared/contracts/configuration.js";
import {
  type CliRetryDiagnosticsSummary, type AdapterName, type ExecutionMode,
  type ModelVerificationSummary, type UsageSummary, type CostSummary, type RunStatus,
  type FailureCode, type ProcessExecutionSummary, type IsolationReportSummary, isRecord,
  isNullableNonEmptyString, isNonEmptyString, isStringArray, isCliRetryDiagnosticsSummary,
  isAgentRole, isSafeRunId, isRunSource, isExecutionMode, isBillingMode, isModelVerificationSummary,
  isUsageSummary, isCostSummary, isNonNegativeFiniteNumber, isSafeEvidenceFilePath,
  isNullableSafeEvidenceFilePath, isSafeRelativePosixPath, isRunStatus, isFailureCode,
  isValidIsoTimestamp, isProcessExecutionSummary, isIsolationReportSummary, BLOCKED_FAILURE_CODES,
  FAILED_FAILURE_CODES,
} from "./execution.js";

export const REVIEW_SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
export type ReviewSeverity = (typeof REVIEW_SEVERITIES)[number];

export const REVIEW_VERDICTS = ["approve", "request_changes", "blocked"] as const;
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];

export const INDEPENDENCE_EFFECTIVE_LEVELS = [
  "strict_cross_model_verified",
  "independent_session_only",
  "unverified",
  "same_model_conflict",
  "same_family_conflict",
] as const;
export type IndependenceEffectiveLevel = (typeof INDEPENDENCE_EFFECTIVE_LEVELS)[number];

export const REVIEW_CRITERION_STATUSES = ["pass", "fail", "unverified"] as const;
export type ReviewCriterionStatus = (typeof REVIEW_CRITERION_STATUSES)[number];

export const NUMBERED_CRITERION_ID_PATTERN = /^[A-Z]{2,10}-[1-9]\d*$/;

export function isValidAcceptanceCriterionId(value: string): boolean {
  return NUMBERED_CRITERION_ID_PATTERN.test(value.trim());
}

export interface NumberedAcceptanceCriterion {
  readonly id: string;
  readonly description: string;
  readonly verificationMethod?: string;
}

export interface ReviewCriterionResult {
  readonly criterionId: string;
  readonly status: ReviewCriterionStatus;
  readonly evidence: string;
}

export interface StructuredReviewFinding {
  readonly severity: ReviewSeverity;
  readonly filePath: string | null;
  readonly line: number | null;
  readonly description: string;
  readonly reproductionBasis: string;
  readonly recommendation: string;
}

export interface StructuredReviewOutput {
  readonly verdict: ReviewVerdict;
  readonly summary: string;
  readonly findings: readonly StructuredReviewFinding[];
  readonly unverifiedItems: readonly string[];
  readonly checkedCriteria: readonly string[];
  readonly criteriaResults: readonly ReviewCriterionResult[];
}

export interface RoleParticipantSummary {
  readonly retrySummary?: CliRetryDiagnosticsSummary | null;
  readonly role: AgentRole;
  readonly runId: string;
  readonly adapterName: AdapterName;
  readonly cliVersion: string | null;
  readonly executionMode: ExecutionMode;
  readonly isAi: boolean;
  readonly connectionName: string | null;
  readonly connectionProvider: string | null;
  readonly authType?: string | null;
  readonly billingMode?: BillingMode;
  readonly model: ModelVerificationSummary;
  readonly canonicalModelFamily: string | null;
  readonly usage: UsageSummary;
  readonly cost: CostSummary;
  readonly durationMs: number;
}

export interface CrossModelIndependenceReport {
  readonly policy: IndependencePolicy;
  readonly passed: boolean;
  readonly effectiveLevel: IndependenceEffectiveLevel;
  readonly failureCode:
    | "same_model_not_independent"
    | "same_model_family_not_independent"
    | "cross_model_unverified"
    | null;
  readonly differentTools: boolean;
  readonly differentSessions: boolean;
  readonly differentModels: boolean | null;
  readonly differentModelFamilies: boolean | null;
  readonly developerModelVerified: boolean;
  readonly reviewerModelVerified: boolean;
  readonly developerCanonicalFamily: string | null;
  readonly reviewerCanonicalFamily: string | null;
  readonly autoDowngraded: false;
  readonly reason: string;
}

export interface ReviewerReadOnlyCheckSummary {
  readonly enforced: boolean;
  readonly readOnlyIntact: boolean;
  readonly changedFiles: readonly string[];
  readonly addedFiles: readonly string[];
  readonly modifiedFiles: readonly string[];
  readonly deletedFiles: readonly string[];
  readonly symlinkViolations: readonly string[];
}

export interface CrossReviewEvidencePaths {
  readonly reviewDir: string;
  readonly reportPath: string;
  readonly reviewerStdoutPath: string | null;
  readonly reviewerStderrPath: string | null;
  readonly reviewerPromptPath: string | null;
  readonly developerReportPath: string | null;
  readonly candidateDiffPath: string | null;
}

export const CANDIDATE_DIGEST_VERSIONS = ["v1-legacy", "v2-canonical-json"] as const;
export type CandidateDigestVersion = (typeof CANDIDATE_DIGEST_VERSIONS)[number];

export function isCandidateDigestVersion(value: unknown): value is CandidateDigestVersion {
  return (
    typeof value === "string" &&
    (CANDIDATE_DIGEST_VERSIONS as readonly string[]).includes(value)
  );
}

export interface CrossReviewReport {
  readonly schemaVersion: "v01-c.1";
  readonly reviewId: string;
  readonly developerRunId: string;
  readonly developerStatus?: RunStatus;
  readonly developerFailureCode?: FailureCode | null;
  readonly deliveryEligible?: boolean;
  readonly frozenDesignId?: string | null;
  readonly frozenRequirementSummary?: string;
  readonly frozenAcceptanceCriteria?: readonly NumberedAcceptanceCriterion[];
  readonly candidateDigestVersion?: CandidateDigestVersion;
  readonly candidateDigest: string;
  readonly status: RunStatus;
  readonly failureCode: FailureCode | null;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  readonly isolationNotice: string;
  readonly workspaceMode: "disposable_temp_fixture";
  readonly programmaticVerificationPassed: boolean;
  readonly orchestratorDecision: string;
  readonly developer: RoleParticipantSummary;
  readonly reviewer: RoleParticipantSummary;
  readonly reviewerExecution: ProcessExecutionSummary | null;
  readonly reviewerIsolation: IsolationReportSummary;
  readonly readOnlyCheck: ReviewerReadOnlyCheckSummary | null;
  readonly independence: CrossModelIndependenceReport;
  readonly review: StructuredReviewOutput | null;
  readonly permissionDenials: readonly string[];
  readonly warnings?: readonly string[];
  readonly sanitizedError: string | null;
  readonly evidence: CrossReviewEvidencePaths;
}

export function isReviewSeverity(value: unknown): value is ReviewSeverity {
  return typeof value === "string" && (REVIEW_SEVERITIES as readonly string[]).includes(value);
}

export function isReviewVerdict(value: unknown): value is ReviewVerdict {
  return typeof value === "string" && (REVIEW_VERDICTS as readonly string[]).includes(value);
}

export function isIndependencePolicy(value: unknown): value is IndependencePolicy {
  return typeof value === "string" && (INDEPENDENCE_POLICIES as readonly string[]).includes(value);
}

export function isIndependenceEffectiveLevel(value: unknown): value is IndependenceEffectiveLevel {
  return (
    typeof value === "string" &&
    (INDEPENDENCE_EFFECTIVE_LEVELS as readonly string[]).includes(value)
  );
}

export function isStructuredReviewFinding(value: unknown): value is StructuredReviewFinding {
  if (!isRecord(value)) {
    return false;
  }
  const severity = value["severity"];
  const filePath = value["filePath"];
  const line = value["line"];
  const description = value["description"];
  const reproductionBasis = value["reproductionBasis"];
  const recommendation = value["recommendation"];
  return (
    isReviewSeverity(severity) &&
    isNullableNonEmptyString(filePath) &&
    (line === null || (typeof line === "number" && Number.isInteger(line) && line >= 1)) &&
    isNonEmptyString(description) &&
    isNonEmptyString(reproductionBasis) &&
    isNonEmptyString(recommendation)
  );
}

export function isReviewCriterionStatus(value: unknown): value is ReviewCriterionStatus {
  return (
    typeof value === "string" &&
    (REVIEW_CRITERION_STATUSES as readonly string[]).includes(value)
  );
}

export function isNumberedAcceptanceCriterion(value: unknown): value is NumberedAcceptanceCriterion {
  if (!isRecord(value)) {
    return false;
  }
  const id = value["id"];
  const description = value["description"];
  const verificationMethod = value["verificationMethod"];
  if (!isNonEmptyString(id) || !isValidAcceptanceCriterionId(id) || !isNonEmptyString(description)) {
    return false;
  }
  if (verificationMethod !== undefined && !isNonEmptyString(verificationMethod)) {
    return false;
  }
  return true;
}

export function isReviewCriterionResult(value: unknown): value is ReviewCriterionResult {
  if (!isRecord(value)) {
    return false;
  }
  return (
    isNonEmptyString(value["criterionId"]) &&
    isValidAcceptanceCriterionId(value["criterionId"]) &&
    isReviewCriterionStatus(value["status"]) &&
    isNonEmptyString(value["evidence"])
  );
}

export function isStructuredReviewOutput(value: unknown): value is StructuredReviewOutput {
  if (!isRecord(value)) {
    return false;
  }
  const verdict = value["verdict"];
  const summary = value["summary"];
  const findings = value["findings"];
  const unverifiedItems = value["unverifiedItems"];
  const checkedCriteria = value["checkedCriteria"];
  const criteriaResults = value["criteriaResults"];
  if (
    !isReviewVerdict(verdict) ||
    !isNonEmptyString(summary) ||
    !Array.isArray(findings) ||
    !findings.every(isStructuredReviewFinding) ||
    !isStringArray(unverifiedItems) ||
    !unverifiedItems.every(isNonEmptyString) ||
    !isStringArray(checkedCriteria) ||
    !checkedCriteria.every(isNonEmptyString) ||
    checkedCriteria.length === 0 ||
    !Array.isArray(criteriaResults) ||
    criteriaResults.length === 0 ||
    !criteriaResults.every(isReviewCriterionResult)
  ) {
    return false;
  }
  const seenCriteriaIds = new Set<string>();
  for (const item of criteriaResults) {
    const normalized = item.criterionId.trim().toUpperCase();
    if (seenCriteriaIds.has(normalized)) {
      return false;
    }
    seenCriteriaIds.add(normalized);
  }
  return true;
}

export function isRoleParticipantSummary(value: unknown): value is RoleParticipantSummary {
  if (!isRecord(value) || (value["retrySummary"] != null && !isCliRetryDiagnosticsSummary(value["retrySummary"]))) {
    return false;
  }
  const role = value["role"];
  const runId = value["runId"];
  const adapterName = value["adapterName"];
  const cliVersion = value["cliVersion"];
  const executionMode = value["executionMode"];
  const isAi = value["isAi"];
  const connectionName = value["connectionName"];
  const connectionProvider = value["connectionProvider"];
  const authType = value["authType"];
  const billingMode = value["billingMode"];
  const model = value["model"];
  const canonicalModelFamily = value["canonicalModelFamily"];
  const usage = value["usage"];
  const cost = value["cost"];
  const durationMs = value["durationMs"];
  if (
    !isAgentRole(role) ||
    !isSafeRunId(runId) ||
    !isRunSource(adapterName) ||
    !isNullableNonEmptyString(cliVersion) ||
    !isExecutionMode(executionMode) ||
    typeof isAi !== "boolean" ||
    !isNullableNonEmptyString(connectionName) ||
    !isNullableNonEmptyString(connectionProvider) ||
    (authType !== undefined && !isNullableNonEmptyString(authType)) ||
    (billingMode !== undefined && !isBillingMode(billingMode)) ||
    !isModelVerificationSummary(model) ||
    !isNullableNonEmptyString(canonicalModelFamily) ||
    !isUsageSummary(usage) ||
    !isCostSummary(cost) ||
    !isNonNegativeFiniteNumber(durationMs)
  ) {
    return false;
  }
  if (billingMode !== undefined && cost.billingMode !== undefined && billingMode !== cost.billingMode) {
    return false;
  }
  // Enforce strict executionMode / source / isAi / model / usage / cost consistency.
  if (executionMode === "mock") {
    if (
      adapterName !== "mock" ||
      isAi !== false ||
      model.verificationStatus !== "not_applicable" ||
      model.verifiedUpstreamModel !== null ||
      usage.source !== "not_applicable" ||
      cost.source !== "not_applicable" ||
      (cost.costBasis !== undefined && cost.costBasis !== "not_applicable")
    ) {
      return false;
    }
  } else if (executionMode === "fake_cli") {
    if (
      (adapterName !== "claude_code_cli" && adapterName !== "codex_cli") ||
      isAi !== false ||
      model.verificationStatus === "verified" ||
      model.verificationStatus === "not_applicable" ||
      model.verificationStatus === "legacy_unverified" ||
      model.verifiedUpstreamModel !== null ||
      usage.source === "cli_reported" ||
      usage.source === "subscription_quota" ||
      usage.source === "not_applicable" ||
      usage.source === "legacy_unverified" ||
      cost.source === "cli_reported" ||
      cost.source === "subscription_quota" ||
      cost.source === "not_applicable" ||
      cost.source === "legacy_unverified" ||
      (cost.costBasis !== undefined &&
        cost.costBasis !== "simulated" &&
        cost.costBasis !== "unknown" &&
        !(cost.costBasis === "subscription_included" && cost.billingMode === "subscription_quota"))
    ) {
      return false;
    }
  } else if (executionMode === "real_cli") {
    if (
      (adapterName !== "claude_code_cli" && adapterName !== "codex_cli") ||
      isAi !== true ||
      model.verificationStatus === "simulated_unverified" ||
      model.verificationStatus === "not_applicable" ||
      model.verificationStatus === "legacy_unverified" ||
      usage.source === "simulated_fake_cli" ||
      usage.source === "subscription_quota" ||
      usage.source === "not_applicable" ||
      usage.source === "legacy_unverified" ||
      cost.source === "simulated_fake_cli" ||
      cost.source === "not_applicable" ||
      cost.source === "legacy_unverified" ||
      cost.costBasis === "simulated" ||
      cost.costBasis === "not_applicable" ||
      cost.costBasis === "legacy_unverified"
    ) {
      return false;
    }
  } else {
    // executionMode === "legacy_unverified"
    if (
      isAi !== false ||
      model.verificationStatus !== "legacy_unverified" ||
      model.verifiedUpstreamModel !== null ||
      usage.source !== "legacy_unverified" ||
      cost.source !== "legacy_unverified"
    ) {
      return false;
    }
  }
  return true;
}

export function isCrossModelIndependenceReport(value: unknown): value is CrossModelIndependenceReport {
  if (!isRecord(value)) {
    return false;
  }
  const fc = value["failureCode"];
  const validFailureCode =
    fc === null ||
    fc === "same_model_not_independent" ||
    fc === "same_model_family_not_independent" ||
    fc === "cross_model_unverified";
  return (
    isIndependencePolicy(value["policy"]) &&
    typeof value["passed"] === "boolean" &&
    isIndependenceEffectiveLevel(value["effectiveLevel"]) &&
    validFailureCode &&
    typeof value["differentTools"] === "boolean" &&
    typeof value["differentSessions"] === "boolean" &&
    (value["differentModels"] === null || typeof value["differentModels"] === "boolean") &&
    (value["differentModelFamilies"] === null ||
      typeof value["differentModelFamilies"] === "boolean") &&
    typeof value["developerModelVerified"] === "boolean" &&
    typeof value["reviewerModelVerified"] === "boolean" &&
    isNullableNonEmptyString(value["developerCanonicalFamily"]) &&
    isNullableNonEmptyString(value["reviewerCanonicalFamily"]) &&
    value["autoDowngraded"] === false &&
    isNonEmptyString(value["reason"])
  );
}

export function isReviewerReadOnlyCheckSummary(value: unknown): value is ReviewerReadOnlyCheckSummary {
  if (!isRecord(value)) {
    return false;
  }
  const readOnlyIntact = value["readOnlyIntact"];
  const changedFiles = value["changedFiles"];
  const addedFiles = value["addedFiles"];
  const modifiedFiles = value["modifiedFiles"];
  const deletedFiles = value["deletedFiles"];
  const symlinkViolations = value["symlinkViolations"];
  if (
    typeof value["enforced"] !== "boolean" ||
    typeof readOnlyIntact !== "boolean" ||
    !isStringArray(changedFiles) ||
    !isStringArray(addedFiles) ||
    !isStringArray(modifiedFiles) ||
    !isStringArray(deletedFiles) ||
    !isStringArray(symlinkViolations)
  ) {
    return false;
  }
  if (readOnlyIntact && (changedFiles.length > 0 || symlinkViolations.length > 0)) {
    return false;
  }
  return true;
}

function isCrossReviewEvidencePaths(
  value: unknown,
  reviewId: string,
): value is CrossReviewEvidencePaths {
  if (!isRecord(value)) {
    return false;
  }
  const reportPath = value["reportPath"];
  const reviewerStdoutPath = value["reviewerStdoutPath"];
  const reviewerStderrPath = value["reviewerStderrPath"];
  const reviewerPromptPath = value["reviewerPromptPath"];
  const developerReportPath = value["developerReportPath"];
  const candidateDiffPath = value["candidateDiffPath"];
  if (
    value["reviewDir"] !== reviewId ||
    typeof reportPath !== "string" ||
    !isSafeEvidenceFilePath(reviewId, reportPath) ||
    !isNullableSafeEvidenceFilePath(reviewId, reviewerStdoutPath) ||
    !isNullableSafeEvidenceFilePath(reviewId, reviewerStderrPath) ||
    !isNullableSafeEvidenceFilePath(reviewId, reviewerPromptPath) ||
    (developerReportPath !== null &&
      (typeof developerReportPath !== "string" || !isSafeRelativePosixPath(developerReportPath))) ||
    (candidateDiffPath !== null &&
      (typeof candidateDiffPath !== "string" || !isSafeRelativePosixPath(candidateDiffPath)))
  ) {
    return false;
  }
  return true;
}

export function isCrossReviewReport(value: unknown): value is CrossReviewReport {
  if (!isRecord(value)) {
    return false;
  }
  const schemaVersion = value["schemaVersion"];
  const reviewId = value["reviewId"];
  const developerRunId = value["developerRunId"];
  const candidateDigest = value["candidateDigest"];
  const status = value["status"];
  const failureCode = value["failureCode"];
  const startedAt = value["startedAt"];
  const finishedAt = value["finishedAt"];
  const durationMs = value["durationMs"];
  const isolationNotice = value["isolationNotice"];
  const workspaceMode = value["workspaceMode"];
  const programmaticVerificationPassed = value["programmaticVerificationPassed"];
  const orchestratorDecision = value["orchestratorDecision"];
  const developer = value["developer"];
  const reviewer = value["reviewer"];
  const reviewerExecution = value["reviewerExecution"];
  const reviewerIsolation = value["reviewerIsolation"];
  const readOnlyCheck = value["readOnlyCheck"];
  const independence = value["independence"];
  const review = value["review"];
  const permissionDenials = value["permissionDenials"];
  const sanitizedError = value["sanitizedError"];
  const evidence = value["evidence"];

  if (
    schemaVersion !== "v01-c.1" ||
    !isSafeRunId(reviewId) ||
    !isSafeRunId(developerRunId) ||
    typeof candidateDigest !== "string" ||
    !/^[a-f0-9]{64}$/.test(candidateDigest) ||
    !isRunStatus(status) ||
    (failureCode !== null && !isFailureCode(failureCode)) ||
    !isValidIsoTimestamp(startedAt) ||
    !isValidIsoTimestamp(finishedAt) ||
    Date.parse(finishedAt) < Date.parse(startedAt) ||
    !isNonNegativeFiniteNumber(durationMs) ||
    !isNonEmptyString(isolationNotice) ||
    workspaceMode !== "disposable_temp_fixture" ||
    typeof programmaticVerificationPassed !== "boolean" ||
    !isNonEmptyString(orchestratorDecision) ||
    !isRoleParticipantSummary(developer) ||
    !isRoleParticipantSummary(reviewer) ||
    (reviewerExecution !== null && !isProcessExecutionSummary(reviewerExecution)) ||
    !isIsolationReportSummary(reviewerIsolation) ||
    (readOnlyCheck !== null && !isReviewerReadOnlyCheckSummary(readOnlyCheck)) ||
    !isCrossModelIndependenceReport(independence) ||
    (review !== null && !isStructuredReviewOutput(review)) ||
    !isStringArray(permissionDenials) ||
    (sanitizedError !== null && typeof sanitizedError !== "string") ||
    !isCrossReviewEvidencePaths(evidence, reviewId)
  ) {
    return false;
  }

  const developerStatus = value["developerStatus"];
  if (developerStatus !== undefined && !isRunStatus(developerStatus)) {
    return false;
  }

  const developerFailureCode = value["developerFailureCode"];
  if (
    developerFailureCode !== undefined &&
    developerFailureCode !== null &&
    !isFailureCode(developerFailureCode)
  ) {
    return false;
  }
  if (developerStatus === "passed" && developerFailureCode !== undefined && developerFailureCode !== null) {
    return false;
  }
  if (developerStatus !== undefined && developerStatus !== "passed" && developerFailureCode === null) {
    return false;
  }

  const deliveryEligible = value["deliveryEligible"];
  if (deliveryEligible !== undefined && typeof deliveryEligible !== "boolean") {
    return false;
  }

  const warnings = value["warnings"];
  if (warnings !== undefined && !isStringArray(warnings)) {
    return false;
  }

  const candidateDigestVersion = value["candidateDigestVersion"];
  if (candidateDigestVersion !== undefined && !isCandidateDigestVersion(candidateDigestVersion)) {
    return false;
  }

  const frozenDesignId = value["frozenDesignId"];
  if (
    frozenDesignId !== undefined &&
    frozenDesignId !== null &&
    !isSafeRunId(frozenDesignId)
  ) {
    return false;
  }

  const frozenRequirementSummary = value["frozenRequirementSummary"];
  if (frozenRequirementSummary !== undefined && !isNonEmptyString(frozenRequirementSummary)) {
    return false;
  }

  const frozenAcceptanceCriteria = value["frozenAcceptanceCriteria"];
  let expectedCriteriaExact: Map<string, string> | null = null;
  if (frozenAcceptanceCriteria !== undefined) {
    if (
      !Array.isArray(frozenAcceptanceCriteria) ||
      frozenAcceptanceCriteria.length === 0 ||
      !frozenAcceptanceCriteria.every(isNumberedAcceptanceCriterion)
    ) {
      return false;
    }
    const exactMap = new Map<string, string>();
    for (const item of frozenAcceptanceCriteria) {
      const trimmedId = item.id.trim();
      const normalized = trimmedId.toUpperCase();
      if (exactMap.has(normalized)) {
        return false;
      }
      exactMap.set(normalized, trimmedId);
    }
    expectedCriteriaExact = exactMap;
  }

  // Prevent partial stripping of frozen requirement / acceptance criteria on passed reports.
  if (
    status === "passed" &&
    (frozenRequirementSummary !== undefined) !== (expectedCriteriaExact !== null)
  ) {
    return false;
  }

  const isCurrentVersionReport =
    candidateDigestVersion === "v2-canonical-json" || deliveryEligible === true;

  // Participant role & runId consistency.
  if (
    developer.role !== "developer" ||
    reviewer.role !== "reviewer" ||
    developer.runId !== developerRunId ||
    reviewer.runId !== reviewId
  ) {
    return false;
  }

  // Independence report consistency against developer & reviewer participants.
  const devRealVerified =
    developer.executionMode === "real_cli" &&
    developer.isAi === true &&
    developer.model.verificationStatus === "verified" &&
    developer.model.verifiedUpstreamModel !== null;
  const revRealVerified =
    reviewer.executionMode === "real_cli" &&
    reviewer.isAi === true &&
    reviewer.model.verificationStatus === "verified" &&
    reviewer.model.verifiedUpstreamModel !== null;
  if (
    independence.differentTools !== (developer.adapterName !== reviewer.adapterName) ||
    independence.differentSessions !== (developer.runId !== reviewer.runId) ||
    (independence.developerModelVerified && !devRealVerified) ||
    (independence.reviewerModelVerified && !revRealVerified)
  ) {
    return false;
  }
  if (
    developer.canonicalModelFamily !== null &&
    independence.developerCanonicalFamily !== developer.canonicalModelFamily
  ) {
    return false;
  }
  if (
    reviewer.canonicalModelFamily !== null &&
    independence.reviewerCanonicalFamily !== reviewer.canonicalModelFamily
  ) {
    return false;
  }
  if (
    independence.developerCanonicalFamily !== null &&
    independence.reviewerCanonicalFamily !== null
  ) {
    const familiesDistinct =
      independence.developerCanonicalFamily.trim().toLowerCase() !==
      independence.reviewerCanonicalFamily.trim().toLowerCase();
    if (independence.differentModelFamilies !== familiesDistinct) {
      return false;
    }
  }
  if (
    developer.model.verifiedUpstreamModel !== null &&
    reviewer.model.verifiedUpstreamModel !== null &&
    developer.model.verifiedUpstreamModel.trim().toLowerCase() ===
      reviewer.model.verifiedUpstreamModel.trim().toLowerCase() &&
    independence.differentModels !== false
  ) {
    return false;
  }
  if (independence.passed) {
    if (
      independence.failureCode !== null ||
      !independence.differentSessions ||
      developer.model.verificationStatus === "alias_mismatch" ||
      reviewer.model.verificationStatus === "alias_mismatch"
    ) {
      return false;
    }
    if (
      independence.policy === "strict_cross_model" ||
      independence.effectiveLevel === "strict_cross_model_verified"
    ) {
      if (
        independence.effectiveLevel !== "strict_cross_model_verified" ||
        !independence.developerModelVerified ||
        !independence.reviewerModelVerified ||
        independence.differentModels !== true ||
        independence.differentModelFamilies !== true ||
        independence.developerCanonicalFamily === null ||
        independence.reviewerCanonicalFamily === null ||
        independence.developerCanonicalFamily.trim().toLowerCase() ===
          independence.reviewerCanonicalFamily.trim().toLowerCase()
      ) {
        return false;
      }
    } else if (independence.effectiveLevel !== "independent_session_only") {
      return false;
    }
  } else {
    if (
      independence.failureCode === null ||
      independence.effectiveLevel === "strict_cross_model_verified" ||
      independence.effectiveLevel === "independent_session_only"
    ) {
      return false;
    }
  }

  if (status === "passed") {
    if (
      failureCode !== null ||
      sanitizedError !== null ||
      !programmaticVerificationPassed ||
      (developerStatus !== undefined && developerStatus !== "passed") ||
      (developerFailureCode !== undefined && developerFailureCode !== null) ||
      (deliveryEligible !== undefined && deliveryEligible !== true) ||
      reviewerExecution === null ||
      reviewerExecution.exitCode !== 0 ||
      !reviewerExecution.exitConfirmed ||
      reviewerExecution.timedOut ||
      reviewerExecution.cancelled ||
      reviewerIsolation.effectiveMode === "blocked" ||
      readOnlyCheck === null ||
      !readOnlyCheck.readOnlyIntact ||
      !independence.passed ||
      developer.model.verificationStatus === "alias_mismatch" ||
      reviewer.model.verificationStatus === "alias_mismatch" ||
      review === null ||
      review.verdict !== "approve" ||
      review.findings.some(
        (finding) => finding.severity === "critical" || finding.severity === "high",
      ) ||
      review.criteriaResults.length === 0 ||
      !review.criteriaResults.every((item) => item.status === "pass") ||
      permissionDenials.length > 0
    ) {
      return false;
    }
    if (isCurrentVersionReport) {
      if (
        candidateDigestVersion !== "v2-canonical-json" ||
        developerStatus !== "passed" ||
        developerFailureCode !== null ||
        deliveryEligible !== true ||
        frozenRequirementSummary === undefined ||
        expectedCriteriaExact === null
      ) {
        return false;
      }
    }
    if (expectedCriteriaExact !== null) {
      if (review.criteriaResults.length !== expectedCriteriaExact.size) {
        return false;
      }
      for (const item of review.criteriaResults) {
        const trimmedId = item.criterionId.trim();
        if (expectedCriteriaExact.get(trimmedId.toUpperCase()) !== trimmedId) {
          return false;
        }
      }
    }
  } else {
    if (deliveryEligible === true) {
      return false;
    }
    if (status === "timed_out") {
      return failureCode === "timed_out" && isNonEmptyString(sanitizedError);
    } else if (status === "cancelled") {
      return failureCode === "cancelled" && isNonEmptyString(sanitizedError);
    } else if (status === "blocked") {
      return (
        failureCode !== null &&
        BLOCKED_FAILURE_CODES.has(failureCode) &&
        isNonEmptyString(sanitizedError)
      );
    } else if (status === "failed") {
      return (
        failureCode !== null &&
        FAILED_FAILURE_CODES.has(failureCode) &&
        isNonEmptyString(sanitizedError)
      );
    }
  }

  return true;
}
