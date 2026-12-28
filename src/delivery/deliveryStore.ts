import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type { GitDeliveryStatus } from "../../shared/contracts/delivery.js";
import { redactText } from "../redaction.js";
import type { SqliteStateStore } from "../stateStore.js";
import { VALID_TASK_TRANSITIONS, type OrchestrationEventType, type TaskStatus } from "../stateTypes.js";
import { hasGitDeliveriesTable } from "./deliverySchema.js";
import { GitDeliveryError, type GitDeliveryRecord } from "./types.js";

type SqlRow = Record<string, SQLOutputValue>;

function asString(row: SqlRow, key: string): string {
  const val = row[key];
  if (typeof val !== "string") {
    throw new Error(`Expected string column ${key} in git_deliveries.`);
  }
  return val;
}

function asNullableString(row: SqlRow, key: string): string | null {
  const val = row[key];
  if (val === null || val === undefined) return null;
  if (typeof val !== "string") {
    throw new Error(`Expected nullable string column ${key} in git_deliveries.`);
  }
  return val;
}

function asNumber(row: SqlRow, key: string): number {
  const val = row[key];
  if (typeof val !== "number" || !Number.isFinite(val)) {
    throw new Error(`Expected number column ${key} in git_deliveries.`);
  }
  return val;
}

function parseDeliveryRow(row: SqlRow): GitDeliveryRecord {
  return {
    deliveryId: asString(row, "delivery_id"),
    taskId: asString(row, "task_id"),
    projectId: asString(row, "project_id"),
    requirementVersion: asNumber(row, "requirement_version"),
    candidateId: asString(row, "candidate_id"),
    candidateDigest: asString(row, "candidate_digest"),
    candidateTreeSha: asString(row, "candidate_tree_sha"),
    evidenceFingerprint: asString(row, "evidence_fingerprint"),
    baselineSha: asString(row, "baseline_sha"),
    remoteName: asString(row, "remote_name"),
    remoteUrlDisplay: asString(row, "remote_url_display"),
    remoteFingerprint: asString(row, "remote_fingerprint"),
    targetBranch: asString(row, "target_branch"),
    targetRef: asString(row, "target_ref"),
    commitMessage: asString(row, "commit_message"),
    commitMessageSha256: asString(row, "commit_message_sha256"),
    snapshotDigest: asString(row, "snapshot_digest"),
    idempotencyKeyHash: asString(row, "idempotency_key_hash"),
    requestDigest: asString(row, "request_digest"),
    approvalKey: asString(row, "approval_key"),
    status: asString(row, "status") as GitDeliveryStatus,
    commitSha: asNullableString(row, "commit_sha"),
    bundleRelPath: asNullableString(row, "bundle_rel_path"),
    remoteHeadSha: asNullableString(row, "remote_head_sha"),
    remoteCheckAt: asNullableString(row, "remote_check_at"),
    failureCode: asNullableString(row, "failure_code"),
    failureMessage: asNullableString(row, "failure_message"),
    createdAt: asString(row, "created_at"),
    updatedAt: asString(row, "updated_at"),
    pushedAt: asNullableString(row, "pushed_at"),
  };
}

function readDeliveryById(db: DatabaseSync, deliveryId: string): GitDeliveryRecord | null {
  if (!hasGitDeliveriesTable(db)) return null;
  const row = db.prepare("SELECT * FROM git_deliveries WHERE delivery_id = ?").get(deliveryId) as SqlRow | undefined;
  return row === undefined ? null : parseDeliveryRow(row);
}

function transitionTaskIfAllowed(
  store: SqliteStateStore,
  taskId: string,
  nextStatus: TaskStatus,
  statusReason: string | null,
  failureCode: string | null,
): void {
  const task = store.getTask(taskId);
  if (task === null || task.status === nextStatus) return;
  if (!VALID_TASK_TRANSITIONS[task.status].has(nextStatus)) return;
  store.updateTask({
    taskId,
    expectedStateVersion: task.stateVersion,
    status: nextStatus,
    statusReason,
    failureCode,
  });
}

