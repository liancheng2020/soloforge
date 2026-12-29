import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type {
  FeishuBindingStatus, FeishuCredentialRef, FeishuNotificationConfigResponse,
  FeishuNotificationPreflightResponse, FeishuPreflightCredentialCheck, FeishuPreflightIssue,
  FeishuPreflightResult, FeishuPreflightStatus, FeishuProjectBindingView,
  FeishuRealDeliveryAuthorizationScope, FeishuRecipientIdType, FeishuServerPolicyView,
  FeishuTransportMode,
} from "../../shared/contracts/feishuNotification.js";
import {
    FEISHU_BINDING_STATUSES,
    FEISHU_RECIPIENT_ID_TYPES,
    isFeishuTransportMode,
} from "../../shared/contracts/feishuNotification.js";
import { redactText } from "../security/redaction.js";
import type { SqliteStateStore } from "../storage/stateStore.js";
import type { TaskRecord } from "../storage/stateTypes.js";
import { isRecord } from "../types.js";
import { hasFeishuNotificationBindingsTable } from "./feishuBindingSchema.js";
import { isCanonicalTimestamp, sanitizeNotificationText } from "./sanitizer.js";

type SqlRow = Record<string, SQLOutputValue>;

const SAFE_PROJECT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
const SAFE_BINDING_ID_PATTERN = /^fb-[A-Za-z0-9_-]{8,64}$/;
const FEISHU_CHAT_ID_PATTERN = /^oc_[A-Za-z0-9_-]{8,96}$/;
const FEISHU_OPEN_ID_PATTERN = /^ou_[A-Za-z0-9_-]{8,96}$/;
const FEISHU_USER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/;
const SAFE_OPERATOR_PATTERN = /^[A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9\u4e00-\u9fff ._@-]{0,63}$/u;
const DEDICATED_FEISHU_ENV_VAR_PATTERN = /^(?:SOLOFORGE_)?(?:FEISHU|LARK)_[A-Z0-9_]{2,100}$/;
const FORBIDDEN_SECRET_PREFIX_PATTERN =
  /^(?:sk-|cli_|t-|AKIA|gh[pousr]_|github_pat_|xox[baprs]-|eyJ|AIza|https?:\/\/|wss?:\/\/|file:\/\/|\/)/i;
const CONTROL_OR_TAG_PATTERN = /[\u0000-\u001f\u007f<>\r\n]/;
const MAX_DISPLAY_NAME_LENGTH = 64;
const MIN_APP_ID_LENGTH = 6;
const MAX_APP_ID_LENGTH = 128;
const MIN_APP_SECRET_LENGTH = 8;
const MAX_APP_SECRET_LENGTH = 256;
const ALLOWED_CREDENTIAL_REF_KEYS = new Set<string>(["kind", "appIdEnvVar", "appSecretEnvVar"]);
const ALLOWED_SAVE_INPUT_KEYS = new Set<string>([
  "targetChatId",
  "recipientIdType",
  "recipientId",
  "recipientDisplayName",
  "credentialRef",
  "enabled",
  "expectedBindingVersion",
]);
const ALLOWED_SNAPSHOT_KEYS = new Set<string>([
  "schemaVersion",
  "bindingId",
  "projectId",
  "bindingVersion",
  "bindingDigest",
  "targetChatId",
  "recipientIdType",
  "recipientId",
  "recipientDisplayName",
  "credentialRef",
  "enqueuedTransportMode",
  "enqueuedAt",
]);

export class FeishuConfigError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = "FeishuConfigError";
  }
}

export interface FeishuRealDeliveryAuthorization {
  readonly projectId: string;
  readonly bindingId: string;
  readonly bindingVersion: number;
  readonly targetChatId: string;
  readonly recipientIdType: FeishuRecipientIdType;
  readonly recipientId: string;
  readonly bindingDigest?: string | null;
  readonly authorizedAt?: string;
  readonly authorizedBy?: string;
}

export interface ValidatedFeishuRealDeliveryAuthorization {
  readonly projectId: string;
  readonly bindingId: string;
  readonly bindingVersion: number;
  readonly targetChatId: string;
  readonly recipientIdType: FeishuRecipientIdType;
  readonly recipientId: string;
  readonly bindingDigest: string | null;
  readonly authorizedAt: string;
  readonly authorizedBy: string;
}

export interface FeishuNotificationTargetBindingSnapshot {
  readonly schemaVersion: 1;
  readonly bindingId: string;
  readonly projectId: string;
  readonly bindingVersion: number;
  readonly bindingDigest: string;
  readonly targetChatId: string;
  readonly recipientIdType: FeishuRecipientIdType;
  readonly recipientId: string;
  readonly recipientDisplayName: string | null;
  readonly credentialRef: FeishuCredentialRef;
  readonly enqueuedTransportMode: FeishuTransportMode;
  readonly enqueuedAt: string;
}

export interface SaveFeishuNotificationBindingInput {
  readonly projectId: string;
  readonly targetChatId: string;
  readonly recipientIdType: FeishuRecipientIdType;
  readonly recipientId: string;
  readonly recipientDisplayName?: string | null;
  readonly credentialRef: FeishuCredentialRef;
  readonly enabled?: boolean;
  readonly expectedBindingVersion?: number;
  readonly now?: () => number;
}

export interface RevokeFeishuNotificationBindingOptions {
  readonly expectedBindingVersion?: number;
  readonly now?: () => number;
}

export interface FeishuBindingInspectResult {
  readonly binding: FeishuProjectBindingView | null;
  readonly corrupted: { readonly code: string; readonly reason: string } | null;
}

export interface FeishuBindingListResult {
  readonly bindings: readonly FeishuProjectBindingView[];
  readonly corrupted: readonly { readonly projectId: string | null; readonly code: string; readonly reason: string }[];
}

export type ResolvedFeishuCredentialsResult =
  | {
      readonly ok: true;
      readonly appId: string;
      readonly appSecret: string;
      readonly extraSecrets: readonly string[];
      readonly credentialCheck: FeishuPreflightCredentialCheck;
    }
  | {
      readonly ok: false;
      readonly code: "credential_missing" | "invalid_credential_ref";
      readonly reason: string;
      readonly extraSecrets: readonly string[];
      readonly credentialCheck: FeishuPreflightCredentialCheck;
    };

export type FeishuBindingConsistencyFailureCode =
  | "feishu_binding_snapshot_invalid"
  | "feishu_cross_project_mismatch"
  | "feishu_binding_missing"
  | "feishu_binding_corrupted"
  | "feishu_binding_revoked"
  | "feishu_binding_disabled"
  | "feishu_binding_replaced"
  | "feishu_binding_version_mismatch"
  | "feishu_binding_digest_mismatch"
  | "feishu_binding_target_mismatch"
  | "feishu_real_send_disabled"
  | "feishu_backlogged_while_disabled"
  | "feishu_transport_mode_mismatch"
  | "feishu_real_delivery_unauthorized";

export type FeishuBindingConsistencyResult =
  | {
      readonly ok: true;
      readonly binding: FeishuProjectBindingView;
    }
  | {
      readonly ok: false;
      readonly code: FeishuBindingConsistencyFailureCode;
      readonly reason: string;
    };

export interface FeishuNotificationPreflightInput {
  readonly projectId: string;
  readonly draft?: Readonly<Record<string, unknown>>;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly realSendAuthorized?: boolean;
  readonly realDeliveryAuthorization?: ValidatedFeishuRealDeliveryAuthorization | null;
  readonly now?: () => number;
}

export interface FeishuNotificationConfigServiceOptions {
  readonly store: SqliteStateStore;
  readonly projectExists?: (projectId: string) => boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly transportMode?: FeishuTransportMode;
  readonly realSendAuthorized?: boolean;
  readonly realDeliveryAuthorization?: FeishuRealDeliveryAuthorization | null;
  readonly now?: () => number;
}

function readClockMs(clock?: () => number): number {
  const nowMs = clock !== undefined ? clock() : Date.now();
  if (!Number.isFinite(nowMs)) {
    throw new FeishuConfigError(500, "invalid_clock", "服务端时钟不可用。");
  }
  return nowMs;
}

function isFeishuRecipientIdType(value: unknown): value is FeishuRecipientIdType {
  return typeof value === "string" && (FEISHU_RECIPIENT_ID_TYPES as readonly string[]).includes(value);
}

function isFeishuBindingStatus(value: unknown): value is FeishuBindingStatus {
  return typeof value === "string" && (FEISHU_BINDING_STATUSES as readonly string[]).includes(value);
}

export function assertValidFeishuTransportMode(raw: unknown): FeishuTransportMode {
  if (raw === undefined) {
    return "disabled";
  }
  if (!isFeishuTransportMode(raw)) {
    throw new FeishuConfigError(
      400,
      "invalid_transport_mode",
      "不支持的飞书传输模式，仅允许 disabled、local_simulator 或 authorized_real。",
    );
  }
  return raw;
}

