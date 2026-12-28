import type { DatabaseSync } from "node:sqlite";

// Only columns present since the original outbox are required here. Older
// healthy databases still receive the additive attempt and Feishu columns.
const BASE_COLUMNS = [
  "notification_id", "task_id", "decision_id", "requirement_version", "notification_type",
  "dedup_key", "channel", "status", "payload_version", "payload_json", "payload_sha256",
  "attempt_count", "max_attempts", "next_attempt_at", "lease_owner", "lease_expires_at",
  "last_attempt_at", "sent_at", "external_message_id", "last_error_code", "last_error_summary",
  "invalidated_at", "invalidation_reason", "created_at", "updated_at",
];

export function hasIncompleteNotificationSchema(db: DatabaseSync): boolean {
  if (!hasDecisionNotificationsTable(db)) return false;
  const columns = new Set(db.prepare("PRAGMA table_info(decision_notifications)").all().map((row) => row["name"]));
  return BASE_COLUMNS.some((column) => !columns.has(column));
}

/**
 * Additive, idempotent DDL for the V04-B2 Transactional Outbox.
 * Intentionally does NOT backfill notifications for historical v02c_decisions rows
 * so upgrading an existing database never triggers unexpected external side effects.
 */
export function applyDecisionNotificationOutboxMigration(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS decision_notifications (
      notification_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE RESTRICT,
      decision_id TEXT NOT NULL,
      requirement_version INTEGER NOT NULL,
      notification_type TEXT NOT NULL CHECK (
        notification_type IN ('decision_requested')
      ),
      dedup_key TEXT NOT NULL UNIQUE,
      channel TEXT NOT NULL DEFAULT 'local_outbox' CHECK (
        channel IN ('local_outbox', 'feishu')
      ),
      status TEXT NOT NULL CHECK (
        status IN (
          'pending',
          'sending',
          'sent',
          'retry_scheduled',
          'failed',
          'needs_inspection',
          'invalidated'
        )
      ),
      payload_version INTEGER NOT NULL DEFAULT 1,
      payload_json TEXT NOT NULL,
      payload_sha256 TEXT NOT NULL,
      attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
      max_attempts INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts >= 1),
      next_attempt_at TEXT,
      lease_owner TEXT,
      lease_expires_at TEXT,
      last_attempt_at TEXT,
      sent_at TEXT,
      external_message_id TEXT,
      last_error_code TEXT,
      last_error_summary TEXT,
      invalidated_at TEXT,
      invalidation_reason TEXT CHECK (
        invalidation_reason IS NULL OR invalidation_reason IN (
          'decision_resolved',
          'decision_expired',
          'decision_cancelled',
          'requirement_superseded'
        )
      ),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(decision_id, notification_type)
    );

    CREATE INDEX IF NOT EXISTS idx_decision_notifications_task_created
      ON decision_notifications(task_id, created_at, notification_id);

    CREATE INDEX IF NOT EXISTS idx_decision_notifications_status_next
      ON decision_notifications(status, next_attempt_at, created_at);

    CREATE INDEX IF NOT EXISTS idx_decision_notifications_task_req_status
      ON decision_notifications(task_id, requirement_version, status);
  `);
  // A missing binding means the attempt predates this migration. Never infer
  // dispatch facts from an old, mutable outbox row during upgrade.
  if (!db.prepare("SELECT 1 FROM pragma_table_info('decision_notifications') WHERE name='attempt_binding'").get()) {
    db.exec("ALTER TABLE decision_notifications ADD COLUMN attempt_binding BLOB");
  }
  // V04-B3 additive columns: immutable enqueue-time Feishu recipient binding snapshot
  // and trusted persisted delivery receipt (never backfilled for legacy rows).
  if (!db.prepare("SELECT 1 FROM pragma_table_info('decision_notifications') WHERE name='target_binding_json'").get()) {
    db.exec("ALTER TABLE decision_notifications ADD COLUMN target_binding_json TEXT");
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('decision_notifications') WHERE name='target_binding_sha256'").get()) {
    db.exec("ALTER TABLE decision_notifications ADD COLUMN target_binding_sha256 TEXT");
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('decision_notifications') WHERE name='delivery_receipt_json'").get()) {
    db.exec("ALTER TABLE decision_notifications ADD COLUMN delivery_receipt_json TEXT");
  }
}

export function hasDecisionNotificationsTable(db: DatabaseSync): boolean {
  const row = db
    .prepare(
      "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'decision_notifications'",
    )
    .get();
  return row !== undefined;
}
