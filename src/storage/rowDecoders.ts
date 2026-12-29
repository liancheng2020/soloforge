import { type SQLOutputValue } from "node:sqlite";
import {
  isAttemptStatus, isCandidateStatus, isEvidenceType, isNodeRole, isNodeStatus, isNodeType,
  isTaskStatus, isWorkflowMode, type CandidateRecord, type EventProcessingResult,
  type EvidenceRecord, type ExecutionAttemptRecord, type ExecutionNodeRecord,
  type NodeDependencyRecord, type OrchestrationEventRecord, type OrchestrationEventType,
  type RequirementVersionRecord, type TaskRecord, type WorkspaceLeaseRecord,
} from "./stateTypes.js";
import {
  BUDGET_ENFORCEMENT_MODES, LEDGER_SETTLEMENT_STATUSES, type BudgetEnforcementMode,
  type LedgerSettlementStatus, type V02CDecisionOption, type V02CDecisionRecord,
  type V02CDecisionStatus, type V02CDisagreementCategory, type V02CDisagreementRecord,
  type V02CFailureObservation, type V02CPlanRevisionRecord, type V02CUsageLedgerEntry,
} from "../orchestration/fourRole/types.js";
import {
  COST_BASES, isBillingMode, isExecutionMode, isModelVerificationStatus,
  isNumberedAcceptanceCriterion, isRecord, isUsageDataSource, type AgentRole, type BillingMode,
  type CandidateDigestVersion, type CostBasis, type ModelVerificationStatus,
  type NumberedAcceptanceCriterion, type UsageDataSource,
} from "../types.js";

export class TaskRowError extends Error {
  constructor() { super("Stored task row is invalid."); }
}

export type SqlRow = Record<string, SQLOutputValue>;

export function asString(row: SqlRow, key: string): string {
  const val = row[key];
  if (typeof val !== "string") {
    throw new Error(`StateStore schema mismatch: expected string for column "${key}".`);
  }
  return val;
}

export function asNullableString(row: SqlRow, key: string): string | null {
  const val = row[key];
  if (val === null || val === undefined) {
    return null;
  }
  if (typeof val !== "string") {
    throw new Error(`StateStore schema mismatch: expected string|null for column "${key}".`);
  }
  return val;
}

export function asNumber(row: SqlRow, key: string): number {
  const val = row[key];
  if (typeof val === "number" && Number.isFinite(val)) {
    return val;
  }
  if (typeof val === "bigint") {
    return Number(val);
  }
  throw new Error(`StateStore schema mismatch: expected number for column "${key}".`);
}

export function asNullableNumber(row: SqlRow, key: string): number | null {
  const val = row[key];
  if (val === null || val === undefined) {
    return null;
  }
  if (typeof val === "number" && Number.isFinite(val)) {
    return val;
  }
  if (typeof val === "bigint") {
    return Number(val);
  }
  throw new Error(`StateStore schema mismatch: expected number|null for column "${key}".`);
}

function asBooleanInt(row: SqlRow, key: string): boolean {
  const val = asNumber(row, key);
  return val !== 0;
}

function asNullableBooleanInt(row: SqlRow, key: string): boolean | null {
  const val = asNullableNumber(row, key);
  if (val === null) {
    return null;
  }
  return val !== 0;
}

function parseJsonRecord(raw: string, column: string): Readonly<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`StateStore corrupted JSON in column "${column}".`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`StateStore expected JSON object in column "${column}".`);
  }
  return parsed;
}

function parseJsonStringRecord(
  raw: string,
  column: string,
): Readonly<Record<string, string | null>> {
  const rec = parseJsonRecord(raw, column);
  const out: Record<string, string | null> = {};
  for (const [key, val] of Object.entries(rec)) {
    if (val === null || typeof val === "string") {
      out[key] = val;
    } else if (key === "participant" && column === "artifact_refs_json") {
      // A non-string receipt is unusable. Keep other evidence readable for inspection.
      out[key] = null;
    } else {
      throw new Error(`StateStore expected string|null map in column "${column}".`);
    }
  }
  return out;
}

function parseJsonStringArray(raw: string, column: string): readonly string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`StateStore corrupted JSON array in column "${column}".`);
  }
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
    throw new Error(`StateStore expected string[] in column "${column}".`);
  }
  return parsed;
}

