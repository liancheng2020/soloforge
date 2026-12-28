<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type {
  DeliveryExecuteResponse,
  DeliveryPreviewView,
  DeliveryReconcileResponse,
  DeliveryRecordView,
} from "../deliveryTypes";
import { apiRequest, ApiRequestError } from "../workbenchApi";

const props = defineProps<{
  taskId: string;
  taskStatus: string;
  stateVersion: number;
}>();

const emit = defineEmits<{
  (e: "updated"): void;
}>();

const preview = ref<DeliveryPreviewView | null>(null);
const loading = ref(false);
const checking = ref(false);
const executing = ref(false);
const reconciling = ref(false);
const retrying = ref(false);
const errorMessage = ref<string | null>(null);
const statusMessage = ref<string | null>(null);

const draftBranch = ref("");
const draftMessage = ref("");
const humanConfirmed = ref(false);
const retryConfirmed = ref(false);

const draftDirty = computed(() => {
  if (preview.value === null) return false;
  return (
    draftBranch.value.trim() !== preview.value.target.targetBranch ||
    draftMessage.value.replace(/\r\n/g, "\n").trim() !== preview.value.commit.commitMessage
  );
});

const canClickExecute = computed(() => {
  const p = preview.value;
  if (p === null) return false;
  return (
    p.canDeliver &&
    p.realDeliveryAuthorized &&
    !draftDirty.value &&
    humanConfirmed.value &&
    !loading.value &&
    !checking.value &&
    !executing.value
  );
});

const activeInspectionDelivery = computed<DeliveryRecordView | null>(() => {
  const active = preview.value?.activeDelivery ?? null;
  if (active === null) return null;
  if (active.status === "needs_inspection" || active.status === "pushing" || active.status === "committed") {
    return active;
  }
  return null;
});

function shortSha(value: string | null | undefined): string {
  if (!value) return "—";
  return value.length > 12 ? value.slice(0, 12) : value;
}

function statusLabel(status: DeliveryRecordView["status"]): string {
  switch (status) {
    case "intent":
      return "已记录意图";
    case "committed":
      return "已生成提交";
    case "pushing":
      return "推送中";
    case "pushed":
      return "已推送交付";
    case "failed":
      return "已阻断 / 未推送";
    case "needs_inspection":
      return "结果未知 / 待核查";
  }
}

function remoteBranchStateLabel(state: DeliveryPreviewView["target"]["remoteBranchState"]): string {
  switch (state) {
    case "absent":
      return "远端不存在同名分支（可新建）";
    case "exists":
      return "远端已存在同名分支（禁止覆盖）";
    case "unknown":
      return "远端查询失败";
    case "not_checked":
      return "未查询远端";
  }
}

function syncDraftFromPreview(next: DeliveryPreviewView): void {
  draftBranch.value = next.target.targetBranch;
  draftMessage.value = next.commit.commitMessage;
  humanConfirmed.value = false;
  retryConfirmed.value = false;
}

async function loadDeliveryPreview(preserveDraft = false): Promise<void> {
  const taskId = props.taskId;
  loading.value = true;
  errorMessage.value = null;
  try {
    const res = await apiRequest<{ delivery: DeliveryPreviewView }>(
      `/api/tasks/${encodeURIComponent(taskId)}/delivery`,
    );
    if (props.taskId !== taskId) return;
    preview.value = res.delivery;
    if (!preserveDraft) {
      syncDraftFromPreview(res.delivery);
    }
  } catch (error: unknown) {
    if (props.taskId !== taskId) return;
    errorMessage.value = error instanceof Error ? error.message : "加载交付面板失败。";
  } finally {
    if (props.taskId === taskId) {
      loading.value = false;
    }
  }
}

