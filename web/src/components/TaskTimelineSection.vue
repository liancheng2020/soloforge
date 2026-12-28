<script setup lang="ts">
import { computed } from "vue";
import { decisionOptionDisplayLabel } from "../reviewTypes";
import type { EvidenceInspectRequest, ReviewTimelineNode, TaskReviewBundle } from "../reviewTypes";

const props = defineProps<{
  review: TaskReviewBundle;
}>();

const emit = defineEmits<{
  inspectEvidence: [req: EvidenceInspectRequest];
  selectCandidate: [candidateId: string];
}>();

const roleLabels: Readonly<Record<string, string>> = {
  designer: "Designer · 设计",
  tester: "Tester · 独立测试",
  developer: "Developer · 开发",
  verifier: "程序验证器 · 非 Agent",
  reviewer: "Reviewer · 独立审阅",
};

const nodeTypeLabels: Readonly<Record<string, string>> = {
  design: "冻结需求与验收项",
  test_plan: "独立测试方案",
  develop: "候选实现与封存",
  verify: "干净副本程序验证",
  review: "独立验收审阅",
};

const statusLabels: Readonly<Record<string, string>> = {
  pending: "待依赖",
  ready: "就绪",
  running: "执行中",
  completed: "已完成",
  failed: "失败",
  blocked: "已阻断",
  needs_inspection: "需核查",
  cancelled: "已取消",
  superseded: "已替代",
  timed_out: "已超时",
  unconfirmed_exit: "退出未确认",
  unknown_outcome: "结果未知",
  resolved: "已裁决",
  expired: "已过期",
};

const groupedByReq = computed(() => {
  const map = new Map<number, ReviewTimelineNode[]>();
  for (const node of props.review.timeline.nodes) {
    const list = map.get(node.requirementVersion) ?? [];
    list.push(node);
    map.set(node.requirementVersion, list);
  }
  return [...map.entries()].sort((a, b) => a[0] - b[0]).map(([version, nodes]) => ({
    version,
    req: props.review.requirementVersions.find((item) => item.version === version) ?? null,
    nodes,
  }));
});

function statusText(status: string): string {
  return statusLabels[status] ?? status;
}

function statusPrefix(status: string): string {
  if (status === "completed" || status === "resolved") return "✓";
  if (status === "failed" || status === "blocked" || status === "timed_out" || status === "unconfirmed_exit") return "✕";
  if (status === "cancelled" || status === "superseded" || status === "expired") return "⊘";
  if (status === "running") return "▶";
  return "○";
}

function statusTone(status: string): string {
  if (status === "completed" || status === "resolved") return "ok";
  if (status === "failed" || status === "blocked" || status === "timed_out" || status === "unconfirmed_exit" || status === "needs_inspection") return "bad";
  if (status === "cancelled" || status === "superseded" || status === "expired") return "muted";
  return "pending";
}

function roleLabel(role: string): string {
  return roleLabels[role] ?? role;
}

function nodeTypeLabel(nodeType: string): string {
  return nodeTypeLabels[nodeType] ?? nodeType;
}

function durationText(ms: number | null): string {
  if (ms === null) return "—";
  if (ms < 1000) return `${String(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} 秒`;
  return `${(ms / 60_000).toFixed(1)} 分钟`;
}

function dateText(iso: string): string {
  return new Date(iso).toLocaleString("zh-CN", { hour12: false });
}

function disagreementCategoryLabel(cat: string): string {
  const map: Readonly<Record<string, string>> = {
    hard_check_violation: "硬性检查违背",
    implementation_defect: "实现缺陷",
    evidence_insufficient: "证据不足（补测）",
    acceptance_ambiguity: "验收标准歧义",
    environment_error: "环境错误",
    tool_missing: "工具缺失",
    permission_denied: "权限拒绝",
    no_progress: "返工无进展",
    execution_limit: "执行限额触发",
    independence_blocked: "独立性策略阻断",
    candidate_passed: "候选通过",
  };
  return map[cat] ?? cat;
}
</script>

