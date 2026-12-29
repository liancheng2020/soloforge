<script setup lang="ts">
import { V02C_LIMIT_DEFAULTS as limits } from "../../../shared/contracts/budget";
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { ROLE_LABELS, ROLE_ORDER, TOOL_LABELS } from "../configurationTypes";
import { apiRequest } from "../workbenchApi";
import type { TaskView } from "../taskTypes";
import type {
  CandidateDiffResponse,
  ControlledEvidenceResponse,
  EvidenceInspectRequest,
  ReviewTabKey,
  TaskReviewBundle,
} from "../reviewTypes";
import TaskTimelineSection from "./TaskTimelineSection.vue";
import TaskCandidateDiffSection from "./TaskCandidateDiffSection.vue";
import TaskAcceptanceSection from "./TaskAcceptanceSection.vue";
import TaskDeliverySummarySection from "./TaskDeliverySummarySection.vue";
import TaskDeliveryPanel from "./TaskDeliveryPanel.vue";
import EvidenceInspectorDrawer from "./EvidenceInspectorDrawer.vue";
import TaskControlPanel from "./TaskControlPanel.vue";

const props = defineProps<{
  task: TaskView;
  refreshNonce?: number;
  syncTask?: (taskId: string) => Promise<{ ok: boolean; superseded?: boolean; error?: string }>;
}>();

const emit = defineEmits<{
  conflictChange: [payload: { taskId: string; conflicted: boolean }];
  taskUpdated: [task: TaskView];
}>();

const VALID_TABS: readonly ReviewTabKey[] = ["timeline", "diff", "acceptance", "delivery", "config"];
const TAB_ITEMS: readonly { readonly key: ReviewTabKey; readonly label: string }[] = [
  { key: "timeline", label: "执行时间线" },
  { key: "diff", label: "候选与代码 Diff" },
  { key: "acceptance", label: "逐项验收证据" },
  { key: "delivery", label: "交付摘要与提交建议" },
  { key: "config", label: "配置、额度与诊断" },
];

const statusLabels: Readonly<Record<string, string>> = {
  queued: "已排队",
  running: "执行中",
  ready_for_delivery: "离线演练完成",
  delivering: "交付推送中",
  completed: "已完成",
  waiting_decision: "等待本地裁决",
  blocked: "已阻断",
  failed: "失败",
  cancelled: "已取消",
  cancelling: "正在取消",
  needs_inspection: "需要检查",
};
const nodeLabels: Readonly<Record<string, string>> = {
  design: "Designer · 冻结需求",
  test_plan: "Tester · 独立测试方案",
  develop: "Developer · 交付候选",
  verify: "程序验证器",
  review: "Reviewer · 独立验收",
};

const USAGE_ROLE_LABELS: Readonly<Record<string, string>> = {
  designer: "Designer",
  tester: "Tester",
  developer: "Developer",
  reviewer: "Reviewer",
  verifier: "程序验证器",
};
const VERIFICATION_STATUS_LABELS: Readonly<Record<string, string>> = {
  verified: "已核验",
  simulated_unverified: "模拟未核验",
  legacy_unverified: "历史未核验",
  unverified_gateway_echo: "网关回显未核验",
  unverified_alias: "别名未核验",
  unverified_missing_model: "缺少模型字段",
  alias_mismatch: "模型不匹配",
  not_applicable: "不适用",
};
const SETTLEMENT_STATUS_LABELS: Readonly<Record<string, string>> = {
  reserved: "已预留",
  settled: "已结算",
  released: "已释放",
};

function usdText(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "未知";
  const fixed = value.toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
  return `$${fixed} USD`;
}

function verificationStatusText(status: string | null | undefined): string {
  if (status === null || status === undefined) return "未知";
  return VERIFICATION_STATUS_LABELS[status] ?? status;
}

function settlementStatusText(status: string | null | undefined): string {
  if (status === null || status === undefined) return "未知";
  return SETTLEMENT_STATUS_LABELS[status] ?? status;
}

function usageRoleLabel(role: string | null | undefined): string {
  if (role === null || role === undefined) return "未知角色";
  return USAGE_ROLE_LABELS[role] ?? role;
}

function usageCliText(usage: TaskView["usage"]): string {
  if (usage === null) return "未知";
  if (usage.cliLaunches === undefined) return "0 次";
  return usage.cliLaunches === null ? "未知" : `${String(usage.cliLaunches)} 次`;
}

function usageApiText(usage: TaskView["usage"]): string {
  if (usage === null) return "未知";
  if (usage.modelApiRequests !== null) return `${String(usage.modelApiRequests)} 次`;
  if (usage.modelApiRequestsCompleteness === "partial" && usage.knownModelApiRequestsSubtotal !== null && usage.knownModelApiRequestsSubtotal !== undefined) {
    return `部分已知小计 ${String(usage.knownModelApiRequestsSubtotal)} 次`;
  }
  return "未知";
}

function usageTokensText(usage: TaskView["usage"]): string {
  const tokens = usage?.tokens;
  if (tokens === undefined) return "未知（缺失值不记为零）";
  if (tokens.completeness === "complete" && tokens.totalTokens !== null) {
    const breakdown = tokens.inputTokens !== null && tokens.outputTokens !== null
      ? `（输入 ${String(tokens.inputTokens)} / 输出 ${String(tokens.outputTokens)}${tokens.cacheReadTokens !== null ? ` / 缓存读 ${String(tokens.cacheReadTokens)}` : ""}）`
      : "";
    return `${String(tokens.totalTokens)} tokens${breakdown}`;
  }
  if (tokens.completeness === "partial" && tokens.knownTotalTokensSubtotal !== null) {
    return `部分已知小计 ${String(tokens.knownTotalTokensSubtotal)} tokens（含 ${String(tokens.unknownAttemptCount)} 次未知，非完整总计）`;
  }
  return "未知（缺失值不记为零）";
}

function usageCostSummaryText(usage: TaskView["usage"]): string {
  if (usage === null) return "未知（缺失值不记为零）";
  if (usage.costCompleteness === "complete" && usage.costUsd !== null) {
    const src = usage.costSources && usage.costSources.length > 0 ? usage.costSources.join("、") : usage.costBasis;
    return `${usdText(usage.costUsd)}（来源：${src}）`;
  }
  if (usage.costCompleteness === "partial" && usage.knownCostSubtotalUsd !== null && usage.knownCostSubtotalUsd !== undefined) {
    const unknownCount = usage.costUnknownAttemptCount ?? 1;
    return `部分已知小计 ${usdText(usage.knownCostSubtotalUsd)}（含 ${String(unknownCount)} 次未知费用，不代表完整总费用）`;
  }
  return "未知（缺失值不记为零）";
}

function usageCostStripText(usage: TaskView["usage"]): string {
  if (usage === null) return "未知";
  if (usage.costCompleteness === "complete" && usage.costUsd !== null) return usdText(usage.costUsd);
  if (usage.costCompleteness === "partial" && usage.knownCostSubtotalUsd !== null && usage.knownCostSubtotalUsd !== undefined) {
    return `小计 ${usdText(usage.knownCostSubtotalUsd)}（部分）`;
  }
  return "未知";
}

function roleCostText(item: NonNullable<NonNullable<TaskView["usage"]>["byRole"]>[number]): string {
  if (item.costCompleteness === "complete" && item.costUsd !== null) {
    return `${usdText(item.costUsd)}${item.costSources.length > 0 ? `（${item.costSources.join(", ")}）` : ""}`;
  }
  if (item.costCompleteness === "partial" && item.knownCostSubtotalUsd !== null) {
    return `小计 ${usdText(item.knownCostSubtotalUsd)}（仅部分已知）`;
  }
  return "未知";
}

function roleTokensText(item: NonNullable<NonNullable<TaskView["usage"]>["byRole"]>[number]): string {
  if (item.tokensCompleteness === "complete" && item.totalTokens !== null) return `${String(item.totalTokens)} tokens`;
  if (item.tokensCompleteness === "partial" && item.knownTotalTokensSubtotal !== null) return `小计 ${String(item.knownTotalTokensSubtotal)} tokens（部分）`;
  return "未知";
}

const activeTab = ref<ReviewTabKey>("timeline");
const review = ref<TaskReviewBundle | null>(null);
const reviewLoading = ref(false);
const reviewError = ref<string | null>(null);

const selectedCandidateId = ref<string | null>(null);
const selectedFile = ref<string | null>(null);

const diffResponse = ref<CandidateDiffResponse | null>(null);
const diffLoading = ref(false);
const diffError = ref<string | null>(null);

const inspectorOpen = ref(false);
const inspectorLoading = ref(false);
const inspectorError = ref<string | null>(null);
const inspectorEvidence = ref<ControlledEvidenceResponse | null>(null);

let disposed = false;
let reviewSeq = 0;
let diffSeq = 0;
let evidenceSeq = 0;
let reviewAbort: AbortController | null = null;
let diffAbort: AbortController | null = null;
let evidenceAbort: AbortController | null = null;
let lastLoadedTaskId: string | null = null;
let lastNotifiedConflictTaskId: string | null = null;
let syncingTaskForRetry = false;
let pendingUrlCandidate: string | null = null;
let pendingUrlFile: string | null = null;

const hasMatchingReview = computed(
  () => review.value !== null && review.value.task.taskId === props.task.taskId,
);