async function recheckDeliverySnapshot(): Promise<void> {
  const taskId = props.taskId;
  checking.value = true;
  errorMessage.value = null;
  statusMessage.value = null;
  humanConfirmed.value = false;
  try {
    const res = await apiRequest<{ delivery: DeliveryPreviewView }>(
      `/api/tasks/${encodeURIComponent(taskId)}/delivery/preview`,
      {
        method: "POST",
        body: JSON.stringify({
          ...(preview.value?.repository.remoteName ? { remoteName: preview.value.repository.remoteName } : {}),
          targetBranch: draftBranch.value.trim(),
          commitMessage: draftMessage.value,
        }),
      },
    );
    if (props.taskId !== taskId) return;
    preview.value = res.delivery;
    draftBranch.value = res.delivery.target.targetBranch;
    draftMessage.value = res.delivery.commit.commitMessage;
    statusMessage.value = res.delivery.canDeliver
      ? "已重新核对交付快照（零副作用），可勾选确认后提交并推送。"
      : "已重新核对交付快照，当前存在阻断项，尚不可执行推送。";
  } catch (error: unknown) {
    errorMessage.value = error instanceof Error ? error.message : "重新核对交付快照失败。";
  } finally {
    checking.value = false;
  }
}

async function executeDelivery(): Promise<void> {
  const current = preview.value;
  if (current === null || !canClickExecute.value) return;
  if (
    !current.candidate.candidateId ||
    !current.candidate.candidateDigest ||
    !current.candidate.candidateTreeSha ||
    !current.candidate.evidenceFingerprint ||
    !current.repository.baselineSha ||
    !current.repository.remoteFingerprint
  ) {
    errorMessage.value = "交付快照字段不完整，请先重新核对。";
    return;
  }
  executing.value = true;
  errorMessage.value = null;
  statusMessage.value = null;
  const idempotencyKey = `dlv-${props.taskId}-${current.snapshotDigest.slice(0, 24)}`;
  try {
    const res = await apiRequest<DeliveryExecuteResponse>(
      `/api/tasks/${encodeURIComponent(props.taskId)}/delivery/execute`,
      {
        method: "POST",
        headers: {
          "Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify({
          humanConfirmed: true,
          expectedSnapshotDigest: current.snapshotDigest,
          expectedRequirementVersion: current.candidate.requirementVersion,
          expectedCandidateId: current.candidate.candidateId,
          expectedCandidateDigest: current.candidate.candidateDigest,
          expectedCandidateTreeSha: current.candidate.candidateTreeSha,
          expectedEvidenceFingerprint: current.candidate.evidenceFingerprint,
          expectedBaselineSha: current.repository.baselineSha,
          expectedRemoteName: current.repository.remoteName,
          expectedRemoteFingerprint: current.repository.remoteFingerprint,
          targetBranch: current.target.targetBranch,
          commitMessage: current.commit.commitMessage,
        }),
      },
    );
    preview.value = res.preview;
    syncDraftFromPreview(res.preview);
    statusMessage.value = res.idempotentReplay
      ? `幂等命中已有交付记录：提交 ${shortSha(res.delivery.commitSha)} 已推送至 ${res.delivery.targetBranch}。`
      : `交付成功：提交 ${shortSha(res.delivery.commitSha)} 已推送至 ${res.delivery.remoteName}/${res.delivery.targetBranch}。`;
    emit("updated");
  } catch (error: unknown) {
    humanConfirmed.value = false;
    if (error instanceof ApiRequestError) {
      errorMessage.value = error.message;
    } else {
      errorMessage.value = error instanceof Error ? error.message : "提交并推送失败，请刷新核查远端状态。";
    }
    await loadDeliveryPreview(true);
    emit("updated");
  } finally {
    executing.value = false;
  }
}

async function reconcileDelivery(): Promise<void> {
  reconciling.value = true;
  errorMessage.value = null;
  statusMessage.value = null;
  retryConfirmed.value = false;
  try {
    const res = await apiRequest<DeliveryReconcileResponse>(
      `/api/tasks/${encodeURIComponent(props.taskId)}/delivery/reconcile`,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    );
    preview.value = res.preview;
    statusMessage.value = res.reason;
    emit("updated");
  } catch (error: unknown) {
    errorMessage.value = error instanceof Error ? error.message : "核查远端状态失败。";
  } finally {
    reconciling.value = false;
  }
}

