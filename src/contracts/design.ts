import {
  type RunStatus, type FailureCode, type ProcessExecutionSummary, type IsolationReportSummary,
  isRecord, isNonEmptyString, isStringArray, isSafeEvidenceFilePath, isNullableSafeEvidenceFilePath,
  isSafeRunId, isRunStatus, isFailureCode, isValidIsoTimestamp, isNonNegativeFiniteNumber,
  isProcessExecutionSummary, isIsolationReportSummary, BLOCKED_FAILURE_CODES, FAILED_FAILURE_CODES,
} from "./execution.js";
import {
  type NumberedAcceptanceCriterion, type RoleParticipantSummary, type ReviewerReadOnlyCheckSummary,
  isNumberedAcceptanceCriterion, isRoleParticipantSummary, isReviewerReadOnlyCheckSummary,
} from "./review.js";

export const DESIGN_OUTPUT_STATUSES = ["ready", "needs_clarification"] as const;
export type DesignOutputStatus = (typeof DESIGN_OUTPUT_STATUSES)[number];

export const DESIGN_READINESS_STATES = ["ready", "needs_clarification", "not_ready"] as const;
export type DesignReadinessState = (typeof DESIGN_READINESS_STATES)[number];

export interface StructuredDesignOutput {
  readonly status: DesignOutputStatus;
  readonly requirementSummary: string;
  readonly technicalPlan: string;
  readonly modificationScope: readonly string[];
  readonly nonGoals: readonly string[];
  readonly risks: readonly string[];
  readonly openQuestions: readonly string[];
  readonly acceptanceCriteria: readonly NumberedAcceptanceCriterion[];
}

export interface DesignEvidencePaths {
  readonly designDir: string;
  readonly reportPath: string;
  readonly designerStdoutPath: string | null;
  readonly designerStderrPath: string | null;
  readonly designerPromptPath: string | null;
}

export interface DesignReport {
  readonly schemaVersion: "v01-c.1";
  readonly designId: string;
  readonly status: RunStatus;
  readonly designReadiness: DesignReadinessState;
  readonly failureCode: FailureCode | null;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  readonly isolationNotice: string;
  readonly workspaceMode: "disposable_temp_fixture";
  readonly requirement: string;
  readonly projectGuidelines: string;
  readonly baselineFiles: readonly string[];
  readonly orchestratorDecision: string;
  readonly designer: RoleParticipantSummary;
  readonly designerExecution: ProcessExecutionSummary | null;
  readonly designerIsolation: IsolationReportSummary;
  readonly readOnlyCheck: ReviewerReadOnlyCheckSummary | null;
  readonly design: StructuredDesignOutput | null;
  readonly permissionDenials: readonly string[];
  readonly warnings?: readonly string[];
  readonly sanitizedError: string | null;
  readonly evidence: DesignEvidencePaths;
}

export function isDesignOutputStatus(value: unknown): value is DesignOutputStatus {
  return (
    typeof value === "string" &&
    (DESIGN_OUTPUT_STATUSES as readonly string[]).includes(value)
  );
}

export function isDesignReadinessState(value: unknown): value is DesignReadinessState {
  return (
    typeof value === "string" &&
    (DESIGN_READINESS_STATES as readonly string[]).includes(value)
  );
}

export function isStructuredDesignOutput(value: unknown): value is StructuredDesignOutput {
  if (!isRecord(value)) {
    return false;
  }
  const status = value["status"];
  const requirementSummary = value["requirementSummary"];
  const technicalPlan = value["technicalPlan"];
  const modificationScope = value["modificationScope"];
  const nonGoals = value["nonGoals"];
  const risks = value["risks"];
  const openQuestions = value["openQuestions"];
  const acceptanceCriteria = value["acceptanceCriteria"];
  if (
    !isDesignOutputStatus(status) ||
    !isNonEmptyString(requirementSummary) ||
    !isNonEmptyString(technicalPlan) ||
    !isStringArray(modificationScope) ||
    !modificationScope.every(isNonEmptyString) ||
    !isStringArray(nonGoals) ||
    !nonGoals.every(isNonEmptyString) ||
    !isStringArray(risks) ||
    !risks.every(isNonEmptyString) ||
    !isStringArray(openQuestions) ||
    !openQuestions.every(isNonEmptyString) ||
    !Array.isArray(acceptanceCriteria) ||
    !acceptanceCriteria.every(isNumberedAcceptanceCriterion)
  ) {
    return false;
  }
  // Reject duplicate acceptance criterion IDs.
  const seenIds = new Set<string>();
  for (const item of acceptanceCriteria) {
    const normalizedId = item.id.trim().toLowerCase();
    if (seenIds.has(normalizedId)) {
      return false;
    }
    seenIds.add(normalizedId);
  }
  return true;
}

