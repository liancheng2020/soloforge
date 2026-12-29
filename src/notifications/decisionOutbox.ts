import {
  hasGeneratedTaskId, type SqlRow, DEFAULT_MAX_NOTIFICATION_ATTEMPTS, DEFAULT_LEASE_DURATION_MS,
  DEFAULT_RETRY_DELAY_MS, makeStoreSanitizeOptions, FeishuBindingDispatchError,
  SAFE_VERIFIED_BY_PATTERN, computeDeliveryReceiptDigest, buildDeliveryReceiptRecord,
  notificationAttemptBinding, retryPlanBinding, validUnsentSchedule, matchesNotificationAttempt,
  validateDecisionNotificationStateConsistency, prepareLossless, readTrustedNowMs, tryString,
  buildNotificationDedupKey, parseNotificationRowChecked,
} from "./notificationRows.js";
import { emitDecisionNotificationCommitted } from "./commitListeners.js";
import { randomUUID } from "node:crypto";
import type { FeishuTransportMode } from "../../shared/contracts/feishuNotification.js";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { matchesWorkbenchExecutionProfile } from "../orchestration/taskPrimitives.js";
import { validRequestEvent } from "../orchestration/v02cRecovery.js";
import type { SqliteStateStore } from "../storage/stateStore.js";
import type { TaskRecord } from "../storage/stateTypes.js";
import type { V02CDecisionRecord } from "../orchestration/fourRole/types.js";
import { hasDecisionNotificationsTable } from "./outboxSchema.js";
import {
  assertValidFeishuTransportMode, buildFeishuTargetBindingSnapshot, FeishuConfigError,
  inspectFeishuNotificationBindingWithDb, matchesFeishuRealDeliveryAuthorization,
  resolveTaskProjectId, validateFeishuRealDeliveryAuthorization, validateProjectId,
  verifyFeishuBindingConsistencyWithDb, type ValidatedFeishuRealDeliveryAuthorization,
} from "./feishuConfig.js";
import {
  buildDecisionNotificationPayload, isCanonicalLeaseExpiry, isSafeNotificationMetadataToken,
  isValidNotificationExternalMessageId, SAFE_ERROR_CODE_PATTERN, SAFE_EXTERNAL_MESSAGE_ID_PATTERN,
  SAFE_LEASE_OWNER_PATTERN, SAFE_WORKER_ID_PATTERN, sanitizeNotificationErrorCode,
  sanitizeNotificationErrorSummary, sanitizeNotificationText,
} from "./sanitizer.js";
import {
  canTransitionDecisionNotificationStatus, isDecisionNotificationChannel,
  isDecisionNotificationInvalidationReason, isUnsentDecisionNotificationStatus,
  type ClaimDecisionNotificationInput, type ClaimDecisionNotificationResult,
  type CommitDeliveryOutcomeInput, type CommitDeliveryOutcomeResult,
  type ConfirmFeishuDeliveryInput, type ConfirmFeishuDeliveryResult,
  type CorruptedDecisionNotificationRecord, type DecisionNotificationChannel,
  type DecisionNotificationDeliveryReceiptKind, type DecisionNotificationInspectResult,
  type DecisionNotificationInvalidationReason, type DecisionNotificationQueryResult,
  type DecisionNotificationReceiptTransportMode, type DecisionNotificationRecord,
  type DecisionNotificationStatusUpdateInput, type DecisionNotificationType,
  type EnqueueDecisionNotificationInput, type EnqueueDecisionNotificationResult,
  type FeishuNotificationDispatchPolicy, type InvalidateDecisionNotificationsIsolatedFailure,
  type InvalidateDecisionNotificationsOptions, type InvalidateDecisionNotificationsResult,
  type ListDecisionNotificationsFilter, type NextNotificationScheduleWakeInput,
  type NextNotificationScheduleWakeResult, type PreSendVerificationResult,
  type SkippedIneligibleNotificationRecord, type VerifyClaimedNotificationBeforeSendInput,
} from "./types.js";
export {
  type SqlRow, type StoreSanitizeOptions, makeStoreSanitizeOptions, FeishuBindingDispatchError,
  computeDeliveryReceiptDigest, buildDeliveryReceiptRecord, notificationAttemptBinding,
  matchesNotificationAttempt, validateDecisionNotificationStateConsistency, prepareLossless,
  readTrustedNowMs, type CheckedNotificationRowResult, buildNotificationDedupKey,
  parseNotificationRowChecked,
} from "./notificationRows.js";
export {
  subscribeDecisionNotificationCommits, getDecisionNotificationCommitListenerCount,
} from "./commitListeners.js";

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

// node:sqlite can truncate TEXT at NUL. Check dispatch and audit fields in SQLite
// before trusting their decoded values for identity, integrity, lease or recovery checks.
export const SELECT_NOTIFICATION = `
  SELECT n.*, ${ORIGIN_COLUMNS},
    (instr(n.lease_owner, char(0)) OR instr(n.lease_expires_at, char(0))
     OR instr(n.notification_id, char(0)) OR instr(n.task_id, char(0))
     OR instr(n.decision_id, char(0)) OR instr(n.dedup_key, char(0))
     OR instr(n.channel, char(0)) OR instr(n.status, char(0))
     OR instr(n.notification_type, char(0)) OR instr(n.next_attempt_at, char(0))
     OR instr(n.last_attempt_at, char(0)) OR instr(n.sent_at, char(0))
     OR instr(n.external_message_id, char(0)) OR instr(n.invalidated_at, char(0))
     OR instr(n.invalidation_reason, char(0)) OR instr(n.created_at, char(0))
     OR instr(n.last_error_code, char(0)) OR instr(n.last_error_summary, char(0))
     OR instr(n.updated_at, char(0))
     OR instr(n.target_binding_json, char(0)) OR instr(n.target_binding_sha256, char(0))
     OR instr(n.delivery_receipt_json, char(0))
     OR instr(n.payload_json, char(0)) OR instr(n.payload_sha256, char(0))) AS has_embedded_nul
  FROM decision_notifications n LEFT JOIN tasks t ON t.task_id = n.task_id
  ${ORIGIN_JOINS}`;

export function selectRawById(db: DatabaseSync, notificationId: string): SqlRow | null {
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
  const origin = store.withReadConnection((db) =>
    prepareLossless(db, `SELECT ${ORIGIN_COLUMNS} FROM tasks t ${ORIGIN_JOINS} WHERE t.task_id = ?`).get(
      task.taskId,
    ) as SqlRow | undefined,
  );
  return { customTaskId: !hasGeneratedTaskId(origin), extraRedactor: (text: string) => store.sanitizeText(text) };
}

interface ValidatedDispatchPolicy {
  readonly transportMode: FeishuTransportMode;
  readonly realDeliveryAuthorization: ValidatedFeishuRealDeliveryAuthorization | null;
}

function validateFeishuDispatchPolicy(
  policy: FeishuNotificationDispatchPolicy | undefined,
): ValidatedDispatchPolicy | null {
  if (policy === undefined) {
    return null;
  }
  const transportMode = assertValidFeishuTransportMode(policy.transportMode);
  if (transportMode === "authorized_real") {
    if (policy.realDeliveryAuthorization === undefined || policy.realDeliveryAuthorization === null) {
      throw new FeishuConfigError(
        400,
        "real_delivery_authorization_required",
        "authorized_real 派发策略必须绑定项目、目标群、指定接收人与绑定版本授权范围。",
      );
    }
    return {
      transportMode,
      realDeliveryAuthorization: validateFeishuRealDeliveryAuthorization(policy.realDeliveryAuthorization),
    };
  }
  return {
    transportMode,
    realDeliveryAuthorization: null,
  };
}

function verifyNotificationDispatchEligibility(
  db: DatabaseSync,
  store: SqliteStateStore,
  notification: DecisionNotificationRecord,
  trustedNowMs: number,
  dispatchOptions?: {
    readonly requireFeishuBinding?: boolean;
    readonly feishuDispatchPolicy?: ValidatedDispatchPolicy | null;
  },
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
  if (notification.targetBinding !== null) {
    if (notification.channel !== "feishu") {
      throw new FeishuBindingDispatchError(
        "feishu_binding_snapshot_invalid",
        "非飞书通知携带了飞书绑定快照，拒绝发送。",
      );
    }
    if (notification.targetBinding.enqueuedTransportMode === "disabled") {
      throw new FeishuBindingDispatchError(
        "feishu_backlogged_while_disabled",
        "该通知在飞书禁用期间入队，禁止启用后自动补发。",
      );
    }
    let taskProjectId: string | null;
    try {
      taskProjectId = resolveTaskProjectId(task);
    } catch {
      throw new FeishuBindingDispatchError(
        "feishu_cross_project_mismatch",
        "任务项目归属异常或不一致，已拒绝发送以防跨项目误投。",
      );
    }
    if (taskProjectId !== notification.targetBinding.projectId) {
      throw new FeishuBindingDispatchError(
        "feishu_cross_project_mismatch",
        "检测到任务项目与飞书通知绑定不一致，已拒绝发送以防跨项目误投。",
      );
    }
    const consistency = verifyFeishuBindingConsistencyWithDb(db, {
      expectedProjectId: taskProjectId,
      snapshot: notification.targetBinding,
    });
    if (!consistency.ok) {
      throw new FeishuBindingDispatchError(consistency.code, consistency.reason);
    }
    // Older databases may still have active bindings for projects removed before revocation was atomic.
    if (notification.targetBinding.enqueuedTransportMode === "authorized_real" && (
      !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_projects'").get() ||
      !db.prepare("SELECT 1 FROM workbench_projects WHERE id = ?").get(taskProjectId)
    )) {
      throw new FeishuBindingDispatchError("feishu_binding_missing", "项目已移除或未登记，禁止发送飞书通知。");
    }
    const policy = dispatchOptions?.feishuDispatchPolicy ?? null;
    if (policy !== null) {
      if (policy.transportMode === "disabled") {
        throw new FeishuBindingDispatchError(
          "feishu_real_send_disabled",
          "飞书发送通道当前处于禁用状态，已阻止发送。",
        );
      }
      if (notification.targetBinding.enqueuedTransportMode !== policy.transportMode) {
        throw new FeishuBindingDispatchError(
          "feishu_transport_mode_mismatch",
          "通知入队时的飞书传输模式与当前模式不一致，禁止跨模式补发。",
        );
      }
      if (policy.transportMode === "authorized_real") {
        const auth = policy.realDeliveryAuthorization;
        if (auth === null) {
          throw new FeishuBindingDispatchError(
            "feishu_real_delivery_unauthorized",
            "缺少真实飞书发送授权范围，已拒绝外发。",
          );
        }
        const scopeMatch = matchesFeishuRealDeliveryAuthorization(notification.targetBinding, auth);
        if (!scopeMatch.ok) {
          throw new FeishuBindingDispatchError(scopeMatch.code, scopeMatch.reason);
        }
        const authAtMs = Date.parse(auth.authorizedAt);
        const enqueuedAtMs = Date.parse(notification.targetBinding.enqueuedAt);
        const notifCreatedAtMs = Date.parse(notification.createdAt);
        if (notifCreatedAtMs < authAtMs || enqueuedAtMs < authAtMs) {
          throw new FeishuBindingDispatchError(
            "feishu_backlogged_while_disabled",
            "该通知创建于本次真实发送授权生效之前（禁用期间积压），禁止自动补发。",
          );
        }
      }
    }
  } else if (notification.channel === "feishu" && dispatchOptions?.requireFeishuBinding === true) {
    throw new FeishuBindingDispatchError(
      "feishu_binding_missing",
      "飞书通知缺少入队时固定的接收人绑定，拒绝发送。",
    );
  }
}

