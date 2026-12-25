<script setup lang="ts">
import { computed } from "vue";
import type {
  CriterionReviewStatus,
  EvidenceInspectRequest,
  ReviewCandidateDetail,
  ReviewCriterionEvidenceItem,
  TaskReviewBundle,
} from "../reviewTypes";

const props = defineProps<{
  review: TaskReviewBundle;
  selectedCandidateId: string | null;
}>();

const emit = defineEmits<{
  selectCandidate: [candidateId: string];
  inspectEvidence: [req: EvidenceInspectRequest];
}>();

const selectedCandidate = computed<ReviewCandidateDetail | null>(() => {
  if (props.review.candidates.length === 0) return null;
  if (props.selectedCandidateId !== null) {
    const found = props.review.candidates.find((c) => c.candidateId === props.selectedCandidateId);
    if (found !== undefined) return found;
  }
  return props.review.candidates.find((c) => c.isCurrentFinal) ?? props.review.candidates[props.review.candidates.length - 1] ?? null;
});

const criteriaItems = computed<ReviewCriterionEvidenceItem[]>(() =>
  selectedCandidate.value !== null ? selectedCandidate.value.criteriaEvidence : props.review.fallbackCriteriaEvidence,
);

const latestCurrentReview = computed(() => {
  const cand = selectedCandidate.value;
  if (cand === null) return null;
  return cand.reviews.filter((r) => r.isCurrentPlan).at(-1) ?? null;
});

const historicalReviews = computed(() => {
  const cand = selectedCandidate.value;
  if (cand === null) return [];
  return cand.reviews.filter((r) => !r.isCurrentPlan);
});

function statusMeta(status: CriterionReviewStatus): { label: string; prefix: string; tone: string } {
  switch (status) {
    case "passed":
      return { label: "通过", prefix: "✓", tone: "ok" };
    case "failed":
      return { label: "不通过", prefix: "✕", tone: "bad" };
    case "insufficient_evidence":
      return { label: "证据不足", prefix: "!", tone: "pending" };
    case "not_executed":
      return { label: "未执行", prefix: "○", tone: "muted" };
    case "invalidated":
      return { label: "已失效", prefix: "⊘", tone: "bad" };
  }
}

function reviewerStatusLabel(status: "pass" | "fail" | "insufficient_evidence"): string {
  if (status === "pass") return "✓ 通过";
  if (status === "fail") return "✕ 不通过";
  return "! 证据不足";
}

function gateTone(status: string): string {
  if (status === "passed" || status === "approved") return "ok";
  if (status === "failed" || status === "request_changes" || status === "blocked" || status === "invalid_evidence") return "bad";
  return "pending";
}

function hardCheckLabel(id: string): string {
  const map: Readonly<Record<string, string>> = {
    allowed_paths_only: "允许修改路径白名单",
    protected_paths_untouched: "受保护路径未改动（含干净副本核对）",
    forbidden_behavior_static: "禁止行为静态检查（发送/子进程/网络）",
  };
  return map[id] ?? id;
}
</script>

