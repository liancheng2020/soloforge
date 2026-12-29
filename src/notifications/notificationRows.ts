import { computeBufferSha256 } from "../orchestration/taskPrimitives.js";
import { createHash } from "node:crypto";
import type { DatabaseSync, SQLOutputValue, StatementSync } from "node:sqlite";
import type { SqliteStateStore } from "../storage/stateStore.js";
import { isRecord } from "../types.js";
import {
  parseFeishuTargetBindingSnapshot, type FeishuBindingConsistencyFailureCode,
  type FeishuNotificationTargetBindingSnapshot,
} from "./feishuConfig.js";
import {
  computeNotificationPayloadSha256, isCanonicalLeaseExpiry, isCanonicalTimestamp,
  isSafeNotificationMetadataToken, notificationIdempotencyKey, notificationTaskReference,
  parseDecisionNotificationPayload, SAFE_DEDUP_KEY_PATTERN, SAFE_ERROR_CODE_PATTERN,
  SAFE_EXTERNAL_MESSAGE_ID_PATTERN, SAFE_IDEMPOTENCY_KEY_PATTERN, SAFE_LEASE_OWNER_PATTERN,
  SAFE_NOTIFICATION_ID_PATTERN, sanitizeNotificationMetadataIdForAudit, sanitizeNotificationText,
  type NotificationSanitizeOptions,
} from "./sanitizer.js";
import {
  DECISION_NOTIFICATION_RECEIPT_KINDS, DECISION_NOTIFICATION_RECEIPT_TRANSPORT_MODES,
  isDecisionNotificationChannel, isDecisionNotificationInvalidationReason,
  isDecisionNotificationStatus, isDecisionNotificationType, NOTIFICATION_DELIVERY_SOURCES,
  type CorruptedDecisionNotificationRecord, type DecisionNotificationChannel,
  type DecisionNotificationCorruptionCode, type DecisionNotificationDeliveryReceiptKind,
  type DecisionNotificationDeliveryReceiptRecord, type DecisionNotificationInvalidationReason,
  type DecisionNotificationReceiptTransportMode, type DecisionNotificationRecord,
  type DecisionNotificationType, type NotificationDeliverySource,
} from "./types.js";

export type SqlRow = Record<string, SQLOutputValue>;
export type StoreSanitizeOptions = Omit<NotificationSanitizeOptions, "maxLength">;

export const DEFAULT_MAX_NOTIFICATION_ATTEMPTS = 3;
export const DEFAULT_LEASE_DURATION_MS = 30_000;
export const DEFAULT_RETRY_DELAY_MS = 5_000;
const SUPPORTED_PAYLOAD_VERSION = 1;
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

export function makeStoreSanitizeOptions(store: SqliteStateStore): StoreSanitizeOptions {
  return { extraRedactor: (text: string) => store.sanitizeText(text) };
}

export class FeishuBindingDispatchError extends Error {
  constructor(
    readonly code: FeishuBindingConsistencyFailureCode | "feishu_binding_missing",
    message: string,
  ) {
    super(message);
    this.name = "FeishuBindingDispatchError";
  }
}

const ALLOWED_DELIVERY_RECEIPT_KEYS = new Set<string>([
  "schemaVersion",
  "kind",
  "transportMode",
  "deliverySource",
  "simulated",
  "externalMessageId",
  "bindingId",
  "bindingVersion",
  "acceptedAt",
  "verifiedAt",
  "verifiedBy",
  "receiptDigest",
]);
export const SAFE_VERIFIED_BY_PATTERN = /^[A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9\u4e00-\u9fff ._@-]{0,63}$/u;

