import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from "node:sqlite";
import { applyGitDeliveryMigration } from "./delivery/deliverySchema.js";
import { applyFeishuNotificationBindingMigration } from "./notifications/feishuBindingSchema.js";
import { applyDecisionNotificationOutboxMigration, hasIncompleteNotificationSchema } from "./notifications/outboxSchema.js";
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
  BUDGET_ENFORCEMENT_MODES,
  LEDGER_SETTLEMENT_STATUSES,
  type BudgetEnforcementMode,
  type LedgerSettlementStatus,
  type V02CDecisionOption,
  type V02CDecisionRecord,
  type V02CDecisionStatus,
  type V02CDisagreementCategory,
  type V02CDisagreementRecord,
  type V02CFailureObservation,
  type V02CPlanRevisionRecord,
  type V02CTaskPolicy,
  type V02CUsageLedgerEntry,
} from "./v02cTypes.js";
import {
  COST_BASES,
  isBillingMode,
  isExecutionMode,
  isModelVerificationStatus,
  isNumberedAcceptanceCriterion,
  isRecord,
  isUsageDataSource,
  type AgentRole,
  type BillingMode,
  type CandidateDigestVersion,
  type CostBasis,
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

export interface AddonMigrationRecord {
  readonly name: string;
  readonly version: number;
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
  /** Inspect an existing database without creating or migrating it. */
  readonly readOnly?: boolean;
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
  {
    version: 2,
    name: "v02c_disagreements_decisions_and_limits",
    up: (db: DatabaseSync): void => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS v02c_task_policies (
          task_id TEXT PRIMARY KEY REFERENCES tasks(task_id) ON DELETE RESTRICT,
          max_stage_ms INTEGER NOT NULL,
          max_task_ms INTEGER NOT NULL,
          max_rework_rounds INTEGER NOT NULL,
          max_role_starts INTEGER NOT NULL,
          max_safe_retries INTEGER NOT NULL,
          decision_ttl_ms INTEGER NOT NULL,
          profile_binding TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS v02c_usage_ledger (
          quota_key TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE RESTRICT,
          node_id TEXT,
          attempt_id TEXT,
          role TEXT,
          category TEXT NOT NULL,
          units INTEGER NOT NULL DEFAULT 1,
          model_api_requests INTEGER NOT NULL DEFAULT 0,
          safe_retry INTEGER NOT NULL DEFAULT 0,
          logical_round INTEGER,
          started_at TEXT NOT NULL,
          finished_at TEXT,
          elapsed_ms INTEGER NOT NULL DEFAULT 0,
          unknown_cost INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_v02c_usage_task
          ON v02c_usage_ledger(task_id, created_at, quota_key);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_v02c_usage_attempt
          ON v02c_usage_ledger(attempt_id)
          WHERE attempt_id IS NOT NULL;

        CREATE TABLE IF NOT EXISTS v02c_decisions (
          decision_id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE RESTRICT,
          issue_key TEXT NOT NULL,
          source_role TEXT,
          stage_type TEXT,
          round INTEGER,
          node_id TEXT,
          attempt_id TEXT,
          requirement_version INTEGER NOT NULL,
          candidate_id TEXT,
          status TEXT NOT NULL,
          question TEXT NOT NULL,
          description TEXT NOT NULL,
          options_json TEXT NOT NULL,
          recommended_option TEXT NOT NULL,
          evidence_refs_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          resolved_at TEXT,
          chosen_option TEXT,
          user_note TEXT,
          final_decision_summary TEXT,
          resulting_requirement_version INTEGER,
          status_reason TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_v02c_decisions_task
          ON v02c_decisions(task_id, created_at, decision_id);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_v02c_one_pending_issue
          ON v02c_decisions(task_id, issue_key)
          WHERE status = 'pending';

        CREATE TABLE IF NOT EXISTS v02c_disagreements (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE RESTRICT,
          requirement_version INTEGER NOT NULL,
          round INTEGER,
          node_id TEXT,
          attempt_id TEXT,
          candidate_id TEXT,
          candidate_digest TEXT,
          category TEXT NOT NULL,
          reason TEXT NOT NULL,
          criterion_ids_json TEXT NOT NULL DEFAULT '[]',
          evidence_refs_json TEXT NOT NULL DEFAULT '[]',
          failure_signature TEXT,
          next_action TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_v02c_disagreements_task
          ON v02c_disagreements(task_id, id);

        CREATE TABLE IF NOT EXISTS v02c_plan_revisions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE RESTRICT,
          requirement_version INTEGER NOT NULL,
          revision INTEGER NOT NULL,
          verification_plan_version TEXT NOT NULL,
          previous_plan_version TEXT,
          plan_evidence_id TEXT NOT NULL,
          tester_session_id TEXT NOT NULL,
          case_ids_json TEXT NOT NULL,
          added_case_ids_json TEXT NOT NULL,
          corrected_case_ids_json TEXT NOT NULL DEFAULT '[]',
          change_reason TEXT NOT NULL,
          requested_by_decision_id TEXT,
          created_at TEXT NOT NULL,
          UNIQUE(task_id, verification_plan_version)
        );
        CREATE INDEX IF NOT EXISTS idx_v02c_plan_revisions_task
          ON v02c_plan_revisions(task_id, requirement_version, revision);

        CREATE TABLE IF NOT EXISTS v02c_failure_observations (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE RESTRICT,
          requirement_version INTEGER NOT NULL,
          developer_round INTEGER NOT NULL,
          candidate_id TEXT NOT NULL,
          verification_plan_version TEXT NOT NULL,
          verification_node_id TEXT NOT NULL,
          verification_attempt_id TEXT NOT NULL,
          failure_category TEXT NOT NULL,
          criteria_ids_json TEXT NOT NULL,
          actual_results_json TEXT NOT NULL,
          signature TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_v02c_failures_task
          ON v02c_failure_observations(task_id, requirement_version, id);
      `);
      // Historical policies stay unbound. Never infer a frozen budget from a mutable snapshot.
      const policyColumns = new Set(
        (db.prepare("PRAGMA table_info(v02c_task_policies)").all() as SqlRow[]).map((row) => asString(row, "name")),
      );
      if (!policyColumns.has("profile_binding")) {
        db.exec("ALTER TABLE v02c_task_policies ADD COLUMN profile_binding TEXT;");
      }
      if (!policyColumns.has("budget_mode")) {
        db.exec("ALTER TABLE v02c_task_policies ADD COLUMN budget_mode TEXT;");
      }
      if (!policyColumns.has("max_budget_usd")) {
        db.exec("ALTER TABLE v02c_task_policies ADD COLUMN max_budget_usd REAL;");
      }
      if (!policyColumns.has("estimated_attempt_cost_usd")) {
        db.exec("ALTER TABLE v02c_task_policies ADD COLUMN estimated_attempt_cost_usd REAL;");
      }
      if (!policyColumns.has("hard_cap_enforced")) {
        db.exec("ALTER TABLE v02c_task_policies ADD COLUMN hard_cap_enforced INTEGER;");
      }
      if (!policyColumns.has("count_time_accepted")) {
        db.exec("ALTER TABLE v02c_task_policies ADD COLUMN count_time_accepted INTEGER;");
      }
      const usageColumns = new Set(
        (db.prepare("PRAGMA table_info(v02c_usage_ledger)").all() as SqlRow[]).map((row) => asString(row, "name")),
      );
      const additiveUsageColumns: readonly (readonly [string, string])[] = [
        ["cli_launches", "INTEGER"],
        ["requested_model", "TEXT"],
        ["returned_model", "TEXT"],
        ["verified_upstream_model", "TEXT"],
        ["model_verification_status", "TEXT"],
        ["input_tokens", "INTEGER"],
        ["output_tokens", "INTEGER"],
        ["cache_read_tokens", "INTEGER"],
        ["cache_creation_tokens", "INTEGER"],
        ["total_tokens", "INTEGER"],
        ["usage_source", "TEXT"],
        ["billing_mode", "TEXT"],
        ["cost_source", "TEXT"],
        ["reserved_cost_usd", "REAL"],
        ["settled_cost_usd", "REAL"],
        ["settlement_status", "TEXT"],
      ];
      for (const [colName, colType] of additiveUsageColumns) {
        if (!usageColumns.has(colName)) {
          db.exec(`ALTER TABLE v02c_usage_ledger ADD COLUMN ${colName} ${colType};`);
        }
      }
      const decisionColumns = new Set(
        (db.prepare("PRAGMA table_info(v02c_decisions)").all() as SqlRow[]).map((row) => asString(row, "name")),
      );
      if (!decisionColumns.has("source_role")) {
        db.exec("ALTER TABLE v02c_decisions ADD COLUMN source_role TEXT;");
      }
      if (!decisionColumns.has("stage_type")) {
        db.exec("ALTER TABLE v02c_decisions ADD COLUMN stage_type TEXT;");
      }
      if (!decisionColumns.has("round")) {
        db.exec("ALTER TABLE v02c_decisions ADD COLUMN round INTEGER;");
      }
      if (!decisionColumns.has("user_note")) {
        db.exec("ALTER TABLE v02c_decisions ADD COLUMN user_note TEXT;");
      }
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

function parseV02CDecisionRow(row: SqlRow): V02CDecisionRecord {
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

function isTrustedSettlementCostSource(value: string | null | undefined): boolean {
  return typeof value === "string" && TRUSTED_SETTLEMENT_COST_SOURCES.has(value);
}

function isBudgetEnforcementMode(value: string): value is BudgetEnforcementMode {
  return BUDGET_MODE_SET.has(value);
}

function isLedgerSettlementStatus(value: string): value is LedgerSettlementStatus {
  return LEDGER_SETTLEMENT_STATUS_SET.has(value);
}

function normalizeOptionalNonNegativeInt(value: number | null | undefined, label: string): number | null {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`StateStore invalid ${label}: expected non-negative safe integer or null.`);
  }
  return value;
}

function normalizeOptionalNonNegativeUsd(value: number | null | undefined, label: string): number | null {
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

function readUsageRows<T>(read: () => T): T {
  try { return read(); }
  catch (error) {
    // node:sqlite rejects 64-bit integers outside the safe range before the row decoder runs.
    if (error instanceof RangeError && "code" in error && error.code === "ERR_OUT_OF_RANGE") {
      throw new InvalidUsageRowError();
    }
    throw error;
  }
}

function parseV02CUsageRow(row: SqlRow): V02CUsageLedgerEntry {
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

function parseV02CDisagreementRow(row: SqlRow): V02CDisagreementRecord {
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

function parseV02CPlanRevisionRow(row: SqlRow): V02CPlanRevisionRecord {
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

function parseV02CFailureObservationRow(row: SqlRow): V02CFailureObservation {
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

export class TaskRowError extends Error {
  constructor() { super("Stored task row is invalid."); }
}

export class SqliteStateStore {
  /** A damaged outbox stays isolated for this connection, until repair and reopen. */
  readonly notificationSchemaInvalid: boolean;
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly busyTimeoutMs: number;
  private readonly extraSecrets: readonly string[];
  private transactionDepth = 0;
  private readonly afterCommitStack: Array<Array<() => void>> = [];
  private closed = false;

  constructor(options: StateStoreOptions) {
    this.dbPath = options.dbPath === ":memory:" ? ":memory:" : path.resolve(options.dbPath);
    this.extraSecrets = options.extraSecrets ?? [];
    this.busyTimeoutMs = Math.max(100, Math.floor(options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS));
    if (options.readOnly) {
      this.db = new DatabaseSync(this.dbPath, { readOnly: true });
      this.db.exec("PRAGMA query_only = ON;");
      this.notificationSchemaInvalid = hasIncompleteNotificationSchema(this.db);
      return;
    }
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
    this.notificationSchemaInvalid = this.applyMigrations();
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

  sanitizeText(value: string): string {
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

  private applyMigrations(): boolean {
    return this.runInTransaction(() => {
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
      for (const migration of MIGRATIONS.filter(
        (item) => item.version <= CURRENT_STATE_SCHEMA_VERSION,
      )) {
        if (appliedSet.has(migration.version)) {
          continue;
        }
        migration.up(this.db);
        insertMigration.run(migration.version, migration.name, new Date().toISOString());
      }
      // V02-C is an additive compatibility add-on. It is idempotent, audited separately,
      // and deliberately does not raise the historical V02-A schema version exposed to V01/V02-A callers.
      const v02cAddon = MIGRATIONS.find(
        (item) => item.version === 2 && item.name === "v02c_disagreements_decisions_and_limits",
      );
      if (v02cAddon === undefined) {
        throw new Error("Missing V02-C additive schema definition.");
      }
      v02cAddon.up(this.db);
      // V04-B2-1 additive Transactional Outbox migration: idempotent and never backfills historical decisions.
      // Check before creating indexes. Never reconstruct missing lease or delivery facts.
      const notificationSchemaInvalid = hasIncompleteNotificationSchema(this.db);
      if (!notificationSchemaInvalid) applyDecisionNotificationOutboxMigration(this.db);
      // V04-B3 additive project-level Feishu recipient binding table (disabled by default).
      applyFeishuNotificationBindingMigration(this.db);
      // V05-A additive Git delivery intent/commit/push persistence table.
      applyGitDeliveryMigration(this.db);
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS addon_migrations (
          name TEXT PRIMARY KEY,
          version INTEGER NOT NULL,
          applied_at TEXT NOT NULL
        );
      `);
      this.db
        .prepare(
          "INSERT OR IGNORE INTO addon_migrations (name, version, applied_at) VALUES (?, ?, ?)",
        )
        .run("v02c_disagreements_decisions_and_limits", 2, new Date().toISOString());
      this.db
        .prepare(
          "INSERT OR IGNORE INTO addon_migrations (name, version, applied_at) VALUES (?, ?, ?)",
        )
        .run("v04c_cost_and_budget_ledger", 1, new Date().toISOString());
      this.db.exec(`PRAGMA user_version = ${String(CURRENT_STATE_SCHEMA_VERSION)};`);
      return notificationSchemaInvalid;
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

  listAppliedAddonMigrations(): readonly AddonMigrationRecord[] {
    this.ensureOpen();
    const rows = this.db
      .prepare("SELECT name, version, applied_at FROM addon_migrations ORDER BY version ASC, name ASC")
      .all() as SqlRow[];
    return rows.map((row) => ({
      name: asString(row, "name"),
      version: asNumber(row, "version"),
      appliedAt: asString(row, "applied_at"),
    }));
  }

  /**
   * Returns true while this store connection is inside an active SQLite transaction.
   * Used by async outbox workers to ensure external calls never run while holding a write lock.
   */
  isInTransaction(): boolean {
    return this.transactionDepth > 0;
  }

  /**
   * Returns true after this store connection has been closed.
   */
  isClosed(): boolean {
    return this.closed;
  }

  /**
   * Registers a best-effort callback to run strictly AFTER the outermost SQLite transaction commits.
   * If the enclosing savepoint or transaction rolls back, the callback is discarded and never runs.
   */
  registerAfterCommit(callback: () => void): void {
    if (this.transactionDepth === 0) {
      try {
        callback();
      } catch {
        // Post-commit hooks must never break callers after durability is already established.
      }
      return;
    }
    const currentFrame = this.afterCommitStack[this.afterCommitStack.length - 1];
    if (currentFrame !== undefined) {
      currentFrame.push(callback);
    }
  }

  /**
   * Exposes this store's open SQLite connection for modular read-only queries
   * (works for both readOnly and read-write stores). Callers must not retain the connection.
   */
  withReadConnection<T>(fn: (connection: DatabaseSync) => T): T {
    this.ensureOpen();
    return fn(this.db);
  }

  runInTransaction<T>(
    fn: () => T,
    options?: { readonly faultInjectBeforeCommit?: () => void },
  ): T {
    return this.runInTransactionWithConnection(() => fn(), options);
  }

  /**
   * Runs a transaction on this store's connection so an owning aggregate can
   * write its related rows atomically without opening a second transaction.
   * Callers must not retain the supplied connection after the callback returns.
   */
  runInTransactionWithConnection<T>(
    fn: (connection: DatabaseSync) => T,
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
    this.afterCommitStack.push([]);
    let committedCallbacks: readonly (() => void)[] | null = null;
    try {
      const result = fn(this.db);
      if (options?.faultInjectBeforeCommit !== undefined) {
        options.faultInjectBeforeCommit();
      }
      if (depth === 0) {
        this.db.exec("COMMIT");
        committedCallbacks = this.afterCommitStack.pop() ?? [];
      } else {
        this.db.exec(`RELEASE SAVEPOINT ${savepointName}`);
        const popped = this.afterCommitStack.pop();
        const parent = this.afterCommitStack[this.afterCommitStack.length - 1];
        if (popped !== undefined && parent !== undefined) {
          parent.push(...popped);
        }
      }
      return result;
    } catch (err: unknown) {
      this.afterCommitStack.pop();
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
      if (committedCallbacks !== null) {
        for (const callback of committedCallbacks) {
          try {
            callback();
          } catch {
            // Post-commit listeners must never fail an already-committed transaction.
          }
        }
      }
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
    if (row === undefined) return null;
    try { return parseTaskRow(row); } catch { throw new TaskRowError(); }
  }

  // Workbench-created tasks have a dedicated ID namespace. Do not parse JSON
  // in the WHERE clause: even a corrupt snapshot must have a visible row.
  listWorkbenchRows(limit: number, cursor: { createdAt: string; taskId: string } | null) {
    this.ensureOpen();
    const rows = this.db.prepare(`
      SELECT * FROM tasks
      WHERE workflow_mode='four_role_v02c' AND task_id GLOB 'task-v03b1-*'
      ${cursor ? "AND (created_at, task_id) < (?, ?)" : ""}
      ORDER BY created_at DESC, task_id DESC LIMIT ?
    `).all(...(cursor ? [cursor.createdAt, cursor.taskId] : []), limit);
    return rows.map(row => {
      const taskId = asString(row, "task_id");
      const createdAt = asString(row, "created_at");
      try { return { taskId, createdAt, task: parseTaskRow(row) }; }
      catch { return { taskId, createdAt, task: null }; }
    });
  }

  listAllWorkbenchRows(): readonly { readonly taskId: string; readonly createdAt: string; readonly task: TaskRecord | null }[] {
    this.ensureOpen();
    const rows = this.db.prepare(`
      SELECT * FROM tasks
      WHERE workflow_mode='four_role_v02c' AND task_id GLOB 'task-v03b1-*'
      ORDER BY created_at DESC, task_id DESC
    `).all() as SqlRow[];
    return rows.map((row) => {
      const taskId = asString(row, "task_id");
      const createdAt = asString(row, "created_at");
      try { return { taskId, createdAt, task: parseTaskRow(row) }; }
      catch { return { taskId, createdAt, task: null }; }
    });
  }

  findRepositoryOwner(
    identity: { readonly device: string; readonly inode: string; readonly birthtimeNs: string },
    taskId: string,
  ): string | null {
    this.ensureOpen();
    // SQLite insertion order resolves ties between simultaneous read-only
    // requests. Never let an older task preempt an already running developer.
    const owner = this.db.prepare(`
      SELECT t.task_id FROM tasks t
      WHERE t.task_id <> ? AND t.status IN ('queued','running','waiting_decision','cancelling','needs_inspection')
        AND json_valid(t.config_snapshot_json)
        AND json_extract(t.config_snapshot_json, '$.v03cPractice.repositoryIdentity.commonDir.device') = ?
        AND json_extract(t.config_snapshot_json, '$.v03cPractice.repositoryIdentity.commonDir.inode') = ?
        AND json_extract(t.config_snapshot_json, '$.v03cPractice.repositoryIdentity.commonDir.birthtimeNs') = ?
        AND (t.rowid < (SELECT rowid FROM tasks WHERE task_id = ?)
          OR EXISTS (SELECT 1 FROM execution_attempts a WHERE a.task_id = t.task_id AND a.role = 'developer' AND a.status = 'running'))
      ORDER BY t.rowid LIMIT 1
    `).get(taskId, identity.device, identity.inode, identity.birthtimeNs, taskId) as SqlRow | undefined;
    return owner ? asString(owner, "task_id") : null;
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

  getTaskCreationEvent(taskId: string): OrchestrationEventRecord | null {
    this.ensureOpen();
    const row = this.db
      .prepare("SELECT * FROM events WHERE task_id = ? AND event_type = 'task_created' ORDER BY seq LIMIT 1")
      .get(taskId) as SqlRow | undefined;
    return row === undefined ? null : parseEventRow(row);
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
        if (existing.status === "waiting_decision") {
          if (existing.taskId !== input.taskId) {
            return {
              acquired: false,
              failureCode: "writer_lease_busy",
              reason: `Workspace "${input.workspaceKey}" is reserved by waiting task ${existing.taskId}; the repository mutex remains held while its compute slot is released.`,
              existingLease: existing,
            };
          }
          const nowMs = Date.now();
          const nowIso = new Date(nowMs).toISOString();
          const expiresIso = new Date(nowMs + leaseTtlMs).toISOString();
          const leaseToken = `wlease-${randomUUID()}`;
          this.db
            .prepare(
              `UPDATE workspace_leases
               SET node_id = ?, attempt_id = ?, lease_token = ?, holder_pid = ?, child_pid = NULL,
                   status = 'active', acquired_at = ?, expires_at = ?, updated_at = ?, reason = ?
               WHERE workspace_key = ? AND task_id = ? AND status = 'waiting_decision'`,
            )
            .run(
              input.nodeId ?? null,
              input.attemptId ?? null,
              leaseToken,
              holderPid,
              nowIso,
              expiresIso,
              nowIso,
              this.sanitizeText(
                input.reason ?? `Task ${input.taskId} reclaimed its waiting workspace reservation.`,
              ),
              input.workspaceKey,
              input.taskId,
            );
          const reclaimed = this.getWorkspaceLease(input.workspaceKey);
          if (reclaimed === null || reclaimed.status !== "active") {
            throw new Error(`Failed to reclaim waiting workspace lease for ${input.workspaceKey}.`);
          }
          return { acquired: true, lease: reclaimed };
        }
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

  // ---------------------------------------------------------------------------
  // V02-C policies, usage ledger, decisions, plan revisions and failure traces
  // ---------------------------------------------------------------------------

  upsertV02CTaskPolicy(input: {
    readonly profileBinding: string;
    readonly taskId: string;
    readonly maxStageMs: number;
    readonly maxTaskMs: number;
    readonly maxReworkRounds: number;
    readonly maxRoleStarts: number;
    readonly maxSafeRetries: number;
    readonly decisionTtlMs: number;
    readonly budgetMode?: BudgetEnforcementMode;
    readonly maxBudgetUsd?: number | null;
    readonly estimatedAttemptCostUsd?: number | null;
    readonly hardCapEnforced?: boolean;
    readonly countAndTimeLimitsAccepted?: boolean | null;
    readonly createdAt?: string;
  }): V02CTaskPolicy {
    this.ensureOpen();
    const existing = this.readBudgetPolicy(input.taskId, true);
    const now = new Date().toISOString();
    const createdAt = input.createdAt ?? existing?.createdAt ?? now;
    const budgetMode: BudgetEnforcementMode = input.budgetMode ?? existing?.budgetMode ?? "count_and_time";
    if (!isBudgetEnforcementMode(budgetMode)) {
      throw new Error(`StateStore invalid budgetMode: ${String(budgetMode)}`);
    }
    const maxBudgetUsd =
      input.maxBudgetUsd !== undefined
        ? normalizeOptionalNonNegativeUsd(input.maxBudgetUsd, "max_budget_usd")
        : (existing?.maxBudgetUsd ?? null);
    const estimatedAttemptCostUsd =
      input.estimatedAttemptCostUsd !== undefined
        ? normalizeOptionalNonNegativeUsd(input.estimatedAttemptCostUsd, "estimated_attempt_cost_usd")
        : (existing?.estimatedAttemptCostUsd ?? null);
    const hardCapEnforced = input.hardCapEnforced ?? existing?.hardCapEnforced ?? false;
    const countTimeAcceptedDbVal: number | null =
      input.countAndTimeLimitsAccepted === null
        ? null
        : input.countAndTimeLimitsAccepted !== undefined
          ? (input.countAndTimeLimitsAccepted ? 1 : 0)
          : existing !== null
            ? (existing.legacyPreV04CPolicy === true ? null : (existing.countAndTimeLimitsAccepted ? 1 : 0))
            : 0;
    this.db
      .prepare(
        `INSERT INTO v02c_task_policies (
          task_id, max_stage_ms, max_task_ms, max_rework_rounds, max_role_starts,
          max_safe_retries, decision_ttl_ms, profile_binding,
          budget_mode, max_budget_usd, estimated_attempt_cost_usd, hard_cap_enforced, count_time_accepted,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(task_id) DO UPDATE SET
          max_stage_ms = excluded.max_stage_ms,
          max_task_ms = excluded.max_task_ms,
          max_rework_rounds = excluded.max_rework_rounds,
          max_role_starts = excluded.max_role_starts,
          max_safe_retries = excluded.max_safe_retries,
          decision_ttl_ms = excluded.decision_ttl_ms,
          budget_mode = excluded.budget_mode,
          max_budget_usd = excluded.max_budget_usd,
          estimated_attempt_cost_usd = excluded.estimated_attempt_cost_usd,
          hard_cap_enforced = excluded.hard_cap_enforced,
          count_time_accepted = excluded.count_time_accepted,
          updated_at = excluded.updated_at`,
      )
      .run(
        input.taskId,
        input.maxStageMs,
        input.maxTaskMs,
        input.maxReworkRounds,
        input.maxRoleStarts,
        input.maxSafeRetries,
        input.decisionTtlMs,
        input.profileBinding,
        budgetMode,
        maxBudgetUsd,
        estimatedAttemptCostUsd,
        hardCapEnforced ? 1 : 0,
        countTimeAcceptedDbVal,
        createdAt,
        now,
      );
    const stored = this.getV02CTaskPolicy(input.taskId);
    if (stored === null) {
      throw new Error(`Failed to reload V02-C task policy for ${input.taskId}.`);
    }
    return stored;
  }

  getV02CTaskPolicy(taskId: string): V02CTaskPolicy | null {
    return this.readBudgetPolicy(taskId, false);
  }

  private readBudgetPolicy(taskId: string, forUpdate: boolean): V02CTaskPolicy | null {
    this.ensureOpen();
    const query = this.db.prepare("SELECT * FROM v02c_task_policies WHERE task_id = ?");
    let row: SqlRow | undefined;
    try {
      row = readUsageRows(() => query.get(taskId));
    } catch (error) {
      if (!(error instanceof InvalidUsageRowError) || forUpdate) throw error;
      return null;
    }
    if (row === undefined) return null;
    try {
      return this.decodeBudgetPolicy(row);
    } catch {
      // Missing and malformed policies both block authorization. Never upsert over corruption.
      if (forUpdate) throw new Error("Cannot update an invalid persisted budget policy.");
      return null;
    }
  }

  private decodeBudgetPolicy(row: SqlRow): V02CTaskPolicy {
    const rawBudgetMode = asNullableString(row, "budget_mode");
    if (rawBudgetMode !== null && !isBudgetEnforcementMode(rawBudgetMode)) {
      throw new Error(`StateStore invalid v02c_task_policies budget_mode: ${rawBudgetMode}`);
    }
    const rawHardCap = asNullableNumber(row, "hard_cap_enforced");
    const rawCountTimeAccepted = asNullableNumber(row, "count_time_accepted");
    const legacy = rawCountTimeAccepted === null && rawBudgetMode === null && rawHardCap === null &&
      row["max_budget_usd"] == null && row["estimated_attempt_cost_usd"] == null;
    if (!legacy && (rawBudgetMode === null || (rawHardCap !== 0 && rawHardCap !== 1) ||
        (rawCountTimeAccepted !== 0 && rawCountTimeAccepted !== 1))) {
      throw new Error("Incomplete or invalid budget policy flags.");
    }
    return {
      taskId: asString(row, "task_id"),
      maxStageMs: asNumber(row, "max_stage_ms"),
      maxTaskMs: asNumber(row, "max_task_ms"),
      maxReworkRounds: asNumber(row, "max_rework_rounds"),
      maxRoleStarts: asNumber(row, "max_role_starts"),
      maxSafeRetries: asNumber(row, "max_safe_retries"),
      decisionTtlMs: asNumber(row, "decision_ttl_ms"),
      profileBinding: asNullableString(row, "profile_binding"),
      budgetMode: rawBudgetMode ?? "count_and_time",
      maxBudgetUsd: asNullableNumber(row, "max_budget_usd"),
      estimatedAttemptCostUsd: asNullableNumber(row, "estimated_attempt_cost_usd"),
      hardCapEnforced: rawHardCap === 1,
      countAndTimeLimitsAccepted: rawCountTimeAccepted === 1,
      ...(legacy ? { legacyPreV04CPolicy: true } : {}),
      createdAt: asString(row, "created_at"),
      updatedAt: asString(row, "updated_at"),
    };
  }

  insertV02CUsageLedger(input: {
    readonly quotaKey: string;
    readonly taskId: string;
    readonly nodeId?: string | null;
    readonly attemptId?: string | null;
    readonly role?: NodeRole | null;
    readonly category: V02CUsageLedgerEntry["category"];
    readonly units?: number;
    readonly cliLaunches?: number | null;
    readonly modelApiRequests?: number | null;
    readonly safeRetry?: boolean;
    readonly logicalRound?: number | null;
    readonly requestedModel?: string | null;
    readonly returnedModel?: string | null;
    readonly verifiedUpstreamModel?: string | null;
    readonly modelVerificationStatus?: ModelVerificationStatus | null;
    readonly inputTokens?: number | null;
    readonly outputTokens?: number | null;
    readonly cacheReadTokens?: number | null;
    readonly cacheCreationTokens?: number | null;
    readonly totalTokens?: number | null;
    readonly usageSource?: UsageDataSource | null;
    readonly billingMode?: BillingMode | null;
    readonly costSource?: CostBasis | UsageDataSource | null;
    readonly reservedCostUsd?: number | null;
    readonly settledCostUsd?: number | null;
    readonly settlementStatus?: LedgerSettlementStatus;
    readonly startedAt: string;
    readonly createdAt?: string;
  }): V02CUsageLedgerEntry {
    this.ensureOpen();
    const createdAt = input.createdAt ?? new Date().toISOString();
    const cliLaunches = normalizeOptionalNonNegativeInt(
      input.cliLaunches !== undefined ? input.cliLaunches : input.category === "programmatic_verify" ? 0 : null,
      "cli_launches",
    );
    const modelApiRequests =
      input.modelApiRequests === null
        ? -1
        : input.modelApiRequests === undefined
          ? 0
          : (normalizeOptionalNonNegativeInt(input.modelApiRequests, "model_api_requests") ?? 0);
    const reservedCostUsd = normalizeOptionalNonNegativeUsd(input.reservedCostUsd, "reserved_cost_usd");
    const rawSettledCostUsd = normalizeOptionalNonNegativeUsd(input.settledCostUsd, "settled_cost_usd");
    const trustedInitialCost = rawSettledCostUsd !== null && isTrustedSettlementCostSource(input.costSource ?? null);
    const settledCostUsd = trustedInitialCost ? rawSettledCostUsd : null;
    const settlementStatus: LedgerSettlementStatus = input.settlementStatus ?? "reserved";
    const unknownCost = settledCostUsd === null ? 1 : 0;
    this.db
      .prepare(
        `INSERT INTO v02c_usage_ledger (
          quota_key, task_id, node_id, attempt_id, role, category, units,
          cli_launches, model_api_requests, safe_retry, logical_round,
          requested_model, returned_model, verified_upstream_model, model_verification_status,
          input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, total_tokens,
          usage_source, billing_mode, cost_source, reserved_cost_usd, settled_cost_usd, settlement_status,
          started_at, finished_at, elapsed_ms, unknown_cost, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?)
        ON CONFLICT(quota_key) DO NOTHING`,
      )
      .run(
        input.quotaKey,
        input.taskId,
        input.nodeId ?? null,
        input.attemptId ?? null,
        input.role ?? null,
        input.category,
        input.units ?? 1,
        cliLaunches,
        // Existing V02-C databases require a NOT NULL integer. Reserve -1 for unknown.
        modelApiRequests,
        input.safeRetry === true ? 1 : 0,
        input.logicalRound ?? null,
        this.sanitizeNullableText(input.requestedModel),
        this.sanitizeNullableText(input.returnedModel),
        this.sanitizeNullableText(input.verifiedUpstreamModel),
        input.modelVerificationStatus ?? null,
        normalizeOptionalNonNegativeInt(input.inputTokens, "input_tokens"),
        normalizeOptionalNonNegativeInt(input.outputTokens, "output_tokens"),
        normalizeOptionalNonNegativeInt(input.cacheReadTokens, "cache_read_tokens"),
        normalizeOptionalNonNegativeInt(input.cacheCreationTokens, "cache_creation_tokens"),
        normalizeOptionalNonNegativeInt(input.totalTokens, "total_tokens"),
        input.usageSource ?? null,
        input.billingMode ?? null,
        input.costSource ?? null,
        reservedCostUsd,
        settledCostUsd,
        settlementStatus,
        input.startedAt,
        unknownCost,
        createdAt,
      );
    const stored = this.getV02CUsageEntry(input.quotaKey);
    if (stored === null) {
      throw new Error(`Failed to reload V02-C usage entry ${input.quotaKey}.`);
    }
    return stored;
  }

  getV02CUsageEntry(quotaKey: string): V02CUsageLedgerEntry | null {
    this.ensureOpen();
    const row = readUsageRows(() => this.db
      .prepare("SELECT * FROM v02c_usage_ledger WHERE quota_key = ?")
      .get(quotaKey));
    return row !== undefined ? parseV02CUsageRow(row) : null;
  }

  listV02CUsage(taskId: string): readonly V02CUsageLedgerEntry[] {
    this.ensureOpen();
    const rows = readUsageRows(() => this.db
      .prepare("SELECT * FROM v02c_usage_ledger WHERE task_id = ? ORDER BY created_at ASC, quota_key ASC")
      .all(taskId));
    return rows.map(parseV02CUsageRow);
  }

  settleV02CUsage(input: {
    readonly attemptId: string;
    readonly elapsedMs: number;
    readonly finishedAt: string;
    readonly releaseReservation?: boolean;
    readonly keepReservation?: boolean;
    readonly cliLaunches?: number | null;
    readonly modelApiRequests?: number | null;
    readonly requestedModel?: string | null;
    readonly returnedModel?: string | null;
    readonly verifiedUpstreamModel?: string | null;
    readonly modelVerificationStatus?: ModelVerificationStatus | null;
    readonly inputTokens?: number | null;
    readonly outputTokens?: number | null;
    readonly cacheReadTokens?: number | null;
    readonly cacheCreationTokens?: number | null;
    readonly totalTokens?: number | null;
    readonly usageSource?: UsageDataSource | null;
    readonly billingMode?: BillingMode | null;
    readonly costSource?: CostBasis | UsageDataSource | null;
    readonly settledCostUsd?: number | null;
  }): { readonly settled: boolean; readonly idempotent: boolean; readonly entry: V02CUsageLedgerEntry | null } {
    this.ensureOpen();
    const existingRow = readUsageRows(() => this.db
      .prepare("SELECT * FROM v02c_usage_ledger WHERE attempt_id = ?")
      .get(input.attemptId));
    if (existingRow === undefined) {
      return { settled: false, idempotent: false, entry: null };
    }
    const existing = parseV02CUsageRow(existingRow);
    const elapsedMs = Math.max(0, Math.floor(input.elapsedMs));
    const nextCliLaunches =
      input.cliLaunches !== undefined
        ? normalizeOptionalNonNegativeInt(input.cliLaunches, "cli_launches")
        : existing.cliLaunches;
    const nextModelApiRequests =
      input.modelApiRequests !== undefined
        ? (input.modelApiRequests === null
            ? -1
            : (normalizeOptionalNonNegativeInt(input.modelApiRequests, "model_api_requests") ?? 0))
        : (existing.modelApiRequests === null ? -1 : existing.modelApiRequests);
    const nextRequestedModel =
      input.requestedModel !== undefined ? this.sanitizeNullableText(input.requestedModel) : existing.requestedModel;
    const nextReturnedModel =
      input.returnedModel !== undefined ? this.sanitizeNullableText(input.returnedModel) : existing.returnedModel;
    const nextVerifiedUpstreamModel =
      input.verifiedUpstreamModel !== undefined
        ? this.sanitizeNullableText(input.verifiedUpstreamModel)
        : existing.verifiedUpstreamModel;
    const nextModelVerificationStatus =
      input.modelVerificationStatus !== undefined ? input.modelVerificationStatus : existing.modelVerificationStatus;
    const nextInputTokens =
      input.inputTokens !== undefined
        ? normalizeOptionalNonNegativeInt(input.inputTokens, "input_tokens")
        : existing.inputTokens;
    const nextOutputTokens =
      input.outputTokens !== undefined
        ? normalizeOptionalNonNegativeInt(input.outputTokens, "output_tokens")
        : existing.outputTokens;
    const nextCacheReadTokens =
      input.cacheReadTokens !== undefined
        ? normalizeOptionalNonNegativeInt(input.cacheReadTokens, "cache_read_tokens")
        : existing.cacheReadTokens;
    const nextCacheCreationTokens =
      input.cacheCreationTokens !== undefined
        ? normalizeOptionalNonNegativeInt(input.cacheCreationTokens, "cache_creation_tokens")
        : existing.cacheCreationTokens;
    const nextTotalTokens =
      input.totalTokens !== undefined
        ? normalizeOptionalNonNegativeInt(input.totalTokens, "total_tokens")
        : existing.totalTokens;
    const nextUsageSource = input.usageSource !== undefined ? input.usageSource : existing.usageSource;
    const nextBillingMode = input.billingMode !== undefined ? input.billingMode : existing.billingMode;
    const nextCostSource = input.costSource !== undefined ? input.costSource : existing.costSource;
    const rawCandidateCostUsd =
      input.releaseReservation === true || input.keepReservation === true
        ? null
        : input.settledCostUsd !== undefined
          ? normalizeOptionalNonNegativeUsd(input.settledCostUsd, "settled_cost_usd")
          : existing.settledCostUsd;
    const verifiedCost =
      rawCandidateCostUsd !== null && isTrustedSettlementCostSource(nextCostSource);
    const nextSettledCostUsd = verifiedCost ? rawCandidateCostUsd : null;
    const nextSettlementStatus: LedgerSettlementStatus =
      input.releaseReservation === true
        ? "released"
        : input.keepReservation === true
          ? "reserved"
          : !verifiedCost && existing.reservedCostUsd !== null
            ? "reserved"
            : "settled";
    const nextUnknownCost = nextSettledCostUsd === null ? 1 : 0;
    const matchesSettlement = (row: V02CUsageLedgerEntry): boolean =>
      row.finishedAt === input.finishedAt && row.elapsedMs === elapsedMs &&
      row.cliLaunches === nextCliLaunches && row.modelApiRequests === (nextModelApiRequests === -1 ? null : nextModelApiRequests) &&
      row.requestedModel === nextRequestedModel && row.returnedModel === nextReturnedModel &&
      row.verifiedUpstreamModel === nextVerifiedUpstreamModel && row.modelVerificationStatus === nextModelVerificationStatus &&
      row.inputTokens === nextInputTokens && row.outputTokens === nextOutputTokens &&
      row.cacheReadTokens === nextCacheReadTokens && row.cacheCreationTokens === nextCacheCreationTokens &&
      row.totalTokens === nextTotalTokens && row.usageSource === nextUsageSource && row.billingMode === nextBillingMode &&
      row.costSource === nextCostSource && row.settledCostUsd === nextSettledCostUsd &&
      row.settlementStatus === nextSettlementStatus && row.unknownCost === (nextUnknownCost === 1);
    if (existing.finishedAt !== null || existing.settlementStatus !== "reserved") {
      return { settled: false, idempotent: matchesSettlement(existing), entry: existing };
    }
    const updateRes = this.db
      .prepare(
        `UPDATE v02c_usage_ledger
         SET elapsed_ms = ?,
             finished_at = ?,
             cli_launches = ?,
             model_api_requests = ?,
             requested_model = ?,
             returned_model = ?,
             verified_upstream_model = ?,
             model_verification_status = ?,
             input_tokens = ?,
             output_tokens = ?,
             cache_read_tokens = ?,
             cache_creation_tokens = ?,
             total_tokens = ?,
             usage_source = ?,
             billing_mode = ?,
             cost_source = ?,
             settled_cost_usd = ?,
             settlement_status = ?,
             unknown_cost = ?
         WHERE attempt_id = ?
           AND finished_at IS NULL
           AND (settlement_status IS NULL OR settlement_status = 'reserved')`,
      )
      .run(
        elapsedMs,
        input.finishedAt,
        nextCliLaunches,
        nextModelApiRequests,
        nextRequestedModel,
        nextReturnedModel,
        nextVerifiedUpstreamModel,
        nextModelVerificationStatus,
        nextInputTokens,
        nextOutputTokens,
        nextCacheReadTokens,
        nextCacheCreationTokens,
        nextTotalTokens,
        nextUsageSource,
        nextBillingMode,
        nextCostSource,
        nextSettledCostUsd,
        nextSettlementStatus,
        nextUnknownCost,
        input.attemptId,
      );
    const updatedRow = readUsageRows(() => this.db
      .prepare("SELECT * FROM v02c_usage_ledger WHERE attempt_id = ?")
      .get(input.attemptId));
    const updated = updatedRow !== undefined ? parseV02CUsageRow(updatedRow) : null;
    return {
      settled: Number(updateRes.changes) === 1 && updated !== null && matchesSettlement(updated),
      idempotent: Number(updateRes.changes) === 0 && updated !== null && matchesSettlement(updated),
      entry: updated,
    };
  }

  completeV02CUsage(
    attemptId: string,
    elapsedMs: number,
    finishedAt: string,
    details?: Omit<Parameters<SqliteStateStore["settleV02CUsage"]>[0], "attemptId" | "elapsedMs" | "finishedAt">,
  ): V02CUsageLedgerEntry | null {
    return this.settleV02CUsage({
      attemptId,
      elapsedMs,
      finishedAt,
      ...(details ?? {}),
    }).entry;
  }

  insertV02CDecision(input: {
    readonly decisionId: string;
    readonly taskId: string;
    readonly issueKey: string;
    readonly sourceRole?: AgentRole | null;
    readonly stageType?: NodeType | null;
    readonly round?: number | null;
    readonly nodeId?: string | null;
    readonly attemptId?: string | null;
    readonly requirementVersion: number;
    readonly candidateId?: string | null;
    readonly question: string;
    readonly description: string;
    readonly options: readonly V02CDecisionOption[];
    readonly recommendedOption: string;
    readonly evidenceRefs: readonly string[];
    readonly createdAt: string;
    readonly expiresAt: string;
  }): V02CDecisionRecord {
    this.ensureOpen();
    this.db
      .prepare(
        `INSERT INTO v02c_decisions (
          decision_id, task_id, issue_key, source_role, stage_type, round, node_id, attempt_id, requirement_version,
          candidate_id, status, question, description, options_json, recommended_option,
          evidence_refs_json, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.decisionId,
        input.taskId,
        input.issueKey,
        input.sourceRole ?? null,
        input.stageType ?? null,
        input.round ?? null,
        input.nodeId ?? null,
        input.attemptId ?? null,
        input.requirementVersion,
        input.candidateId ?? null,
        this.sanitizeText(input.question),
        this.sanitizeText(input.description),
        this.sanitizeJson(input.options),
        input.recommendedOption,
        this.sanitizeJson(input.evidenceRefs),
        input.createdAt,
        input.expiresAt,
      );
    const stored = this.getV02CDecision(input.decisionId);
    if (stored === null) {
      throw new Error(`Failed to reload V02-C decision ${input.decisionId}.`);
    }
    return stored;
  }

  getV02CDecision(decisionId: string): V02CDecisionRecord | null {
    this.ensureOpen();
    const row = this.db
      .prepare("SELECT * FROM v02c_decisions WHERE decision_id = ?")
      .get(decisionId) as SqlRow | undefined;
    return row !== undefined ? parseV02CDecisionRow(row) : null;
  }

  getV02CPendingDecision(taskId: string, issueKey: string): V02CDecisionRecord | null {
    this.ensureOpen();
    const row = this.db
      .prepare(
        `SELECT * FROM v02c_decisions
         WHERE task_id = ? AND issue_key = ? AND status = 'pending'
         ORDER BY created_at DESC, decision_id DESC LIMIT 1`,
      )
      .get(taskId, issueKey) as SqlRow | undefined;
    return row !== undefined ? parseV02CDecisionRow(row) : null;
  }

  listV02CDecisions(taskId: string): readonly V02CDecisionRecord[] {
    this.ensureOpen();
    const rows = this.db
      .prepare("SELECT * FROM v02c_decisions WHERE task_id = ? ORDER BY created_at ASC, decision_id ASC")
      .all(taskId) as SqlRow[];
    return rows.map(parseV02CDecisionRow);
  }

  updateV02CDecision(input: {
    readonly decisionId: string;
    readonly status: V02CDecisionStatus;
    readonly resolvedAt?: string | null;
    readonly chosenOption?: string | null;
    readonly userNote?: string | null;
    readonly finalDecisionSummary?: string | null;
    readonly resultingRequirementVersion?: number | null;
    readonly statusReason?: string | null;
  }): V02CDecisionRecord {
    this.ensureOpen();
    const current = this.getV02CDecision(input.decisionId);
    if (current === null) {
      throw new Error(`V02-C decision not found: ${input.decisionId}`);
    }
    this.db
      .prepare(
        `UPDATE v02c_decisions
         SET status = ?, resolved_at = ?, chosen_option = ?, user_note = ?, final_decision_summary = ?,
             resulting_requirement_version = ?, status_reason = ?
         WHERE decision_id = ?`,
      )
      .run(
        input.status,
        input.resolvedAt !== undefined ? input.resolvedAt : current.resolvedAt,
        input.chosenOption !== undefined ? input.chosenOption : current.chosenOption,
        input.userNote !== undefined
          ? this.sanitizeNullableText(input.userNote)
          : current.userNote,
        input.finalDecisionSummary !== undefined
          ? this.sanitizeNullableText(input.finalDecisionSummary)
          : current.finalDecisionSummary,
        input.resultingRequirementVersion !== undefined
          ? input.resultingRequirementVersion
          : current.resultingRequirementVersion,
        input.statusReason !== undefined
          ? this.sanitizeNullableText(input.statusReason)
          : current.statusReason,
        input.decisionId,
      );
    const updated = this.getV02CDecision(input.decisionId);
    if (updated === null) throw new Error(`Failed to reload V02-C decision ${input.decisionId}.`);
    return updated;
  }

  expirePendingV02CDecisions(taskId: string, nowIso: string, reason: string): readonly V02CDecisionRecord[] {
    this.ensureOpen();
    return this.runInTransaction(() => {
      const rows = this.db
        .prepare(
          `SELECT decision_id FROM v02c_decisions
           WHERE task_id = ? AND status = 'pending' AND expires_at <= ?`,
        )
        .all(taskId, nowIso) as SqlRow[];
      return rows.map((row) =>
        this.updateV02CDecision({
          decisionId: asString(row, "decision_id"),
          status: "expired",
          statusReason: reason,
        }),
      );
    });
  }

  insertV02CDisagreement(input: Omit<V02CDisagreementRecord, "decisionRecordId">): V02CDisagreementRecord {
    this.ensureOpen();
    const res = this.db
      .prepare(
        `INSERT INTO v02c_disagreements (
          task_id, requirement_version, round, node_id, attempt_id, candidate_id,
          candidate_digest, category, reason, criterion_ids_json, evidence_refs_json,
          failure_signature, next_action, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.taskId,
        input.requirementVersion,
        input.round,
        input.nodeId,
        input.attemptId,
        input.candidateId,
        input.candidateDigest,
        input.category,
        this.sanitizeText(input.reason),
        this.sanitizeJson(input.criterionIds),
        this.sanitizeJson(input.evidenceRefs),
        input.failureSignature,
        input.nextAction,
        input.createdAt,
      );
    const row = this.db
      .prepare("SELECT * FROM v02c_disagreements WHERE id = ?")
      .get(Number(res.lastInsertRowid)) as SqlRow | undefined;
    if (row === undefined) throw new Error("Failed to reload inserted V02-C disagreement.");
    return parseV02CDisagreementRow(row);
  }

  listV02CDisagreements(taskId: string): readonly V02CDisagreementRecord[] {
    this.ensureOpen();
    const rows = this.db
      .prepare("SELECT * FROM v02c_disagreements WHERE task_id = ? ORDER BY id ASC")
      .all(taskId) as SqlRow[];
    return rows.map(parseV02CDisagreementRow);
  }

  insertV02CPlanRevision(input: Omit<V02CPlanRevisionRecord, "id">): V02CPlanRevisionRecord {
    this.ensureOpen();
    const res = this.db
      .prepare(
        `INSERT INTO v02c_plan_revisions (
          task_id, requirement_version, revision, verification_plan_version,
          previous_plan_version, plan_evidence_id, tester_session_id, case_ids_json,
          added_case_ids_json, corrected_case_ids_json, change_reason, requested_by_decision_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.taskId,
        input.requirementVersion,
        input.revision,
        input.verificationPlanVersion,
        input.previousPlanVersion,
        input.planEvidenceId,
        input.testerSessionId,
        this.sanitizeJson(input.caseIds),
        this.sanitizeJson(input.addedCaseIds),
        this.sanitizeJson(input.correctedCaseIds),
        this.sanitizeText(input.changeReason),
        input.requestedByDecisionId,
        input.createdAt,
      );
    const row = this.db
      .prepare("SELECT * FROM v02c_plan_revisions WHERE id = ?")
      .get(Number(res.lastInsertRowid)) as SqlRow | undefined;
    if (row === undefined) throw new Error("Failed to reload inserted V02-C plan revision.");
    return parseV02CPlanRevisionRow(row);
  }

  listV02CPlanRevisions(taskId: string): readonly V02CPlanRevisionRecord[] {
    this.ensureOpen();
    const rows = this.db
      .prepare(
        `SELECT * FROM v02c_plan_revisions
         WHERE task_id = ? ORDER BY requirement_version ASC, revision ASC, id ASC`,
      )
      .all(taskId) as SqlRow[];
    return rows.map(parseV02CPlanRevisionRow);
  }

  insertV02CFailureObservation(
    input: Omit<V02CFailureObservation, "id">,
  ): V02CFailureObservation {
    this.ensureOpen();
    const res = this.db
      .prepare(
        `INSERT INTO v02c_failure_observations (
          task_id, requirement_version, developer_round, candidate_id,
          verification_plan_version, verification_node_id, verification_attempt_id,
          failure_category, criteria_ids_json, actual_results_json, signature, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.taskId,
        input.requirementVersion,
        input.developerRound,
        input.candidateId,
        input.verificationPlanVersion,
        input.verificationNodeId,
        input.verificationAttemptId,
        input.failureCategory,
        this.sanitizeJson(input.criteriaIds),
        this.sanitizeJson(input.actualResults),
        input.signature,
        input.createdAt,
      );
    const row = this.db
      .prepare("SELECT * FROM v02c_failure_observations WHERE id = ?")
      .get(Number(res.lastInsertRowid)) as SqlRow | undefined;
    if (row === undefined) throw new Error("Failed to reload inserted V02-C failure observation.");
    return parseV02CFailureObservationRow(row);
  }

  listV02CFailureObservations(
    taskId: string,
    requirementVersion?: number,
  ): readonly V02CFailureObservation[] {
    this.ensureOpen();
    const rows = (
      requirementVersion === undefined
        ? this.db
            .prepare("SELECT * FROM v02c_failure_observations WHERE task_id = ? ORDER BY id ASC")
            .all(taskId)
        : this.db
            .prepare(
              `SELECT * FROM v02c_failure_observations
               WHERE task_id = ? AND requirement_version = ? ORDER BY id ASC`,
            )
            .all(taskId, requirementVersion)
    ) as SqlRow[];
    return rows.map(parseV02CFailureObservationRow);
  }
}
