<script setup lang="ts">
import { onBeforeUnmount, ref } from "vue";
import type { ReviewDeliverySummary } from "../reviewTypes";

const props = defineProps<{
  summary: ReviewDeliverySummary;
  recordCorrupted: boolean;
  supervised?: boolean;
  completed?: boolean;
}>();

const copyStatus = ref<"idle" | "copied" | "failed">("idle");
let copyTimer: ReturnType<typeof setTimeout> | undefined;

onBeforeUnmount(() => {
  if (copyTimer !== undefined) clearTimeout(copyTimer);
  copyTimer = undefined;
});

function shortHash(hash: string | null): string {
  return hash === null ? "—" : hash.slice(0, 12);
}

async function copyCommitMessage(): Promise<void> {
  const text = props.summary.commitSuggestion.message;
  if (copyTimer !== undefined) clearTimeout(copyTimer);
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      copyStatus.value = "copied";
    } else {
      const textarea = document.createElement("textarea");
      textarea.value = text;
      textarea.setAttribute("readonly", "true");
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      document.body.appendChild(textarea);
      textarea.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(textarea);
      copyStatus.value = ok ? "copied" : "failed";
    }
  } catch {
    try {
      const textarea = document.createElement("textarea");
      textarea.value = text;
      textarea.setAttribute("readonly", "true");
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      document.body.appendChild(textarea);
      textarea.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(textarea);
      copyStatus.value = ok ? "copied" : "failed";
    } catch {
      copyStatus.value = "failed";
    }
  }
  copyTimer = setTimeout(() => {
    copyStatus.value = "idle";
  }, 3000);
}
</script>

