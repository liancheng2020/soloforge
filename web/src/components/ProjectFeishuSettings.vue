<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from "vue";
import type {
  FeishuNotificationConfigResponse,
  FeishuNotificationPreflightResponse,
  FeishuPreflightResult,
  FeishuProjectBindingView,
  FeishuRecipientIdType,
  FeishuServerPolicyView,
} from "../../../shared/contracts/feishuNotification";
import { ApiRequestError, apiRequest } from "../workbenchApi";

const props = defineProps<{ projectId: string; projectName: string }>();

const loading = ref(true);
const busy = ref(false);
const error = ref<string | null>(null);
const notice = ref<string | null>(null);
const conflict = ref(false);
const binding = ref<FeishuProjectBindingView | null>(null);
const preflight = ref<FeishuPreflightResult | null>(null);
const policy = ref<FeishuServerPolicyView | null>(null);
let requestSequence = 0;

const form = reactive({
  targetChatId: "",
  recipientIdType: "open_id" as FeishuRecipientIdType,
  recipientId: "",
  recipientDisplayName: "",
  appIdEnvVar: "SOLOFORGE_FEISHU_APP_ID",
  appSecretEnvVar: "SOLOFORGE_FEISHU_APP_SECRET",
  enabled: false,
});

function clearMessages(): void {
  error.value = null;
  notice.value = null;
  conflict.value = false;
}

function fail(err: unknown): void {
  error.value = err instanceof Error ? err.message : "飞书通知配置操作失败";
  notice.value = null;
  conflict.value = err instanceof ApiRequestError && err.code === "binding_version_conflict";
}

function syncFormFromBinding(next: FeishuProjectBindingView | null): void {
  if (next === null) {
    form.targetChatId = "";
    form.recipientIdType = "open_id";
    form.recipientId = "";
    form.recipientDisplayName = "";
    form.appIdEnvVar = "SOLOFORGE_FEISHU_APP_ID";
    form.appSecretEnvVar = "SOLOFORGE_FEISHU_APP_SECRET";
    form.enabled = false;
    return;
  }
  form.targetChatId = next.targetChatId;
  form.recipientIdType = next.recipientIdType;
  form.recipientId = next.recipientId;
  form.recipientDisplayName = next.recipientDisplayName ?? "";
  form.appIdEnvVar = next.credentialRef.appIdEnvVar;
  form.appSecretEnvVar = next.credentialRef.appSecretEnvVar;
  form.enabled = next.enabled;
}

function buildDraftPayload(): Record<string, unknown> {
  return {
    targetChatId: form.targetChatId.trim(),
    recipientIdType: form.recipientIdType,
    recipientId: form.recipientId.trim(),
    recipientDisplayName: form.recipientDisplayName.trim() || null,
    credentialRef: {
      kind: "env",
      appIdEnvVar: form.appIdEnvVar.trim(),
      appSecretEnvVar: form.appSecretEnvVar.trim(),
    },
    enabled: form.enabled,
  };
}

const preflightStatusLabel = computed(() => {
  const status = preflight.value?.status;
  if (status === "unconfigured") return "未配置";
  if (status === "invalid_config") return "配置无效";
  if (status === "credential_missing") return "凭据缺失";
  if (status === "offline_preflight_passed") return "离线预检通过";
  return "未知";
});

const preflightStatusTone = computed(() => {
  const status = preflight.value?.status;
  if (status === "offline_preflight_passed") return "ok";
  if (status === "credential_missing") return "warn";
  if (status === "invalid_config") return "bad";
  return "muted";
});

const bindingStatusLabel = computed(() => {
  const b = binding.value;
  if (b === null) return "未绑定";
  if (b.status === "active") return `已启用（v${String(b.bindingVersion)}）`;
  if (b.status === "revoked") return `已撤销（v${String(b.bindingVersion)}）`;
  return `默认关闭（v${String(b.bindingVersion)}）`;
});

function credentialStatusText(status: "present" | "missing" | "invalid"): string {
  if (status === "present") return "服务端环境变量已就绪（值已脱敏）";
  if (status === "missing") return "缺失";
  return "格式无效";
}