const reviewStateConflict = computed(() => {
  if (review.value === null) return false;
  const rt = review.value.task;
  const pt = props.task;
  if (rt.taskId !== pt.taskId) return true;
  const deliveryEligibleMismatch =
    review.value.deliverySummary.fixtureDeliveryEligible !== rt.result.fixtureDeliveryEligible ||
    review.value.deliverySummary.fixtureDeliveryEligible !== pt.result.fixtureDeliveryEligible;
  const criticalInvalidConflict =
    review.value.evidenceIntegrity.criticalInvalidCount > 0 && pt.result.fixtureDeliveryEligible;
  return (
    deliveryEligibleMismatch ||
    criticalInvalidConflict ||
    rt.status !== pt.status ||
    rt.stateVersion !== pt.stateVersion ||
    rt.updatedAt !== pt.updatedAt ||
    rt.bindingIntegrity !== pt.bindingIntegrity ||
    rt.configuration.valid !== pt.configuration.valid ||
    rt.result.available !== pt.result.available ||
    rt.result.integrityValid !== pt.result.integrityValid ||
    rt.result.realDeliveryAuthorized !== pt.result.realDeliveryAuthorized ||
    rt.result.fixtureStatus !== pt.result.fixtureStatus ||
    rt.result.fixtureDeliveryEligible !== pt.result.fixtureDeliveryEligible ||
    (rt.result.diagnostic?.code ?? null) !== (pt.result.diagnostic?.code ?? null) ||
    (rt.result.diagnostic?.message ?? null) !== (pt.result.diagnostic?.message ?? null) ||
    rt.evidence.total !== pt.evidence.total ||
    rt.evidence.valid !== pt.evidence.valid ||
    rt.evidence.invalid !== pt.evidence.invalid
  );
});

const reviewPendingVerification = computed(
  () => !hasMatchingReview.value && reviewError.value === null && reviewLoading.value,
);
const reviewStale = computed(() => reviewError.value !== null || reviewStateConflict.value || reviewPendingVerification.value);
const canRenderReviewPanels = computed(() => hasMatchingReview.value && !reviewStale.value);
const freshReview = computed<TaskReviewBundle | null>(() => (canRenderReviewPanels.value ? review.value : null));

// A read-only delivery refresh can discover damage without changing the task version.
const damagedDeliveryTaskId = ref<string | null>(null);
const deliveryDamaged = computed(() =>
  damagedDeliveryTaskId.value === props.task.taskId ||
  props.task.result.diagnostic?.code === "delivery_record_corrupted" ||
  (hasMatchingReview.value && review.value?.task.result.diagnostic?.code === "delivery_record_corrupted"),
);
function onRecordIntegrity(taskId: string, corrupted: boolean): void {
  if (taskId !== props.task.taskId) return;
  damagedDeliveryTaskId.value = corrupted ? taskId : null;
  if (corrupted !== (props.task.result.diagnostic?.code === "delivery_record_corrupted")) {
    void onDeliveryUpdated();
  }
}

const effectiveTask = computed<TaskView>(() => {
  const pt = props.task;
  const bundle = hasMatchingReview.value ? review.value : null;

  if (reviewStateConflict.value) {
    const rt = bundle?.task ?? null;
    const reviewIsNegative =
      rt !== null &&
      (!rt.result.fixtureDeliveryEligible ||
        !rt.result.integrityValid ||
        rt.bindingIntegrity !== "valid" ||
        !rt.configuration.valid ||
        (bundle !== null && (bundle.evidenceIntegrity.criticalInvalidCount > 0 || !bundle.deliverySummary.fixtureDeliveryEligible)));
    const base = reviewIsNegative && rt !== null ? rt : pt;
    const bindingIntegrity =
      pt.bindingIntegrity !== "valid"
        ? pt.bindingIntegrity
        : (rt !== null && rt.bindingIntegrity !== "valid" ? rt.bindingIntegrity : base.bindingIntegrity);
    const configuration = !pt.configuration.valid
      ? pt.configuration
      : (rt !== null && !rt.configuration.valid ? rt.configuration : base.configuration);
    const diagnostic =
      (reviewIsNegative ? rt?.result.diagnostic : pt.result.diagnostic) ??
      pt.result.diagnostic ??
      rt?.result.diagnostic ?? {
        code: "review_state_conflict",
        message: "任务列表状态与审阅核验结果不一致，已撤销肯定性交付授权展示；请点击重试同步最新状态。",
      };
    const evidence = rt !== null && rt.evidence.invalid > pt.evidence.invalid ? rt.evidence : pt.evidence;
    return {
      ...base,
      bindingIntegrity,
      configuration,
      evidence,
      result: {
        ...base.result,
        integrityValid: false,
        fixtureStatus: null,
        fixtureDeliveryEligible: false,
        diagnostic,
      },
    };
  }

  if (reviewError.value !== null) {
    if (!pt.result.fixtureDeliveryEligible) {
      return pt;
    }
    return {
      ...pt,
      result: {
        ...pt.result,
        integrityValid: false,
        fixtureStatus: null,
        fixtureDeliveryEligible: false,
        diagnostic: {
          code: "review_verification_failed",
          message: `审阅接口核验失败（${reviewError.value}），在完成必要核验前不得继续展示有效交付授权。`,
        },
      },
    };
  }

  if (bundle === null) {
    if (!pt.result.fixtureDeliveryEligible) {
      return pt;
    }
    return {
      ...pt,
      result: {
        ...pt.result,
        fixtureStatus: null,
        fixtureDeliveryEligible: false,
        diagnostic: null,
      },
    };
  }

  // A completed receipt cannot confer eligibility for another delivery.
  if (pt.status === "completed" && pt.executionMode === "supervised_delivery" &&
      bundle.evidenceIntegrity.criticalInvalidCount === 0) return bundle.task;

  if (
    !pt.result.fixtureDeliveryEligible ||
    !bundle.task.result.fixtureDeliveryEligible ||
    !bundle.deliverySummary.fixtureDeliveryEligible ||
    bundle.evidenceIntegrity.criticalInvalidCount > 0
  ) {
    const base = !bundle.task.result.fixtureDeliveryEligible ? bundle.task : pt;
    return {
      ...base,
      result: {
        ...base.result,
        integrityValid: false,
        fixtureStatus: null,
        fixtureDeliveryEligible: false,
        diagnostic: base.result.diagnostic ?? {
          code: "review_authorization_revoked",
          message: "必要证据或审阅核验未通过，已撤销当前交付授权展示。",
        },
      },
    };
  }

  return bundle.task;
});

const supervised = computed(() => effectiveTask.value.executionMode === "supervised_delivery");
const executionLabel = computed(() => effectiveTask.value.result.simulated
  ? "模拟 CLI · 仅限临时裸库" : "真实 CLI · 受控项目交付");
const completedDelivery = computed(() => supervised.value && effectiveTask.value.status === "completed");
const grantActive = computed(() => !completedDelivery.value && !deliveryDamaged.value && effectiveTask.value.result.realDeliveryAuthorized &&
  effectiveTask.value.result.integrityValid && !reviewPendingVerification.value && !reviewError.value);
const historicalSuccess = computed(() => effectiveTask.value.status === "ready_for_delivery" || effectiveTask.value.status === "completed");
const historicalConclusionInvalid = computed(
  () => historicalSuccess.value && !effectiveTask.value.result.fixtureDeliveryEligible && effectiveTask.value.result.diagnostic !== null,
);
const statusMessage = computed(() => {
  if (reviewPendingVerification.value && props.task.result.fixtureDeliveryEligible) {
    return "正在加载并核验任务审阅证据，完成核验前不展示肯定性交付授权。";
  }
  if (supervised.value && historicalSuccess.value) {
    if (deliveryDamaged.value || !effectiveTask.value.result.integrityValid) return "交付证据待核查，禁止重复推送。";
    if (effectiveTask.value.status === "completed") return "交付已完成，请在交付面板核对目标分支和提交记录。";
    return grantActive.value ? "候选已通过验证和独立审查，等待人工确认交付。"
      : effectiveTask.value.result.diagnostic?.message ?? "当前交付授权未就绪。";
  }
  if (effectiveTask.value.result.fixtureStatus === "passed" && effectiveTask.value.result.fixtureDeliveryEligible) {
    if (effectiveTask.value.executionMode === "isolated_project_practice") {
      return "隔离项目演练已完成。离线角色替身生成了候选补丁，SoloForge 已在受控副本上重放补丁并实测页面。未执行目标仓库脚本，未调用真实模型，未授权真实交付。";
    }
    if (effectiveTask.value.binding?.fixture.kind === "project_profile_offline_drill") {
      return "项目档案演练通过。已在隔离副本执行档案命令和独立用例，未授权真实交付。";
    }
    return "离线 Mock 固定样例已按 V02-C 编排完成并封存报告；此项只表示离线演练结果，不代表真实项目执行成功或正式交付授权。";
  }
  if (historicalConclusionInvalid.value) {
    return `历史执行状态为“${statusLabel(effectiveTask.value.status)}”，但当前必要绑定或证据校验未通过，历史状态不能继续视为有效演练结论：${effectiveTask.value.result.diagnostic?.message ?? "结论不可采信。"}`;
  }
  if (effectiveTask.value.result.diagnostic?.code === "task_status_not_eligible") return effectiveTask.value.result.diagnostic.message;
  if (effectiveTask.value.recovery.notice !== null) return effectiveTask.value.recovery.notice;
  return effectiveTask.value.statusReason ?? "等待编排器持久化下一次状态更新。";
});
const statusClass = computed(() => {
  if (reviewPendingVerification.value && props.task.result.fixtureDeliveryEligible) return "pending";
  if (completedDelivery.value && effectiveTask.value.result.integrityValid && !deliveryDamaged.value) return "ok";
  if (effectiveTask.value.result.fixtureDeliveryEligible) return "ok";
  if (historicalConclusionInvalid.value) return "bad";
  if (effectiveTask.value.status === "failed" || effectiveTask.value.status === "blocked" || effectiveTask.value.status === "needs_inspection") return "bad";
  if (effectiveTask.value.status === "ready_for_delivery" || effectiveTask.value.status === "completed") return "pending";
  return "pending";
});
const statusTitle = computed(() => {
  if (reviewPendingVerification.value && props.task.result.fixtureDeliveryEligible) return "正在核验审阅状态";
  if (supervised.value && effectiveTask.value.status === "ready_for_delivery") {
    return grantActive.value ? "待确认交付" : "待核查交付授权";
  }
  return historicalConclusionInvalid.value ? `历史状态 · ${statusLabel(effectiveTask.value.status)} · 当前结论无效` : statusLabel(effectiveTask.value.status);
});
const progressPercent = computed(() => {
  const total = effectiveTask.value.progress.totalNodes;
  return total === 0 ? 0 : Math.min(100, Math.round((effectiveTask.value.progress.completedNodes / total) * 100));
});

