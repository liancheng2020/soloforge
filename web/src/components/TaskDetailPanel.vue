<script setup lang="ts">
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
import EvidenceInspectorDrawer from "./EvidenceInspectorDrawer.vue";

const props = defineProps<{ task: TaskView }>();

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
let pendingUrlCandidate: string | null = null;
let pendingUrlFile: string | null = null;

const effectiveTask = computed<TaskView>(() => {
  if (review.value !== null && review.value.task.taskId === props.task.taskId) {
    return review.value.task;
  }
  return props.task;
});

const historicalSuccess = computed(() => effectiveTask.value.status === "ready_for_delivery" || effectiveTask.value.status === "completed");
const historicalConclusionInvalid = computed(
  () => historicalSuccess.value && !effectiveTask.value.result.fixtureDeliveryEligible && effectiveTask.value.result.diagnostic !== null,
);
const statusMessage = computed(() => {
  if (effectiveTask.value.result.fixtureStatus === "passed" && effectiveTask.value.result.fixtureDeliveryEligible) {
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
  if (effectiveTask.value.result.fixtureDeliveryEligible) return "ok";
  if (historicalConclusionInvalid.value) return "bad";
  if (effectiveTask.value.status === "failed" || effectiveTask.value.status === "blocked" || effectiveTask.value.status === "needs_inspection") return "bad";
  if (effectiveTask.value.status === "ready_for_delivery" || effectiveTask.value.status === "completed") return "ok";
  return "pending";
});
const statusTitle = computed(() => historicalConclusionInvalid.value ? `历史状态 · ${statusLabel(effectiveTask.value.status)} · 当前结论无效` : statusLabel(effectiveTask.value.status));
const progressPercent = computed(() => {
  const total = effectiveTask.value.progress.totalNodes;
  return total === 0 ? 0 : Math.min(100, Math.round((effectiveTask.value.progress.completedNodes / total) * 100));
});

const activeCandidate = computed(() => {
  const bundle = review.value;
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
    if (req.candidateId) qs.set("candidateId", req.candidateId);
    if (req.requirementVersion !== undefined && req.requirementVersion !== null) qs.set("requirementVersion", String(req.requirementVersion));
    if (req.verificationPlanVersion) qs.set("verificationPlanVersion", req.verificationPlanVersion);
    const suffix = qs.toString().length > 0 ? `?${qs.toString()}` : "";
    const data = await apiRequest<{ evidence: ControlledEvidenceResponse }>(
      `/api/tasks/${encodeURIComponent(taskId)}/evidences/${encodeURIComponent(req.evidenceId)}${suffix}`,
      { signal: controller.signal },
    );
    if (disposed || seq !== evidenceSeq || props.task.taskId !== taskId) return;
    inspectorEvidence.value = data.evidence;
  } catch (err) {
    if (disposed || seq !== evidenceSeq || isAbortError(err)) return;
    inspectorError.value = err instanceof Error && err.message.length > 0 ? err.message : "无法读取该登记证据。";
  } finally {
    if (!disposed && seq === evidenceSeq) {
      inspectorLoading.value = false;
    }
  }
}

function closeInspector(): void {
  if (evidenceAbort !== null) evidenceAbort.abort();
  inspectorOpen.value = false;
  inspectorLoading.value = false;
  inspectorError.value = null;
  inspectorEvidence.value = null;
}

function selectTab(tab: ReviewTabKey): void {
  activeTab.value = tab;
  syncUrlReviewParams();
  if (tab === "diff" && selectedCandidateId.value !== null) {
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
    selectedCandidateId.value = candidateId;
    selectedFile.value = null;
    diffResponse.value = null;
    diffError.value = null;
  }
  if (jumpToDiff) activeTab.value = "diff";
  syncUrlReviewParams();
  if (activeTab.value === "diff") {
    void fetchCandidateDiff(props.task.taskId, candidateId, selectedFile.value);
  }
}

function selectFile(file: string | null): void {
  selectedFile.value = file;
  syncUrlReviewParams();
  if (selectedCandidateId.value !== null) {
    void fetchCandidateDiff(props.task.taskId, selectedCandidateId.value, file);
  }
}

function retryDiff(): void {
  if (selectedCandidateId.value !== null) {
    void fetchCandidateDiff(props.task.taskId, selectedCandidateId.value, selectedFile.value);
  }
}

watch(
  () => [props.task.taskId, props.task.stateVersion, props.task.updatedAt] as const,
  ([taskId]) => {
    const switchedTask = lastLoadedTaskId !== taskId;
    if (switchedTask) {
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
    } else {
      void fetchReview(taskId, true);
    }
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  disposed = true;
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
        <span class="status-chip" :class="effectiveTask.result.fixtureDeliveryEligible ? 'ok' : 'bad'">
          {{ effectiveTask.result.fixtureDeliveryEligible ? '✓ 离线可交付' : '✕ 离线不可交付' }}
        </span>
        <span class="status-chip locked">⊘ 真实交付: false</span>
      </div>
    </div>

    <div class="offline-banner">
      <strong>离线 Mock 固定样例 · fictional_delivery_records</strong>
      <span>登记项目只用于档案与基线绑定；执行使用临时虚构副本，不修改真实仓库，不启动真实 CLI，不调用模型，不产生正式交付授权。</span>
    </div>
    <div v-if="effectiveTask.recovery.notice" class="inline-banner warn" role="status"><strong>重启恢复提示</strong><span>{{ effectiveTask.recovery.notice }}</span></div>
    <div v-if="effectiveTask.bindingIntegrity !== 'valid'" class="inline-banner error" role="alert"><strong>任务绑定异常</strong><span>配置快照、项目绑定或幂等记录缺失/损坏；详情只保留持久化诊断，不能采信为有效授权。</span></div>
    <div v-if="!effectiveTask.configuration.valid" class="inline-banner error" role="alert"><strong>快照完整性阻断</strong><span>{{ String(effectiveTask.configuration.diagnostic?.message ?? '配置快照不可用。') }}</span></div>
    <div v-if="effectiveTask.result.diagnostic && (historicalConclusionInvalid || effectiveTask.result.diagnostic.code === 'task_status_not_eligible' || effectiveTask.result.diagnostic.code === 'critical_evidence_integrity_failed' || effectiveTask.result.diagnostic.code === 'candidate_authorization_revoked')" class="inline-banner error" role="alert">
      <strong>当前结论不可采信</strong>
      <span><code>{{ effectiveTask.result.diagnostic.code }}</code> {{ effectiveTask.result.diagnostic.message }}</span>
    </div>
    <div v-if="review && review.evidenceIntegrity.criticalInvalidCount > 0" class="inline-banner error" role="alert" data-testid="critical-evidence-banner">
      <strong>最终候选必要证据损坏（已撤销有效授权）</strong>
      <span>{{ review.evidenceIntegrity.summary }}</span>
    </div>
    <div v-else-if="review && review.evidenceIntegrity.historicalInvalidCount > 0" class="inline-banner warn" role="status" data-testid="historical-evidence-banner">
      <strong>历史非必要证据异常（未误伤最终候选）</strong>
      <span>{{ review.evidenceIntegrity.summary }}</span>
    </div>

    <div class="summary-strip">
      <div>
        <span>当前节点 / 需求版本</span>
        <strong>{{ effectiveTask.progress.currentNode ? nodeLabel(effectiveTask.progress.currentNode.nodeType) : '尚未派发' }}</strong>
        <small>R{{ effectiveTask.currentRequirementVersion }}<span v-if="effectiveTask.progress.currentNode"> · 第 {{ effectiveTask.progress.currentNode.round }} 轮 · {{ statusLabel(effectiveTask.progress.currentNode.status) }}</span></small>
      </div>
      <div>
        <span>当前最终候选</span>
        <strong>{{ review?.header.finalCandidateId ?? '尚未生成' }}</strong>
        <small v-if="review">共 {{ review.candidates.length }} 个候选 · 节点 {{ effectiveTask.progress.completedNodes }}/{{ effectiveTask.progress.totalNodes }}</small>
        <div class="progress-track" aria-label="节点完成进度"><span :style="{ width: `${progressPercent}%` }"></span></div>
      </div>
      <div>
        <span>开发返工</span>
        <strong>{{ effectiveTask.usage?.developerReworkRounds ?? 0 }} / {{ effectiveTask.binding?.budgets.limits.maxReworkRounds ?? effectiveTask.usage?.limits.maxReworkRounds ?? 2 }} 轮</strong>
        <small>不含首次开发</small>
      </div>
      <div>
        <span>模型 API / 费用</span>
        <strong>{{ effectiveTask.usage?.modelApiRequests ?? 0 }} 次 · unknown</strong>
        <small>离线 Mock 不产生真实模型费用</small>
      </div>
    </div>

    <div class="result-box" :class="statusClass">
      <div>
        <span>当前结论与阻塞概览</span>
        <strong>{{ effectiveTask.result.fixtureStatus === 'passed' && effectiveTask.result.fixtureDeliveryEligible ? '离线 Mock 演练通过' : historicalConclusionInvalid ? '当前结论无效' : statusLabel(effectiveTask.status) }}</strong>
      </div>
      <p>{{ statusMessage }}</p>
      <ul v-if="review && review.header.activeBlockers.length > 0 && !effectiveTask.result.fixtureDeliveryEligible" class="top-blockers">
        <li v-for="(blocker, idx) in review.header.activeBlockers.slice(0, 3)" :key="idx">[阻塞] {{ blocker }}</li>
      </ul>
      <dl v-if="effectiveTask.bindingIntegrity === 'valid'">
        <dt>真实交付授权</dt><dd>否（离线模式固定为 false）</dd>
        <dt>离线演练资格</dt><dd>{{ effectiveTask.result.fixtureDeliveryEligible ? '✓ 满足（fixtureDeliveryEligible = true）' : '✕ 不满足（fixtureDeliveryEligible = false）' }}</dd>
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
        <span v-if="tab.key === 'diff' && review" class="tab-count">{{ review.candidates.length }}</span>
        <span v-else-if="tab.key === 'acceptance' && review" class="tab-count">{{ (activeCandidate?.criteriaEvidence ?? review.fallbackCriteriaEvidence).length }}</span>
      </button>
    </div>

    <div v-if="reviewLoading && !review && activeTab !== 'config'" class="state-box">正在加载任务审阅时间线、候选与验收证据…</div>
    <div v-else-if="reviewError && !review && activeTab !== 'config'" class="inline-banner error" role="alert">
      <strong>审阅数据加载失败</strong>
      <span>{{ reviewError }}</span>
      <button type="button" @click="fetchReview(props.task.taskId, false)">重试</button>
    </div>

    <section
      v-if="activeTab === 'timeline' && review"
      id="review-panel-timeline"
      role="tabpanel"
      aria-labelledby="review-tab-timeline"
      class="tab-panel"
    >
      <TaskTimelineSection
        :review="review"
        @inspect-evidence="inspectEvidence"
        @select-candidate="(cid) => selectCandidate(cid, true)"
      />
    </section>

    <section
      v-else-if="activeTab === 'diff' && review"
      id="review-panel-diff"
      role="tabpanel"
      aria-labelledby="review-tab-diff"
      class="tab-panel"
    >
      <TaskCandidateDiffSection
        :candidates="review.candidates"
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
      v-else-if="activeTab === 'acceptance' && review"
      id="review-panel-acceptance"
      role="tabpanel"
      aria-labelledby="review-tab-acceptance"
      class="tab-panel"
    >
      <TaskAcceptanceSection
        :review="review"
        :selected-candidate-id="selectedCandidateId"
        @select-candidate="(cid) => selectCandidate(cid, false)"
        @inspect-evidence="inspectEvidence"
      />
    </section>

    <section
      v-else-if="activeTab === 'delivery' && review"
      id="review-panel-delivery"
      role="tabpanel"
      aria-labelledby="review-tab-delivery"
      class="tab-panel"
    >
      <TaskDeliverySummarySection :summary="review.deliverySummary" />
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
            <dt>登记工作区</dt><dd>{{ effectiveTask.binding.project.dirty ? `脏（${String(effectiveTask.binding.project.changedFileCount)} 项）` : '干净' }} · 离线演练不会修改</dd>
            <dt>允许修改范围</dt><dd><code>{{ effectiveTask.binding.project.allowedPaths.join(' · ') || '未设置' }}</code></dd>
            <dt>禁止路径</dt><dd><code>{{ effectiveTask.binding.project.forbiddenPaths.join(' · ') || '仅硬性保护范围' }}</code></dd>
            <dt>硬性禁止</dt><dd>外发内容 · 自动安装依赖 · 执行仓库脚本</dd>
          </dl>
          <dl class="facts">
            <dt>实际执行模式</dt><dd><strong>offline_mock_fixture</strong> · 固定 deliveryFilter 样例</dd>
            <dt>自然语言需求</dt><dd class="multiline">{{ effectiveTask.binding.requirement }}</dd>
            <dt>补充约束</dt><dd class="multiline">{{ effectiveTask.binding.constraints ?? '未填写' }}</dd>
            <dt>固定样例需求</dt><dd class="multiline">{{ effectiveTask.binding.fixture.rawRequirement }}</dd>
            <dt>配置快照</dt><dd><code>{{ effectiveTask.binding.configuration.snapshotId }}</code><br /><code>{{ effectiveTask.binding.configuration.snapshotHash }}</code></dd>
            <dt>预览摘要</dt><dd><code>{{ effectiveTask.binding.configuration.previewDigest }}</code></dd>
            <dt>独立性策略</dt><dd><code>{{ effectiveTask.binding.configuration.independencePolicy }}</code>（离线 Mock 不构成真实会话证据）</dd>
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

      <section class="detail-section">
        <h3>持久化额度账本</h3>
        <dl class="facts usage-facts">
          <dt>编排角色启动</dt><dd>{{ effectiveTask.usage?.roleStarts ?? 0 }} / {{ effectiveTask.usage?.limits.maxRoleStarts ?? effectiveTask.binding?.budgets.limits.maxRoleStarts ?? 12 }} 次（离线 Mock 角色）</dd>
          <dt>角色级启动上限</dt><dd>Designer {{ effectiveTask.usage?.roleStartsByRole.designer ?? 0 }}/{{ effectiveTask.usage?.roleLaunchLimits.designer ?? effectiveTask.binding?.budgets.roleMaxLaunches.designer ?? '—' }} · Tester {{ effectiveTask.usage?.roleStartsByRole.tester ?? 0 }}/{{ effectiveTask.usage?.roleLaunchLimits.tester ?? effectiveTask.binding?.budgets.roleMaxLaunches.tester ?? '—' }} · Developer {{ effectiveTask.usage?.roleStartsByRole.developer ?? 0 }}/{{ effectiveTask.usage?.roleLaunchLimits.developer ?? effectiveTask.binding?.budgets.roleMaxLaunches.developer ?? '—' }} · Reviewer {{ effectiveTask.usage?.roleStartsByRole.reviewer ?? 0 }}/{{ effectiveTask.usage?.roleLaunchLimits.reviewer ?? effectiveTask.binding?.budgets.roleMaxLaunches.reviewer ?? '—' }}</dd>
          <dt>程序验证次数</dt><dd>{{ effectiveTask.usage?.programmaticVerifications ?? 0 }} 次（不计入角色启动）</dd>
          <dt>只读安全重试</dt><dd>{{ effectiveTask.usage?.safeRetryAttempts ?? 0 }} / {{ effectiveTask.usage?.limits.maxSafeRetries ?? effectiveTask.binding?.budgets.limits.maxSafeRetries ?? 2 }} 次</dd>
          <dt>开发返工轮次</dt><dd>{{ effectiveTask.usage?.developerReworkRounds ?? 0 }} / {{ effectiveTask.usage?.limits.maxReworkRounds ?? effectiveTask.binding?.budgets.limits.maxReworkRounds ?? 2 }} 轮</dd>
          <dt>累计执行时间</dt><dd>{{ durationText(effectiveTask.usage?.elapsedExecutionMs ?? 0) }} / {{ durationText(effectiveTask.usage?.limits.maxTaskMs ?? effectiveTask.binding?.budgets.limits.maxTaskMs ?? 2_700_000) }}；人工等待不计入</dd>
          <dt>真实 CLI / API</dt><dd>0 / 0（本任务为离线 Mock，未启动真实 CLI、未调用模型 API）</dd>
          <dt>Token / 费用</dt><dd>unknown / unknown（不虚构用量、不将未知费用记为零）</dd>
          <dt>额度依据</dt><dd>{{ effectiveTask.usage?.costNote ?? '任务尚未生成额度摘要。' }}</dd>
        </dl>
      </section>

      <section class="detail-section">
        <h3>证据完整性诊断</h3>
        <div class="evidence-line">
          <strong>登记证据核验</strong>
          <span>总计 {{ review?.evidenceIntegrity.total ?? effectiveTask.evidence.total }} · 有效 {{ review?.evidenceIntegrity.valid ?? effectiveTask.evidence.valid }} · 异常 {{ review?.evidenceIntegrity.invalid ?? effectiveTask.evidence.invalid }}</span>
        </div>
        <p v-if="review" class="diag-summary">{{ review.evidenceIntegrity.summary }}</p>
        <ul v-if="review && review.evidenceIntegrity.diagnostics.length > 0" class="diagnostics">
          <li v-for="item in review.evidenceIntegrity.diagnostics" :key="item.evidenceId" :class="item.scope">
            <strong>[{{ item.scope === 'final_candidate_critical' ? '必要证据异常' : '历史非必要证据' }}]</strong>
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
@media(max-width:980px){.summary-strip,.role-detail-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(max-width:700px){.summary-strip,.role-detail-grid,.two-col{grid-template-columns:minmax(0,1fr)}.detail-head{flex-direction:column}.result-box dl,.usage-facts,.facts{grid-template-columns:minmax(90px,auto) minmax(0,1fr)}}
</style>
