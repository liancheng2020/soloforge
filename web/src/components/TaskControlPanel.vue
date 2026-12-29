<script setup lang="ts">
import { dateText } from "../display/format";
import {
  decisionStatusLabel, roleLabel, stageLabel, leaseStatusLabel, safeNotification,
  notificationStatusLabel, notificationStatusTone, notificationDeliveryLabel,
  notificationDeliveryTone, notificationChannelLabel, notificationAttemptsText,
} from "../display/decisions";
import { computed, ref, watch } from "vue";
import { apiRequest } from "../workbenchApi";
import type {
  TaskCancelActionResult,
  TaskDecisionActionResult,
  TaskResumeActionResult,
  TaskView,
} from "../../../shared/contracts/task";
import { decisionOptionDisplayLabel, projectNotificationSchedule } from "../reviewTypes";
import type {
  EvidenceInspectRequest,
  ReviewDecisionRecord,
} from "../reviewTypes";
import type { FeishuConfirmDeliveryResponse } from "../../../shared/contracts/feishuNotification.js";

const props = defineProps<{
  task: TaskView;
  decisions: ReviewDecisionRecord[];
  reviewReady: boolean;
}>();

const emit = defineEmits<{
  taskUpdated: [task: TaskView];
  inspectEvidence: [req: EvidenceInspectRequest];
}>();

const selectedOption = ref<string>("");
const decisionNote = ref<string>("");
const MAX_DECISION_NOTE_LEN = 500;
const submittingDecision = ref(false);
const confirmingDelivery = ref(false);
const confirmDeliveryBy = ref("local_operator");
const confirmDeliveryNote = ref("");
const resumingTask = ref(false);
const cancellingTask = ref(false);
const cancelConfirmOpen = ref(false);
const cancelReason = ref("");

const actionFeedback = ref<{ kind: "ok" | "warn" | "error"; title: string; message: string } | null>(null);

const nowMs = ref(Date.now());
const normalizedDecisions = computed<ReviewDecisionRecord[]>(() =>
  props.decisions.map((item) => ({
    ...item,
    notification: projectNotificationSchedule(safeNotification(item.notification), props.task, item, nowMs.value),
  })),
);
const pendingDecisions = computed(() => normalizedDecisions.value.filter((item) => item.status === "pending"));
watch(
  () => props.decisions.filter((item) => item.status === "pending").map((item) => Date.parse(item.expiresAt)),
  (deadlines, _, onCleanup) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    function scheduleExpiry(): void {
      const now = Date.now();
      nowMs.value = now;
      const next = Math.min(...deadlines.filter((deadline) => deadline > now));
      if (Number.isFinite(next)) {
        timer = setTimeout(scheduleExpiry, next - now);
      }
    }
    scheduleExpiry();
    onCleanup(() => clearTimeout(timer));
  },
  { immediate: true },
);
const activePendingDecision = computed<ReviewDecisionRecord | null>(
  () => pendingDecisions.value.find((item) => item.expired !== true && Date.parse(item.expiresAt) > nowMs.value) ?? null,
);
const expiredPendingDecisions = computed(() =>
  pendingDecisions.value.filter((item) => item.expired === true || Date.parse(item.expiresAt) <= nowMs.value),
);
const persistedExpiredDecisions = computed(() =>
  normalizedDecisions.value.filter((item) => item.status === "expired"),
);
const visibleExpiredDecisions = computed(() =>
  expiredPendingDecisions.value.length > 0
    ? expiredPendingDecisions.value
    : (props.task.status === "waiting_decision" && activePendingDecision.value === null ? persistedExpiredDecisions.value : []),
);
const historicalDecisions = computed(() => normalizedDecisions.value.filter((item) => item.status !== "pending"));
const showDecisionSection = computed(
  () => props.task.status === "waiting_decision" || normalizedDecisions.value.length > 0,
);

const canConfirmFeishuDelivery = computed(() => {
  const notif = activePendingDecision.value?.notification;
  return (
    notif !== undefined &&
    notif.presence === "present" &&
    notif.channel === "feishu" &&
    notif.status === "sent" &&
    notif.deliveryMode === "api_accepted" &&
    notif.realDeliveryVerified === false &&
    notif.deliveryReceipt !== undefined &&
    notif.deliveryReceipt !== null &&
    notif.deliveryReceipt.kind === "api_accepted" &&
    notif.deliveryReceipt.receiptDigest.length > 0
  );
});

