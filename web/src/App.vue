<script setup lang="ts">
import { computed, onMounted, reactive, ref } from "vue";

type Tab = "home" | "projects" | "roles";
interface Commands { typecheck: string | null; test: string | null; build: string | null }
interface GitEntry { path: string; originalPath: string | null; indexStatus: string; worktreeStatus: string; rawStatus: string }
interface GitInfo {
  rootPath: string; branch: string | null; headSha: string | null; detachedHead: boolean; emptyRepository: boolean; dirty: boolean;
  changedFileCount: number; stagedCount: number; unstagedCount: number; untrackedCount: number; changedFiles: string[];
  changedEntries?: GitEntry[];
}
interface RepositoryIdentityEntry { path: string; device: string; inode: string; birthtimeNs: string }
interface RepositoryIdentity {
  schemaVersion: 1; worktreeRoot: RepositoryIdentityEntry; gitDir: RepositoryIdentityEntry; commonDir: RepositoryIdentityEntry;
}
interface Project {
  id: string; schemaVersion: number; configVersion: number; name: string; path: string;
  git: GitInfo;
  environment: { techStack: string[]; packageManager: string; lockfiles: string[]; runtime: { node: string | null; packageManager: string | null; nvmrc: string | null; nodeVersionFile: string | null }; manifestPath: string | null; hasTsConfig: boolean };
  commands: Commands; suggestedCommands: Commands; allowedPaths: string[]; forbiddenPaths: string[]; outboundContentPolicy: "deny"; notes: string | null;
  hardLimits: { allowOutboundRepoContent: boolean; allowDependencyInstall: boolean; allowRepositoryScriptExecution: boolean; protectedPaths: string[] };
  repositoryIdentity?: RepositoryIdentity | null;
  createdAt: string; updatedAt: string;
}
interface Inspection { path: string; git: Project["git"]; environment: Project["environment"]; suggestedCommands: Commands; repositoryIdentity: RepositoryIdentity }
interface ProjectTarget { id: string; configVersion: number }

class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code: string | null) {
    super(message);
  }
}

const tab = ref<Tab>("home");
const projects = ref<Project[]>([]);
const currentId = ref<string | null>(null);
const selectedId = ref<string | null>(null);
const loading = ref(true);
const pendingOperations = ref(0);
const busy = computed(() => pendingOperations.value > 0);
const error = ref<string | null>(null);
const notice = ref<string | null>(null);
const showCreate = ref(false);
const inspecting = ref(false);
const inspection = ref<Inspection | null>(null);
const draftRepositoryIdentity = ref<RepositoryIdentity | null>(null);
const editTarget = ref<ProjectTarget | null>(null);
const editConflict = ref(false);
const removeTarget = ref<ProjectTarget | null>(null);

const createForm = reactive({ path: "", name: "", typecheck: false, test: false, build: false, allowedPaths: "", forbiddenPaths: "", notes: "" });
const editForm = reactive({ name: "", typecheck: "", test: "", build: "", allowedPaths: "", forbiddenPaths: "", notes: "" });
let inspectionRun = 0;
let createStateVersion = 0;
const current = computed(() => projects.value.find((p) => p.id === currentId.value) ?? null);
const selected = computed(() => projects.value.find((p) => p.id === selectedId.value) ?? null);
const shortSha = (sha: string | null) => sha ? sha.slice(0, 10) : "尚无提交";
const dateText = (iso: string) => new Date(iso).toLocaleString("zh-CN", { hour12: false });
const editingSelected = computed(() => editTarget.value !== null && editTarget.value.id === selectedId.value);
const removingSelected = computed(() => removeTarget.value !== null && removeTarget.value.id === selectedId.value);

