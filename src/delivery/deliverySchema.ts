import type { DatabaseSync } from "node:sqlite";

export const GIT_DELIVERIES_TABLE_NAME = "git_deliveries";
export const GIT_DELIVERY_RETRY_REQUESTS_TABLE_NAME = "git_delivery_retry_requests";

export function hasGitDeliveriesTable(db: DatabaseSync): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(GIT_DELIVERIES_TABLE_NAME) as { name?: unknown } | undefined;
  return row?.name === GIT_DELIVERIES_TABLE_NAME;
}

export function hasGitDeliveryRetryRequestsTable(db: DatabaseSync): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(GIT_DELIVERY_RETRY_REQUESTS_TABLE_NAME) as { name?: unknown } | undefined;
  return row?.name === GIT_DELIVERY_RETRY_REQUESTS_TABLE_NAME;
}

function ensureColumns(db: DatabaseSync, table: string, additions: readonly { readonly name: string; readonly sql: string }[]): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>;
  const existing = new Set(cols.map((c) => (typeof c.name === "string" ? c.name : "")));
  for (const col of additions) {
    if (!existing.has(col.name)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${col.sql};`);
    }
  }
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
      retry_token TEXT,
      owner_instance_id TEXT,
      owner_pid INTEGER,
      owner_hostname TEXT,
      lease_token TEXT,
      lease_epoch INTEGER NOT NULL DEFAULT 0,
      lease_expires_at TEXT,
      heartbeat_at TEXT,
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

    CREATE TABLE IF NOT EXISTS git_delivery_retry_requests (
      retry_request_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      delivery_id TEXT NOT NULL,
      idempotency_key_hash TEXT NOT NULL,
      request_digest TEXT NOT NULL,
      retry_token TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pushing', 'pushed', 'failed', 'needs_inspection')),
      failure_code TEXT,
      failure_message TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_git_delivery_retry_task_idem
      ON git_delivery_retry_requests (task_id, idempotency_key_hash);

    CREATE INDEX IF NOT EXISTS idx_git_delivery_retry_delivery
      ON git_delivery_retry_requests (delivery_id, created_at DESC);
  `);

  ensureColumns(db, GIT_DELIVERIES_TABLE_NAME, [
    { name: "retry_token", sql: "retry_token TEXT" },
    { name: "owner_instance_id", sql: "owner_instance_id TEXT" },
    { name: "owner_pid", sql: "owner_pid INTEGER" },
    { name: "owner_hostname", sql: "owner_hostname TEXT" },
    { name: "lease_token", sql: "lease_token TEXT" },
    { name: "lease_epoch", sql: "lease_epoch INTEGER NOT NULL DEFAULT 0" },
    { name: "lease_expires_at", sql: "lease_expires_at TEXT" },
    { name: "heartbeat_at", sql: "heartbeat_at TEXT" },
  ]);
}
