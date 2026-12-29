import { sanitizeDecisionNotificationSummary } from "../workbenchResponses";
import type { ReviewDecisionRecord, ReviewDecisionNotificationSummary } from "../reviewTypes";

export function decisionStatusLabel(status: ReviewDecisionRecord["status"]): string {
  if (status === "pending") return "待裁决";
  if (status === "resolved") return "已裁决";
  if (status === "expired") return "已过期";
  return "已取消";
}

export function roleLabel(role: ReviewDecisionRecord["sourceRole"]): string {
  if (role === "designer") return "设计角色（Designer）";
  if (role === "tester") return "测试角色（Tester）";
  if (role === "developer") return "开发角色（Developer）";
  if (role === "reviewer") return "审阅角色（Reviewer）";
  return "历史裁决（未标注角色）";
}

export function stageLabel(stage: ReviewDecisionRecord["stageType"]): string {
  if (stage === "design") return "需求设计";
  if (stage === "test_plan") return "独立测试方案";
  if (stage === "develop") return "开发实现";
  if (stage === "verify") return "程序验证";
  if (stage === "review") return "独立审阅";
  return "编排阶段";
}

export function leaseStatusLabel(status: string): string {
  if (status === "active") return "活跃写锁";
  if (status === "waiting_decision") return "等待裁决占位";
  if (status === "blocked_unconfirmed_exit") return "未确认退出阻断";
  return status;
}

export function safeNotification(
  notif: ReviewDecisionNotificationSummary | undefined,
): ReviewDecisionNotificationSummary {
  return sanitizeDecisionNotificationSummary(notif);
}

export function notificationStatusLabel(notifRaw: ReviewDecisionNotificationSummary | undefined): string {
  const notif = safeNotification(notifRaw);
  if (notif.presence === "missing") return "通知缺失";
  if (notif.presence === "corrupted") return "通知异常（已隔离）";
  if (notif.status === "pending") return "待发送";
  if (notif.status === "sending") return "发送中";
  if (notif.status === "sent") {
    if (notif.deliveryMode === "simulated_mock") return "已发送（模拟发送）";
    if (notif.deliveryMode === "api_accepted") return "已发送（接口已受理）";
    if (
      notif.deliveryMode === "real_verified" &&
      notif.realDeliveryVerified &&
      notif.deliveryReceipt?.kind === "real_verified"
    ) {
      return "已发送（真实送达）";
    }
    return "已发送（送达未核实）";
  }
  if (notif.status === "retry_scheduled") return "等待重试";
  if (notif.status === "stopped") return "已停止发送";
  if (notif.status === "failed") return "发送失败";
  if (notif.status === "needs_inspection") return "结果不明 · 待核查";
  if (notif.status === "invalidated") return "已作废";
  return "未知";
}

export function notificationStatusTone(notifRaw: ReviewDecisionNotificationSummary | undefined): string {
  const notif = safeNotification(notifRaw);
  if (notif.presence === "missing") return "muted";
  if (notif.presence === "corrupted") return "bad";
  if (notif.status === "sent") {
    if (notif.deliveryMode === "simulated_mock") return "sim";
    if (notif.deliveryMode === "api_accepted") return "info";
    if (
      notif.deliveryMode === "real_verified" &&
      notif.realDeliveryVerified &&
      notif.deliveryReceipt?.kind === "real_verified"
    ) {
      return "ok";
    }
    return "warn";
  }
  if (notif.status === "pending" || notif.status === "sending") return "info";
  if (notif.status === "retry_scheduled") return "warn";
  if (notif.status === "failed" || notif.status === "needs_inspection") return "bad";
  return "muted";
}

export function notificationDeliveryLabel(notifRaw: ReviewDecisionNotificationSummary | undefined): string {
  const notif = safeNotification(notifRaw);
  if (notif.presence === "missing") return "送达未核实（无发送记录）";
  if (notif.presence === "corrupted") return "送达未核实（记录异常）";
  if (notif.deliveryMode === "simulated_mock") return "模拟发送（本地替身，非真实送达）";
  if (notif.deliveryMode === "api_accepted") return "接口已受理（真实送达未核实）";
  if (
    notif.deliveryMode === "real_verified" &&
    notif.realDeliveryVerified &&
    notif.deliveryReceipt?.kind === "real_verified"
  ) {
    return "真实送达（已核实本人收到）";
  }
  return "送达未核实";
}

export function notificationDeliveryTone(notifRaw: ReviewDecisionNotificationSummary | undefined): string {
  const notif = safeNotification(notifRaw);
  if (notif.deliveryMode === "simulated_mock") return "sim";
  if (notif.deliveryMode === "api_accepted") return "info";
  if (
    notif.deliveryMode === "real_verified" &&
    notif.realDeliveryVerified &&
    notif.deliveryReceipt?.kind === "real_verified"
  ) {
    return "ok";
  }
  return "muted";
}

export function notificationChannelLabel(channel: ReviewDecisionNotificationSummary["channel"]): string {
  if (channel === "local_outbox") return "本地模拟通道（local_outbox）";
  if (channel === "feishu") return "飞书通道（feishu）";
  return "无";
}

export function notificationAttemptsText(notifRaw: ReviewDecisionNotificationSummary | undefined): string {
  const notif = safeNotification(notifRaw);
  if (notif.attemptCount === null || notif.maxAttempts === null) return "无";
  return `已尝试 ${String(notif.attemptCount)} / ${String(notif.maxAttempts)} 次`;
}
