import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLInputValue, SQLOutputValue, StatementSync } from "node:sqlite";
import { computeBufferSha256, matchesWorkbenchExecutionProfile } from "../orchestration/taskPrimitives.js";
import { validRequestEvent } from "../orchestration/v02cRecovery.js";
import type { SqliteStateStore } from "../stateStore.js";
import { isRecord } from "../types.js";
import type { TaskRecord } from "../stateTypes.js";
import type { V02CDecisionRecord } from "../v02cTypes.js";
import { hasDecisionNotificationsTable } from "./outboxSchema.js";
import {
  buildDecisionNotificationPayload,
  computeNotificationPayloadSha256,
  notificationTaskReference,
  parseDecisionNotificationPayload,
  sanitizeNotificationErrorSummary,
} from "./sanitizer.js";
import {
  canTransitionDecisionNotificationStatus,
  isDecisionNotificationChannel,
  isDecisionNotificationInvalidationReason,
  isDecisionNotificationStatus,
  isDecisionNotificationType,
  type CorruptedDecisionNotificationRecord,
  type DecisionNotificationCorruptionCode,
  type DecisionNotificationInspectResult,
  type DecisionNotificationInvalidationReason,
  type DecisionNotificationQueryResult,
  type DecisionNotificationRecord,
  type DecisionNotificationStatusUpdateInput,
  type DecisionNotificationType,
  type EnqueueDecisionNotificationInput,
  type EnqueueDecisionNotificationResult,
  type InvalidateDecisionNotificationsResult,
  type ListDecisionNotificationsFilter,
} from "./types.js";

type SqlRow = Record<string, SQLOutputValue>;

const DEFAULT_MAX_NOTIFICATION_ATTEMPTS = 3;
const SUPPORTED_PAYLOAD_VERSION = 1;
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

function prepareLossless(db: DatabaseSync, sql: string): StatementSync {
  const stmt = db.prepare(sql);
  stmt.setReadBigInts(true);
  return stmt;
}

function readTrustedNowMs(clock?: () => number): number {
  const nowMs = clock !== undefined ? clock() : Date.now();
  if (!Number.isFinite(nowMs)) {
    throw new Error(`Invalid trusted clock timestamp: ${String(nowMs)}.`);
  }
  return nowMs;
}

function tryString(row: SqlRow, key: string): string | null {
  const val = row[key];
  return typeof val === "string" ? val : null;
}

function asString(row: SqlRow, key: string): string {
  const val = row[key];
  if (typeof val !== "string") {
    throw new Error(`DecisionNotificationOutbox schema mismatch: expected string for "${key}".`);
  }
  return val;
}

function asNullableString(row: SqlRow, key: string): string | null {
  const val = row[key];
  if (val === null || val === undefined) {
    return null;
  }
  if (typeof val !== "string") {
    throw new Error(`DecisionNotificationOutbox schema mismatch: expected string|null for "${key}".`);
  }
  return val;
}

function asSafeInteger(row: SqlRow, key: string): number {
  const val = row[key];
  if (typeof val === "bigint") {
    if (val < MIN_SAFE_BIGINT || val > MAX_SAFE_BIGINT) {
      throw new Error(
        `DecisionNotificationOutbox schema mismatch: integer out of safe range for "${key}": ${val.toString()}.`,
      );
    }
    return Number(val);
  }
  if (typeof val === "number" && Number.isSafeInteger(val)) {
    return val;
  }
  throw new Error(`DecisionNotificationOutbox schema mismatch: expected safe integer for "${key}".`);
}

type CheckedNotificationRowResult =
  | { readonly ok: true; readonly record: DecisionNotificationRecord }
  | { readonly ok: false; readonly corrupted: CorruptedDecisionNotificationRecord };

function corruptedRow(
  row: SqlRow,
  failureCode: DecisionNotificationCorruptionCode,
  reason: string,
): CheckedNotificationRowResult {
  return {
    ok: false,
    corrupted: {
      notificationId: tryString(row, "notification_id"),
      taskId: tryString(row, "task_id"),
      decisionId: tryString(row, "decision_id"),
      status: tryString(row, "status"),
      failureCode,
      reason,
    },
  };
}

export function buildNotificationDedupKey(
  decisionId: string,
  notificationType: DecisionNotificationType = "decision_requested",
): string {
  return `${decisionId}:${notificationType}`;
}

