import { type IndependencePolicy } from "../../shared/contracts/configuration.js";
import {
  type RunStatus, type FailureCode, type AssertionStatus, isRecord, isRunStatus, isFailureCode,
  isSafeRelativePosixPath, isSafeRunId, isNullableNonEmptyString, isStringArray, isNonEmptyString,
  isAssertionStatus, isNonNegativeFiniteNumber, isNonNegativeInteger, isNullableNonNegativeInteger,
  isNullableNonNegativeFiniteNumber, isSafeEvidenceFilePath, isValidIsoTimestamp,
  BLOCKED_FAILURE_CODES, FAILED_FAILURE_CODES,
} from "./execution.js";
import {
  type RoleParticipantSummary, type CrossModelIndependenceReport, isRoleParticipantSummary,
  isValidAcceptanceCriterionId, isIndependencePolicy, isCrossModelIndependenceReport,
} from "./review.js";

export const COLLAB_STAGES = [
  "preflight",
  "designer",
  "developer",
  "reviewer",
  "completed",
] as const;
export type CollabStage = (typeof COLLAB_STAGES)[number];

export function isCollabStage(value: unknown): value is CollabStage {
  return typeof value === "string" && (COLLAB_STAGES as readonly string[]).includes(value);
}

export interface CollabRoleLedgerEntry {
  readonly role: "designer" | "developer" | "reviewer";
  readonly executed: boolean;
  readonly status: RunStatus | "not_run";
  readonly failureCode: FailureCode | null;
  readonly participant: RoleParticipantSummary | null;
  readonly reportPath: string | null;
}

export interface CollabSharedAcceptanceBasis {
  readonly designId: string | null;
  readonly requirementSummary: string | null;
  readonly criterionIds: readonly string[];
  readonly developerMatchedDesign: boolean;
  readonly reviewerMatchedDesign: boolean;
}

export interface CollabProgrammaticSummary {
  readonly baselineStatus: AssertionStatus | null;
  readonly candidateStatus: AssertionStatus | null;
  readonly cleanReplayStatus: AssertionStatus | null;
  readonly passed: boolean;
}

export interface CollabTotalsSummary {
  readonly durationMs: number;
  readonly totalCliLaunches: number;
  readonly totalTokens: number | null;
  readonly tokensComplete: boolean;
  readonly totalCostUsd: number | null;
  readonly costComplete: boolean;
  readonly apiPayAsYouGoCostUsd?: number | null;
  readonly apiPayAsYouGoCostComplete?: boolean;
  readonly apiPayAsYouGoLaunches?: number;
  readonly gatewayBilledLaunches?: number;
  readonly subscriptionQuotaLaunches?: number;
}

export interface CollabEvidencePaths {
  readonly collabDir: string;
  readonly reportPath: string;
  readonly designReportPath: string | null;
  readonly developerReportPath: string | null;
  readonly reviewReportPath: string | null;
}

export interface CollabReport {
  readonly schemaVersion: "v01-c.2";
  readonly collabId: string;
  readonly status: RunStatus;
  readonly deliveryEligible: boolean;
  readonly stoppedAtStage: CollabStage;
  readonly failureCode: FailureCode | null;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  readonly isolationNotice: string;
  readonly workspaceMode: "disposable_temp_fixture";
  readonly requestedIndependencePolicy: IndependencePolicy;
  readonly orchestratorDecision: string;
  readonly roles: {
    readonly designer: CollabRoleLedgerEntry;
    readonly developer: CollabRoleLedgerEntry;
    readonly reviewer: CollabRoleLedgerEntry;
  };
  readonly sharedAcceptanceBasis: CollabSharedAcceptanceBasis;
  readonly programmaticVerification: CollabProgrammaticSummary;
  readonly independence: CrossModelIndependenceReport | null;
  readonly totals: CollabTotalsSummary;
  readonly warnings?: readonly string[];
  readonly sanitizedError: string | null;
  readonly evidence: CollabEvidencePaths;
}

