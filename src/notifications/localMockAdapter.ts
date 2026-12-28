import {
  isCanonicalLeaseExpiry,
  isSafeNotificationMetadataToken,
  notificationExceptionSummary,
  notificationIdempotencyKey,
  isValidNotificationExternalMessageId,
  parseDecisionNotificationPayload,
  SAFE_DEDUP_KEY_PATTERN,
  SAFE_IDEMPOTENCY_KEY_PATTERN,
  SAFE_LEASE_OWNER_PATTERN,
  SAFE_NOTIFICATION_ID_PATTERN,
  SAFE_WORKER_ID_PATTERN,
  sanitizeNotificationErrorCode,
  sanitizeNotificationErrorSummary,
  sanitizeNotificationMetadataIdForAudit,
  type NotificationSanitizeOptions,
} from "./sanitizer.js";
import {
  isDecisionNotificationChannel,
  type DecisionNotificationAdapter,
  type DecisionNotificationChannel,
  type DecisionNotificationDeliveryContext,
  type DecisionNotificationDeliveryRequest,
  type DecisionNotificationDeliveryResult,
  type DecisionNotificationRecord,
} from "./types.js";

const DEFAULT_MOCK_CHANNELS: readonly DecisionNotificationChannel[] = ["local_outbox"];

type AdapterSanitizeOptions = Omit<NotificationSanitizeOptions, "maxLength">;

/**
 * Builds a strictly whitelisted, deeply frozen delivery envelope containing ONLY
 * the sanitized notification payload and validated idempotency metadata.
 * Rejects any unsafe or secret-contaminated metadata/payload before it can reach an adapter.
 * Never attaches raw TaskRecord, V02CDecisionRecord, workspace paths, or model outputs.
 */
export function buildDecisionNotificationDeliveryRequest(
  notification: DecisionNotificationRecord,
  sanitizeOptions?: AdapterSanitizeOptions,
): DecisionNotificationDeliveryRequest {
  if (!isSafeNotificationMetadataToken(notification.notificationId, SAFE_NOTIFICATION_ID_PATTERN, sanitizeOptions)) {
    throw new Error("Refusing to build delivery request: unsafe notificationId.");
  }
  if (!isSafeNotificationMetadataToken(notification.dedupKey, SAFE_DEDUP_KEY_PATTERN, sanitizeOptions)) {
    throw new Error("Refusing to build delivery request: unsafe dedupKey.");
  }
  const idempotencyKey = notificationIdempotencyKey(notification);
  if (!isSafeNotificationMetadataToken(idempotencyKey, SAFE_IDEMPOTENCY_KEY_PATTERN, sanitizeOptions)) {
    throw new Error("Refusing to build delivery request: unsafe idempotencyKey.");
  }
  if (
    sanitizeOptions?.extraRedactor !== undefined &&
    sanitizeOptions.extraRedactor(notification.payloadJson) !== notification.payloadJson
  ) {
    throw new Error("Refusing to build delivery request: payloadJson contains unredacted secret material.");
  }
  const parsedPayload = parseDecisionNotificationPayload(notification.payloadJson);
  if (!isSafeNotificationMetadataToken(parsedPayload.decisionId, SAFE_NOTIFICATION_ID_PATTERN, sanitizeOptions)) {
    throw new Error("Refusing to build delivery request: unsafe payload decisionId.");
  }
  const frozenOptions = Object.freeze(
    parsedPayload.options.map((item) =>
      Object.freeze({
        option: item.option,
        label: item.label,
        impact: item.impact,
        recommended: item.recommended,
        changesRequirement: item.changesRequirement,
      }),
    ),
  );
  const frozenPayload = Object.freeze({
    schemaVersion: parsedPayload.schemaVersion,
    notificationType: parsedPayload.notificationType,
    taskId: parsedPayload.taskId,
    decisionId: parsedPayload.decisionId,
    issueKey: parsedPayload.issueKey,
    requirementVersion: parsedPayload.requirementVersion,
    sourceRole: parsedPayload.sourceRole,
    stageType: parsedPayload.stageType,
    round: parsedPayload.round,
    title: parsedPayload.title,
    question: parsedPayload.question,
    summary: parsedPayload.summary,
    recommendedOption: parsedPayload.recommendedOption,
    options: frozenOptions,
    evidenceCount: parsedPayload.evidenceCount,
    createdAt: parsedPayload.createdAt,
    expiresAt: parsedPayload.expiresAt,
    actionHint: parsedPayload.actionHint,
  });
  const frozenTargetBinding =
    notification.targetBinding !== null
      ? Object.freeze({
          schemaVersion: notification.targetBinding.schemaVersion,
          bindingId: notification.targetBinding.bindingId,
          projectId: notification.targetBinding.projectId,
          bindingVersion: notification.targetBinding.bindingVersion,
          bindingDigest: notification.targetBinding.bindingDigest,
          targetChatId: notification.targetBinding.targetChatId,
          recipientIdType: notification.targetBinding.recipientIdType,
          recipientId: notification.targetBinding.recipientId,
          recipientDisplayName: notification.targetBinding.recipientDisplayName,
          credentialRef: Object.freeze({
            kind: notification.targetBinding.credentialRef.kind,
            appIdEnvVar: notification.targetBinding.credentialRef.appIdEnvVar,
            appSecretEnvVar: notification.targetBinding.credentialRef.appSecretEnvVar,
          }),
          enqueuedTransportMode: notification.targetBinding.enqueuedTransportMode,
          enqueuedAt: notification.targetBinding.enqueuedAt,
        })
      : undefined;
  return Object.freeze({
    notificationId: notification.notificationId,
    dedupKey: notification.dedupKey,
    idempotencyKey,
    channel: notification.channel,
    payloadVersion: notification.payloadVersion,
    payloadSha256: notification.payloadSha256,
    payload: frozenPayload,
    attemptNumber: notification.attemptCount,
    maxAttempts: notification.maxAttempts,
    ...(frozenTargetBinding !== undefined ? { targetBinding: frozenTargetBinding } : {}),
  });
}

