import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { evaluateCrossModelIndependence, resolveParticipantCanonicalFamily } from "../../roles/crossModelIndependence.js";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { redactText, resolveEvidencePath } from "../../security/redaction.js";
import { getDefaultEvidenceBaseDir } from "../runner.js";
import { isCandidateStatus, isNodeRole, isTaskStatus, type NodeRole } from "../../storage/stateTypes.js";
import { deriveV02BIndependenceOutcome } from "../sealedPlan/contracts.js";
import {
  COST_BASES, isBillingMode, isCrossModelIndependenceReport, isModelVerificationStatus,
  isRoleParticipantSummary, isIndependencePolicy, isRecord, isSafeRelativePosixPath, isSafeRunId,
  isUsageDataSource, SAFE_RUN_ID_PATTERN, type BillingMode, type CostBasis,
  type ModelVerificationStatus, type UsageDataSource,
} from "../../types.js";
import {
  BUDGET_ENFORCEMENT_MODES, LEDGER_SETTLEMENT_STATUSES, USAGE_COMPLETENESS_VALUES,
  USAGE_LEDGER_ROLES, V02C_SCENARIOS, type BudgetEnforcementMode, type BudgetPolicyConfig,
  type LedgerSettlementStatus, type UsageCompleteness, type V02CCandidateTrace,
  type V02CFourRoleReport, type V02CLimits, type V02CUsageLedgerEntry,
} from "./types.js";
import {
  isTrustedVerifiableCostSource, lacksUsageExtension, matchesLegacyParticipantApi,
  matchesParticipantUsage, summarizeV02CUsage,
} from "./policies.js";

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isNonEmptyStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => nonEmptyString(item));
}

function hasAtLeastTwoDistinctValidIds(ids: readonly string[]): boolean {
  return ids.length >= 2 && new Set(ids).size === ids.length && ids.every((id) => nonEmptyString(id));
}

function haveSameEvidenceIdSet(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const a = [...new Set(left)].sort();
  const b = [...new Set(right)].sort();
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

function isAuthorization(value: unknown): value is V02CFourRoleReport["finalAuthorization"] & object {
  if (!isRecord(value)) return false;
  return (
    typeof value["authorized"] === "boolean" &&
    nonEmptyString(value["taskId"]) &&
    nonEmptyString(value["candidateId"]) &&
    nonEmptyString(value["candidateDigest"]) &&
    isNonNegativeInteger(value["requirementVersion"]) &&
    (value["verificationPlanVersion"] === null || nonEmptyString(value["verificationPlanVersion"])) &&
    (value["failureCode"] === null || nonEmptyString(value["failureCode"])) &&
    nonEmptyString(value["reason"]) &&
    isNonEmptyStringArray(value["matchedEvidenceIds"])
  );
}

function isCandidateTrace(value: unknown): value is V02CFourRoleReport["candidates"][number] {
  if (!isRecord(value)) return false;
  return (
    nonEmptyString(value["candidateId"]) &&
    isNonNegativeInteger(value["round"]) &&
    nonEmptyString(value["sourceRunId"]) &&
    nonEmptyString(value["candidateDigest"]) &&
    nonEmptyString(value["diffPath"]) &&
    nonEmptyString(value["developerReportPath"]) &&
    typeof value["status"] === "string" &&
    isCandidateStatus(value["status"]) &&
    isNonEmptyStringArray(value["verificationPlanVersions"]) &&
    (value["verificationPassed"] === null || typeof value["verificationPassed"] === "boolean") &&
    isNonEmptyStringArray(value["reviewReportPaths"]) &&
    isNonEmptyStringArray(value["failedCriteria"]) &&
    isAuthorization(value["authorization"])
  );
}

function isDecision(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    nonEmptyString(value["decisionId"]) &&
    nonEmptyString(value["taskId"]) &&
    nonEmptyString(value["issueKey"]) &&
    isNonNegativeInteger(value["requirementVersion"]) &&
    (value["status"] === "pending" ||
      value["status"] === "resolved" ||
      value["status"] === "expired" ||
      value["status"] === "cancelled") &&
    nonEmptyString(value["question"]) &&
    nonEmptyString(value["description"]) &&
    Array.isArray(value["options"]) &&
    value["options"].length > 0 &&
    value["options"].every(
      (item) =>
        isRecord(item) &&
        nonEmptyString(item["option"]) &&
        nonEmptyString(item["label"]) &&
        nonEmptyString(item["impact"]) &&
        typeof item["recommended"] === "boolean",
    ) &&
    nonEmptyString(value["recommendedOption"]) &&
    isNonEmptyStringArray(value["evidenceRefs"]) &&
    isIsoTimestamp(value["createdAt"]) &&
    isIsoTimestamp(value["expiresAt"])
  );
}

function isDisagreement(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    isNonNegativeInteger(value["decisionRecordId"]) &&
    nonEmptyString(value["taskId"]) &&
    isNonNegativeInteger(value["requirementVersion"]) &&
    nonEmptyString(value["category"]) &&
    nonEmptyString(value["reason"]) &&
    isNonEmptyStringArray(value["criterionIds"]) &&
    isNonEmptyStringArray(value["evidenceRefs"]) &&
    nonEmptyString(value["nextAction"]) &&
    isIsoTimestamp(value["createdAt"])
  );
}

