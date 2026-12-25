<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type {
  CandidateDiffResponse,
  EvidenceInspectRequest,
  ReviewCandidateDetail,
} from "../reviewTypes";

const props = defineProps<{
  candidates: ReviewCandidateDetail[];
  selectedCandidateId: string | null;
  selectedFile: string | null;
  diffLoading: boolean;
  diffError: string | null;
  diffResponse: CandidateDiffResponse | null;
}>();

const emit = defineEmits<{
  selectCandidate: [candidateId: string];
  selectFile: [file: string | null];
  retryDiff: [];
  inspectEvidence: [req: EvidenceInspectRequest];
}>();

const collapsedFiles = ref<Record<string, boolean>>({});

const selectedCandidate = computed<ReviewCandidateDetail | null>(() => {
  if (props.candidates.length === 0) return null;
  if (props.selectedCandidateId !== null) {
    const found = props.candidates.find((c) => c.candidateId === props.selectedCandidateId);
    if (found !== undefined) return found;
  }
  return props.candidates.find((c) => c.isCurrentFinal) ?? props.candidates[props.candidates.length - 1] ?? null;
});

watch(
  () => props.selectedCandidateId,
  () => {
    collapsedFiles.value = {};
  },
);

function isCollapsed(filePath: string): boolean {
  return collapsedFiles.value[filePath] === true;
}

function toggleFileCollapse(filePath: string): void {
  collapsedFiles.value = {
    ...collapsedFiles.value,
    [filePath]: !isCollapsed(filePath),
  };
}

function shortHash(hash: string): string {
  return hash.slice(0, 12);
}

function lifecycleTone(role: ReviewCandidateDetail["lifecycleRole"]): string {
  if (role === "current_final") return "ok";
  if (role === "rejected" || role === "invalidated") return "bad";
  return "muted";
}

function lifecyclePrefix(role: ReviewCandidateDetail["lifecycleRole"]): string {
  if (role === "current_final") return "★";
  if (role === "rejected") return "✕";
  if (role === "invalidated") return "⊘";
  return "↺";
}

function gateTone(status: string): string {
  if (status === "passed" || status === "approved") return "ok";
  if (status === "failed" || status === "request_changes" || status === "blocked" || status === "invalid_evidence") return "bad";
  return "pending";
}

function fileStatusLabel(status: string): string {
  const map: Readonly<Record<string, string>> = {
    added: "新增",
    modified: "修改",
    deleted: "删除",
    renamed: "重命名",
    binary: "二进制",
  };
  return map[status] ?? status;
}

function lineMarker(kind: string): string {
  if (kind === "add") return "+";
  if (kind === "delete") return "-";
  if (kind === "meta") return "\\";
  return " ";
}
</script>

