import {
  type Check, text, flag, count, nullable, record, shape, fieldsOf, digest, nonempty,
  positiveCount, isoTimestamp,
} from "./responseChecks.js";
import type { ReviewDecisionNotificationDeliveryReceipt, ReviewDecisionNotificationSummary } from "../../shared/contracts/review.js";

const notificationPresence: Check = v => v === "present" || v === "missing" || v === "corrupted";
const notificationStatus: Check = v =>
  v === "pending" || v === "sending" || v === "sent" || v === "retry_scheduled" ||
  v === "stopped" || v === "failed" || v === "needs_inspection" || v === "invalidated";
const notificationChannel: Check = v => v === "local_outbox" || v === "feishu";
const notificationDeliveryMode: Check = v =>
  v === "simulated_mock" || v === "api_accepted" || v === "real_verified" || v === "unverified";
const notificationInvalidationReason: Check = v =>
  v === "decision_resolved" || v === "decision_expired" || v === "decision_cancelled" || v === "requirement_superseded";
const REQUIRED_NOTIFICATION_KEYS = [
  "presence",
  "status",
  "channel",
  "deliveryMode",
  "realDeliveryVerified",
  "attemptCount",
  "maxAttempts",
  "nextAttemptAt",
  "lastAttemptAt",
  "sentAt",
  "invalidatedAt",
  "invalidationReason",
  "reasonCode",
  "reasonSummary",
  "updatedAt",
] as const;
const ALLOWED_NOTIFICATION_KEYS = new Set<string>([
  ...REQUIRED_NOTIFICATION_KEYS,
  "deliveryReceipt",
]);
const ALLOWED_RECEIPT_KEYS = new Set<string>([
  "kind",
  "verifiedAt",
  "verifiedBy",
  "receiptDigest",
]);
const deliveryReceiptShape = fieldsOf<ReviewDecisionNotificationDeliveryReceipt>({
  kind: v => v === "api_accepted" || v === "real_verified",
  verifiedAt: nullable(isoTimestamp),
  verifiedBy: nullable(nonempty),
  receiptDigest: digest,
});
function isValidDeliveryReceipt(v: unknown): v is ReviewDecisionNotificationDeliveryReceipt {
  if (!record(v)) return false;
  const keys = Object.keys(v);
  if (keys.length !== ALLOWED_RECEIPT_KEYS.size || !keys.every((k) => ALLOWED_RECEIPT_KEYS.has(k))) {
    return false;
  }
  if (!deliveryReceiptShape(v)) return false;
  const receipt = v as unknown as ReviewDecisionNotificationDeliveryReceipt;
  if (receipt.kind === "api_accepted") {
    return receipt.verifiedAt === null && receipt.verifiedBy === null;
  }
  return receipt.verifiedAt !== null && receipt.verifiedBy !== null;
}
const decisionNotificationShape = shape({
  presence: notificationPresence,
  status: nullable(notificationStatus),
  channel: nullable(notificationChannel),
  deliveryMode: notificationDeliveryMode,
  realDeliveryVerified: flag,
  attemptCount: nullable(count),
  maxAttempts: nullable(positiveCount),
  nextAttemptAt: nullable(isoTimestamp),
  lastAttemptAt: nullable(isoTimestamp),
  sentAt: nullable(isoTimestamp),
  invalidatedAt: nullable(isoTimestamp),
  invalidationReason: nullable(notificationInvalidationReason),
  reasonCode: nullable(text),
  reasonSummary: nullable(text),
  updatedAt: nullable(isoTimestamp),
  deliveryReceipt: v => v === undefined || v === null || isValidDeliveryReceipt(v),
});

