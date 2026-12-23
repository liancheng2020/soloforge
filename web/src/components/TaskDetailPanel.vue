<script setup lang="ts">
import { computed } from "vue";
import { ROLE_LABELS, ROLE_ORDER, TOOL_LABELS } from "../configurationTypes";
import type { TaskView } from "../taskTypes";

const props = defineProps<{ task: TaskView }>();

const statusLabels: Readonly<Record<string, string>> = {
  queued: "已排队",
  running: "执行中",
  ready_for_delivery: "离线演练完成",
  completed: "已完成",
  waiting_decision: "等待本地裁决",
  blocked: "已阻断",
  failed: "失败",
  cancelled: "已取消",
  cancelling: "正在取消",
  needs_inspection: "需要检查",
};
const nodeLabels: Readonly<Record<string, string>> = {
  design: "Designer · 冻结需求",
  test_plan: "Tester · 独立测试方案",
  develop: "Developer · 交付候选",
  verify: "程序验证器",
  review: "Reviewer · 独立验收",
};
const historicalSuccess = computed(() => props.task.status === "ready_for_delivery" || props.task.status === "completed");
const historicalConclusionInvalid = computed(() => historicalSuccess.value && !props.task.result.fixtureDeliveryEligible && props.task.result.diagnostic !== null);
const statusMessage = computed(() => {
  if (props.task.result.fixtureStatus === "passed" && props.task.result.fixtureDeliveryEligible) {
    return "离线 Mock 固定样例已按 V02-C 编排完成并封存报告；此项只表示离线演练结果，不代表真实项目执行成功或正式交付授权。";
  }
  if (historicalConclusionInvalid.value) {
    return `历史执行状态为“${statusLabel(props.task.status)}”，但当前必要绑定或证据校验未通过，历史状态不能继续视为有效演练结论：${props.task.result.diagnostic?.message ?? "结论不可采信。"}`;
  }
  if (props.task.result.diagnostic?.code === "task_status_not_eligible") return props.task.result.diagnostic.message;
  if (props.task.recovery.notice !== null) return props.task.recovery.notice;
  return props.task.statusReason ?? "等待编排器持久化下一次状态更新。";
});
const statusClass = computed(() => {
  if (props.task.result.fixtureDeliveryEligible) return "ok";
  if (historicalConclusionInvalid.value) return "bad";
  if (props.task.status === "failed" || props.task.status === "blocked" || props.task.status === "needs_inspection") return "bad";
  if (props.task.status === "ready_for_delivery" || props.task.status === "completed") return "ok";
  return "pending";
});
const statusTitle = computed(() => historicalConclusionInvalid.value ? `历史状态 · ${statusLabel(props.task.status)} · 当前结论无效` : statusLabel(props.task.status));
const progressPercent = computed(() => {
  const total = props.task.progress.totalNodes;
  return total === 0 ? 0 : Math.min(100, Math.round((props.task.progress.completedNodes / total) * 100));
});

function statusLabel(status: string): string { return statusLabels[status] ?? status; }
function nodeLabel(nodeType: string): string { return nodeLabels[nodeType] ?? nodeType; }
function shortSha(sha: string): string { return sha.slice(0, 12); }
function dateText(iso: string): string { return new Date(iso).toLocaleString("zh-CN", { hour12: false }); }
function durationText(ms: number): string {
  if (ms < 1000) return `${String(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} 秒`;
  return `${(ms / 60_000).toFixed(1)} 分钟`;
}
function roleSource(role: (typeof ROLE_ORDER)[number]): string {
  const resolution = props.task.configuration.resolution;
  if (resolution === null) return "";
  const item = resolution.roles[role];
  const label = (value: string): string => value === "single_override" ? "单次覆盖" : value === "project_override" ? "项目覆盖" : "个人模板";
  return `工具:${label(item.sources.toolKind)} · 连接:${label(item.sources.connectionId)} · 模型:${label(item.sources.requestedModel)} · 权限:${label(item.sources.permissionMode)}`;
}
</script>