function parseNotificationRowChecked(row: SqlRow): CheckedNotificationRowResult {
  let notificationId: string;
  let taskId: string;
  let decisionId: string;
  let requirementVersion: number;
  let notificationTypeRaw: string;
  let dedupKey: string;
  let channelRaw: string;
  let statusRaw: string;
  let payloadVersion: number;
  let payloadJson: string;
  let payloadSha256: string;
  let attemptCount: number;
  let maxAttempts: number;
  let nextAttemptAt: string | null;
  let leaseOwner: string | null;
  let leaseExpiresAt: string | null;
  let lastAttemptAt: string | null;
  let sentAt: string | null;
  let externalMessageId: string | null;
  let lastErrorCode: string | null;
  let lastErrorSummary: string | null;
  let invalidatedAt: string | null;
  let invalidationReasonRaw: string | null;
  let createdAt: string;
  let updatedAt: string;

  try {
    notificationId = asString(row, "notification_id");
    taskId = asString(row, "task_id");
    decisionId = asString(row, "decision_id");
    requirementVersion = asSafeInteger(row, "requirement_version");
    notificationTypeRaw = asString(row, "notification_type");
    dedupKey = asString(row, "dedup_key");
    channelRaw = asString(row, "channel");
    statusRaw = asString(row, "status");
    payloadVersion = asSafeInteger(row, "payload_version");
    payloadJson = asString(row, "payload_json");
    payloadSha256 = asString(row, "payload_sha256");
    attemptCount = asSafeInteger(row, "attempt_count");
    maxAttempts = asSafeInteger(row, "max_attempts");
    nextAttemptAt = asNullableString(row, "next_attempt_at");
    leaseOwner = asNullableString(row, "lease_owner");
    leaseExpiresAt = asNullableString(row, "lease_expires_at");
    lastAttemptAt = asNullableString(row, "last_attempt_at");
    sentAt = asNullableString(row, "sent_at");
    externalMessageId = asNullableString(row, "external_message_id");
    lastErrorCode = asNullableString(row, "last_error_code");
    lastErrorSummary = asNullableString(row, "last_error_summary");
    invalidatedAt = asNullableString(row, "invalidated_at");
    invalidationReasonRaw = asNullableString(row, "invalidation_reason");
    createdAt = asString(row, "created_at");
    updatedAt = asString(row, "updated_at");
  } catch (err: unknown) {
    return corruptedRow(
      row,
      "notification_schema_invalid",
      err instanceof Error ? err.message : String(err),
    );
  }

  if (
    notificationId.trim().length === 0 ||
    taskId.trim().length === 0 ||
    decisionId.trim().length === 0 ||
    requirementVersion < 1 ||
    attemptCount < 0 ||
    maxAttempts < 1 ||
    createdAt.trim().length === 0 ||
    updatedAt.trim().length === 0
  ) {
    return corruptedRow(
      row,
      "notification_schema_invalid",
      "Notification row contains empty required identifiers, timestamps, or out-of-range counters.",
    );
  }
  if (!isDecisionNotificationType(notificationTypeRaw)) {
    return corruptedRow(
      row,
      "notification_schema_invalid",
      `Invalid notification_type: ${notificationTypeRaw}`,
    );
  }
  if (dedupKey !== buildNotificationDedupKey(decisionId, notificationTypeRaw)) {
    return corruptedRow(
      row,
      "notification_schema_invalid",
      `Notification dedup_key mismatch: expected ${buildNotificationDedupKey(decisionId, notificationTypeRaw)}, got ${dedupKey}.`,
    );
  }
  if (!isDecisionNotificationChannel(channelRaw)) {
    return corruptedRow(row, "notification_schema_invalid", `Invalid channel: ${channelRaw}`);
  }
  if (!isDecisionNotificationStatus(statusRaw)) {
    return corruptedRow(row, "notification_schema_invalid", `Invalid status: ${statusRaw}`);
  }
  let invalidationReason: DecisionNotificationInvalidationReason | null = null;
  if (invalidationReasonRaw !== null) {
    if (!isDecisionNotificationInvalidationReason(invalidationReasonRaw)) {
      return corruptedRow(
        row,
        "notification_schema_invalid",
        `Invalid invalidation_reason: ${invalidationReasonRaw}`,
      );
    }
    invalidationReason = invalidationReasonRaw;
  }
  if (payloadVersion !== SUPPORTED_PAYLOAD_VERSION) {
    return corruptedRow(
      row,
      "notification_payload_version_unsupported",
      `Unsupported payload_version ${String(payloadVersion)} (expected ${String(SUPPORTED_PAYLOAD_VERSION)}).`,
    );
  }
  const computedSha = computeNotificationPayloadSha256(payloadJson);
  if (payloadSha256 !== computedSha) {
    return corruptedRow(
      row,
      "notification_payload_digest_mismatch",
      `Notification payload_sha256 mismatch for ${notificationId}.`,
    );
  }
  let payload;
  try {
    payload = parseDecisionNotificationPayload(payloadJson);
  } catch (err: unknown) {
    return corruptedRow(
      row,
      "notification_payload_corrupted",
      err instanceof Error ? err.message : String(err),
    );
  }
  if (payload.schemaVersion !== payloadVersion) {
    return corruptedRow(
      row,
      "notification_payload_version_unsupported",
      `Payload schemaVersion (${String(payload.schemaVersion)}) does not match payload_version (${String(payloadVersion)}).`,
    );
  }
  if (
    payload.notificationType !== notificationTypeRaw ||
    payload.taskId !== notificationTaskReference(taskId, !hasGeneratedTaskId(row)) ||
    payload.decisionId !== decisionId ||
    payload.requirementVersion !== requirementVersion
  ) {
    return corruptedRow(
      row,
      "notification_payload_mismatch",
      "Notification payload identity disagrees with the local outbox row or frozen execution profile.",
    );
  }

  return {
    ok: true,
    record: {
      notificationId,
      taskId,
      decisionId,
      requirementVersion,
      notificationType: notificationTypeRaw,
      dedupKey,
      channel: channelRaw,
      status: statusRaw,
      payloadVersion,
      payload,
      payloadJson,
      payloadSha256,
      attemptCount,
      maxAttempts,
      nextAttemptAt,
      leaseOwner,
      leaseExpiresAt,
      lastAttemptAt,
      sentAt,
      externalMessageId,
      lastErrorCode,
      lastErrorSummary,
      invalidatedAt,
      invalidationReason,
      createdAt,
      updatedAt,
    },
  };
}