export type LocalMockAdapterBehavior =
  | {
      readonly mode: "sent";
      readonly delayMs?: number;
      readonly externalMessageId?: string;
      readonly detail?: string;
      /** Test-only fault injection to verify workers reject mock adapters claiming real delivery. */
      readonly claimRealDeliveryForTest?: boolean;
    }
  | {
      readonly mode: "failed";
      readonly retryable?: boolean;
      readonly delayMs?: number;
      readonly errorCode?: string;
      readonly errorSummary?: string;
    }
  | {
      readonly mode: "timeout";
      readonly delayMs?: number;
      /** When true, holds the call open until context.signal aborts so worker timeout handling is exercised. */
      readonly hangUntilAbort?: boolean;
      readonly errorCode?: string;
      readonly errorSummary?: string;
    }
  | {
      readonly mode: "throw";
      readonly delayMs?: number;
      readonly errorMessage?: string;
    }
  | {
      readonly mode: "ambiguous";
      readonly delayMs?: number;
      readonly errorCode?: string;
      readonly errorSummary?: string;
    }
  | {
      readonly mode: "custom";
      readonly handler: (
        request: DecisionNotificationDeliveryRequest,
        context: DecisionNotificationDeliveryContext,
      ) => Promise<DecisionNotificationDeliveryResult> | DecisionNotificationDeliveryResult;
    };

export interface LocalMockRecordedAttempt {
  readonly sequence: number;
  readonly request: DecisionNotificationDeliveryRequest;
  readonly leaseOwner: string;
  readonly leaseExpiresAt: string;
  readonly aborted: boolean;
  readonly result: DecisionNotificationDeliveryResult | null;
  readonly errorMessage: string | null;
}

