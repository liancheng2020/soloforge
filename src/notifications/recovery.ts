import type { SQLInputValue } from "node:sqlite";
import type { SqliteStateStore } from "../stateStore.js";
import {
  makeStoreSanitizeOptions,
  matchesNotificationAttempt,
  parseNotificationRowChecked,
  prepareLossless,
  readTrustedNowMs,
  SELECT_NOTIFICATION,
  selectRawById,
  type SqlRow,
} from "./decisionOutbox.js";
import { hasDecisionNotificationsTable } from "./outboxSchema.js";
import {
  isCanonicalTimestamp,
  isSafeNotificationMetadataToken,
  notificationIdempotencyKey,
  SAFE_ERROR_CODE_PATTERN,
  SAFE_IDEMPOTENCY_KEY_PATTERN,
  sanitizeNotificationErrorSummary,
  sanitizeNotificationText,
} from "./sanitizer.js";
import {
  isDecisionNotificationChannel,
  type ActiveSendingNotificationEntry,
  type DecisionNotificationChannel,
  type DecisionNotificationRecord,
  type IsolatedSendingNotificationDiagnostic,
  type NotificationRecoveryIsolationCode,
  type RecoverDecisionNotificationsInput,
  type RecoverDecisionNotificationsResult,
  type RecoveredDecisionNotificationEntry,
} from "./types.js";

export const NOTIFICATION_RECOVERY_ERROR_CODE_LEASE_EXPIRED = "sending_lease_expired";
export const NOTIFICATION_RECOVERY_ERROR_CODE_LEASE_EXPIRED_AFTER_DEADLINE =
  "sending_lease_expired_after_deadline";

const RECOVERY_SUMMARY_LEASE_EXPIRED =
  "发送租约已过期且发送结果不明，已安全恢复为待核查，禁止自动重发。";
const RECOVERY_SUMMARY_LEASE_EXPIRED_AFTER_DEADLINE =
  "发送租约及原裁决期限均已过期且发送结果不明，已安全恢复为待核查，禁止自动重发。";

/**
 * Independent recovery entry point for V04-B2-3-1 (interrupted notification sends).
 * - Executes inside an independent BEGIN IMMEDIATE write transaction and refuses to run
 *   while the caller already holds an open SQLite transaction.
 * - Reads the trusted clock strictly AFTER acquiring the SQLite write lock.
 * - Scans ONLY status='sending' rows (never touching pending, retry_scheduled, or terminal rows).
 * - Leaves active (unexpired) leases untouched.
 * - Atomically transitions confirmed-expired sending rows with unknown external outcome to
 *   'needs_inspection', preserving attempt_count, dedup_key, payload digest, and audit timestamps,
 *   clearing lease fields so late old-worker writebacks are rejected and automatic resend is blocked.
 * - Conservatively isolates missing, incomplete, corrupted, or unverifiable leases with sanitized
 *   diagnostics so malformed rows never block healthy notifications or local adjudication.
 * - Never invokes notification adapters, never advances tasks, and never triggers approvals.
 */
