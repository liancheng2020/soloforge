import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import type {
  DeliveryBlocker,
  DeliveryExecuteRequest,
  DeliveryExecuteResponse,
  DeliveryPolicyMode,
  DeliveryPreviewRequest,
  DeliveryPreviewView,
  DeliveryReconcileResponse,
  DeliveryRemoteBranchState,
  DeliveryRetryPushRequest,
} from "../../shared/contracts/delivery.js";
import type { TaskReviewBundle as WorkbenchTaskReviewBundle } from "../workbenchReviewService.js";
import { resolveTaskPathPolicy } from "../pathPolicy.js";
import { resolveEvidencePath } from "../redaction.js";
import type { SqliteStateStore } from "../stateStore.js";
import { V02COrchestrator } from "../v02cOrchestrator.js";
import {
  createDeliveryIntentAtomically,
  getActiveGitDelivery,
  getGitDelivery,
  getPushedGitDelivery,
  listGitDeliveries,
  markDeliveryFailed,
  markDeliveryNeedsInspection,
  markDeliveryPushed,
  markDeliveryPushing,
  recordDeliveryCommit,
  recoverInterruptedGitDeliveriesOnStartup,
  type StartupDeliveryRecoverySummary,
} from "./deliveryStore.js";
import {
  buildDefaultDeliveryBranch,
  createCommitAndBundleFromCandidate,
  inspectGitRemote,
  inspectRepositoryBaseline,
  lsRemoteBranchHead,
  materializeCandidateTreeReadOnly,
  pushCommitConditionalCreate,
  restoreTempRepoWithPersistedCommit,
  sha256Hex,
  validateCommitMessage,
  validateTargetBranch,
  type InspectedRemote,
  type InspectedRepository,
} from "./gitPrimitives.js";
import {
  canRetrySameCommitRecord,
  GitDeliveryError,
  toDeliveryRecordView,
  type GitDelivererPolicyOptions,
  type GitDeliveryRecord,
} from "./types.js";

export interface ProjectLookupRecord {
  readonly id: string;
  readonly name: string;
  readonly rootPath: string;
}

export interface GitDelivererDeps {
  readonly stateStore: SqliteStateStore;
  readonly evidenceBaseDir: string;
  readonly getProject: (projectId: string) => ProjectLookupRecord | null;
  readonly getReviewBundle: (taskId: string) => Promise<WorkbenchTaskReviewBundle> | WorkbenchTaskReviewBundle;
  readonly policy?: GitDelivererPolicyOptions;
}

const OFFLINE_MODES = new Set(["offline_mock_fixture", "isolated_project_practice"]);
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/;

interface EvaluatedDeliveryContext {
  readonly preview: DeliveryPreviewView;
  readonly repo: InspectedRepository | null;
  readonly remote: InspectedRemote | null;
  readonly patchText: string | null;
  readonly trustedAllowedPaths: readonly string[];
  readonly forbiddenPaths: readonly string[];
  readonly protectedPaths: readonly string[];
  readonly isOfflineDrill: boolean;
  readonly approvalKey: string | null;
}