export function computeDeliveryReceiptDigest(input: {
  readonly notificationId: string;
  readonly decisionId: string;
  readonly kind: DecisionNotificationDeliveryReceiptKind;
  readonly transportMode: DecisionNotificationReceiptTransportMode;
  readonly deliverySource: NotificationDeliverySource;
  readonly simulated: boolean;
  readonly externalMessageId: string;
  readonly bindingId: string | null;
  readonly bindingVersion: number | null;
  readonly acceptedAt: string;
  readonly verifiedAt: string | null;
  readonly verifiedBy: string | null;
}): string {
  const canonical = JSON.stringify([
    "delivery-receipt-v1",
    input.notificationId,
    input.decisionId,
    input.kind,
    input.transportMode,
    input.deliverySource,
    input.simulated,
    input.externalMessageId,
    input.bindingId,
    input.bindingVersion,
    input.acceptedAt,
    input.verifiedAt,
    input.verifiedBy,
  ]);
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

export function buildDeliveryReceiptRecord(input: {
  readonly notificationId: string;
  readonly decisionId: string;
  readonly kind: DecisionNotificationDeliveryReceiptKind;
  readonly transportMode: DecisionNotificationReceiptTransportMode;
  readonly deliverySource: NotificationDeliverySource;
  readonly simulated: boolean;
  readonly externalMessageId: string;
  readonly bindingId: string | null;
  readonly bindingVersion: number | null;
  readonly acceptedAt: string;
  readonly verifiedAt: string | null;
  readonly verifiedBy: string | null;
}): DecisionNotificationDeliveryReceiptRecord {
  return {
    schemaVersion: 1,
    kind: input.kind,
    transportMode: input.transportMode,
    deliverySource: input.deliverySource,
    simulated: input.simulated,
    externalMessageId: input.externalMessageId,
    bindingId: input.bindingId,
    bindingVersion: input.bindingVersion,
    acceptedAt: input.acceptedAt,
    verifiedAt: input.verifiedAt,
    verifiedBy: input.verifiedBy,
    receiptDigest: computeDeliveryReceiptDigest(input),
  };
}

function parseDeliveryReceiptChecked(
  rawJson: string,
  ctx: {
    readonly notificationId: string;
    readonly decisionId: string;
    readonly channel: DecisionNotificationChannel;
    readonly externalMessageId: string;
    readonly targetBinding: FeishuNotificationTargetBindingSnapshot | null;
  },
  sanitizeOptions?: StoreSanitizeOptions,
): DecisionNotificationDeliveryReceiptRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error("Notification delivery_receipt_json is not valid JSON.");
  }
  if (!isRecord(parsed)) {
    throw new Error("Notification delivery_receipt_json must be an object.");
  }
  const keys = Object.keys(parsed);
  if (keys.length !== ALLOWED_DELIVERY_RECEIPT_KEYS.size || !keys.every((k) => ALLOWED_DELIVERY_RECEIPT_KEYS.has(k))) {
    throw new Error("Notification delivery_receipt_json has missing or unexpected fields.");
  }
  if (parsed["schemaVersion"] !== 1) {
    throw new Error("Unsupported delivery receipt schemaVersion.");
  }
  const kind = parsed["kind"];
  if (typeof kind !== "string" || !(DECISION_NOTIFICATION_RECEIPT_KINDS as readonly string[]).includes(kind)) {
    throw new Error("Invalid delivery receipt kind.");
  }
  const transportMode = parsed["transportMode"];
  if (
    typeof transportMode !== "string" ||
    !(DECISION_NOTIFICATION_RECEIPT_TRANSPORT_MODES as readonly string[]).includes(transportMode)
  ) {
    throw new Error("Invalid delivery receipt transportMode.");
  }
  const deliverySource = parsed["deliverySource"];
  if (
    typeof deliverySource !== "string" ||
    !(NOTIFICATION_DELIVERY_SOURCES as readonly string[]).includes(deliverySource)
  ) {
    throw new Error("Invalid delivery receipt deliverySource.");
  }
  const simulated = parsed["simulated"];
  if (typeof simulated !== "boolean") {
    throw new Error("Invalid delivery receipt simulated flag.");
  }
  const externalMessageId = parsed["externalMessageId"];
  if (typeof externalMessageId !== "string" || externalMessageId !== ctx.externalMessageId) {
    throw new Error("Delivery receipt externalMessageId disagrees with outbox row.");
  }
  const bindingId = parsed["bindingId"];
  const bindingVersion = parsed["bindingVersion"];
  const expectedBindingId = ctx.targetBinding?.bindingId ?? null;
  const expectedBindingVersion = ctx.targetBinding?.bindingVersion ?? null;
  if (bindingId !== expectedBindingId || bindingVersion !== expectedBindingVersion) {
    throw new Error("Delivery receipt binding metadata disagrees with outbox row.");
  }
  const acceptedAt = parsed["acceptedAt"];
  if (!isCanonicalTimestamp(acceptedAt)) {
    throw new Error("Delivery receipt acceptedAt is not a canonical timestamp.");
  }
  const verifiedAt = parsed["verifiedAt"];
  if (verifiedAt !== null && !isCanonicalTimestamp(verifiedAt)) {
    throw new Error("Delivery receipt verifiedAt is not a canonical timestamp.");
  }
  const verifiedBy = parsed["verifiedBy"];
  if (
    verifiedBy !== null &&
    (typeof verifiedBy !== "string" ||
      !isSafeNotificationMetadataToken(verifiedBy, SAFE_VERIFIED_BY_PATTERN, sanitizeOptions))
  ) {
    throw new Error("Delivery receipt verifiedBy is invalid or unsafe.");
  }
  const receiptDigest = parsed["receiptDigest"];
  if (typeof receiptDigest !== "string" || !/^[a-f0-9]{64}$/.test(receiptDigest)) {
    throw new Error("Delivery receipt digest format is invalid.");
  }

  const typedKind = kind as DecisionNotificationDeliveryReceiptKind;
  const typedTransport = transportMode as DecisionNotificationReceiptTransportMode;
  const typedSource = deliverySource as NotificationDeliverySource;

  if (typedKind !== "simulated_mock" && (
    ctx.targetBinding?.enqueuedTransportMode !== "authorized_real" ||
    externalMessageId.startsWith("mock:")
  )) {
    throw new Error("Real delivery receipt requires a pinned authorized real dispatch.");
  }
  if (typedKind === "simulated_mock") {
    if (
      !simulated ||
      typedSource !== "mock" ||
      (typedTransport !== "local_mock" && typedTransport !== "local_simulator") ||
      verifiedAt !== null ||
      verifiedBy !== null
    ) {
      throw new Error("Simulated delivery receipt fields are inconsistent.");
    }
  } else if (typedKind === "api_accepted") {
    if (
      ctx.channel !== "feishu" ||
      simulated ||
      typedSource !== "real" ||
      typedTransport !== "authorized_real" ||
      verifiedAt !== null ||
      verifiedBy !== null
    ) {
      throw new Error("API-accepted delivery receipt fields are inconsistent.");
    }
  } else {
    if (
      ctx.channel !== "feishu" ||
      simulated ||
      typedSource !== "real" ||
      typedTransport !== "authorized_real" ||
      verifiedAt === null ||
      verifiedBy === null
    ) {
      throw new Error("Real-verified delivery receipt requires authorized real transport and arrival confirmation.");
    }
  }

  const expectedDigest = computeDeliveryReceiptDigest({
    notificationId: ctx.notificationId,
    decisionId: ctx.decisionId,
    kind: typedKind,
    transportMode: typedTransport,
    deliverySource: typedSource,
    simulated,
    externalMessageId,
    bindingId: expectedBindingId,
    bindingVersion: expectedBindingVersion,
    acceptedAt,
    verifiedAt,
    verifiedBy,
  });
  if (receiptDigest !== expectedDigest) {
    throw new Error("Delivery receipt cryptographic digest mismatch.");
  }
  return {
    schemaVersion: 1,
    kind: typedKind,
    transportMode: typedTransport,
    deliverySource: typedSource,
    simulated,
    externalMessageId,
    bindingId: expectedBindingId,
    bindingVersion: expectedBindingVersion,
    acceptedAt,
    verifiedAt,
    verifiedBy,
    receiptDigest,
  };
}