export function listGitDeliveries(store: SqliteStateStore, taskId: string): GitDeliveryRecord[] {
  return store.runInTransactionWithConnection((db) => {
    if (!hasGitDeliveriesTable(db)) return [];
    const rows = db
      .prepare("SELECT * FROM git_deliveries WHERE task_id = ? ORDER BY created_at DESC, delivery_id DESC")
      .all(taskId) as SqlRow[];
    return rows.map((row) => parseDeliveryRow(row));
  });
}

export function getGitDelivery(store: SqliteStateStore, deliveryId: string): GitDeliveryRecord | null {
  return store.runInTransactionWithConnection((db) => readDeliveryById(db, deliveryId));
}

export function getActiveGitDelivery(store: SqliteStateStore, taskId: string): GitDeliveryRecord | null {
  return store.runInTransactionWithConnection((db) => {
    if (!hasGitDeliveriesTable(db)) return null;
    const row = db
      .prepare(
        `SELECT * FROM git_deliveries
         WHERE task_id = ? AND status IN ('intent', 'committed', 'pushing', 'needs_inspection')
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(taskId) as SqlRow | undefined;
    return row === undefined ? null : parseDeliveryRow(row);
  });
}

export function getPushedGitDelivery(store: SqliteStateStore, taskId: string): GitDeliveryRecord | null {
  return store.runInTransactionWithConnection((db) => {
    if (!hasGitDeliveriesTable(db)) return null;
    const row = db
      .prepare("SELECT * FROM git_deliveries WHERE task_id = ? AND status = 'pushed' ORDER BY pushed_at DESC LIMIT 1")
      .get(taskId) as SqlRow | undefined;
    return row === undefined ? null : parseDeliveryRow(row);
  });
}

export function hasPushedGitDelivery(store: SqliteStateStore, taskId: string): boolean {
  return getPushedGitDelivery(store, taskId) !== null;
}

export interface CreateDeliveryIntentInput {
  readonly taskId: string;
  readonly projectId: string;
  readonly requirementVersion: number;
  readonly candidateId: string;
  readonly candidateDigest: string;
  readonly candidateTreeSha: string;
  readonly evidenceFingerprint: string;
  readonly baselineSha: string;
  readonly remoteName: string;
  readonly remoteUrlDisplay: string;
  readonly remoteFingerprint: string;
  readonly targetBranch: string;
  readonly targetRef: string;
  readonly commitMessage: string;
  readonly commitMessageSha256: string;
  readonly snapshotDigest: string;
  readonly idempotencyKeyHash: string;
  readonly requestDigest: string;
  readonly approvalKey: string;
}

export type CreateDeliveryIntentResult =
  | { readonly outcome: "created"; readonly record: GitDeliveryRecord }
  | { readonly outcome: "idempotent_replay"; readonly record: GitDeliveryRecord }
  | { readonly outcome: "idempotency_conflict"; readonly record: GitDeliveryRecord }
  | { readonly outcome: "already_pushed_same_approval"; readonly record: GitDeliveryRecord }
  | { readonly outcome: "already_pushed_other"; readonly record: GitDeliveryRecord }
  | { readonly outcome: "active_delivery_exists"; readonly record: GitDeliveryRecord };

export function createDeliveryIntentAtomically(
  store: SqliteStateStore,
  input: CreateDeliveryIntentInput,
): CreateDeliveryIntentResult {
  return store.runInTransactionWithConnection((db) => {
    if (!hasGitDeliveriesTable(db)) {
      throw new GitDeliveryError(500, "delivery_schema_missing", "状态库缺少 git_deliveries 交付表，无法执行交付。");
    }
    const existingIdem = db
      .prepare("SELECT * FROM git_deliveries WHERE task_id = ? AND idempotency_key_hash = ?")
      .get(input.taskId, input.idempotencyKeyHash) as SqlRow | undefined;
    if (existingIdem !== undefined) {
      const record = parseDeliveryRow(existingIdem);
      if (record.requestDigest === input.requestDigest) {
        return { outcome: "idempotent_replay", record };
      }
      return { outcome: "idempotency_conflict", record };
    }
    const existingPushed = db
      .prepare("SELECT * FROM git_deliveries WHERE task_id = ? AND status = 'pushed' LIMIT 1")
      .get(input.taskId) as SqlRow | undefined;
    if (existingPushed !== undefined) {
      const record = parseDeliveryRow(existingPushed);
      if (record.approvalKey === input.approvalKey) {
        return { outcome: "already_pushed_same_approval", record };
      }
      return { outcome: "already_pushed_other", record };
    }
    const existingActive = db
      .prepare(
        `SELECT * FROM git_deliveries
         WHERE task_id = ? AND status IN ('intent', 'committed', 'pushing', 'needs_inspection')
         LIMIT 1`,
      )
      .get(input.taskId) as SqlRow | undefined;
    if (existingActive !== undefined) {
      return { outcome: "active_delivery_exists", record: parseDeliveryRow(existingActive) };
    }
    const task = store.getTask(input.taskId);
    if (task === null) {
      throw new GitDeliveryError(404, "task_not_found", `未找到任务：${input.taskId}`);
    }
    if (task.status !== "ready_for_delivery") {
      throw new GitDeliveryError(
        409,
        "delivery_task_not_ready",
        `任务当前状态为 ${task.status}，只有处于 ready_for_delivery 的任务才能发起新交付。`,
        { taskStatus: task.status },
      );
    }
    const now = new Date().toISOString();
    const deliveryId = `dlv-${randomUUID()}`;
    db.prepare(
      `INSERT INTO git_deliveries (
        delivery_id, task_id, project_id, requirement_version, candidate_id,
        candidate_digest, candidate_tree_sha, evidence_fingerprint, baseline_sha,
        remote_name, remote_url_display, remote_fingerprint, target_branch, target_ref,
        commit_message, commit_message_sha256, snapshot_digest, idempotency_key_hash,
        request_digest, approval_key, status, commit_sha, bundle_rel_path,
        remote_head_sha, remote_check_at, failure_code, failure_message,
        created_at, updated_at, pushed_at
      ) VALUES (
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, 'intent', NULL, NULL,
        NULL, NULL, NULL, NULL,
        ?, ?, NULL
      )`,
    ).run(
      deliveryId,
      input.taskId,
      input.projectId,
      input.requirementVersion,
      input.candidateId,
      input.candidateDigest,
      input.candidateTreeSha,
      input.evidenceFingerprint,
      input.baselineSha,
      input.remoteName,
      redactText(input.remoteUrlDisplay),
      input.remoteFingerprint,
      input.targetBranch,
      input.targetRef,
      redactText(input.commitMessage),
      input.commitMessageSha256,
      input.snapshotDigest,
      input.idempotencyKeyHash,
      input.requestDigest,
      input.approvalKey,
      now,
      now,
    );
    transitionTaskIfAllowed(
      store,
      input.taskId,
      "delivering",
      `已确认向 ${input.remoteName}/${input.targetBranch} 交付候选 ${input.candidateId}，正在生成提交并推送。`,
      null,
    );
    store.appendEvent({
      taskId: input.taskId,
      requirementVersion: input.requirementVersion,
      candidateId: input.candidateId,
      eventType: "delivery_intent_created",
      businessDedupKey: `delivery_intent:${deliveryId}`,
      processingResult: "applied",
      payload: {
        deliveryId,
        remoteName: input.remoteName,
        remoteFingerprint: input.remoteFingerprint,
        targetBranch: input.targetBranch,
        candidateTreeSha: input.candidateTreeSha,
        baselineSha: input.baselineSha,
      },
      createdAt: now,
    });
    const created = readDeliveryById(db, deliveryId);
    if (created === null) {
      throw new Error(`Failed to reload newly inserted delivery ${deliveryId}.`);
    }
    return { outcome: "created", record: created };
  });
}

export function recordDeliveryCommit(
  store: SqliteStateStore,
  deliveryId: string,
  commitSha: string,
  bundleRelPath: string,
): GitDeliveryRecord {
  return store.runInTransactionWithConnection((db) => {
    const existing = readDeliveryById(db, deliveryId);
    if (existing === null) {
      throw new GitDeliveryError(404, "delivery_not_found", `未找到交付记录：${deliveryId}`);
    }
    const now = new Date().toISOString();
    db.prepare(
      `UPDATE git_deliveries
       SET status = 'committed',
           commit_sha = ?,
           bundle_rel_path = ?,
           updated_at = ?
       WHERE delivery_id = ?`,
    ).run(commitSha, bundleRelPath, now, deliveryId);
    store.appendEvent({
      taskId: existing.taskId,
      requirementVersion: existing.requirementVersion,
      candidateId: existing.candidateId,
      eventType: "delivery_commit_created",
      businessDedupKey: `delivery_commit:${deliveryId}:${commitSha}`,
      processingResult: "applied",
      payload: {
        deliveryId,
        commitSha,
        candidateTreeSha: existing.candidateTreeSha,
        baselineSha: existing.baselineSha,
        targetBranch: existing.targetBranch,
      },
      createdAt: now,
    });
    return readDeliveryById(db, deliveryId)!;
  });
}

export function markDeliveryPushing(
  store: SqliteStateStore,
  deliveryId: string,
): GitDeliveryRecord {
  return store.runInTransactionWithConnection((db) => {
    const existing = readDeliveryById(db, deliveryId);
    if (existing === null) {
      throw new GitDeliveryError(404, "delivery_not_found", `未找到交付记录：${deliveryId}`);
    }
    const now = new Date().toISOString();
    db.prepare(
      `UPDATE git_deliveries
       SET status = 'pushing',
           failure_code = NULL,
           failure_message = NULL,
           updated_at = ?
       WHERE delivery_id = ?`,
    ).run(now, deliveryId);
    transitionTaskIfAllowed(
      store,
      existing.taskId,
      "delivering",
      `正在将提交 ${existing.commitSha ?? "pending"} 推送到 ${existing.remoteName}/${existing.targetBranch}。`,
      null,
    );
    return readDeliveryById(db, deliveryId)!;
  });
}

export function markDeliveryPushed(
  store: SqliteStateStore,
  deliveryId: string,
  remoteHeadSha: string,
  eventType: Extract<OrchestrationEventType, "delivery_pushed" | "delivery_reconciled"> = "delivery_pushed",
): GitDeliveryRecord {
  return store.runInTransactionWithConnection((db) => {
    const existing = readDeliveryById(db, deliveryId);
    if (existing === null) {
      throw new GitDeliveryError(404, "delivery_not_found", `未找到交付记录：${deliveryId}`);
    }
    const now = new Date().toISOString();
    db.prepare(
      `UPDATE git_deliveries
       SET status = 'pushed',
           remote_head_sha = ?,
           remote_check_at = ?,
           failure_code = NULL,
           failure_message = NULL,
           updated_at = ?,
           pushed_at = COALESCE(pushed_at, ?)
       WHERE delivery_id = ?`,
    ).run(remoteHeadSha, now, now, now, deliveryId);
    transitionTaskIfAllowed(
      store,
      existing.taskId,
      "completed",
      `已交付提交 ${existing.commitSha ?? remoteHeadSha} 至 ${existing.remoteName}/${existing.targetBranch}。`,
      null,
    );
    store.appendEvent({
      taskId: existing.taskId,
      requirementVersion: existing.requirementVersion,
      candidateId: existing.candidateId,
      eventType,
      businessDedupKey: `${eventType}:${deliveryId}:${remoteHeadSha}`,
      processingResult: "applied",
      payload: {
        deliveryId,
        commitSha: existing.commitSha,
        remoteHeadSha,
        remoteName: existing.remoteName,
        targetBranch: existing.targetBranch,
      },
      createdAt: now,
    });
    return readDeliveryById(db, deliveryId)!;
  });
}

export function markDeliveryFailed(
  store: SqliteStateStore,
  deliveryId: string,
  failureCode: string,
  failureMessage: string,
  options?: { readonly restoreTaskToReady?: boolean; readonly remoteHeadSha?: string | null; readonly remoteCheckAt?: string | null },
): GitDeliveryRecord {
  return store.runInTransactionWithConnection((db) => {
    const existing = readDeliveryById(db, deliveryId);
    if (existing === null) {
      throw new GitDeliveryError(404, "delivery_not_found", `未找到交付记录：${deliveryId}`);
    }
    const now = new Date().toISOString();
    const safeMessage = redactText(failureMessage);
    db.prepare(
      `UPDATE git_deliveries
       SET status = 'failed',
           remote_head_sha = COALESCE(?, remote_head_sha),
           remote_check_at = COALESCE(?, remote_check_at),
           failure_code = ?,
           failure_message = ?,
           updated_at = ?
       WHERE delivery_id = ?`,
    ).run(
      options?.remoteHeadSha ?? null,
      options?.remoteCheckAt ?? null,
      failureCode,
      safeMessage,
      now,
      deliveryId,
    );
    if (options?.restoreTaskToReady !== false) {
      transitionTaskIfAllowed(
        store,
        existing.taskId,
        "ready_for_delivery",
        `交付未执行远端写入（${failureCode}）：${safeMessage}`,
        null,
      );
    }
    store.appendEvent({
      taskId: existing.taskId,
      requirementVersion: existing.requirementVersion,
      candidateId: existing.candidateId,
      eventType: "delivery_failed",
      businessDedupKey: `delivery_failed:${deliveryId}:${failureCode}`,
      processingResult: "applied",
      payload: {
        deliveryId,
        failureCode,
        failureMessage: safeMessage,
        targetBranch: existing.targetBranch,
      },
      createdAt: now,
    });
    return readDeliveryById(db, deliveryId)!;
  });
}

export function markDeliveryNeedsInspection(
  store: SqliteStateStore,
  deliveryId: string,
  failureCode: string,
  failureMessage: string,
  options?: {
    readonly remoteHeadSha?: string | null;
    readonly remoteCheckAt?: string | null;
    readonly eventType?: Extract<OrchestrationEventType, "delivery_needs_inspection" | "delivery_reconciled">;
  },
): GitDeliveryRecord {
  return store.runInTransactionWithConnection((db) => {
    const existing = readDeliveryById(db, deliveryId);
    if (existing === null) {
      throw new GitDeliveryError(404, "delivery_not_found", `未找到交付记录：${deliveryId}`);
    }
    const now = new Date().toISOString();
    const safeMessage = redactText(failureMessage);
    const nextRemoteHeadSha = options && "remoteHeadSha" in options ? (options.remoteHeadSha ?? null) : existing.remoteHeadSha;
    const nextRemoteCheckAt = options && "remoteCheckAt" in options ? (options.remoteCheckAt ?? null) : existing.remoteCheckAt;
    db.prepare(
      `UPDATE git_deliveries
       SET status = 'needs_inspection',
           remote_head_sha = ?,
           remote_check_at = ?,
           failure_code = ?,
           failure_message = ?,
           updated_at = ?
       WHERE delivery_id = ?`,
    ).run(nextRemoteHeadSha, nextRemoteCheckAt, failureCode, safeMessage, now, deliveryId);
    transitionTaskIfAllowed(
      store,
      existing.taskId,
      "needs_inspection",
      safeMessage,
      failureCode,
    );
    const eventType = options?.eventType ?? "delivery_needs_inspection";
    store.appendEvent({
      taskId: existing.taskId,
      requirementVersion: existing.requirementVersion,
      candidateId: existing.candidateId,
      eventType,
      businessDedupKey: `${eventType}:${deliveryId}:${now}`,
      processingResult: "applied",
      payload: {
        deliveryId,
        commitSha: existing.commitSha,
        remoteHeadSha: nextRemoteHeadSha,
        remoteCheckAt: nextRemoteCheckAt,
        failureCode,
        failureMessage: safeMessage,
      },
      createdAt: now,
    });
    return readDeliveryById(db, deliveryId)!;
  });
}

export interface StartupDeliveryRecoverySummary {
  readonly recoveredIntentCount: number;
  readonly flaggedInspectionCount: number;
  readonly affectedTaskIds: readonly string[];
}

export function recoverInterruptedGitDeliveriesOnStartup(
  store: SqliteStateStore,
): StartupDeliveryRecoverySummary {
  return store.runInTransactionWithConnection((db) => {
    if (!hasGitDeliveriesTable(db)) {
      return { recoveredIntentCount: 0, flaggedInspectionCount: 0, affectedTaskIds: [] };
    }
    const rows = db
      .prepare(
        `SELECT * FROM git_deliveries
         WHERE status IN ('intent', 'committed', 'pushing')
         ORDER BY created_at ASC`,
      )
      .all() as SqlRow[];
    let recoveredIntentCount = 0;
    let flaggedInspectionCount = 0;
    const affectedTaskIds = new Set<string>();
    const now = new Date().toISOString();
    for (const row of rows) {
      const record = parseDeliveryRow(row);
      affectedTaskIds.add(record.taskId);
      if (record.status === "intent" && record.commitSha === null) {
        const msg = "服务重启中断了尚未生成提交的交付意图，未发生任何远端推送，请重新核对后发起交付。";
        db.prepare(
          `UPDATE git_deliveries
           SET status = 'failed',
               failure_code = 'delivery_interrupted_before_commit',
               failure_message = ?,
               updated_at = ?
           WHERE delivery_id = ?`,
        ).run(msg, now, record.deliveryId);
        transitionTaskIfAllowed(store, record.taskId, "ready_for_delivery", msg, null);
        store.appendEvent({
          taskId: record.taskId,
          requirementVersion: record.requirementVersion,
          candidateId: record.candidateId,
          eventType: "delivery_failed",
          businessDedupKey: `delivery_startup_intent_recovered:${record.deliveryId}`,
          processingResult: "applied",
          payload: { deliveryId: record.deliveryId, failureCode: "delivery_interrupted_before_commit" },
          createdAt: now,
        });
        recoveredIntentCount += 1;
      } else {
        const msg =
          "服务重启时检测到已生成提交或结果未知的推送记录，已暂停并转入待核查。请先查询远端分支 SHA 核对结果，禁止盲目重推或重复生成提交。";
        db.prepare(
          `UPDATE git_deliveries
           SET status = 'needs_inspection',
               remote_head_sha = NULL,
               remote_check_at = NULL,
               failure_code = 'delivery_push_unknown',
               failure_message = ?,
               updated_at = ?
           WHERE delivery_id = ?`,
        ).run(msg, now, record.deliveryId);
        transitionTaskIfAllowed(store, record.taskId, "needs_inspection", msg, "delivery_push_unknown");
        store.appendEvent({
          taskId: record.taskId,
          requirementVersion: record.requirementVersion,
          candidateId: record.candidateId,
          eventType: "delivery_needs_inspection",
          businessDedupKey: `delivery_startup_inspection:${record.deliveryId}`,
          processingResult: "applied",
          payload: {
            deliveryId: record.deliveryId,
            previousStatus: record.status,
            commitSha: record.commitSha,
            failureCode: "delivery_push_unknown",
          },
          createdAt: now,
        });
        flaggedInspectionCount += 1;
      }
    }
    return {
      recoveredIntentCount,
      flaggedInspectionCount,
      affectedTaskIds: [...affectedTaskIds],
    };
  });
}