const activeCandidate = computed(() => {
  const bundle = freshReview.value;
  if (bundle === null || bundle.candidates.length === 0) return null;
  if (selectedCandidateId.value !== null) {
    const found = bundle.candidates.find((c) => c.candidateId === selectedCandidateId.value);
    if (found !== undefined) return found;
  }
  return bundle.candidates.find((c) => c.isCurrentFinal) ?? bundle.candidates[bundle.candidates.length - 1] ?? null;
});

function statusLabel(status: string): string { return statusLabels[status] ?? status; }
function nodeLabel(nodeType: string): string { return nodeLabels[nodeType] ?? nodeType; }
function shortSha(sha: string): string { return sha.slice(0, 12); }
function dateText(iso: string): string { return new Date(iso).toLocaleString("zh-CN", { hour12: false }); }
function durationText(ms: number): string {
  if (ms < 1000) return `${String(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} 秒`;
  return `${(ms / 60_000).toFixed(1)} 分钟`;
}
function sourceLabel(value: string): string {
  return value === "single_override" ? "单次覆盖" : value === "project_override" ? "项目覆盖" : "个人模板";
}
function roleSource(role: (typeof ROLE_ORDER)[number]): string {
  const resolution = effectiveTask.value.configuration.resolution;
  if (resolution === null) return "";
  const item = resolution.roles[role];
  return `工具:${sourceLabel(item.sources.toolKind)} · 连接:${sourceLabel(item.sources.connectionId)} · 模型:${sourceLabel(item.sources.requestedModel)} · 权限:${sourceLabel(item.sources.permissionMode)}`;
}
function isValidTab(value: string | null): value is ReviewTabKey {
  return value !== null && (VALID_TABS as readonly string[]).includes(value);
}
function syncUrlReviewParams(): void {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  url.searchParams.set("task", props.task.taskId);
  url.searchParams.set("tab", activeTab.value);
  if (selectedCandidateId.value !== null) url.searchParams.set("candidate", selectedCandidateId.value);
  else url.searchParams.delete("candidate");
  if (selectedFile.value !== null) url.searchParams.set("file", selectedFile.value);
  else url.searchParams.delete("file");
  window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
}
function readInitialUrlStateForTask(taskId: string): void {
  if (typeof window === "undefined") return;
  const params = new URLSearchParams(window.location.search);
  const urlTask = params.get("task");
  const urlTab = params.get("tab");
  if (isValidTab(urlTab)) activeTab.value = urlTab;
  else activeTab.value = "timeline";
  if (urlTask === taskId) {
    const urlCand = params.get("candidate");
    const urlFile = params.get("file");
    pendingUrlCandidate = urlCand !== null && urlCand.trim().length > 0 ? urlCand.trim() : null;
    pendingUrlFile = urlFile !== null && urlFile.trim().length > 0 ? urlFile.trim() : null;
  } else {
    pendingUrlCandidate = null;
    pendingUrlFile = null;
  }
}

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === "AbortError";
}

async function fetchReview(taskId: string, silent: boolean): Promise<void> {
  const seq = ++reviewSeq;
  if (reviewAbort !== null) reviewAbort.abort();
  const controller = new AbortController();
  reviewAbort = controller;
  if (!silent) {
    reviewLoading.value = true;
    reviewError.value = null;
  }
  try {
    const data = await apiRequest<{ review: TaskReviewBundle }>(
      `/api/tasks/${encodeURIComponent(taskId)}/review`,
      { signal: controller.signal },
    );
    if (disposed || seq !== reviewSeq || props.task.taskId !== taskId) return;
    const previousCandidate = selectedCandidateId.value;
    review.value = data.review;
    reviewError.value = null;

    // Resolve valid candidate selection
    const candidates = data.review.candidates;
    const preferred = pendingUrlCandidate ?? selectedCandidateId.value;
    pendingUrlCandidate = null;
    if (preferred !== null && candidates.some((c) => c.candidateId === preferred)) {
      selectedCandidateId.value = preferred;
    } else {
      selectedCandidateId.value = data.review.header.defaultCandidateId;
      selectedFile.value = null;
    }
    if (previousCandidate !== null && selectedCandidateId.value !== previousCandidate) {
      closeInspector();
    }
    const targetCand = candidates.find((c) => c.candidateId === selectedCandidateId.value) ?? null;
    const preferredFile = pendingUrlFile ?? selectedFile.value;
    pendingUrlFile = null;
    if (preferredFile !== null && targetCand !== null && targetCand.diffSummary.files.some((f) => f.path === preferredFile)) {
      selectedFile.value = preferredFile;
    } else if (preferredFile !== null) {
      selectedFile.value = null;
    }
    syncUrlReviewParams();

    if (activeTab.value === "diff" && selectedCandidateId.value !== null) {
      void fetchCandidateDiff(taskId, selectedCandidateId.value, selectedFile.value);
    }
  } catch (err) {
    if (disposed || seq !== reviewSeq || isAbortError(err)) return;
    reviewError.value = err instanceof Error && err.message.length > 0 ? err.message : "加载任务审阅数据失败。";
  } finally {
    if (!disposed && seq === reviewSeq) {
      reviewLoading.value = false;
    }
  }
}

async function fetchCandidateDiff(taskId: string, candidateId: string, file: string | null): Promise<void> {
  const seq = ++diffSeq;
  if (diffAbort !== null) diffAbort.abort();
  const controller = new AbortController();
  diffAbort = controller;
  diffLoading.value = true;
  diffError.value = null;
  try {
    const qs = new URLSearchParams();
    if (file !== null) qs.set("file", file);
    const suffix = qs.toString().length > 0 ? `?${qs.toString()}` : "";
    const data = await apiRequest<{ diff: CandidateDiffResponse }>(
      `/api/tasks/${encodeURIComponent(taskId)}/candidates/${encodeURIComponent(candidateId)}/diff${suffix}`,
      { signal: controller.signal },
    );
    if (disposed || seq !== diffSeq || props.task.taskId !== taskId || selectedCandidateId.value !== candidateId || selectedFile.value !== file) {
      return;
    }
    diffResponse.value = data.diff;
  } catch (err) {
    if (disposed || seq !== diffSeq || isAbortError(err)) return;
    diffError.value = err instanceof Error && err.message.length > 0 ? err.message : "加载候选代码差异失败。";
  } finally {
    if (!disposed && seq === diffSeq) {
      diffLoading.value = false;
    }
  }
}

async function inspectEvidence(req: EvidenceInspectRequest): Promise<void> {
  const taskId = props.task.taskId;
  const expectedCandidateId = req.candidateId ?? null;
  const expectedReqVersion = req.requirementVersion ?? null;
  const expectedPlanVersion = req.verificationPlanVersion ?? null;
  const activeCandidateAtRequest = selectedCandidateId.value;
  const seq = ++evidenceSeq;
  if (evidenceAbort !== null) evidenceAbort.abort();
  const controller = new AbortController();
  evidenceAbort = controller;
  inspectorOpen.value = true;
  inspectorLoading.value = true;
  inspectorError.value = null;
  inspectorEvidence.value = null;
  try {
    const qs = new URLSearchParams();
    if (expectedCandidateId !== null) qs.set("candidateId", expectedCandidateId);
    if (expectedReqVersion !== null) qs.set("requirementVersion", String(expectedReqVersion));
    if (expectedPlanVersion !== null) qs.set("verificationPlanVersion", expectedPlanVersion);
    const suffix = qs.toString().length > 0 ? `?${qs.toString()}` : "";
    const data = await apiRequest<{ evidence: ControlledEvidenceResponse }>(
      `/api/tasks/${encodeURIComponent(taskId)}/evidences/${encodeURIComponent(req.evidenceId)}${suffix}`,
      { signal: controller.signal },
    );
    if (
      disposed ||
      seq !== evidenceSeq ||
      !inspectorOpen.value ||
      props.task.taskId !== taskId
    ) {
      return;
    }
    if (expectedCandidateId !== null && selectedCandidateId.value !== expectedCandidateId) {
      return;
    }
    if (
      expectedCandidateId === null &&
      activeCandidateAtRequest !== null &&
      selectedCandidateId.value !== activeCandidateAtRequest
    ) {
      return;
    }
    if (
      data.evidence.taskId !== taskId ||
      (expectedCandidateId !== null && data.evidence.candidateId !== expectedCandidateId) ||
      (expectedReqVersion !== null && data.evidence.requirementVersion !== expectedReqVersion) ||
      (expectedPlanVersion !== null && data.evidence.verificationPlanVersion !== expectedPlanVersion)
    ) {
      inspectorError.value = "返回的证据绑定与当前选中任务、候选或需求版本不一致，已拒绝展示。";
      inspectorEvidence.value = null;
      return;
    }
    inspectorEvidence.value = data.evidence;
  } catch (err) {
    if (disposed || seq !== evidenceSeq || !inspectorOpen.value || isAbortError(err)) return;
    if (expectedCandidateId !== null && selectedCandidateId.value !== expectedCandidateId) return;
    inspectorError.value = err instanceof Error && err.message.length > 0 ? err.message : "无法读取该登记证据。";
  } finally {
    if (!disposed && seq === evidenceSeq) {
      inspectorLoading.value = false;
    }
  }
}