const anyBusy = computed(() => submittingDecision.value || confirmingDelivery.value || resumingTask.value || cancellingTask.value);

const verdictLabel = computed(() => {
  const verdict = props.task.recovery.verdict;
  if (verdict === "resumable") return "可安全恢复";
  if (verdict === "waiting_decision") return "等待人工裁决";
  if (verdict === "needs_inspection") return "存在阻断 · 待核查";
  if (verdict === "cancelled") return "已取消（不可恢复）";
  if (verdict === "already_terminal") return "已结束（无需恢复）";
  if (verdict === "blocked_active_writer") return "写锁占用中";
  return "未知";
});

const verdictClass = computed(() => {
  const verdict = props.task.recovery.verdict;
  if (verdict === "resumable" && props.task.controls.canResume) return "ok";
  if (verdict === "needs_inspection" || verdict === "blocked_active_writer") return "bad";
  return "pending";
});


function isInspectableEvidenceId(refText: string): boolean {
  return /^ev-[A-Za-z0-9._-]+$/.test(refText.trim());
}

function errorMessageOf(err: unknown, fallback: string): string {
  return err instanceof Error && err.message.length > 0 ? err.message : fallback;
}

watch(
  () => props.task.taskId,
  () => {
    cancelConfirmOpen.value = false;
    cancelReason.value = "";
    actionFeedback.value = null;
    selectedOption.value = "";
    decisionNote.value = "";
  },
);

watch(
  () => activePendingDecision.value?.decisionId ?? null,
  () => {
    const current = activePendingDecision.value;
    decisionNote.value = "";
    if (current === null) {
      selectedOption.value = "";
      return;
    }
    const hasRecommended = current.options.some((opt) => opt.option === current.recommendedOption);
    selectedOption.value = hasRecommended
      ? current.recommendedOption
      : (current.options[0]?.option ?? "");
  },
  { immediate: true },
);

async function submitDecision(autoResume: boolean): Promise<void> {
  const decision = activePendingDecision.value;
  if (decision === null || !props.task.controls.canDecide || anyBusy.value) return;
  nowMs.value = Date.now();
  if (Date.parse(decision.expiresAt) <= nowMs.value) return;
  const option = selectedOption.value.trim();
  if (option.length === 0) {
    actionFeedback.value = { kind: "error", title: "请先选择裁决选项", message: "必须从有效候选选项中选择一项后再提交。" };
    return;
  }
  const trimmedNote = decisionNote.value.trim();
  if (trimmedNote.length > MAX_DECISION_NOTE_LEN) {
    actionFeedback.value = {
      kind: "error",
      title: "补充说明超出字数限制",
      message: `补充说明最多 ${String(MAX_DECISION_NOTE_LEN)} 字符，请精简后再提交。`,
    };
    return;
  }
  const targetTaskId = props.task.taskId;
  submittingDecision.value = true;
  actionFeedback.value = null;
  try {
    const bodyPayload: Record<string, unknown> = {
      option,
      expectedStateVersion: props.task.stateVersion,
      expectedRequirementVersion: props.task.currentRequirementVersion,
      autoResume,
    };
    if (trimmedNote.length > 0) {
      bodyPayload.note = trimmedNote;
    }
    const data = await apiRequest<{ decision: TaskDecisionActionResult; task: TaskView }>(
      `/api/tasks/${encodeURIComponent(targetTaskId)}/decisions/${encodeURIComponent(decision.decisionId)}`,
      {
        method: "POST",
        body: JSON.stringify(bodyPayload),
      },
    );
    if (props.task.taskId !== targetTaskId) return;
    decisionNote.value = "";
    emit("taskUpdated", data.task);
    const res = data.decision;
    if (res.resumeError !== null) {
      actionFeedback.value = {
        kind: "warn",
        title: "裁决已保存，但自动恢复被阻断",
        message: `${res.reason}（恢复阻断：${res.resumeError.message}）`,
      };
    } else if (res.autoResumed) {
      actionFeedback.value = {
        kind: "ok",
        title: res.requirementUpgraded ? `裁决生效并已升级至 R${String(res.resultingRequirementVersion)}，正在恢复执行` : "裁决已生效并已恢复执行",
        message: res.requirementUpgraded
          ? `${res.reason} 旧需求版本的验证、审阅与授权记录已作废，编排器将按新需求版本重新验证与审阅。`
          : res.reason,
      };
    } else {
      actionFeedback.value = {
        kind: "ok",
        title: res.idempotent
          ? "已返回幂等裁决结果"
          : res.requirementUpgraded
            ? `裁决已持久化（需求升级至 R${String(res.resultingRequirementVersion)}）`
            : "裁决已持久化",
        message: res.requirementUpgraded
          ? `${res.reason} 旧验证与审阅结果已作废；请点击下方“安全恢复执行”继续按新版本执行。`
          : `${res.reason} 可点击“安全恢复执行”继续后续节点。`,
      };
    }
  } catch (err) {
    if (props.task.taskId !== targetTaskId) return;
    actionFeedback.value = {
      kind: "error",
      title: "提交人工裁决失败",
      message: errorMessageOf(err, "无法提交人工裁决，请刷新任务状态后重试。"),
    };
  } finally {
    submittingDecision.value = false;
  }
}

