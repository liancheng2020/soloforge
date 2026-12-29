import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type { GitDeliveryStatus } from "../../shared/contracts/delivery.js";
import { sha256Hex, validateCommitMessage, validateTargetBranch } from "./gitPrimitives.js";
import { redactText } from "../security/redaction.js";
import type { SqliteStateStore } from "../storage/stateStore.js";
import { VALID_TASK_TRANSITIONS, type OrchestrationEventType, type TaskStatus } from "../storage/stateTypes.js";
import { hasGitDeliveriesTable, hasGitDeliveryRetryRequestsTable } from "./deliverySchema.js";
import {
  canRetrySameCommitRecord,
  GitDeliveryError,
  type DeliveryExecutionLease,
  type GitDeliveryRecord,
} from "./types.js";

type SqlRow = Record<string, SQLOutputValue>;

const activeLocalLeases = new Set<string>();

export function registerActiveLocalLease(leaseToken: string): void {
  activeLocalLeases.add(leaseToken);
}

export function unregisterActiveLocalLease(leaseToken: string): void {
  activeLocalLeases.delete(leaseToken);
}

function isOsProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return code === "EPERM";
  }
}

export function isDeliveryLeaseActive(record: GitDeliveryRecord, nowMs = Date.now()): boolean {
  if (record.leaseToken === null || record.leaseExpiresAt === null) {
    return false;
  }
  const expiresMs = Date.parse(record.leaseExpiresAt);
  if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
    return false;
  }
  if (record.ownerHostname === os.hostname() && record.ownerPid !== null) {
    if (record.ownerPid === process.pid) {
      return activeLocalLeases.has(record.leaseToken);
    }
    return isOsProcessAlive(record.ownerPid);
  }
  return true;
}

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

function asNullableNumber(row: SqlRow, key: string): number | null {
  const val = row[key];
  if (val === null || val === undefined) return null;
  if (typeof val !== "number" || !Number.isFinite(val)) {
    throw new Error(`Expected nullable number column ${key} in git_deliveries.`);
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
    retryToken: asNullableString(row, "retry_token"),
    ownerInstanceId: asNullableString(row, "owner_instance_id"),
    ownerPid: asNullableNumber(row, "owner_pid"),
    ownerHostname: asNullableString(row, "owner_hostname"),
    leaseToken: asNullableString(row, "lease_token"),
    leaseEpoch: asNullableNumber(row, "lease_epoch") ?? 0,
    leaseExpiresAt: asNullableString(row, "lease_expires_at"),
    heartbeatAt: asNullableString(row, "heartbeat_at"),
    failureCode: asNullableString(row, "failure_code"),
    failureMessage: asNullableString(row, "failure_message"),
    createdAt: asString(row, "created_at"),
    updatedAt: asString(row, "updated_at"),
    pushedAt: asNullableString(row, "pushed_at"),
  };
}