function parseCriteriaArray(raw: string): readonly NumberedAcceptanceCriterion[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("StateStore corrupted acceptance_criteria_json.");
  }
  if (!Array.isArray(parsed) || !parsed.every((item) => isNumberedAcceptanceCriterion(item))) {
    throw new Error("StateStore invalid acceptance_criteria_json entry.");
  }
  return parsed;
}

export function parseTaskRow(row: SqlRow): TaskRecord {
  const workflowMode = asString(row, "workflow_mode");
  const status = asString(row, "status");
  if (!isWorkflowMode(workflowMode)) {
    throw new Error(`StateStore invalid task workflow_mode: ${workflowMode}`);
  }
  if (!isTaskStatus(status)) {
    throw new Error(`StateStore invalid task status: ${status}`);
  }
  return {
    taskId: asString(row, "task_id"),
    collabId: asNullableString(row, "collab_id"),
    workflowMode,
    workspaceKey: asString(row, "workspace_key"),
    baselineRef: asString(row, "baseline_ref"),
    currentRequirementVersion: asNumber(row, "current_requirement_version"),
    status,
    stateVersion: asNumber(row, "state_version"),
    configSnapshot: parseJsonRecord(asString(row, "config_snapshot_json"), "config_snapshot_json"),
    evidenceDir: asString(row, "evidence_dir"),
    statusReason: asNullableString(row, "status_reason"),
    failureCode: asNullableString(row, "failure_code"),
    createdAt: asString(row, "created_at"),
    updatedAt: asString(row, "updated_at"),
  };
}

export function parseRequirementVersionRow(row: SqlRow): RequirementVersionRecord {
  const statusRaw = asString(row, "status");
  if (
    statusRaw !== "draft" &&
    statusRaw !== "frozen" &&
    statusRaw !== "superseded" &&
    statusRaw !== "needs_clarification"
  ) {
    throw new Error(`StateStore invalid requirement version status: ${statusRaw}`);
  }
  return {
    id: asNumber(row, "id"),
    taskId: asString(row, "task_id"),
    version: asNumber(row, "version"),
    status: statusRaw,
    rawRequirement: asString(row, "raw_requirement"),
    frozenRequirementSummary: asNullableString(row, "frozen_requirement_summary"),
    acceptanceCriteria: parseCriteriaArray(asString(row, "acceptance_criteria_json")),
    requirementDigest: asNullableString(row, "requirement_digest"),
    sourceDesignId: asNullableString(row, "source_design_id"),
    sourceReportPath: asNullableString(row, "source_report_path"),
    parentVersion: asNullableNumber(row, "parent_version"),
    createdAt: asString(row, "created_at"),
    frozenAt: asNullableString(row, "frozen_at"),
  };
}

export function parseNodeRow(row: SqlRow): ExecutionNodeRecord {
  const nodeType = asString(row, "node_type");
  const role = asString(row, "role");
  const status = asString(row, "status");
  if (!isNodeType(nodeType)) {
    throw new Error(`StateStore invalid node_type: ${nodeType}`);
  }
  if (!isNodeRole(role)) {
    throw new Error(`StateStore invalid role: ${role}`);
  }
  if (!isNodeStatus(status)) {
    throw new Error(`StateStore invalid node status: ${status}`);
  }
  return {
    nodeId: asString(row, "node_id"),
    taskId: asString(row, "task_id"),
    nodeKey: asString(row, "node_key"),
    nodeType,
    role,
    requirementVersion: asNumber(row, "requirement_version"),
    round: asNumber(row, "round"),
    status,
    inputVersion: asString(row, "input_version"),
    candidateId: asNullableString(row, "candidate_id"),
    candidateDigest: asNullableString(row, "candidate_digest"),
    verificationPlanVersion: asNullableString(row, "verification_plan_version"),
    dispatchDedupKey: asString(row, "dispatch_dedup_key"),
    latestAttemptNo: asNumber(row, "latest_attempt_no"),
    activeAttemptId: asNullableString(row, "active_attempt_id"),
    resultSummary: asNullableString(row, "result_summary"),
    failureCode: asNullableString(row, "failure_code"),
    createdAt: asString(row, "created_at"),
    updatedAt: asString(row, "updated_at"),
  };
}