export interface LocalMockNotificationAdapterOptions {
  /** Disable in-memory request and result history for long-running services. */
  readonly recordHistory?: boolean;
  readonly adapterId?: string;
  readonly supportedChannels?: readonly DecisionNotificationChannel[];
  readonly defaultBehavior?: LocalMockAdapterBehavior;
  readonly behaviors?: readonly LocalMockAdapterBehavior[];
  readonly extraRedactor?: (text: string) => string;
  readonly onSendStart?: (
    request: DecisionNotificationDeliveryRequest,
    context: DecisionNotificationDeliveryContext,
  ) => Promise<void> | void;
}

function waitAbortable(delayMs: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) {
    return Promise.resolve(true);
  }
  if (delayMs <= 0) {
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(false);
    }, delayMs);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function waitUntilAborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

function sanitizeResultForAudit(
  result: DecisionNotificationDeliveryResult,
  sanitizeOptions?: AdapterSanitizeOptions,
): DecisionNotificationDeliveryResult {
  // Custom handlers can return untyped data. Capture each audited field
  // once and never copy provider-controlled values into enum/boolean fields.
  const invalid = {
    outcome: "ambiguous", deliverySource: "mock", errorCode: "invalid_adapter_result",
  } as const;
  if (result?.deliverySource !== "mock") return invalid;
  if (result.outcome === "sent") {
    const { realDeliveryVerified, externalMessageId, detail } = result;
    if (realDeliveryVerified !== false || typeof externalMessageId !== "string") return invalid;
    const safeMsgId = isValidNotificationExternalMessageId(externalMessageId, "mock", sanitizeOptions)
      ? externalMessageId
      : sanitizeNotificationMetadataIdForAudit(
          externalMessageId, SAFE_NOTIFICATION_ID_PATTERN, "msg", sanitizeOptions,
        ) ?? "msg:invalid";
    const safeDetail = typeof detail === "string" ? sanitizeNotificationErrorSummary(detail, sanitizeOptions) : null;
    return {
      outcome: "sent", deliverySource: "mock", realDeliveryVerified: false,
      externalMessageId: safeMsgId,
      ...(safeDetail !== null ? { detail: safeDetail } : {}),
    };
  }
  const { outcome, errorCode, errorSummary } = result;
  if ((errorCode !== undefined && typeof errorCode !== "string") ||
      (errorSummary !== undefined && typeof errorSummary !== "string")) return invalid;
  const summary = sanitizeNotificationErrorSummary(errorSummary, sanitizeOptions);
  if (outcome === "failed") {
    const { retryable } = result;
    if (typeof retryable !== "boolean" || errorCode === undefined || errorSummary === undefined) return invalid;
    return {
      outcome, deliverySource: "mock", retryable,
      errorCode: sanitizeNotificationErrorCode(errorCode, "delivery_failed", sanitizeOptions),
      errorSummary: summary ?? "本地模拟适配器返回明确发送失败。",
    };
  }
  if (outcome !== "timeout" && outcome !== "ambiguous") return invalid;
  return {
    outcome, deliverySource: "mock",
    errorCode: sanitizeNotificationErrorCode(
      errorCode, outcome === "timeout" ? "adapter_timeout" : "delivery_outcome_ambiguous", sanitizeOptions,
    ),
    ...(summary !== null ? { errorSummary: summary } : {}),
  };
}

/**
 * Offline local mock notification adapter for V04-B2-2 verification.
 * Never performs network I/O and explicitly marks all deliveries as simulated (deliverySource: "mock",
 * realDeliveryVerified: false, externalMessageId prefixed with "mock:").
 */
export class LocalMockNotificationAdapter implements DecisionNotificationAdapter {
  readonly adapterId: string;
  readonly deliverySource = "mock" as const;
  readonly supportedChannels: readonly DecisionNotificationChannel[];