function beginOperation() { pendingOperations.value += 1; }
function endOperation() { pendingOperations.value = Math.max(0, pendingOperations.value - 1); }

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { credentials: "same-origin", ...init, headers: { ...(init?.body ? { "Content-Type": "application/json" } : {}), ...(init?.headers ?? {}) } });
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    let message = "请求失败";
    let code: string | null = null;
    if (typeof payload === "object" && payload !== null && "error" in payload) {
      const detail = Reflect.get(payload, "error");
      if (typeof detail === "object" && detail !== null) {
        const rawMessage = Reflect.get(detail, "message");
        const rawCode = Reflect.get(detail, "code");
        if (typeof rawMessage === "string" && rawMessage.length > 0) message = rawMessage;
        if (typeof rawCode === "string") code = rawCode;
      }
    }
    throw new ApiError(message, response.status, code);
  }
  return payload as T;
}
function fail(e: unknown) { error.value = e instanceof Error ? e.message : "操作失败"; notice.value = null; }
function clearMessages() { error.value = null; notice.value = null; }
function clearProjectInteractions() {
  editTarget.value = null;
  editConflict.value = false;
  removeTarget.value = null;
}
function sameRepositoryIdentity(left: RepositoryIdentity, right: RepositoryIdentity): boolean {
  const sameEntry = (a: RepositoryIdentityEntry, b: RepositoryIdentityEntry): boolean =>
    a.path === b.path && a.device === b.device && a.inode === b.inode && a.birthtimeNs === b.birthtimeNs;
  return left.schemaVersion === right.schemaVersion &&
    sameEntry(left.worktreeRoot, right.worktreeRoot) &&
    sameEntry(left.gitDir, right.gitDir) &&
    sameEntry(left.commonDir, right.commonDir);
}
function clearCreateProjectFields() {
  createForm.name = "";
  createForm.allowedPaths = "";
  createForm.forbiddenPaths = "";
  createForm.notes = "";
  createForm.typecheck = false;
  createForm.test = false;
  createForm.build = false;
}
function invalidateInspection(clearChecks = true) {
  inspectionRun += 1;
  inspecting.value = false;
  inspection.value = null;
  if (clearChecks) {
    createForm.typecheck = false;
    createForm.test = false;
    createForm.build = false;
  }
}
function invalidateRegistrationDraft() {
  createStateVersion += 1;
  draftRepositoryIdentity.value = null;
  invalidateInspection();
  clearCreateProjectFields();
}
function replaceProjects(data: { projects: Project[]; currentProjectId: string | null }, preserveSelection: boolean) {
  projects.value = data.projects;
  currentId.value = data.currentProjectId;
  const selectionStillExists = selectedId.value !== null && projects.value.some((project) => project.id === selectedId.value);
  if (!preserveSelection || !selectionStillExists) {
    const preferredCurrent = projects.value.find((project) => project.id === data.currentProjectId);
    selectedId.value = preferredCurrent?.id ?? projects.value[0]?.id ?? null;
  }
  if (selectedId.value === null || !projects.value.some((project) => project.id === selectedId.value)) {
    selectedId.value = projects.value[0]?.id ?? null;
  }
  if (editTarget.value !== null && !projects.value.some((project) => project.id === editTarget.value?.id)) clearProjectInteractions();
  if (removeTarget.value !== null && !projects.value.some((project) => project.id === removeTarget.value?.id)) removeTarget.value = null;
}
async function loadProjects() {
  loading.value = true; clearMessages();
  try {
    const bootstrap = await fetch("/api/session/bootstrap", { credentials: "same-origin" });
    if (!bootstrap.ok) throw new ApiError("无法建立本机工作台会话。", bootstrap.status, null);
    await bootstrap.text();
    const data = await api<{ projects: Project[]; currentProjectId: string | null }>("/api/projects");
    replaceProjects(data, false);
  } catch (e) { fail(e); } finally { loading.value = false; }
}
async function resyncProjects() {
  const data = await api<{ projects: Project[]; currentProjectId: string | null }>("/api/projects");
  replaceProjects(data, true);
}
function openCreate() {
  if (busy.value) return;
  createStateVersion += 1;
  invalidateInspection(false);
  draftRepositoryIdentity.value = null;
  Object.assign(createForm, { path: "", name: "", typecheck: false, test: false, build: false, allowedPaths: "", forbiddenPaths: "", notes: "" });
  showCreate.value = true;
  tab.value = "projects";
  clearProjectInteractions();
  clearMessages();
}
function closeCreate() {
  createStateVersion += 1;
  invalidateInspection(false);
  draftRepositoryIdentity.value = null;
  showCreate.value = false;
}
function onCreatePathInput() {
  invalidateRegistrationDraft();
}
function splitPaths(value: string) { return [...new Set(value.split(/\r\n|\r|\n/).map((s) => s.trim()).filter(Boolean))]; }
function changedEntriesFor(git: GitInfo): GitEntry[] {
  if (git.changedEntries !== undefined) return git.changedEntries;
  return git.changedFiles.map((file) => ({ path: file, originalPath: null, indexStatus: "?", worktreeStatus: "?", rawStatus: "??" }));
}
async function inspectRepo() {
  const requestedPath = createForm.path.trim();
  if (requestedPath.length === 0) return;
  clearMessages();
  const previousIdentity = draftRepositoryIdentity.value;
  invalidateInspection();
  const run = ++inspectionRun;
  const stateVersion = createStateVersion;
  inspecting.value = true;
  try {
    const data = await api<{ inspection: Inspection }>("/api/projects/inspect", { method: "POST", body: JSON.stringify({ path: requestedPath }) });
    if (run !== inspectionRun || stateVersion !== createStateVersion || createForm.path.trim() !== requestedPath) return;
    if (previousIdentity !== null && !sameRepositoryIdentity(previousIdentity, data.inspection.repositoryIdentity)) {
      clearCreateProjectFields();
    }
    draftRepositoryIdentity.value = data.inspection.repositoryIdentity;
    inspection.value = data.inspection;
    createForm.path = data.inspection.path;
    if (createForm.name.trim().length === 0) {
      const suggestedName = data.inspection.path.split(/[\\/]/).filter(Boolean).at(-1) ?? "";
      createForm.name = suggestedName;
    }
  } catch (e) {
    if (run === inspectionRun && createForm.path.trim() === requestedPath) fail(e);
  } finally {
    if (run === inspectionRun) inspecting.value = false;
  }
}
async function saveProject() {
  const inspected = inspection.value;
  if (inspected === null || inspecting.value || createForm.path.trim() !== inspected.path) {
    fail(new Error("仓库检查结果已失效，请对当前路径重新执行只读检查。"));
    invalidateRegistrationDraft();
    return;
  }
  if (createForm.name.trim().length === 0) { fail(new Error("请填写项目名称。")); return; }
  clearMessages();
  beginOperation();
  const stateVersion = createStateVersion;
  const suggested = inspected.suggestedCommands;
  try {
    const data = await api<{ project: Project; currentProjectId: string | null }>("/api/projects", {
      method: "POST",
      body: JSON.stringify({
        path: createForm.path.trim(), expectedPath: inspected.path, expectedGitRoot: inspected.git.rootPath,
        expectedRepositoryIdentity: inspected.repositoryIdentity,
        name: createForm.name, commands: { typecheck: createForm.typecheck ? suggested.typecheck : null, test: createForm.test ? suggested.test : null, build: createForm.build ? suggested.build : null },
        allowedPaths: splitPaths(createForm.allowedPaths), forbiddenPaths: splitPaths(createForm.forbiddenPaths), notes: createForm.notes || null,
      }),
    });
    projects.value = [data.project, ...projects.value.filter((project) => project.id !== data.project.id)];
    currentId.value = data.currentProjectId;
    if (stateVersion === createStateVersion) {
      selectedId.value = data.project.id;
      showCreate.value = false;
      inspection.value = null;
      draftRepositoryIdentity.value = null;
      notice.value = "项目档案已保存并设为当前项目。";
    } else {
      inspection.value = null;
      draftRepositoryIdentity.value = null;
      notice.value = "项目档案已保存，当前项目已同步为服务端状态。";
    }
  } catch (e) {
    if (e instanceof ApiError && e.code === "inspection_stale") invalidateRegistrationDraft();
    fail(e);
  } finally { endOperation(); }
}
function selectProjectItem(id: string) {
  clearMessages();
  if (selectedId.value !== id) clearProjectInteractions();
  selectedId.value = id;
}
function manageCurrent() {
  if (current.value === null) return;
  clearProjectInteractions();
  selectedId.value = current.value.id;
  tab.value = "projects";
  clearMessages();
}
async function selectCurrent() {
  const project = selected.value;
  if (project === null) return;
  clearMessages();
  beginOperation();
  try {
    const data = await api<{ currentProjectId: string | null }>(`/api/projects/${project.id}/select`, { method: "POST", body: "{}" });
    currentId.value = data.currentProjectId;
    notice.value = "当前项目已切换。";
  } catch (e) { fail(e); } finally { endOperation(); }
}
function beginEdit(p: Project) {
  clearMessages();
  clearProjectInteractions();
  editTarget.value = { id: p.id, configVersion: p.configVersion };
  Object.assign(editForm, { name: p.name, typecheck: p.commands.typecheck ?? "", test: p.commands.test ?? "", build: p.commands.build ?? "", allowedPaths: p.allowedPaths.join("\n"), forbiddenPaths: p.forbiddenPaths.join("\n"), notes: p.notes ?? "" });
}
function cancelEdit() { editTarget.value = null; editConflict.value = false; }
async function saveEdit() {
  const target = editTarget.value;
  const p = target === null ? undefined : projects.value.find((project) => project.id === target.id);
  if (target === null || p === undefined || selectedId.value !== target.id) { fail(new Error("编辑目标已切换，草稿未保存。")); clearProjectInteractions(); return; }
  if (editConflict.value) { fail(new Error("项目配置已更新，请先重新载入最新配置。")); return; }
  clearMessages();
  beginOperation();
  try {
    const data = await api<{ project: Project }>(`/api/projects/${target.id}`, {
      method: "PATCH",
      body: JSON.stringify({
        expectedConfigVersion: target.configVersion, name: editForm.name,
        commands: { typecheck: editForm.typecheck || null, test: editForm.test || null, build: editForm.build || null },
        allowedPaths: splitPaths(editForm.allowedPaths), forbiddenPaths: splitPaths(editForm.forbiddenPaths), notes: editForm.notes || null,
      }),
    });
    projects.value = projects.value.map((item) => item.id === target.id ? data.project : item);
    if (editTarget.value?.id === target.id && editTarget.value.configVersion === target.configVersion) {
      editTarget.value = null;
      editConflict.value = false;
      if (selectedId.value === target.id) notice.value = "项目设置已保存。";
    }
  } catch (e) {
    if (e instanceof ApiError && e.code === "config_version_conflict" && editTarget.value?.id === target.id) {
      editConflict.value = true;
      try { await resyncProjects(); } catch { /* Keep the explicit conflict message. */ }
    }
    fail(e);
  } finally { endOperation(); }
}
async function reloadEditLatest() {
  const p = selected.value;
  if (p === null || editTarget.value?.id !== p.id) return;
  clearMessages();
  beginOperation();
  try {
    const data = await api<{ project: Project }>(`/api/projects/${p.id}`);
    projects.value = projects.value.map((item) => item.id === p.id ? data.project : item);
    if (editTarget.value?.id === p.id && selectedId.value === p.id) {
      Object.assign(editForm, { name: data.project.name, typecheck: data.project.commands.typecheck ?? "", test: data.project.commands.test ?? "", build: data.project.commands.build ?? "", allowedPaths: data.project.allowedPaths.join("\n"), forbiddenPaths: data.project.forbiddenPaths.join("\n"), notes: data.project.notes ?? "" });
      editTarget.value = { id: data.project.id, configVersion: data.project.configVersion };
      editConflict.value = false;
      notice.value = "已载入最新配置并重置编辑草稿。";
    }
  } catch (e) { fail(e); } finally { endOperation(); }
}
async function refreshProject() {
  const project = selected.value;
  if (project === null) return;
  clearMessages();
  beginOperation();
  try {
    const data = await api<{ project: Project }>(`/api/projects/${project.id}/refresh`, { method: "POST", body: "{}" });
    projects.value = projects.value.map((item) => item.id === project.id ? data.project : item);
    if (editTarget.value?.id === project.id && editTarget.value.configVersion !== data.project.configVersion) editConflict.value = true;
    if (selectedId.value === project.id) notice.value = "已重新只读检查仓库。";
  } catch (e) {
    if (e instanceof ApiError && (e.code === "project_moved_or_missing" || e.code === "repository_identity_mismatch")) {
      try { await resyncProjects(); } catch { /* Preserve the primary error. */ }
    }
    fail(e);
  } finally { endOperation(); }
}
function beginRemove(p: Project) {
  clearMessages();
  clearProjectInteractions();
  removeTarget.value = { id: p.id, configVersion: p.configVersion };
}
function cancelRemove() { removeTarget.value = null; }
async function removeProject() {
  const target = removeTarget.value;
  const project = target === null ? undefined : projects.value.find((item) => item.id === target.id);
  if (target === null || project === undefined || selectedId.value !== target.id) { fail(new Error("移除确认已失效，请重新选择项目。")); clearProjectInteractions(); return; }
  if (project.configVersion !== target.configVersion) { fail(new Error("项目配置已更新，请重新确认移除。")); clearProjectInteractions(); return; }
  clearMessages();
  beginOperation();
  try {
    const data = await api<{ currentProjectId: string | null }>(`/api/projects/${target.id}?expectedConfigVersion=${String(target.configVersion)}`, { method: "DELETE" });
    const index = projects.value.findIndex((item) => item.id === target.id);
    projects.value = projects.value.filter((item) => item.id !== target.id);
    currentId.value = data.currentProjectId;
    if (selectedId.value === target.id) selectedId.value = projects.value[Math.min(index, projects.value.length - 1)]?.id ?? null;
    if (editTarget.value?.id === target.id) cancelEdit();
    if (removeTarget.value?.id === target.id) removeTarget.value = null;
    notice.value = "已移除 SoloForge 中的登记信息，真实仓库未被修改。";
  } catch (e) {
    if (e instanceof ApiError && e.code === "config_version_conflict") {
      if (removeTarget.value?.id === target.id) removeTarget.value = null;
      try { await resyncProjects(); } catch { /* Keep the explicit conflict message. */ }
    }
    fail(e);
  } finally { endOperation(); }
}
onMounted(loadProjects);
</script>