/**
 * Persists an outbox notification inside the caller's active SQLite transaction
 * (or starts one if not already inside a transaction). Never invokes any external service.
 * Re-reads the trusted clock AFTER acquiring the SQLite write lock, strictly builds the
 * notification from the authoritative DB decision record, rejects non-pending/expired/stale/mismatched
 * requests, pins any active project Feishu recipient binding snapshot at enqueue time,
 * and enforces DB-level uniqueness on (decision_id, notification_type).
 */
export function enqueueDecisionNotification(
  store: SqliteStateStore,
  input: EnqueueDecisionNotificationInput,
): EnqueueDecisionNotificationResult {
  const notificationType: DecisionNotificationType = input.notificationType ?? "decision_requested";
  const maxAttempts = Math.max(1, Math.floor(input.maxAttempts ?? DEFAULT_MAX_NOTIFICATION_ATTEMPTS));
  const validatedPolicy = validateFeishuDispatchPolicy(input.feishuDispatchPolicy);
  const effectiveTransportMode: FeishuTransportMode = validatedPolicy?.transportMode ?? "disabled";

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

    const createdAt = input.createdAt ?? authoritative.createdAt;
    const parsedCreatedAtMs = Date.parse(createdAt);
    if (!Number.isFinite(parsedCreatedAtMs)) {
      throw new Error(`Invalid notification createdAt timestamp: ${createdAt}`);
    }
    const canonicalEnqueuedAt = new Date(parsedCreatedAtMs).toISOString();

    const taskProjectId = resolveTaskProjectId(task);
    const explicitProjectId = input.projectId !== undefined ? validateProjectId(input.projectId) : null;
    if (explicitProjectId !== null && taskProjectId !== null && explicitProjectId !== taskProjectId) {
      throw new Error(
        `Cannot enqueue notification for decision ${authoritative.decisionId}: supplied projectId disagrees with frozen task project binding.`,
      );
    }
    const effectiveProjectId = explicitProjectId ?? taskProjectId;

    let channel: DecisionNotificationChannel;
    let targetBindingJson: string | null = null;
    let targetBindingSha256: string | null = null;

    if (input.channel === "feishu") {
      if (effectiveProjectId === null) {
        throw new Error(
          `Cannot enqueue feishu notification for decision ${authoritative.decisionId}: task has no projectId binding.`,
        );
      }
      const inspected = inspectFeishuNotificationBindingWithDb(db, effectiveProjectId);
      if (inspected.corrupted !== null) {
        throw new Error(
          `Cannot enqueue feishu notification for decision ${authoritative.decisionId}: project feishu binding is corrupted (${inspected.corrupted.code}).`,
        );
      }
      if (inspected.binding === null || inspected.binding.status !== "active" || !inspected.binding.enabled) {
        throw new Error(
          `Cannot enqueue feishu notification for decision ${authoritative.decisionId}: project has no active enabled feishu recipient binding.`,
        );
      }
      if (effectiveTransportMode === "authorized_real") {
        const auth = validatedPolicy?.realDeliveryAuthorization ?? null;
        if (auth === null) {
          throw new FeishuConfigError(403, "feishu_real_delivery_unauthorized", "缺少真实飞书发送授权范围。");
        }
        const match = matchesFeishuRealDeliveryAuthorization(inspected.binding, auth);
        if (!match.ok) {
          throw new FeishuConfigError(403, match.code, match.reason);
        }
        if (parsedCreatedAtMs < Date.parse(auth.authorizedAt)) {
          throw new FeishuConfigError(
            403,
            "feishu_backlogged_while_disabled",
            "禁止将真实授权生效前的历史裁决入队到真实飞书发送通道。",
          );
        }
      }
      const pinned = buildFeishuTargetBindingSnapshot(inspected.binding, {
        enqueuedTransportMode: effectiveTransportMode,
        enqueuedAt: canonicalEnqueuedAt,
      });
      channel = "feishu";
      targetBindingJson = pinned.snapshotJson;
      targetBindingSha256 = pinned.snapshotSha256;
    } else if (input.channel === undefined) {
      if (effectiveTransportMode !== "disabled" && effectiveProjectId !== null) {
        const inspected = inspectFeishuNotificationBindingWithDb(db, effectiveProjectId);
        const activeBinding =
          inspected.corrupted === null && inspected.binding !== null && inspected.binding.status === "active" && inspected.binding.enabled
            ? inspected.binding
            : null;
        const authorizedForAutoRoute =
          activeBinding !== null &&
          (effectiveTransportMode === "local_simulator" ||
            (validatedPolicy?.realDeliveryAuthorization !== null &&
              validatedPolicy?.realDeliveryAuthorization !== undefined &&
              matchesFeishuRealDeliveryAuthorization(activeBinding, validatedPolicy.realDeliveryAuthorization).ok &&
              parsedCreatedAtMs >= Date.parse(validatedPolicy.realDeliveryAuthorization.authorizedAt)));
        if (activeBinding !== null && authorizedForAutoRoute) {
          const pinned = buildFeishuTargetBindingSnapshot(activeBinding, {
            enqueuedTransportMode: effectiveTransportMode,
            enqueuedAt: canonicalEnqueuedAt,
          });
          channel = "feishu";
          targetBindingJson = pinned.snapshotJson;
          targetBindingSha256 = pinned.snapshotSha256;
        } else {
          channel = "local_outbox";
        }
      } else {
        channel = "local_outbox";
      }
    } else {
      channel = "local_outbox";
    }

    // Validate the persisted event after storage redaction and before committing the pause.
    const options = verifiedPayloadOptions(store, task, authoritative);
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
          target_binding_json,
          target_binding_sha256,
          created_at,
          updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 1, ?, ?, 0, ?, ?, ?, ?, ?, ?)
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
        targetBindingJson,
        targetBindingSha256,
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
    const parsed = parseNotificationRowChecked(rawStored, makeStoreSanitizeOptions(store));
    if (!parsed.ok) {
      throw new Error(
        `Existing decision notification for (${authoritative.decisionId}, ${notificationType}) is corrupted (${parsed.corrupted.failureCode}): ${parsed.corrupted.reason}`,
      );
    }
    if (created) {
      store.registerAfterCommit(() => {
        emitDecisionNotificationCommitted(store);
      });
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
    const parsed = parseNotificationRowChecked(raw, makeStoreSanitizeOptions(store));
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
    const parsed = parseNotificationRowChecked(raw, makeStoreSanitizeOptions(store));
    return parsed.ok
      ? { notification: parsed.record, corrupted: null }
      : { notification: null, corrupted: parsed.corrupted };
  });
}

export function inspectDecisionNotifications(
  store: SqliteStateStore,
  filter?: ListDecisionNotificationsFilter,
): DecisionNotificationQueryResult {
  return inspectDecisionNotificationsInternal(store, filter, false);
}

/**
 * Read-only inspection that additionally enforces Worker / recovery state-consistency
 * invariants (retry plan binding, attempt count bounds, canonical timestamp ordering,
 * active lease consistency, and terminal-state field consistency). Any inconsistent row
 * is quarantined into `corrupted` rather than surfaced as a valid notification.
 */
export function inspectDecisionNotificationsWithStateCheck(
  store: SqliteStateStore,
  filter?: ListDecisionNotificationsFilter,
): DecisionNotificationQueryResult {
  return inspectDecisionNotificationsInternal(store, filter, true);
}

