import type { FeishuTransportMode } from "../../shared/contracts/feishuNotification.js";
import type { SqliteStateStore } from "../storage/stateStore.js";
import type { NodeType } from "../storage/stateTypes.js";
import type { AgentRole } from "../types.js";
import type { V02CDecisionRecord } from "../orchestration/fourRole/types.js";
import type {
  FeishuNotificationTargetBindingSnapshot, FeishuRealDeliveryAuthorization,
  ValidatedFeishuRealDeliveryAuthorization,
} from "./feishuConfig.js";

export const DECISION_NOTIFICATION_RECEIPT_KINDS = [
  "simulated_mock",
  "api_accepted",
  "real_verified",
] as const;
export type DecisionNotificationDeliveryReceiptKind =
  (typeof DECISION_NOTIFICATION_RECEIPT_KINDS)[number];

export const DECISION_NOTIFICATION_RECEIPT_TRANSPORT_MODES = [
  "local_mock",
  "local_simulator",
  "authorized_real",
] as const;
export type DecisionNotificationReceiptTransportMode =
  (typeof DECISION_NOTIFICATION_RECEIPT_TRANSPORT_MODES)[number];

export interface DecisionNotificationDeliveryReceiptRecord {
  readonly schemaVersion: 1;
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
  readonly receiptDigest: string;
}

export interface ConfirmFeishuDeliveryInput {
  readonly notificationId: string;
  readonly taskId?: string;
  readonly decisionId?: string;
  readonly expectedReceiptDigest: string;
  readonly verifiedBy: string;
  readonly note?: string | null;
  readonly now?: () => number;
}

export interface ConfirmFeishuDeliveryResult {
  readonly confirmed: true;
  readonly idempotent: boolean;
  readonly notification: DecisionNotificationRecord;
  readonly receipt: DecisionNotificationDeliveryReceiptRecord;
  readonly auditEventSeq: number;
}

export interface FeishuNotificationDispatchPolicy {
  readonly transportMode: FeishuTransportMode;
  readonly realDeliveryAuthorization?: ValidatedFeishuRealDeliveryAuthorization | FeishuRealDeliveryAuthorization | null;
}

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
  readonly targetBinding: FeishuNotificationTargetBindingSnapshot | null;
  readonly targetBindingSha256: string | null;
  readonly deliveryReceipt: DecisionNotificationDeliveryReceiptRecord | null;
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
  /** Optional explicit projectId; validated against the frozen task configSnapshot when present. */
  readonly projectId?: string;
  /** Optional Feishu dispatch policy active at enqueue time (defaults to transportMode: 'disabled'). */
  readonly feishuDispatchPolicy?: FeishuNotificationDispatchPolicy;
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

export interface InvalidateDecisionNotificationsIsolatedFailure {
  readonly code: string;
  readonly reason: string;
}

export interface InvalidateDecisionNotificationsOptions {
  readonly maxRequirementVersion?: number;
  readonly isolateOutboxWriteError?: boolean;
}