const REPORT_COST_BASIS_SET = new Set<string>([
  "verified_actual",
  "cli_reported",
  "cli_estimated",
  "simulated",
  "partial_subtotal",
  "unknown",
]);
const VALID_COST_SOURCE_SET = new Set<string>(COST_BASES);
const COMPLETENESS_SET = new Set<string>(USAGE_COMPLETENESS_VALUES);
const SETTLEMENT_STATUS_SET = new Set<string>(LEDGER_SETTLEMENT_STATUSES);
const BUDGET_MODE_SET = new Set<string>(BUDGET_ENFORCEMENT_MODES);
const V04C_EXTENDED_USAGE_KEYS = [
  "cliLaunches",
  "knownModelApiRequestsSubtotal",
  "modelApiRequestsCompleteness",
  "tokens",
  "knownCostSubtotalUsd",
  "costCompleteness",
  "costKnownAttemptCount",
  "costUnknownAttemptCount",
  "costSources",
  "monetary",
  "byRole",
  "entries",
] as const;

function isNullableNonNegativeInteger(value: unknown): value is number | null {
  return value === null || isNonNegativeInteger(value);
}

function isNullableNonNegativeUsd(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isFinite(value) && value >= 0);
}

function isValidReportCostSource(value: unknown): value is CostBasis | UsageDataSource {
  return typeof value === "string" && (VALID_COST_SOURCE_SET.has(value) || isUsageDataSource(value));
}

function isCompletenessValue(value: unknown): value is UsageCompleteness {
  return typeof value === "string" && COMPLETENESS_SET.has(value);
}

function parseReportUsageEntry(value: unknown, taskId: string): V02CUsageLedgerEntry | null {
  if (!isRecord(value)) return null;
  const quotaKey = value["quotaKey"];
  const nodeId = value["nodeId"];
  const attemptId = value["attemptId"];
  const role = value["role"];
  const category = value["category"];
  const units = value["units"];
  const logicalRound = value["logicalRound"];
  const safeRetry = value["safeRetry"];
  const cliLaunches = value["cliLaunches"];
  const modelApiRequests = value["modelApiRequests"];
  const requestedModel = value["requestedModel"];
  const returnedModel = value["returnedModel"];
  const verifiedUpstreamModel = value["verifiedUpstreamModel"];
  const modelVerificationStatus = value["modelVerificationStatus"];
  const inputTokens = value["inputTokens"];
  const outputTokens = value["outputTokens"];
  const cacheReadTokens = value["cacheReadTokens"];
  const cacheCreationTokens = value["cacheCreationTokens"];
  const totalTokens = value["totalTokens"];
  const usageSource = value["usageSource"];
  const billingMode = value["billingMode"];
  const costSource = value["costSource"];
  const reservedCostUsd = value["reservedCostUsd"];
  const settledCostUsd = value["settledCostUsd"];
  const settlementStatus = value["settlementStatus"];
  const elapsedMs = value["elapsedMs"];
  const startedAt = value["startedAt"];
  const finishedAt = value["finishedAt"];
  if (
    !nonEmptyString(quotaKey) ||
    (nodeId !== null && !nonEmptyString(nodeId)) ||
    (attemptId !== null && !nonEmptyString(attemptId)) ||
    (role !== null && (typeof role !== "string" || !isNodeRole(role))) ||
    (category !== "role_start" && category !== "programmatic_verify") ||
    !isNonNegativeInteger(units) ||
    (logicalRound !== null && !isNonNegativeInteger(logicalRound)) ||
    typeof safeRetry !== "boolean" ||
    !isNullableNonNegativeInteger(cliLaunches) ||
    !isNullableNonNegativeInteger(modelApiRequests) ||
    (requestedModel !== null && !nonEmptyString(requestedModel)) ||
    (returnedModel !== null && !nonEmptyString(returnedModel)) ||
    (verifiedUpstreamModel !== null && !nonEmptyString(verifiedUpstreamModel)) ||
    (modelVerificationStatus !== null && (typeof modelVerificationStatus !== "string" || !isModelVerificationStatus(modelVerificationStatus))) ||
    !isNullableNonNegativeInteger(inputTokens) ||
    !isNullableNonNegativeInteger(outputTokens) ||
    !isNullableNonNegativeInteger(cacheReadTokens) ||
    !isNullableNonNegativeInteger(cacheCreationTokens) ||
    !isNullableNonNegativeInteger(totalTokens) ||
    (usageSource !== null && (typeof usageSource !== "string" || !isUsageDataSource(usageSource))) ||
    (billingMode !== null && (typeof billingMode !== "string" || !isBillingMode(billingMode))) ||
    (costSource !== null && !isValidReportCostSource(costSource)) ||
    !isNullableNonNegativeUsd(reservedCostUsd) ||
    !isNullableNonNegativeUsd(settledCostUsd) ||
    typeof settlementStatus !== "string" ||
    !SETTLEMENT_STATUS_SET.has(settlementStatus) ||
    !isNonNegativeInteger(elapsedMs) ||
    !isIsoTimestamp(startedAt) ||
    (finishedAt !== null && !isIsoTimestamp(finishedAt))
  ) {
    return null;
  }
  if (settlementStatus === "released" && (settledCostUsd !== null || finishedAt === null || (cliLaunches !== null && cliLaunches !== 0))) {
    return null;
  }
  if (settledCostUsd !== null && (settlementStatus !== "settled" || finishedAt === null || !isTrustedVerifiableCostSource(costSource))) {
    return null;
  }
  if (settlementStatus === "settled" && finishedAt === null) {
    return null;
  }
  if (settlementStatus === "settled" && settledCostUsd === null && reservedCostUsd !== null) {
    return null;
  }
  return {
    quotaKey,
    taskId,
    nodeId,
    attemptId,
    role: role as NodeRole | null,
    category,
    units,
    cliLaunches,
    modelApiRequests,
    safeRetry,
    logicalRound,
    requestedModel,
    returnedModel,
    verifiedUpstreamModel,
    modelVerificationStatus: modelVerificationStatus as ModelVerificationStatus | null,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    totalTokens,
    usageSource: usageSource as UsageDataSource | null,
    billingMode: billingMode as BillingMode | null,
    costSource: costSource as CostBasis | UsageDataSource | null,
    reservedCostUsd,
    settledCostUsd,
    settlementStatus: settlementStatus as LedgerSettlementStatus,
    startedAt,
    finishedAt,
    elapsedMs,
    unknownCost: settledCostUsd === null,
    createdAt: startedAt,
  };
}

