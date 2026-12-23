<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { ApiRequestError, apiRequest } from "../workbenchApi";
import { ROLE_LABELS, ROLE_ORDER, type AgentRole, type ConfigurationBundle, type ProjectRoleBinding, type RoleConfigPatch, type RoleResolution, type RoleTemplate } from "../configurationTypes";
import RoleOverrideFields from "./RoleOverrideFields.vue";

const props = defineProps<{ projectId: string; projectName: string }>();
const bundle = ref<ConfigurationBundle | null>(null);
const binding = ref<ProjectRoleBinding | null>(null);
const selectedTemplateId = ref("");
const loading = ref(true);
const busy = ref(false);
const error = ref<string | null>(null);
const notice = ref<string | null>(null);
const conflict = ref(false);
const editRole = ref<AgentRole | null>(null);
const editOverride = ref<RoleConfigPatch | null>(null);
const resolution = ref<RoleResolution | null>(null);
let requestSequence = 0;

const templates = computed(() => bundle.value?.templates ?? []);
const selectedTemplate = computed(() => templates.value.find((template) => template.id === selectedTemplateId.value) ?? null);
const boundTemplate = computed(() => templates.value.find((template) => template.id === binding.value?.templateId) ?? null);
const bindingStale = computed(() => binding.value !== null && boundTemplate.value !== null && boundTemplate.value.configVersion !== binding.value.templateVersion);
const editPolicy = computed(() => editRole.value === null ? null : bundle.value?.rolePolicies.find((policy) => policy.role === editRole.value) ?? null);
const editBase = computed(() => editRole.value === null ? null : boundTemplate.value?.roles[editRole.value] ?? null);
const editConnectionOptions = computed(() => bundle.value?.connections ?? []);

function clearMessages(): void { error.value = null; notice.value = null; conflict.value = false; }
function cloneJson<T>(value: T): T { return JSON.parse(JSON.stringify(value)) as T; }
function fail(e: unknown): void {
  error.value = e instanceof Error ? e.message : "项目角色配置操作失败";
  notice.value = null;
  conflict.value = e instanceof ApiRequestError && e.code === "config_version_conflict";
}
async function load(): Promise<void> {
  const sequence = ++requestSequence;
  error.value = null;
  try {
    const data = await apiRequest<ConfigurationBundle>("/api/configuration");
    if (sequence !== requestSequence) return;
    bundle.value = data;
    const current = data.projectBindings.find((item) => item.projectId === props.projectId) ?? null;
    binding.value = current;
    selectedTemplateId.value = current?.templateId ?? data.templates[0]?.id ?? "";
    editRole.value = null; editOverride.value = null; resolution.value = null;
  } catch (e) { if (sequence === requestSequence) fail(e); }
  finally { if (sequence === requestSequence) loading.value = false; }
}
async function reloadAfterConflict(): Promise<void> { clearMessages(); await load(); }
function effectiveRole(role: AgentRole) {
  const base = boundTemplate.value?.roles[role];
  if (base === undefined) return null;
  return { ...base, ...(binding.value?.roleOverrides[role] ?? {}) };
}
function overrideSummary(role: AgentRole): string {
  const patch = binding.value?.roleOverrides[role];
  if (patch === undefined) return "继承模板";
  const labels: Record<string, string> = {
    toolKind: "工具", connectionId: "连接", requestedModel: "模型", expectedModelFamily: "预期家族",
    strictModelVerification: "严格核验", timeoutMs: "超时", maxLaunches: "启动上限", permissionMode: "权限", allowedTools: "工具白名单",
  };
  return `项目覆盖：${Object.keys(patch).map((key) => labels[key] ?? key).join("、")}`;
}
function beginOverride(role: AgentRole): void {
  clearMessages();
  editRole.value = role;
  editOverride.value = cloneJson(binding.value?.roleOverrides[role] ?? {});
}
function cancelOverride(): void { editRole.value = null; editOverride.value = null; }
async function saveBinding(template: RoleTemplate, overrides: Partial<Record<AgentRole, RoleConfigPatch>>, success: string): Promise<void> {
  if (busy.value) return;
  busy.value = true; clearMessages();
  try {
    const result = await apiRequest<{ binding: ProjectRoleBinding }>(`/api/projects/${props.projectId}/role-config`, {
      method: "PUT",
      body: JSON.stringify({
        expectedConfigVersion: binding.value?.configVersion ?? 0,
        templateId: template.id, templateVersion: template.configVersion, roleOverrides: overrides,
      }),
    });
    binding.value = result.binding;
    resolution.value = null;
    notice.value = success;
    editRole.value = null; editOverride.value = null;
  } catch (e) { fail(e); } finally { busy.value = false; }
}
async function bindTemplate(): Promise<void> {
  const template = selectedTemplate.value;
  if (template === null) { error.value = "请先选择模板。"; return; }
  const keepOverrides = binding.value?.templateId === template.id ? binding.value.roleOverrides : {};
  await saveBinding(template, cloneJson(keepOverrides), "项目默认模板已绑定；只影响当前项目。");
}
async function saveOverride(): Promise<void> {
  const template = boundTemplate.value; const role = editRole.value; const patch = editOverride.value;
  if (template === null || role === null || patch === null) return;
  const next = cloneJson(binding.value?.roleOverrides ?? {});
  if (Object.keys(patch).length === 0) delete next[role];
  else {
    const normalized = cloneJson(patch);
    if (normalized.connectionId !== undefined) {
      const connection = bundle.value?.connections.find((item) => item.id === normalized.connectionId);
      if (connection !== undefined) normalized.connectionVersion = connection.configVersion;
    }
    next[role] = normalized;
  }
  await saveBinding(template, next, `${ROLE_LABELS[role]} 项目覆盖已保存；个人模板与其他项目未改变。`);
}
async function clearOverride(role: AgentRole): Promise<void> {
  const template = boundTemplate.value;
  if (template === null) return;
  const next = cloneJson(binding.value?.roleOverrides ?? {});
  delete next[role];
  await saveBinding(template, next, `${ROLE_LABELS[role]} 已清除项目覆盖，恢复继承模板。`);
}
async function checkProject(): Promise<void> {
  if (busy.value) return;
  busy.value = true; clearMessages();
  const sequence = ++requestSequence;
  try {
    const result = await apiRequest<{ resolution: RoleResolution }>("/api/configuration/resolve", {
      method: "POST", body: JSON.stringify({ projectId: props.projectId }),
    });
    if (sequence === requestSequence) resolution.value = result.resolution;
  } catch (e) { fail(e); } finally { busy.value = false; }
}
watch(() => props.projectId, () => { loading.value = true; void load(); });
onMounted(load);
</script>