<template>
  <section class="panel task-detail" aria-labelledby="task-detail-title">
    <div class="detail-head">
      <div><p class="eyebrow">任务详情</p><h2 id="task-detail-title">{{ task.title }}</h2><code class="task-id">{{ task.taskId }}</code></div>
      <span class="status-chip" :class="statusClass">{{ statusTitle }}</span>
    </div>

    <div class="offline-banner"><strong>离线 Mock 固定样例 · fictional_delivery_records</strong><span>登记项目只用于档案与基线绑定；执行使用临时虚构副本，不修改真实仓库，不启动真实 CLI，不调用模型，不产生正式交付授权。</span></div>
    <div v-if="task.recovery.notice" class="inline-banner warn" role="status"><strong>重启恢复提示</strong><span>{{ task.recovery.notice }}</span></div>
    <div v-if="task.bindingIntegrity !== 'valid'" class="inline-banner error" role="alert"><strong>任务绑定异常</strong><span>配置快照、项目绑定或幂等记录缺失/损坏；详情只保留持久化诊断，不能采信为有效授权。</span></div>
    <div v-if="!task.configuration.valid" class="inline-banner error" role="alert"><strong>快照完整性阻断</strong><span>{{ String(task.configuration.diagnostic?.message ?? '配置快照不可用。') }}</span></div>
    <div v-if="task.result.diagnostic && (historicalConclusionInvalid || task.result.diagnostic.code === 'task_status_not_eligible')" class="inline-banner error" role="alert"><strong>当前结论不可采信</strong><span><code>{{ task.result.diagnostic.code }}</code> {{ task.result.diagnostic.message }}</span></div>

    <div class="summary-strip">
      <div><span>当前节点</span><strong>{{ task.progress.currentNode ? nodeLabel(task.progress.currentNode.nodeType) : '尚未派发' }}</strong><small v-if="task.progress.currentNode">第 {{ task.progress.currentNode.round }} 轮 · {{ statusLabel(task.progress.currentNode.status) }}</small></div>
      <div><span>节点进度</span><strong>{{ task.progress.completedNodes }} / {{ task.progress.totalNodes }}</strong><div class="progress-track" aria-label="节点完成进度"><span :style="{ width: `${progressPercent}%` }"></span></div></div>
      <div><span>开发返工</span><strong>{{ task.usage?.developerReworkRounds ?? 0 }} / {{ task.binding?.budgets.limits.maxReworkRounds ?? task.usage?.limits.maxReworkRounds ?? 2 }} 轮</strong><small>不含首次开发</small></div>
      <div><span>模型 API / 费用</span><strong>{{ task.usage?.modelApiRequests ?? 0 }} 次 · unknown</strong><small>离线 Mock 不产生真实模型费用</small></div>
    </div>

    <div class="result-box" :class="statusClass">
      <div><span>当前结论</span><strong>{{ task.result.fixtureStatus === 'passed' && task.result.fixtureDeliveryEligible ? '离线 Mock 演练通过' : historicalConclusionInvalid ? '当前结论无效' : statusLabel(task.status) }}</strong></div>
      <p>{{ statusMessage }}</p>
      <dl v-if="task.bindingIntegrity === 'valid'"><dt>真实交付授权</dt><dd>否（离线模式固定为 false）</dd><dt>报告证据</dt><dd><code>{{ task.result.reportPath ?? '尚未生成' }}</code></dd><dt>失败/停止代码</dt><dd><code>{{ task.failureCode ?? '无' }}</code></dd></dl>
    </div>

    <section v-if="task.binding" class="detail-section">
      <h3>冻结绑定与启动披露</h3>
      <div class="two-col">
        <dl class="facts">
          <dt>任务标题</dt><dd>{{ task.binding.title }}</dd>
          <dt>登记项目</dt><dd>{{ task.binding.project.name }} <code>{{ task.binding.project.path }}</code></dd>
          <dt>项目版本</dt><dd>v{{ task.binding.project.configVersion }}</dd>
          <dt>分支 / 基线</dt><dd><code>{{ task.binding.project.branch ?? 'detached' }}</code> @ <code>{{ shortSha(task.binding.project.headSha) }}</code></dd>
          <dt>登记工作区</dt><dd>{{ task.binding.project.dirty ? `脏（${String(task.binding.project.changedFileCount)} 项）` : '干净' }} · 离线演练不会修改</dd>
          <dt>允许修改范围</dt><dd><code>{{ task.binding.project.allowedPaths.join(' · ') || '未设置' }}</code></dd>
          <dt>禁止路径</dt><dd><code>{{ task.binding.project.forbiddenPaths.join(' · ') || '仅硬性保护范围' }}</code></dd>
          <dt>硬性禁止</dt><dd>外发内容 · 自动安装依赖 · 执行仓库脚本</dd>
        </dl>
        <dl class="facts">
          <dt>实际执行模式</dt><dd><strong>offline_mock_fixture</strong> · 固定 deliveryFilter 样例</dd>
          <dt>自然语言需求</dt><dd class="multiline">{{ task.binding.requirement }}</dd>
          <dt>补充约束</dt><dd class="multiline">{{ task.binding.constraints ?? '未填写' }}</dd>
          <dt>固定样例需求</dt><dd class="multiline">{{ task.binding.fixture.rawRequirement }}</dd>
          <dt>配置快照</dt><dd><code>{{ task.binding.configuration.snapshotId }}</code><br /><code>{{ task.binding.configuration.snapshotHash }}</code></dd>
          <dt>预览摘要</dt><dd><code>{{ task.binding.configuration.previewDigest }}</code></dd>
          <dt>独立性策略</dt><dd><code>{{ task.binding.configuration.independencePolicy }}</code>（离线 Mock 不构成真实会话证据）</dd>
          <dt>创建 / 更新</dt><dd>{{ dateText(task.createdAt) }}<br />{{ dateText(task.updatedAt) }}</dd>
        </dl>
      </div>
    </section>

    <section class="detail-section">
      <h3>生效四角色配置与冻结来源</h3>
      <div v-if="task.configuration.resolution" class="role-detail-grid">
        <article v-for="role in ROLE_ORDER" :key="role" class="role-detail-card">
          <div class="role-detail-head"><strong>{{ ROLE_LABELS[role] }}</strong><span class="status-chip" :class="task.configuration.resolution.roles[role].validation.configurationValid ? 'ok' : 'bad'">{{ task.configuration.resolution.roles[role].validation.configurationValid ? '配置合法' : '配置无效' }}</span></div>
          <dl>
            <dt>工具</dt><dd>{{ TOOL_LABELS[task.configuration.resolution.roles[role].display.executionTool] ?? task.configuration.resolution.roles[role].display.executionTool }}</dd>
            <dt>连接</dt><dd>{{ task.configuration.resolution.roles[role].display.connectionName ?? '缺失' }}</dd>
            <dt>请求模型</dt><dd><code>{{ task.configuration.resolution.roles[role].display.requestedModel }}</code></dd>
            <dt>实际模型</dt><dd>{{ task.configuration.resolution.roles[role].display.actualModel ?? '未核验' }}</dd>
            <dt>核验状态</dt><dd>{{ task.configuration.resolution.roles[role].display.verificationStatus }}</dd>
            <dt>计费来源</dt><dd>{{ task.configuration.resolution.roles[role].display.billingMode ?? 'unknown' }}</dd>
            <dt>权限</dt><dd><code>{{ task.configuration.resolution.roles[role].config.permissionMode }}</code> · {{ task.configuration.resolution.roles[role].config.allowedTools.join(', ') }}</dd>
            <dt>冻结来源</dt><dd class="source">{{ roleSource(role) }}</dd>
          </dl>
        </article>
      </div>
      <div v-else class="inline-banner error"><strong>无有效配置快照</strong><span>角色显示已阻断，不采信旧配置或运行器结果。</span></div>
    </section>

    <section class="detail-section">
      <h3>持久化额度账本</h3>
      <dl class="facts usage-facts">
        <dt>编排角色启动</dt><dd>{{ task.usage?.roleStarts ?? 0 }} / {{ task.usage?.limits.maxRoleStarts ?? task.binding?.budgets.limits.maxRoleStarts ?? 12 }} 次（离线 Mock 角色）</dd>
        <dt>角色级启动上限</dt><dd>Designer {{ task.usage?.roleStartsByRole.designer ?? 0 }}/{{ task.usage?.roleLaunchLimits.designer ?? task.binding?.budgets.roleMaxLaunches.designer ?? '—' }} · Tester {{ task.usage?.roleStartsByRole.tester ?? 0 }}/{{ task.usage?.roleLaunchLimits.tester ?? task.binding?.budgets.roleMaxLaunches.tester ?? '—' }} · Developer {{ task.usage?.roleStartsByRole.developer ?? 0 }}/{{ task.usage?.roleLaunchLimits.developer ?? task.binding?.budgets.roleMaxLaunches.developer ?? '—' }} · Reviewer {{ task.usage?.roleStartsByRole.reviewer ?? 0 }}/{{ task.usage?.roleLaunchLimits.reviewer ?? task.binding?.budgets.roleMaxLaunches.reviewer ?? '—' }}<small>按逻辑角色派发在派发前计数；离线 Mock 不等同真实 CLI 进程启动，真实 CLI 模式下每次角色派发对应一次逻辑 CLI 启动。</small></dd>
        <dt>程序验证次数</dt><dd>{{ task.usage?.programmaticVerifications ?? 0 }} 次（不计入角色启动）</dd>
        <dt>只读安全重试</dt><dd>{{ task.usage?.safeRetryAttempts ?? 0 }} / {{ task.usage?.limits.maxSafeRetries ?? task.binding?.budgets.limits.maxSafeRetries ?? 2 }} 次</dd>
        <dt>开发返工轮次</dt><dd>{{ task.usage?.developerReworkRounds ?? 0 }} / {{ task.usage?.limits.maxReworkRounds ?? task.binding?.budgets.limits.maxReworkRounds ?? 2 }} 轮</dd>
        <dt>累计执行时间</dt><dd>{{ durationText(task.usage?.elapsedExecutionMs ?? 0) }} / {{ durationText(task.usage?.limits.maxTaskMs ?? task.binding?.budgets.limits.maxTaskMs ?? 2_700_000) }}；人工等待不计入</dd>
        <dt>真实 CLI / API</dt><dd>0 / 0（本任务为离线 Mock，未启动真实 CLI、未调用模型 API）</dd>
        <dt>Token / 费用</dt><dd>unknown / unknown（不虚构用量、不将未知费用记为零）</dd>
        <dt>额度依据</dt><dd>{{ task.usage?.costNote ?? '任务尚未生成额度摘要。' }}</dd>
      </dl>
    </section>

    <section class="detail-section">
      <h3>V02-C 节点与持久化产物</h3>
      <ol class="node-list">
        <li v-for="node in task.progress.nodes" :key="node.nodeId" :class="node.status"><div class="node-top"><strong>{{ nodeLabel(node.nodeType) }}</strong><span>第 {{ node.round }} 轮 · {{ statusLabel(node.status) }}</span></div><code>{{ node.nodeKey }}</code><p v-if="node.resultSummary">{{ node.resultSummary }}</p><p v-if="node.failureCode" class="failure">失败代码：<code>{{ node.failureCode }}</code></p></li>
      </ol>
      <div class="evidence-line"><strong>证据完整性</strong><span>总计 {{ task.evidence.total }} · 有效 {{ task.evidence.valid }} · 异常 {{ task.evidence.invalid }}</span></div>
      <ul v-if="task.evidence.diagnostics.length > 0" class="diagnostics"><li v-for="item in task.evidence.diagnostics" :key="item.evidenceId"><code>{{ item.evidenceType }}</code> <code>{{ item.filePath }}</code>：{{ item.reason }}</li></ul>
    </section>
  </section>