export function validateFeishuRealDeliveryAuthorization(
  raw: unknown,
  defaultNow?: () => number,
): ValidatedFeishuRealDeliveryAuthorization {
  if (!isRecord(raw)) {
    throw new FeishuConfigError(
      400,
      "invalid_real_delivery_authorization",
      "开启真实飞书发送必须提供绑定项目、目标群、指定接收人与绑定版本的授权对象。",
    );
  }
  const projectId = validateProjectId(raw["projectId"]);
  const rawBindingId = raw["bindingId"];
  if (typeof rawBindingId !== "string" || !SAFE_BINDING_ID_PATTERN.test(rawBindingId.trim())) {
    throw new FeishuConfigError(400, "invalid_real_delivery_authorization", "真实发送授权中的 bindingId 无效。");
  }
  const bindingId = rawBindingId.trim();
  const bindingVersion = raw["bindingVersion"];
  if (typeof bindingVersion !== "number" || !Number.isSafeInteger(bindingVersion) || bindingVersion < 1) {
    throw new FeishuConfigError(400, "invalid_real_delivery_authorization", "真实发送授权中的 bindingVersion 必须为正整数。");
  }
  const targetChatId = validateFeishuTargetChatId(raw["targetChatId"]);
  const { recipientIdType, recipientId } = validateFeishuRecipient(raw["recipientIdType"], raw["recipientId"]);
  let bindingDigest: string | null = null;
  if (raw["bindingDigest"] !== undefined && raw["bindingDigest"] !== null) {
    if (typeof raw["bindingDigest"] !== "string" || !/^[a-f0-9]{64}$/.test(raw["bindingDigest"])) {
      throw new FeishuConfigError(400, "invalid_real_delivery_authorization", "真实发送授权中的 bindingDigest 无效。");
    }
    bindingDigest = raw["bindingDigest"];
  }
  let authorizedAt: string;
  if (raw["authorizedAt"] !== undefined) {
    if (!isCanonicalTimestamp(raw["authorizedAt"])) {
      throw new FeishuConfigError(400, "invalid_real_delivery_authorization", "真实发送授权中的 authorizedAt 必须为标准 ISO 时间戳。");
    }
    authorizedAt = raw["authorizedAt"];
  } else {
    authorizedAt = new Date(readClockMs(defaultNow)).toISOString();
  }
  let authorizedBy = "local_operator";
  if (raw["authorizedBy"] !== undefined) {
    if (typeof raw["authorizedBy"] !== "string") {
      throw new FeishuConfigError(400, "invalid_real_delivery_authorization", "真实发送授权中的 authorizedBy 必须为字符串。");
    }
    const trimmed = raw["authorizedBy"].trim();
    if (!SAFE_OPERATOR_PATTERN.test(trimmed) || redactText(trimmed) !== trimmed) {
      throw new FeishuConfigError(400, "invalid_real_delivery_authorization", "真实发送授权中的 authorizedBy 包含不安全字符。");
    }
    authorizedBy = trimmed;
  }
  return {
    projectId,
    bindingId,
    bindingVersion,
    targetChatId,
    recipientIdType,
    recipientId,
    bindingDigest,
    authorizedAt,
    authorizedBy,
  };
}

export function matchesFeishuRealDeliveryAuthorization(
  snapshot: Pick<
    FeishuNotificationTargetBindingSnapshot,
    "projectId" | "bindingId" | "bindingVersion" | "bindingDigest" | "targetChatId" | "recipientIdType" | "recipientId"
  >,
  authorization: ValidatedFeishuRealDeliveryAuthorization,
): { readonly ok: true } | { readonly ok: false; readonly code: "feishu_real_delivery_unauthorized"; readonly reason: string } {
  if (
    snapshot.projectId !== authorization.projectId ||
    snapshot.bindingId !== authorization.bindingId ||
    snapshot.bindingVersion !== authorization.bindingVersion ||
    snapshot.targetChatId !== authorization.targetChatId ||
    snapshot.recipientIdType !== authorization.recipientIdType ||
    snapshot.recipientId !== authorization.recipientId ||
    (authorization.bindingDigest !== null && snapshot.bindingDigest !== authorization.bindingDigest)
  ) {
    return {
      ok: false,
      code: "feishu_real_delivery_unauthorized",
      reason: "当前项目、目标群、指定接收人或绑定版本不在已批准的真实飞书授权范围内，已拒绝外发。",
    };
  }
  return { ok: true };
}

export function computeFeishuBindingDigest(input: {
  readonly bindingId: string;
  readonly projectId: string;
  readonly bindingVersion: number;
  readonly status: FeishuBindingStatus;
  readonly enabled: boolean;
  readonly targetChatId: string;
  readonly recipientIdType: FeishuRecipientIdType;
  readonly recipientId: string;
  readonly recipientDisplayName: string | null;
  readonly credentialRef: FeishuCredentialRef;
}): string {
  const canonical = JSON.stringify([
    "feishu-binding-v1",
    input.bindingId,
    input.projectId,
    input.bindingVersion,
    input.status,
    input.enabled,
    input.targetChatId,
    input.recipientIdType,
    input.recipientId,
    input.recipientDisplayName,
    input.credentialRef.kind,
    input.credentialRef.appIdEnvVar,
    input.credentialRef.appSecretEnvVar,
  ]);
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

export function computeFeishuTargetBindingSha256(snapshotJson: string): string {
  return createHash("sha256").update(snapshotJson, "utf8").digest("hex");
}

export function buildFeishuTargetBindingSnapshot(
  binding: FeishuProjectBindingView,
  options?: {
    readonly enqueuedTransportMode?: FeishuTransportMode;
    readonly enqueuedAt?: string;
  },
): {
  readonly snapshot: FeishuNotificationTargetBindingSnapshot;
  readonly snapshotJson: string;
  readonly snapshotSha256: string;
} {
  const enqueuedTransportMode = assertValidFeishuTransportMode(options?.enqueuedTransportMode);
  const enqueuedAt = options?.enqueuedAt ?? binding.updatedAt;
  if (!isCanonicalTimestamp(enqueuedAt)) {
    throw new FeishuConfigError(400, "feishu_binding_snapshot_invalid", "飞书绑定快照 enqueuedAt 时间戳格式无效。");
  }
  const snapshot: FeishuNotificationTargetBindingSnapshot = {
    schemaVersion: 1,
    bindingId: binding.bindingId,
    projectId: binding.projectId,
    bindingVersion: binding.bindingVersion,
    bindingDigest: binding.bindingDigest,
    targetChatId: binding.targetChatId,
    recipientIdType: binding.recipientIdType,
    recipientId: binding.recipientId,
    recipientDisplayName: binding.recipientDisplayName,
    credentialRef: {
      kind: "env",
      appIdEnvVar: binding.credentialRef.appIdEnvVar,
      appSecretEnvVar: binding.credentialRef.appSecretEnvVar,
    },
    enqueuedTransportMode,
    enqueuedAt,
  };
  const snapshotJson = JSON.stringify(snapshot);
  const snapshotSha256 = computeFeishuTargetBindingSha256(snapshotJson);
  return { snapshot, snapshotJson, snapshotSha256 };
}

function isSafePlainTextValue(value: string, extraSecrets?: readonly string[]): boolean {
  const sanitizeOpts = extraSecrets !== undefined ? { extraSecrets } : undefined;
  return redactText(value, extraSecrets) === value && sanitizeNotificationText(value, sanitizeOpts) === value;
}

export function validateProjectId(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new FeishuConfigError(400, "invalid_project_id", "projectId 必须为非空字符串。");
  }
  const trimmed = raw.trim();
  if (!SAFE_PROJECT_ID_PATTERN.test(trimmed) || !isSafePlainTextValue(trimmed)) {
    throw new FeishuConfigError(400, "invalid_project_id", "projectId 格式无效或包含不安全字符。");
  }
  return trimmed;
}

export function validateFeishuTargetChatId(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new FeishuConfigError(400, "invalid_target_chat_id", "目标群 ID（targetChatId）必须为字符串。");
  }
  const trimmed = raw.trim();
  if (
    !FEISHU_CHAT_ID_PATTERN.test(trimmed) ||
    FORBIDDEN_SECRET_PREFIX_PATTERN.test(trimmed) ||
    !isSafePlainTextValue(trimmed)
  ) {
    throw new FeishuConfigError(
      400,
      "invalid_target_chat_id",
      "目标群 ID 必须为有效的飞书群标识（以 oc_ 开头，仅含字母、数字、下划线或连字符），禁止填入 URL 或密钥。",
    );
  }
  return trimmed;
}

export function validateFeishuRecipient(
  rawType: unknown,
  rawId: unknown,
): { readonly recipientIdType: FeishuRecipientIdType; readonly recipientId: string } {
  if (!isFeishuRecipientIdType(rawType)) {
    throw new FeishuConfigError(
      400,
      "invalid_recipient_id_type",
      "接收人标识类型仅支持 open_id 或 user_id。",
    );
  }
  if (typeof rawId !== "string") {
    throw new FeishuConfigError(400, "invalid_recipient_id", "指定接收人 ID（recipientId）必须为字符串。");
  }
  const trimmed = rawId.trim();
  if (trimmed.toLowerCase() === "all") {
    throw new FeishuConfigError(
      400,
      "invalid_recipient_id",
      "禁止绑定 @all 全员提醒，必须指定具体接收人。",
    );
  }
  const pattern = rawType === "open_id" ? FEISHU_OPEN_ID_PATTERN : FEISHU_USER_ID_PATTERN;
  if (
    !pattern.test(trimmed) ||
    FORBIDDEN_SECRET_PREFIX_PATTERN.test(trimmed) ||
    !isSafePlainTextValue(trimmed)
  ) {
    throw new FeishuConfigError(
      400,
      "invalid_recipient_id",
      rawType === "open_id"
        ? "open_id 必须以 ou_ 开头且仅包含安全字符。"
        : "user_id 格式无效，仅允许字母、数字及 . _ - 且不能包含密钥或路径。",
    );
  }
  return { recipientIdType: rawType, recipientId: trimmed };
}