<template>
  <section class="project-role-settings panel">
    <div class="panel-title"><div><p class="eyebrow">项目角色配置</p><h3>默认模板、项目覆盖与硬性边界</h3></div><button :disabled="loading || busy" @click="load">重新载入</button></div>
    <div v-if="error" class="inline-banner error" role="alert"><span>{{ error }}</span><button v-if="conflict" @click="reloadAfterConflict">重新载入项目角色配置</button></div>
    <div v-if="notice" class="inline-banner ok" role="status">{{ notice }}</div>
    <div v-if="loading" class="muted-text">正在读取项目角色配置…</div>
    <template v-else-if="bundle">
      <p class="sub">当前项目：{{ projectName }}。项目覆盖只写入当前项目；个人模板与其他项目不受影响。数据外发、禁止路径、依赖安装和仓库脚本限制始终不可覆盖。</p>
      <div v-if="templates.length === 0" class="empty-inline">尚无个人模板，请先到“角色设置 → 个人模板”创建。</div>
      <template v-else>
        <div class="binding-row"><div class="form-row"><label :for="`project-template-${projectId}`">默认个人模板</label><select :id="`project-template-${projectId}`" v-model="selectedTemplateId" :disabled="busy"><option v-for="template in templates" :key="template.id" :value="template.id">{{ template.name }} · v{{ template.configVersion }}</option></select></div><button class="primary" :disabled="busy || selectedTemplate === null" @click="bindTemplate">{{ binding ? '更新项目绑定' : '绑定模板' }}</button></div>
        <div v-if="binding && boundTemplate" class="binding-summary"><span class="badge">绑定 v{{ binding.configVersion }}</span><span>模板 {{ boundTemplate.name }} · v{{ binding.templateVersion }}</span><span v-if="bindingStale" class="stale-text">模板已更新到 v{{ boundTemplate.configVersion }}，当前绑定已失效；请重新绑定当前版本。</span><span v-else class="ok-text">绑定版本当前有效</span></div>
        <div v-else class="binding-summary muted-text">当前项目尚未绑定模板。绑定后可在下方设置单个角色的项目级覆盖。</div>

        <div v-if="binding && boundTemplate" class="project-role-grid">
          <article v-for="role in ROLE_ORDER" :key="role" class="role-row">
            <div class="role-head"><div><strong>{{ ROLE_LABELS[role] }}</strong><span class="badge" :class="{ inherited: binding.roleOverrides[role] === undefined }">{{ binding.roleOverrides[role] === undefined ? '继承模板' : '项目覆盖' }}</span></div><div class="actions"><button :disabled="busy || bindingStale" @click="beginOverride(role)">{{ binding.roleOverrides[role] ? '编辑覆盖' : '设置覆盖' }}</button><button v-if="binding.roleOverrides[role]" :disabled="busy || bindingStale" @click="clearOverride(role)">清除覆盖，恢复继承</button></div></div>
            <div class="role-facts"><code>{{ effectiveRole(role)?.toolKind }}</code><span>·</span><span>{{ bundle.connections.find((item) => item.id === effectiveRole(role)?.connectionId)?.name ?? '连接缺失' }}</span><span>·</span><code>{{ effectiveRole(role)?.requestedModel }}</code><span>·</span><span>{{ effectiveRole(role)?.timeoutMs }}ms</span><span>·</span><span>{{ overrideSummary(role) }}</span></div>
            <form v-if="editRole === role && editOverride && editBase && editPolicy" class="override-editor" @submit.prevent="saveOverride"><RoleOverrideFields v-model="editOverride" :base="editBase" :role="role" :connections="editConnectionOptions" :policy="editPolicy" :tools="bundle.enums.tools" :id-prefix="`project-${projectId}-${role}`" /><div class="actions"><button type="button" @click="cancelOverride">取消</button><button class="primary" type="submit" :disabled="busy">保存项目覆盖</button></div></form>
          </article>
        </div>

        <div class="project-check-row"><button :disabled="busy || !binding" @click="checkProject">检查当前项目生效配置</button><span class="muted-text">只做离线检查，不启动角色，也不授予执行权限。</span></div>
        <section v-if="resolution" class="project-resolution">
          <div class="result-summary"><span class="status-tag" :class="resolution.checks.configurationValid ? 'valid' : 'invalid'">配置{{ resolution.checks.configurationValid ? '结构有效' : '存在阻塞' }}</span><span class="status-tag unverified">连接未探测</span><span class="status-tag unverified">实际模型未核验</span><span class="status-tag unverified">执行未授权</span></div>
          <div class="resolution-grid"><div v-for="role in ROLE_ORDER" :key="role" class="resolution-role"><strong>{{ ROLE_LABELS[role] }}</strong><span>{{ resolution.roles[role].display.requestedModel }} · {{ resolution.roles[role].display.connectionName }}</span><small>模型来源：{{ resolution.roles[role].sources.requestedModel }} · 连接来源：{{ resolution.roles[role].sources.connectionId }} · 实际模型未核验</small></div></div>
          <ul v-if="resolution.checks.blockers.length > 0" class="blockers"><li v-for="item in resolution.checks.blockers" :key="item">{{ item }}</li></ul>
          <p class="muted-text">独立性：{{ resolution.independencePolicy }} · {{ resolution.independence.report.passed ? resolution.independence.report.effectiveLevel : '被阻断' }}。Tester 独立性：{{ resolution.testerIndependence.separateSessionHome ? '隔离目录无冲突' : '目录冲突' }}，实际模型{{ resolution.testerIndependence.modelVerified ? '有核验事实' : '未核验' }}。</p>
        </section>
      </template>
    </template>
  </section>