<template>
  <div class="timeline-root" data-testid="review-timeline">
    <section class="provenance-strip" aria-label="执行来源区分">
      <div><strong>执行口径</strong><span>{{ review.header.executionProvenance.roleActorLabel }}</span></div>
      <div><strong>程序实测</strong><span>{{ review.header.executionProvenance.verifierLabel }}</span></div>
      <div><strong>独立判断</strong><span>{{ review.header.executionProvenance.reviewerLabel }}</span></div>
    </section>

    <section v-if="review.header.stopReason || review.header.activeBlockers.length > 0 || review.header.orchestratorDecision" class="stop-card">
      <h4>停止原因、编排结论与当前阻塞项（只读）</h4>
      <dl class="kv-grid">
        <dt>停止/状态说明</dt><dd>{{ review.header.stopReason ?? '任务尚未进入终态' }}</dd>
        <dt v-if="review.header.orchestratorDecision">编排器结论</dt><dd v-if="review.header.orchestratorDecision">{{ review.header.orchestratorDecision }}</dd>
      </dl>
      <ul v-if="review.header.activeBlockers.length > 0" class="blocker-list" aria-label="当前阻塞项">
        <li v-for="(blocker, idx) in review.header.activeBlockers" :key="idx">[阻塞] {{ blocker }}</li>
      </ul>
    </section>

    <section v-if="review.timeline.decisions.length > 0" class="readonly-box" aria-label="人工裁决记录（只读）">
      <div class="box-head">
        <h4>人工裁决记录（只读查看）</h4>
        <span class="pill muted">V03-B2 不执行裁决操作</span>
      </div>
      <article v-for="dec in review.timeline.decisions" :key="dec.decisionId" class="decision-card" :class="statusTone(dec.status)">
        <div class="card-top">
          <strong>{{ dec.question }}</strong>
          <span class="pill" :class="statusTone(dec.status)">{{ statusPrefix(dec.status) }} {{ statusText(dec.status) }}</span>
        </div>
        <p class="muted-text">{{ dec.description }}</p>
        <dl class="kv-grid">
          <dt>发起角色 / 阶段</dt>
          <dd>
            {{ dec.sourceRole ? roleLabel(dec.sourceRole) : '历史裁决（未标注角色）' }}
            · {{ dec.stageType ? nodeTypeLabel(dec.stageType) : '编排阶段' }}
            <span v-if="dec.round !== null"> · 第 {{ dec.round }} 轮</span>
          </dd>
          <dt>裁决编号 / 版本</dt><dd><code>{{ dec.decisionId }}</code> · 需求 R{{ dec.requirementVersion }}<span v-if="dec.resultingRequirementVersion"> → R{{ dec.resultingRequirementVersion }}</span></dd>
          <dt>建议选项</dt><dd><code>{{ dec.recommendedOption }}</code><span v-if="dec.chosenOption"> · 已选：<code>{{ dec.chosenOption }}</code></span></dd>
          <dt v-if="dec.userNote">补充说明（脱敏）</dt><dd v-if="dec.userNote">{{ dec.userNote }}</dd>
          <dt v-if="dec.finalDecisionSummary">裁决结论</dt><dd v-if="dec.finalDecisionSummary">{{ dec.finalDecisionSummary }}</dd>
          <dt>创建时间 / 过期</dt><dd>{{ dateText(dec.createdAt) }} · 过期 {{ dateText(dec.expiresAt) }}</dd>
        </dl>
        <ul class="option-list">
          <li v-for="opt in dec.options" :key="opt.option">
            <code>{{ opt.option }}</code> {{ decisionOptionDisplayLabel(opt.label) }}<span v-if="opt.recommended">（建议）</span> — {{ opt.impact }}
          </li>
        </ul>
      </article>
    </section>

    <section v-if="groupedByReq.length === 0" class="empty-box">
      <p>当前任务尚无持久化执行节点记录。</p>
    </section>

    <section v-for="group in groupedByReq" :key="group.version" class="req-group">
      <div class="req-head">
        <div>
          <h4>需求版本 R{{ group.version }}</h4>
          <span v-if="group.req?.frozenRequirementSummary" class="req-summary">{{ group.req.frozenRequirementSummary }}</span>
        </div>
        <span v-if="group.req" class="pill" :class="group.req.status === 'frozen' ? 'ok' : group.req.status === 'superseded' ? 'muted' : 'pending'">
          {{ group.req.status === 'frozen' ? '✓ 已冻结' : group.req.status === 'superseded' ? '⊘ 已替代' : group.req.status }}
        </span>
      </div>

      <ol class="timeline-nodes">
        <li v-for="node in group.nodes" :key="node.nodeId" class="node-card" :class="[statusTone(node.status), node.actorCategory]">
          <div class="node-head">
            <div class="node-title">
              <span class="actor-tag" :class="node.actorCategory">{{ roleLabel(node.role) }}</span>
              <strong>{{ nodeTypeLabel(node.nodeType) }}</strong>
              <span class="pill neutral">第 {{ node.round }} 轮</span>
              <span v-if="node.isRework" class="pill warn-tag">↺ 返工轮</span>
              <span v-if="node.isSupplemental" class="pill info-tag">＋ 补测/修订</span>
            </div>
            <span class="pill" :class="statusTone(node.status)">{{ statusPrefix(node.status) }} {{ statusText(node.status) }}</span>
          </div>

          <div class="node-meta">
            <span>节点 <code>{{ node.nodeKey }}</code></span>
            <span v-if="node.candidateId">
              候选
              <button type="button" class="link-btn" @click="emit('selectCandidate', node.candidateId)">{{ node.candidateId }}</button>
            </span>
            <span v-if="node.verificationPlanVersion">测试方案 <code>{{ node.verificationPlanVersion }}</code></span>
          </div>

          <div v-if="node.dependencies.length > 0" class="dep-row">
            <span>前置依赖：</span>
            <span v-for="dep in node.dependencies" :key="dep.dependsOnNodeId + dep.dependencyType" class="dep-chip" :class="dep.satisfied ? 'ok' : 'pending'">
              {{ dep.satisfied ? '✓' : '○' }} {{ dep.dependencyType }} ← {{ dep.dependsOnNodeKey ?? dep.dependsOnNodeId }}
            </span>
          </div>

          <p v-if="node.resultSummary" class="node-summary">{{ node.resultSummary }}</p>
          <p v-if="node.failureCode" class="node-error">失败代码：<code>{{ node.failureCode }}</code></p>

          <div v-if="node.attempts.length > 0" class="attempts-wrap">
            <div v-for="att in node.attempts" :key="att.attemptId" class="attempt-row">
              <div class="attempt-top">
                <strong>尝试 #{{ att.attemptNo }}</strong>
                <span class="pill" :class="statusTone(att.status)">{{ statusPrefix(att.status) }} {{ statusText(att.status) }}</span>
                <span class="pill provenance">{{ att.provenanceLabel }}</span>
                <span class="muted-small">耗时 {{ durationText(att.durationMs) }}</span>
                <span v-if="att.exitConfirmed !== null" class="muted-small">退出确认：{{ att.exitConfirmed ? '是' : '否' }}</span>
                <span class="muted-small">产物封存：{{ att.artifactSealed ? '是' : '否' }}</span>
              </div>
              <div class="attempt-meta">
                <span>执行器 <code>{{ att.executorKind }}</code>（{{ att.executionMode }}）</span>
                <span v-if="att.requestedModel">请求模型 <code>{{ att.requestedModel }}</code></span>
                <span v-if="att.modelVerificationStatus">核验 <code>{{ att.modelVerificationStatus }}</code></span>
                <span>开始 {{ dateText(att.startedAt) }}</span>
              </div>
              <p v-if="att.errorSummary" class="node-error">异常原因：{{ att.errorSummary }}</p>
              <div v-if="att.evidenceIds.length > 0" class="ev-links">
                <span>关联证据：</span>
                <button
                  v-for="evId in att.evidenceIds"
                  :key="evId"
                  type="button"
                  class="ev-btn"
                  @click="emit('inspectEvidence', { evidenceId: evId, requirementVersion: node.requirementVersion })"
                >
                  {{ evId }}
                </button>
              </div>
            </div>
          </div>
          <p v-else class="muted-small">尚无执行尝试记录。</p>
        </li>
      </ol>
    </section>

    <section v-if="review.timeline.planRevisions.length > 0 || review.timeline.disagreements.length > 0" class="two-panel">
      <div v-if="review.timeline.planRevisions.length > 0" class="sub-card">
        <h4>测试方案版本与补测修订（{{ review.timeline.planRevisions.length }}）</h4>
        <ul class="compact-list">
          <li v-for="rev in review.timeline.planRevisions" :key="rev.id">
            <div class="line-top">
              <strong>R{{ rev.requirementVersion }} · 修订 v{{ rev.revision }} · <code>{{ rev.verificationPlanVersion }}</code></strong>
              <span v-if="rev.previousPlanVersion" class="muted-small">前序 {{ rev.previousPlanVersion }}</span>
            </div>
            <p>{{ rev.changeReason }}</p>
            <small>用例 {{ rev.caseIds.length }} 项（新增 {{ rev.addedCaseIds.length }}：{{ rev.addedCaseIds.join(', ') || '无' }}）</small>
            <button type="button" class="ev-btn" @click="emit('inspectEvidence', { evidenceId: rev.planEvidenceId, requirementVersion: rev.requirementVersion, verificationPlanVersion: rev.verificationPlanVersion })">查看测试方案证据</button>
          </li>
        </ul>
      </div>

      <div v-if="review.timeline.disagreements.length > 0" class="sub-card">
        <h4>分歧分类与流转决策（{{ review.timeline.disagreements.length }}）</h4>
        <ul class="compact-list">
          <li v-for="dis in review.timeline.disagreements" :key="dis.decisionRecordId">
            <div class="line-top">
              <strong>{{ disagreementCategoryLabel(dis.category) }}</strong>
              <span class="muted-small">R{{ dis.requirementVersion }}<span v-if="dis.round"> · 第 {{ dis.round }} 轮</span> · 后续：<code>{{ dis.nextAction }}</code></span>
            </div>
            <p>{{ dis.reason }}</p>
            <small v-if="dis.criterionIds.length > 0">涉及验收项：{{ dis.criterionIds.join(', ') }}</small>
          </li>
        </ul>
      </div>
    </section>

    <details v-if="review.timeline.events.length > 0" class="event-details">
      <summary>
        编排事件审计记录（已生效 {{ review.timeline.events.length }} 条 · 去重 {{ review.timeline.deduplicatedEventCount }} · 拒绝 {{ review.timeline.rejectedEventCount }}）
      </summary>
      <ol class="event-list">
        <li v-for="ev in review.timeline.events" :key="ev.seq">
          <code>#{{ ev.seq }}</code>
          <span>{{ dateText(ev.createdAt) }}</span>
          <span>R{{ ev.requirementVersion }}</span>
          <span>{{ ev.summary }}</span>
        </li>
      </ol>
    </details>
  </div>
