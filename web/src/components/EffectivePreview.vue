<script setup lang="ts">
import { computed, reactive, ref, watch } from "vue";
import { ApiRequestError, apiRequest } from "../workbenchApi";
import { ROLE_LABELS, ROLE_ORDER, type AgentRole, type ConfigurationSnapshot, type ConnectionView, type IndependencePolicy, type ProjectRoleBinding, type RoleConfig, type RoleConfigPatch, type RolePolicyView, type RoleResolution, type RoleTemplate, type SnapshotIntegrityIssue, type SnapshotSummary, type ToolKind } from "../configurationTypes";
import RoleOverrideFields from "./RoleOverrideFields.vue";

const props = defineProps<{
  connections: ConnectionView[];
  templates: RoleTemplate[];
  projectBindings: ProjectRoleBinding[];
  projects: { id: string; name: string }[];
  rolePolicies: RolePolicyView[];
  tools: ToolKind[];
  snapshots: SnapshotSummary[];
  invalidSnapshots: SnapshotIntegrityIssue[];
}>();
const emit = defineEmits<{ changed: [] }>();

const selectedTemplateId = ref(props.templates[0]?.id ?? "");
const selectedProjectId = ref("");
const policyOverride = ref<"" | IndependencePolicy>("");
const selectedOverrideRole = ref<"" | AgentRole>("");
const singleOverrides = reactive<Partial<Record<AgentRole, RoleConfigPatch>>>({});
const resolution = ref<RoleResolution | null>(null);
const frozen = ref<ConfigurationSnapshot | null>(null);
const busy = ref(false);
const error = ref<string | null>(null);
const notice = ref<string | null>(null);
let requestSequence = 0;

const selectedTemplate = computed(() => props.templates.find((template) => template.id === selectedTemplateId.value) ?? null);
const projectBinding = computed(() => props.projectBindings.find((binding) => binding.projectId === selectedProjectId.value) ?? null);
const overrideBase = computed<RoleConfig | null>(() => {
  const role = selectedOverrideRole.value;
  if (role === "" || selectedTemplate.value === null) return null;
  return { ...selectedTemplate.value.roles[role], ...(projectBinding.value?.roleOverrides[role] ?? {}) };
});
const overridePolicy = computed(() => {
  const role = selectedOverrideRole.value;
  return role === "" ? null : props.rolePolicies.find((policy) => policy.role === role) ?? null;
});
const policyOptions = computed<readonly { value: "" | IndependencePolicy; label: string }[]>(() => {
  const base = selectedTemplate.value?.independencePolicy ?? "strict_cross_model";
  if (base === "strict_cross_model") return [{ value: "", label: "使用模板策略 · strict_cross_model" }];
  return [
    { value: "", label: "使用模板策略 · independent_session" },
    { value: "independent_session", label: "independent_session" },
    { value: "strict_cross_model", label: "收紧为 strict_cross_model" },
  ];
});
const activeOverrideRoles = computed(() => ROLE_ORDER.filter((role) => {
  const value = singleOverrides[role];
  return value !== undefined && Object.keys(value).length > 0;
}));
const contextKey = computed(() => JSON.stringify({
  templates: props.templates.map((item) => [item.id, item.configVersion]),
  connections: props.connections.map((item) => [item.id, item.configVersion]),
  bindings: props.projectBindings.map((item) => [item.projectId, item.configVersion, item.templateId, item.templateVersion]),
  projects: props.projects.map((item) => [item.id, item.name]),
}));

watch(() => props.templates, (templates) => {
  if (!templates.some((template) => template.id === selectedTemplateId.value)) selectedTemplateId.value = templates[0]?.id ?? "";
}, { deep: true });
watch([selectedTemplateId, selectedProjectId], () => {
  invalidatePreview();
  selectedOverrideRole.value = "";
  for (const role of ROLE_ORDER) delete singleOverrides[role];
  policyOverride.value = "";
});
watch(selectedProjectId, (projectId) => {
  if (projectId === "") return;
  const binding = props.projectBindings.find((item) => item.projectId === projectId);
  if (binding !== undefined) selectedTemplateId.value = binding.templateId;
});
watch(contextKey, () => {
  invalidatePreview();
});
watch(policyOverride, () => { invalidatePreview(); });