  private readonly defaultBehavior: LocalMockAdapterBehavior;
  private readonly behaviorQueue: LocalMockAdapterBehavior[];
  private readonly auditOptions: AdapterSanitizeOptions;
  private readonly onSendStart: LocalMockNotificationAdapterOptions["onSendStart"];
  private readonly recordHistory: boolean;
  private sequence = 0;
  private readonly requests: DecisionNotificationDeliveryRequest[] = [];
  private readonly attempts: LocalMockRecordedAttempt[] = [];

  constructor(options?: LocalMockNotificationAdapterOptions) {
    const sanitizeOptions = options?.extraRedactor ? { extraRedactor: options.extraRedactor } : undefined;
    // Without the caller's secret policy, retain only controlled codes, aliases and
    // redacted text in the mock audit. The worker still receives the original result.
    this.auditOptions = sanitizeOptions ?? { extraRedactor: () => "[REDACTED]" };
    const rawAdapterId = options?.adapterId !== undefined ? options.adapterId.trim() : "local_mock_adapter";
    if (!isSafeNotificationMetadataToken(rawAdapterId, SAFE_WORKER_ID_PATTERN, sanitizeOptions)) {
      throw new Error("Invalid or unsafe LocalMockNotificationAdapter adapterId.");
    }
    this.adapterId = rawAdapterId;
    if (options?.supportedChannels !== undefined) {
      if (options.supportedChannels.length === 0) {
        throw new Error("LocalMockNotificationAdapter supportedChannels must not be empty.");
      }
      for (const ch of options.supportedChannels) {
        if (!isDecisionNotificationChannel(ch)) {
          throw new Error("Invalid channel in LocalMockNotificationAdapter supportedChannels.");
        }
      }
      this.supportedChannels = [...new Set(options.supportedChannels)];
    } else {
      this.supportedChannels = [...DEFAULT_MOCK_CHANNELS];
    }
    this.defaultBehavior = options?.defaultBehavior ?? { mode: "sent" };
    this.behaviorQueue = options?.behaviors !== undefined ? [...options.behaviors] : [];
    this.recordHistory = options?.recordHistory ?? true;
    this.onSendStart = options?.onSendStart;
  }

  get recordedRequests(): readonly DecisionNotificationDeliveryRequest[] {
    return this.requests;
  }

  get recordedAttempts(): readonly LocalMockRecordedAttempt[] {
    return this.attempts;
  }

  enqueueBehavior(behavior: LocalMockAdapterBehavior): void {
    this.behaviorQueue.push(behavior);
  }

  async send(
    request: DecisionNotificationDeliveryRequest,
    context: DecisionNotificationDeliveryContext,
  ): Promise<DecisionNotificationDeliveryResult> {
    const leaseExpiresAt = context.leaseExpiresAt;
    if (!isCanonicalLeaseExpiry(leaseExpiresAt)) throw new Error("Invalid mock lease expiration.");
    this.sequence += 1;
    const seq = this.sequence;
    if (this.recordHistory) this.requests.push(request);
    const auditLeaseOwner =
      sanitizeNotificationMetadataIdForAudit(
        context.leaseOwner,
        SAFE_LEASE_OWNER_PATTERN,
        "lease",
        this.auditOptions,
      ) ?? "";

    if (!this.supportedChannels.includes(request.channel)) {
      const result: DecisionNotificationDeliveryResult = {
        outcome: "failed",
        deliverySource: "mock",
        retryable: false,
        errorCode: "unsupported_channel",
        errorSummary: "本地模拟通知适配器不支持当前通知渠道。",
      };
      if (this.recordHistory) this.attempts.push({
        sequence: seq,
        request,
        leaseOwner: auditLeaseOwner,
        leaseExpiresAt,
        aborted: context.signal.aborted,
        result,
        errorMessage: null,
      });
      return result;
    }

    // Reserve this request's behavior before any callback can yield or fail.
    const behavior = this.behaviorQueue.shift() ?? this.defaultBehavior;
    const { signal } = context;
    try {
      signal.throwIfAborted();
      if (this.onSendStart !== undefined) {
        const started = this.onSendStart(request, context);
        if (started !== undefined) {
          // A delayed start must not run the reserved behavior after abort.
          let cancel!: () => void;
          const aborted = new Promise<never>((_, reject) => {
            cancel = () => reject(signal.reason);
            if (signal.aborted) cancel();
            else signal.addEventListener("abort", cancel, { once: true });
          });
          try {
            await Promise.race([started, aborted]);
          } finally {
            signal.removeEventListener("abort", cancel);
          }
        }
        signal.throwIfAborted();
      }
      const result = await this.executeBehavior(behavior, seq, request, context);
      signal.throwIfAborted();
      if (this.recordHistory) this.attempts.push({
        sequence: seq,
        request,
        leaseOwner: auditLeaseOwner,
        leaseExpiresAt,
        aborted: context.signal.aborted,
        result: sanitizeResultForAudit(result, this.auditOptions),
        errorMessage: null,
      });
      return result;
    } catch (err: unknown) {
      if (this.recordHistory) this.attempts.push({
        sequence: seq,
        request,
        leaseOwner: auditLeaseOwner,
        leaseExpiresAt,
        aborted: context.signal.aborted,
        result: null,
        errorMessage: notificationExceptionSummary(err, this.auditOptions),
      });
      throw err;
    }
  }