export interface InvalidateDecisionNotificationsResult {
  readonly invalidatedCount: number;
  readonly invalidatedNotificationIds: readonly string[];
  readonly isolatedFailure?: InvalidateDecisionNotificationsIsolatedFailure | null;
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
  /** When true, requires status === 'sending', matching non-null expectedLeaseOwner, and unexpired lease_expires_at after acquiring the write lock. */
  readonly requireActiveLease?: boolean;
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

export const NOTIFICATION_DELIVERY_SOURCES = ["mock", "real"] as const;
export type NotificationDeliverySource = (typeof NOTIFICATION_DELIVERY_SOURCES)[number];

export interface SkippedIneligibleNotificationRecord {
  readonly notificationId: string;
  readonly taskId: string;
  readonly decisionId: string;
  readonly status: DecisionNotificationStatus;
  readonly reason: string;
}

export interface ClaimDecisionNotificationInput {
  /** Ineligible rows already examined during this worker batch. */
  readonly skipNotificationIds?: ReadonlySet<string>;
  readonly workerId: string;
  readonly channels?: readonly DecisionNotificationChannel[];
  readonly leaseDurationMs?: number;
  /** When true, refuses to claim feishu notifications lacking a pinned targetBinding snapshot. */
  readonly requireFeishuBinding?: boolean;
  /** Optional active Feishu dispatch policy enforced at claim time. */
  readonly feishuDispatchPolicy?: FeishuNotificationDispatchPolicy;
  /** Trusted clock evaluated after acquiring the SQLite write lock (defaults to Date.now). */
  readonly now?: () => number;
}

export interface ClaimDecisionNotificationResult {
  /** Restore this schedule only if the worker stops before invoking the adapter. */
  readonly previousSchedule?: {
    readonly status: UnsentDecisionNotificationStatus;
    /** Original verified plan, retained only until handoff or cancellation. */
    readonly retryBinding: Uint8Array | null;
    readonly nextAttemptAt: string | null;
    readonly lastAttemptAt: string | null;
    readonly attemptCount: number;
  };
  readonly claimed: DecisionNotificationRecord | null;
  readonly leaseOwner: string | null;
  readonly leaseExpiresAt: string | null;
  readonly skippedCorrupted: readonly CorruptedDecisionNotificationRecord[];
  readonly skippedIneligible: readonly SkippedIneligibleNotificationRecord[];
  readonly invalidatedNotificationIds: readonly string[];
}

interface NotificationLeaseBinding {
  /** Worker snapshot taken before hooks. Persistent binding checks always apply. */
  readonly expectedAttemptBinding?: string;
  readonly expectedLeaseExpiresAt: string;
  readonly expectedChannel: DecisionNotificationChannel;
}

export interface VerifyClaimedNotificationBeforeSendInput extends NotificationLeaseBinding {
  readonly notificationId: string;
  readonly leaseOwner: string;
  readonly allowedChannels?: readonly DecisionNotificationChannel[];
  /** When true, rejects feishu notifications lacking a pinned targetBinding snapshot. */
  readonly requireFeishuBinding?: boolean;
  /** Optional active Feishu dispatch policy enforced at pre-send / post-auth re-verification. */
  readonly feishuDispatchPolicy?: FeishuNotificationDispatchPolicy;
  /** Trusted clock evaluated after acquiring the SQLite write lock (defaults to Date.now). */
  readonly now?: () => number;
}

export type PreSendVerificationResult =
  | {
      readonly eligible: true;
      readonly outcome: "ready";
      readonly notification: DecisionNotificationRecord;
      readonly verifiedAt: string;
    }
  | {
      readonly eligible: false;
      readonly outcome: "invalidated";
      readonly invalidationReason: DecisionNotificationInvalidationReason;
      readonly notification: DecisionNotificationRecord;
      readonly reason: string;
    }
  | {
      readonly eligible: false;
      readonly outcome: "lease_lost" | "lease_expired";
      readonly reason: string;
    }
  | {
      readonly eligible: false;
      readonly outcome: "corrupted";
      readonly corrupted: CorruptedDecisionNotificationRecord | null;
      readonly reason: string;
    }
  | {
      readonly eligible: false;
      readonly outcome: "rejected_needs_inspection" | "rejected_binding_mismatch" | "released_before_send";
      readonly notification: DecisionNotificationRecord;
      readonly reason: string;
    };

/**
 * Strictly whitelisted delivery envelope passed to notification adapters.
 * Contains ONLY the sanitized payload, optional pinned targetBinding (credential references only,
 * never secrets), and idempotency metadata—never raw task, decision, workspace, or model output records.
 */
export interface DecisionNotificationDeliveryRequest {
  readonly notificationId: string;
  readonly dedupKey: string;
  readonly idempotencyKey: string;
  readonly channel: DecisionNotificationChannel;
  readonly payloadVersion: number;
  readonly payloadSha256: string;
  readonly payload: DecisionNotificationPayloadV1;
  readonly attemptNumber: number;
  readonly maxAttempts: number;
  readonly targetBinding?: FeishuNotificationTargetBindingSnapshot;
}

export interface DecisionNotificationDeliveryContext {
  readonly signal: AbortSignal;
  readonly leaseOwner: string;
  readonly leaseExpiresAt: string;
  /** Authoritative post-auth, pre-external-POST re-verification callback provided by the Worker. */
  readonly verifyBeforeExternalPost?: () => Pick<PreSendVerificationResult, "eligible">;
}

export type DecisionNotificationDeliveryResult =
  | {
      readonly outcome: "sent";
      readonly deliverySource: NotificationDeliverySource;
      readonly realDeliveryVerified: boolean;
      readonly externalMessageId: string;
      readonly receiptTransportMode?: DecisionNotificationReceiptTransportMode;
      readonly deliveryReceiptKind?: "simulated_mock" | "api_accepted";
      readonly detail?: string;
    }
  | {
      readonly outcome: "failed";
      readonly deliverySource: NotificationDeliverySource;
      readonly retryable: boolean;
      readonly errorCode: string;
      readonly errorSummary: string;
      /** Optional server-advised minimum retry delay parsed from HTTP Retry-After header. */
      readonly retryAfterMs?: number;
    }
  | {
      readonly outcome: "timeout";
      readonly deliverySource: NotificationDeliverySource;
      readonly errorCode?: string;
      readonly errorSummary?: string;
    }
  | {
      readonly outcome: "ambiguous";
      readonly deliverySource: NotificationDeliverySource;
      readonly errorCode?: string;
      readonly errorSummary?: string;
    };

export interface DecisionNotificationAdapter {
  readonly adapterId: string;
  readonly deliverySource: NotificationDeliverySource;
  readonly supportedChannels: readonly DecisionNotificationChannel[];
  /** When true, requires every feishu notification to carry a verified enqueue-time targetBinding. */
  readonly requiresFeishuBinding?: boolean;
  /** Optional route-aware deliverySource resolver for composite / mixed-channel adapters. */
  resolveDeliverySource?(channel: DecisionNotificationChannel): NotificationDeliverySource;
  send(
    request: DecisionNotificationDeliveryRequest,
    context: DecisionNotificationDeliveryContext,
  ): Promise<DecisionNotificationDeliveryResult>;
}

export type NormalizedDeliveryOutcome =
  | {
      readonly kind: "sent";
      readonly deliverySource: NotificationDeliverySource;
      readonly realDeliveryVerified: boolean;
      readonly externalMessageId: string;
      readonly receiptTransportMode?: DecisionNotificationReceiptTransportMode;
      readonly deliveryReceiptKind?: "simulated_mock" | "api_accepted";
    }
  | {
      readonly kind: "failed";
      readonly deliverySource: NotificationDeliverySource;
      readonly retryable: boolean;
      readonly errorCode: string;
      readonly errorSummary: string;
      readonly retryAfterMs?: number;
    }
  | {
      readonly kind: "needs_inspection";
      readonly deliverySource: NotificationDeliverySource;
      readonly reasonKind: "timeout" | "ambiguous" | "exception" | "invalid_adapter_result";
      readonly errorCode: string;
      readonly errorSummary: string;
    };

export interface CommitDeliveryOutcomeInput extends NotificationLeaseBinding {
  readonly notificationId: string;
  readonly leaseOwner: string;
  readonly outcome: NormalizedDeliveryOutcome;
  readonly retryDelayMs?: number;
  /** Active Feishu dispatch policy checked before accepting a real receipt or scheduling a retry. */
  readonly feishuDispatchPolicy?: FeishuNotificationDispatchPolicy;
  /** Trusted clock evaluated after acquiring the SQLite write lock (defaults to Date.now). */
  readonly now?: () => number;
}

export type CommitDeliveryOutcomeRejectionReason =
  | "row_missing_or_corrupted"
  | "status_changed"
  | "attempt_binding_mismatch"
  | "lease_mismatch"
  | "lease_expired";

export interface CommitDeliveryOutcomeResult {
  readonly committed: boolean;
  readonly rejectedReason: CommitDeliveryOutcomeRejectionReason | null;
  readonly notification: DecisionNotificationRecord | null;
  readonly finalStatus: DecisionNotificationStatus | null;
}

export interface DecisionNotificationAttemptAudit {
  readonly notificationId: string;
  readonly decisionId: string;
  readonly dedupKey: string;
  readonly leaseOwner: string;
  readonly attemptNumber: number;
  readonly adapterInvoked: boolean;
  readonly deliverySource: NotificationDeliverySource;
  readonly realDeliveryVerified: boolean;
  readonly preSendOutcome: PreSendVerificationResult["outcome"];
  readonly finalStatus: DecisionNotificationStatus | null;
  readonly writebackCommitted: boolean;
  readonly writebackRejectedReason: CommitDeliveryOutcomeRejectionReason | null;
  readonly errorCode: string | null;
}

export interface DecisionNotificationWorkerCycleResult {
  readonly claimedCount: number;
  readonly sentCount: number;
  readonly failedCount: number;
  readonly retryScheduledCount: number;
  readonly needsInspectionCount: number;
  readonly invalidatedCount: number;
  readonly rejectedWritebackCount: number;
  readonly skippedCorrupted: readonly CorruptedDecisionNotificationRecord[];
  readonly skippedIneligible: readonly SkippedIneligibleNotificationRecord[];
  readonly attempts: readonly DecisionNotificationAttemptAudit[];
}

export interface DecisionNotificationWorkerHooks {
  readonly afterClaim?: (notification: DecisionNotificationRecord) => Promise<void> | void;
  readonly beforeAdapterSend?: (notification: DecisionNotificationRecord) => Promise<void> | void;
  readonly afterAdapterSend?: (
    notification: DecisionNotificationRecord,
    outcome: NormalizedDeliveryOutcome,
  ) => Promise<void> | void;
}

export interface DecisionNotificationWorkerOptions {
  readonly store: SqliteStateStore;
  readonly adapter: DecisionNotificationAdapter;
  readonly workerId?: string;
  readonly channels?: readonly DecisionNotificationChannel[];
  readonly leaseDurationMs?: number;
  readonly sendTimeoutMs?: number;
  readonly retryDelayMs?: number;
  /** Optional exponential backoff multiplier per attempt (defaults to 1 for flat retryDelayMs). */
  readonly retryBackoffFactor?: number;
  /** Optional maximum backoff cap in milliseconds (defaults to max(retryDelayMs, 60_000) when backoff > 1). */
  readonly maxRetryDelayMs?: number;
  readonly pollIntervalMs?: number;
  readonly maxBatchSize?: number;
  /** When true, runs recoverInterruptedDecisionNotifications before claiming and schedules checks for active sending lease expiries. */
  readonly recoverBeforeClaim?: boolean;
  /** Optional active Feishu dispatch policy enforced at claim, pre-send, post-auth, and retry scheduling. */
  readonly feishuDispatchPolicy?: FeishuNotificationDispatchPolicy;
  /** Trusted database clock. Send deadlines use monotonic elapsed time. */
  readonly now?: () => number;
  readonly onError?: (error: unknown) => void;
  readonly onRecovery?: (result: RecoverDecisionNotificationsResult) => void;
  readonly onCycleComplete?: (result: DecisionNotificationWorkerCycleResult) => void;
  readonly hooks?: DecisionNotificationWorkerHooks;
}

export interface NextNotificationScheduleWakeInput {
  readonly channels: readonly DecisionNotificationChannel[];
  readonly includeSendingLeases?: boolean;
  readonly skipNotificationIds?: ReadonlySet<string>;
  /** Trusted clock evaluated when computing the next scheduled wake time (defaults to Date.now). */
  readonly now?: () => number;
}

export interface NextNotificationScheduleWakeResult {
  readonly nowMs: number;
  readonly nextWakeAtMs: number | null;
}

export interface DecisionNotificationWorkerStopOptions {
  readonly timeoutMs?: number;
  readonly abortInFlight?: boolean;
}

export interface DecisionNotificationWorkerStopResult {
  readonly stopped: boolean;
  readonly wasRunning: boolean;
  readonly waitedForInFlight: boolean;
  readonly abortedInFlight: boolean;
  readonly timedOut: boolean;
}

export const NOTIFICATION_RECOVERY_ISOLATION_CODES = [
  "row_corrupted",
  "lease_missing",
  "lease_incomplete",
  "lease_window_invalid",
  "lease_unverifiable",
  "original_deadline_invalid",
  "clock_before_created_at",
  "sending_state_inconsistent",
  "attempt_binding_mismatch",
  "recovery_write_conflict",
  "unsafe_recovery_diagnostic",
] as const;
export type NotificationRecoveryIsolationCode =
  (typeof NOTIFICATION_RECOVERY_ISOLATION_CODES)[number];

export interface RecoverDecisionNotificationsInput {
  readonly taskId?: string;
  readonly decisionId?: string;
  readonly notificationId?: string;
  readonly channels?: readonly DecisionNotificationChannel[];
  /** Trusted clock evaluated AFTER acquiring the SQLite write lock (defaults to Date.now). */
  readonly now?: () => number;
}

export interface RecoveredDecisionNotificationEntry {
  readonly notificationId: string;
  readonly taskId: string;
  readonly decisionId: string;
  readonly dedupKey: string;
  readonly idempotencyKey: string | null;
  /** Legacy attempts have no independent record of the original request. */
  readonly channel: DecisionNotificationChannel | null;
  readonly attemptCount: number;
  readonly maxAttempts: number;
  readonly previousLeaseOwner: string;
  readonly previousLeaseExpiresAt: string;
  readonly originalDecisionExpiresAt: string | null;
  readonly decisionDeadlineExpired: boolean | null;
  readonly originalDeadlineMismatch: boolean;
  readonly status: "needs_inspection";
  readonly lastErrorCode: string;
  readonly lastErrorSummary: string | null;
  readonly recoveredAt: string;
}

export interface ActiveSendingNotificationEntry {
  readonly notificationId: string;
  readonly taskId: string;
  readonly decisionId: string;
  readonly dedupKey: string;
  /** Legacy attempts have no independent record of the original request. */
  readonly channel: DecisionNotificationChannel | null;
  readonly attemptCount: number;
  readonly leaseOwner: string;
  readonly leaseExpiresAt: string;
  readonly remainingLeaseMs: number;
  readonly decisionDeadlineExpired: boolean | null;
}

export interface IsolatedSendingNotificationDiagnostic {
  readonly notificationId: string | null;
  readonly taskId: string | null;
  readonly decisionId: string | null;
  readonly status: string | null;
  readonly isolationCode: NotificationRecoveryIsolationCode;
  readonly corruptionCode: DecisionNotificationCorruptionCode | null;
  readonly reason: string;
}

export interface RecoverDecisionNotificationsResult {
  readonly recoveredAt: string;
  readonly scannedCount: number;
  readonly recoveredCount: number;
  readonly activeCount: number;
  readonly isolatedCount: number;
  readonly recovered: readonly RecoveredDecisionNotificationEntry[];
  readonly active: readonly ActiveSendingNotificationEntry[];
  readonly isolated: readonly IsolatedSendingNotificationDiagnostic[];
}