function isUsage(
  value: unknown,
  executionMode: "mock" | "fake_cli" | "real_cli",
  taskId: string,
): boolean {
  if (!isRecord(value) || !isRecord(value["limits"]) || !isRecord(value["remaining"])) return false;
  const limitsRaw = value["limits"];
  const remaining = value["remaining"];
  const byRoleCounts = value["roleStartsByRole"];
  if (!isRecord(byRoleCounts)) return false;
  const numericFields: readonly string[] = [
    "roleStarts",
    "developerReworkRounds",
    "programmaticVerifications",
    "safeRetryAttempts",
    ...(value["modelApiRequests"] === null ? [] : ["modelApiRequests"]),
    "elapsedExecutionMs",
  ];
  const limitFields: readonly string[] = [
    "maxStageMs",
    "maxTaskMs",
    "maxReworkRounds",
    "maxRoleStarts",
    "maxSafeRetries",
    "decisionTtlMs",
  ];
  if (
    !numericFields.every((field) => isNonNegativeInteger(value[field])) ||
    !Object.values(byRoleCounts).every((count) => isNonNegativeInteger(count)) ||
    !limitFields.every((field) => isNonNegativeInteger(limitsRaw[field])) ||
    !["taskExecutionMs", "reworkRounds", "roleStarts", "safeRetries"].every((field) =>
      isNonNegativeInteger(remaining[field]),
    ) ||
    !nonEmptyString(value["costNote"])
  ) {
    return false;
  }
  const roleStarts = value["roleStarts"] as number;
  const elapsed = value["elapsedExecutionMs"] as number;
  const developerReworkRounds = value["developerReworkRounds"] as number;
  const safeRetryAttempts = value["safeRetryAttempts"] as number;
  const limits: V02CLimits = {
    maxStageMs: limitsRaw["maxStageMs"] as number,
    maxTaskMs: limitsRaw["maxTaskMs"] as number,
    maxReworkRounds: limitsRaw["maxReworkRounds"] as number,
    maxRoleStarts: limitsRaw["maxRoleStarts"] as number,
    maxSafeRetries: limitsRaw["maxSafeRetries"] as number,
    decisionTtlMs: limitsRaw["decisionTtlMs"] as number,
  };
  const byRoleSum = Object.values(byRoleCounts).reduce<number>(
    (sum, count) => sum + (typeof count === "number" ? count : 0),
    0,
  );
  if (
    byRoleSum !== roleStarts ||
    remaining["taskExecutionMs"] !== Math.max(0, limits.maxTaskMs - elapsed) ||
    remaining["roleStarts"] !== Math.max(0, limits.maxRoleStarts - roleStarts) ||
    remaining["reworkRounds"] !== Math.max(0, limits.maxReworkRounds - developerReworkRounds) ||
    remaining["safeRetries"] !== Math.max(0, limits.maxSafeRetries - safeRetryAttempts)
  ) {
    return false;
  }

  const hasV04CFields = V04C_EXTENDED_USAGE_KEYS.some((field) => value[field] !== undefined);
  if (!hasV04CFields) {
    // Historical pre-V04-C report compatibility: preserve exact legacy invariants.
    return (
      value["costUsd"] === null &&
      value["costBasis"] === "unknown" &&
      (executionMode === "real_cli" ? value["modelApiRequests"] === null : value["modelApiRequests"] === 0)
    );
  }

  // V04-C extended report: require all fields and verify full consistency with persisted ledger entries.
  if (
    !isNullableNonNegativeInteger(value["cliLaunches"]) ||
    !isNullableNonNegativeInteger(value["knownModelApiRequestsSubtotal"]) ||
    !isCompletenessValue(value["modelApiRequestsCompleteness"]) ||
    !isRecord(value["tokens"]) ||
    !isNullableNonNegativeUsd(value["costUsd"]) ||
    !isNullableNonNegativeUsd(value["knownCostSubtotalUsd"]) ||
    !isCompletenessValue(value["costCompleteness"]) ||
    !isNonNegativeInteger(value["costKnownAttemptCount"]) ||
    !isNonNegativeInteger(value["costUnknownAttemptCount"]) ||
    !Array.isArray(value["costSources"]) ||
    !(value["costSources"] as unknown[]).every(isValidReportCostSource) ||
    typeof value["costBasis"] !== "string" ||
    !REPORT_COST_BASIS_SET.has(value["costBasis"]) ||
    !isRecord(value["monetary"]) ||
    !Array.isArray(value["byRole"]) ||
    !Array.isArray(value["entries"])
  ) {
    return false;
  }
  const rawEntries = value["entries"] as readonly unknown[];
  const parsedEntries: V02CUsageLedgerEntry[] = [];
  const seenQuotaKeys = new Set<string>();
  for (const item of rawEntries) {
    const parsed = parseReportUsageEntry(item, taskId);
    if (parsed === null || seenQuotaKeys.has(parsed.quotaKey)) return false;
    seenQuotaKeys.add(parsed.quotaKey);
    parsedEntries.push(parsed);
  }
  const monetaryRaw = value["monetary"];
  const enforcementMode = monetaryRaw["enforcementMode"];
  const maxBudgetUsd = monetaryRaw["maxBudgetUsd"];
  const estimatedAttemptCostUsd = monetaryRaw["estimatedAttemptCostUsd"];
  const hardCapEnforced = monetaryRaw["hardCapEnforced"];
  const countAndTimeLimitsAccepted = monetaryRaw["countAndTimeLimitsAccepted"];
  if (
    typeof enforcementMode !== "string" ||
    !BUDGET_MODE_SET.has(enforcementMode) ||
    !isNullableNonNegativeUsd(maxBudgetUsd) ||
    !isNullableNonNegativeUsd(estimatedAttemptCostUsd) ||
    typeof hardCapEnforced !== "boolean" ||
    typeof countAndTimeLimitsAccepted !== "boolean"
  ) {
    return false;
  }
  const policyConfig: BudgetPolicyConfig = {
    enforcementMode: enforcementMode as BudgetEnforcementMode,
    maxBudgetUsd,
    estimatedAttemptCostUsd,
    hardCapEnforced,
    countAndTimeLimitsAccepted,
  };
  const roleLaunchLimitsRaw = value["roleLaunchLimits"];
  const roleMaxLaunches: Partial<Record<NodeRole, number>> = {};
  if (roleLaunchLimitsRaw !== undefined) {
    if (!isRecord(roleLaunchLimitsRaw)) return false;
    for (const role of USAGE_LEDGER_ROLES) {
      const rawLimit = roleLaunchLimitsRaw[role];
      if (rawLimit !== undefined && rawLimit !== null) {
        if (!isNonNegativeInteger(rawLimit) || rawLimit < 1) return false;
        roleMaxLaunches[role] = rawLimit;
      }
    }
  }
  const recomputed = summarizeV02CUsage(parsedEntries, limits, roleMaxLaunches, policyConfig);

  // Reconcile core counts & durations against entries.
  if (
    roleStarts !== recomputed.roleStarts ||
    developerReworkRounds !== recomputed.developerReworkRounds ||
    value["programmaticVerifications"] !== recomputed.programmaticVerifications ||
    safeRetryAttempts !== recomputed.safeRetryAttempts ||
    elapsed !== recomputed.elapsedExecutionMs ||
    value["cliLaunches"] !== recomputed.cliLaunches ||
    !isDeepStrictEqual(byRoleCounts, recomputed.roleStartsByRole)
  ) {
    return false;
  }
  // Reconcile modelApiRequests & completeness against entries (and real_cli zero-start rule).
  const zeroStartRealCli = executionMode === "real_cli" && recomputed.roleStarts === 0;
  const expectedApiTotal = zeroStartRealCli ? null : recomputed.modelApiRequests;
  const expectedApiSubtotal = zeroStartRealCli ? null : recomputed.knownModelApiRequestsSubtotal;
  const expectedApiCompleteness = zeroStartRealCli ? "unknown" : recomputed.modelApiRequestsCompleteness;
  if (
    value["modelApiRequests"] !== expectedApiTotal ||
    value["knownModelApiRequestsSubtotal"] !== expectedApiSubtotal ||
    value["modelApiRequestsCompleteness"] !== expectedApiCompleteness
  ) {
    return false;
  }
  // Reconcile tokens, cost completeness, subtotals, sources, basis, monetary summary & role breakdown.
  const reportedCostSources = value["costSources"] as readonly string[];
  if (
    new Set(reportedCostSources).size !== reportedCostSources.length ||
    !isDeepStrictEqual([...reportedCostSources].sort(), [...recomputed.costSources].sort()) ||
    value["costUsd"] !== recomputed.costUsd ||
    value["knownCostSubtotalUsd"] !== recomputed.knownCostSubtotalUsd ||
    value["costCompleteness"] !== recomputed.costCompleteness ||
    value["costKnownAttemptCount"] !== recomputed.costKnownAttemptCount ||
    value["costUnknownAttemptCount"] !== recomputed.costUnknownAttemptCount ||
    value["costBasis"] !== recomputed.costBasis ||
    !isDeepStrictEqual(value["tokens"], recomputed.tokens) ||
    !isDeepStrictEqual(value["monetary"], recomputed.monetary) ||
    !isDeepStrictEqual(value["byRole"], recomputed.byRole) ||
    (value["remainingRoleLaunches"] !== undefined && !isDeepStrictEqual(value["remainingRoleLaunches"], recomputed.remainingRoleLaunches))
  ) {
    return false;
  }
  if (recomputed.costCompleteness === "partial" && (value["costUsd"] !== null || value["costBasis"] !== "partial_subtotal")) {
    return false;
  }
  if (recomputed.costCompleteness === "unknown" && (value["costUsd"] !== null || value["knownCostSubtotalUsd"] !== null || value["costBasis"] !== "unknown")) {
    return false;
  }
  return true;
}

