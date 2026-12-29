<script setup lang="ts">
import { V02C_LIMIT_DEFAULTS as limits } from "../../../shared/contracts/budget";
import { computed, nextTick, onMounted, reactive, ref, watch } from "vue";
import { ApiRequestError, apiRequest } from "../workbenchApi";
import {
  ROLE_LABELS,
  ROLE_ORDER,
  TOOL_LABELS,
  type AgentRole,
  type ConfigurationBundle,
  type RoleConfig,
  type RoleConfigPatch,
  type RoleResolution,
} from "../configurationTypes";
import type { TaskExecutionMode, TaskOverrideDraft, TaskPreview, TaskView, WorkbenchCapabilitiesView } from "../taskTypes";
import {
  loadPendingSubmissions,
  removePendingSubmission,
  savePendingSubmission,
  taskIntentFingerprint,
  type PendingTaskIntent,
  type PendingTaskSubmission,
} from "../taskSubmissions";
import { normalizeTaskOptionalText, normalizeTaskRequiredText } from "../../../shared/taskIntent";
import RoleOverrideFields from "./RoleOverrideFields.vue";

const props = defineProps<{
  projects: { id: string; name: string }[];
  initialProjectId: string | null;
  bundle: ConfigurationBundle;
  capabilities?: WorkbenchCapabilitiesView | null;
}>();
const emit = defineEmits<{
  created: [task: TaskView];
  cancel: [];
}>();

const selectedProjectId = ref(
  props.initialProjectId !== null && props.projects.some((project) => project.id === props.initialProjectId)
    ? props.initialProjectId
    : (props.projects[0]?.id ?? ""),
);
const form = reactive({
  title: "",
  requirement: "",
  constraints: "",
  executionMode: "offline_mock_fixture" as TaskExecutionMode,
});
const budgetMax = {
  stageSeconds: limits.maxStageMs / 1000,
  taskSeconds: limits.maxTaskMs / 1000,
  reworkRounds: limits.maxReworkRounds,
  roleStarts: limits.maxRoleStarts,
  safeRetries: limits.maxSafeRetries,
};
const budgetForm = reactive<Record<keyof typeof budgetMax, number>>({ ...budgetMax });
const budgetEnforcementMode = ref<"count_and_time" | "strict_monetary">("count_and_time");
const acceptCountAndTimeLimits = ref(false);
const singleOverrides = reactive<TaskOverrideDraft>({});
const selectedOverrideRole = ref<AgentRole | "">("");
const preview = ref<TaskPreview | null>(null);
const checking = ref(false);
const submitting = ref(false);
const confirmed = ref(false);
const error = ref<string | null>(null);
const staleNotice = ref<string | null>(null);
const recoveredNotice = ref<string | null>(null);
const pendingNotice = ref<string | null>(null);
let requestSequence = 0;

const projectBinding = computed(() => props.bundle.projectBindings.find((item) => item.projectId === selectedProjectId.value) ?? null);
const template = computed(() => {
  const binding = projectBinding.value;
  return binding === null ? null : props.bundle.templates.find((item) => item.id === binding.templateId) ?? null;
});
const selectedOverrideRoleValue = computed(() => selectedOverrideRole.value === "" ? null : selectedOverrideRole.value);
const selectedOverrideBase = computed<RoleConfig | null>(() => {
  const role = selectedOverrideRoleValue.value;
  const currentTemplate = template.value;
  if (role === null || currentTemplate === null) return null;
  return { ...currentTemplate.roles[role], ...(projectBinding.value?.roleOverrides[role] ?? {}) };
});
const selectedOverridePolicy = computed(() => {
  const role = selectedOverrideRoleValue.value;
  return role === null ? null : props.bundle.rolePolicies.find((item) => item.role === role) ?? null;
});
const activeOverrideRoles = computed(() => ROLE_ORDER.filter((role) => {
  const value = singleOverrides[role];
  return value !== undefined && Object.keys(value).length > 0;
}));

function clearOverrideDraft(): void {
  for (const role of ROLE_ORDER) delete singleOverrides[role];
}
function invalidatePreview(): void {
  requestSequence += 1;
  checking.value = false;
  preview.value = null;
  confirmed.value = false;
  staleNotice.value = null;
  recoveredNotice.value = null;
}

watch(selectedProjectId, () => {
  clearOverrideDraft();
  selectedOverrideRole.value = "";
  error.value = null;
  invalidatePreview();
});
watch(() => props.projects.map((project) => project.id).join("|"), () => {
  if (!props.projects.some((project) => project.id === selectedProjectId.value)) {
    selectedProjectId.value = props.projects[0]?.id ?? "";
  }
});
watch([() => form.title, () => form.requirement, () => form.constraints, () => form.executionMode], invalidatePreview);
watch([() => budgetForm.stageSeconds, () => budgetForm.taskSeconds, () => budgetForm.reworkRounds, () => budgetForm.roleStarts, () => budgetForm.safeRetries, budgetEnforcementMode, acceptCountAndTimeLimits], invalidatePreview);
watch(singleOverrides, invalidatePreview, { deep: true });

