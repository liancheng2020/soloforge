import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import type { SqliteStateStore } from "../stateStore.js";
import { isRecord } from "../types.js";
import {
  claimNextDecisionNotification,
  commitDecisionNotificationDeliveryOutcome,
  checkNotificationBeforeDispatch,
  computeNextNotificationScheduleWakeMs,
  notificationAttemptBinding,
  subscribeDecisionNotificationCommits,
} from "./decisionOutbox.js";
import {
  assertValidFeishuTransportMode,
  FeishuConfigError,
  validateFeishuRealDeliveryAuthorization,
} from "./feishuConfig.js";
import { buildDecisionNotificationDeliveryRequest } from "./localMockAdapter.js";
import { recoverInterruptedDecisionNotifications } from "./recovery.js";
import {
  isSafeNotificationMetadataToken,
  isValidNotificationExternalMessageId,
  notificationExceptionSummary,
  SAFE_WORKER_ID_PATTERN,
  sanitizeNotificationErrorCode,
  sanitizeNotificationErrorSummary,
  type NotificationSanitizeOptions,
} from "./sanitizer.js";
import {
  DECISION_NOTIFICATION_RECEIPT_TRANSPORT_MODES,
  isDecisionNotificationChannel,
  NOTIFICATION_DELIVERY_SOURCES,
  type ClaimDecisionNotificationResult,
  type CorruptedDecisionNotificationRecord,
  type DecisionNotificationAdapter,
  type DecisionNotificationAttemptAudit,
  type DecisionNotificationChannel,
  type DecisionNotificationDeliveryContext,
  type DecisionNotificationDeliveryRequest,
  type DecisionNotificationReceiptTransportMode,
  type DecisionNotificationRecord,
  type DecisionNotificationWorkerCycleResult,
  type DecisionNotificationWorkerHooks,
  type DecisionNotificationWorkerOptions,
  type DecisionNotificationWorkerStopOptions,
  type DecisionNotificationWorkerStopResult,
  type FeishuNotificationDispatchPolicy,
  type NormalizedDeliveryOutcome,
  type NotificationDeliverySource,
  type PreSendVerificationResult,
  type RecoverDecisionNotificationsResult,
  type SkippedIneligibleNotificationRecord,
} from "./types.js";

const DEFAULT_LEASE_DURATION_MS = 30_000;
const DEFAULT_SEND_TIMEOUT_MS = 10_000;
const DEFAULT_RETRY_DELAY_MS = 5_000;
const DEFAULT_MAX_RETRY_DELAY_MS = 60_000;
const DEFAULT_POLL_INTERVAL_MS = 250;
const DEFAULT_MAX_BATCH_SIZE = 16;
const DEFAULT_STOP_TIMEOUT_MS = 5_000;
const MAX_SCHEDULE_TIMER_MS = 2_147_000_000;

type WorkerSanitizeOptions = Omit<NotificationSanitizeOptions, "maxLength">;

// Register completion before invoking any synchronous hook or adapter. The
// caller still receives the original cycle result, including any rejection.
function completionSignal() {
  let complete: () => void;
  const done = new Promise<void>(resolve => { complete = resolve; });
  return { done, finish: () => complete() };
}

function isDeliverySource(value: unknown): value is NotificationDeliverySource {
  return (
    typeof value === "string" &&
    (NOTIFICATION_DELIVERY_SOURCES as readonly string[]).includes(value)
  );
}