<template>
  <div class="delivery-root" data-testid="review-delivery-summary">
    <section class="eligibility-grid" aria-label="交付资格区分">
      <div v-if="supervised" class="elig-card">
        <span>受控项目候选</span>
        <strong>{{ recordCorrupted ? '交付记录待核查' : completed ? '已完成交付' : summary.fixtureDeliveryEligible ? '候选已通过验证' : '候选尚未通过验证' }}</strong>
        <p v-if="!recordCorrupted">{{ summary.authorizationBasis }}</p>
      </div>
      <div v-else class="elig-card" :class="summary.fixtureDeliveryEligible ? 'ok' : 'bad'">
        <span>fixtureDeliveryEligible · 本地待推送预览资格</span>
        <strong>{{ summary.fixtureDeliveryEligible ? (summary.targetBranch ? '✓ 满足（隔离项目本地待推送预览）' : '✓ 满足（仅限离线 Mock 样例）') : '✕ 不满足' }}</strong>
        <p v-if="!recordCorrupted">{{ summary.authorizationBasis }}</p>
      </div>
      <div v-if="recordCorrupted" class="elig-card bad">
        <span>realDeliveryAuthorized · 真实仓库交付授权</span>
        <strong>⊘ false（交付记录校验失败，待人工核查）</strong>
        <p>已保留历史记录。核查完成前禁止重复提交或推送。</p>
      </div>
      <div v-else-if="supervised && completed" class="elig-card locked">
        <span>历史交付回执</span>
        <strong>本次交付已结束</strong>
        <p>请核对提交与分支，当前宿主权限见下方交付面板。</p>
      </div>
      <div v-else class="elig-card" :class="summary.realDeliveryAuthorized ? 'ok' : 'locked'">
        <span>realDeliveryAuthorized · 真实仓库交付授权</span>
        <strong v-if="supervised">{{ summary.realDeliveryAuthorized ? '当前授权有效' : '当前授权未就绪' }}</strong>
        <strong v-else-if="summary.realDeliveryAuthorized">✓ true（程序门禁已通过，须在下方交付器人工确认后提交并推送）</strong>
        <strong v-else>⊘ false（仅到本地待推送预览，固定禁止真实推送）</strong>
        <p v-if="supervised">核对候选、目标和权限后，由人工确认推送。</p>
        <p v-else-if="summary.realDeliveryAuthorized">打开交付面板仅做只读核对，不产生任何提交或推送；仅在用户明确勾选并点击“提交并推送”后才由独立交付器执行。</p>
        <p v-else>当前仅提供本地待推送预览与中文提交建议复制，不执行 git add / commit / push，也不修改任何已登记真实仓库。</p>
      </div>
    </section>

    <section class="summary-card">
      <h4>当前候选与变更范围</h4>
      <dl class="kv-grid">
        <dt>当前最终候选</dt>
        <dd>
          <code v-if="summary.currentCandidateId">{{ summary.currentCandidateId }}</code>
          <span v-else>尚未生成封存候选</span>
          <span v-if="summary.currentCandidateRound !== null">（第 {{ summary.currentCandidateRound }} 轮 · 摘要 <code>{{ shortHash(summary.currentCandidateDigest) }}</code>）</span>
        </dd>
        <dt>冻结基线</dt><dd><code>{{ summary.baselineRef }}</code></dd>
        <template v-if="summary.targetBranch">
          <dt>拟建目标新分支</dt><dd data-testid="delivery-target-branch"><code>{{ summary.targetBranch }}</code>（仅预览，不自动创建或推送）</dd>
        </template>
        <template v-if="summary.reworkReason">
          <dt>返工原因</dt><dd data-testid="delivery-rework-reason">{{ summary.reworkReason }}</dd>
        </template>
        <dt>修改范围</dt>
        <dd>
          <span>{{ summary.changedFiles.length }} 个文件</span> ·
          <span class="add-stat">+{{ summary.additions }}</span>
          <span class="del-stat">-{{ summary.deletions }}</span>
          <ul v-if="summary.changedFiles.length > 0" class="file-chips">
            <li v-for="file in summary.changedFiles" :key="file"><code>{{ file }}</code></li>
          </ul>
        </dd>
        <dt>程序验证摘要</dt>
        <dd data-testid="delivery-verification-summary">
          <template v-if="summary.verificationSummary.executed">
            {{ summary.verificationSummary.passed ? '✓ 通过' : '✕ 未通过' }} ·
            用例 {{ summary.verificationSummary.passedCases }}/{{ summary.verificationSummary.totalCases }}
            （失败 {{ summary.verificationSummary.failedCases }}） ·
            方案 <code>{{ summary.verificationSummary.planVersion ?? '—' }}</code> ·
            干净副本重放：{{ summary.verificationSummary.cleanReplayVerified ? '已验证' : '未通过' }} ·
            硬性检查：{{ summary.verificationSummary.hardChecksPassed }}/{{ summary.verificationSummary.hardChecksTotal }}
          </template>
          <template v-else-if="summary.verificationSummary.status === 'stale'">
            <strong class="state-stale">⊘ 当前方案尚未重测（旧方案已过期）</strong>
            <span v-if="summary.verificationSummary.planVersion"> · 当前方案 <code>{{ summary.verificationSummary.planVersion }}</code></span>
            <span v-if="summary.verificationSummary.diagnostic"> · {{ summary.verificationSummary.diagnostic }}</span>
          </template>
          <template v-else-if="summary.verificationSummary.status === 'missing'">
            <strong class="state-bad">✕ 当前程序验证必要证据缺失</strong>
            <span v-if="summary.verificationSummary.diagnostic"> · {{ summary.verificationSummary.diagnostic }}</span>
          </template>
          <template v-else-if="summary.verificationSummary.status === 'corrupted'">
            <strong class="state-bad">✕ 当前程序验证证据损坏</strong>
            <span v-if="summary.verificationSummary.diagnostic"> · {{ summary.verificationSummary.diagnostic }}</span>
          </template>
          <template v-else>
            <span>尚未执行程序验证</span>
            <span v-if="summary.verificationSummary.diagnostic"> · {{ summary.verificationSummary.diagnostic }}</span>
          </template>
          <p v-if="summary.verificationSummary.historicalFallback" class="historical-fallback" data-testid="delivery-verification-historical">
            历史方案记录（{{ summary.verificationSummary.historicalFallback.statusLabel }}，不代表当前结论）：
            方案 <code>{{ summary.verificationSummary.historicalFallback.planVersion ?? '—' }}</code> ·
            用例 {{ summary.verificationSummary.historicalFallback.passedCases }}/{{ summary.verificationSummary.historicalFallback.totalCases }} ·
            干净副本重放：{{ summary.verificationSummary.historicalFallback.cleanReplayVerified ? '曾通过' : '未通过' }} ·
            硬性检查：{{ summary.verificationSummary.historicalFallback.hardChecksPassed }}/{{ summary.verificationSummary.historicalFallback.hardChecksTotal }}
          </p>
        </dd>
        <dt>独立审阅摘要</dt>
        <dd data-testid="delivery-review-summary">
          <template v-if="summary.reviewSummary.executed">
            结论 <code>{{ summary.reviewSummary.verdict }}</code>
            <span v-if="summary.reviewSummary.planVersion">（方案 <code>{{ summary.reviewSummary.planVersion }}</code>）</span> ·
            新会话核验：{{ summary.reviewSummary.freshSessionVerified ? '✓ 通过' : '✕ 未通过' }} ·
            独立性策略 <code>{{ summary.reviewSummary.independencePolicy }}</code> →
            实际层级 <code>{{ summary.reviewSummary.independenceEffectiveLevel ?? 'unverified' }}</code>
          </template>
          <template v-else-if="summary.reviewSummary.status === 'stale'">
            <strong class="state-stale">⊘ 当前方案尚未完成独立审阅（旧方案已过期）</strong>
            <span v-if="summary.reviewSummary.diagnostic"> · {{ summary.reviewSummary.diagnostic }}</span>
          </template>
          <template v-else-if="summary.reviewSummary.status === 'missing'">
            <strong class="state-bad">✕ 当前审阅必要证据缺失</strong>
            <span v-if="summary.reviewSummary.diagnostic"> · {{ summary.reviewSummary.diagnostic }}</span>
          </template>
          <template v-else-if="summary.reviewSummary.status === 'corrupted'">
            <strong class="state-bad">✕ 当前审阅证据损坏</strong>
            <span v-if="summary.reviewSummary.diagnostic"> · {{ summary.reviewSummary.diagnostic }}</span>
          </template>
          <template v-else>
            <span>Reviewer 尚未执行独立审阅</span>
            <span v-if="summary.reviewSummary.diagnostic"> · {{ summary.reviewSummary.diagnostic }}</span>
          </template>
          <p v-if="summary.reviewSummary.historicalFallback" class="historical-fallback" data-testid="delivery-review-historical">
            历史方案审阅（{{ summary.reviewSummary.historicalFallback.statusLabel }}，不代表当前结论）：
            方案 <code>{{ summary.reviewSummary.historicalFallback.planVersion ?? '—' }}</code> ·
            结论 <code>{{ summary.reviewSummary.historicalFallback.verdict ?? '—' }}</code>
          </p>
        </dd>
      </dl>
    </section>

    <section class="two-panel">
      <div class="summary-card">
        <h4>未满足条件（{{ summary.unmetConditions.length }}）</h4>
        <p v-if="supervised && !summary.unmetConditions.length" class="ok-note">候选验证完成。交付状态以交付器记录为准。</p>
        <p v-else-if="summary.unmetConditions.length === 0" class="ok-note">✓ {{ summary.targetBranch ? '当前候选已满足隔离项目演练的本地待推送预览条件（仍不代表真实仓库交付或推送授权）。' : '当前候选已满足离线 Mock 演练的本地交付检查条件（仍不代表真实仓库交付授权）。' }}</p>
        <ul v-else class="bullet-list bad">
          <li v-for="(item, idx) in summary.unmetConditions" :key="idx">✕ {{ item }}</li>
        </ul>
      </div>

      <div class="summary-card">
        <h4>剩余风险、未核验项与披露（{{ summary.remainingRisks.length }}）</h4>
        <ul class="bullet-list warn">
          <li v-for="(risk, idx) in summary.remainingRisks" :key="idx">! {{ risk }}</li>
        </ul>
        <template v-if="summary.unverifiedItems && summary.unverifiedItems.length > 0">
          <h4>未核验项（{{ summary.unverifiedItems.length }}）</h4>
          <ul class="bullet-list warn" data-testid="delivery-unverified-items">
            <li v-for="(item, idx) in summary.unverifiedItems" :key="idx">⊘ {{ item }}</li>
          </ul>
        </template>
      </div>
    </section>

    <section class="commit-card" aria-label="中文提交建议">
      <div class="commit-head">
        <div>
          <h4>建议中文 Commit 信息（只读复制）</h4>
          <span class="source-pill" :class="summary.commitSuggestion.source">
            来源：{{ summary.commitSuggestion.sourceLabel }}
          </span>
        </div>
        <div class="commit-actions">
          <button type="button" class="primary" data-testid="copy-commit-btn" @click="copyCommitMessage">
            {{ copyStatus === 'copied' ? '✓ 已复制提交建议' : '复制中文提交建议' }}
          </button>
        </div>
      </div>
      <p class="commit-note">{{ summary.commitSuggestion.note }}</p>
      <pre class="commit-preview" tabindex="0" data-testid="commit-suggestion-text">{{ summary.commitSuggestion.message }}</pre>
      <p v-if="copyStatus === 'copied'" class="copy-feedback ok" role="status">已复制到剪贴板；本操作仅复制文本，未执行任何 Git 命令或模型调用。</p>
      <p v-else-if="copyStatus === 'failed'" class="copy-feedback warn" role="status">当前浏览器环境未允许剪贴板写入，可直接在上方只读框中选中复制。</p>
    </section>
  </div>