const REQUIRED_HARD_CHECKS = [
  "allowed_paths_only",
  "protected_paths_untouched",
  "forbidden_behavior_static",
] as const;

function isPlanRevision(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const caseIds = value["caseIds"];
  const addedCaseIds = value["addedCaseIds"];
  const correctedCaseIds = value["correctedCaseIds"];
  return (
    isNonNegativeInteger(value["id"]) &&
    nonEmptyString(value["taskId"]) &&
    isNonNegativeInteger(value["requirementVersion"]) &&
    isNonNegativeInteger(value["revision"]) &&
    value["revision"] >= 1 &&
    nonEmptyString(value["verificationPlanVersion"]) &&
    (value["previousPlanVersion"] === null || nonEmptyString(value["previousPlanVersion"])) &&
    nonEmptyString(value["planEvidenceId"]) &&
    nonEmptyString(value["testerSessionId"]) &&
    isNonEmptyStringArray(caseIds) &&
    caseIds.length > 0 &&
    new Set(caseIds).size === caseIds.length &&
    isNonEmptyStringArray(addedCaseIds) &&
    isNonEmptyStringArray(correctedCaseIds) &&
    addedCaseIds.every((id) => caseIds.includes(id)) &&
    correctedCaseIds.every((id) => caseIds.includes(id)) &&
    nonEmptyString(value["changeReason"]) &&
    (value["requestedByDecisionId"] === null || nonEmptyString(value["requestedByDecisionId"])) &&
    isIsoTimestamp(value["createdAt"])
  );
}

