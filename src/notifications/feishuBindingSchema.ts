import type { DatabaseSync } from "node:sqlite";

export const FEISHU_NOTIFICATION_BINDING_ADDON_MIGRATION = {
  version: 4,
  name: "v04b3_feishu_notification_bindings",
} as const;

/**
 * Additive, idempotent DDL for V04-B3 project-level Feishu recipient bindings.
 * Stores ONLY server-side credential references (environment variable names) and
 * validated routing metadata; plaintext app_id/app_secret/tokens are strictly forbidden.
 */
export function applyFeishuNotificationBindingMigration(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS feishu_notification_bindings (
      project_id TEXT PRIMARY KEY,
      binding_id TEXT NOT NULL UNIQUE,
      binding_version INTEGER NOT NULL CHECK (binding_version >= 1),
      binding_digest TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('active', 'disabled', 'revoked')),
      enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
      target_chat_id TEXT NOT NULL,
      recipient_id_type TEXT NOT NULL CHECK (recipient_id_type IN ('open_id', 'user_id')),
      recipient_id TEXT NOT NULL,
      recipient_display_name TEXT,
      credential_ref_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      revoked_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_feishu_bindings_status_enabled
      ON feishu_notification_bindings(status, enabled);

    CREATE INDEX IF NOT EXISTS idx_feishu_bindings_binding_id
      ON feishu_notification_bindings(binding_id);
  `);
}

export function hasFeishuNotificationBindingsTable(db: DatabaseSync): boolean {
  const row = db
    .prepare(
      "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'feishu_notification_bindings'",
    )
    .get();
  return row !== undefined;
}