async function triggerResume(): Promise<void> {
  if (!props.task.controls.canResume || anyBusy.value) return;
  const targetTaskId = props.task.taskId;
  resumingTask.value = true;
  actionFeedback.value = null;
  try {
    const data = await apiRequest<{ recovery: TaskResumeActionResult; task: TaskView }>(
      `/api/tasks/${encodeURIComponent(targetTaskId)}/resume`,
      {
        method: "POST",
        body: JSON.stringify({
          expectedStateVersion: props.task.stateVersion,
        }),
      },
    );
    if (props.task.taskId !== targetTaskId) return;
    emit("taskUpdated", data.task);
    const res = data.recovery;
    actionFeedback.value = {
      kind: "ok",
      title: res.alreadyRunning ? "任务已在运行中（幂等保护）" : "已启动安全恢复执行",
      message: res.reason,
    };
  } catch (err) {
    if (props.task.taskId !== targetTaskId) return;
    actionFeedback.value = {
      kind: "error",
      title: "安全恢复被阻断",
      message: errorMessageOf(err, "当前任务未能通过安全恢复检查。"),
    };
  } finally {
    resumingTask.value = false;
  }
}

function openCancelConfirm(): void {
  if (!props.task.controls.canCancel || anyBusy.value) return;
  cancelConfirmOpen.value = true;
}

function abortCancelConfirm(): void {
  if (cancellingTask.value) return;
  cancelConfirmOpen.value = false;
  cancelReason.value = "";
}

async function confirmCancel(): Promise<void> {
  if (!props.task.controls.canCancel || anyBusy.value) return;
  const targetTaskId = props.task.taskId;
  cancellingTask.value = true;
  actionFeedback.value = null;
  try {
    const payload: Record<string, unknown> = {
      expectedStateVersion: props.task.stateVersion,
      waitForExitMs: 1500,
    };
    const trimmedReason = cancelReason.value.trim();
    if (trimmedReason.length > 0) payload.reason = trimmedReason;
    const data = await apiRequest<{ cancellation: TaskCancelActionResult; task: TaskView }>(
      `/api/tasks/${encodeURIComponent(targetTaskId)}/cancel`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    );
    if (props.task.taskId !== targetTaskId) return;
    cancelConfirmOpen.value = false;
    cancelReason.value = "";
    emit("taskUpdated", data.task);
    const res = data.cancellation;
    if (res.cancellationState === "cancelled") {
      actionFeedback.value = {
        kind: "ok",
        title: res.alreadyCancelled ? "任务此前已取消" : "任务取消已确认",
        message: `${res.reason}（已保留 ${String(res.preservedEvidenceCount)} 条历史证据）`,
      };
    } else if (res.cancellationState === "cancelling") {
      actionFeedback.value = {
        kind: "warn",
        title: "已提交取消请求，等待进程确认退出",
        message: res.reason,
      };
    } else {
      actionFeedback.value = {
        kind: "error",
        title: "取消未确认退出 · 已转入待核查",
        message: res.reason,
      };
    }
  } catch (err) {
    if (props.task.taskId !== targetTaskId) return;
    actionFeedback.value = {
      kind: "error",
      title: "取消任务失败",
      message: errorMessageOf(err, "取消任务请求被拒绝，请刷新任务状态后查看。"),
    };
  } finally {
    cancellingTask.value = false;
  }
}