export function parseDependencyRow(row: SqlRow): NodeDependencyRecord {
  const depType = asString(row, "dependency_type");
  const reqStatus = asString(row, "required_status");
  if (
    depType !== "requirement" &&
    depType !== "candidate" &&
    depType !== "test_plan" &&
    depType !== "verification" &&
    depType !== "gate"
  ) {
    throw new Error(`StateStore invalid dependency_type: ${depType}`);
  }
  if (!isNodeStatus(reqStatus)) {
    throw new Error(`StateStore invalid required_status: ${reqStatus}`);
  }
  return {
    id: asNumber(row, "id"),
    taskId: asString(row, "task_id"),
    nodeId: asString(row, "node_id"),
    dependsOnNodeId: asString(row, "depends_on_node_id"),
    dependencyType: depType,
    requiredStatus: reqStatus,
  };
}

export function parseAttemptRow(row: SqlRow): ExecutionAttemptRecord {
  const role = asString(row, "role");
  const execModeRaw = asString(row, "execution_mode");
  const leaseStatusRaw = asString(row, "lease_status");
  const statusRaw = asString(row, "status");
  const modelVerifRaw = asNullableString(row, "model_verification_status");
  const usageSourceRaw = asNullableString(row, "usage_source");
  const billingModeRaw = asNullableString(row, "billing_mode");

  if (!isNodeRole(role)) {
    throw new Error(`StateStore invalid attempt role: ${role}`);
  }
  if (execModeRaw !== "programmatic" && !isExecutionMode(execModeRaw)) {
    throw new Error(`StateStore invalid attempt execution_mode: ${execModeRaw}`);
  }
  if (
    leaseStatusRaw !== "active" &&
    leaseStatusRaw !== "released" &&
    leaseStatusRaw !== "expired" &&
    leaseStatusRaw !== "revoked" &&
    leaseStatusRaw !== "unconfirmed_exit"
  ) {
    throw new Error(`StateStore invalid lease_status: ${leaseStatusRaw}`);
  }
  if (!isAttemptStatus(statusRaw)) {
    throw new Error(`StateStore invalid attempt status: ${statusRaw}`);
  }
  let modelVerificationStatus: ModelVerificationStatus | null = null;
  if (modelVerifRaw !== null) {
    if (!isModelVerificationStatus(modelVerifRaw)) {
      throw new Error(`StateStore invalid model_verification_status: ${modelVerifRaw}`);
    }
    modelVerificationStatus = modelVerifRaw;
  }
  let usageSource: UsageDataSource | null = null;
  if (usageSourceRaw !== null) {
    if (!isUsageDataSource(usageSourceRaw)) {
      throw new Error(`StateStore invalid usage_source: ${usageSourceRaw}`);
    }
    usageSource = usageSourceRaw;
  }
  let billingMode: BillingMode | null = null;
  if (billingModeRaw !== null) {
    if (!isBillingMode(billingModeRaw)) {
      throw new Error(`StateStore invalid billing_mode: ${billingModeRaw}`);
    }
    billingMode = billingModeRaw;
  }

  return {
    attemptId: asString(row, "attempt_id"),
    taskId: asString(row, "task_id"),
    nodeId: asString(row, "node_id"),
    attemptNo: asNumber(row, "attempt_no"),
    requirementVersion: asNumber(row, "requirement_version"),
    round: asNumber(row, "round"),
    role,
    executorKind: asString(row, "executor_kind"),
    executionMode: execModeRaw,
    leaseToken: asString(row, "lease_token"),
    holderPid: asNullableNumber(row, "holder_pid"),
    childPid: asNullableNumber(row, "child_pid"),
    leaseExpiresAt: asString(row, "lease_expires_at"),
    leaseStatus: leaseStatusRaw,
    inputVersion: asString(row, "input_version"),
    status: statusRaw,
    completionFingerprint: asNullableString(row, "completion_fingerprint"),
    cliVersion: asNullableString(row, "cli_version"),
    requestedModel: asNullableString(row, "requested_model"),
    returnedModel: asNullableString(row, "returned_model"),
    verifiedUpstreamModel: asNullableString(row, "verified_upstream_model"),
    modelVerificationStatus,
    usageSource,
    billingMode,
    cliLaunchCount: asNullableNumber(row, "cli_launch_count"),
    totalTokens: asNullableNumber(row, "total_tokens"),
    costUsd: asNullableNumber(row, "cost_usd"),
    exitConfirmed: asNullableBooleanInt(row, "exit_confirmed"),
    artifactSealed: asBooleanInt(row, "artifact_sealed"),
    artifactRefs: parseJsonStringRecord(asString(row, "artifact_refs_json"), "artifact_refs_json"),
    failureCode: asNullableString(row, "failure_code"),
    errorSummary: asNullableString(row, "error_summary"),
    startedAt: asString(row, "started_at"),
    finishedAt: asNullableString(row, "finished_at"),
  };
}