function inspectDecisionNotificationsInternal(
  store: SqliteStateStore,
  filter: ListDecisionNotificationsFilter | undefined,
  validateStateConsistency: boolean,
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
    const sanitizeOptions = makeStoreSanitizeOptions(store);
    const notifications: DecisionNotificationRecord[] = [];
    const corrupted: CorruptedDecisionNotificationRecord[] = [];
    for (const row of rows) {
      const parsed = parseNotificationRowChecked(row, sanitizeOptions);
      if (!parsed.ok) {
        corrupted.push(parsed.corrupted);
        continue;
      }
      if (validateStateConsistency) {
        const consistencyError = validateDecisionNotificationStateConsistency(
          parsed.record,
          row["attempt_binding"],
          sanitizeOptions,
        );
        if (consistencyError !== null) {
          corrupted.push({
            notificationId: parsed.record.notificationId,
            taskId: parsed.record.payload.taskId,
            decisionId: parsed.record.decisionId,
            status: parsed.record.status,
            failureCode: "notification_schema_invalid",
            reason: consistencyError,
          });
          continue;
        }
      }
      notifications.push(parsed.record);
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

const SQLITE_ERROR_CODE = 1;
const SQLITE_ABORT_CODE = 4;
const SQLITE_ABORT_ROLLBACK_EXTENDED_CODE = 516;
const SQLITE_CORRUPT_CODE = 11;
const SQLITE_CONSTRAINT_CODE = 19;

function classifyIsolatableOutboxInvalidationError(
  store: SqliteStateStore,
  err: unknown,
  wasInTransaction: boolean,
): InvalidateDecisionNotificationsIsolatedFailure | null {
  if (!(err instanceof Error)) {
    return null;
  }
  const sqliteErr = err as { readonly code?: unknown; readonly errcode?: unknown };
  if (sqliteErr.code !== "ERR_SQLITE_ERROR" || typeof sqliteErr.errcode !== "number") {
    return null;
  }
  if (sqliteErr.errcode === SQLITE_ABORT_ROLLBACK_EXTENDED_CODE) {
    return null;
  }
  const baseCode = sqliteErr.errcode & 0xff;
  let failureCode: string;
  if (baseCode === SQLITE_ERROR_CODE) {
    failureCode = "notification_outbox_schema_invalid";
  } else if (baseCode === SQLITE_CONSTRAINT_CODE) {
    failureCode = "notification_outbox_constraint_failed";
  } else if (baseCode === SQLITE_ABORT_CODE) {
    failureCode = "notification_outbox_write_aborted";
  } else if (baseCode === SQLITE_CORRUPT_CODE) {
    failureCode = "notification_outbox_corrupted";
  } else {
    // Never swallow BUSY, LOCKED, READONLY, IOERR, FULL, NOMEM, MISUSE, NOTADB, AUTH, etc.
    return null;
  }

  // Confirm the enclosing SQLite transaction (if any) was NOT rolled back and core tables remain healthy.
  try {
    const healthy = store.withReadConnection((db) => {
      if (wasInTransaction) {
        if (!store.isInTransaction() || !db.isTransaction) {
          return false;
        }
      }
      db.prepare("SELECT 1 FROM tasks LIMIT 1").get();
      db.prepare("SELECT 1 FROM v02c_decisions LIMIT 1").get();
      return true;
    });
    if (!healthy) {
      return null;
    }
  } catch {
    return null;
  }

  const reason =
    sanitizeNotificationErrorSummary(err.message, makeStoreSanitizeOptions(store)) ??
    "Notification outbox invalidation write failed and was isolated.";
  return { code: failureCode, reason };
}

function runOutboxInvalidation(
  store: SqliteStateStore,
  isolateOutboxWriteError: boolean,
  fn: (db: DatabaseSync) => InvalidateDecisionNotificationsResult,
): InvalidateDecisionNotificationsResult {
  if (store.notificationSchemaInvalid) {
    const reason = "通知表结构异常，已暂停通知处理。";
    if (!isolateOutboxWriteError) throw new Error(reason);
    return {
      invalidatedCount: 0,
      invalidatedNotificationIds: [],
      isolatedFailure: { code: "notification_outbox_schema_invalid", reason },
    };
  }
  const wasInTransaction = store.isInTransaction();
  try {
    return store.runInTransactionWithConnection(fn);
  } catch (err: unknown) {
    if (!isolateOutboxWriteError) {
      throw err;
    }
    const isolatedFailure = classifyIsolatableOutboxInvalidationError(store, err, wasInTransaction);
    if (isolatedFailure === null) {
      throw err;
    }
    return {
      invalidatedCount: 0,
      invalidatedNotificationIds: [],
      isolatedFailure,
    };
  }
}

/**
 * Marks unsent notifications (pending / retry_scheduled) for a specific decision as invalidated.
 * Deliberately decoupled from payload parsing so corrupted, failed, or already-invalidated
 * notification rows never block local decision resolution, expiry, cancellation, or upgrades.
 * When `options.isolateOutboxWriteError` is true, outbox-specific SQLite schema/constraint/abort/corrupt
 * errors roll back ONLY the nested savepoint and return `isolatedFailure` so local adjudication commits;
 * connection, lock, readonly, I/O, outer-transaction rollback, and caller argument errors still throw.
 */
export function invalidateDecisionNotificationsForDecision(
  store: SqliteStateStore,
  decisionId: string,
  reason: DecisionNotificationInvalidationReason,
  nowIso: string,
  options?: Pick<InvalidateDecisionNotificationsOptions, "isolateOutboxWriteError">,
): InvalidateDecisionNotificationsResult {
  if (typeof decisionId !== "string" || decisionId.trim().length === 0) {
    throw new Error("Invalid decisionId for notification invalidation.");
  }
  if (!isDecisionNotificationInvalidationReason(reason)) {
    throw new Error(`Invalid invalidation reason: ${String(reason)}.`);
  }
  if (typeof nowIso !== "string" || !Number.isFinite(Date.parse(nowIso))) {
    throw new Error(`Invalid nowIso timestamp for notification invalidation: ${String(nowIso)}.`);
  }
  return runOutboxInvalidation(store, options?.isolateOutboxWriteError === true, (db) => {
    if (!hasDecisionNotificationsTable(db)) {
      return { invalidatedCount: 0, invalidatedNotificationIds: [], isolatedFailure: null };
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
      return { invalidatedCount: 0, invalidatedNotificationIds: [], isolatedFailure: null };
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
      isolatedFailure: null,
    };
  });
}

/**
 * Marks unsent notifications (pending / retry_scheduled) for a task (optionally up to maxRequirementVersion)
 * as invalidated. Decoupled from payload parsing so corrupted rows never block task lifecycle transitions.
 * When `options.isolateOutboxWriteError` is true, outbox-specific SQLite write/schema failures roll back
 * ONLY the nested savepoint while preserving outer transaction consistency and throwing fatal DB errors.
 */
export function invalidateDecisionNotificationsForTask(
  store: SqliteStateStore,
  taskId: string,
  reason: DecisionNotificationInvalidationReason,
  nowIso: string,
  options?: InvalidateDecisionNotificationsOptions,
): InvalidateDecisionNotificationsResult {
  if (typeof taskId !== "string" || taskId.trim().length === 0) {
    throw new Error("Invalid taskId for notification invalidation.");
  }
  if (!isDecisionNotificationInvalidationReason(reason)) {
    throw new Error(`Invalid invalidation reason: ${String(reason)}.`);
  }
  if (typeof nowIso !== "string" || !Number.isFinite(Date.parse(nowIso))) {
    throw new Error(`Invalid nowIso timestamp for notification invalidation: ${String(nowIso)}.`);
  }
  const maxVersion = options?.maxRequirementVersion;
  if (maxVersion !== undefined && (!Number.isSafeInteger(maxVersion) || maxVersion < 1)) {
    throw new Error(`Invalid maxRequirementVersion for notification invalidation: ${String(maxVersion)}.`);
  }
  return runOutboxInvalidation(store, options?.isolateOutboxWriteError === true, (db) => {
    if (!hasDecisionNotificationsTable(db)) {
      return { invalidatedCount: 0, invalidatedNotificationIds: [], isolatedFailure: null };
    }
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
      return { invalidatedCount: 0, invalidatedNotificationIds: [], isolatedFailure: null };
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
      isolatedFailure: null,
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
    const sanitizeOptions = makeStoreSanitizeOptions(store);
    const rawCurrent = selectRawById(db, input.notificationId);
    if (rawCurrent === null) {
      throw new Error("Decision notification not found.");
    }
    const parsedCurrent = parseNotificationRowChecked(rawCurrent, sanitizeOptions);
    if (!parsedCurrent.ok) {
      throw new Error(
        `Corrupted decision notification ${parsedCurrent.corrupted.notificationId ?? "unknown"} (${parsedCurrent.corrupted.failureCode}) cannot transition to ${input.status}: ${parsedCurrent.corrupted.reason}`,
      );
    }
    const current = parsedCurrent.record;
    if (!canTransitionDecisionNotificationStatus(current.status, input.status)) {
      throw new Error(
        `Illegal decision notification status transition: ${current.status} -> ${input.status} (${current.notificationId}).`,
      );
    }
    if (input.expectedLeaseOwner !== undefined && current.leaseOwner !== input.expectedLeaseOwner) {
      throw new Error(
        `Stale lease owner for decision notification ${current.notificationId}.`,
      );
    }
    const currentIsLeasedSending =
      current.status === "sending" && (current.leaseOwner !== null || current.leaseExpiresAt !== null);
    if (currentIsLeasedSending || input.requireActiveLease === true) {
      if (current.status !== "sending") {
        throw new Error(
          `Active lease required for decision notification ${current.notificationId}, but current status is ${current.status}.`,
        );
      }
      if (
        typeof input.expectedLeaseOwner !== "string" ||
        input.expectedLeaseOwner.trim().length === 0
      ) {
        throw new Error(
          `Transitioning leased sending decision notification ${current.notificationId} requires matching expectedLeaseOwner.`,
        );
      }
      if (current.leaseOwner !== input.expectedLeaseOwner) {
        throw new Error(
          `Stale lease owner for decision notification ${current.notificationId}.`,
        );
      }
      const leaseExpiresMs = current.leaseExpiresAt !== null ? Date.parse(current.leaseExpiresAt) : Number.NaN;
      const leaseCheckNowMs = readTrustedNowMs(input.now);
      if (!Number.isFinite(leaseExpiresMs) || leaseCheckNowMs >= leaseExpiresMs) {
        throw new Error(
          `Lease expired for decision notification ${current.notificationId} (leaseExpiresAt=${String(current.leaseExpiresAt)}, now=${new Date(leaseCheckNowMs).toISOString()}).`,
        );
      }
    }
    if (!Number.isFinite(Date.parse(input.updatedAt))) {
      throw new Error(`Invalid updatedAt timestamp for decision notification ${current.notificationId}.`);
    }
    let trustedNowMs: number | null = null;
    if (input.status === "sending" || input.status === "retry_scheduled") {
      trustedNowMs = readTrustedNowMs(input.now);
      verifyNotificationDispatchEligibility(db, store, current, trustedNowMs);
      if (input.nextAttemptAt !== undefined && input.nextAttemptAt !== null) {
        const nextAttemptMs = Date.parse(input.nextAttemptAt);
        if (!Number.isFinite(nextAttemptMs)) {
          throw new Error(
            `Invalid nextAttemptAt timestamp for decision notification ${current.notificationId}.`,
          );
        }
        const createdAtMs = Date.parse(current.payload.createdAt);
        const expiresAtMs = Date.parse(current.payload.expiresAt);
        if (input.status === "retry_scheduled" && nextAttemptMs >= expiresAtMs) {
          throw new Error(
            `Cannot schedule retry for decision notification ${current.notificationId} at or after decision deadline ${current.payload.expiresAt}.`,
          );
        }
        if (input.status === "retry_scheduled" && nextAttemptMs < createdAtMs) {
          throw new Error(
            `Cannot schedule retry for decision notification ${current.notificationId} before decision createdAt ${current.payload.createdAt}.`,
          );
        }
      }
    }
    if (input.status === "sending") {
      if (current.leaseOwner !== null || current.leaseExpiresAt !== null) {
        throw new Error(
          `Cannot transition decision notification ${current.notificationId} to sending: an existing lease is still attached.`,
        );
      }
      if (input.leaseOwner !== undefined && input.leaseOwner !== null) {
        if (!isSafeNotificationMetadataToken(input.leaseOwner, SAFE_LEASE_OWNER_PATTERN, sanitizeOptions)) {
          throw new Error(
            `Invalid or unsafe leaseOwner for decision notification ${current.notificationId}.`,
          );
        }
        if (input.leaseExpiresAt === null) {
          throw new Error(
            `Leased sending decision notification ${current.notificationId} requires a valid leaseExpiresAt.`,
          );
        }
        if (input.leaseExpiresAt !== undefined) {
          if (!isCanonicalLeaseExpiry(input.leaseExpiresAt)) {
            throw new Error("Invalid leaseExpiresAt timestamp.");
          }
          const parsedLeaseExp = Date.parse(input.leaseExpiresAt);
          const nowMs = trustedNowMs ?? readTrustedNowMs(input.now);
          if (!Number.isFinite(parsedLeaseExp) || parsedLeaseExp <= nowMs) {
            throw new Error(
              `Invalid or already-expired leaseExpiresAt for decision notification ${current.notificationId}.`,
            );
          }
        }
      } else if (input.leaseExpiresAt !== undefined && input.leaseExpiresAt !== null) {
        throw new Error(
          `Cannot set leaseExpiresAt without leaseOwner for decision notification ${current.notificationId}.`,
        );
      }
    } else if (
      (input.leaseOwner !== undefined && input.leaseOwner !== null) ||
      (input.leaseExpiresAt !== undefined && input.leaseExpiresAt !== null)
    ) {
      throw new Error(
        `Cannot retain or assign lease fields when transitioning decision notification ${current.notificationId} to ${input.status}.`,
      );
    }
    if (input.externalMessageId !== undefined && input.externalMessageId !== null) {
      if (
        !isSafeNotificationMetadataToken(
          input.externalMessageId,
          SAFE_EXTERNAL_MESSAGE_ID_PATTERN,
          sanitizeOptions,
        )
      ) {
        throw new Error(
          `Invalid or unsafe externalMessageId for decision notification ${current.notificationId}.`,
        );
      }
    }
    if (input.lastErrorCode !== undefined && input.lastErrorCode !== null) {
      if (
        !isSafeNotificationMetadataToken(input.lastErrorCode, SAFE_ERROR_CODE_PATTERN, sanitizeOptions)
      ) {
        throw new Error(
          `Invalid or unsafe lastErrorCode for decision notification ${current.notificationId}.`,
        );
      }
    }
    if (input.status === "invalidated") {
      const reason = input.invalidationReason !== undefined ? input.invalidationReason : current.invalidationReason;
      if (reason === null) {
        throw new Error(
          `Transitioning decision notification ${current.notificationId} to invalidated requires an invalidationReason.`,
        );
      }
    }

    const nextAttemptCount =
      input.attemptCount !== undefined ? Math.max(0, Math.floor(input.attemptCount)) : current.attemptCount;
    const nextErrorSummary =
      input.lastErrorSummary !== undefined
        ? sanitizeNotificationErrorSummary(input.lastErrorSummary, sanitizeOptions)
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
    const leaseOwner = input.status === "sending" ? (input.leaseOwner ?? null) : null;
    const leaseExpiresAt =
      input.status === "sending"
        ? leaseOwner !== null
          ? (input.leaseExpiresAt ??
            new Date((trustedNowMs ?? readTrustedNowMs(input.now)) + DEFAULT_LEASE_DURATION_MS).toISOString())
          : null
        : null;

    const lastAttemptAt = input.lastAttemptAt !== undefined ? input.lastAttemptAt : current.lastAttemptAt;
    const binding = input.status === "sending"
      ? notificationAttemptBinding({ ...current, attemptCount: nextAttemptCount, lastAttemptAt, leaseOwner, leaseExpiresAt })
      : null;
    const updateResult = db
      .prepare(
        `UPDATE decision_notifications
         SET status = ?,
             attempt_binding = COALESCE(?, attempt_binding),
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
         WHERE notification_id = ?
           AND status = ?
           AND attempt_count = ?
           AND lease_owner IS ?
           AND lease_expires_at IS ?
           AND updated_at = ?`,
      )
      .run(
        input.status,
        binding,
        nextAttemptCount,
        nextAttemptAt,
        leaseOwner,
        leaseExpiresAt,
        lastAttemptAt,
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
        current.notificationId,
        current.status,
        current.attemptCount,
        current.leaseOwner,
        current.leaseExpiresAt,
        current.updatedAt,
      );
    if (Number(updateResult.changes) !== 1) {
      throw new Error(
        `Concurrent modification prevented status update for decision notification ${current.notificationId}.`,
      );
    }
    const rawUpdated = selectRawById(db, current.notificationId);
    if (rawUpdated === null) {
      throw new Error(`Failed to reload updated decision notification ${current.notificationId}.`);
    }
    const parsedUpdated = parseNotificationRowChecked(rawUpdated, sanitizeOptions);
    if (!parsedUpdated.ok) {
      throw new Error(
        `Updated decision notification ${current.notificationId} failed integrity verification (${parsedUpdated.corrupted.failureCode}): ${parsedUpdated.corrupted.reason}`,
      );
    }
    return parsedUpdated.record;
  });
}

function classifyNotificationInvalidationReason(
  store: SqliteStateStore,
  notification: DecisionNotificationRecord,
  trustedNowMs: number,
): DecisionNotificationInvalidationReason | null {
  let task: TaskRecord | null;
  let decision: V02CDecisionRecord | null;
  try {
    task = store.getTask(notification.taskId);
    decision = store.getV02CDecision(notification.decisionId);
  } catch {
    // Corrupted task config, decision record, or related row must be isolated
    // rather than throwing out of invalidation classification and blocking healthy rows.
    return null;
  }
  if (task === null || decision === null || decision.taskId !== notification.taskId) {
    return null;
  }
  if (decision.status === "resolved") {
    return "decision_resolved";
  }
  if (decision.status === "cancelled" || task.status === "cancelled") {
    return "decision_cancelled";
  }
  if (
    task.currentRequirementVersion > notification.requirementVersion ||
    decision.requirementVersion > notification.requirementVersion
  ) {
    return "requirement_superseded";
  }
  if (decision.status === "expired") {
    return "decision_expired";
  }
  const expiresAtMs = Date.parse(decision.expiresAt);
  if (
    Number.isFinite(expiresAtMs) &&
    decision.expiresAt === notification.payload.expiresAt &&
    trustedNowMs >= expiresAtMs
  ) {
    return "decision_expired";
  }
  return null;
}

// Claim already holds the write lock. Only continue after a confirmed local
// rollback, including trigger side effects left by RAISE(FAIL) or RAISE(IGNORE).
function invalidateStaleCandidate(
  db: DatabaseSync,
  record: DecisionNotificationRecord,
  reason: DecisionNotificationInvalidationReason,
  nowIso: string,
): boolean {
  // Prepare outside the catch: broken schema and trigger definitions must fail
  // the claim. A valid trigger can still raise SQLITE_ERROR on a specific row.
  const update = db.prepare(
    `UPDATE decision_notifications
     SET status = 'invalidated', invalidated_at = ?, invalidation_reason = ?,
         next_attempt_at = NULL, lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
     WHERE notification_id = ? AND status = ? AND lease_owner IS NULL`,
  );
  db.exec("SAVEPOINT invalidate_candidate");
  let changed = false;
  try {
    const result = update.run(nowIso, reason, nowIso, record.notificationId, record.status);
    changed = Number(result.changes) === 1;
  } catch (error: unknown) {
    if (
      !db.isTransaction || !(error instanceof Error) ||
      !("code" in error) || error.code !== "ERR_SQLITE_ERROR" ||
      !("errcode" in error) || typeof error.errcode !== "number" ||
      (error.errcode !== SQLITE_ERROR_CODE && (error.errcode & 0xff) !== SQLITE_CONSTRAINT_CODE)
    ) {
      throw error;
    }
  }
  if (!changed) db.exec("ROLLBACK TO SAVEPOINT invalidate_candidate");
  db.exec("RELEASE SAVEPOINT invalidate_candidate");
  return changed;
}

function rejectBindingMismatchedCandidate(
  db: DatabaseSync,
  record: DecisionNotificationRecord,
  errorCode: string,
  errorSummary: string | null,
  nowIso: string,
): boolean {
  const update = db.prepare(
    `UPDATE decision_notifications
     SET status = 'failed',
         attempt_count = CASE WHEN attempt_count = 0 THEN 1 ELSE attempt_count END,
         last_attempt_at = COALESCE(last_attempt_at, ?),
         next_attempt_at = NULL,
         lease_owner = NULL,
         lease_expires_at = NULL,
         last_error_code = ?,
         last_error_summary = ?,
         updated_at = ?
     WHERE notification_id = ? AND status = ? AND lease_owner IS NULL`,
  );
  db.exec("SAVEPOINT reject_binding_candidate");
  let changed = false;
  try {
    const result = update.run(nowIso, errorCode, errorSummary, nowIso, record.notificationId, record.status);
    changed = Number(result.changes) === 1;
  } catch (error: unknown) {
    if (
      !db.isTransaction || !(error instanceof Error) ||
      !("code" in error) || error.code !== "ERR_SQLITE_ERROR" ||
      !("errcode" in error) || typeof error.errcode !== "number" ||
      (error.errcode !== SQLITE_ERROR_CODE && (error.errcode & 0xff) !== SQLITE_CONSTRAINT_CODE)
    ) {
      throw error;
    }
  }
  if (!changed) db.exec("ROLLBACK TO SAVEPOINT reject_binding_candidate");
  db.exec("RELEASE SAVEPOINT reject_binding_candidate");
  return changed;
}

/**
 * Atomically claims the next eligible unsent notification (pending / due retry_scheduled)
 * inside a short BEGIN IMMEDIATE transaction, assigning a unique lease owner, lease expiry,
 * and incrementing attempt_count. Never runs while the caller holds an open SQLite transaction.
 * Corrupted or tampered rows are isolated and skipped so healthy sibling notifications proceed.
 */
export function claimNextDecisionNotification(
  store: SqliteStateStore,
  input: ClaimDecisionNotificationInput,
): ClaimDecisionNotificationResult {
  if (store.isInTransaction()) {
    throw new Error("Cannot claim decision notification while holding an active SQLite transaction.");
  }
  const sanitizeOptions = makeStoreSanitizeOptions(store);
  const workerId = input.workerId.trim();
  if (!isSafeNotificationMetadataToken(workerId, SAFE_WORKER_ID_PATTERN, sanitizeOptions)) {
    throw new Error("Invalid or unsafe notification workerId.");
  }
  const rawLeaseDurationMs = input.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;
  if (!Number.isFinite(rawLeaseDurationMs) || rawLeaseDurationMs < 50) {
    throw new Error(`Invalid notification leaseDurationMs: ${String(rawLeaseDurationMs)}.`);
  }
  const leaseDurationMs = Math.floor(rawLeaseDurationMs);
  let allowedChannels: ReadonlySet<DecisionNotificationChannel> | null = null;
  if (input.channels !== undefined) {
    for (const ch of input.channels) {
      if (!isDecisionNotificationChannel(ch)) {
        throw new Error("Invalid notification channel filter.");
      }
    }
    allowedChannels = new Set(input.channels);
    if (allowedChannels.size === 0) {
      return {
        claimed: null,
        leaseOwner: null,
        leaseExpiresAt: null,
        skippedCorrupted: [],
        skippedIneligible: [],
        invalidatedNotificationIds: [],
      };
    }
  }
  const validatedPolicy = validateFeishuDispatchPolicy(input.feishuDispatchPolicy);

  return store.runInTransactionWithConnection((db) => {
    const skippedCorrupted: CorruptedDecisionNotificationRecord[] = [];
    const skippedIneligible: SkippedIneligibleNotificationRecord[] = [];
    const invalidatedNotificationIds: string[] = [];

    if (store.notificationSchemaInvalid || !hasDecisionNotificationsTable(db)) {
      return {
        claimed: null,
        leaseOwner: null,
        leaseExpiresAt: null,
        skippedCorrupted,
        skippedIneligible,
        invalidatedNotificationIds,
      };
    }
    const trustedNowMs = readTrustedNowMs(input.now);
    const nowIso = new Date(trustedNowMs).toISOString();
    const channelList = allowedChannels !== null ? [...allowedChannels] : null;
    const rows = channelList !== null
      ? (prepareLossless(
          db,
          `${SELECT_NOTIFICATION} WHERE n.status IN ('pending', 'retry_scheduled') AND n.channel IN (${channelList.map(() => "?").join(", ")}) ORDER BY n.created_at ASC, n.notification_id ASC`,
        ).all(...channelList) as SqlRow[])
      : (prepareLossless(
          db,
          `${SELECT_NOTIFICATION} WHERE n.status IN ('pending', 'retry_scheduled') ORDER BY n.created_at ASC, n.notification_id ASC`,
        ).all() as SqlRow[]);

    for (const row of rows) {
      const parsed = parseNotificationRowChecked(row, sanitizeOptions);
      if (!parsed.ok) {
        skippedCorrupted.push(parsed.corrupted);
        continue;
      }
      const record = parsed.record;
      if (input.skipNotificationIds?.has(record.notificationId)) continue;
      if (allowedChannels !== null && !allowedChannels.has(record.channel)) {
        continue;
      }
      if (!isUnsentDecisionNotificationStatus(record.status) ||
          record.leaseOwner !== null || record.leaseExpiresAt !== null) {
        continue;
      }
      if (record.attemptCount >= record.maxAttempts) {
        skippedIneligible.push({
          notificationId: record.notificationId,
          taskId: record.payload.taskId,
          decisionId: record.decisionId,
          status: record.status,
          reason: `Notification attempt_count (${String(record.attemptCount)}) reached max_attempts (${String(record.maxAttempts)}).`,
        });
        continue;
      }
      if (!validUnsentSchedule(record, row["attempt_binding"])) {
        skippedCorrupted.push({
          notificationId: record.notificationId,
          taskId: record.payload.taskId,
          decisionId: record.decisionId,
          status: record.status,
          failureCode: "notification_schema_invalid",
          reason: "Invalid or unverifiable notification schedule.",
        });
        continue;
      }
      if (record.nextAttemptAt !== null && Date.parse(record.nextAttemptAt) > trustedNowMs) continue;

      try {
        verifyNotificationDispatchEligibility(db, store, record, trustedNowMs, {
          requireFeishuBinding: input.requireFeishuBinding === true,
          feishuDispatchPolicy: validatedPolicy,
        });
      } catch (err: unknown) {
        const invalidationReason = classifyNotificationInvalidationReason(store, record, trustedNowMs);
        if (invalidationReason !== null) {
          if (invalidateStaleCandidate(db, record, invalidationReason, nowIso)) {
            invalidatedNotificationIds.push(record.notificationId);
          } else {
            skippedIneligible.push({
              notificationId: record.notificationId,
              taskId: record.payload.taskId,
              decisionId: record.decisionId,
              status: record.status,
              reason: "notification_invalidation_write_failed",
            });
          }
        } else if (err instanceof FeishuBindingDispatchError) {
          const safeCode = sanitizeNotificationErrorCode(err.code, "feishu_binding_mismatch", sanitizeOptions);
          const safeSummary =
            sanitizeNotificationErrorSummary(err.message, sanitizeOptions) ??
            "飞书绑定状态或版本不一致，已停止发送旧通知。";
          const rejected = rejectBindingMismatchedCandidate(db, record, safeCode, safeSummary, nowIso);
          skippedIneligible.push({
            notificationId: record.notificationId,
            taskId: record.payload.taskId,
            decisionId: record.decisionId,
            status: rejected ? "failed" : record.status,
            reason: safeCode,
          });
        } else {
          skippedIneligible.push({
            notificationId: record.notificationId,
            taskId: record.payload.taskId,
            decisionId: record.decisionId,
            status: record.status,
            reason: sanitizeNotificationText(
              err instanceof Error ? err.message : String(err),
              sanitizeOptions,
            ),
          });
        }
        continue;
      }

      let leaseOwner = `${workerId}:${randomUUID().replace(/-/g, "").slice(0, 12)}`;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (isSafeNotificationMetadataToken(leaseOwner, SAFE_LEASE_OWNER_PATTERN, sanitizeOptions)) {
          break;
        }
        leaseOwner = `${workerId}:${randomUUID().replace(/-/g, "").slice(0, 12)}`;
      }
      if (!isSafeNotificationMetadataToken(leaseOwner, SAFE_LEASE_OWNER_PATTERN, sanitizeOptions)) {
        throw new Error("Failed to generate a safe notification leaseOwner.");
      }
      const leaseExpiresAt = new Date(trustedNowMs + leaseDurationMs).toISOString();
      const claimResult = db
        .prepare(
          `UPDATE decision_notifications
           SET status = 'sending',
               attempt_count = attempt_count + 1,
               attempt_binding = ?,
               lease_owner = ?,
               lease_expires_at = ?,
               last_attempt_at = ?,
               next_attempt_at = NULL,
               updated_at = ?
           WHERE notification_id = ?
             AND status = ?
             AND channel = ?
             AND attempt_count = ?
             AND attempt_count < max_attempts
             AND lease_owner IS NULL
             AND next_attempt_at IS ?`,
        )
        .run(
          notificationAttemptBinding({
            ...record, attemptCount: record.attemptCount + 1, lastAttemptAt: nowIso, leaseOwner, leaseExpiresAt,
          }),
          leaseOwner,
          leaseExpiresAt,
          nowIso,
          nowIso,
          record.notificationId,
          record.status,
          record.channel,
          record.attemptCount,
          record.nextAttemptAt,
        );
      if (Number(claimResult.changes) !== 1) {
        continue;
      }
      const rawClaimed = selectRawById(db, record.notificationId);
      if (rawClaimed === null) {
        throw new Error(`Failed to reload claimed decision notification ${record.notificationId}.`);
      }
      const parsedClaimed = parseNotificationRowChecked(rawClaimed, sanitizeOptions);
      if (!parsedClaimed.ok) {
        throw new Error(
          `Claimed decision notification ${record.notificationId} failed integrity verification (${parsedClaimed.corrupted.failureCode}): ${parsedClaimed.corrupted.reason}`,
        );
      }
      return {
        claimed: parsedClaimed.record,
        previousSchedule: {
          status: record.status,
          retryBinding: row["attempt_binding"] instanceof Uint8Array ? row["attempt_binding"] : null,
          attemptCount: record.attemptCount,
          nextAttemptAt: record.nextAttemptAt,
          lastAttemptAt: record.lastAttemptAt,
        },
        leaseOwner,
        leaseExpiresAt,
        skippedCorrupted,
        skippedIneligible,
        invalidatedNotificationIds,
      };
    }

    return {
      claimed: null,
      leaseOwner: null,
      leaseExpiresAt: null,
      skippedCorrupted,
      skippedIneligible,
      invalidatedNotificationIds,
    };
  });
}

/**
 * Pre-send authoritative verification executed right before invoking an external adapter.
 * Runs inside a short BEGIN IMMEDIATE transaction (released BEFORE any adapter call) and re-checks:
 * 1. Row integrity (digest, schema, identity, metadata safety)
 * 2. Active lease ownership and unexpired lease_expires_at (expired/lost leases never mutate DB)
 * 3. Channel allowlist (if specified)
 * 4. Task status, decision status, requirement version, original deadline, audit binding, and payload content
 * If the decision became resolved/cancelled/expired/superseded while holding a valid lease,
 * atomically transitions sending -> invalidated without calling the adapter.
 */
export function verifyClaimedDecisionNotificationBeforeSend(
  store: SqliteStateStore,
  input: VerifyClaimedNotificationBeforeSendInput,
): PreSendVerificationResult {
  return checkNotificationBeforeDispatch(store, input);
}

// The worker can undo a claim only before dispatch. All normal authority,
// lifecycle, route and lease checks still run under the same write lock.
export function checkNotificationBeforeDispatch(
  store: SqliteStateStore,
  input: VerifyClaimedNotificationBeforeSendInput,
  restore?: ClaimDecisionNotificationResult["previousSchedule"],
): PreSendVerificationResult {
  if (store.isInTransaction()) {
    throw new Error("Cannot run pre-send notification verification while holding an active SQLite transaction.");
  }
  const sanitizeOptions = makeStoreSanitizeOptions(store);
  let allowedChannels: ReadonlySet<DecisionNotificationChannel> | null = null;
  if (input.allowedChannels !== undefined) {
    for (const ch of input.allowedChannels) {
      if (!isDecisionNotificationChannel(ch)) {
        throw new Error("Invalid allowedChannels entry in pre-send verification.");
      }
    }
    allowedChannels = new Set(input.allowedChannels);
  }
  const validatedPolicy = validateFeishuDispatchPolicy(input.feishuDispatchPolicy);
  return store.runInTransactionWithConnection((db) => {
    const trustedNowMs = readTrustedNowMs(input.now);
    const nowIso = new Date(trustedNowMs).toISOString();
    const rawCurrent = selectRawById(db, input.notificationId);
    if (rawCurrent === null) {
      return {
        eligible: false,
        outcome: "corrupted",
        corrupted: null,
        reason: "Decision notification not found.",
      };
    }
    const parsedCurrent = parseNotificationRowChecked(rawCurrent, sanitizeOptions);
    if (!parsedCurrent.ok) {
      return {
        eligible: false,
        outcome: "corrupted",
        corrupted: parsedCurrent.corrupted,
        reason: `Corrupted notification (${parsedCurrent.corrupted.failureCode}): ${parsedCurrent.corrupted.reason}`,
      };
    }
    const current = parsedCurrent.record;
    if (
      current.status !== "sending" ||
      current.leaseOwner !== input.leaseOwner ||
      current.leaseExpiresAt !== input.expectedLeaseExpiresAt ||
      current.leaseOwner === null ||
      !isSafeNotificationMetadataToken(current.leaseOwner, SAFE_LEASE_OWNER_PATTERN, sanitizeOptions)
    ) {
      return {
        eligible: false,
        outcome: "lease_lost",
        reason: `Notification ${current.notificationId} is no longer held by the expected active lease.`,
      };
    }
    const leaseExpiresMs = current.leaseExpiresAt !== null ? Date.parse(current.leaseExpiresAt) : Number.NaN;
    if (!Number.isFinite(leaseExpiresMs) || trustedNowMs >= leaseExpiresMs) {
      return {
        eligible: false,
        outcome: "lease_expired",
        reason: `Lease expired before send for ${current.notificationId} (leaseExpiresAt=${String(current.leaseExpiresAt)}, now=${nowIso}).`,
      };
    }
    if (current.channel !== input.expectedChannel || (allowedChannels !== null && !allowedChannels.has(current.channel))) {
      const summary = sanitizeNotificationErrorSummary(
        "通知渠道超出当前适配器支持范围，已转入待核查。",
        sanitizeOptions,
      );
      const channelUpdate = db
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
             AND lease_owner = ?
             AND lease_expires_at IS ?`,
        )
        .run(
          "unsupported_channel",
          summary,
          nowIso,
          current.notificationId,
          input.leaseOwner,
          current.leaseExpiresAt,
        );
      if (Number(channelUpdate.changes) !== 1) {
        return {
          eligible: false,
          outcome: "lease_lost",
          reason: `Lease lost while rejecting unsupported channel for ${current.notificationId}.`,
        };
      }
      const rawUpdated = selectRawById(db, current.notificationId);
      const parsedUpdated = rawUpdated !== null ? parseNotificationRowChecked(rawUpdated, sanitizeOptions) : null;
      if (parsedUpdated === null || !parsedUpdated.ok) {
        throw new Error(`Failed to reload needs_inspection decision notification ${current.notificationId}.`);
      }
      return {
        eligible: false,
        outcome: "rejected_needs_inspection",
        notification: parsedUpdated.record,
        reason: `Notification channel ${current.channel} is outside worker allowedChannels.`,
      };
    }

    try {
      verifyNotificationDispatchEligibility(db, store, current, trustedNowMs, {
        requireFeishuBinding: input.requireFeishuBinding === true,
        feishuDispatchPolicy: validatedPolicy,
      });
      if (!matchesNotificationAttempt(current, rawCurrent["attempt_binding"], input.expectedAttemptBinding)) {
        throw new Error("Notification no longer matches the claimed attempt.");
      }
    } catch (err: unknown) {
      const reason = sanitizeNotificationText(
        err instanceof Error ? err.message : String(err),
        sanitizeOptions,
      );
      const invalidationReason = classifyNotificationInvalidationReason(store, current, trustedNowMs);
      if (invalidationReason !== null) {
        const inv = db
          .prepare(
            `UPDATE decision_notifications
             SET status = 'invalidated',
                 invalidated_at = ?,
                 invalidation_reason = ?,
                 next_attempt_at = NULL,
                 lease_owner = NULL,
                 lease_expires_at = NULL,
                 updated_at = ?
             WHERE notification_id = ?
               AND status = 'sending'
               AND lease_owner = ?
               AND lease_expires_at IS ?`,
          )
          .run(
            nowIso,
            invalidationReason,
            nowIso,
            current.notificationId,
            input.leaseOwner,
            current.leaseExpiresAt,
          );
        if (Number(inv.changes) !== 1) {
          return {
            eligible: false,
            outcome: "lease_lost",
            reason: `Lease lost while invalidating ${current.notificationId}.`,
          };
        }
        const rawUpdated = selectRawById(db, current.notificationId);
        const parsedUpdated = rawUpdated !== null ? parseNotificationRowChecked(rawUpdated, sanitizeOptions) : null;
        if (parsedUpdated === null || !parsedUpdated.ok) {
          throw new Error(`Failed to reload invalidated decision notification ${current.notificationId}.`);
        }
        return {
          eligible: false,
          outcome: "invalidated",
          invalidationReason,
          notification: parsedUpdated.record,
          reason,
        };
      }

      if (err instanceof FeishuBindingDispatchError) {
        const safeCode = sanitizeNotificationErrorCode(err.code, "feishu_binding_mismatch", sanitizeOptions);
        const summary =
          sanitizeNotificationErrorSummary(err.message, sanitizeOptions) ??
          "飞书绑定版本或状态已变化，已拒绝发送旧通知。";
        const bindingUpdate = db
          .prepare(
            `UPDATE decision_notifications
             SET status = 'failed',
                 next_attempt_at = NULL,
                 lease_owner = NULL,
                 lease_expires_at = NULL,
                 last_error_code = ?,
                 last_error_summary = ?,
                 updated_at = ?
             WHERE notification_id = ?
               AND status = 'sending'
               AND lease_owner = ?
               AND lease_expires_at IS ?`,
          )
          .run(
            safeCode,
            summary,
            nowIso,
            current.notificationId,
            input.leaseOwner,
            current.leaseExpiresAt,
          );
        if (Number(bindingUpdate.changes) !== 1) {
          return {
            eligible: false,
            outcome: "lease_lost",
            reason: `Lease lost while rejecting binding mismatch for ${current.notificationId}.`,
          };
        }
        const rawUpdated = selectRawById(db, current.notificationId);
        const parsedUpdated = rawUpdated !== null ? parseNotificationRowChecked(rawUpdated, sanitizeOptions) : null;
        if (parsedUpdated === null || !parsedUpdated.ok) {
          throw new Error(`Failed to reload failed decision notification ${current.notificationId}.`);
        }
        return {
          eligible: false,
          outcome: "rejected_binding_mismatch",
          notification: parsedUpdated.record,
          reason: summary,
        };
      }

      const summary = sanitizeNotificationErrorSummary(
        "发送前权威核验未通过，请返回本地工作台核查。",
        sanitizeOptions,
      );
      const inspectUpdate = db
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
             AND lease_owner = ?
             AND lease_expires_at IS ?`,
        )
        .run(
          "pre_send_verification_failed",
          summary,
          nowIso,
          current.notificationId,
          input.leaseOwner,
          current.leaseExpiresAt,
        );
      if (Number(inspectUpdate.changes) !== 1) {
        return {
          eligible: false,
          outcome: "lease_lost",
          reason: `Lease lost while marking ${current.notificationId} needs_inspection.`,
        };
      }
      const rawUpdated = selectRawById(db, current.notificationId);
      const parsedUpdated = rawUpdated !== null ? parseNotificationRowChecked(rawUpdated, sanitizeOptions) : null;
      if (parsedUpdated === null || !parsedUpdated.ok) {
        throw new Error(`Failed to reload needs_inspection decision notification ${current.notificationId}.`);
      }
      return {
        eligible: false,
        outcome: "rejected_needs_inspection",
        notification: parsedUpdated.record,
        reason,
      };
    }

    if (restore) {
      if (!isUnsentDecisionNotificationStatus(restore.status) || !Number.isSafeInteger(restore.attemptCount) ||
          restore.attemptCount < 0 || restore.attemptCount + 1 !== current.attemptCount) {
        return { eligible: false, outcome: "lease_lost", reason: "Invalid prior notification schedule." };
      }
      const { retryBinding, ...schedule } = restore;
      const previous = { ...current, ...schedule, leaseOwner: null, leaseExpiresAt: null, updatedAt: nowIso };
      if (!validUnsentSchedule(previous, retryBinding)) {
        return { eligible: false, outcome: "lease_lost", reason: "Prior notification schedule changed." };
      }
      const restored = db.prepare(
        `UPDATE decision_notifications
         SET status = ?, attempt_count = attempt_count - 1, attempt_binding = ?, next_attempt_at = ?, last_attempt_at = ?,
             lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
         WHERE notification_id = ? AND status = 'sending' AND lease_owner = ?
           AND lease_expires_at = ? AND channel = ? AND attempt_count = ?`,
      ).run(
        restore.status, retryBinding, restore.nextAttemptAt, restore.lastAttemptAt, nowIso,
        current.notificationId, input.leaseOwner, input.expectedLeaseExpiresAt,
        input.expectedChannel, restore.attemptCount + 1,
      );
      if (Number(restored.changes) !== 1) {
        return { eligible: false, outcome: "lease_lost", reason: "Claim changed before release." };
      }
      return {
        eligible: false,
        outcome: "released_before_send",
        notification: previous,
        reason: "Worker stopped before dispatch.",
      };
    }
    return { eligible: true, outcome: "ready", notification: current, verifiedAt: nowIso };
  });
}