async function load(): Promise<void> {
  const seq = ++requestSequence;
  clearMessages();
  loading.value = true;
  try {
    const data = await apiRequest<FeishuNotificationConfigResponse>(
      `/api/projects/${props.projectId}/feishu-notification`,
    );
    if (seq !== requestSequence) return;
    binding.value = data.binding;
    preflight.value = data.preflight;
    policy.value = data.policy;
    syncFormFromBinding(data.binding);
  } catch (err) {
    if (seq === requestSequence) fail(err);
  } finally {
    if (seq === requestSequence) loading.value = false;
  }
}

async function saveBinding(): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  clearMessages();
  try {
    const payload = {
      ...buildDraftPayload(),
      expectedBindingVersion: binding.value?.bindingVersion ?? 0,
    };
    const data = await apiRequest<FeishuNotificationConfigResponse>(
      `/api/projects/${props.projectId}/feishu-notification`,
      {
        method: "PUT",
        body: JSON.stringify(payload),
      },
    );
    binding.value = data.binding;
    preflight.value = data.preflight;
    policy.value = data.policy;
    syncFormFromBinding(data.binding);
    notice.value = data.binding?.enabled
      ? `飞书绑定已保存并启用（v${String(data.binding.bindingVersion)}）；仅作提醒，真实送达仍须验证。`
      : `飞书绑定已保存（v${String(data.binding?.bindingVersion ?? 1)}，当前关闭状态）。`;
  } catch (err) {
    fail(err);
  } finally {
    busy.value = false;
  }
}

async function runPreflight(useDraft: boolean): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  clearMessages();
  try {
    const body = useDraft ? buildDraftPayload() : {};
    const data = await apiRequest<FeishuNotificationPreflightResponse>(
      `/api/projects/${props.projectId}/feishu-notification/preflight`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    );
    preflight.value = data.preflight;
    policy.value = data.policy;
    notice.value = useDraft
      ? "已完成只读离线预检（基于当前草稿，未写入数据库、未联网）。"
      : "已完成只读离线预检（未联网、未修改通知队列）。";
  } catch (err) {
    fail(err);
  } finally {
    busy.value = false;
  }
}

async function revokeBinding(): Promise<void> {
  if (busy.value || binding.value === null) return;
  busy.value = true;
  clearMessages();
  try {
    const data = await apiRequest<FeishuNotificationConfigResponse>(
      `/api/projects/${props.projectId}/feishu-notification/revoke`,
      {
        method: "POST",
        body: JSON.stringify({ expectedBindingVersion: binding.value.bindingVersion }),
      },
    );
    binding.value = data.binding;
    preflight.value = data.preflight;
    policy.value = data.policy;
    syncFormFromBinding(data.binding);
    notice.value = `飞书绑定已撤销（v${String(data.binding?.bindingVersion ?? 0)}），旧通知不会改投新接收人。`;
  } catch (err) {
    fail(err);
  } finally {
    busy.value = false;
  }
}

watch(
  () => props.projectId,
  () => {
    void load();
  },
);
onMounted(() => {
  void load();
});
</script>