<template>
  <div class="cand-root" data-testid="review-candidates-diff">
    <section v-if="candidates.length === 0" class="empty-box">
      <h4>尚无封存候选版本</h4>
      <p>当前任务尚未完成 Developer 封存阶段，因此没有可审阅的候选和基线代码差异。</p>
    </section>

    <template v-else>
      <section class="cand-strip" aria-label="候选版本列表">
        <button
          v-for="cand in candidates"
          :key="cand.candidateId"
          type="button"
          class="cand-card"
          :class="{ active: selectedCandidate?.candidateId === cand.candidateId }"
          :aria-pressed="selectedCandidate?.candidateId === cand.candidateId"
          @click="emit('selectCandidate', cand.candidateId)"
        >
          <div class="cand-card-top">
            <strong>第 {{ cand.round }} 轮 · R{{ cand.requirementVersion }}</strong>
            <span class="pill" :class="lifecycleTone(cand.lifecycleRole)">
              {{ lifecyclePrefix(cand.lifecycleRole) }} {{ cand.lifecycleLabel }}
            </span>
          </div>
          <code class="cand-id">{{ cand.candidateId }}</code>
          <div class="cand-stats">
            <span>{{ cand.changedFiles.length }} 个文件</span>
            <span class="add-stat">+{{ cand.diffSummary.additions }}</span>
            <span class="del-stat">-{{ cand.diffSummary.deletions }}</span>
          </div>
          <div class="cand-gates-mini">
            <span class="mini-tag" :class="gateTone(cand.threeWayGate.programmaticVerification.status)">验证:{{ cand.threeWayGate.programmaticVerification.label }}</span>
            <span class="mini-tag" :class="gateTone(cand.threeWayGate.reviewerJudgment.status)">审阅:{{ cand.threeWayGate.reviewerJudgment.label }}</span>
            <span class="mini-tag" :class="cand.threeWayGate.orchestratorAuthorization.authorized ? 'ok' : 'bad'">
              {{ cand.threeWayGate.orchestratorAuthorization.authorized ? '✓ 已授权' : '✕ 未授权' }}
            </span>
          </div>
        </button>
      </section>

      <template v-if="selectedCandidate">
        <div v-if="!selectedCandidate.isCurrentFinal" class="inline-banner warn" role="status">
          <strong>正在查看历史/非最终候选（{{ selectedCandidate.lifecycleLabel }}）</strong>
          <span>该候选并非当前有效最终候选；其历史测试或审阅记录仅供追溯对比，不得替代当前最终候选结论或用于授权。</span>
        </div>

        <section class="meta-card">
          <div class="meta-head">
            <div>
              <h4>候选 {{ selectedCandidate.candidateId }}（第 {{ selectedCandidate.round }} 轮 · 需求 R{{ selectedCandidate.requirementVersion }}）</h4>
              <p class="meta-sub">
                状态：<code>{{ selectedCandidate.status }}</code> ·
                候选摘要：<code>{{ shortHash(selectedCandidate.candidateDigest) }}</code> ·
                Diff SHA-256：<code>{{ shortHash(selectedCandidate.diffSha256) }}</code> ·
                基线：<code>{{ shortHash(selectedCandidate.diffSummary.baselineRef) }}</code>
              </p>
            </div>
            <div class="meta-actions">
              <button
                v-if="selectedCandidate.developerSummary.evidenceId"
                type="button"
                class="ev-btn"
                @click="emit('inspectEvidence', { evidenceId: selectedCandidate.developerSummary.evidenceId, candidateId: selectedCandidate.candidateId, requirementVersion: selectedCandidate.requirementVersion })"
              >
                查看开发报告证据
              </button>
              <button
                v-if="selectedCandidate.diffSummary.evidenceId"
                type="button"
                class="ev-btn"
                @click="emit('inspectEvidence', { evidenceId: selectedCandidate.diffSummary.evidenceId, candidateId: selectedCandidate.candidateId, requirementVersion: selectedCandidate.requirementVersion })"
              >
                查看原始 Diff 证据
              </button>
            </div>
          </div>

          <div class="gate-grid" aria-label="三方独立门禁状态">
            <div class="gate-box" :class="gateTone(selectedCandidate.threeWayGate.programmaticVerification.status)">
              <span>程序验证（实测）</span>
              <strong>{{ selectedCandidate.threeWayGate.programmaticVerification.label }}</strong>
              <p>{{ selectedCandidate.threeWayGate.programmaticVerification.summary }}</p>
            </div>
            <div class="gate-box" :class="gateTone(selectedCandidate.threeWayGate.hardChecks.status)">
              <span>硬性检查（程序）</span>
              <strong>{{ selectedCandidate.threeWayGate.hardChecks.label }}</strong>
              <p>{{ selectedCandidate.threeWayGate.hardChecks.summary }}</p>
            </div>
            <div class="gate-box" :class="gateTone(selectedCandidate.threeWayGate.reviewerJudgment.status)">
              <span>Reviewer 判断（独立会话）</span>
              <strong>{{ selectedCandidate.threeWayGate.reviewerJudgment.label }}</strong>
              <p>{{ selectedCandidate.threeWayGate.reviewerJudgment.summary }}</p>
            </div>
            <div class="gate-box" :class="selectedCandidate.threeWayGate.orchestratorAuthorization.authorized ? 'ok' : 'bad'">
              <span>编排器最终授权</span>
              <strong>{{ selectedCandidate.threeWayGate.orchestratorAuthorization.authorized ? '✓ 离线演练已授权' : '✕ 未授权' }}</strong>
              <p>{{ selectedCandidate.threeWayGate.orchestratorAuthorization.reason }}</p>
            </div>
          </div>
        </section>

        <section v-if="selectedCandidate.reworkTransition" class="rework-card" data-testid="rework-transition-card">
          <div class="rework-head">
            <h4>返工变化（候选 {{ selectedCandidate.reworkTransition.previousCandidateId }} 第 {{ selectedCandidate.reworkTransition.previousRound }} 轮 → {{ selectedCandidate.candidateId }} 第 {{ selectedCandidate.round }} 轮）</h4>
            <span class="pill" :class="selectedCandidate.reworkTransition.reworkResolved ? 'ok' : 'pending'">
              {{ selectedCandidate.reworkTransition.reworkResolved ? '✓ 返工后重测重审已通过' : '○ 返工待闭环' }}
            </span>
          </div>
          <dl class="kv-grid">
            <dt>触发返工的失败验收项</dt><dd><code>{{ selectedCandidate.reworkTransition.failedCriteria.join(', ') }}</code>（方案 <code>{{ selectedCandidate.reworkTransition.verificationPlanVersion }}</code>）</dd>
            <dt>最小复现步骤</dt><dd>{{ selectedCandidate.reworkTransition.minimalRepro }}</dd>
            <dt>预期行为</dt><dd>{{ selectedCandidate.reworkTransition.expected }}</dd>
            <dt>上一轮实际结果</dt><dd>{{ selectedCandidate.reworkTransition.actual }}</dd>
            <dt>交接隔离保障</dt><dd>未包含独立测试源码（<code>includesTestSourceCode = false</code>）</dd>
            <dt>文件范围对比</dt>
            <dd>
              两轮均改动：<code>{{ selectedCandidate.reworkTransition.changedFilesComparison.presentInBoth.join(', ') || '无' }}</code>；
              本轮新增改动：<code>{{ selectedCandidate.reworkTransition.changedFilesComparison.addedInCurrent.join(', ') || '无' }}</code>；
              较上轮减少：<code>{{ selectedCandidate.reworkTransition.changedFilesComparison.removedFromPrevious.join(', ') || '无' }}</code>
            </dd>
            <dt>返工后验证与审阅</dt>
            <dd>
              程序重测：{{ selectedCandidate.reworkTransition.reverificationPassed === true ? '通过' : selectedCandidate.reworkTransition.reverificationPassed === false ? '失败' : '未完成' }}
              （方案 <code>{{ selectedCandidate.reworkTransition.reverifiedUnderPlanVersion ?? '—' }}</code>） ·
              重新审阅：<code>{{ selectedCandidate.reworkTransition.rereviewVerdict ?? '未执行' }}</code>
            </dd>
          </dl>
          <p class="basis-note">
            说明：每轮候选下方展示的是该候选相对于冻结基线的真实封存 Diff，不拼接两份基线 Diff 冒充版本间差异；可切换上方候选卡片分别审阅每轮基线差异与验证结论。
          </p>
        </section>

        <section class="diff-shell">
          <div class="diff-head">
            <div>
              <h4>封存代码差异（相对冻结基线 {{ shortHash(selectedCandidate.diffSummary.baselineRef) }}）</h4>
              <p class="basis-note">{{ diffResponse?.diffBasisNote ?? `仅按受控候选标识 ${selectedCandidate.candidateId} 读取已校验 SHA-256 的封存 Diff。` }}</p>
            </div>
            <div class="diff-totals" v-if="diffResponse?.diff">
              <span>{{ diffResponse.diff.fileSummaries.length }} 个文件</span>
              <span class="add-stat">+{{ diffResponse.diff.additions }}</span>
              <span class="del-stat">-{{ diffResponse.diff.deletions }}</span>
            </div>
          </div>

          <div v-if="diffLoading" class="state-box">正在校验并加载候选封存 Diff…</div>
          <div v-else-if="diffError" class="inline-banner error" role="alert">
            <strong>加载候选 Diff 失败</strong>
            <span>{{ diffError }}</span>
            <button type="button" @click="emit('retryDiff')">重试</button>
          </div>
          <div v-else-if="diffResponse && !diffResponse.integrityValid" class="inline-banner error" role="alert">
            <strong>封存 Diff 完整性校验失败</strong>
            <span>{{ diffResponse.diagnostic ?? '候选 Diff 缺失、被篡改或包含非法符号链接，已拒绝展示未校验内容。' }}</span>
          </div>
          <template v-else-if="diffResponse?.diff">
            <div v-if="diffResponse.diff.truncated" class="inline-banner warn" role="status">
              <strong>大 Diff 安全截断提示</strong>
              <span>
                为防止页面卡顿，本次已省略 {{ diffResponse.diff.omittedLines }} 行内容<template v-if="diffResponse.diff.omittedHunks > 0">、{{ diffResponse.diff.omittedHunks }} 个差异块</template><template v-if="diffResponse.diff.omittedFiles > 0">、{{ diffResponse.diff.omittedFiles }} 个文件展开视图</template>；可按左侧单个文件切换查看。
              </span>
            </div>

            <div class="diff-workspace">
              <aside class="file-sidebar" aria-label="修改文件列表">
                <button
                  type="button"
                  class="file-btn"
                  :class="{ active: selectedFile === null }"
                  @click="emit('selectFile', null)"
                >
                  <strong>全部文件（{{ diffResponse.diff.fileSummaries.length }}）</strong>
                  <span class="file-counts">
                    <span class="add-stat">+{{ diffResponse.diff.additions }}</span>
                    <span class="del-stat">-{{ diffResponse.diff.deletions }}</span>
                  </span>
                </button>
                <button
                  v-for="file in diffResponse.diff.fileSummaries"
                  :key="file.path"
                  type="button"
                  class="file-btn"
                  :class="{ active: selectedFile === file.path }"
                  @click="emit('selectFile', file.path)"
                >
                  <span class="file-path"><code>{{ file.path }}</code></span>
                  <span class="file-counts">
                    <span class="file-status">{{ fileStatusLabel(file.status) }}</span>
                    <span class="add-stat">+{{ file.additions }}</span>
                    <span class="del-stat">-{{ file.deletions }}</span>
                  </span>
                </button>
              </aside>

              <div class="diff-files">
                <div v-if="diffResponse.diff.files.length === 0" class="empty-box">
                  <p>{{ selectedFile ? `当前候选中未找到文件 ${selectedFile} 的差异记录。` : '当前候选封存 Diff 为空。' }}</p>
                </div>
                <article v-for="file in diffResponse.diff.files" :key="file.path" class="diff-file-card">
                  <header class="diff-file-head">
                    <div class="diff-file-title">
                      <span class="pill neutral">{{ fileStatusLabel(file.status) }}</span>
                      <code>{{ file.path }}</code>
                      <span v-if="file.oldPath && file.oldPath !== file.path" class="muted-small">← {{ file.oldPath }}</span>
                    </div>
                    <div class="diff-file-actions">
                      <span class="add-stat">+{{ file.additions }}</span>
                      <span class="del-stat">-{{ file.deletions }}</span>
                      <button
                        type="button"
                        class="collapse-btn"
                        :aria-expanded="!isCollapsed(file.path)"
                        @click="toggleFileCollapse(file.path)"
                      >
                        {{ isCollapsed(file.path) ? '展开' : '折叠' }}
                      </button>
                    </div>
                  </header>

                  <div v-if="!isCollapsed(file.path)" class="diff-body">
                    <div v-if="file.isBinary" class="binary-note">二进制文件变更，不渲染原始字节内容。</div>
                    <div v-else-if="file.hunks.length === 0" class="binary-note">该文件无文本行差异块。</div>
                    <div v-else class="diff-scroll" tabindex="0" :aria-label="`文件 ${file.path} 的代码差异`">
                      <table class="diff-table">
                        <tbody>
                          <template v-for="(hunk, hIdx) in file.hunks" :key="hIdx">
                            <tr class="hunk-row">
                              <td class="ln">…</td>
                              <td class="ln">…</td>
                              <td class="sign">@@</td>
                              <td class="code">{{ hunk.header }}</td>
                            </tr>
                            <tr v-for="(line, lIdx) in hunk.lines" :key="`${hIdx}-${lIdx}`" :class="`line-${line.kind}`">
                              <td class="ln">{{ line.oldLineNumber ?? '' }}</td>
                              <td class="ln">{{ line.newLineNumber ?? '' }}</td>
                              <td class="sign">{{ lineMarker(line.kind) }}</td>
                              <td class="code">{{ line.content }}</td>
                            </tr>
                          </template>
                        </tbody>
                      </table>
                    </div>
                    <p v-if="file.truncated" class="trunc-note">
                      该文件已安全截断，省略 {{ file.omittedLines }} 行<template v-if="file.omittedHunks > 0">、{{ file.omittedHunks }} 个差异块</template>。
                    </p>
                  </div>
                </article>
              </div>
            </div>
          </template>
        </section>
      </template>
    </template>
  </div>
