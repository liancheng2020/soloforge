<script setup lang="ts">
import { computed, reactive, ref, watch } from "vue";
import { ApiRequestError, apiRequest } from "../workbenchApi";
import { ROLE_LABELS, ROLE_ORDER, TOOL_LABELS, type AgentRole, type ConfigurationBundle, type ConnectionView, type IndependencePolicy, type RoleConfig, type RolePolicyView, type RoleTemplate } from "../configurationTypes";
import RoleConfigFields from "./RoleConfigFields.vue";

const props = defineProps<{
  connections: ConnectionView[];
  templates: RoleTemplate[];
  rolePolicies: RolePolicyView[];
  tools: ConfigurationBundle["enums"]["tools"];
}>();
const emit = defineEmits<{ changed: [] }>();

const selectedId = ref<string | null>(props.templates[0]?.id ?? null);
const mode = ref<"view" | "create">("view");
const busy = ref(false);
const error = ref<string | null>(null);
const notice = ref<string | null>(null);
const conflict = ref(false);
const deleteTarget = ref<RoleTemplate | null>(null);
const metaEditing = ref(false);
const metaName = ref("");
const metaDescription = ref("");
const metaPolicy = ref<IndependencePolicy>("strict_cross_model");
const metaVersion = ref(0);
const editRole = ref<AgentRole | null>(null);
const editRoleDraft = ref<RoleConfig | null>(null);
const editRoleVersion = ref(0);
const createForm = reactive({
  name: "", description: "", independencePolicy: "strict_cross_model" as IndependencePolicy,
  roles: {} as Record<AgentRole, RoleConfig>,
});

const selected = computed(() => props.templates.find((template) => template.id === selectedId.value) ?? null);
const editingConnectionCurrent = computed(() => {
  const draft = editRoleDraft.value;
  if (draft === null) return null;
  return props.connections.find((connection) => connection.id === draft.connectionId) ?? null;
});