function makeNotificationId(createdAt: string): string {
  const parsed = Date.parse(createdAt);
  const ts = Number.isFinite(parsed) ? parsed : Date.now();
  return `notif-${String(ts)}-${randomUUID().replace(/-/g, "").slice(0, 10)}`;
}

// Legacy profiles can be valid for local execution without proving the ID's origin.
// Read the same evidence for enqueue, dispatch and inspection, including batch reads.
const ORIGIN_COLUMNS = "t.config_snapshot_json, p.profile_binding, e.payload_json AS creation_payload";
const ORIGIN_JOINS = `
  LEFT JOIN v02c_task_policies p ON p.task_id = t.task_id
  LEFT JOIN events e ON e.seq = (
    SELECT seq FROM events WHERE task_id = t.task_id AND event_type = 'task_created' ORDER BY seq LIMIT 1
  ) AND e.processing_result = 'applied' AND t.workflow_mode = 'four_role_v02c'`;

const SELECT_NOTIFICATION = `
  SELECT n.*, ${ORIGIN_COLUMNS}
  FROM decision_notifications n LEFT JOIN tasks t ON t.task_id = n.task_id
  ${ORIGIN_JOINS}`;

function hasGeneratedTaskId(row: SqlRow | undefined): boolean {
  if (!row || typeof row["profile_binding"] !== "string") return false;
  try {
    const config: unknown = JSON.parse(asString(row, "config_snapshot_json"));
    if (!isRecord(config) || config["customTaskId"] !== false) return false;
    const creation: unknown = JSON.parse(asString(row, "creation_payload"));
    if (!isRecord(creation) || creation["policyBindingVersion"] !== 1) return false;
    const digest = computeBufferSha256(JSON.stringify(config));
    return creation["executionProfileDigest"] === digest && row["profile_binding"] === `v1:${digest}`;
  } catch {
    // A corrupt snapshot or event must not prevent inspection of unrelated rows.
    return false;
  }
}

function selectRawById(db: DatabaseSync, notificationId: string): SqlRow | null {
  const row = prepareLossless(
    db,
    `${SELECT_NOTIFICATION} WHERE n.notification_id = ?`,
  ).get(notificationId) as SqlRow | undefined;
  return row ?? null;
}

function selectRawByDecisionAndType(
  db: DatabaseSync,
  decisionId: string,
  notificationType: DecisionNotificationType,
): SqlRow | null {
  const row = prepareLossless(
    db,
    `${SELECT_NOTIFICATION} WHERE n.decision_id = ? AND n.notification_type = ?`,
  ).get(decisionId, notificationType) as SqlRow | undefined;
  return row ?? null;
}

function decisionsMatchAuthoritative(
  supplied: V02CDecisionRecord,
  authoritative: V02CDecisionRecord,
): boolean {
  return (
    supplied.decisionId === authoritative.decisionId &&
    supplied.taskId === authoritative.taskId &&
    supplied.issueKey === authoritative.issueKey &&
    supplied.sourceRole === authoritative.sourceRole &&
    supplied.stageType === authoritative.stageType &&
    supplied.round === authoritative.round &&
    supplied.nodeId === authoritative.nodeId &&
    supplied.attemptId === authoritative.attemptId &&
    supplied.requirementVersion === authoritative.requirementVersion &&
    supplied.candidateId === authoritative.candidateId &&
    supplied.status === authoritative.status &&
    supplied.question === authoritative.question &&
    supplied.description === authoritative.description &&
    supplied.recommendedOption === authoritative.recommendedOption &&
    supplied.createdAt === authoritative.createdAt &&
    supplied.expiresAt === authoritative.expiresAt &&
    JSON.stringify(supplied.options) === JSON.stringify(authoritative.options) &&
    JSON.stringify(supplied.evidenceRefs) === JSON.stringify(authoritative.evidenceRefs)
  );
}