function sha256Buffer(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function computeSnapshotDigest(fields: {
  readonly taskId: string;
  readonly requirementVersion: number;
  readonly requirementDigest: string | null;
  readonly candidateId: string | null;
  readonly candidateDigest: string | null;
  readonly candidateTreeSha: string | null;
  readonly evidenceFingerprint: string | null;
  readonly baselineSha: string | null;
  readonly currentHeadSha: string | null;
  readonly remoteName: string;
  readonly remoteFingerprint: string | null;
  readonly targetBranch: string;
  readonly commitMessageSha256: string;
}): string {
  return sha256Hex(JSON.stringify(fields));
}

function computeApprovalKey(fields: {
  readonly taskId: string;
  readonly requirementVersion: number;
  readonly candidateId: string;
  readonly candidateDigest: string;
  readonly candidateTreeSha: string;
  readonly evidenceFingerprint: string;
  readonly baselineSha: string;
  readonly remoteFingerprint: string;
  readonly targetRef: string;
  readonly commitMessageSha256: string;
}): string {
  return sha256Hex(JSON.stringify(fields));
}

function computeExecuteRequestDigest(request: DeliveryExecuteRequest): string {
  return sha256Hex(
    JSON.stringify({
      humanConfirmed: request.humanConfirmed,
      expectedSnapshotDigest: request.expectedSnapshotDigest,
      expectedRequirementVersion: request.expectedRequirementVersion,
      expectedCandidateId: request.expectedCandidateId,
      expectedCandidateDigest: request.expectedCandidateDigest,
      expectedCandidateTreeSha: request.expectedCandidateTreeSha,
      expectedEvidenceFingerprint: request.expectedEvidenceFingerprint,
      expectedBaselineSha: request.expectedBaselineSha,
      expectedRemoteName: request.expectedRemoteName,
      expectedRemoteFingerprint: request.expectedRemoteFingerprint,
      targetBranch: request.targetBranch,
      commitMessage: request.commitMessage.replace(/\r\n/g, "\n").trim(),
    }),
  );
}

function validateIdempotencyKey(raw: string | null | undefined): string {
  if (typeof raw !== "string" || !IDEMPOTENCY_KEY_RE.test(raw.trim())) {
    throw new GitDeliveryError(
      400,
      "idempotency_key_required",
      "交付执行必须提供合法的 Idempotency-Key 请求头（1-128 位字母、数字、点、下划线、冒号或连字符）。",
    );
  }
  return raw.trim();
}

export class GitDeliverer {
  private readonly stateStore: SqliteStateStore;
  private readonly evidenceBaseDir: string;
  private readonly getProject: (projectId: string) => ProjectLookupRecord | null;
  private readonly getReviewBundle: (taskId: string) => Promise<TaskReviewBundle>;
  private readonly policy: GitDelivererPolicyOptions;
  private readonly inFlightTasks = new Map<string, Promise<DeliveryExecuteResponse>>();
  private readonly inFlightKeyPromises = new Map<string, Promise<DeliveryExecuteResponse>>();

  constructor(deps: GitDelivererDeps) {
    this.stateStore = deps.stateStore;
    this.evidenceBaseDir = path.resolve(deps.evidenceBaseDir);
    this.getProject = deps.getProject;
    this.getReviewBundle = deps.getReviewBundle;
    this.policy = deps.policy ?? { mode: "disabled" };
  }

  getPolicyMode(): DeliveryPolicyMode {
    return this.policy.mode ?? "disabled";
  }

  recoverOnStartup(): StartupDeliveryRecoverySummary {
    return recoverInterruptedGitDeliveriesOnStartup(this.stateStore);
  }

  async preview(taskId: string, request?: DeliveryPreviewRequest): Promise<DeliveryPreviewView> {
    const evaluated = await this.evaluateContext(taskId, request);
    return evaluated.preview;
  }

  async execute(
    taskId: string,
    idempotencyKeyRaw: string | null | undefined,
    request: DeliveryExecuteRequest,
  ): Promise<DeliveryExecuteResponse> {
    const idempotencyKey = validateIdempotencyKey(idempotencyKeyRaw);
    if (request.humanConfirmed !== true) {
      throw new GitDeliveryError(
        400,
        "human_confirmation_required",
        "必须由用户明确勾选确认（humanConfirmed: true）后才能执行提交与推送。",
      );
    }
    const idempotencyKeyHash = sha256Hex(idempotencyKey);
    const requestDigest = computeExecuteRequestDigest(request);
    const inFlightKey = `${taskId}:${idempotencyKeyHash}`;

    const existingKeyPromise = this.inFlightKeyPromises.get(inFlightKey);
    if (existingKeyPromise !== undefined) {
      const result = await existingKeyPromise;
      const existingRecord = getGitDelivery(this.stateStore, result.delivery.deliveryId);
      if (existingRecord !== null && existingRecord.requestDigest !== requestDigest) {
        throw new GitDeliveryError(
          409,
          "idempotency_key_conflict",
          "相同的 Idempotency-Key 不允许用于不同参数的交付请求。",
        );
      }
      return { ...result, idempotentReplay: true };
    }

    // Check already persisted idempotency record before checking task status,
    // so double-clicks/retries after completion replay cleanly.
    const persistedForTask = listGitDeliveries(this.stateStore, taskId);
    const matchedIdem = persistedForTask.find((item) => item.idempotencyKeyHash === idempotencyKeyHash);
    if (matchedIdem !== undefined) {
      if (matchedIdem.requestDigest !== requestDigest) {
        throw new GitDeliveryError(
          409,
          "idempotency_key_conflict",
          "相同的 Idempotency-Key 已被用于不同参数的交付请求，拒绝重复使用。",
        );
      }
      const preview = await this.preview(taskId, {
        remoteName: matchedIdem.remoteName,
        targetBranch: matchedIdem.targetBranch,
        commitMessage: matchedIdem.commitMessage,
      });
      return {
        idempotentReplay: true,
        delivery: toDeliveryRecordView(matchedIdem),
        preview,
      };
    }

    if (this.inFlightTasks.has(taskId)) {
      throw new GitDeliveryError(
        409,
        "delivery_in_progress",
        "该任务已有正在执行的 Git 交付请求，请等待完成或刷新状态后重试。",
      );
    }

    const runPromise = this.runExecute(taskId, idempotencyKeyHash, requestDigest, request);
    this.inFlightTasks.set(taskId, runPromise);
    this.inFlightKeyPromises.set(inFlightKey, runPromise);
    try {
      return await runPromise;
    } finally {
      if (this.inFlightTasks.get(taskId) === runPromise) {
        this.inFlightTasks.delete(taskId);
      }
      if (this.inFlightKeyPromises.get(inFlightKey) === runPromise) {
        this.inFlightKeyPromises.delete(inFlightKey);
      }
    }
  }

  private async runExecute(
    taskId: string,
    idempotencyKeyHash: string,
    requestDigest: string,
    request: DeliveryExecuteRequest,
  ): Promise<DeliveryExecuteResponse> {
    const evaluated = await this.evaluateContext(taskId, {
      remoteName: request.expectedRemoteName,
      targetBranch: request.targetBranch,
      commitMessage: request.commitMessage,
    });
    const preview = evaluated.preview;

    if (evaluated.isOfflineDrill) {
      throw new GitDeliveryError(
        403,
        "offline_drill_delivery_forbidden",
        "离线演练模式（offline_mock_fixture / isolated_project_practice）严禁获得真实 Git 交付权限。",
      );
    }
    if (!preview.realDeliveryAuthorized) {
      throw new GitDeliveryError(
        403,
        "delivery_not_authorized",
        "当前任务未获得真实交付授权，禁止提交或推送。",
      );
    }
    if (preview.policyMode === "disabled" || !preview.repository.remoteAllowedByPolicy) {
      throw new GitDeliveryError(
        403,
        "delivery_policy_blocked",
        preview.repository.remoteDiagnostic ?? "当前交付策略禁止向该远端执行推送。",
      );
    }
    if (!preview.target.branchValid) {
      const isProtected = preview.target.branchValidationError?.includes("主分支") ?? false;
      throw new GitDeliveryError(
        isProtected ? 403 : 400,
        isProtected ? "delivery_protected_branch_forbidden" : "delivery_invalid_branch",
        preview.target.branchValidationError ?? "目标分支名称非法。",
      );
    }
    if (!preview.commit.messageValid) {
      throw new GitDeliveryError(
        400,
        "delivery_invalid_commit_message",
        preview.commit.messageValidationError ?? "提交信息校验失败。",
      );
    }

    const existingPushed = getPushedGitDelivery(this.stateStore, taskId);
    if (existingPushed !== null) {
      if (evaluated.approvalKey !== null && existingPushed.approvalKey === evaluated.approvalKey) {
        return {
          idempotentReplay: true,
          delivery: toDeliveryRecordView(existingPushed),
          preview,
        };
      }
      throw new GitDeliveryError(
        409,
        "delivery_already_pushed",
        `该任务已完成交付（提交 ${existingPushed.commitSha ?? "unknown"} -> ${existingPushed.targetBranch}），禁止重复推送。`,
        { deliveryId: existingPushed.deliveryId, commitSha: existingPushed.commitSha },
      );
    }

    const existingActive = getActiveGitDelivery(this.stateStore, taskId);
    if (existingActive !== null) {
      throw new GitDeliveryError(
        409,
        existingActive.status === "needs_inspection" ? "delivery_needs_inspection" : "delivery_in_progress",
        existingActive.status === "needs_inspection"
          ? "该任务存在结果未知或待核查的交付记录，请先核查远端分支 SHA，禁止生成第二个提交或盲目重推。"
          : "该任务已有正在执行的交付意图，请勿重复提交。",
        { deliveryId: existingActive.deliveryId, status: existingActive.status },
      );
    }

    if (!preview.candidate.authorizationPassed || preview.candidate.candidateId === null || preview.candidate.candidateDigest === null) {
      throw new GitDeliveryError(
        409,
        preview.candidate.authorizationFailureCode ?? "candidate_not_authorized",
        `候选未通过程序授权门禁，禁止交付：${preview.candidate.authorizationReason}`,
      );
    }

    const changedFields: string[] = [];
    if (preview.candidate.requirementVersion !== request.expectedRequirementVersion) {
      changedFields.push("requirement_version");
    }
    if (preview.candidate.candidateId !== request.expectedCandidateId) {
      changedFields.push("candidate_id");
    }
    if (preview.candidate.candidateDigest !== request.expectedCandidateDigest) {
      changedFields.push("candidate_digest");
    }
    if (preview.candidate.candidateTreeSha !== request.expectedCandidateTreeSha) {
      changedFields.push("candidate_tree");
    }
    if (preview.candidate.evidenceFingerprint !== request.expectedEvidenceFingerprint) {
      changedFields.push("acceptance_evidence");
    }
    if (preview.repository.baselineSha !== request.expectedBaselineSha) {
      changedFields.push("baseline");
    }
    if (preview.repository.remoteName !== request.expectedRemoteName) {
      changedFields.push("remote_name");
    }
    if (preview.repository.remoteFingerprint !== request.expectedRemoteFingerprint) {
      changedFields.push("remote");
    }
    if (preview.snapshotDigest !== request.expectedSnapshotDigest) {
      if (changedFields.length === 0) {
        changedFields.push("snapshot_digest");
      }
    }
    if (changedFields.length > 0) {
      throw new GitDeliveryError(
        409,
        "delivery_snapshot_changed",
        `交付前复核发现关键对象已变化（${changedFields.join(", ")}），已阻止本次提交与推送，请重新核对交付快照后再确认。`,
        { changedFields, currentSnapshotDigest: preview.snapshotDigest },
      );
    }

    if (preview.target.remoteBranchState === "exists") {
      throw new GitDeliveryError(
        409,
        "delivery_branch_conflict",
        `远端已存在分支 ${preview.target.targetBranch}（${preview.target.remoteBranchSha?.slice(0, 12) ?? "unknown"}），禁止覆盖或强推，请更换新的目标分支名。`,
        { remoteBranchSha: preview.target.remoteBranchSha },
      );
    }
    if (preview.target.remoteBranchState !== "absent") {
      throw new GitDeliveryError(
        503,
        "delivery_remote_unreachable",
        preview.target.remoteBranchDiagnostic ?? "无法确认远端分支状态，已阻止推送。",
      );
    }
    if (!preview.canDeliver || evaluated.repo === null || evaluated.remote === null || evaluated.remote.rawTarget === null || evaluated.patchText === null || evaluated.approvalKey === null) {
      const firstBlocker = preview.blockers[0];
      throw new GitDeliveryError(
        409,
        firstBlocker?.code ?? "delivery_blocked",
        firstBlocker?.message ?? "当前不满足交付条件，已阻止交付。",
        { blockers: preview.blockers },
      );
    }

    // Phase 1: Persist delivery intent atomically before any commit/push side effect.
    const intentResult = createDeliveryIntentAtomically(this.stateStore, {
      taskId,
      projectId: preview.repository.projectId ?? "unknown",
      requirementVersion: preview.candidate.requirementVersion,
      candidateId: preview.candidate.candidateId,
      candidateDigest: preview.candidate.candidateDigest,
      candidateTreeSha: preview.candidate.candidateTreeSha!,
      evidenceFingerprint: preview.candidate.evidenceFingerprint!,
      baselineSha: preview.repository.baselineSha!,
      remoteName: preview.repository.remoteName,
      remoteUrlDisplay: preview.repository.remoteUrlDisplay ?? evaluated.remote.rawTarget,
      remoteFingerprint: preview.repository.remoteFingerprint!,
      targetBranch: preview.target.targetBranch,
      targetRef: preview.target.targetRef,
      commitMessage: preview.commit.commitMessage,
      commitMessageSha256: preview.commit.commitMessageSha256,
      snapshotDigest: preview.snapshotDigest,
      idempotencyKeyHash,
      requestDigest,
      approvalKey: evaluated.approvalKey,
    });

    if (intentResult.outcome === "idempotent_replay" || intentResult.outcome === "already_pushed_same_approval") {
      const nextPreview = await this.preview(taskId, {
        remoteName: intentResult.record.remoteName,
        targetBranch: intentResult.record.targetBranch,
        commitMessage: intentResult.record.commitMessage,
      });
      return {
        idempotentReplay: true,
        delivery: toDeliveryRecordView(intentResult.record),
        preview: nextPreview,
      };
    }
    if (intentResult.outcome === "idempotency_conflict") {
      throw new GitDeliveryError(409, "idempotency_key_conflict", "相同的 Idempotency-Key 已被用于不同参数的交付请求。");
    }
    if (intentResult.outcome === "already_pushed_other") {
      throw new GitDeliveryError(409, "delivery_already_pushed", "该任务已完成交付，禁止重复推送。");
    }
    if (intentResult.outcome === "active_delivery_exists") {
      throw new GitDeliveryError(
        409,
        intentResult.record.status === "needs_inspection" ? "delivery_needs_inspection" : "delivery_in_progress",
        "该任务已有进行中或待核查的交付记录，禁止并发重复提交。",
        { deliveryId: intentResult.record.deliveryId, status: intentResult.record.status },
      );
    }

    const intentRecord = intentResult.record;
    await this.policy.testHooks?.afterIntentPersisted?.(intentRecord);

    // Phase 2: Create commit strictly from the verified candidate tree in an isolated temp repo and persist commit.bundle.
    let tempDir: string | null = null;
    let committedRecord: GitDeliveryRecord;
    try {
      const created = await createCommitAndBundleFromCandidate({
        repoRealPath: evaluated.repo.repoRealPath,
        baselineSha: intentRecord.baselineSha,
        patchText: evaluated.patchText,
        trustedAllowedPaths: evaluated.trustedAllowedPaths,
        forbiddenPaths: evaluated.forbiddenPaths,
        protectedPaths: evaluated.protectedPaths,
        expectedCandidateTreeSha: intentRecord.candidateTreeSha,
        commitMessage: intentRecord.commitMessage,
        deliveryId: intentRecord.deliveryId,
        evidenceBaseDir: this.evidenceBaseDir,
        ...(this.policy.committerName !== undefined ? { committerName: this.policy.committerName } : {}),
        ...(this.policy.committerEmail !== undefined ? { committerEmail: this.policy.committerEmail } : {}),
        ...(this.policy.readTimeoutMs !== undefined ? { timeoutMs: this.policy.readTimeoutMs } : {}),
        ...(this.policy.testHooks !== undefined ? { testHooks: this.policy.testHooks } : {}),
      });
      tempDir = created.tempDir;
      committedRecord = recordDeliveryCommit(
        this.stateStore,
        intentRecord.deliveryId,
        created.commitSha,
        created.bundleRelPath,
      );
    } catch (error: unknown) {
      if (tempDir !== null) {
        await rm(tempDir, { recursive: true, force: true });
      }
      const message = error instanceof Error ? error.message : String(error);
      markDeliveryFailed(this.stateStore, intentRecord.deliveryId, "delivery_commit_failed", message, {
        restoreTaskToReady: true,
      });
      throw new GitDeliveryError(409, "delivery_commit_failed", message, { deliveryId: intentRecord.deliveryId });
    }

    try {
      await this.policy.testHooks?.afterCommitPersisted?.(committedRecord);
      return await this.executePushPhase(committedRecord, tempDir, evaluated.remote.rawTarget);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }

  private async executePushPhase(
    record: GitDeliveryRecord,
    tempRepoDir: string,
    remoteTarget: string,
  ): Promise<DeliveryExecuteResponse> {
    if (record.commitSha === null) {
      throw new GitDeliveryError(500, "delivery_commit_missing", "交付记录缺少已持久化的提交 SHA。");
    }
    const pushingRecord = markDeliveryPushing(this.stateStore, record.deliveryId);
    await this.policy.testHooks?.beforePush?.(pushingRecord, tempRepoDir);

    const pushResult = await pushCommitConditionalCreate({
      tempRepoDir,
      remoteTarget,
      commitSha: record.commitSha,
      targetRef: record.targetRef,
      ...(this.policy.readTimeoutMs !== undefined ? { readTimeoutMs: this.policy.readTimeoutMs } : {}),
      ...(this.policy.pushTimeoutMs !== undefined ? { pushTimeoutMs: this.policy.pushTimeoutMs } : {}),
    });
    const now = new Date().toISOString();

    if (pushResult.outcome === "pushed") {
      await this.policy.testHooks?.afterPushSucceededBeforePersist?.(pushingRecord);
      const pushedRecord = markDeliveryPushed(
        this.stateStore,
        record.deliveryId,
        pushResult.remoteHeadSha,
        "delivery_pushed",
      );
      const nextPreview = await this.preview(record.taskId, {
        remoteName: pushedRecord.remoteName,
        targetBranch: pushedRecord.targetBranch,
        commitMessage: pushedRecord.commitMessage,
      });
      return {
        idempotentReplay: false,
        delivery: toDeliveryRecordView(pushedRecord),
        preview: nextPreview,
      };
    }

    if (pushResult.outcome === "branch_conflict") {
      markDeliveryFailed(this.stateStore, record.deliveryId, "delivery_branch_conflict", pushResult.reason, {
        restoreTaskToReady: true,
        remoteHeadSha: pushResult.remoteHeadSha,
        remoteCheckAt: now,
      });
      throw new GitDeliveryError(409, "delivery_branch_conflict", pushResult.reason, {
        deliveryId: record.deliveryId,
        remoteHeadSha: pushResult.remoteHeadSha,
      });
    }

    markDeliveryNeedsInspection(this.stateStore, record.deliveryId, "delivery_push_unknown", pushResult.reason, {
      remoteHeadSha: pushResult.remoteHeadSha,
      remoteCheckAt: pushResult.remoteReachable ? now : null,
    });
    throw new GitDeliveryError(503, "delivery_push_unknown", pushResult.reason, {
      deliveryId: record.deliveryId,
      commitSha: record.commitSha,
    });
  }

  async reconcile(taskId: string): Promise<DeliveryReconcileResponse> {
    const task = this.stateStore.getTask(taskId);
    if (task === null) {
      throw new GitDeliveryError(404, "task_not_found", `未找到任务：${taskId}`);
    }
    const pushed = getPushedGitDelivery(this.stateStore, taskId);
    if (pushed !== null) {
      const preview = await this.preview(taskId, {
        remoteName: pushed.remoteName,
        targetBranch: pushed.targetBranch,
        commitMessage: pushed.commitMessage,
      });
      return {
        outcome: "already_pushed",
        reason: `交付 ${pushed.deliveryId} 已确认推送成功（提交 ${pushed.commitSha}）。`,
        delivery: toDeliveryRecordView(pushed),
        preview,
      };
    }
    const active = getActiveGitDelivery(this.stateStore, taskId);
    if (active === null) {
      const preview = await this.preview(taskId);
      return {
        outcome: "no_delivery",
        reason: "当前任务没有需要核查远端状态的未决交付记录。",
        delivery: null,
        preview,
      };
    }
    if (active.commitSha === null) {
      const failed = markDeliveryFailed(
        this.stateStore,
        active.deliveryId,
        "delivery_interrupted_before_commit",
        "交付意图在生成提交前已中断，未发生远端写入，任务已恢复为可重新核对交付。",
        { restoreTaskToReady: true },
      );
      const preview = await this.preview(taskId, {
        remoteName: failed.remoteName,
        targetBranch: failed.targetBranch,
        commitMessage: failed.commitMessage,
      });
      return {
        outcome: "no_delivery",
        reason: "中断的交付意图尚未生成提交，已清理并恢复为可重新核对状态。",
        delivery: toDeliveryRecordView(failed),
        preview,
      };
    }

    const project = this.getProject(active.projectId);
    if (project === null || !existsSync(project.rootPath)) {
      const updated = markDeliveryNeedsInspection(
        this.stateStore,
        active.deliveryId,
        "delivery_remote_unreachable",
        "找不到登记项目路径，无法查询远端分支 SHA。",
        { remoteHeadSha: null, remoteCheckAt: null, eventType: "delivery_reconciled" },
      );
      const preview = await this.preview(taskId);
      return {
        outcome: "remote_unreachable",
        reason: "找不到登记项目路径，无法查询远端分支 SHA。",
        delivery: toDeliveryRecordView(updated),
        preview,
      };
    }
    const remote = await inspectGitRemote(project.rootPath, active.remoteName, this.policy);
    if (remote.rawTarget === null || !remote.remoteAllowedByPolicy || remote.remoteFingerprint !== active.remoteFingerprint) {
      const reason =
        remote.remoteFingerprint !== active.remoteFingerprint
          ? "远端地址或指纹与交付记录不一致，禁止继续重推或自动核销，请人工排查远端配置。"
          : (remote.diagnostic ?? "当前策略不允许访问该远端。");
      const updated = markDeliveryNeedsInspection(
        this.stateStore,
        active.deliveryId,
        "delivery_remote_mismatch",
        reason,
        { remoteHeadSha: null, remoteCheckAt: null, eventType: "delivery_reconciled" },
      );
      const preview = await this.preview(taskId, {
        remoteName: active.remoteName,
        targetBranch: active.targetBranch,
        commitMessage: active.commitMessage,
      });
      return {
        outcome: "remote_unreachable",
        reason,
        delivery: toDeliveryRecordView(updated),
        preview,
      };
    }

    const ls = await lsRemoteBranchHead(remote.rawTarget, active.targetRef, {
      timeoutMs: this.policy.readTimeoutMs ?? 15_000,
      allowFileProtocol: true,
    });
    const now = new Date().toISOString();
    if (!ls.reachable) {
      const reason = `查询远端分支 SHA 失败：${ls.error ?? "remote unreachable"}`;
      const updated = markDeliveryNeedsInspection(
        this.stateStore,
        active.deliveryId,
        "delivery_remote_unreachable",
        reason,
        { remoteHeadSha: null, remoteCheckAt: null, eventType: "delivery_reconciled" },
      );
      const preview = await this.preview(taskId, {
        remoteName: active.remoteName,
        targetBranch: active.targetBranch,
        commitMessage: active.commitMessage,
      });
      return {
        outcome: "remote_unreachable",
        reason,
        delivery: toDeliveryRecordView(updated),
        preview,
      };
    }

    if (ls.exists && ls.headSha === active.commitSha) {
      const reconciled = markDeliveryPushed(
        this.stateStore,
        active.deliveryId,
        ls.headSha,
        "delivery_reconciled",
      );
      const preview = await this.preview(taskId, {
        remoteName: reconciled.remoteName,
        targetBranch: reconciled.targetBranch,
        commitMessage: reconciled.commitMessage,
      });
      return {
        outcome: "reconciled_pushed",
        reason: `已核查远端分支 ${active.targetBranch}，远端 SHA（${ls.headSha.slice(0, 12)}）与本机已记录提交一致，已确认交付完成，无需重推。`,
        delivery: toDeliveryRecordView(reconciled),
        preview,
      };
    }

    if (ls.exists && ls.headSha !== null && ls.headSha !== active.commitSha) {
      const reason = `远端分支 ${active.targetBranch} 已存在不同提交（远端 ${ls.headSha.slice(0, 12)}，预期 ${active.commitSha.slice(0, 12)}），禁止覆盖或强推，请人工核查。`;
      const updated = markDeliveryNeedsInspection(
        this.stateStore,
        active.deliveryId,
        "delivery_remote_conflict",
        reason,
        { remoteHeadSha: ls.headSha, remoteCheckAt: now, eventType: "delivery_reconciled" },
      );
      const preview = await this.preview(taskId, {
        remoteName: active.remoteName,
        targetBranch: active.targetBranch,
        commitMessage: active.commitMessage,
      });
      return {
        outcome: "remote_conflict",
        reason,
        delivery: toDeliveryRecordView(updated),
        preview,
      };
    }

    const bundleOk = active.bundleRelPath !== null && existsSync(resolveEvidencePath(this.evidenceBaseDir, active.bundleRelPath));
    const reason = bundleOk
      ? `已核查远端分支 ${active.targetBranch} 不存在，提交 ${active.commitSha.slice(0, 12)} 尚未推送。可人工确认重推同一提交（不生成第二个提交）。`
      : `已核查远端分支 ${active.targetBranch} 不存在，但本机持久化提交包缺失，无法安全重推同一提交。`;
    const updated = markDeliveryNeedsInspection(
      this.stateStore,
      active.deliveryId,
      bundleOk ? "delivery_remote_absent_verified" : "delivery_bundle_missing",
      reason,
      { remoteHeadSha: null, remoteCheckAt: bundleOk ? now : null, eventType: "delivery_reconciled" },
    );
    const preview = await this.preview(taskId, {
      remoteName: active.remoteName,
      targetBranch: active.targetBranch,
      commitMessage: active.commitMessage,
    });
    return {
      outcome: bundleOk ? "remote_absent_retryable" : "remote_unreachable",
      reason,
      delivery: toDeliveryRecordView(updated),
      preview,
    };
  }

  async retryPush(
    taskId: string,
    idempotencyKeyRaw: string | null | undefined,
    request: DeliveryRetryPushRequest,
  ): Promise<DeliveryExecuteResponse> {
    validateIdempotencyKey(idempotencyKeyRaw);
    if (request.humanConfirmed !== true) {
      throw new GitDeliveryError(400, "human_confirmation_required", "重推同一提交必须由用户明确确认（humanConfirmed: true）。");
    }
    if (this.inFlightTasks.has(taskId)) {
      throw new GitDeliveryError(409, "delivery_in_progress", "该任务已有正在执行的交付操作，请勿并发重推。");
    }
    const record = getGitDelivery(this.stateStore, request.deliveryId);
    if (record === null || record.taskId !== taskId) {
      throw new GitDeliveryError(404, "delivery_not_found", `未找到任务 ${taskId} 对应的交付记录：${request.deliveryId}`);
    }
    if (record.status === "pushed") {
      const preview = await this.preview(taskId, {
        remoteName: record.remoteName,
        targetBranch: record.targetBranch,
        commitMessage: record.commitMessage,
      });
      return {
        idempotentReplay: true,
        delivery: toDeliveryRecordView(record),
        preview,
      };
    }
    if (!canRetrySameCommitRecord(record)) {
      throw new GitDeliveryError(
        409,
        "delivery_reconcile_required",
        "禁止盲目重推：必须先执行远端分支 SHA 核查并确认目标分支尚未存在，且本地提交包完整，才能重推同一提交。",
      );
    }
    if (
      record.commitSha !== request.expectedCommitSha ||
      record.remoteFingerprint !== request.expectedRemoteFingerprint ||
      record.targetBranch !== request.expectedTargetBranch
    ) {
      throw new GitDeliveryError(
        409,
        "delivery_snapshot_changed",
        "重推请求的提交 SHA、远端指纹或目标分支与持久化记录不一致，已阻止操作。",
      );
    }
    const project = this.getProject(record.projectId);
    if (project === null || !existsSync(project.rootPath)) {
      throw new GitDeliveryError(409, "delivery_project_missing", "找不到登记项目路径，无法重推。");
    }
    const remote = await inspectGitRemote(project.rootPath, record.remoteName, this.policy);
    if (remote.rawTarget === null || !remote.remoteAllowedByPolicy || remote.remoteFingerprint !== record.remoteFingerprint) {
      throw new GitDeliveryError(
        403,
        "delivery_remote_mismatch",
        remote.diagnostic ?? "远端配置已变化或当前策略不允许推送，已阻止重推。",
      );
    }
    const bundleAbsPath = resolveEvidencePath(this.evidenceBaseDir, record.bundleRelPath!);
    if (!existsSync(bundleAbsPath)) {
      throw new GitDeliveryError(409, "delivery_bundle_missing", "持久化提交包缺失，无法安全重推同一提交。");
    }

    const runPromise = (async (): Promise<DeliveryExecuteResponse> => {
      const tempDir = await restoreTempRepoWithPersistedCommit({
        repoRealPath: project.rootPath,
        baselineSha: record.baselineSha,
        bundleAbsPath,
        deliveryId: record.deliveryId,
        expectedCommitSha: record.commitSha!,
        expectedCandidateTreeSha: record.candidateTreeSha,
        ...(this.policy.readTimeoutMs !== undefined ? { timeoutMs: this.policy.readTimeoutMs } : {}),
      });
      try {
        return await this.executePushPhase(record, tempDir, remote.rawTarget!);
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    })();

    this.inFlightTasks.set(taskId, runPromise);
    try {
      return await runPromise;
    } finally {
      if (this.inFlightTasks.get(taskId) === runPromise) {
        this.inFlightTasks.delete(taskId);
      }
    }
  }

  private async evaluateContext(
    taskId: string,
    request?: DeliveryPreviewRequest,
  ): Promise<EvaluatedDeliveryContext> {
    const task = this.stateStore.getTask(taskId);
    if (task === null) {
      throw new GitDeliveryError(404, "task_not_found", `未找到任务：${taskId}`);
    }
    const review = await this.getReviewBundle(taskId);
    const binding = review.task.binding;
    const policyMode = this.getPolicyMode();
    const isOfflineDrill = OFFLINE_MODES.has(review.task.executionMode);

    const historyRecords = listGitDeliveries(this.stateStore, taskId);
    const activeRecord = historyRecords.find((item) =>
      item.status === "intent" || item.status === "committed" || item.status === "pushing" || item.status === "needs_inspection",
    ) ?? null;
    const pushedRecord = historyRecords.find((item) => item.status === "pushed") ?? null;
    const latestRecord = historyRecords[0] ?? null;

    const blockers: DeliveryBlocker[] = [];
    const addBlocker = (code: string, message: string): void => {
      if (!blockers.some((item) => item.code === code)) {
        blockers.push({ code, message });
      }
    };

    const sourceMode = task.configSnapshot["sourceMode"];
    const configSimulated = task.configSnapshot["simulated"];
    const bindingAllowsRealDelivery =
      !isOfflineDrill &&
      review.task.bindingIntegrity === "valid" &&
      binding !== null &&
      binding.authorization.realDelivery === true &&
      binding.authorization.realExecution === true &&
      binding.authorization.offlineFixtureExecution === false &&
      sourceMode === "real_cli" &&
      configSimulated === false;

    if (isOfflineDrill) {
      addBlocker(
        "offline_drill_delivery_forbidden",
        "离线演练任务（offline_mock_fixture / isolated_project_practice）严禁执行真实 Git 提交与推送。",
      );
    } else if (!bindingAllowsRealDelivery) {
      addBlocker(
        "delivery_not_authorized",
        "任务绑定未授权真实交付（需有效非离线绑定且 sourceMode=real_cli），禁止交付。",
      );
    }

    const defaultBranch = buildDefaultDeliveryBranch(task.taskId, task.title);
    const requestedBranch = request?.targetBranch ?? activeRecord?.targetBranch ?? pushedRecord?.targetBranch ?? defaultBranch;
    const branchValidation = validateTargetBranch(requestedBranch);
    if (!branchValidation.valid) {
      addBlocker("delivery_invalid_branch", branchValidation.error ?? "目标分支名称非法。");
    }

    const suggestedMessage = review.deliverySummary.commitSuggestion.message;
    const requestedMessage = request?.commitMessage ?? activeRecord?.commitMessage ?? pushedRecord?.commitMessage ?? suggestedMessage;
    const messageValidation = validateCommitMessage(requestedMessage);
    if (!messageValidation.valid) {
      addBlocker("delivery_invalid_commit_message", messageValidation.error ?? "提交信息不合法。");
    }

    const projectId = binding?.project.id ?? null;
    const liveProject = projectId !== null ? this.getProject(projectId) : null;
    const repoRoot = liveProject?.rootPath ?? binding?.project.rootPath ?? null;
    const projectName = liveProject?.name ?? binding?.project.name ?? null;
    const remoteName = (request?.remoteName ?? activeRecord?.remoteName ?? pushedRecord?.remoteName ?? this.policy.defaultRemoteName ?? "origin").trim() || "origin";

    let repo: InspectedRepository | null = null;
    let remote: InspectedRemote | null = null;
    if (repoRoot === null || !existsSync(repoRoot)) {
      addBlocker("delivery_project_missing", "找不到已登记的项目 Git 仓库目录，无法核对基线与远端。");
    } else {
      repo = await inspectRepositoryBaseline(repoRoot, task.baselineRef, this.policy.readTimeoutMs ?? 15_000);
      if (!repo.baselineResolved || repo.baselineSha === null) {
        addBlocker("delivery_baseline_unresolved", `无法在仓库中解析任务基线 ${task.baselineRef}。`);
      }
      remote = await inspectGitRemote(repo.repoRealPath, remoteName, this.policy);
      if (remote.remoteKind === "none") {
        addBlocker("delivery_remote_missing", remote.diagnostic ?? `仓库未配置远端 ${remoteName}。`);
      } else if (!remote.remoteAllowedByPolicy) {
        addBlocker("delivery_policy_blocked", remote.diagnostic ?? "当前交付策略禁止向该远端执行推送。");
      }
    }

    // Check remote branch state ONLY for local bare repos or policy-allowed remotes (never hit network when disallowed).
    let remoteBranchState: DeliveryRemoteBranchState = "not_checked";
    let remoteBranchSha: string | null = null;
    let remoteBranchDiagnostic: string | null = null;
    if (remote !== null && remote.rawTarget !== null && branchValidation.valid) {
      if (remote.remoteKind === "local_bare" || remote.remoteAllowedByPolicy) {
        const ls = await lsRemoteBranchHead(remote.rawTarget, branchValidation.targetRef, {
          timeoutMs: this.policy.readTimeoutMs ?? 15_000,
          allowFileProtocol: true,
        });
        if (!ls.reachable) {
          remoteBranchState = "unknown";
          remoteBranchDiagnostic = ls.error ?? "无法连接远端查询目标分支。";
          addBlocker("delivery_remote_unreachable", remoteBranchDiagnostic);
        } else if (ls.exists) {
          remoteBranchState = "exists";
          remoteBranchSha = ls.headSha;
          if (pushedRecord === null || pushedRecord.targetRef !== branchValidation.targetRef || pushedRecord.commitSha !== ls.headSha) {
            remoteBranchDiagnostic = `远端已存在同名分支 ${branchValidation.normalizedBranch}（${ls.headSha?.slice(0, 12) ?? "unknown"}），禁止覆盖已有分支。`;
            addBlocker("delivery_branch_conflict", remoteBranchDiagnostic);
          }
        } else {
          remoteBranchState = "absent";
        }
      } else {
        remoteBranchState = "not_checked";
        remoteBranchDiagnostic = remote.diagnostic ?? "当前策略未授权访问该远端，未查询远端分支。";
      }
    }

    // Independent program-level authorization re-check.
    const currentReq = review.requirementVersions.find((item) => item.version === task.currentRequirementVersion) ?? null;
    const finalCandidateId = review.deliverySummary.currentCandidateId;
    const finalCandidate = finalCandidateId !== null ? this.stateStore.getCandidate(finalCandidateId) : null;

    let authorizationPassed = false;
    let authorizationFailureCode: string | null = null;
    let authorizationReason = "当前任务尚无最终候选。";
    let verificationPlanVersion: string | null = null;
    let matchedEvidenceIds: string[] = [];
    let evidenceFingerprint: string | null = null;

    if (finalCandidate !== null) {
      const orchestrator = new V02COrchestrator(this.stateStore, task.evidenceDir);
      const auth = orchestrator.verifyCandidateAuthorization(taskId, finalCandidate.candidateId);
      authorizationPassed = auth.authorized;
      authorizationFailureCode = auth.failureCode;
      authorizationReason = auth.reason;
      verificationPlanVersion = auth.verificationPlanVersion;
      matchedEvidenceIds = [...auth.matchedEvidenceIds].sort();

      if (auth.authorized) {
        const allEvidences = this.stateStore.listEvidences(taskId);
        const byId = new Map(allEvidences.map((ev) => [ev.evidenceId, ev]));
        const fingerprintEntries: Record<string, unknown>[] = [];
        for (const evId of matchedEvidenceIds) {
          const ev = byId.get(evId);
          if (ev === undefined) {
            authorizationPassed = false;
            authorizationFailureCode = "evidence_missing";
            authorizationReason = `证据记录缺失：${evId}`;
            break;
          }
          const absPath = resolveEvidencePath(task.evidenceDir, ev.filePath);
          let actualByteHash: string;
          try {
            const buf = await readFile(absPath);
            actualByteHash = sha256Buffer(buf);
            if (actualByteHash !== ev.contentSha256) {
              authorizationPassed = false;
              authorizationFailureCode = "evidence_digest_mismatch";
              authorizationReason = `证据文件 ${ev.filePath} 校验和与记录不一致。`;
              break;
            }
          } catch {
            authorizationPassed = false;
            authorizationFailureCode = "evidence_missing";
            authorizationReason = `证据文件缺失或不可读：${ev.filePath}`;
            break;
          }
          fingerprintEntries.push({
            evidenceId: ev.evidenceId,
            evidenceType: ev.evidenceType,
            requirementVersion: ev.requirementVersion,
            candidateId: ev.candidateId,
            candidateDigest: ev.candidateDigest,
            verificationPlanVersion: ev.verificationPlanVersion,
            contentSha256: actualByteHash,
          });
        }
        if (authorizationPassed) {
          evidenceFingerprint = sha256Hex(JSON.stringify(fingerprintEntries));
        }
      }
    }

    if (pushedRecord !== null) {
      addBlocker("delivery_already_pushed", `该任务已完成交付（提交 ${pushedRecord.commitSha?.slice(0, 12) ?? "unknown"} -> ${pushedRecord.targetBranch}）。`);
    } else if (activeRecord !== null) {
      if (activeRecord.status === "needs_inspection") {
        addBlocker("delivery_needs_inspection", activeRecord.failureMessage ?? "存在结果未知或待核查的交付记录，请先核查远端分支状态。");
      } else {
        addBlocker("delivery_in_progress", "存在正在执行中的交付记录，请稍后刷新状态。");
      }
    } else if (!authorizationPassed) {
      addBlocker(
        authorizationFailureCode ?? "candidate_not_authorized",
        `候选未通过程序授权校验：${authorizationReason}`,
      );
    }

    // Read verified workspace diff & materialize candidate tree read-only in temp clone.
    const pathPolicy = resolveTaskPathPolicy(task);
    let patchText: string | null = null;
    let candidateTreeSha: string | null = null;
    let candidateTreeVerified = false;
    let candidateTreeError: string | null = null;

    if (finalCandidate !== null && repo !== null && repo.baselineSha !== null) {
      const diffEv = this.stateStore
        .listEvidences(taskId)
        .filter((ev) => ev.evidenceType === "workspace_diff" && ev.candidateId === finalCandidate.candidateId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
      if (diffEv === undefined) {
        candidateTreeError = "找不到当前候选的 workspace_diff 证据记录。";
      } else {
        try {
          const diffAbsPath = resolveEvidencePath(task.evidenceDir, diffEv.filePath);
          const buf = await readFile(diffAbsPath);
          const actualHash = sha256Buffer(buf);
          if (actualHash !== diffEv.contentSha256 || actualHash !== finalCandidate.diffSha256) {
            candidateTreeError = "候选 diff 证据文件校验和与记录不一致，拒绝构造候选树。";
          } else {
            patchText = buf.toString("utf8");
            const materialized = await materializeCandidateTreeReadOnly({
              repoRealPath: repo.repoRealPath,
              baselineSha: repo.baselineSha,
              patchText,
              trustedAllowedPaths: pathPolicy.allowedPaths,
              forbiddenPaths: pathPolicy.forbiddenPaths,
              protectedPaths: pathPolicy.protectedPaths,
              timeoutMs: this.policy.readTimeoutMs ?? 15_000,
            });
            if (materialized.ok && materialized.treeSha !== null) {
              candidateTreeSha = materialized.treeSha;
              candidateTreeVerified = true;
            } else {
              candidateTreeError = materialized.error ?? "无法在隔离副本中构造候选树。";
            }
          }
        } catch (error: unknown) {
          candidateTreeError = `读取候选差异补丁失败：${error instanceof Error ? error.message : String(error)}`;
        }
      }
    } else if (finalCandidate === null) {
      candidateTreeError = "当前任务尚无候选快照。";
    }

    if (!candidateTreeVerified && pushedRecord === null) {
      addBlocker("delivery_candidate_tree_invalid", candidateTreeError ?? "候选树未通过只读重放校验。");
    }

    const realDeliveryAuthorized = bindingAllowsRealDelivery && (authorizationPassed || pushedRecord !== null);
    const snapshotDigest = computeSnapshotDigest({
      taskId: task.taskId,
      requirementVersion: task.currentRequirementVersion,
      requirementDigest: currentReq?.requirementDigest ?? null,
      candidateId: finalCandidate?.candidateId ?? null,
      candidateDigest: finalCandidate?.candidateDigest ?? null,
      candidateTreeSha,
      evidenceFingerprint,
      baselineSha: repo?.baselineSha ?? null,
      currentHeadSha: repo?.currentHeadSha ?? null,
      remoteName,
      remoteFingerprint: remote?.remoteFingerprint ?? null,
      targetBranch: branchValidation.normalizedBranch,
      commitMessageSha256: messageValidation.sha256,
    });

    const approvalKey =
      finalCandidate !== null &&
      candidateTreeSha !== null &&
      evidenceFingerprint !== null &&
      repo?.baselineSha !== null &&
      repo?.baselineSha !== undefined &&
      remote?.remoteFingerprint !== null &&
      remote?.remoteFingerprint !== undefined
        ? computeApprovalKey({
            taskId: task.taskId,
            requirementVersion: task.currentRequirementVersion,
            candidateId: finalCandidate.candidateId,
            candidateDigest: finalCandidate.candidateDigest,
            candidateTreeSha,
            evidenceFingerprint,
            baselineSha: repo.baselineSha,
            remoteFingerprint: remote.remoteFingerprint,
            targetRef: branchValidation.targetRef,
            commitMessageSha256: messageValidation.sha256,
          })
        : null;

    const canDeliver =
      realDeliveryAuthorized &&
      task.status === "ready_for_delivery" &&
      authorizationPassed &&
      candidateTreeVerified &&
      branchValidation.valid &&
      messageValidation.valid &&
      remote?.remoteAllowedByPolicy === true &&
      remoteBranchState === "absent" &&
      blockers.length === 0;

    const preview: DeliveryPreviewView = {
      schemaVersion: "v05a.delivery-preview.1",
      taskId: task.taskId,
      taskStatus: task.status,
      executionMode: review.task.executionMode,
      policyMode,
      realDeliveryAuthorized,
      canDeliver,
      sideEffectsPerformed: false,
      blockers,
      repository: {
        projectId,
        projectName,
        rootPath: repoRoot,
        remoteName,
        remoteUrlDisplay: remote?.remoteUrlDisplay ?? null,
        remoteFingerprint: remote?.remoteFingerprint ?? null,
        remoteKind: remote?.remoteKind ?? "none",
        remoteAllowedByPolicy: remote?.remoteAllowedByPolicy ?? false,
        remoteDiagnostic: remote?.diagnostic ?? null,
        currentBranch: repo?.currentBranch ?? null,
        currentHeadSha: repo?.currentHeadSha ?? null,
        baselineRef: task.baselineRef,
        baselineSha: repo?.baselineSha ?? null,
        baselineResolved: repo?.baselineResolved ?? false,
        workingTreeDirty: repo?.workingTreeDirty ?? null,
        userRepoUntouchedNote: "交付器仅在隔离临时副本中从已验证候选树生成提交并推送，绝不修改用户原工作区、暂存区或当前分支。",
      },
      candidate: {
        requirementVersion: task.currentRequirementVersion,
        requirementDigest: currentReq?.requirementDigest ?? null,
        candidateId: finalCandidate?.candidateId ?? null,
        candidateRound: finalCandidate?.round ?? null,
        candidateDigest: finalCandidate?.candidateDigest ?? null,
        candidateTreeSha,
        candidateTreeVerified,
        candidateTreeError,
        authorizationPassed,
        authorizationFailureCode,
        authorizationReason,
        evidenceFingerprint,
        matchedEvidenceIds,
        verificationPlanVersion,
      },
      diffSummary: {
        changedFiles: [...review.deliverySummary.changedFiles],
        additions: review.deliverySummary.additions,
        deletions: review.deliverySummary.deletions,
      },
      verificationSummary: {
        status: review.deliverySummary.verificationSummary.status,
        passed: review.deliverySummary.verificationSummary.passed,
        totalCases: review.deliverySummary.verificationSummary.totalCases,
        passedCases: review.deliverySummary.verificationSummary.passedCases,
        failedCases: review.deliverySummary.verificationSummary.failedCases,
        hardChecksStatus: review.deliverySummary.verificationSummary.hardChecksStatus,
        hardChecksPassed: review.deliverySummary.verificationSummary.hardChecksPassed,
        hardChecksTotal: review.deliverySummary.verificationSummary.hardChecksTotal,
      },
      reviewSummary: {
        status: review.deliverySummary.reviewSummary.status,
        verdict: review.deliverySummary.reviewSummary.verdict,
        independencePolicy: review.deliverySummary.reviewSummary.independencePolicy,
        independencePassed: review.deliverySummary.reviewSummary.independencePassed,
      },
      remainingRisks: [...review.deliverySummary.remainingRisks],
      unverifiedItems: [...review.deliverySummary.unverifiedItems],
      target: {
        defaultBranch,
        targetBranch: branchValidation.normalizedBranch,
        targetRef: branchValidation.targetRef,
        branchValid: branchValidation.valid,
        branchValidationError: branchValidation.error,
        remoteBranchState,
        remoteBranchSha,
        remoteBranchDiagnostic,
      },
      commit: {
        suggestedMessage,
        commitMessage: messageValidation.normalizedMessage,
        commitMessageSha256: messageValidation.sha256,
        messageValid: messageValidation.valid,
        messageValidationError: messageValidation.error,
      },
      snapshotDigest,
      activeDelivery: activeRecord !== null ? toDeliveryRecordView(activeRecord) : null,
      latestDelivery: latestRecord !== null ? toDeliveryRecordView(latestRecord) : null,
      history: historyRecords.map((item) => toDeliveryRecordView(item)),
    };

    return {
      preview,
      repo,
      remote,
      patchText,
      trustedAllowedPaths: pathPolicy.allowedPaths,
      forbiddenPaths: pathPolicy.forbiddenPaths,
      protectedPaths: pathPolicy.protectedPaths,
      isOfflineDrill,
      approvalKey,
    };
  }
}