export function parseCandidateRow(row: SqlRow): CandidateRecord {
  const digestVer = asString(row, "candidate_digest_version");
  const status = asString(row, "status");
  if (digestVer !== "v2-canonical-json" && digestVer !== "v1-legacy") {
    throw new Error(`StateStore invalid candidate_digest_version: ${digestVer}`);
  }
  if (!isCandidateStatus(status)) {
    throw new Error(`StateStore invalid candidate status: ${status}`);
  }
  return {
    candidateId: asString(row, "candidate_id"),
    taskId: asString(row, "task_id"),
    requirementVersion: asNumber(row, "requirement_version"),
    round: asNumber(row, "round"),
    nodeId: asString(row, "node_id"),
    attemptId: asString(row, "attempt_id"),
    sourceRunId: asString(row, "source_run_id"),
    candidateDigest: asString(row, "candidate_digest"),
    candidateDigestVersion: digestVer as CandidateDigestVersion,
    diffSha256: asString(row, "diff_sha256"),
    snapshotSha256: asString(row, "snapshot_sha256"),
    changedFiles: parseJsonStringArray(asString(row, "changed_files_json"), "changed_files_json"),
    diffPath: asString(row, "diff_path"),
    reportPath: asString(row, "report_path"),
    status,
    createdAt: asString(row, "created_at"),
    sealedAt: asNullableString(row, "sealed_at"),
  };
}

export function parseEvidenceRow(row: SqlRow): EvidenceRecord {
  const evidenceType = asString(row, "evidence_type");
  if (!isEvidenceType(evidenceType)) {
    throw new Error(`StateStore invalid evidence_type: ${evidenceType}`);
  }
  return {
    evidenceId: asString(row, "evidence_id"),
    taskId: asString(row, "task_id"),
    nodeId: asNullableString(row, "node_id"),
    attemptId: asNullableString(row, "attempt_id"),
    candidateId: asNullableString(row, "candidate_id"),
    candidateDigest: asNullableString(row, "candidate_digest"),
    requirementVersion: asNumber(row, "requirement_version"),
    verificationPlanVersion: asNullableString(row, "verification_plan_version"),
    evidenceType,
    contentSha256: asString(row, "content_sha256"),
    filePath: asString(row, "file_path"),
    summary: parseJsonRecord(asString(row, "summary_json"), "summary_json"),
    valid: asBooleanInt(row, "valid"),
    createdAt: asString(row, "created_at"),
  };
}

export function parseEventRow(row: SqlRow): OrchestrationEventRecord {
  return {
    seq: asNumber(row, "seq"),
    eventId: asString(row, "event_id"),
    taskId: asString(row, "task_id"),
    requirementVersion: asNumber(row, "requirement_version"),
    nodeId: asNullableString(row, "node_id"),
    round: asNullableNumber(row, "round"),
    attemptId: asNullableString(row, "attempt_id"),
    attemptNo: asNullableNumber(row, "attempt_no"),
    leaseToken: asNullableString(row, "lease_token"),
    candidateId: asNullableString(row, "candidate_id"),
    eventType: asString(row, "event_type") as OrchestrationEventType,
    businessDedupKey: asNullableString(row, "business_dedup_key"),
    processingResult: asString(row, "processing_result") as EventProcessingResult,
    rejectionReason: asNullableString(row, "rejection_reason"),
    payload: parseJsonRecord(asString(row, "payload_json"), "payload_json"),
    createdAt: asString(row, "created_at"),
  };
}

