<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { ApiRequestError, apiRequest, confirmedTask } from "../workbenchApi";
import type { ConfigurationBundle } from "../configurationTypes";
import type { TaskView } from "../taskTypes";
import { loadPendingSubmissions, removePendingSubmission } from "../taskSubmissions";
import TaskCreatePanel from "./TaskCreatePanel.vue";
import TaskDetailPanel from "./TaskDetailPanel.vue";

const props = defineProps<{
  projects: { id: string; name: string }[];
  currentProjectId: string | null;
}>();

const bundle = ref<ConfigurationBundle | null>(null);
const tasks = ref<TaskView[]>([]);
const selectedTaskId = ref<string | null>(null);
const loading = ref(true);
const refreshing = ref(false);
const refreshNonce = ref(0);
const showCreate = ref(false);
const lookupInput = ref("");
const error = ref<string | null>(null);
const notice = ref<string | null>(null);
const conflictedTaskIds = ref<Record<string, boolean>>({});
let pollTimer: ReturnType<typeof setTimeout> | undefined;
let listSequence = 0;
let selectSequence = 0;
let listAbort: AbortController | null = null;
let selectAbort: AbortController | null = null;
let pollInFlight = false;
let pollFailures = 0;
let disposed = false;

const selectedTask = computed(() => tasks.value.find((item) => item.taskId === selectedTaskId.value) ?? null);
const hasActiveTasks = computed(() => tasks.value.some((item) => item.recovery.inFlight));
const createPanelKey = computed(() => `${String(showCreate.value)}:${props.projects.map((item) => item.id).join("|")}`);

function upsertTask(task: TaskView): void {
  const index = tasks.value.findIndex((item) => item.taskId === task.taskId);
  if (index === -1) tasks.value = [task, ...tasks.value];
  else tasks.value = tasks.value.map((item) => item.taskId === task.taskId ? task : item);
}
function replaceUrlTask(taskId: string | null): void {
  const url = new URL(window.location.href);
  const previous = url.searchParams.get("task");
  if (taskId === null) {
    url.searchParams.delete("task");
    url.searchParams.delete("candidate");
    url.searchParams.delete("file");
  } else {
    url.searchParams.set("task", taskId);
    if (previous !== null && previous !== taskId) {
      url.searchParams.delete("candidate");
      url.searchParams.delete("file");
    }
  }
  window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
}
function fail(e: unknown, fallback: string): void {
  error.value = e instanceof Error && e.message.length > 0 ? e.message : fallback;
}

function isAbortError(e: unknown): boolean {
  return e instanceof DOMException && e.name === "AbortError";
}

async function loadTasks(refreshReview = false): Promise<void> {
  const sequence = ++listSequence;
  if (listAbort !== null) listAbort.abort();
  const controller = new AbortController();
  listAbort = controller;
  try {
    const data = await apiRequest<{ tasks: TaskView[] }>("/api/tasks", { signal: controller.signal });
    if (disposed || sequence !== listSequence) return;
    tasks.value = data.tasks;
    // Publish the refreshed task and nonce in one Vue update.
    if (refreshReview) refreshNonce.value += 1;
    if (selectedTaskId.value !== null && !data.tasks.some((item) => item.taskId === selectedTaskId.value)) {
      selectedTaskId.value = null;
    }
  } catch (e) {
    if (disposed || sequence !== listSequence || isAbortError(e)) return;
    throw e;
  }
}
function schedulePoll(): void {
  if (pollTimer !== undefined) clearTimeout(pollTimer);
  pollTimer = undefined;
  if (disposed || !hasActiveTasks.value) {
    pollFailures = 0;
    return;
  }
  const delay = Math.min(5_000, 700 * (2 ** Math.min(pollFailures, 3)));
  pollTimer = setTimeout(() => {
    pollTimer = undefined;
    if (disposed || pollInFlight || !hasActiveTasks.value) return;
    if (refreshing.value) return; // refreshAll schedules the next poll on completion.
    pollInFlight = true;
    void loadTasks()
      .then(() => { pollFailures = 0; })
      .catch(() => { pollFailures += 1; })
      .finally(() => {
        pollInFlight = false;
        schedulePoll();
      });
  }, delay);
}
async function loadConfiguration(): Promise<void> {
  const data = await apiRequest<ConfigurationBundle>("/api/configuration");
  bundle.value = data;
}

