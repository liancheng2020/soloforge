import type { DatabaseSync } from "node:sqlite";

export const GIT_DELIVERIES_TABLE_NAME = "git_deliveries";

export function hasGitDeliveriesTable(db: DatabaseSync): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(GIT_DELIVERIES_TABLE_NAME) as { name?: unknown } | undefined;
  return row?.name === GIT_DELIVERIES_TABLE_NAME;
}

export function applyGitDeliveryMigration(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS git_deliveries (
      delivery_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      requirement_version INTEGER NOT NULL,
      candidate_id TEXT NOT NULL,
      candidate_digest TEXT NOT NULL,
      candidate_tree_sha TEXT NOT NULL,
      evidence_fingerprint TEXT NOT NULL,
      baseline_sha TEXT NOT NULL,
      remote_name TEXT NOT NULL,
      remote_url_display TEXT NOT NULL,
      remote_fingerprint TEXT NOT NULL,
      target_branch TEXT NOT NULL,
      target_ref TEXT NOT NULL,
      commit_message TEXT NOT NULL,
      commit_message_sha256 TEXT NOT NULL,
      snapshot_digest TEXT NOT NULL,
      idempotency_key_hash TEXT NOT NULL,
      request_digest TEXT NOT NULL,
      approval_key TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('intent', 'committed', 'pushing', 'pushed', 'failed', 'needs_inspection')),
      commit_sha TEXT,
      bundle_rel_path TEXT,
      remote_head_sha TEXT,
      remote_check_at TEXT,
      failure_code TEXT,
      failure_message TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      pushed_at TEXT
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_git_deliveries_task_idem
      ON git_deliveries (task_id, idempotency_key_hash);

    CREATE UNIQUE INDEX IF NOT EXISTS idx_git_deliveries_active_task
      ON git_deliveries (task_id)
      WHERE status IN ('intent', 'committed', 'pushing', 'needs_inspection');

    CREATE UNIQUE INDEX IF NOT EXISTS idx_git_deliveries_pushed_task
      ON git_deliveries (task_id)
      WHERE status = 'pushed';

    CREATE INDEX IF NOT EXISTS idx_git_deliveries_task_created
      ON git_deliveries (task_id, created_at DESC, delivery_id DESC);
  `);
}