<template>
  <section class="feishu-settings panel" data-testid="project-feishu-settings">
    <div class="panel-title">
      <div>
        <p class="eyebrow">飞书通知绑定与离线预检</p>
        <h3>项目级目标群、指定接收人与凭据引用</h3>
      </div>
      <button type="button" :disabled="loading || busy" @click="load">重新载入</button>
    </div>

    <div v-if="error" class="inline-banner error" role="alert" data-testid="feishu-error">
      <span>{{ error }}</span>
      <button v-if="conflict" type="button" @click="load">重新载入最新绑定</button>
    </div>
    <div v-if="notice" class="inline-banner ok" role="status" data-testid="feishu-notice">
      {{ notice }}
    </div>

    <div v-if="loading" class="muted-text">正在读取飞书通知配置…</div>

    <template v-else>
      <p class="sub">
        当前项目：{{ projectName }}。仅保存服务端环境变量名引用，禁止明文密钥落库或回传；飞书仅作定向 @ 提醒，所有裁决仍须回到本地工作台。
      </p>

      <div v-if="preflight" class="feishu-preflight-box" :class="preflightStatusTone" data-testid="feishu-preflight-panel">
        <div class="feishu-preflight-head">
          <strong>只读离线预检</strong>
          <div class="feishu-badges">
            <span class="feishu-badge" :class="preflightStatusTone" data-testid="feishu-preflight-status">
              {{ preflightStatusLabel }}
            </span>
            <span class="feishu-badge muted" data-testid="feishu-binding-status">
              {{ bindingStatusLabel }}
            </span>
            <span class="feishu-badge warn" data-testid="feishu-real-delivery-badge">
              真实送达未验证
            </span>
          </div>
        </div>
        <p class="feishu-summary" data-testid="feishu-preflight-summary">{{ preflight.summary }}</p>
        <dl class="feishu-kv">
          <dt>App ID 环境变量</dt>
          <dd data-testid="feishu-cred-appid">
            <code>{{ preflight.credentialCheck.appIdEnvVar ?? '未配置' }}</code>
            · {{ credentialStatusText(preflight.credentialCheck.appIdStatus) }}
          </dd>
          <dt>App Secret 环境变量</dt>
          <dd data-testid="feishu-cred-appsecret">
            <code>{{ preflight.credentialCheck.appSecretEnvVar ?? '未配置' }}</code>
            · {{ credentialStatusText(preflight.credentialCheck.appSecretStatus) }}
          </dd>
          <dt>服务端策略</dt>
          <dd data-testid="feishu-policy-note">{{ policy?.note ?? '默认关闭真实发送。' }}</dd>
          <template v-if="policy?.authorizedScope">
            <dt>真实发送授权范围</dt>
            <dd data-testid="feishu-authorized-scope">
              项目 <code>{{ policy.authorizedScope.projectId }}</code> · 绑定
              <code>{{ policy.authorizedScope.bindingId }}</code> v{{ policy.authorizedScope.bindingVersion }} · 群
              <code>{{ policy.authorizedScope.targetChatId }}</code> · 接收人
              <code>{{ policy.authorizedScope.recipientId }}</code>（授权人：{{ policy.authorizedScope.authorizedBy }}）
            </dd>
          </template>
        </dl>
        <ul v-if="preflight.issues.length > 0" class="feishu-issues" data-testid="feishu-preflight-issues">
          <li v-for="(issue, idx) in preflight.issues" :key="issue.code + ':' + String(idx)" :class="issue.severity">
            <code>{{ issue.code }}</code> {{ issue.message }}
          </li>
        </ul>
      </div>

      <form class="feishu-form" @submit.prevent="saveBinding" data-testid="feishu-binding-form">
        <div class="two-col">
          <div class="form-row">
            <label :for="'feishu-chat-' + projectId">目标群 ID（chat_id）</label>
            <input
              :id="'feishu-chat-' + projectId"
              v-model="form.targetChatId"
              :disabled="busy"
              placeholder="oc_xxxxxxxxxxxxxxxx"
              autocomplete="off"
              data-testid="feishu-chat-id-input"
            />
          </div>
          <div class="form-row">
            <label :for="'feishu-recipient-type-' + projectId">接收人标识类型</label>
            <select
              :id="'feishu-recipient-type-' + projectId"
              v-model="form.recipientIdType"
              :disabled="busy"
              data-testid="feishu-recipient-type-select"
            >
              <option value="open_id">open_id（推荐，ou_ 开头）</option>
              <option value="user_id">user_id</option>
            </select>
          </div>
        </div>

        <div class="two-col">
          <div class="form-row">
            <label :for="'feishu-recipient-id-' + projectId">指定接收人 ID</label>
            <input
              :id="'feishu-recipient-id-' + projectId"
              v-model="form.recipientId"
              :disabled="busy"
              placeholder="ou_xxxxxxxxxxxxxxxx"
              autocomplete="off"
              data-testid="feishu-recipient-id-input"
            />
          </div>
          <div class="form-row">
            <label :for="'feishu-display-name-' + projectId">接收人显示名（可选）</label>
            <input
              :id="'feishu-display-name-' + projectId"
              v-model="form.recipientDisplayName"
              :disabled="busy"
              maxlength="64"
              placeholder="项目负责人"
              autocomplete="off"
              data-testid="feishu-display-name-input"
            />
          </div>
        </div>

        <div class="two-col">
          <div class="form-row">
            <label :for="'feishu-appid-env-' + projectId">App ID 专用环境变量名</label>
            <input
              :id="'feishu-appid-env-' + projectId"
              v-model="form.appIdEnvVar"
              :disabled="busy"
              placeholder="SOLOFORGE_FEISHU_APP_ID"
              autocomplete="off"
              data-testid="feishu-appid-env-input"
            />
          </div>
          <div class="form-row">
            <label :for="'feishu-secret-env-' + projectId">App Secret 专用环境变量名</label>
            <input
              :id="'feishu-secret-env-' + projectId"
              v-model="form.appSecretEnvVar"
              :disabled="busy"
              placeholder="SOLOFORGE_FEISHU_APP_SECRET"
              autocomplete="off"
              data-testid="feishu-appsecret-env-input"
            />
          </div>
        </div>
        <small class="feishu-hint">
          仅填写服务端环境变量名称（须以 FEISHU_ / LARK_ / SOLOFORGE_FEISHU_ 开头），严禁输入明文 App Secret、Token 或 Webhook URL。
        </small>

        <label class="check feishu-toggle">
          <input type="checkbox" v-model="form.enabled" :disabled="busy" data-testid="feishu-enabled-checkbox" />
          <span>启用本项目飞书通知绑定（默认关闭；保存变更后版本递增，旧通知不会改投）</span>
        </label>

        <div class="actions feishu-actions">
          <button type="submit" class="primary" :disabled="busy" data-testid="feishu-save-btn">
            保存飞书绑定
          </button>
          <button type="button" :disabled="busy" @click="runPreflight(false)" data-testid="feishu-preflight-saved-btn">
            只读离线预检（已保存）
          </button>
          <button type="button" :disabled="busy" @click="runPreflight(true)" data-testid="feishu-preflight-draft-btn">
            校验当前草稿（不落库）
          </button>
          <button
            v-if="binding && binding.status !== 'revoked'"
            type="button"
            class="danger"
            :disabled="busy"
            @click="revokeBinding"
            data-testid="feishu-revoke-btn"
          >
            撤销绑定
          </button>
        </div>
      </form>
    </template>
  </section>