</template>

<style scoped>
.project-role-settings{display:grid;gap:11px;margin-top:14px}.panel-title h3{margin:0}.panel-title>div{display:grid;gap:2px}.inline-banner{padding:9px 11px;border-radius:7px;font-size:12px;display:flex;gap:10px;align-items:center;flex-wrap:wrap}.inline-banner.error{background:#fff0ef;color:#8e1c14;border:1px solid #efc0ba}.inline-banner.ok{background:#eaf7ef;color:#075e3a;border:1px solid #b9e1c9}.muted-text{color:var(--muted);font-size:12px}.empty-inline{padding:12px;border:1px dashed var(--border);border-radius:7px;color:var(--muted);font-size:12px}.binding-row{display:flex;gap:9px;align-items:flex-end;flex-wrap:wrap}.form-row{display:grid;gap:4px;margin:0;min-width:260px}.form-row label{font-size:12px;font-weight:650;color:#3d4c63}.form-row select{width:100%;border:1px solid #cbd3df;border-radius:6px;padding:7px 9px;background:#fff;color:#172033;font:inherit}.binding-summary{display:flex;gap:8px;align-items:center;flex-wrap:wrap;font-size:12px;padding:8px 10px;background:#f6f8fb;border-radius:6px}.stale-text{color:#9a4b0c;font-weight:600}.ok-text{color:#16794f}.project-role-grid{display:grid;gap:8px}.role-row{border:1px solid var(--border);border-radius:7px;padding:10px;display:grid;gap:7px}.role-head{display:flex;justify-content:space-between;gap:10px;align-items:center;flex-wrap:wrap}.role-head>div:first-child{display:flex;gap:7px;align-items:center}.badge.inherited{background:#edf0f5;color:#536079}.role-facts{display:flex;gap:6px;align-items:center;flex-wrap:wrap;font-size:12px;color:#4c5b72}.override-editor{border-top:1px solid var(--border);padding-top:9px}.project-check-row{display:flex;gap:9px;align-items:center;flex-wrap:wrap}.project-resolution{display:grid;gap:8px;border-top:1px solid var(--border);padding-top:10px}.result-summary{display:flex;gap:6px;flex-wrap:wrap}.status-tag{font-size:11px;padding:2px 7px;border-radius:999px;font-weight:650}.status-tag.valid{background:#e8f6ee;color:#16794f}.status-tag.invalid{background:#fff0ef;color:#b42318}.status-tag.unverified{background:#fff1d8;color:#7c4d0d}.resolution-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:7px}.resolution-role{display:grid;gap:2px;padding:7px 8px;background:#f6f8fb;border-radius:6px;font-size:12px}.resolution-role small{color:var(--muted)}.blockers{margin:0;padding-left:18px;color:#8e1c14;font-size:12px}@media(max-width:700px){.form-row{min-width:0;width:100%}.resolution-grid{grid-template-columns:1fr}.role-head{align-items:flex-start}}
</style>
