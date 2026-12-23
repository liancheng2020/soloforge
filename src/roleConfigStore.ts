import path from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import {
  RoleConfigError,
  type ConfigurationSnapshotRecord,
  type ConnectionConfigRecord,
  type ProjectRoleBinding,
  type RoleTemplateRecord,
} from "./roleConfigTypes.js";

type Row = Record<string, SQLOutputValue>;

export function insertSnapshotRecord(
  db: DatabaseSync,
  snapshot: ConfigurationSnapshotRecord,
): ConfigurationSnapshotRecord {
  db.prepare("INSERT INTO workbench_config_snapshots(id,created_at,snapshot_hash,payload_json) VALUES(?,?,?,?)")
    .run(snapshot.id, snapshot.createdAt, snapshot.snapshotHash, JSON.stringify(snapshot));
  return snapshot;
}

function parseJsonRecord<T>(row: Row): T {
  const parsed: unknown = JSON.parse(String(row["payload_json"]));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new RoleConfigError(500, "corrupted_configuration_store", "保存的配置记录已损坏，无法读取。");
  }
  return parsed as T;
}

export class RoleConfigStore {
  private readonly db: DatabaseSync;

  constructor(readonly dbPath: string) {
    const resolved = dbPath === ":memory:" ? dbPath : path.resolve(dbPath);
    this.db = new DatabaseSync(resolved);
    this.db.exec("PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS workbench_connections (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL COLLATE NOCASE UNIQUE,
        config_version INTEGER NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workbench_role_templates (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL COLLATE NOCASE UNIQUE,
        config_version INTEGER NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workbench_project_role_bindings (
        project_id TEXT PRIMARY KEY REFERENCES workbench_projects(id) ON DELETE CASCADE,
        config_version INTEGER NOT NULL,
        template_id TEXT NOT NULL,
        template_version INTEGER NOT NULL,
        role_overrides_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workbench_config_snapshots (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        snapshot_hash TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_role_bindings_template ON workbench_project_role_bindings(template_id);
      CREATE INDEX IF NOT EXISTS idx_config_snapshots_created ON workbench_config_snapshots(created_at DESC, id DESC);
    `);
  }

  close(): void { this.db.close(); }

  private withTransaction<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error: unknown) {
      try { this.db.exec("ROLLBACK"); } catch { /* Preserve the original failure. */ }
      throw error;
    }
  }

  transaction<T>(operation: () => T): T { return this.withTransaction(operation); }

  listConnections(): readonly ConnectionConfigRecord[] {
    return (this.db.prepare("SELECT * FROM workbench_connections ORDER BY updated_at DESC, id DESC").all() as Row[])
      .map((row) => parseJsonRecord<ConnectionConfigRecord>(row));
  }

  getConnection(id: string): ConnectionConfigRecord | null {
    const row = this.db.prepare("SELECT * FROM workbench_connections WHERE id=?").get(id) as Row | undefined;
    return row === undefined ? null : parseJsonRecord<ConnectionConfigRecord>(row);
  }

  insertConnection(record: ConnectionConfigRecord): ConnectionConfigRecord {
    try {
      this.db.prepare("INSERT INTO workbench_connections(id,name,config_version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)")
        .run(record.id, record.name, record.configVersion, JSON.stringify(record), record.createdAt, record.updatedAt);
      return record;
    } catch (error: unknown) {
      if (String(Reflect.get(Object(error), "message")).includes("UNIQUE")) {
        throw new RoleConfigError(409, "duplicate_connection_name", "连接名称已经存在，请使用不同名称。");
      }
      throw error;
    }
  }

  mutateConnection(id: string, expectedConfigVersion: number | undefined, build: (current: ConnectionConfigRecord) => ConnectionConfigRecord): ConnectionConfigRecord {
    return this.withTransaction(() => {
      const current = this.getConnection(id);
      if (current === null) throw new RoleConfigError(404, "connection_not_found", "连接配置不存在。");
      if (expectedConfigVersion !== undefined && current.configVersion !== expectedConfigVersion) {
        throw new RoleConfigError(409, "config_version_conflict", "连接配置已被其他操作更新，请重新载入后再保存。", {
          expectedConfigVersion, currentConfigVersion: current.configVersion,
        });
      }
      const next = build(current);
      if (next.id !== id || next.configVersion !== current.configVersion + 1) {
        throw new RoleConfigError(409, "config_version_conflict", "连接配置版本冲突，请重新载入后重试。");
      }
      try {
        const changed = Number(this.db.prepare("UPDATE workbench_connections SET name=?,config_version=?,payload_json=?,updated_at=? WHERE id=? AND config_version=?")
          .run(next.name, next.configVersion, JSON.stringify(next), next.updatedAt, id, current.configVersion).changes);
        if (changed !== 1) throw new RoleConfigError(409, "config_version_conflict", "连接配置版本冲突，请重新载入后重试。");
        return next;
      } catch (error: unknown) {
        if (String(Reflect.get(Object(error), "message")).includes("UNIQUE")) {
          throw new RoleConfigError(409, "duplicate_connection_name", "连接名称已经存在，请使用不同名称。");
        }
        throw error;
      }
    });
  }

  deleteConnection(id: string, expectedConfigVersion: number | undefined): boolean {
    return this.withTransaction(() => {
      const current = this.getConnection(id);
      if (current === null) throw new RoleConfigError(404, "connection_not_found", "连接配置不存在。");
      if (expectedConfigVersion !== undefined && current.configVersion !== expectedConfigVersion) {
        throw new RoleConfigError(409, "config_version_conflict", "连接配置已被其他操作更新，请重新载入后再移除。", {
          expectedConfigVersion, currentConfigVersion: current.configVersion,
        });
      }
      const changed = Number(this.db.prepare("DELETE FROM workbench_connections WHERE id=? AND config_version=?").run(id, current.configVersion).changes);
      if (changed !== 1) throw new RoleConfigError(409, "config_version_conflict", "连接配置版本冲突，请重新载入后重试。");
      return true;
    });
  }

  listTemplates(): readonly RoleTemplateRecord[] {
    return (this.db.prepare("SELECT * FROM workbench_role_templates ORDER BY updated_at DESC, id DESC").all() as Row[])
      .map((row) => parseJsonRecord<RoleTemplateRecord>(row));
  }

  getTemplate(id: string): RoleTemplateRecord | null {
    const row = this.db.prepare("SELECT * FROM workbench_role_templates WHERE id=?").get(id) as Row | undefined;
    return row === undefined ? null : parseJsonRecord<RoleTemplateRecord>(row);
  }

  insertTemplate(record: RoleTemplateRecord): RoleTemplateRecord {
    try {
      this.db.prepare("INSERT INTO workbench_role_templates(id,name,config_version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)")
        .run(record.id, record.name, record.configVersion, JSON.stringify(record), record.createdAt, record.updatedAt);
      return record;
    } catch (error: unknown) {
      if (String(Reflect.get(Object(error), "message")).includes("UNIQUE")) {
        throw new RoleConfigError(409, "duplicate_template_name", "模板名称已经存在，请使用不同名称。");
      }
      throw error;
    }
  }

  mutateTemplate(id: string, expectedConfigVersion: number | undefined, build: (current: RoleTemplateRecord) => RoleTemplateRecord): RoleTemplateRecord {
    return this.withTransaction(() => {
      const current = this.getTemplate(id);
      if (current === null) throw new RoleConfigError(404, "template_not_found", "角色模板不存在。");
      if (expectedConfigVersion !== undefined && current.configVersion !== expectedConfigVersion) {
        throw new RoleConfigError(409, "config_version_conflict", "角色模板已被其他操作更新，请重新载入后再保存。", {
          expectedConfigVersion, currentConfigVersion: current.configVersion,
        });
      }
      const next = build(current);
      if (next.id !== id || next.configVersion !== current.configVersion + 1) {
        throw new RoleConfigError(409, "config_version_conflict", "角色模板版本冲突，请重新载入后重试。");
      }
      try {
        const changed = Number(this.db.prepare("UPDATE workbench_role_templates SET name=?,config_version=?,payload_json=?,updated_at=? WHERE id=? AND config_version=?")
          .run(next.name, next.configVersion, JSON.stringify(next), next.updatedAt, id, current.configVersion).changes);
        if (changed !== 1) throw new RoleConfigError(409, "config_version_conflict", "角色模板版本冲突，请重新载入后重试。");
        return next;
      } catch (error: unknown) {
        if (String(Reflect.get(Object(error), "message")).includes("UNIQUE")) {
          throw new RoleConfigError(409, "duplicate_template_name", "模板名称已经存在，请使用不同名称。");
        }
        throw error;
      }
    });
  }

  deleteTemplate(id: string, expectedConfigVersion: number | undefined): boolean {
    return this.withTransaction(() => {
      const current = this.getTemplate(id);
      if (current === null) throw new RoleConfigError(404, "template_not_found", "角色模板不存在。");
      if (expectedConfigVersion !== undefined && current.configVersion !== expectedConfigVersion) {
        throw new RoleConfigError(409, "config_version_conflict", "角色模板已被其他操作更新，请重新载入后再移除。", {
          expectedConfigVersion, currentConfigVersion: current.configVersion,
        });
      }
      const changed = Number(this.db.prepare("DELETE FROM workbench_role_templates WHERE id=? AND config_version=?").run(id, current.configVersion).changes);
      if (changed !== 1) throw new RoleConfigError(409, "config_version_conflict", "角色模板版本冲突，请重新载入后重试。");
      return true;
    });
  }

  listProjectBindings(): readonly ProjectRoleBinding[] {
    return (this.db.prepare("SELECT * FROM workbench_project_role_bindings ORDER BY updated_at DESC, project_id DESC").all() as Row[])
      .map((row) => ({
        projectId: String(row["project_id"]),
        configVersion: Number(row["config_version"]),
        templateId: String(row["template_id"]),
        templateVersion: Number(row["template_version"]),
        roleOverrides: JSON.parse(String(row["role_overrides_json"])) as ProjectRoleBinding["roleOverrides"],
        updatedAt: String(row["updated_at"]),
      }));
  }

  getProjectBinding(projectId: string): ProjectRoleBinding | null {
    const row = this.db.prepare("SELECT * FROM workbench_project_role_bindings WHERE project_id=?").get(projectId) as Row | undefined;
    if (row === undefined) return null;
    return {
      projectId: String(row["project_id"]),
      configVersion: Number(row["config_version"]),
      templateId: String(row["template_id"]),
      templateVersion: Number(row["template_version"]),
      roleOverrides: JSON.parse(String(row["role_overrides_json"])) as ProjectRoleBinding["roleOverrides"],
      updatedAt: String(row["updated_at"]),
    };
  }

  saveProjectBinding(binding: ProjectRoleBinding, expectedConfigVersion: number | undefined): ProjectRoleBinding {
    return this.withTransaction(() => {
      const current = this.getProjectBinding(binding.projectId);
      if (expectedConfigVersion !== undefined && (current?.configVersion ?? 0) !== expectedConfigVersion) {
        throw new RoleConfigError(409, "config_version_conflict", "项目角色配置已被其他操作更新，请重新载入后再保存。", {
          expectedConfigVersion, currentConfigVersion: current?.configVersion ?? 0,
        });
      }
      if (current === null) {
        const next = { ...binding, configVersion: 1 };
        this.db.prepare("INSERT INTO workbench_project_role_bindings(project_id,config_version,template_id,template_version,role_overrides_json,updated_at) VALUES(?,?,?,?,?,?)")
          .run(next.projectId, next.configVersion, next.templateId, next.templateVersion, JSON.stringify(next.roleOverrides), next.updatedAt);
        return next;
      }
      const next = { ...binding, configVersion: current.configVersion + 1 };
      const changed = Number(this.db.prepare("UPDATE workbench_project_role_bindings SET config_version=?,template_id=?,template_version=?,role_overrides_json=?,updated_at=? WHERE project_id=? AND config_version=?")
        .run(next.configVersion, next.templateId, next.templateVersion, JSON.stringify(next.roleOverrides), next.updatedAt, next.projectId, current.configVersion).changes);
      if (changed !== 1) throw new RoleConfigError(409, "config_version_conflict", "项目角色配置版本冲突，请重新载入后重试。");
      return next;
    });
  }

  listSnapshots(): readonly ConfigurationSnapshotRecord[] {
    return (this.db.prepare("SELECT * FROM workbench_config_snapshots ORDER BY created_at DESC, id DESC").all() as Row[])
      .map((row) => parseJsonRecord<ConfigurationSnapshotRecord>(row));
  }

  getSnapshot(id: string): ConfigurationSnapshotRecord | null {
    const row = this.db.prepare("SELECT * FROM workbench_config_snapshots WHERE id=?").get(id) as Row | undefined;
    return row === undefined ? null : parseJsonRecord<ConfigurationSnapshotRecord>(row);
  }

  listSnapshotPayloads(): readonly {
    readonly id: string;
    readonly createdAt: string;
    readonly snapshotHash: string;
    readonly payloadJson: string;
  }[] {
    return (this.db.prepare("SELECT id, created_at, snapshot_hash, payload_json FROM workbench_config_snapshots ORDER BY created_at DESC, id DESC").all() as Row[])
      .map((row) => ({
        id: String(row["id"]),
        createdAt: String(row["created_at"]),
        snapshotHash: String(row["snapshot_hash"]),
        payloadJson: String(row["payload_json"]),
      }));
  }

  getSnapshotPayload(id: string): { readonly id: string; readonly createdAt: string; readonly snapshotHash: string; readonly payloadJson: string } | null {
    const row = this.db.prepare("SELECT id, created_at, snapshot_hash, payload_json FROM workbench_config_snapshots WHERE id=?").get(id) as Row | undefined;
    return row === undefined ? null : {
      id: String(row["id"]),
      createdAt: String(row["created_at"]),
      snapshotHash: String(row["snapshot_hash"]),
      payloadJson: String(row["payload_json"]),
    };
  }

  insertSnapshot(snapshot: ConfigurationSnapshotRecord): ConfigurationSnapshotRecord {
    return insertSnapshotRecord(this.db, snapshot);
  }

  deleteSnapshot(id: string): boolean {
    return Number(this.db.prepare("DELETE FROM workbench_config_snapshots WHERE id=?").run(id).changes) === 1;
  }
}