<template>
  <div class="ac-root" data-testid="review-acceptance">
    <div v-if="review.candidates.length > 1" class="cand-switch-bar">
      <span>按候选查看验收证据：</span>
      <button
        v-for="cand in review.candidates"
        :key="cand.candidateId"
        type="button"
        class="switch-pill"
        :class="{ active: selectedCandidate?.candidateId === cand.candidateId }"
        @click="emit('selectCandidate', cand.candidateId)"
      >
        第 {{ cand.round }} 轮 · R{{ cand.requirementVersion }} · {{ cand.lifecycleLabel }}
      </button>
    </div>

    <div v-if="selectedCandidate && !selectedCandidate.isCurrentFinal" class="inline-banner warn" role="status">
      <strong>历史候选警示（{{ selectedCandidate.lifecycleLabel }}）</strong>
      <span>历史候选的通过记录不代表当前有效结论；只有当前最终候选通过最新测试方案、硬性检查、独立审阅与编排器授权后才具备离线演练交付资格。</span>
    </div>

    <section v-if="selectedCandidate" class="three-way-card" aria-label="三方独立结论区分">
      <div class="section-head">
        <h4>程序验证 · 硬性检查 · Reviewer 判断 · 编排器最终授权（互不替代）</h4>
        <span class="muted-small">候选 <code>{{ selectedCandidate.candidateId }}</code> · 方案 <code>{{ selectedCandidate.currentPlanVersion ?? '尚未封存' }}</code></span>
      </div>
      <div class="gate-grid">
        <div class="gate-box" :class="gateTone(selectedCandidate.threeWayGate.programmaticVerification.status)">
          <span>① 程序验证器</span>
          <strong>{{ selectedCandidate.threeWayGate.programmaticVerification.label }}</strong>
          <p>{{ selectedCandidate.threeWayGate.programmaticVerification.summary }}</p>
        </div>
        <div class="gate-box" :class="gateTone(selectedCandidate.threeWayGate.hardChecks.status)">
          <span>② 硬性检查</span>
          <strong>{{ selectedCandidate.threeWayGate.hardChecks.label }}</strong>
          <p>{{ selectedCandidate.threeWayGate.hardChecks.summary }}</p>
        </div>
        <div class="gate-box" :class="gateTone(selectedCandidate.threeWayGate.reviewerJudgment.status)">
          <span>③ Reviewer 独立审阅</span>
          <strong>{{ selectedCandidate.threeWayGate.reviewerJudgment.label }}</strong>
          <p>{{ selectedCandidate.threeWayGate.reviewerJudgment.summary }}</p>
        </div>
        <div class="gate-box" :class="selectedCandidate.threeWayGate.orchestratorAuthorization.authorized ? 'ok' : 'bad'">
          <span>④ 编排器最终授权</span>
          <strong>{{ selectedCandidate.threeWayGate.orchestratorAuthorization.authorized ? '✓ 已授权（仅离线）' : '✕ 未授权' }}</strong>
          <p>{{ selectedCandidate.threeWayGate.orchestratorAuthorization.reason }}</p>
        </div>
      </div>
    </section>

    <section v-if="selectedCandidate" class="two-panel">
      <div class="sub-card">
        <h4>硬性检查明细</h4>
        <p v-if="selectedCandidate.hardChecks.length === 0" class="muted-small">
          {{ selectedCandidate.historicalHardChecks.length > 0 ? '当前测试方案尚未完成硬性检查；以下历史方案结果已过期，不代表当前结论。' : '尚未生成完整的硬性检查结果（需先具备有效封存 Diff 与当前方案程序验证报告）。' }}
        </p>
        <ul v-else class="check-list">
          <li v-for="hc in selectedCandidate.hardChecks" :key="hc.id" :class="hc.passed ? 'ok' : 'bad'">
            <div class="line-top">
              <strong>{{ hc.passed ? '✓' : '✕' }} {{ hardCheckLabel(hc.id) }}</strong>
              <code>{{ hc.id }}</code>
            </div>
            <p>{{ hc.reason }}</p>
          </li>
        </ul>
        <details v-if="selectedCandidate.historicalHardChecks.length > 0" class="hist-details">
          <summary>
            历史测试方案硬性检查（方案 {{ selectedCandidate.historicalHardChecksPlanVersion ?? '旧方案' }} · 已过期，不替代当前检查）
          </summary>
          <ul class="check-list">
            <li v-for="hc in selectedCandidate.historicalHardChecks" :key="`hist-${hc.id}`" class="stale">
              <div class="line-top">
                <strong>{{ hc.passed ? '✓ 历史通过' : '✕ 历史失败' }} {{ hardCheckLabel(hc.id) }}</strong>
                <code>{{ hc.id }}</code>
              </div>
              <p>{{ hc.reason }}</p>
            </li>
          </ul>
        </details>
      </div>

      <div class="sub-card">
        <h4>Reviewer 审阅结论与独立性核验</h4>
        <template v-if="latestCurrentReview">
          <div v-if="!latestCurrentReview.integrityValid" class="inline-banner error">
            <strong>审阅报告校验失败</strong>
            <span>{{ latestCurrentReview.validationError }}</span>
          </div>
          <template v-else>
            <dl class="kv-grid">
              <dt>审阅结论</dt><dd><code>{{ latestCurrentReview.verdict }}</code>（当前测试方案 · {{ latestCurrentReview.verificationPlanVersion ?? '—' }}）</dd>
              <dt>会话隔离</dt><dd>{{ latestCurrentReview.freshSessionVerified ? '✓ 独立新会话（与 Dev/Tester 会话不同）' : '✕ 未核验独立会话' }}</dd>
              <dt>会话标识</dt><dd><code>{{ latestCurrentReview.reviewerSessionId ?? '—' }}</code></dd>
              <dt>独立性策略 / 实际层级</dt>
              <dd>
                <code>{{ latestCurrentReview.independence?.policy ?? 'unknown' }}</code> →
                <code>{{ latestCurrentReview.independence?.effectiveLevel ?? 'unverified' }}</code>
                （{{ latestCurrentReview.independence?.passed ? '满足策略' : '未满足策略' }}）
              </dd>
              <dt>审阅摘要</dt><dd>{{ latestCurrentReview.summary }}</dd>
            </dl>
            <div v-if="latestCurrentReview.risks.length > 0" class="risk-box">
              <strong>Reviewer 提示与剩余风险：</strong>
              <ul>
                <li v-for="(risk, idx) in latestCurrentReview.risks" :key="idx">{{ risk }}</li>
              </ul>
            </div>
            <button
              type="button"
              class="ev-btn"
              @click="emit('inspectEvidence', { evidenceId: latestCurrentReview.evidenceId, candidateId: selectedCandidate.candidateId, requirementVersion: selectedCandidate.requirementVersion, verificationPlanVersion: latestCurrentReview.verificationPlanVersion })"
            >
              查看审阅报告证据 {{ latestCurrentReview.evidenceId }}
            </button>
          </template>
        </template>
        <p v-else class="muted-small">
          {{ historicalReviews.length > 0 ? 'Reviewer 尚未在当前测试方案下完成独立审阅（旧方案审阅记录已过期，不得视为当前同意）。' : 'Reviewer 尚未对该候选执行独立审阅（不得将未执行视为同意）。' }}
        </p>
        <details v-if="historicalReviews.length > 0" class="hist-details">
          <summary>历史测试方案审阅记录（{{ historicalReviews.length }} 条 · 已过期）</summary>
          <ul class="ev-items">
            <li v-for="hr in historicalReviews" :key="hr.evidenceId" class="stale">
              <div class="line-top">
                <strong>结论 <code>{{ hr.verdict ?? '无效' }}</code></strong>
                <span class="mini-pill muted">旧方案 {{ hr.verificationPlanVersion ?? '—' }}</span>
              </div>
              <p>{{ hr.summary ?? hr.validationError ?? '无摘要' }}</p>
              <button
                type="button"
                class="ev-btn"
                @click="emit('inspectEvidence', { evidenceId: hr.evidenceId, candidateId: selectedCandidate.candidateId, requirementVersion: selectedCandidate.requirementVersion, verificationPlanVersion: hr.verificationPlanVersion })"
              >
                查看历史审阅证据 {{ hr.evidenceId }}
              </button>
            </li>
          </ul>
        </details>
      </div>
    </section>

    <section class="ac-list-section" aria-label="逐项验收标准证据">
      <div class="section-head">
        <h4>逐项验收标准（冻结 acceptanceCriteria）</h4>
        <span class="muted-small">共 {{ criteriaItems.length }} 项 · 无实际记录时明确标记缺失，绝不将未执行视为通过</span>
      </div>

      <div v-if="criteriaItems.length === 0" class="empty-box">当前任务尚未冻结验收标准。</div>

      <article v-for="ac in criteriaItems" :key="ac.id" class="ac-card" :class="statusMeta(ac.status).tone" :data-testid="`ac-card-${ac.id}`">
        <header class="ac-head">
          <div class="ac-title">
            <span class="ac-id-badge">{{ ac.id }}</span>
            <strong>{{ ac.description }}</strong>
          </div>
          <span class="pill" :class="statusMeta(ac.status).tone">
            {{ statusMeta(ac.status).prefix }} {{ statusMeta(ac.status).label }}
          </span>
        </header>

        <p class="ac-reason">{{ ac.statusReason }}</p>

        <div class="ac-meta">
          <span>需求版本 <code>R{{ ac.requirementVersion }}</code></span>
          <span>候选 <code>{{ ac.candidateId ?? '尚未生成' }}</code></span>
          <span>测试方案 <code>{{ ac.verificationPlanVersion ?? '尚未封存' }}</code></span>
          <span v-if="ac.verificationMethod">验收方式：{{ ac.verificationMethod }}</span>
          <span>证据来源：{{ ac.provenance.join(' · ') }}</span>
        </div>

        <div class="layer-grid" aria-label="分层验证状态">
          <div class="layer-item" :class="ac.verificationLayers.baselineVerification.recorded ? 'ok' : 'muted'">
            <strong>基线验证</strong>
            <span>{{ ac.verificationLayers.baselineVerification.recorded ? '已记录' : '未单独记录' }}</span>
            <small>{{ ac.verificationLayers.baselineVerification.summary }}</small>
          </div>
          <div class="layer-item" :class="ac.verificationLayers.candidateVerification.passed === true ? 'ok' : ac.verificationLayers.candidateVerification.passed === false ? 'bad' : 'muted'">
            <strong>候选验证</strong>
            <span>{{ ac.verificationLayers.candidateVerification.passed === true ? '✓ 通过' : ac.verificationLayers.candidateVerification.passed === false ? '✕ 失败' : ac.verificationLayers.candidateVerification.stale ? '⊘ 旧方案已过期' : '○ 未执行' }}</span>
            <small>{{ ac.verificationLayers.candidateVerification.summary }}</small>
          </div>
          <div class="layer-item" :class="ac.verificationLayers.cleanCopyReplay.passed === true ? 'ok' : ac.verificationLayers.cleanCopyReplay.passed === false ? 'bad' : 'muted'">
            <strong>干净副本重放</strong>
            <span>{{ ac.verificationLayers.cleanCopyReplay.passed === true ? '✓ 已验证' : ac.verificationLayers.cleanCopyReplay.passed === false ? '✕ 未通过' : ac.verificationLayers.cleanCopyReplay.stale ? '⊘ 旧方案已过期' : '○ 无当前记录' }}</span>
            <small>{{ ac.verificationLayers.cleanCopyReplay.summary }}</small>
          </div>
          <div class="layer-item" :class="ac.verificationLayers.hardChecks.passed === true ? 'ok' : ac.verificationLayers.hardChecks.passed === false ? 'bad' : 'muted'">
            <strong>硬性检查</strong>
            <span>{{ ac.verificationLayers.hardChecks.passed === true ? '✓ 通过' : ac.verificationLayers.hardChecks.passed === false ? '✕ 失败' : ac.verificationLayers.hardChecks.stale ? '⊘ 旧方案已过期' : '○ 未执行' }}</span>
            <small>{{ ac.verificationLayers.hardChecks.summary }}</small>
          </div>
        </div>

        <div class="evidence-columns">
          <div class="ev-col">
            <h5>Tester 独立测试用例</h5>
            <p v-if="ac.testerCases.length === 0" class="muted-small">缺失：尚无封存的独立测试用例。</p>
            <ul v-else class="ev-items">
              <li v-for="tc in ac.testerCases" :key="`${tc.verificationPlanVersion}-${tc.caseId}`" :class="{ stale: !tc.isCurrentPlan }">
                <div class="line-top">
                  <code>{{ tc.caseId }}</code>
                  <span class="mini-pill" :class="tc.isCurrentPlan ? 'ok' : 'muted'">
                    {{ tc.isCurrentPlan ? `当前方案 v${tc.planRevision}` : `历史方案 v${tc.planRevision}` }}
                  </span>
                  <span v-if="tc.isAddedInRevision" class="mini-pill info">＋ 补测新增</span>
                </div>
                <p><strong>{{ tc.title }}</strong></p>
                <p class="muted-small">预期：{{ tc.expectedBehavior }}</p>
              </li>
            </ul>
          </div>

          <div class="ev-col">
            <h5>程序验证实际结果</h5>
            <template v-if="ac.currentProgrammaticResults.length > 0">
              <ul class="ev-items">
                <li v-for="pc in ac.currentProgrammaticResults" :key="`${pc.evidenceId}-${pc.caseId}`" :class="pc.passed ? 'ok' : 'bad'">
                  <div class="line-top">
                    <strong>{{ pc.passed ? '✓ 通过' : '✕ 失败' }} · <code>{{ pc.caseId }}</code></strong>
                    <span class="mini-pill ok">当前方案 {{ pc.verificationPlanVersion }}</span>
                  </div>
                  <p>输入/复现：{{ pc.minimalRepro }}</p>
                  <p>预期：{{ pc.expected }}</p>
                  <p>实际：{{ pc.actual }}</p>
                  <p v-if="pc.message" class="err-line">失败原因：{{ pc.message }}</p>
                  <button
                    type="button"
                    class="ev-btn"
                    @click="emit('inspectEvidence', { evidenceId: pc.evidenceId, candidateId: ac.candidateId, requirementVersion: ac.requirementVersion, verificationPlanVersion: pc.verificationPlanVersion })"
                  >
                    查看验证证据 {{ pc.evidenceId }}
                  </button>
                </li>
              </ul>
            </template>
            <p v-else class="muted-small">当前测试方案下尚无程序实测记录。</p>

            <details v-if="ac.historicalProgrammaticResults.length > 0" class="hist-details">
              <summary>历史测试方案实测记录（{{ ac.historicalProgrammaticResults.length }} 项 · 已过期，不替代当前结论）</summary>
              <ul class="ev-items">
                <li v-for="pc in ac.historicalProgrammaticResults" :key="`hist-${pc.evidenceId}-${pc.caseId}`" class="stale">
                  <div class="line-top">
                    <strong>{{ pc.passed ? '✓ 历史通过' : '✕ 历史失败' }} · <code>{{ pc.caseId }}</code></strong>
                    <span class="mini-pill muted">旧方案 {{ pc.verificationPlanVersion }}</span>
                  </div>
                  <p>实际：{{ pc.actual }}</p>
                </li>
              </ul>
            </details>
          </div>

          <div class="ev-col">
            <h5>Reviewer 独立判断</h5>
            <div v-if="ac.reviewerCurrent" class="rev-item" :class="ac.reviewerCurrent.status === 'pass' ? 'ok' : ac.reviewerCurrent.status === 'fail' ? 'bad' : 'pending'">
              <div class="line-top">
                <strong>{{ reviewerStatusLabel(ac.reviewerCurrent.status) }}</strong>
                <span class="mini-pill ok">当前方案 {{ ac.reviewerCurrent.verificationPlanVersion ?? '—' }}</span>
              </div>
              <p>{{ ac.reviewerCurrent.evidence }}</p>
              <button
                type="button"
                class="ev-btn"
                @click="emit('inspectEvidence', { evidenceId: ac.reviewerCurrent.evidenceId, candidateId: ac.candidateId, requirementVersion: ac.requirementVersion, verificationPlanVersion: ac.reviewerCurrent.verificationPlanVersion })"
              >
                查看审阅证据 {{ ac.reviewerCurrent.evidenceId }}
              </button>
            </div>
            <p v-else class="muted-small">缺失：Reviewer 尚未在当前测试方案下给出该项独立结论。</p>

            <details v-if="ac.reviewerHistorical.length > 0" class="hist-details">
              <summary>历史方案审阅记录（{{ ac.reviewerHistorical.length }} 项 · 已过期）</summary>
              <ul class="ev-items">
                <li v-for="hr in ac.reviewerHistorical" :key="hr.evidenceId" class="stale">
                  <div class="line-top">
                    <strong>{{ reviewerStatusLabel(hr.status) }}</strong>
                    <span class="mini-pill muted">旧方案 {{ hr.verificationPlanVersion ?? '—' }}</span>
                  </div>
                  <p>{{ hr.evidence }}</p>
                </li>
              </ul>
            </details>
          </div>
        </div>
      </article>
    </section>
  </div>