function overrideChanged(role: AgentRole, value: RoleConfigPatch): void {
  if (Object.keys(value).length === 0) delete singleOverrides[role];
  else singleOverrides[role] = value;
}
function clearCurrentOverride(): void {
  const role = selectedOverrideRoleValue.value;
  if (role === null) return;
  delete singleOverrides[role];
}
function removeOverride(role: AgentRole): void {
  delete singleOverrides[role];
}
function clearAllOverrides(): void {
  if (activeOverrideRoles.value.length === 0) return;
  clearOverrideDraft();
  selectedOverrideRole.value = "";
}
function overrideSummary(patch: RoleConfigPatch): string {
  const parts: string[] = [];
  if (patch.toolKind !== undefined) parts.push(`工具=${patch.toolKind}`);
  if (patch.connectionId !== undefined) parts.push(`连接=${props.bundle.connections.find((item) => item.id === patch.connectionId)?.name ?? patch.connectionId}`);
  if (patch.requestedModel !== undefined) parts.push(`模型=${patch.requestedModel}`);
  if (patch.expectedModelFamily !== undefined) parts.push(`家族=${patch.expectedModelFamily ?? "未设置"}`);
  if (patch.strictModelVerification !== undefined) parts.push(`严格核验=${patch.strictModelVerification ? "是" : "否"}`);
  if (patch.timeoutMs !== undefined) parts.push(`超时=${String(patch.timeoutMs)}ms`);
  if (patch.maxLaunches !== undefined) parts.push(`启动上限=${String(patch.maxLaunches)}`);
  if (patch.permissionMode !== undefined) parts.push(`权限=${patch.permissionMode}`);
  if (patch.allowedTools !== undefined) parts.push(`工具白名单=${patch.allowedTools.join(",")}`);
  return parts.join(" · ");
}
function sourceLabel(source: string): string {
  return source === "single_override" ? "单次覆盖" : source === "project_override" ? "项目覆盖" : "个人模板";
}
function sourceSummary(resolution: RoleResolution, role: AgentRole): string {
  const item = resolution.roles[role];
  return `工具:${sourceLabel(item.sources.toolKind)} · 连接:${sourceLabel(item.sources.connectionId)} · 模型:${sourceLabel(item.sources.requestedModel)} · 权限:${sourceLabel(item.sources.permissionMode)} · 超时:${sourceLabel(item.sources.timeoutMs)}`;
}
function minutes(ms: number): string {
  return `${String(ms / 60_000)} 分钟`;
}
function shortSha(sha: string): string { return sha.slice(0, 10); }
function newIdempotencyKey(): string {
  return `ui-${crypto.randomUUID()}`;
}

const formIssue = computed<string | null>(() => {
  if (selectedProjectId.value === "") return "请选择已登记项目。";
  if (form.title.trim().length === 0) return "请填写任务标题。";
  if (form.requirement.trim().length === 0) return "请填写自然语言需求。";
  const values = [budgetForm.stageSeconds, budgetForm.taskSeconds, budgetForm.reworkRounds, budgetForm.roleStarts, budgetForm.safeRetries];
  if (!values.every((value) => Number.isInteger(value) && value > 0)) return "预算必须是正整数。";
  if (budgetForm.stageSeconds > budgetMax.stageSeconds || budgetForm.taskSeconds > budgetMax.taskSeconds) return `阶段上限不能超过 ${minutes(limits.maxStageMs)}，任务累计不能超过 ${minutes(limits.maxTaskMs)}。`;
  if (budgetForm.stageSeconds > budgetForm.taskSeconds) return "单阶段上限不能超过任务累计上限。";
  if (budgetForm.reworkRounds > budgetMax.reworkRounds || budgetForm.roleStarts > budgetMax.roleStarts || budgetForm.safeRetries > budgetMax.safeRetries) return `返工最多 ${budgetMax.reworkRounds} 轮、角色启动最多 ${budgetMax.roleStarts} 次、安全重试最多 ${budgetMax.safeRetries} 次。`;
  return null;
});

function builtOverrides(): TaskOverrideDraft {
  const out: TaskOverrideDraft = {};
  for (const role of ROLE_ORDER) {
    const value = singleOverrides[role];
    if (value !== undefined && Object.keys(value).length > 0) out[role] = { ...value };
  }
  return out;
}
function buildIntent(): PendingTaskIntent {
  const overrides = builtOverrides();
  return {
    projectId: selectedProjectId.value,
    title: normalizeTaskRequiredText(form.title),
    requirement: normalizeTaskRequiredText(form.requirement),
    constraints: normalizeTaskOptionalText(form.constraints),
    executionMode: form.executionMode,
    budgets: {
      maxStageMs: budgetForm.stageSeconds * 1000,
      maxTaskMs: budgetForm.taskSeconds * 1000,
      maxReworkRounds: budgetForm.reworkRounds,
      maxRoleStarts: budgetForm.roleStarts,
      maxSafeRetries: budgetForm.safeRetries,
      enforcementMode: budgetEnforcementMode.value,
      acceptCountAndTimeLimits: acceptCountAndTimeLimits.value,
    },
    overrides,
  };
}
function buildRequest(): Record<string, unknown> {
  return { ...buildIntent() };
}

// Another tab may recover and remove the shared draft while this form is
// still waiting for a response. Keep the original key until we confirm it here.
const pinned = new Map<string, PendingTaskSubmission>();
function forgetPending(fingerprint: string, key: string): void {
  if (pinned.get(fingerprint)?.key === key) pinned.delete(fingerprint);
  removePendingSubmission(key);
}
function matchingPending(intent: PendingTaskIntent): PendingTaskSubmission | null {
  const fingerprint = taskIntentFingerprint(intent);
  const pending = pinned.get(fingerprint) ?? loadPendingSubmissions().find((item) => item.fingerprint === fingerprint);
  if (pending) pinned.set(fingerprint, pending);
  return pending ?? null;
}
function savePending(entry: PendingTaskSubmission): void {
  pinned.set(entry.fingerprint, entry);
  savePendingSubmission(entry);
}
async function restorePendingDraft(): Promise<void> {
  const latest = loadPendingSubmissions()[0];
  if (latest === undefined || !props.projects.some((project) => project.id === latest.intent.projectId)) return;
  pinned.set(latest.fingerprint, latest);
  selectedProjectId.value = latest.intent.projectId;
  form.title = latest.intent.title;
  form.requirement = latest.intent.requirement;
  form.constraints = latest.intent.constraints ?? "";
  form.executionMode = latest.intent.executionMode;
  budgetForm.stageSeconds = latest.intent.budgets.maxStageMs / 1000;
  budgetForm.taskSeconds = latest.intent.budgets.maxTaskMs / 1000;
  budgetForm.reworkRounds = latest.intent.budgets.maxReworkRounds;
  budgetForm.roleStarts = latest.intent.budgets.maxRoleStarts;
  budgetForm.safeRetries = latest.intent.budgets.maxSafeRetries;
  budgetEnforcementMode.value = latest.intent.budgets.enforcementMode === "strict_monetary" ? "strict_monetary" : "count_and_time";
  acceptCountAndTimeLimits.value = latest.intent.budgets.acceptCountAndTimeLimits === true;
  await nextTick();
  clearOverrideDraft();
  for (const role of ROLE_ORDER) {
    const patch = latest.intent.overrides[role];
    if (patch !== undefined) singleOverrides[role] = { ...patch };
  }
  pendingNotice.value = latest.phase === "rejected"
    ? "已恢复上一次服务端拒绝的任务草稿；再次确认仍会复用同一幂等键。"
    : `检测到未确认提交 ${latest.key.slice(0, 18)}…，已恢复任务草稿；检查与启动时会先查询原任务。`;
}
onMounted(() => { void restorePendingDraft(); });

