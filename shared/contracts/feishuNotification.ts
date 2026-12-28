import type { TaskView } from "./task.js";
import type { ReviewDecisionNotificationSummary, ReviewDecisionRecord } from "./review.js";

export const FEISHU_RECIPIENT_ID_TYPES = ["open_id", "user_id"] as const;
export type FeishuRecipientIdType = (typeof FEISHU_RECIPIENT_ID_TYPES)[number];

export const FEISHU_BINDING_STATUSES = ["active", "disabled", "revoked"] as const;
export type FeishuBindingStatus = (typeof FEISHU_BINDING_STATUSES)[number];

export const FEISHU_PREFLIGHT_STATUSES = [
  "unconfigured",
  "invalid_config",
  "credential_missing",
  "offline_preflight_passed",
] as const;
export type FeishuPreflightStatus = (typeof FEISHU_PREFLIGHT_STATUSES)[number];

export const FEISHU_TRANSPORT_MODES = [
  "disabled",
  "local_simulator",
  "authorized_real",
] as const;
export type FeishuTransportMode = (typeof FEISHU_TRANSPORT_MODES)[number];

export function isFeishuTransportMode(value: unknown): value is FeishuTransportMode {
  return typeof value === "string" && (FEISHU_TRANSPORT_MODES as readonly string[]).includes(value);
}

export interface FeishuCredentialRef {
  kind: "env";
  appIdEnvVar: string;
  appSecretEnvVar: string;
}

export interface FeishuRealDeliveryAuthorizationScope {
  projectId: string;
  bindingId: string;
  bindingVersion: number;
  targetChatId: string;
  recipientIdType: FeishuRecipientIdType;
  recipientId: string;
  bindingDigest: string | null;
  authorizedAt: string;
  authorizedBy: string;
}

export interface FeishuProjectBindingView {
  bindingId: string;
  projectId: string;
  bindingVersion: number;
  bindingDigest: string;
  status: FeishuBindingStatus;
  enabled: boolean;
  targetChatId: string;
  recipientIdType: FeishuRecipientIdType;
  recipientId: string;
  recipientDisplayName: string | null;
  credentialRef: FeishuCredentialRef;
  createdAt: string;
  updatedAt: string;
  revokedAt: string | null;
}

export interface FeishuPreflightIssue {
  code: string;
  field: string;
  severity: "error" | "warning";
  message: string;
}

export interface FeishuPreflightCredentialCheck {
  appIdEnvVar: string | null;
  appIdStatus: "present" | "missing" | "invalid";
  appSecretEnvVar: string | null;
  appSecretStatus: "present" | "missing" | "invalid";
}

export interface FeishuPreflightResult {
  status: FeishuPreflightStatus;
  projectId: string;
  bindingId: string | null;
  bindingVersion: number | null;
  bindingDigest: string | null;
  bindingStatus: FeishuBindingStatus | "unconfigured";
  bindingEnabled: boolean;
  realSendAuthorized: boolean;
  realDeliveryVerified: false;
  realDeliveryStatus: "unverified";
  networkContacted: false;
  outboxMutated: false;
  checkedAt: string;
  credentialCheck: FeishuPreflightCredentialCheck;
  issues: FeishuPreflightIssue[];
  summary: string;
}

export interface FeishuServerPolicyView {
  realSendAuthorized: boolean;
  transportMode: FeishuTransportMode;
  authorizedScope: FeishuRealDeliveryAuthorizationScope | null;
  remoteApprovalEnabled: false;
  publicCallbackEnabled: false;
  note: string;
}

export interface FeishuNotificationConfigResponse {
  binding: FeishuProjectBindingView | null;
  preflight: FeishuPreflightResult;
  policy: FeishuServerPolicyView;
}

export interface FeishuNotificationPreflightResponse {
  preflight: FeishuPreflightResult;
  policy: FeishuServerPolicyView;
}

export interface FeishuConfirmDeliveryResponse<TTask = TaskView> {
  task: TTask;
  confirmed: true;
  idempotent: boolean;
  taskId: string;
  decisionId: string;
  notificationId: string;
  decisionStatus: ReviewDecisionRecord["status"];
  remoteApprovalAllowed: false;
  note: string;
  auditEventSeq: number;
  notification: ReviewDecisionNotificationSummary;
}