export function parseWorkspaceLeaseRow(row: SqlRow): WorkspaceLeaseRecord {
  const statusRaw = asString(row, "status");
  if (
    statusRaw !== "active" &&
    statusRaw !== "blocked_unconfirmed_exit" &&
    statusRaw !== "waiting_decision"
  ) {
    throw new Error(`StateStore invalid workspace_lease status: ${statusRaw}`);
  }
  return {
    workspaceKey: asString(row, "workspace_key"),
    taskId: asString(row, "task_id"),
    nodeId: asNullableString(row, "node_id"),
    attemptId: asNullableString(row, "attempt_id"),
    leaseToken: asString(row, "lease_token"),
    holderPid: asNumber(row, "holder_pid"),
    childPid: asNullableNumber(row, "child_pid"),
    status: statusRaw,
    acquiredAt: asString(row, "acquired_at"),
    expiresAt: asString(row, "expires_at"),
    updatedAt: asString(row, "updated_at"),
    reason: asString(row, "reason"),
  };
}

function parseJsonUnknown(raw: string, column: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new Error(`StateStore schema mismatch: invalid JSON in column "${column}".`);
  }
}

function parseJsonStringList(raw: string, column: string): readonly string[] {
  const value = parseJsonUnknown(raw, column);
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new Error(`StateStore schema mismatch: expected string array in column "${column}".`);
  }
  return value;
}

function parseDecisionOptions(raw: string): readonly V02CDecisionOption[] {
  const value = parseJsonUnknown(raw, "options_json");
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("StateStore schema mismatch: v02c decision options_json must be a non-empty array.");
  }
  const options: V02CDecisionOption[] = [];
  for (const item of value) {
    if (!isRecord(item)) {
      throw new Error("StateStore schema mismatch: invalid v02c decision option.");
    }
    const option = item["option"];
    const label = item["label"];
    const impact = item["impact"];
    const recommended = item["recommended"];
    if (
      typeof option !== "string" ||
      option.length === 0 ||
      typeof label !== "string" ||
      typeof impact !== "string" ||
      typeof recommended !== "boolean"
    ) {
      throw new Error("StateStore schema mismatch: v02c decision option is missing required fields.");
    }
    const rawChange = item["requirementChange"];
    if (rawChange === undefined) {
      options.push({ option, label, impact, recommended });
      continue;
    }
    if (!isRecord(rawChange)) {
      throw new Error("StateStore schema mismatch: invalid v02c requirementChange.");
    }
    const reason = rawChange["reason"];
    const rawRequirementSuffix = rawChange["rawRequirementSuffix"];
    const frozenRequirementSummary = rawChange["frozenRequirementSummary"];
    const rawCriteria = rawChange["acceptanceCriteria"];
    if (
      typeof reason !== "string" ||
      typeof rawRequirementSuffix !== "string" ||
      typeof frozenRequirementSummary !== "string" ||
      !Array.isArray(rawCriteria) ||
      !rawCriteria.every((criterion) => isNumberedAcceptanceCriterion(criterion))
    ) {
      throw new Error("StateStore schema mismatch: invalid v02c requirementChange fields.");
    }
    options.push({
      option,
      label,
      impact,
      recommended,
      requirementChange: {
        reason,
        rawRequirementSuffix,
        frozenRequirementSummary,
        acceptanceCriteria: rawCriteria,
      },
    });
  }
  return options;
}

function isDecisionSourceRole(value: string): value is AgentRole {
  return value === "designer" || value === "tester" || value === "developer" || value === "reviewer";
}

