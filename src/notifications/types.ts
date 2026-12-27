import type { NodeType } from "../stateTypes.js";
import type { AgentRole } from "../types.js";
import type { V02CDecisionRecord } from "../v02cTypes.js";

export const NOTIFICATION_OUTBOX_ADDON_MIGRATION = {
  version: 3,
  name: "v04b2_decision_notifications_outbox",
} as const;

export const DECISION_NOTIFICATION_TYPES = ["decision_requested"] as const;
export type DecisionNotificationType = (typeof DECISION_NOTIFICATION_TYPES)[number];

export const DECISION_NOTIFICATION_CHANNELS = ["local_outbox", "feishu"] as const;
export type DecisionNotificationChannel = (typeof DECISION_NOTIFICATION_CHANNELS)[number];

/**
 * Explicit delivery lifecycle contract reserved for V04-B2 outbox & future sender worker:
 * - pending: persisted in transaction, awaiting dispatch
 * - sending: leased by an async sender worker
 * - sent: delivery confirmed by external channel
 * - retry_scheduled: definitive transient failure, scheduled for bounded retry
 * - failed: exhausted retries or permanent failure (never blocks local adjudication)
 * - needs_inspection: ambiguous external outcome (e.g. timeout/crash mid-send), must not blind-replay
 * - invalidated: associated decision resolved/expired/cancelled or requirement superseded before send
 */
export const DECISION_NOTIFICATION_STATUSES = [
  "pending",
  "sending",
  "sent",
  "retry_scheduled",
  "failed",
  "needs_inspection",
  "invalidated",
] as const;
export type DecisionNotificationStatus = (typeof DECISION_NOTIFICATION_STATUSES)[number];

export const UNSENT_DECISION_NOTIFICATION_STATUSES = [
  "pending",
  "retry_scheduled",
] as const;
export type UnsentDecisionNotificationStatus = (typeof UNSENT_DECISION_NOTIFICATION_STATUSES)[number];

export const DECISION_NOTIFICATION_INVALIDATION_REASONS = [
  "decision_resolved",
  "decision_expired",
  "decision_cancelled",
  "requirement_superseded",
] as const;
export type DecisionNotificationInvalidationReason =
  (typeof DECISION_NOTIFICATION_INVALIDATION_REASONS)[number];

export const DECISION_NOTIFICATION_CORRUPTION_CODES = [
  "notification_schema_invalid",
  "notification_payload_version_unsupported",
  "notification_payload_digest_mismatch",
  "notification_payload_corrupted",
  "notification_payload_mismatch",
] as const;
export type DecisionNotificationCorruptionCode =
  (typeof DECISION_NOTIFICATION_CORRUPTION_CODES)[number];

const ALLOWED_STATUS_TRANSITIONS: Readonly<
  Record<DecisionNotificationStatus, readonly DecisionNotificationStatus[]>
> = {
  pending: ["sending", "invalidated"],
  sending: ["sent", "retry_scheduled", "failed", "needs_inspection", "invalidated"],
  retry_scheduled: ["sending", "failed", "invalidated"],
  needs_inspection: ["sent", "failed", "invalidated"],
  sent: [],
  failed: [],
  invalidated: [],
};

export function isDecisionNotificationType(value: string): value is DecisionNotificationType {
  return (DECISION_NOTIFICATION_TYPES as readonly string[]).includes(value);
}

export function isDecisionNotificationChannel(value: string): value is DecisionNotificationChannel {
  return (DECISION_NOTIFICATION_CHANNELS as readonly string[]).includes(value);
}

export function isDecisionNotificationStatus(value: string): value is DecisionNotificationStatus {
  return (DECISION_NOTIFICATION_STATUSES as readonly string[]).includes(value);
}

export function isUnsentDecisionNotificationStatus(
  value: DecisionNotificationStatus,
): value is UnsentDecisionNotificationStatus {
  return (UNSENT_DECISION_NOTIFICATION_STATUSES as readonly string[]).includes(value);
}

export function isDecisionNotificationInvalidationReason(
  value: string,
): value is DecisionNotificationInvalidationReason {
  return (DECISION_NOTIFICATION_INVALIDATION_REASONS as readonly string[]).includes(value);
}

export function canTransitionDecisionNotificationStatus(
  from: DecisionNotificationStatus,
  to: DecisionNotificationStatus,
): boolean {
  return ALLOWED_STATUS_TRANSITIONS[from].includes(to);
}

