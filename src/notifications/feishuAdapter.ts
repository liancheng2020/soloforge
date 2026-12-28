import { createHash } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { decisionOptionDisplayLabel } from "../../shared/contracts/review.js";
import type { FeishuTransportMode } from "../../shared/contracts/feishuNotification.js";
import { redactText } from "../redaction.js";
import { isRecord } from "../types.js";
import {
  assertValidFeishuTransportMode,
  FeishuConfigError,
  matchesFeishuRealDeliveryAuthorization,
  resolveFeishuCredentials,
  validateFeishuRealDeliveryAuthorization,
  validateFeishuRecipient,
  validateFeishuTargetChatId,
  type FeishuBindingConsistencyResult,
  type FeishuNotificationTargetBindingSnapshot,
  type FeishuRealDeliveryAuthorization,
  type ValidatedFeishuRealDeliveryAuthorization,
} from "./feishuConfig.js";
import {
  DECISION_NOTIFICATION_ACTION_HINT,
  isSafeNotificationMetadataToken,
  SAFE_EXTERNAL_MESSAGE_ID_PATTERN,
  SAFE_WORKER_ID_PATTERN,
  sanitizeNotificationErrorSummary,
  sanitizeNotificationText,
} from "./sanitizer.js";
import type {
  DecisionNotificationAdapter,
  DecisionNotificationChannel,
  DecisionNotificationDeliveryContext,
  DecisionNotificationDeliveryRequest,
  DecisionNotificationDeliveryResult,
  NotificationDeliverySource,
} from "./types.js";

const DEFAULT_FEISHU_API_BASE_URL = "https://open.feishu.cn";
const ALLOWED_REAL_FEISHU_ORIGINS = new Set<string>([
  "https://open.feishu.cn",
  "https://open.larksuite.com",
]);
const LOOPBACK_HOSTS = new Set<string>(["127.0.0.1", "localhost", "::1", "[::1]"]);
const DEFAULT_FEISHU_REQUEST_TIMEOUT_MS = 8_000;
const DEFAULT_MAX_FEISHU_RESPONSE_BYTES = 64 * 1024;
const MIN_FEISHU_RESPONSE_BYTES = 256;
const MAX_FEISHU_RESPONSE_BYTES_LIMIT = 1024 * 1024;
const FEISHU_RETRYABLE_API_CODES = new Set<number>([99991400, 1254607, 1061006, 230020]);
const SAFE_FEISHU_RAW_MESSAGE_ID_PATTERN = /^[A-Za-z0-9._-]{4,96}$/;

class FeishuRedirectBlockedError extends Error {
  constructor(readonly status: number) {
    super(`Blocked unapproved HTTP redirect (${String(status)}).`);
    this.name = "FeishuRedirectBlockedError";
  }
}

class FeishuResponseTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`Feishu response exceeded max size limit (${String(maxBytes)} bytes).`);
    this.name = "FeishuResponseTooLargeError";
  }
}

export interface FeishuNotificationAdapterOptions {
  readonly adapterId?: string;
  readonly transportMode?: FeishuTransportMode;
  /** Explicit opt-in required when transportMode === 'authorized_real'; defaults to false. */
  readonly authorizeRealDelivery?: boolean;
  /** Required authorization scope binding project/chat/recipient/version when transportMode === 'authorized_real'. */
  readonly realDeliveryAuthorization?: FeishuRealDeliveryAuthorization | ValidatedFeishuRealDeliveryAuthorization | null;
  /** Required loopback URL for local_simulator; optional official origin for authorized_real. */
  readonly apiBaseUrl?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly requestTimeoutMs?: number;
  /** Maximum response body size in bytes covered across headers + body streaming (default: 65536). */
  readonly maxResponseBytes?: number;
  /** Trusted clock used for Retry-After HTTP-date parsing (defaults to Date.now). */
  readonly now?: () => number;
  /** Optional server-side re-verification right before sending. */
  readonly verifyBinding?: (binding: FeishuNotificationTargetBindingSnapshot) => FeishuBindingConsistencyResult;
  /** Optional hook executed strictly after acquiring tenant_access_token and before pre-POST re-verification (for tests). */
  readonly onAfterAuthToken?: (
    request: DecisionNotificationDeliveryRequest,
    context: DecisionNotificationDeliveryContext,
  ) => Promise<void> | void;
}

function normalizeAndValidateBaseUrl(
  transportMode: FeishuTransportMode,
  rawUrl: string | undefined,
): string | null {
  if (transportMode === "disabled") {
    return null;
  }
  const candidate = rawUrl ?? (transportMode === "authorized_real" ? DEFAULT_FEISHU_API_BASE_URL : undefined);
  if (candidate === undefined || candidate.trim().length === 0) {
    throw new Error(
      transportMode === "local_simulator"
        ? "FeishuNotificationAdapter in local_simulator mode requires a loopback apiBaseUrl."
        : "FeishuNotificationAdapter requires a valid apiBaseUrl.",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error("Invalid FeishuNotificationAdapter apiBaseUrl.");
  }
  if (
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    (parsed.pathname !== "" && parsed.pathname !== "/")
  ) {
    throw new Error("FeishuNotificationAdapter apiBaseUrl must be a bare origin without credentials, path, query, or hash.");
  }
  const origin = parsed.origin;
  if (transportMode === "local_simulator") {
    if (parsed.protocol !== "http:" || !LOOPBACK_HOSTS.has(parsed.hostname)) {
      throw new Error(
        "FeishuNotificationAdapter local_simulator mode only allows loopback http://127.0.0.1 / localhost / [::1] endpoints.",
      );
    }
    return origin;
  }
  if (parsed.protocol !== "https:" || !ALLOWED_REAL_FEISHU_ORIGINS.has(origin)) {
    throw new Error(
      "FeishuNotificationAdapter authorized_real mode only allows official https://open.feishu.cn or https://open.larksuite.com origins.",
    );
  }
  return origin;
}

/**
 * Parses an HTTP Retry-After header (delta-seconds or HTTP-date) into non-negative milliseconds.
 */
export function parseRetryAfterMs(headerValue: string | null, nowMs: number): number | undefined {
  if (headerValue === null) return undefined;
  const trimmed = headerValue.trim();
  if (trimmed.length === 0) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return undefined;
    return Math.ceil(seconds * 1_000);
  }
  const targetMs = Date.parse(trimmed);
  if (!Number.isFinite(targetMs)) return undefined;
  return Math.max(0, Math.ceil(targetMs - nowMs));
}

/**
 * Derives a deterministic RFC-4122-shaped UUID from the notification idempotencyKey
 * so retries send the exact same `uuid` field to Feishu IM API for deduplication.
 */