function closeInspector(): void {
  evidenceSeq += 1;
  if (evidenceAbort !== null) {
    evidenceAbort.abort();
    evidenceAbort = null;
  }
  inspectorOpen.value = false;
  inspectorLoading.value = false;
  inspectorError.value = null;
  inspectorEvidence.value = null;
}

function selectTab(tab: ReviewTabKey): void {
  activeTab.value = tab;
  syncUrlReviewParams();
  if (tab === "diff" && canRenderReviewPanels.value && selectedCandidateId.value !== null) {
    const sameLoaded =
      diffResponse.value !== null &&
      diffResponse.value.taskId === props.task.taskId &&
      diffResponse.value.candidateId === selectedCandidateId.value &&
      (diffResponse.value.diff?.selectedFile ?? null) === selectedFile.value;
    if (!sameLoaded) {
      void fetchCandidateDiff(props.task.taskId, selectedCandidateId.value, selectedFile.value);
    }
  }
}

function onTabKeydown(event: KeyboardEvent, index: number): void {
  let nextIndex = index;
  if (event.key === "ArrowRight") nextIndex = (index + 1) % TAB_ITEMS.length;
  else if (event.key === "ArrowLeft") nextIndex = (index - 1 + TAB_ITEMS.length) % TAB_ITEMS.length;
  else if (event.key === "Home") nextIndex = 0;
  else if (event.key === "End") nextIndex = TAB_ITEMS.length - 1;
  else return;
  event.preventDefault();
  const target = TAB_ITEMS[nextIndex]!;
  selectTab(target.key);
  const button = document.getElementById(`review-tab-${target.key}`);
  button?.focus();
}

function selectCandidate(candidateId: string, jumpToDiff = false): void {
  if (selectedCandidateId.value !== candidateId) {
    closeInspector();
    diffSeq += 1;
    if (diffAbort !== null) {
      diffAbort.abort();
      diffAbort = null;
    }
    selectedCandidateId.value = candidateId;
    selectedFile.value = null;
    diffResponse.value = null;
    diffError.value = null;
  }
  if (jumpToDiff) activeTab.value = "diff";
  syncUrlReviewParams();
  if (activeTab.value === "diff" && canRenderReviewPanels.value) {
    void fetchCandidateDiff(props.task.taskId, candidateId, selectedFile.value);
  }
}

function selectFile(file: string | null): void {
  selectedFile.value = file;
  syncUrlReviewParams();
  if (selectedCandidateId.value !== null && canRenderReviewPanels.value) {
    void fetchCandidateDiff(props.task.taskId, selectedCandidateId.value, file);
  }
}

function retryDiff(): void {
  if (selectedCandidateId.value !== null && canRenderReviewPanels.value) {
    void fetchCandidateDiff(props.task.taskId, selectedCandidateId.value, selectedFile.value);
  }
}

async function retryReviewSync(): Promise<void> {
  const taskId = props.task.taskId;
  const seq = ++reviewSeq;
  if (reviewAbort !== null) {
    reviewAbort.abort();
    reviewAbort = null;
  }
  review.value = null;
  reviewLoading.value = true;
  reviewError.value = null;
  syncingTaskForRetry = true;
  try {
    if (props.syncTask !== undefined) {
      const synced = await props.syncTask(taskId);
      if (disposed || seq !== reviewSeq || props.task.taskId !== taskId) return;
      if (!synced.ok) {
        reviewError.value = synced.error ?? "重新同步任务状态失败。";
        reviewLoading.value = false;
        return;
      }
    }
  } finally {
    syncingTaskForRetry = false;
  }
  if (disposed || seq !== reviewSeq || props.task.taskId !== taskId) return;
  await fetchReview(taskId, false);
}

async function onDeliveryUpdated(): Promise<void> {
  const taskId = props.task.taskId;
  try {
    const refreshed = await apiRequest<{ task: TaskView }>(`/api/tasks/${encodeURIComponent(taskId)}`);
    if (!disposed && props.task.taskId === taskId) {
      emit("taskUpdated", refreshed.task);
    }
  } catch {
    // Fall through to retryReviewSync.
  }
  await retryReviewSync();
}

watch(reviewStale, (stale) => {
  if (stale && inspectorOpen.value) {
    closeInspector();
  }
});

watch(
  () => [props.task.taskId, reviewStale.value] as const,
  ([taskId, stale]) => {
    if (lastNotifiedConflictTaskId !== null && lastNotifiedConflictTaskId !== taskId) {
      emit("conflictChange", { taskId: lastNotifiedConflictTaskId, conflicted: false });
    }
    lastNotifiedConflictTaskId = taskId;
    emit("conflictChange", { taskId, conflicted: stale });
  },
  { immediate: true },
);

watch(
  [
    () => props.task.taskId,
    () => props.task.status,
    () => props.task.stateVersion,
    () => props.task.updatedAt,
    () => props.task.bindingIntegrity,
    () => props.task.configuration.valid,
    () => props.task.result.available,
    () => props.task.result.integrityValid,
    () => props.task.result.realDeliveryAuthorized,
    () => props.task.result.fixtureStatus,
    () => props.task.result.fixtureDeliveryEligible,
    () => props.task.result.diagnostic?.code ?? "",
    () => props.task.result.diagnostic?.message ?? "",
    () => props.task.evidence.total,
    () => props.task.evidence.valid,
    () => props.task.evidence.invalid,
    () => props.task.recovery.inFlight,
    () => props.refreshNonce ?? 0,
  ],
  () => {
    const taskId = props.task.taskId;
    const switchedTask = lastLoadedTaskId !== taskId;
    if (switchedTask) {
      syncingTaskForRetry = false;
      if (lastLoadedTaskId === null) {
        readInitialUrlStateForTask(taskId);
      } else {
        selectedCandidateId.value = null;
        selectedFile.value = null;
        pendingUrlCandidate = null;
        pendingUrlFile = null;
      }
      lastLoadedTaskId = taskId;
      review.value = null;
      reviewError.value = null;
      diffResponse.value = null;
      diffError.value = null;
      closeInspector();
      void fetchReview(taskId, false);
    } else if (!syncingTaskForRetry) {
      void fetchReview(taskId, true);
    }
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  disposed = true;
  if (lastNotifiedConflictTaskId !== null) {
    emit("conflictChange", { taskId: lastNotifiedConflictTaskId, conflicted: false });
    lastNotifiedConflictTaskId = null;
  }
  if (reviewAbort !== null) reviewAbort.abort();
  if (diffAbort !== null) diffAbort.abort();
  if (evidenceAbort !== null) evidenceAbort.abort();
});
</script>