function verifiedPayloadOptions(store: SqliteStateStore, task: TaskRecord, decision: V02CDecisionRecord) {
  if (!matchesWorkbenchExecutionProfile(store, task)) {
    throw new Error("Decision notification execution profile does not match the frozen task configuration.");
  }
  const requestEvents = store
    .listEvents(decision.taskId)
    .filter(
      (ev) =>
        ev.eventType === "decision_requested" &&
        ev.processingResult === "applied" &&
        ev.payload["decisionId"] === decision.decisionId,
    );
  if (requestEvents.length !== 1) {
    throw new Error(
      `Decision audit binding: expected unique applied decision_requested event, found ${String(requestEvents.length)}.`,
    );
  }
  const requestEvent = requestEvents[0]!;
  // Preserve the outbox's exact timestamp requirement even for legacy request events.
  if (requestEvent.createdAt !== decision.createdAt || !validRequestEvent(decision, requestEvent)) {
    throw new Error(
      "Decision no longer matches its original decision_requested audit binding.",
    );
  }
  const origin = store.withReadConnection(db =>
    db.prepare(`SELECT ${ORIGIN_COLUMNS} FROM tasks t ${ORIGIN_JOINS} WHERE t.task_id = ?`).get(task.taskId),
  );
  return { customTaskId: !hasGeneratedTaskId(origin), extraRedactor: (text: string) => store.sanitizeText(text) };
}

function verifyNotificationDispatchEligibility(
  store: SqliteStateStore,
  notification: DecisionNotificationRecord,
  trustedNowMs: number,
): void {
  const task = store.getTask(notification.taskId);
  if (task === null) {
    throw new Error(
      `Cannot transition notification ${notification.notificationId}: task not found.`,
    );
  }
  if (task.workflowMode !== "four_role_v02c" || task.status !== "waiting_decision") {
    throw new Error(
      `Cannot transition notification ${notification.notificationId}: task is ${task.status} (expected waiting_decision).`,
    );
  }
  if (task.currentRequirementVersion !== notification.requirementVersion) {
    throw new Error(
      `Cannot transition notification ${notification.notificationId}: task requirement version is v${String(task.currentRequirementVersion)}, notification targets v${String(notification.requirementVersion)}.`,
    );
  }
  const decision = store.getV02CDecision(notification.decisionId);
  if (decision === null || decision.taskId !== notification.taskId) {
    throw new Error(
      `Cannot transition notification ${notification.notificationId}: authoritative decision ${notification.decisionId} is missing or mismatched.`,
    );
  }
  if (decision.status !== "pending") {
    throw new Error(
      `Cannot transition notification ${notification.notificationId}: decision ${decision.decisionId} is ${decision.status} (expected pending).`,
    );
  }
  if (decision.requirementVersion !== notification.requirementVersion) {
    throw new Error(
      `Cannot transition notification ${notification.notificationId}: decision requirement version v${String(decision.requirementVersion)} disagrees with notification v${String(notification.requirementVersion)}.`,
    );
  }
  if (
    decision.createdAt !== notification.payload.createdAt ||
    decision.expiresAt !== notification.payload.expiresAt
  ) {
    throw new Error(
      `Cannot transition notification ${notification.notificationId}: decision deadline metadata does not match original notification payload.`,
    );
  }
  const createdAtMs = Date.parse(decision.createdAt);
  const expiresAtMs = Date.parse(decision.expiresAt);
  if (!Number.isFinite(createdAtMs) || !Number.isFinite(expiresAtMs) || expiresAtMs <= createdAtMs) {
    throw new Error(
      `Cannot transition notification ${notification.notificationId}: decision ${decision.decisionId} has invalid deadline window.`,
    );
  }
  if (trustedNowMs < createdAtMs || trustedNowMs >= expiresAtMs) {
    throw new Error(
      `Cannot transition notification ${notification.notificationId}: decision ${decision.decisionId} deadline (${decision.expiresAt}) has expired or not started at ${new Date(trustedNowMs).toISOString()}.`,
    );
  }
  const options = verifiedPayloadOptions(store, task, decision);
  // Re-derive the controlled payload from the authoritative decision and verify exact content match
  // (body, options, recommendedOption, actionHint, metadata) to reject identity-matching content tampering.
  const expected = buildDecisionNotificationPayload(
    decision,
    notification.notificationType,
    options,
  );
  if (
    notification.payloadSha256 !== expected.payloadSha256 ||
    notification.payloadJson !== expected.payloadJson
  ) {
    throw new Error(
      `Cannot transition notification ${notification.notificationId}: stored payload content does not match authoritative controlled payload for decision ${decision.decisionId}.`,
    );
  }
}

/**
 * Persists an outbox notification inside the caller's active SQLite transaction
 * (or starts one if not already inside a transaction). Never invokes any external service.
 * Re-reads the trusted clock AFTER acquiring the SQLite write lock, strictly builds the
 * notification from the authoritative DB decision record, rejects non-pending/expired/stale/mismatched
 * requests, and enforces DB-level uniqueness on (decision_id, notification_type).
 */