function policyFor(role: AgentRole): RolePolicyView {
  return props.rolePolicies.find((policy) => policy.role === role) ?? props.rolePolicies[0]!;
}
function clearMessages(): void { error.value = null; notice.value = null; conflict.value = false; }
function cloneJson<T>(value: T): T { return JSON.parse(JSON.stringify(value)) as T; }
function fail(e: unknown): void {
  error.value = e instanceof Error ? e.message : "角色模板操作失败";
  notice.value = null;
  conflict.value = e instanceof ApiRequestError && e.code === "config_version_conflict";
}
function reloadAfterConflict(): void { clearMessages(); metaEditing.value = false; editRole.value = null; editRoleDraft.value = null; emit("changed"); }
function defaultRole(role: AgentRole): RoleConfig {
  const policy = policyFor(role);
  const protocol = role === "developer" ? "anthropic_messages_compatible" : "openai_responses_compatible";
  const connection = props.connections.find((item) => item.protocol === protocol) ?? props.connections[0];
  return {
    toolKind: role === "developer" ? "claude_code_cli" : "codex_cli",
    connectionId: connection?.id ?? "", connectionVersion: connection?.configVersion ?? 0,
    requestedModel: "", expectedModelFamily: null, strictModelVerification: true,
    timeoutMs: 60_000, maxLaunches: 1, permissionMode: policy.defaultPermissionMode,
    allowedTools: [...policy.defaultAllowedTools],
  };
}
function openCreate(): void {
  if (props.connections.length === 0) return;
  clearMessages();
  mode.value = "create";
  editRole.value = null;
  editRoleDraft.value = null;
  metaEditing.value = false;
  createForm.name = ""; createForm.description = ""; createForm.independencePolicy = "strict_cross_model";
  for (const role of ROLE_ORDER) createForm.roles[role] = defaultRole(role);
}
function cancelCreate(): void { mode.value = "view"; clearMessages(); }
function selectTemplate(id: string): void {
  if (busy.value) return;
  selectedId.value = id;
  clearMessages();
  metaEditing.value = false;
  editRole.value = null;
  editRoleDraft.value = null;
  deleteTarget.value = null;
}
function beginMetaEdit(template: RoleTemplate): void {
  clearMessages(); editRole.value = null; editRoleDraft.value = null; deleteTarget.value = null;
  metaName.value = template.name; metaDescription.value = template.description ?? ""; metaPolicy.value = template.independencePolicy; metaVersion.value = template.configVersion;
  metaEditing.value = true;
}
async function saveMeta(): Promise<void> {
  const template = selected.value;
  if (template === null || busy.value) return;
  busy.value = true; clearMessages();
  const targetId = template.id; const targetVersion = metaVersion.value;
  try {
    await apiRequest<{ template: RoleTemplate }>(`/api/configuration/templates/${targetId}`, {
      method: "PATCH",
      body: JSON.stringify({ expectedConfigVersion: targetVersion, name: metaName.value, description: metaDescription.value || null, independencePolicy: metaPolicy.value }),
    });
    if (selectedId.value === targetId) { metaEditing.value = false; notice.value = "模板设置已保存。"; }
    emit("changed");
  } catch (e) { fail(e); } finally { busy.value = false; }
}
function beginRoleEdit(template: RoleTemplate, role: AgentRole): void {
  clearMessages(); metaEditing.value = false; deleteTarget.value = null;
  editRole.value = role;
  editRoleDraft.value = cloneJson(template.roles[role]);
  editRoleVersion.value = template.configVersion;
}
function cancelRoleEdit(): void { editRole.value = null; editRoleDraft.value = null; }
async function saveRole(): Promise<void> {
  const template = selected.value; const role = editRole.value; const draft = editRoleDraft.value;
  if (template === null || role === null || draft === null || busy.value) return;
  const connection = props.connections.find((item) => item.id === draft.connectionId);
  const payload: RoleConfig = {
    ...draft,
    requestedModel: draft.requestedModel.trim(),
    expectedModelFamily: draft.expectedModelFamily?.trim() || null,
    connectionVersion: connection?.configVersion ?? draft.connectionVersion,
  };
  busy.value = true; clearMessages();
  const targetId = template.id; const targetVersion = editRoleVersion.value;
  try {
    await apiRequest<{ template: RoleTemplate }>(`/api/configuration/templates/${targetId}/roles/${role}`, {
      method: "PATCH",
      body: JSON.stringify({ expectedConfigVersion: targetVersion, ...payload }),
    });
    if (selectedId.value === targetId && editRole.value === role) { cancelRoleEdit(); notice.value = `${ROLE_LABELS[role]} 配置已保存；其他三个角色未改变。`; }
    emit("changed");
  } catch (e) { fail(e); } finally { busy.value = false; }
}
async function createTemplate(): Promise<void> {
  if (busy.value) return;
  busy.value = true; clearMessages();
  try {
    const normalizedRoles = Object.fromEntries(ROLE_ORDER.map((role) => {
      const value = createForm.roles[role];
      return [role, { ...value, connectionVersion: props.connections.find((connection) => connection.id === value.connectionId)?.configVersion ?? value.connectionVersion }];
    })) as Record<AgentRole, RoleConfig>;
    const result = await apiRequest<{ template: RoleTemplate }>("/api/configuration/templates", {
      method: "POST",
      body: JSON.stringify({ name: createForm.name, description: createForm.description || null, independencePolicy: createForm.independencePolicy, roles: normalizedRoles }),
    });
    mode.value = "view"; selectedId.value = result.template.id; notice.value = "四角色模板已保存；实际模型与连接仍未核验。"; emit("changed");
  } catch (e) { fail(e); } finally { busy.value = false; }
}
function requestDelete(template: RoleTemplate): void { clearMessages(); deleteTarget.value = template; }
async function confirmDelete(): Promise<void> {
  const target = deleteTarget.value;
  if (target === null || busy.value) return;
  busy.value = true; clearMessages();
  try {
    await apiRequest(`/api/configuration/templates/${target.id}?expectedConfigVersion=${String(target.configVersion)}`, { method: "DELETE" });
    deleteTarget.value = null; notice.value = "模板已删除。"; emit("changed");
  } catch (e) { deleteTarget.value = null; fail(e); } finally { busy.value = false; }
}
function connectionLabel(id: string, version: number): string {
  const connection = props.connections.find((item) => item.id === id);
  if (connection === undefined) return `缺失连接 ${id}`;
  return `${connection.name}${connection.configVersion !== version ? ` · 引用 v${version} 已过期（当前 v${connection.configVersion}）` : ` · v${version}`}`;
}