interface GitDeliveryRetryRequestRow {
  readonly retryRequestId: string;
  readonly taskId: string;
  readonly deliveryId: string;
  readonly idempotencyKeyHash: string;
  readonly requestDigest: string;
  readonly retryToken: string;
  readonly status: "pushing" | "pushed" | "failed" | "needs_inspection";
  readonly failureCode: string | null;
  readonly failureMessage: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

function parseRetryRequestRow(row: SqlRow): GitDeliveryRetryRequestRow {
  return {
    retryRequestId: asString(row, "retry_request_id"),
    taskId: asString(row, "task_id"),
    deliveryId: asString(row, "delivery_id"),
    idempotencyKeyHash: asString(row, "idempotency_key_hash"),
    requestDigest: asString(row, "request_digest"),
    retryToken: asString(row, "retry_token"),
    status: asString(row, "status") as GitDeliveryRetryRequestRow["status"],
    failureCode: asNullableString(row, "failure_code"),
    failureMessage: asNullableString(row, "failure_message"),
    createdAt: asString(row, "created_at"),
    updatedAt: asString(row, "updated_at"),
  };
}

function readDeliveryById(db: DatabaseSync, deliveryId: string): GitDeliveryRecord | null {
  if (!hasGitDeliveriesTable(db)) return null;
  const row = db.prepare("SELECT * FROM git_deliveries WHERE delivery_id = ?").get(deliveryId) as SqlRow | undefined;
  return row === undefined ? null : parseDeliveryRow(row);
}

function assertExpectedLeaseMatches(
  existing: GitDeliveryRecord,
  expectedLease: DeliveryExecutionLease,
  nowMs = Date.now(),
): void {
  const expiresMs = existing.leaseExpiresAt !== null ? Date.parse(existing.leaseExpiresAt) : NaN;
  const stillValid =
    existing.deliveryId === expectedLease.deliveryId &&
    existing.ownerPid === expectedLease.ownerPid &&
    existing.ownerHostname === expectedLease.ownerHostname &&
    existing.ownerInstanceId === expectedLease.ownerInstanceId &&
    existing.leaseToken === expectedLease.leaseToken &&
    existing.leaseEpoch === expectedLease.leaseEpoch &&
    Number.isFinite(expiresMs) &&
    expiresMs > nowMs;
  if (!stillValid) {
    throw new GitDeliveryError(
      409,
      "delivery_lease_lost",
      "当前执行实例已失去该交付记录的执行权租约（可能已过期或被恢复接管），已中止继续推送与状态回写。",
      {
        deliveryId: existing.deliveryId,
        expectedEpoch: expectedLease.leaseEpoch,
        actualEpoch: existing.leaseEpoch,
        status: existing.status,
      },
    );
  }
}

function syncPushingRetryRequests(
  db: DatabaseSync,
  deliveryId: string,
  nextStatus: "pushed" | "failed" | "needs_inspection",
  failureCode: string | null,
  failureMessage: string | null,
  now: string,
): void {
  if (!hasGitDeliveryRetryRequestsTable(db)) return;
  db.prepare(
    `UPDATE git_delivery_retry_requests
     SET status = ?,
         failure_code = ?,
         failure_message = ?,
         updated_at = ?
     WHERE delivery_id = ? AND status = 'pushing'`,
  ).run(nextStatus, failureCode, failureMessage, now, deliveryId);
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

export interface DeliveryLeaseAcquisitionInput {
  readonly ownerInstanceId: string;
  readonly ownerPid: number;
  readonly ownerHostname: string;
  readonly leaseToken: string;
  readonly leaseTtlMs: number;
}

export function renewDeliveryLease(
  store: SqliteStateStore,
  lease: DeliveryExecutionLease,
  leaseTtlMs: number,
): boolean {
  return store.runInTransactionWithConnection((db) => {
    const existing = readDeliveryById(db, lease.deliveryId);
    if (existing === null) return false;
    if (existing.status !== "intent" && existing.status !== "committed" && existing.status !== "pushing") {
      return false;
    }
    const nowMs = Date.now();
    const expiresMs = existing.leaseExpiresAt !== null ? Date.parse(existing.leaseExpiresAt) : NaN;
    if (
      existing.ownerInstanceId !== lease.ownerInstanceId ||
      existing.leaseToken !== lease.leaseToken ||
      existing.leaseEpoch !== lease.leaseEpoch ||
      !Number.isFinite(expiresMs) ||
      expiresMs <= nowMs
    ) {
      return false;
    }
    const nowIso = new Date(nowMs).toISOString();
    const nextExpiresIso = new Date(nowMs + leaseTtlMs).toISOString();
    const info = db
      .prepare(
        `UPDATE git_deliveries
         SET lease_expires_at = ?,
             heartbeat_at = ?,
             updated_at = ?
         WHERE delivery_id = ?
           AND owner_instance_id = ?
           AND lease_token = ?
           AND lease_epoch = ?
           AND status IN ('intent', 'committed', 'pushing')`,
      )
      .run(
        nextExpiresIso,
        nowIso,
        nowIso,
        lease.deliveryId,
        lease.ownerInstanceId,
        lease.leaseToken,
        lease.leaseEpoch,
      );
    return Number(info.changes) === 1;
  });
}

// Bind immutable approval facts to the commit created for this delivery, independently
// of the mutable execution row. Never include credentials or the raw commit message in events.
function commitBinding(record: GitDeliveryRecord, commitSha: string | null): string {
  return createHash("sha256").update(JSON.stringify([
    record.deliveryId, record.projectId, record.taskId, record.requirementVersion,
    record.candidateId, record.candidateDigest, record.candidateTreeSha, record.evidenceFingerprint,
    record.baselineSha, record.remoteName, record.remoteFingerprint, record.targetBranch, record.targetRef,
    record.commitMessage, record.commitMessageSha256, record.approvalKey, record.snapshotDigest, commitSha,
  ])).digest("hex");
}

export function matchesRecordedCommit(store: SqliteStateStore, record: GitDeliveryRecord): boolean {
  if (record.commitSha === null) return false;
  const event = store.getAppliedEventByBusinessKey(
    record.taskId, "delivery_commit:" + record.deliveryId + ":" + record.commitSha,
  );
  if (event?.eventType !== "delivery_commit_created" || event.candidateId !== record.candidateId ||
      event.requirementVersion !== record.requirementVersion) return false;
  const facts = event.payload;
  if (facts["deliveryId"] !== record.deliveryId || facts["commitSha"] !== record.commitSha ||
      facts["candidateTreeSha"] !== record.candidateTreeSha || facts["baselineSha"] !== record.baselineSha ||
      facts["targetBranch"] !== record.targetBranch) return false;
  // Older creation events carry the original SHA, tree, parent and branch but no binding digest.
  return facts["commitBinding"] === undefined || facts["commitBinding"] === commitBinding(record, record.commitSha);
}

const FULL_SHA_RE = /^[0-9a-f]{40}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export function computeApprovalKey(fields: {
  readonly taskId: string;
  readonly requirementVersion: number;
  readonly candidateId: string;
  readonly candidateDigest: string;
  readonly candidateTreeSha: string;
  readonly evidenceFingerprint: string;
  readonly baselineSha: string;
  readonly remoteFingerprint: string;
  readonly targetRef: string;
  readonly commitMessageSha256: string;
}): string {
  return sha256Hex(JSON.stringify(fields));
}

export function validatePersistedDeliveryRecord(
  store: SqliteStateStore,
  record: GitDeliveryRecord,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (!FULL_SHA_RE.test(record.baselineSha)) {
    return { ok: false, reason: `持久化交付记录的基线 SHA 非法：${record.baselineSha}` };
  }
  if (!FULL_SHA_RE.test(record.candidateTreeSha)) {
    return { ok: false, reason: `持久化交付记录的候选树 SHA 非法：${record.candidateTreeSha}` };
  }
  if (record.commitSha !== null && !FULL_SHA_RE.test(record.commitSha)) {
    return { ok: false, reason: `持久化交付记录的提交 SHA 非法：${record.commitSha}` };
  }
  const branchCheck = validateTargetBranch(record.targetBranch);
  if (!branchCheck.valid) {
    return { ok: false, reason: `持久化交付记录的目标分支非法：${branchCheck.error ?? record.targetBranch}` };
  }
  if (record.targetRef !== branchCheck.targetRef) {
    return {
      ok: false,
      reason: `持久化交付记录的 targetRef（${record.targetRef}）与 targetBranch（${record.targetBranch}）不一致，禁止继续操作。`,
    };
  }
  const msgCheck = validateCommitMessage(record.commitMessage);
  if (!msgCheck.valid || msgCheck.sha256 !== record.commitMessageSha256) {
    return { ok: false, reason: "持久化交付记录的提交信息或其 SHA-256 摘要校验失败。" };
  }
  if (
    !SHA256_HEX_RE.test(record.snapshotDigest) ||
    !SHA256_HEX_RE.test(record.approvalKey) ||
    !SHA256_HEX_RE.test(record.evidenceFingerprint) ||
    !SHA256_HEX_RE.test(record.remoteFingerprint)
  ) {
    return { ok: false, reason: "持久化交付记录的摘要字段格式异常。" };
  }
  const recomputedApprovalKey = computeApprovalKey({
    taskId: record.taskId,
    requirementVersion: record.requirementVersion,
    candidateId: record.candidateId,
    candidateDigest: record.candidateDigest,
    candidateTreeSha: record.candidateTreeSha,
    evidenceFingerprint: record.evidenceFingerprint,
    baselineSha: record.baselineSha,
    remoteFingerprint: record.remoteFingerprint,
    targetRef: record.targetRef,
    commitMessageSha256: record.commitMessageSha256,
  });
  if (recomputedApprovalKey !== record.approvalKey) {
    return { ok: false, reason: "持久化交付记录的批准摘要（approvalKey）与记录字段不一致，禁止继续写入或核销。" };
  }
  if ((record.commitSha === null && record.status !== "intent" && record.status !== "failed") ||
      (record.commitSha !== null && !matchesRecordedCommit(store, record)) ||
      (record.status === "pushed" && (record.commitSha === null || record.remoteHeadSha !== record.commitSha))) {
    return { ok: false, reason: "持久化交付记录与创建提交事件或已确认远端 SHA 不一致。" };
  }
  return { ok: true };
}

function matchesExpectedCommit(
  store: SqliteStateStore,
  existing: GitDeliveryRecord,
  expected: GitDeliveryRecord,
): boolean {
  return commitBinding(existing, existing.commitSha) === commitBinding(expected, expected.commitSha) &&
    matchesRecordedCommit(store, existing);
}

export function assertDeliveryLeaseHeld(
  store: SqliteStateStore,
  lease: DeliveryExecutionLease,
  expectedPush?: GitDeliveryRecord,
): GitDeliveryRecord {
  return store.runInTransactionWithConnection((db) => {
    const existing = readDeliveryById(db, lease.deliveryId);
    if (existing === null) {
      throw new GitDeliveryError(404, "delivery_not_found", `未找到交付记录：${lease.deliveryId}`);
    }
    if (existing.status !== "intent" && existing.status !== "committed" && existing.status !== "pushing") {
      throw new GitDeliveryError(
        409,
        "delivery_lease_lost",
        `交付记录状态已变更为 ${existing.status}，当前执行实例已失去执行权。`,
        { deliveryId: existing.deliveryId, status: existing.status },
      );
    }
    if (expectedPush !== undefined) {
      if (existing.status !== "pushing") {
        throw new GitDeliveryError(409, "delivery_lease_lost", "当前交付已不处于推送状态。");
      }
      if (!matchesExpectedCommit(store, existing, expectedPush)) {
        throw new GitDeliveryError(409, "delivery_record_corrupted", "推送前交付记录与原始提交不一致。");
      }
    }
    assertExpectedLeaseMatches(existing, lease, Date.now());
    return existing;
  });
}

export type FenceForReconcileResult =
  | { readonly outcome: "not_found" }
  | { readonly outcome: "active_lease"; readonly record: GitDeliveryRecord }
  | { readonly outcome: "fenced"; readonly record: GitDeliveryRecord }
  | { readonly outcome: "ready"; readonly record: GitDeliveryRecord };

export function fenceStaleDeliveryForReconcile(
  store: SqliteStateStore,
  deliveryId: string,
): FenceForReconcileResult {
  return store.runInTransactionWithConnection((db) => {
    const existing = readDeliveryById(db, deliveryId);
    if (existing === null) {
      return { outcome: "not_found" };
    }
    if (existing.status === "intent" || existing.status === "committed" || existing.status === "pushing") {
      const nowMs = Date.now();
      if (isDeliveryLeaseActive(existing, nowMs)) {
        return { outcome: "active_lease", record: existing };
      }
      const nowIso = new Date(nowMs).toISOString();
      db.prepare(
        `UPDATE git_deliveries
         SET owner_instance_id = NULL,
             owner_pid = NULL,
             owner_hostname = NULL,
             lease_token = NULL,
             lease_expires_at = NULL,
             lease_epoch = lease_epoch + 1,
             updated_at = ?
         WHERE delivery_id = ? AND lease_epoch = ?`,
      ).run(nowIso, deliveryId, existing.leaseEpoch);
      syncPushingRetryRequests(
        db,
        deliveryId,
        "needs_inspection",
        "delivery_lease_expired",
        "原重推执行实例租约已失效，已交由核查流程接管。",
        nowIso,
      );
      return { outcome: "fenced", record: readDeliveryById(db, deliveryId)! };
    }
    return { outcome: "ready", record: existing };
  });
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
  readonly lease: DeliveryLeaseAcquisitionInput;
}

export type CreateDeliveryIntentResult =
  | { readonly outcome: "created"; readonly record: GitDeliveryRecord; readonly lease: DeliveryExecutionLease }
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
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const leaseExpiresAt = new Date(nowMs + input.lease.leaseTtlMs).toISOString();
    const deliveryId = `dlv-${randomUUID()}`;
    const initialEpoch = 1;
    db.prepare(
      `INSERT INTO git_deliveries (
        delivery_id, task_id, project_id, requirement_version, candidate_id,
        candidate_digest, candidate_tree_sha, evidence_fingerprint, baseline_sha,
        remote_name, remote_url_display, remote_fingerprint, target_branch, target_ref,
        commit_message, commit_message_sha256, snapshot_digest, idempotency_key_hash,
        request_digest, approval_key, status, commit_sha, bundle_rel_path,
        remote_head_sha, remote_check_at, retry_token,
        owner_instance_id, owner_pid, owner_hostname, lease_token, lease_epoch, lease_expires_at, heartbeat_at,
        failure_code, failure_message,
        created_at, updated_at, pushed_at
      ) VALUES (
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, 'intent', NULL, NULL,
        NULL, NULL, NULL,
        ?, ?, ?, ?, ?, ?, ?,
        NULL, NULL,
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
      input.lease.ownerInstanceId,
      input.lease.ownerPid,
      input.lease.ownerHostname,
      input.lease.leaseToken,
      initialEpoch,
      leaseExpiresAt,
      now,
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
        leaseEpoch: initialEpoch,
      },
      createdAt: now,
    });
    const created = readDeliveryById(db, deliveryId);
    if (created === null) {
      throw new Error(`Failed to reload newly inserted delivery ${deliveryId}.`);
    }
    return {
      outcome: "created",
      record: created,
      lease: {
        deliveryId,
        ownerInstanceId: input.lease.ownerInstanceId,
        ownerPid: input.lease.ownerPid,
        ownerHostname: input.lease.ownerHostname,
        leaseToken: input.lease.leaseToken,
        leaseEpoch: initialEpoch,
      },
    };
  });
}

export function recordDeliveryCommit(
  store: SqliteStateStore,
  deliveryId: string,
  commitSha: string,
  bundleRelPath: string,
  options: { readonly expectedLease: DeliveryExecutionLease; readonly expectedIntent: GitDeliveryRecord },
): GitDeliveryRecord {
  return store.runInTransactionWithConnection((db) => {
    const existing = readDeliveryById(db, deliveryId);
    if (existing === null) {
      throw new GitDeliveryError(404, "delivery_not_found", `未找到交付记录：${deliveryId}`);
    }
    assertExpectedLeaseMatches(existing, options.expectedLease, Date.now());
    const binding = commitBinding(existing, commitSha);
    if (binding !== commitBinding(options.expectedIntent, commitSha)) {
      throw new GitDeliveryError(409, "delivery_record_corrupted", "创建提交时交付记录与原批准对象不一致。");
    }
    if (existing.status !== "intent") {
      throw new GitDeliveryError(
        409,
        "delivery_state_conflict",
        `交付记录 ${deliveryId} 当前状态为 ${existing.status}，不允许写入提交。`,
        { deliveryId, status: existing.status },
      );
    }
    const now = new Date().toISOString();
    db.prepare(
      `UPDATE git_deliveries
       SET status = 'committed',
           commit_sha = ?,
           bundle_rel_path = ?,
           updated_at = ?
       WHERE delivery_id = ? AND status = 'intent'`,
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
        commitBinding: binding,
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
  options?: {
    readonly expectedStatuses?: readonly GitDeliveryStatus[];
    readonly expectedLease?: DeliveryExecutionLease;
  },
): GitDeliveryRecord {
  return store.runInTransactionWithConnection((db) => {
    const existing = readDeliveryById(db, deliveryId);
    if (existing === null) {
      throw new GitDeliveryError(404, "delivery_not_found", `未找到交付记录：${deliveryId}`);
    }
    if (options?.expectedLease !== undefined) {
      assertExpectedLeaseMatches(existing, options.expectedLease, Date.now());
    }
    const expectedStatuses = options?.expectedStatuses ?? ["committed"];
    if (!expectedStatuses.includes(existing.status)) {
      throw new GitDeliveryError(
        409,
        existing.status === "pushed" ? "delivery_already_pushed" : "delivery_in_progress",
        `交付记录 ${deliveryId} 当前状态为 ${existing.status}，不允许进入推送状态。`,
        { deliveryId, status: existing.status },
      );
    }
    if (existing.commitSha === null) {
      throw new GitDeliveryError(409, "delivery_commit_missing", "交付记录缺少已持久化的提交 SHA，禁止进入推送状态。");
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
      `正在将提交 ${existing.commitSha} 推送到 ${existing.remoteName}/${existing.targetBranch}。`,
      null,
    );
    return readDeliveryById(db, deliveryId)!;
  });
}

export interface ClaimRetryPushInput {
  readonly taskId: string;
  readonly deliveryId: string;
  readonly idempotencyKeyHash: string;
  readonly requestDigest: string;
  readonly expectedCommitSha: string;
  readonly expectedRemoteFingerprint: string;
  readonly expectedTargetBranch: string;
  readonly expectedRetryToken: string;
  readonly lease: DeliveryLeaseAcquisitionInput;
  readonly validateRecord?: (record: GitDeliveryRecord) => { readonly ok: true } | { readonly ok: false; readonly reason: string };
}

export type ClaimRetryPushResult =
  | { readonly outcome: "claimed"; readonly record: GitDeliveryRecord; readonly retryRequestId: string; readonly lease: DeliveryExecutionLease }
  | { readonly outcome: "idempotent_replay"; readonly record: GitDeliveryRecord }
  | { readonly outcome: "idempotency_conflict" }
  | { readonly outcome: "retry_needs_inspection"; readonly record: GitDeliveryRecord | null; readonly failureCode: string | null }
  | { readonly outcome: "retry_already_failed"; readonly record: GitDeliveryRecord | null; readonly failureCode: string | null }
  | { readonly outcome: "record_corrupted"; readonly record: GitDeliveryRecord; readonly reason: string }
  | { readonly outcome: "not_found" }
  | { readonly outcome: "already_pushed"; readonly record: GitDeliveryRecord }
  | { readonly outcome: "in_progress"; readonly record: GitDeliveryRecord }
  | { readonly outcome: "reconcile_required"; readonly record: GitDeliveryRecord }
  | { readonly outcome: "retry_token_mismatch"; readonly record: GitDeliveryRecord }
  | { readonly outcome: "snapshot_mismatch"; readonly record: GitDeliveryRecord };

export function claimDeliveryForRetryPushAtomically(
  store: SqliteStateStore,
  input: ClaimRetryPushInput,
): ClaimRetryPushResult {
  return store.runInTransactionWithConnection((db) => {
    if (!hasGitDeliveriesTable(db) || !hasGitDeliveryRetryRequestsTable(db)) {
      throw new GitDeliveryError(500, "delivery_schema_missing", "状态库缺少交付或重推幂等表，无法执行重推。");
    }
    // 1. Check persisted retryPush idempotency key FIRST (prevents cross-reconcile replay of failed/old requests).
    const existingRetryRow = db
      .prepare("SELECT * FROM git_delivery_retry_requests WHERE task_id = ? AND idempotency_key_hash = ?")
      .get(input.taskId, input.idempotencyKeyHash) as SqlRow | undefined;
    if (existingRetryRow !== undefined) {
      const retryReq = parseRetryRequestRow(existingRetryRow);
      if (retryReq.requestDigest !== input.requestDigest) {
        return { outcome: "idempotency_conflict" };
      }
      const linked = readDeliveryById(db, retryReq.deliveryId);
      if (retryReq.status === "pushed" && linked !== null && linked.status === "pushed") {
        return { outcome: "idempotent_replay", record: linked };
      }
      if (retryReq.status === "pushing" && linked !== null) {
        return { outcome: "in_progress", record: linked };
      }
      if (retryReq.status === "needs_inspection") {
        return { outcome: "retry_needs_inspection", record: linked, failureCode: retryReq.failureCode };
      }
      return { outcome: "retry_already_failed", record: linked, failureCode: retryReq.failureCode };
    }

    const existing = readDeliveryById(db, input.deliveryId);
    if (existing === null || existing.taskId !== input.taskId) {
      return { outcome: "not_found" };
    }
    if (input.validateRecord !== undefined) {
      const valid = input.validateRecord(existing);
      if (!valid.ok) {
        return { outcome: "record_corrupted", record: existing, reason: valid.reason };
      }
    }
    if (existing.status === "pushed") {
      return { outcome: "already_pushed", record: existing };
    }
    const pushedRow = db
      .prepare("SELECT * FROM git_deliveries WHERE task_id = ? AND status = 'pushed' LIMIT 1")
      .get(input.taskId) as SqlRow | undefined;
    if (pushedRow !== undefined) {
      return { outcome: "already_pushed", record: parseDeliveryRow(pushedRow) };
    }
    if (existing.status === "intent" || existing.status === "committed" || existing.status === "pushing") {
      return { outcome: "in_progress", record: existing };
    }
    const otherInFlightRow = db
      .prepare(
        `SELECT * FROM git_deliveries
         WHERE task_id = ? AND delivery_id <> ? AND status IN ('intent', 'committed', 'pushing')
         LIMIT 1`,
      )
      .get(input.taskId, input.deliveryId) as SqlRow | undefined;
    if (otherInFlightRow !== undefined) {
      return { outcome: "in_progress", record: parseDeliveryRow(otherInFlightRow) };
    }
    if (!canRetrySameCommitRecord(existing)) {
      return { outcome: "reconcile_required", record: existing };
    }
    if (existing.retryToken !== input.expectedRetryToken) {
      return { outcome: "retry_token_mismatch", record: existing };
    }
    if (
      existing.commitSha !== input.expectedCommitSha ||
      existing.remoteFingerprint !== input.expectedRemoteFingerprint ||
      existing.targetBranch !== input.expectedTargetBranch
    ) {
      return { outcome: "snapshot_mismatch", record: existing };
    }

    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const leaseExpiresAt = new Date(nowMs + input.lease.leaseTtlMs).toISOString();
    const nextEpoch = existing.leaseEpoch + 1;
    const retryRequestId = `rtreq-${randomUUID()}`;

    // Atomically consume retry_token, record retry idempotency row, and acquire new execution lease.
    const updateInfo = db
      .prepare(
        `UPDATE git_deliveries
         SET status = 'pushing',
             retry_token = NULL,
             owner_instance_id = ?,
             owner_pid = ?,
             owner_hostname = ?,
             lease_token = ?,
             lease_epoch = ?,
             lease_expires_at = ?,
             heartbeat_at = ?,
             failure_code = NULL,
             failure_message = NULL,
             updated_at = ?
         WHERE delivery_id = ?
           AND status = 'needs_inspection'
           AND retry_token = ?
           AND lease_epoch = ?`,
      )
      .run(
        input.lease.ownerInstanceId,
        input.lease.ownerPid,
        input.lease.ownerHostname,
        input.lease.leaseToken,
        nextEpoch,
        leaseExpiresAt,
        now,
        now,
        input.deliveryId,
        input.expectedRetryToken,
        existing.leaseEpoch,
      );
    if (Number(updateInfo.changes) !== 1) {
      const latest = readDeliveryById(db, input.deliveryId)!;
      return { outcome: "in_progress", record: latest };
    }

    db.prepare(
      `INSERT INTO git_delivery_retry_requests (
        retry_request_id, task_id, delivery_id, idempotency_key_hash, request_digest,
        retry_token, status, failure_code, failure_message, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'pushing', NULL, NULL, ?, ?)`,
    ).run(
      retryRequestId,
      input.taskId,
      input.deliveryId,
      input.idempotencyKeyHash,
      input.requestDigest,
      input.expectedRetryToken,
      now,
      now,
    );

    transitionTaskIfAllowed(
      store,
      existing.taskId,
      "delivering",
      `正在重推原提交 ${existing.commitSha} 到 ${existing.remoteName}/${existing.targetBranch}。`,
      null,
    );
    return {
      outcome: "claimed",
      record: readDeliveryById(db, input.deliveryId)!,
      retryRequestId,
      lease: {
        deliveryId: input.deliveryId,
        ownerInstanceId: input.lease.ownerInstanceId,
        ownerPid: input.lease.ownerPid,
        ownerHostname: input.lease.ownerHostname,
        leaseToken: input.lease.leaseToken,
        leaseEpoch: nextEpoch,
      },
    };
  });
}

export function markDeliveryPushed(
  store: SqliteStateStore,
  deliveryId: string,
  remoteHeadSha: string,
  eventType: Extract<OrchestrationEventType, "delivery_pushed" | "delivery_reconciled"> = "delivery_pushed",
  options: { readonly expectedRecord: GitDeliveryRecord; readonly expectedLease?: DeliveryExecutionLease; readonly expectedLeaseEpoch?: number },
): GitDeliveryRecord {
  const result = store.runInTransactionWithConnection((db) => {
    const existing = readDeliveryById(db, deliveryId);
    if (existing === null) {
      throw new GitDeliveryError(404, "delivery_not_found", `未找到交付记录：${deliveryId}`);
    }
    if (options.expectedLease !== undefined) {
      assertExpectedLeaseMatches(existing, options.expectedLease, Date.now());
    } else {
      if (isDeliveryLeaseActive(existing, Date.now())) {
        throw new GitDeliveryError(
          409,
          "delivery_in_progress",
          "该交付记录正由活跃执行实例持有租约，禁止外部核查并发覆盖状态。",
          { deliveryId, status: existing.status },
        );
      }
      if (options.expectedLeaseEpoch !== undefined && existing.leaseEpoch !== options.expectedLeaseEpoch) {
        throw new GitDeliveryError(
          409,
          "delivery_in_progress",
          "交付记录的执行世代已发生变化，请重新核查状态后再试。",
          { deliveryId, expectedEpoch: options.expectedLeaseEpoch, actualEpoch: existing.leaseEpoch },
        );
      }
    }
    const expected = options.expectedRecord;
    if (existing.commitSha !== remoteHeadSha ||
        !matchesExpectedCommit(store, existing, expected) ||
        existing.status !== expected.status ||
        (existing.status === "pushed" && existing.remoteHeadSha !== remoteHeadSha)) {
      // Commit the inspection state before reporting the mismatch to the caller.
      if (existing.status !== "pushed" && existing.status !== "failed") {
        markDeliveryNeedsInspection(store, deliveryId, "delivery_record_corrupted",
          "远端观测、交付记录与原始提交不一致，禁止确认完成。", {
            ...options, remoteHeadSha, remoteCheckAt: new Date().toISOString(), retryToken: null,
          });
      }
      return null;
    }
    if (existing.status === "pushed") {
      return existing;
    }
    if (existing.status === "failed" || existing.commitSha === null) {
      throw new GitDeliveryError(
        409,
        "delivery_state_conflict",
        `交付记录 ${deliveryId} 当前状态为 ${existing.status}，不允许标记为已推送。`,
        { deliveryId, status: existing.status },
      );
    }
    const now = new Date().toISOString();
    db.prepare(
      `UPDATE git_deliveries
       SET status = 'pushed',
           remote_head_sha = ?,
           remote_check_at = ?,
           retry_token = NULL,
           owner_instance_id = NULL,
           owner_pid = NULL,
           owner_hostname = NULL,
           lease_token = NULL,
           lease_expires_at = NULL,
           lease_epoch = lease_epoch + 1,
           failure_code = NULL,
           failure_message = NULL,
           updated_at = ?,
           pushed_at = COALESCE(pushed_at, ?)
       WHERE delivery_id = ?`,
    ).run(remoteHeadSha, now, now, now, deliveryId);
    syncPushingRetryRequests(db, deliveryId, "pushed", null, null, now);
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
  if (result === null) {
    throw new GitDeliveryError(409, "delivery_record_corrupted", "交付记录与原始提交或远端观测不一致。", { deliveryId });
  }
  return result;
}

export function markDeliveryFailed(
  store: SqliteStateStore,
  deliveryId: string,
  failureCode: string,
  failureMessage: string,
  options?: {
    readonly restoreTaskToReady?: boolean;
    readonly remoteHeadSha?: string | null;
    readonly remoteCheckAt?: string | null;
    readonly expectedStatuses?: readonly GitDeliveryStatus[];
    readonly expectedLease?: DeliveryExecutionLease;
    readonly expectedLeaseEpoch?: number;
  },
): GitDeliveryRecord {
  return store.runInTransactionWithConnection((db) => {
    const existing = readDeliveryById(db, deliveryId);
    if (existing === null) {
      throw new GitDeliveryError(404, "delivery_not_found", `未找到交付记录：${deliveryId}`);
    }
    if (options?.expectedLease !== undefined) {
      assertExpectedLeaseMatches(existing, options.expectedLease, Date.now());
    } else {
      if (isDeliveryLeaseActive(existing, Date.now())) {
        throw new GitDeliveryError(
          409,
          "delivery_in_progress",
          "该交付记录正由活跃执行实例持有租约，禁止外部操作覆盖为失败状态。",
          { deliveryId, status: existing.status },
        );
      }
      if (options?.expectedLeaseEpoch !== undefined && existing.leaseEpoch !== options.expectedLeaseEpoch) {
        throw new GitDeliveryError(
          409,
          "delivery_in_progress",
          "交付记录的执行世代已发生变化，无法回写为失败状态。",
          { deliveryId, expectedEpoch: options.expectedLeaseEpoch, actualEpoch: existing.leaseEpoch },
        );
      }
    }
    if (existing.status === "pushed") {
      throw new GitDeliveryError(409, "delivery_already_pushed", "交付记录已确认推送成功，禁止回写为失败状态。");
    }
    if (options?.expectedStatuses !== undefined && !options.expectedStatuses.includes(existing.status)) {
      throw new GitDeliveryError(
        409,
        "delivery_state_conflict",
        `交付记录状态已变更为 ${existing.status}，无法标记为失败。`,
        { deliveryId, status: existing.status },
      );
    }
    const now = new Date().toISOString();
    const safeMessage = redactText(failureMessage);
    db.prepare(
      `UPDATE git_deliveries
       SET status = 'failed',
           remote_head_sha = COALESCE(?, remote_head_sha),
           remote_check_at = COALESCE(?, remote_check_at),
           retry_token = NULL,
           owner_instance_id = NULL,
           owner_pid = NULL,
           owner_hostname = NULL,
           lease_token = NULL,
           lease_expires_at = NULL,
           lease_epoch = lease_epoch + 1,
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
    syncPushingRetryRequests(db, deliveryId, "failed", failureCode, safeMessage, now);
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
      businessDedupKey: `delivery_failed:${deliveryId}:${failureCode}:${now}:${randomUUID().slice(0, 8)}`,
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
    readonly retryToken?: string | null;
    readonly expectedRecord?: GitDeliveryRecord;
    readonly eventType?: Extract<OrchestrationEventType, "delivery_needs_inspection" | "delivery_reconciled">;
    readonly expectedLease?: DeliveryExecutionLease;
    readonly expectedLeaseEpoch?: number;
  },
): GitDeliveryRecord {
  return store.runInTransactionWithConnection((db) => {
    const existing = readDeliveryById(db, deliveryId);
    if (existing === null) {
      throw new GitDeliveryError(404, "delivery_not_found", `未找到交付记录：${deliveryId}`);
    }
    if (options?.expectedLease !== undefined) {
      assertExpectedLeaseMatches(existing, options.expectedLease, Date.now());
    } else {
      if (isDeliveryLeaseActive(existing, Date.now())) {
        throw new GitDeliveryError(
          409,
          "delivery_in_progress",
          "该交付记录正由活跃执行实例持有租约，禁止外部核查并发覆盖为待核查状态。",
          { deliveryId, status: existing.status },
        );
      }
      if (options?.expectedLeaseEpoch !== undefined && existing.leaseEpoch !== options.expectedLeaseEpoch) {
        throw new GitDeliveryError(
          409,
          "delivery_in_progress",
          "交付记录的执行世代已发生变化，请重新核查状态后再试。",
          { deliveryId, expectedEpoch: options.expectedLeaseEpoch, actualEpoch: existing.leaseEpoch },
        );
      }
    }
    if (existing.status === "pushed") {
      throw new GitDeliveryError(409, "delivery_already_pushed", "交付记录已确认推送成功，禁止回写为待核查状态。");
    }
    const now = new Date().toISOString();
    const safeMessage = redactText(failureMessage);
    const nextRemoteHeadSha = options && "remoteHeadSha" in options ? (options.remoteHeadSha ?? null) : existing.remoteHeadSha;
    const nextRemoteCheckAt = options && "remoteCheckAt" in options ? (options.remoteCheckAt ?? null) : existing.remoteCheckAt;
    if (options?.retryToken && (!options.expectedRecord ||
        existing.bundleRelPath !== options.expectedRecord.bundleRelPath ||
        !matchesExpectedCommit(store, existing, options.expectedRecord))) {
      throw new GitDeliveryError(409, "delivery_record_corrupted", "核查期间交付对象发生变化，禁止签发重推令牌。");
    }
    // Default to NULL so only an explicit reconcile remote_absent_verified call grants a single-use retry token.
    const nextRetryToken = options && "retryToken" in options ? (options.retryToken ?? null) : null;
    db.prepare(
      `UPDATE git_deliveries
       SET status = 'needs_inspection',
           remote_head_sha = ?,
           remote_check_at = ?,
           retry_token = ?,
           owner_instance_id = NULL,
           owner_pid = NULL,
           owner_hostname = NULL,
           lease_token = NULL,
           lease_expires_at = NULL,
           lease_epoch = lease_epoch + 1,
           failure_code = ?,
           failure_message = ?,
           updated_at = ?
       WHERE delivery_id = ?`,
    ).run(nextRemoteHeadSha, nextRemoteCheckAt, nextRetryToken, failureCode, safeMessage, now, deliveryId);
    syncPushingRetryRequests(db, deliveryId, "needs_inspection", failureCode, safeMessage, now);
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
      businessDedupKey: `${eventType}:${deliveryId}:${now}:${randomUUID().slice(0, 8)}`,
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
  readonly skippedActiveCount: number;
  readonly affectedTaskIds: readonly string[];
}

export function recoverInterruptedGitDeliveriesOnStartup(
  store: SqliteStateStore,
): StartupDeliveryRecoverySummary {
  return store.runInTransactionWithConnection((db) => {
    if (!hasGitDeliveriesTable(db)) {
      return { recoveredIntentCount: 0, flaggedInspectionCount: 0, skippedActiveCount: 0, affectedTaskIds: [] };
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
    let skippedActiveCount = 0;
    const affectedTaskIds = new Set<string>();
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    for (const row of rows) {
      const record = parseDeliveryRow(row);
      // Never hijack an active delivery held by a live instance with a valid unexpired lease!
      if (isDeliveryLeaseActive(record, nowMs)) {
        skippedActiveCount += 1;
        continue;
      }
      affectedTaskIds.add(record.taskId);
      if (record.status === "intent" && record.commitSha === null) {
        const msg = "服务重启中断了尚未生成提交的交付意图，未发生任何远端推送，请重新核对后发起交付。";
        db.prepare(
          `UPDATE git_deliveries
           SET status = 'failed',
               retry_token = NULL,
               owner_instance_id = NULL,
               owner_pid = NULL,
               owner_hostname = NULL,
               lease_token = NULL,
               lease_expires_at = NULL,
               lease_epoch = lease_epoch + 1,
               failure_code = 'delivery_interrupted_before_commit',
               failure_message = ?,
               updated_at = ?
           WHERE delivery_id = ?`,
        ).run(msg, now, record.deliveryId);
        syncPushingRetryRequests(db, record.deliveryId, "failed", "delivery_interrupted_before_commit", msg, now);
        transitionTaskIfAllowed(store, record.taskId, "ready_for_delivery", msg, null);
        store.appendEvent({
          taskId: record.taskId,
          requirementVersion: record.requirementVersion,
          candidateId: record.candidateId,
          eventType: "delivery_failed",
          businessDedupKey: `delivery_startup_intent_recovered:${record.deliveryId}:${now}:${randomUUID().slice(0, 8)}`,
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
               retry_token = NULL,
               owner_instance_id = NULL,
               owner_pid = NULL,
               owner_hostname = NULL,
               lease_token = NULL,
               lease_expires_at = NULL,
               lease_epoch = lease_epoch + 1,
               failure_code = 'delivery_push_unknown',
               failure_message = ?,
               updated_at = ?
           WHERE delivery_id = ?`,
        ).run(msg, now, record.deliveryId);
        syncPushingRetryRequests(db, record.deliveryId, "needs_inspection", "delivery_push_unknown", msg, now);
        transitionTaskIfAllowed(store, record.taskId, "needs_inspection", msg, "delivery_push_unknown");
        store.appendEvent({
          taskId: record.taskId,
          requirementVersion: record.requirementVersion,
          candidateId: record.candidateId,
          eventType: "delivery_needs_inspection",
          businessDedupKey: `delivery_startup_inspection:${record.deliveryId}:${now}:${randomUUID().slice(0, 8)}`,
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
      skippedActiveCount,
      affectedTaskIds: [...affectedTaskIds],
    };
  });
}