function isCollabRoleLedgerEntry(
  value: unknown,
  expectedRole: "designer" | "developer" | "reviewer",
): value is CollabRoleLedgerEntry {
  if (!isRecord(value)) {
    return false;
  }
  const role = value["role"];
  const executed = value["executed"];
  const status = value["status"];
  const failureCode = value["failureCode"];
  const participant = value["participant"];
  const reportPath = value["reportPath"];
  if (
    role !== expectedRole ||
    typeof executed !== "boolean" ||
    (status !== "not_run" && !isRunStatus(status)) ||
    (failureCode !== null && !isFailureCode(failureCode)) ||
    (participant !== null && !isRoleParticipantSummary(participant)) ||
    (reportPath !== null && (typeof reportPath !== "string" || !isSafeRelativePosixPath(reportPath)))
  ) {
    return false;
  }
  if (!executed) {
    return status === "not_run" && failureCode === null && participant === null && reportPath === null;
  }
  if (status === "not_run" || participant === null || participant.role !== expectedRole) {
    return false;
  }
  if (status === "passed" && failureCode !== null) {
    return false;
  }
  return true;
}

function isCollabSharedAcceptanceBasis(value: unknown): value is CollabSharedAcceptanceBasis {
  if (!isRecord(value)) {
    return false;
  }
  const designId = value["designId"];
  const requirementSummary = value["requirementSummary"];
  const criterionIds = value["criterionIds"];
  const developerMatchedDesign = value["developerMatchedDesign"];
  const reviewerMatchedDesign = value["reviewerMatchedDesign"];
  if (
    (designId !== null && !isSafeRunId(designId)) ||
    !isNullableNonEmptyString(requirementSummary) ||
    !isStringArray(criterionIds) ||
    !criterionIds.every((id) => isNonEmptyString(id) && isValidAcceptanceCriterionId(id)) ||
    typeof developerMatchedDesign !== "boolean" ||
    typeof reviewerMatchedDesign !== "boolean"
  ) {
    return false;
  }
  return true;
}

function isCollabProgrammaticSummary(value: unknown): value is CollabProgrammaticSummary {
  if (!isRecord(value)) {
    return false;
  }
  const baselineStatus = value["baselineStatus"];
  const candidateStatus = value["candidateStatus"];
  const cleanReplayStatus = value["cleanReplayStatus"];
  const passed = value["passed"];
  if (
    (baselineStatus !== null && !isAssertionStatus(baselineStatus)) ||
    (candidateStatus !== null && !isAssertionStatus(candidateStatus)) ||
    (cleanReplayStatus !== null && !isAssertionStatus(cleanReplayStatus)) ||
    typeof passed !== "boolean"
  ) {
    return false;
  }
  if (
    passed &&
    (baselineStatus !== "failed" ||
      candidateStatus !== "passed" ||
      (cleanReplayStatus !== null && cleanReplayStatus !== "passed"))
  ) {
    return false;
  }
  return true;
}