</template>

<style scoped>
.ac-root{display:grid;gap:12px;min-width:0}
.cand-switch-bar{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px;color:var(--muted)}
.switch-pill{padding:4px 9px;font-size:11px;border-radius:999px;border:1px solid var(--border);background:#fff}
.switch-pill.active{border-color:#3e73c9;background:#eef5ff;color:#1e4d91;font-weight:650}
.inline-banner{padding:10px 12px;border-radius:7px;font-size:12px;display:flex;gap:8px;align-items:center;flex-wrap:wrap;overflow-wrap:anywhere}
.inline-banner.warn{background:#fff8e8;color:#6d5017;border:1px solid #edcf91}
.inline-banner.error{background:#fff0ef;color:#8e1c14;border:1px solid #efc0ba}
.three-way-card,.sub-card{border:1px solid var(--border);border-radius:8px;padding:12px;display:grid;gap:9px;min-width:0;background:#fff}
.section-head{display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap}
.section-head h4,.sub-card h4{margin:0;font-size:13px}
.gate-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px}
.gate-box{border:1px solid var(--border);border-radius:7px;padding:8px 10px;display:grid;gap:4px;min-width:0;font-size:11px}
.gate-box.ok{border-color:#b9e1c9;background:#f4fbf7}
.gate-box.bad{border-color:#efc0ba;background:#fff6f5}
.gate-box.pending{border-color:#ead29b;background:#fffbf0}
.gate-box span{color:var(--muted);font-weight:650}
.gate-box strong{font-size:12px;overflow-wrap:anywhere}
.gate-box p{margin:0;color:#405069;overflow-wrap:anywhere}
.two-panel{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.check-list{list-style:none;padding:0;margin:0;display:grid;gap:7px;font-size:12px}
.check-list li{border:1px solid var(--border);border-left:3px solid #98a6bb;border-radius:6px;padding:7px 9px;display:grid;gap:3px;min-width:0}
.check-list li.ok{border-left-color:#2e9c6c;background:#f8fcf9}
.check-list li.bad{border-left-color:#c54a3e;background:#fff8f7}
.check-list p{margin:0;font-size:11px;color:#405069;overflow-wrap:anywhere}
.kv-grid{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:5px 12px;margin:0;font-size:12px}
.kv-grid dt{color:var(--muted)}
.kv-grid dd{margin:0;min-width:0;overflow-wrap:anywhere}
.risk-box{background:#fffaf0;border:1px solid #ead29b;border-radius:6px;padding:8px 10px;font-size:11px;color:#6d5017}
.risk-box ul{margin:4px 0 0;padding-left:16px;display:grid;gap:3px}
.risk-box li{overflow-wrap:anywhere}
.ac-list-section{display:grid;gap:10px;min-width:0}
.ac-card{border:1px solid var(--border);border-left:4px solid #8a9bb3;border-radius:8px;padding:12px;display:grid;gap:9px;min-width:0;background:#fff}
.ac-card.ok{border-left-color:#2e9c6c}
.ac-card.bad{border-left-color:#c54a3e;background:#fffbfa}
.ac-card.pending{border-left-color:#d4922a;background:#fffdf7}
.ac-card.muted{border-left-color:#98a6bb;background:#fafbfd}
.ac-head{display:flex;justify-content:space-between;align-items:flex-start;gap:10px;flex-wrap:wrap}
.ac-title{display:flex;align-items:flex-start;gap:8px;min-width:0;flex:1 1 240px;font-size:13px}
.ac-title strong{overflow-wrap:anywhere}
.ac-id-badge{font-family:var(--mono);font-size:11px;font-weight:700;padding:2px 7px;border-radius:5px;background:#1f3b66;color:#fff;flex:none}
.pill{font-size:11px;padding:2px 8px;border-radius:999px;font-weight:650;white-space:nowrap}
.pill.ok{background:#e8f6ee;color:#16794f}
.pill.bad{background:#fff0ef;color:#b42318}
.pill.pending{background:#fff1d8;color:#7c4d0d}
.pill.muted{background:#edf0f5;color:#526076}
.ac-reason{margin:0;font-size:12px;color:#34455d;overflow-wrap:anywhere}
.ac-meta{display:flex;gap:10px;flex-wrap:wrap;font-size:11px;color:var(--muted)}
.ac-meta span{overflow-wrap:anywhere}
.layer-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:7px}
.layer-item{border:1px solid var(--border);border-radius:6px;padding:7px 9px;display:grid;gap:2px;font-size:11px;min-width:0;background:#fafbfd}
.layer-item.ok{border-color:#b9e1c9;background:#f4fbf7}
.layer-item.bad{border-color:#efc0ba;background:#fff5f4}
.layer-item strong{font-size:11px;color:#26344a}
.layer-item span{font-weight:650}
.layer-item small{color:var(--muted);overflow-wrap:anywhere}
.evidence-columns{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:9px;min-width:0}
.ev-col{border:1px solid #e3e8f0;border-radius:7px;padding:9px;display:grid;gap:7px;align-content:start;min-width:0;background:#fbfcfe}
.ev-col h5{margin:0;font-size:12px;color:#2b3c55}
.ev-items{list-style:none;padding:0;margin:0;display:grid;gap:7px;font-size:11px}
.ev-items li,.rev-item{border:1px solid #e2e7f0;border-radius:6px;padding:7px 8px;background:#fff;display:grid;gap:4px;min-width:0}
.ev-items li.ok,.rev-item.ok{border-color:#b9e1c9}
.ev-items li.bad,.rev-item.bad{border-color:#efc0ba;background:#fff8f7}
.ev-items li.pending,.rev-item.pending{border-color:#ead29b;background:#fffdf6}
.ev-items li.stale{opacity:.82;background:#f5f7fa;border-style:dashed}
.ev-items p,.rev-item p{margin:0;color:#34455d;overflow-wrap:anywhere}
.err-line{color:#a42a1e!important}
.line-top{display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap}
.mini-pill{font-size:10px;padding:1px 6px;border-radius:999px;font-weight:650}
.mini-pill.ok{background:#e8f6ee;color:#146844}
.mini-pill.muted{background:#edf0f5;color:#526076}
.mini-pill.info{background:#e8f1ff;color:#1f4f93}
.ev-btn{justify-self:start;padding:3px 7px;font-size:10px;font-family:var(--mono);border:1px solid #c5d1e2;color:#204f8f;background:#fff;border-radius:5px}
.ev-btn:hover{background:#edf4ff}
.hist-details{font-size:11px;color:var(--muted)}
.hist-details summary{cursor:pointer;font-weight:600}
.muted-small{font-size:11px;color:var(--muted);margin:0;overflow-wrap:anywhere}
.empty-box{border:1px dashed var(--border);border-radius:8px;padding:18px;text-align:center;color:var(--muted);font-size:12px}
@media(max-width:980px){.gate-grid,.layer-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.evidence-columns{grid-template-columns:minmax(0,1fr)}}
@media(max-width:700px){.gate-grid,.layer-grid,.two-panel{grid-template-columns:minmax(0,1fr)}.kv-grid{grid-template-columns:minmax(90px,auto) minmax(0,1fr)}}
</style>
