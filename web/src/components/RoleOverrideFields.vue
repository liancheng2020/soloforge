<script setup lang="ts">
import { computed } from "vue";
import { ROLE_LABELS, type AgentRole, type ConnectionView, type RoleConfig, type RoleConfigPatch, type RolePolicyView, type ToolKind } from "../configurationTypes";

const props = defineProps<{
  modelValue: RoleConfigPatch;
  base: RoleConfig;
  role: AgentRole;
  connections: ConnectionView[];
  policy: RolePolicyView;
  tools: ToolKind[];
  idPrefix: string;
}>();
const emit = defineEmits<{ "update:modelValue": [value: RoleConfigPatch] }>();

const selectedConnection = computed(() => props.connections.find((item) => item.id === (props.modelValue.connectionId ?? props.base.connectionId)) ?? null);
const staleOverrideConnection = computed(() => props.modelValue.connectionId !== undefined && selectedConnection.value !== null && selectedConnection.value.configVersion !== props.modelValue.connectionVersion);

function setField<K extends keyof RoleConfigPatch>(key: K, value: RoleConfigPatch[K]): void {
  emit("update:modelValue", { ...props.modelValue, [key]: value });
}
function clearField(key: keyof RoleConfigPatch): void {
  const next: Record<string, unknown> = { ...props.modelValue };
  delete next[key];
  emit("update:modelValue", next as RoleConfigPatch);
}
function selectConnection(value: string): void {
  if (value === "") {
    const next = { ...props.modelValue };
    delete next.connectionId;
    delete next.connectionVersion;
    emit("update:modelValue", next);
    return;
  }
  const connection = props.connections.find((item) => item.id === value);
  if (connection !== undefined) emit("update:modelValue", { ...props.modelValue, connectionId: connection.id, connectionVersion: connection.configVersion });
}
function numberField(key: "timeoutMs" | "maxLaunches", raw: string): void {
  if (raw.trim() === "") clearField(key);
  else setField(key, Number(raw));
}
function toggleTool(tool: string): void {
  const current = props.modelValue.allowedTools ?? props.base.allowedTools;
  const next = current.includes(tool) ? current.filter((item) => item !== tool) : [...current, tool];
  if (next.length > 0) setField("allowedTools", next);
}
</script>