<template>
  <section class="panel task-detail" aria-labelledby="task-detail-title">
    <div class="detail-head">
      <div>
        <p class="eyebrow">任务详情与只读审阅</p>
        <h2 id="task-detail-title">{{ effectiveTask.title }}</h2>
        <code class="task-id">{{ effectiveTask.taskId }}</code>
      </div>
      <div class="head-badges">
        <span class="status-chip" :class="statusClass">{{ statusTitle }}</span>
        <span v-if="supervised" class="status-chip">{{ executionLabel }}</span>
        <span v-else
          class="status-chip"
          :class="effectiveTask.result.fixtureDeliveryEligible ? 'ok' : (reviewPendingVerification && props.task.result.fixtureDeliveryEligible ? 'pending' : 'bad')"
        >
          {{ effectiveTask.result.fixtureDeliveryEligible ? '✓ 离线可交付' : (reviewPendingVerification && props.task.result.fixtureDeliveryEligible ? '○ 待审阅核验' : '✕ 离线不可交付') }}
        </span>
        <span v-if="deliveryDamaged" class="status-chip bad">真实交付待核查 · 未授权</span>
        <span v-else-if="completedDelivery" class="status-chip">历史交付记录 · 只读</span>
        <span v-else-if="supervised" class="status-chip" :class="grantActive ? 'ok' : 'locked'">
          {{ grantActive ? '交付授权有效' : '交付授权未就绪' }}
        </span>
        <span
          v-else
          class="status-chip"
          :class="effectiveTask.result.realDeliveryAuthorized ? 'ok' : 'locked'"
        >
          {{ effectiveTask.result.realDeliveryAuthorized ? '✓ 真实交付: true' : '⊘ 真实交付: false' }}
        </span>
      </div>
    </div>

    <div class="offline-banner">
      <template v-if="effectiveTask.executionMode === 'supervised_delivery'">
        <strong>受控交付模式 · supervised_delivery（仅独立交付器持有推送权限）</strong>
        <span v-if="completedDelivery">本任务已结束，可在交付面板核对回执，不允许重复推送。</span>
        <span v-else>仅在“交付摘要与提交建议”页签中由人工核对并明确确认“提交并推送”后，才在隔离副本基于已验证候选树生成提交并创建远端新分支，绝不修改用户原工作区、暂存区和当前分支。</span>
      </template>
      <template v-else-if="effectiveTask.binding?.fixture.kind === 'project_profile_offline_drill'">
        <strong>项目档案离线演练</strong>
        <span>离线角色在隔离副本验证候选。此处仅供核对，测试宿主仅可交付至指定的临时裸库，真实交付权限关闭。</span>
      </template>
      <template v-else-if="effectiveTask.executionMode === 'isolated_project_practice'">
        <strong>隔离项目演练 · isolated_project_practice（离线角色替身 + 受控本地验证）</strong>
        <span>从冻结基线 HEAD 在受控临时副本执行并重放候选补丁；不修改登记仓库，不执行目标仓库脚本，不启动真实 CLI，不调用付费模型，realDeliveryAuthorized 固定为 false。</span>
      </template>
      <template v-else>
        <strong>离线 Mock 固定样例 · fictional_delivery_records</strong>
        <span>登记项目只用于档案与基线绑定；执行使用临时虚构副本，不修改真实仓库，不启动真实 CLI，不调用模型，不产生正式交付授权。</span>
      </template>
    </div>
    <div v-if="effectiveTask.recovery.notice" class="inline-banner warn" role="status"><strong>重启恢复提示</strong><span>{{ effectiveTask.recovery.notice }}</span></div>
    <div v-if="effectiveTask.bindingIntegrity !== 'valid'" class="inline-banner error" role="alert"><strong>任务绑定异常</strong><span>配置快照、项目绑定或幂等记录缺失/损坏；详情只保留持久化诊断，不能采信为有效授权。</span></div>
    <div v-if="!effectiveTask.configuration.valid" class="inline-banner error" role="alert"><strong>快照完整性阻断</strong><span>{{ String(effectiveTask.configuration.diagnostic?.message ?? '配置快照不可用。') }}</span></div>
    <div v-if="effectiveTask.result.diagnostic && !effectiveTask.result.fixtureDeliveryEligible" class="inline-banner error" role="alert">
      <strong>当前结论不可采信</strong>
      <span><code>{{ effectiveTask.result.diagnostic.code }}</code> {{ effectiveTask.result.diagnostic.message }}</span>
    </div>
    <div v-if="freshReview && freshReview.evidenceIntegrity.criticalInvalidCount > 0" class="inline-banner error" role="alert" data-testid="critical-evidence-banner">
      <strong>最终候选必要证据缺失或异常（已撤销有效授权）</strong>
      <span>{{ freshReview.evidenceIntegrity.summary }}</span>
    </div>
    <div v-else-if="freshReview && freshReview.evidenceIntegrity.historicalInvalidCount > 0" class="inline-banner warn" role="status" data-testid="historical-evidence-banner">
      <strong>历史非必要证据异常（未误伤最终候选）</strong>
      <span>{{ freshReview.evidenceIntegrity.summary }}</span>
    </div>

    <div class="summary-strip">
      <div>
        <span>当前节点 / 需求版本</span>
        <strong>{{ effectiveTask.progress.currentNode ? nodeLabel(effectiveTask.progress.currentNode.nodeType) : '尚未派发' }}</strong>
        <small>R{{ effectiveTask.currentRequirementVersion }}<span v-if="effectiveTask.progress.currentNode"> · 第 {{ effectiveTask.progress.currentNode.round }} 轮 · {{ statusLabel(effectiveTask.progress.currentNode.status) }}</span></small>
      </div>
      <div>
        <span>当前最终候选</span>
        <strong>{{ freshReview?.header.finalCandidateId ?? '尚未生成' }}</strong>
        <small v-if="freshReview">共 {{ freshReview.candidates.length }} 个候选 · 节点 {{ effectiveTask.progress.completedNodes }}/{{ effectiveTask.progress.totalNodes }}</small>
        <small v-else>节点 {{ effectiveTask.progress.completedNodes }}/{{ effectiveTask.progress.totalNodes }}</small>
        <div class="progress-track" aria-label="节点完成进度"><span :style="{ width: `${progressPercent}%` }"></span></div>
      </div>
      <div>
        <span>开发返工</span>
        <strong>{{ effectiveTask.usage?.developerReworkRounds ?? 0 }} / {{ effectiveTask.binding?.budgets.limits.maxReworkRounds ?? effectiveTask.usage?.limits.maxReworkRounds ?? limits.maxReworkRounds }} 轮</strong>
        <small>不含首次开发</small>
      </div>
      <div data-testid="summary-usage-card">
        <span>CLI / API / 费用</span>
        <strong>CLI {{ usageCliText(effectiveTask.usage) }} · API {{ usageApiText(effectiveTask.usage) }} · {{ usageCostStripText(effectiveTask.usage) }}</strong>
        <small>{{ supervised && !effectiveTask.result.simulated && effectiveTask.usage?.costCompleteness !== 'complete' ? '费用以已核验用量为准，未知部分不计为零' : effectiveTask.usage?.costCompleteness === 'partial' ? '仅部分已知小计，缺失值不记为零' : effectiveTask.usage?.costCompleteness === 'complete' ? '已按可核验用量结算' : '离线 Mock 不产生真实模型费用，缺失值不记为零' }}</small>
      </div>
    </div>

    <div class="result-box" :class="statusClass">
      <div>
        <span>当前结论与阻塞概览</span>
        <strong>{{ supervised ? statusTitle : effectiveTask.result.fixtureStatus === 'passed' && effectiveTask.result.fixtureDeliveryEligible ? (effectiveTask.executionMode === 'isolated_project_practice' ? '隔离项目本地待推送预览就绪' : '离线 Mock 演练通过') : historicalConclusionInvalid ? '当前结论无效' : statusLabel(effectiveTask.status) }}</strong>
      </div>
      <p>{{ statusMessage }}</p>
      <ul v-if="freshReview && freshReview.header.activeBlockers.length > 0 && !effectiveTask.result.fixtureDeliveryEligible" class="top-blockers">
        <li v-for="(blocker, idx) in freshReview.header.activeBlockers.slice(0, 3)" :key="idx">[阻塞] {{ blocker }}</li>
      </ul>
      <dl v-if="effectiveTask.bindingIntegrity === 'valid'">
        <template v-if="supervised">
          <dt>执行来源</dt><dd>{{ executionLabel }}</dd>
          <dt>交付授权</dt><dd data-testid="supervised-grant">{{ completedDelivery ? '已结束，不可重复推送' : grantActive ? '有效' : '未就绪' }}</dd>
        </template>
        <template v-else>
          <dt>真实交付授权</dt><dd>否（离线模式固定为 false）</dd>
          <dt>离线演练资格</dt><dd>{{ effectiveTask.result.fixtureDeliveryEligible ? '✓ 满足（fixtureDeliveryEligible = true）' : '✕ 不满足（fixtureDeliveryEligible = false）' }}</dd>
        </template>
        <dt>冻结角色快照</dt>
        <dd v-if="effectiveTask.configuration.resolution" class="role-inline-list">
          <span v-for="role in ROLE_ORDER" :key="role" class="role-mini-chip">
            {{ ROLE_LABELS[role] }}: <code>{{ effectiveTask.configuration.resolution.roles[role].display.requestedModel }}</code>（{{ sourceLabel(effectiveTask.configuration.resolution.roles[role].sources.requestedModel) }}）
          </span>
        </dd>
        <dd v-else>配置快照不可用</dd>
        <dt>失败/停止代码</dt><dd><code>{{ effectiveTask.failureCode ?? '无' }}</code></dd>
      </dl>
    </div>

    <TaskControlPanel
      :task="effectiveTask"
      :decisions="freshReview?.timeline.decisions ?? []"
      :review-ready="canRenderReviewPanels"
      @task-updated="emit('taskUpdated', $event)"
      @inspect-evidence="inspectEvidence"
    />

    <EvidenceInspectorDrawer
      :open="inspectorOpen"
      :loading="inspectorLoading"
      :error="inspectorError"
      :evidence="inspectorEvidence"
      @close="closeInspector"
    />

    <div class="review-tabs" role="tablist" aria-label="任务审阅分区">
      <button
        v-for="(tab, idx) in TAB_ITEMS"
        :id="`review-tab-${tab.key}`"
        :key="tab.key"
        type="button"
        role="tab"
        class="tab-btn"
        :class="{ active: activeTab === tab.key }"
        :aria-selected="activeTab === tab.key"
        :aria-controls="`review-panel-${tab.key}`"
        :tabindex="activeTab === tab.key ? 0 : -1"
        @click="selectTab(tab.key)"
        @keydown="onTabKeydown($event, idx)"
      >
        {{ tab.label }}
        <span v-if="tab.key === 'diff' && freshReview" class="tab-count">{{ freshReview.candidates.length }}</span>
        <span v-else-if="tab.key === 'acceptance' && freshReview" class="tab-count">{{ (activeCandidate?.criteriaEvidence ?? freshReview.fallbackCriteriaEvidence).length }}</span>
      </button>
    </div>

    <div v-if="reviewError || reviewStateConflict" class="inline-banner error" role="alert" data-testid="review-refresh-error">
      <strong>{{ reviewStateConflict ? '审阅缓存与最新任务状态冲突（已停用旧审阅结论）' : '审阅数据加载或刷新失败' }}</strong>
      <span>
        {{ reviewError ?? '最新任务状态或证据完整性已变化，旧审阅缓存不能继续作为当前有效结论展示。' }}
      </span>
      <button type="button" class="retry-inline-btn" :disabled="reviewLoading" @click="retryReviewSync">
        {{ reviewLoading ? '重新加载中…' : '重试加载审阅' }}
      </button>
    </div>
    <div v-else-if="reviewLoading && !freshReview && activeTab !== 'config'" class="state-box">正在加载任务审阅时间线、候选与验收证据…</div>

    <section
      v-if="activeTab === 'timeline' && freshReview"
      id="review-panel-timeline"
      role="tabpanel"
      aria-labelledby="review-tab-timeline"
      class="tab-panel"
    >
      <TaskTimelineSection
        :review="freshReview"
        @inspect-evidence="inspectEvidence"
        @select-candidate="(cid) => selectCandidate(cid, true)"
      />
    </section>

    <section
      v-else-if="activeTab === 'diff' && freshReview"
      id="review-panel-diff"
      role="tabpanel"
      aria-labelledby="review-tab-diff"
      class="tab-panel"
    >
      <TaskCandidateDiffSection
        :candidates="freshReview.candidates"
        :selected-candidate-id="selectedCandidateId"
        :selected-file="selectedFile"
        :diff-loading="diffLoading"
        :diff-error="diffError"
        :diff-response="diffResponse"
        @select-candidate="(cid) => selectCandidate(cid, false)"
        @select-file="selectFile"
        @retry-diff="retryDiff"
        @inspect-evidence="inspectEvidence"
      />
    </section>

    <section
      v-else-if="activeTab === 'acceptance' && freshReview"
      id="review-panel-acceptance"
      role="tabpanel"
      aria-labelledby="review-tab-acceptance"
      class="tab-panel"
    >
      <TaskAcceptanceSection
        :review="freshReview"
        :selected-candidate-id="selectedCandidateId"
        @select-candidate="(cid) => selectCandidate(cid, false)"
        @inspect-evidence="inspectEvidence"
      />
    </section>

    <section
      v-else-if="activeTab === 'delivery'"
      id="review-panel-delivery"
      role="tabpanel"
      aria-labelledby="review-tab-delivery"
      class="tab-panel"
    >
      <TaskDeliverySummarySection v-if="freshReview" :summary="freshReview.deliverySummary" :record-corrupted="deliveryDamaged" :supervised="supervised" :completed="effectiveTask.status === 'completed'" />
      <TaskDeliveryPanel
        :task-id="effectiveTask.taskId"
        :profile-drill="effectiveTask.binding?.fixture.kind === 'project_profile_offline_drill'"
        :task-status="effectiveTask.status"
        :refresh-nonce="props.refreshNonce ?? 0"
        :state-version="effectiveTask.stateVersion"
        @record-integrity="onRecordIntegrity"
        @updated="onDeliveryUpdated"
      />
    </section>

    <section
      v-else-if="activeTab === 'config'"
      id="review-panel-config"
      role="tabpanel"
      aria-labelledby="review-tab-config"
      class="tab-panel config-panel"
    >
      <section v-if="effectiveTask.binding" class="detail-section first">
        <h3>冻结绑定与启动披露</h3>
        <div class="two-col">
          <dl class="facts">
            <dt>任务标题</dt><dd>{{ effectiveTask.binding.title }}</dd>
            <dt>登记项目</dt><dd>{{ effectiveTask.binding.project.name }} <code>{{ effectiveTask.binding.project.path }}</code></dd>
            <dt>项目版本</dt><dd>v{{ effectiveTask.binding.project.configVersion }}</dd>
            <dt>分支 / 基线</dt><dd><code>{{ effectiveTask.binding.project.branch ?? 'detached' }}</code> @ <code>{{ shortSha(effectiveTask.binding.project.headSha) }}</code></dd>
            <dt>登记工作区</dt><dd>{{ effectiveTask.binding.project.dirty ? `脏（${String(effectiveTask.binding.project.changedFileCount)} 项）` : '干净' }} · 不修改登记工作区</dd>
            <dt>允许修改范围</dt><dd><code>{{ effectiveTask.binding.project.allowedPaths.join(' · ') || '未设置' }}</code></dd>
            <dt>禁止路径</dt><dd><code>{{ effectiveTask.binding.project.forbiddenPaths.join(' · ') || '仅硬性保护范围' }}</code></dd>
            <dt>冻结权限</dt><dd>{{ effectiveTask.binding.project.hardLimits.allowOutboundRepoContent ? '允许向获准模型外发内容' : '禁止外发内容' }} · 禁止自动安装依赖 · {{ effectiveTask.binding.project.hardLimits.allowRepositoryScriptExecution ? '允许在隔离副本执行项目验证脚本' : '禁止执行仓库脚本' }}</dd>
          </dl>
          <dl class="facts">
            <dt>实际执行模式</dt><dd><strong>{{ effectiveTask.executionMode }}</strong> · {{ supervised ? executionLabel : effectiveTask.executionMode === 'isolated_project_practice' ? '隔离项目演练（受控临时副本 + 本地验证）' : effectiveTask.binding?.fixture.kind === 'project_profile_offline_drill' ? '项目档案离线演练' : '固定 deliveryFilter 样例' }}</dd>
            <dt>自然语言需求</dt><dd class="multiline">{{ effectiveTask.binding.requirement }}</dd>
            <dt>补充约束</dt><dd class="multiline">{{ effectiveTask.binding.constraints ?? '未填写' }}</dd>
            <dt>{{ effectiveTask.binding.fixture.kind !== 'fictional_delivery_records' ? '实际执行需求' : '固定样例需求' }}</dt><dd class="multiline">{{ effectiveTask.binding.fixture.rawRequirement }}</dd>
            <dt>配置快照</dt><dd><code>{{ effectiveTask.binding.configuration.snapshotId }}</code><br /><code>{{ effectiveTask.binding.configuration.snapshotHash }}</code></dd>
            <dt>预览摘要</dt><dd><code>{{ effectiveTask.binding.configuration.previewDigest }}</code></dd>
            <dt>独立性策略</dt><dd><code>{{ effectiveTask.binding.configuration.independencePolicy }}</code>（实际核验以执行记录为准）</dd>
            <dt>创建 / 更新</dt><dd>{{ dateText(effectiveTask.createdAt) }}<br />{{ dateText(effectiveTask.updatedAt) }}</dd>
          </dl>
        </div>
      </section>

      <section class="detail-section">
        <h3>生效四角色配置与冻结来源</h3>
        <div v-if="effectiveTask.configuration.resolution" class="role-detail-grid">
          <article v-for="role in ROLE_ORDER" :key="role" class="role-detail-card">
            <div class="role-detail-head">
              <strong>{{ ROLE_LABELS[role] }}</strong>
              <span class="status-chip" :class="effectiveTask.configuration.resolution.roles[role].validation.configurationValid ? 'ok' : 'bad'">{{ effectiveTask.configuration.resolution.roles[role].validation.configurationValid ? '配置合法' : '配置无效' }}</span>
            </div>
            <dl>
              <dt>工具</dt><dd>{{ TOOL_LABELS[effectiveTask.configuration.resolution.roles[role].display.executionTool] ?? effectiveTask.configuration.resolution.roles[role].display.executionTool }}</dd>
              <dt>连接</dt><dd>{{ effectiveTask.configuration.resolution.roles[role].display.connectionName ?? '缺失' }}</dd>
              <dt>请求模型</dt><dd><code>{{ effectiveTask.configuration.resolution.roles[role].display.requestedModel }}</code></dd>
              <dt>实际模型</dt><dd>{{ effectiveTask.configuration.resolution.roles[role].display.actualModel ?? '未核验' }}</dd>
              <dt>核验状态</dt><dd>{{ effectiveTask.configuration.resolution.roles[role].display.verificationStatus }}</dd>
              <dt>计费来源</dt><dd>{{ effectiveTask.configuration.resolution.roles[role].display.billingMode ?? 'unknown' }}</dd>
              <dt>权限</dt><dd><code>{{ effectiveTask.configuration.resolution.roles[role].config.permissionMode }}</code> · {{ effectiveTask.configuration.resolution.roles[role].config.allowedTools.join(', ') }}</dd>
              <dt>冻结来源</dt><dd class="source">{{ roleSource(role) }}</dd>
            </dl>
          </article>
        </div>
        <div v-else class="inline-banner error"><strong>无有效配置快照</strong><span>角色显示已阻断，不采信旧配置或运行器结果。</span></div>
      </section>

      <section class="detail-section" data-testid="usage-ledger-section">
        <h3>持久化额度与成本台账</h3>
        <dl class="facts usage-facts" data-testid="usage-task-summary">
          <dt>编排角色启动</dt><dd>{{ effectiveTask.usage?.roleStarts ?? 0 }} / {{ effectiveTask.usage?.limits.maxRoleStarts ?? effectiveTask.binding?.budgets.limits.maxRoleStarts ?? limits.maxRoleStarts }} 次（剩余 {{ effectiveTask.usage?.remaining.roleStarts ?? (effectiveTask.binding?.budgets.limits.maxRoleStarts ?? limits.maxRoleStarts) }} 次）</dd>
          <dt>角色级启动上限</dt><dd>Designer {{ effectiveTask.usage?.roleStartsByRole.designer ?? 0 }}/{{ effectiveTask.usage?.roleLaunchLimits.designer ?? effectiveTask.binding?.budgets.roleMaxLaunches.designer ?? '—' }} · Tester {{ effectiveTask.usage?.roleStartsByRole.tester ?? 0 }}/{{ effectiveTask.usage?.roleLaunchLimits.tester ?? effectiveTask.binding?.budgets.roleMaxLaunches.tester ?? '—' }} · Developer {{ effectiveTask.usage?.roleStartsByRole.developer ?? 0 }}/{{ effectiveTask.usage?.roleLaunchLimits.developer ?? effectiveTask.binding?.budgets.roleMaxLaunches.developer ?? '—' }} · Reviewer {{ effectiveTask.usage?.roleStartsByRole.reviewer ?? 0 }}/{{ effectiveTask.usage?.roleLaunchLimits.reviewer ?? effectiveTask.binding?.budgets.roleMaxLaunches.reviewer ?? '—' }}</dd>
          <dt>CLI 启动 / API 请求</dt><dd data-testid="usage-cli-api-summary">CLI 启动：{{ usageCliText(effectiveTask.usage) }} ｜ 模型 API 请求：{{ usageApiText(effectiveTask.usage) }}（两者分开记账，不混计）</dd>
          <dt>程序验证次数</dt><dd>{{ effectiveTask.usage?.programmaticVerifications ?? 0 }} 次（不计入角色启动或 API 请求）</dd>
          <dt>只读安全重试</dt><dd>{{ effectiveTask.usage?.safeRetryAttempts ?? 0 }} / {{ effectiveTask.usage?.limits.maxSafeRetries ?? effectiveTask.binding?.budgets.limits.maxSafeRetries ?? limits.maxSafeRetries }} 次（剩余 {{ effectiveTask.usage?.remaining.safeRetries ?? (effectiveTask.binding?.budgets.limits.maxSafeRetries ?? limits.maxSafeRetries) }} 次）</dd>
          <dt>开发返工轮次</dt><dd>{{ effectiveTask.usage?.developerReworkRounds ?? 0 }} / {{ effectiveTask.usage?.limits.maxReworkRounds ?? effectiveTask.binding?.budgets.limits.maxReworkRounds ?? limits.maxReworkRounds }} 轮（剩余 {{ effectiveTask.usage?.remaining.reworkRounds ?? (effectiveTask.binding?.budgets.limits.maxReworkRounds ?? limits.maxReworkRounds) }} 轮）</dd>
          <dt>累计执行时间</dt><dd>{{ durationText(effectiveTask.usage?.elapsedExecutionMs ?? 0) }} / {{ durationText(effectiveTask.usage?.limits.maxTaskMs ?? effectiveTask.binding?.budgets.limits.maxTaskMs ?? limits.maxTaskMs) }}（剩余 {{ durationText(effectiveTask.usage?.remaining.taskExecutionMs ?? (effectiveTask.binding?.budgets.limits.maxTaskMs ?? limits.maxTaskMs)) }}；单阶段上限 {{ durationText(effectiveTask.usage?.limits.maxStageMs ?? effectiveTask.binding?.budgets.limits.maxStageMs ?? limits.maxStageMs) }}；人工等待不计入）</dd>
          <dt>裁决等待有效期</dt><dd>{{ Math.round((effectiveTask.usage?.limits.decisionTtlMs ?? effectiveTask.binding?.budgets.limits.decisionTtlMs ?? limits.decisionTtlMs) / 3600000) }} 小时（等待期间不计执行耗时、不轮询模型，到期触发本地提示并使原审批失效）</dd>
          <dt>Token 用量</dt><dd data-testid="usage-tokens-summary">{{ usageTokensText(effectiveTask.usage) }}</dd>
          <dt>费用汇总与来源</dt>
          <dd data-testid="usage-cost-summary">
            <span>{{ usageCostSummaryText(effectiveTask.usage) }}</span>
            <span v-if="effectiveTask.usage?.costCompleteness === 'partial'" class="usage-chip warn" data-testid="usage-partial-subtotal-badge">仅部分已知小计 · 非完整总费用</span>
          </dd>
          <dt>预算护栏与预留</dt>
          <dd data-testid="usage-monetary-guardrail">
            {{ effectiveTask.usage?.monetary?.enforcementMode === 'strict_monetary' ? '严格金额预算' : '次数与时间限额' }} · 硬性金额上限{{ effectiveTask.usage?.monetary?.hardCapEnforced ? '已强制' : '未强制（禁止严格金额预算无人值守）' }}
            <template v-if="effectiveTask.usage?.monetary && effectiveTask.usage.monetary.maxBudgetUsd !== null">
              ｜ 上限 {{ usdText(effectiveTask.usage.monetary.maxBudgetUsd) }} · 已预留 {{ usdText(effectiveTask.usage.monetary.reservedCostUsd) }} · 已结算 {{ effectiveTask.usage.monetary.settledKnownCostUsd !== null ? usdText(effectiveTask.usage.monetary.settledKnownCostUsd) : '未知' }} · 剩余 {{ effectiveTask.usage.monetary.hasUnverifiedMonetarySpend || effectiveTask.usage.monetary.remainingBudgetUsd === null ? '未知（存在不可核验费用，禁止继续派发）' : usdText(effectiveTask.usage.monetary.remainingBudgetUsd) }}
            </template>
          </dd>
          <dt>额度依据</dt><dd>{{ effectiveTask.usage?.costNote ?? '任务尚未生成额度摘要。' }}</dd>
        </dl>

        <div v-if="effectiveTask.usage?.byRole && effectiveTask.usage.byRole.length > 0" class="usage-subblock" data-testid="usage-role-breakdown">
          <h4>按角色用量与剩余额度明细</h4>
          <div class="usage-role-grid">
            <article v-for="item in effectiveTask.usage.byRole" :key="item.role" class="usage-role-card" :data-testid="`usage-role-card-${item.role}`">
              <div class="usage-role-head">
                <strong>{{ usageRoleLabel(item.role) }}</strong>
                <span class="usage-chip">{{ item.role === 'verifier' ? `验证 ${effectiveTask.usage?.programmaticVerifications ?? 0} 次` : `启动 ${item.roleStarts}${item.launchLimit !== null ? `/${item.launchLimit}` : ''}` }}</span>
              </div>
              <dl>
                <dt v-if="item.role !== 'verifier'">剩余启动</dt><dd v-if="item.role !== 'verifier'">{{ item.remainingLaunches !== null ? `${item.remainingLaunches} 次` : '受任务总额度约束' }}</dd>
                <dt>CLI / API</dt><dd>{{ item.cliLaunches === null ? '未知' : `${item.cliLaunches} 次` }} / {{ item.modelApiRequests !== null ? `${item.modelApiRequests} 次` : (item.modelApiRequestsCompleteness === 'partial' && item.knownModelApiRequestsSubtotal !== null ? `小计 ${item.knownModelApiRequestsSubtotal} 次` : '未知') }}</dd>
                <dt>执行耗时</dt><dd>{{ durationText(item.elapsedExecutionMs) }}</dd>
                <dt>请求模型</dt><dd>{{ item.requestedModels.length > 0 ? item.requestedModels.join('、') : '不适用 / 未知' }}</dd>
                <dt>核验状态</dt><dd>{{ item.modelVerificationStatuses.length > 0 ? item.modelVerificationStatuses.map(verificationStatusText).join('、') : '未知' }}</dd>
                <dt>Token</dt><dd>{{ roleTokensText(item) }}</dd>
                <dt>费用</dt><dd>{{ roleCostText(item) }}</dd>
              </dl>
            </article>
          </div>
        </div>

        <div v-if="effectiveTask.usage?.entries && effectiveTask.usage.entries.length > 0" class="usage-subblock" data-testid="usage-attempt-ledger">
          <h4>按尝试持久化台账记录（{{ effectiveTask.usage.entries.length }} 条）</h4>
          <div class="usage-attempt-list">
            <article v-for="entry in effectiveTask.usage.entries" :key="entry.quotaKey" class="usage-attempt-card" :data-testid="`usage-attempt-${entry.attemptId ?? entry.quotaKey}`">
              <div class="usage-attempt-head">
                <strong>{{ usageRoleLabel(entry.role) }} · {{ entry.category === 'programmatic_verify' ? '程序验证' : '角色派发' }}<span v-if="entry.logicalRound !== null"> · 第 {{ entry.logicalRound }} 轮</span></strong>
                <span class="usage-chip" :class="entry.settlementStatus">{{ settlementStatusText(entry.settlementStatus) }}</span>
              </div>
              <div class="usage-attempt-meta">
                <span>耗时：{{ durationText(entry.elapsedMs) }}</span>
                <span>CLI：{{ entry.cliLaunches === null ? '未知' : entry.cliLaunches }} · API：{{ entry.modelApiRequests === null ? '未知' : entry.modelApiRequests }}</span>
                <span>模型：<code>{{ entry.requestedModel ?? '—' }}</code>（{{ verificationStatusText(entry.modelVerificationStatus) }}）</span>
                <span>Token：{{ entry.totalTokens === null ? '未知' : `${entry.totalTokens}` }}</span>
                <span>费用：{{ entry.settledCostUsd !== null ? usdText(entry.settledCostUsd) : '未知' }}（来源：{{ entry.costSource ?? entry.usageSource ?? '未知' }}{{ entry.reservedCostUsd !== null ? ` · 预留上限 ${usdText(entry.reservedCostUsd)}` : '' }}）</span>
              </div>
            </article>
          </div>
        </div>
      </section>

      <section class="detail-section">
        <h3>证据完整性诊断</h3>
        <div class="evidence-line">
          <strong>登记证据核验</strong>
          <span>总计 {{ freshReview?.evidenceIntegrity.total ?? effectiveTask.evidence.total }} · 有效 {{ freshReview?.evidenceIntegrity.valid ?? effectiveTask.evidence.valid }} · 异常 {{ freshReview?.evidenceIntegrity.invalid ?? effectiveTask.evidence.invalid }}</span>
        </div>
        <p v-if="freshReview" class="diag-summary">{{ freshReview.evidenceIntegrity.summary }}</p>
        <ul v-if="freshReview && freshReview.evidenceIntegrity.diagnostics.length > 0" class="diagnostics">
          <li v-for="item in freshReview.evidenceIntegrity.diagnostics" :key="item.evidenceId" :class="item.scope">
            <strong>[{{ item.issueKind === 'missing' ? '必要证据缺失' : item.issueKind === 'corrupted' ? '必要证据损坏/异常' : '历史非必要证据' }}]</strong>
            {{ item.affectedScopeLabel }} · <code>{{ item.filePath }}</code>：{{ item.reason }}
          </li>
        </ul>
        <ul v-else-if="effectiveTask.evidence.diagnostics.length > 0" class="diagnostics">
          <li v-for="item in effectiveTask.evidence.diagnostics" :key="item.evidenceId">
            <code>{{ item.evidenceType }}</code> <code>{{ item.filePath }}</code>：{{ item.reason }}
          </li>
        </ul>
      </section>
    </section>
  </section>