async function confirmFeishuDelivery(): Promise<void> {
  const decision = activePendingDecision.value;
  const receipt = decision?.notification.deliveryReceipt;
  if (!decision || !receipt || receipt.kind !== "api_accepted" || anyBusy.value) return;
  const verifiedBy = confirmDeliveryBy.value.trim();
  if (verifiedBy.length === 0) {
    actionFeedback.value = {
      kind: "error",
      title: "请填写确认人标识",
      message: "登记飞书真实送达确认需要提供非空的确认人标识（字母/数字/._-）。",
    };
    return;
  }
  const targetTaskId = props.task.taskId;
  confirmingDelivery.value = true;
  actionFeedback.value = null;
  try {
    const note = confirmDeliveryNote.value.trim();
    const payload: Record<string, unknown> = {
      expectedReceiptDigest: receipt.receiptDigest,
      verifiedBy,
    };
    if (note.length > 0) payload["note"] = note;
    const data = await apiRequest<FeishuConfirmDeliveryResponse>(
      `/api/tasks/${encodeURIComponent(targetTaskId)}/decisions/${encodeURIComponent(decision.decisionId)}/notification/confirm-delivery`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    );
    if (props.task.taskId !== targetTaskId) return;
    confirmDeliveryNote.value = "";
    emit("taskUpdated", data.task);
    actionFeedback.value = {
      kind: "ok",
      title: data.idempotent ? "飞书真实送达此前已确认" : "已登记飞书真实送达确认",
      message: data.note,
    };
  } catch (err) {
    if (props.task.taskId !== targetTaskId) return;
    actionFeedback.value = {
      kind: "error",
      title: "登记飞书送达确认失败",
      message: errorMessageOf(err, "未能登记飞书送达确认，请刷新页面核查回执状态。"),
    };
  } finally {
    confirmingDelivery.value = false;
  }
}
</script>