</template>

<style scoped>
.delivery-root{display:grid;gap:12px;min-width:0}
.eligibility-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.elig-card{border:1px solid var(--border);border-radius:8px;padding:12px;display:grid;gap:5px;min-width:0;font-size:12px}
.elig-card.ok{border-color:#abdcbe;background:#f0faf4}
.elig-card.bad{border-color:#efc0ba;background:#fff5f4}
.elig-card.locked{border-color:#c6d1e0;background:#f4f7fb}
.elig-card span{font-size:11px;color:var(--muted);font-weight:650}
.elig-card strong{font-size:13px;overflow-wrap:anywhere}
.elig-card p{margin:0;color:#405069;overflow-wrap:anywhere}
.summary-card,.commit-card{border:1px solid var(--border);border-radius:8px;padding:12px;display:grid;gap:9px;min-width:0;background:#fff}
.summary-card h4,.commit-card h4{margin:0;font-size:13px}
.kv-grid{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:6px 12px;margin:0;font-size:12px}
.kv-grid dt{color:var(--muted)}
.kv-grid dd{margin:0;min-width:0;overflow-wrap:anywhere}
.state-stale{color:#8a4f08}
.state-bad{color:#b42318}
.historical-fallback{margin:5px 0 0;padding:6px 8px;border-radius:6px;background:#fafbfd;border:1px dashed #d5dce7;color:#52627a;font-size:11px;line-height:1.45;overflow-wrap:anywhere}
.add-stat{color:#146844;font-weight:650;font-family:var(--mono)}
.del-stat{color:#b42318;font-weight:650;font-family:var(--mono);margin-left:6px}
.file-chips{list-style:none;padding:0;margin:5px 0 0;display:flex;gap:5px;flex-wrap:wrap}
.file-chips li code{background:#f0f3f7;padding:2px 6px;border-radius:4px;font-size:11px;overflow-wrap:anywhere}
.two-panel{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.ok-note{margin:0;font-size:12px;color:#146844}
.bullet-list{list-style:none;padding:0;margin:0;display:grid;gap:6px;font-size:12px}
.bullet-list.bad li{color:#8e1c14;overflow-wrap:anywhere}
.bullet-list.warn li{color:#6d5017;overflow-wrap:anywhere}
.commit-head{display:flex;justify-content:space-between;align-items:flex-start;gap:10px;flex-wrap:wrap}
.commit-head>div:first-child{display:grid;gap:4px}
.source-pill{display:inline-block;justify-self:start;font-size:11px;padding:2px 8px;border-radius:999px;font-weight:650;background:#edf0f5;color:#3d4c63}
.source-pill.sealed_review_report{background:#e8f6ee;color:#146844}
.source-pill.deterministic_local_fallback{background:#eef3fc;color:#204f8f}
.commit-note{margin:0;font-size:11px;color:var(--muted);overflow-wrap:anywhere}
.commit-preview{margin:0;padding:10px 12px;border:1px solid #d5dce7;border-radius:7px;background:#f7f9fc;font-family:var(--mono);font-size:12px;line-height:1.5;overflow-x:auto;white-space:pre-wrap;overflow-wrap:anywhere;color:#172033}
.copy-feedback{margin:0;font-size:11px;font-weight:600}
.copy-feedback.ok{color:#146844}
.copy-feedback.warn{color:#8a4f08}
@media(max-width:700px){.eligibility-grid,.two-panel{grid-template-columns:minmax(0,1fr)}.kv-grid{grid-template-columns:minmax(90px,auto) minmax(0,1fr)}}
</style>
