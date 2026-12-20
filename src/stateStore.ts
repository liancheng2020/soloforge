import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from "node:sqlite";
import { isPidAlive } from "./processExecutor.js";
import { redactText, redactUnknown } from "./redaction.js";
import {
  CURRENT_STATE_SCHEMA_VERSION,
  isAttemptStatus,
  isCandidateStatus,
  isEvidenceType,
  isNodeRole,
  isNodeStatus,
  isNodeType,
  isTaskStatus,
  isWorkflowMode,
  type AttemptStatus,
  type CandidateRecord,
  type CandidateStatus,
  type DependencyType,
  type EventProcessingResult,
  type EvidenceRecord,
  type ExecutionAttemptRecord,
  type ExecutionNodeRecord,
  type LeaseStatus,
  type NodeDependencyRecord,
  type NodeRole,
  type NodeStatus,
  type NodeType,
  type OrchestrationEventRecord,
  type OrchestrationEventType,
  type RequirementVersionRecord,
  type RequirementVersionStatus,
  type TaskRecord,
  type TaskStatus,
  type WorkflowMode,
  type WorkspaceLeaseRecord,
  type WorkspaceLeaseStatus,
} from "./stateTypes.js";
import {
  isBillingMode,
  isExecutionMode,
  isModelVerificationStatus,
  isNumberedAcceptanceCriterion,
  isRecord,
  isUsageDataSource,
  type BillingMode,
  type CandidateDigestVersion,
  type ExecutionMode,
  type ModelVerificationStatus,
  type NumberedAcceptanceCriterion,
  type UsageDataSource,
} from "./types.js";

type SqlRow = Record<string, SQLOutputValue>;

export interface MigrationRecord {
  readonly version: number;
  readonly name: string;
  readonly appliedAt: string;
}

export interface MigrationDefinition {
  readonly version: number;
  readonly name: string;
  readonly up: (db: DatabaseSync) => void;
}

export type AcquireWorkspaceLeaseResult =
  | {
      readonly acquired: true;
      readonly lease: WorkspaceLeaseRecord;
    }
  | {
      readonly acquired: false;
      readonly failureCode: "writer_lease_busy" | "writer_lease_blocked";
      readonly reason: string;
      readonly existingLease: WorkspaceLeaseRecord;
    };

export interface StateStoreOptions {
  readonly dbPath: string;
  readonly busyTimeoutMs?: number;
  readonly extraSecrets?: readonly string[];
}

const DEFAULT_BUSY_TIMEOUT_MS = 5_000;