</template>

<style scoped>
.cand-root{display:grid;gap:12px;min-width:0}
.cand-strip{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:9px;min-width:0}
.cand-card{text-align:left;padding:10px 11px;display:grid;gap:5px;border:1px solid var(--border);border-radius:8px;background:#fff;min-width:0}
.cand-card.active{border-color:#3e73c9;background:#f0f6ff;box-shadow:inset 0 0 0 1px #3e73c9}
.cand-card-top{display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px}
.cand-id{font-size:11px;color:#4f5f77;overflow-wrap:anywhere}
.cand-stats{display:flex;gap:8px;font-size:11px;color:var(--muted);font-family:var(--mono)}
.cand-gates-mini{display:flex;gap:4px;flex-wrap:wrap}
.mini-tag{font-size:10px;padding:1px 6px;border-radius:4px;background:#edf0f5;color:#3d4c63;font-weight:600}
.mini-tag.ok{background:#e8f6ee;color:#146844}
.mini-tag.bad{background:#fff0ef;color:#b42318}
.mini-tag.pending{background:#fff1d8;color:#7c4d0d}
.add-stat{color:#146844;font-weight:650;font-family:var(--mono)}
.del-stat{color:#b42318;font-weight:650;font-family:var(--mono)}
.pill{font-size:11px;padding:2px 7px;border-radius:999px;font-weight:650;white-space:nowrap}
.pill.ok{background:#e8f6ee;color:#16794f}
.pill.bad{background:#fff0ef;color:#b42318}
.pill.pending{background:#fff1d8;color:#7c4d0d}
.pill.muted,.pill.neutral{background:#edf0f5;color:#4a586f}
.inline-banner{padding:10px 12px;border-radius:7px;font-size:12px;display:flex;gap:8px;align-items:center;flex-wrap:wrap;overflow-wrap:anywhere}
.inline-banner.warn{background:#fff8e8;color:#6d5017;border:1px solid #edcf91}
.inline-banner.error{background:#fff0ef;color:#8e1c14;border:1px solid #efc0ba}
.meta-card,.rework-card,.diff-shell{border:1px solid var(--border);border-radius:8px;padding:12px;display:grid;gap:10px;min-width:0;background:#fff}
.rework-card{border-color:#d8c499;background:#fffdf7}
.meta-head,.rework-head,.diff-head{display:flex;justify-content:space-between;align-items:flex-start;gap:10px;flex-wrap:wrap}
.meta-head h4,.rework-head h4,.diff-head h4{margin:0;font-size:13px;overflow-wrap:anywhere}
.meta-sub,.basis-note{margin:3px 0 0;font-size:11px;color:var(--muted);overflow-wrap:anywhere}
.meta-actions{display:flex;gap:6px;flex-wrap:wrap}
.ev-btn{padding:4px 9px;font-size:11px;border:1px solid #c5d1e2;color:#204f8f;background:#fff;border-radius:5px}
.ev-btn:hover{background:#edf4ff}
.gate-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px}
.gate-box{border:1px solid var(--border);border-radius:7px;padding:8px 10px;display:grid;gap:4px;min-width:0;font-size:11px}
.gate-box.ok{border-color:#b9e1c9;background:#f4fbf7}
.gate-box.bad{border-color:#efc0ba;background:#fff6f5}
.gate-box.pending{border-color:#ead29b;background:#fffbf0}
.gate-box span{color:var(--muted);font-weight:650}
.gate-box strong{font-size:12px;overflow-wrap:anywhere}
.gate-box p{margin:0;color:#405069;overflow-wrap:anywhere}
.kv-grid{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:5px 12px;margin:0;font-size:12px}
.kv-grid dt{color:var(--muted)}
.kv-grid dd{margin:0;min-width:0;overflow-wrap:anywhere}
.diff-totals{display:flex;gap:8px;align-items:center;font-size:12px}
.diff-workspace{display:grid;grid-template-columns:230px minmax(0,1fr);gap:10px;align-items:start;min-width:0}
.file-sidebar{display:grid;gap:6px;min-width:0}
.file-btn{text-align:left;padding:7px 9px;display:grid;gap:4px;border:1px solid var(--border);border-radius:6px;background:#fafbfd;font-size:11px;min-width:0}
.file-btn.active{border-color:#3e73c9;background:#eef5ff}
.file-path{overflow-wrap:anywhere}
.file-counts{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.file-status{color:var(--muted)}
.diff-files{display:grid;gap:10px;min-width:0}
.diff-file-card{border:1px solid var(--border);border-radius:7px;overflow:hidden;min-width:0;background:#fff}
.diff-file-head{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:8px 10px;background:#f5f7fa;border-bottom:1px solid var(--border);flex-wrap:wrap}
.diff-file-title{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px;min-width:0}
.diff-file-title code{overflow-wrap:anywhere}
.diff-file-actions{display:flex;align-items:center;gap:8px;font-size:11px}
.collapse-btn{padding:3px 8px;font-size:11px}
.diff-body{min-width:0}
.diff-scroll{overflow-x:auto;max-width:100%;background:#fff}
.diff-table{width:100%;border-collapse:collapse;font-family:var(--mono);font-size:12px;line-height:1.45}
.diff-table td{padding:1px 6px;vertical-align:top}
.diff-table .ln{width:42px;min-width:42px;text-align:right;color:#7a879b;user-select:none;border-right:1px solid #eef1f5;background:#fafbfd}
.diff-table .sign{width:22px;min-width:22px;text-align:center;user-select:none;font-weight:700}
.diff-table .code{white-space:pre;tab-size:2}
.diff-table tr.hunk-row td{background:#eef4fc;color:#2c528c;font-weight:600;border-top:1px solid #d9e4f5;border-bottom:1px solid #d9e4f5}
.diff-table tr.line-add td{background:#eaf9ef}
.diff-table tr.line-add .sign,.diff-table tr.line-add .code{color:#125a38}
.diff-table tr.line-delete td{background:#ffefee}
.diff-table tr.line-delete .sign,.diff-table tr.line-delete .code{color:#8e1c14}
.diff-table tr.line-meta td{background:#f5f7fa;color:#5f6d82;font-style:italic}
.binary-note,.trunc-note,.state-box,.empty-box{padding:14px;font-size:12px;color:var(--muted);text-align:center}
.empty-box{border:1px dashed var(--border);border-radius:8px}
.empty-box h4{margin:0 0 6px;color:#26344a}
.muted-small{font-size:11px;color:var(--muted)}
@media(max-width:980px){.gate-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.diff-workspace{grid-template-columns:minmax(0,1fr)}}
@media(max-width:700px){.gate-grid{grid-template-columns:minmax(0,1fr)}.kv-grid{grid-template-columns:minmax(90px,auto) minmax(0,1fr)}}
</style>