  private async executeBehavior(
    behavior: LocalMockAdapterBehavior,
    seq: number,
    request: DecisionNotificationDeliveryRequest,
    context: DecisionNotificationDeliveryContext,
  ): Promise<DecisionNotificationDeliveryResult> {
    if (behavior.mode === "custom") {
      return await behavior.handler(request, context);
    }
    if (behavior.delayMs !== undefined && behavior.delayMs > 0) {
      const aborted = await waitAbortable(behavior.delayMs, context.signal);
      if (aborted) {
        return {
          outcome: "timeout",
          deliverySource: "mock",
          errorCode: "adapter_timeout",
          errorSummary: "模拟发送等待已中止，结果不明请人工核查。",
        };
      }
    }
    if (behavior.mode === "sent") {
      if (behavior.claimRealDeliveryForTest === true) {
        return {
          outcome: "sent",
          deliverySource: "mock",
          realDeliveryVerified: true,
          externalMessageId: behavior.externalMessageId ?? `real-spoof-${String(seq)}`,
          ...(behavior.detail !== undefined ? { detail: behavior.detail } : {}),
        };
      }
      return {
        outcome: "sent",
        deliverySource: "mock",
        realDeliveryVerified: false,
        externalMessageId:
          behavior.externalMessageId ?? `mock:${this.adapterId}:${String(seq)}:${request.notificationId}`,
        ...(behavior.detail !== undefined ? { detail: behavior.detail } : {}),
      };
    }
    if (behavior.mode === "failed") {
      return {
        outcome: "failed",
        deliverySource: "mock",
        retryable: behavior.retryable ?? false,
        errorCode: behavior.errorCode ?? "mock_definitive_failure",
        errorSummary: behavior.errorSummary ?? "本地模拟适配器返回明确发送失败。",
      };
    }
    if (behavior.mode === "timeout") {
      if (behavior.hangUntilAbort === true) {
        await waitUntilAborted(context.signal);
      }
      return {
        outcome: "timeout",
        deliverySource: "mock",
        errorCode: behavior.errorCode ?? "adapter_timeout",
        errorSummary: behavior.errorSummary ?? "本地模拟适配器发送超时，结果不明请人工核查。",
      };
    }
    if (behavior.mode === "throw") {
      throw new Error(behavior.errorMessage ?? "Simulated local mock adapter exception");
    }
    return {
      outcome: "ambiguous",
      deliverySource: "mock",
      errorCode: behavior.errorCode ?? "delivery_outcome_ambiguous",
      errorSummary: behavior.errorSummary ?? "本地模拟适配器返回结果不明，请人工核查。",
    };
  }
}