export function enqueueDecisionNotification(
  store: SqliteStateStore,
  input: EnqueueDecisionNotificationInput,
): EnqueueDecisionNotificationResult {
  const notificationType: DecisionNotificationType = input.notificationType ?? "decision_requested";
  const channel = input.channel ?? "local_outbox";
  const maxAttempts = Math.max(1, Math.floor(input.maxAttempts ?? DEFAULT_MAX_NOTIFICATION_ATTEMPTS));

  return store.runInTransactionWithConnection((db) => {
    const trustedNowMs = readTrustedNowMs(input.now);
    const authoritative = store.getV02CDecision(input.decision.decisionId);
    if (authoritative === null) {
      throw new Error(
        `Cannot enqueue notification for missing or mismatched decision ${input.decision.decisionId}.`,
      );
    }
    const task = store.getTask(authoritative.taskId);
    if (task === null) {
      throw new Error(
        `Cannot enqueue notification for decision ${authoritative.decisionId}: task not found.`,
      );
    }
    if (task.workflowMode !== "four_role_v02c" || task.status !== "waiting_decision") {
      throw new Error(
        `Cannot enqueue notification for decision ${authoritative.decisionId}: task is ${task.status} (expected waiting_decision).`,
      );
    }
    if (authoritative.status !== "pending") {
      throw new Error(
        `Cannot enqueue notification for decision ${authoritative.decisionId}: decision status is ${authoritative.status} (expected pending).`,
      );
    }
    if (authoritative.requirementVersion !== task.currentRequirementVersion) {
      throw new Error(
        `Cannot enqueue notification for stale decision ${authoritative.decisionId}: decision targets v${String(authoritative.requirementVersion)}, task is at v${String(task.currentRequirementVersion)}.`,
      );
    }
    const createdAtMs = Date.parse(authoritative.createdAt);
    const expiresAtMs = Date.parse(authoritative.expiresAt);
    if (!Number.isFinite(createdAtMs) || !Number.isFinite(expiresAtMs) || expiresAtMs <= createdAtMs) {
      throw new Error(
        `Cannot enqueue notification for decision ${authoritative.decisionId}: invalid deadline window.`,
      );
    }
    if (trustedNowMs < createdAtMs || trustedNowMs >= expiresAtMs) {
      throw new Error(
        `Cannot enqueue notification for expired or out-of-window decision ${authoritative.decisionId} (expiresAt=${authoritative.expiresAt}, now=${new Date(trustedNowMs).toISOString()}).`,
      );
    }
    if (!decisionsMatchAuthoritative(input.decision, authoritative)) {
      throw new Error(
        `Cannot enqueue notification for decision ${authoritative.decisionId}: supplied decision payload does not match authoritative database record.`,
      );
    }

    // Validate the persisted event after storage redaction and before committing the pause.
    const options = verifiedPayloadOptions(store, task, authoritative);
    const createdAt = input.createdAt ?? authoritative.createdAt;
    if (!Number.isFinite(Date.parse(createdAt))) {
      throw new Error(`Invalid notification createdAt timestamp: ${createdAt}`);
    }
    const dedupKey = buildNotificationDedupKey(authoritative.decisionId, notificationType);
    const { payloadJson, payloadSha256 } = buildDecisionNotificationPayload(
      authoritative,
      notificationType,
      options,
    );
    const notificationId = makeNotificationId(createdAt);

    const result = db
      .prepare(
        `INSERT INTO decision_notifications (
          notification_id,
          task_id,
          decision_id,
          requirement_version,
          notification_type,
          dedup_key,
          channel,
          status,
          payload_version,
          payload_json,
          payload_sha256,
          attempt_count,
          max_attempts,
          next_attempt_at,
          created_at,
          updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 1, ?, ?, 0, ?, ?, ?, ?)
        ON CONFLICT(decision_id, notification_type) DO NOTHING`,
      )
      .run(
        notificationId,
        authoritative.taskId,
        authoritative.decisionId,
        authoritative.requirementVersion,
        notificationType,
        dedupKey,
        channel,
        payloadJson,
        payloadSha256,
        maxAttempts,
        createdAt,
        createdAt,
        createdAt,
      );

    const created = Number(result.changes) > 0;
    const rawStored = created
      ? selectRawById(db, notificationId)
      : selectRawByDecisionAndType(db, authoritative.decisionId, notificationType);
    if (rawStored === null) {
      throw new Error(
        `Failed to reload decision notification for (${authoritative.decisionId}, ${notificationType}).`,
      );
    }
    const parsed = parseNotificationRowChecked(rawStored);
    if (!parsed.ok) {
      throw new Error(
        `Existing decision notification for (${authoritative.decisionId}, ${notificationType}) is corrupted (${parsed.corrupted.failureCode}): ${parsed.corrupted.reason}`,
      );
    }
    return {
      created,
      deduplicated: !created,
      notification: parsed.record,
    };
  });
}

