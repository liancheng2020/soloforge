<script setup lang="ts">
import { reactive, ref } from "vue";
import { ApiRequestError, apiRequest } from "../workbenchApi";
import type { ConfigurationBundle, ConnectionDraft, ConnectionView } from "../configurationTypes";

const props = defineProps<{ connections: ConnectionView[]; enums: ConfigurationBundle["enums"] }>();
const emit = defineEmits<{ changed: [] }>();

function emptyDraft(): ConnectionDraft {
  return {
    name: "", provider: "openai_direct", protocol: "openai_responses_compatible", baseUrl: "", baseUrlEnvVar: "",
    authType: "account_session_home_env", credentialEnvVar: "", sessionHomeEnvVar: "", billingMode: "subscription_quota",
    viaGateway: false, gatewayName: "", declaredUpstream: "",
  };
}
const draft = reactive<ConnectionDraft>(emptyDraft());
const showForm = ref(false);
const editingId = ref<string | null>(null);
const editingVersion = ref<number | null>(null);
const editingReferences = ref<ConnectionView["references"]>([]);
const busy = ref(false);
const error = ref<string | null>(null);
const notice = ref<string | null>(null);
const conflict = ref(false);
const deleteTarget = ref<ConnectionView | null>(null);

function clearMessages(): void { error.value = null; notice.value = null; conflict.value = false; }
function resetForm(): void {
  Object.assign(draft, emptyDraft());
  editingId.value = null;
  editingVersion.value = null;
  editingReferences.value = [];
  showForm.value = false;
}
function openCreate(): void { clearMessages(); resetForm(); showForm.value = true; }
function openEdit(connection: ConnectionView): void {
  clearMessages();
  Object.assign(draft, {
    name: connection.name, provider: connection.provider, protocol: connection.protocol,
    baseUrl: connection.baseUrl ?? "", baseUrlEnvVar: connection.baseUrlEnvVar ?? "", authType: connection.authType,
    credentialEnvVar: connection.credentialEnvVar ?? "", sessionHomeEnvVar: connection.sessionHomeEnvVar ?? "",
    billingMode: connection.billingMode, viaGateway: connection.viaGateway,
    gatewayName: connection.gatewayName ?? "", declaredUpstream: connection.declaredUpstream ?? "",
  });
  editingId.value = connection.id;
  editingVersion.value = connection.configVersion;
  editingReferences.value = connection.references;
  showForm.value = true;
}
function closeForm(): void { resetForm(); }
function fail(e: unknown): void {
  error.value = e instanceof Error ? e.message : "连接操作失败";
  notice.value = null;
  conflict.value = e instanceof ApiRequestError && e.code === "config_version_conflict";
}
function reloadAfterConflict(): void { clearMessages(); resetForm(); emit("changed"); }
function authHint(): string {
  if (draft.authType === "account_session_home_env") return "隔离账号目录环境变量名（不是目录或会话内容）";
  if (draft.authType === "api_key_env" || draft.authType === "auth_token_env") return "凭据环境变量名（不填写密钥值）";
  return "无需凭据引用";
}
async function saveConnection(): Promise<void> {
  if (busy.value) return;
  clearMessages();
  busy.value = true;
  const payload = {
    name: draft.name, provider: draft.provider, protocol: draft.protocol,
    baseUrl: draft.baseUrl.trim() || null, baseUrlEnvVar: draft.baseUrlEnvVar.trim() || null,
    authType: draft.authType,
    credentialEnvVar: draft.authType === "api_key_env" || draft.authType === "auth_token_env" ? draft.credentialEnvVar.trim() || null : null,
    sessionHomeEnvVar: draft.authType === "account_session_home_env" ? draft.sessionHomeEnvVar.trim() || null : null,
    providerConfig: null,
    billingMode: draft.billingMode, viaGateway: draft.viaGateway,
    gatewayName: draft.viaGateway ? draft.gatewayName.trim() || null : null,
    declaredUpstream: draft.declaredUpstream.trim() || null,
    ...(editingVersion.value !== null ? { expectedConfigVersion: editingVersion.value } : {}),
  };
  try {
    if (editingId.value === null) {
      await apiRequest<{ connection: ConnectionView }>("/api/configuration/connections", { method: "POST", body: JSON.stringify(payload) });
      notice.value = "连接已保存；配置结构有效，但真实连接与模型仍未探测。";
    } else {
      const result = await apiRequest<{ connection: ConnectionView; affectedReferences: ConnectionView["references"] }>(`/api/configuration/connections/${editingId.value}`, { method: "PATCH", body: JSON.stringify(payload) });
      notice.value = result.affectedReferences.length > 0
        ? `连接已更新；${String(result.affectedReferences.length)} 处引用已失效，需要重新确认角色连接版本。`
        : "连接已更新；检查状态已重置为未核验。";
    }
    resetForm();
    emit("changed");
  } catch (e) { fail(e); } finally { busy.value = false; }
}
function requestDelete(connection: ConnectionView): void { clearMessages(); deleteTarget.value = connection; }
async function confirmDelete(): Promise<void> {
  const target = deleteTarget.value;
  if (target === null || busy.value) return;
  busy.value = true;
  clearMessages();
  try {
    await apiRequest(`/api/configuration/connections/${target.id}?expectedConfigVersion=${String(target.configVersion)}`, { method: "DELETE" });
    deleteTarget.value = null;
    notice.value = "连接已删除。";
    emit("changed");
  } catch (e) { deleteTarget.value = null; fail(e); } finally { busy.value = false; }
}
</script>