async function checkPreview(): Promise<void> {
  if (checking.value || submitting.value || formIssue.value !== null) return;
  error.value = null;
  staleNotice.value = null;
  recoveredNotice.value = null;
  preview.value = null;
  confirmed.value = false;
  const sequence = ++requestSequence;
  checking.value = true;
  try {
    const pending = matchingPending(buildIntent());
    if (pending !== null) {
      const recovery = await recoverByKey(pending.key);
      if (sequence !== requestSequence) return;
      if (recovery.kind === "found") {
        forgetPending(pending.fingerprint, pending.key);
        recoveredNotice.value = `重新检查前已通过持久化幂等键找回原任务 ${recovery.task.taskId}。`;
        emit("created", recovery.task);
        return;
      }
      if (recovery.kind === "unavailable") {
        error.value = `执行结果未知，无法确认此前提交是否已创建任务；本次未发送新请求。${recovery.message}`;
      }
    }
    const result = await apiRequest<{ preview: TaskPreview }>("/api/tasks/preview", {
      method: "POST",
      body: JSON.stringify(buildRequest()),
    });
    if (sequence !== requestSequence) return;
    preview.value = result.preview;
    confirmed.value = false;
  } catch (e) {
    if (sequence !== requestSequence) return;
    preview.value = null;
    error.value = e instanceof Error ? e.message : "任务检查失败。";
  } finally {
    if (sequence === requestSequence) checking.value = false;
  }
}

type RecoveryResult =
  | { readonly kind: "found"; readonly task: TaskView }
  | { readonly kind: "absent" }
  | { readonly kind: "unavailable"; readonly message: string };

async function recoverByKey(key: string): Promise<RecoveryResult> {
  try {
    const found = await apiRequest<{ task: TaskView }>(`/api/tasks?idempotencyKey=${encodeURIComponent(key)}`);
    return { kind: "found", task: found.task };
  } catch (e) {
    if (e instanceof ApiRequestError && e.status === 404 && e.code === "task_not_found") return { kind: "absent" };
    return { kind: "unavailable", message: e instanceof Error ? e.message : "幂等查询失败。" };
  }
}

async function startTask(): Promise<void> {
  const currentPreview = preview.value;
  if (
    submitting.value || checking.value || currentPreview === null || !currentPreview.checks.canCreate ||
    !confirmed.value || formIssue.value !== null
  ) return;
  error.value = null;
  staleNotice.value = null;
  recoveredNotice.value = null;
  pendingNotice.value = null;
  const intent = buildIntent();
  const fingerprint = taskIntentFingerprint(intent);
  let pending = matchingPending(intent);
  const key = pending?.key ?? newIdempotencyKey();
  submitting.value = true;
  try {
    if (pending !== null) {
      const recovery = await recoverByKey(key);
      if (recovery.kind === "found") {
        forgetPending(fingerprint, key);
        recoveredNotice.value = `响应虽未确认，已通过同一幂等键找回原任务 ${recovery.task.taskId}。`;
        emit("created", recovery.task);
        return;
      }
      if (recovery.kind === "unavailable") {
        const now = new Date().toISOString();
        pending = { ...pending, phase: "unknown", updatedAt: now, lastError: recovery.message };
        savePending(pending);
        error.value = `执行结果未知，无法确认此前提交是否已创建任务；本次未发送新请求。${recovery.message}`;
        return;
      }
    }
    const savedAt = new Date().toISOString();
    pending = pending === null
      ? { version: 1, key, fingerprint, intent, phase: "submitting", createdAt: savedAt, updatedAt: savedAt, lastError: null }
      : { ...pending, phase: "submitting", updatedAt: savedAt, lastError: null };
    savePending(pending);
    const result = await apiRequest<{ created: boolean; task: TaskView }>("/api/tasks", {
      method: "POST",
      headers: { "Idempotency-Key": key },
      body: JSON.stringify({
        ...buildRequest(),
        projectConfigVersion: currentPreview.project.configVersion,
        projectHeadSha: currentPreview.project.headSha,
        repositoryIdentity: currentPreview.project.repositoryIdentity,
        expectedPreviewDigest: currentPreview.previewDigest,
      }),
    });
    const task = result.task;
    forgetPending(fingerprint, key);
    emit("created", task);
  } catch (e) {
    if (e instanceof ApiRequestError) {
      if (e.status < 500) {
        const failedAt = new Date().toISOString();
        if (pending !== null) {
          pending = { ...pending, phase: "rejected", updatedAt: failedAt, lastError: e.message };
          savePending(pending);
        }
        if (e.code === "task_preview_stale" || e.code === "preview_stale" || e.code === "project_stale") {
          preview.value = null;
          confirmed.value = false;
          staleNotice.value = e.message;
        }
        error.value = e.code === "idempotency_conflict" || e.code === "idempotency_state_conflict"
          ? `幂等键已被原任务或冲突记录占用，本次未创建或覆盖任务：${e.message}`
          : `服务端已拒绝，任务未创建：${e.message}`;
        return;
      }
      const failedAt = new Date().toISOString();
      if (pending !== null) {
        pending = { ...pending, phase: "unknown", updatedAt: failedAt, lastError: e.message };
        savePending(pending);
      }
      const recovered = await recoverByKey(key);
      if (recovered.kind === "found") {
        forgetPending(fingerprint, key);
        recoveredNotice.value = `响应虽出现异常，已通过同一幂等键找回原任务 ${recovered.task.taskId}。`;
        emit("created", recovered.task);
        return;
      }
      error.value = `执行结果未知，无法确认任务是否已创建：${recovered.kind === "unavailable" ? recovered.message : e.message}`;
      return;
    }
    const recovered = await recoverByKey(key);
    if (recovered.kind === "found") {
      forgetPending(fingerprint, key);
      recoveredNotice.value = `响应虽未确认，已通过同一幂等键找回原任务 ${recovered.task.taskId}。`;
      emit("created", recovered.task);
      return;
    }
    const failedAt = new Date().toISOString();
    if (pending !== null) {
      pending = {
        ...pending,
        phase: "unknown",
        updatedAt: failedAt,
        lastError: recovered.kind === "unavailable" ? recovered.message : "响应丢失",
      };
      savePending(pending);
    }
    error.value = recovered.kind === "unavailable"
      ? `执行结果未知，无法确认任务是否已创建。已保留同一幂等键；重新检查或刷新后会先恢复原任务，不会新建第二个任务。${recovered.message}`
      : "执行结果未知：创建响应丢失，幂等查询暂时未找到任务。已保留同一幂等键；再次确认会先复查原任务，服务端也只会创建一个任务或一次编排。";
  } finally {
    submitting.value = false;
  }
}