/**
 * Atomically persists an adapter delivery outcome inside a short BEGIN IMMEDIATE transaction.
 * Strictly enforces active lease ownership (status === 'sending', matching lease_owner, and
 * unexpired lease_expires_at evaluated after acquiring the SQLite write lock) so stale leases
 * and late writebacks never overwrite newer state. Only mutates decision_notifications.
 */
export function commitDecisionNotificationDeliveryOutcome(
  store: SqliteStateStore,
  input: CommitDeliveryOutcomeInput,
): CommitDeliveryOutcomeResult {
  if (store.isInTransaction()) {
    throw new Error("Cannot commit notification delivery outcome while holding an active SQLite transaction.");
  }
  const sanitizeOptions = makeStoreSanitizeOptions(store);
  const rawRetryDelayMs = input.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const retryDelayMs =
    Number.isFinite(rawRetryDelayMs) && rawRetryDelayMs >= 0
      ? Math.floor(rawRetryDelayMs)
      : DEFAULT_RETRY_DELAY_MS;
  const validatedPolicy = validateFeishuDispatchPolicy(input.feishuDispatchPolicy);

  return store.runInTransactionWithConnection((db) => {
    const trustedNowMs = readTrustedNowMs(input.now);
    const nowIso = new Date(trustedNowMs).toISOString();
    const rawCurrent = selectRawById(db, input.notificationId);
    if (rawCurrent === null) {
      return {
        committed: false,
        rejectedReason: "row_missing_or_corrupted",
        notification: null,
        finalStatus: null,
      };
    }
    const parsedCurrent = parseNotificationRowChecked(rawCurrent, sanitizeOptions);
    if (!parsedCurrent.ok) {
      return {
        committed: false,
        rejectedReason: "row_missing_or_corrupted",
        notification: null,
        finalStatus: null,
      };
    }
    const current = parsedCurrent.record;
    if (current.status !== "sending") {
      return {
        committed: false,
        rejectedReason: "status_changed",
        notification: current,
        finalStatus: current.status,
      };
    }
    if (current.leaseOwner !== input.leaseOwner || current.leaseExpiresAt !== input.expectedLeaseExpiresAt) {
      return {
        committed: false,
        rejectedReason: "lease_mismatch",
        notification: current,
        finalStatus: current.status,
      };
    }
    const leaseExpiresMs = current.leaseExpiresAt !== null ? Date.parse(current.leaseExpiresAt) : Number.NaN;
    if (!Number.isFinite(leaseExpiresMs) || trustedNowMs >= leaseExpiresMs) {
      return {
        committed: false,
        rejectedReason: "lease_expired",
        notification: current,
        finalStatus: current.status,
      };
    }

    let targetStatus: DecisionNotificationRecord["status"];
    let nextAttemptAt: string | null = null;
    let sentAt: string | null = current.sentAt;
    let externalMessageId: string | null = current.externalMessageId;
    let deliveryReceiptJson: string | null = null;
    let lastErrorCode: string | null = current.lastErrorCode;
    let lastErrorSummary: string | null = current.lastErrorSummary;
    let invalidatedAt: string | null = current.invalidatedAt;
    let invalidationReason: DecisionNotificationInvalidationReason | null = current.invalidationReason;

    const { outcome } = input;
    if (current.channel !== input.expectedChannel) {
      // The response belongs to the route used for this attempt, never the new one.
      targetStatus = "needs_inspection";
      lastErrorCode = "delivery_channel_changed";
      lastErrorSummary = sanitizeNotificationErrorSummary(
        "发送期间通知渠道发生变化，请人工核查。", sanitizeOptions,
      );
    } else if (!matchesNotificationAttempt(current, rawCurrent["attempt_binding"], input.expectedAttemptBinding)) {
      // A valid lease alone cannot prove which request produced this result.
      // Leave the evidence intact, including legacy rows with no binding.
      return {
        committed: false,
        rejectedReason: "attempt_binding_mismatch",
        notification: null,
        finalStatus: current.status,
      };
    } else if (outcome.kind === "sent") {
      const mockClaimsReal = outcome.deliverySource === "mock" && outcome.realDeliveryVerified;
      // Even for authorized real adapters, an HTTP API response only proves api_accepted,
      // never human arrival; realDeliveryVerified requires separate explicit confirmation.
      const realClaimsUnbackedVerified = outcome.deliverySource === "real" && outcome.realDeliveryVerified;
      const validMsgId = isValidNotificationExternalMessageId(
        outcome.externalMessageId,
        outcome.deliverySource,
        sanitizeOptions,
      );
      const auth = validatedPolicy?.realDeliveryAuthorization;
      const pinned = current.targetBinding;
      const mismatchedReceipt = outcome.deliverySource === "real"
        ? current.channel !== "feishu" || pinned?.enqueuedTransportMode !== "authorized_real" ||
          !auth || !matchesFeishuRealDeliveryAuthorization(pinned, auth).ok ||
          Date.parse(pinned.enqueuedAt) < Date.parse(auth.authorizedAt) ||
          Date.parse(current.createdAt) < Date.parse(auth.authorizedAt) ||
          outcome.receiptTransportMode !== "authorized_real" || outcome.deliveryReceiptKind !== "api_accepted"
        : outcome.receiptTransportMode === "authorized_real" || outcome.deliveryReceiptKind === "api_accepted";
      if (mockClaimsReal || realClaimsUnbackedVerified || !validMsgId) {
        targetStatus = "needs_inspection";
        lastErrorCode = mockClaimsReal
          ? "mock_real_delivery_claim_rejected"
          : realClaimsUnbackedVerified
            ? "unverified_real_delivery_claim_rejected"
            : "invalid_external_message_id";
        lastErrorSummary = sanitizeNotificationErrorSummary(
          mockClaimsReal
            ? "模拟通知适配器不得宣称真实送达，已转入待核查。"
            : realClaimsUnbackedVerified
              ? "接口受理不得直接标记真实送达，已转入待核查。"
              : "通知适配器返回的外部消息标识异常，已转入待核查。",
          sanitizeOptions,
        );
      } else if (mismatchedReceipt) {
        targetStatus = "needs_inspection";
        lastErrorCode = "delivery_receipt_mismatch";
        lastErrorSummary = "通知回执与入队模式、适配器来源或授权范围不符，已转入待核查。";
      } else {
        targetStatus = "sent";
        sentAt = nowIso;
        externalMessageId = outcome.externalMessageId;
        lastErrorCode = null;
        lastErrorSummary = null;
        const receiptKind: DecisionNotificationDeliveryReceiptKind =
          outcome.deliverySource === "real" && current.channel === "feishu"
            ? "api_accepted"
            : "simulated_mock";
        const transportMode: DecisionNotificationReceiptTransportMode =
          outcome.deliverySource === "real"
            ? "authorized_real"
            : outcome.receiptTransportMode === "local_simulator"
              ? "local_simulator"
              : "local_mock";
        const receipt = buildDeliveryReceiptRecord({
          notificationId: current.notificationId,
          decisionId: current.decisionId,
          kind: receiptKind,
          transportMode,
          deliverySource: outcome.deliverySource,
          simulated: outcome.deliverySource === "mock",
          externalMessageId: outcome.externalMessageId,
          bindingId: current.targetBinding?.bindingId ?? null,
          bindingVersion: current.targetBinding?.bindingVersion ?? null,
          acceptedAt: nowIso,
          verifiedAt: null,
          verifiedBy: null,
        });
        deliveryReceiptJson = JSON.stringify(receipt);
      }
    } else if (outcome.kind === "failed") {
      const safeCode = sanitizeNotificationErrorCode(outcome.errorCode, "delivery_failed", sanitizeOptions);
      const safeSummary =
        sanitizeNotificationErrorSummary(outcome.errorSummary, sanitizeOptions) ??
        "通知发送明确失败，请返回本地工作台查看。";
      lastErrorCode = safeCode;
      lastErrorSummary = safeSummary;

      if (outcome.retryable === true && current.attemptCount < current.maxAttempts) {
        let eligibleForRetry = false;
        let bindingError: FeishuBindingDispatchError | null = null;
        try {
          verifyNotificationDispatchEligibility(db, store, current, trustedNowMs, {
            requireFeishuBinding: current.targetBinding !== null,
            feishuDispatchPolicy: validatedPolicy,
          });
          eligibleForRetry = true;
        } catch (err: unknown) {
          eligibleForRetry = false;
          if (err instanceof FeishuBindingDispatchError) {
            bindingError = err;
          }
        }
        if (eligibleForRetry) {
          const nextAttemptMs = trustedNowMs + retryDelayMs;
          const expiresAtMs = Date.parse(current.payload.expiresAt);
          if (Number.isFinite(expiresAtMs) && nextAttemptMs < expiresAtMs) {
            targetStatus = "retry_scheduled";
            nextAttemptAt = new Date(nextAttemptMs).toISOString();
          } else {
            targetStatus = "failed";
          }
        } else {
          const lifecycleReason = classifyNotificationInvalidationReason(store, current, trustedNowMs);
          if (lifecycleReason !== null) {
            targetStatus = "invalidated";
            invalidatedAt = nowIso;
            invalidationReason = lifecycleReason;
          } else if (bindingError !== null) {
            targetStatus = "failed";
            lastErrorCode = sanitizeNotificationErrorCode(bindingError.code, "feishu_binding_mismatch", sanitizeOptions);
            lastErrorSummary =
              sanitizeNotificationErrorSummary(bindingError.message, sanitizeOptions) ??
              "飞书绑定版本或状态已变化，已停止重试旧通知。";
          } else {
            targetStatus = "failed";
          }
        }
      } else {
        targetStatus = "failed";
      }
    } else {
      const fallbackCode =
        outcome.reasonKind === "timeout"
          ? "adapter_timeout"
          : outcome.reasonKind === "exception"
            ? "adapter_exception"
            : outcome.reasonKind === "invalid_adapter_result"
              ? "invalid_adapter_result"
              : "delivery_outcome_ambiguous";
      targetStatus = "needs_inspection";
      lastErrorCode = sanitizeNotificationErrorCode(outcome.errorCode, fallbackCode, sanitizeOptions);
      lastErrorSummary =
        sanitizeNotificationErrorSummary(outcome.errorSummary, sanitizeOptions) ??
        "通知发送结果不明，已标记待核查，禁止盲目重发。";
    }

    const update = db
      .prepare(
        `UPDATE decision_notifications
         SET status = ?,
             attempt_binding = COALESCE(?, attempt_binding),
             next_attempt_at = ?,
             lease_owner = NULL,
             lease_expires_at = NULL,
             sent_at = ?,
             external_message_id = ?,
             delivery_receipt_json = ?,
             last_error_code = ?,
             last_error_summary = ?,
             invalidated_at = ?,
             invalidation_reason = ?,
             updated_at = ?
         WHERE notification_id = ?
           AND status = 'sending'
           AND lease_owner = ?
           AND lease_expires_at = ?
           AND channel = ?`,
      )
      .run(
        targetStatus,
        targetStatus === "retry_scheduled" ? retryPlanBinding({ ...current, nextAttemptAt, lastErrorCode }) : null,
        nextAttemptAt,
        sentAt,
        externalMessageId,
        deliveryReceiptJson,
        lastErrorCode,
        lastErrorSummary,
        invalidatedAt,
        invalidationReason,
        nowIso,
        current.notificationId,
        input.leaseOwner,
        input.expectedLeaseExpiresAt,
        current.channel,
      );
    if (Number(update.changes) !== 1) {
      return {
        committed: false,
        rejectedReason: "lease_mismatch",
        notification: null,
        finalStatus: null,
      };
    }
    const rawUpdated = selectRawById(db, current.notificationId);
    if (rawUpdated === null) {
      throw new Error(`Failed to reload committed decision notification ${current.notificationId}.`);
    }
    const parsedUpdated = parseNotificationRowChecked(rawUpdated, sanitizeOptions);
    if (!parsedUpdated.ok) {
      throw new Error(
        `Committed decision notification ${current.notificationId} failed integrity verification (${parsedUpdated.corrupted.failureCode}): ${parsedUpdated.corrupted.reason}`,
      );
    }
    return {
      committed: true,
      rejectedReason: null,
      notification: parsedUpdated.record,
      finalStatus: parsedUpdated.record.status,
    };
  });
}

