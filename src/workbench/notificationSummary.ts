import type * as Review from "../../shared/contracts/review.js";
import type { ReadonlyDto } from "../../shared/contracts/readonly.js";
import {
  inspectDecisionNotificationsWithStateCheck, isCanonicalTimestamp, sanitizeNotificationErrorCode,
  sanitizeNotificationErrorSummary, type DecisionNotificationCorruptionCode,
  type DecisionNotificationInvalidationReason, type DecisionNotificationRecord,
} from "../notifications/index.js";
import { redactText } from "../security/redaction.js";
import { type SqliteStateStore } from "../storage/stateStore.js";
import type { V02CDecisionRecord } from "../orchestration/fourRole/types.js";

export type ReviewDecisionNotificationSummary = ReadonlyDto<Review.ReviewDecisionNotificationSummary>;

function notificationCorruptionSummary(code: DecisionNotificationCorruptionCode): string {
  switch (code) {
    case "notification_payload_digest_mismatch":
      return "通知记录完整性摘要校验失败（疑似损坏或被篡改），已隔离处理，不影响本地人工裁决。";
    case "notification_payload_corrupted":
      return "通知记录内容损坏或未通过脱敏校验，已隔离处理，不影响本地人工裁决。";
    case "notification_payload_version_unsupported":
      return "通知记录格式版本不受支持，已隔离处理，不影响本地人工裁决。";
    case "notification_payload_mismatch":
      return "通知记录与关联裁决身份不一致，已隔离处理，不影响本地人工裁决。";
    case "notification_schema_invalid":
    default:
      return "通知记录结构或字段异常，已隔离处理，不影响本地人工裁决。";
  }
}

function notificationInvalidationSummary(reason: DecisionNotificationInvalidationReason | null): string {
  switch (reason) {
    case "decision_resolved":
      return "关联裁决已在本地处理，未发通知已作废。";
    case "decision_expired":
      return "关联裁决已超过有效期，未发通知已作废。";
    case "decision_cancelled":
      return "关联任务或裁决已取消，未发通知已作废。";
    case "requirement_superseded":
      return "需求版本已升级，旧版本通知已作废。";
    default:
      return "关联裁决状态已变更，通知已作废。";
  }
}

function buildMissingNotificationSummary(): ReviewDecisionNotificationSummary {
  return {
    presence: "missing",
    status: null,
    channel: null,
    deliveryMode: "unverified",
    realDeliveryVerified: false,
    attemptCount: null,
    maxAttempts: null,
    nextAttemptAt: null,
    lastAttemptAt: null,
    sentAt: null,
    invalidatedAt: null,
    invalidationReason: null,
    reasonCode: "notification_missing",
    reasonSummary: "未查询到关联通知记录（历史数据或无通知记录），不影响本地人工裁决。",
    updatedAt: null,
  };
}

function buildCorruptedNotificationSummary(
  failureCode: DecisionNotificationCorruptionCode,
): ReviewDecisionNotificationSummary {
  return {
    presence: "corrupted",
    status: null,
    channel: null,
    deliveryMode: "unverified",
    realDeliveryVerified: false,
    attemptCount: null,
    maxAttempts: null,
    nextAttemptAt: null,
    lastAttemptAt: null,
    sentAt: null,
    invalidatedAt: null,
    invalidationReason: null,
    reasonCode: failureCode,
    reasonSummary: notificationCorruptionSummary(failureCode),
    updatedAt: null,
  };
}

function sanitizeNotificationReasonForDisplay(
  raw: string | null,
  store: SqliteStateStore,
): string | null {
  if (raw === null || raw.trim().length === 0) return null;
  const sanitized = sanitizeNotificationErrorSummary(raw, {
    extraRedactor: (text) => store.sanitizeText(text),
  });
  if (sanitized === null) return null;
  const redacted = redactText(sanitized);
  if (redacted === "[REDACTED]") {
    return "原因包含敏感或不可确认内容，已脱敏（[REDACTED]），不影响本地人工裁决。";
  }
  return redacted;
}