<template>
  <section class="connection-manager">
    <div class="section-head"><div><p class="eyebrow">可复用连接</p><h2>模型与认证引用</h2><p class="sub">只保存环境变量名和隔离账号目录引用，不读取、不展示、不保存密钥值。</p></div><button class="primary" :disabled="busy" @click="openCreate">＋ 新增连接</button></div>
    <div v-if="error" class="inline-banner error" role="alert"><span>{{ error }}</span><button v-if="conflict" @click="reloadAfterConflict">重新载入连接列表</button></div>
    <div v-if="notice" class="inline-banner ok" role="status">{{ notice }}</div>

    <form v-if="showForm" class="panel config-form" @submit.prevent="saveConnection">
      <div class="panel-title"><h3>{{ editingId ? '编辑连接' : '新增连接' }}</h3><button type="button" aria-label="关闭连接表单" @click="closeForm">×</button></div>
      <div v-if="editingId && editingReferences.length > 0" class="impact-note" role="status"><strong>影响范围</strong><span>该连接被以下位置引用；保存后这些角色会显示连接版本失效，必须重新确认：</span><ul><li v-for="ref in editingReferences" :key="`${ref.kind}-${ref.templateId}-${ref.role}-${ref.projectId ?? ''}`">{{ ref.templateName }} · {{ ref.role }}<template v-if="ref.projectName"> · {{ ref.projectName }}</template></li></ul></div>
      <div class="connection-grid">
        <div class="form-row"><label for="connection-name">连接名称</label><input id="connection-name" v-model="draft.name" maxlength="80" required /></div>
        <div class="form-row"><label for="connection-provider">服务提供商</label><select id="connection-provider" v-model="draft.provider"><option v-for="value in enums.connectionProviders" :key="value" :value="value">{{ value }}</option></select></div>
        <div class="form-row"><label for="connection-protocol">协议</label><select id="connection-protocol" v-model="draft.protocol"><option v-for="value in enums.connectionProtocols" :key="value" :value="value">{{ value }}</option></select></div>
        <div class="form-row"><label for="connection-auth">认证方式</label><select id="connection-auth" v-model="draft.authType"><option v-for="value in enums.connectionAuthTypes" :key="value" :value="value">{{ value }}</option></select></div>
        <div class="form-row"><label for="connection-base-env">API 入口环境变量名</label><input id="connection-base-env" v-model="draft.baseUrlEnvVar" placeholder="如 SOLOFORGE_GEMINI_BASE_URL" autocomplete="off" /><small>与固定 URL 二选一；推荐只保存引用。</small></div>
        <div class="form-row"><label for="connection-base-url">固定 API 入口 URL</label><input id="connection-base-url" v-model="draft.baseUrl" placeholder="可留空；如 https://api.example.com/v1" autocomplete="off" /><small>仅允许不含账号密码、查询参数（?）和 fragment（#）的基础 HTTP(S) 入口；优先使用环境变量引用。</small></div>
        <div class="form-row"><label for="connection-credential">凭据环境变量名</label><input id="connection-credential" v-model="draft.credentialEnvVar" :disabled="draft.authType !== 'api_key_env' && draft.authType !== 'auth_token_env'" :placeholder="authHint()" autocomplete="off" /><small>{{ authHint() }}</small></div>
        <div class="form-row"><label for="connection-session-home">隔离账号目录环境变量名</label><input id="connection-session-home" v-model="draft.sessionHomeEnvVar" :disabled="draft.authType !== 'account_session_home_env'" placeholder="如 SOLOFORGE_DESIGNER_CODEX_HOME" autocomplete="off" /><small>这里只保存变量名，不读取目录内容或登录文件。</small></div>
        <div class="form-row"><label for="connection-billing">计费方式</label><select id="connection-billing" v-model="draft.billingMode"><option v-for="value in enums.billingModes" :key="value" :value="value">{{ value }}</option></select></div>
        <div class="form-row"><label for="connection-gateway-name">网关名称</label><input id="connection-gateway-name" v-model="draft.gatewayName" :disabled="!draft.viaGateway" maxlength="120" placeholder="仅经网关填写" /></div>
        <div class="form-row"><label for="connection-upstream">声明上游</label><input id="connection-upstream" v-model="draft.declaredUpstream" maxlength="120" placeholder="仅作声明，不是核验证据" /></div>
        <label class="check gateway-check"><input v-model="draft.viaGateway" type="checkbox" /><span>经兼容网关</span><small>直连时不要勾选；账号订阅不能经网关。</small></label>
      </div>
      <div class="privacy-note">只提交结构配置和环境变量名。浏览器、SQLite、日志与快照均不会接收 API Key、Token、Cookie 或账号会话内容。</div>
      <div class="actions"><button type="button" @click="closeForm">取消</button><button class="primary" type="submit" :disabled="busy">{{ busy ? '保存中…' : '保存连接' }}</button></div>
    </form>

    <section v-if="connections.length === 0" class="panel empty"><h3>还没有模型连接</h3><p>先登记账号订阅、官方 API 或兼容网关的连接引用，再把它们分配给四个角色。</p><button class="primary" @click="openCreate">新增第一个连接</button></section>
    <div v-else class="connection-list">
      <article v-for="connection in connections" :key="connection.id" class="panel connection-card">
        <div class="card-head"><div><h3>{{ connection.name }}</h3><code class="version">v{{ connection.configVersion }}</code></div><span class="status-tag unverified">连接未核验</span></div>
        <dl><dt>提供商</dt><dd><code>{{ connection.provider }}</code></dd><dt>协议 / 认证</dt><dd><code>{{ connection.protocol }}</code> · <code>{{ connection.authType }}</code></dd><dt>入口引用</dt><dd><code>{{ connection.baseUrlEnvVar ?? connection.baseUrl ?? '默认/无' }}</code></dd><dt>凭据引用</dt><dd><code>{{ connection.credentialEnvVar ?? connection.sessionHomeEnvVar ?? '无' }}</code></dd><dt>计费</dt><dd><code>{{ connection.billingMode }}</code>{{ connection.viaGateway ? ' · 经网关' : ' · 直连' }}</dd><dt>引用</dt><dd v-if="connection.references.length > 0"><span v-for="ref in connection.references" :key="`${ref.templateId}-${ref.role}-${ref.projectId ?? ''}`" class="ref-chip">{{ ref.templateName }} · {{ ref.role }}{{ ref.projectName ? ` · ${ref.projectName}` : '' }}</span></dd><dd v-else>未被引用</dd></dl>
        <p class="verification-line">配置检查：{{ connection.configurationValid ? '结构有效' : '存在错误' }} · 真实连接可用性：未探测</p>
        <div class="actions"><button :disabled="busy" @click="openEdit(connection)">编辑</button><button v-if="connection.references.length === 0" class="danger" :disabled="busy" @click="requestDelete(connection)">删除</button><button v-else disabled>被引用，不可删除</button></div>
        <div v-if="deleteTarget?.id === connection.id" class="confirm" role="alertdialog"><p>确认删除连接“{{ connection.name }}”？不会删除任何本机账号或配置文件。</p><div class="actions"><button @click="deleteTarget = null">取消</button><button class="danger solid" :disabled="busy" @click="confirmDelete">确认删除</button></div></div>
      </article>
    </div>
  </section>