function isDesignEvidencePaths(
  value: unknown,
  designId: string,
): value is DesignEvidencePaths {
  if (!isRecord(value)) {
    return false;
  }
  const reportPath = value["reportPath"];
  const designerStdoutPath = value["designerStdoutPath"];
  const designerStderrPath = value["designerStderrPath"];
  const designerPromptPath = value["designerPromptPath"];
  return (
    value["designDir"] === designId &&
    typeof reportPath === "string" &&
    isSafeEvidenceFilePath(designId, reportPath) &&
    isNullableSafeEvidenceFilePath(designId, designerStdoutPath) &&
    isNullableSafeEvidenceFilePath(designId, designerStderrPath) &&
    isNullableSafeEvidenceFilePath(designId, designerPromptPath)
  );
}

export function isDesignReport(value: unknown): value is DesignReport {
  if (!isRecord(value)) {
    return false;
  }
  const schemaVersion = value["schemaVersion"];
  const designId = value["designId"];
  const status = value["status"];
  const designReadiness = value["designReadiness"];
  const failureCode = value["failureCode"];
  const startedAt = value["startedAt"];
  const finishedAt = value["finishedAt"];
  const durationMs = value["durationMs"];
  const isolationNotice = value["isolationNotice"];
  const workspaceMode = value["workspaceMode"];
  const requirement = value["requirement"];
  const projectGuidelines = value["projectGuidelines"];
  const baselineFiles = value["baselineFiles"];
  const orchestratorDecision = value["orchestratorDecision"];
  const designer = value["designer"];
  const designerExecution = value["designerExecution"];
  const designerIsolation = value["designerIsolation"];
  const readOnlyCheck = value["readOnlyCheck"];
  const design = value["design"];
  const permissionDenials = value["permissionDenials"];
  const warnings = value["warnings"];
  const sanitizedError = value["sanitizedError"];
  const evidence = value["evidence"];

  if (
    schemaVersion !== "v01-c.1" ||
    !isSafeRunId(designId) ||
    !isRunStatus(status) ||
    !isDesignReadinessState(designReadiness) ||
    (failureCode !== null && !isFailureCode(failureCode)) ||
    !isValidIsoTimestamp(startedAt) ||
    !isValidIsoTimestamp(finishedAt) ||
    Date.parse(finishedAt) < Date.parse(startedAt) ||
    !isNonNegativeFiniteNumber(durationMs) ||
    !isNonEmptyString(isolationNotice) ||
    workspaceMode !== "disposable_temp_fixture" ||
    !isNonEmptyString(requirement) ||
    typeof projectGuidelines !== "string" ||
    !isStringArray(baselineFiles) ||
    !isNonEmptyString(orchestratorDecision) ||
    !isRoleParticipantSummary(designer) ||
    designer.role !== "designer" ||
    designer.runId !== designId ||
    (designerExecution !== null && !isProcessExecutionSummary(designerExecution)) ||
    !isIsolationReportSummary(designerIsolation) ||
    (readOnlyCheck !== null && !isReviewerReadOnlyCheckSummary(readOnlyCheck)) ||
    (design !== null && !isStructuredDesignOutput(design)) ||
    !isStringArray(permissionDenials) ||
    (warnings !== undefined && !isStringArray(warnings)) ||
    (sanitizedError !== null && typeof sanitizedError !== "string") ||
    !isDesignEvidencePaths(evidence, designId)
  ) {
    return false;
  }

  if (status === "passed") {
    if (
      designReadiness !== "ready" ||
      failureCode !== null ||
      sanitizedError !== null ||
      designer.model.verificationStatus === "alias_mismatch" ||
      designerExecution === null ||
      designerExecution.exitCode !== 0 ||
      !designerExecution.exitConfirmed ||
      designerExecution.timedOut ||
      designerExecution.cancelled ||
      designerIsolation.effectiveMode === "blocked" ||
      readOnlyCheck === null ||
      !readOnlyCheck.readOnlyIntact ||
      design === null ||
      design.status !== "ready" ||
      design.openQuestions.length > 0 ||
      design.acceptanceCriteria.length === 0 ||
      permissionDenials.length > 0
    ) {
      return false;
    }
  } else if (status === "timed_out") {
    return (
      designReadiness === "not_ready" &&
      failureCode === "timed_out" &&
      isNonEmptyString(sanitizedError)
    );
  } else if (status === "cancelled") {
    return (
      designReadiness === "not_ready" &&
      failureCode === "cancelled" &&
      isNonEmptyString(sanitizedError)
    );
  } else if (status === "blocked") {
    if (
      failureCode === null ||
      !BLOCKED_FAILURE_CODES.has(failureCode) ||
      !isNonEmptyString(sanitizedError)
    ) {
      return false;
    }
    if (failureCode === "design_needs_clarification") {
      return (
        designReadiness === "needs_clarification" &&
        design !== null &&
        design.openQuestions.length > 0
      );
    }
    return designReadiness === "not_ready";
  } else if (status === "failed") {
    return (
      designReadiness === "not_ready" &&
      failureCode !== null &&
      FAILED_FAILURE_CODES.has(failureCode) &&
      isNonEmptyString(sanitizedError)
    );
  }

  return true;
}