function resolveNotificationDeliveryMode(record: DecisionNotificationRecord): {
  readonly deliveryMode: Review.ReviewDecisionNotificationDeliveryMode;
  readonly realDeliveryVerified: boolean;
  readonly deliveryReceipt: Review.ReviewDecisionNotificationDeliveryReceipt | null;
} {
  if (record.channel === "local_outbox") {
    return { deliveryMode: "simulated_mock", realDeliveryVerified: false, deliveryReceipt: null };
  }
  if (record.externalMessageId !== null && record.externalMessageId.startsWith("mock:")) {
    return { deliveryMode: "simulated_mock", realDeliveryVerified: false, deliveryReceipt: null };
  }
  const receipt = record.deliveryReceipt;
  if (receipt !== null && (receipt.simulated || receipt.kind === "simulated_mock")) {
    return { deliveryMode: "simulated_mock", realDeliveryVerified: false, deliveryReceipt: null };
  }
  if (
    record.channel === "feishu" &&
    record.status === "sent" &&
    receipt !== null &&
    !receipt.simulated &&
    receipt.deliverySource === "real" &&
    receipt.transportMode === "authorized_real"
  ) {
    if (receipt.kind === "api_accepted") {
      return {
        deliveryMode: "api_accepted",
        realDeliveryVerified: false,
        deliveryReceipt: {
          kind: "api_accepted",
          verifiedAt: null,
          verifiedBy: null,
          receiptDigest: receipt.receiptDigest,
        },
      };
    }
    if (receipt.kind === "real_verified" && receipt.verifiedAt !== null && receipt.verifiedBy !== null) {
      return {
        deliveryMode: "real_verified",
        realDeliveryVerified: true,
        deliveryReceipt: {
          kind: "real_verified",
          verifiedAt: receipt.verifiedAt,
          verifiedBy: receipt.verifiedBy,
          receiptDigest: receipt.receiptDigest,
        },
      };
    }
  }
  // Never infer real external delivery from a non-mock external_message_id prefix.
  // Without a trusted persisted delivery receipt, external delivery remains unverified.
  return { deliveryMode: "unverified", realDeliveryVerified: false, deliveryReceipt: null };
}