async function syncTaskForDetail(taskId: string, select?: { updateUrl: boolean }): Promise<{ ok: boolean; superseded?: boolean; error?: string }> {
  const normalized = taskId.trim();
  if (normalized.length === 0) return { ok: false, error: "任务 ID 无效。" };
  listSequence += 1;
  const seq = ++selectSequence;
  if (listAbort !== null) listAbort.abort();
  if (selectAbort !== null) selectAbort.abort();
  const controller = new AbortController();
  selectAbort = controller;
  try {
    const data = await apiRequest<{ task: TaskView }>(
      `/api/tasks/${encodeURIComponent(normalized)}`,
      { signal: controller.signal },
    );
    if (disposed || seq !== selectSequence) {
      return { ok: false, superseded: true };
    }
    // An overlapping poll may update the list, but cannot supersede user intent.
    listSequence += 1;
    listAbort?.abort();
    upsertTask(data.task);
    if (select) {
      selectedTaskId.value = data.task.taskId;
      lookupInput.value = data.task.taskId;
      refreshNonce.value += 1;
      if (select.updateUrl) replaceUrlTask(data.task.taskId);
    }
    schedulePoll();
    return { ok: true };
  } catch (e) {
    if (disposed || seq !== selectSequence || isAbortError(e)) {
      return { ok: false, superseded: true };
    }
    return { ok: false, error: e instanceof Error && e.message.length > 0 ? e.message : "重新同步任务状态失败。" };
  }
}
async function selectTask(taskId: string, updateUrl = true): Promise<void> {
  if (!taskId.trim()) return;
  error.value = null;
  const result = await syncTaskForDetail(taskId, { updateUrl });
  if (!result.ok && !result.superseded) error.value = result.error ?? "无法读取该任务。";
}
function onTaskUpdated(updated: TaskView): void {
  listSequence += 1;
  listAbort?.abort();
  upsertTask(updated);
  if (selectedTaskId.value === updated.taskId) {
    refreshNonce.value += 1;
  }
  schedulePoll();
}
function onTaskConflictChange(payload: { taskId: string; conflicted: boolean }): void {
  if (payload.conflicted) {
    conflictedTaskIds.value = { ...conflictedTaskIds.value, [payload.taskId]: true };
  } else if (conflictedTaskIds.value[payload.taskId]) {
    const next = { ...conflictedTaskIds.value };
    delete next[payload.taskId];
    conflictedTaskIds.value = next;
  }
}
async function refreshAll(): Promise<void> {
  error.value = null;
  refreshing.value = true;
  try {
    await Promise.all([loadTasks(true), loadConfiguration()]);
  } catch (e) {
    fail(e, "刷新任务失败。");
  } finally {
    refreshing.value = false;
    schedulePoll();
  }
}
async function openCreate(): Promise<void> {
  if (props.projects.length === 0) return;
  error.value = null;
  notice.value = null;
  showCreate.value = true;
  try {
    await loadConfiguration();
  } catch (e) {
    fail(e, "读取角色配置失败。");
  }
}
function closeCreate(): void {
  if (showCreate.value) showCreate.value = false;
}
function onCreated(task: TaskView): void {
  upsertTask(task);
  selectedTaskId.value = task.taskId;
  lookupInput.value = task.taskId;
  showCreate.value = false;
  error.value = null;
  notice.value = `离线 Mock 任务 ${task.taskId} 已创建并开始执行；可通过任务 ID 继续查看持久化状态。`;
  replaceUrlTask(task.taskId);
  schedulePoll();
  void loadConfiguration().catch(() => { /* The task binding remains authoritative. */ });
}
async function recoverPendingSubmissions(): Promise<TaskView | null> {
  let recovered: TaskView | null = null;
  for (const pending of loadPendingSubmissions()) {
    try {
      const data = await apiRequest<{ task: TaskView }>(`/api/tasks?idempotencyKey=${encodeURIComponent(pending.key)}`);
      if (disposed) return null;
      const task = confirmedTask(data);
      upsertTask(task);
      selectedTaskId.value = task.taskId;
      lookupInput.value = task.taskId;
      replaceUrlTask(task.taskId);
      removePendingSubmission(pending.key);
      recovered ??= task;
      notice.value = `已从持久化幂等键恢复未确认的原任务 ${task.taskId}；未创建第二个任务。`;
    } catch (e) {
      if (e instanceof ApiRequestError && e.status === 404 && e.code === "task_not_found") continue;
      error.value = `存在未确认的任务提交 ${pending.key.slice(0, 18)}…，当前无法查询执行结果；已保留幂等键供稍后恢复。`;
    }
  }
  return recovered;
}
async function submitLookup(): Promise<void> {
  notice.value = null;
  await selectTask(lookupInput.value);
}