</template>

<style scoped>
.task-detail{display:grid;gap:13px;min-width:0}.detail-head{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin:0}.detail-head h2{margin:0 0 4px;font-size:20px}.task-id{color:var(--muted);overflow-wrap:anywhere}.status-chip{font-size:11px;padding:3px 8px;border-radius:999px;font-weight:650;white-space:nowrap;flex:none}.status-chip.ok{background:#e8f6ee;color:#16794f}.status-chip.bad{background:#fff0ef;color:#b42318}.status-chip.pending{background:#fff1d8;color:#7c4d0d}.offline-banner{display:grid;gap:3px;padding:11px 12px;border:1px solid #b9c8df;background:#f3f7fc;border-radius:8px;font-size:12px;overflow-wrap:anywhere}.offline-banner span{color:#4e607a}.inline-banner{padding:10px 12px;border-radius:7px;font-size:12px;overflow-wrap:anywhere}.inline-banner.error{background:#fff0ef;color:#8e1c14;border:1px solid #efc0ba}.inline-banner.warn{background:#fff8e8;color:#6d5017;border:1px solid #edcf91}.inline-banner strong+span{margin-left:8px}.summary-strip{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px}.summary-strip>div{border:1px solid var(--border);border-radius:8px;padding:10px 11px;display:grid;gap:5px;min-width:0}.summary-strip span{font-size:11px;color:var(--muted);font-weight:650}.summary-strip strong{font-size:13px;overflow-wrap:anywhere}.summary-strip small{font-size:11px;color:var(--muted)}.progress-track{height:5px;border-radius:999px;background:#e6ebf2;overflow:hidden}.progress-track span{display:block;height:100%;background:#3e73c9;border-radius:inherit}.result-box{border:1px solid var(--border);border-radius:8px;padding:12px;display:grid;gap:6px}.result-box.ok{border-color:#abdcbe;background:#f0faf4}.result-box.bad{border-color:#efc0ba;background:#fff5f4}.result-box.pending{border-color:#ead29b;background:#fffaf0}.result-box>div{display:flex;align-items:center;justify-content:space-between;gap:10px}.result-box>div span{font-size:11px;color:var(--muted);font-weight:650}.result-box strong{font-size:14px}.result-box p{margin:0;font-size:12px;color:#405069;white-space:pre-wrap;overflow-wrap:anywhere}.result-box dl,.usage-facts{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:5px 12px;margin:2px 0 0;font-size:12px}.result-box dt,.usage-facts dt{color:var(--muted)}.result-box dd,.usage-facts dd{margin:0;min-width:0;overflow-wrap:anywhere}.detail-section{border-top:1px solid var(--border);padding-top:13px;display:grid;gap:10px}.detail-section h3{margin:0}.two-col{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}.facts{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:7px 11px;margin:0;font-size:12px}.facts dt{color:var(--muted)}.facts dd{margin:0;min-width:0;overflow-wrap:anywhere}.multiline{white-space:pre-wrap}.role-detail-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:9px}.role-detail-card{border:1px solid var(--border);border-radius:8px;padding:10px;min-width:0}.role-detail-head{display:flex;justify-content:space-between;align-items:center;gap:6px;margin-bottom:7px;font-size:12px}.role-detail-card dl{display:grid;grid-template-columns:minmax(70px,auto) minmax(0,1fr);gap:5px 8px;margin:0;font-size:11px}.role-detail-card dt{color:var(--muted)}.role-detail-card dd{margin:0;min-width:0;overflow-wrap:anywhere}.role-detail-card .source{color:#485a74}.node-list{list-style:none;padding:0;margin:0;display:grid;gap:7px}.node-list li{border:1px solid var(--border);border-left:3px solid #98a6bb;border-radius:7px;padding:9px 11px;min-width:0}.node-list li.completed{border-left-color:#2e9c6c;background:#f8fcf9}.node-list li.failed,.node-list li.blocked{border-left-color:#c54a3e;background:#fff8f7}.node-list li.running{border-left-color:#3e73c9;background:#f5f9ff}.node-top{display:flex;justify-content:space-between;gap:8px;align-items:center;font-size:12px;flex-wrap:wrap}.node-top span{color:var(--muted)}.node-list code{display:block;color:var(--muted);font-size:11px;margin-top:3px;overflow-wrap:anywhere}.node-list p{font-size:12px;margin:5px 0 0;color:#405069;overflow-wrap:anywhere}.node-list .failure{color:#a42a1e}.evidence-line{display:flex;justify-content:space-between;gap:10px;font-size:12px;flex-wrap:wrap}.evidence-line strong{color:#3d4c63}.diagnostics{margin:0;padding-left:18px;color:#8e1c14;font-size:12px}.diagnostics li{overflow-wrap:anywhere}@media(max-width:980px){.summary-strip,.role-detail-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}@media(max-width:700px){.summary-strip,.role-detail-grid,.two-col{grid-template-columns:minmax(0,1fr)}.detail-head{flex-direction:column}.inline-banner strong+span{display:block;margin:4px 0 0}.result-box dl,.usage-facts,.facts{grid-template-columns:minmax(96px,auto) minmax(0,1fr)}.node-top{align-items:flex-start;flex-direction:column}}
</style>