function isCollabTotalsSummary(value: unknown): value is CollabTotalsSummary {
  if (!isRecord(value)) {
    return false;
  }
  const durationMs = value["durationMs"];
  const totalCliLaunches = value["totalCliLaunches"];
  const totalTokens = value["totalTokens"];
  const tokensComplete = value["tokensComplete"];
  const totalCostUsd = value["totalCostUsd"];
  const costComplete = value["costComplete"];
  const apiPayAsYouGoCostUsd = value["apiPayAsYouGoCostUsd"];
  const apiPayAsYouGoCostComplete = value["apiPayAsYouGoCostComplete"];
  const apiPayAsYouGoLaunches = value["apiPayAsYouGoLaunches"];
  const gatewayBilledLaunches = value["gatewayBilledLaunches"];
  const subscriptionQuotaLaunches = value["subscriptionQuotaLaunches"];
  if (
    !isNonNegativeFiniteNumber(durationMs) ||
    !isNonNegativeInteger(totalCliLaunches) ||
    !isNullableNonNegativeInteger(totalTokens) ||
    typeof tokensComplete !== "boolean" ||
    !isNullableNonNegativeFiniteNumber(totalCostUsd) ||
    typeof costComplete !== "boolean" ||
    (apiPayAsYouGoCostUsd !== undefined && !isNullableNonNegativeFiniteNumber(apiPayAsYouGoCostUsd)) ||
    (apiPayAsYouGoCostComplete !== undefined && typeof apiPayAsYouGoCostComplete !== "boolean") ||
    (apiPayAsYouGoLaunches !== undefined && !isNonNegativeInteger(apiPayAsYouGoLaunches)) ||
    (gatewayBilledLaunches !== undefined && !isNonNegativeInteger(gatewayBilledLaunches)) ||
    (subscriptionQuotaLaunches !== undefined && !isNonNegativeInteger(subscriptionQuotaLaunches))
  ) {
    return false;
  }
  if (!tokensComplete && totalTokens !== null) {
    return false;
  }
  if (tokensComplete && totalTokens === null) {
    return false;
  }
  if (!costComplete && totalCostUsd !== null) {
    return false;
  }
  if (costComplete && totalCostUsd === null) {
    return false;
  }
  if (apiPayAsYouGoCostComplete === false && apiPayAsYouGoCostUsd !== undefined && apiPayAsYouGoCostUsd !== null) {
    return false;
  }
  if (apiPayAsYouGoCostComplete === true && (apiPayAsYouGoCostUsd === undefined || apiPayAsYouGoCostUsd === null)) {
    return false;
  }
  return true;
}

function isCollabEvidencePaths(
  value: unknown,
  collabId: string,
): value is CollabEvidencePaths {
  if (!isRecord(value)) {
    return false;
  }
  const reportPath = value["reportPath"];
  const designReportPath = value["designReportPath"];
  const developerReportPath = value["developerReportPath"];
  const reviewReportPath = value["reviewReportPath"];
  return (
    value["collabDir"] === collabId &&
    typeof reportPath === "string" &&
    isSafeEvidenceFilePath(collabId, reportPath) &&
    (designReportPath === null ||
      (typeof designReportPath === "string" && isSafeRelativePosixPath(designReportPath))) &&
    (developerReportPath === null ||
      (typeof developerReportPath === "string" && isSafeRelativePosixPath(developerReportPath))) &&
    (reviewReportPath === null ||
      (typeof reviewReportPath === "string" && isSafeRelativePosixPath(reviewReportPath)))
  );
}