onMounted(async () => {
  loading.value = true;
  try {
    await Promise.all([loadTasks(), loadConfiguration()]);
    if (disposed) return;
    const recovered = await recoverPendingSubmissions();
    if (disposed) return;
    const fromUrl = new URLSearchParams(window.location.search).get("task");
    if (recovered !== null) {
      schedulePoll();
    } else if (fromUrl !== null && fromUrl.trim().length > 0) await selectTask(fromUrl, false);
    else if (tasks.value[0] !== undefined) {
      selectedTaskId.value = tasks.value[0].taskId;
      lookupInput.value = tasks.value[0].taskId;
      replaceUrlTask(tasks.value[0].taskId);
    }
  } catch (e) {
    fail(e, "读取任务工作台失败。");
  } finally {
    loading.value = false;
    schedulePoll();
  }
});
onBeforeUnmount(() => {
  disposed = true;
  if (listAbort !== null) listAbort.abort();
  if (selectAbort !== null) selectAbort.abort();
  if (pollTimer !== undefined) clearTimeout(pollTimer);
  pollTimer = undefined;
});

function projectName(task: TaskView): string {
  return task.binding?.project.name ?? "项目绑定异常";
}
function statusLabel(status: string): string {
  const labels: Readonly<Record<string, string>> = {
    queued: "已排队", running: "执行中", ready_for_delivery: "离线演练完成", completed: "已完成",
    waiting_decision: "等待裁决", blocked: "已阻断", failed: "失败", cancelled: "已取消", cancelling: "取消中", needs_inspection: "需要检查",
  };
  return labels[status] ?? status;
}
function historicalConclusionInvalid(task: TaskView): boolean {
  return (task.status === "ready_for_delivery" || task.status === "completed") &&
    !task.result.fixtureDeliveryEligible && task.result.diagnostic !== null;
}
function taskStatusLabel(task: TaskView): string {
  if (historicalConclusionInvalid(task)) return "当前结论无效";
  if (conflictedTaskIds.value[task.taskId] === true) return "状态冲突待核验";
  if (task.result.fixtureDeliveryEligible) return "离线通过";
  return statusLabel(task.status);
}
function taskStatusClass(task: TaskView): string {
  if (historicalConclusionInvalid(task) || conflictedTaskIds.value[task.taskId] === true) return "bad";
  if (task.result.fixtureDeliveryEligible) return "ok";
  if (task.status === "failed" || task.status === "blocked" || task.status === "needs_inspection") return "bad";
  return "pending";
}
function nodeText(task: TaskView): string {
  const node = task.progress.currentNode;
  return node === null ? "等待派发" : `${node.nodeType} · 第 ${String(node.round)} 轮 · ${node.status}`;
}
function dateText(iso: string): string { return new Date(iso).toLocaleString("zh-CN", { hour12: false }); }
</script>