export interface DecisionNotificationOptionSummary {
  readonly option: string;
  readonly label: string;
  readonly impact: string;
  readonly recommended: boolean;
  readonly changesRequirement: boolean;
}

export interface DecisionNotificationPayloadV1 {
  readonly schemaVersion: 1;
  readonly notificationType: DecisionNotificationType;
  readonly taskId: string;
  readonly decisionId: string;
  readonly issueKey: string;
  readonly requirementVersion: number;
  readonly sourceRole: AgentRole | null;
  readonly stageType: NodeType | null;
  readonly round: number | null;
  readonly title: string;
  readonly question: string;
  readonly summary: string;
  readonly recommendedOption: string;
  readonly options: readonly DecisionNotificationOptionSummary[];
  readonly evidenceCount: number;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly actionHint: string;
}

export interface DecisionNotificationRecord {
  readonly notificationId: string;
  readonly taskId: string;
  readonly decisionId: string;
  readonly requirementVersion: number;
  readonly notificationType: DecisionNotificationType;
  readonly dedupKey: string;
  readonly channel: DecisionNotificationChannel;
  readonly status: DecisionNotificationStatus;
  readonly payloadVersion: number;
  readonly payload: DecisionNotificationPayloadV1;
  readonly payloadJson: string;
  readonly payloadSha256: string;
  readonly attemptCount: number;
  readonly maxAttempts: number;
  readonly nextAttemptAt: string | null;
  readonly leaseOwner: string | null;
  readonly leaseExpiresAt: string | null;
  readonly lastAttemptAt: string | null;
  readonly sentAt: string | null;
  readonly externalMessageId: string | null;
  readonly lastErrorCode: string | null;
  readonly lastErrorSummary: string | null;
  readonly invalidatedAt: string | null;
  readonly invalidationReason: DecisionNotificationInvalidationReason | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CorruptedDecisionNotificationRecord {
  readonly notificationId: string | null;
  readonly taskId: string | null;
  readonly decisionId: string | null;
  readonly status: string | null;
  readonly failureCode: DecisionNotificationCorruptionCode;
  readonly reason: string;
}

export interface DecisionNotificationQueryResult {
  readonly notifications: readonly DecisionNotificationRecord[];
  readonly corrupted: readonly CorruptedDecisionNotificationRecord[];
}

export interface DecisionNotificationInspectResult {
  readonly notification: DecisionNotificationRecord | null;
  readonly corrupted: CorruptedDecisionNotificationRecord | null;
}

export interface EnqueueDecisionNotificationInput {
  readonly decision: V02CDecisionRecord;
  readonly notificationType?: DecisionNotificationType;
  readonly channel?: DecisionNotificationChannel;
  readonly maxAttempts?: number;
  readonly createdAt?: string;
  /** Trusted clock evaluated after acquiring the SQLite write lock (defaults to Date.now). */
  readonly now?: () => number;
}

export interface EnqueueDecisionNotificationResult {
  readonly created: boolean;
  readonly deduplicated: boolean;
  readonly notification: DecisionNotificationRecord;
}

export interface InvalidateDecisionNotificationsResult {
  readonly invalidatedCount: number;
  readonly invalidatedNotificationIds: readonly string[];
}

export interface ListDecisionNotificationsFilter {
  readonly taskId?: string;
  readonly decisionId?: string;
  readonly status?: DecisionNotificationStatus;
  readonly requirementVersion?: number;
}

export interface DecisionNotificationStatusUpdateInput {
  readonly notificationId: string;
  readonly status: DecisionNotificationStatus;
  readonly expectedLeaseOwner?: string | null;
  /** Trusted clock evaluated after acquiring the SQLite write lock (defaults to Date.now). */
  readonly now?: () => number;
  readonly attemptCount?: number;
  readonly nextAttemptAt?: string | null;
  readonly leaseOwner?: string | null;
  readonly leaseExpiresAt?: string | null;
  readonly lastAttemptAt?: string | null;
  readonly sentAt?: string | null;
  readonly externalMessageId?: string | null;
  readonly lastErrorCode?: string | null;
  readonly lastErrorSummary?: string | null;
  readonly invalidatedAt?: string | null;
  readonly invalidationReason?: DecisionNotificationInvalidationReason | null;
  /** Audit timestamp recorded on the outbox row; never used as the current validity clock. */
  readonly updatedAt: string;
}