</template>

<style scoped>
.connection-manager,.connection-list{display:grid;gap:14px}.section-head{display:flex;justify-content:space-between;gap:16px;align-items:flex-start}.section-head h2{margin:0}.inline-banner{padding:10px 12px;border-radius:7px;font-size:12px;display:flex;gap:10px;align-items:center;flex-wrap:wrap}.inline-banner.error{background:#fff0ef;color:#8e1c14;border:1px solid #efc0ba}.inline-banner.ok{background:#eaf7ef;color:#075e3a;border:1px solid #b9e1c9}.config-form{padding:16px}.connection-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:0 14px}.form-row{display:grid;gap:5px;margin:0 0 11px}.form-row label{font-size:12px;font-weight:650;color:#3d4c63}.form-row input,.form-row select{width:100%;border:1px solid #cbd3df;border-radius:6px;padding:8px 10px;background:#fff;color:#172033;font:inherit}.form-row input:disabled{background:#eef1f5;color:#778398}.form-row small{color:var(--muted);font-size:11px;line-height:1.35}.privacy-note,.impact-note{padding:10px 12px;border-radius:7px;font-size:12px;line-height:1.5;margin:4px 0 12px}.privacy-note{background:#eff4fa;color:#415671}.impact-note{background:#fff8e8;border:1px solid #f1d79f;color:#6d5017}.impact-note ul{margin:4px 0 0;padding-left:18px}.connection-card{display:grid;gap:10px}.card-head{display:flex;justify-content:space-between;gap:10px;align-items:center}.card-head>div{display:flex;gap:8px;align-items:center;min-width:0}.card-head h3{margin:0;overflow-wrap:anywhere}.version{color:var(--muted);font-size:11px}.status-tag{font-size:11px;padding:2px 7px;border-radius:999px;font-weight:650;white-space:nowrap}.status-tag.unverified{background:#fff1d8;color:#7c4d0d}.connection-card dl{display:grid;grid-template-columns:95px minmax(0,1fr);gap:5px 10px;margin:0;font-size:12px}.connection-card dt{color:var(--muted)}.connection-card dd{margin:0;min-width:0;overflow-wrap:anywhere}.ref-chip{display:inline-block;background:#eef2f8;border-radius:4px;padding:2px 5px;margin:0 4px 4px 0;font-size:11px}.verification-line{margin:0;color:var(--muted);font-size:12px}.check{display:flex;align-items:center;gap:6px;font-size:12px}.check input{width:auto}.gateway-check{align-self:start;padding-top:23px}.confirm{border:1px solid #efb6af;background:#fff5f4;padding:11px;border-radius:7px;font-size:12px}.confirm p{margin:0 0 8px;color:#713630}@media(max-width:980px){.connection-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}@media(max-width:700px){.section-head{flex-direction:column}.connection-grid{grid-template-columns:1fr}.gateway-check{padding-top:0;margin-bottom:10px}}
</style>
