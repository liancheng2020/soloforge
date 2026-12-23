<script setup lang="ts">
import { computed } from "vue";
import { ROLE_LABELS, TOOL_LABELS, type AgentRole, type ConnectionView, type RoleConfig, type RolePolicyView, type ToolKind } from "../configurationTypes";

const props = defineProps<{
  modelValue: RoleConfig;
  role: AgentRole;
  connections: ConnectionView[];
  policy: RolePolicyView;
  tools: ToolKind[];
  idPrefix: string;
}>();
const emit = defineEmits<{ "update:modelValue": [value: RoleConfig] }>();

const selectedConnection = computed(() => props.connections.find((item) => item.id === props.modelValue.connectionId) ?? null);
const referenceStale = computed(() => selectedConnection.value !== null && selectedConnection.value.configVersion !== props.modelValue.connectionVersion);

function update(patch: Partial<RoleConfig>): void {
  emit("update:modelValue", { ...props.modelValue, ...patch });
}
function selectConnection(id: string): void {
  const connection = props.connections.find((item) => item.id === id);
  if (connection !== undefined) update({ connectionId: connection.id, connectionVersion: connection.configVersion });
}
function toggleTool(tool: string): void {
  const current = props.modelValue.allowedTools;
  const next = current.includes(tool) ? current.filter((item) => item !== tool) : [...current, tool];
  if (next.length === 0) return;
  update({ allowedTools: next });
}
</script>

<template>
  <div class="role-fields">
    <div class="field-grid">
      <div class="form-row">
        <label :for="`${idPrefix}-tool`">执行工具</label>
        <select :id="`${idPrefix}-tool`" :value="modelValue.toolKind" @change="update({ toolKind: ($event.target as HTMLSelectElement).value as ToolKind })">
          <option v-for="tool in tools" :key="tool" :value="tool">{{ TOOL_LABELS[tool] ?? tool }}</option>
        </select>
      </div>
      <div class="form-row">
        <label :for="`${idPrefix}-connection`">连接</label>
        <select :id="`${idPrefix}-connection`" :value="modelValue.connectionId" :disabled="connections.length === 0" @change="selectConnection(($event.target as HTMLSelectElement).value)">
          <option v-if="connections.length === 0" value="">请先创建连接</option>
          <option v-for="connection in connections" :key="connection.id" :value="connection.id">
            {{ connection.name }} · {{ connection.provider }} · v{{ connection.configVersion }}
          </option>
        </select>
        <small v-if="referenceStale" class="warn-text">当前引用 v{{ modelValue.connectionVersion }}，连接已更新为 v{{ selectedConnection?.configVersion }}；重新选择并保存该角色后生效。</small>
        <small v-else-if="selectedConnection" class="muted-text">{{ selectedConnection.protocol }} · {{ selectedConnection.authType }} · 连接可用性未核验</small>
      </div>
      <div class="form-row">
        <label :for="`${idPrefix}-model`">请求模型</label>
        <input :id="`${idPrefix}-model`" :value="modelValue.requestedModel" maxlength="128" placeholder="模型别名或具体 ID" @input="update({ requestedModel: ($event.target as HTMLInputElement).value })" />
      </div>
      <div class="form-row">
        <label :for="`${idPrefix}-family`">预期模型家族</label>
        <input :id="`${idPrefix}-family`" :value="modelValue.expectedModelFamily ?? ''" maxlength="64" placeholder="如 gemini / openai / deepseek" @input="update({ expectedModelFamily: ($event.target as HTMLInputElement).value.trim() || null })" />
      </div>
      <div class="form-row">
        <label :for="`${idPrefix}-timeout`">单阶段超时（毫秒）</label>
        <input :id="`${idPrefix}-timeout`" type="number" min="1000" max="900000" step="1000" :value="modelValue.timeoutMs" @input="update({ timeoutMs: Number(($event.target as HTMLInputElement).value) })" />
      </div>
      <div class="form-row">
        <label :for="`${idPrefix}-launches`">角色启动上限</label>
        <input :id="`${idPrefix}-launches`" type="number" min="1" max="4" step="1" :value="modelValue.maxLaunches" @input="update({ maxLaunches: Number(($event.target as HTMLInputElement).value) })" />
      </div>
      <div class="form-row">
        <label :for="`${idPrefix}-permission`">权限模式</label>
        <select :id="`${idPrefix}-permission`" :value="modelValue.permissionMode" @change="update({ permissionMode: ($event.target as HTMLSelectElement).value as RoleConfig['permissionMode'] })">
          <option v-for="mode in policy.allowedPermissionModes" :key="mode" :value="mode">{{ mode }}</option>
        </select>
        <small class="muted-text">{{ ROLE_LABELS[role] }} · {{ policy.description }}</small>
      </div>
    </div>
    <fieldset class="toolset">
      <legend>允许工具（仅限角色权限矩阵）</legend>
      <label v-for="tool in policy.allowedTools" :key="tool" class="check">
        <input type="checkbox" :checked="modelValue.allowedTools.includes(tool)" @change="toggleTool(tool)" />
        <span>{{ tool }}</span>
      </label>
    </fieldset>
    <label class="check strict-check">
      <input type="checkbox" :checked="modelValue.strictModelVerification" @change="update({ strictModelVerification: ($event.target as HTMLInputElement).checked })" />
      <span>要求严格模型核验</span>
      <small>只约束未来真实执行；本轮离线检查不会将请求模型或预期家族当作实际核验证据。</small>
    </label>
  </div>
</template>

<style scoped>
.role-fields{display:grid;gap:10px}.field-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 14px}.form-row{display:grid;gap:5px;margin:0 0 10px}.form-row label,.toolset legend{font-size:12px;font-weight:650;color:#3d4c63}.form-row select,.form-row input{width:100%;border:1px solid #cbd3df;border-radius:6px;padding:8px 10px;background:#fff;color:#172033;font:inherit}.form-row small{color:var(--muted);line-height:1.4}.warn-text{color:#8a5311!important}.muted-text{color:var(--muted)}.toolset{border:0;padding:0;margin:0}.check{display:flex;align-items:center;gap:8px;font-size:12px;padding:4px 0}.check input{width:auto}.check span{font-weight:600}.strict-check{align-items:flex-start;border-top:1px solid var(--border);padding-top:9px}.strict-check small{color:var(--muted);font-weight:400}.toolset .check{display:inline-flex;margin-right:16px}@media(max-width:700px){.field-grid{grid-template-columns:1fr}}
</style>