<template>
  <div class="override-fields">
    <p class="override-note">{{ ROLE_LABELS[role] }}：留空或选择“继承”时使用下层配置；只保存被覆盖的字段。</p>
    <div class="field-grid">
      <div class="form-row"><label :for="`${idPrefix}-tool`">执行工具</label><select :id="`${idPrefix}-tool`" :value="modelValue.toolKind ?? ''" @change="($event.target as HTMLSelectElement).value ? setField('toolKind', ($event.target as HTMLSelectElement).value as ToolKind) : clearField('toolKind')"><option value="">继承 · {{ base.toolKind }}</option><option v-for="tool in tools" :key="tool" :value="tool">{{ tool }}</option></select></div>
      <div class="form-row"><label :for="`${idPrefix}-connection`">连接</label><select :id="`${idPrefix}-connection`" :value="modelValue.connectionId ?? ''" @change="selectConnection(($event.target as HTMLSelectElement).value)"><option value="">继承 · {{ selectedConnection?.name ?? base.connectionId }}</option><option v-for="connection in connections" :key="connection.id" :value="connection.id">{{ connection.name }} · v{{ connection.configVersion }}</option></select><small v-if="staleOverrideConnection" class="warn-text">覆盖引用的连接版本已变化，请重新选择当前版本。</small></div>
      <div class="form-row"><label :for="`${idPrefix}-model`">请求模型</label><input :id="`${idPrefix}-model`" :value="modelValue.requestedModel ?? ''" :placeholder="`继承 · ${base.requestedModel}`" @input="($event.target as HTMLInputElement).value.trim() ? setField('requestedModel', ($event.target as HTMLInputElement).value) : clearField('requestedModel')" /></div>
      <div class="form-row"><label :for="`${idPrefix}-family`">预期模型家族</label><input :id="`${idPrefix}-family`" :value="modelValue.expectedModelFamily ?? ''" :placeholder="`继承 · ${base.expectedModelFamily ?? '未设置'}`" @input="($event.target as HTMLInputElement).value.trim() ? setField('expectedModelFamily', ($event.target as HTMLInputElement).value.trim()) : clearField('expectedModelFamily')" /></div>
      <div class="form-row"><label :for="`${idPrefix}-strict`">严格模型核验</label><select :id="`${idPrefix}-strict`" :value="modelValue.strictModelVerification === undefined ? '' : String(modelValue.strictModelVerification)" @change="($event.target as HTMLSelectElement).value === '' ? clearField('strictModelVerification') : setField('strictModelVerification', ($event.target as HTMLSelectElement).value === 'true')"><option value="">继承 · {{ base.strictModelVerification ? '要求' : '不要求' }}</option><option value="true">要求严格核验</option><option value="false">不要求严格核验</option></select></div>
      <div class="form-row"><label :for="`${idPrefix}-permission`">权限模式</label><select :id="`${idPrefix}-permission`" :value="modelValue.permissionMode ?? ''" @change="($event.target as HTMLSelectElement).value ? setField('permissionMode', ($event.target as HTMLSelectElement).value as RoleConfig['permissionMode']) : clearField('permissionMode')"><option value="">继承 · {{ base.permissionMode }}</option><option v-for="mode in policy.allowedPermissionModes" :key="mode" :value="mode">{{ mode }}</option></select></div>
      <div class="form-row"><label :for="`${idPrefix}-timeout`">单阶段超时（毫秒）</label><input :id="`${idPrefix}-timeout`" type="number" min="1000" max="900000" step="1000" :value="modelValue.timeoutMs ?? ''" :placeholder="`继承 · ${base.timeoutMs}`" @input="numberField('timeoutMs', ($event.target as HTMLInputElement).value)" /></div>
      <div class="form-row"><label :for="`${idPrefix}-launches`">角色启动上限</label><input :id="`${idPrefix}-launches`" type="number" min="1" max="4" step="1" :value="modelValue.maxLaunches ?? ''" :placeholder="`继承 · ${base.maxLaunches}`" @input="numberField('maxLaunches', ($event.target as HTMLInputElement).value)" /></div>
    </div>
    <fieldset class="toolset"><legend>工具白名单覆盖</legend><label v-for="tool in policy.allowedTools" :key="tool" class="check"><input type="checkbox" :checked="(modelValue.allowedTools ?? base.allowedTools).includes(tool)" @change="toggleTool(tool)" /><span>{{ tool }}</span></label><button type="button" class="link-button" @click="clearField('allowedTools')">恢复继承（{{ base.allowedTools.join(', ') }}）</button></fieldset>
  </div>
</template>

<style scoped>
.override-fields{display:grid;gap:9px}.override-note{margin:0;color:var(--muted);font-size:12px}.field-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 12px}.form-row{display:grid;gap:4px;margin:0 0 9px}.form-row label,.toolset legend{font-size:12px;font-weight:650;color:#3d4c63}.form-row input,.form-row select{width:100%;border:1px solid #cbd3df;border-radius:6px;padding:7px 9px;background:#fff;color:#172033;font:inherit}.form-row small{color:var(--muted)}.warn-text{color:#8a5311!important}.toolset{border:0;padding:0;margin:0;display:flex;align-items:center;gap:14px;flex-wrap:wrap}.toolset legend{width:100%;margin-bottom:3px}.check{display:inline-flex;align-items:center;gap:5px;font-size:12px}.check input{width:auto}.link-button{border:0;background:transparent;color:var(--accent);padding:2px 4px;font-size:11px}.link-button:hover{text-decoration:underline;background:transparent}@media(max-width:700px){.field-grid{grid-template-columns:1fr}}
</style>