async function retrySameCommitPush(): Promise<void> {
  const active = activeInspectionDelivery.value;
  if (active === null || !active.canRetrySameCommit || !active.commitSha || !retryConfirmed.value) return;
  retrying.value = true;
  errorMessage.value = null;
  statusMessage.value = null;
  try {
    const res = await apiRequest<DeliveryExecuteResponse>(
      `/api/tasks/${encodeURIComponent(props.taskId)}/delivery/retry-push`,
      {
        method: "POST",
        headers: {
          "Idempotency-Key": `retry-${active.deliveryId}-${active.commitSha.slice(0, 12)}`,
        },
        body: JSON.stringify({
          humanConfirmed: true,
          deliveryId: active.deliveryId,
          expectedCommitSha: active.commitSha,
          expectedRemoteFingerprint: active.remoteFingerprint,
          expectedTargetBranch: active.targetBranch,
        }),
      },
    );
    preview.value = res.preview;
    syncDraftFromPreview(res.preview);
    statusMessage.value = `重推成功：同一提交 ${shortSha(res.delivery.commitSha)} 已推送至 ${res.delivery.targetBranch}。`;
    emit("updated");
  } catch (error: unknown) {
    retryConfirmed.value = false;
    errorMessage.value = error instanceof Error ? error.message : "重推同一提交失败。";
    await loadDeliveryPreview(true);
    emit("updated");
  } finally {
    retrying.value = false;
  }
}

watch([draftBranch, draftMessage], () => {
  if (draftDirty.value && humanConfirmed.value) {
    humanConfirmed.value = false;
  }
});

watch(
  () => [props.taskId, props.taskStatus, props.stateVersion] as const,
  ([nextId], [prevId]) => {
    void loadDeliveryPreview(nextId === prevId && draftDirty.value);
  },
  { immediate: true },
);
</script>