function isSupplementRecord(value: unknown): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    nonEmptyString(value["verificationPlanVersion"]) &&
    nonEmptyString(value["previousPlanVersion"]) &&
    nonEmptyString(value["reason"]) &&
    isNonNegativeInteger(value["preservedCaseCount"]) &&
    isNonEmptyStringArray(value["addedCaseIds"])
  );
}

function isFailureObservation(value: unknown): boolean {
  return (
    isRecord(value) &&
    isNonNegativeInteger(value["id"]) &&
    nonEmptyString(value["taskId"]) &&
    isNonNegativeInteger(value["requirementVersion"]) &&
    isNonNegativeInteger(value["developerRound"]) &&
    value["developerRound"] >= 1 &&
    nonEmptyString(value["candidateId"]) &&
    nonEmptyString(value["verificationPlanVersion"]) &&
    nonEmptyString(value["verificationNodeId"]) &&
    nonEmptyString(value["verificationAttemptId"]) &&
    nonEmptyString(value["failureCategory"]) &&
    isNonEmptyStringArray(value["criteriaIds"]) &&
    Array.isArray(value["actualResults"]) &&
    value["actualResults"].every(
      (item) =>
        isRecord(item) &&
        nonEmptyString(item["caseId"]) &&
        nonEmptyString(item["criterionId"]) &&
        typeof item["actual"] === "string",
    ) &&
    typeof value["signature"] === "string" &&
    /^[a-f0-9]{64}$/.test(value["signature"]) &&
    isIsoTimestamp(value["createdAt"])
  );
}