export function isValidDecisionNotificationSummary(v: unknown): v is ReviewDecisionNotificationSummary {
  if (!record(v)) return false;
  const keys = Object.keys(v);
  if (!keys.every((key) => ALLOWED_NOTIFICATION_KEYS.has(key))) {
    return false;
  }
  if (!REQUIRED_NOTIFICATION_KEYS.every((key) => key in v)) {
    return false;
  }
  if (!decisionNotificationShape(v)) return false;
  const summary = v as unknown as ReviewDecisionNotificationSummary;
  const receipt = summary.deliveryReceipt ?? null;
  if (summary.presence !== "present") {
    return (
      summary.status === null &&
      summary.channel === null &&
      summary.deliveryMode === "unverified" &&
      summary.realDeliveryVerified === false &&
      receipt === null &&
      summary.attemptCount === null &&
      summary.maxAttempts === null &&
      summary.nextAttemptAt === null &&
      summary.lastAttemptAt === null &&
      summary.sentAt === null &&
      summary.invalidatedAt === null &&
      summary.invalidationReason === null &&
      summary.updatedAt === null
    );
  }
  if (
    summary.status === null ||
    summary.channel === null ||
    summary.attemptCount === null ||
    summary.maxAttempts === null ||
    summary.updatedAt === null
  ) {
    return false;
  }
  if (summary.attemptCount > summary.maxAttempts) return false;
  if (summary.channel === "local_outbox") {
    if (summary.deliveryMode !== "simulated_mock" || summary.realDeliveryVerified !== false || receipt !== null) {
      return false;
    }
  }
  if (summary.deliveryMode === "real_verified" || summary.realDeliveryVerified === true) {
    // Never accept unbacked real_verified claims: requires feishu + sent + valid real_verified receipt.
    if (
      summary.channel !== "feishu" ||
      summary.status !== "sent" ||
      summary.deliveryMode !== "real_verified" ||
      summary.realDeliveryVerified !== true ||
      receipt === null ||
      receipt.kind !== "real_verified"
    ) {
      return false;
    }
  } else if (summary.deliveryMode === "api_accepted") {
    if (
      summary.channel !== "feishu" ||
      summary.status !== "sent" ||
      summary.realDeliveryVerified !== false ||
      receipt === null ||
      receipt.kind !== "api_accepted"
    ) {
      return false;
    }
  } else {
    if (summary.realDeliveryVerified !== false || receipt !== null) {
      return false;
    }
  }
  if (summary.status !== "sent" && summary.channel === "feishu" && summary.deliveryMode !== "unverified") {
    return false;
  }
  const updatedMs = Date.parse(summary.updatedAt);
  switch (summary.status) {
    case "pending":
      return (
        summary.attemptCount === 0 &&
        summary.lastAttemptAt === null &&
        summary.nextAttemptAt === null &&
        summary.sentAt === null &&
        summary.invalidatedAt === null &&
        summary.invalidationReason === null &&
        summary.reasonCode === null
      );
    case "sending":
      return (
        summary.attemptCount >= 1 &&
        summary.lastAttemptAt !== null &&
        Date.parse(summary.lastAttemptAt) <= updatedMs &&
        summary.nextAttemptAt === null &&
        summary.sentAt === null &&
        summary.invalidatedAt === null &&
        summary.invalidationReason === null &&
        summary.reasonCode === null
      );
    case "stopped":
      return (
        summary.attemptCount < summary.maxAttempts &&
        (summary.attemptCount === 0
          ? summary.lastAttemptAt === null
          : summary.lastAttemptAt !== null && Date.parse(summary.lastAttemptAt) <= updatedMs) &&
        summary.nextAttemptAt === null &&
        summary.sentAt === null &&
        summary.invalidatedAt === null &&
        summary.invalidationReason === null &&
        summary.reasonCode === "notification_invalidation_pending"
      );
    case "retry_scheduled":
      return (
        summary.attemptCount >= 1 &&
        summary.attemptCount < summary.maxAttempts &&
        summary.lastAttemptAt !== null &&
        summary.nextAttemptAt !== null &&
        Date.parse(summary.lastAttemptAt) <= updatedMs &&
        Date.parse(summary.nextAttemptAt) >= Date.parse(summary.lastAttemptAt) &&
        summary.sentAt === null &&
        summary.invalidatedAt === null &&
        summary.invalidationReason === null &&
        summary.reasonCode !== null &&
        summary.reasonCode.trim().length > 0
      );
    case "sent":
      return (
        summary.attemptCount >= 1 &&
        summary.lastAttemptAt !== null &&
        summary.sentAt !== null &&
        Date.parse(summary.sentAt) >= Date.parse(summary.lastAttemptAt) &&
        Date.parse(summary.sentAt) <= updatedMs &&
        summary.nextAttemptAt === null &&
        summary.invalidatedAt === null &&
        summary.invalidationReason === null &&
        summary.reasonCode === null
      );
    case "failed":
    case "needs_inspection":
      return (
        summary.attemptCount >= 1 &&
        summary.lastAttemptAt !== null &&
        Date.parse(summary.lastAttemptAt) <= updatedMs &&
        summary.nextAttemptAt === null &&
        summary.sentAt === null &&
        summary.invalidatedAt === null &&
        summary.invalidationReason === null &&
        summary.reasonCode !== null &&
        summary.reasonCode.trim().length > 0
      );
    case "invalidated":
      return (
        summary.invalidatedAt !== null &&
        Date.parse(summary.invalidatedAt) <= updatedMs &&
        summary.invalidationReason !== null &&
        summary.nextAttemptAt === null &&
        summary.sentAt === null &&
        summary.reasonCode !== null &&
        summary.reasonCode.trim().length > 0 &&
        (summary.attemptCount === 0
          ? summary.lastAttemptAt === null
          : summary.lastAttemptAt !== null && Date.parse(summary.lastAttemptAt) <= Date.parse(summary.invalidatedAt))
      );
  }
}