<template>
  <section class="delivery-workbench-panel" data-testid="git-delivery-panel">
    <header class="delivery-panel-header">
      <div class="delivery-panel-title">
        <h4>Git 交付器与人工确认（V05-A）</h4>
        <p class="delivery-panel-subtitle">
          打开面板与重新核对仅执行只读校验（零提交、零推送）；仅在人工勾选确认并点击“提交并推送”后才由独立交付器在隔离副本生成提交并创建远端新分支。
        </p>
      </div>
      <button
        type="button"
        class="secondary-btn"
        :disabled="loading || checking || executing"
        data-testid="delivery-refresh-btn"
        @click="recheckDeliverySnapshot"
      >
        {{ checking || loading ? "核对中…" : "重新核对交付快照" }}
      </button>
    </header>

    <div v-if="errorMessage" class="inline-banner error" role="alert" data-testid="delivery-error-banner">
      {{ errorMessage }}
    </div>
    <div v-if="statusMessage" class="inline-banner ok" role="status" data-testid="delivery-status-banner">
      {{ statusMessage }}
    </div>

    <div v-if="loading && !preview" class="delivery-loading">正在加载交付快照并校验候选树…</div>

    <template v-else-if="preview">
      <div class="delivery-meta-strip">
        <span class="meta-chip" :class="preview.realDeliveryAuthorized ? 'chip-ok' : 'chip-warn'" data-testid="delivery-auth-chip">
          {{ preview.realDeliveryAuthorized ? "✓ 已具备程序交付授权" : "⊘ 未授权真实交付" }}
        </span>
        <span class="meta-chip" data-testid="delivery-policy-chip">交付策略：{{ preview.policyMode }}</span>
        <span class="meta-chip">预览副作用：零（仅核对）</span>
        <span class="meta-chip mono">快照摘要：{{ shortSha(preview.snapshotDigest) }}</span>
      </div>

      <div
        v-if="preview.latestDelivery && preview.latestDelivery.status === 'pushed'"
        class="delivery-pushed-banner"
        data-testid="delivery-pushed-banner"
      >
        <strong>✓ 已完成 Git 交付</strong>
        <div class="pushed-meta">
          <span>提交 SHA：<code class="mono">{{ preview.latestDelivery.commitSha }}</code></span>
          <span>远端分支：<code class="mono">{{ preview.latestDelivery.remoteName }}/{{ preview.latestDelivery.targetBranch }}</code></span>
          <span v-if="preview.latestDelivery.pushedAt">推送时间：{{ preview.latestDelivery.pushedAt }}</span>
        </div>
      </div>

      <div
        v-if="activeInspectionDelivery"
        class="delivery-inspection-box"
        data-testid="delivery-inspection-box"
      >
        <div class="inspection-head">
          <strong>待核查交付记录（{{ statusLabel(activeInspectionDelivery.status) }}）</strong>
          <code class="mono">{{ activeInspectionDelivery.deliveryId }}</code>
        </div>
        <p class="inspection-desc">
          {{ activeInspectionDelivery.failureMessage || "推送结果未知或被中断。必须先查询远端分支 SHA 核对结果，禁止盲目重推或生成第二个提交。" }}
        </p>
        <div class="inspection-facts">
          <span>已记录提交：<code class="mono">{{ activeInspectionDelivery.commitSha || "尚未生成" }}</code></span>
          <span>目标分支：<code class="mono">{{ activeInspectionDelivery.targetBranch }}</code></span>
          <span>远端核查 SHA：<code class="mono">{{ activeInspectionDelivery.remoteHeadSha || "未确认 / 不存在" }}</code></span>
        </div>
        <div class="inspection-actions">
          <button
            type="button"
            class="secondary-btn"
            :disabled="reconciling || retrying"
            data-testid="delivery-reconcile-btn"
            @click="reconcileDelivery"
          >
            {{ reconciling ? "查询远端中…" : "核查远端分支状态（ls-remote）" }}
          </button>
        </div>
        <div v-if="activeInspectionDelivery.canRetrySameCommit" class="retry-same-commit-box">
          <label class="confirm-checkbox-label">
            <input
              v-model="retryConfirmed"
              type="checkbox"
              data-testid="delivery-retry-checkbox"
            />
            <span>我已确认远端不存在该分支，同意仅重推同一已持久化提交 {{ shortSha(activeInspectionDelivery.commitSha) }}（不生成第二个提交）。</span>
          </label>
          <button
            type="button"
            class="primary-btn"
            :disabled="!retryConfirmed || retrying"
            data-testid="delivery-retry-push-btn"
            @click="retrySameCommitPush"
          >
            {{ retrying ? "重推中…" : "确认重推同一提交" }}
          </button>
        </div>
      </div>

      <div v-if="preview.blockers.length > 0" class="delivery-blockers-box" data-testid="delivery-blockers">
        <strong>当前阻断交付原因（{{ preview.blockers.length }}）</strong>
        <ul>
          <li v-for="blocker in preview.blockers" :key="blocker.code">
            <code class="mono">{{ blocker.code }}</code>：{{ blocker.message }}
          </li>
        </ul>
      </div>

      <div class="delivery-facts-grid">
        <div class="fact-card" data-testid="delivery-repo-card">
          <h5>仓库与基线</h5>
          <dl class="fact-list">
            <div><dt>登记项目</dt><dd>{{ preview.repository.projectName || "—" }}</dd></div>
            <div><dt>仓库路径</dt><dd class="mono break-all">{{ preview.repository.rootPath || "—" }}</dd></div>
            <div><dt>当前分支</dt><dd class="mono">{{ preview.repository.currentBranch || "DETACHED" }}</dd></div>
            <div><dt>基线引用 / SHA</dt><dd class="mono break-all">{{ preview.repository.baselineRef }} / {{ shortSha(preview.repository.baselineSha) }}</dd></div>
            <div><dt>原工作区状态</dt><dd>{{ preview.repository.workingTreeDirty === null ? "未知" : preview.repository.workingTreeDirty ? "有未提交改动（交付器绝不修改）" : "干净" }}</dd></div>
          </dl>
        </div>

        <div class="fact-card" data-testid="delivery-remote-card">
          <h5>实际远端</h5>
          <dl class="fact-list">
            <div><dt>远端名称</dt><dd class="mono">{{ preview.repository.remoteName }}</dd></div>
            <div><dt>远端地址</dt><dd class="mono break-all">{{ preview.repository.remoteUrlDisplay || "未配置" }}</dd></div>
            <div><dt>远端类型</dt><dd class="mono">{{ preview.repository.remoteKind }}</dd></div>
            <div><dt>远端指纹</dt><dd class="mono">{{ shortSha(preview.repository.remoteFingerprint) }}</dd></div>
            <div><dt>策略校验</dt><dd>{{ preview.repository.remoteAllowedByPolicy ? "✓ 策略允许" : (preview.repository.remoteDiagnostic || "⊘ 策略阻止") }}</dd></div>
          </dl>
        </div>

        <div class="fact-card" data-testid="delivery-candidate-card">
          <h5>候选树与验收版本</h5>
          <dl class="fact-list">
            <div><dt>通过版本</dt><dd>需求 v{{ preview.candidate.requirementVersion }} / 方案 {{ preview.candidate.verificationPlanVersion || "—" }}</dd></div>
            <div><dt>候选编号</dt><dd class="mono">{{ preview.candidate.candidateId || "—" }}（第 {{ preview.candidate.candidateRound ?? "—" }} 轮）</dd></div>
            <div><dt>候选树 SHA</dt><dd class="mono break-all">{{ preview.candidate.candidateTreeSha || preview.candidate.candidateTreeError || "—" }}</dd></div>
            <div><dt>证据指纹</dt><dd class="mono">{{ shortSha(preview.candidate.evidenceFingerprint) }}</dd></div>
            <div><dt>授权复核</dt><dd>{{ preview.candidate.authorizationPassed ? "✓ 通过" : preview.candidate.authorizationReason }}</dd></div>
          </dl>
        </div>

        <div class="fact-card" data-testid="delivery-verification-card">
          <h5>差异、测试与剩余风险</h5>
          <dl class="fact-list">
            <div><dt>文件差异</dt><dd>{{ preview.diffSummary.changedFiles.length }} 个文件（+{{ preview.diffSummary.additions }} / -{{ preview.diffSummary.deletions }}）</dd></div>
            <div><dt>程序实测</dt><dd>{{ preview.verificationSummary.status }}（{{ preview.verificationSummary.passedCases }}/{{ preview.verificationSummary.totalCases }} 通过，硬检查 {{ preview.verificationSummary.hardChecksPassed }}/{{ preview.verificationSummary.hardChecksTotal }}）</dd></div>
            <div><dt>独立验收</dt><dd>{{ preview.reviewSummary.status }}（{{ preview.reviewSummary.verdict || "—" }} / 独立性 {{ preview.reviewSummary.independencePassed === true ? "通过" : "未通过" }}）</dd></div>
            <div>
              <dt>变更文件</dt>
              <dd class="mono break-all">{{ preview.diffSummary.changedFiles.length ? preview.diffSummary.changedFiles.join("、") : "无" }}</dd>
            </div>
            <div>
              <dt>剩余风险</dt>
              <dd>{{ preview.remainingRisks.length ? preview.remainingRisks.join("；") : "无额外剩余风险" }}</dd>
            </div>
          </dl>
        </div>
      </div>

      <div class="delivery-form-card">
        <h5>交付参数与人工确认</h5>
        <p class="untouched-note">{{ preview.repository.userRepoUntouchedNote }}</p>

        <div class="form-field">
          <label for="delivery-target-branch">目标分支（默认 <code>soloforge/&lt;任务号&gt;-&lt;短描述&gt;</code>，禁止主分支与已有分支）</label>
          <input
            id="delivery-target-branch"
            v-model="draftBranch"
            type="text"
            class="text-input mono"
            :disabled="executing || preview.latestDelivery?.status === 'pushed'"
            data-testid="delivery-branch-input"
          />
          <div class="field-hint">
            <span>远端分支状态：{{ remoteBranchStateLabel(preview.target.remoteBranchState) }}</span>
            <span v-if="preview.target.branchValidationError" class="hint-error">{{ preview.target.branchValidationError }}</span>
            <span v-else-if="preview.target.remoteBranchDiagnostic" class="hint-error">{{ preview.target.remoteBranchDiagnostic }}</span>
          </div>
        </div>

        <div class="form-field">
          <label for="delivery-commit-message">中文提交信息（可编辑）</label>
          <textarea
            id="delivery-commit-message"
            v-model="draftMessage"
            rows="4"
            class="textarea-input"
            :disabled="executing || preview.latestDelivery?.status === 'pushed'"
            data-testid="delivery-message-input"
          />
          <div class="field-hint">
            <span v-if="preview.commit.messageValidationError" class="hint-error">{{ preview.commit.messageValidationError }}</span>
            <span v-else>提交信息 SHA-256：<code class="mono">{{ shortSha(preview.commit.commitMessageSha256) }}</code></span>
          </div>
        </div>

        <div v-if="draftDirty" class="inline-banner warn" data-testid="delivery-dirty-warning">
          目标分支或提交信息已修改，请先点击“重新核对交付快照”刷新校验摘要，再勾选确认并提交推送。
        </div>

        <label class="confirm-checkbox-label">
          <input
            v-model="humanConfirmed"
            type="checkbox"
            :disabled="!preview.canDeliver || draftDirty || executing"
            data-testid="delivery-confirm-checkbox"
          />
          <span>我已核对以上仓库、远端、基线、候选树、差异、实测与风险摘要，明确授权创建新分支 <code class="mono">{{ preview.target.targetBranch }}</code> 并推送提交。</span>
        </label>

        <div class="delivery-action-row">
          <button
            type="button"
            class="secondary-btn"
            :disabled="checking || executing"
            data-testid="delivery-recheck-btn"
            @click="recheckDeliverySnapshot"
          >
            {{ checking ? "核对中…" : "重新核对交付快照" }}
          </button>
          <button
            type="button"
            class="primary-btn"
            :disabled="!canClickExecute"
            data-testid="delivery-execute-btn"
            @click="executeDelivery"
          >
            {{ executing ? "提交并推送中…" : "提交并推送" }}
          </button>
        </div>
      </div>

      <div v-if="preview.history.length > 0" class="delivery-history-card" data-testid="delivery-history">
        <h5>持久化交付记录（{{ preview.history.length }}）</h5>
        <ul class="history-list">
          <li v-for="item in preview.history" :key="item.deliveryId" class="history-item">
            <div class="history-head">
              <span class="history-status">{{ statusLabel(item.status) }}</span>
              <code class="mono">{{ item.remoteName }}/{{ item.targetBranch }}</code>
              <code v-if="item.commitSha" class="mono">{{ shortSha(item.commitSha) }}</code>
            </div>
            <div class="history-meta">
              <span>{{ item.updatedAt }}</span>
              <span v-if="item.failureMessage" class="hint-error">{{ item.failureMessage }}</span>
            </div>
          </li>
        </ul>
      </div>
    </template>
  </section>