/**
 * Computes the earliest timestamp (epoch ms) when the background notification worker should
 * wake next to check a due retry schedule (`next_attempt_at`), a due pending item, or an
 * active sending lease expiration (`lease_expires_at`).
 * Uses lossless integer reads and strict row validation so corrupted, ineligible, or isolated
 * rows never trigger busy-spinning and healthy scheduled rows are never missed.
 */
export function computeNextNotificationScheduleWakeMs(
  store: SqliteStateStore,
  input: NextNotificationScheduleWakeInput,
): NextNotificationScheduleWakeResult {
  for (const ch of input.channels) {
    if (!isDecisionNotificationChannel(ch)) {
      throw new Error("Invalid channel in next notification schedule query.");
    }
  }
  const channelList = [...new Set(input.channels)];
  if (channelList.length === 0) {
    return {
      nowMs: readTrustedNowMs(input.now),
      nextWakeAtMs: null,
    };
  }
  const sanitizeOptions = makeStoreSanitizeOptions(store);
  const includeSendingLeases = input.includeSendingLeases === true;
  const skipIds = input.skipNotificationIds;

  return store.withReadConnection((db) => {
    const nowMs = readTrustedNowMs(input.now);
    if (store.notificationSchemaInvalid || !hasDecisionNotificationsTable(db)) {
      return { nowMs, nextWakeAtMs: null };
    }
    const statusSql = includeSendingLeases
      ? "'pending', 'retry_scheduled', 'sending'"
      : "'pending', 'retry_scheduled'";
    const rows = prepareLossless(
      db,
      `${SELECT_NOTIFICATION} WHERE n.status IN (${statusSql}) AND n.channel IN (${channelList.map(() => "?").join(", ")}) ORDER BY n.created_at ASC, n.notification_id ASC`,
    ).all(...channelList) as SqlRow[];

    let earliestMs: number | null = null;
    const consider = (tsMs: number): void => {
      if (earliestMs === null || tsMs < earliestMs) {
        earliestMs = tsMs;
      }
    };

    for (const row of rows) {
      const parsed = parseNotificationRowChecked(row, sanitizeOptions);
      if (!parsed.ok) {
        continue;
      }
      const record = parsed.record;
      if (isUnsentDecisionNotificationStatus(record.status)) {
        if (!validUnsentSchedule(record, row["attempt_binding"])) {
          continue;
        }
        if (record.nextAttemptAt === null) {
          if (skipIds === undefined || !skipIds.has(record.notificationId)) {
            consider(nowMs);
          }
          continue;
        }
        const nextMs = Date.parse(record.nextAttemptAt);
        if (!Number.isFinite(nextMs)) {
          continue;
        }
        if (nextMs > nowMs) {
          consider(nextMs);
        } else if (skipIds === undefined || !skipIds.has(record.notificationId)) {
          consider(nowMs);
        }
        continue;
      }
      if (includeSendingLeases && record.status === "sending") {
        if (skipIds !== undefined && skipIds.has(record.notificationId)) {
          continue;
        }
        if (
          record.leaseOwner === null ||
          record.leaseExpiresAt === null ||
          !isCanonicalLeaseExpiry(record.leaseExpiresAt)
        ) {
          continue;
        }
        const leaseExpMs = Date.parse(record.leaseExpiresAt);
        if (!Number.isFinite(leaseExpMs)) {
          continue;
        }
        consider(leaseExpMs > nowMs ? leaseExpMs : nowMs);
      }
    }

    return {
      nowMs,
      nextWakeAtMs: earliestMs,
    };
  });
}