export function isV02CFourRoleReport(
  value: unknown,
  options?: { readonly expectedCriteriaIds?: readonly string[] },
): value is V02CFourRoleReport {
  if (!isRecord(value)) return false;
  const statuses = ["passed", "failed", "timed_out", "cancelled", "blocked", "waiting_decision"];
  if (
    value["schemaVersion"] !== "v02c-four-role-report.1" ||
    value["workflowMode"] !== "four_role_v02c" ||
    value["simulated"] !== (value["executionMode"] !== "real_cli") ||
    (value["executionMode"] !== "mock" && value["executionMode"] !== "fake_cli" && value["executionMode"] !== "real_cli") ||
    value["verifierIsAgent"] !== false ||
    !nonEmptyString(value["collabId"]) ||
    !nonEmptyString(value["taskId"]) ||
    !nonEmptyString(value["stateDbPath"]) ||
    !nonEmptyString(value["evidenceDir"]) ||
    typeof value["scenario"] !== "string" ||
    !(V02C_SCENARIOS as readonly string[]).includes(value["scenario"]) ||
    typeof value["status"] !== "string" ||
    !statuses.includes(value["status"]) ||
    !isTaskStatus(value["taskStatus"]) ||
    typeof value["deliveryEligible"] !== "boolean" ||
    (value["failureCode"] !== null && !nonEmptyString(value["failureCode"])) ||
    !nonEmptyString(value["stopReason"]) ||
    !isIsoTimestamp(value["startedAt"]) ||
    !isIsoTimestamp(value["finishedAt"]) ||
    !isNonNegativeInteger(value["durationMs"]) ||
    !isIndependencePolicy(value["requestedIndependencePolicy"]) ||
    !isNonNegativeInteger(value["requirementVersion"]) ||
    !nonEmptyString(value["baselineRef"]) ||
    !Array.isArray(value["candidates"]) ||
    !value["candidates"].every(isCandidateTrace) ||
    !Array.isArray(value["criteriaResults"]) ||
    !value["criteriaResults"].every(
      (item) =>
        isRecord(item) &&
        nonEmptyString(item["id"]) &&
        (item["status"] === "pass" || item["status"] === "fail" || item["status"] === "insufficient_evidence") &&
        nonEmptyString(item["evidence"]),
    ) ||
    !Array.isArray(value["hardChecks"]) ||
    !value["hardChecks"].every(
      (item) => isRecord(item) && nonEmptyString(item["id"]) && typeof item["passed"] === "boolean" && nonEmptyString(item["reason"]) && isNonEmptyStringArray(item["evidenceRefs"]),
    ) ||
    !Array.isArray(value["disagreements"]) ||
    !value["disagreements"].every(isDisagreement) ||
    !Array.isArray(value["decisions"]) ||
    !value["decisions"].every(isDecision) ||
    (value["pendingDecisionId"] !== null && !nonEmptyString(value["pendingDecisionId"])) ||
    !Array.isArray(value["planRevisions"]) ||
    !value["planRevisions"].every(isPlanRevision) ||
    !Array.isArray(value["supplementRecords"]) ||
    !value["supplementRecords"].every(isSupplementRecord) ||
    !Array.isArray(value["failureObservations"]) ||
    !value["failureObservations"].every(isFailureObservation) ||
    !isNonNegativeInteger(value["developerReworkRounds"]) ||
    !isUsage(
      value["usage"],
      value["executionMode"] as "mock" | "fake_cli" | "real_cli",
      value["taskId"] as string,
    ) ||
    value["progressQueryCount"] !== 0 ||
    !nonEmptyString(value["orchestratorDecision"]) ||
    (value["sanitizedError"] !== null && typeof value["sanitizedError"] !== "string") ||
    !nonEmptyString(value["reportPath"])
  ) {
    return false;
  }
  const allCriteria = value["criteriaResults"] as readonly Record<string, unknown>[];
  const allCriteriaIds = allCriteria.map((item) => item["id"] as string);
  if (new Set(allCriteriaIds).size !== allCriteriaIds.length) {
    return false;
  }
  const expectedCriteriaIds = options?.expectedCriteriaIds;
  if (
    expectedCriteriaIds !== undefined &&
    expectedCriteriaIds.length > 0 &&
    (allCriteria.length > 0 || value["deliveryEligible"] === true) &&
    (allCriteria.length !== expectedCriteriaIds.length ||
      allCriteria.some((item, index) => item["id"] !== expectedCriteriaIds[index]))
  ) {
    return false;
  }
  const independence = value["independence"];
  const participants = value["participants"];
  const usage = value["usage"] as V02CFourRoleReport["usage"];
  if (value["developerReworkRounds"] !== usage.developerReworkRounds) return false;
  if (value["executionMode"] === "mock") {
    if (participants !== undefined) return false;
  } else {
    if (!Array.isArray(participants) || !participants.every(isRoleParticipantSummary) ||
        participants.some(p => p.executionMode !== value["executionMode"] ||
          p.canonicalModelFamily !== resolveParticipantCanonicalFamily(p.model)) ||
        new Set(participants.map(p => p.runId)).size !== participants.length) return false;
    if (Array.isArray(usage.entries)) {
      const entryByAttempt = new Map(
        usage.entries
          .filter((entry) => entry.attemptId !== null)
          .map((entry) => [entry.attemptId as string, entry]),
      );
      for (const participant of participants) {
        const matched = entryByAttempt.get(participant.runId);
        if (matched === undefined || matched.role !== participant.role) return false;
        const legacy = usage.monetary.countAndTimeLimitsAccepted === false && !usage.monetary.hardCapEnforced &&
          lacksUsageExtension(matched);
        const matches = legacy ? matchesLegacyParticipantApi : matchesParticipantUsage;
        if (!matches(matched, participant)) return false;
      }
    }
    if (value["status"] === "passed") {
      for (const role of ["designer", "tester", "developer", "reviewer"] as const) {
        const count = participants.filter(p => p.role === role).length;
        if (!count || count !== usage.roleStartsByRole[role]) return false;
      }
      const dev = participants.filter(p => p.role === "developer").at(-1);
      const rev = participants.filter(p => p.role === "reviewer").at(-1);
      if (!dev || !rev || !isDeepStrictEqual(independence,
          evaluateCrossModelIndependence(dev, rev, value["requestedIndependencePolicy"]))) return false;
    }
  }
  if (independence !== null && !isCrossModelIndependenceReport(independence)) return false;
  if (value["status"] === "waiting_decision") {
    const pendingId = value["pendingDecisionId"];
    if (!nonEmptyString(pendingId)) return false;
    const pendingDecision = (value["decisions"] as readonly unknown[]).some(
      (item) => isRecord(item) && item["decisionId"] === pendingId && item["status"] === "pending",
    );
    if (!pendingDecision || value["deliveryEligible"] !== false) {
      return false;
    }
  }
  const finalCandidateId = value["finalCandidateId"];
  const finalAuth = value["finalAuthorization"];
  const allCandidates = value["candidates"] as readonly V02CCandidateTrace[];
  for (const candidate of allCandidates) {
    if (
      (candidate.status === "rejected" ||
        candidate.status === "invalidated" ||
        candidate.status === "superseded") &&
      (candidate.authorization.authorized !== false ||
        candidate.authorization.matchedEvidenceIds.length !== 0 ||
        !nonEmptyString(candidate.authorization.failureCode))
    ) {
      return false;
    }
  }
  if ((value["status"] === "passed") !== (value["deliveryEligible"] === true)) {
    return false;
  }
  if (value["deliveryEligible"] === true) {
    if (
      value["status"] !== "passed" ||
      value["taskStatus"] !== "ready_for_delivery" ||
      value["failureCode"] !== null ||
      value["stopReason"] !== "local_delivery_authorized" ||
      !nonEmptyString(finalCandidateId) ||
      !isAuthorization(finalAuth) ||
      finalAuth.authorized !== true ||
      finalAuth.failureCode !== null ||
      independence === null ||
      independence.passed !== true ||
      independence.policy !== value["requestedIndependencePolicy"] ||
      independence.autoDowngraded !== false ||
      value["pendingDecisionId"] !== null ||
      !hasAtLeastTwoDistinctValidIds(finalAuth.matchedEvidenceIds) ||
      !nonEmptyString(value["verificationPlanVersion"]) ||
      !nonEmptyString(value["designReportPath"]) ||
      !nonEmptyString(value["testPlanPath"])
    ) {
      return false;
    }
    if (independence === null) return false;
    const developerFamily = independence.developerCanonicalFamily?.trim().toLowerCase() ?? null;
    const reviewerFamily = independence.reviewerCanonicalFamily?.trim().toLowerCase() ?? null;
    if (independence.policy === "strict_cross_model") {
      if (
        developerFamily === null ||
        reviewerFamily === null ||
        developerFamily.length === 0 ||
        reviewerFamily.length === 0 ||
        developerFamily === reviewerFamily ||
        independence.differentModelFamilies !== (developerFamily !== reviewerFamily)
      ) {
        return false;
      }
    }
    const expectedIndependence = deriveV02BIndependenceOutcome(
      independence.policy,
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
      expectedIndependence.passed !== independence.passed ||
      expectedIndependence.effectiveLevel !== independence.effectiveLevel ||
      expectedIndependence.failureCode !== independence.failureCode ||
      (independence.policy === "strict_cross_model" &&
        (independence.effectiveLevel !== "strict_cross_model_verified" ||
          independence.developerModelVerified !== true ||
          independence.reviewerModelVerified !== true ||
          independence.differentModels !== true ||
          independence.differentModelFamilies !== true ||
          independence.differentSessions !== true))
    ) {
      return false;
    }
    const finalCandidate = (value["candidates"] as readonly V02CCandidateTrace[]).find(
      (item) => item.candidateId === finalCandidateId,
    );
    if (finalCandidate === undefined) return false;
    const traceAuth: unknown = finalCandidate.authorization;
    if (
      finalCandidate.status !== "verified" ||
      finalCandidate.verificationPassed !== true ||
      finalCandidate.failedCriteria.length !== 0 ||
      finalCandidate.reviewReportPaths.length === 0 ||
      !finalCandidate.verificationPlanVersions.includes(value["verificationPlanVersion"]) ||
      !isAuthorization(traceAuth) ||
      traceAuth.authorized !== true ||
      traceAuth.taskId !== value["taskId"] ||
      traceAuth.candidateId !== finalCandidateId ||
      traceAuth.candidateDigest !== finalCandidate.candidateDigest ||
      finalAuth.taskId !== value["taskId"] ||
      finalAuth.candidateId !== finalCandidateId ||
      finalAuth.candidateDigest !== finalCandidate.candidateDigest ||
      finalAuth.requirementVersion !== value["requirementVersion"] ||
      traceAuth.requirementVersion !== value["requirementVersion"] ||
      finalAuth.verificationPlanVersion !== value["verificationPlanVersion"] ||
      traceAuth.verificationPlanVersion !== value["verificationPlanVersion"] ||
      !haveSameEvidenceIdSet(finalAuth.matchedEvidenceIds, traceAuth.matchedEvidenceIds) ||
      !hasAtLeastTwoDistinctValidIds(traceAuth.matchedEvidenceIds)
    ) {
      return false;
    }
    const criteria = value["criteriaResults"] as readonly Record<string, unknown>[];
    if (
      criteria.length === 0 ||
      criteria.some(
        (item, index) =>
          item["status"] !== "pass" ||
          (expectedCriteriaIds === undefined && item["id"] !== `AC-${index + 1}`),
      )
    ) {
      return false;
    }
    const hardChecks = value["hardChecks"] as readonly Record<string, unknown>[];
    const hardCheckIds = hardChecks.map((item) => item["id"]);
    const uniqueHardCheckIds = new Set(hardCheckIds);
    if (
      uniqueHardCheckIds.size !== hardCheckIds.length ||
      hardChecks.some((item) => item["passed"] !== true) ||
      REQUIRED_HARD_CHECKS.some((required) => !uniqueHardCheckIds.has(required))
    ) {
      return false;
    }
    const candidates = value["candidates"] as readonly V02CCandidateTrace[];
    if (
      candidates.length === 0 ||
      candidates.at(-1)?.candidateId !== finalCandidateId ||
      new Set(candidates.map((item) => item.candidateId)).size !== candidates.length ||
      candidates.some((item, index) => index > 0 && item.round <= candidates[index - 1]!.round)
    ) {
      return false;
    }
    for (const candidate of candidates.slice(0, -1)) {
      if (candidate.authorization.authorized !== false) return false;
    }
    const planRevisions = value["planRevisions"] as readonly Record<string, unknown>[];
    const revisionsByRequirement = new Map<number, Record<string, unknown>[]>();
    const allPlanVersions = new Set<string>();
    for (const revision of planRevisions) {
      if (revision["taskId"] !== value["taskId"]) return false;
      const version = revision["verificationPlanVersion"] as string;
      if (allPlanVersions.has(version)) return false;
      allPlanVersions.add(version);
      const reqVersion = revision["requirementVersion"] as number;
      const group = revisionsByRequirement.get(reqVersion) ?? [];
      group.push(revision);
      revisionsByRequirement.set(reqVersion, group);
    }
    const expectedSupplements: Record<string, unknown>[] = [];
    for (const group of revisionsByRequirement.values()) {
      group.sort((a, b) => (a["revision"] as number) - (b["revision"] as number));
      for (let index = 0; index < group.length; index += 1) {
        const revision = group[index]!;
        if (revision["revision"] !== index + 1) return false;
        if (index === 0) {
          if (revision["previousPlanVersion"] !== null) return false;
        } else {
          const previous = group[index - 1]!;
          if (revision["previousPlanVersion"] !== previous["verificationPlanVersion"]) return false;
          if (
            !(previous["caseIds"] as readonly string[]).every((id) =>
              (revision["caseIds"] as readonly string[]).includes(id),
            )
          ) {
            return false;
          }
          if ((revision["revision"] as number) > 1) {
            expectedSupplements.push({
              verificationPlanVersion: revision["verificationPlanVersion"],
              previousPlanVersion: revision["previousPlanVersion"],
              reason: revision["changeReason"],
              preservedCaseCount: (revision["caseIds"] as readonly string[]).length - (revision["addedCaseIds"] as readonly string[]).length,
              addedCaseIds: revision["addedCaseIds"],
            });
          }
        }
      }
    }
    const currentRevisions = revisionsByRequirement.get(value["requirementVersion"] as number) ?? [];
    const currentLatestPlan = currentRevisions.at(-1)?.["verificationPlanVersion"];
    if (currentLatestPlan !== value["verificationPlanVersion"]) return false;
    const supplementRecords = value["supplementRecords"] as readonly Record<string, unknown>[];
    if (JSON.stringify(supplementRecords) !== JSON.stringify(expectedSupplements)) return false;
    if (value["developerReworkRounds"] !== (value["usage"] as { developerReworkRounds: number }).developerReworkRounds) return false;
  } else if (isAuthorization(finalAuth) && finalAuth.authorized === true) {
    return false;
  }
  return true;
}