export function recoverInterruptedDecisionNotifications(
  store: SqliteStateStore,
  input?: RecoverDecisionNotificationsInput,
): RecoverDecisionNotificationsResult {
  if (store.isInTransaction()) {
    throw new Error(
      "Cannot recover interrupted decision notifications while holding an active SQLite transaction.",
    );
  }
  if (input?.taskId !== undefined && input.taskId.trim().length === 0) {
    throw new Error("Invalid recovery filter: taskId must not be empty.");
  }
  if (input?.decisionId !== undefined && input.decisionId.trim().length === 0) {
    throw new Error("Invalid recovery filter: decisionId must not be empty.");
  }
  if (input?.notificationId !== undefined && input.notificationId.trim().length === 0) {
    throw new Error("Invalid recovery filter: notificationId must not be empty.");
  }
  let allowedChannels: readonly DecisionNotificationChannel[] | null = null;
  if (input?.channels !== undefined) {
    for (const ch of input.channels) {
      if (!isDecisionNotificationChannel(ch)) {
        throw new Error("Invalid recovery filter: unsupported notification channel.");
      }
    }
    allowedChannels = [...new Set(input.channels)];
  }

  const sanitizeOptions = makeStoreSanitizeOptions(store);

  return store.runInTransactionWithConnection((db) => {
    const trustedNowMs = readTrustedNowMs(input?.now);
    const nowIso = new Date(trustedNowMs).toISOString();

    const recovered: RecoveredDecisionNotificationEntry[] = [];
    const active: ActiveSendingNotificationEntry[] = [];
    const isolated: IsolatedSendingNotificationDiagnostic[] = [];

    if (store.notificationSchemaInvalid || !hasDecisionNotificationsTable(db) || (allowedChannels !== null && allowedChannels.length === 0)) {
      return {
        recoveredAt: nowIso,
        scannedCount: 0,
        recoveredCount: 0,
        activeCount: 0,
        isolatedCount: 0,
        recovered,
        active,
        isolated,
      };
    }

    const clauses: string[] = ["n.status = 'sending'"];
    const params: SQLInputValue[] = [];
    if (input?.taskId !== undefined) {
      clauses.push("n.task_id = ?");
      params.push(input.taskId);
    }
    if (input?.decisionId !== undefined) {
      clauses.push("n.decision_id = ?");
      params.push(input.decisionId);
    }
    if (input?.notificationId !== undefined) {
      clauses.push("n.notification_id = ?");
      params.push(input.notificationId);
    }
    if (allowedChannels !== null) {
      clauses.push(`n.channel IN (${allowedChannels.map(() => "?").join(", ")})`);
      params.push(...allowedChannels);
    }

    const rows = prepareLossless(
      db,
      `${SELECT_NOTIFICATION} WHERE ${clauses.join(" AND ")} ORDER BY n.created_at ASC, n.notification_id ASC`,
    ).all(...params) as SqlRow[];

    const isolateParsedRecord = (
      record: DecisionNotificationRecord,
      isolationCode: Exclude<NotificationRecoveryIsolationCode, "row_corrupted">,
      reason: string,
    ): void => {
      isolated.push({
        notificationId: record.notificationId,
        taskId: record.payload.taskId,
        decisionId: record.decisionId,
        status: record.status,
        isolationCode,
        corruptionCode: null,
        reason: sanitizeNotificationText(reason, sanitizeOptions),
      });
    };

    for (const row of rows) {
      const parsed = parseNotificationRowChecked(row, sanitizeOptions);
      if (!parsed.ok) {
        isolated.push({
          notificationId: parsed.corrupted.notificationId,
          taskId: parsed.corrupted.taskId,
          decisionId: parsed.corrupted.decisionId,
          status: parsed.corrupted.status,
          isolationCode: "row_corrupted",
          corruptionCode: parsed.corrupted.failureCode,
          reason: parsed.corrupted.reason,
        });
        continue;
      }

      const record = parsed.record;
      if (record.status !== "sending") {
        continue;
      }

      if (
        !isCanonicalTimestamp(record.payload.createdAt) ||
        !isCanonicalTimestamp(record.payload.expiresAt) ||
        record.payload.expiresAt <= record.payload.createdAt
      ) {
        isolateParsedRecord(
          record,
          "original_deadline_invalid",
          "Notification payload original deadline window is invalid or corrupted.",
        );
        continue;
      }

      const payloadCreatedMs = Date.parse(record.payload.createdAt);
      const payloadExpiresMs = Date.parse(record.payload.expiresAt);
      if (
        !isCanonicalTimestamp(record.createdAt) ||
        !isCanonicalTimestamp(record.updatedAt) ||
        (record.nextAttemptAt !== null && !isCanonicalTimestamp(record.nextAttemptAt))
      ) {
        isolateParsedRecord(
          record,
          "lease_window_invalid",
          "Notification audit timestamps are invalid.",
        );
        continue;
      }

      if (
        record.sentAt !== null ||
        record.externalMessageId !== null ||
        record.invalidatedAt !== null ||
        record.invalidationReason !== null
      ) {
        isolateParsedRecord(
          record,
          "sending_state_inconsistent",
          "Sending notification unexpectedly carries settled delivery or invalidation metadata.",
        );
        continue;
      }

      if (record.leaseOwner === null && record.leaseExpiresAt === null) {
        isolateParsedRecord(
          record,
          "lease_missing",
          "Sending notification has no lease owner or lease expiration timestamp.",
        );
        continue;
      }
      if (record.leaseOwner === null || record.leaseExpiresAt === null) {
        isolateParsedRecord(
          record,
          "lease_incomplete",
          "Sending notification has incomplete lease metadata.",
        );
        continue;
      }

      if (record.attemptCount < 1 || record.attemptCount > record.maxAttempts) {
        isolateParsedRecord(
          record,
          "lease_unverifiable",
          "Sending notification attempt count is outside the configured range.",
        );
        continue;
      }

      // Lease expiry may outlive the decision, but the attempt must have
      // started inside the original window and before its lease expired.
      const leaseExpiresMs = Date.parse(record.leaseExpiresAt);
      if (
        !isCanonicalTimestamp(record.lastAttemptAt) ||
        record.lastAttemptAt < record.payload.createdAt ||
        record.lastAttemptAt >= record.payload.expiresAt ||
        record.lastAttemptAt >= record.leaseExpiresAt
      ) {
        isolateParsedRecord(
          record,
          "lease_window_invalid",
          "Sending notification attempt timestamp is outside the decision or lease window.",
        );
        continue;
      }

      if (trustedNowMs < payloadCreatedMs) {
        isolateParsedRecord(
          record,
          "clock_before_created_at",
          "Trusted clock precedes original decision creation time; lease status cannot be confirmed.",
        );
        continue;
      }

      const binding = row["attempt_binding"];
      if (binding !== null && !matchesNotificationAttempt(record, binding)) {
        isolateParsedRecord(record, "attempt_binding_mismatch", "The original attempt does not match the outbox row.");
        continue;
      }

      // Legacy rows can still be quarantined without inventing delivery facts.
      const verified = binding !== null;
      const idempotencyKey = verified ? notificationIdempotencyKey(record) : null;
      if (
        idempotencyKey !== null &&
        !isSafeNotificationMetadataToken(idempotencyKey, SAFE_IDEMPOTENCY_KEY_PATTERN, sanitizeOptions)
      ) {
        isolateParsedRecord(record, "lease_unverifiable", "Unsafe notification idempotency key.");
        continue;
      }
      const channel = verified ? record.channel : null;
      const decisionDeadlineExpired = verified ? trustedNowMs >= payloadExpiresMs : null;
      if (trustedNowMs < leaseExpiresMs) {
        active.push({
          notificationId: record.notificationId,
          taskId: record.payload.taskId,
          decisionId: record.decisionId,
          dedupKey: record.dedupKey,
          channel,
          attemptCount: record.attemptCount,
          leaseOwner: record.leaseOwner,
          leaseExpiresAt: record.leaseExpiresAt,
          remainingLeaseMs: leaseExpiresMs - trustedNowMs,
          decisionDeadlineExpired,
        });
        continue;
      }

      let originalDeadlineMismatch = false;
      try {
        const authoritativeDecision = store.getV02CDecision(record.decisionId);
        if (
          authoritativeDecision === null ||
          authoritativeDecision.taskId !== record.taskId ||
          authoritativeDecision.createdAt !== record.payload.createdAt ||
          authoritativeDecision.expiresAt !== record.payload.expiresAt
        ) {
          originalDeadlineMismatch = true;
        }
      } catch {
        originalDeadlineMismatch = true;
      }

      const preferredCode = decisionDeadlineExpired
        ? NOTIFICATION_RECOVERY_ERROR_CODE_LEASE_EXPIRED_AFTER_DEADLINE
        : NOTIFICATION_RECOVERY_ERROR_CODE_LEASE_EXPIRED;
      // Use the same redaction checks as the read path before mutating a row.
      const errorCode = [preferredCode, "outcome_unknown"].find((code) =>
        isSafeNotificationMetadataToken(code, SAFE_ERROR_CODE_PATTERN, sanitizeOptions),
      );
      if (errorCode === undefined) {
        isolateParsedRecord(record, "unsafe_recovery_diagnostic", "No safe recovery code is available.");
        continue;
      }
      const summary = sanitizeNotificationErrorSummary(
        decisionDeadlineExpired ? RECOVERY_SUMMARY_LEASE_EXPIRED_AFTER_DEADLINE : RECOVERY_SUMMARY_LEASE_EXPIRED,
        sanitizeOptions,
      );
      const errorSummary = summary !== null && store.sanitizeText(summary) === summary ? summary : null;

      const updateResult = db
        .prepare(
          `UPDATE decision_notifications
           SET status = 'needs_inspection',
               next_attempt_at = NULL,
               lease_owner = NULL,
               lease_expires_at = NULL,
               last_error_code = ?,
               last_error_summary = ?,
               updated_at = ?
           WHERE notification_id = ?
             AND status = 'sending'
             AND attempt_count = ?
             AND lease_owner = ?
             AND lease_expires_at = ?
             AND channel = ?
             AND updated_at = ?`,
        )
        .run(
          errorCode,
          errorSummary,
          nowIso,
          record.notificationId,
          record.attemptCount,
          record.leaseOwner,
          record.leaseExpiresAt,
          record.channel,
          record.updatedAt,
        );
      if (Number(updateResult.changes) !== 1) {
        isolateParsedRecord(record, "recovery_write_conflict", "Conditional recovery update did not match.");
        continue;
      }

      const rawUpdated = selectRawById(db, record.notificationId);
      if (rawUpdated === null) {
        throw new Error(
          `Failed to reload recovered decision notification ${record.notificationId}.`,
        );
      }
      const parsedUpdated = parseNotificationRowChecked(rawUpdated, sanitizeOptions);
      if (!parsedUpdated.ok) {
        throw new Error(
          `Recovered decision notification ${record.notificationId} failed integrity verification (${parsedUpdated.corrupted.failureCode}): ${parsedUpdated.corrupted.reason}`,
        );
      }

      recovered.push({
        notificationId: parsedUpdated.record.notificationId,
        taskId: parsedUpdated.record.payload.taskId,
        decisionId: parsedUpdated.record.decisionId,
        dedupKey: parsedUpdated.record.dedupKey,
        idempotencyKey,
        channel,
        attemptCount: parsedUpdated.record.attemptCount,
        maxAttempts: parsedUpdated.record.maxAttempts,
        previousLeaseOwner: record.leaseOwner,
        previousLeaseExpiresAt: record.leaseExpiresAt,
        originalDecisionExpiresAt: verified ? record.payload.expiresAt : null,
        decisionDeadlineExpired,
        originalDeadlineMismatch,
        status: "needs_inspection",
        lastErrorCode: parsedUpdated.record.lastErrorCode ?? errorCode,
        lastErrorSummary: parsedUpdated.record.lastErrorSummary,
        recoveredAt: nowIso,
      });
    }

    return {
      recoveredAt: nowIso,
      scannedCount: rows.length,
      recoveredCount: recovered.length,
      activeCount: active.length,
      isolatedCount: isolated.length,
      recovered,
      active,
      isolated,
    };
  });
}