export function parseV02CDecisionRow(row: SqlRow): V02CDecisionRecord {
  const status = asString(row, "status");
  if (status !== "pending" && status !== "resolved" && status !== "expired" && status !== "cancelled") {
    throw new Error(`StateStore invalid v02c decision status: ${status}`);
  }
  const sourceRoleRaw = asNullableString(row, "source_role");
  if (sourceRoleRaw !== null && !isDecisionSourceRole(sourceRoleRaw)) {
    throw new Error(`StateStore invalid v02c decision source_role: ${sourceRoleRaw}`);
  }
  const stageTypeRaw = asNullableString(row, "stage_type");
  if (stageTypeRaw !== null && !isNodeType(stageTypeRaw)) {
    throw new Error(`StateStore invalid v02c decision stage_type: ${stageTypeRaw}`);
  }
  const roundRaw = asNullableNumber(row, "round");
  if (roundRaw !== null && (!Number.isInteger(roundRaw) || roundRaw < 1)) {
    throw new Error(`StateStore invalid v02c decision round: ${String(roundRaw)}`);
  }
  return {
    decisionId: asString(row, "decision_id"),
    taskId: asString(row, "task_id"),
    issueKey: asString(row, "issue_key"),
    sourceRole: sourceRoleRaw,
    stageType: stageTypeRaw,
    round: roundRaw,
    nodeId: asNullableString(row, "node_id"),
    attemptId: asNullableString(row, "attempt_id"),
    requirementVersion: asNumber(row, "requirement_version"),
    candidateId: asNullableString(row, "candidate_id"),
    status: status as V02CDecisionStatus,
    question: asString(row, "question"),
    description: asString(row, "description"),
    options: parseDecisionOptions(asString(row, "options_json")),
    recommendedOption: asString(row, "recommended_option"),
    evidenceRefs: parseJsonStringList(asString(row, "evidence_refs_json"), "evidence_refs_json"),
    createdAt: asString(row, "created_at"),
    expiresAt: asString(row, "expires_at"),
    resolvedAt: asNullableString(row, "resolved_at"),
    chosenOption: asNullableString(row, "chosen_option"),
    userNote: asNullableString(row, "user_note"),
    finalDecisionSummary: asNullableString(row, "final_decision_summary"),
    resultingRequirementVersion: asNullableNumber(row, "resulting_requirement_version"),
    statusReason: asNullableString(row, "status_reason"),
  };
}

const COST_BASIS_SET = new Set<string>(COST_BASES);
const BUDGET_MODE_SET = new Set<string>(BUDGET_ENFORCEMENT_MODES);
const LEDGER_SETTLEMENT_STATUS_SET = new Set<string>(LEDGER_SETTLEMENT_STATUSES);
const TRUSTED_SETTLEMENT_COST_SOURCES = new Set<string>(["verified_actual", "cli_reported"]);

function isValidCostSource(value: string): value is CostBasis | UsageDataSource {
  return COST_BASIS_SET.has(value) || isUsageDataSource(value);
}

export function isTrustedSettlementCostSource(value: string | null | undefined): boolean {
  return typeof value === "string" && TRUSTED_SETTLEMENT_COST_SOURCES.has(value);
}

export function isBudgetEnforcementMode(value: string): value is BudgetEnforcementMode {
  return BUDGET_MODE_SET.has(value);
}

function isLedgerSettlementStatus(value: string): value is LedgerSettlementStatus {
  return LEDGER_SETTLEMENT_STATUS_SET.has(value);
}

export function normalizeOptionalNonNegativeInt(value: number | null | undefined, label: string): number | null {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`StateStore invalid ${label}: expected non-negative safe integer or null.`);
  }
  return value;
}

export function normalizeOptionalNonNegativeUsd(value: number | null | undefined, label: string): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`StateStore invalid ${label}: expected non-negative finite USD amount or null.`);
  }
  return Math.round(value * 1_000_000) / 1_000_000;
}

export class InvalidUsageRowError extends Error {
  constructor() {
    super("Invalid persisted usage ledger row. Inspect the original task ledger.");
  }
}

export function readUsageRows<T>(read: () => T): T {
  try { return read(); }
  catch (error) {
    // node:sqlite rejects 64-bit integers outside the safe range before the row decoder runs.
    if (error instanceof RangeError && "code" in error && error.code === "ERR_OUT_OF_RANGE") {
      throw new InvalidUsageRowError();
    }
    throw error;
  }
}

export function parseV02CUsageRow(row: SqlRow): V02CUsageLedgerEntry {
  // Keep raw column values out of diagnostics. Database read errors remain distinct.
  try {
    const entry = decodeV02CUsageRow(row);
    for (const value of [entry.units, entry.cliLaunches, entry.modelApiRequests, entry.logicalRound, entry.elapsedMs,
      entry.inputTokens, entry.outputTokens, entry.cacheReadTokens, entry.cacheCreationTokens, entry.totalTokens]) {
      if (value !== null && (!Number.isSafeInteger(value) || value < 0)) throw new InvalidUsageRowError();
    }
    for (const value of [entry.reservedCostUsd, entry.settledCostUsd]) {
      if (value !== null && (value < 0 || !Number.isSafeInteger(Math.round(value * 1_000_000)))) throw new InvalidUsageRowError();
    }
    for (const flag of [row["unknown_cost"], row["safe_retry"]]) {
      if (flag !== 0 && flag !== 1) throw new InvalidUsageRowError();
    }
    if (row["settlement_status"] == null && (row["cli_launches"] != null || entry.reservedCostUsd !== null ||
        entry.settledCostUsd !== null || entry.costSource !== null)) throw new InvalidUsageRowError();
    return entry;
  } catch { throw new InvalidUsageRowError(); }
}

