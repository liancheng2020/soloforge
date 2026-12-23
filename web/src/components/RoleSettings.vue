<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { apiRequest } from "../workbenchApi";
import { ROLE_LABELS, ROLE_ORDER, TOOL_LABELS, type ConfigurationBundle } from "../configurationTypes";
import ConnectionManager from "./ConnectionManager.vue";
import TemplateManager from "./TemplateManager.vue";
import EffectivePreview from "./EffectivePreview.vue";

type Section = "overview" | "connections" | "templates" | "preview";
const section = ref<Section>("overview");
const bundle = ref<ConfigurationBundle | null>(null);
const loading = ref(true);
const error = ref<string | null>(null);
const overviewTemplateId = ref<string>("");
let requestSequence = 0;

const overviewTemplate = computed(() => bundle.value?.templates.find((template) => template.id === overviewTemplateId.value) ?? null);

async function loadBundle(): Promise<void> {
  const sequence = ++requestSequence;
  error.value = null;
  try {
    const result = await apiRequest<ConfigurationBundle>("/api/configuration");
    if (sequence !== requestSequence) return;
    bundle.value = result;
    if (!result.templates.some((template) => template.id === overviewTemplateId.value)) {
      overviewTemplateId.value = result.templates[0]?.id ?? "";
    }
  } catch (e) {
    if (sequence === requestSequence) error.value = e instanceof Error ? e.message : "无法读取角色配置";
  } finally {
    if (sequence === requestSequence) loading.value = false;
  }
}
function connectionFor(templateRoleConnectionId: string): ConfigurationBundle["connections"][number] | null {
  return bundle.value?.connections.find((connection) => connection.id === templateRoleConnectionId) ?? null;
}
watch(() => bundle.value?.templates, (templates) => {
  if (templates !== undefined && !templates.some((template) => template.id === overviewTemplateId.value)) {
    overviewTemplateId.value = templates[0]?.id ?? "";
  }
}, { deep: true });
onMounted(loadBundle);
</script>

<template>
  <div class="role-settings">
    <div class="page-head"><div><p class="eyebrow">角色设置</p><h1>工具、连接与四角色配置</h1><p class="sub">V03-A2 只保存配置、做离线结构检查和冻结快照。连接可用性、实际模型与真实执行均未核验或授权。</p></div><button :disabled="loading" @click="loadBundle">刷新配置</button></div>
    <nav class="subtabs" aria-label="角色设置分区">
      <button :class="{ active: section === 'overview' }" @click="section = 'overview'">角色配置</button>
      <button :class="{ active: section === 'connections' }" @click="section = 'connections'">连接管理 <span v-if="bundle">{{ bundle.connections.length }}</span></button>
      <button :class="{ active: section === 'templates' }" @click="section = 'templates'">个人模板 <span v-if="bundle">{{ bundle.templates.length }}</span></button>
      <button :class="{ active: section === 'preview' }" @click="section = 'preview'">生效预览</button>
    </nav>
    <div v-if="error" class="banner error" role="alert"><strong>配置未加载</strong><span>{{ error }}</span><button @click="error = null">×</button></div>
    <section v-if="loading" class="panel state">正在读取角色配置与连接…</section>
    <template v-else-if="bundle">
      <section v-if="section === 'overview'" class="overview">
        <div class="status-strip"><span class="dot warn"></span><strong>离线配置模式</strong><span>配置合法 ≠ 连接可用 ≠ 可执行 ≠ 实际模型已核验。当前不调用真实 CLI 或模型。</span></div>
        <div v-if="bundle.templates.length === 0" class="panel empty"><h2>还没有四角色模板</h2><p>先创建连接，再保存一个个人四角色模板。模板可被多个项目复用，项目覆盖只影响对应项目。</p><div class="actions center"><button @click="section = 'connections'">管理连接</button><button class="primary" @click="section = 'templates'">新建模板</button></div></div>
        <template v-else>
          <div class="overview-toolbar"><div class="form-row"><label for="overview-template">查看模板</label><select id="overview-template" v-model="overviewTemplateId"><option v-for="template in bundle.templates" :key="template.id" :value="template.id">{{ template.name }} · v{{ template.configVersion }} · {{ template.independencePolicy }}</option></select></div><button @click="section = 'templates'">编辑四角色模板</button><button class="primary" @click="section = 'preview'">检查并预览生效配置</button></div>
          <div v-if="overviewTemplate" class="overview-grid">
            <article v-for="role in ROLE_ORDER" :key="role" class="panel role-card">
              <div class="card-title"><div><p class="eyebrow">{{ role }}</p><h2>{{ ROLE_LABELS[role] }}</h2></div><span class="status-tag unverified">实际模型未核验</span></div>
              <dl><dt>执行工具</dt><dd><code>{{ TOOL_LABELS[overviewTemplate.roles[role].toolKind] ?? overviewTemplate.roles[role].toolKind }}</code></dd><dt>连接</dt><dd>{{ connectionFor(overviewTemplate.roles[role].connectionId)?.name ?? '连接缺失' }} <small v-if="connectionFor(overviewTemplate.roles[role].connectionId)?.configVersion !== overviewTemplate.roles[role].connectionVersion">引用 v{{ overviewTemplate.roles[role].connectionVersion }} 已过期</small></dd><dt>请求模型</dt><dd><code>{{ overviewTemplate.roles[role].requestedModel }}</code></dd><dt>预期家族</dt><dd>{{ overviewTemplate.roles[role].expectedModelFamily ?? '未设置' }}</dd><dt>权限</dt><dd><code>{{ overviewTemplate.roles[role].permissionMode }}</code> · {{ overviewTemplate.roles[role].allowedTools.join(', ') }}</dd><dt>计费来源</dt><dd>{{ connectionFor(overviewTemplate.roles[role].connectionId)?.billingMode ?? '不可用' }}</dd><dt>核验</dt><dd>配置已保存 · 连接未探测 · 实际模型未核验</dd></dl>
              <p v-if="role === 'tester'" class="role-note">Tester 仅保留 V02 专用四角色边界，独立模型与目录检查在生效预览中单列。</p>
            </article>
          </div>
        </template>
      </section>
      <ConnectionManager v-else-if="section === 'connections'" :connections="bundle.connections" :enums="bundle.enums" @changed="loadBundle" />
      <TemplateManager v-else-if="section === 'templates'" :connections="bundle.connections" :templates="bundle.templates" :role-policies="bundle.rolePolicies" :tools="bundle.enums.tools" @changed="loadBundle" />
      <EffectivePreview v-else :connections="bundle.connections" :templates="bundle.templates" :project-bindings="bundle.projectBindings" :projects="bundle.projects" :role-policies="bundle.rolePolicies" :tools="bundle.enums.tools" :snapshots="bundle.snapshots" :invalid-snapshots="bundle.invalidSnapshots" @changed="loadBundle" />
    </template>
  </div>