</template>

<style scoped>
.delivery-workbench-panel {
  margin-top: 16px;
  padding: 14px;
  border: 1px solid #d5dbe5;
  border-radius: 10px;
  background: #f9fbfe;
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
  max-width: 100%;
  box-sizing: border-box;
}

.delivery-panel-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  flex-wrap: wrap;
}

.delivery-panel-title {
  min-width: 0;
  flex: 1 1 240px;
}

.delivery-panel-title h4 {
  margin: 0 0 4px;
  font-size: 15px;
}

.delivery-panel-subtitle {
  margin: 0;
  font-size: 12px;
  color: #4b5563;
  line-height: 1.5;
}

.delivery-meta-strip {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.meta-chip {
  font-size: 12px;
  padding: 3px 8px;
  border-radius: 999px;
  background: #eef2f7;
  color: #1f2937;
  max-width: 100%;
  overflow-wrap: anywhere;
}

.chip-ok {
  background: #dcfce7;
  color: #166534;
}

.chip-warn {
  background: #fef3c7;
  color: #92400e;
}

.delivery-pushed-banner {
  padding: 10px 12px;
  border-radius: 8px;
  background: #ecfdf5;
  border: 1px solid #86efac;
  color: #14532d;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.pushed-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  font-size: 12px;
  overflow-wrap: anywhere;
}

.delivery-inspection-box {
  padding: 12px;
  border-radius: 8px;
  background: #fff7ed;
  border: 1px solid #fdba74;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.inspection-head,
.inspection-facts,
.inspection-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 14px;
  align-items: center;
  font-size: 12px;
  overflow-wrap: anywhere;
}

.inspection-desc {
  margin: 0;
  font-size: 13px;
  color: #7c2d12;
}

.retry-same-commit-box {
  margin-top: 6px;
  padding-top: 8px;
  border-top: 1px dashed #fb923c;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.delivery-blockers-box {
  padding: 10px 12px;
  border-radius: 8px;
  background: #fef2f2;
  border: 1px solid #fecaca;
  color: #991b1b;
  font-size: 12px;
}

.delivery-blockers-box ul {
  margin: 6px 0 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.delivery-facts-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.fact-card,
.delivery-form-card,
.delivery-history-card {
  background: #ffffff;
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  padding: 12px;
  min-width: 0;
}

.fact-card h5,
.delivery-form-card h5,
.delivery-history-card h5 {
  margin: 0 0 8px;
  font-size: 13px;
  color: #111827;
}

.fact-list {
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 12px;
}

.fact-list > div {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.fact-list dt {
  color: #6b7280;
  font-weight: 600;
}

.fact-list dd {
  margin: 0;
  color: #111827;
  overflow-wrap: anywhere;
}

.untouched-note {
  margin: 0 0 10px;
  font-size: 12px;
  color: #374151;
}

.form-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-bottom: 10px;
}

.form-field label {
  font-size: 12px;
  font-weight: 600;
  color: #1f2937;
}

.text-input,
.textarea-input {
  width: 100%;
  max-width: 100%;
  box-sizing: border-box;
  padding: 8px 10px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  font-size: 13px;
  background: #ffffff;
  color: #111827;
}

.field-hint {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 12px;
  font-size: 12px;
  color: #4b5563;
}

.hint-error {
  color: #b91c1c;
}

.confirm-checkbox-label {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  font-size: 12px;
  line-height: 1.5;
  color: #111827;
  margin: 8px 0;
  overflow-wrap: anywhere;
}

.delivery-action-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 10px;
}

.primary-btn,
.secondary-btn {
  padding: 7px 12px;
  border-radius: 6px;
  font-size: 13px;
  cursor: pointer;
  border: 1px solid transparent;
}

.primary-btn {
  background: #1d4ed8;
  color: #ffffff;
}

.primary-btn:disabled {
  background: #93c5fd;
  cursor: not-allowed;
}

.secondary-btn {
  background: #ffffff;
  border-color: #cbd5e1;
  color: #1f2937;
}

.secondary-btn:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.inline-banner {
  padding: 8px 10px;
  border-radius: 6px;
  font-size: 12px;
  overflow-wrap: anywhere;
}

.inline-banner.error {
  background: #fef2f2;
  border: 1px solid #fecaca;
  color: #991b1b;
}

.inline-banner.ok {
  background: #ecfdf5;
  border: 1px solid #a7f3d0;
  color: #065f46;
}

.inline-banner.warn {
  background: #fffbeb;
  border: 1px solid #fde68a;
  color: #92400e;
}

.history-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.history-item {
  padding: 8px;
  border-radius: 6px;
  background: #f8fafc;
  border: 1px solid #e2e8f0;
  font-size: 12px;
}

.history-head,
.history-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  overflow-wrap: anywhere;
}

.history-status {
  font-weight: 600;
}

.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

.break-all {
  overflow-wrap: anywhere;
  word-break: break-word;
}

@media (max-width: 720px) {
  .delivery-facts-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