function invalidatePreview(): void {
  requestSequence += 1;
  resolution.value = null;
  frozen.value = null;
}

function overrideChanged(value: RoleConfigPatch): void {
  const role = selectedOverrideRole.value;
  if (role === "") return;
  if (Object.keys(value).length === 0) delete singleOverrides[role];
  else singleOverrides[role] = value;
  invalidatePreview();
}
function changeOverrideRole(value: string): void {
  const previous = selectedOverrideRole.value;
  const next = ROLE_ORDER.find((role) => role === value) ?? "";
  if (next === "" && previous !== "") {
    delete singleOverrides[previous];
    invalidatePreview();
  }
  selectedOverrideRole.value = next;
}
function clearOverride(role: AgentRole): void {
  if (singleOverrides[role] === undefined) return;
  delete singleOverrides[role];
  invalidatePreview();
}
function clearAllOverrides(): void {
  if (activeOverrideRoles.value.length === 0) return;
  for (const role of ROLE_ORDER) delete singleOverrides[role];
  selectedOverrideRole.value = "";
  invalidatePreview();
}
function overrideSummary(patch: RoleConfigPatch): string {
  const parts: string[] = [];
  if (patch.toolKind !== undefined) parts.push(`工具=${patch.toolKind}`);
  if (patch.connectionId !== undefined) parts.push(`连接=${props.connections.find((item: ConnectionView) => item.id === patch.connectionId)?.name ?? patch.connectionId}`);
  if (patch.requestedModel !== undefined) parts.push(`模型=${patch.requestedModel}`);
  if (patch.expectedModelFamily !== undefined) parts.push(`家族=${patch.expectedModelFamily ?? "未设置"}`);
  if (patch.strictModelVerification !== undefined) parts.push(`严格核验=${patch.strictModelVerification ? "是" : "否"}`);
  if (patch.timeoutMs !== undefined) parts.push(`超时=${String(patch.timeoutMs)}ms`);
  if (patch.maxLaunches !== undefined) parts.push(`启动上限=${String(patch.maxLaunches)}`);
  if (patch.permissionMode !== undefined) parts.push(`权限=${patch.permissionMode}`);
  if (patch.allowedTools !== undefined) parts.push(`工具白名单=${patch.allowedTools.join(",")}`);
  return parts.join(" · ");
}
function requestPayload(): Record<string, unknown> {
  const overrides: Partial<Record<AgentRole, RoleConfigPatch>> = {};
  for (const role of ROLE_ORDER) {
    const value = singleOverrides[role];
    if (value !== undefined && Object.keys(value).length > 0) overrides[role] = value;
  }
  const payload: Record<string, unknown> = {};
  if (selectedProjectId.value !== "") payload["projectId"] = selectedProjectId.value;
  else payload["templateId"] = selectedTemplateId.value;
  if (policyOverride.value !== "") payload["independencePolicy"] = policyOverride.value;
  if (Object.keys(overrides).length > 0) payload["overrides"] = overrides;
  return payload;
}
async function checkConfiguration(): Promise<void> {
  if (busy.value) return;
  if (selectedProjectId.value === "" && selectedTemplateId.value === "") { error.value = "请选择模板或项目。"; return; }
  error.value = null; notice.value = null; frozen.value = null; busy.value = true;
  const sequence = ++requestSequence;
  try {
    const result = await apiRequest<{ resolution: RoleResolution }>("/api/configuration/resolve", { method: "POST", body: JSON.stringify(requestPayload()) });
    if (sequence === requestSequence) resolution.value = result.resolution;
  } catch (e) { if (sequence === requestSequence) error.value = e instanceof Error ? e.message : "配置检查失败"; }
  finally { busy.value = false; }
}
async function freezeSnapshot(): Promise<void> {
  if (busy.value || resolution.value === null || !resolution.value.checks.canFreeze) return;
  error.value = null; notice.value = null; busy.value = true;
  const previewDigest = resolution.value.previewDigest;
  try {
    const result = await apiRequest<{ snapshot: ConfigurationSnapshot }>("/api/configuration/snapshots", {
      method: "POST", body: JSON.stringify({ ...requestPayload(), expectedPreviewDigest: previewDigest }),
    });
    frozen.value = result.snapshot;
    resolution.value = null;
    notice.value = `已冻结不可变快照 ${result.snapshot.id}；未包含密钥或执行授权。`;
    emit("changed");
  } catch (e) {
    if (e instanceof ApiRequestError && e.code === "preview_stale") invalidatePreview();
    error.value = e instanceof Error ? e.message : "快照冻结失败";
  }
  finally { busy.value = false; }
}
function sourceText(source: string): string { return source === "single_override" ? "单次覆盖" : source === "project_override" ? "项目覆盖" : "个人模板"; }
function roleSourceSummary(role: AgentRole): string {
  const item = resolution.value?.roles[role];
  if (item === undefined) return "";
  return `工具:${sourceText(item.sources.toolKind)} · 连接:${sourceText(item.sources.connectionId)} · 模型:${sourceText(item.sources.requestedModel)} · 超时:${sourceText(item.sources.timeoutMs)}`;
}
function dateText(iso: string): string { return new Date(iso).toLocaleString("zh-CN", { hour12: false }); }
function independenceBadgeText(value: RoleResolution): string {
  if (value.independence.configurationPrecheck.sessionHomeConflict) return "配置预检冲突";
  if (!value.independence.executionFacts.observed) return "真实会话未核验";
  return value.independence.report.passed ? "策略条件满足" : "被阻断";
}
function independenceBadgeClass(value: RoleResolution): string {
  if (value.independence.configurationPrecheck.sessionHomeConflict) return "invalid";
  if (!value.independence.executionFacts.observed) return "unverified";
  return value.independence.report.passed ? "valid" : "invalid";
}
</script>