</template>

<style scoped>
.task-detail{display:grid;gap:13px;min-width:0}
.detail-head{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin:0;flex-wrap:wrap}
.detail-head h2{margin:0 0 4px;font-size:20px;overflow-wrap:anywhere}
.head-badges{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.task-id{color:var(--muted);overflow-wrap:anywhere}
.status-chip{font-size:11px;padding:3px 8px;border-radius:999px;font-weight:650;white-space:nowrap;flex:none}
.status-chip.ok{background:#e8f6ee;color:#16794f}
.status-chip.bad{background:#fff0ef;color:#b42318}
.status-chip.pending{background:#fff1d8;color:#7c4d0d}
.status-chip.locked{background:#edf1f7;color:#42526b}
.offline-banner{display:grid;gap:3px;padding:11px 12px;border:1px solid #b9c8df;background:#f3f7fc;border-radius:8px;font-size:12px;overflow-wrap:anywhere}
.offline-banner span{color:#4e607a}
.inline-banner{padding:10px 12px;border-radius:7px;font-size:12px;display:flex;gap:8px;align-items:center;flex-wrap:wrap;overflow-wrap:anywhere}
.inline-banner.error{background:#fff0ef;color:#8e1c14;border:1px solid #efc0ba}
.inline-banner.warn{background:#fff8e8;color:#6d5017;border:1px solid #edcf91}
.retry-inline-btn{margin-left:auto;padding:4px 10px;font-size:11px;border-radius:6px;border:1px solid #d98c84;background:#fff;color:#8e1c14;font-weight:650}
.summary-strip{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px}
.summary-strip>div{border:1px solid var(--border);border-radius:8px;padding:10px 11px;display:grid;gap:5px;min-width:0}
.summary-strip span{font-size:11px;color:var(--muted);font-weight:650}
.summary-strip strong{font-size:13px;overflow-wrap:anywhere}
.summary-strip small{font-size:11px;color:var(--muted);overflow-wrap:anywhere}
.progress-track{height:5px;border-radius:999px;background:#e6ebf2;overflow:hidden}
.progress-track span{display:block;height:100%;background:#3e73c9;border-radius:inherit}
.result-box{border:1px solid var(--border);border-radius:8px;padding:12px;display:grid;gap:6px;min-width:0}
.result-box.ok{border-color:#abdcbe;background:#f0faf4}
.result-box.bad{border-color:#efc0ba;background:#fff5f4}
.result-box.pending{border-color:#ead29b;background:#fffaf0}
.result-box>div{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.result-box>div span{font-size:11px;color:var(--muted);font-weight:650}
.result-box strong{font-size:14px}
.result-box p{margin:0;font-size:12px;color:#405069;white-space:pre-wrap;overflow-wrap:anywhere}
.top-blockers{margin:0;padding-left:18px;font-size:12px;color:#8e1c14;display:grid;gap:3px}
.top-blockers li{overflow-wrap:anywhere}
.result-box dl,.usage-facts{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:5px 12px;margin:2px 0 0;font-size:12px}
.result-box dt,.usage-facts dt{color:var(--muted)}
.result-box dd,.usage-facts dd{margin:0;min-width:0;overflow-wrap:anywhere}
.role-inline-list{display:flex;gap:5px;flex-wrap:wrap}
.role-mini-chip{font-size:11px;padding:2px 6px;border-radius:5px;background:#fff;border:1px solid #d5dce7;color:#26344a;overflow-wrap:anywhere}
.review-tabs{display:flex;gap:6px;flex-wrap:wrap;border-bottom:1px solid var(--border);padding-bottom:8px}
.tab-btn{padding:6px 11px;font-size:12px;border:1px solid var(--border);border-radius:7px;background:#f7f9fc;color:#34455d;display:inline-flex;align-items:center;gap:6px}
.tab-btn.active{background:var(--accent);border-color:var(--accent);color:#fff}
.tab-count{font-size:10px;padding:1px 6px;border-radius:999px;background:rgba(0,0,0,.09);color:inherit}
.tab-panel{min-width:0}
.state-box{padding:18px;text-align:center;color:var(--muted);font-size:12px;border:1px dashed var(--border);border-radius:8px}
.detail-section{border-top:1px solid var(--border);padding-top:13px;display:grid;gap:10px;min-width:0}
.detail-section.first{border-top:0;padding-top:0}
.detail-section h3{margin:0}
.two-col{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}
.facts{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:7px 11px;margin:0;font-size:12px}
.facts dt{color:var(--muted)}
.facts dd{margin:0;min-width:0;overflow-wrap:anywhere}
.multiline{white-space:pre-wrap}
.role-detail-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:9px}
.role-detail-card{border:1px solid var(--border);border-radius:8px;padding:10px;min-width:0}
.role-detail-head{display:flex;justify-content:space-between;align-items:center;gap:6px;margin-bottom:7px;font-size:12px}
.role-detail-card dl{display:grid;grid-template-columns:minmax(70px,auto) minmax(0,1fr);gap:5px 8px;margin:0;font-size:11px}
.role-detail-card dt{color:var(--muted)}
.role-detail-card dd{margin:0;min-width:0;overflow-wrap:anywhere}
.role-detail-card .source{color:#485a74}
.evidence-line{display:flex;justify-content:space-between;gap:10px;font-size:12px;flex-wrap:wrap}
.evidence-line strong{color:#3d4c63}
.diag-summary{margin:0;font-size:12px;color:#405069;overflow-wrap:anywhere}
.diagnostics{margin:0;padding-left:18px;color:#8e1c14;font-size:12px;display:grid;gap:4px}
.diagnostics li{overflow-wrap:anywhere}
.diagnostics li.historical_non_critical{color:#6d5017}
.usage-subblock{display:grid;gap:8px;min-width:0;margin-top:4px}
.usage-subblock h4{margin:0;font-size:12px;color:#3d4c63}
.usage-role-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:9px;min-width:0}
.usage-role-card{border:1px solid var(--border);border-radius:8px;padding:10px;min-width:0;background:#fbfcfe}
.usage-role-head{display:flex;justify-content:space-between;align-items:center;gap:6px;margin-bottom:7px;font-size:12px;flex-wrap:wrap}
.usage-role-card dl{display:grid;grid-template-columns:minmax(58px,auto) minmax(0,1fr);gap:4px 8px;margin:0;font-size:11px}
.usage-role-card dt{color:var(--muted)}
.usage-role-card dd{margin:0;min-width:0;overflow-wrap:anywhere}
.usage-attempt-list{display:grid;gap:7px;min-width:0}
.usage-attempt-card{border:1px solid var(--border);border-radius:7px;padding:9px 10px;display:grid;gap:5px;min-width:0;background:#fff}
.usage-attempt-head{display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:12px;flex-wrap:wrap}
.usage-attempt-meta{display:flex;flex-wrap:wrap;gap:6px 12px;font-size:11px;color:#405069;overflow-wrap:anywhere}
.usage-attempt-meta span{min-width:0;overflow-wrap:anywhere}
.usage-chip{font-size:10px;padding:2px 7px;border-radius:999px;background:#edf1f7;color:#42526b;font-weight:650;white-space:nowrap;display:inline-flex;align-items:center}
.usage-chip.warn{background:#fff1d8;color:#7c4d0d;margin-left:6px;white-space:normal}
.usage-chip.settled{background:#e8f6ee;color:#16794f}
.usage-chip.reserved{background:#fff1d8;color:#7c4d0d}
.usage-chip.released{background:#edf1f7;color:#42526b}
@media(max-width:980px){.summary-strip,.role-detail-grid,.usage-role-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(max-width:700px){.summary-strip,.role-detail-grid,.usage-role-grid,.two-col{grid-template-columns:minmax(0,1fr)}.detail-head{flex-direction:column}.result-box dl,.usage-facts,.facts{grid-template-columns:minmax(90px,auto) minmax(0,1fr)}}
</style>