const selectedProjectName = computed(() => props.projects.find((item) => item.id === selectedProjectId.value)?.name ?? "未选择");
const supervisedCapability = computed(() => props.capabilities?.supervisedDelivery ?? null);
const supervisedAuthorizedForProject = computed(() => {
  const cap = supervisedCapability.value;
  if (cap === null || !cap.enabled || cap.revoked || cap.deliveryPolicyMode === "disabled") return false;
  return selectedProjectId.value.length > 0 && cap.allowedProjectIds.includes(selectedProjectId.value);
});
const supervisedHostStatusText = computed(() => {
  const cap = supervisedCapability.value;
  if (cap === null || !cap.enabled) return "可信宿主受控交付：默认关闭（前端不可自授权限）";
  if (cap.revoked) return `可信宿主受控交付：已撤销${cap.revocationReason ? `（${cap.revocationReason}）` : ""}`;
  if (cap.deliveryPolicyMode === "disabled") return "可信宿主受控交付：交付策略为 disabled，禁止推送";
  if (!supervisedAuthorizedForProject.value) return "可信宿主受控交付：当前项目未在可信宿主授权白名单内";
  return `可信宿主已授权（${cap.authorizedBy ?? "trusted_host"} · ${cap.deliveryPolicyMode}）`;
});
watch([selectedProjectId, supervisedAuthorizedForProject], () => {
  if (form.executionMode === "supervised_delivery" && !supervisedAuthorizedForProject.value) {
    form.executionMode = "offline_mock_fixture";
  }
});
</script>