<template>
  <section class="preview-workspace">
    <div class="section-head"><div><p class="eyebrow">生效配置与冻结快照</p><h2>单次覆盖 > 项目覆盖 > 个人模板</h2><p class="sub">这里只展开配置并做离线检查；不会创建任务、启动 CLI 或调用模型。</p></div></div>
    <form class="panel selector-panel" @submit.prevent="checkConfiguration">
      <div class="selector-grid">
        <div class="form-row"><label for="preview-project">目标项目（可选）</label><select id="preview-project" v-model="selectedProjectId" :disabled="busy"><option value="">不绑定项目 · 仅检查模板</option><option v-for="project in projects" :key="project.id" :value="project.id">{{ project.name }}{{ projectBindings.some((item) => item.projectId === project.id) ? '' : '（未绑定模板）' }}</option></select></div>
        <div class="form-row"><label for="preview-template">个人模板</label><select id="preview-template" v-model="selectedTemplateId" :disabled="busy || selectedProjectId !== ''"><option v-if="templates.length === 0" value="">尚未保存模板</option><option v-for="template in templates" :key="template.id" :value="template.id">{{ template.name }} · v{{ template.configVersion }}</option></select></div>
        <div class="form-row"><label for="preview-policy">单次独立性策略</label><select id="preview-policy" v-model="policyOverride" :disabled="busy"><option v-for="option in policyOptions" :key="option.value" :value="option.value">{{ option.label }}</option></select><small>不允许把严格策略降级；这里没有“核验通过”开关。</small></div>
        <div class="form-row"><label for="preview-override-role">单次角色覆盖</label><select id="preview-override-role" :value="selectedOverrideRole" :disabled="busy" @change="changeOverrideRole(($event.target as HTMLSelectElement).value)"><option value="">不设置单次覆盖（选择此项会取消上一角色覆盖）</option><option v-for="role in ROLE_ORDER" :key="role" :value="role">{{ ROLE_LABELS[role] }}</option></select><small v-if="selectedProjectId !== ''">项目覆盖会显示在下层，单次覆盖只影响本次检查或快照。</small></div>
      </div>
      <div v-if="activeOverrideRoles.length > 0" class="active-overrides" role="status"><strong>当前生效的单次覆盖</strong><div v-for="role in activeOverrideRoles" :key="role" class="override-chip"><span>{{ ROLE_LABELS[role] }} · {{ overrideSummary(singleOverrides[role] ?? {}) }}</span><button type="button" @click="clearOverride(role)">清除</button></div><button type="button" class="clear-all" @click="clearAllOverrides">清除全部单次覆盖</button></div>
      <div v-if="selectedOverrideRole && overrideBase && overridePolicy" class="override-box"><div class="override-head"><h4>单次覆盖 · {{ ROLE_LABELS[selectedOverrideRole] }}</h4><button type="button" :disabled="singleOverrides[selectedOverrideRole] === undefined" @click="clearOverride(selectedOverrideRole)">清除当前角色单次覆盖</button></div><RoleOverrideFields :model-value="singleOverrides[selectedOverrideRole] ?? {}" :base="overrideBase" :role="selectedOverrideRole" :connections="connections" :policy="overridePolicy" :tools="tools" id-prefix="single-override" @update:model-value="overrideChanged" /></div>
      <div v-if="error" class="inline-banner error" role="alert">{{ error }}</div>
      <div v-if="notice" class="inline-banner ok" role="status">{{ notice }}</div>
      <div class="actions"><button class="primary" type="submit" :disabled="busy || (selectedProjectId === '' && selectedTemplateId === '')">{{ busy ? '检查中…' : '检查配置' }}</button><button type="button" :disabled="busy || resolution === null || !resolution.checks.canFreeze" @click="freezeSnapshot">冻结不可变快照</button></div>
    </form>

    <template v-if="resolution">
      <section class="status-grid">
        <article class="panel status-card"><span>配置合法</span><strong :class="resolution.checks.configurationValid ? 'ok-text' : 'bad-text'">{{ resolution.checks.configurationValid ? '结构有效' : '存在阻塞' }}</strong><small>字段、权限、引用、隔离与兼容性</small></article>
        <article class="panel status-card"><span>连接可用</span><strong class="warn-text">未核验</strong><small>未执行真实连接探测</small></article>
        <article class="panel status-card"><span>真实执行</span><strong class="warn-text">未授权 / 不启动</strong><small>V03-A2 仅冻结配置</small></article>
        <article class="panel status-card"><span>实际模型</span><strong :class="resolution.checks.actualModelsVerified ? 'ok-text' : 'warn-text'">{{ resolution.checks.actualModelsVerified ? '有核验事实' : '未核验' }}</strong><small>不等同于配置合法</small></article>
      </section>

      <section class="role-result-grid">
        <article v-for="role in ROLE_ORDER" :key="role" class="panel role-result" :class="{ invalid: !resolution.roles[role].validation.configurationValid }">
          <div class="result-head"><h3>{{ ROLE_LABELS[role] }}</h3><span class="status-tag" :class="resolution.roles[role].validation.configurationValid ? 'valid' : 'invalid'">{{ resolution.roles[role].validation.configurationValid ? '配置结构有效' : '配置有误' }}</span></div>
          <dl><dt>执行工具</dt><dd><code>{{ resolution.roles[role].display.executionTool }}</code></dd><dt>连接</dt><dd>{{ resolution.roles[role].display.connectionName ?? '连接缺失' }} <small v-if="resolution.roles[role].connection">v{{ resolution.roles[role].connection.pinnedConfigVersion }} · {{ resolution.roles[role].connection.referenceStatus }}</small></dd><dt>请求模型</dt><dd><code>{{ resolution.roles[role].display.requestedModel }}</code></dd><dt>实际模型</dt><dd>{{ resolution.roles[role].display.actualModel ?? '未核验' }} <small v-if="resolution.roles[role].display.actualModelFamily">({{ resolution.roles[role].display.actualModelFamily }})</small></dd><dt>模型家族</dt><dd>预期 {{ resolution.roles[role].display.expectedModelFamily ?? '未设置' }} · 配置推导 {{ resolution.roles[role].display.configuredModelFamily ?? '未知' }} · 实际 {{ resolution.roles[role].display.actualModelFamily ?? '未核验' }}</dd><dt>核验状态</dt><dd><code>{{ resolution.roles[role].display.verificationStatus }}</code><small>{{ resolution.roles[role].display.verificationReason }}</small></dd><dt>计费来源</dt><dd>{{ resolution.roles[role].display.billingMode ?? '不可用' }} <small>{{ resolution.roles[role].display.billingSource }}</small></dd><dt>来源</dt><dd class="source-line">{{ roleSourceSummary(role) }}</dd></dl>
          <ul v-if="resolution.roles[role].validation.errors.length > 0" class="error-list"><li v-for="item in resolution.roles[role].validation.errors" :key="item">{{ item }}</li></ul>
        </article>
      </section>

      <section class="independence-grid">
        <article class="panel independence-card"><div class="result-head"><h3>Developer / Reviewer 独立性</h3><span class="status-tag" :class="independenceBadgeClass(resolution)">{{ independenceBadgeText(resolution) }}</span></div><dl><dt>策略</dt><dd><code>{{ resolution.independencePolicy }}</code></dd><dt>配置预检</dt><dd>独立会话目录配置：{{ resolution.independence.configurationPrecheck.independentSessionConfigurationValid ? '无冲突（配置层）' : '冲突' }}<small>{{ resolution.independence.configurationPrecheck.note }}</small></dd><dt>真实会话事实</dt><dd>{{ resolution.independence.executionFacts.observed ? '观察到会话标识' : '尚未执行 / 无证据' }}<small>{{ resolution.independence.executionFacts.note }}</small></dd><dt>模型报告</dt><dd><code>{{ resolution.independence.report.effectiveLevel }}</code> · {{ resolution.independence.report.passed ? '模型独立性条件满足' : '未通过或未核验' }}</dd><dt>配置模型</dt><dd><code>{{ resolution.independence.configuredDeveloperModel }}</code> / <code>{{ resolution.independence.configuredReviewerModel }}</code></dd><dt>配置家族</dt><dd>{{ resolution.independence.configuredDeveloperFamily ?? '未知' }} / {{ resolution.independence.configuredReviewerFamily ?? '未知' }} · 是否不同 {{ resolution.independence.configuredFamiliesDiffer === null ? '未知' : resolution.independence.configuredFamiliesDiffer ? '是' : '否' }}</dd><dt>实际核验</dt><dd>Developer: {{ resolution.independence.report.developerModelVerified ? `${resolution.independence.report.developerCanonicalFamily ?? '家族未知'}` : '未核验' }} · Reviewer: {{ resolution.independence.report.reviewerModelVerified ? `${resolution.independence.report.reviewerCanonicalFamily ?? '家族未知'}` : '未核验' }}</dd><dt>会话事实</dt><dd>不同会话标识 {{ resolution.independence.report.differentSessions ? '是' : '否' }} · 不同工具 {{ resolution.independence.report.differentTools ? '是' : '否' }}</dd></dl><p class="reason">{{ resolution.independence.report.reason }}</p><p class="muted-text">严格模式只接受可信实际模型证据；请求名称、预期家族、网关回显和声明上游都不会被当作核验证明。配置预检通过不等于真实会话已经独立执行。</p></article>
        <article class="panel independence-card tester-card"><div class="result-head"><h3>Tester 独立性（单列）</h3><span class="status-tag" :class="resolution.testerIndependence.separateSessionHome ? 'valid' : 'invalid'">目录配置{{ resolution.testerIndependence.separateSessionHome ? '无冲突' : '冲突' }}</span></div><dl><dt>请求模型</dt><dd><code>{{ resolution.testerIndependence.configuredModel }}</code> · 配置家族 {{ resolution.testerIndependence.configuredFamily ?? '未知' }}</dd><dt>实际模型</dt><dd>{{ resolution.testerIndependence.actualModel ?? '未核验' }} · 家族 {{ resolution.testerIndependence.actualFamily ?? '未核验' }}</dd><dt>核验状态</dt><dd><code>{{ resolution.testerIndependence.verificationStatus }}</code></dd><dt>真实会话</dt><dd>{{ resolution.testerIndependence.realSessionObserved ? '有注入会话事实' : '未执行 / 无证据' }}</dd><dt>与 Developer</dt><dd>{{ resolution.testerIndependence.sharesDeveloperVerifiedFamily === null ? '无法比较（实际模型未核验）' : resolution.testerIndependence.sharesDeveloperVerifiedFamily ? '已验证为同家族' : '已验证为不同家族' }}</dd></dl><p class="reason">{{ resolution.testerIndependence.note }}</p><p class="muted-text">独立目录仅属配置预检；Tester 的模型与真实会话独立性单独展示，不替代 Developer/Reviewer 判定，且仅保留 V02 专用四角色入口边界。</p></article>
      </section>

      <section class="panel detail-checks"><div class="panel-title"><h3>阻塞原因与提示</h3><span v-if="resolution.project" class="badge">项目 {{ resolution.project.name }} · 绑定 v{{ resolution.project.bindingVersion }}</span></div><ul v-if="resolution.checks.blockers.length > 0" class="blockers"><li v-for="item in resolution.checks.blockers" :key="item">{{ item }}</li></ul><p v-else class="muted-text">没有结构性阻塞。</p><ul v-if="resolution.checks.warnings.length > 0" class="warnings"><li v-for="item in resolution.checks.warnings" :key="item">{{ item }}</li></ul><p v-if="resolution.hardLimits" class="hard-projection">项目默认限制（受控任务另需逐项目授权）：禁止外发 {{ resolution.hardLimits.allowOutboundRepoContent ? '否' : '是' }} · 禁止自动安装依赖 · 禁止执行仓库脚本 · 保护 {{ resolution.hardLimits.protectedPaths.join(', ') }}。角色与单次覆盖不可扩大这些限制。</p></section>
    </template>

    <section class="panel snapshots"><div class="panel-title"><h3>已冻结配置快照</h3><span class="badge">{{ snapshots.length }}</span></div><div v-if="invalidSnapshots.length > 0" class="inline-banner error" role="alert"><strong>完整性校验失败，已阻断读取</strong><span v-for="item in invalidSnapshots" :key="item.snapshotId">{{ item.snapshotId }}（{{ item.reasons.join(', ') }}）</span></div><p v-if="snapshots.length === 0" class="muted-text">尚无有效快照。冻结后的配置与后续模板、连接和项目修改隔离，且不包含密钥或执行授权。</p><div v-else class="snapshot-list"><div v-for="snapshot in snapshots" :key="snapshot.id" class="snapshot-row"><code>{{ snapshot.id }}</code><span>{{ dateText(snapshot.createdAt) }}</span><code class="hash">{{ snapshot.snapshotHash.slice(0, 12) }}…</code><span class="status-tag" :class="snapshot.strictPolicySatisfied ? 'valid' : 'unverified'">{{ snapshot.strictPolicySatisfied ? '跨模型事实满足' : '严格策略未核验' }}</span></div></div><p class="muted-text">快照哈希用于发现本地存储内容损坏或被改写，只证明数据一致性，不等于可信来源签名或上游身份认证。</p></section>
  </section>