// Freeze the checked request and lease together, in the claim transaction.
// payloadSha256 covers the exact body including the original decision window.
// When a Feishu targetBinding is pinned, include its SHA-256 so mid-flight binding swaps are detected.
// This detects row drift, not a hostile writer replacing both row and binding.
export function notificationAttemptBinding(record: DecisionNotificationRecord): Buffer {
  const fields = [
    "v1", record.notificationId, record.taskId, record.decisionId, record.requirementVersion,
    record.channel, notificationIdempotencyKey(record), record.payloadSha256,
    record.attemptCount, record.maxAttempts, record.lastAttemptAt, record.leaseOwner, record.leaseExpiresAt,
    ...(record.targetBindingSha256 !== null ? [record.targetBindingSha256] : []),
  ];
  return createHash("sha256").update(JSON.stringify(fields)).digest();
}

// The same BLOB holds either an active lease binding or a retry plan, never both.
// Only a definitive retryable writeback can issue a plan. A previous lease digest
// (including legacy retry rows) does not establish that it is safe to replay.
export function retryPlanBinding(record: DecisionNotificationRecord): Buffer {
  const identity = notificationAttemptBinding({ ...record, leaseOwner: null, leaseExpiresAt: null });
  return createHash("sha256").update("retryable-failure-v1").update(identity)
    .update(JSON.stringify([record.nextAttemptAt, record.lastErrorCode])).digest();
}