<template>
  <section class="panel task-create-panel" aria-labelledby="task-create-title">
    <div class="panel-title"><div><p class="eyebrow">新建任务</p><h2 id="task-create-title">{{ form.executionMode === 'supervised_delivery' ? '创建受控交付任务' : form.executionMode === 'isolated_project_practice' ? '创建隔离项目演练' : '创建离线 Mock 演练' }}</h2></div><button type="button" aria-label="关闭新建任务" :disabled="submitting" @click="emit('cancel')">×</button></div>
    <p class="lead">{{ form.executionMode === 'supervised_delivery' ? '任务由可信宿主显式授权开启：在隔离临时副本中执行实现、项目验证命令与独立审查，绝不修改登记仓库原工作区；交付推送前仍须在交付器中逐项核对并人工勾选确认。' : form.executionMode === 'isolated_project_practice' ? '任务绑定已登记项目基线 HEAD、允许路径、四角色冻结配置与预算；在无远端受控临时副本上运行离线角色替身与受控本地验证，不修改登记仓库、不执行目标仓库脚本、不调用真实模型。' : '任务绑定已登记项目档案、四角色冻结配置、预算和基线；执行只使用临时虚构 deliveryFilter 副本，不启动真实 CLI、不调用模型、不修改登记仓库。' }}</p>

    <div v-if="error" class="inline-banner error" role="alert"><strong>任务检查或提交异常</strong><span>{{ error }}</span></div>
    <div v-if="staleNotice" class="inline-banner warn" role="alert"><strong>预览已过期</strong><span>{{ staleNotice }} 请重新检查并确认。</span></div>
    <div v-if="recoveredNotice" class="inline-banner ok" role="status"><strong>已找回原任务</strong><span>{{ recoveredNotice }}</span></div>
    <div v-if="pendingNotice" class="inline-banner warn" role="status"><strong>未确认提交已保留</strong><span>{{ pendingNotice }}</span></div>

    <div class="create-grid">
      <section>
        <h3>1 · 项目与需求</h3>
        <div class="form-row">
          <label for="task-project">已登记项目</label>
          <select id="task-project" v-model="selectedProjectId" :disabled="submitting || projects.length === 0">
            <option v-if="projects.length === 0" value="">请先登记本地项目</option>
            <option v-for="project in projects" :key="project.id" :value="project.id">{{ project.name }}</option>
          </select>
          <small>服务端会重新只读检查项目路径、仓库实体身份、分支和基线 HEAD；不接收浏览器提交的任意文件系统路径。</small>
        </div>
        <div v-if="projects.length === 0" class="inline-banner warn">尚未登记项目。请先到“项目”页登记可信本地 Git 仓库。</div>
        <div class="form-row">
          <label for="task-execution-mode">执行模式</label>
          <select id="task-execution-mode" v-model="form.executionMode" :disabled="submitting">
            <option value="offline_mock_fixture">offline_mock_fixture · 离线 Mock 固定样例（默认）</option>
            <option value="isolated_project_practice">isolated_project_practice · 隔离项目演练（受控临时副本 + 本地验证）</option>
            <option value="supervised_delivery" :disabled="!supervisedAuthorizedForProject">supervised_delivery · 受控交付闭环（{{ supervisedAuthorizedForProject ? '可信宿主已授权' : '需可信宿主授权 · 默认关闭' }}）</option>
          </select>
          <small data-testid="supervised-host-auth-status">{{ supervisedHostStatusText }}</small>
          <small v-if="form.executionMode === 'supervised_delivery'">受控交付仅在隔离临时副本中执行实现与项目验证命令并生成 verifiedCandidateTreeSha，通过独立审查后须在交付器中人工核对并勾选确认，才由 GitDeliverer 条件创建新分支并回写 completed。</small>
          <small v-else-if="form.executionMode === 'isolated_project_practice'">从冻结基线 HEAD 建立无远端临时副本，离线角色替身产出真实项目文件差异并由受控本地工具链实测；不修改登记仓库、不执行目标仓库脚本、不调用真实模型。</small>
          <small v-else>默认模式仅演练内置 deliveryFilter 虚构样例，不读取或修改登记仓库业务文件。</small>
        </div>
        <div class="form-row"><label for="task-title">任务标题</label><input id="task-title" v-model="form.title" maxlength="120" :disabled="submitting" placeholder="例如：补全投递记录筛选并列演练" /></div>
        <div class="form-row"><label for="task-requirement">自然语言需求</label><textarea id="task-requirement" v-model="form.requirement" rows="4" maxlength="8000" :disabled="submitting" placeholder="描述希望实现的目标与验收意图"></textarea><small>{{ form.executionMode === 'supervised_delivery' ? '需求将用于实际项目候选的设计、实现与验证。请核对允许范围及脚本和模型权限。' : form.executionMode === 'isolated_project_practice' ? '该需求将连同项目基线、允许路径与角色配置一起冻结并驱动隔离项目演练（先由设计定位入口并在需要时发起本地裁决）。' : '离线 Mock 固定只演练内置 deliveryFilter 样例；这里的需求会冻结为任务意图并显示，不驱动真实项目代码。' }}</small></div>
        <div class="form-row"><label for="task-constraints">补充约束（可选）</label><textarea id="task-constraints" v-model="form.constraints" rows="2" maxlength="4000" :disabled="submitting" placeholder="例如：不修改禁止路径、不增加外部依赖"></textarea></div>
      </section>

      <section>
        <h3>2 · 四角色配置</h3>
        <p v-if="template === null" class="inline-banner warn">项目“{{ selectedProjectName }}”尚未绑定个人角色模板。请先在项目详情或角色设置中完成绑定。</p>
        <template v-else>
          <div class="template-line"><strong>{{ template.name }}</strong><span>模板 v{{ template.configVersion }} · {{ template.independencePolicy }}</span></div>
          <details class="advanced-box">
            <summary>高级：任务级单次覆盖与预算</summary>
            <div class="override-block">
              <div class="override-head"><strong>仅本次任务的单次覆盖</strong><button v-if="activeOverrideRoles.length > 0" type="button" @click="clearAllOverrides">清除全部单次覆盖</button></div>
              <p class="hint">单次覆盖优先级最高，只进入本任务预览和冻结快照，不会回写个人模板或项目配置。切换角色只切换编辑对象，不会清除其他角色。</p>
              <div v-if="activeOverrideRoles.length > 0" class="override-chips">
                <span v-for="role in activeOverrideRoles" :key="role" class="override-chip"><strong>{{ ROLE_LABELS[role] }}</strong><span>{{ overrideSummary(singleOverrides[role] ?? {}) }}</span><button type="button" :aria-label="`清除 ${ROLE_LABELS[role]} 的单次覆盖`" @click="removeOverride(role)">清除</button></span>
              </div>
              <div class="form-row"><label for="task-override-role">编辑角色单次覆盖</label><select id="task-override-role" v-model="selectedOverrideRole"><option value="">选择角色</option><option v-for="role in ROLE_ORDER" :key="role" :value="role">{{ ROLE_LABELS[role] }}</option></select></div>
              <div v-if="selectedOverrideRoleValue && selectedOverrideBase && selectedOverridePolicy" class="override-editor">
                <RoleOverrideFields :model-value="singleOverrides[selectedOverrideRoleValue] ?? {}" :base="selectedOverrideBase" :role="selectedOverrideRoleValue" :connections="bundle.connections" :policy="selectedOverridePolicy" :tools="bundle.enums.tools" id-prefix="task-override" @update:model-value="overrideChanged(selectedOverrideRoleValue, $event)" />
                <button type="button" :disabled="singleOverrides[selectedOverrideRoleValue] === undefined" @click="clearCurrentOverride">清除当前角色覆盖</button>
              </div>
            </div>
            <div class="budget-grid">
              <div class="form-row"><label for="budget-stage">单阶段上限（秒）</label><input id="budget-stage" v-model.number="budgetForm.stageSeconds" type="number" min="1" :max="budgetMax.stageSeconds" step="1" /><small>默认 {{ budgetMax.stageSeconds }} 秒（{{ minutes(limits.maxStageMs) }}）</small></div>
              <div class="form-row"><label for="budget-task">任务累计上限（秒）</label><input id="budget-task" v-model.number="budgetForm.taskSeconds" type="number" min="1" :max="budgetMax.taskSeconds" step="1" /><small>默认 {{ budgetMax.taskSeconds }} 秒（{{ minutes(limits.maxTaskMs) }}）</small></div>
              <div class="form-row"><label for="budget-rework">开发返工上限（轮）</label><input id="budget-rework" v-model.number="budgetForm.reworkRounds" type="number" min="1" :max="budgetMax.reworkRounds" step="1" /><small>不含首次开发，默认 {{ budgetMax.reworkRounds }} 轮</small></div>
              <div class="form-row"><label for="budget-roles">角色启动总上限</label><input id="budget-roles" v-model.number="budgetForm.roleStarts" type="number" min="1" :max="budgetMax.roleStarts" step="1" /><small>四角色逻辑派发共用；离线 Mock 不启动真实 CLI，真实 CLI 模式一次派发对应一次逻辑 CLI 启动</small></div>
              <div class="form-row"><label for="budget-retries">只读安全重试上限</label><input id="budget-retries" v-model.number="budgetForm.safeRetries" type="number" min="1" :max="budgetMax.safeRetries" step="1" /><small>仅只读瞬时故障，默认 {{ budgetMax.safeRetries }} 次</small></div>
              <div class="form-row"><label for="budget-enforcement-mode">预算执行模式</label><select id="budget-enforcement-mode" data-testid="budget-enforcement-mode" v-model="budgetEnforcementMode"><option value="count_and_time">次数与时间限额（默认，由用户明确接受）</option><option value="strict_monetary">严格金额预算（无人值守，需工具支持硬性金额上限）</option></select><small>工具无法强制金额上限时，服务端将阻断“严格金额预算”无人值守模式。</small></div>
            </div>
          </details>
          <label v-if="budgetEnforcementMode === 'count_and_time'" class="budget-accept-check" data-testid="budget-accept-count-time-label">
            <input id="budget-accept-count-time" v-model="acceptCountAndTimeLimits" data-testid="budget-accept-count-time" type="checkbox" :disabled="submitting" />
            <span>我明确接受本次任务的次数与时间限额（当前工具无法强制硬性金额上限，未接受将由服务端阻断预览与创建，不会默认记为已同意）。</span>
          </label>
          <div v-if="formIssue" class="inline-banner warn">{{ formIssue }}</div>
          <div class="actions"><button type="button" class="primary" :disabled="checking || submitting || formIssue !== null" @click="checkPreview">{{ checking ? '正在检查…' : '检查项目、配置与预算' }}</button></div>
        </template>
      </section>
    </div>

    <section v-if="preview" class="preview-panel" aria-labelledby="task-preview-title">
      <div class="preview-title"><div><p class="eyebrow">启动前确认</p><h2 id="task-preview-title">{{ preview.request.title }}</h2></div><span class="status-chip" :class="preview.checks.canCreate ? 'ok' : 'bad'">{{ preview.checks.canCreate ? (preview.execution.mode === 'supervised_delivery' ? '可创建受控交付任务' : preview.execution.mode === 'isolated_project_practice' ? '可创建隔离项目演练' : '可创建离线演练') : '被阻断' }}</span></div>

      <div class="offline-disclosure" data-testid="preview-execution-disclosure"><strong>{{ preview.execution.label }}</strong><span>{{ preview.execution.description }}</span><small>{{ preview.execution.mode === 'supervised_delivery' ? `受控交付闭环 · 隔离临时副本 · ${preview.execution.realDeliveryAuthorized ? '可信宿主已授权交付' : '交付授权未就绪'} · 远端：${preview.execution.remoteCheck ? `${preview.execution.remoteCheck.remoteName} (${preview.execution.remoteCheck.remoteUrlDisplay ?? '未配置'})` : '未检查'} · 推送前仍需人工核对与确认` : preview.execution.mode === 'isolated_project_practice' ? '隔离临时副本 · 离线角色替身 · 受控本地验证（不执行目标仓库脚本） · 不修改登记仓库 · 不调用真实模型 · realDeliveryAuthorized=false' : '不触碰登记仓库业务文件 · 不启动真实 CLI · 不调用模型 · 不代表真实执行成功或正式交付授权' }}</small></div>

      <div class="preview-grid">
        <article class="subpanel"><h3>项目与基线</h3><dl><dt>项目</dt><dd>{{ preview.project.name }} <code>{{ preview.project.path }}</code></dd><dt>分支 / HEAD</dt><dd><code>{{ preview.project.branch ?? 'detached HEAD' }}</code> @ <code>{{ shortSha(preview.project.headSha) }}</code></dd><dt>工作区</dt><dd>{{ preview.project.dirty ? `存在 ${String(preview.project.changedFileCount)} 项未提交变更（不自动清理）` : '干净' }}</dd><dt>检查命令</dt><dd><code>{{ preview.project.commands.typecheck ?? '未配置' }}</code><br /><code>{{ preview.project.commands.test ?? '未配置' }}</code><br /><code>{{ preview.project.commands.build ?? '未配置' }}</code></dd><dt>允许修改范围</dt><dd><code>{{ preview.project.allowedPaths.join(' · ') || '未设置' }}</code></dd><dt>禁止路径</dt><dd><code>{{ preview.project.forbiddenPaths.join(' · ') || '仅硬性保护范围' }}</code></dd><dt>硬性边界</dt><dd>{{ preview.project.hardLimits.allowOutboundRepoContent ? '允许向获准模型外发内容' : '禁止外发内容' }} · 禁止自动安装依赖 · {{ preview.project.hardLimits.allowRepositoryScriptExecution ? '允许在隔离副本执行项目验证脚本' : '禁止执行仓库脚本' }}</dd></dl></article>

        <article class="subpanel"><h3>冻结配置摘要</h3><dl><dt>模板</dt><dd>{{ preview.configuration.template.name }} v{{ preview.configuration.template.configVersion }}</dd><dt>独立性策略</dt><dd><code>{{ preview.configuration.independencePolicy }}</code></dd><dt>预览摘要</dt><dd><code>{{ preview.previewDigest }}</code></dd><dt>真实会话核验</dt><dd>{{ preview.configuration.independence.executionFacts.observed ? '已有测试事实' : '尚无真实执行证据' }}</dd><dt>连接可用性</dt><dd><code>{{ preview.configuration.checks.connectionAvailability }}</code> · 未探测</dd></dl></article>
      </div>

      <div class="role-preview-grid">
        <article v-for="role in ROLE_ORDER" :key="role" class="role-preview-card">
          <div class="role-preview-head"><strong>{{ ROLE_LABELS[role] }}</strong><span class="status-chip" :class="preview.configuration.roles[role].validation.configurationValid ? 'ok' : 'bad'">{{ preview.configuration.roles[role].validation.configurationValid ? '配置合法' : '配置无效' }}</span></div>
          <dl>
            <dt>执行工具</dt><dd>{{ TOOL_LABELS[preview.configuration.roles[role].display.executionTool] ?? preview.configuration.roles[role].display.executionTool }}</dd>
            <dt>连接</dt><dd>{{ preview.configuration.roles[role].display.connectionName ?? '缺失' }} · {{ preview.configuration.roles[role].display.connectionAvailability }}</dd>
            <dt>请求模型</dt><dd><code>{{ preview.configuration.roles[role].display.requestedModel }}</code></dd>
            <dt>实际模型</dt><dd>{{ preview.configuration.roles[role].display.actualModel ?? '未核验' }}</dd>
            <dt>核验状态</dt><dd>{{ preview.configuration.roles[role].display.verificationStatus }}</dd>
            <dt>计费来源</dt><dd>{{ preview.configuration.roles[role].display.billingMode ?? 'unknown' }}</dd>
            <dt>权限</dt><dd><code>{{ preview.configuration.roles[role].config.permissionMode }}</code> · {{ preview.configuration.roles[role].config.allowedTools.join(', ') }}</dd>
            <dt>字段来源</dt><dd class="source">{{ sourceSummary(preview.configuration, role) }}</dd>
          </dl>
        </article>
      </div>

      <div class="preview-grid">
        <article class="subpanel" data-testid="preview-budgets-panel"><h3>预算与计数口径</h3><dl><dt>单阶段 / 累计</dt><dd>{{ minutes(preview.budgets.limits.maxStageMs) }} / {{ minutes(preview.budgets.limits.maxTaskMs) }}</dd><dt>角色启动总上限</dt><dd>{{ preview.budgets.limits.maxRoleStarts }} 次</dd><dt>角色级上限</dt><dd>Designer {{ preview.budgets.roleMaxLaunches.designer }} · Tester {{ preview.budgets.roleMaxLaunches.tester }} · Developer {{ preview.budgets.roleMaxLaunches.developer }} · Reviewer {{ preview.budgets.roleMaxLaunches.reviewer }}</dd><dt>开发返工上限</dt><dd>{{ preview.budgets.limits.maxReworkRounds }} 轮（不含首次）</dd><dt>安全重试上限</dt><dd>{{ preview.budgets.limits.maxSafeRetries }} 次（只读瞬时故障）</dd><dt>裁决等待有效期</dt><dd>{{ Math.round(preview.budgets.limits.decisionTtlMs / 3600000) }} 小时（等待期间不计执行耗时、不轮询模型，到期原审批失效）</dd><dt>金额上限护栏</dt><dd data-testid="preview-budget-guardrail">{{ preview.budgets.guardrail?.enforcementMode === 'strict_monetary' ? '严格金额预算' : '次数与时间限额' }} · 硬性金额上限{{ preview.budgets.guardrail?.hardCapEnforced ? '已强制' : '未强制（禁止严格金额预算无人值守）' }}{{ preview.budgets.guardrail?.policyNote ? `；${preview.budgets.guardrail.policyNote}` : '' }}</dd><dt>CLI 启动</dt><dd>{{ preview.budgets.accounting.cliLaunches.value ?? 'unknown' }} · {{ preview.budgets.accounting.cliLaunches.note }}</dd><dt>模型 API 请求</dt><dd>{{ preview.budgets.accounting.modelApiRequests.value ?? 'unknown' }} · {{ preview.budgets.accounting.modelApiRequests.note }}</dd><dt>Token</dt><dd>unknown · {{ preview.budgets.accounting.tokenUsage.note }}</dd><dt>费用</dt><dd>unknown · {{ preview.budgets.accounting.cost.note }}</dd></dl></article>
        <article class="subpanel"><h3>{{ preview.execution.mode !== 'offline_mock_fixture' ? '冻结需求、权限与未核验项' : '任务意图与固定演练样例' }}</h3><dl><dt>需求</dt><dd class="multiline">{{ preview.request.requirement }}</dd><dt>补充约束</dt><dd class="multiline">{{ preview.request.constraints ?? '未填写' }}</dd><dt>{{ preview.execution.mode !== 'offline_mock_fixture' ? '实际执行输入' : '实际演练样例' }}</dt><dd class="multiline">{{ preview.execution.fixtureRequirement }}</dd><template v-if="preview.execution.unverifiedItems && preview.execution.unverifiedItems.length > 0"><dt>未核验项</dt><dd>{{ preview.execution.unverifiedItems.join('；') }}</dd></template></dl></article>
      </div>

      <div v-if="preview.checks.blockers.length > 0" class="blockers" role="alert"><strong>启动被阻断</strong><ul><li v-for="item in preview.checks.blockers" :key="item">{{ item }}</li></ul></div>
      <div v-if="preview.checks.warnings.length > 0" class="warnings"><strong>明确提示</strong><ul><li v-for="item in preview.checks.warnings" :key="item">{{ item }}</li></ul></div>

      <div class="confirm-box">
        <label class="confirm-check"><input v-model="confirmed" type="checkbox" :disabled="!preview.checks.canCreate || submitting" /><span>{{ preview.execution.mode === 'supervised_delivery' ? '我已确认以上项目、基线 HEAD、需求、允许修改范围、角色配置、预算护栏、可信宿主授权与远端策略，并明确接受上述次数与时间限额：所有实现与项目验证均在隔离临时副本中执行，绝不修改登记仓库原工作区；交付推送前仍须在交付器中逐项核对并再次勾选确认。' : preview.execution.mode === 'isolated_project_practice' ? '我已确认以上项目、基线 HEAD、需求、允许修改范围、角色配置、预算护栏与隔离项目演练模式，并明确接受上述次数与时间限额（工具无法强制金额上限时禁止严格金额预算无人值守）：仅在无远端受控临时副本运行离线角色替身与受控本地验证工具，不修改登记仓库、不执行目标仓库脚本、不调用真实模型，realDeliveryAuthorized=false。' : '我已确认以上项目、需求、角色配置、预算护栏和执行模式，并明确接受上述次数与时间限额（工具无法强制金额上限时禁止严格金额预算无人值守）：本次仅为离线 Mock 演练，不修改登记仓库、不调用真实模型，也不构成正式交付授权。' }}</span></label>
        <div class="actions"><button type="button" :disabled="checking || submitting" @click="checkPreview">重新检查</button><button type="button" class="primary" :disabled="!preview.checks.canCreate || !confirmed || submitting || checking" @click="startTask">{{ submitting ? '正在创建并启动…' : preview.execution.mode === 'supervised_delivery' ? '确认并启动受控交付任务' : preview.execution.mode === 'isolated_project_practice' ? '确认并启动隔离项目演练' : '确认并启动离线 Mock 演练' }}</button></div>
      </div>
    </section>
  </section>