function resolveV02CReportPath(reportRef: string, evidenceBaseDir: string): string {
  const trimmed = reportRef.trim();
  if (SAFE_RUN_ID_PATTERN.test(trimmed)) {
    return path.join(path.resolve(evidenceBaseDir), trimmed, "report.json");
  }
  if (trimmed.endsWith(".json")) {
    if (isSafeRelativePosixPath(trimmed)) {
      const segments = trimmed.split("/");
      const idSegment = segments[0];
      if (segments.length === 2 && idSegment !== undefined && SAFE_RUN_ID_PATTERN.test(idSegment) && segments[1] === "report.json") {
        return resolveEvidencePath(evidenceBaseDir, trimmed);
      }
    }
    if (trimmed.startsWith("v02c-") && (trimmed.includes("..") || trimmed.includes("\\"))) {
      throw new Error(`Unsafe V02-C report path rejected: ${redactText(trimmed)}`);
    }
    return path.resolve(trimmed);
  }
  throw new Error(`Invalid V02-C report reference format: ${redactText(trimmed)}`);
}

export async function readV02CReport(
  reportRef: string,
  evidenceBaseDir: string = getDefaultEvidenceBaseDir(),
  expectedSha256?: string,
): Promise<V02CFourRoleReport> {
  const abs = resolveV02CReportPath(reportRef, evidenceBaseDir);
  const raw = await readFile(abs);
  if (expectedSha256 !== undefined && createHash("sha256").update(raw).digest("hex") !== expectedSha256) {
    throw new Error(`V02-C report digest mismatch: ${redactText(reportRef)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8")) as unknown;
  } catch {
    throw new Error(`V02-C report is not valid JSON: ${redactText(reportRef)}`);
  }
  if (!isV02CFourRoleReport(parsed)) {
    throw new Error(`File is not a valid SoloForge V02-C FourRoleReport: ${redactText(reportRef)}`);
  }
  return parsed;
}

export async function listV02CReportIds(evidenceBaseDir: string): Promise<readonly string[]> {
  let entries: string[];
  try {
    entries = await readdir(evidenceBaseDir);
  } catch {
    return [];
  }
  const reportIds: string[] = [];
  for (const name of entries.filter((item) => item.startsWith("v02c-") && isSafeRunId(item)).sort()) {
    try {
      await readV02CReport(name, evidenceBaseDir);
      reportIds.push(name);
    } catch {
      // Internal V02-C stage directories share the prefix but are not aggregate reports.
    }
  }
  return reportIds;
}