export function validUnsentSchedule(record: DecisionNotificationRecord, binding: unknown): boolean {
  if (record.leaseOwner !== null || record.leaseExpiresAt !== null ||
      record.sentAt !== null || record.externalMessageId !== null ||
      record.invalidatedAt !== null || record.invalidationReason !== null) return false;
  if (record.status === "pending") {
    return record.attemptCount === 0 && record.lastAttemptAt === null && binding === null &&
      record.lastErrorCode === null && (record.nextAttemptAt === null || isCanonicalTimestamp(record.nextAttemptAt));
  }
  return record.status === "retry_scheduled" && record.attemptCount > 0 &&
    record.attemptCount < record.maxAttempts && record.lastErrorCode !== null &&
    record.lastAttemptAt !== null && isCanonicalTimestamp(record.lastAttemptAt) &&
    record.nextAttemptAt !== null && isCanonicalTimestamp(record.nextAttemptAt) &&
    Date.parse(record.lastAttemptAt) >= Date.parse(record.payload.createdAt) &&
    Date.parse(record.nextAttemptAt) >= Date.parse(record.lastAttemptAt) &&
    Date.parse(record.nextAttemptAt) < Date.parse(record.payload.expiresAt) &&
    binding instanceof Uint8Array && retryPlanBinding(record).equals(binding);
}

export function matchesNotificationAttempt(
  record: DecisionNotificationRecord,
  binding: unknown,
  expected?: string,
): boolean {
  if (!(binding instanceof Uint8Array)) return false;
  const digest = notificationAttemptBinding(record);
  return digest.equals(binding) && (expected === undefined || digest.toString("hex") === expected);
}

/**
 * Read-only state consistency check reusing Worker (`validUnsentSchedule`,
 * `matchesNotificationAttempt`) and startup recovery (`recovery.ts`) invariants.
 * Returns `null` when the persisted row state, attempt/retry binding, counters,
 * timestamps, lease metadata, and terminal fields are mutually consistent;
 * otherwise returns a sanitized diagnostic reason.
 */