<template>
  <section class="control-panel" aria-label="本地人工裁决、取消与安全恢复控制" data-testid="task-control-panel">
    <div class="control-header">
      <div>
        <p class="eyebrow">本地人工裁决与控制</p>
        <h3>四角色人工裁决 · 任务取消 · 安全恢复</h3>
      </div>
      <span class="status-chip" :class="verdictClass" data-testid="recovery-verdict-chip">{{ verdictLabel }}</span>
    </div>

    <div
      v-if="actionFeedback"
      class="control-feedback"
      :class="actionFeedback.kind"
      :role="actionFeedback.kind === 'error' ? 'alert' : 'status'"
      data-testid="control-action-feedback"
    >
      <strong>{{ actionFeedback.title }}</strong>
      <span>{{ actionFeedback.message }}</span>
    </div>

    <!-- 1. Local Human Adjudication -->
    <div v-if="showDecisionSection" class="control-card decision-card" data-testid="decision-control-section">
      <div class="card-head">
        <h4>本地人工裁决</h4>
        <span class="chip" :class="activePendingDecision ? 'warn' : 'muted'">
          {{ activePendingDecision ? '待人工确认' : visibleExpiredDecisions.length > 0 ? '待裁决已过期' : `历史记录 ${historicalDecisions.length} 条` }}
        </span>
      </div>

      <div v-if="activePendingDecision" class="pending-decision" data-testid="pending-decision-card">
        <div class="decision-source-row">
          <span class="source-badge role" data-testid="decision-source-role">发起角色：{{ roleLabel(activePendingDecision.sourceRole) }}</span>
          <span class="source-badge stage" data-testid="decision-source-stage">阶段：{{ stageLabel(activePendingDecision.stageType) }}</span>
          <span v-if="activePendingDecision.round !== null" class="source-badge muted">第 {{ activePendingDecision.round }} 轮</span>
          <code v-if="activePendingDecision.candidateId" class="ref-chip">候选 {{ activePendingDecision.candidateId }}</code>
        </div>
        <div class="decision-question-row">
          <strong>{{ activePendingDecision.question }}</strong>
          <span class="mono-meta">
            <code>{{ activePendingDecision.decisionId }}</code>
            · 需求版本 R{{ activePendingDecision.requirementVersion }}
            · 截止 {{ dateText(activePendingDecision.expiresAt) }}
          </span>
        </div>
        <p class="decision-desc">{{ activePendingDecision.description }}</p>

        <div
          class="notification-status-box"
          :class="notificationStatusTone(activePendingDecision.notification)"
          data-testid="decision-notification-status"
          :data-notification-presence="activePendingDecision.notification.presence"
          :data-notification-status="activePendingDecision.notification.status ?? activePendingDecision.notification.presence"
          :data-notification-delivery-mode="activePendingDecision.notification.deliveryMode"
        >
          <div class="notification-head">
            <strong class="notification-title">{{ canConfirmFeishuDelivery ? "通知状态与送达确认" : "通知状态（只读）" }}</strong>
            <div class="notification-badges">
              <span
                class="notif-badge"
                :class="notificationStatusTone(activePendingDecision.notification)"
                data-testid="decision-notification-status-badge"
              >
                {{ notificationStatusLabel(activePendingDecision.notification) }}
              </span>
              <span
                class="notif-badge"
                :class="notificationDeliveryTone(activePendingDecision.notification)"
                data-testid="decision-notification-delivery-badge"
              >
                {{ notificationDeliveryLabel(activePendingDecision.notification) }}
              </span>
            </div>
          </div>
          <dl
            v-if="activePendingDecision.notification.presence === 'present'"
            class="notification-kv"
            data-testid="decision-notification-meta"
          >
            <dt>通知通道</dt>
            <dd>{{ notificationChannelLabel(activePendingDecision.notification.channel) }}</dd>
            <dt>尝试次数</dt>
            <dd data-testid="decision-notification-attempts">{{ notificationAttemptsText(activePendingDecision.notification) }}</dd>
            <template v-if="activePendingDecision.notification.status === 'retry_scheduled'">
              <dt>下次重试</dt>
              <dd data-testid="decision-notification-next-retry">
                {{ activePendingDecision.notification.nextAttemptAt ? dateText(activePendingDecision.notification.nextAttemptAt) : '未排期' }}
              </dd>
            </template>
            <template v-if="activePendingDecision.notification.sentAt">
              <dt>发送时间</dt>
              <dd>{{ dateText(activePendingDecision.notification.sentAt) }}</dd>
            </template>
            <template v-if="activePendingDecision.notification.invalidatedAt">
              <dt>作废时间</dt>
              <dd>{{ dateText(activePendingDecision.notification.invalidatedAt) }}</dd>
            </template>
          </dl>
          <p
            v-if="activePendingDecision.notification.reasonSummary"
            class="notification-reason"
            data-testid="decision-notification-reason"
          >
            <code v-if="activePendingDecision.notification.reasonCode" class="notif-code">{{ activePendingDecision.notification.reasonCode }}</code>
            <span>{{ activePendingDecision.notification.reasonSummary }}</span>
          </p>
          <p
            v-if="activePendingDecision.notification.deliveryReceipt?.kind === 'real_verified'"
            class="notification-verified-meta"
            data-testid="decision-notification-verified-meta"
          >
            人工确认真实送达：确认人 <code>{{ activePendingDecision.notification.deliveryReceipt.verifiedBy }}</code>
            <template v-if="activePendingDecision.notification.deliveryReceipt.verifiedAt">
              · {{ dateText(activePendingDecision.notification.deliveryReceipt.verifiedAt) }}
            </template>
            （仅登记送达，不构成远程审批）
          </p>
          <div
            v-if="canConfirmFeishuDelivery"
            class="confirm-delivery-box"
            data-testid="confirm-feishu-delivery-box"
          >
            <p class="confirm-delivery-hint">
              当前为飞书接口受理回执（尚未确认真实送达）。若目标群指定接收人已收到提醒，可在此登记人工送达确认；此操作<strong>不会</strong>审批或变更下方本地人工裁决。
            </p>
            <div class="confirm-delivery-controls">
              <input
                v-model="confirmDeliveryBy"
                type="text"
                class="confirm-delivery-input"
                maxlength="64"
                aria-label="飞书送达确认人标识"
                placeholder="确认人标识（如 local_operator）"
                data-testid="confirm-delivery-by-input"
                :disabled="anyBusy"
              />
              <button
                type="button"
                class="btn secondary confirm-delivery-btn"
                data-testid="confirm-delivery-btn"
                :disabled="anyBusy || confirmDeliveryBy.trim().length === 0"
                @click="confirmFeishuDelivery"
              >
                {{ confirmingDelivery ? '登记中...' : '确认飞书已真实送达（不审批）' }}
              </button>
            </div>
          </div>
          <p class="notification-guard">查看或刷新仅执行只读查询，不会触发恢复、发送、重试或裁决；通知异常不影响本地人工裁决。</p>
        </div>

        <div v-if="activePendingDecision.evidenceRefs.length > 0" class="evidence-ref-row">
          <span class="ref-label">关联证据：</span>
          <template v-for="refId in activePendingDecision.evidenceRefs" :key="refId">
            <button
              v-if="isInspectableEvidenceId(refId)"
              type="button"
              class="mini-link"
              @click="emit('inspectEvidence', { evidenceId: refId, requirementVersion: activePendingDecision.requirementVersion })"
            >
              查看 {{ refId }}
            </button>
            <code v-else class="ref-chip">{{ refId }}</code>
          </template>
        </div>

        <fieldset class="option-group" :disabled="anyBusy || !task.controls.canDecide">
          <legend class="sr-only">选择本地人工裁决方案</legend>
          <label
            v-for="opt in activePendingDecision.options"
            :key="opt.option"
            class="option-card"
            :class="{ selected: selectedOption === opt.option }"
            :data-testid="`decision-option-${opt.option}`"
          >
            <input
              v-model="selectedOption"
              type="radio"
              :name="`decision-${activePendingDecision.decisionId}`"
              :value="opt.option"
            />
            <div class="option-body">
              <div class="option-title">
                <strong>{{ decisionOptionDisplayLabel(opt.label) }}</strong>
                <code>{{ opt.option }}</code>
                <span v-if="opt.recommended" class="tag recommend">推荐</span>
                <span v-if="opt.requirementChange" class="tag upgrade">变更需求版本（作废旧验证/审阅）</span>
                <span v-else class="tag keep">需求不变（仅继续未完成步骤）</span>
              </div>
              <p class="option-impact">影响与代价：{{ opt.impact }}</p>
            </div>
          </label>
        </fieldset>

        <label class="decision-note-field">
          <span class="note-header">
            <span>补充说明（可选，仅用于脱敏审计留痕，不改写需求或权限）</span>
            <span class="note-counter">{{ decisionNote.length }}/{{ MAX_DECISION_NOTE_LEN }}</span>
          </span>
          <textarea
            v-model="decisionNote"
            class="note-textarea"
            rows="2"
            :maxlength="MAX_DECISION_NOTE_LEN"
            placeholder="可补充人工确认背景或注意事项；密钥类文本会自动脱敏，且不会直接修改需求或放宽仓库权限。"
            data-testid="decision-note-input"
            :disabled="anyBusy || !task.controls.canDecide"
          ></textarea>
        </label>

        <div class="action-row">
          <button
            type="button"
            class="btn primary"
            data-testid="submit-decision-btn"
            :disabled="anyBusy || !task.controls.canDecide || !selectedOption"
            @click="submitDecision(false)"
          >
            {{ submittingDecision ? '提交中...' : '确认提交裁决' }}
          </button>
          <button
            type="button"
            class="btn secondary"
            data-testid="submit-and-resume-decision-btn"
            :disabled="anyBusy || !task.controls.canDecide || !selectedOption"
            @click="submitDecision(true)"
          >
            {{ submittingDecision ? '处理中...' : '提交裁决并安全恢复' }}
          </button>
        </div>
        <p class="guard-note">人工裁决仅由后端编排器持久化，补充说明仅写入审计记录，不会绕过硬性检查、独立审阅、预算限制或交付授权门禁。</p>
      </div>

      <div
        v-for="exp in visibleExpiredDecisions"
        :key="exp.decisionId"
        class="inline-alert bad"
        role="alert"
        data-testid="expired-decision-alert"
      >
        <strong>待裁决项已过期（不会自动批准）</strong>
        <span>
          {{ exp.question }}（<code>{{ exp.decisionId }}</code> 已于 {{ dateText(exp.expiresAt) }} 过期）。请取消任务或按排查流程处理。
        </span>
        <div
          class="history-notification"
          :class="notificationStatusTone(exp.notification)"
          data-testid="expired-decision-notification"
          :data-notification-presence="exp.notification.presence"
          :data-notification-status="exp.notification.status ?? exp.notification.presence"
        >
          <div class="notification-badges">
            <span class="notif-badge" :class="notificationStatusTone(exp.notification)">
              通知：{{ notificationStatusLabel(exp.notification) }}
            </span>
            <span class="notif-badge" :class="notificationDeliveryTone(exp.notification)">
              {{ notificationDeliveryLabel(exp.notification) }}
            </span>
            <span v-if="exp.notification.presence === 'present'" class="notif-inline-meta">
              {{ notificationAttemptsText(exp.notification) }}
            </span>
          </div>
          <p v-if="exp.notification.reasonSummary" class="notification-reason">
            <code v-if="exp.notification.reasonCode" class="notif-code">{{ exp.notification.reasonCode }}</code>
            <span>{{ exp.notification.reasonSummary }}</span>
          </p>
        </div>
      </div>

      <div v-if="!reviewReady && task.status === 'waiting_decision'" class="muted-hint">
        正在加载待裁决详情，请稍候...
      </div>

      <div v-if="historicalDecisions.length > 0" class="history-block" data-testid="decision-history-list">
        <h5>裁决历史</h5>
        <ul class="history-list">
          <li v-for="item in historicalDecisions" :key="item.decisionId">
            <div class="history-top">
              <strong>{{ item.question }}</strong>
              <span class="chip" :class="item.status === 'resolved' ? 'ok' : 'muted'">{{ decisionStatusLabel(item.status) }}</span>
            </div>
            <p class="history-meta">
              <span>{{ roleLabel(item.sourceRole) }} · {{ stageLabel(item.stageType) }}</span>
              <span> · <code>{{ item.decisionId }}</code></span>
              <span v-if="item.chosenOption"> · 已选：<code>{{ item.chosenOption }}</code></span>
              <span v-if="item.resultingRequirementVersion !== null"> · 生效需求版本：R{{ item.resultingRequirementVersion }}</span>
              <span v-if="item.resolvedAt"> · 时间：{{ dateText(item.resolvedAt) }}</span>
            </p>
            <p v-if="item.userNote" class="history-note" data-testid="decision-history-note">
              补充说明（已脱敏）：{{ item.userNote }}
            </p>
            <p v-if="item.finalDecisionSummary" class="history-summary">{{ item.finalDecisionSummary }}</p>
            <p v-else-if="item.statusReason" class="history-summary">{{ item.statusReason }}</p>
            <div
              class="history-notification"
              :class="notificationStatusTone(item.notification)"
              data-testid="history-decision-notification"
              :data-decision-id="item.decisionId"
              :data-notification-presence="item.notification.presence"
              :data-notification-status="item.notification.status ?? item.notification.presence"
              :data-notification-delivery-mode="item.notification.deliveryMode"
            >
              <div class="notification-badges">
                <span class="notif-badge" :class="notificationStatusTone(item.notification)">
                  通知：{{ notificationStatusLabel(item.notification) }}
                </span>
                <span class="notif-badge" :class="notificationDeliveryTone(item.notification)">
                  {{ notificationDeliveryLabel(item.notification) }}
                </span>
                <span v-if="item.notification.presence === 'present'" class="notif-inline-meta">
                  {{ notificationAttemptsText(item.notification) }}
                </span>
                <span
                  v-if="item.notification.status === 'retry_scheduled' && item.notification.nextAttemptAt"
                  class="notif-inline-meta"
                >
                  · 下次重试：{{ dateText(item.notification.nextAttemptAt) }}
                </span>
              </div>
              <p v-if="item.notification.reasonSummary" class="notification-reason">
                <code v-if="item.notification.reasonCode" class="notif-code">{{ item.notification.reasonCode }}</code>
                <span>{{ item.notification.reasonSummary }}</span>
              </p>
            </div>
          </li>
        </ul>
      </div>
    </div>

    <!-- 2. Safe Recovery & Task Cancellation Grid -->
    <div class="control-grid">
      <div class="control-card" data-testid="recovery-control-section">
        <div class="card-head">
          <h4>安全恢复检查</h4>
          <span class="chip" :class="task.controls.canResume ? 'ok' : 'muted'">
            {{ task.controls.canResume ? '允许手动恢复' : '当前不可恢复' }}
          </span>
        </div>
        <p class="card-summary">{{ task.recovery.summary ?? '等待编排器返回恢复检查结论。' }}</p>
        <dl class="kv-list">
          <dt>恢复结论</dt><dd><code>{{ task.recovery.verdict ?? 'unknown' }}</code>（{{ verdictLabel }}）</dd>
          <dt>待执行节点</dt><dd>{{ task.recovery.nextReadyNodeIds.length > 0 ? task.recovery.nextReadyNodeIds.join(', ') : '无' }}</dd>
          <dt>未封存/未知尝试</dt><dd>{{ task.recovery.unsealedAttemptIds.length }}</dd>
          <dt>证据校验异常</dt><dd>{{ task.recovery.evidenceFailureCount }}</dd>
          <template v-if="task.recovery.workspaceLease">
            <dt>工作区租约</dt>
            <dd>
              {{ leaseStatusLabel(task.recovery.workspaceLease.status) }} · pid={{ task.recovery.workspaceLease.holderPid }}
              <span v-if="task.recovery.workspaceLease.childPid !== null"> / child={{ task.recovery.workspaceLease.childPid }}</span>
              · {{ task.recovery.workspaceLease.reason }}
            </dd>
          </template>
        </dl>
        <ul v-if="task.recovery.blockers.length > 0" class="blocker-list" data-testid="recovery-blockers">
          <li v-for="(blocker, idx) in task.recovery.blockers" :key="idx">[阻断] {{ blocker }}</li>
        </ul>
        <div class="action-row">
          <button
            type="button"
            class="btn primary"
            data-testid="resume-task-btn"
            :disabled="anyBusy || !task.controls.canResume"
            @click="triggerResume"
          >
            {{ resumingTask ? '正在恢复...' : '安全恢复执行' }}
          </button>
        </div>
        <p v-if="!task.controls.canResume && task.controls.resumeDisabledReason" class="disabled-reason" data-testid="resume-disabled-reason">
          {{ task.controls.resumeDisabledReason }}
        </p>
        <p class="guard-note">页面刷新与只读查看不会自动触发恢复；手动恢复严格复用原冻结配置、剩余预算与已验证证据。</p>
      </div>

      <div class="control-card" data-testid="cancel-control-section">
        <div class="card-head">
          <h4>任务取消</h4>
          <span class="chip" :class="task.status === 'cancelled' ? 'muted' : task.controls.canCancel ? 'warn' : 'muted'">
            {{ task.status === 'cancelled' ? '已取消' : task.status === 'cancelling' ? '等待退出确认' : task.controls.canCancel ? '支持取消' : '不可取消' }}
          </span>
        </div>
        <p class="card-summary">
          取消会停止后续节点调度、作废未完成裁决并请求运行中的执行进程退出；只有确认进程退出并释放租约后才会标记“已取消”，否则保留“正在取消”或转入“需要检查”。
        </p>

        <div v-if="!cancelConfirmOpen" class="action-row">
          <button
            type="button"
            class="btn danger-outline"
            data-testid="open-cancel-confirm-btn"
            :disabled="anyBusy || !task.controls.canCancel"
            @click="openCancelConfirm"
          >
            取消任务
          </button>
        </div>
        <p v-if="!cancelConfirmOpen && !task.controls.canCancel && task.controls.cancelDisabledReason" class="disabled-reason" data-testid="cancel-disabled-reason">
          {{ task.controls.cancelDisabledReason }}
        </p>

        <div v-if="cancelConfirmOpen" class="confirm-box" role="region" aria-label="确认取消任务" data-testid="cancel-confirm-panel">
          <strong>二次确认：确定取消当前任务？</strong>
          <p>已产生的历史证据会被完整保留；任务取消后不可被迟到事件复活，也不可直接恢复执行。</p>
          <label class="reason-label">
            <span>取消说明（可选，最多 300 字）</span>
            <input
              v-model="cancelReason"
              type="text"
              maxlength="300"
              placeholder="例如：需求变更，取消当前演练任务"
              data-testid="cancel-reason-input"
              :disabled="cancellingTask"
            />
          </label>
          <div class="action-row">
            <button
              type="button"
              class="btn danger"
              data-testid="confirm-cancel-btn"
              :disabled="anyBusy"
              @click="confirmCancel"
            >
              {{ cancellingTask ? '正在取消并确认退出...' : '确认取消任务' }}
            </button>
            <button
              type="button"
              class="btn secondary"
              data-testid="abort-cancel-btn"
              :disabled="cancellingTask"
              @click="abortCancelConfirm"
            >
              放弃
            </button>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped src="./TaskControlPanel.css"></style>