const MIGRATIONS: readonly MigrationDefinition[] = [
  {
    version: 1,
    name: "v02a_initial_state_schema",
    up: (db: DatabaseSync): void => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS tasks (
          task_id TEXT PRIMARY KEY,
          collab_id TEXT UNIQUE,
          workflow_mode TEXT NOT NULL,
          workspace_key TEXT NOT NULL,
          baseline_ref TEXT NOT NULL,
          current_requirement_version INTEGER NOT NULL DEFAULT 1,
          status TEXT NOT NULL,
          state_version INTEGER NOT NULL DEFAULT 1,
          config_snapshot_json TEXT NOT NULL,
          evidence_dir TEXT NOT NULL,
          status_reason TEXT,
          failure_code TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_tasks_workspace_status
          ON tasks(workspace_key, status);
        CREATE INDEX IF NOT EXISTS idx_tasks_updated_at
          ON tasks(updated_at DESC);

        CREATE TABLE IF NOT EXISTS requirement_versions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE RESTRICT,
          version INTEGER NOT NULL,
          status TEXT NOT NULL,
          raw_requirement TEXT NOT NULL,
          frozen_requirement_summary TEXT,
          acceptance_criteria_json TEXT NOT NULL DEFAULT '[]',
          requirement_digest TEXT,
          source_design_id TEXT,
          source_report_path TEXT,
          parent_version INTEGER,
          created_at TEXT NOT NULL,
          frozen_at TEXT,
          UNIQUE(task_id, version)
        );

        CREATE TABLE IF NOT EXISTS execution_nodes (
          node_id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE RESTRICT,
          node_key TEXT NOT NULL,
          node_type TEXT NOT NULL,
          role TEXT NOT NULL,
          requirement_version INTEGER NOT NULL,
          round INTEGER NOT NULL DEFAULT 1,
          status TEXT NOT NULL,
          input_version TEXT NOT NULL,
          candidate_id TEXT,
          candidate_digest TEXT,
          verification_plan_version TEXT,
          dispatch_dedup_key TEXT NOT NULL,
          latest_attempt_no INTEGER NOT NULL DEFAULT 0,
          active_attempt_id TEXT,
          result_summary TEXT,
          failure_code TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(task_id, node_key),
          UNIQUE(task_id, dispatch_dedup_key)
        );

        CREATE INDEX IF NOT EXISTS idx_execution_nodes_task_status
          ON execution_nodes(task_id, status);

        CREATE TABLE IF NOT EXISTS node_dependencies (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE RESTRICT,
          node_id TEXT NOT NULL REFERENCES execution_nodes(node_id) ON DELETE RESTRICT,
          depends_on_node_id TEXT NOT NULL REFERENCES execution_nodes(node_id) ON DELETE RESTRICT,
          dependency_type TEXT NOT NULL,
          required_status TEXT NOT NULL DEFAULT 'completed',
          UNIQUE(node_id, depends_on_node_id)
        );

        CREATE INDEX IF NOT EXISTS idx_node_dependencies_task
          ON node_dependencies(task_id, node_id);

        CREATE TABLE IF NOT EXISTS execution_attempts (
          attempt_id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE RESTRICT,
          node_id TEXT NOT NULL REFERENCES execution_nodes(node_id) ON DELETE RESTRICT,
          attempt_no INTEGER NOT NULL,
          requirement_version INTEGER NOT NULL,
          round INTEGER NOT NULL,
          role TEXT NOT NULL,
          executor_kind TEXT NOT NULL,
          execution_mode TEXT NOT NULL,
          lease_token TEXT NOT NULL UNIQUE,
          holder_pid INTEGER,
          child_pid INTEGER,
          lease_expires_at TEXT NOT NULL,
          lease_status TEXT NOT NULL,
          input_version TEXT NOT NULL,
          status TEXT NOT NULL,
          completion_fingerprint TEXT,
          cli_version TEXT,
          requested_model TEXT,
          returned_model TEXT,
          verified_upstream_model TEXT,
          model_verification_status TEXT,
          usage_source TEXT,
          billing_mode TEXT,
          cli_launch_count INTEGER,
          total_tokens INTEGER,
          cost_usd REAL,
          exit_confirmed INTEGER,
          artifact_sealed INTEGER NOT NULL DEFAULT 0,
          artifact_refs_json TEXT NOT NULL DEFAULT '{}',
          failure_code TEXT,
          error_summary TEXT,
          started_at TEXT NOT NULL,
          finished_at TEXT,
          UNIQUE(node_id, attempt_no)
        );

        CREATE INDEX IF NOT EXISTS idx_execution_attempts_task_node
          ON execution_attempts(task_id, node_id, attempt_no);

        CREATE TABLE IF NOT EXISTS candidates (
          candidate_id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE RESTRICT,
          requirement_version INTEGER NOT NULL,
          round INTEGER NOT NULL,
          node_id TEXT NOT NULL REFERENCES execution_nodes(node_id) ON DELETE RESTRICT,
          attempt_id TEXT NOT NULL REFERENCES execution_attempts(attempt_id) ON DELETE RESTRICT,
          source_run_id TEXT NOT NULL,
          candidate_digest TEXT NOT NULL,
          candidate_digest_version TEXT NOT NULL,
          diff_sha256 TEXT NOT NULL,
          snapshot_sha256 TEXT NOT NULL,
          changed_files_json TEXT NOT NULL DEFAULT '[]',
          diff_path TEXT NOT NULL,
          report_path TEXT NOT NULL,
          status TEXT NOT NULL,
          created_at TEXT NOT NULL,
          sealed_at TEXT,
          UNIQUE(task_id, attempt_id)
        );

        CREATE INDEX IF NOT EXISTS idx_candidates_task_req_round
          ON candidates(task_id, requirement_version, round);

        CREATE TABLE IF NOT EXISTS evidences (
          evidence_id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE RESTRICT,
          node_id TEXT REFERENCES execution_nodes(node_id) ON DELETE RESTRICT,
          attempt_id TEXT REFERENCES execution_attempts(attempt_id) ON DELETE RESTRICT,
          candidate_id TEXT REFERENCES candidates(candidate_id) ON DELETE RESTRICT,
          candidate_digest TEXT,
          requirement_version INTEGER NOT NULL,
          verification_plan_version TEXT,
          evidence_type TEXT NOT NULL,
          content_sha256 TEXT NOT NULL,
          file_path TEXT NOT NULL,
          summary_json TEXT NOT NULL DEFAULT '{}',
          valid INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_evidences_task_candidate
          ON evidences(task_id, candidate_id, evidence_type);

        CREATE TABLE IF NOT EXISTS events (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          event_id TEXT NOT NULL UNIQUE,
          task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE RESTRICT,
          requirement_version INTEGER NOT NULL,
          node_id TEXT,
          round INTEGER,
          attempt_id TEXT,
          attempt_no INTEGER,
          lease_token TEXT,
          candidate_id TEXT,
          event_type TEXT NOT NULL,
          business_dedup_key TEXT,
          processing_result TEXT NOT NULL,
          rejection_reason TEXT,
          payload_json TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_events_task_seq
          ON events(task_id, seq);

        CREATE UNIQUE INDEX IF NOT EXISTS idx_events_applied_business_key
          ON events(task_id, business_dedup_key)
          WHERE processing_result = 'applied' AND business_dedup_key IS NOT NULL;

        CREATE TABLE IF NOT EXISTS workspace_leases (
          workspace_key TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE RESTRICT,
          node_id TEXT,
          attempt_id TEXT,
          lease_token TEXT NOT NULL UNIQUE,
          holder_pid INTEGER NOT NULL,
          child_pid INTEGER,
          status TEXT NOT NULL,
          acquired_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          reason TEXT NOT NULL
        );
      `);
    },
  },
];

export function getDefaultStateDbPath(evidenceBaseDir?: string): string {
  const defaultRunsDir = path.resolve(process.cwd(), ".soloforge", "runs");
  if (evidenceBaseDir === undefined) {
    return path.resolve(process.cwd(), ".soloforge", "soloforge.sqlite");
  }
  const resolvedEvidence = path.resolve(evidenceBaseDir);
  if (resolvedEvidence === defaultRunsDir) {
    return path.resolve(process.cwd(), ".soloforge", "soloforge.sqlite");
  }
  return path.join(resolvedEvidence, "soloforge.sqlite");
}

function asString(row: SqlRow, key: string): string {
  const val = row[key];
  if (typeof val !== "string") {
    throw new Error(`StateStore schema mismatch: expected string for column "${key}".`);
  }
  return val;
}

function asNullableString(row: SqlRow, key: string): string | null {
  const val = row[key];
  if (val === null || val === undefined) {
    return null;
  }
  if (typeof val !== "string") {
    throw new Error(`StateStore schema mismatch: expected string|null for column "${key}".`);
  }
  return val;
}

function asNumber(row: SqlRow, key: string): number {
  const val = row[key];
  if (typeof val === "number" && Number.isFinite(val)) {
    return val;
  }
  if (typeof val === "bigint") {
    return Number(val);
  }
  throw new Error(`StateStore schema mismatch: expected number for column "${key}".`);
}

function asNullableNumber(row: SqlRow, key: string): number | null {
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

function parseTaskRow(row: SqlRow): TaskRecord {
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

function parseRequirementVersionRow(row: SqlRow): RequirementVersionRecord {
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

function parseNodeRow(row: SqlRow): ExecutionNodeRecord {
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

function parseDependencyRow(row: SqlRow): NodeDependencyRecord {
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

function parseAttemptRow(row: SqlRow): ExecutionAttemptRecord {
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

function parseCandidateRow(row: SqlRow): CandidateRecord {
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

function parseEvidenceRow(row: SqlRow): EvidenceRecord {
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

function parseEventRow(row: SqlRow): OrchestrationEventRecord {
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

function parseWorkspaceLeaseRow(row: SqlRow): WorkspaceLeaseRecord {
  const statusRaw = asString(row, "status");
  if (statusRaw !== "active" && statusRaw !== "blocked_unconfirmed_exit") {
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

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  if (ms <= 0) {
    return;
  }
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

function isSqliteBusyError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) {
    return false;
  }
  const rec = err as { errcode?: unknown; code?: unknown; message?: unknown };
  if (rec.errcode === 5 || rec.errcode === 6) {
    return true;
  }
  if (typeof rec.message === "string" && /database is locked|database table is locked|SQLITE_BUSY/i.test(rec.message)) {
    return true;
  }
  return false;
}

export class SqliteStateStore {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly busyTimeoutMs: number;
  private readonly extraSecrets: readonly string[];
  private transactionDepth = 0;
  private closed = false;

  constructor(options: StateStoreOptions) {
    this.dbPath = options.dbPath === ":memory:" ? ":memory:" : path.resolve(options.dbPath);
    this.extraSecrets = options.extraSecrets ?? [];
    this.busyTimeoutMs = Math.max(100, Math.floor(options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS));
    if (this.dbPath !== ":memory:") {
      mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`PRAGMA foreign_keys = ON;`);
    this.db.exec(`PRAGMA busy_timeout = ${String(this.busyTimeoutMs)};`);
    if (this.dbPath !== ":memory:") {
      this.runWithBusyRetry(() => {
        this.db.exec(`PRAGMA journal_mode = WAL;`);
        this.db.exec(`PRAGMA synchronous = FULL;`);
      });
    }
    this.applyMigrations();
  }

  private runWithBusyRetry<T>(fn: () => T): T {
    const deadline = Date.now() + this.busyTimeoutMs;
    let backoffMs = 15;
    while (true) {
      try {
        return fn();
      } catch (err: unknown) {
        if (!isSqliteBusyError(err) || Date.now() >= deadline) {
          throw err;
        }
        const jitter = Math.floor(Math.random() * 15);
        sleepSync(Math.min(backoffMs + jitter, Math.max(1, deadline - Date.now())));
        backoffMs = Math.min(80, Math.floor(backoffMs * 1.5));
      }
    }
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new Error("SqliteStateStore is already closed.");
    }
  }

  close(): void {
    if (!this.closed) {
      this.db.close();
      this.closed = true;
    }
  }

  private sanitizeText(value: string): string {
    return redactText(value, this.extraSecrets);
  }

  private sanitizeNullableText(value: string | null | undefined): string | null {
    if (value === null || value === undefined) {
      return null;
    }
    return redactText(value, this.extraSecrets);
  }

  private sanitizeJson(value: unknown): string {
    return JSON.stringify(redactUnknown(value, this.extraSecrets));
  }

  private applyMigrations(): void {
    this.runInTransaction(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at TEXT NOT NULL
        );
      `);
      const userVersionRow = this.db.prepare("PRAGMA user_version").get() as SqlRow | undefined;
      const currentUserVersion =
        userVersionRow !== undefined ? asNumber(userVersionRow, "user_version") : 0;
      if (currentUserVersion > CURRENT_STATE_SCHEMA_VERSION) {
        throw new Error(
          `Unsupported SoloForge state database schema version ${String(currentUserVersion)} (max supported: ${String(CURRENT_STATE_SCHEMA_VERSION)}).`,
        );
      }
      const appliedRows = this.db
        .prepare("SELECT version FROM schema_migrations ORDER BY version ASC")
        .all() as SqlRow[];
      const appliedSet = new Set<number>(appliedRows.map((row) => asNumber(row, "version")));
      const maxApplied = appliedRows.reduce((max, row) => Math.max(max, asNumber(row, "version")), 0);
      if (maxApplied > CURRENT_STATE_SCHEMA_VERSION) {
        throw new Error(
          `State database contains newer migration version ${String(maxApplied)} than supported ${String(CURRENT_STATE_SCHEMA_VERSION)}.`,
        );
      }
      const insertMigration = this.db.prepare(
        "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
      );
      for (const migration of MIGRATIONS) {
        if (appliedSet.has(migration.version)) {
          continue;
        }
        migration.up(this.db);
        insertMigration.run(migration.version, migration.name, new Date().toISOString());
      }
      this.db.exec(`PRAGMA user_version = ${String(CURRENT_STATE_SCHEMA_VERSION)};`);
    });
  }

  getSchemaVersion(): number {
    this.ensureOpen();
    const row = this.db.prepare("PRAGMA user_version").get() as SqlRow | undefined;
    return row !== undefined ? asNumber(row, "user_version") : 0;
  }

  listAppliedMigrations(): readonly MigrationRecord[] {
    this.ensureOpen();
    const rows = this.db
      .prepare("SELECT version, name, applied_at FROM schema_migrations ORDER BY version ASC")
      .all() as SqlRow[];
    return rows.map((row) => ({
      version: asNumber(row, "version"),
      name: asString(row, "name"),
      appliedAt: asString(row, "applied_at"),
    }));
  }

  runInTransaction<T>(
    fn: () => T,
    options?: { readonly faultInjectBeforeCommit?: () => void },
  ): T {
    this.ensureOpen();
    const depth = this.transactionDepth;
    const savepointName = `sp_${String(depth)}_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
    if (depth === 0) {
      this.runWithBusyRetry(() => {
        this.db.exec("BEGIN IMMEDIATE");
      });
    } else {
      this.db.exec(`SAVEPOINT ${savepointName}`);
    }
    this.transactionDepth += 1;
    try {
      const result = fn();
      if (options?.faultInjectBeforeCommit !== undefined) {
        options.faultInjectBeforeCommit();
      }
      if (depth === 0) {
        this.db.exec("COMMIT");
      } else {
        this.db.exec(`RELEASE SAVEPOINT ${savepointName}`);
      }
      return result;
    } catch (err: unknown) {
      if (depth === 0) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // Ignore secondary rollback error if SQLite already aborted the transaction.
        }
      } else {
        try {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${savepointName}`);
          this.db.exec(`RELEASE SAVEPOINT ${savepointName}`);
        } catch {
          // Best-effort savepoint rollback.
        }
      }
      throw err;
    } finally {
      this.transactionDepth -= 1;
    }
  }

  // ---------------------------------------------------------------------------
  // Tasks
  // ---------------------------------------------------------------------------

  insertTask(input: {
    readonly taskId: string;
    readonly collabId?: string | null;
    readonly workflowMode: WorkflowMode;
    readonly workspaceKey: string;
    readonly baselineRef: string;
    readonly currentRequirementVersion: number;
    readonly status: TaskStatus;
    readonly configSnapshot: Readonly<Record<string, unknown>>;
    readonly evidenceDir: string;
    readonly statusReason?: string | null;
    readonly failureCode?: string | null;
    readonly createdAt?: string;
  }): TaskRecord {
    this.ensureOpen();
    const now = input.createdAt ?? new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO tasks (
          task_id, collab_id, workflow_mode, workspace_key, baseline_ref,
          current_requirement_version, status, state_version, config_snapshot_json,
          evidence_dir, status_reason, failure_code, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.taskId,
        input.collabId ?? null,
        input.workflowMode,
        input.workspaceKey,
        input.baselineRef,
        input.currentRequirementVersion,
        input.status,
        this.sanitizeJson(input.configSnapshot),
        input.evidenceDir,
        this.sanitizeNullableText(input.statusReason),
        input.failureCode ?? null,
        now,
        now,
      );
    const created = this.getTask(input.taskId);
    if (created === null) {
      throw new Error(`Failed to reload inserted task ${input.taskId}.`);
    }
    return created;
  }

  getTask(taskId: string): TaskRecord | null {
    this.ensureOpen();
    const row = this.db.prepare("SELECT * FROM tasks WHERE task_id = ?").get(taskId) as
      | SqlRow
      | undefined;
    return row !== undefined ? parseTaskRow(row) : null;
  }

  getTaskByCollabId(collabId: string): TaskRecord | null {
    this.ensureOpen();
    const row = this.db.prepare("SELECT * FROM tasks WHERE collab_id = ?").get(collabId) as
      | SqlRow
      | undefined;
    return row !== undefined ? parseTaskRow(row) : null;
  }

  listTasks(options?: { readonly status?: TaskStatus; readonly workspaceKey?: string }): readonly TaskRecord[] {
    this.ensureOpen();
    const conditions: string[] = [];
    const params: SQLInputValue[] = [];
    if (options?.status !== undefined) {
      conditions.push("status = ?");
      params.push(options.status);
    }
    if (options?.workspaceKey !== undefined) {
      conditions.push("workspace_key = ?");
      params.push(options.workspaceKey);
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM tasks ${whereClause} ORDER BY created_at DESC, task_id DESC`)
      .all(...params) as SqlRow[];
    return rows.map((row) => parseTaskRow(row));
  }

  updateTask(input: {
    readonly taskId: string;
    readonly expectedStateVersion: number;
    readonly status?: TaskStatus;
    readonly currentRequirementVersion?: number;
    readonly statusReason?: string | null;
    readonly failureCode?: string | null;
    readonly collabId?: string | null;
    readonly updatedAt?: string;
  }): TaskRecord {
    this.ensureOpen();
    const current = this.getTask(input.taskId);
    if (current === null) {
      throw new Error(`Task not found: ${input.taskId}`);
    }
    const nextStatus = input.status ?? current.status;
    const nextReqVersion = input.currentRequirementVersion ?? current.currentRequirementVersion;
    const nextReason =
      input.statusReason !== undefined
        ? this.sanitizeNullableText(input.statusReason)
        : current.statusReason;
    const nextFailureCode =
      input.failureCode !== undefined ? input.failureCode : current.failureCode;
    const nextCollabId = input.collabId !== undefined ? input.collabId : current.collabId;
    const updatedAt = input.updatedAt ?? new Date().toISOString();

    const res = this.db
      .prepare(
        `UPDATE tasks
         SET status = ?,
             current_requirement_version = ?,
             status_reason = ?,
             failure_code = ?,
             collab_id = ?,
             state_version = state_version + 1,
             updated_at = ?
         WHERE task_id = ? AND state_version = ?`,
      )
      .run(
        nextStatus,
        nextReqVersion,
        nextReason,
        nextFailureCode,
        nextCollabId,
        updatedAt,
        input.taskId,
        input.expectedStateVersion,
      );
    if (Number(res.changes) !== 1) {
      throw new Error(
        `Optimistic concurrency conflict updating task ${input.taskId}: expected state_version=${String(input.expectedStateVersion)}.`,
      );
    }
    const updated = this.getTask(input.taskId);
    if (updated === null) {
      throw new Error(`Failed to reload updated task ${input.taskId}.`);
    }
    return updated;
  }

  // ---------------------------------------------------------------------------
  // Requirement Versions
  // ---------------------------------------------------------------------------

  insertRequirementVersion(input: {
    readonly taskId: string;
    readonly version: number;
    readonly status: RequirementVersionStatus;
    readonly rawRequirement: string;
    readonly frozenRequirementSummary?: string | null;
    readonly acceptanceCriteria?: readonly NumberedAcceptanceCriterion[];
    readonly requirementDigest?: string | null;
    readonly sourceDesignId?: string | null;
    readonly sourceReportPath?: string | null;
    readonly parentVersion?: number | null;
    readonly createdAt?: string;
    readonly frozenAt?: string | null;
  }): RequirementVersionRecord {
    this.ensureOpen();
    const now = input.createdAt ?? new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO requirement_versions (
          task_id, version, status, raw_requirement, frozen_requirement_summary,
          acceptance_criteria_json, requirement_digest, source_design_id,
          source_report_path, parent_version, created_at, frozen_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.taskId,
        input.version,
        input.status,
        this.sanitizeText(input.rawRequirement),
        this.sanitizeNullableText(input.frozenRequirementSummary),
        this.sanitizeJson(input.acceptanceCriteria ?? []),
        input.requirementDigest ?? null,
        input.sourceDesignId ?? null,
        input.sourceReportPath ?? null,
        input.parentVersion ?? null,
        now,
        input.frozenAt ?? null,
      );
    const created = this.getRequirementVersion(input.taskId, input.version);
    if (created === null) {
      throw new Error(`Failed to reload requirement version ${input.taskId}@v${String(input.version)}.`);
    }
    return created;
  }

  getRequirementVersion(taskId: string, version: number): RequirementVersionRecord | null {
    this.ensureOpen();
    const row = this.db
      .prepare("SELECT * FROM requirement_versions WHERE task_id = ? AND version = ?")
      .get(taskId, version) as SqlRow | undefined;
    return row !== undefined ? parseRequirementVersionRow(row) : null;
  }

  listRequirementVersions(taskId: string): readonly RequirementVersionRecord[] {
    this.ensureOpen();
    const rows = this.db
      .prepare("SELECT * FROM requirement_versions WHERE task_id = ? ORDER BY version ASC")
      .all(taskId) as SqlRow[];
    return rows.map((row) => parseRequirementVersionRow(row));
  }

  updateRequirementVersion(input: {
    readonly taskId: string;
    readonly version: number;
    readonly status?: RequirementVersionStatus;
    readonly frozenRequirementSummary?: string | null;
    readonly acceptanceCriteria?: readonly NumberedAcceptanceCriterion[];
    readonly requirementDigest?: string | null;
    readonly sourceDesignId?: string | null;
    readonly sourceReportPath?: string | null;
    readonly frozenAt?: string | null;
  }): RequirementVersionRecord {
    this.ensureOpen();
    const current = this.getRequirementVersion(input.taskId, input.version);
    if (current === null) {
      throw new Error(`Requirement version not found: ${input.taskId}@v${String(input.version)}`);
    }
    this.db
      .prepare(
        `UPDATE requirement_versions
         SET status = ?,
             frozen_requirement_summary = ?,
             acceptance_criteria_json = ?,
             requirement_digest = ?,
             source_design_id = ?,
             source_report_path = ?,
             frozen_at = ?
         WHERE task_id = ? AND version = ?`,
      )
      .run(
        input.status ?? current.status,
        input.frozenRequirementSummary !== undefined
          ? this.sanitizeNullableText(input.frozenRequirementSummary)
          : current.frozenRequirementSummary,
        input.acceptanceCriteria !== undefined
          ? this.sanitizeJson(input.acceptanceCriteria)
          : JSON.stringify(current.acceptanceCriteria),
        input.requirementDigest !== undefined ? input.requirementDigest : current.requirementDigest,
        input.sourceDesignId !== undefined ? input.sourceDesignId : current.sourceDesignId,
        input.sourceReportPath !== undefined ? input.sourceReportPath : current.sourceReportPath,
        input.frozenAt !== undefined ? input.frozenAt : current.frozenAt,
        input.taskId,
        input.version,
      );
    const updated = this.getRequirementVersion(input.taskId, input.version);
    if (updated === null) {
      throw new Error(`Failed to reload requirement version ${input.taskId}@v${String(input.version)}.`);
    }
    return updated;
  }

  // ---------------------------------------------------------------------------
  // Execution Nodes & Dependencies
  // ---------------------------------------------------------------------------

  insertNode(input: {
    readonly nodeId: string;
    readonly taskId: string;
    readonly nodeKey: string;
    readonly nodeType: NodeType;
    readonly role: NodeRole;
    readonly requirementVersion: number;
    readonly round: number;
    readonly status: NodeStatus;
    readonly inputVersion: string;
    readonly candidateId?: string | null;
    readonly candidateDigest?: string | null;
    readonly verificationPlanVersion?: string | null;
    readonly dispatchDedupKey: string;
    readonly resultSummary?: string | null;
    readonly failureCode?: string | null;
    readonly createdAt?: string;
  }): ExecutionNodeRecord {
    this.ensureOpen();
    const now = input.createdAt ?? new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO execution_nodes (
          node_id, task_id, node_key, node_type, role, requirement_version, round,
          status, input_version, candidate_id, candidate_digest, verification_plan_version,
          dispatch_dedup_key, latest_attempt_no, active_attempt_id, result_summary,
          failure_code, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, ?)`,
      )
      .run(
        input.nodeId,
        input.taskId,
        input.nodeKey,
        input.nodeType,
        input.role,
        input.requirementVersion,
        input.round,
        input.status,
        input.inputVersion,
        input.candidateId ?? null,
        input.candidateDigest ?? null,
        input.verificationPlanVersion ?? null,
        input.dispatchDedupKey,
        this.sanitizeNullableText(input.resultSummary),
        input.failureCode ?? null,
        now,
        now,
      );
    const created = this.getNode(input.nodeId);
    if (created === null) {
      throw new Error(`Failed to reload execution node ${input.nodeId}.`);
    }
    return created;
  }

  getNode(nodeId: string): ExecutionNodeRecord | null {
    this.ensureOpen();
    const row = this.db.prepare("SELECT * FROM execution_nodes WHERE node_id = ?").get(nodeId) as
      | SqlRow
      | undefined;
    return row !== undefined ? parseNodeRow(row) : null;
  }

  getNodeByKey(taskId: string, nodeKey: string): ExecutionNodeRecord | null {
    this.ensureOpen();
    const row = this.db
      .prepare("SELECT * FROM execution_nodes WHERE task_id = ? AND node_key = ?")
      .get(taskId, nodeKey) as SqlRow | undefined;
    return row !== undefined ? parseNodeRow(row) : null;
  }

  getNodeByDispatchDedupKey(taskId: string, dispatchDedupKey: string): ExecutionNodeRecord | null {
    this.ensureOpen();
    const row = this.db
      .prepare("SELECT * FROM execution_nodes WHERE task_id = ? AND dispatch_dedup_key = ?")
      .get(taskId, dispatchDedupKey) as SqlRow | undefined;
    return row !== undefined ? parseNodeRow(row) : null;
  }

  listNodes(taskId: string): readonly ExecutionNodeRecord[] {
    this.ensureOpen();
    const rows = this.db
      .prepare("SELECT * FROM execution_nodes WHERE task_id = ? ORDER BY created_at ASC, node_id ASC")
      .all(taskId) as SqlRow[];
    return rows.map((row) => parseNodeRow(row));
  }

  updateNode(input: {
    readonly nodeId: string;
    readonly status?: NodeStatus;
    readonly latestAttemptNo?: number;
    readonly activeAttemptId?: string | null;
    readonly candidateId?: string | null;
    readonly candidateDigest?: string | null;
    readonly verificationPlanVersion?: string | null;
    readonly resultSummary?: string | null;
    readonly failureCode?: string | null;
    readonly updatedAt?: string;
  }): ExecutionNodeRecord {
    this.ensureOpen();
    const current = this.getNode(input.nodeId);
    if (current === null) {
      throw new Error(`Execution node not found: ${input.nodeId}`);
    }
    const updatedAt = input.updatedAt ?? new Date().toISOString();
    this.db
      .prepare(
        `UPDATE execution_nodes
         SET status = ?,
             latest_attempt_no = ?,
             active_attempt_id = ?,
             candidate_id = ?,
             candidate_digest = ?,
             verification_plan_version = ?,
             result_summary = ?,
             failure_code = ?,
             updated_at = ?
         WHERE node_id = ?`,
      )
      .run(
        input.status ?? current.status,
        input.latestAttemptNo ?? current.latestAttemptNo,
        input.activeAttemptId !== undefined ? input.activeAttemptId : current.activeAttemptId,
        input.candidateId !== undefined ? input.candidateId : current.candidateId,
        input.candidateDigest !== undefined ? input.candidateDigest : current.candidateDigest,
        input.verificationPlanVersion !== undefined
          ? input.verificationPlanVersion
          : current.verificationPlanVersion,
        input.resultSummary !== undefined
          ? this.sanitizeNullableText(input.resultSummary)
          : current.resultSummary,
        input.failureCode !== undefined ? input.failureCode : current.failureCode,
        updatedAt,
        input.nodeId,
      );
    const updated = this.getNode(input.nodeId);
    if (updated === null) {
      throw new Error(`Failed to reload execution node ${input.nodeId}.`);
    }
    return updated;
  }

  insertNodeDependency(input: {
    readonly taskId: string;
    readonly nodeId: string;
    readonly dependsOnNodeId: string;
    readonly dependencyType: DependencyType;
    readonly requiredStatus?: NodeStatus;
  }): void {
    this.ensureOpen();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO node_dependencies (
          task_id, node_id, depends_on_node_id, dependency_type, required_status
        ) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        input.taskId,
        input.nodeId,
        input.dependsOnNodeId,
        input.dependencyType,
        input.requiredStatus ?? "completed",
      );
  }

  listNodeDependencies(taskId: string): readonly NodeDependencyRecord[] {
    this.ensureOpen();
    const rows = this.db
      .prepare("SELECT * FROM node_dependencies WHERE task_id = ? ORDER BY id ASC")
      .all(taskId) as SqlRow[];
    return rows.map((row) => parseDependencyRow(row));
  }

  listDependenciesForNode(nodeId: string): readonly NodeDependencyRecord[] {
    this.ensureOpen();
    const rows = this.db
      .prepare("SELECT * FROM node_dependencies WHERE node_id = ? ORDER BY id ASC")
      .all(nodeId) as SqlRow[];
    return rows.map((row) => parseDependencyRow(row));
  }

  // ---------------------------------------------------------------------------
  // Execution Attempts
  // ---------------------------------------------------------------------------

  insertAttempt(input: {
    readonly attemptId: string;
    readonly taskId: string;
    readonly nodeId: string;
    readonly attemptNo: number;
    readonly requirementVersion: number;
    readonly round: number;
    readonly role: NodeRole;
    readonly executorKind: string;
    readonly executionMode: ExecutionMode | "programmatic";
    readonly leaseToken: string;
    readonly holderPid: number | null;
    readonly childPid?: number | null;
    readonly leaseExpiresAt: string;
    readonly leaseStatus?: LeaseStatus;
    readonly inputVersion: string;
    readonly status?: AttemptStatus;
    readonly startedAt?: string;
  }): ExecutionAttemptRecord {
    this.ensureOpen();
    const startedAt = input.startedAt ?? new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO execution_attempts (
          attempt_id, task_id, node_id, attempt_no, requirement_version, round, role,
          executor_kind, execution_mode, lease_token, holder_pid, child_pid,
          lease_expires_at, lease_status, input_version, status, artifact_sealed,
          artifact_refs_json, started_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '{}', ?)`,
      )
      .run(
        input.attemptId,
        input.taskId,
        input.nodeId,
        input.attemptNo,
        input.requirementVersion,
        input.round,
        input.role,
        input.executorKind,
        input.executionMode,
        input.leaseToken,
        input.holderPid,
        input.childPid ?? null,
        input.leaseExpiresAt,
        input.leaseStatus ?? "active",
        input.inputVersion,
        input.status ?? "running",
        startedAt,
      );
    const created = this.getAttempt(input.attemptId);
    if (created === null) {
      throw new Error(`Failed to reload execution attempt ${input.attemptId}.`);
    }
    return created;
  }

  getAttempt(attemptId: string): ExecutionAttemptRecord | null {
    this.ensureOpen();
    const row = this.db
      .prepare("SELECT * FROM execution_attempts WHERE attempt_id = ?")
      .get(attemptId) as SqlRow | undefined;
    return row !== undefined ? parseAttemptRow(row) : null;
  }

  listAttempts(taskId: string): readonly ExecutionAttemptRecord[] {
    this.ensureOpen();
    const rows = this.db
      .prepare(
        "SELECT * FROM execution_attempts WHERE task_id = ? ORDER BY started_at ASC, attempt_no ASC",
      )
      .all(taskId) as SqlRow[];
    return rows.map((row) => parseAttemptRow(row));
  }

  listAttemptsForNode(nodeId: string): readonly ExecutionAttemptRecord[] {
    this.ensureOpen();
    const rows = this.db
      .prepare("SELECT * FROM execution_attempts WHERE node_id = ? ORDER BY attempt_no ASC")
      .all(nodeId) as SqlRow[];
    return rows.map((row) => parseAttemptRow(row));
  }

  updateAttempt(input: {
    readonly attemptId: string;
    readonly status?: AttemptStatus;
    readonly leaseStatus?: LeaseStatus;
    readonly childPid?: number | null;
    readonly completionFingerprint?: string | null;
    readonly cliVersion?: string | null;
    readonly requestedModel?: string | null;
    readonly returnedModel?: string | null;
    readonly verifiedUpstreamModel?: string | null;
    readonly modelVerificationStatus?: ModelVerificationStatus | null;
    readonly usageSource?: UsageDataSource | null;
    readonly billingMode?: BillingMode | null;
    readonly cliLaunchCount?: number | null;
    readonly totalTokens?: number | null;
    readonly costUsd?: number | null;
    readonly exitConfirmed?: boolean | null;
    readonly artifactSealed?: boolean;
    readonly artifactRefs?: Readonly<Record<string, string | null>>;
    readonly failureCode?: string | null;
    readonly errorSummary?: string | null;
    readonly finishedAt?: string | null;
  }): ExecutionAttemptRecord {
    this.ensureOpen();
    const current = this.getAttempt(input.attemptId);
    if (current === null) {
      throw new Error(`Execution attempt not found: ${input.attemptId}`);
    }
    const nextExitConfirmed =
      input.exitConfirmed !== undefined ? input.exitConfirmed : current.exitConfirmed;
    const nextArtifactSealed =
      input.artifactSealed !== undefined ? input.artifactSealed : current.artifactSealed;
    this.db
      .prepare(
        `UPDATE execution_attempts
         SET status = ?,
             lease_status = ?,
             child_pid = ?,
             completion_fingerprint = ?,
             cli_version = ?,
             requested_model = ?,
             returned_model = ?,
             verified_upstream_model = ?,
             model_verification_status = ?,
             usage_source = ?,
             billing_mode = ?,
             cli_launch_count = ?,
             total_tokens = ?,
             cost_usd = ?,
             exit_confirmed = ?,
             artifact_sealed = ?,
             artifact_refs_json = ?,
             failure_code = ?,
             error_summary = ?,
             finished_at = ?
         WHERE attempt_id = ?`,
      )
      .run(
        input.status ?? current.status,
        input.leaseStatus ?? current.leaseStatus,
        input.childPid !== undefined ? input.childPid : current.childPid,
        input.completionFingerprint !== undefined
          ? input.completionFingerprint
          : current.completionFingerprint,
        input.cliVersion !== undefined ? input.cliVersion : current.cliVersion,
        input.requestedModel !== undefined ? input.requestedModel : current.requestedModel,
        input.returnedModel !== undefined ? input.returnedModel : current.returnedModel,
        input.verifiedUpstreamModel !== undefined
          ? input.verifiedUpstreamModel
          : current.verifiedUpstreamModel,
        input.modelVerificationStatus !== undefined
          ? input.modelVerificationStatus
          : current.modelVerificationStatus,
        input.usageSource !== undefined ? input.usageSource : current.usageSource,
        input.billingMode !== undefined ? input.billingMode : current.billingMode,
        input.cliLaunchCount !== undefined ? input.cliLaunchCount : current.cliLaunchCount,
        input.totalTokens !== undefined ? input.totalTokens : current.totalTokens,
        input.costUsd !== undefined ? input.costUsd : current.costUsd,
        nextExitConfirmed === null ? null : nextExitConfirmed ? 1 : 0,
        nextArtifactSealed ? 1 : 0,
        input.artifactRefs !== undefined
          ? this.sanitizeJson(input.artifactRefs)
          : JSON.stringify(current.artifactRefs),
        input.failureCode !== undefined ? input.failureCode : current.failureCode,
        input.errorSummary !== undefined
          ? this.sanitizeNullableText(input.errorSummary)
          : current.errorSummary,
        input.finishedAt !== undefined ? input.finishedAt : current.finishedAt,
        input.attemptId,
      );
    const updated = this.getAttempt(input.attemptId);
    if (updated === null) {
      throw new Error(`Failed to reload execution attempt ${input.attemptId}.`);
    }
    return updated;
  }

  // ---------------------------------------------------------------------------
  // Candidates
  // ---------------------------------------------------------------------------

  insertCandidate(input: {
    readonly candidateId: string;
    readonly taskId: string;
    readonly requirementVersion: number;
    readonly round: number;
    readonly nodeId: string;
    readonly attemptId: string;
    readonly sourceRunId: string;
    readonly candidateDigest: string;
    readonly candidateDigestVersion: CandidateDigestVersion;
    readonly diffSha256: string;
    readonly snapshotSha256: string;
    readonly changedFiles: readonly string[];
    readonly diffPath: string;
    readonly reportPath: string;
    readonly status: CandidateStatus;
    readonly createdAt?: string;
    readonly sealedAt?: string | null;
  }): CandidateRecord {
    this.ensureOpen();
    const now = input.createdAt ?? new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO candidates (
          candidate_id, task_id, requirement_version, round, node_id, attempt_id,
          source_run_id, candidate_digest, candidate_digest_version, diff_sha256,
          snapshot_sha256, changed_files_json, diff_path, report_path, status,
          created_at, sealed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.candidateId,
        input.taskId,
        input.requirementVersion,
        input.round,
        input.nodeId,
        input.attemptId,
        input.sourceRunId,
        input.candidateDigest,
        input.candidateDigestVersion,
        input.diffSha256,
        input.snapshotSha256,
        JSON.stringify(input.changedFiles),
        input.diffPath,
        input.reportPath,
        input.status,
        now,
        input.sealedAt ?? null,
      );
    const created = this.getCandidate(input.candidateId);
    if (created === null) {
      throw new Error(`Failed to reload candidate ${input.candidateId}.`);
    }
    return created;
  }

  getCandidate(candidateId: string): CandidateRecord | null {
    this.ensureOpen();
    const row = this.db
      .prepare("SELECT * FROM candidates WHERE candidate_id = ?")
      .get(candidateId) as SqlRow | undefined;
    return row !== undefined ? parseCandidateRow(row) : null;
  }

  listCandidates(taskId: string): readonly CandidateRecord[] {
    this.ensureOpen();
    const rows = this.db
      .prepare("SELECT * FROM candidates WHERE task_id = ? ORDER BY requirement_version ASC, round ASC, created_at ASC")
      .all(taskId) as SqlRow[];
    return rows.map((row) => parseCandidateRow(row));
  }

  updateCandidateStatus(
    candidateId: string,
    status: CandidateStatus,
    sealedAt?: string | null,
  ): CandidateRecord {
    this.ensureOpen();
    const current = this.getCandidate(candidateId);
    if (current === null) {
      throw new Error(`Candidate not found: ${candidateId}`);
    }
    this.db
      .prepare("UPDATE candidates SET status = ?, sealed_at = ? WHERE candidate_id = ?")
      .run(status, sealedAt !== undefined ? sealedAt : current.sealedAt, candidateId);
    const updated = this.getCandidate(candidateId);
    if (updated === null) {
      throw new Error(`Failed to reload candidate ${candidateId}.`);
    }
    return updated;
  }

  // ---------------------------------------------------------------------------
  // Evidences
  // ---------------------------------------------------------------------------

  insertEvidence(input: {
    readonly evidenceId: string;
    readonly taskId: string;
    readonly nodeId?: string | null;
    readonly attemptId?: string | null;
    readonly candidateId?: string | null;
    readonly candidateDigest?: string | null;
    readonly requirementVersion: number;
    readonly verificationPlanVersion?: string | null;
    readonly evidenceType: EvidenceRecord["evidenceType"];
    readonly contentSha256: string;
    readonly filePath: string;
    readonly summary?: Readonly<Record<string, unknown>>;
    readonly valid?: boolean;
    readonly createdAt?: string;
  }): EvidenceRecord {
    this.ensureOpen();
    const now = input.createdAt ?? new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO evidences (
          evidence_id, task_id, node_id, attempt_id, candidate_id, candidate_digest,
          requirement_version, verification_plan_version, evidence_type,
          content_sha256, file_path, summary_json, valid, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.evidenceId,
        input.taskId,
        input.nodeId ?? null,
        input.attemptId ?? null,
        input.candidateId ?? null,
        input.candidateDigest ?? null,
        input.requirementVersion,
        input.verificationPlanVersion ?? null,
        input.evidenceType,
        input.contentSha256,
        input.filePath,
        this.sanitizeJson(input.summary ?? {}),
        input.valid === false ? 0 : 1,
        now,
      );
    const created = this.getEvidence(input.evidenceId);
    if (created === null) {
      throw new Error(`Failed to reload evidence ${input.evidenceId}.`);
    }
    return created;
  }

  getEvidence(evidenceId: string): EvidenceRecord | null {
    this.ensureOpen();
    const row = this.db
      .prepare("SELECT * FROM evidences WHERE evidence_id = ?")
      .get(evidenceId) as SqlRow | undefined;
    return row !== undefined ? parseEvidenceRow(row) : null;
  }

  listEvidences(taskId: string): readonly EvidenceRecord[] {
    this.ensureOpen();
    const rows = this.db
      .prepare("SELECT * FROM evidences WHERE task_id = ? ORDER BY created_at ASC, evidence_id ASC")
      .all(taskId) as SqlRow[];
    return rows.map((row) => parseEvidenceRow(row));
  }

  invalidateEvidencesForRequirement(taskId: string, requirementVersion: number): void {
    this.ensureOpen();
    this.db
      .prepare("UPDATE evidences SET valid = 0 WHERE task_id = ? AND requirement_version = ?")
      .run(taskId, requirementVersion);
  }

  invalidateEvidencesForCandidate(taskId: string, candidateId: string): void {
    this.ensureOpen();
    this.db
      .prepare("UPDATE evidences SET valid = 0 WHERE task_id = ? AND candidate_id = ?")
      .run(taskId, candidateId);
  }

  // ---------------------------------------------------------------------------
  // Events
  // ---------------------------------------------------------------------------

  appendEvent(input: {
    readonly eventId?: string;
    readonly taskId: string;
    readonly requirementVersion: number;
    readonly nodeId?: string | null;
    readonly round?: number | null;
    readonly attemptId?: string | null;
    readonly attemptNo?: number | null;
    readonly leaseToken?: string | null;
    readonly candidateId?: string | null;
    readonly eventType: OrchestrationEventType;
    readonly businessDedupKey?: string | null;
    readonly processingResult: EventProcessingResult;
    readonly rejectionReason?: string | null;
    readonly payload?: Readonly<Record<string, unknown>>;
    readonly createdAt?: string;
  }): OrchestrationEventRecord {
    this.ensureOpen();
    const eventId = input.eventId ?? `evt-${randomUUID()}`;
    const createdAt = input.createdAt ?? new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO events (
          event_id, task_id, requirement_version, node_id, round, attempt_id,
          attempt_no, lease_token, candidate_id, event_type, business_dedup_key,
          processing_result, rejection_reason, payload_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        eventId,
        input.taskId,
        input.requirementVersion,
        input.nodeId ?? null,
        input.round ?? null,
        input.attemptId ?? null,
        input.attemptNo ?? null,
        input.leaseToken ?? null,
        input.candidateId ?? null,
        input.eventType,
        input.businessDedupKey ?? null,
        input.processingResult,
        this.sanitizeNullableText(input.rejectionReason),
        this.sanitizeJson(input.payload ?? {}),
        createdAt,
      );
    const created = this.getEventByEventId(eventId);
    if (created === null) {
      throw new Error(`Failed to reload event ${eventId}.`);
    }
    return created;
  }

  getEventByEventId(eventId: string): OrchestrationEventRecord | null {
    this.ensureOpen();
    const row = this.db.prepare("SELECT * FROM events WHERE event_id = ?").get(eventId) as
      | SqlRow
      | undefined;
    return row !== undefined ? parseEventRow(row) : null;
  }

  getAppliedEventByBusinessKey(
    taskId: string,
    businessDedupKey: string,
  ): OrchestrationEventRecord | null {
    this.ensureOpen();
    const row = this.db
      .prepare(
        `SELECT * FROM events
         WHERE task_id = ? AND business_dedup_key = ? AND processing_result = 'applied'
         LIMIT 1`,
      )
      .get(taskId, businessDedupKey) as SqlRow | undefined;
    return row !== undefined ? parseEventRow(row) : null;
  }

  listEvents(
    taskId: string,
    options?: { readonly afterSeq?: number },
  ): readonly OrchestrationEventRecord[] {
    this.ensureOpen();
    const afterSeq = options?.afterSeq ?? 0;
    const rows = this.db
      .prepare("SELECT * FROM events WHERE task_id = ? AND seq > ? ORDER BY seq ASC")
      .all(taskId, afterSeq) as SqlRow[];
    return rows.map((row) => parseEventRow(row));
  }

  // ---------------------------------------------------------------------------
  // Workspace Single-Writer Leases
  // ---------------------------------------------------------------------------

  getWorkspaceLease(workspaceKey: string): WorkspaceLeaseRecord | null {
    this.ensureOpen();
    const row = this.db
      .prepare("SELECT * FROM workspace_leases WHERE workspace_key = ?")
      .get(workspaceKey) as SqlRow | undefined;
    return row !== undefined ? parseWorkspaceLeaseRow(row) : null;
  }

  acquireWorkspaceLease(input: {
    readonly workspaceKey: string;
    readonly taskId: string;
    readonly nodeId?: string | null;
    readonly attemptId?: string | null;
    readonly holderPid?: number;
    readonly leaseTtlMs?: number;
    readonly reason?: string;
  }): AcquireWorkspaceLeaseResult {
    this.ensureOpen();
    const holderPid = input.holderPid ?? process.pid;
    const leaseTtlMs = Math.max(1_000, input.leaseTtlMs ?? 15 * 60 * 1_000);
    return this.runInTransaction<AcquireWorkspaceLeaseResult>(() => {
      const existing = this.getWorkspaceLease(input.workspaceKey);
      if (existing !== null) {
        if (existing.status === "blocked_unconfirmed_exit") {
          return {
            acquired: false,
            failureCode: "writer_lease_blocked",
            reason: `Workspace "${input.workspaceKey}" is blocked due to unconfirmed exit from task ${existing.taskId} (${existing.reason}). Manual inspection is required before starting another writer.`,
            existingLease: existing,
          };
        }
        const holderAlive = isPidAlive(existing.holderPid);
        const childAlive = existing.childPid !== null && isPidAlive(existing.childPid);
        if (holderAlive || childAlive) {
          return {
            acquired: false,
            failureCode: "writer_lease_busy",
            reason: `Workspace "${input.workspaceKey}" is actively held by task ${existing.taskId} (pid=${String(existing.holderPid)}, childPid=${String(existing.childPid)}); concurrent writers are prohibited.`,
            existingLease: existing,
          };
        }
        return {
          acquired: false,
          failureCode: "writer_lease_blocked",
          reason: `Stale active workspace lease for "${input.workspaceKey}" from task ${existing.taskId} (dead pid=${String(existing.holderPid)}) was not cleanly released; refusing automatic rerun until inspected.`,
          existingLease: existing,
        };
      }

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const expiresIso = new Date(nowMs + leaseTtlMs).toISOString();
      const leaseToken = `wlease-${randomUUID()}`;
      const reason = this.sanitizeText(
        input.reason ?? `Task ${input.taskId} holds single-writer workspace lease.`,
      );
      this.db
        .prepare(
          `INSERT INTO workspace_leases (
            workspace_key, task_id, node_id, attempt_id, lease_token,
            holder_pid, child_pid, status, acquired_at, expires_at, updated_at, reason
          ) VALUES (?, ?, ?, ?, ?, ?, NULL, 'active', ?, ?, ?, ?)`,
        )
        .run(
          input.workspaceKey,
          input.taskId,
          input.nodeId ?? null,
          input.attemptId ?? null,
          leaseToken,
          holderPid,
          nowIso,
          expiresIso,
          nowIso,
          reason,
        );
      const created = this.getWorkspaceLease(input.workspaceKey);
      if (created === null) {
        throw new Error(`Failed to reload acquired workspace lease for ${input.workspaceKey}.`);
      }
      return { acquired: true, lease: created };
    });
  }

  updateWorkspaceLease(input: {
    readonly workspaceKey: string;
    readonly leaseToken: string;
    readonly nodeId?: string | null;
    readonly attemptId?: string | null;
    readonly childPid?: number | null;
    readonly status?: WorkspaceLeaseStatus;
    readonly reason?: string;
  }): WorkspaceLeaseRecord | null {
    this.ensureOpen();
    return this.runInTransaction(() => {
      const current = this.getWorkspaceLease(input.workspaceKey);
      if (current === null || current.leaseToken !== input.leaseToken) {
        return null;
      }
      const nowIso = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE workspace_leases
           SET node_id = ?,
               attempt_id = ?,
               child_pid = ?,
               status = ?,
               updated_at = ?,
               reason = ?
           WHERE workspace_key = ? AND lease_token = ?`,
        )
        .run(
          input.nodeId !== undefined ? input.nodeId : current.nodeId,
          input.attemptId !== undefined ? input.attemptId : current.attemptId,
          input.childPid !== undefined ? input.childPid : current.childPid,
          input.status ?? current.status,
          nowIso,
          input.reason !== undefined ? this.sanitizeText(input.reason) : current.reason,
          input.workspaceKey,
          input.leaseToken,
        );
      return this.getWorkspaceLease(input.workspaceKey);
    });
  }

  releaseWorkspaceLease(workspaceKey: string, leaseToken: string): boolean {
    this.ensureOpen();
    return this.runInTransaction(() => {
      const current = this.getWorkspaceLease(workspaceKey);
      if (current === null || current.leaseToken !== leaseToken) {
        return false;
      }
      if (current.status === "blocked_unconfirmed_exit") {
        return false;
      }
      const res = this.db
        .prepare("DELETE FROM workspace_leases WHERE workspace_key = ? AND lease_token = ?")
        .run(workspaceKey, leaseToken);
      return Number(res.changes) === 1;
    });
  }

  forceMarkWorkspaceLeaseBlocked(workspaceKey: string, reason: string): WorkspaceLeaseRecord | null {
    this.ensureOpen();
    return this.runInTransaction(() => {
      const current = this.getWorkspaceLease(workspaceKey);
      if (current === null) {
        return null;
      }
      this.db
        .prepare(
          `UPDATE workspace_leases
           SET status = 'blocked_unconfirmed_exit', updated_at = ?, reason = ?
           WHERE workspace_key = ?`,
        )
        .run(new Date().toISOString(), this.sanitizeText(reason), workspaceKey);
      return this.getWorkspaceLease(workspaceKey);
    });
  }
}