export function validateDecisionNotificationStateConsistency(
  record: DecisionNotificationRecord,
  attemptBinding: unknown,
  sanitizeOptions?: StoreSanitizeOptions,
): string | null {
  if (
    !isCanonicalTimestamp(record.createdAt) ||
    !isCanonicalTimestamp(record.updatedAt) ||
    !isCanonicalTimestamp(record.payload.createdAt) ||
    !isCanonicalTimestamp(record.payload.expiresAt)
  ) {
    return "Notification row or payload contains non-canonical timestamps.";
  }
  const payloadCreatedMs = Date.parse(record.payload.createdAt);
  const payloadExpiresMs = Date.parse(record.payload.expiresAt);
  const createdMs = Date.parse(record.createdAt);
  const updatedMs = Date.parse(record.updatedAt);
  if (payloadExpiresMs <= payloadCreatedMs || updatedMs < createdMs) {
    return "Notification timestamp ordering or decision deadline window is invalid.";
  }
  if (record.maxAttempts < 1 || record.attemptCount < 0 || record.attemptCount > record.maxAttempts) {
    return "Notification attempt counters are outside valid bounds.";
  }
  if (
    (record.nextAttemptAt !== null && !isCanonicalTimestamp(record.nextAttemptAt)) ||
    (record.lastAttemptAt !== null && !isCanonicalTimestamp(record.lastAttemptAt)) ||
    (record.sentAt !== null && !isCanonicalTimestamp(record.sentAt)) ||
    (record.invalidatedAt !== null && !isCanonicalTimestamp(record.invalidatedAt)) ||
    (record.leaseExpiresAt !== null && !isCanonicalLeaseExpiry(record.leaseExpiresAt))
  ) {
    return "Notification optional timestamps are non-canonical.";
  }

  if (record.targetBinding !== null && record.channel !== "feishu") {
    return "Non-Feishu notification unexpectedly carries a Feishu target binding snapshot.";
  }
  if (record.status !== "sent" && record.deliveryReceipt !== null) {
    return "Non-sent notification unexpectedly carries a persisted delivery receipt.";
  }
  if (record.deliveryReceipt !== null) {
    if (record.sentAt === null || record.deliveryReceipt.acceptedAt !== record.sentAt) {
      return "Delivery receipt acceptedAt disagrees with notification sent_at.";
    }
    if (
      record.deliveryReceipt.verifiedAt !== null &&
      Date.parse(record.deliveryReceipt.verifiedAt) < Date.parse(record.deliveryReceipt.acceptedAt)
    ) {
      return "Delivery receipt verifiedAt precedes acceptedAt.";
    }
  }

  if (record.status === "pending" || record.status === "retry_scheduled") {
    if (!validUnsentSchedule(record, attemptBinding)) {
      return "Notification unsent schedule or retry plan binding is invalid or inconsistent.";
    }
    if (record.status === "pending") {
      if (record.lastErrorSummary !== null) {
        return "Pending notification unexpectedly carries error summary.";
      }
      if (record.nextAttemptAt !== null) {
        const nextMs = Date.parse(record.nextAttemptAt);
        if (nextMs < payloadCreatedMs || nextMs >= payloadExpiresMs) {
          return "Pending notification next_attempt_at is outside decision window.";
        }
      }
    }
    if (record.status === "retry_scheduled" && record.lastAttemptAt !== null && updatedMs < Date.parse(record.lastAttemptAt)) {
      return "Retry-scheduled notification updated_at precedes last_attempt_at.";
    }
    return null;
  }

  if (record.status === "sending") {
    if (
      record.sentAt !== null ||
      record.externalMessageId !== null ||
      record.invalidatedAt !== null ||
      record.invalidationReason !== null ||
      record.nextAttemptAt !== null
    ) {
      return "Sending notification unexpectedly carries settled, invalidation, or retry schedule metadata.";
    }
    if (record.leaseOwner === null || record.leaseExpiresAt === null) {
      return "Sending notification is missing active lease metadata.";
    }
    if (record.attemptCount < 1 || record.attemptCount > record.maxAttempts) {
      return "Sending notification attempt_count is outside valid range.";
    }
    if (record.lastAttemptAt === null) {
      return "Sending notification is missing last_attempt_at.";
    }
    const lastAttemptMs = Date.parse(record.lastAttemptAt);
    const leaseExpiresMs = Date.parse(record.leaseExpiresAt);
    if (
      lastAttemptMs < payloadCreatedMs ||
      lastAttemptMs >= payloadExpiresMs ||
      lastAttemptMs >= leaseExpiresMs ||
      updatedMs < lastAttemptMs
    ) {
      return "Sending notification last_attempt_at is outside decision or lease window.";
    }
    if (!matchesNotificationAttempt(record, attemptBinding)) {
      return "Sending notification attempt_binding is missing or does not match the leased attempt.";
    }
    const idempotencyKey = notificationIdempotencyKey(record);
    if (!isSafeNotificationMetadataToken(idempotencyKey, SAFE_IDEMPOTENCY_KEY_PATTERN, sanitizeOptions)) {
      return "Sending notification idempotency key is unsafe.";
    }
    return null;
  }

  // Terminal states must never retain active lease or retry scheduling metadata.
  if (record.leaseOwner !== null || record.leaseExpiresAt !== null || record.nextAttemptAt !== null) {
    return "Terminal notification unexpectedly retains lease or retry schedule metadata.";
  }

  if (record.status === "sent") {
    if (
      record.attemptCount < 1 ||
      record.lastAttemptAt === null ||
      record.sentAt === null ||
      record.externalMessageId === null ||
      record.invalidatedAt !== null ||
      record.invalidationReason !== null ||
      record.lastErrorCode !== null ||
      record.lastErrorSummary !== null
    ) {
      return "Sent notification is missing required delivery fields or carries conflicting fields.";
    }
    const lastAttemptMs = Date.parse(record.lastAttemptAt);
    const sentMs = Date.parse(record.sentAt);
    if (lastAttemptMs < payloadCreatedMs || lastAttemptMs >= payloadExpiresMs || sentMs < lastAttemptMs || updatedMs < sentMs) {
      return "Sent notification timestamps are out of order.";
    }
    return null;
  }

  if (record.status === "failed" || record.status === "needs_inspection") {
    if (
      record.attemptCount < 1 ||
      record.lastAttemptAt === null ||
      record.lastErrorCode === null ||
      record.sentAt !== null ||
      record.externalMessageId !== null ||
      record.invalidatedAt !== null ||
      record.invalidationReason !== null
    ) {
      return "Failed or needs_inspection notification is missing required audit fields or carries conflicting fields.";
    }
    const lastAttemptMs = Date.parse(record.lastAttemptAt);
    if (lastAttemptMs < payloadCreatedMs || lastAttemptMs >= payloadExpiresMs || updatedMs < lastAttemptMs) {
      return "Failed or needs_inspection notification last_attempt_at is outside decision window.";
    }
    return null;
  }

  // invalidated
  if (
    record.sentAt !== null ||
    record.externalMessageId !== null ||
    record.invalidatedAt === null ||
    record.invalidationReason === null
  ) {
    return "Invalidated notification is missing invalidation metadata or carries delivery metadata.";
  }
  const invalidatedMs = Date.parse(record.invalidatedAt);
  if (invalidatedMs < payloadCreatedMs || updatedMs < invalidatedMs) {
    return "Invalidated notification invalidated_at precedes decision created_at or exceeds updated_at.";
  }
  if (record.attemptCount === 0) {
    if (record.lastAttemptAt !== null) {
      return "Invalidated notification with zero attempts unexpectedly carries last_attempt_at.";
    }
    return null;
  }
  if (record.lastAttemptAt === null) {
    return "Invalidated notification with attempts is missing last_attempt_at.";
  }
  const lastAttemptMs = Date.parse(record.lastAttemptAt);
  if (lastAttemptMs < payloadCreatedMs || lastAttemptMs >= payloadExpiresMs || lastAttemptMs > invalidatedMs) {
    return "Invalidated notification last_attempt_at is outside decision or invalidation window.";
  }
  return null;
}