watch(() => props.templates, (templates) => {
  if (selectedId.value === null || !templates.some((template) => template.id === selectedId.value)) {
    selectedId.value = templates[0]?.id ?? null;
    editRole.value = null;
    editRoleDraft.value = null;
    metaEditing.value = false;
  }
}, { deep: true });
</script>

<template>
  <section class="template-manager">
    <div class="section-head"><div><p class="eyebrow">个人四角色模板</p><h2>工具、连接与模型分离</h2><p class="sub">每个角色独立配置；切换一个角色不会隐式修改其他角色。配置可合法保存，但实际模型仍保持未核验。</p></div><button class="primary" :disabled="busy || connections.length === 0" @click="openCreate">＋ 新建模板</button></div>
    <div v-if="connections.length === 0" class="inline-banner warn">请先在“连接管理”中保存至少一个连接。</div>
    <div v-if="error" class="inline-banner error" role="alert"><span>{{ error }}</span><button v-if="conflict" @click="reloadAfterConflict">重新载入最新模板</button></div>
    <div v-if="notice" class="inline-banner ok" role="status">{{ notice }}</div>

    <form v-if="mode === 'create'" class="panel create-template" @submit.prevent="createTemplate">
      <div class="panel-title"><h3>新建四角色模板</h3><button type="button" aria-label="取消新建模板" @click="cancelCreate">×</button></div>
      <div class="template-meta">
        <div class="form-row"><label for="template-name">模板名称</label><input id="template-name" v-model="createForm.name" maxlength="80" required /></div>
        <div class="form-row"><label for="template-policy">独立性策略</label><select id="template-policy" v-model="createForm.independencePolicy"><option value="strict_cross_model">strict_cross_model（严格）</option><option value="independent_session">independent_session（独立会话）</option></select></div>
        <div class="form-row wide"><label for="template-description">说明</label><input id="template-description" v-model="createForm.description" maxlength="500" /></div>
      </div>
      <div class="role-create-grid">
        <article v-for="role in ROLE_ORDER" :key="role" class="role-create-card">
          <div class="role-title"><h4>{{ ROLE_LABELS[role] }}</h4><span v-if="policyFor(role).dedicatedV02Only" class="badge">仅 V02 专用入口</span></div>
          <RoleConfigFields v-model="createForm.roles[role]" :role="role" :connections="connections" :policy="policyFor(role)" :tools="tools" :id-prefix="`create-${role}`" />
        </article>
      </div>
      <div class="actions"><button type="button" :disabled="busy" @click="cancelCreate">取消</button><button class="primary" type="submit" :disabled="busy">{{ busy ? '保存中…' : '保存四角色模板' }}</button></div>
    </form>

    <template v-else>
      <section v-if="templates.length === 0" class="panel empty"><h3>还没有个人模板</h3><p>保存一个四角色模板后，可跨项目复用并在项目详情中设置项目级覆盖。</p><button class="primary" :disabled="connections.length === 0" @click="openCreate">新建第一个模板</button></section>
      <div v-else class="template-layout">
        <aside class="template-list" aria-label="个人模板列表"><button v-for="template in templates" :key="template.id" class="template-item" :class="{ selected: template.id === selectedId }" :disabled="busy" @click="selectTemplate(template.id)"><strong>{{ template.name }}</strong><span>v{{ template.configVersion }} · {{ template.independencePolicy }}</span></button></aside>
        <section v-if="selected" class="template-detail">
          <div class="panel template-head">
            <template v-if="!metaEditing"><div><div class="title-row"><h3>{{ selected.name }}</h3><span class="badge">v{{ selected.configVersion }}</span><span class="status-tag unverified">{{ selected.independencePolicy }}</span></div><p class="sub">{{ selected.description || '未填写说明' }}</p></div><div class="actions"><button :disabled="busy" @click="beginMetaEdit(selected)">编辑模板信息</button><button v-if="!deleteTarget" class="danger" :disabled="busy" @click="requestDelete(selected)">删除</button></div></template>
            <form v-else class="meta-form" @submit.prevent="saveMeta"><div class="meta-grid"><div class="form-row"><label for="edit-template-name">模板名称</label><input id="edit-template-name" v-model="metaName" maxlength="80" required /></div><div class="form-row"><label for="edit-template-policy">独立性策略</label><select id="edit-template-policy" v-model="metaPolicy"><option value="strict_cross_model">strict_cross_model</option><option value="independent_session">independent_session</option></select></div><div class="form-row wide"><label for="edit-template-description">说明</label><input id="edit-template-description" v-model="metaDescription" maxlength="500" /></div></div><div class="actions"><button type="button" @click="metaEditing = false">取消</button><button class="primary" type="submit" :disabled="busy">保存模板信息</button></div></form>
            <div v-if="deleteTarget?.id === selected.id" class="confirm" role="alertdialog"><p>确认删除模板“{{ selected.name }}”？被项目绑定时服务端会拒绝删除并列出引用。</p><div class="actions"><button @click="deleteTarget = null">取消</button><button class="danger solid" :disabled="busy" @click="confirmDelete">确认删除模板</button></div></div>
          </div>
          <div class="role-overview-grid">
            <article v-for="role in ROLE_ORDER" :key="role" class="panel role-overview">
              <div class="role-title"><div><h4>{{ ROLE_LABELS[role] }}</h4><span v-if="role === 'tester'" class="badge">独立性单独展示</span></div><button :disabled="busy" @click="beginRoleEdit(selected, role)">编辑此角色</button></div>
              <dl><dt>执行工具</dt><dd><code>{{ TOOL_LABELS[selected!.roles[role].toolKind] ?? selected!.roles[role].toolKind }}</code></dd><dt>连接</dt><dd :class="{ stale: connections.find((item) => item.id === selected!.roles[role].connectionId)?.configVersion !== selected!.roles[role].connectionVersion }">{{ connectionLabel(selected!.roles[role].connectionId, selected!.roles[role].connectionVersion) }}</dd><dt>请求模型</dt><dd><code>{{ selected!.roles[role].requestedModel }}</code></dd><dt>预期家族</dt><dd>{{ selected!.roles[role].expectedModelFamily ?? '未设置' }} · 实际模型未核验</dd><dt>权限</dt><dd><code>{{ selected!.roles[role].permissionMode }}</code> · {{ selected!.roles[role].allowedTools.join(', ') }}</dd><dt>限制</dt><dd>{{ selected!.roles[role].timeoutMs }}ms · 最多 {{ selected!.roles[role].maxLaunches }} 次</dd><dt>计费</dt><dd>{{ connections.find((item) => item.id === selected!.roles[role].connectionId)?.billingMode ?? '连接缺失' }}</dd></dl>
              <form v-if="editRole === role && editRoleDraft" class="inline-role-editor" @submit.prevent="saveRole"><div v-if="editingConnectionCurrent && editingConnectionCurrent.configVersion !== editRoleDraft.connectionVersion" class="stale-note">连接已由 v{{ editRoleDraft.connectionVersion }} 更新为 v{{ editingConnectionCurrent.configVersion }}；保存此角色将显式确认当前版本并重新启用检查。</div><RoleConfigFields v-model="editRoleDraft" :role="role" :connections="connections" :policy="policyFor(role)" :tools="tools" :id-prefix="`edit-${role}`" /><div class="actions"><button type="button" @click="cancelRoleEdit">取消</button><button class="primary" type="submit" :disabled="busy">保存此角色</button></div></form>
            </article>
          </div>
        </section>
      </div>
    </template>
  </section>