</template>

<style scoped>
.active-overrides{display:flex;gap:7px;align-items:center;flex-wrap:wrap;padding:9px 10px;border:1px solid #cfdaea;background:#f3f7fc;border-radius:7px;font-size:12px}.override-chip{display:inline-flex;gap:5px;align-items:center;background:#fff;border:1px solid #d8e0eb;border-radius:999px;padding:2px 4px 2px 8px}.override-chip button{border:0;padding:1px 6px;font-size:11px;color:#9b2c20;background:transparent}.clear-all{margin-left:auto}.override-head{display:flex;justify-content:space-between;gap:8px;align-items:center;flex-wrap:wrap}.override-head h4{margin:0}.override-head button{font-size:11px}
.preview-workspace{display:grid;gap:14px}.section-head h2{margin:0}.selector-panel{display:grid;gap:10px}.selector-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:0 12px}.form-row{display:grid;gap:5px;margin:0 0 8px}.form-row label{font-size:12px;font-weight:650;color:#3d4c63}.form-row input,.form-row select{width:100%;border:1px solid #cbd3df;border-radius:6px;padding:8px 10px;background:#fff;color:#172033;font:inherit}.form-row small,.muted-text{color:var(--muted);font-size:12px;line-height:1.45}.override-box{border:1px solid var(--border);border-radius:8px;background:#fbfcfe;padding:12px}.override-box h4{margin:0 0 7px;font-size:13px}.inline-banner{padding:10px 12px;border-radius:7px;font-size:12px}.inline-banner.error{background:#fff0ef;color:#8e1c14;border:1px solid #efc0ba}.inline-banner.ok{background:#eaf7ef;color:#075e3a;border:1px solid #b9e1c9}.status-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px}.status-card{display:grid;gap:5px}.status-card span{font-size:11px;color:var(--muted);font-weight:650;text-transform:uppercase;letter-spacing:.04em}.status-card strong{font-size:14px}.status-card small{font-size:11px;color:var(--muted)}.ok-text{color:#087443}.bad-text{color:#a62a1d}.warn-text{color:#8a5311}.role-result-grid,.independence-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.role-result.invalid{border-color:#e5b4ae}.result-head{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px}.result-head h3{margin:0}.status-tag{font-size:11px;padding:2px 7px;border-radius:999px;font-weight:650;white-space:nowrap}.status-tag.valid{background:#e8f6ee;color:#16794f}.status-tag.invalid{background:#fff0ef;color:#b42318}.status-tag.unverified{background:#fff1d8;color:#7c4d0d}.role-result dl,.independence-card dl{display:grid;grid-template-columns:76px minmax(0,1fr);gap:5px 8px;margin:0;font-size:12px}.role-result dt,.independence-card dt{color:var(--muted)}.role-result dd,.independence-card dd{margin:0;min-width:0;overflow-wrap:anywhere}.role-result dd small{display:block;color:var(--muted)}.source-line{font-size:11px;color:#4c5b72!important}.error-list,.blockers{margin:8px 0 0;padding-left:18px;color:#8e1c14;font-size:12px}.warnings{margin:6px 0 0;padding-left:18px;color:#7a5b16;font-size:12px}.reason{font-size:12px;line-height:1.5;margin:9px 0 4px;color:#3c4b61}.detail-checks h3{margin:0}.hard-projection{font-size:12px;color:#6d5017;background:#fff8e8;padding:8px;border-radius:6px}.snapshots h3{margin:0}.snapshot-list{display:grid;gap:6px}.snapshot-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap;font-size:11px;padding:7px 8px;background:#f6f8fb;border-radius:6px}.snapshot-row .hash{color:var(--muted)}@media(max-width:980px){.selector-grid,.status-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}@media(max-width:700px){.selector-grid,.status-grid,.role-result-grid,.independence-grid{grid-template-columns:1fr}}
</style>
