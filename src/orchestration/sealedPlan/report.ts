import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { redactText, resolveEvidencePath } from "../../security/redaction.js";
import { getDefaultEvidenceBaseDir } from "../runner.js";
import { deriveV02BIndependenceOutcome } from "./contracts.js";
import { V02B_FROZEN_ACCEPTANCE_CRITERIA } from "./fixture.js";
import { isCandidateStatus, isTaskStatus, type CandidateAuthorizationResult } from "../../storage/stateTypes.js";
import {
  isCrossModelIndependenceReport, isFailureCode, isIndependencePolicy, isRecord, isRunStatus,
  isSafeRelativePosixPath, isSafeRunId, SAFE_RUN_ID_PATTERN,
} from "../../types.js";
import type { V02BCandidateTrace, V02BFourRoleReport, V02BReviewCriterionResult } from "./runner.js";
import type { V02BMinimalFailureHandoff } from "../../verification/planVerifier.js";

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function hasAtLeastTwoDistinctValidIds(ids: readonly string[]): boolean {
  if (ids.length < 2) return false;
  const seen = new Set<string>();
  for (const id of ids) {
    if (!nonEmptyString(id) || seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}

function haveSameEvidenceIdSet(left: readonly string[], right: readonly string[]): boolean {
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  if (leftSet.size !== rightSet.size) return false;
  for (const id of leftSet) {
    if (!rightSet.has(id)) return false;
  }
  return true;
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isNullableSafeRelativePath(value: unknown): value is string | null {
  return value === null || (nonEmptyString(value) && isSafeRelativePosixPath(value));
}

function isCandidateAuthorizationResult(value: unknown): value is CandidateAuthorizationResult {
  if (!isRecord(value)) return false;
  return (
    typeof value["authorized"] === "boolean" &&
    nonEmptyString(value["taskId"]) &&
    typeof value["candidateId"] === "string" &&
    typeof value["candidateDigest"] === "string" &&
    typeof value["requirementVersion"] === "number" &&
    Number.isInteger(value["requirementVersion"]) &&
    value["requirementVersion"] >= 0 &&
    (value["verificationPlanVersion"] === null || typeof value["verificationPlanVersion"] === "string") &&
    (value["failureCode"] === null || typeof value["failureCode"] === "string") &&
    nonEmptyString(value["reason"]) &&
    isStringArray(value["matchedEvidenceIds"])
  );
}

function isMinimalFailureHandoff(value: unknown): value is V02BMinimalFailureHandoff {
  if (!isRecord(value)) return false;
  return (
    nonEmptyString(value["previousCandidateId"]) &&
    nonEmptyString(value["previousCandidateDigest"]) &&
    typeof value["previousRound"] === "number" &&
    Number.isInteger(value["previousRound"]) &&
    value["previousRound"] >= 1 &&
    nonEmptyString(value["verificationPlanVersion"]) &&
    isStringArray(value["failedCriteria"]) &&
    value["failedCriteria"].length > 0 &&
    nonEmptyString(value["minimalRepro"]) &&
    nonEmptyString(value["expected"]) &&
    nonEmptyString(value["actual"]) &&
    isStringArray(value["evidenceRefs"]) &&
    value["evidenceRefs"].every((item) => isSafeRelativePosixPath(item)) &&
    value["includesTestSourceCode"] === false
  );
}

function isReviewCriterionResult(value: unknown): value is V02BReviewCriterionResult {
  if (!isRecord(value)) return false;
  return (
    nonEmptyString(value["id"]) &&
    (value["status"] === "pass" ||
      value["status"] === "fail" ||
      value["status"] === "insufficient_evidence") &&
    nonEmptyString(value["evidence"])
  );
}

function isCandidateTrace(value: unknown): value is V02BCandidateTrace {
  if (!isRecord(value)) return false;
  return (
    nonEmptyString(value["candidateId"]) &&
    typeof value["round"] === "number" &&
    Number.isInteger(value["round"]) &&
    value["round"] >= 1 &&
    nonEmptyString(value["sourceRunId"]) &&
    nonEmptyString(value["candidateDigest"]) &&
    nonEmptyString(value["diffPath"]) &&
    isSafeRelativePosixPath(value["diffPath"]) &&
    nonEmptyString(value["developerReportPath"]) &&
    isSafeRelativePosixPath(value["developerReportPath"]) &&
    isNullableSafeRelativePath(value["verificationReportPath"]) &&
    isNullableSafeRelativePath(value["reviewReportPath"]) &&
    isCandidateStatus(value["status"]) &&
    (value["verificationPassed"] === null || typeof value["verificationPassed"] === "boolean") &&
    (value["verificationTestsSummary"] === null || typeof value["verificationTestsSummary"] === "string") &&
    isStringArray(value["failedCriteria"]) &&
    isCandidateAuthorizationResult(value["authorization"]) &&
    (value["diagnostics"] === undefined || isStringArray(value["diagnostics"]))
  );
}

export function isV02BFourRoleReport(value: unknown): value is V02BFourRoleReport {
  if (!isRecord(value)) return false;
  const schemaVersion = value["schemaVersion"];
  const collabId = value["collabId"];
  const taskId = value["taskId"];
  const workflowMode = value["workflowMode"];
  const status = value["status"];
  const taskStatus = value["taskStatus"];
  const deliveryEligible = value["deliveryEligible"];
  const failureCode = value["failureCode"];
  const startedAt = value["startedAt"];
  const finishedAt = value["finishedAt"];
  const durationMs = value["durationMs"];
  const requestedIndependencePolicy = value["requestedIndependencePolicy"];
  const independence = value["independence"];
  const requirementVersion = value["requirementVersion"];
  const baselineRef = value["baselineRef"];
  const designReportPath = value["designReportPath"];
  const testPlanPath = value["testPlanPath"];
  const verificationPlanVersion = value["verificationPlanVersion"];
  const candidates = value["candidates"];
  const reworkHandoff = value["reworkHandoff"];
  const finalCandidateId = value["finalCandidateId"];
  const finalAuthorization = value["finalAuthorization"];
  const criteriaResults = value["criteriaResults"];
  const orchestratorDecision = value["orchestratorDecision"];
  const sanitizedError = value["sanitizedError"];
  const reportPath = value["reportPath"];

  if (
    schemaVersion !== "v02b-four-role-report.1" ||
    !isSafeRunId(collabId) ||
    !collabId.startsWith("v02b-") ||
    !nonEmptyString(taskId) ||
    workflowMode !== "four_role_v02b" ||
    value["simulated"] !== true ||
    value["executionMode"] !== "mock" ||
    value["verifierIsAgent"] !== false ||
    !nonEmptyString(value["stateDbPath"]) ||
    !nonEmptyString(value["evidenceDir"]) ||
    !isRunStatus(status) ||
    !isTaskStatus(taskStatus) ||
    typeof deliveryEligible !== "boolean" ||
    (failureCode !== null && !isFailureCode(failureCode)) ||
    !isIsoTimestamp(startedAt) ||
    !isIsoTimestamp(finishedAt) ||
    Date.parse(finishedAt) < Date.parse(startedAt) ||
    !isNonNegativeFiniteNumber(durationMs) ||
    !isIndependencePolicy(requestedIndependencePolicy) ||
    (independence !== null && !isCrossModelIndependenceReport(independence)) ||
    typeof requirementVersion !== "number" ||
    !Number.isInteger(requirementVersion) ||
    requirementVersion < 1 ||
    !nonEmptyString(baselineRef) ||
    !isNullableSafeRelativePath(designReportPath) ||
    !isNullableSafeRelativePath(testPlanPath) ||
    !(verificationPlanVersion === null || nonEmptyString(verificationPlanVersion)) ||
    !Array.isArray(candidates) ||
    !candidates.every(isCandidateTrace) ||
    !(reworkHandoff === null || isMinimalFailureHandoff(reworkHandoff)) ||
    !(finalCandidateId === null || nonEmptyString(finalCandidateId)) ||
    !(finalAuthorization === null || isCandidateAuthorizationResult(finalAuthorization)) ||
    !Array.isArray(criteriaResults) ||
    !criteriaResults.every(isReviewCriterionResult) ||
    !nonEmptyString(orchestratorDecision) ||
    !(sanitizedError === null || typeof sanitizedError === "string") ||
    reportPath !== `${collabId}/report.json`
  ) {
    return false;
  }
  if (deliveryEligible) {
    if (
      !Array.isArray(candidates) ||
      !candidates.every(isCandidateTrace) ||
      !Array.isArray(criteriaResults) ||
      !criteriaResults.every(isReviewCriterionResult) ||
      !isIndependencePolicy(requestedIndependencePolicy)
    ) {
      return false;
    }
    const expectedCriteriaIds = V02B_FROZEN_ACCEPTANCE_CRITERIA.map((item) => item.id);
    const criteriaCompleteAndPassing =
      criteriaResults.length === expectedCriteriaIds.length &&
      criteriaResults.every(
        (item, index) => item.id === expectedCriteriaIds[index] && item.status === "pass",
      );
    if (!nonEmptyString(finalCandidateId) || finalAuthorization === null) return false;
    const finalCandidate = candidates.find((item) => item.candidateId === finalCandidateId);
    if (
      finalCandidate === undefined ||
      finalCandidate.status !== "verified" ||
      finalCandidate.verificationPassed !== true ||
      finalCandidate.verificationReportPath === null ||
      finalCandidate.failedCriteria.length !== 0 ||
      finalCandidate.reviewReportPath === null ||
      !finalCandidate.authorization.authorized
    ) {
      return false;
    }
    if (
      independence === null ||
      !isCrossModelIndependenceReport(independence) ||
      independence.policy !== requestedIndependencePolicy ||
      !independence.passed ||
      !independence.differentSessions ||
      independence.autoDowngraded !== false
    ) {
      return false;
    }
    if (
      value["executionMode"] === "mock" &&
      (independence.developerModelVerified ||
        independence.reviewerModelVerified ||
        independence.effectiveLevel === "strict_cross_model_verified")
    ) {
      return false;
    }
    const expectedOutcome = deriveV02BIndependenceOutcome(
      requestedIndependencePolicy,
      {
        differentTools: independence.differentTools,
        differentModels: independence.differentModels,
        differentModelFamilies: independence.differentModelFamilies,
        developerModelVerified: independence.developerModelVerified,
        reviewerModelVerified: independence.reviewerModelVerified,
        developerCanonicalFamily: independence.developerCanonicalFamily,
        reviewerCanonicalFamily: independence.reviewerCanonicalFamily,
      },
      independence.differentSessions,
    );
    if (
      expectedOutcome.passed !== true ||
      independence.effectiveLevel !== expectedOutcome.effectiveLevel ||
      independence.failureCode !== expectedOutcome.failureCode
    ) {
      return false;
    }
    const finalAuth = finalAuthorization;
    const traceAuth = finalCandidate.authorization;
    const authMatchesCandidate = (
      auth: CandidateAuthorizationResult,
    ): boolean =>
      auth.authorized &&
      auth.taskId === taskId &&
      auth.candidateId === finalCandidateId &&
      auth.candidateDigest === finalCandidate.candidateDigest &&
      auth.requirementVersion === requirementVersion &&
      auth.verificationPlanVersion !== null &&
      auth.verificationPlanVersion === verificationPlanVersion &&
      auth.failureCode === null &&
      hasAtLeastTwoDistinctValidIds(auth.matchedEvidenceIds);
    if (
      status !== "passed" ||
      failureCode !== null ||
      (taskStatus !== "ready_for_delivery" && taskStatus !== "completed") ||
      designReportPath === null ||
      testPlanPath === null ||
      verificationPlanVersion === null ||
      !criteriaCompleteAndPassing ||
      !authMatchesCandidate(finalAuth) ||
      !authMatchesCandidate(traceAuth) ||
      !haveSameEvidenceIdSet(finalAuth.matchedEvidenceIds, traceAuth.matchedEvidenceIds)
    ) {
      return false;
    }
  } else if (status === "passed") {
    return false;
  }
  return true;
}

function resolveV02BReportPath(reportRef: string, evidenceBaseDir: string): string {
  const trimmed = reportRef.trim();
  if (SAFE_RUN_ID_PATTERN.test(trimmed)) {
    return path.join(path.resolve(evidenceBaseDir), trimmed, "report.json");
  }
  if (trimmed.endsWith(".json")) {
    if (isSafeRelativePosixPath(trimmed)) {
      const segments = trimmed.split("/");
      const idSegment = segments[0];
      if (
        segments.length === 2 &&
        idSegment !== undefined &&
        SAFE_RUN_ID_PATTERN.test(idSegment) &&
        segments[1] === "report.json"
      ) {
        return resolveEvidencePath(evidenceBaseDir, trimmed);
      }
    }
    if (trimmed.startsWith("v02b-") && (trimmed.includes("..") || trimmed.includes("\\"))) {
      throw new Error(`Unsafe V02-B report path rejected: ${redactText(trimmed)}`);
    }
    return path.resolve(trimmed);
  }
  throw new Error(`Invalid V02-B report reference format: ${redactText(trimmed)}`);
}

export async function readV02BReport(
  reportRef: string,
  evidenceBaseDir: string = getDefaultEvidenceBaseDir(),
): Promise<V02BFourRoleReport> {
  const absPath = resolveV02BReportPath(reportRef, evidenceBaseDir);
  const raw = await readFile(absPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`V02-B report is not valid JSON: ${redactText(reportRef)}`);
  }
  if (!isV02BFourRoleReport(parsed)) {
    throw new Error(`File is not a valid SoloForge V02-B FourRoleReport: ${redactText(reportRef)}`);
  }
  return parsed;
}

export async function listV02BReportIds(evidenceBaseDir: string): Promise<readonly string[]> {
  let entries: string[];
  try {
    entries = await readdir(evidenceBaseDir);
  } catch {
    return [];
  }
  return entries.filter((name) => name.startsWith("v02b-") && isSafeRunId(name)).sort();
}