</template>

<style scoped>
.task-create-panel{display:grid;gap:14px}.task-create-panel .panel-title{margin:0}.task-create-panel .panel-title h2{margin:0;color:#172033;font-size:18px}.task-create-panel .panel-title>button{border:0;padding:4px 8px;font-size:19px}.lead{margin:0;color:var(--muted);font-size:13px}.create-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:22px}.create-grid h3,.preview-panel h3{margin:0 0 9px}.form-row{display:grid;gap:5px;margin:0 0 11px}.form-row label{font-size:12px;font-weight:650;color:#3d4c63}.form-row select,.form-row input,.form-row textarea{width:100%;border:1px solid #cbd3df;border-radius:6px;padding:8px 10px;background:#fff;color:#172033}.form-row small,.hint{font-size:12px;color:var(--muted);line-height:1.45;margin:0}.inline-banner{padding:10px 12px;border-radius:7px;font-size:12px;margin:8px 0}.inline-banner.error{background:#fff0ef;color:#8e1c14;border:1px solid #efc0ba}.inline-banner.warn{background:#fff8e8;color:#6d5017;border:1px solid #edcf91}.inline-banner.ok{background:#eaf7ef;color:#075e3a;border:1px solid #b9e1c9}.inline-banner strong+span{margin-left:8px}.template-line{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:9px 11px;border:1px solid var(--border);border-radius:7px;background:#fafbfd;font-size:12px}.template-line span{color:var(--muted)}.advanced-box{border:1px solid var(--border);border-radius:8px;background:#fbfcfe;margin:11px 0}.advanced-box>summary{padding:10px 12px;cursor:pointer;font-size:12px;font-weight:650;color:#34445d}.advanced-box[open]>summary{border-bottom:1px solid var(--border)}.override-block,.budget-grid{padding:12px}.override-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px;font-size:12px}.override-head button{border:0;background:transparent;color:var(--accent);padding:2px 4px;font-size:11px}.override-chips{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0}.override-chip{display:inline-flex;align-items:center;gap:5px;max-width:100%;border:1px solid #cfdaea;background:#f3f7fc;border-radius:999px;padding:3px 5px 3px 9px;font-size:11px}.override-chip>span{min-width:0;overflow-wrap:anywhere}.override-chip button{border:0;background:transparent;color:#9b2c20;padding:1px 6px;font-size:11px}.override-editor{padding-top:8px;border-top:1px solid var(--border);display:grid;gap:8px}.budget-grid{border-top:1px solid var(--border);display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:0 12px}.override-block+.budget-grid{margin-top:0}.preview-panel{border-top:1px solid var(--border);padding-top:16px;display:grid;gap:13px}.preview-title{display:flex;justify-content:space-between;align-items:flex-start;gap:12px}.preview-title h2{margin:0;color:#172033}.status-chip{font-size:11px;padding:2px 7px;border-radius:999px;font-weight:650;white-space:nowrap}.status-chip.ok{background:#e8f6ee;color:#16794f}.status-chip.bad{background:#fff0ef;color:#b42318}.offline-disclosure{display:grid;gap:3px;padding:11px 13px;border:1px solid #b9c8df;background:#f3f7fc;border-radius:8px;font-size:12px;overflow-wrap:anywhere}.offline-disclosure small{color:#4e607a}.preview-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.subpanel{border:1px solid var(--border);border-radius:8px;padding:13px;background:#fff;min-width:0}.subpanel dl,.role-preview-card dl{display:grid;grid-template-columns:minmax(80px,auto) minmax(0,1fr);gap:6px 10px;margin:0;font-size:12px}.subpanel dt,.role-preview-card dt{color:var(--muted)}.subpanel dd,.role-preview-card dd{margin:0;min-width:0;overflow-wrap:anywhere}.subpanel code,.role-preview-card code{white-space:normal;overflow-wrap:anywhere}.multiline{white-space:pre-wrap}.role-preview-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px}.role-preview-card{border:1px solid var(--border);border-radius:8px;padding:11px;min-width:0}.role-preview-head{display:flex;justify-content:space-between;align-items:center;gap:6px;margin-bottom:8px;font-size:12px}.role-preview-card .source{color:#485a74;font-size:11px}.blockers,.warnings{border-radius:7px;padding:10px 12px;font-size:12px}.blockers{border:1px solid #efc0ba;background:#fff0ef;color:#8e1c14}.warnings{border:1px solid #edcf91;background:#fff8e8;color:#6d5017}.blockers ul,.warnings ul{margin:5px 0 0;padding-left:18px}.confirm-box{border:1px solid var(--border);border-radius:8px;padding:12px;display:grid;gap:11px;background:#fafbfd}.confirm-check,.budget-accept-check{display:flex;align-items:flex-start;gap:9px;font-size:12px;line-height:1.5;color:#34445d}.budget-accept-check{margin:8px 0 10px;padding:9px 11px;border:1px solid var(--border);border-radius:7px;background:#fafbfd}.confirm-check input,.budget-accept-check input{width:auto;margin-top:2px;flex:none}.actions{display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap}.actions button.primary{background:var(--accent);border-color:var(--accent);color:#fff}@media(max-width:980px){.role-preview-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}@media(max-width:700px){.create-grid,.preview-grid,.role-preview-grid,.budget-grid{grid-template-columns:minmax(0,1fr)}.preview-title{align-items:flex-start;flex-direction:column}.subpanel dl,.role-preview-card dl{grid-template-columns:minmax(72px,auto) minmax(0,1fr)}.actions{justify-content:flex-start}.inline-banner strong+span{display:block;margin:4px 0 0}}
</style>