</template>

<style scoped>
.template-manager{display:grid;gap:14px}.section-head{display:flex;justify-content:space-between;gap:16px;align-items:flex-start}.section-head h2{margin:0}.inline-banner{padding:10px 12px;border-radius:7px;font-size:12px;display:flex;gap:10px;align-items:center;flex-wrap:wrap}.inline-banner.error{background:#fff0ef;color:#8e1c14;border:1px solid #efc0ba}.inline-banner.ok{background:#eaf7ef;color:#075e3a;border:1px solid #b9e1c9}.inline-banner.warn{background:#fff8e8;color:#6d5017;border:1px solid #f1d79f}.template-meta,.meta-grid{display:grid;grid-template-columns:1fr 1fr;gap:0 14px}.wide{grid-column:1/-1}.form-row{display:grid;gap:5px;margin:0 0 10px}.form-row label{font-size:12px;font-weight:650;color:#3d4c63}.form-row input,.form-row select{width:100%;border:1px solid #cbd3df;border-radius:6px;padding:8px 10px;background:#fff;color:#172033;font:inherit}.role-create-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.role-create-card{border:1px solid var(--border);border-radius:8px;padding:14px;background:#fbfcfe}.role-title{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px}.role-title>div{display:flex;gap:7px;align-items:center;flex-wrap:wrap}.role-title h4{margin:0;font-size:14px}.template-layout{display:grid;grid-template-columns:220px minmax(0,1fr);gap:14px;align-items:start}.template-list{display:grid;gap:7px}.template-item{text-align:left;display:grid;gap:3px;padding:10px}.template-item span{font-size:11px;color:var(--muted)}.template-item.selected{border-color:#6f98d9;background:#eff5fd}.template-detail{display:grid;gap:12px;min-width:0}.template-head{display:grid;gap:10px}.title-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.title-row h3{margin:0}.template-head>div:first-child{display:flex;justify-content:space-between;gap:12px;align-items:flex-start}.status-tag{border-radius:999px;padding:2px 7px;font-size:11px;font-weight:650;white-space:nowrap}.status-tag.unverified{background:#fff1d8;color:#7c4d0d}.role-overview-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.role-overview{display:grid;gap:9px}.role-overview dl{display:grid;grid-template-columns:78px minmax(0,1fr);gap:5px 8px;margin:0;font-size:12px}.role-overview dt{color:var(--muted)}.role-overview dd{margin:0;min-width:0;overflow-wrap:anywhere}.role-overview dd.stale{color:#9a4b0c;font-weight:600}.inline-role-editor{border-top:1px solid var(--border);padding-top:10px}.stale-note{background:#fff8e8;border:1px solid #f1d79f;color:#6d5017;padding:8px;border-radius:6px;font-size:12px;margin-bottom:9px}.confirm{border:1px solid #efb6af;background:#fff5f4;padding:11px;border-radius:7px;font-size:12px}.confirm p{margin:0 0 8px;color:#713630}@media(max-width:980px){.template-layout{grid-template-columns:180px minmax(0,1fr)}.role-overview-grid{grid-template-columns:1fr}}@media(max-width:700px){.section-head,.template-head>div:first-child{flex-direction:column}.template-layout{grid-template-columns:1fr}.template-list{grid-template-columns:repeat(auto-fit,minmax(160px,1fr))}.role-create-grid,.template-meta,.meta-grid{grid-template-columns:1fr}.wide{grid-column:auto}}
</style>