export function isCollabReport(value: unknown): value is CollabReport {
  if (!isRecord(value)) {
    return false;
  }
  const schemaVersion = value["schemaVersion"];
  const collabId = value["collabId"];
  const status = value["status"];
  const deliveryEligible = value["deliveryEligible"];
  const stoppedAtStage = value["stoppedAtStage"];
  const failureCode = value["failureCode"];
  const startedAt = value["startedAt"];
  const finishedAt = value["finishedAt"];
  const durationMs = value["durationMs"];
  const isolationNotice = value["isolationNotice"];
  const workspaceMode = value["workspaceMode"];
  const requestedIndependencePolicy = value["requestedIndependencePolicy"];
  const orchestratorDecision = value["orchestratorDecision"];
  const roles = value["roles"];
  const sharedAcceptanceBasis = value["sharedAcceptanceBasis"];
  const programmaticVerification = value["programmaticVerification"];
  const independence = value["independence"];
  const totals = value["totals"];
  const warnings = value["warnings"];
  const sanitizedError = value["sanitizedError"];
  const evidence = value["evidence"];

  if (
    schemaVersion !== "v01-c.2" ||
    !isSafeRunId(collabId) ||
    !isRunStatus(status) ||
    typeof deliveryEligible !== "boolean" ||
    !isCollabStage(stoppedAtStage) ||
    (failureCode !== null && !isFailureCode(failureCode)) ||
    !isValidIsoTimestamp(startedAt) ||
    !isValidIsoTimestamp(finishedAt) ||
    Date.parse(finishedAt) < Date.parse(startedAt) ||
    !isNonNegativeFiniteNumber(durationMs) ||
    !isNonEmptyString(isolationNotice) ||
    workspaceMode !== "disposable_temp_fixture" ||
    !isIndependencePolicy(requestedIndependencePolicy) ||
    !isNonEmptyString(orchestratorDecision) ||
    !isRecord(roles) ||
    !isCollabRoleLedgerEntry(roles["designer"], "designer") ||
    !isCollabRoleLedgerEntry(roles["developer"], "developer") ||
    !isCollabRoleLedgerEntry(roles["reviewer"], "reviewer") ||
    !isCollabSharedAcceptanceBasis(sharedAcceptanceBasis) ||
    !isCollabProgrammaticSummary(programmaticVerification) ||
    (independence !== null && !isCrossModelIndependenceReport(independence)) ||
    !isCollabTotalsSummary(totals) ||
    (warnings !== undefined && !isStringArray(warnings)) ||
    (sanitizedError !== null && typeof sanitizedError !== "string") ||
    !isCollabEvidencePaths(evidence, collabId)
  ) {
    return false;
  }

  const designerEntry = roles["designer"];
  const developerEntry = roles["developer"];
  const reviewerEntry = roles["reviewer"];

  if (independence !== null) {
    if (independence.policy !== requestedIndependencePolicy) {
      return false;
    }
    const devP = developerEntry.participant;
    const revP = reviewerEntry.participant;
    if (devP !== null && revP !== null) {
      const devRealVerified =
        devP.executionMode === "real_cli" &&
        devP.isAi === true &&
        devP.model.verificationStatus === "verified" &&
        devP.model.verifiedUpstreamModel !== null;
      const revRealVerified =
        revP.executionMode === "real_cli" &&
        revP.isAi === true &&
        revP.model.verificationStatus === "verified" &&
        revP.model.verifiedUpstreamModel !== null;
      if (
        (independence.developerModelVerified && !devRealVerified) ||
        (independence.reviewerModelVerified && !revRealVerified)
      ) {
        return false;
      }
    }
    if (
      independence.passed &&
      independence.policy === "strict_cross_model" &&
      (independence.effectiveLevel !== "strict_cross_model_verified" ||
        !independence.developerModelVerified ||
        !independence.reviewerModelVerified ||
        independence.differentModels !== true ||
        independence.differentModelFamilies !== true)
    ) {
      return false;
    }
  }

  if (status === "passed") {
    if (
      deliveryEligible !== true ||
      stoppedAtStage !== "completed" ||
      failureCode !== null ||
      sanitizedError !== null ||
      !designerEntry.executed ||
      designerEntry.status !== "passed" ||
      !developerEntry.executed ||
      developerEntry.status !== "passed" ||
      !reviewerEntry.executed ||
      reviewerEntry.status !== "passed" ||
      sharedAcceptanceBasis.designId === null ||
      sharedAcceptanceBasis.criterionIds.length === 0 ||
      !sharedAcceptanceBasis.developerMatchedDesign ||
      !sharedAcceptanceBasis.reviewerMatchedDesign ||
      !programmaticVerification.passed ||
      independence === null ||
      !independence.passed
    ) {
      return false;
    }
  } else {
    if (deliveryEligible === true) {
      return false;
    }
    if (status === "timed_out") {
      return failureCode === "timed_out" && isNonEmptyString(sanitizedError);
    }
    if (status === "cancelled") {
      return failureCode === "cancelled" && isNonEmptyString(sanitizedError);
    }
    if (status === "blocked") {
      return (
        failureCode !== null &&
        BLOCKED_FAILURE_CODES.has(failureCode) &&
        isNonEmptyString(sanitizedError)
      );
    }
    if (status === "failed") {
      return (
        failureCode !== null &&
        FAILED_FAILURE_CODES.has(failureCode) &&
        isNonEmptyString(sanitizedError)
      );
    }
  }

  return true;
}
