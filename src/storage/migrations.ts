import { asString, type SqlRow } from "./rowDecoders.js";
import { DatabaseSync } from "node:sqlite";

export interface MigrationDefinition {
  readonly version: number;
  readonly name: string;
  readonly up: (db: DatabaseSync) => void;
}

export const MIGRATIONS: readonly MigrationDefinition[] = [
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