export function validateFeishuRecipientDisplayName(raw: unknown): string | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (typeof raw !== "string") {
    throw new FeishuConfigError(400, "invalid_recipient_display_name", "接收人显示名必须为字符串或空。");
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (
    trimmed.length > MAX_DISPLAY_NAME_LENGTH ||
    CONTROL_OR_TAG_PATTERN.test(trimmed) ||
    redactText(trimmed) !== trimmed
  ) {
    throw new FeishuConfigError(
      400,
      "invalid_recipient_display_name",
      "接收人显示名不可超过 64 字符，且不得包含换行、尖括号、控制字符或敏感凭据特征。",
    );
  }
  return trimmed;
}

function validateDedicatedEnvVarName(raw: unknown, fieldLabel: string): string {
  if (typeof raw !== "string") {
    throw new FeishuConfigError(
      400,
      "invalid_credential_ref",
      `${fieldLabel} 必须为服务端专用环境变量名，禁止传入明文凭据。`,
    );
  }
  const trimmed = raw.trim();
  if (
    FORBIDDEN_SECRET_PREFIX_PATTERN.test(trimmed) ||
    !DEDICATED_FEISHU_ENV_VAR_PATTERN.test(trimmed) ||
    redactText(trimmed) !== trimmed
  ) {
    throw new FeishuConfigError(
      400,
      "invalid_credential_ref",
      `${fieldLabel} 必须使用飞书专用环境变量名（如 SOLOFORGE_FEISHU_APP_ID / FEISHU_APP_SECRET），禁止填写明文密钥、Webhook URL 或通用系统环境变量。`,
    );
  }
  return trimmed;
}

export function validateFeishuCredentialRef(raw: unknown): FeishuCredentialRef {
  if (!isRecord(raw)) {
    throw new FeishuConfigError(
      400,
      "invalid_credential_ref",
      "credentialRef 必须为对象，且仅允许服务端环境变量引用（kind: 'env'）。",
    );
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_CREDENTIAL_REF_KEYS.has(key)) {
      throw new FeishuConfigError(
        400,
        "plaintext_secret_forbidden",
        `credentialRef 包含不允许的字段 "${redactText(key)}"；禁止传入明文凭据、Token 或 Webhook。`,
      );
    }
  }
  if (raw["kind"] !== "env") {
    throw new FeishuConfigError(
      400,
      "invalid_credential_ref",
      "credentialRef.kind 仅支持 'env'（服务端环境变量引用）。",
    );
  }
  const appIdEnvVar = validateDedicatedEnvVarName(raw["appIdEnvVar"], "credentialRef.appIdEnvVar");
  const appSecretEnvVar = validateDedicatedEnvVarName(raw["appSecretEnvVar"], "credentialRef.appSecretEnvVar");
  if (appIdEnvVar === appSecretEnvVar) {
    throw new FeishuConfigError(
      400,
      "invalid_credential_ref",
      "appIdEnvVar 与 appSecretEnvVar 不能指向同一个环境变量。",
    );
  }
  return {
    kind: "env",
    appIdEnvVar,
    appSecretEnvVar,
  };
}

export function parseExpectedBindingVersion(raw: unknown): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) {
    throw new FeishuConfigError(400, "invalid_binding_version", "expectedBindingVersion 必须为非负整数。");
  }
  return raw;
}

export function parseSaveFeishuBindingBody(
  projectId: string,
  body: Readonly<Record<string, unknown>>,
): SaveFeishuNotificationBindingInput {
  const validProjectId = validateProjectId(projectId);
  for (const key of Object.keys(body)) {
    if (!ALLOWED_SAVE_INPUT_KEYS.has(key)) {
      throw new FeishuConfigError(
        400,
        "unexpected_field",
        `飞书绑定配置包含不允许的字段 "${redactText(key)}"；禁止传入明文密钥或未授权参数。`,
      );
    }
  }
  const targetChatId = validateFeishuTargetChatId(body["targetChatId"]);
  const { recipientIdType, recipientId } = validateFeishuRecipient(
    body["recipientIdType"],
    body["recipientId"],
  );
  const recipientDisplayName = validateFeishuRecipientDisplayName(body["recipientDisplayName"]);
  const credentialRef = validateFeishuCredentialRef(body["credentialRef"]);
  let enabled: boolean | undefined;
  if (body["enabled"] !== undefined) {
    if (typeof body["enabled"] !== "boolean") {
      throw new FeishuConfigError(400, "invalid_enabled_flag", "enabled 必须为布尔值。");
    }
    enabled = body["enabled"];
  }
  const expectedBindingVersion = parseExpectedBindingVersion(body["expectedBindingVersion"]);
  return {
    projectId: validProjectId,
    targetChatId,
    recipientIdType,
    recipientId,
    recipientDisplayName,
    credentialRef,
    ...(enabled !== undefined ? { enabled } : {}),
    ...(expectedBindingVersion !== undefined ? { expectedBindingVersion } : {}),
  };
}