export function buildFeishuIdempotencyUuid(idempotencyKey: string): string {
  const hex = createHash("sha256").update(`feishu-uuid-v1:${idempotencyKey}`, "utf8").digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function escapeAtDisplayName(name: string): string {
  return name.replace(/[&<>"']/g, "").trim();
}

/**
 * Builds a strictly sanitized, targeted-mention Feishu reminder text message.
 * - Targets ONLY the bound recipient via `<at user_id="...">...</at>` (never `@all`).
 * - Contains ONLY controlled reminder fields and local-workbench action hint.
 * - Never includes source code, raw logs, secrets, internal URLs, or remote approval links.
 */
export function buildFeishuDecisionMessageText(
  request: DecisionNotificationDeliveryRequest,
  extraSecrets: readonly string[] = [],
): string {
  const binding = request.targetBinding;
  if (binding === undefined) {
    throw new Error("Cannot build Feishu decision message without a pinned targetBinding.");
  }
  validateFeishuTargetChatId(binding.targetChatId);
  validateFeishuRecipient(binding.recipientIdType, binding.recipientId);

  const sanitize = (text: string, maxLength?: number): string =>
    sanitizeNotificationText(text, {
      extraSecrets,
      ...(maxLength !== undefined ? { maxLength } : {}),
    });

  const safeDisplayName =
    binding.recipientDisplayName !== null && binding.recipientDisplayName.trim().length > 0
      ? escapeAtDisplayName(sanitize(binding.recipientDisplayName, 40)) || "项目负责人"
      : "项目负责人";

  const { payload } = request;
  const safeTitle = sanitize(payload.title, 80);
  const safeTaskRef = sanitize(payload.taskId, 64);
  const safeQuestion = sanitize(payload.question, 240);
  const safeSummary = sanitize(payload.summary, 320);

  const optionLines = payload.options.map((opt, idx) => {
    const letter = String.fromCharCode(65 + Math.min(idx, 25));
    const recTag = opt.recommended ? "（建议）" : "";
    const safeLabel = sanitize(decisionOptionDisplayLabel(opt.label), 120);
    return `${letter}. ${safeLabel}${recTag}`;
  });

  const lines = [
    `<at user_id="${binding.recipientId}">${safeDisplayName}</at> 【SoloForge · ${safeTitle}】`,
    `任务标识：${safeTaskRef} · 需求 v${String(payload.requirementVersion)}`,
    `待裁决问题：${safeQuestion}`,
    ...(safeSummary.length > 0 && safeSummary !== safeQuestion ? [`说明：${safeSummary}`] : []),
    ...optionLines,
    `截止时间：${payload.expiresAt}`,
    DECISION_NOTIFICATION_ACTION_HINT,
  ];
  const text = lines.join("\n");
  for (const secret of extraSecrets) {
    if (secret.length > 0 && text.includes(secret)) {
      throw new Error("Refusing to send Feishu message: detected unredacted secret material.");
    }
  }
  return text;
}

function extractNetworkErrorCode(err: unknown): string | null {
  if (typeof err !== "object" || err === null) return null;
  const direct = Reflect.get(err, "code");
  if (typeof direct === "string" && direct.length > 0) return direct;
  const cause = Reflect.get(err, "cause");
  if (typeof cause === "object" && cause !== null) {
    const causeCode = Reflect.get(cause, "code");
    if (typeof causeCode === "string" && causeCode.length > 0) return causeCode;
  }
  return null;
}

function hasNonEmptyMessageId(body: unknown): boolean {
  if (!isRecord(body)) return false;
  const data = body["data"];
  if (!isRecord(data)) return false;
  return typeof data["message_id"] === "string" && data["message_id"].trim().length > 0;
}

interface GuardedHttpResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly retryAfterHeader: string | null;
  readonly rawText: string;
}

/**
 * Executes an HTTP request with:
 * - `redirect: "manual"` and explicit 3xx / opaqueredirect rejection (zero unapproved redirects)
 * - Single timeout timer & combined AbortSignal spanning BOTH response headers AND full body streaming
 * - Strict byte-size cap on both Content-Length and streamed chunks
 */
async function fetchWithFullBodyGuards(
  url: string,
  init: Omit<RequestInit, "signal" | "redirect">,
  parentSignal: AbortSignal,
  timeoutMs: number,
  maxResponseBytes: number,
): Promise<GuardedHttpResponse> {
  const controller = new AbortController();
  let timedOut = false;
  let rejectAbort!: (reason: unknown) => void;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  // Prevent unhandled rejection if abortPromise settles after normal completion.
  abortPromise.catch(() => undefined);

  const triggerAbort = (isTimeout: boolean, reason: unknown): void => {
    if (controller.signal.aborted) return;
    if (isTimeout) timedOut = true;
    controller.abort(reason);
    rejectAbort(reason);
  };
  const onParentAbort = (): void => {
    triggerAbort(false, parentSignal.reason ?? new DOMException("Aborted", "AbortError"));
  };
  if (parentSignal.aborted) {
    onParentAbort();
  } else {
    parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }
  const timer = setTimeout(() => {
    triggerAbort(true, new DOMException("Feishu request timed out", "TimeoutError"));
  }, timeoutMs);

  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  try {
    const response = await Promise.race([
      fetch(url, { ...init, redirect: "manual", signal: controller.signal }),
      abortPromise,
    ]);
    if (
      response.redirected ||
      response.type === "opaqueredirect" ||
      (response.status >= 300 && response.status < 400)
    ) {
      await response.body?.cancel().catch(() => undefined);
      throw new FeishuRedirectBlockedError(response.status);
    }
    const contentLengthHeader = response.headers.get("content-length");
    if (contentLengthHeader !== null && /^\d+$/.test(contentLengthHeader.trim())) {
      const declaredBytes = Number(contentLengthHeader.trim());
      if (Number.isFinite(declaredBytes) && declaredBytes > maxResponseBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new FeishuResponseTooLargeError(maxResponseBytes);
      }
    }
    let rawText = "";
    if (response.body !== null) {
      reader = response.body.getReader();
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      while (true) {
        if (controller.signal.aborted) {
          throw timedOut
            ? new DOMException("Feishu request timed out", "TimeoutError")
            : (controller.signal.reason ?? new DOMException("Aborted", "AbortError"));
        }
        const readResult = await Promise.race([reader.read(), abortPromise]);
        if (readResult.done) {
          break;
        }
        const value = readResult.value;
        if (value !== undefined && value.byteLength > 0) {
          totalBytes += value.byteLength;
          if (totalBytes > maxResponseBytes) {
            await reader.cancel().catch(() => undefined);
            reader = null;
            throw new FeishuResponseTooLargeError(maxResponseBytes);
          }
          chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
        }
      }
      rawText = Buffer.concat(chunks).toString("utf8");
      reader = null;
    }
    if (controller.signal.aborted) {
      throw timedOut
        ? new DOMException("Feishu request timed out", "TimeoutError")
        : (controller.signal.reason ?? new DOMException("Aborted", "AbortError"));
    }
    return {
      status: response.status,
      ok: response.ok,
      retryAfterHeader: response.headers.get("retry-after"),
      rawText,
    };
  } catch (err: unknown) {
    if (reader !== null) {
      await reader.cancel().catch(() => undefined);
      reader = null;
    }
    if (timedOut) {
      throw new DOMException("Feishu request timed out", "TimeoutError");
    }
    throw err;
  } finally {
    clearTimeout(timer);
    parentSignal.removeEventListener("abort", onParentAbort);
  }
}

/**
 * Server-side Feishu Open API notification adapter.
 * - Default transportMode is `disabled` (zero network calls).
 * - Strictly rejects unknown transport modes and blocks all HTTP redirects (`redirect: "manual"`).
 * - `local_simulator` connects strictly to loopback (`127.0.0.1` / `localhost` / `[::1]`) and reports
 *   `deliverySource: "mock"`, `realDeliveryVerified: false`, `deliveryReceiptKind: "simulated_mock"`.
 * - `authorized_real` requires explicit `authorizeRealDelivery: true` AND `realDeliveryAuthorization`
 *   binding project/chat/recipient/version, allows ONLY official Feishu/Lark HTTPS origins,
 *   and reports `deliveryReceiptKind: "api_accepted"`, `realDeliveryVerified: false`.
 * - Re-verifies authorization, decision status, deadline, lease, and attempt AFTER obtaining
 *   `tenant_access_token` and BEFORE calling `POST /open-apis/im/v1/messages`.
 * - Enforces timeout, abort, and byte-size limits across response headers AND full response body.
 */
export class FeishuNotificationAdapter implements DecisionNotificationAdapter {
  readonly adapterId: string;
  readonly transportMode: FeishuTransportMode;
  readonly deliverySource: NotificationDeliverySource;
  readonly supportedChannels: readonly DecisionNotificationChannel[] = ["feishu"];
  readonly requiresFeishuBinding = true as const;

  private readonly apiBaseUrl: string | null;
  private readonly realDeliveryAuthorization: ValidatedFeishuRealDeliveryAuthorization | null;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly requestTimeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly now: () => number;
  private readonly verifyBinding: FeishuNotificationAdapterOptions["verifyBinding"];
  private readonly onAfterAuthToken: FeishuNotificationAdapterOptions["onAfterAuthToken"];

  constructor(options?: FeishuNotificationAdapterOptions) {
    const rawAdapterId = options?.adapterId !== undefined ? options.adapterId.trim() : "feishu_notification_adapter";
    if (!isSafeNotificationMetadataToken(rawAdapterId, SAFE_WORKER_ID_PATTERN)) {
      throw new Error("Invalid or unsafe FeishuNotificationAdapter adapterId.");
    }
    this.adapterId = rawAdapterId;
    const mode = assertValidFeishuTransportMode(options?.transportMode);
    if (options?.authorizeRealDelivery === true && mode !== "authorized_real") {
      throw new Error(
        "FeishuNotificationAdapter authorizeRealDelivery: true is only permitted with transportMode: 'authorized_real'.",
      );
    }
    let validatedAuth: ValidatedFeishuRealDeliveryAuthorization | null = null;
    if (mode === "authorized_real") {
      if (options?.authorizeRealDelivery !== true) {
        throw new Error(
          "FeishuNotificationAdapter authorized_real mode requires explicit authorizeRealDelivery: true.",
        );
      }
      if (options.realDeliveryAuthorization === undefined || options.realDeliveryAuthorization === null) {
        throw new FeishuConfigError(
          400,
          "real_delivery_authorization_required",
          "真实飞书发送必须明确授权项目、群、接收人和绑定版本。",
        );
      }
      validatedAuth = validateFeishuRealDeliveryAuthorization(options.realDeliveryAuthorization, options.now);
    }
    this.transportMode = mode;
    this.realDeliveryAuthorization = validatedAuth;
    this.deliverySource = mode === "authorized_real" ? "real" : "mock";
    this.apiBaseUrl = normalizeAndValidateBaseUrl(mode, options?.apiBaseUrl);
    this.env = options?.env ?? process.env;
    const timeout = options?.requestTimeoutMs ?? DEFAULT_FEISHU_REQUEST_TIMEOUT_MS;
    if (!Number.isFinite(timeout) || timeout < 20) {
      throw new Error("Invalid FeishuNotificationAdapter requestTimeoutMs.");
    }
    this.requestTimeoutMs = Math.floor(timeout);
    const maxBytes = options?.maxResponseBytes ?? DEFAULT_MAX_FEISHU_RESPONSE_BYTES;
    if (
      !Number.isFinite(maxBytes) ||
      maxBytes < MIN_FEISHU_RESPONSE_BYTES ||
      maxBytes > MAX_FEISHU_RESPONSE_BYTES_LIMIT
    ) {
      throw new Error("Invalid FeishuNotificationAdapter maxResponseBytes.");
    }
    this.maxResponseBytes = Math.floor(maxBytes);
    this.now = options?.now ?? (() => Date.now());
    this.verifyBinding = options?.verifyBinding;
    this.onAfterAuthToken = options?.onAfterAuthToken;
  }

  private checkTargetBindingAndAuth(
    targetBinding: FeishuNotificationTargetBindingSnapshot,
  ): DecisionNotificationDeliveryResult | null {
    if (targetBinding.enqueuedTransportMode === "disabled") {
      return {
        outcome: "failed",
        deliverySource: this.deliverySource,
        retryable: false,
        errorCode: "feishu_backlogged_while_disabled",
        errorSummary: "该通知在飞书禁用期间入队，禁止启用后自动补发。",
      };
    }
    if (targetBinding.enqueuedTransportMode !== this.transportMode) {
      return {
        outcome: "failed",
        deliverySource: this.deliverySource,
        retryable: false,
        errorCode: "feishu_transport_mode_mismatch",
        errorSummary: "通知入队时的飞书传输模式与当前模式不一致，已拒绝发送。",
      };
    }
    if (this.transportMode === "authorized_real") {
      if (this.realDeliveryAuthorization === null) {
        return {
          outcome: "failed",
          deliverySource: this.deliverySource,
          retryable: false,
          errorCode: "feishu_real_delivery_unauthorized",
          errorSummary: "缺少真实飞书发送授权范围，已拒绝外发。",
        };
      }
      const match = matchesFeishuRealDeliveryAuthorization(targetBinding, this.realDeliveryAuthorization);
      if (!match.ok) {
        return {
          outcome: "failed",
          deliverySource: this.deliverySource,
          retryable: false,
          errorCode: match.code,
          errorSummary: match.reason,
        };
      }
      if (Date.parse(targetBinding.enqueuedAt) < Date.parse(this.realDeliveryAuthorization.authorizedAt)) {
        return {
          outcome: "failed",
          deliverySource: this.deliverySource,
          retryable: false,
          errorCode: "feishu_backlogged_while_disabled",
          errorSummary: "该通知入队早于本次真实发送授权时间，禁止自动补发。",
        };
      }
    }
    if (this.verifyBinding !== undefined) {
      const check = this.verifyBinding(targetBinding);
      if (!check.ok) {
        return {
          outcome: "failed",
          deliverySource: this.deliverySource,
          retryable: false,
          errorCode: check.code,
          errorSummary: check.reason,
        };
      }
    }
    return null;
  }

  async send(
    request: DecisionNotificationDeliveryRequest,
    context: DecisionNotificationDeliveryContext,
  ): Promise<DecisionNotificationDeliveryResult> {
    if (this.transportMode === "disabled" || this.apiBaseUrl === null) {
      return {
        outcome: "failed",
        deliverySource: this.deliverySource,
        retryable: false,
        errorCode: "feishu_real_send_disabled",
        errorSummary: "飞书发送通道当前处于默认关闭状态，未发起外部网络请求。",
      };
    }
    if (request.channel !== "feishu") {
      return {
        outcome: "failed",
        deliverySource: this.deliverySource,
        retryable: false,
        errorCode: "unsupported_channel",
        errorSummary: "飞书通知适配器仅支持 feishu 渠道。",
      };
    }
    const targetBinding = request.targetBinding;
    if (targetBinding === undefined) {
      return {
        outcome: "failed",
        deliverySource: this.deliverySource,
        retryable: false,
        errorCode: "feishu_binding_missing",
        errorSummary: "缺少入队时固定的飞书接收人绑定，已拒绝发送。",
      };
    }
    const preAuthRejection = this.checkTargetBindingAndAuth(targetBinding);
    if (preAuthRejection !== null) {
      return preAuthRejection;
    }

    const creds = resolveFeishuCredentials(targetBinding.credentialRef, this.env);
    if (!creds.ok) {
      return {
        outcome: "failed",
        deliverySource: this.deliverySource,
        retryable: false,
        errorCode: "feishu_credential_missing",
        errorSummary: redactText("服务端飞书凭据引用缺失或无效，未发起发送请求。", creds.extraSecrets),
      };
    }
    const secrets: string[] = [...creds.extraSecrets];
    const sanitizeOpts = { extraSecrets: secrets };

    // Step 1: Acquire tenant_access_token (with redirect block, full-body timeout & size limit)
    let tenantAccessToken: string;
    try {
      context.signal.throwIfAborted();
      const authRes = await fetchWithFullBodyGuards(
        `${this.apiBaseUrl}/open-apis/auth/v3/tenant_access_token/internal`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify({ app_id: creds.appId, app_secret: creds.appSecret }),
        },
        context.signal,
        this.requestTimeoutMs,
        this.maxResponseBytes,
      );
      let authBody: unknown;
      try {
        authBody = JSON.parse(authRes.rawText);
      } catch {
        authBody = null;
      }
      const authRetryAfterMs = parseRetryAfterMs(authRes.retryAfterHeader, this.now());
      const authCode = isRecord(authBody) && typeof authBody["code"] === "number" ? authBody["code"] : null;
      const rawToken =
        isRecord(authBody) && typeof authBody["tenant_access_token"] === "string"
          ? authBody["tenant_access_token"].trim()
          : "";
      if (rawToken.length > 0) {
        secrets.push(rawToken);
      }

      if (authRes.status === 504) {
        return {
          outcome: "ambiguous",
          deliverySource: this.deliverySource,
          errorCode: "feishu_auth_gateway_timeout",
          errorSummary: "获取飞书访问令牌网关超时（504），已转入待核查。",
        };
      }
      if (authRes.status !== 200 && (authCode === 0 || rawToken.length > 0)) {
        return {
          outcome: "ambiguous",
          deliverySource: this.deliverySource,
          errorCode: "feishu_auth_contradictory_response",
          errorSummary: "飞书鉴权接口返回矛盾响应，已转入待核查。",
        };
      }
      if (authRes.status === 200) {
        if (!isRecord(authBody) || authCode === null) {
          return {
            outcome: "ambiguous",
            deliverySource: this.deliverySource,
            errorCode: "feishu_auth_contradictory_response",
            errorSummary: "飞书鉴权接口返回无法解析的响应，已转入待核查。",
          };
        }
        if (authCode === 0) {
          if (rawToken.length === 0) {
            return {
              outcome: "ambiguous",
              deliverySource: this.deliverySource,
              errorCode: "feishu_auth_contradictory_response",
              errorSummary: "飞书鉴权接口返回成功但缺少访问令牌，已转入待核查。",
            };
          }
          tenantAccessToken = rawToken;
        } else if (rawToken.length > 0) {
          return {
            outcome: "ambiguous",
            deliverySource: this.deliverySource,
            errorCode: "feishu_auth_contradictory_response",
            errorSummary: "飞书鉴权接口返回错误码却携带令牌，已转入待核查。",
          };
        } else if (FEISHU_RETRYABLE_API_CODES.has(authCode)) {
          return {
            outcome: "failed",
            deliverySource: this.deliverySource,
            retryable: true,
            errorCode: "feishu_auth_transient_failed",
            errorSummary: "获取飞书访问令牌暂时受限，消息未发出，可有限重试。",
            ...(authRetryAfterMs !== undefined ? { retryAfterMs: authRetryAfterMs } : {}),
          };
        } else {
          return {
            outcome: "failed",
            deliverySource: this.deliverySource,
            retryable: false,
            errorCode: "feishu_auth_failed",
            errorSummary: "飞书应用凭据鉴权失败，请检查服务端专用环境变量配置。",
          };
        }
      } else if (
        authRes.status === 429 ||
        (authRes.status === 503 && authCode !== null && authCode !== 0)
      ) {
        return {
          outcome: "failed",
          deliverySource: this.deliverySource,
          retryable: true,
          errorCode: authRes.status === 429 ? "feishu_auth_rate_limited" : "feishu_auth_transient_failed",
          errorSummary: "获取飞书访问令牌暂时失败，未投递消息，可有限重试。",
          ...(authRetryAfterMs !== undefined ? { retryAfterMs: authRetryAfterMs } : {}),
        };
      } else if (authRes.status >= 400 && authRes.status < 500) {
        return {
          outcome: "failed",
          deliverySource: this.deliverySource,
          retryable: false,
          errorCode: "feishu_auth_failed",
          errorSummary: "飞书应用凭据鉴权失败，请检查服务端专用环境变量配置。",
        };
      } else {
        return {
          outcome: "ambiguous",
          deliverySource: this.deliverySource,
          errorCode: "feishu_auth_ambiguous",
          errorSummary: "获取飞书访问令牌返回异常状态，已转入待核查。",
        };
      }
    } catch (err: unknown) {
      if (err instanceof FeishuRedirectBlockedError) {
        return {
          outcome: "failed",
          deliverySource: this.deliverySource,
          retryable: false,
          errorCode: "feishu_redirect_blocked",
          errorSummary: "飞书鉴权请求发生未批准重定向，已阻断且禁止跳转。",
        };
      }
      if (err instanceof FeishuResponseTooLargeError) {
        return {
          outcome: "failed",
          deliverySource: this.deliverySource,
          retryable: false,
          errorCode: "feishu_auth_response_too_large",
          errorSummary: "飞书鉴权响应体超出大小上限，已阻断处理。",
        };
      }
      if (err instanceof DOMException && err.name === "TimeoutError") {
        return {
          outcome: "timeout",
          deliverySource: this.deliverySource,
          errorCode: "feishu_auth_timeout",
          errorSummary: "获取飞书访问令牌超时，结果待核查。",
        };
      }
      if (context.signal.aborted) {
        return {
          outcome: "ambiguous",
          deliverySource: this.deliverySource,
          errorCode: "feishu_auth_aborted",
          errorSummary: "获取飞书访问令牌被中止，结果待核查。",
        };
      }
      const netCode = extractNetworkErrorCode(err);
      if (netCode === "ECONNREFUSED" || netCode === "ENOTFOUND" || netCode === "EAI_AGAIN") {
        return {
          outcome: "failed",
          deliverySource: this.deliverySource,
          retryable: true,
          errorCode: "feishu_network_unreachable",
          errorSummary: "无法连接飞书服务端点，消息未发出，可有限重试。",
        };
      }
      return {
        outcome: "ambiguous",
        deliverySource: this.deliverySource,
        errorCode: "feishu_auth_transport_ambiguous",
        errorSummary: "获取飞书访问令牌连接中断，结果待核查。",
      };
    }

    // Optional test hook right after token acquisition and right before authoritative pre-POST re-verification.
    if (this.onAfterAuthToken !== undefined) {
      await this.onAfterAuthToken(request, context);
    }

    // Stop before preparing the message if token acquisition was cancelled.
    if (context.signal.aborted) {
      return {
        outcome: "ambiguous",
        deliverySource: this.deliverySource,
        errorCode: "feishu_send_aborted",
        errorSummary: "飞书消息发送前已被中止，未发出消息请求。",
      };
    }
    // Step 2: Build strictly sanitized group message with targeted @ mention & deterministic uuid
    let messageText: string;
    try {
      messageText = buildFeishuDecisionMessageText(request, secrets);
    } catch {
      return {
        outcome: "failed",
        deliverySource: this.deliverySource,
        retryable: false,
        errorCode: "feishu_message_sanitization_failed",
        errorSummary: "飞书消息脱敏校验未通过，已拒绝发送。",
      };
    }
    const uuid = buildFeishuIdempotencyUuid(request.idempotencyKey);
    const requestBody = JSON.stringify({
      receive_id: targetBinding.targetChatId,
      msg_type: "text",
      content: JSON.stringify({ text: messageText }),
      uuid,
    });
    for (const secret of secrets) {
      if (secret.length > 0 && requestBody.includes(secret)) {
        return {
          outcome: "failed",
          deliverySource: this.deliverySource,
          retryable: false,
          errorCode: "feishu_secret_leak_blocked",
          errorSummary: "检测到消息正文包含敏感凭据片段，已阻断发送。",
        };
      }
    }

    // Step 3: Make the authoritative check the final synchronous gate, after all local work.
    const postAuthRejection = this.checkTargetBindingAndAuth(targetBinding);
    if (context.verifyBeforeExternalPost?.().eligible !== true) {
      return {
        outcome: "failed",
        deliverySource: this.deliverySource,
        retryable: false,
        errorCode: "pre_post_reverification_blocked",
        errorSummary: "令牌获取后发送前二次核验未通过，已阻断消息投递。",
      };
    }
    if (postAuthRejection !== null) {
      return postAuthRejection;
    }

    // Step 4: Send group message via Feishu IM API (redirect blocked, full-body timeout & size cap)
    try {
      context.signal.throwIfAborted();
      const sendRes = await fetchWithFullBodyGuards(
        `${this.apiBaseUrl}/open-apis/im/v1/messages?receive_id_type=chat_id`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${tenantAccessToken}`,
            "Content-Type": "application/json; charset=utf-8",
          },
          body: requestBody,
        },
        context.signal,
        this.requestTimeoutMs,
        this.maxResponseBytes,
      );
      let sendBody: unknown;
      try {
        sendBody = JSON.parse(sendRes.rawText);
      } catch {
        sendBody = null;
      }
      const retryAfterMs = parseRetryAfterMs(sendRes.retryAfterHeader, this.now());
      const apiCode = isRecord(sendBody) && typeof sendBody["code"] === "number" ? sendBody["code"] : null;
      const hasMsgId = hasNonEmptyMessageId(sendBody);

      if (sendRes.status === 504) {
        return {
          outcome: "ambiguous",
          deliverySource: this.deliverySource,
          errorCode: "feishu_gateway_timeout",
          errorSummary: "飞书消息发送网关超时（504），结果不明已转入待核查，禁止自动重发。",
        };
      }

      // Contradictory responses MUST go to needs_inspection (never blind-retry or mark failed)
      if (sendRes.status !== 200 && (apiCode === 0 || hasMsgId)) {
        return {
          outcome: "ambiguous",
          deliverySource: this.deliverySource,
          errorCode: "feishu_contradictory_response",
          errorSummary: "飞书发送响应状态码与响应体矛盾，结果不明已转入待核查，禁止自动重发。",
        };
      }
      if (sendRes.status === 200) {
        if (!isRecord(sendBody) || apiCode === null) {
          return {
            outcome: "ambiguous",
            deliverySource: this.deliverySource,
            errorCode: "feishu_contradictory_response",
            errorSummary: "飞书接口返回 200 但响应体无法解析，结果不明已转入待核查，禁止自动重发。",
          };
        }
        if (apiCode === 0) {
          const data = sendBody["data"];
          const rawMsgId = isRecord(data) && typeof data["message_id"] === "string" ? data["message_id"].trim() : "";
          if (!SAFE_FEISHU_RAW_MESSAGE_ID_PATTERN.test(rawMsgId) || redactText(rawMsgId, secrets) !== rawMsgId) {
            return {
              outcome: "ambiguous",
              deliverySource: this.deliverySource,
              errorCode: "feishu_invalid_message_id",
              errorSummary: "飞书接口返回成功但缺少有效的消息标识，已转入待核查且禁止自动重发。",
            };
          }
          const externalMessageId =
            this.transportMode === "local_simulator"
              ? `mock:feishu:${rawMsgId}`
              : rawMsgId;
          if (!isSafeNotificationMetadataToken(externalMessageId, SAFE_EXTERNAL_MESSAGE_ID_PATTERN, sanitizeOpts)) {
            return {
              outcome: "ambiguous",
              deliverySource: this.deliverySource,
              errorCode: "feishu_invalid_message_id",
              errorSummary: "飞书接口返回的消息标识未通过安全校验，已转入待核查。",
            };
          }
          if (this.transportMode === "local_simulator") {
            return {
              outcome: "sent",
              deliverySource: "mock",
              realDeliveryVerified: false,
              externalMessageId,
              receiptTransportMode: "local_simulator",
              deliveryReceiptKind: "simulated_mock",
            };
          }
          return {
            outcome: "sent",
            deliverySource: "real",
            realDeliveryVerified: false,
            externalMessageId,
            receiptTransportMode: "authorized_real",
            deliveryReceiptKind: "api_accepted",
          };
        }
        // apiCode !== 0 on HTTP 200: if data.message_id is ALSO present, response is contradictory!
        if (hasMsgId) {
          return {
            outcome: "ambiguous",
            deliverySource: this.deliverySource,
            errorCode: "feishu_contradictory_response",
            errorSummary: "飞书接口返回失败错误码却携带消息标识，结果不明已转入待核查，禁止自动重发。",
          };
        }
        if (FEISHU_RETRYABLE_API_CODES.has(apiCode)) {
          return {
            outcome: "failed",
            deliverySource: this.deliverySource,
            retryable: true,
            errorCode: "feishu_transient_error",
            errorSummary: "飞书接口暂时不可用（未受理），将按有限策略重试。",
            ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          };
        }
        return {
          outcome: "failed",
          deliverySource: this.deliverySource,
          retryable: false,
          errorCode: "feishu_api_rejected",
          errorSummary: "飞书接口明确拒绝本次提醒（目标群、接收人或权限配置有误），已停止重试。",
        };
      }

      // Explicit rate-limit (429) or explicit Feishu 503 JSON error (non-contradictory) -> retryable
      if (
        sendRes.status === 429 ||
        (sendRes.status === 503 && apiCode !== null && apiCode !== 0)
      ) {
        return {
          outcome: "failed",
          deliverySource: this.deliverySource,
          retryable: true,
          errorCode: sendRes.status === 429 ? "feishu_rate_limited" : "feishu_transient_error",
          errorSummary: "飞书接口限流或暂时不可用（未受理），将按有限策略重试。",
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        };
      }

      // Definitive 4xx client/permission/target rejection (non-contradictory) -> permanent failure
      if (sendRes.status >= 400 && sendRes.status < 500) {
        return {
          outcome: "failed",
          deliverySource: this.deliverySource,
          retryable: false,
          errorCode: "feishu_api_rejected",
          errorSummary: "飞书接口明确拒绝本次提醒（目标群、接收人或权限配置有误），已停止重试。",
        };
      }

      // Other 2xx/500/502/non-JSON 503 -> ambiguous, MUST NOT blind-retry
      return {
        outcome: "ambiguous",
        deliverySource: this.deliverySource,
        errorCode: "feishu_outcome_ambiguous",
        errorSummary: "飞书发送响应结果不明，已转入待核查且禁止自动重发。",
      };
    } catch (err: unknown) {
      if (err instanceof FeishuRedirectBlockedError) {
        return {
          outcome: "failed",
          deliverySource: this.deliverySource,
          retryable: false,
          errorCode: "feishu_redirect_blocked",
          errorSummary: "飞书消息请求发生未批准重定向，已阻断且禁止跳转。",
        };
      }
      if (err instanceof FeishuResponseTooLargeError) {
        return {
          outcome: "ambiguous",
          deliverySource: this.deliverySource,
          errorCode: "feishu_response_too_large",
          errorSummary: "飞书发送响应体超出大小上限，结果不明已转入待核查，禁止自动重发。",
        };
      }
      if (err instanceof DOMException && err.name === "TimeoutError") {
        return {
          outcome: "timeout",
          deliverySource: this.deliverySource,
          errorCode: "feishu_send_timeout",
          errorSummary: "飞书消息发送超时，结果不明已标记待核查，禁止自动重发。",
        };
      }
      if (context.signal.aborted) {
        return {
          outcome: "ambiguous",
          deliverySource: this.deliverySource,
          errorCode: "feishu_send_aborted",
          errorSummary: "飞书消息发送被中止，结果不明已标记待核查，禁止自动重发。",
        };
      }
      const netCode = extractNetworkErrorCode(err);
      if (netCode === "ECONNREFUSED" || netCode === "ENOTFOUND" || netCode === "EAI_AGAIN") {
        return {
          outcome: "failed",
          deliverySource: this.deliverySource,
          retryable: true,
          errorCode: "feishu_network_unreachable",
          errorSummary: "无法连接飞书服务端点，消息未发出，将按有限策略重试。",
        };
      }
      const rawSummary = err instanceof Error ? err.message : undefined;
      const safeSummary = sanitizeNotificationErrorSummary(rawSummary, sanitizeOpts);
      return {
        outcome: "ambiguous",
        deliverySource: this.deliverySource,
        errorCode: "feishu_transport_ambiguous",
        errorSummary: safeSummary ?? "飞书发送连接中断，结果不明已标记待核查，禁止自动重发。",
      };
    }
  }
}

/**
 * Routes each notification channel to its dedicated adapter while preserving
 * strict channel allowlisting, route-aware deliverySource resolution, and binding enforcement.
 */
export class CompositeNotificationAdapter implements DecisionNotificationAdapter {
  readonly adapterId: string;
  readonly deliverySource: NotificationDeliverySource;
  readonly supportedChannels: readonly DecisionNotificationChannel[];
  readonly requiresFeishuBinding: boolean;

  private readonly routes: ReadonlyMap<DecisionNotificationChannel, DecisionNotificationAdapter>;

  constructor(options: {
    readonly adapterId?: string;
    readonly routes: Readonly<Partial<Record<DecisionNotificationChannel, DecisionNotificationAdapter>>>;
  }) {
    const rawId = options.adapterId !== undefined ? options.adapterId.trim() : "composite_notification_adapter";
    if (!isSafeNotificationMetadataToken(rawId, SAFE_WORKER_ID_PATTERN)) {
      throw new Error("Invalid CompositeNotificationAdapter adapterId.");
    }
    this.adapterId = rawId;
    const map = new Map<DecisionNotificationChannel, DecisionNotificationAdapter>();
    let hasReal = false;
    let requiresBinding = false;
    for (const [channel, adapter] of Object.entries(options.routes) as [
      DecisionNotificationChannel,
      DecisionNotificationAdapter | undefined,
    ][]) {
      if (adapter === undefined) continue;
      if (!adapter.supportedChannels.includes(channel)) {
        throw new Error(`Adapter ${adapter.adapterId} does not support routed channel ${channel}.`);
      }
      if (channel === "local_outbox" && adapter.deliverySource !== "mock") {
        throw new Error("CompositeNotificationAdapter local_outbox route must use a mock adapter.");
      }
      map.set(channel, adapter);
      if (adapter.deliverySource === "real") hasReal = true;
      if (channel === "feishu" && adapter.requiresFeishuBinding === true) requiresBinding = true;
    }
    if (map.size === 0) {
      throw new Error("CompositeNotificationAdapter requires at least one channel route.");
    }
    this.routes = map;
    this.supportedChannels = Object.freeze([...map.keys()]);
    this.deliverySource = hasReal ? "real" : "mock";
    this.requiresFeishuBinding = requiresBinding;
  }

  resolveDeliverySource(channel: DecisionNotificationChannel): NotificationDeliverySource {
    if (channel === "local_outbox") {
      return "mock";
    }
    const routed = this.routes.get(channel);
    if (routed === undefined) {
      return this.deliverySource;
    }
    return routed.resolveDeliverySource?.(channel) ?? routed.deliverySource;
  }

  async send(
    request: DecisionNotificationDeliveryRequest,
    context: DecisionNotificationDeliveryContext,
  ): Promise<DecisionNotificationDeliveryResult> {
    const adapter = this.routes.get(request.channel);
    if (adapter === undefined) {
      return {
        outcome: "failed",
        deliverySource: this.resolveDeliverySource(request.channel),
        retryable: false,
        errorCode: "unsupported_channel",
        errorSummary: "当前复合通知适配器未配置目标渠道。",
      };
    }
    return await adapter.send(request, context);
  }
}

export type LocalFeishuSimulatorAuthBehavior =
  | { readonly mode: "ok"; readonly delayHeadersMs?: number; readonly delayBodyMs?: number }
  | { readonly mode: "rate_limit_429"; readonly retryAfterHeader?: string }
  | { readonly mode: "gateway_timeout_504" }
  | { readonly mode: "redirect"; readonly status?: 301 | 302 | 307 | 308; readonly location: string }
  | { readonly mode: "oversized_body"; readonly bodyBytes: number; readonly omitContentLength?: boolean }
  | { readonly mode: "contradictory_http_error_with_token"; readonly status: number };

export type LocalFeishuSimulatorBehavior =
  | { readonly mode: "ok"; readonly messageId?: string; readonly delayMs?: number }
  | { readonly mode: "delay_headers"; readonly delayMs: number; readonly messageId?: string }
  | { readonly mode: "delay_body"; readonly delayMs: number; readonly messageId?: string }
  | { readonly mode: "oversized_body"; readonly bodyBytes: number; readonly omitContentLength?: boolean }
  | { readonly mode: "redirect"; readonly status?: 301 | 302 | 307 | 308; readonly location: string }
  | { readonly mode: "rate_limit_429"; readonly delayMs?: number; readonly retryAfterHeader?: string }
  | { readonly mode: "transient_503"; readonly apiCode?: number; readonly delayMs?: number; readonly retryAfterHeader?: string }
  | { readonly mode: "non_json_503" }
  | { readonly mode: "permanent_400"; readonly apiCode?: number; readonly msg?: string }
  | { readonly mode: "gateway_timeout_504" }
  | { readonly mode: "malformed_200" }
  | { readonly mode: "contradictory_error_with_message_id"; readonly status: number; readonly apiCode: number; readonly messageId: string }
  | { readonly mode: "contradictory_http_error_code_zero"; readonly status: number }
  | { readonly mode: "hang"; readonly delayMs?: number }
  | { readonly mode: "drop_socket" };

export interface LocalFeishuSimulatorRecordedMessage {
  readonly sequence: number;
  readonly receiveIdType: string | null;
  readonly receiveId: string;
  readonly msgType: string;
  readonly text: string;
  readonly uuid: string;
  readonly messageId: string;
  readonly deduplicated: boolean;
  readonly authorizationHeaderPresent: boolean;
}

export interface LocalFeishuSimulatorOptions {
  readonly expectedAppId: string;
  readonly expectedAppSecret: string;
  readonly issuedToken?: string;
  readonly defaultBehavior?: LocalFeishuSimulatorBehavior;
  readonly behaviors?: readonly LocalFeishuSimulatorBehavior[];
  readonly authBehaviors?: readonly LocalFeishuSimulatorAuthBehavior[];
  readonly authStatusOverride?: number;
}

/**
 * Loopback-only (`127.0.0.1`) fake Feishu Open API server for offline E2E and regression tests.
 * Simulates `tenant_access_token/internal` and `im/v1/messages` with `uuid` idempotency
 * deduplication and programmable failure/timeout/body-delay/redirect/oversized/contradictory behaviors.
 */
export class LocalFeishuSimulatorServer {
  private readonly expectedAppId: string;
  private readonly expectedAppSecret: string;
  private readonly issuedToken: string;
  private readonly defaultBehavior: LocalFeishuSimulatorBehavior;
  private readonly behaviorQueue: LocalFeishuSimulatorBehavior[];
  private readonly authBehaviorQueue: LocalFeishuSimulatorAuthBehavior[];
  private authStatusOverride: number | null;
  private server: http.Server | null = null;
  private port = 0;
  private authCallCount = 0;
  private messageCallCount = 0;
  private messageSeq = 0;
  private readonly uuidToMessageId = new Map<string, string>();
  private readonly messages: LocalFeishuSimulatorRecordedMessage[] = [];

  constructor(options: LocalFeishuSimulatorOptions) {
    this.expectedAppId = options.expectedAppId;
    this.expectedAppSecret = options.expectedAppSecret;
    this.issuedToken = options.issuedToken ?? "t-sim-feishu-token-0123456789abcdef";
    this.defaultBehavior = options.defaultBehavior ?? { mode: "ok" };
    this.behaviorQueue = options.behaviors !== undefined ? [...options.behaviors] : [];
    this.authBehaviorQueue = options.authBehaviors !== undefined ? [...options.authBehaviors] : [];
    this.authStatusOverride = options.authStatusOverride ?? null;
  }

  get baseUrl(): string {
    if (this.server === null || this.port === 0) {
      throw new Error("LocalFeishuSimulatorServer is not listening.");
    }
    return `http://127.0.0.1:${String(this.port)}`;
  }

  get recordedAuthCalls(): number {
    return this.authCallCount;
  }

  get recordedMessageCalls(): number {
    return this.messageCallCount;
  }

  get recordedMessages(): readonly LocalFeishuSimulatorRecordedMessage[] {
    return this.messages;
  }

  enqueueBehavior(behavior: LocalFeishuSimulatorBehavior): void {
    this.behaviorQueue.push(behavior);
  }

  enqueueAuthBehavior(behavior: LocalFeishuSimulatorAuthBehavior): void {
    this.authBehaviorQueue.push(behavior);
  }

  setAuthStatusOverride(status: number | null): void {
    this.authStatusOverride = status;
  }

  async start(): Promise<string> {
    if (this.server !== null) {
      return this.baseUrl;
    }
    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        const addr = server.address();
        if (addr === null || typeof addr === "string") {
          reject(new Error("Unexpected address from LocalFeishuSimulatorServer."));
          return;
        }
        this.port = addr.port;
        this.server = server;
        resolve();
      });
    });
    return this.baseUrl;
  }

  async close(): Promise<void> {
    const srv = this.server;
    if (srv === null) return;
    this.server = null;
    this.port = 0;
    await new Promise<void>((resolve) => {
      srv.closeAllConnections();
      srv.close(() => resolve());
    });
  }

  private async readBody(req: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  private writeJson(
    res: ServerResponse,
    status: number,
    payload: unknown,
    extraHeaders: Record<string, string> = {},
  ): void {
    if (res.writableEnded || res.destroyed) return;
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(body),
      ...extraHeaders,
    });
    res.end(body);
  }

  private async waitAbortableRequest(req: IncomingMessage, delayMs: number): Promise<boolean> {
    return await new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (aborted: boolean): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        req.off("close", onClose);
        resolve(aborted);
      };
      const onClose = (): void => finish(true);
      const timer = setTimeout(() => finish(false), delayMs);
      timer.unref();
      req.once("close", onClose);
    });
  }

  private writeOversized(res: ServerResponse, bodyBytes: number, omitContentLength: boolean): void {
    if (res.writableEnded || res.destroyed) return;
    const payload = `{"code":0,"pad":"${"a".repeat(Math.max(0, bodyBytes))}"}`;
    const headers: Record<string, string | number> = {
      "Content-Type": "application/json; charset=utf-8",
    };
    if (!omitContentLength) {
      headers["Content-Length"] = Buffer.byteLength(payload);
    }
    res.writeHead(200, headers);
    res.end(payload);
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";
    const rawBody = await this.readBody(req);
    let body: unknown;
    try {
      body = rawBody.length > 0 ? JSON.parse(rawBody) : {};
    } catch {
      body = null;
    }

    if (method === "POST" && url.pathname === "/open-apis/auth/v3/tenant_access_token/internal") {
      this.authCallCount += 1;
      const authBehavior = this.authBehaviorQueue.shift();
      if (authBehavior !== undefined) {
        if (authBehavior.mode === "redirect") {
          res.writeHead(authBehavior.status ?? 302, { Location: authBehavior.location });
          res.end();
          return;
        }
        if (authBehavior.mode === "rate_limit_429") {
          this.writeJson(
            res,
            429,
            { code: 99991400, msg: "auth rate limit" },
            authBehavior.retryAfterHeader !== undefined ? { "Retry-After": authBehavior.retryAfterHeader } : {},
          );
          return;
        }
        if (authBehavior.mode === "gateway_timeout_504") {
          this.writeJson(res, 504, { code: 504, msg: "auth gateway timeout" });
          return;
        }
        if (authBehavior.mode === "oversized_body") {
          this.writeOversized(res, authBehavior.bodyBytes, authBehavior.omitContentLength === true);
          return;
        }
        if (authBehavior.mode === "contradictory_http_error_with_token") {
          this.writeJson(res, authBehavior.status, {
            code: 0,
            tenant_access_token: this.issuedToken,
          });
          return;
        }
        if (authBehavior.delayHeadersMs !== undefined && authBehavior.delayHeadersMs > 0) {
          const aborted = await this.waitAbortableRequest(req, authBehavior.delayHeadersMs);
          if (aborted) return;
        }
        if (authBehavior.delayBodyMs !== undefined && authBehavior.delayBodyMs > 0) {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.flushHeaders();
          res.write('{"code":0,"msg":"ok",');
          const aborted = await this.waitAbortableRequest(req, authBehavior.delayBodyMs);
          if (aborted || res.destroyed || res.writableEnded) return;
          res.end(`"tenant_access_token":"${this.issuedToken}","expire":7200}`);
          return;
        }
      }
      if (this.authStatusOverride !== null) {
        this.writeJson(res, this.authStatusOverride, { code: 99991400, msg: "auth override" });
        return;
      }
      if (
        !isRecord(body) ||
        body["app_id"] !== this.expectedAppId ||
        body["app_secret"] !== this.expectedAppSecret
      ) {
        this.writeJson(res, 401, { code: 10003, msg: "invalid app credentials" });
        return;
      }
      this.writeJson(res, 200, {
        code: 0,
        msg: "ok",
        tenant_access_token: this.issuedToken,
        expire: 7200,
      });
      return;
    }

    if (method === "POST" && url.pathname === "/open-apis/im/v1/messages") {
      this.messageCallCount += 1;
      const authHeader = req.headers.authorization ?? "";
      if (authHeader !== `Bearer ${this.issuedToken}`) {
        this.writeJson(res, 401, { code: 99991663, msg: "invalid tenant_access_token" });
        return;
      }
      const behavior = this.behaviorQueue.shift() ?? this.defaultBehavior;
      if (behavior.mode === "drop_socket") {
        req.socket.destroy();
        return;
      }
      if (behavior.mode === "redirect") {
        res.writeHead(behavior.status ?? 307, { Location: behavior.location });
        res.end();
        return;
      }
      if (behavior.mode === "oversized_body") {
        this.writeOversized(res, behavior.bodyBytes, behavior.omitContentLength === true);
        return;
      }
      if (behavior.mode === "hang") {
        const waitMs = behavior.delayMs ?? 15_000;
        const aborted = await this.waitAbortableRequest(req, waitMs);
        if (!aborted && !res.destroyed && !res.writableEnded) {
          this.writeJson(res, 200, { code: 0, data: { message_id: "om_late_after_hang" } });
        }
        return;
      }
      if (behavior.mode === "delay_headers") {
        const aborted = await this.waitAbortableRequest(req, behavior.delayMs);
        if (aborted || res.destroyed || res.writableEnded) return;
        this.writeJson(res, 200, { code: 0, data: { message_id: behavior.messageId ?? "om_delayed_headers" } });
        return;
      }
      if (behavior.mode === "delay_body") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.flushHeaders();
        res.write('{"code":0,"data":');
        const aborted = await this.waitAbortableRequest(req, behavior.delayMs);
        if (aborted || res.destroyed || res.writableEnded) return;
        res.end(JSON.stringify({ message_id: behavior.messageId ?? "om_delayed_body" }) + "}");
        return;
      }
      if ("delayMs" in behavior && behavior.delayMs !== undefined && behavior.delayMs > 0) {
        const aborted = await this.waitAbortableRequest(req, behavior.delayMs);
        if (aborted) return;
      }
      if (behavior.mode === "rate_limit_429") {
        this.writeJson(
          res,
          429,
          { code: 99991400, msg: "rate limit exceeded" },
          behavior.retryAfterHeader !== undefined ? { "Retry-After": behavior.retryAfterHeader } : {},
        );
        return;
      }
      if (behavior.mode === "transient_503") {
        this.writeJson(
          res,
          503,
          { code: behavior.apiCode ?? 1254607, msg: "service busy" },
          behavior.retryAfterHeader !== undefined ? { "Retry-After": behavior.retryAfterHeader } : {},
        );
        return;
      }
      if (behavior.mode === "non_json_503") {
        res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("503 Service Temporarily Unavailable");
        return;
      }
      if (behavior.mode === "permanent_400") {
        this.writeJson(res, 400, { code: behavior.apiCode ?? 230002, msg: behavior.msg ?? "bot not in chat" });
        return;
      }
      if (behavior.mode === "gateway_timeout_504") {
        this.writeJson(res, 504, { code: 504, msg: "gateway timeout" });
        return;
      }
      if (behavior.mode === "malformed_200") {
        this.writeJson(res, 200, { code: 0, data: {} });
        return;
      }
      if (behavior.mode === "contradictory_error_with_message_id") {
        this.writeJson(res, behavior.status, {
          code: behavior.apiCode,
          msg: "error but created",
          data: { message_id: behavior.messageId },
        });
        return;
      }
      if (behavior.mode === "contradictory_http_error_code_zero") {
        this.writeJson(res, behavior.status, {
          code: 0,
          msg: "ok inside error status",
        });
        return;
      }

      if (
        !isRecord(body) ||
        typeof body["receive_id"] !== "string" ||
        typeof body["msg_type"] !== "string" ||
        typeof body["content"] !== "string" ||
        typeof body["uuid"] !== "string"
      ) {
        this.writeJson(res, 400, { code: 230001, msg: "invalid message request body" });
        return;
      }
      let parsedContent: unknown;
      try {
        parsedContent = JSON.parse(body["content"]);
      } catch {
        parsedContent = null;
      }
      const text = isRecord(parsedContent) && typeof parsedContent["text"] === "string" ? parsedContent["text"] : "";
      const uuid = body["uuid"];
      const existingMsgId = this.uuidToMessageId.get(uuid);
      const deduplicated = existingMsgId !== undefined;
      this.messageSeq += 1;
      const messageId = existingMsgId ?? behavior.messageId ?? `om_sim_${String(this.messageSeq).padStart(4, "0")}`;
      if (!deduplicated) {
        this.uuidToMessageId.set(uuid, messageId);
      }
      this.messages.push({
        sequence: this.messageSeq,
        receiveIdType: url.searchParams.get("receive_id_type"),
        receiveId: body["receive_id"],
        msgType: body["msg_type"],
        text,
        uuid,
        messageId,
        deduplicated,
        authorizationHeaderPresent: authHeader.startsWith("Bearer "),
      });
      this.writeJson(res, 200, {
        code: 0,
        msg: "success",
        data: { message_id: messageId },
      });
      return;
    }

    this.writeJson(res, 404, { code: 404, msg: "not found" });
  }
}