export function inspectDecisionNotification(
  store: SqliteStateStore,
  notificationId: string,
): DecisionNotificationInspectResult {
  return store.withReadConnection((db) => {
    if (!hasDecisionNotificationsTable(db)) {
      return { notification: null, corrupted: null };
    }
    const raw = selectRawById(db, notificationId);
    if (raw === null) {
      return { notification: null, corrupted: null };
    }
    const parsed = parseNotificationRowChecked(raw);
    return parsed.ok
      ? { notification: parsed.record, corrupted: null }
      : { notification: null, corrupted: parsed.corrupted };
  });
}

export function inspectDecisionNotificationByDecision(
  store: SqliteStateStore,
  decisionId: string,
  notificationType: DecisionNotificationType = "decision_requested",
): DecisionNotificationInspectResult {
  return store.withReadConnection((db) => {
    if (!hasDecisionNotificationsTable(db)) {
      return { notification: null, corrupted: null };
    }
    const raw = selectRawByDecisionAndType(db, decisionId, notificationType);
    if (raw === null) {
      return { notification: null, corrupted: null };
    }
    const parsed = parseNotificationRowChecked(raw);
    return parsed.ok
      ? { notification: parsed.record, corrupted: null }
      : { notification: null, corrupted: parsed.corrupted };
  });
}

export function inspectDecisionNotifications(
  store: SqliteStateStore,
  filter?: ListDecisionNotificationsFilter,
): DecisionNotificationQueryResult {
  return store.withReadConnection((db) => {
    if (!hasDecisionNotificationsTable(db)) {
      return { notifications: [], corrupted: [] };
    }
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter?.taskId !== undefined) {
      clauses.push("n.task_id = ?");
      params.push(filter.taskId);
    }
    if (filter?.decisionId !== undefined) {
      clauses.push("n.decision_id = ?");
      params.push(filter.decisionId);
    }
    if (filter?.status !== undefined) {
      clauses.push("n.status = ?");
      params.push(filter.status);
    }
    if (filter?.requirementVersion !== undefined) {
      clauses.push("n.requirement_version = ?");
      params.push(filter.requirementVersion);
    }
    const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = prepareLossless(
      db,
      `${SELECT_NOTIFICATION} ${whereClause} ORDER BY n.created_at ASC, n.notification_id ASC`,
    ).all(...params) as SqlRow[];
    const notifications: DecisionNotificationRecord[] = [];
    const corrupted: CorruptedDecisionNotificationRecord[] = [];
    for (const row of rows) {
      const parsed = parseNotificationRowChecked(row);
      if (parsed.ok) {
        notifications.push(parsed.record);
      } else {
        corrupted.push(parsed.corrupted);
      }
    }
    return { notifications, corrupted };
  });
}

export function getDecisionNotification(
  store: SqliteStateStore,
  notificationId: string,
): DecisionNotificationRecord | null {
  return inspectDecisionNotification(store, notificationId).notification;
}

export function getDecisionNotificationByDecision(
  store: SqliteStateStore,
  decisionId: string,
  notificationType: DecisionNotificationType = "decision_requested",
): DecisionNotificationRecord | null {
  return inspectDecisionNotificationByDecision(store, decisionId, notificationType).notification;
}

export function listDecisionNotifications(
  store: SqliteStateStore,
  filter?: ListDecisionNotificationsFilter,
): readonly DecisionNotificationRecord[] {
  return inspectDecisionNotifications(store, filter).notifications;
}

/**
 * Marks unsent notifications (pending / retry_scheduled) for a specific decision as invalidated.
 * Deliberately decoupled from payload parsing so corrupted, failed, or already-invalidated
 * notification rows never block local decision resolution, expiry, cancellation, or upgrades.
 */
export function invalidateDecisionNotificationsForDecision(
  store: SqliteStateStore,
  decisionId: string,
  reason: DecisionNotificationInvalidationReason,
  nowIso: string,
): InvalidateDecisionNotificationsResult {
  return store.runInTransactionWithConnection((db) => {
    if (!hasDecisionNotificationsTable(db)) {
      return { invalidatedCount: 0, invalidatedNotificationIds: [] };
    }
    const targetRows = prepareLossless(
      db,
      `SELECT notification_id FROM decision_notifications
       WHERE decision_id = ? AND status IN ('pending', 'retry_scheduled')
       ORDER BY created_at ASC, notification_id ASC`,
    ).all(decisionId) as SqlRow[];
    const targetIds = targetRows
      .map((row) => tryString(row, "notification_id"))
      .filter((id): id is string => id !== null);
    if (targetIds.length === 0) {
      return { invalidatedCount: 0, invalidatedNotificationIds: [] };
    }
    const update = db
      .prepare(
        `UPDATE decision_notifications
         SET status = 'invalidated',
             invalidated_at = ?,
             invalidation_reason = ?,
             next_attempt_at = NULL,
             lease_owner = NULL,
             lease_expires_at = NULL,
             updated_at = ?
         WHERE decision_id = ? AND status IN ('pending', 'retry_scheduled')`,
      )
      .run(nowIso, reason, nowIso, decisionId);
    return {
      invalidatedCount: Number(update.changes),
      invalidatedNotificationIds: targetIds,
    };
  });
}

