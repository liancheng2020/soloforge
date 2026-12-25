<script setup lang="ts">
import { computed } from "vue";
import type { ControlledEvidenceResponse } from "../reviewTypes";

const props = defineProps<{
  open: boolean;
  loading: boolean;
  error: string | null;
  evidence: ControlledEvidenceResponse | null;
}>();

const emit = defineEmits<{
  close: [];
}>();

const formattedContent = computed(() => {
  const ev = props.evidence;
  if (ev === null || ev.contentFormat === "unavailable") return "";
  if (ev.contentFormat === "json") {
    try {
      return JSON.stringify(ev.content, null, 2);
    } catch {
      return String(ev.content);
    }
  }
  return typeof ev.content === "string" ? ev.content : String(ev.content ?? "");
});
</script>

<template>
  <section v-if="open" class="inspector-box" role="region" aria-label="受控证据只读查看器" data-testid="evidence-inspector">
    <header class="inspector-head">
      <div>
        <strong>受控证据只读查看器</strong>
        <code v-if="evidence">{{ evidence.evidenceId }} · {{ evidence.evidenceType }}</code>
      </div>
      <button type="button" @click="emit('close')">关闭</button>
    </header>

    <p v-if="loading" class="muted-small">正在服务端校验并脱敏读取登记证据…</p>
    <div v-else-if="error" class="inline-banner error" role="alert">
      <strong>读取登记证据失败</strong>
      <span>{{ error }}</span>
    </div>
    <template v-else-if="evidence">
      <dl class="kv-grid">
        <dt>归属任务 / 需求版本</dt><dd><code>{{ evidence.taskId }}</code> · R{{ evidence.requirementVersion }}</dd>
        <dt v-if="evidence.candidateId">关联候选</dt><dd v-if="evidence.candidateId"><code>{{ evidence.candidateId }}</code></dd>
        <dt v-if="evidence.verificationPlanVersion">测试方案</dt><dd v-if="evidence.verificationPlanVersion"><code>{{ evidence.verificationPlanVersion }}</code></dd>
        <dt>受控相对路径</dt><dd><code>{{ evidence.filePath }}</code></dd>
        <dt>登记 SHA-256</dt><dd><code>{{ evidence.contentSha256 }}</code></dd>
        <dt>完整性校验</dt>
        <dd>
          <span class="pill" :class="evidence.integrity.valid ? 'ok' : 'bad'">
            {{ evidence.integrity.valid ? '✓ 完整可信' : '✕ 校验失败' }}
          </span>
          <span class="muted-small"> {{ evidence.integrity.reason }}</span>
        </dd>
      </dl>
      <div v-if="!evidence.integrity.valid" class="inline-banner error" role="alert">
        <strong>拒绝展示未校验证据内容</strong>
        <span><code v-if="evidence.integrity.code">{{ evidence.integrity.code }}</code> {{ evidence.integrity.reason }}</span>
      </div>
      <pre v-else class="ev-pre" tabindex="0">{{ formattedContent }}</pre>
    </template>
  </section>
</template>

<style scoped>
.inspector-box{border:1px solid #8ea8cf;border-radius:8px;padding:12px;background:#f7faff;display:grid;gap:9px;min-width:0}
.inspector-head{display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap}
.inspector-head>div{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;min-width:0}
.inspector-head code{color:var(--muted);overflow-wrap:anywhere}
.kv-grid{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:4px 10px;margin:0;font-size:11px}
.kv-grid dt{color:var(--muted)}
.kv-grid dd{margin:0;min-width:0;overflow-wrap:anywhere}
.pill{font-size:10px;padding:1px 6px;border-radius:999px;font-weight:650}
.pill.ok{background:#e8f6ee;color:#146844}
.pill.bad{background:#fff0ef;color:#b42318}
.inline-banner.error{padding:8px 10px;border-radius:6px;background:#fff0ef;color:#8e1c14;border:1px solid #efc0ba;font-size:12px;display:flex;gap:8px;flex-wrap:wrap;overflow-wrap:anywhere}
.ev-pre{margin:0;padding:10px;border:1px solid #d5dce7;border-radius:6px;background:#fff;max-height:340px;max-width:100%;min-width:0;overflow:auto;font-family:var(--mono);font-size:11px;line-height:1.45;white-space:pre}
.muted-small{margin:0;font-size:11px;color:var(--muted)}
@media(max-width:700px){.kv-grid{grid-template-columns:minmax(90px,auto) minmax(0,1fr)}}
</style>