export function prepareLossless(db: DatabaseSync, sql: string): StatementSync {
  const stmt = db.prepare(sql);
  stmt.setReadBigInts(true);
  return stmt;
}

export function readTrustedNowMs(clock?: () => number): number {
  const nowMs = clock !== undefined ? clock() : Date.now();
  if (!Number.isFinite(nowMs)) {
    throw new Error(`Invalid trusted clock timestamp: ${String(nowMs)}.`);
  }
  return nowMs;
}

export function tryString(row: SqlRow, key: string): string | null {
  const val = row[key];
  return typeof val === "string" ? val : null;
}

export function asString(row: SqlRow, key: string): string {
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

export type CheckedNotificationRowResult =
  | { readonly ok: true; readonly record: DecisionNotificationRecord }
  | { readonly ok: false; readonly corrupted: CorruptedDecisionNotificationRecord };

function corruptedRow(
  row: SqlRow,
  failureCode: DecisionNotificationCorruptionCode,
  reason: string,
  sanitizeOptions?: StoreSanitizeOptions,
): CheckedNotificationRowResult {
  const rawTaskId = tryString(row, "task_id");
  // A syntactically safe custom ID still belongs only in the local task store.
  const safeTaskId = rawTaskId === null ? null : notificationTaskReference(
    rawTaskId,
    !hasGeneratedTaskId(row) || !isSafeNotificationMetadataToken(rawTaskId, SAFE_NOTIFICATION_ID_PATTERN, sanitizeOptions),
  );
  const rawStatus = tryString(row, "status");
  const safeStatus =
    rawStatus !== null && isDecisionNotificationStatus(rawStatus)
      ? rawStatus
      : rawStatus !== null
        ? "[REDACTED_STATUS]"
        : null;
  return {
    ok: false,
    corrupted: {
      notificationId: sanitizeNotificationMetadataIdForAudit(
        tryString(row, "notification_id"),
        SAFE_NOTIFICATION_ID_PATTERN,
        "notif",
        sanitizeOptions,
      ),
      taskId: safeTaskId,
      decisionId: sanitizeNotificationMetadataIdForAudit(
        tryString(row, "decision_id"),
        SAFE_NOTIFICATION_ID_PATTERN,
        "decision",
        sanitizeOptions,
      ),
      status: safeStatus,
      failureCode,
      reason: sanitizeNotificationText(reason, sanitizeOptions),
    },
  };
}

export function buildNotificationDedupKey(
  decisionId: string,
  notificationType: DecisionNotificationType = "decision_requested",
): string {
  return `${decisionId}:${notificationType}`;
}

export function parseNotificationRowChecked(
  row: SqlRow,
  sanitizeOptions?: StoreSanitizeOptions,
): CheckedNotificationRowResult {
  if (row["has_embedded_nul"] === 1n) {
    return corruptedRow(row, "notification_schema_invalid", "Invalid notification text encoding.", sanitizeOptions);
  }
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
  let targetBindingJson: string | null;
  let targetBindingSha256: string | null;
  let deliveryReceiptJson: string | null;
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
    targetBindingJson = asNullableString(row, "target_binding_json");
    targetBindingSha256 = asNullableString(row, "target_binding_sha256");
    deliveryReceiptJson = asNullableString(row, "delivery_receipt_json");
    createdAt = asString(row, "created_at");
    updatedAt = asString(row, "updated_at");
  } catch (err: unknown) {
    return corruptedRow(
      row,
      "notification_schema_invalid",
      err instanceof Error ? err.message : String(err),
      sanitizeOptions,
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
      sanitizeOptions,
    );
  }
  if (!isSafeNotificationMetadataToken(notificationId, SAFE_NOTIFICATION_ID_PATTERN, sanitizeOptions)) {
    return corruptedRow(
      row,
      "notification_schema_invalid",
      "Notification row contains invalid or unsafe notification_id.",
      sanitizeOptions,
    );
  }
  if (!isSafeNotificationMetadataToken(decisionId, SAFE_NOTIFICATION_ID_PATTERN, sanitizeOptions)) {
    return corruptedRow(
      row,
      "notification_schema_invalid",
      "Notification row contains invalid or unsafe decision_id.",
      sanitizeOptions,
    );
  }
  if (!isDecisionNotificationType(notificationTypeRaw)) {
    return corruptedRow(
      row,
      "notification_schema_invalid",
      `Invalid notification_type: ${notificationTypeRaw}`,
      sanitizeOptions,
    );
  }
  if (
    dedupKey !== buildNotificationDedupKey(decisionId, notificationTypeRaw) ||
    !isSafeNotificationMetadataToken(dedupKey, SAFE_DEDUP_KEY_PATTERN, sanitizeOptions)
  ) {
    return corruptedRow(
      row,
      "notification_schema_invalid",
      "Notification dedup_key mismatch or unsafe identifier.",
      sanitizeOptions,
    );
  }
  if (!isDecisionNotificationChannel(channelRaw)) {
    return corruptedRow(row, "notification_schema_invalid", "Invalid notification channel.", sanitizeOptions);
  }
  if (!isDecisionNotificationStatus(statusRaw)) {
    return corruptedRow(row, "notification_schema_invalid", "Invalid notification status.", sanitizeOptions);
  }
  if (leaseExpiresAt !== null && !isCanonicalLeaseExpiry(leaseExpiresAt)) {
    return corruptedRow(row, "notification_schema_invalid", "Invalid lease expiration timestamp.", sanitizeOptions);
  }
  if (
    leaseOwner !== null &&
    !isSafeNotificationMetadataToken(leaseOwner, SAFE_LEASE_OWNER_PATTERN, sanitizeOptions)
  ) {
    return corruptedRow(
      row,
      "notification_schema_invalid",
      "Notification row contains invalid or unsafe lease_owner.",
      sanitizeOptions,
    );
  }
  if (
    lastErrorCode !== null &&
    !isSafeNotificationMetadataToken(lastErrorCode, SAFE_ERROR_CODE_PATTERN, sanitizeOptions)
  ) {
    return corruptedRow(
      row,
      "notification_schema_invalid",
      "Notification row contains invalid or unsafe last_error_code.",
      sanitizeOptions,
    );
  }
  if (
    externalMessageId !== null &&
    !isSafeNotificationMetadataToken(externalMessageId, SAFE_EXTERNAL_MESSAGE_ID_PATTERN, sanitizeOptions)
  ) {
    return corruptedRow(
      row,
      "notification_schema_invalid",
      "Notification row contains invalid or unsafe external_message_id.",
      sanitizeOptions,
    );
  }
  if (
    lastErrorSummary !== null &&
    sanitizeOptions?.extraRedactor !== undefined &&
    sanitizeOptions.extraRedactor(lastErrorSummary) !== lastErrorSummary
  ) {
    return corruptedRow(
      row,
      "notification_schema_invalid",
      "Notification row contains unredacted secret in last_error_summary.",
      sanitizeOptions,
    );
  }
  let invalidationReason: DecisionNotificationInvalidationReason | null = null;
  if (invalidationReasonRaw !== null) {
    if (!isDecisionNotificationInvalidationReason(invalidationReasonRaw)) {
      return corruptedRow(
        row,
        "notification_schema_invalid",
        "Invalid invalidation_reason.",
        sanitizeOptions,
      );
    }
    invalidationReason = invalidationReasonRaw;
  }
  if (payloadVersion !== SUPPORTED_PAYLOAD_VERSION) {
    return corruptedRow(
      row,
      "notification_payload_version_unsupported",
      `Unsupported payload_version ${String(payloadVersion)} (expected ${String(SUPPORTED_PAYLOAD_VERSION)}).`,
      sanitizeOptions,
    );
  }
  const computedSha = computeNotificationPayloadSha256(payloadJson);
  if (payloadSha256 !== computedSha) {
    return corruptedRow(
      row,
      "notification_payload_digest_mismatch",
      `Notification payload_sha256 mismatch for ${notificationId}.`,
      sanitizeOptions,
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
      sanitizeOptions,
    );
  }
  if (payload.schemaVersion !== payloadVersion) {
    return corruptedRow(
      row,
      "notification_payload_version_unsupported",
      `Payload schemaVersion (${String(payload.schemaVersion)}) does not match payload_version (${String(payloadVersion)}).`,
      sanitizeOptions,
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
      sanitizeOptions,
    );
  }

  // Report identity substitution consistently, even if the substituted ID is sensitive.
  // No payload leaves this parser until both identity and redaction checks pass.
  if (
    sanitizeOptions?.extraRedactor !== undefined &&
    sanitizeOptions.extraRedactor(payloadJson) !== payloadJson
  ) {
    return corruptedRow(
      row,
      "notification_payload_corrupted",
      "Notification payload_json contains unredacted secret material.",
      sanitizeOptions,
    );
  }
  let targetBinding: FeishuNotificationTargetBindingSnapshot | null = null;
  if (targetBindingJson !== null || targetBindingSha256 !== null) {
    if (targetBindingJson === null || targetBindingSha256 === null) {
      return corruptedRow(
        row,
        "notification_schema_invalid",
        "Notification target_binding_json and target_binding_sha256 must either both be present or both be null.",
        sanitizeOptions,
      );
    }
    if (channelRaw !== "feishu") {
      return corruptedRow(
        row,
        "notification_schema_invalid",
        "Non-Feishu notification must not carry target_binding_json.",
        sanitizeOptions,
      );
    }
    if (
      sanitizeOptions?.extraRedactor !== undefined &&
      sanitizeOptions.extraRedactor(targetBindingJson) !== targetBindingJson
    ) {
      return corruptedRow(
        row,
        "notification_payload_corrupted",
        "Notification target_binding_json contains unredacted secret material.",
        sanitizeOptions,
      );
    }
    try {
      targetBinding = parseFeishuTargetBindingSnapshot(targetBindingJson, targetBindingSha256);
    } catch (err: unknown) {
      return corruptedRow(
        row,
        "notification_payload_corrupted",
        err instanceof Error ? err.message : String(err),
        sanitizeOptions,
      );
    }
  }
  let deliveryReceipt: DecisionNotificationDeliveryReceiptRecord | null = null;
  if (deliveryReceiptJson !== null) {
    if (statusRaw !== "sent" || externalMessageId === null) {
      return corruptedRow(
        row,
        "notification_schema_invalid",
        "Notification delivery_receipt_json is only valid on sent notifications with external_message_id.",
        sanitizeOptions,
      );
    }
    if (
      sanitizeOptions?.extraRedactor !== undefined &&
      sanitizeOptions.extraRedactor(deliveryReceiptJson) !== deliveryReceiptJson
    ) {
      return corruptedRow(
        row,
        "notification_payload_corrupted",
        "Notification delivery_receipt_json contains unredacted secret material.",
        sanitizeOptions,
      );
    }
    try {
      deliveryReceipt = parseDeliveryReceiptChecked(
        deliveryReceiptJson,
        {
          notificationId,
          decisionId,
          channel: channelRaw,
          externalMessageId,
          targetBinding,
        },
        sanitizeOptions,
      );
    } catch (err: unknown) {
      return corruptedRow(
        row,
        "notification_schema_invalid",
        err instanceof Error ? err.message : String(err),
        sanitizeOptions,
      );
    }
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
      targetBinding,
      targetBindingSha256,
      deliveryReceipt,
      createdAt,
      updatedAt,
    },
  };
}

export function hasGeneratedTaskId(row: SqlRow | undefined): boolean {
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