export function sanitizeDecisionNotificationSummary(value: unknown): ReviewDecisionNotificationSummary {
  if (value === undefined) {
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
      reasonSummary: "响应未包含通知摘要（兼容旧响应），不影响本地人工裁决。",
      updatedAt: null,
    };
  }
  if (isValidDecisionNotificationSummary(value)) {
    const receipt = value.deliveryReceipt;
    return {
      presence: value.presence,
      status: value.status,
      channel: value.channel,
      deliveryMode: value.deliveryMode,
      realDeliveryVerified: value.realDeliveryVerified,
      attemptCount: value.attemptCount,
      maxAttempts: value.maxAttempts,
      nextAttemptAt: value.nextAttemptAt,
      lastAttemptAt: value.lastAttemptAt,
      sentAt: value.sentAt,
      invalidatedAt: value.invalidatedAt,
      invalidationReason: value.invalidationReason,
      reasonCode: value.reasonCode,
      reasonSummary: value.reasonSummary,
      updatedAt: value.updatedAt,
      ...(receipt !== undefined && receipt !== null
        ? {
            deliveryReceipt: {
              kind: receipt.kind,
              verifiedAt: receipt.verifiedAt,
              verifiedBy: receipt.verifiedBy,
              receiptDigest: receipt.receiptDigest,
            },
          }
        : {}),
    };
  }
  // Compatibility with legacy erroneous responses that inferred real_verified from external ID prefix:
  // never display verified real delivery without a valid receipt; downgrade clean feishu sent records to unverified.
  if (
    record(value) &&
    Object.keys(value).length === REQUIRED_NOTIFICATION_KEYS.length &&
    Object.keys(value).every((key) => (REQUIRED_NOTIFICATION_KEYS as readonly string[]).includes(key)) &&
    value["presence"] === "present" &&
    value["status"] === "sent" &&
    value["channel"] === "feishu" &&
    value["deliveryMode"] === "real_verified" &&
    value["realDeliveryVerified"] === true
  ) {
    const downgraded: Record<string, unknown> = {
      presence: value["presence"],
      status: value["status"],
      channel: value["channel"],
      deliveryMode: "unverified",
      realDeliveryVerified: false,
      attemptCount: value["attemptCount"],
      maxAttempts: value["maxAttempts"],
      nextAttemptAt: value["nextAttemptAt"],
      lastAttemptAt: value["lastAttemptAt"],
      sentAt: value["sentAt"],
      invalidatedAt: value["invalidatedAt"],
      invalidationReason: value["invalidationReason"],
      reasonCode: value["reasonCode"],
      reasonSummary: "已记录发送完成，但缺少可信持久化回执，送达未核实；仍需回到本机工作台完成裁决。",
      updatedAt: value["updatedAt"],
    };
    if (isValidDecisionNotificationSummary(downgraded)) {
      return downgraded;
    }
  }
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
    reasonCode: "notification_summary_invalid",
    reasonSummary: "通知摘要格式或字段校验未通过，已隔离处理，不影响本地人工裁决。",
    updatedAt: null,
  };
}