/**
 * Marks unsent notifications (pending / retry_scheduled) for a task (optionally up to maxRequirementVersion)
 * as invalidated. Decoupled from payload parsing so corrupted rows never block task lifecycle transitions.
 */
export function invalidateDecisionNotificationsForTask(
  store: SqliteStateStore,
  taskId: string,
  reason: DecisionNotificationInvalidationReason,
  nowIso: string,
  options?: { readonly maxRequirementVersion?: number },
): InvalidateDecisionNotificationsResult {
  return store.runInTransactionWithConnection((db) => {
    if (!hasDecisionNotificationsTable(db)) {
      return { invalidatedCount: 0, invalidatedNotificationIds: [] };
    }
    const maxVersion = options?.maxRequirementVersion;
    const targetRows = maxVersion !== undefined
      ? (prepareLossless(
          db,
          `SELECT notification_id FROM decision_notifications
           WHERE task_id = ? AND requirement_version <= ? AND status IN ('pending', 'retry_scheduled')
           ORDER BY created_at ASC, notification_id ASC`,
        ).all(taskId, maxVersion) as SqlRow[])
      : (prepareLossless(
          db,
          `SELECT notification_id FROM decision_notifications
           WHERE task_id = ? AND status IN ('pending', 'retry_scheduled')
           ORDER BY created_at ASC, notification_id ASC`,
        ).all(taskId) as SqlRow[]);
    const targetIds = targetRows
      .map((row) => tryString(row, "notification_id"))
      .filter((id): id is string => id !== null);
    if (targetIds.length === 0) {
      return { invalidatedCount: 0, invalidatedNotificationIds: [] };
    }
    const update = maxVersion !== undefined
      ? db
          .prepare(
            `UPDATE decision_notifications
             SET status = 'invalidated',
                 invalidated_at = ?,
                 invalidation_reason = ?,
                 next_attempt_at = NULL,
                 lease_owner = NULL,
                 lease_expires_at = NULL,
                 updated_at = ?
             WHERE task_id = ? AND requirement_version <= ? AND status IN ('pending', 'retry_scheduled')`,
          )
          .run(nowIso, reason, nowIso, taskId, maxVersion)
      : db
          .prepare(
            `UPDATE decision_notifications
             SET status = 'invalidated',
                 invalidated_at = ?,
                 invalidation_reason = ?,
                 next_attempt_at = NULL,
                 lease_owner = NULL,
                 lease_expires_at = NULL,
                 updated_at = ?
             WHERE task_id = ? AND status IN ('pending', 'retry_scheduled')`,
          )
          .run(nowIso, reason, nowIso, taskId);
    return {
      invalidatedCount: Number(update.changes),
      invalidatedNotificationIds: targetIds,
    };
  });
}

/**
 * Explicit outbox state-transition contract reserved for future V04-B2-2 async sender.
 * - Validates payload integrity (digest, payloadVersion, type, taskId, decisionId, requirementVersion)
 *   before any transition; corrupted rows can never enter sending/retry_scheduled/sent.
 * - Before entering sending or retry_scheduled, acquires the SQLite write lock FIRST, then re-reads
 *   the trusted clock (strictly separated from audit updatedAt) and re-verifies task status, decision
 *   status, current requirement version, original deadline, and authoritative controlled payload.
 * - Late send results can never reactivate invalidated notifications, while in-flight
 *   sending rows retain full attempt/outcome audit (sent, failed, needs_inspection, or invalidated).
 * - Strictly mutates ONLY decision_notifications; never mutates tasks, decisions, or usage ledger.
 */