<template>
  <section class="task-workbench" aria-labelledby="task-workbench-title">
    <div class="task-head">
      <div><p class="eyebrow">离线任务</p><h2 id="task-workbench-title">Web 任务创建与追踪</h2><p>支持默认 <code>offline_mock_fixture</code> 固定样例演练与显式 <code>isolated_project_practice</code> 隔离项目演练；所有状态与产物通过现有 V02-C 编排器、SQLite 和证据目录持久化。</p></div>
      <div class="head-actions"><button type="button" :disabled="refreshing" @click="refreshAll">{{ refreshing ? '刷新中…' : '刷新任务' }}</button><button type="button" class="primary" :disabled="projects.length === 0 || showCreate" @click="openCreate">＋ 新建离线任务</button></div>
    </div>

    <div v-if="error" class="inline-banner error" role="alert"><strong>操作未完成</strong><span>{{ error }}</span><button type="button" aria-label="关闭任务错误" @click="error = null">×</button></div>
    <div v-if="notice" class="inline-banner ok" role="status"><strong>任务已创建</strong><span>{{ notice }}</span><button type="button" aria-label="关闭任务提示" @click="notice = null">×</button></div>

    <section v-if="showCreate && bundle" class="create-wrap">
      <TaskCreatePanel :key="createPanelKey" :projects="projects" :initial-project-id="currentProjectId" :bundle="bundle" @created="onCreated" @cancel="closeCreate" />
    </section>

    <section v-if="loading" class="panel state">正在读取任务与配置快照…</section>
    <template v-else>
      <div v-if="projects.length === 0 && tasks.length === 0" class="panel empty"><div class="empty-icon">＋</div><h3>还没有可绑定项目</h3><p>请先到“项目”页登记本地 Git 仓库；任务不会接受任意文件系统路径。</p></div>
      <div v-else class="lookup-row">
        <form class="lookup-form" @submit.prevent="submitLookup"><label for="task-id-lookup">按任务 ID 恢复查看</label><input id="task-id-lookup" v-model="lookupInput" autocomplete="off" placeholder="task-v03b1-…" /><button type="submit" :disabled="lookupInput.trim().length === 0">查看任务</button></form>
        <span>页面刷新会从 URL 中的任务 ID 与 SQLite 恢复；服务重启后只读查看，不自动续跑。</span>
      </div>

      <div v-if="tasks.length === 0 && !showCreate" class="panel empty task-empty"><div class="empty-icon">▷</div><h3>尚未创建离线任务</h3><p>选择已登记项目、填写任务意图、确认四角色配置和预算后，可以启动一条真正经过 V02-C 编排器的离线 Mock 演练。</p><button type="button" class="primary" :disabled="projects.length === 0" @click="openCreate">新建第一个离线任务</button></div>

      <div v-else-if="tasks.length > 0" class="task-layout">
        <aside class="task-list" aria-label="任务列表"><div class="list-caption"><span>最近任务</span><span>{{ tasks.length }} 条</span></div><button v-for="task in tasks" :key="task.taskId" type="button" class="task-item" :class="{ selected: task.taskId === selectedTaskId }" @click="selectTask(task.taskId)"><span class="task-item-top"><strong>{{ task.title }}</strong><span class="status-tag" :class="taskStatusClass(task)">{{ taskStatusLabel(task) }}</span></span><code>{{ task.taskId }}</code><span class="task-item-meta">{{ projectName(task) }} · {{ task.executionMode === 'isolated_project_practice' ? '隔离项目演练' : '固定样例' }}</span><span class="task-item-meta">{{ nodeText(task) }} · {{ task.progress.completedNodes }}/{{ task.progress.totalNodes }}</span><small>{{ dateText(task.updatedAt) }}</small></button></aside>
        <TaskDetailPanel
          v-if="selectedTask"
          :task="selectedTask"
          :refresh-nonce="refreshNonce"
          :sync-task="syncTaskForDetail"
          @conflict-change="onTaskConflictChange"
          @task-updated="onTaskUpdated"
        />
        <section v-else class="panel empty"><p>请选择一个任务查看状态。</p></section>
      </div>
    </template>
  </section>