function decodeV02CUsageRow(row: SqlRow): V02CUsageLedgerEntry {
  const category = asString(row, "category");
  if (category !== "role_start" && category !== "programmatic_verify") {
    throw new Error(`StateStore invalid v02c usage category: ${category}`);
  }
  const roleRaw = asNullableString(row, "role");
  if (roleRaw !== null && !isNodeRole(roleRaw)) {
    throw new Error(`StateStore invalid v02c usage role: ${roleRaw}`);
  }
  const modelVerificationStatusRaw = asNullableString(row, "model_verification_status");
  if (modelVerificationStatusRaw !== null && !isModelVerificationStatus(modelVerificationStatusRaw)) {
    throw new Error(`StateStore invalid v02c usage model_verification_status: ${modelVerificationStatusRaw}`);
  }
  const usageSourceRaw = asNullableString(row, "usage_source");
  if (usageSourceRaw !== null && !isUsageDataSource(usageSourceRaw)) {
    throw new Error(`StateStore invalid v02c usage usage_source: ${usageSourceRaw}`);
  }
  const billingModeRaw = asNullableString(row, "billing_mode");
  if (billingModeRaw !== null && !isBillingMode(billingModeRaw)) {
    throw new Error(`StateStore invalid v02c usage billing_mode: ${billingModeRaw}`);
  }
  const costSourceRaw = asNullableString(row, "cost_source");
  if (costSourceRaw !== null && !isValidCostSource(costSourceRaw)) {
    throw new Error(`StateStore invalid v02c usage cost_source: ${costSourceRaw}`);
  }
  const finishedAt = asNullableString(row, "finished_at");
  const settlementStatusRaw = asNullableString(row, "settlement_status");
  let settlementStatus: LedgerSettlementStatus;
  if (settlementStatusRaw === null) {
    settlementStatus = finishedAt !== null ? "settled" : "reserved";
  } else if (isLedgerSettlementStatus(settlementStatusRaw)) {
    settlementStatus = settlementStatusRaw;
  } else {
    throw new Error(`StateStore invalid v02c usage settlement_status: ${settlementStatusRaw}`);
  }
  const rawCliLaunches = asNullableNumber(row, "cli_launches");
  const cliLaunches =
    rawCliLaunches !== null ? rawCliLaunches : category === "programmatic_verify" ? 0 : null;
  const settledCostUsd = asNullableNumber(row, "settled_cost_usd");
  const reservedCostUsd = asNullableNumber(row, "reserved_cost_usd");
  const unknownCost = asBooleanInt(row, "unknown_cost");
  return {
    quotaKey: asString(row, "quota_key"),
    taskId: asString(row, "task_id"),
    nodeId: asNullableString(row, "node_id"),
    attemptId: asNullableString(row, "attempt_id"),
    role: roleRaw,
    category,
    units: asNumber(row, "units"),
    cliLaunches,
    modelApiRequests: row["model_api_requests"] === -1 ? null : asNumber(row, "model_api_requests"),
    safeRetry: asBooleanInt(row, "safe_retry"),
    logicalRound: asNullableNumber(row, "logical_round"),
    requestedModel: asNullableString(row, "requested_model"),
    returnedModel: asNullableString(row, "returned_model"),
    verifiedUpstreamModel: asNullableString(row, "verified_upstream_model"),
    modelVerificationStatus: modelVerificationStatusRaw,
    inputTokens: asNullableNumber(row, "input_tokens"),
    outputTokens: asNullableNumber(row, "output_tokens"),
    cacheReadTokens: asNullableNumber(row, "cache_read_tokens"),
    cacheCreationTokens: asNullableNumber(row, "cache_creation_tokens"),
    totalTokens: asNullableNumber(row, "total_tokens"),
    usageSource: usageSourceRaw,
    billingMode: billingModeRaw,
    costSource: costSourceRaw,
    reservedCostUsd,
    settledCostUsd,
    settlementStatus,
    startedAt: asString(row, "started_at"),
    finishedAt,
    elapsedMs: asNumber(row, "elapsed_ms"),
    unknownCost,
    createdAt: asString(row, "created_at"),
  };
}