</template>

<style scoped>
.feishu-settings {
  margin-top: 1rem;
}
.feishu-preflight-box {
  border: 1px solid #cbd5e1;
  border-radius: 10px;
  padding: 0.75rem 0.9rem;
  margin: 0.75rem 0;
  background: #f8fafc;
}
.feishu-preflight-box.ok { border-color: #86efac; background: #f0fdf4; }
.feishu-preflight-box.warn { border-color: #fcd34d; background: #fffbeb; }
.feishu-preflight-box.bad { border-color: #fca5a5; background: #fef2f2; }
.feishu-preflight-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
}
.feishu-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem;
}
.feishu-badge {
  font-size: 0.78rem;
  font-weight: 600;
  padding: 0.15rem 0.55rem;
  border-radius: 999px;
  border: 1px solid #cbd5e1;
  background: #ffffff;
  color: #334155;
}
.feishu-badge.ok { border-color: #86efac; background: #dcfce7; color: #166534; }
.feishu-badge.warn { border-color: #fcd34d; background: #fef3c7; color: #92400e; }
.feishu-badge.bad { border-color: #fca5a5; background: #fee2e2; color: #991b1b; }
.feishu-summary {
  margin: 0.5rem 0;
  font-size: 0.88rem;
  color: #1e293b;
}
.feishu-kv {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: 0.3rem 0.75rem;
  margin: 0.4rem 0 0;
  font-size: 0.84rem;
}
.feishu-kv dt { color: #475569; font-weight: 600; }
.feishu-kv dd { margin: 0; color: #0f172a; overflow-wrap: anywhere; }
.feishu-issues {
  margin: 0.55rem 0 0;
  padding-left: 1.1rem;
  font-size: 0.82rem;
}
.feishu-issues li.error { color: #991b1b; }
.feishu-issues li.warning { color: #92400e; }
.feishu-form {
  display: flex;
  flex-direction: column;
  gap: 0.65rem;
}
.feishu-hint {
  color: #475569;
  font-size: 0.8rem;
}
.feishu-toggle {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  font-size: 0.88rem;
}
.feishu-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
}
@media (max-width: 640px) {
  .feishu-kv { grid-template-columns: minmax(0, 1fr); }
}
</style>