export function parseFeishuTargetBindingSnapshot(
  rawJson: string,
  expectedSha256: string,
): FeishuNotificationTargetBindingSnapshot {
  const actualSha = computeFeishuTargetBindingSha256(rawJson);
  if (actualSha !== expectedSha256) {
    throw new FeishuConfigError(
      400,
      "feishu_binding_snapshot_invalid",
      "通知记录中的飞书绑定快照摘要不匹配。",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new FeishuConfigError(400, "feishu_binding_snapshot_invalid", "通知记录中的飞书绑定快照 JSON 已损坏。");
  }
  if (!isRecord(parsed)) {
    throw new FeishuConfigError(400, "feishu_binding_snapshot_invalid", "通知记录中的飞书绑定快照必须为对象。");
  }
  const keys = Object.keys(parsed);
  if (keys.length !== ALLOWED_SNAPSHOT_KEYS.size || !keys.every((k) => ALLOWED_SNAPSHOT_KEYS.has(k))) {
    throw new FeishuConfigError(400, "feishu_binding_snapshot_invalid", "通知记录中的飞书绑定快照字段不完整或包含非法字段。");
  }
  if (parsed["schemaVersion"] !== 1) {
    throw new FeishuConfigError(400, "feishu_binding_snapshot_invalid", "不支持的飞书绑定快照版本。");
  }
  const bindingId = parsed["bindingId"];
  if (typeof bindingId !== "string" || !SAFE_BINDING_ID_PATTERN.test(bindingId)) {
    throw new FeishuConfigError(400, "feishu_binding_snapshot_invalid", "飞书绑定快照中的 bindingId 无效。");
  }
  const projectId = validateProjectId(parsed["projectId"]);
  const bindingVersion = parsed["bindingVersion"];
  if (typeof bindingVersion !== "number" || !Number.isSafeInteger(bindingVersion) || bindingVersion < 1) {
    throw new FeishuConfigError(400, "feishu_binding_snapshot_invalid", "飞书绑定快照中的 bindingVersion 无效。");
  }
  const bindingDigest = parsed["bindingDigest"];
  if (typeof bindingDigest !== "string" || !/^[a-f0-9]{64}$/.test(bindingDigest)) {
    throw new FeishuConfigError(400, "feishu_binding_snapshot_invalid", "飞书绑定快照中的 bindingDigest 无效。");
  }
  const targetChatId = validateFeishuTargetChatId(parsed["targetChatId"]);
  const { recipientIdType, recipientId } = validateFeishuRecipient(
    parsed["recipientIdType"],
    parsed["recipientId"],
  );
  const recipientDisplayName = validateFeishuRecipientDisplayName(parsed["recipientDisplayName"]);
  const credentialRef = validateFeishuCredentialRef(parsed["credentialRef"]);
  const rawMode = parsed["enqueuedTransportMode"];
  if (!isFeishuTransportMode(rawMode)) {
    throw new FeishuConfigError(400, "feishu_binding_snapshot_invalid", "飞书绑定快照中的 enqueuedTransportMode 无效。");
  }
  const enqueuedAt = parsed["enqueuedAt"];
  if (!isCanonicalTimestamp(enqueuedAt)) {
    throw new FeishuConfigError(400, "feishu_binding_snapshot_invalid", "飞书绑定快照中的 enqueuedAt 时间戳无效。");
  }
  const expectedActiveDigest = computeFeishuBindingDigest({
    bindingId,
    projectId,
    bindingVersion,
    status: "active",
    enabled: true,
    targetChatId,
    recipientIdType,
    recipientId,
    recipientDisplayName,
    credentialRef,
  });
  if (bindingDigest !== expectedActiveDigest) {
    throw new FeishuConfigError(
      400,
      "feishu_binding_snapshot_invalid",
      "飞书绑定快照内容与 bindingDigest 不一致。",
    );
  }
  return {
    schemaVersion: 1,
    bindingId,
    projectId,
    bindingVersion,
    bindingDigest,
    targetChatId,
    recipientIdType,
    recipientId,
    recipientDisplayName,
    credentialRef,
    enqueuedTransportMode: rawMode,
    enqueuedAt,
  };
}

/**
 * Resolves the authoritative projectId from a frozen task configSnapshot.
 * Verifies agreement when both v03b1.project.id and v03cPractice.projectId exist.
 */
export function resolveTaskProjectId(task: Pick<TaskRecord, "configSnapshot">): string | null {
  const snapshot = task.configSnapshot;
  if (!isRecord(snapshot)) {
    return null;
  }
  let fromV03b1: string | null = null;
  const v03b1 = snapshot["v03b1"];
  if (isRecord(v03b1)) {
    const project = v03b1["project"];
    if (isRecord(project) && typeof project["id"] === "string" && project["id"].trim().length > 0) {
      fromV03b1 = project["id"].trim();
    }
  }
  let fromV03c: string | null = null;
  const v03c = snapshot["v03cPractice"];
  if (isRecord(v03c) && typeof v03c["projectId"] === "string" && v03c["projectId"].trim().length > 0) {
    fromV03c = v03c["projectId"].trim();
  }
  if (fromV03b1 !== null && fromV03c !== null && fromV03b1 !== fromV03c) {
    throw new FeishuConfigError(
      409,
      "feishu_cross_project_mismatch",
      "任务配置快照中的项目标识不一致，拒绝用于飞书路由。",
    );
  }
  const fromRoot =
    typeof snapshot["projectId"] === "string" && snapshot["projectId"].trim().length > 0
      ? snapshot["projectId"].trim()
      : null;
  const resolved = fromV03b1 ?? fromV03c ?? fromRoot;
  if (resolved === null) {
    return null;
  }
  if (fromRoot !== null && fromRoot !== resolved) {
    throw new FeishuConfigError(
      409,
      "feishu_cross_project_mismatch",
      "任务配置快照中的 projectId 与项目绑定不一致，拒绝用于飞书路由。",
    );
  }
  return validateProjectId(resolved);
}

function parseBindingRowChecked(
  row: SqlRow,
): { readonly ok: true; readonly binding: FeishuProjectBindingView } | { readonly ok: false; readonly code: string; readonly reason: string } {
  try {
    const rawProjectId = row["project_id"];
    const rawBindingId = row["binding_id"];
    const rawVersion = row["binding_version"];
    const rawDigest = row["binding_digest"];
    const rawStatus = row["status"];
    const rawEnabled = row["enabled"];
    const rawChatId = row["target_chat_id"];
    const rawRecipientType = row["recipient_id_type"];
    const rawRecipientId = row["recipient_id"];
    const rawDisplayName = row["recipient_display_name"];
    const rawCredRefJson = row["credential_ref_json"];
    const rawCreatedAt = row["created_at"];
    const rawUpdatedAt = row["updated_at"];
    const rawRevokedAt = row["revoked_at"];

    const projectId = validateProjectId(rawProjectId);
    if (typeof rawBindingId !== "string" || !SAFE_BINDING_ID_PATTERN.test(rawBindingId)) {
      return { ok: false, code: "corrupted_feishu_binding", reason: "已保存的飞书绑定 ID 格式异常。" };
    }
    const bindingVersion = typeof rawVersion === "bigint" ? Number(rawVersion) : rawVersion;
    if (typeof bindingVersion !== "number" || !Number.isSafeInteger(bindingVersion) || bindingVersion < 1) {
      return { ok: false, code: "corrupted_feishu_binding", reason: "已保存的飞书绑定版本号无效。" };
    }
    if (typeof rawDigest !== "string" || !/^[a-f0-9]{64}$/.test(rawDigest)) {
      return { ok: false, code: "corrupted_feishu_binding", reason: "已保存的飞书绑定摘要格式无效。" };
    }
    if (!isFeishuBindingStatus(rawStatus)) {
      return { ok: false, code: "corrupted_feishu_binding", reason: "已保存的飞书绑定状态无效。" };
    }
    const enabledNum = typeof rawEnabled === "bigint" ? Number(rawEnabled) : rawEnabled;
    if (enabledNum !== 0 && enabledNum !== 1) {
      return { ok: false, code: "corrupted_feishu_binding", reason: "已保存的飞书绑定启用标记无效。" };
    }
    const enabled = enabledNum === 1;
    if (rawStatus === "active" && !enabled) {
      return { ok: false, code: "corrupted_feishu_binding", reason: "飞书绑定状态与启用标记不一致（active 必须 enabled=true）。" };
    }
    if ((rawStatus === "disabled" || rawStatus === "revoked") && enabled) {
      return { ok: false, code: "corrupted_feishu_binding", reason: "飞书绑定状态与启用标记不一致（disabled/revoked 必须 enabled=false）。" };
    }
    if (!isCanonicalTimestamp(rawCreatedAt) || !isCanonicalTimestamp(rawUpdatedAt)) {
      return { ok: false, code: "corrupted_feishu_binding", reason: "已保存的飞书绑定时间戳格式无效。" };
    }
    let revokedAt: string | null = null;
    if (rawRevokedAt !== null && rawRevokedAt !== undefined) {
      if (!isCanonicalTimestamp(rawRevokedAt)) {
        return { ok: false, code: "corrupted_feishu_binding", reason: "已保存的飞书绑定撤销时间格式无效。" };
      }
      revokedAt = rawRevokedAt;
    }
    if (rawStatus === "revoked" && revokedAt === null) {
      return { ok: false, code: "corrupted_feishu_binding", reason: "已撤销的飞书绑定缺少 revoked_at 时间戳。" };
    }
    if (rawStatus !== "revoked" && revokedAt !== null) {
      return { ok: false, code: "corrupted_feishu_binding", reason: "未撤销的飞书绑定不应包含 revoked_at 时间戳。" };
    }

    const targetChatId = validateFeishuTargetChatId(rawChatId);
    const { recipientIdType, recipientId } = validateFeishuRecipient(rawRecipientType, rawRecipientId);
    const recipientDisplayName = validateFeishuRecipientDisplayName(
      rawDisplayName === undefined ? null : rawDisplayName,
    );
    if (typeof rawCredRefJson !== "string") {
      return { ok: false, code: "corrupted_feishu_binding", reason: "已保存的凭据引用缺失或格式错误。" };
    }
    const parsedCredRef: unknown = JSON.parse(rawCredRefJson);
    const credentialRef = validateFeishuCredentialRef(parsedCredRef);

    const expectedDigest = computeFeishuBindingDigest({
      bindingId: rawBindingId,
      projectId,
      bindingVersion,
      status: rawStatus,
      enabled,
      targetChatId,
      recipientIdType,
      recipientId,
      recipientDisplayName,
      credentialRef,
    });
    if (rawDigest !== expectedDigest) {
      return { ok: false, code: "feishu_binding_digest_mismatch", reason: "已保存的飞书绑定摘要校验失败（配置可能被篡改）。" };
    }

    return {
      ok: true,
      binding: {
        bindingId: rawBindingId,
        projectId,
        bindingVersion,
        bindingDigest: rawDigest,
        status: rawStatus,
        enabled,
        targetChatId,
        recipientIdType,
        recipientId,
        recipientDisplayName,
        credentialRef,
        createdAt: rawCreatedAt,
        updatedAt: rawUpdatedAt,
        revokedAt,
      },
    };
  } catch (err: unknown) {
    if (err instanceof FeishuConfigError) {
      return { ok: false, code: err.code, reason: redactText(err.message) };
    }
    return { ok: false, code: "corrupted_feishu_binding", reason: "已保存的飞书绑定记录已损坏，无法读取。" };
  }
}

export function inspectFeishuNotificationBindingWithDb(
  db: DatabaseSync,
  projectId: string,
): FeishuBindingInspectResult {
  if (!hasFeishuNotificationBindingsTable(db)) {
    return { binding: null, corrupted: null };
  }
  const row = db
    .prepare("SELECT * FROM feishu_notification_bindings WHERE project_id = ?")
    .get(projectId) as SqlRow | undefined;
  if (row === undefined) {
    return { binding: null, corrupted: null };
  }
  const parsed = parseBindingRowChecked(row);
  if (!parsed.ok) {
    return { binding: null, corrupted: { code: parsed.code, reason: parsed.reason } };
  }
  return { binding: parsed.binding, corrupted: null };
}

export function inspectFeishuNotificationBinding(
  store: SqliteStateStore,
  projectId: string,
): FeishuBindingInspectResult {
  const validProjectId = validateProjectId(projectId);
  return store.withReadConnection((db) => inspectFeishuNotificationBindingWithDb(db, validProjectId));
}

export function getFeishuNotificationBinding(
  store: SqliteStateStore,
  projectId: string,
): FeishuProjectBindingView | null {
  const inspected = inspectFeishuNotificationBinding(store, projectId);
  if (inspected.corrupted !== null) {
    throw new FeishuConfigError(500, inspected.corrupted.code, inspected.corrupted.reason);
  }
  return inspected.binding;
}

export function listFeishuNotificationBindings(store: SqliteStateStore): FeishuBindingListResult {
  return store.withReadConnection((db) => {
    if (!hasFeishuNotificationBindingsTable(db)) {
      return { bindings: [], corrupted: [] };
    }
    const rows = db
      .prepare("SELECT * FROM feishu_notification_bindings ORDER BY updated_at DESC, project_id ASC")
      .all() as SqlRow[];
    const bindings: FeishuProjectBindingView[] = [];
    const corrupted: { readonly projectId: string | null; readonly code: string; readonly reason: string }[] = [];
    for (const row of rows) {
      const parsed = parseBindingRowChecked(row);
      if (parsed.ok) {
        bindings.push(parsed.binding);
      } else {
        const rawProj = typeof row["project_id"] === "string" ? redactText(row["project_id"]) : null;
        corrupted.push({ projectId: rawProj, code: parsed.code, reason: parsed.reason });
      }
    }
    return { bindings, corrupted };
  });
}

export function saveFeishuNotificationBinding(
  store: SqliteStateStore,
  input: SaveFeishuNotificationBindingInput,
): FeishuProjectBindingView {
  const projectId = validateProjectId(input.projectId);
  const targetChatId = validateFeishuTargetChatId(input.targetChatId);
  const { recipientIdType, recipientId } = validateFeishuRecipient(input.recipientIdType, input.recipientId);
  const recipientDisplayName = validateFeishuRecipientDisplayName(input.recipientDisplayName);
  const credentialRef = validateFeishuCredentialRef(input.credentialRef);
  const expectedVersion = parseExpectedBindingVersion(input.expectedBindingVersion);
  if (input.enabled !== undefined && typeof input.enabled !== "boolean") {
    throw new FeishuConfigError(400, "invalid_enabled_flag", "enabled 必须为布尔值。");
  }

  return store.runInTransactionWithConnection((db) => {
    if (!hasFeishuNotificationBindingsTable(db)) {
      throw new FeishuConfigError(500, "feishu_binding_table_missing", "飞书绑定存储表未初始化。");
    }
    const nowIso = new Date(readClockMs(input.now)).toISOString();
    const inspected = inspectFeishuNotificationBindingWithDb(db, projectId);
    if (inspected.corrupted !== null) {
      throw new FeishuConfigError(500, inspected.corrupted.code, inspected.corrupted.reason);
    }
    const current = inspected.binding;

    if (current === null) {
      if (expectedVersion !== undefined && expectedVersion !== 0) {
        throw new FeishuConfigError(
          409,
          "binding_version_conflict",
          "当前项目尚无飞书绑定配置，请重新载入后再保存。",
          { expectedBindingVersion: expectedVersion, currentBindingVersion: 0 },
        );
      }
      const enabled = input.enabled ?? false;
      const status: FeishuBindingStatus = enabled ? "active" : "disabled";
      const bindingId = `fb-${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      const bindingVersion = 1;
      const bindingDigest = computeFeishuBindingDigest({
        bindingId,
        projectId,
        bindingVersion,
        status,
        enabled,
        targetChatId,
        recipientIdType,
        recipientId,
        recipientDisplayName,
        credentialRef,
      });
      db.prepare(
        `INSERT INTO feishu_notification_bindings (
          project_id,
          binding_id,
          binding_version,
          binding_digest,
          status,
          enabled,
          target_chat_id,
          recipient_id_type,
          recipient_id,
          recipient_display_name,
          credential_ref_json,
          created_at,
          updated_at,
          revoked_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      ).run(
        projectId,
        bindingId,
        bindingVersion,
        bindingDigest,
        status,
        enabled ? 1 : 0,
        targetChatId,
        recipientIdType,
        recipientId,
        recipientDisplayName,
        JSON.stringify(credentialRef),
        nowIso,
        nowIso,
      );
      return {
        bindingId,
        projectId,
        bindingVersion,
        bindingDigest,
        status,
        enabled,
        targetChatId,
        recipientIdType,
        recipientId,
        recipientDisplayName,
        credentialRef,
        createdAt: nowIso,
        updatedAt: nowIso,
        revokedAt: null,
      };
    }

    if (expectedVersion !== undefined && current.bindingVersion !== expectedVersion) {
      throw new FeishuConfigError(
        409,
        "binding_version_conflict",
        "飞书绑定配置已被其他操作更新，请重新载入最新配置后再保存。",
        { expectedBindingVersion: expectedVersion, currentBindingVersion: current.bindingVersion },
      );
    }

    // Re-binding after revocation generates a brand-new bindingId AND keeps version monotonic
    // so previously revoked notifications can never match the new binding.
    const bindingId =
      current.status === "revoked"
        ? `fb-${randomUUID().replace(/-/g, "").slice(0, 16)}`
        : current.bindingId;
    const bindingVersion = current.bindingVersion + 1;
    const enabled =
      input.enabled !== undefined
        ? input.enabled
        : current.status === "revoked"
          ? false
          : current.enabled;
    const status: FeishuBindingStatus = enabled ? "active" : "disabled";
    const bindingDigest = computeFeishuBindingDigest({
      bindingId,
      projectId,
      bindingVersion,
      status,
      enabled,
      targetChatId,
      recipientIdType,
      recipientId,
      recipientDisplayName,
      credentialRef,
    });
    const update = db
      .prepare(
        `UPDATE feishu_notification_bindings
         SET binding_id = ?,
             binding_version = ?,
             binding_digest = ?,
             status = ?,
             enabled = ?,
             target_chat_id = ?,
             recipient_id_type = ?,
             recipient_id = ?,
             recipient_display_name = ?,
             credential_ref_json = ?,
             updated_at = ?,
             revoked_at = NULL
         WHERE project_id = ? AND binding_version = ?`,
      )
      .run(
        bindingId,
        bindingVersion,
        bindingDigest,
        status,
        enabled ? 1 : 0,
        targetChatId,
        recipientIdType,
        recipientId,
        recipientDisplayName,
        JSON.stringify(credentialRef),
        nowIso,
        projectId,
        current.bindingVersion,
      );
    if (Number(update.changes) !== 1) {
      throw new FeishuConfigError(
        409,
        "binding_version_conflict",
        "飞书绑定配置并发变更，请重新载入后重试。",
      );
    }
    return {
      bindingId,
      projectId,
      bindingVersion,
      bindingDigest,
      status,
      enabled,
      targetChatId,
      recipientIdType,
      recipientId,
      recipientDisplayName,
      credentialRef,
      createdAt: current.createdAt,
      updatedAt: nowIso,
      revokedAt: null,
    };
  });
}

export function revokeFeishuNotificationBinding(
  store: SqliteStateStore,
  projectId: string,
  options?: RevokeFeishuNotificationBindingOptions,
): FeishuProjectBindingView {
  const validProjectId = validateProjectId(projectId);
  const expectedVersion = parseExpectedBindingVersion(options?.expectedBindingVersion);
  return store.runInTransactionWithConnection((db) => {
    if (!hasFeishuNotificationBindingsTable(db)) {
      throw new FeishuConfigError(404, "binding_not_found", "当前项目尚未配置飞书绑定。");
    }
    const nowIso = new Date(readClockMs(options?.now)).toISOString();
    const inspected = inspectFeishuNotificationBindingWithDb(db, validProjectId);
    if (inspected.corrupted !== null) {
      throw new FeishuConfigError(500, inspected.corrupted.code, inspected.corrupted.reason);
    }
    const current = inspected.binding;
    if (current === null) {
      throw new FeishuConfigError(404, "binding_not_found", "当前项目尚未配置飞书绑定。");
    }
    if (expectedVersion !== undefined && current.bindingVersion !== expectedVersion) {
      throw new FeishuConfigError(
        409,
        "binding_version_conflict",
        "飞书绑定版本已变化，请重新载入后再撤销。",
        { expectedBindingVersion: expectedVersion, currentBindingVersion: current.bindingVersion },
      );
    }
    return revokeBindingRow(db, current, nowIso);
  });
}

// Called in the same write transaction as workbench project removal.
export function revokeRemovedProjectBinding(db: DatabaseSync, projectId: string): void {
  const { binding } = inspectFeishuNotificationBindingWithDb(db, projectId);
  if (binding !== null) revokeBindingRow(db, binding, new Date().toISOString());
}

function revokeBindingRow(db: DatabaseSync, current: FeishuProjectBindingView, nowIso: string): FeishuProjectBindingView {
  if (current.status === "revoked") {
    return current;
  }
  const bindingVersion = current.bindingVersion + 1;
  const bindingDigest = computeFeishuBindingDigest({
    bindingId: current.bindingId,
    projectId: current.projectId,
    bindingVersion,
    status: "revoked",
    enabled: false,
    targetChatId: current.targetChatId,
    recipientIdType: current.recipientIdType,
    recipientId: current.recipientId,
    recipientDisplayName: current.recipientDisplayName,
    credentialRef: current.credentialRef,
  });
  const update = db
    .prepare(
      `UPDATE feishu_notification_bindings
       SET binding_version = ?,
           binding_digest = ?,
           status = 'revoked',
           enabled = 0,
           updated_at = ?,
           revoked_at = ?
       WHERE project_id = ? AND binding_version = ?`,
    )
    .run(bindingVersion, bindingDigest, nowIso, nowIso, current.projectId, current.bindingVersion);
  if (Number(update.changes) !== 1) {
    throw new FeishuConfigError(409, "binding_version_conflict", "飞书绑定并发变更，请重新载入后重试。");
  }
  return {
    ...current,
    bindingVersion,
    bindingDigest,
    status: "revoked",
    enabled: false,
    updatedAt: nowIso,
    revokedAt: nowIso,
  };
}

function isValidResolvedSecretValue(value: string, minLen: number, maxLen: number): boolean {
  if (value.length < minLen || value.length > maxLen) {
    return false;
  }
  return !/[\s\u0000-\u001f\u007f]/.test(value);
}

/**
 * Resolves server-side Feishu credentials solely from validated environment variable references.
 * Returned credential values are strictly for internal server-side transport use and must NEVER
 * be persisted to SQLite, returned to frontend callers, or written to logs.
 */
export function resolveFeishuCredentials(
  credentialRef: FeishuCredentialRef,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ResolvedFeishuCredentialsResult {
  let validated: FeishuCredentialRef;
  try {
    validated = validateFeishuCredentialRef(credentialRef);
  } catch (err: unknown) {
    return {
      ok: false,
      code: "invalid_credential_ref",
      reason: err instanceof Error ? redactText(err.message) : "凭据引用无效。",
      extraSecrets: [],
      credentialCheck: {
        appIdEnvVar: null,
        appIdStatus: "invalid",
        appSecretEnvVar: null,
        appSecretStatus: "invalid",
      },
    };
  }
  const rawAppId = env[validated.appIdEnvVar];
  const rawAppSecret = env[validated.appSecretEnvVar];
  const extraSecrets: string[] = [];
  if (typeof rawAppId === "string" && rawAppId.trim().length > 0) {
    extraSecrets.push(rawAppId, rawAppId.trim());
  }
  if (typeof rawAppSecret === "string" && rawAppSecret.trim().length > 0) {
    extraSecrets.push(rawAppSecret, rawAppSecret.trim());
  }

  let appIdStatus: "present" | "missing" | "invalid";
  if (rawAppId === undefined || rawAppId.trim().length === 0) {
    appIdStatus = "missing";
  } else if (!isValidResolvedSecretValue(rawAppId.trim(), MIN_APP_ID_LENGTH, MAX_APP_ID_LENGTH)) {
    appIdStatus = "invalid";
  } else {
    appIdStatus = "present";
  }

  let appSecretStatus: "present" | "missing" | "invalid";
  if (rawAppSecret === undefined || rawAppSecret.trim().length === 0) {
    appSecretStatus = "missing";
  } else if (!isValidResolvedSecretValue(rawAppSecret.trim(), MIN_APP_SECRET_LENGTH, MAX_APP_SECRET_LENGTH)) {
    appSecretStatus = "invalid";
  } else if (appIdStatus === "present" && rawAppSecret.trim() === rawAppId?.trim()) {
    appSecretStatus = "invalid";
  } else {
    appSecretStatus = "present";
  }

  const credentialCheck: FeishuPreflightCredentialCheck = {
    appIdEnvVar: validated.appIdEnvVar,
    appIdStatus,
    appSecretEnvVar: validated.appSecretEnvVar,
    appSecretStatus,
  };

  if (appIdStatus !== "present" || appSecretStatus !== "present") {
    const missingParts: string[] = [];
    if (appIdStatus === "missing") missingParts.push(`${validated.appIdEnvVar}（缺失）`);
    if (appIdStatus === "invalid") missingParts.push(`${validated.appIdEnvVar}（格式无效）`);
    if (appSecretStatus === "missing") missingParts.push(`${validated.appSecretEnvVar}（缺失）`);
    if (appSecretStatus === "invalid") missingParts.push(`${validated.appSecretEnvVar}（格式无效）`);
    return {
      ok: false,
      code: "credential_missing",
      reason: `服务端飞书凭据引用未就绪：${missingParts.join("、")}。请在本地服务端环境中设置对应专用环境变量。`,
      extraSecrets,
      credentialCheck,
    };
  }

  return {
    ok: true,
    appId: rawAppId!.trim(),
    appSecret: rawAppSecret!.trim(),
    extraSecrets,
    credentialCheck,
  };
}

export function verifyFeishuBindingConsistencyWithDb(
  db: DatabaseSync,
  input: {
    readonly expectedProjectId: string;
    readonly snapshot: FeishuNotificationTargetBindingSnapshot;
    readonly snapshotJson?: string;
    readonly snapshotSha256?: string;
  },
): FeishuBindingConsistencyResult {
  let verifiedSnapshot = input.snapshot;
  if (input.snapshotJson !== undefined || input.snapshotSha256 !== undefined) {
    if (input.snapshotJson === undefined || input.snapshotSha256 === undefined) {
      return {
        ok: false,
        code: "feishu_binding_snapshot_invalid",
        reason: "飞书绑定快照与摘要不完整，拒绝发送。",
      };
    }
    try {
      verifiedSnapshot = parseFeishuTargetBindingSnapshot(input.snapshotJson, input.snapshotSha256);
    } catch (err: unknown) {
      return {
        ok: false,
        code: "feishu_binding_snapshot_invalid",
        reason: err instanceof Error ? redactText(err.message) : "飞书绑定快照校验失败，拒绝发送。",
      };
    }
  }

  let expectedProjectId: string;
  try {
    expectedProjectId = validateProjectId(input.expectedProjectId);
  } catch {
    return {
      ok: false,
      code: "feishu_cross_project_mismatch",
      reason: "目标项目标识无效，拒绝发送飞书通知。",
    };
  }

  if (verifiedSnapshot.projectId !== expectedProjectId) {
    return {
      ok: false,
      code: "feishu_cross_project_mismatch",
      reason: "检测到跨项目飞书绑定不一致，已拒绝发送以防跨项目误投。",
    };
  }

  const inspected = inspectFeishuNotificationBindingWithDb(db, expectedProjectId);
  if (inspected.corrupted !== null) {
    return {
      ok: false,
      code: "feishu_binding_corrupted",
      reason: "项目当前飞书绑定记录已损坏，拒绝发送旧通知。",
    };
  }
  const current = inspected.binding;
  if (current === null) {
    return {
      ok: false,
      code: "feishu_binding_missing",
      reason: "项目当前已无有效飞书绑定，拒绝发送旧通知。",
    };
  }
  if (current.status === "revoked") {
    return {
      ok: false,
      code: "feishu_binding_revoked",
      reason: "项目飞书绑定已撤销，已阻止旧通知发送或改投。",
    };
  }
  if (current.status !== "active" || !current.enabled) {
    return {
      ok: false,
      code: "feishu_binding_disabled",
      reason: "项目飞书绑定当前处于关闭状态，已阻止旧通知发送。",
    };
  }
  if (current.bindingId !== verifiedSnapshot.bindingId) {
    return {
      ok: false,
      code: "feishu_binding_replaced",
      reason: "项目飞书绑定已重建替换，禁止旧通知改投新接收人。",
    };
  }
  if (current.bindingVersion !== verifiedSnapshot.bindingVersion) {
    return {
      ok: false,
      code: "feishu_binding_version_mismatch",
      reason: "项目飞书绑定版本已变更，禁止旧通知改投新接收人。",
    };
  }
  if (current.bindingDigest !== verifiedSnapshot.bindingDigest) {
    return {
      ok: false,
      code: "feishu_binding_digest_mismatch",
      reason: "项目飞书绑定摘要与入队快照不一致，已拒绝发送。",
    };
  }
  if (
    current.targetChatId !== verifiedSnapshot.targetChatId ||
    current.recipientIdType !== verifiedSnapshot.recipientIdType ||
    current.recipientId !== verifiedSnapshot.recipientId ||
    current.recipientDisplayName !== verifiedSnapshot.recipientDisplayName ||
    current.credentialRef.kind !== verifiedSnapshot.credentialRef.kind ||
    current.credentialRef.appIdEnvVar !== verifiedSnapshot.credentialRef.appIdEnvVar ||
    current.credentialRef.appSecretEnvVar !== verifiedSnapshot.credentialRef.appSecretEnvVar
  ) {
    return {
      ok: false,
      code: "feishu_binding_target_mismatch",
      reason: "项目飞书绑定目标群、接收人或凭据引用已变化，禁止旧通知改投。",
    };
  }
  return { ok: true, binding: current };
}

export function verifyFeishuBindingConsistency(
  store: SqliteStateStore,
  input: {
    readonly expectedProjectId: string;
    readonly snapshot: FeishuNotificationTargetBindingSnapshot;
    readonly snapshotJson?: string;
    readonly snapshotSha256?: string;
  },
): FeishuBindingConsistencyResult {
  return store.withReadConnection((db) => verifyFeishuBindingConsistencyWithDb(db, input));
}

function sanitizePreflightIssues(
  issues: readonly FeishuPreflightIssue[],
  extraSecrets: readonly string[],
): FeishuPreflightIssue[] {
  return issues.map((issue) => ({
    code: issue.code,
    field: issue.field,
    severity: issue.severity,
    message: redactText(issue.message, extraSecrets),
  }));
}

/**
 * Read-only offline preflight for a project's Feishu notification configuration.
 * - Performs ZERO network calls (networkContacted: false).
 * - Performs ZERO database writes or outbox mutations (outboxMutated: false).
 * - Explicitly distinguishes: unconfigured, invalid_config, credential_missing,
 *   offline_preflight_passed, and always reports realDeliveryVerified: false.
 * - Strictly redacts all diagnostics and never returns credential values.
 */
export function runFeishuNotificationPreflight(
  store: SqliteStateStore,
  input: FeishuNotificationPreflightInput,
): FeishuPreflightResult {
  const checkedAt = new Date(readClockMs(input.now)).toISOString();
  let realSendAuthorized = false;
  const realDeliveryAuthorization = input.realDeliveryAuthorization ?? null;
  const env = input.env ?? process.env;

  let projectId: string;
  try {
    projectId = validateProjectId(input.projectId);
  } catch (err: unknown) {
    return {
      status: "invalid_config",
      projectId: redactText(String(input.projectId)),
      bindingId: null,
      bindingVersion: null,
      bindingDigest: null,
      bindingStatus: "unconfigured",
      bindingEnabled: false,
      realSendAuthorized,
      realDeliveryVerified: false,
      realDeliveryStatus: "unverified",
      networkContacted: false,
      outboxMutated: false,
      checkedAt,
      credentialCheck: {
        appIdEnvVar: null,
        appIdStatus: "missing",
        appSecretEnvVar: null,
        appSecretStatus: "missing",
      },
      issues: [
        {
          code: "invalid_project_id",
          field: "projectId",
          severity: "error",
          message: err instanceof Error ? redactText(err.message) : "projectId 无效。",
        },
      ],
      summary: "配置无效：项目标识格式不合法；未联网，真实送达未验证。",
    };
  }

  let bindingToCheck: FeishuProjectBindingView | null = null;
  if (input.draft !== undefined) {
    try {
      const parsed = parseSaveFeishuBindingBody(projectId, input.draft);
      const existing = inspectFeishuNotificationBinding(store, projectId).binding;
      const draftEnabled = parsed.enabled ?? false;
      const draftStatus: FeishuBindingStatus = draftEnabled ? "active" : "disabled";
      const draftVersion = existing !== null ? existing.bindingVersion + 1 : 1;
      const draftBindingId = existing !== null && existing.status !== "revoked" ? existing.bindingId : "fb-draft-preview0";
      const draftDigest = computeFeishuBindingDigest({
        bindingId: draftBindingId,
        projectId,
        bindingVersion: draftVersion,
        status: draftStatus,
        enabled: draftEnabled,
        targetChatId: parsed.targetChatId,
        recipientIdType: parsed.recipientIdType,
        recipientId: parsed.recipientId,
        recipientDisplayName: parsed.recipientDisplayName ?? null,
        credentialRef: parsed.credentialRef,
      });
      bindingToCheck = {
        bindingId: draftBindingId,
        projectId,
        bindingVersion: draftVersion,
        bindingDigest: draftDigest,
        status: draftStatus,
        enabled: draftEnabled,
        targetChatId: parsed.targetChatId,
        recipientIdType: parsed.recipientIdType,
        recipientId: parsed.recipientId,
        recipientDisplayName: parsed.recipientDisplayName ?? null,
        credentialRef: parsed.credentialRef,
        createdAt: existing?.createdAt ?? checkedAt,
        updatedAt: checkedAt,
        revokedAt: null,
      };
    } catch (err: unknown) {
      const code = err instanceof FeishuConfigError ? err.code : "invalid_config";
      const message = err instanceof Error ? redactText(err.message) : "飞书配置草稿校验失败。";
      return {
        status: "invalid_config",
        projectId,
        bindingId: null,
        bindingVersion: null,
        bindingDigest: null,
        bindingStatus: "unconfigured",
        bindingEnabled: false,
        realSendAuthorized,
        realDeliveryVerified: false,
        realDeliveryStatus: "unverified",
        networkContacted: false,
        outboxMutated: false,
        checkedAt,
        credentialCheck: {
          appIdEnvVar: null,
          appIdStatus: "invalid",
          appSecretEnvVar: null,
          appSecretStatus: "invalid",
        },
        issues: [{ code, field: "config", severity: "error", message }],
        summary: redactText(`配置无效：${message} 未联网，真实送达未验证。`),
      };
    }
  } else {
    const inspected = inspectFeishuNotificationBinding(store, projectId);
    if (inspected.corrupted !== null) {
      return {
        status: "invalid_config",
        projectId,
        bindingId: null,
        bindingVersion: null,
        bindingDigest: null,
        bindingStatus: "unconfigured",
        bindingEnabled: false,
        realSendAuthorized,
        realDeliveryVerified: false,
        realDeliveryStatus: "unverified",
        networkContacted: false,
        outboxMutated: false,
        checkedAt,
        credentialCheck: {
          appIdEnvVar: null,
          appIdStatus: "invalid",
          appSecretEnvVar: null,
          appSecretStatus: "invalid",
        },
        issues: [
          {
            code: inspected.corrupted.code,
            field: "binding",
            severity: "error",
            message: redactText(inspected.corrupted.reason),
          },
        ],
        summary: "配置无效：已保存的飞书绑定记录损坏或摘要校验失败；未联网，真实送达未验证。",
      };
    }
    bindingToCheck = inspected.binding;
  }

  if (bindingToCheck === null) {
    return {
      status: "unconfigured",
      projectId,
      bindingId: null,
      bindingVersion: null,
      bindingDigest: null,
      bindingStatus: "unconfigured",
      bindingEnabled: false,
      realSendAuthorized,
      realDeliveryVerified: false,
      realDeliveryStatus: "unverified",
      networkContacted: false,
      outboxMutated: false,
      checkedAt,
      credentialCheck: {
        appIdEnvVar: null,
        appIdStatus: "missing",
        appSecretEnvVar: null,
        appSecretStatus: "missing",
      },
      issues: [
        {
          code: "feishu_unconfigured",
          field: "binding",
          severity: "warning",
          message: "当前项目尚未配置飞书目标群、指定接收人与专用凭据引用，默认使用本地模拟通道。",
        },
      ],
      summary: "未配置：当前项目未绑定飞书接收人，未联网，真实送达未验证。",
    };
  }

  const scopeMatch = input.realSendAuthorized === true && realDeliveryAuthorization !== null
    ? matchesFeishuRealDeliveryAuthorization(bindingToCheck, realDeliveryAuthorization)
    : null;
  realSendAuthorized = input.draft === undefined && bindingToCheck.status === "active" &&
    bindingToCheck.enabled && scopeMatch?.ok === true;
  const credResult = resolveFeishuCredentials(bindingToCheck.credentialRef, env);
  const extraSecrets = credResult.extraSecrets;
  const issues: FeishuPreflightIssue[] = [];

  if (bindingToCheck.status === "revoked") {
    issues.push({
      code: "feishu_binding_revoked",
      field: "status",
      severity: "error",
      message: "当前项目飞书绑定已撤销，旧通知不会改投；需重新配置并保存新版本后才可启用。",
    });
    if (!credResult.ok) {
      issues.push({
        code: credResult.code,
        field: "credentialRef",
        severity: "warning",
        message: credResult.reason,
      });
    }
    return {
      status: "invalid_config",
      projectId,
      bindingId: bindingToCheck.bindingId,
      bindingVersion: bindingToCheck.bindingVersion,
      bindingDigest: bindingToCheck.bindingDigest,
      bindingStatus: bindingToCheck.status,
      bindingEnabled: bindingToCheck.enabled,
      realSendAuthorized,
      realDeliveryVerified: false,
      realDeliveryStatus: "unverified",
      networkContacted: false,
      outboxMutated: false,
      checkedAt,
      credentialCheck: credResult.credentialCheck,
      issues: sanitizePreflightIssues(issues, extraSecrets),
      summary: redactText(
        "配置无效：当前项目飞书绑定已撤销，已阻止旧通知发送或改投；未联网，真实送达未验证。",
        extraSecrets,
      ),
    };
  }

  if (!credResult.ok) {
    const status: FeishuPreflightStatus =
      credResult.code === "invalid_credential_ref" ? "invalid_config" : "credential_missing";
    issues.push({
      code: credResult.code,
      field: "credentialRef",
      severity: "error",
      message: credResult.reason,
    });
    if (!bindingToCheck.enabled) {
      issues.push({
        code: "binding_disabled",
        field: "enabled",
        severity: "warning",
        message: "当前项目飞书通知处于默认关闭状态（enabled=false）。",
      });
    }
    return {
      status,
      projectId,
      bindingId: bindingToCheck.bindingId,
      bindingVersion: bindingToCheck.bindingVersion,
      bindingDigest: bindingToCheck.bindingDigest,
      bindingStatus: bindingToCheck.status,
      bindingEnabled: bindingToCheck.enabled,
      realSendAuthorized,
      realDeliveryVerified: false,
      realDeliveryStatus: "unverified",
      networkContacted: false,
      outboxMutated: false,
      checkedAt,
      credentialCheck: credResult.credentialCheck,
      issues: sanitizePreflightIssues(issues, extraSecrets),
      summary: redactText(
        status === "credential_missing"
          ? "凭据缺失：飞书绑定结构有效，但服务端专用凭据环境变量缺失或无效；未联网，真实送达未验证。"
          : "配置无效：飞书凭据引用不合法；未联网，真实送达未验证。",
        extraSecrets,
      ),
    };
  }

  if (!bindingToCheck.enabled) {
    issues.push({
      code: "binding_disabled",
      field: "enabled",
      severity: "warning",
      message: "当前项目飞书通知处于关闭状态（默认关闭），启用前不会向飞书通道入队通知。",
    });
  }
  if (scopeMatch && !scopeMatch.ok) {
    issues.push({ code: scopeMatch.code, field: "policy", severity: "warning", message: scopeMatch.reason });
  } else if (!realSendAuthorized) {
    issues.push({
      code: "real_send_disabled",
      field: "policy",
      severity: "warning",
      message: "服务端默认关闭真实飞书外发，当前仅支持离线预检或本地模拟服务验证，真实送达未验证。",
    });
  }

  return {
    status: "offline_preflight_passed",
    projectId,
    bindingId: bindingToCheck.bindingId,
    bindingVersion: bindingToCheck.bindingVersion,
    bindingDigest: bindingToCheck.bindingDigest,
    bindingStatus: bindingToCheck.status,
    bindingEnabled: bindingToCheck.enabled,
    realSendAuthorized,
    realDeliveryVerified: false,
    realDeliveryStatus: "unverified",
    networkContacted: false,
    outboxMutated: false,
    checkedAt,
    credentialCheck: credResult.credentialCheck,
    issues: sanitizePreflightIssues(issues, extraSecrets),
    summary: redactText(
      bindingToCheck.enabled
        ? "离线预检通过：项目级飞书目标群、指定接收人及服务端专用凭据引用校验通过；未联网，真实送达未验证。"
        : "离线预检通过（当前默认关闭）：目标群、指定接收人及服务端凭据引用已就绪，启用前不会外发；未联网，真实送达未验证。",
      extraSecrets,
    ),
  };
}

export function buildFeishuServerPolicyView(options?: {
  readonly transportMode?: FeishuTransportMode;
  readonly realSendAuthorized?: boolean;
  readonly realDeliveryAuthorization?: FeishuRealDeliveryAuthorization | null;
  readonly now?: () => number;
}): FeishuServerPolicyView {
  const transportMode = assertValidFeishuTransportMode(options?.transportMode);
  if (options?.realSendAuthorized === true && transportMode !== "authorized_real") {
    throw new FeishuConfigError(
      400,
      "invalid_transport_mode",
      "仅当 transportMode 为 authorized_real 时才可授权真实飞书发送。",
    );
  }
  let authorizedScope: FeishuRealDeliveryAuthorizationScope | null = null;
  if (transportMode === "authorized_real") {
    if (options?.realSendAuthorized !== true) {
      throw new FeishuConfigError(
        400,
        "real_delivery_authorization_required",
        "authorized_real 模式必须显式开启 realSendAuthorized。",
      );
    }
    if (options?.realDeliveryAuthorization === undefined || options.realDeliveryAuthorization === null) {
      throw new FeishuConfigError(
        400,
        "real_delivery_authorization_required",
        "authorized_real 模式必须绑定项目、目标群、指定接收人与绑定版本授权范围。",
      );
    }
    authorizedScope = validateFeishuRealDeliveryAuthorization(options.realDeliveryAuthorization, options.now);
  }
  const realSendAuthorized = transportMode === "authorized_real" && authorizedScope !== null;
  const note =
    realSendAuthorized && authorizedScope !== null
      ? `已获得显式服务端授权开启飞书发送通道（仅限项目 ${authorizedScope.projectId} / 群 ${authorizedScope.targetChatId} / 接收人 ${authorizedScope.recipientId} / v${String(authorizedScope.bindingVersion)}）；接口受理不等同于本人已收到，所有裁决仍须回到本地工作台。`
      : transportMode === "local_simulator"
        ? "当前接入本地回环飞书模拟服务（非真实飞书），用于离线联调与回归验证；真实发送默认关闭，不开放远程审批。"
        : "服务端默认关闭真实飞书发送，仅支持配置保存与只读离线预检；飞书仅作提醒，不开放公网回调或远程审批。";
  return {
    realSendAuthorized,
    transportMode,
    authorizedScope,
    remoteApprovalEnabled: false,
    publicCallbackEnabled: false,
    note,
  };
}

export class FeishuNotificationConfigService {
  private readonly store: SqliteStateStore;
  private readonly projectExists: ((projectId: string) => boolean) | undefined;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly policy: FeishuServerPolicyView;
  private readonly validatedAuthorization: ValidatedFeishuRealDeliveryAuthorization | null;
  private readonly now: (() => number) | undefined;

  constructor(options: FeishuNotificationConfigServiceOptions) {
    this.store = options.store;
    this.projectExists = options.projectExists;
    this.env = options.env ?? process.env;
    this.now = options.now;
    this.policy = buildFeishuServerPolicyView({
      ...(options.transportMode !== undefined ? { transportMode: options.transportMode } : {}),
      ...(options.realSendAuthorized !== undefined ? { realSendAuthorized: options.realSendAuthorized } : {}),
      ...(options.realDeliveryAuthorization !== undefined
        ? { realDeliveryAuthorization: options.realDeliveryAuthorization }
        : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
    });
    this.validatedAuthorization = this.policy.authorizedScope;
  }

  getPolicy(): FeishuServerPolicyView {
    return this.policy;
  }

  private projectPolicy(preflight: FeishuPreflightResult): FeishuServerPolicyView {
    if (!this.policy.realSendAuthorized || preflight.realSendAuthorized) return this.policy;
    return {
      ...this.policy,
      realSendAuthorized: false,
      authorizedScope: null,
      note: "当前项目绑定未获真实发送授权，飞书不会外发。所有裁决仍须回到本地工作台。",
    };
  }

  private assertProjectExists(projectId: string): string {
    const validId = validateProjectId(projectId);
    if (this.projectExists !== undefined && !this.projectExists(validId)) {
      throw new FeishuConfigError(404, "project_not_found", "项目档案不存在。");
    }
    return validId;
  }

  getProjectConfig(projectId: string): FeishuNotificationConfigResponse {
    const validId = this.assertProjectExists(projectId);
    const inspected = inspectFeishuNotificationBinding(this.store, validId);
    const preflight = runFeishuNotificationPreflight(this.store, {
      projectId: validId,
      env: this.env,
      realSendAuthorized: this.policy.realSendAuthorized,
      realDeliveryAuthorization: this.validatedAuthorization,
      ...(this.now !== undefined ? { now: this.now } : {}),
    });
    return {
      binding: inspected.corrupted === null ? inspected.binding : null,
      preflight,
      policy: this.projectPolicy(preflight),
    };
  }

  saveProjectConfig(
    projectId: string,
    body: Readonly<Record<string, unknown>>,
  ): FeishuNotificationConfigResponse {
    const validId = this.assertProjectExists(projectId);
    const parsed = parseSaveFeishuBindingBody(validId, body);
    const binding = saveFeishuNotificationBinding(this.store, {
      ...parsed,
      ...(this.now !== undefined ? { now: this.now } : {}),
    });
    const preflight = runFeishuNotificationPreflight(this.store, {
      projectId: validId,
      env: this.env,
      realSendAuthorized: this.policy.realSendAuthorized,
      realDeliveryAuthorization: this.validatedAuthorization,
      ...(this.now !== undefined ? { now: this.now } : {}),
    });
    return {
      binding,
      preflight,
      policy: this.projectPolicy(preflight),
    };
  }

  preflightProject(
    projectId: string,
    draft?: Readonly<Record<string, unknown>>,
  ): FeishuNotificationPreflightResponse {
    const validId = this.assertProjectExists(projectId);
    const hasDraft = draft !== undefined && Object.keys(draft).length > 0;
    const preflight = runFeishuNotificationPreflight(this.store, {
      projectId: validId,
      ...(hasDraft ? { draft } : {}),
      env: this.env,
      realSendAuthorized: this.policy.realSendAuthorized,
      realDeliveryAuthorization: this.validatedAuthorization,
      ...(this.now !== undefined ? { now: this.now } : {}),
    });
    return {
      preflight,
      policy: this.projectPolicy(preflight),
    };
  }

  revokeProjectConfig(
    projectId: string,
    body?: Readonly<Record<string, unknown>>,
  ): FeishuNotificationConfigResponse {
    const validId = this.assertProjectExists(projectId);
    const expectedBindingVersion =
      body !== undefined ? parseExpectedBindingVersion(body["expectedBindingVersion"]) : undefined;
    const binding = revokeFeishuNotificationBinding(this.store, validId, {
      ...(expectedBindingVersion !== undefined ? { expectedBindingVersion } : {}),
      ...(this.now !== undefined ? { now: this.now } : {}),
    });
    const preflight = runFeishuNotificationPreflight(this.store, {
      projectId: validId,
      env: this.env,
      realSendAuthorized: this.policy.realSendAuthorized,
      realDeliveryAuthorization: this.validatedAuthorization,
      ...(this.now !== undefined ? { now: this.now } : {}),
    });
    return {
      binding,
      preflight,
      policy: this.projectPolicy(preflight),
    };
  }
}