export function projectDecisionNotificationSummary(
  store: SqliteStateStore,
  taskId: string,
  decision: V02CDecisionRecord,
): ReviewDecisionNotificationSummary {
  if (decision.taskId !== taskId) {
    return buildMissingNotificationSummary();
  }
  try {
    if (store.notificationSchemaInvalid) {
      return {
        ...buildCorruptedNotificationSummary("notification_schema_invalid"),
        reasonSummary: "通知表缺列，已暂停通知。可继续本地裁决，请修复通知表后重启工作台。",
      };
    }
    const inspected = inspectDecisionNotificationsWithStateCheck(store, {
      taskId,
      decisionId: decision.decisionId,
      requirementVersion: decision.requirementVersion,
    });
    if (inspected.corrupted.length > 0) {
      const firstCorrupted = inspected.corrupted[0]!;
      return buildCorruptedNotificationSummary(firstCorrupted.failureCode);
    }
    const matched = inspected.notifications.filter(
      (item) =>
        item.notificationType === "decision_requested" &&
        item.taskId === taskId &&
        item.decisionId === decision.decisionId &&
        item.requirementVersion === decision.requirementVersion,
    );
    if (matched.length === 0) {
      return buildMissingNotificationSummary();
    }
    if (matched.length > 1) {
      return buildCorruptedNotificationSummary("notification_schema_invalid");
    }
    const record = matched[0]!;
    if (
      record.payload.createdAt !== decision.createdAt ||
      record.payload.expiresAt !== decision.expiresAt
    ) {
      return buildCorruptedNotificationSummary("notification_payload_mismatch");
    }
    if (
      !isCanonicalTimestamp(record.createdAt) ||
      !isCanonicalTimestamp(record.updatedAt) ||
      (record.nextAttemptAt !== null && !isCanonicalTimestamp(record.nextAttemptAt)) ||
      (record.lastAttemptAt !== null && !isCanonicalTimestamp(record.lastAttemptAt)) ||
      (record.sentAt !== null && !isCanonicalTimestamp(record.sentAt)) ||
      (record.invalidatedAt !== null && !isCanonicalTimestamp(record.invalidatedAt))
    ) {
      return buildCorruptedNotificationSummary("notification_schema_invalid");
    }
    const { deliveryMode, realDeliveryVerified, deliveryReceipt } = resolveNotificationDeliveryMode(record);
    const sanitizeOptions = { extraRedactor: (text: string) => store.sanitizeText(text) };
    const safeErrorCode =
      record.lastErrorCode !== null
        ? sanitizeNotificationErrorCode(record.lastErrorCode, "notification_error", sanitizeOptions)
        : null;
    const safeErrorSummary = sanitizeNotificationReasonForDisplay(record.lastErrorSummary, store);

    let reasonCode: string | null = null;
    let reasonSummary: string | null = null;
    switch (record.status) {
      case "pending":
        reasonCode = null;
        reasonSummary = "通知已随裁决同事务落库，等待后台异步发送；不影响本地人工裁决。";
        break;
      case "sending":
        reasonCode = null;
        reasonSummary = "后台正在尝试发送通知，结果确认前不会重复派发；不影响本地人工裁决。";
        break;
      case "sent":
        reasonCode = null;
        reasonSummary =
          deliveryMode === "simulated_mock"
            ? "仅由本地模拟适配器完成发送演练，并非真实飞书送达。"
            : deliveryMode === "api_accepted"
              ? "飞书接口已受理，但真实送达尚未核实；请核实本人收到 @ 并返回本机工作台完成裁决。"
              : deliveryMode === "real_verified"
                ? "已核实本人收到飞书 @ 提醒；仍需回到本机工作台完成裁决。"
                : "已记录发送完成，但缺少可信持久化回执，送达未核实；仍需回到本机工作台完成裁决。";
        break;
      case "retry_scheduled":
        reasonCode = safeErrorCode;
        reasonSummary =
          safeErrorSummary ?? "通知发送暂时失败，已按持久化计划安排有限重试；不影响本地人工裁决。";
        break;
      case "failed":
        reasonCode = safeErrorCode;
        reasonSummary =
          safeErrorSummary ?? "通知发送失败或已达最大重试次数，已停止自动重试；不影响本地人工裁决。";
        break;
      case "needs_inspection":
        reasonCode = safeErrorCode;
        reasonSummary =
          safeErrorSummary ??
          "通知发送结果不明或重启恢复时租约已过期，已转入待核查且不会自动重发；不影响本地人工裁决。";
        break;
      case "invalidated":
        reasonCode = record.invalidationReason ?? safeErrorCode ?? "notification_invalidated";
        reasonSummary = notificationInvalidationSummary(record.invalidationReason);
        break;
    }

    return {
      presence: "present",
      status: record.status,
      channel: record.channel,
      deliveryMode,
      realDeliveryVerified,
      attemptCount: record.attemptCount,
      maxAttempts: record.maxAttempts,
      nextAttemptAt: record.status === "retry_scheduled" ? record.nextAttemptAt : null,
      lastAttemptAt: record.lastAttemptAt,
      sentAt: record.status === "sent" ? record.sentAt : null,
      invalidatedAt: record.status === "invalidated" ? record.invalidatedAt : null,
      invalidationReason: record.status === "invalidated" ? record.invalidationReason : null,
      reasonCode,
      reasonSummary,
      updatedAt: record.updatedAt,
      ...(deliveryReceipt !== null ? { deliveryReceipt } : {}),
    };
  } catch {
    return buildCorruptedNotificationSummary("notification_schema_invalid");
  }
}