<template>
  <div class="shell">
    <header class="topbar">
      <div class="brand"><span class="brand-mark">SF</span><span>SoloForge</span><small>本地工作台</small></div>
      <nav aria-label="主导航">
        <button :class="{ active: tab === 'home' }" @click="tab = 'home'">任务</button>
        <button :class="{ active: tab === 'projects' }" @click="tab = 'projects'">项目</button>
        <button :class="{ active: tab === 'roles' }" @click="tab = 'roles'">角色设置</button>
      </nav>
      <div class="project-switch" v-if="current"><span class="dot ok"></span><span class="truncate">{{ current.name }}</span><code>{{ current.git.branch ?? (current.git.detachedHead ? 'detached' : '未出生分支') }}</code></div>
      <div class="project-switch muted" v-else><span class="dot"></span>未选择项目</div>
    </header>

    <div v-if="error" class="banner error" role="alert"><strong>操作未完成</strong><span>{{ error }}</span><button aria-label="关闭错误" @click="error = null">×</button></div>
    <div v-if="notice" class="banner success" role="status"><span>{{ notice }}</span><button aria-label="关闭提示" @click="notice = null">×</button></div>

    <main v-if="tab === 'home'" class="page">
      <div class="page-head"><div><p class="eyebrow">工作台概览</p><h1>项目与任务</h1><p class="sub">当前版本仅开放项目档案与只读环境识别，任务执行尚未开放。</p></div></div>
      <section v-if="loading" class="panel state">正在读取项目档案…</section>
      <section v-else-if="!current" class="empty panel"><div class="empty-icon">＋</div><h2>还没有登记本地项目</h2><p>登记可信 Git 仓库后，SoloForge 会只读识别分支、环境与建议检查命令。不会运行仓库脚本或安装依赖。</p><button class="primary" :disabled="busy" @click="openCreate">登记第一个项目</button></section>
      <template v-else>
        <section class="summary-grid">
          <article class="panel hero"><div class="panel-title"><span>当前项目</span><span class="badge">档案 v{{ current.configVersion }}</span></div><h2>{{ current.name }}</h2><code class="path">{{ current.path }}</code><div class="meta-row"><span>基线 <code>{{ shortSha(current.git.headSha) }}</code></span><span>分支 <code>{{ current.git.branch ?? 'detached HEAD' }}</code></span><span class="dot" :class="current.git.dirty ? 'warn' : 'ok'"></span>{{ current.git.dirty ? `${current.git.changedFileCount} 个未提交变更` : '工作区干净' }}</div><button @click="manageCurrent">管理项目档案</button></article>
          <article class="panel"><div class="panel-title"><span>接入状态</span><span class="badge ok">已登记</span></div><dl class="facts"><dt>技术栈</dt><dd>{{ current.environment.techStack.join(' · ') || '未知' }}</dd><dt>包管理器</dt><dd><code>{{ current.environment.packageManager }}</code></dd><dt>执行边界</dt><dd>仅档案登记，真实执行未授权</dd></dl></article>
          <article class="panel"><div class="panel-title"><span>验证命令建议</span><span class="badge">待确认</span></div><ul class="command-list"><li><span>类型检查</span><code>{{ current.commands.typecheck ?? current.suggestedCommands.typecheck ?? '未配置' }}</code></li><li><span>测试</span><code>{{ current.commands.test ?? current.suggestedCommands.test ?? '未配置' }}</code></li><li><span>构建</span><code>{{ current.commands.build ?? current.suggestedCommands.build ?? '未配置' }}</code></li></ul></article>
        </section>
        <section class="panel unavailable"><div><p class="eyebrow">下一阶段</p><h2>任务与真实执行尚未开放</h2><p>V03-A1 只提供项目管理与基础设施。固定样例与真实仓库执行仍是两个独立授权边界；本页面不会创建任务或启动模型。</p></div><button disabled>创建任务（尚未开放）</button></section>
      </template>
    </main>

    <main v-else-if="tab === 'projects'" class="page">
      <div class="page-head"><div><p class="eyebrow">项目档案</p><h1>本地 Git 项目</h1><p class="sub">只读取清单、锁文件、版本声明与 Git 状态；不执行脚本、不安装依赖。</p></div><button class="primary" :disabled="busy" @click="openCreate">＋ 登记项目</button></div>
      <section v-if="showCreate" class="panel create-panel"><div class="panel-title"><h2>登记可信本地仓库</h2><button aria-label="关闭登记" @click="closeCreate">×</button></div>
        <div class="form-row"><label for="repo-path">本地仓库路径</label><div class="inline"><input id="repo-path" v-model="createForm.path" :disabled="busy" placeholder="/absolute/path/to/repo" autocomplete="off" @input="onCreatePathInput" @keyup.enter="inspectRepo" /><button :disabled="busy || inspecting || !createForm.path.trim()" @click="inspectRepo">{{ inspecting ? '检查中…' : '只读检查' }}</button></div><small>路径变化会立即使旧检查与命令确认失效；检查会解析符号链接与尾部分隔符。</small></div>
        <div v-if="inspection" class="inspection"><div class="inspection-head"><span class="dot ok"></span><strong>识别完成</strong><code>{{ inspection.path }}</code></div>
          <dl class="facts compact"><dt>Git</dt><dd><code>{{ inspection.git.branch ?? 'detached HEAD' }}</code> @ <code>{{ shortSha(inspection.git.headSha) }}</code> · {{ inspection.git.emptyRepository ? '空仓库' : inspection.git.dirty ? `脏工作区（${inspection.git.changedFileCount} 项）` : '干净' }}</dd><dt>技术栈</dt><dd>{{ inspection.environment.techStack.join(' · ') }} · <code>{{ inspection.environment.packageManager }}</code></dd><dt>运行时声明</dt><dd><code>{{ inspection.environment.runtime.node ?? '未声明' }}</code></dd></dl>
          <div class="form-row"><label for="project-name">档案名称</label><input id="project-name" v-model="createForm.name" maxlength="120" /></div>
          <fieldset><legend>确认建议命令（仅保存为建议，本轮不会执行）</legend><label v-for="key in (['typecheck','test','build'] as const)" :key="key" class="check" :class="{ disabled: !inspection.suggestedCommands[key] }"><input type="checkbox" v-model="createForm[key]" :disabled="!inspection.suggestedCommands[key]" /> <span>{{ key }}</span> <code>{{ inspection.suggestedCommands[key] ?? '清单中未发现脚本' }}</code></label></fieldset>
          <div class="two-col"><div class="form-row"><label for="allowed">允许修改范围（每行一个）</label><textarea id="allowed" v-model="createForm.allowedPaths" rows="3" placeholder="src/feature.ts"></textarea></div><div class="form-row"><label for="forbidden">额外禁止路径（每行一个）</label><textarea id="forbidden" v-model="createForm.forbiddenPaths" rows="3" placeholder="secrets/"></textarea></div></div>
          <div class="form-row"><label for="notes">备注</label><textarea id="notes" v-model="createForm.notes" rows="2" maxlength="1000"></textarea></div>
          <div class="hard-note"><strong>硬性限制</strong><span>禁止向仓库外发送内容 · 禁止自动安装依赖 · 禁止执行仓库脚本 · 保护 <code>.git/**</code>、<code>.env*</code> 与密钥文件</span></div>
          <div class="actions"><button @click="closeCreate">取消</button><button class="primary" :disabled="busy || inspecting || createForm.path.trim() !== inspection.path" @click="saveProject">保存档案并切换</button></div>
        </div></section>

      <div v-if="loading" class="panel state">正在读取项目…</div>
      <section v-else-if="projects.length === 0" class="empty panel"><h2>暂无项目</h2><p>点击“登记项目”开始。</p></section>
      <div v-else class="workspace-split"><aside class="project-list" aria-label="项目列表"><button v-for="p in projects" :key="p.id" class="project-item" :class="{ selected: p.id === selectedId }" @click="selectProjectItem(p.id)"><span class="item-top"><strong>{{ p.name }}</strong><span v-if="p.id === currentId" class="badge ok">当前</span></span><code>{{ p.path }}</code><span class="item-meta"><span class="dot" :class="p.git.dirty ? 'warn' : 'ok'"></span>{{ p.git.branch ?? 'detached' }} @ {{ shortSha(p.git.headSha) }}</span></button></aside>
        <section v-if="selected" class="panel detail"><div class="detail-head"><div><p class="eyebrow">项目详情</p><h2>{{ selected.name }}</h2><code class="path">{{ selected.path }}</code></div><div class="actions"><button v-if="selected.id !== currentId" :disabled="busy" @click="selectCurrent">设为当前</button><button :disabled="busy" @click="refreshProject()">重新只读检查</button><button @click="beginEdit(selected)">编辑</button><button class="danger" @click="beginRemove(selected)">移除</button></div></div>
          <div v-if="removingSelected && removeTarget" class="confirm" role="alertdialog" aria-labelledby="remove-title"><h3 id="remove-title">移除“{{ selected.name }}”？</h3><p>只删除 SoloForge 中的项目登记，不会删除或修改真实仓库 <code>{{ selected.path }}</code>。已有历史任务的证据引用不会被删除。确认绑定配置版本 v{{ removeTarget.configVersion }}。</p><div class="actions"><button @click="cancelRemove">取消</button><button class="danger solid" :disabled="busy" @click="removeProject">确认移除登记</button></div></div>
          <form v-if="editingSelected && editTarget" class="edit-form" @submit.prevent="saveEdit"><div class="form-row"><label for="edit-name">档案名称</label><input id="edit-name" v-model="editForm.name" maxlength="120" required /></div><fieldset><legend>已确认验证命令（仅保存，不执行）</legend><div class="three-col"><div class="form-row"><label for="edit-typecheck">类型检查</label><input id="edit-typecheck" v-model="editForm.typecheck" maxlength="256" /></div><div class="form-row"><label for="edit-test">测试</label><input id="edit-test" v-model="editForm.test" maxlength="256" /></div><div class="form-row"><label for="edit-build">构建</label><input id="edit-build" v-model="editForm.build" maxlength="256" /></div></div></fieldset><div class="two-col"><div class="form-row"><label for="edit-allowed">允许修改范围</label><textarea id="edit-allowed" v-model="editForm.allowedPaths" rows="2"></textarea></div><div class="form-row"><label for="edit-forbidden">额外禁止路径</label><textarea id="edit-forbidden" v-model="editForm.forbiddenPaths" rows="2"></textarea></div></div><div class="form-row"><label for="edit-notes">备注</label><textarea id="edit-notes" v-model="editForm.notes" rows="2" maxlength="1000"></textarea></div>
          <div v-if="editConflict" class="conflict-note" role="alert"><strong>配置版本已变化</strong><span>草稿仍保留在表单中，但不会覆盖较新的项目配置。请重新载入最新配置（会放弃草稿）后再编辑。</span><button type="button" :disabled="busy" @click="reloadEditLatest">重新载入最新配置（放弃草稿）</button></div>
          <div class="actions"><button type="button" @click="cancelEdit">取消</button><button class="primary" type="submit" :disabled="busy || editConflict">保存修改</button></div></form>
          <template v-else><div class="status-strip"><span class="dot" :class="selected.git.dirty ? 'warn' : 'ok'"></span><strong>{{ selected.git.dirty ? '存在未提交修改' : '工作区干净' }}</strong><span v-if="selected.git.dirty">SoloForge 不会清理、切换分支或重置，请先在外部仓库处理。</span></div>
            <dl class="facts detail-facts"><dt>Git 根目录</dt><dd><code>{{ selected.git.rootPath }}</code></dd><dt>当前分支</dt><dd><code>{{ selected.git.branch ?? 'detached HEAD' }}</code></dd><dt>基线 SHA</dt><dd><code>{{ selected.git.headSha ?? '空仓库，尚无提交' }}</code></dd><dt>工作区</dt><dd>{{ selected.git.emptyRepository ? '空仓库' : selected.git.dirty ? `脏 · ${selected.git.changedFileCount} 项变更（已暂存 ${selected.git.stagedCount}、未暂存 ${selected.git.unstagedCount}、未跟踪 ${selected.git.untrackedCount}）` : '干净' }}<ul v-if="selected.git.changedFiles.length" class="changed"><li v-for="entry in changedEntriesFor(selected.git).slice(0,12)" :key="entry.rawStatus + ':' + entry.path + ':' + (entry.originalPath ?? '')"><code class="xy-status">{{ entry.rawStatus }}</code><code>{{ entry.path }}</code><span v-if="entry.originalPath" class="rename-from">← <code>{{ entry.originalPath }}</code></span></li></ul></dd><dt>技术栈</dt><dd>{{ selected.environment.techStack.join(' · ') || '未知，可人工补充备注' }}</dd><dt>包管理器 / 锁文件</dt><dd><code>{{ selected.environment.packageManager }}</code> · {{ selected.environment.lockfiles.join(', ') || '未发现锁文件' }}</dd><dt>运行时声明</dt><dd><code>{{ selected.environment.runtime.node ?? '未声明' }}</code><span v-if="selected.environment.runtime.packageManager"> · packageManager <code>{{ selected.environment.runtime.packageManager }}</code></span></dd><dt>确认的检查命令</dt><dd><code>{{ selected.commands.typecheck ?? '—' }}</code> · <code>{{ selected.commands.test ?? '—' }}</code> · <code>{{ selected.commands.build ?? '—' }}</code><small>仅为保存的配置，V03-A1 不执行。</small></dd><dt>允许修改范围</dt><dd><code>{{ selected.allowedPaths.join(' · ') || '未设置为可写' }}</code></dd><dt>禁止路径</dt><dd><code>{{ selected.forbiddenPaths.join(' · ') || '仅硬性保护范围' }}</code></dd><dt>数据外发</dt><dd>禁止（硬性限制不可扩大）</dd><dt>备注</dt><dd>{{ selected.notes ?? '未填写' }}</dd><dt>配置版本</dt><dd>v{{ selected.configVersion }} · 更新于 {{ dateText(selected.updatedAt) }}</dd></dl></template>
        </section></div>
    </main>

    <main v-else class="page"><div class="page-head"><div><p class="eyebrow">角色设置</p><h1>四个协作角色</h1></div></div><section class="panel unavailable"><div><h2>角色配置将在 V03-A2 开放</h2><p>本阶段不保存模型、连接或凭据，也不触发任何真实预检。V02 的严格跨模型规则保持不变。</p></div><button disabled>配置角色（尚未开放）</button></section><div class="role-grid"><article v-for="role in ['设计 Designer','测试 Tester','开发 Developer','验收 Reviewer']" :key="role" class="panel role-card"><span class="badge">尚未开放</span><h3>{{ role }}</h3><p>角色组合、工具、连接、模型与核验状态将在后续阶段接入。</p></article></div></main>
    <footer><span>SoloForge v0.1.0 · V03-A1 本地基础设施</span><span>仅监听 127.0.0.1 · 同源会话保护 · 不执行仓库内容</span></footer>
  </div>
</template>