</template>

<style scoped>
.role-settings{display:grid;gap:14px}.subtabs{display:flex;gap:6px;border-bottom:1px solid var(--border);margin-bottom:4px;overflow-x:auto}.subtabs button{border:0;border-bottom:2px solid transparent;border-radius:0;background:transparent;padding:9px 13px;white-space:nowrap;color:var(--muted)}.subtabs button.active{color:var(--accent);border-bottom-color:var(--accent);font-weight:700}.subtabs button span{display:inline-block;background:#edf0f5;border-radius:999px;padding:0 6px;margin-left:4px;font-size:10px}.overview{display:grid;gap:14px}.overview-toolbar{display:flex;gap:9px;align-items:flex-end;flex-wrap:wrap}.overview-toolbar .form-row{display:grid;gap:4px;margin:0;min-width:260px}.overview-toolbar label{font-size:12px;font-weight:650;color:#3d4c63}.overview-toolbar select{width:100%;border:1px solid #cbd3df;border-radius:6px;padding:8px 10px;background:#fff;color:#172033;font:inherit}.overview-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.role-card{display:grid;gap:9px}.card-title{display:flex;justify-content:space-between;gap:10px;align-items:flex-start}.card-title h2{margin:0}.status-tag{font-size:11px;padding:2px 7px;border-radius:999px;font-weight:650;white-space:nowrap}.status-tag.unverified{background:#fff1d8;color:#7c4d0d}.role-card dl{display:grid;grid-template-columns:82px minmax(0,1fr);gap:5px 8px;margin:0;font-size:12px}.role-card dt{color:var(--muted)}.role-card dd{margin:0;min-width:0;overflow-wrap:anywhere}.role-card dd small{display:block;color:#9a4b0c}.role-note{margin:0;padding:8px;background:#eff4fa;border-radius:6px;color:#4c5c73;font-size:12px}.empty .actions.center{justify-content:center}@media(max-width:980px){.overview-grid{grid-template-columns:1fr}}@media(max-width:700px){.overview-toolbar{align-items:stretch;flex-direction:column}.overview-toolbar .form-row{min-width:0}}
.subtabs{order:0;width:auto;height:auto}
@media(max-width:700px){.subtabs{flex-wrap:wrap;overflow-x:visible}.subtabs button{padding:8px 10px}}
</style>