export function updateDecisionNotificationStatus(
  store: SqliteStateStore,
  input: DecisionNotificationStatusUpdateInput,
): DecisionNotificationRecord {
  return store.runInTransactionWithConnection((db) => {
    const rawCurrent = selectRawById(db, input.notificationId);
    if (rawCurrent === null) {
      throw new Error(`Decision notification not found: ${input.notificationId}`);
    }
    const parsedCurrent = parseNotificationRowChecked(rawCurrent);
    if (!parsedCurrent.ok) {
      throw new Error(
        `Corrupted decision notification ${input.notificationId} (${parsedCurrent.corrupted.failureCode}) cannot transition to ${input.status}: ${parsedCurrent.corrupted.reason}`,
      );
    }
    const current = parsedCurrent.record;
    if (!canTransitionDecisionNotificationStatus(current.status, input.status)) {
      throw new Error(
        `Illegal decision notification status transition: ${current.status} -> ${input.status} (${input.notificationId}).`,
      );
    }
    if (input.expectedLeaseOwner !== undefined && current.leaseOwner !== input.expectedLeaseOwner) {
      throw new Error(
        `Stale lease owner for decision notification ${input.notificationId}: expected ${String(input.expectedLeaseOwner)}, actual ${String(current.leaseOwner)}.`,
      );
    }
    if (!Number.isFinite(Date.parse(input.updatedAt))) {
      throw new Error(`Invalid updatedAt timestamp for decision notification ${input.notificationId}: ${input.updatedAt}`);
    }
    if (input.status === "sending" || input.status === "retry_scheduled") {
      const trustedNowMs = readTrustedNowMs(input.now);
      verifyNotificationDispatchEligibility(store, current, trustedNowMs);
      if (input.nextAttemptAt !== undefined && input.nextAttemptAt !== null) {
        const nextAttemptMs = Date.parse(input.nextAttemptAt);
        if (!Number.isFinite(nextAttemptMs)) {
          throw new Error(
            `Invalid nextAttemptAt timestamp for decision notification ${input.notificationId}: ${input.nextAttemptAt}`,
          );
        }
        const createdAtMs = Date.parse(current.payload.createdAt);
        const expiresAtMs = Date.parse(current.payload.expiresAt);
        if (input.status === "retry_scheduled" && nextAttemptMs >= expiresAtMs) {
          throw new Error(
            `Cannot schedule retry for decision notification ${input.notificationId} at or after decision deadline ${current.payload.expiresAt}.`,
          );
        }
        if (input.status === "retry_scheduled" && nextAttemptMs < createdAtMs) {
          throw new Error(
            `Cannot schedule retry for decision notification ${input.notificationId} before decision createdAt ${current.payload.createdAt}.`,
          );
        }
      }
    }
    if (input.status === "invalidated") {
      const reason = input.invalidationReason !== undefined ? input.invalidationReason : current.invalidationReason;
      if (reason === null) {
        throw new Error(
          `Transitioning decision notification ${input.notificationId} to invalidated requires an invalidationReason.`,
        );
      }
    }

    const nextAttemptCount =
      input.attemptCount !== undefined ? Math.max(0, Math.floor(input.attemptCount)) : current.attemptCount;
    const nextErrorSummary =
      input.lastErrorSummary !== undefined
        ? sanitizeNotificationErrorSummary(input.lastErrorSummary, {
            extraRedactor: (text) => store.sanitizeText(text),
          })
        : current.lastErrorSummary;
    const isSettled =
      input.status === "sent" ||
      input.status === "failed" ||
      input.status === "needs_inspection" ||
      input.status === "invalidated";
    const nextAttemptAt =
      input.status === "invalidated"
        ? null
        : input.nextAttemptAt !== undefined
          ? input.nextAttemptAt
          : isSettled
            ? null
            : current.nextAttemptAt;
    const leaseOwner =
      input.status === "invalidated"
        ? null
        : input.leaseOwner !== undefined
          ? input.leaseOwner
          : isSettled
            ? null
            : current.leaseOwner;
    const leaseExpiresAt =
      input.status === "invalidated"
        ? null
        : input.leaseExpiresAt !== undefined
          ? input.leaseExpiresAt
          : isSettled
            ? null
            : current.leaseExpiresAt;

    db.prepare(
      `UPDATE decision_notifications
       SET status = ?,
           attempt_count = ?,
           next_attempt_at = ?,
           lease_owner = ?,
           lease_expires_at = ?,
           last_attempt_at = ?,
           sent_at = ?,
           external_message_id = ?,
           last_error_code = ?,
           last_error_summary = ?,
           invalidated_at = ?,
           invalidation_reason = ?,
           updated_at = ?
       WHERE notification_id = ?`,
    ).run(
      input.status,
      nextAttemptCount,
      nextAttemptAt,
      leaseOwner,
      leaseExpiresAt,
      input.lastAttemptAt !== undefined ? input.lastAttemptAt : current.lastAttemptAt,
      input.sentAt !== undefined ? input.sentAt : current.sentAt,
      input.externalMessageId !== undefined ? input.externalMessageId : current.externalMessageId,
      input.lastErrorCode !== undefined ? input.lastErrorCode : current.lastErrorCode,
      nextErrorSummary,
      input.invalidatedAt !== undefined
        ? input.invalidatedAt
        : input.status === "invalidated"
          ? (current.invalidatedAt ?? input.updatedAt)
          : current.invalidatedAt,
      input.invalidationReason !== undefined ? input.invalidationReason : current.invalidationReason,
      input.updatedAt,
      input.notificationId,
    );
    const rawUpdated = selectRawById(db, input.notificationId);
    if (rawUpdated === null) {
      throw new Error(`Failed to reload updated decision notification ${input.notificationId}.`);
    }
    const parsedUpdated = parseNotificationRowChecked(rawUpdated);
    if (!parsedUpdated.ok) {
      throw new Error(
        `Updated decision notification ${input.notificationId} failed integrity verification (${parsedUpdated.corrupted.failureCode}): ${parsedUpdated.corrupted.reason}`,
      );
    }
    return parsedUpdated.record;
  });
}