</template>

<style scoped>
.task-workbench{display:grid;gap:14px;margin-top:16px;min-width:0}.task-head{display:flex;justify-content:space-between;align-items:flex-end;gap:16px}.task-head h2{margin:0 0 4px;font-size:18px}.task-head p{margin:0;color:var(--muted);font-size:12px;line-height:1.5;max-width:760px}.head-actions{display:flex;gap:8px;flex-wrap:wrap}.head-actions .primary,.task-empty .primary{background:var(--accent);border-color:var(--accent);color:#fff}.inline-banner{display:flex;align-items:center;gap:8px;padding:10px 12px;border-radius:7px;font-size:12px;overflow-wrap:anywhere}.inline-banner.error{background:#fff0ef;color:#8e1c14;border:1px solid #efc0ba}.inline-banner.ok{background:#eaf7ef;color:#075e3a;border:1px solid #b9e1c9}.inline-banner button{margin-left:auto;border:0;background:transparent;padding:0 5px;color:inherit}.inline-banner strong+span{min-width:0}.lookup-row{display:flex;justify-content:space-between;align-items:flex-end;gap:14px;font-size:11px;color:var(--muted)}.lookup-row>span{max-width:520px;line-height:1.45}.lookup-form{display:flex;align-items:flex-end;gap:7px;min-width:0;flex-wrap:wrap}.lookup-form label{display:block;width:100%;font-weight:650;color:#3d4c63;font-size:11px}.lookup-form input{width:290px;max-width:100%;padding:7px 9px;border:1px solid #cbd3df;border-radius:6px}.task-layout{display:grid;grid-template-columns:300px minmax(0,1fr);gap:14px;align-items:start}.task-list{display:grid;gap:7px;min-width:0}.list-caption{display:flex;justify-content:space-between;padding:0 3px;font-size:11px;color:var(--muted);font-weight:650}.task-item{text-align:left;padding:10px;display:grid;gap:4px;min-width:0}.task-item.selected{border-color:#6f98d9;background:#eff5fd}.task-item-top{display:flex;justify-content:space-between;align-items:flex-start;gap:8px}.task-item-top strong{min-width:0;overflow-wrap:anywhere;font-size:12px}.task-item code{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:#4f5f77;font-size:10px}.task-item-meta{color:var(--muted);font-size:11px;overflow-wrap:anywhere}.task-item small{color:#7a879b;font-size:10px}.status-tag{font-size:10px;padding:2px 6px;border-radius:999px;font-weight:650;white-space:nowrap;flex:none}.status-tag.ok{background:#e8f6ee;color:#16794f}.status-tag.bad{background:#fff0ef;color:#b42318}.status-tag.pending{background:#fff1d8;color:#7c4d0d}.task-empty{margin-top:0}.create-wrap{min-width:0}@media(max-width:980px){.task-layout{grid-template-columns:250px minmax(0,1fr)}.lookup-row{align-items:flex-start;flex-direction:column}.task-head{align-items:flex-start;flex-direction:column}}@media(max-width:700px){.task-layout{grid-template-columns:minmax(0,1fr)}.task-list{grid-template-columns:repeat(auto-fit,minmax(210px,1fr))}.lookup-form{width:100%}.lookup-form input{width:100%;flex:1 1 180px}.inline-banner strong+span{display:block}.lookup-row>span{max-width:none}}
</style>