export function parseV02CDisagreementRow(row: SqlRow): V02CDisagreementRecord {
  const category = asString(row, "category") as V02CDisagreementCategory;
  const allowed = new Set([
    "hard_check_violation",
    "implementation_defect",
    "evidence_insufficient",
    "acceptance_ambiguity",
    "environment_error",
    "tool_missing",
    "permission_denied",
    "no_progress",
    "execution_limit",
    "independence_blocked",
    "candidate_passed",
  ]);
  if (!allowed.has(category)) {
    throw new Error(`StateStore invalid v02c disagreement category: ${category}`);
  }
  return {
    decisionRecordId: asNumber(row, "id"),
    taskId: asString(row, "task_id"),
    requirementVersion: asNumber(row, "requirement_version"),
    round: asNullableNumber(row, "round"),
    nodeId: asNullableString(row, "node_id"),
    attemptId: asNullableString(row, "attempt_id"),
    candidateId: asNullableString(row, "candidate_id"),
    candidateDigest: asNullableString(row, "candidate_digest"),
    category,
    reason: asString(row, "reason"),
    criterionIds: parseJsonStringList(asString(row, "criterion_ids_json"), "criterion_ids_json"),
    evidenceRefs: parseJsonStringList(asString(row, "evidence_refs_json"), "evidence_refs_json"),
    failureSignature: asNullableString(row, "failure_signature"),
    nextAction: asString(row, "next_action"),
    createdAt: asString(row, "created_at"),
  };
}

export function parseV02CPlanRevisionRow(row: SqlRow): V02CPlanRevisionRecord {
  return {
    id: asNumber(row, "id"),
    taskId: asString(row, "task_id"),
    requirementVersion: asNumber(row, "requirement_version"),
    revision: asNumber(row, "revision"),
    verificationPlanVersion: asString(row, "verification_plan_version"),
    previousPlanVersion: asNullableString(row, "previous_plan_version"),
    planEvidenceId: asString(row, "plan_evidence_id"),
    testerSessionId: asString(row, "tester_session_id"),
    caseIds: parseJsonStringList(asString(row, "case_ids_json"), "case_ids_json"),
    addedCaseIds: parseJsonStringList(asString(row, "added_case_ids_json"), "added_case_ids_json"),
    correctedCaseIds: parseJsonStringList(asString(row, "corrected_case_ids_json"), "corrected_case_ids_json"),
    changeReason: asString(row, "change_reason"),
    requestedByDecisionId: asNullableString(row, "requested_by_decision_id"),
    createdAt: asString(row, "created_at"),
  };
}

export function parseV02CFailureObservationRow(row: SqlRow): V02CFailureObservation {
  const rawActuals = parseJsonUnknown(asString(row, "actual_results_json"), "actual_results_json");
  if (!Array.isArray(rawActuals)) {
    throw new Error("StateStore schema mismatch: actual_results_json must be an array.");
  }
  const actualResults: { caseId: string; criterionId: string; actual: string }[] = [];
  for (const item of rawActuals) {
    if (
      !isRecord(item) ||
      typeof item["caseId"] !== "string" ||
      typeof item["criterionId"] !== "string" ||
      typeof item["actual"] !== "string"
    ) {
      throw new Error("StateStore schema mismatch: invalid v02c failure actual result.");
    }
    actualResults.push({
      caseId: item["caseId"],
      criterionId: item["criterionId"],
      actual: item["actual"],
    });
  }
  return {
    id: asNumber(row, "id"),
    taskId: asString(row, "task_id"),
    requirementVersion: asNumber(row, "requirement_version"),
    developerRound: asNumber(row, "developer_round"),
    candidateId: asString(row, "candidate_id"),
    verificationPlanVersion: asString(row, "verification_plan_version"),
    verificationNodeId: asString(row, "verification_node_id"),
    verificationAttemptId: asString(row, "verification_attempt_id"),
    failureCategory: asString(row, "failure_category"),
    criteriaIds: parseJsonStringList(asString(row, "criteria_ids_json"), "criteria_ids_json"),
    actualResults,
    signature: asString(row, "signature"),
    createdAt: asString(row, "created_at"),
  };
}