</template>

<style scoped>
.timeline-root{display:grid;gap:12px;min-width:0}
.provenance-strip{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;padding:10px 12px;border:1px solid #cad6e8;border-radius:8px;background:#f5f8fd;font-size:12px}
.provenance-strip>div{display:grid;gap:2px;min-width:0}
.provenance-strip strong{font-size:11px;color:#3d4c63}
.provenance-strip span{color:#26344a;overflow-wrap:anywhere}
.stop-card,.readonly-box,.sub-card{border:1px solid var(--border);border-radius:8px;padding:12px;display:grid;gap:8px;min-width:0;background:#fff}
.stop-card h4,.readonly-box h4,.sub-card h4,.req-head h4{margin:0;font-size:13px}
.box-head{display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap}
.kv-grid{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:5px 12px;margin:0;font-size:12px}
.kv-grid dt{color:var(--muted)}
.kv-grid dd{margin:0;min-width:0;overflow-wrap:anywhere}
.blocker-list{margin:0;padding-left:18px;display:grid;gap:4px;font-size:12px;color:#8e1c14}
.blocker-list li{overflow-wrap:anywhere}
.decision-card{border:1px solid #e7c27a;background:#fffbf2;border-radius:7px;padding:10px;display:grid;gap:6px;min-width:0}
.decision-card.ok{border-color:#b9e1c9;background:#f3fbf6}
.card-top{display:flex;justify-content:space-between;align-items:flex-start;gap:8px;flex-wrap:wrap;font-size:12px}
.muted-text{margin:0;font-size:12px;color:#4a5a73;overflow-wrap:anywhere}
.option-list{margin:0;padding-left:18px;font-size:11px;color:#3d4c63;display:grid;gap:3px}
.option-list li{overflow-wrap:anywhere}
.req-group{display:grid;gap:8px;min-width:0}
.req-head{display:flex;justify-content:space-between;align-items:flex-start;gap:8px;padding-bottom:6px;border-bottom:1px solid var(--border);flex-wrap:wrap}
.req-summary{display:block;font-size:12px;color:var(--muted);margin-top:2px;overflow-wrap:anywhere}
.timeline-nodes{list-style:none;padding:0;margin:0;display:grid;gap:9px;min-width:0}
.node-card{border:1px solid var(--border);border-left:4px solid #8a9bb3;border-radius:8px;padding:10px 12px;display:grid;gap:7px;min-width:0;background:#fff}
.node-card.ok{border-left-color:#2e9c6c}
.node-card.bad{border-left-color:#c54a3e;background:#fffafa}
.node-card.pending{border-left-color:#3e73c9;background:#f8fbff}
.node-card.muted{border-left-color:#98a6bb;background:#f8f9fb}
.node-card.programmatic_verifier{border-style:solid;box-shadow:inset 0 0 0 1px #e4edf9}
.node-head{display:flex;justify-content:space-between;align-items:flex-start;gap:8px;flex-wrap:wrap}
.node-title{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px;min-width:0}
.actor-tag{font-size:11px;font-weight:700;padding:2px 7px;border-radius:5px;background:#eaf0fa;color:#204f8f}
.actor-tag.programmatic_verifier{background:#e7f6f4;color:#0e6258}
.pill{font-size:11px;padding:2px 7px;border-radius:999px;font-weight:650;white-space:nowrap}
.pill.ok{background:#e8f6ee;color:#16794f}
.pill.bad{background:#fff0ef;color:#b42318}
.pill.pending{background:#fff1d8;color:#7c4d0d}
.pill.muted{background:#edf0f5;color:#526076}
.pill.neutral{background:#edf0f5;color:#3d4c63}
.pill.warn-tag{background:#fff0d6;color:#8a4f08}
.pill.info-tag{background:#e8f1ff;color:#1f4f93}
.pill.provenance{background:#f1f4f9;color:#42526b;font-weight:550}
.node-meta{display:flex;gap:10px;flex-wrap:wrap;font-size:11px;color:var(--muted);min-width:0}
.node-meta span{overflow-wrap:anywhere}
.dep-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:11px;color:var(--muted)}
.dep-chip{padding:1px 6px;border-radius:4px;border:1px solid var(--border);background:#fafbfc;overflow-wrap:anywhere}
.dep-chip.ok{border-color:#b9e1c9;color:#146844;background:#f3fbf6}
.node-summary{margin:0;font-size:12px;color:#2d3c52;overflow-wrap:anywhere}
.node-error{margin:0;font-size:12px;color:#a42a1e;overflow-wrap:anywhere}
.attempts-wrap{display:grid;gap:6px;padding-top:6px;border-top:1px dashed var(--border);min-width:0}
.attempt-row{background:#f8fafc;border:1px solid #e3e8f0;border-radius:6px;padding:8px 10px;display:grid;gap:5px;min-width:0}
.attempt-top{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px}
.attempt-meta{display:flex;gap:10px;flex-wrap:wrap;font-size:11px;color:var(--muted)}
.attempt-meta span{overflow-wrap:anywhere}
.muted-small{font-size:11px;color:var(--muted)}
.ev-links{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:11px;color:var(--muted)}
.ev-btn{padding:2px 7px;font-size:11px;font-family:var(--mono);background:#fff;border:1px solid #c5d1e2;color:#204f8f;border-radius:5px}
.ev-btn:hover{background:#edf4ff}
.link-btn{padding:0 4px;border:0;background:transparent;color:#204f8f;text-decoration:underline;font-family:var(--mono);font-size:11px}
.two-panel{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.compact-list{list-style:none;padding:0;margin:0;display:grid;gap:8px;font-size:12px}
.compact-list li{border-top:1px solid #eef1f6;padding-top:7px;display:grid;gap:4px;min-width:0}
.compact-list li:first-child{border-top:0;padding-top:0}
.compact-list p{margin:0;color:#3c4c63;overflow-wrap:anywhere}
.compact-list small{color:var(--muted);overflow-wrap:anywhere}
.line-top{display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap}
.event-details{border:1px solid var(--border);border-radius:8px;padding:9px 12px;background:#fafbfd;font-size:12px}
.event-details summary{cursor:pointer;font-weight:650;color:#34455d}
.event-list{list-style:none;padding:8px 0 0;margin:0;display:grid;gap:5px;font-size:11px}
.event-list li{display:flex;gap:8px;flex-wrap:wrap;border-top:1px solid #ebeff5;padding-top:4px;overflow-wrap:anywhere}
.empty-box{border:1px dashed var(--border);border-radius:8px;padding:18px;text-align:center;color:var(--muted);font-size:12px}
@media(max-width:700px){.provenance-strip,.two-panel{grid-template-columns:minmax(0,1fr)}.kv-grid{grid-template-columns:minmax(90px,auto) minmax(0,1fr)}}
</style>