function normalizeAdapterDeliveryResult(
  raw: unknown,
  expectedSource: NotificationDeliverySource,
  sanitizeOptions: WorkerSanitizeOptions,
): NormalizedDeliveryOutcome {
  if (!isRecord(raw)) {
    return {
      kind: "needs_inspection",
      deliverySource: expectedSource,
      reasonKind: "invalid_adapter_result",
      errorCode: "invalid_adapter_result",
      errorSummary: "通知适配器返回结果格式无效，已转入待核查。",
    };
  }
  const outcome = raw["outcome"];
  const reportedSource = raw["deliverySource"];
  if (!isDeliverySource(reportedSource) || reportedSource !== expectedSource) {
    const spoofedReal = expectedSource === "mock" && reportedSource === "real";
    return {
      kind: "needs_inspection",
      deliverySource: expectedSource,
      reasonKind: "invalid_adapter_result",
      errorCode: spoofedReal ? "mock_real_delivery_claim_rejected" : "invalid_adapter_result",
      errorSummary: spoofedReal
        ? "模拟通知适配器不得宣称真实送达，已转入待核查。"
        : "通知适配器返回来源与注册适配器不一致，已转入待核查。",
    };
  }

  if (outcome === "sent") {
    const realDeliveryVerified = raw["realDeliveryVerified"];
    const externalMessageId = raw["externalMessageId"];
    if (typeof realDeliveryVerified !== "boolean" || typeof externalMessageId !== "string") {
      return {
        kind: "needs_inspection",
        deliverySource: expectedSource,
        reasonKind: "invalid_adapter_result",
        errorCode: "invalid_adapter_result",
        errorSummary: "通知适配器返回成功结果缺少必要字段，已转入待核查。",
      };
    }
    if (expectedSource === "mock" && realDeliveryVerified) {
      return {
        kind: "needs_inspection",
        deliverySource: "mock",
        reasonKind: "invalid_adapter_result",
        errorCode: "mock_real_delivery_claim_rejected",
        errorSummary: "模拟通知适配器不得宣称真实送达，已转入待核查。",
      };
    }
    if (expectedSource === "real" && realDeliveryVerified) {
      return {
        kind: "needs_inspection",
        deliverySource: "real",
        reasonKind: "invalid_adapter_result",
        errorCode: "unverified_real_delivery_claim_rejected",
        errorSummary: "接口受理不得直接宣称真实送达，已转入待核查。",
      };
    }
    if (!isValidNotificationExternalMessageId(externalMessageId, expectedSource, sanitizeOptions)) {
      return {
        kind: "needs_inspection",
        deliverySource: expectedSource,
        reasonKind: "invalid_adapter_result",
        errorCode: "invalid_external_message_id",
        errorSummary: "通知适配器返回的外部消息标识异常，已转入待核查。",
      };
    }
    const rawTransport = raw["receiptTransportMode"];
    const receiptTransportMode:
      | DecisionNotificationReceiptTransportMode
      | undefined =
      typeof rawTransport === "string" &&
      (DECISION_NOTIFICATION_RECEIPT_TRANSPORT_MODES as readonly string[]).includes(rawTransport)
        ? (rawTransport as DecisionNotificationReceiptTransportMode)
        : undefined;
    const rawReceiptKind = raw["deliveryReceiptKind"];
    const deliveryReceiptKind: "simulated_mock" | "api_accepted" | undefined =
      rawReceiptKind === "simulated_mock" || rawReceiptKind === "api_accepted"
        ? rawReceiptKind
        : undefined;
    return {
      kind: "sent",
      deliverySource: expectedSource,
      realDeliveryVerified,
      externalMessageId,
      ...(receiptTransportMode !== undefined ? { receiptTransportMode } : {}),
      ...(deliveryReceiptKind !== undefined ? { deliveryReceiptKind } : {}),
    };
  }

  if (outcome === "failed") {
    const retryable = raw["retryable"];
    const errorCode = raw["errorCode"];
    const errorSummary = raw["errorSummary"];
    if (typeof retryable !== "boolean" || typeof errorCode !== "string" || typeof errorSummary !== "string") {
      return {
        kind: "needs_inspection",
        deliverySource: expectedSource,
        reasonKind: "invalid_adapter_result",
        errorCode: "invalid_adapter_result",
        errorSummary: "通知适配器返回失败结果缺少必要字段，已转入待核查。",
      };
    }
    const rawRetryAfterMs = raw["retryAfterMs"];
    const retryAfterMs =
      typeof rawRetryAfterMs === "number" && Number.isFinite(rawRetryAfterMs) && rawRetryAfterMs >= 0
        ? Math.floor(rawRetryAfterMs)
        : undefined;
    return {
      kind: "failed",
      deliverySource: expectedSource,
      retryable,
      errorCode: sanitizeNotificationErrorCode(errorCode, "delivery_failed", sanitizeOptions),
      errorSummary:
        sanitizeNotificationErrorSummary(errorSummary, sanitizeOptions) ??
        "通知发送明确失败，请返回本地工作台查看。",
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }

  if (outcome === "timeout") {
    const rawCode = typeof raw["errorCode"] === "string" ? raw["errorCode"] : undefined;
    const rawSummary = typeof raw["errorSummary"] === "string" ? raw["errorSummary"] : undefined;
    return {
      kind: "needs_inspection",
      deliverySource: expectedSource,
      reasonKind: "timeout",
      errorCode: sanitizeNotificationErrorCode(rawCode, "adapter_timeout", sanitizeOptions),
      errorSummary:
        sanitizeNotificationErrorSummary(rawSummary, sanitizeOptions) ??
        "通知发送超时，结果不明已标记待核查。",
    };
  }

  if (outcome === "ambiguous") {
    const rawCode = typeof raw["errorCode"] === "string" ? raw["errorCode"] : undefined;
    const rawSummary = typeof raw["errorSummary"] === "string" ? raw["errorSummary"] : undefined;
    return {
      kind: "needs_inspection",
      deliverySource: expectedSource,
      reasonKind: "ambiguous",
      errorCode: sanitizeNotificationErrorCode(rawCode, "delivery_outcome_ambiguous", sanitizeOptions),
      errorSummary:
        sanitizeNotificationErrorSummary(rawSummary, sanitizeOptions) ??
        "通知发送结果不明，已标记待核查，禁止盲目重发。",
    };
  }

  return {
    kind: "needs_inspection",
    deliverySource: expectedSource,
    reasonKind: "invalid_adapter_result",
    errorCode: "invalid_adapter_result",
    errorSummary: "通知适配器返回未知状态，已转入待核查。",
  };
}

/**
 * Asynchronous outbox sender worker for V04-B2-2.
 * - Consumes committed notifications strictly AFTER business transactions commit.
 * - Never holds a SQLite write transaction while invoking external adapters.
 * - Atomically claims with a unique lease, re-verifies authority and lease AFTER all awaitable hooks
 *   and synchronously invokes the adapter right after releasing the verification transaction.
 * - Persists results with active-lease CAS checks so stale leases / late writebacks never overwrite newer state.
 * - Enforces channel narrowing (worker channels must be a non-empty subset of adapter.supportedChannels).
 * - Supports single-cycle consumption (runOnce), background polling (start), and graceful stop waiting
 *   for ALL in-flight work (both background loop and standalone runOnce) while blocking new consumption.
 */
export class DecisionNotificationSenderWorker {
  readonly workerId: string;
  readonly channels: readonly DecisionNotificationChannel[];

  private readonly store: SqliteStateStore;
  private readonly adapter: DecisionNotificationAdapter;
  private readonly sanitizeOptions: WorkerSanitizeOptions;
  private readonly leaseDurationMs: number;
  private readonly sendTimeoutMs: number;
  private readonly retryDelayMs: number;
  private readonly retryBackoffFactor: number;
  private readonly maxRetryDelayMs: number;
  private readonly pollIntervalMs: number;
  private readonly maxBatchSize: number;
  private readonly recoverBeforeClaim: boolean;
  private readonly feishuDispatchPolicy: FeishuNotificationDispatchPolicy | undefined;
  private readonly now: (() => number) | undefined;
  private readonly onError: ((error: unknown) => void) | undefined;
  private readonly onRecovery: ((result: RecoverDecisionNotificationsResult) => void) | undefined;
  private readonly onCycleComplete: ((result: DecisionNotificationWorkerCycleResult) => void) | undefined;
  private readonly hooks: DecisionNotificationWorkerHooks | undefined;

  private running = false;
  private stopping = false;
  private wakeRequested = false;
  private activeStopCount = 0;
  private readonly stopDeadlines = new Map<() => void, number>();
  private loopPromise: Promise<void> | null = null;
  private activeCyclePromise: Promise<void> | null = null;
  private unsubscribeCommits: (() => void) | null = null;
  private versionTimer: ReturnType<typeof setInterval> | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private wakePollResolve: (() => void) | null = null;
  private abortActiveAttempt: ((reason: "timeout" | "stop") => void) | null = null;

  constructor(options: DecisionNotificationWorkerOptions) {
    this.store = options.store;
    this.adapter = options.adapter;
    this.sanitizeOptions = { extraRedactor: (text: string) => this.store.sanitizeText(text) };

    const candidateWorkerId =
      options.workerId !== undefined
        ? options.workerId.trim()
        : `notif-worker-${randomUUID().replace(/-/g, "").slice(0, 10)}`;
    if (!isSafeNotificationMetadataToken(candidateWorkerId, SAFE_WORKER_ID_PATTERN, this.sanitizeOptions)) {
      throw new Error("Invalid or unsafe notification workerId.");
    }
    this.workerId = candidateWorkerId;

    if (
      typeof options.adapter.adapterId !== "string" ||
      !isSafeNotificationMetadataToken(options.adapter.adapterId, SAFE_WORKER_ID_PATTERN, this.sanitizeOptions)
    ) {
      throw new Error("Invalid or unsafe notification adapterId.");
    }

    if (!isDeliverySource(options.adapter.deliverySource)) {
      throw new Error("Invalid notification adapter delivery source.");
    }
    if (options.adapter.supportedChannels.length === 0) {
      throw new Error("Notification adapter must support at least one valid channel.");
    }
    const adapterChannelSet = new Set<DecisionNotificationChannel>();
    for (const ch of options.adapter.supportedChannels) {
      if (!isDecisionNotificationChannel(ch)) {
        throw new Error("Notification adapter declared an invalid channel.");
      }
      adapterChannelSet.add(ch);
    }
    if (options.channels !== undefined) {
      if (options.channels.length === 0) {
        throw new Error("Worker channels configuration must not be empty.");
      }
      const narrowedChannels: DecisionNotificationChannel[] = [];
      const seen = new Set<DecisionNotificationChannel>();
      for (const ch of options.channels) {
        if (!isDecisionNotificationChannel(ch)) {
          throw new Error("Worker channels configuration contains an invalid channel.");
        }
        if (!adapterChannelSet.has(ch)) {
          throw new Error(
            `Worker channel "${ch}" is not supported by adapter ${options.adapter.adapterId}; worker channels can only narrow adapter.supportedChannels.`,
          );
        }
        if (!seen.has(ch)) {
          seen.add(ch);
          narrowedChannels.push(ch);
        }
      }
      this.channels = Object.freeze(narrowedChannels);
    } else {
      this.channels = Object.freeze([...adapterChannelSet]);
    }

    this.leaseDurationMs = Math.max(50, Math.floor(options.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS));
    this.sendTimeoutMs = Math.max(20, Math.floor(options.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS));
    const baseDelay = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    if (!Number.isFinite(baseDelay) || baseDelay < 0) throw new Error("Invalid notification retryDelayMs.");
    const rawBackoffFactor = options.retryBackoffFactor ?? 1;
    if (!Number.isFinite(rawBackoffFactor) || rawBackoffFactor < 1) {
      throw new Error(`Invalid notification retryBackoffFactor: ${String(rawBackoffFactor)}.`);
    }
    this.retryBackoffFactor = rawBackoffFactor;
    const rawMaxRetryDelayMs = options.maxRetryDelayMs ?? Math.max(baseDelay, DEFAULT_MAX_RETRY_DELAY_MS);
    if (!Number.isFinite(rawMaxRetryDelayMs) || rawMaxRetryDelayMs < 0) {
      throw new Error(`Invalid notification maxRetryDelayMs: ${String(rawMaxRetryDelayMs)}.`);
    }
    this.maxRetryDelayMs = Math.floor(rawMaxRetryDelayMs);
    this.retryDelayMs = Math.min(Math.floor(baseDelay), this.maxRetryDelayMs);
    const interval = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    const batch = options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE;
    if (!Number.isFinite(interval) || interval <= 0 || !Number.isSafeInteger(batch) || batch < 1) {
      throw new Error("Invalid notification poll interval or batch size.");
    }
    this.pollIntervalMs = Math.min(MAX_SCHEDULE_TIMER_MS, Math.max(10, Math.floor(interval)));
    this.maxBatchSize = batch;
    this.recoverBeforeClaim = options.recoverBeforeClaim === true;
    if (options.feishuDispatchPolicy !== undefined) {
      const validatedMode = assertValidFeishuTransportMode(options.feishuDispatchPolicy.transportMode);
      if (validatedMode === "authorized_real") {
        if (
          options.feishuDispatchPolicy.realDeliveryAuthorization === undefined ||
          options.feishuDispatchPolicy.realDeliveryAuthorization === null
        ) {
          throw new FeishuConfigError(
            400,
            "real_delivery_authorization_required",
            "authorized_real 通知派发器必须提供受作用域约束的真实发送授权。",
          );
        }
        const validatedAuth = validateFeishuRealDeliveryAuthorization(
          options.feishuDispatchPolicy.realDeliveryAuthorization,
        );
        this.feishuDispatchPolicy = Object.freeze({
          transportMode: validatedMode,
          realDeliveryAuthorization: validatedAuth,
        });
      } else {
        this.feishuDispatchPolicy = Object.freeze({
          transportMode: validatedMode,
          realDeliveryAuthorization: null,
        });
      }
    } else {
      this.feishuDispatchPolicy = undefined;
    }
    this.now = options.now;
    this.onError = options.onError;
    this.onRecovery = options.onRecovery;
    this.onCycleComplete = options.onCycleComplete;
    this.hooks = options.hooks;
  }

  private expectedDeliverySourceFor(channel: DecisionNotificationChannel): NotificationDeliverySource {
    if (this.adapter.resolveDeliverySource !== undefined) {
      const resolved = this.adapter.resolveDeliverySource(channel);
      if (isDeliverySource(resolved)) {
        return resolved;
      }
    }
    return this.adapter.deliverySource;
  }

  get isRunning(): boolean {
    return this.running;
  }

  get isStopping(): boolean {
    return this.stopping;
  }

  get hasInFlightCycle(): boolean {
    return this.activeCyclePromise !== null;
  }

  get hasPendingTimer(): boolean {
    return this.pollTimer !== null || this.versionTimer !== null;
  }

  get isIdleWaiting(): boolean {
    return this.running && this.activeCyclePromise === null && this.wakePollResolve !== null;
  }

  private computeRetryDelayMs(attemptCount: number): number {
    if (this.retryDelayMs <= 0) {
      return 0;
    }
    if (this.retryBackoffFactor <= 1) {
      return this.retryDelayMs;
    }
    const exponent = Math.max(0, attemptCount - 1);
    const scaled = Math.floor(this.retryDelayMs * Math.pow(this.retryBackoffFactor, exponent));
    if (!Number.isFinite(scaled) || scaled > this.maxRetryDelayMs) {
      return this.maxRetryDelayMs;
    }
    return Math.max(this.retryDelayMs, scaled);
  }

  // A blocked event loop can run promise continuations before overdue
  // timers. Each concurrent stop keeps its own deadline and result.
  private checkStopDeadlines(): void {
    for (const [expire, deadline] of this.stopDeadlines) {
      if (performance.now() >= deadline) expire();
    }
  }

  private maybeClearStopping(): void {
    if (this.activeStopCount === 0 && this.loopPromise === null && this.activeCyclePromise === null) {
      this.stopping = false;
    }
  }

  // data_version changes only for commits made through another SQLite connection.
  // Sample before the first scan, including while waiting for a distant lease/retry.
  private watchOtherConnections(): void {
    if (this.store.dbPath === ":memory:") return;
    const readVersion = () => this.store.withReadConnection(db =>
      db.prepare("PRAGMA data_version").get()?.["data_version"]);
    let version = readVersion();
    this.versionTimer = setInterval(() => {
      if (this.stopping || this.store.isClosed()) {
        this.wakeSleepWaiter();
        return;
      }
      try {
        const current = readVersion();
        if (current === version) return;
        version = current;
        this.wake();
      } catch (err: unknown) {
        this.onError?.(err);
      }
    }, this.pollIntervalMs);
    this.versionTimer.unref();
  }

  private stopWatchingCommits(): void {
    this.unsubscribeCommits?.();
    this.unsubscribeCommits = null;
    if (this.versionTimer !== null) clearInterval(this.versionTimer);
    this.versionTimer = null;
  }

  /**
   * Starts the background scheduling loop. Idempotent if already running.
   * Rejects if the worker is currently stopping.
   */
  start(): void {
    if (this.stopping || this.activeStopCount > 0) {
      throw new Error("DecisionNotificationSenderWorker is stopping and cannot start until stop completes.");
    }
    if (this.running) {
      return;
    }
    if (this.store.notificationSchemaInvalid) {
      this.onError?.(new Error("notification_schema_invalid: 通知表缺列，已暂停通知。请修复后重启，本地裁决仍可用。"));
      return;
    }
    // Same-connection commits never advance PRAGMA data_version.
    this.unsubscribeCommits = subscribeDecisionNotificationCommits(this.store, () => this.wake());
    try {
      this.watchOtherConnections();
    } catch (error) {
      this.stopWatchingCommits();
      throw error;
    }
    this.running = true;
    const loop = completionSignal();
    this.loopPromise = loop.done;
    void this.runBackgroundLoop().finally(() => {
      this.stopWatchingCommits();
      this.running = false;
      this.wakeRequested = false;
      this.clearPollTimer();
      this.loopPromise = null;
      loop.finish();
      this.maybeClearStopping();
    });
  }

  private wakeSleepWaiter(): void {
    if (this.wakePollResolve !== null) {
      const resolve = this.wakePollResolve;
      this.clearPollTimer();
      resolve();
    }
  }

  /**
   * Wakes an idle or in-flight background loop so newly committed notifications or schedule changes
   * are checked without missing wakes or re-entering an active cycle. Coalesces repeated calls.
   */
  wake(): void {
    if (this.stopping || this.activeStopCount > 0) {
      return;
    }
    this.wakeRequested = true;
    this.wakeSleepWaiter();
  }

  /**
   * Gracefully stops the worker, refusing new consumption while stopping and waiting for ALL
   * in-flight tasks (both background loop AND any standalone runOnce cycle, including DB writeback)
   * to settle before returning stopped: true.
   */
  async stop(options?: DecisionNotificationWorkerStopOptions): Promise<DecisionNotificationWorkerStopResult> {
    const wasRunning = this.running || this.loopPromise !== null;
    const waitedForInFlight = this.activeCyclePromise !== null;
    let abortedInFlight = false;
    let timedOut = false;

    this.activeStopCount += 1;
    this.stopping = true;
    this.stopWatchingCommits();
    this.wakeRequested = false;
    this.wakeSleepWaiter();

    if (options?.abortInFlight === true && this.abortActiveAttempt !== null) {
      this.abortActiveAttempt("stop");
      abortedInFlight = true;
    }

    const waitForAllPending = async (): Promise<void> => {
      while (this.loopPromise !== null || this.activeCyclePromise !== null) {
        const pending: Promise<unknown>[] = [];
        if (this.loopPromise !== null) {
          pending.push(this.loopPromise);
        }
        if (this.activeCyclePromise !== null) {
          pending.push(this.activeCyclePromise);
        }
        await Promise.allSettled(pending);
      }
    };

    if (this.loopPromise === null && this.activeCyclePromise === null) {
      this.running = false;
      this.clearPollTimer();
      this.activeStopCount -= 1;
      this.maybeClearStopping();
      return {
        stopped: true,
        wasRunning,
        waitedForInFlight,
        abortedInFlight,
        timedOut,
      };
    }

    const timeoutMs = Math.max(0, Math.floor(options?.timeoutMs ?? DEFAULT_STOP_TIMEOUT_MS));
    const deadline = performance.now() + timeoutMs;
    let resolveTimeout!: (settled: boolean) => void;
    const timeout = new Promise<boolean>(resolve => { resolveTimeout = resolve; });
    const expire = (): void => {
      if (timedOut) return;
      timedOut = true;
      resolveTimeout(false);
      if (this.abortActiveAttempt !== null) {
        this.abortActiveAttempt("timeout");
        abortedInFlight = true;
      }
    };
    this.stopDeadlines.set(expire, deadline);
    const stopTimer = setTimeout(expire, timeoutMs);
    try {
      const settled = await Promise.race([waitForAllPending().then(() => true), timeout]);
      if (performance.now() >= deadline) expire();
      return {
        stopped: settled && !timedOut,
        wasRunning,
        waitedForInFlight,
        abortedInFlight,
        timedOut,
      };
    } finally {
      this.stopDeadlines.delete(expire);
      clearTimeout(stopTimer);
      this.clearPollTimer();
      this.activeStopCount -= 1;
      this.maybeClearStopping();
    }
  }

  /**
   * Waits up to timeoutMs for any still-unwinding background loop or aborted attempt writeback
   * to settle cleanly before closing SQLite.
   */
  async waitForDrain(timeoutMs = 1_000): Promise<boolean> {
    if (this.loopPromise === null && this.activeCyclePromise === null) {
      return true;
    }
    const clamped = Math.max(0, Math.floor(timeoutMs));
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const allSettled = (async (): Promise<boolean> => {
        while (this.loopPromise !== null || this.activeCyclePromise !== null) {
          const pending: Promise<unknown>[] = [];
          if (this.loopPromise !== null) pending.push(this.loopPromise);
          if (this.activeCyclePromise !== null) pending.push(this.activeCyclePromise);
          await Promise.allSettled(pending);
        }
        return true;
      })();
      return await Promise.race([
        allSettled,
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), clamped);
        }),
      ]);
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
  }

  /**
   * Consumes up to maxBatchSize eligible notifications in a single cycle.
   * Rejects immediately if stopping, if another cycle is active, or if holding a SQLite transaction.
   */
  async runOnce(options?: { readonly maxBatchSize?: number }): Promise<DecisionNotificationWorkerCycleResult> {
    if (this.stopping || this.activeStopCount > 0) {
      throw new Error("DecisionNotificationSenderWorker is stopping; refusing to consume new notifications.");
    }
    if (this.store.isInTransaction()) {
      throw new Error("DecisionNotificationSenderWorker.runOnce cannot run inside an active SQLite transaction.");
    }
    if (this.activeCyclePromise !== null) {
      throw new Error("DecisionNotificationSenderWorker already has an active cycle in progress.");
    }
    const limit = Math.max(1, Math.floor(options?.maxBatchSize ?? this.maxBatchSize));
    try {
      return (await this.runCycleInternal(limit)).cycle;
    } finally {
      // A manual cycle can replace a distant retry without enqueueing a new row.
      if (this.isIdleWaiting) this.wake();
    }
  }

  private async runCycleInternal(maxBatchSize: number): Promise<{
    readonly cycle: DecisionNotificationWorkerCycleResult;
    readonly recovery: RecoverDecisionNotificationsResult | null;
  }> {
    const cycleSignal = completionSignal();
    this.activeCyclePromise = cycleSignal.done;
    try {
      let recovery: RecoverDecisionNotificationsResult | null = null;
      if (this.recoverBeforeClaim && !this.stopping && !this.store.isClosed()) {
        recovery = recoverInterruptedDecisionNotifications(this.store, {
          channels: this.channels,
          ...(this.now !== undefined ? { now: this.now } : {}),
        });
        if (this.onRecovery !== undefined) {
          try {
            this.onRecovery(recovery);
          } catch (err: unknown) {
            this.onError?.(err);
          }
        }
      }
      const cycle = await this.executeCycle(maxBatchSize);
      if (this.onCycleComplete !== undefined) {
        try {
          this.onCycleComplete(cycle);
        } catch (err: unknown) {
          this.onError?.(err);
        }
      }
      return { cycle, recovery };
    } finally {
      this.activeCyclePromise = null;
      cycleSignal.finish();
      this.maybeClearStopping();
    }
  }

  private async runBackgroundLoop(): Promise<void> {
    while (!this.stopping) {
      if (this.activeCyclePromise !== null) {
        await this.activeCyclePromise;
        continue;
      }
      if (this.store.isClosed()) {
        break;
      }
      this.wakeRequested = false;
      let lastCycle: DecisionNotificationWorkerCycleResult | null = null;
      let lastRecovery: RecoverDecisionNotificationsResult | null = null;
      let hadError = false;
      let deferredForTransaction = false;
      try {
        if (this.store.isInTransaction()) {
          deferredForTransaction = true;
        } else {
          const pass = await this.runCycleInternal(this.maxBatchSize);
          lastCycle = pass.cycle;
          lastRecovery = pass.recovery;
        }
      } catch (err: unknown) {
        hadError = true;
        this.onError?.(err);
      }
      if (this.stopping || this.store.isClosed()) {
        break;
      }
      if (this.wakeRequested || (lastCycle !== null && lastCycle.claimedCount >= this.maxBatchSize)) {
        // A synchronous mock can finish every send in microtasks. Give HTTP,
        // shutdown signals and timers a turn before taking another batch.
        await yieldToEventLoop();
        continue;
      }
      if (hadError || deferredForTransaction) {
        await this.waitForNextScheduleOrWake(this.pollIntervalMs);
        continue;
      }
      const skipIds = new Set<string>();
      if (lastCycle !== null) {
        for (const item of lastCycle.skippedCorrupted) {
          if (item.notificationId !== null) {
            skipIds.add(item.notificationId);
          }
        }
        for (const item of lastCycle.skippedIneligible) {
          skipIds.add(item.notificationId);
        }
      }
      if (lastRecovery !== null) {
        for (const item of lastRecovery.isolated) {
          if (item.notificationId !== null) {
            skipIds.add(item.notificationId);
          }
        }
      }
      let nextDelayMs: number | null = null;
      try {
        const nextWake = computeNextNotificationScheduleWakeMs(this.store, {
          channels: this.channels,
          includeSendingLeases: this.recoverBeforeClaim,
          skipNotificationIds: skipIds,
          ...(this.now !== undefined ? { now: this.now } : {}),
        });
        if (nextWake.nextWakeAtMs !== null) {
          const rawDelta = nextWake.nextWakeAtMs - nextWake.nowMs;
          nextDelayMs = rawDelta <= 0 ? 1 : Math.min(MAX_SCHEDULE_TIMER_MS, rawDelta + 1);
        }
      } catch (err: unknown) {
        this.onError?.(err);
        nextDelayMs = this.pollIntervalMs;
      }
      if (this.stopping || this.store.isClosed()) {
        break;
      }
      if (this.wakeRequested) {
        continue;
      }
      await this.waitForNextScheduleOrWake(nextDelayMs);
    }
  }

  private clearPollTimer(): void {
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    this.wakePollResolve = null;
  }

  private waitForNextScheduleOrWake(delayMs: number | null): Promise<void> {
    if (this.stopping || this.wakeRequested) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.wakePollResolve = resolve;
      if (delayMs !== null) {
        const clampedDelay = Math.max(1, Math.min(MAX_SCHEDULE_TIMER_MS, Math.floor(delayMs)));
        this.pollTimer = setTimeout(() => {
          this.pollTimer = null;
          this.wakePollResolve = null;
          resolve();
        }, clampedDelay);
      }
    });
  }

  private async executeCycle(maxBatchSize: number): Promise<DecisionNotificationWorkerCycleResult> {
    let claimedCount = 0;
    let sentCount = 0;
    let failedCount = 0;
    let retryScheduledCount = 0;
    let needsInspectionCount = 0;
    let invalidatedCount = 0;
    let rejectedWritebackCount = 0;

    const skippedCorruptedByKey = new Map<string, CorruptedDecisionNotificationRecord>();
    const skippedIneligibleById = new Map<string, SkippedIneligibleNotificationRecord>();
    const skippedIds = new Set<string>();
    const invalidatedIds = new Set<string>();
    const attempts: DecisionNotificationAttemptAudit[] = [];

    for (let i = 0; i < maxBatchSize; i += 1) {
      if (this.stopping) {
        break;
      }
      if (this.store.isInTransaction()) {
        throw new Error("Refusing to claim notification while holding an active SQLite transaction.");
      }
      const claim = claimNextDecisionNotification(this.store, {
        skipNotificationIds: skippedIds,
        workerId: this.workerId,
        channels: this.channels,
        leaseDurationMs: this.leaseDurationMs,
        requireFeishuBinding: this.adapter.requiresFeishuBinding === true,
        ...(this.feishuDispatchPolicy !== undefined ? { feishuDispatchPolicy: this.feishuDispatchPolicy } : {}),
        ...(this.now !== undefined ? { now: this.now } : {}),
      });
      for (const item of claim.skippedCorrupted) {
        const key = `${String(item.notificationId)}:${item.failureCode}:${item.reason}`;
        skippedCorruptedByKey.set(key, item);
      }
      for (const item of claim.skippedIneligible) {
        skippedIds.add(item.notificationId);
        skippedIneligibleById.set(item.notificationId, item);
      }
      for (const id of claim.invalidatedNotificationIds) {
        if (!invalidatedIds.has(id)) {
          invalidatedIds.add(id);
          invalidatedCount += 1;
        }
      }
      if (claim.claimed === null || claim.leaseOwner === null || !claim.previousSchedule) {
        break;
      }
      claimedCount += 1;

      const claimed = claim.claimed;
      const leaseOwner = claim.leaseOwner;
      let attemptAudit: DecisionNotificationAttemptAudit;
      try {
        attemptAudit = await this.deliverClaimedNotification(claimed, leaseOwner, claim.previousSchedule);
      } finally {
        this.abortActiveAttempt = null;
      }
      attempts.push(attemptAudit);

      if (!attemptAudit.writebackCommitted && attemptAudit.writebackRejectedReason !== null) {
        rejectedWritebackCount += 1;
      } else if (attemptAudit.finalStatus === "sent") {
        sentCount += 1;
      } else if (attemptAudit.finalStatus === "failed") {
        failedCount += 1;
      } else if (attemptAudit.finalStatus === "retry_scheduled") {
        retryScheduledCount += 1;
      } else if (attemptAudit.finalStatus === "needs_inspection") {
        needsInspectionCount += 1;
      } else if (attemptAudit.finalStatus === "invalidated") {
        if (!invalidatedIds.has(claimed.notificationId)) {
          invalidatedIds.add(claimed.notificationId);
          invalidatedCount += 1;
        }
      }
    }

    return {
      claimedCount,
      sentCount,
      failedCount,
      retryScheduledCount,
      needsInspectionCount,
      invalidatedCount,
      rejectedWritebackCount,
      skippedCorrupted: [...skippedCorruptedByKey.values()],
      skippedIneligible: [...skippedIneligibleById.values()],
      attempts,
    };
  }

  private buildIneligibleAttemptAudit(
    claimed: DecisionNotificationRecord,
    leaseOwner: string,
    preSend: Exclude<PreSendVerificationResult, { readonly eligible: true }>,
    adapterInvoked = false,
  ): DecisionNotificationAttemptAudit {
    const finalStatus = "notification" in preSend ? preSend.notification.status : null;
    return {
      notificationId: claimed.notificationId,
      decisionId: claimed.decisionId,
      dedupKey: claimed.dedupKey,
      leaseOwner,
      attemptNumber: claimed.attemptCount,
      adapterInvoked,
      deliverySource: this.expectedDeliverySourceFor(claimed.channel),
      realDeliveryVerified: false,
      preSendOutcome: preSend.outcome,
      finalStatus,
      writebackCommitted: finalStatus !== null,
      writebackRejectedReason:
        preSend.outcome === "lease_expired"
          ? "lease_expired"
          : preSend.outcome === "lease_lost"
            ? "lease_mismatch"
            : null,
      errorCode:
        preSend.outcome === "rejected_needs_inspection"
          ? (preSend.notification.lastErrorCode ?? "pre_send_verification_failed")
          : preSend.outcome === "rejected_binding_mismatch"
            ? (preSend.notification.lastErrorCode ?? "feishu_binding_mismatch")
            : null,
    };
  }

  private async deliverClaimedNotification(
    claimed: DecisionNotificationRecord,
    leaseOwner: string,
    previousSchedule: NonNullable<ClaimDecisionNotificationResult["previousSchedule"]>,
  ): Promise<DecisionNotificationAttemptAudit> {
    // Bind both checks and the writeback to the immutable claim, not to a
    // mutable hook argument or a subsequent read of the outbox.
    if (claimed.leaseExpiresAt === null) throw new Error("Missing notification lease deadline.");
    const expectedSource = this.expectedDeliverySourceFor(claimed.channel);
    const binding = {
      notificationId: claimed.notificationId,
      leaseOwner,
      expectedChannel: claimed.channel,
      expectedAttemptBinding: notificationAttemptBinding(claimed).toString("hex"),
      expectedLeaseExpiresAt: claimed.leaseExpiresAt,
      requireFeishuBinding: this.adapter.requiresFeishuBinding === true,
      ...(this.feishuDispatchPolicy !== undefined ? { feishuDispatchPolicy: this.feishuDispatchPolicy } : {}),
      ...(this.now !== undefined ? { now: this.now } : {}),
    };
    let interrupted = false;
    const interruption = completionSignal();
    this.abortActiveAttempt = reason => {
      interrupted = true;
      if (reason === "timeout") interruption.finish();
    };
    try {
      if (this.hooks?.afterClaim !== undefined) {
        await Promise.race([this.hooks.afterClaim(claimed), interruption.done]);
        this.checkStopDeadlines();
      }
      if (!interrupted && this.hooks?.beforeAdapterSend !== undefined) {
        const checked = checkNotificationBeforeDispatch(this.store, binding);
        if (!checked.eligible) {
          return this.buildIneligibleAttemptAudit(claimed, leaseOwner, checked);
        }
        this.checkStopDeadlines();
        if (!interrupted) {
          await Promise.race([this.hooks.beforeAdapterSend(checked.notification), interruption.done]);
          this.checkStopDeadlines();
        }
      }
    } catch (error: unknown) {
      // A cancelled hook may itself reject while unwinding. No adapter has
      // run, so release only our still-valid claim and propagate the error.
      this.checkStopDeadlines();
      if (interrupted && !this.store.isClosed()) {
        checkNotificationBeforeDispatch(this.store, binding, previousSchedule);
      }
      throw error;
    }

    if (this.store.isClosed()) {
      return {
        notificationId: claimed.notificationId,
        decisionId: claimed.decisionId,
        dedupKey: claimed.dedupKey,
        leaseOwner,
        attemptNumber: claimed.attemptCount,
        adapterInvoked: false,
        deliverySource: expectedSource,
        realDeliveryVerified: false,
        preSendOutcome: "lease_lost",
        finalStatus: null,
        writebackCommitted: false,
        writebackRejectedReason: null,
        errorCode: "store_closed",
      };
    }

    // No await between this transaction and the synchronous call to send.
    const preSend = checkNotificationBeforeDispatch(
      this.store, binding, interrupted ? previousSchedule : undefined,
    );
    if (!preSend.eligible) {
      return this.buildIneligibleAttemptAudit(claimed, leaseOwner, preSend);
    }

    const verified = preSend.notification;
    // Resolve each route independently. A composite's top-level source cannot authorize an external call.
    const unauthorizedRoute = expectedSource === "real" && (
      verified.channel !== "feishu" ||
      this.feishuDispatchPolicy?.transportMode !== "authorized_real" ||
      verified.targetBinding?.enqueuedTransportMode !== "authorized_real"
    );
    if (unauthorizedRoute || !this.channels.includes(verified.channel) || !this.adapter.supportedChannels.includes(verified.channel)) {
      const unsupportedCommit = commitDecisionNotificationDeliveryOutcome(this.store, {
        ...binding,
        outcome: {
          kind: "needs_inspection",
          deliverySource: expectedSource,
          reasonKind: "invalid_adapter_result",
          errorCode: unauthorizedRoute ? "feishu_real_delivery_unauthorized" : "unsupported_channel",
          errorSummary: unauthorizedRoute
            ? "真实发送路由与入队模式或当前授权不符，已阻止调用并转入待核查。"
            : "通知渠道超出当前适配器支持范围，已转入待核查。",
        },
      });
      return {
        notificationId: verified.notificationId,
        decisionId: verified.decisionId,
        dedupKey: verified.dedupKey,
        leaseOwner,
        attemptNumber: verified.attemptCount,
        adapterInvoked: false,
        deliverySource: expectedSource,
        realDeliveryVerified: false,
        preSendOutcome: "rejected_needs_inspection",
        finalStatus: unsupportedCommit.finalStatus,
        writebackCommitted: unsupportedCommit.committed,
        writebackRejectedReason: unsupportedCommit.rejectedReason,
        errorCode: unsupportedCommit.notification?.lastErrorCode ?? "unsupported_channel",
      };
    }

    const deliveryRequest = buildDecisionNotificationDeliveryRequest(verified, this.sanitizeOptions);
    if (this.store.isInTransaction()) {
      throw new Error("Refusing to invoke notification adapter while holding an active SQLite transaction.");
    }

    // BEGIN IMMEDIATE may have blocked past a stop deadline without giving
    // its timer a turn. Keep cancellation live until the actual handoff.
    this.checkStopDeadlines();
    if (interrupted) {
      if (this.store.isClosed()) {
        return {
          notificationId: claimed.notificationId,
          decisionId: claimed.decisionId,
          dedupKey: claimed.dedupKey,
          leaseOwner,
          attemptNumber: claimed.attemptCount,
          adapterInvoked: false,
          deliverySource: expectedSource,
          realDeliveryVerified: false,
          preSendOutcome: "lease_lost",
          finalStatus: null,
          writebackCommitted: false,
          writebackRejectedReason: null,
          errorCode: "store_closed",
        };
      }
      const released = checkNotificationBeforeDispatch(this.store, binding, previousSchedule);
      if (released.eligible) throw new Error("Interrupted notification claim was not released.");
      return this.buildIneligibleAttemptAudit(claimed, leaseOwner, released);
    }

    let prePostBlocked: Exclude<PreSendVerificationResult, { readonly eligible: true }> | null = null;
    const verifyBeforeExternalPost: NonNullable<DecisionNotificationDeliveryContext["verifyBeforeExternalPost"]> = () => {
      if (this.store.isClosed()) return { eligible: false };
      const recheck = checkNotificationBeforeDispatch(this.store, binding);
      // Keep the record and rejection details inside the Worker, including any committed invalidation.
      if (!recheck.eligible) prePostBlocked = recheck;
      return { eligible: recheck.eligible };
    };

    const normalizedOutcome = await this.invokeAdapterWithTimeout(
      deliveryRequest,
      expectedSource,
      {
        leaseOwner,
        leaseExpiresAt: binding.expectedLeaseExpiresAt,
      },
      interruption,
      verifyBeforeExternalPost,
    );

    if (this.hooks?.afterAdapterSend !== undefined) {
      this.abortActiveAttempt = interruption.finish;
      await Promise.race([this.hooks.afterAdapterSend(verified, normalizedOutcome), interruption.done]);
    }

    if (prePostBlocked !== null) {
      return this.buildIneligibleAttemptAudit(verified, leaseOwner, prePostBlocked, true);
    }

    if (this.store.isClosed()) {
      return {
        notificationId: verified.notificationId,
        decisionId: verified.decisionId,
        dedupKey: verified.dedupKey,
        leaseOwner,
        attemptNumber: verified.attemptCount,
        adapterInvoked: true,
        deliverySource: normalizedOutcome.deliverySource,
        realDeliveryVerified: false,
        preSendOutcome: "ready",
        finalStatus: null,
        writebackCommitted: false,
        writebackRejectedReason: null,
        errorCode: "store_closed",
      };
    }

    const baseRetryDelayMs = this.computeRetryDelayMs(verified.attemptCount);
    const effectiveRetryDelayMs =
      normalizedOutcome.kind === "failed" && normalizedOutcome.retryAfterMs !== undefined
        ? Math.max(baseRetryDelayMs, Math.min(MAX_SCHEDULE_TIMER_MS, normalizedOutcome.retryAfterMs))
        : baseRetryDelayMs;

    const commit = commitDecisionNotificationDeliveryOutcome(this.store, {
      ...binding,
      outcome: normalizedOutcome,
      retryDelayMs: effectiveRetryDelayMs,
    });

    return {
      notificationId: verified.notificationId,
      decisionId: verified.decisionId,
      dedupKey: verified.dedupKey,
      leaseOwner,
      attemptNumber: verified.attemptCount,
      adapterInvoked: true,
      deliverySource: normalizedOutcome.deliverySource,
      realDeliveryVerified:
        commit.committed &&
        commit.finalStatus === "sent" &&
        normalizedOutcome.kind === "sent" &&
        normalizedOutcome.realDeliveryVerified,
      preSendOutcome: "ready",
      finalStatus: commit.finalStatus,
      writebackCommitted: commit.committed,
      writebackRejectedReason: commit.rejectedReason,
      errorCode: commit.notification?.lastErrorCode ?? null,
    };
  }

  private async invokeAdapterWithTimeout(
    request: DecisionNotificationDeliveryRequest,
    expectedSource: NotificationDeliverySource,
    lease: { readonly leaseOwner: string; readonly leaseExpiresAt: string },
    interruption: ReturnType<typeof completionSignal>,
    verifyBeforeExternalPost: NonNullable<DecisionNotificationDeliveryContext["verifyBeforeExternalPost"]>,
  ): Promise<NormalizedDeliveryOutcome> {
    const abortController = new AbortController();
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    let timedOut = false;
    const abortAttempt = (reason: "timeout" | "stop"): void => {
      if (abortController.signal.aborted) return;
      timedOut = reason === "timeout";
      // A signal alone cannot settle a non-cooperative adapter. End the wait
      // independently and keep any late response out of the writeback path.
      interruption.finish();
      abortController.abort();
    };
    this.abortActiveAttempt = abortAttempt;

    const deadline = performance.now() + this.sendTimeoutMs;
    const checkDeadline = (): void => {
      this.checkStopDeadlines();
      if (performance.now() >= deadline) abortAttempt("timeout");
      abortController.signal.throwIfAborted();
    };
    const context: DecisionNotificationDeliveryContext = Object.freeze({
      signal: abortController.signal,
      leaseOwner: lease.leaseOwner,
      leaseExpiresAt: lease.leaseExpiresAt,
      verifyBeforeExternalPost: () => {
        // Synchronous SQLite lock contention can delay both timeout and stop timers.
        checkDeadline();
        const result = verifyBeforeExternalPost();
        checkDeadline();
        return result;
      },
    });

    try {
      timeoutHandle = setTimeout(() => abortAttempt("timeout"), this.sendTimeoutMs);

      // A synchronous adapter or microtask can keep the timer from firing.
      // Promise.race observes late rejections even after a timeout wins.
      const sendPromise = this.adapter.send(request, context);
      const rawResult = await Promise.race([sendPromise, interruption.done]);
      // An abort listener's response is not proof of delivery or a definitive failure.
      checkDeadline();
      return normalizeAdapterDeliveryResult(rawResult, expectedSource, this.sanitizeOptions);
    } catch (err: unknown) {
      this.checkStopDeadlines();
      if (performance.now() >= deadline) abortAttempt("timeout");
      if (abortController.signal.aborted) {
        return {
          kind: "needs_inspection",
          deliverySource: expectedSource,
          reasonKind: timedOut ? "timeout" : "ambiguous",
          errorCode: timedOut ? "adapter_timeout" : "adapter_aborted",
          errorSummary: timedOut
            ? "通知发送超时，结果不明已标记待核查，禁止盲目重发。"
            : "通知发送已中止，结果不明已标记待核查，禁止盲目重发。",
        };
      }
      return {
        kind: "needs_inspection",
        deliverySource: expectedSource,
        reasonKind: "exception",
        errorCode: "adapter_exception",
        errorSummary: notificationExceptionSummary(err, this.sanitizeOptions),
      };
    } finally {
      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle);
      }
      if (this.abortActiveAttempt === abortAttempt) {
        this.abortActiveAttempt = null;
      }
    }
  }
}