/**
 * Records explicit human arrival confirmation on a sent Feishu notification that already holds
 * a verified `api_accepted` receipt from an `authorized_real` transport.
 * - Strictly refuses mock/local_simulator deliveries, non-Feishu channels, non-sent rows,
 *   mismatched task/decision/receiptDigest, or notifications without a valid persisted `api_accepted` receipt.
 * - Appends a sanitized `notification_delivery_confirmed` audit event inside the same transaction.
 * - NEVER approves, resolves, or alters local decisions or task state (no remote approval).
 */
export function confirmFeishuNotificationRealDelivery(
  store: SqliteStateStore,
  input: ConfirmFeishuDeliveryInput,
): ConfirmFeishuDeliveryResult {
  if (store.isInTransaction()) {
    throw new FeishuConfigError(500, "transaction_active", "不能在已有事务中确认飞书送达。");
  }
  const sanitizeOptions = makeStoreSanitizeOptions(store);
  if (typeof input.notificationId !== "string" || input.notificationId.trim().length === 0) {
    throw new FeishuConfigError(400, "validation_error", "notificationId 必须为非空字符串。");
  }
  if (typeof input.verifiedBy !== "string") {
    throw new FeishuConfigError(400, "validation_error", "verifiedBy 必须为非空字符串。");
  }
  const verifiedBy = input.verifiedBy.trim();
  if (!isSafeNotificationMetadataToken(verifiedBy, SAFE_VERIFIED_BY_PATTERN, sanitizeOptions)) {
    throw new FeishuConfigError(400, "validation_error", "确认人标识（verifiedBy）格式无效或包含不安全内容。");
  }
  if (
    typeof input.expectedReceiptDigest !== "string" ||
    !/^[a-f0-9]{64}$/.test(input.expectedReceiptDigest.trim())
  ) {
    throw new FeishuConfigError(400, "validation_error", "expectedReceiptDigest 必须为有效的 64 位受理回执摘要。");
  }
  const expectedReceiptDigest = input.expectedReceiptDigest.trim();
  let safeNote: string | null = null;
  if (input.note !== undefined && input.note !== null) {
    if (typeof input.note !== "string") {
      throw new FeishuConfigError(400, "validation_error", "备注（note）必须为字符串或空。");
    }
    const trimmedNote = input.note.trim();
    if (trimmedNote.length > 0) {
      safeNote = sanitizeNotificationText(trimmedNote, { ...sanitizeOptions, maxLength: 200 });
    }
  }

  return store.runInTransactionWithConnection((db) => {
    const trustedNowMs = readTrustedNowMs(input.now);
    const nowIso = new Date(trustedNowMs).toISOString();
    const rawCurrent = selectRawById(db, input.notificationId);
    if (rawCurrent === null) {
      throw new FeishuConfigError(404, "notification_not_found", "未找到关联的飞书通知记录。");
    }
    const parsedCurrent = parseNotificationRowChecked(rawCurrent, sanitizeOptions);
    if (!parsedCurrent.ok) {
      throw new FeishuConfigError(
        409,
        "notification_corrupted",
        `通知记录完整性校验失败（${parsedCurrent.corrupted.failureCode}），拒绝确认真实送达。`,
      );
    }
    const current = parsedCurrent.record;
    if (input.taskId !== undefined && current.taskId !== input.taskId) {
      throw new FeishuConfigError(404, "notification_not_found", "通知记录不属于当前任务。");
    }
    if (input.decisionId !== undefined && current.decisionId !== input.decisionId) {
      throw new FeishuConfigError(404, "notification_not_found", "通知记录不属于当前裁决。");
    }
    if (current.channel !== "feishu" || current.status !== "sent" || current.externalMessageId === null) {
      throw new FeishuConfigError(409, "api_accepted_receipt_required", "仅允许对已受理的飞书发送记录执行本人送达确认。");
    }
    const existing = current.deliveryReceipt;
    if (existing === null) {
      throw new FeishuConfigError(
        409,
        "api_accepted_receipt_required",
        "缺少可信持久化受理回执，禁止确认真实送达。",
      );
    }
    if (existing.simulated || existing.deliverySource !== "real" || existing.transportMode !== "authorized_real") {
      throw new FeishuConfigError(
        409,
        "cannot_confirm_simulated_delivery",
        "模拟发送或非授权通道记录不可确认为真实送达；必须绑定已授权真实通道的 api_accepted 回执。",
      );
    }
    if (existing.kind === "real_verified") {
      const acceptedDigest = computeDeliveryReceiptDigest({
        notificationId: current.notificationId,
        decisionId: current.decisionId,
        kind: "api_accepted",
        transportMode: "authorized_real",
        deliverySource: "real",
        simulated: false,
        externalMessageId: current.externalMessageId,
        bindingId: existing.bindingId,
        bindingVersion: existing.bindingVersion,
        acceptedAt: existing.acceptedAt,
        verifiedAt: null,
        verifiedBy: null,
      });
      if (
        (expectedReceiptDigest !== existing.receiptDigest && expectedReceiptDigest !== acceptedDigest) ||
        existing.verifiedBy !== verifiedBy
      ) {
        throw new FeishuConfigError(
          409,
          "receipt_digest_mismatch",
          "该通知已由其他确认人或不同回执摘要确认送达，拒绝重复覆盖。",
        );
      }
      const priorEvent = store
        .listEvents(current.taskId)
        .find(
          (ev) =>
            ev.eventType === "notification_delivery_confirmed" &&
            ev.processingResult === "applied" &&
            ev.payload["notificationId"] === current.notificationId,
        );
      return {
        confirmed: true,
        idempotent: true,
        notification: current,
        receipt: existing,
        auditEventSeq: priorEvent?.seq ?? 0,
      };
    }
    if (existing.receiptDigest !== expectedReceiptDigest) {
      throw new FeishuConfigError(
        409,
        "receipt_digest_mismatch",
        "提供的受理回执摘要与持久化 api_accepted 回执不匹配，拒绝确认。",
      );
    }
    if (Date.parse(nowIso) < Date.parse(existing.acceptedAt)) {
      throw new FeishuConfigError(409, "invalid_confirmation_time", "本人送达确认时间不得早于飞书接口受理时间。");
    }
    const verifiedReceipt = buildDeliveryReceiptRecord({
      notificationId: current.notificationId,
      decisionId: current.decisionId,
      kind: "real_verified",
      transportMode: "authorized_real",
      deliverySource: "real",
      simulated: false,
      externalMessageId: current.externalMessageId,
      bindingId: existing.bindingId,
      bindingVersion: existing.bindingVersion,
      acceptedAt: existing.acceptedAt,
      verifiedAt: nowIso,
      verifiedBy,
    });
    const update = db
      .prepare(
        `UPDATE decision_notifications
         SET delivery_receipt_json = ?,
             updated_at = ?
         WHERE notification_id = ?
           AND status = 'sent'
           AND channel = 'feishu'
           AND updated_at = ?`,
      )
      .run(JSON.stringify(verifiedReceipt), nowIso, current.notificationId, current.updatedAt);
    if (Number(update.changes) !== 1) {
      throw new FeishuConfigError(409, "confirmation_conflict", "通知状态并发变更，请刷新后重试送达确认。");
    }
    const auditEvent = store.appendEvent({
      taskId: current.taskId,
      requirementVersion: current.requirementVersion,
      eventType: "notification_delivery_confirmed",
      businessDedupKey: `notif_confirm:${current.notificationId}`,
      processingResult: "applied",
      payload: {
        notificationId: current.notificationId,
        decisionId: current.decisionId,
        channel: "feishu",
        externalMessageId: current.externalMessageId,
        bindingId: existing.bindingId,
        bindingVersion: existing.bindingVersion,
        acceptedReceiptDigest: existing.receiptDigest,
        verifiedReceiptDigest: verifiedReceipt.receiptDigest,
        verifiedBy,
        verifiedAt: nowIso,
        ...(safeNote !== null ? { note: safeNote } : {}),
        remoteApprovalGranted: false,
      },
      createdAt: nowIso,
    });
    const rawUpdated = selectRawById(db, current.notificationId);
    const parsedUpdated = rawUpdated !== null ? parseNotificationRowChecked(rawUpdated, sanitizeOptions) : null;
    if (parsedUpdated === null || !parsedUpdated.ok || parsedUpdated.record.deliveryReceipt === null) {
      throw new Error("Failed to reload confirmed Feishu decision notification.");
    }
    return {
      confirmed: true,
      idempotent: false,
      notification: parsedUpdated.record,
      receipt: parsedUpdated.record.deliveryReceipt,
      auditEventSeq: auditEvent.seq,
    };
  });
}
