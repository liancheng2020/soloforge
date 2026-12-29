import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { lstat, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  DeliveryBlocker,
  DeliveryRecordView,
  DeliveryExecuteRequest,
  DeliveryExecuteResponse,
  DeliveryPolicyMode,
  DeliveryPreviewRequest,
  DeliveryPreviewView,
  DeliveryReconcileResponse,
  DeliveryRemoteBranchState,
  DeliveryRetryPushRequest,
} from "../../shared/contracts/delivery.js";
import type { TaskReviewBundle as WorkbenchTaskReviewBundle } from "../workbench/reviewService.js";
import { resolveTaskPathPolicy } from "../workspace/pathPolicy.js";
import {
  parseProjectProfileBinding,
  validateProfileVerificationEvidenceContent,
} from "../verification/projectProfileVerifier.js";
import { resolveEvidencePath } from "../security/redaction.js";
import type { SqliteStateStore } from "../storage/stateStore.js";
import type { CandidateRecord, TaskRecord } from "../storage/stateTypes.js";
import { V02COrchestrator } from "../orchestration/fourRole/orchestrator.js";
import {
  assertDeliveryLeaseHeld,
  computeApprovalKey,
  validatePersistedDeliveryRecord,
  claimDeliveryForRetryPushAtomically,
  createDeliveryIntentAtomically,
  fenceStaleDeliveryForReconcile,
  getActiveGitDelivery,
  getPushedGitDelivery,
  listGitDeliveries,
  markDeliveryFailed,
  markDeliveryNeedsInspection,
  markDeliveryPushed,
  markDeliveryPushing,
  recordDeliveryCommit,
  recoverInterruptedGitDeliveriesOnStartup,
  registerActiveLocalLease,
  renewDeliveryLease,
  unregisterActiveLocalLease,
  type DeliveryLeaseAcquisitionInput,
  type StartupDeliveryRecoverySummary,
} from "./deliveryStore.js";
import {
  buildDefaultDeliveryBranch,
  createCommitAndBundleFromCandidate,
  inspectGitRemote,
  inspectRepositoryBaseline,
  isFrozenBaselineSha,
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
  evaluateSupervisedHostAuthorization,
  hasMatchingFakeCliScope,
  supervisedGrantVersion,
  supervisedTaskPolicyError,
  requiresSupervisedGrant,
  validateDeliveryCredentialRef,
  type SupervisedHostAuthEvaluation,
} from "./deliveryAuth.js";
import {
  GitDeliveryError,
  toDeliveryRecordView,
  type DeliveryExecutionLease,
  type GitDelivererPolicyOptions,
  type GitDeliveryRecord,
} from "./types.js";

export interface ProjectLookupRecord {
  readonly id: string;
  readonly name: string;
  readonly rootPath: string;
  readonly configVersion?: number;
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
const DEFAULT_LEASE_TTL_MS = 30_000;

interface EvaluatedDeliveryContext {
  readonly preview: DeliveryPreviewView;
  readonly repo: InspectedRepository | null;
  readonly remote: InspectedRemote | null;
  readonly patchText: string | null;
  readonly expectedChangedFiles: readonly string[];
  readonly trustedAllowedPaths: readonly string[];
  readonly forbiddenPaths: readonly string[];
  readonly protectedPaths: readonly string[];
  readonly isOfflineDrill: boolean;
  readonly isFakeCliSupervised: boolean;
  readonly bindingAllowsRealDelivery: boolean;
  readonly hostAuth: SupervisedHostAuthEvaluation | null;
  readonly grant: string | null;
  readonly contentDigest: string;
  readonly localDrillAuthorized: boolean;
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

function computeRetryPushRequestDigest(request: DeliveryRetryPushRequest): string {
  return sha256Hex(
    JSON.stringify({
      humanConfirmed: request.humanConfirmed,
      deliveryId: request.deliveryId,
      expectedCommitSha: request.expectedCommitSha,
      expectedRemoteFingerprint: request.expectedRemoteFingerprint,
      expectedTargetBranch: request.expectedTargetBranch,
      expectedRetryToken: request.expectedRetryToken,
    }),
  );
}

function assertValidDeliveryRecord(store: SqliteStateStore, record: GitDeliveryRecord): void {
  const valid = validatePersistedDeliveryRecord(store, record);
  if (!valid.ok) {
    throw new GitDeliveryError(409, "delivery_record_corrupted", valid.reason, { deliveryId: record.deliveryId });
  }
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
  private readonly getReviewBundle: (taskId: string) => Promise<WorkbenchTaskReviewBundle> | WorkbenchTaskReviewBundle;
  private readonly policy: GitDelivererPolicyOptions;
  private readonly instanceId: string;
  private readonly leaseTtlMs: number;
  private readonly leaseHeartbeatIntervalMs: number;
  private readonly inFlightTasks = new Map<string, Promise<DeliveryExecuteResponse>>();
  private readonly inFlightKeyPromises = new Map<
    string,
    { readonly promise: Promise<DeliveryExecuteResponse>; readonly requestDigest: string }
  >();
  private readonly inFlightRetryKeyPromises = new Map<
    string,
    { readonly promise: Promise<DeliveryExecuteResponse>; readonly requestDigest: string }
  >();

  private readonly sessionId = randomUUID();

  // The durable content digest must survive restart for reconciliation. Only
  // the human approval and retry token are scoped to a live grant.
  private grantKey(task: TaskRecord, projectId: string | null): string | null {
    if (!requiresSupervisedGrant(task.configSnapshot)) return null;
    const host = this.policy.hostAuthorization;
    return sha256Hex(JSON.stringify([this.sessionId,
      host && projectId ? supervisedGrantVersion(host, projectId) : null,
      this.policy.mode, this.policy.allowedBareRemoteRoot, this.policy.allowedRemoteFingerprints,
      this.policy.credential]));
  }

  private assertGrant(record: GitDeliveryRecord, grant: string | null): void {
    const task = this.stateStore.getTask(record.taskId);
    if (!task) throw new GitDeliveryError(404, "task_not_found", "任务不存在。");
    if (grant === null && !requiresSupervisedGrant(task.configSnapshot)) return;
    const auth = this.evaluateHostAuthForTask(task, record.projectId);
    if (!auth?.authorized || grant !== this.grantKey(task, record.projectId) ||
        task.currentRequirementVersion !== record.requirementVersion || task.baselineRef !== record.baselineSha) {
      throw new GitDeliveryError(403, "supervised_delivery_authorization_revoked",
        auth?.reason ?? "项目或宿主授权已变化，请重新核对并确认交付。");
    }
  }

  constructor(deps: GitDelivererDeps) {
    this.stateStore = deps.stateStore;
    this.evidenceBaseDir = path.resolve(deps.evidenceBaseDir);
    this.getProject = deps.getProject;
    this.getReviewBundle = deps.getReviewBundle;
    this.policy = deps.policy ?? { mode: "disabled" };
    this.instanceId = this.policy.instanceId ?? `dlv-inst-${process.pid}-${randomUUID().slice(0, 8)}`;
    this.leaseTtlMs = Math.max(50, this.policy.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS);
    this.leaseHeartbeatIntervalMs =
      this.policy.leaseHeartbeatIntervalMs !== undefined
        ? Math.max(0, this.policy.leaseHeartbeatIntervalMs)
        : Math.max(100, Math.floor(this.leaseTtlMs / 3));
  }

  private createLeaseAcquisition(): DeliveryLeaseAcquisitionInput {
    return {
      ownerInstanceId: this.instanceId,
      ownerPid: process.pid,
      ownerHostname: os.hostname(),
      leaseToken: `dlease-${randomUUID()}`,
      leaseTtlMs: this.leaseTtlMs,
    };
  }

  private async withExecutionLease<T>(lease: DeliveryExecutionLease, fn: () => Promise<T>): Promise<T> {
    registerActiveLocalLease(lease.leaseToken);
    let timer: ReturnType<typeof setInterval> | null = null;
    if (this.leaseHeartbeatIntervalMs > 0) {
      timer = setInterval(() => {
        try {
          renewDeliveryLease(this.stateStore, lease, this.leaseTtlMs);
        } catch {
          // Heartbeat errors are non-fatal; explicit assertDeliveryLeaseHeld enforces fencing.
        }
      }, this.leaseHeartbeatIntervalMs);
      timer.unref();
    }
    try {
      return await fn();
    } finally {
      if (timer !== null) {
        clearInterval(timer);
      }
      unregisterActiveLocalLease(lease.leaseToken);
    }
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

  private async handleMatchedIdempotencyRecord(
    taskId: string,
    matched: GitDeliveryRecord,
    requestDigest: string,
  ): Promise<DeliveryExecuteResponse> {
    if (matched.requestDigest !== requestDigest) {
      throw new GitDeliveryError(
        409,
        "idempotency_key_conflict",
        "相同的 Idempotency-Key 已被用于不同参数的交付请求，拒绝重复使用。",
        { deliveryId: matched.deliveryId },
      );
    }
    if (matched.status === "pushed") {
      assertValidDeliveryRecord(this.stateStore, matched);
      const preview = await this.preview(taskId, {
        remoteName: matched.remoteName,
        targetBranch: matched.targetBranch,
        commitMessage: matched.commitMessage,
      });
      return {
        idempotentReplay: true,
        delivery: toDeliveryRecordView(matched),
        preview,
      };
    }
    if (matched.status === "intent" || matched.status === "committed" || matched.status === "pushing") {
      throw new GitDeliveryError(
        409,
        "delivery_in_progress",
        "该 Idempotency-Key 对应的交付仍在执行中，禁止重复发起提交或推送。",
        { deliveryId: matched.deliveryId, status: matched.status },
      );
    }
    if (matched.status === "needs_inspection") {
      throw new GitDeliveryError(
        409,
        "delivery_needs_inspection",
        "该 Idempotency-Key 对应的交付结果未知或待核查，请先核查远端分支 SHA，禁止盲目重试。",
        { deliveryId: matched.deliveryId, status: matched.status, failureCode: matched.failureCode },
      );
    }
    throw new GitDeliveryError(
      409,
      "delivery_already_failed",
      `该 Idempotency-Key 对应的交付此前已终止（${matched.failureCode ?? "failed"}），请使用新的 Idempotency-Key 重新核对快照后再发起交付。`,
      { deliveryId: matched.deliveryId, status: matched.status, failureCode: matched.failureCode },
    );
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

    const existingKeyEntry = this.inFlightKeyPromises.get(inFlightKey);
    if (existingKeyEntry !== undefined) {
      if (existingKeyEntry.requestDigest !== requestDigest) {
        throw new GitDeliveryError(
          409,
          "idempotency_key_conflict",
          "相同的 Idempotency-Key 不允许用于不同参数的交付请求。",
        );
      }
      const result = await existingKeyEntry.promise;
      return { ...result, idempotentReplay: true };
    }

    // Check already persisted idempotency record before checking task status,
    // so double-clicks/retries after completion replay cleanly while failed/in-progress keys fail explicitly.
    const persistedForTask = listGitDeliveries(this.stateStore, taskId);
    const matchedIdem = persistedForTask.find((item) => item.idempotencyKeyHash === idempotencyKeyHash);
    if (matchedIdem !== undefined) {
      return await this.handleMatchedIdempotencyRecord(taskId, matchedIdem, requestDigest);
    }

    if (this.inFlightTasks.has(taskId)) {
      throw new GitDeliveryError(
        409,
        "delivery_in_progress",
        "该任务已有正在执行的 Git 交付请求，请等待完成或刷新状态后重试。",
      );
    }

    const runPromise = this.runExecute(taskId, idempotencyKeyHash, requestDigest, request);
    const keyEntry = { promise: runPromise, requestDigest };
    this.inFlightTasks.set(taskId, runPromise);
    this.inFlightKeyPromises.set(inFlightKey, keyEntry);
    try {
      return await runPromise;
    } finally {
      if (this.inFlightTasks.get(taskId) === runPromise) {
        this.inFlightTasks.delete(taskId);
      }
      if (this.inFlightKeyPromises.get(inFlightKey) === keyEntry) {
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

    if (evaluated.isOfflineDrill && !evaluated.localDrillAuthorized) {
      throw new GitDeliveryError(
        403,
        "offline_drill_delivery_forbidden",
        "离线演练模式（offline_mock_fixture / isolated_project_practice）严禁获得真实 Git 交付权限。",
      );
    }
    if (evaluated.hostAuth !== null && !evaluated.hostAuth.authorized && !evaluated.localDrillAuthorized) {
      throw new GitDeliveryError(
        403,
        evaluated.hostAuth.code ?? "supervised_delivery_authorization_revoked",
        evaluated.hostAuth.reason ?? "可信宿主未授权或已撤销受控真实交付权限，禁止提交或推送。",
      );
    }
    if (!evaluated.bindingAllowsRealDelivery && !evaluated.localDrillAuthorized) {
      throw new GitDeliveryError(
        403,
        "delivery_not_authorized",
        "当前任务未获得真实交付授权，禁止提交或推送。",
      );
    }
    const fakeCliPolicy = this.evaluateFakeCliRemotePolicy(evaluated.isFakeCliSupervised, evaluated.remote);
    if (!fakeCliPolicy.allowed) {
      throw new GitDeliveryError(403, fakeCliPolicy.code, fakeCliPolicy.reason);
    }
    if (evaluated.remote?.plaintextCredentialDetected) {
      throw new GitDeliveryError(
        403,
        "delivery_plaintext_credential_forbidden",
        evaluated.remote.diagnostic ?? "远端 URL 包含明文凭据，严禁执行提交或推送。",
      );
    }
    if (evaluated.remote?.credentialProtocolMismatch) {
      throw new GitDeliveryError(
        403,
        "delivery_credential_protocol_mismatch",
        evaluated.remote.diagnostic ?? "交付凭据模式与远端协议不匹配，严禁执行提交或推送。",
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
    if (preview.blockers.some((blocker) => blocker.code === "delivery_record_corrupted")) {
      throw new GitDeliveryError(409, "delivery_record_corrupted", "交付记录完整性异常，请人工核查。");
    }
    if (!preview.realDeliveryAuthorized && !evaluated.localDrillAuthorized) {
      const failCode = preview.candidate.authorizationFailureCode;
      if (failCode === "candidate_digest_mismatch" || failCode === "evidence_digest_mismatch") {
        throw new GitDeliveryError(
          409,
          "delivery_snapshot_changed",
          `候选差异或验收证据在预览后发生变更（${failCode}），已阻止交付：${preview.candidate.authorizationReason}`,
          { failureCode: failCode },
        );
      }
      throw new GitDeliveryError(
        403,
        "candidate_not_authorized",
        `候选未通过程序授权门禁，禁止交付：${preview.candidate.authorizationReason}`,
        failCode !== null ? { failureCode: failCode } : undefined,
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
        assertValidDeliveryRecord(this.stateStore, existingPushed);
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

    // Phase 1: Persist delivery intent atomically with cross-instance execution lease before any commit/push side effect.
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
      snapshotDigest: evaluated.contentDigest,
      idempotencyKeyHash,
      requestDigest,
      approvalKey: evaluated.approvalKey,
      lease: this.createLeaseAcquisition(),
    });

    if (intentResult.outcome === "idempotent_replay") {
      return await this.handleMatchedIdempotencyRecord(taskId, intentResult.record, requestDigest);
    }
    if (intentResult.outcome === "already_pushed_same_approval") {
      assertValidDeliveryRecord(this.stateStore, intentResult.record);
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
    const lease = intentResult.lease;

    return await this.withExecutionLease(lease, async () => {
      await this.policy.testHooks?.afterIntentPersisted?.(intentRecord);
      // Fencing checkpoint 1: deposed executor must stop before commit or DB writes.
      assertDeliveryLeaseHeld(this.stateStore, lease);

      // Mid-delivery checkpoint 1: re-verify frozen baseline, HEAD, remote, authorization, evidence & approval snapshot.
      let verifiedRepoRealPath = evaluated.repo!.repoRealPath;
      try {
        const verified = await this.verifyMidDeliveryInvariants(intentRecord);
        this.assertGrant(intentRecord, evaluated.grant);
        verifiedRepoRealPath = verified.repoRealPath;
      } catch (error: unknown) {
        const err =
          error instanceof GitDeliveryError
            ? error
            : new GitDeliveryError(
                409,
                "delivery_snapshot_changed",
                error instanceof Error ? error.message : String(error),
                { deliveryId: intentRecord.deliveryId },
              );
        if (err.code !== "delivery_lease_lost") {
          try {
            markDeliveryFailed(this.stateStore, intentRecord.deliveryId, err.code, err.message, {
              restoreTaskToReady: true,
              expectedLease: lease,
            });
          } catch (markErr: unknown) {
            if (!(markErr instanceof GitDeliveryError && markErr.code === "delivery_lease_lost")) {
              throw markErr;
            }
          }
        }
        throw err;
      }

      // Phase 2: Create commit strictly from the verified candidate tree in an isolated temp repo and persist commit.bundle.
      let tempDir: string | null = null;
      let committedRecord: GitDeliveryRecord;
      try {
        assertDeliveryLeaseHeld(this.stateStore, lease);
        const created = await createCommitAndBundleFromCandidate({
          repoRealPath: verifiedRepoRealPath,
          baselineSha: intentRecord.baselineSha,
          patchText: evaluated.patchText!,
          trustedAllowedPaths: evaluated.trustedAllowedPaths,
          forbiddenPaths: evaluated.forbiddenPaths,
          protectedPaths: evaluated.protectedPaths,
          expectedChangedFiles: evaluated.expectedChangedFiles,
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
          { expectedLease: lease, expectedIntent: intentRecord },
        );
      } catch (error: unknown) {
        if (tempDir !== null) {
          await rm(tempDir, { recursive: true, force: true });
        }
        if (error instanceof GitDeliveryError && error.code === "delivery_lease_lost") {
          throw error;
        }
        const message = error instanceof Error ? error.message : String(error);
        try {
          markDeliveryFailed(this.stateStore, intentRecord.deliveryId, "delivery_commit_failed", message, {
            restoreTaskToReady: true,
            expectedLease: lease,
          });
        } catch (markErr: unknown) {
          if (!(markErr instanceof GitDeliveryError && markErr.code === "delivery_lease_lost")) {
            throw markErr;
          }
        }
        throw new GitDeliveryError(409, "delivery_commit_failed", message, { deliveryId: intentRecord.deliveryId });
      }

      try {
        await this.policy.testHooks?.afterCommitPersisted?.(committedRecord);
        return await this.executePushPhase(committedRecord, tempDir, {
          grant: evaluated.grant,
          lease,
        });
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });
  }

  private evaluateHostAuthForTask(
    task: TaskRecord,
    projectId: string | null,
  ): SupervisedHostAuthEvaluation | null {
    const requiresHostAuth = requiresSupervisedGrant(task.configSnapshot);
    if (!requiresHostAuth && this.policy.hostAuthorization === undefined) {
      return null;
    }
    const scopeMatches = hasMatchingFakeCliScope(task.configSnapshot, this.policy);
    const policyError = supervisedTaskPolicyError(this.policy.hostAuthorization, projectId, task.configSnapshot,
      projectId ? this.getProject(projectId)?.configVersion : undefined);
    if (requiresHostAuth && (policyError || this.policy.hostAuthorization === undefined || !scopeMatches)) {
      const reason = policyError ?? (scopeMatches ? "服务重启后可信宿主未授予受控真实交付授权，原授权已失效，禁止继续交付。"
        : "受限临时裸库范围未配置或发生变化，禁止继续交付。");
      return {
        authorized: false,
        enabled: false,
        revoked: true,
        code: "supervised_delivery_authorization_revoked",
        reason,
        authorizedBy: null,
        authorizedAt: null,
        allowedProjectIds: [],
        view: { authorized: false, revoked: true, authorizedBy: null, reason },
      };
    }
    return evaluateSupervisedHostAuthorization(this.policy.hostAuthorization, projectId);
  }

  private permitsLocalDrill(task: TaskRecord, projectId: string, remote: InspectedRemote): boolean {
    if (this.policy.mode !== "local_bare_test_remote" || remote.remoteKind !== "local_bare" ||
        !remote.remoteAllowedByPolicy || !remote.remoteFingerprint ||
        this.policy.localProfileDrills?.get(task.taskId) !== remote.remoteFingerprint) return false;
    const profile = parseProjectProfileBinding(task.configSnapshot);
    return profile !== null && profile.projectId === projectId && profile.baselineSha === task.baselineRef &&
      task.configSnapshot["fixtureKind"] === "project_profile_offline_drill" &&
      task.configSnapshot["sourceMode"] === "mock" && task.configSnapshot["simulated"] === true;
  }

  private isFakeCliTask(task: TaskRecord): boolean {
    return task.configSnapshot["sourceMode"] === "fake_cli";
  }

  private evaluateFakeCliRemotePolicy(
    isFakeCli: boolean,
    remote: InspectedRemote | null,
  ): { readonly allowed: true } | { readonly allowed: false; readonly code: string; readonly reason: string } {
    if (!isFakeCli) return { allowed: true };
    if (remote?.remoteKind === "network") {
      return {
        allowed: false,
        code: "fake_cli_network_delivery_forbidden",
        reason: "使用离线替身/fake_cli 执行的受控任务严禁推送到网络远端，仅允许推送到 local_bare_test_remote 受限临时裸仓库。",
      };
    }
    const mode = this.getPolicyMode();
    const rawRoot =
      typeof this.policy.allowedBareRemoteRoot === "string" ? this.policy.allowedBareRemoteRoot.trim() : "";
    if (mode !== "local_bare_test_remote" || rawRoot.length === 0) {
      return {
        allowed: false,
        code: "fake_cli_local_bare_policy_required",
        reason: "使用离线替身/fake_cli 执行的受控任务仅允许在 local_bare_test_remote 策略且明确配置受限临时裸库根目录（allowedBareRemoteRoot）下交付。",
      };
    }
    if (remote !== null && (remote.remoteKind !== "local_bare" || !remote.remoteAllowedByPolicy)) {
      return {
        allowed: false,
        code: "fake_cli_local_bare_policy_required",
        reason:
          remote.diagnostic ??
          "使用离线替身/fake_cli 执行的受控任务仅允许推送到受限临时根目录内的本地裸仓库。",
      };
    }
    return { allowed: true };
  }

  private async verifyMidDeliveryInvariants(
    record: GitDeliveryRecord,
  ): Promise<{
    readonly remoteTarget: string;
    readonly repoRealPath: string;
    readonly expectedChangedFiles: readonly string[];
    readonly trustedAllowedPaths: readonly string[];
    readonly forbiddenPaths: readonly string[];
    readonly protectedPaths: readonly string[];
  }> {
    assertValidDeliveryRecord(this.stateStore, record);
    const changedFields: string[] = [];
    const task = this.stateStore.getTask(record.taskId);
    if (task === null) {
      throw new GitDeliveryError(404, "task_not_found", `未找到任务：${record.taskId}`);
    }
    if (task.configSnapshot["fixtureKind"] !== "project_profile_offline_drill") {
      const hostAuth = this.evaluateHostAuthForTask(task, record.projectId);
      if (hostAuth !== null && !hostAuth.authorized) {
        throw new GitDeliveryError(
          403,
          hostAuth.code ?? "supervised_delivery_authorization_revoked",
          hostAuth.reason ?? "交付过程中可信宿主已撤销受控交付授权，已立即中止推送。",
          { deliveryId: record.deliveryId },
        );
      }
    }
    if (task.currentRequirementVersion !== record.requirementVersion) {
      changedFields.push("requirement_version");
    }
    if (!isFrozenBaselineSha(task.baselineRef) || task.baselineRef.trim() !== record.baselineSha) {
      changedFields.push("baseline");
    }
    const currentReq = this.stateStore.getRequirementVersion(record.taskId, record.requirementVersion);
    const project = this.getProject(record.projectId);
    let repoRealPath: string | null = null;
    let remoteTarget: string | null = null;
    let liveBaselineSha: string | null = null;
    let liveCurrentHeadSha: string | null = null;
    let liveRemoteFingerprint: string | null = null;
    if (project === null || !existsSync(project.rootPath)) {
      changedFields.push("project");
    } else {
      const repo = await inspectRepositoryBaseline(project.rootPath, task.baselineRef, this.policy.readTimeoutMs ?? 15_000);
      repoRealPath = repo.repoRealPath;
      liveBaselineSha = repo.baselineSha;
      liveCurrentHeadSha = repo.currentHeadSha;
      if (!repo.baselineFrozen || !repo.baselineResolved || repo.baselineSha !== record.baselineSha) {
        changedFields.push("baseline");
      }
      if (repo.currentHeadSha === null || repo.currentHeadSha !== record.baselineSha) {
        changedFields.push("current_head");
      }
      const remote = await inspectGitRemote(repo.repoRealPath, record.remoteName, this.policy);
      liveRemoteFingerprint = remote.remoteFingerprint;
      if (task.configSnapshot["fixtureKind"] === "project_profile_offline_drill" &&
          !this.permitsLocalDrill(task, record.projectId, remote)) {
        changedFields.push("local_drill_policy");
      }
      const fakeCliPolicy = this.evaluateFakeCliRemotePolicy(this.isFakeCliTask(task), remote);
      if (!fakeCliPolicy.allowed) {
        throw new GitDeliveryError(403, fakeCliPolicy.code, fakeCliPolicy.reason, { deliveryId: record.deliveryId });
      }
      if (remote.plaintextCredentialDetected) {
        throw new GitDeliveryError(
          403,
          "delivery_plaintext_credential_forbidden",
          remote.diagnostic ?? "远端 URL 包含明文凭据，已立即中止推送。",
          { deliveryId: record.deliveryId },
        );
      }
      if (remote.credentialProtocolMismatch) {
        throw new GitDeliveryError(
          403,
          "delivery_credential_protocol_mismatch",
          remote.diagnostic ?? "交付凭据模式与远端协议不匹配，已立即中止推送。",
          { deliveryId: record.deliveryId },
        );
      }
      if (
        remote.rawTarget === null ||
        !remote.remoteAllowedByPolicy ||
        remote.remoteFingerprint !== record.remoteFingerprint
      ) {
        changedFields.push("remote");
      } else {
        remoteTarget = remote.rawTarget;
      }
    }

    const candidate = this.stateStore.getCandidate(record.candidateId);
    let liveEvidenceFingerprint: string | null = null;
    if (candidate === null || candidate.candidateDigest !== record.candidateDigest) {
      changedFields.push("candidate_digest");
    } else {
      const orchestrator = new V02COrchestrator(this.stateStore, task.evidenceDir);
      const auth = orchestrator.verifyCandidateAuthorization(record.taskId, record.candidateId, {
        allowDeliveringStatus: true,
      });
      if (!auth.authorized) {
        changedFields.push("acceptance_evidence");
      } else {
        const allEvidences = this.stateStore.listEvidences(record.taskId);
        const byId = new Map(allEvidences.map((ev) => [ev.evidenceId, ev]));
        const fingerprintEntries: Record<string, unknown>[] = [];
        let evidenceValid = true;
        for (const evId of [...auth.matchedEvidenceIds].sort()) {
          const ev = byId.get(evId);
          if (ev === undefined) {
            evidenceValid = false;
            break;
          }
          try {
            const absPath = resolveEvidencePath(task.evidenceDir, ev.filePath);
            const actualByteHash = sha256Buffer(await readFile(absPath));
            if (actualByteHash !== ev.contentSha256) {
              evidenceValid = false;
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
          } catch {
            evidenceValid = false;
            break;
          }
        }
        if (evidenceValid) {
          liveEvidenceFingerprint = sha256Hex(JSON.stringify(fingerprintEntries));
        }
        if (liveEvidenceFingerprint !== record.evidenceFingerprint) {
          changedFields.push("acceptance_evidence");
        }
      }

      const diffEv = this.stateStore
        .listEvidences(record.taskId)
        .filter((ev) => ev.evidenceType === "candidate_diff" && ev.candidateId === candidate.candidateId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
      if (diffEv === undefined) {
        changedFields.push("candidate_diff");
      } else {
        try {
          const diffAbsPath = resolveEvidencePath(task.evidenceDir, diffEv.filePath);
          const actualHash = sha256Buffer(await readFile(diffAbsPath));
          if (actualHash !== diffEv.contentSha256 || actualHash !== candidate.diffSha256) {
            changedFields.push("candidate_diff");
          }
        } catch {
          changedFields.push("candidate_diff");
        }
      }

      const profileTreeCheck = await this.verifyProjectProfileEvidenceForCandidate({
        task,
        candidate,
        expectedBaselineSha: record.baselineSha,
        expectedCandidateTreeSha: record.candidateTreeSha,
      });
      if (!profileTreeCheck.ok) {
        changedFields.push("profile_verification_evidence");
      }
    }

    if (
      changedFields.length === 0 &&
      candidate !== null &&
      liveBaselineSha !== null &&
      liveRemoteFingerprint !== null &&
      liveEvidenceFingerprint !== null
    ) {
      const liveApprovalKey = computeApprovalKey({
        taskId: record.taskId,
        requirementVersion: task.currentRequirementVersion,
        candidateId: candidate.candidateId,
        candidateDigest: candidate.candidateDigest,
        candidateTreeSha: record.candidateTreeSha,
        evidenceFingerprint: liveEvidenceFingerprint,
        baselineSha: liveBaselineSha,
        remoteFingerprint: liveRemoteFingerprint,
        targetRef: record.targetRef,
        commitMessageSha256: record.commitMessageSha256,
      });
      if (liveApprovalKey !== record.approvalKey) {
        changedFields.push("approval_key");
      }
      const liveSnapshotDigest = computeSnapshotDigest({
        taskId: record.taskId,
        requirementVersion: task.currentRequirementVersion,
        requirementDigest: currentReq?.requirementDigest ?? null,
        candidateId: candidate.candidateId,
        candidateDigest: candidate.candidateDigest,
        candidateTreeSha: record.candidateTreeSha,
        evidenceFingerprint: liveEvidenceFingerprint,
        baselineSha: liveBaselineSha,
        currentHeadSha: liveCurrentHeadSha,
        remoteName: record.remoteName,
        remoteFingerprint: liveRemoteFingerprint,
        targetBranch: record.targetBranch,
        commitMessageSha256: record.commitMessageSha256,
      });
      if (liveSnapshotDigest !== record.snapshotDigest) {
        changedFields.push("snapshot_digest");
      }
    }

    if (changedFields.length > 0 || repoRealPath === null || remoteTarget === null || candidate === null) {
      throw new GitDeliveryError(
        409,
        "delivery_snapshot_changed",
        `交付过程中复核发现关键对象已变化（${changedFields.join(", ") || "snapshot"}），已立即中止推送，请重新核对或重新验收后再交付。`,
        { deliveryId: record.deliveryId, changedFields },
      );
    }
    const pathPolicy = resolveTaskPathPolicy(task);
    return {
      remoteTarget,
      repoRealPath,
      expectedChangedFiles: candidate.changedFiles,
      trustedAllowedPaths: pathPolicy.allowedPaths,
      forbiddenPaths: pathPolicy.forbiddenPaths,
      protectedPaths: pathPolicy.protectedPaths,
    };
  }

  private async executePushPhase(
    record: GitDeliveryRecord,
    tempRepoDir: string,
    options: {
      readonly retryToken?: string;
      readonly grant: string | null;
      readonly lease: DeliveryExecutionLease;
    },
  ): Promise<DeliveryExecuteResponse> {
    if (record.commitSha === null) {
      throw new GitDeliveryError(500, "delivery_commit_missing", "交付记录缺少已持久化的提交 SHA。");
    }
    const lease = options.lease;
    const isRetryPush = options.retryToken !== undefined;
    const pushingRecord =
      isRetryPush
        ? record
        : markDeliveryPushing(this.stateStore, record.deliveryId, {
            expectedStatuses: ["committed"],
            expectedLease: lease,
          });
    await this.policy.testHooks?.beforePush?.(pushingRecord, tempRepoDir);

    // ls-remote and its hooks may outlive the lease or the approved snapshot.
    // Revalidate after the remote read, then fence synchronously at process launch.
    const assertCanPush = () => {
      this.assertGrant(pushingRecord, options.grant);
      assertDeliveryLeaseHeld(this.stateStore, lease, pushingRecord);
    };
    let dispatchStarted = false;
    let pushResult: Awaited<ReturnType<typeof pushCommitConditionalCreate>>;
    try {
      assertCanPush();
      const verified = await this.verifyMidDeliveryInvariants(pushingRecord);
      pushResult = await pushCommitConditionalCreate({
        tempRepoDir,
        remoteTarget: verified.remoteTarget,
        expectedFingerprint: record.remoteFingerprint,
        commitSha: record.commitSha,
        targetRef: record.targetRef,
        beforeDispatch: async () => {
          assertCanPush();
          if (options.retryToken !== undefined) await this.checkRetryBundle(pushingRecord, options.retryToken);
          await this.verifyMidDeliveryInvariants(pushingRecord);
        },
        assertCanPush: () => {
          assertCanPush();
          dispatchStarted = true;
        },
        ...(this.policy.credential !== undefined ? { credential: this.policy.credential } : {}),
        ...(this.policy.env !== undefined ? { credentialEnv: this.policy.env } : {}),
        ...(this.policy.readTimeoutMs !== undefined ? { readTimeoutMs: this.policy.readTimeoutMs } : {}),
        ...(this.policy.pushTimeoutMs !== undefined ? { pushTimeoutMs: this.policy.pushTimeoutMs } : {}),
        ...(this.policy.testHooks !== undefined ? { testHooks: this.policy.testHooks } : {}),
      });
    } catch (error: unknown) {
      const err =
        error instanceof GitDeliveryError
          ? error
          : new GitDeliveryError(
              409,
              "delivery_snapshot_changed",
              error instanceof Error ? error.message : String(error),
              { deliveryId: record.deliveryId },
            );
      if (err.code !== "delivery_lease_lost") {
        try {
          if (isRetryPush || dispatchStarted || err.code === "delivery_record_corrupted") {
            markDeliveryNeedsInspection(this.stateStore, record.deliveryId, err.code, err.message, {
              remoteHeadSha: null,
              remoteCheckAt: null,
              retryToken: null,
              expectedLease: lease,
            });
          } else {
            markDeliveryFailed(this.stateStore, record.deliveryId, err.code, err.message, {
              restoreTaskToReady: true,
              expectedLease: lease,
            });
          }
        } catch (markErr: unknown) {
          if (!(markErr instanceof GitDeliveryError && markErr.code === "delivery_lease_lost")) {
            throw markErr;
          }
        }
      }
      throw err;
    }

    const now = new Date().toISOString();

    if (pushResult.outcome === "pushed") {
      await this.policy.testHooks?.afterPushSucceededBeforePersist?.(pushingRecord);
      const pushedRecord = markDeliveryPushed(
        this.stateStore,
        record.deliveryId,
        pushResult.remoteHeadSha,
        "delivery_pushed",
        { expectedLease: lease, expectedRecord: pushingRecord },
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

    if (pushResult.outcome === "post_push_remote_changed") {
      markDeliveryNeedsInspection(
        this.stateStore,
        record.deliveryId,
        "delivery_remote_changed_after_push",
        pushResult.reason,
        {
          remoteHeadSha: pushResult.remoteHeadSha,
          remoteCheckAt: pushResult.remoteReachable ? now : null,
          retryToken: null,
          expectedLease: lease,
        },
      );
      throw new GitDeliveryError(409, "delivery_remote_changed_after_push", pushResult.reason, {
        deliveryId: record.deliveryId,
        commitSha: record.commitSha,
        remoteHeadSha: pushResult.remoteHeadSha,
      });
    }

    if (pushResult.outcome === "branch_conflict") {
      if (isRetryPush) {
        markDeliveryNeedsInspection(this.stateStore, record.deliveryId, "delivery_remote_conflict", pushResult.reason, {
          remoteHeadSha: pushResult.remoteHeadSha,
          remoteCheckAt: now,
          retryToken: null,
          expectedLease: lease,
        });
      } else {
        markDeliveryFailed(this.stateStore, record.deliveryId, "delivery_branch_conflict", pushResult.reason, {
          restoreTaskToReady: true,
          remoteHeadSha: pushResult.remoteHeadSha,
          remoteCheckAt: now,
          expectedLease: lease,
        });
      }
      throw new GitDeliveryError(
        409,
        isRetryPush ? "delivery_remote_conflict" : "delivery_branch_conflict",
        pushResult.reason,
        {
          deliveryId: record.deliveryId,
          remoteHeadSha: pushResult.remoteHeadSha,
        },
      );
    }

    // Unknown push outcome MUST require explicit reconcile() before retryPush is ever allowed.
    markDeliveryNeedsInspection(this.stateStore, record.deliveryId, "delivery_push_unknown", pushResult.reason, {
      remoteHeadSha: null,
      remoteCheckAt: null,
      retryToken: null,
      expectedLease: lease,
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
    if (this.inFlightTasks.has(taskId)) {
      throw new GitDeliveryError(
        409,
        "delivery_in_progress",
        "该任务当前有正在执行的交付流程，请等待其结束后再核查远端分支状态。",
      );
    }
    const pushed = getPushedGitDelivery(this.stateStore, taskId);
    if (pushed !== null) {
      assertValidDeliveryRecord(this.stateStore, pushed);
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
    let active = getActiveGitDelivery(this.stateStore, taskId);
    if (active === null) {
      const preview = await this.preview(taskId);
      return {
        outcome: "no_delivery",
        reason: "当前任务没有需要核查远端状态的未决交付记录。",
        delivery: null,
        preview,
      };
    }
    // Re-validate persisted approval digest, targetBranch, and targetRef consistency BEFORE any DB fencing or remote query.
    assertValidDeliveryRecord(this.stateStore, active);
    // Cross-instance execution ownership protection: never hijack an actively leased delivery!
    if (active.status === "intent" || active.status === "committed" || active.status === "pushing") {
      const fenced = fenceStaleDeliveryForReconcile(this.stateStore, active.deliveryId);
      if (fenced.outcome === "active_lease") {
        throw new GitDeliveryError(
          409,
          "delivery_in_progress",
          "该任务存在由活跃实例持有的进行中交付租约，禁止核查接管或中断活跃交付。",
          { deliveryId: fenced.record.deliveryId, status: fenced.record.status },
        );
      }
      if (fenced.outcome === "not_found") {
        const preview = await this.preview(taskId);
        return {
          outcome: "no_delivery",
          reason: "当前任务没有需要核查远端状态的未决交付记录。",
          delivery: null,
          preview,
        };
      }
      active = fenced.record;
      assertValidDeliveryRecord(this.stateStore, active);
    }

    const reconcileEpoch = active.leaseEpoch;

    if (active.commitSha === null) {
      const failed = markDeliveryFailed(
        this.stateStore,
        active.deliveryId,
        "delivery_interrupted_before_commit",
        "交付意图在生成提交前已中断，未发生远端写入，任务已恢复为可重新核对交付。",
        { restoreTaskToReady: true, expectedStatuses: ["intent"], expectedLeaseEpoch: reconcileEpoch },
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

    const grant = this.grantKey(task, active.projectId);
    this.assertGrant(active, grant);
    const project = this.getProject(active.projectId);
    if (project === null || !existsSync(project.rootPath)) {
      const updated = markDeliveryNeedsInspection(
        this.stateStore,
        active.deliveryId,
        "delivery_remote_unreachable",
        "找不到登记项目路径，无法查询远端分支 SHA。",
        { remoteHeadSha: null, remoteCheckAt: null, retryToken: null, eventType: "delivery_reconciled", expectedLeaseEpoch: reconcileEpoch },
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
    const fakeCliPolicy = this.evaluateFakeCliRemotePolicy(this.isFakeCliTask(task), remote);
    if (!fakeCliPolicy.allowed) {
      markDeliveryNeedsInspection(
        this.stateStore,
        active.deliveryId,
        fakeCliPolicy.code,
        fakeCliPolicy.reason,
        { remoteHeadSha: null, remoteCheckAt: null, retryToken: null, eventType: "delivery_reconciled", expectedLeaseEpoch: reconcileEpoch },
      );
      throw new GitDeliveryError(403, fakeCliPolicy.code, fakeCliPolicy.reason, { deliveryId: active.deliveryId });
    }
    if (remote.plaintextCredentialDetected) {
      const reason = remote.diagnostic ?? "远端 URL 包含明文凭据，禁止核查或访问该远端。";
      markDeliveryNeedsInspection(
        this.stateStore,
        active.deliveryId,
        "delivery_plaintext_credential_forbidden",
        reason,
        { remoteHeadSha: null, remoteCheckAt: null, retryToken: null, eventType: "delivery_reconciled", expectedLeaseEpoch: reconcileEpoch },
      );
      throw new GitDeliveryError(403, "delivery_plaintext_credential_forbidden", reason, { deliveryId: active.deliveryId });
    }
    if (remote.credentialProtocolMismatch) {
      const reason = remote.diagnostic ?? "交付凭据模式与远端协议不匹配，禁止核查或访问该远端。";
      markDeliveryNeedsInspection(
        this.stateStore,
        active.deliveryId,
        "delivery_credential_protocol_mismatch",
        reason,
        { remoteHeadSha: null, remoteCheckAt: null, retryToken: null, eventType: "delivery_reconciled", expectedLeaseEpoch: reconcileEpoch },
      );
      throw new GitDeliveryError(403, "delivery_credential_protocol_mismatch", reason, { deliveryId: active.deliveryId });
    }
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
        { remoteHeadSha: null, remoteCheckAt: null, retryToken: null, eventType: "delivery_reconciled", expectedLeaseEpoch: reconcileEpoch },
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
      expectedFingerprint: active.remoteFingerprint,
      timeoutMs: this.policy.readTimeoutMs ?? 15_000,
      allowFileProtocol: remote.remoteKind === "local_bare",
      ...(this.policy.credential !== undefined ? { credential: this.policy.credential } : {}),
      ...(this.policy.env !== undefined ? { credentialEnv: this.policy.env } : {}),
    });
    const now = new Date().toISOString();
    if (!ls.reachable) {
      const reason = `查询远端分支 SHA 失败：${ls.error ?? "remote unreachable"}`;
      const updated = markDeliveryNeedsInspection(
        this.stateStore,
        active.deliveryId,
        "delivery_remote_unreachable",
        reason,
        { remoteHeadSha: null, remoteCheckAt: null, retryToken: null, eventType: "delivery_reconciled", expectedLeaseEpoch: reconcileEpoch },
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
        { expectedLeaseEpoch: reconcileEpoch, expectedRecord: active },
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
        { remoteHeadSha: ls.headSha, remoteCheckAt: now, retryToken: null, eventType: "delivery_reconciled", expectedLeaseEpoch: reconcileEpoch },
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

    // Issue a single-use token only after a real restore, not a file-existence check.
    let bundleError: GitDeliveryError | null = null;
    let retryToken: string | null = null;
    try {
      const fingerprint = await this.bundleFingerprint(active);
      const tempDir = await this.restoreApprovedCommit(active, project.rootPath);
      await rm(tempDir, { recursive: true, force: true });
      this.assertGrant(active, grant);
      retryToken = "rtok-" + randomUUID() + "." + (grant ? grant + "." : "") + fingerprint;
      await this.checkRetryBundle(active, retryToken);
    } catch (error: unknown) {
      if (!(error instanceof GitDeliveryError)) throw error;
      retryToken = null;
      bundleError = error;
    }
    const reason = bundleError?.message ?? `已核查远端分支 ${active.targetBranch} 不存在，提交 ${active.commitSha.slice(0, 12)} 尚未推送。可人工确认重推同一提交（不生成第二个提交）。`;
    const updated = markDeliveryNeedsInspection(
      this.stateStore,
      active.deliveryId,
      bundleError?.code ?? "delivery_remote_absent_verified",
      reason,
      {
        remoteHeadSha: null,
        remoteCheckAt: now,
        retryToken,
        expectedRecord: active,
        eventType: "delivery_reconciled",
        expectedLeaseEpoch: reconcileEpoch,
      },
    );
    const preview = await this.preview(taskId, {
      remoteName: active.remoteName,
      targetBranch: active.targetBranch,
      commitMessage: active.commitMessage,
    });
    const current = preview.activeDelivery;
    if (!bundleError && (!current?.canRetrySameCommit || current.deliveryId !== updated.deliveryId ||
        current.retryToken !== updated.retryToken)) {
      if (current?.failureCode === "delivery_bundle_missing" || current?.failureCode === "delivery_bundle_invalid") {
        return { outcome: "bundle_invalid", reason: current.failureMessage ?? "请重新核查提交包。", delivery: current, preview };
      }
      return {
        outcome: current?.failureCode === "delivery_remote_conflict" ? "remote_conflict" : "remote_unreachable",
        reason: "核查期间目标状态已变化，请重新核查后再操作。",
        delivery: current, preview,
      };
    }
    return {
      outcome: bundleError === null ? "remote_absent_retryable" : "bundle_invalid",
      reason,
      delivery: current,
      preview,
    };
  }

  // A read-only refresh must not mint or consume tokens. Bind the last successful
  // Git restore to both bytes and file identity, including remove/restore cycles.
  private async bundleFingerprint(record: GitDeliveryRecord): Promise<string> {
    const { deliveryId, bundleRelPath } = record;
    try {
      if (!bundleRelPath || bundleRelPath !== `deliveries/${deliveryId}/commit.bundle`) throw new Error("bundle path");
      const file = resolveEvidencePath(this.evidenceBaseDir, bundleRelPath);
      const identity = async () => {
        const stat = await lstat(file, { bigint: true });
        if (!stat.isFile()) throw new Error("bundle type");
        return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(":");
      };
      const before = await identity();
      const hash = createHash("sha256").update(before).update(":");
      for await (const chunk of createReadStream(file)) hash.update(chunk);
      if (await identity() !== before) throw new Error("bundle changed");
      return hash.digest("hex");
    } catch (error: unknown) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        throw new GitDeliveryError(409, "delivery_bundle_missing", "持久化提交包缺失，无法安全重推同一提交。", { deliveryId });
      }
      throw new GitDeliveryError(409, "delivery_bundle_invalid", "持久化提交包无法校验，请恢复后重新核查。", { deliveryId });
    }
  }

  private async checkRetryBundle(record: GitDeliveryRecord, token: string): Promise<void> {
    const task = this.stateStore.getTask(record.taskId);
    if (!task) throw new GitDeliveryError(404, "task_not_found", "任务不存在。");
    const grant = this.grantKey(task, record.projectId);
    if (grant && token.split(".")[1] !== grant) {
      throw new GitDeliveryError(409, "delivery_retry_token_mismatch", "重推令牌所属授权已失效，请重新核查远端。");
    }
    const fingerprint = await this.bundleFingerprint(record);
    if (!token.endsWith("." + fingerprint)) {
      throw new GitDeliveryError(409, "delivery_bundle_invalid", "提交包已变化或旧令牌未绑定提交包，请重新核查。", {
        deliveryId: record.deliveryId,
      });
    }
  }

  private async restoreApprovedCommit(
    record: GitDeliveryRecord,
    repoRealPath: string,
    paths?: Awaited<ReturnType<GitDeliverer["verifyMidDeliveryInvariants"]>>,
  ): Promise<string> {
    const deliveryId = record.deliveryId;
    try {
      const bundleAbsPath = record.bundleRelPath && resolveEvidencePath(this.evidenceBaseDir, record.bundleRelPath);
      if (!bundleAbsPath || !existsSync(bundleAbsPath)) {
        throw new GitDeliveryError(409, "delivery_bundle_missing", "持久化提交包缺失，无法安全重推同一提交。", { deliveryId });
      }
      if (!record.commitSha) throw new Error("missing commit");
      return await restoreTempRepoWithPersistedCommit({
        repoRealPath,
        baselineSha: record.baselineSha,
        bundleAbsPath,
        deliveryId,
        expectedCommitSha: record.commitSha,
        expectedCandidateTreeSha: record.candidateTreeSha,
        expectedCommitMessage: record.commitMessage,
        ...(paths && {
          expectedChangedFiles: paths.expectedChangedFiles,
          trustedAllowedPaths: paths.trustedAllowedPaths,
          forbiddenPaths: paths.forbiddenPaths,
          protectedPaths: paths.protectedPaths,
        }),
        ...(this.policy.readTimeoutMs !== undefined ? { timeoutMs: this.policy.readTimeoutMs } : {}),
      });
    } catch (error: unknown) {
      if (error instanceof GitDeliveryError) throw error;
      throw new GitDeliveryError(409, "delivery_bundle_invalid", "持久化提交包恢复或原始提交校验失败，禁止重推。", { deliveryId });
    }
  }

  async retryPush(
    taskId: string,
    idempotencyKeyRaw: string | null | undefined,
    request: DeliveryRetryPushRequest,
  ): Promise<DeliveryExecuteResponse> {
    const idempotencyKey = validateIdempotencyKey(idempotencyKeyRaw);
    if (request.humanConfirmed !== true) {
      throw new GitDeliveryError(400, "human_confirmation_required", "重推同一提交必须由用户明确确认（humanConfirmed: true）。");
    }
    if (typeof request.expectedRetryToken !== "string" || request.expectedRetryToken.trim().length === 0) {
      throw new GitDeliveryError(
        400,
        "delivery_retry_token_required",
        "重推同一提交必须绑定本次远端核查签发的确认令牌（expectedRetryToken）。",
      );
    }
    const idempotencyKeyHash = sha256Hex(idempotencyKey);
    const requestDigest = computeRetryPushRequestDigest(request);
    const inFlightRetryKey = `${taskId}:${idempotencyKeyHash}`;

    const existingRetryEntry = this.inFlightRetryKeyPromises.get(inFlightRetryKey);
    if (existingRetryEntry !== undefined) {
      if (existingRetryEntry.requestDigest !== requestDigest) {
        throw new GitDeliveryError(
          409,
          "idempotency_key_conflict",
          "相同的 Idempotency-Key 不允许用于不同参数的重推请求。",
        );
      }
      const res = await existingRetryEntry.promise;
      return { ...res, idempotentReplay: true };
    }

    if (this.inFlightTasks.has(taskId)) {
      throw new GitDeliveryError(409, "delivery_in_progress", "该任务已有正在执行的交付操作，请勿并发重推。");
    }

    const taskForRetry = this.stateStore.getTask(taskId);
    let grant: string | null = null;
    if (taskForRetry !== null && taskForRetry.configSnapshot["fixtureKind"] !== "project_profile_offline_drill") {
      const retryActive = getActiveGitDelivery(this.stateStore, taskId);
      const retryHostAuth = this.evaluateHostAuthForTask(taskForRetry, retryActive?.projectId ?? null);
      if (retryHostAuth !== null && !retryHostAuth.authorized) {
        throw new GitDeliveryError(
          403,
          retryHostAuth.code ?? "supervised_delivery_authorization_revoked",
          retryHostAuth.reason ?? "可信宿主已撤销受控真实交付授权，禁止重推。",
        );
      }
      grant = this.grantKey(taskForRetry, retryActive?.projectId ?? null);
      if (grant && retryActive?.retryToken === request.expectedRetryToken &&
          request.expectedRetryToken.split(".")[1] !== grant) {
        throw new GitDeliveryError(409, "delivery_retry_token_mismatch", "旧授权的令牌已失效，请重新核查远端。");
      }
      const fakeCliModeCheck = this.evaluateFakeCliRemotePolicy(this.isFakeCliTask(taskForRetry), null);
      if (!fakeCliModeCheck.allowed) {
        throw new GitDeliveryError(403, fakeCliModeCheck.code, fakeCliModeCheck.reason);
      }
    }

    const claim = claimDeliveryForRetryPushAtomically(this.stateStore, {
      taskId,
      deliveryId: request.deliveryId,
      idempotencyKeyHash,
      requestDigest,
      expectedCommitSha: request.expectedCommitSha,
      expectedRemoteFingerprint: request.expectedRemoteFingerprint,
      expectedTargetBranch: request.expectedTargetBranch,
      expectedRetryToken: request.expectedRetryToken,
      lease: this.createLeaseAcquisition(),
      validateRecord: (record) => validatePersistedDeliveryRecord(this.stateStore, record),
    });
    if (claim.outcome === "idempotent_replay") {
      assertValidDeliveryRecord(this.stateStore, claim.record);
      const preview = await this.preview(taskId, {
        remoteName: claim.record.remoteName,
        targetBranch: claim.record.targetBranch,
        commitMessage: claim.record.commitMessage,
      });
      return {
        idempotentReplay: true,
        delivery: toDeliveryRecordView(claim.record),
        preview,
      };
    }
    if (claim.outcome === "idempotency_conflict") {
      throw new GitDeliveryError(
        409,
        "idempotency_key_conflict",
        "相同的 Idempotency-Key 已被用于不同参数的重推请求，拒绝重复使用。",
      );
    }
    if (claim.outcome === "retry_needs_inspection") {
      throw new GitDeliveryError(
        409,
        "delivery_needs_inspection",
        "该 Idempotency-Key 对应的重推尝试已终止并转入待核查，禁止跨核查复用旧重推请求，请重新核查远端后使用新幂等键确认。",
        { failureCode: claim.failureCode },
      );
    }
    if (claim.outcome === "retry_already_failed") {
      throw new GitDeliveryError(
        409,
        "delivery_already_failed",
        "该 Idempotency-Key 对应的重推尝试已失败，禁止复用旧幂等键。",
        { failureCode: claim.failureCode },
      );
    }
    if (claim.outcome === "record_corrupted") {
      throw new GitDeliveryError(409, "delivery_record_corrupted", claim.reason, {
        deliveryId: claim.record.deliveryId,
      });
    }
    if (claim.outcome === "not_found") {
      throw new GitDeliveryError(404, "delivery_not_found", `未找到任务 ${taskId} 对应的交付记录：${request.deliveryId}`);
    }
    if (claim.outcome === "already_pushed") {
      throw new GitDeliveryError(
        409,
        "delivery_already_pushed",
        `交付记录 ${claim.record.deliveryId} 已完成推送，禁止使用新请求重复重推。`,
        { deliveryId: claim.record.deliveryId, commitSha: claim.record.commitSha },
      );
    }
    if (claim.outcome === "in_progress") {
      throw new GitDeliveryError(409, "delivery_in_progress", "该任务已有正在执行的交付操作，请勿并发重推。", {
        deliveryId: claim.record.deliveryId,
        status: claim.record.status,
      });
    }
    if (claim.outcome === "reconcile_required") {
      throw new GitDeliveryError(
        409,
        "delivery_reconcile_required",
        "禁止盲目重推：必须先执行远端分支 SHA 核查并确认目标分支尚未存在，且本地提交包完整，才能重推同一提交。",
        {
          deliveryId: claim.record.deliveryId,
          status: claim.record.status,
          failureCode: claim.record.failureCode,
        },
      );
    }
    if (claim.outcome === "retry_token_mismatch") {
      throw new GitDeliveryError(
        409,
        "delivery_reconcile_required",
        "重推确认令牌与本次核查结果不匹配或已被消费，禁止复用旧核查确认，请重新核查远端分支状态。",
        { deliveryId: claim.record.deliveryId },
      );
    }
    if (claim.outcome === "snapshot_mismatch") {
      throw new GitDeliveryError(
        409,
        "delivery_snapshot_changed",
        "重推请求的提交 SHA、远端指纹或目标分支与持久化记录不一致，已阻止操作。",
        { deliveryId: claim.record.deliveryId },
      );
    }

    const claimedRecord = claim.record;
    const lease = claim.lease;
    const revertToNeedsInspection = (code: string, message: string): void => {
      if (code === "delivery_lease_lost") return;
      try {
        markDeliveryNeedsInspection(this.stateStore, claimedRecord.deliveryId, code, message, {
          remoteHeadSha: null,
          remoteCheckAt: null,
          retryToken: null,
          expectedLease: lease,
        });
      } catch (markErr: unknown) {
        if (!(markErr instanceof GitDeliveryError && markErr.code === "delivery_lease_lost")) {
          throw markErr;
        }
      }
    };

    const runPromise = this.withExecutionLease(lease, async (): Promise<DeliveryExecuteResponse> => {
      assertDeliveryLeaseHeld(this.stateStore, lease);
      let verified: Awaited<ReturnType<GitDeliverer["verifyMidDeliveryInvariants"]>>;
      try {
        verified = await this.verifyMidDeliveryInvariants(claimedRecord);
      } catch (error: unknown) {
        const err =
          error instanceof GitDeliveryError
            ? error
            : new GitDeliveryError(
                409,
                "delivery_snapshot_changed",
                error instanceof Error ? error.message : String(error),
                { deliveryId: claimedRecord.deliveryId },
              );
        revertToNeedsInspection(err.code, err.message);
        throw err;
      }

      assertDeliveryLeaseHeld(this.stateStore, lease);
      let tempDir: string;
      try {
        await this.checkRetryBundle(claimedRecord, request.expectedRetryToken);
        tempDir = await this.restoreApprovedCommit(claimedRecord, verified.repoRealPath, verified);
      } catch (error: unknown) {
        if (error instanceof GitDeliveryError) revertToNeedsInspection(error.code, error.message);
        throw error;
      }

      try {
        return await this.executePushPhase(claimedRecord, tempDir, {
          retryToken: request.expectedRetryToken,
          grant,
          lease,
        });
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });

    const retryKeyEntry = { promise: runPromise, requestDigest };
    this.inFlightTasks.set(taskId, runPromise);
    this.inFlightRetryKeyPromises.set(inFlightRetryKey, retryKeyEntry);
    try {
      return await runPromise;
    } finally {
      if (this.inFlightTasks.get(taskId) === runPromise) {
        this.inFlightTasks.delete(taskId);
      }
      if (this.inFlightRetryKeyPromises.get(inFlightRetryKey) === retryKeyEntry) {
        this.inFlightRetryKeyPromises.delete(inFlightRetryKey);
      }
    }
  }

  private async verifyProjectProfileEvidenceForCandidate(params: {
    readonly task: TaskRecord;
    readonly candidate: CandidateRecord;
    readonly expectedBaselineSha: string;
    readonly expectedCandidateTreeSha: string;
  }): Promise<{ readonly ok: true } | { readonly ok: false; readonly code: string; readonly message: string }> {
    const profileBinding = parseProjectProfileBinding(params.task.configSnapshot);
    if (profileBinding === null) {
      return params.task.configSnapshot["projectProfile"] === undefined
        ? { ok: true }
        : { ok: false, code: "delivery_profile_evidence_invalid", message: "任务冻结项目档案无效。" };
    }
    if (profileBinding.baselineSha !== params.expectedBaselineSha) {
      return {
        ok: false,
        code: "delivery_profile_evidence_invalid",
        message: `项目画像冻结基线 (${profileBinding.baselineSha}) 与仓库基线 (${params.expectedBaselineSha}) 不一致，禁止交付。`,
      };
    }
    const profileEv = this.stateStore
      .listEvidences(params.task.taskId)
      .filter(
        (ev) =>
          ev.valid &&
          ev.evidenceType === "profile_verification_evidence" &&
          ev.candidateId === params.candidate.candidateId &&
          ev.candidateDigest === params.candidate.candidateDigest &&
          ev.requirementVersion === params.task.currentRequirementVersion,
      )
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.evidenceId.localeCompare(b.evidenceId))
      .at(-1);
    if (profileEv === undefined) {
      return {
        ok: false,
        code: "delivery_profile_evidence_missing",
        message: "缺少当前候选的项目画像验证证据（profile_verification_evidence），禁止交付。",
      };
    }
    let rawText: string;
    try {
      const absPath = resolveEvidencePath(params.task.evidenceDir, profileEv.filePath);
      const bytes = await readFile(absPath);
      if (sha256Buffer(bytes) !== profileEv.contentSha256) {
        return {
          ok: false,
          code: "delivery_profile_evidence_invalid",
          message: "项目画像验证证据文件摘要与登记记录不一致，禁止交付。",
        };
      }
      rawText = bytes.toString("utf8");
    } catch {
      return {
        ok: false,
        code: "delivery_profile_evidence_missing",
        message: "项目画像验证证据文件缺失或不可读，禁止交付。",
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return {
        ok: false,
        code: "delivery_profile_evidence_invalid",
        message: "项目画像验证证据 JSON 已损坏，禁止交付。",
      };
    }
    const checkedWithoutTree = validateProfileVerificationEvidenceContent(parsed, {
      commands: profileBinding.commands,
      taskId: params.task.taskId,
      projectId: profileBinding.projectId,
      baselineSha: params.expectedBaselineSha,
      requirementVersion: params.task.currentRequirementVersion,
      candidateId: params.candidate.candidateId,
      candidateDigest: params.candidate.candidateDigest,
      diffSha256: params.candidate.diffSha256,
      snapshotSha256: params.candidate.snapshotSha256,
      expectedPassed: true,
    });
    if (!checkedWithoutTree.ok) {
      return {
        ok: false,
        code: "delivery_profile_evidence_invalid",
        message: `项目画像验证证据校验失败：${checkedWithoutTree.reason}`,
      };
    }
    if (checkedWithoutTree.evidence.verifiedCandidateTreeSha !== params.expectedCandidateTreeSha) {
      return {
        ok: false,
        code: "delivery_candidate_tree_mismatch",
        message: `项目画像验证证据记录的 verifiedCandidateTreeSha (${String(checkedWithoutTree.evidence.verifiedCandidateTreeSha)}) 与待交付候选树 (${params.expectedCandidateTreeSha}) 不一致，禁止交付。`,
      };
    }
    return { ok: true };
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

    const blockers: DeliveryBlocker[] = [];
    const addBlocker = (code: string, message: string): void => {
      if (!blockers.some((item) => item.code === code)) {
        blockers.push({ code, message });
      }
    };

    const sourceMode = task.configSnapshot["sourceMode"];
    const configSimulated = task.configSnapshot["simulated"];
    const isRealCliSupervised = sourceMode === "real_cli" && configSimulated === false;
    const isFakeCliSupervised = sourceMode === "fake_cli" && configSimulated === true;
    const bindingAllowsRealDelivery =
      !isOfflineDrill &&
      review.task.bindingIntegrity === "valid" &&
      binding !== null &&
      binding.authorization.realDelivery === true &&
      binding.authorization.realExecution === true &&
      binding.authorization.offlineFixtureExecution === false &&
      (isRealCliSupervised || isFakeCliSupervised);

    const defaultBranch = buildDefaultDeliveryBranch(task.taskId, review.task.title);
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
    const hostAuth = !isOfflineDrill ? this.evaluateHostAuthForTask(task, projectId) : null;
    const hostAuthAllowsDelivery = hostAuth === null ? true : hostAuth.authorized;
    const grant = this.grantKey(task, projectId);

    let repo: InspectedRepository | null = null;
    let remote: InspectedRemote | null = null;
    if (repoRoot === null || !existsSync(repoRoot)) {
      addBlocker("delivery_project_missing", "找不到已登记的项目 Git 仓库目录，无法核对基线与远端。");
    } else {
      repo = await inspectRepositoryBaseline(repoRoot, task.baselineRef, this.policy.readTimeoutMs ?? 15_000);
      if (!repo.baselineFrozen) {
        addBlocker(
          "delivery_baseline_not_frozen",
          `任务基线（${task.baselineRef}）不是冻结的完整 40 位提交 SHA，禁止使用符号引用作为交付基线。`,
        );
      } else if (!repo.baselineResolved || repo.baselineSha === null) {
        addBlocker("delivery_baseline_unresolved", `无法在仓库中解析任务基线 ${task.baselineRef}。`);
      } else if (pushedRecord === null && repo.currentHeadSha !== null && repo.currentHeadSha !== repo.baselineSha) {
        addBlocker(
          "delivery_head_drifted",
          `仓库当前 HEAD（${repo.currentHeadSha.slice(0, 12)}）与任务冻结基线（${repo.baselineSha.slice(0, 12)}）不一致，请先重新核对或重新验收。`,
        );
      }
      remote = await inspectGitRemote(repo.repoRealPath, remoteName, this.policy);
      if (remote.plaintextCredentialDetected) {
        addBlocker(
          "delivery_plaintext_credential_forbidden",
          remote.diagnostic ?? "远端 URL 包含明文凭据，严禁执行提交或推送。",
        );
      } else if (remote.credentialProtocolMismatch) {
        addBlocker(
          "delivery_credential_protocol_mismatch",
          remote.diagnostic ?? "交付凭据模式与远端协议不匹配，严禁访问或推送。",
        );
      } else if (remote.remoteKind === "none") {
        addBlocker("delivery_remote_missing", remote.diagnostic ?? `仓库未配置远端 ${remoteName}。`);
      } else if (!remote.remoteAllowedByPolicy) {
        addBlocker("delivery_policy_blocked", remote.diagnostic ?? "当前交付策略禁止向该远端执行推送。");
      }
    }
    const fakeCliPolicy = this.evaluateFakeCliRemotePolicy(isFakeCliSupervised || sourceMode === "fake_cli", remote);
    if (!fakeCliPolicy.allowed) {
      addBlocker(fakeCliPolicy.code, fakeCliPolicy.reason);
    }
    const sourceAllowsRemoteKind = fakeCliPolicy.allowed;

    // Real delivery remains forbidden. Only the host may pin a profile task to a temporary bare target.
    const localDrillAuthorized = isOfflineDrill && review.task.bindingIntegrity === "valid" &&
      review.task.configuration.valid &&
      binding?.fixture.kind === "project_profile_offline_drill" &&
      binding.authorization.offlineFixtureExecution && !binding.authorization.realExecution &&
      !binding.authorization.realDelivery && liveProject !== null && remote !== null &&
      liveProject.rootPath === binding.project.rootPath &&
      this.permitsLocalDrill(task, binding.project.id, remote);
    if (localDrillAuthorized && task.status === "ready_for_delivery" && !review.deliverySummary.fixtureDeliveryEligible) {
      addBlocker("delivery_drill_review_invalid", "离线验收或审阅证据不完整，禁止交付至临时裸库。");
    }
    if (isOfflineDrill && !localDrillAuthorized) {
      addBlocker(
        "offline_drill_delivery_forbidden",
        "离线演练任务（offline_mock_fixture / isolated_project_practice）严禁执行真实 Git 提交与推送。",
      );
    } else if (hostAuth !== null && !hostAuth.authorized && !localDrillAuthorized) {
      addBlocker(
        hostAuth.code ?? "supervised_delivery_authorization_revoked",
        hostAuth.reason ?? "可信宿主未授权或已撤销受控真实交付权限，禁止交付。",
      );
    } else if (!bindingAllowsRealDelivery && !localDrillAuthorized) {
      addBlocker(
        "delivery_not_authorized",
        "任务绑定未授权真实交付（需有效非离线受控绑定），禁止交付。",
      );
    }

    // Check remote branch state ONLY for local bare repos or policy-allowed remotes (never hit network when disallowed).
    let remoteBranchState: DeliveryRemoteBranchState = "not_checked";
    let remoteBranchSha: string | null = null;
    let remoteBranchDiagnostic: string | null = null;
    if (remote !== null && remote.rawTarget !== null && branchValidation.valid) {
      if (
        (remote.remoteKind === "local_bare" && sourceAllowsRemoteKind && !remote.credentialProtocolMismatch) ||
        (!isOfflineDrill &&
          hostAuthAllowsDelivery &&
          sourceAllowsRemoteKind &&
          remote.remoteAllowedByPolicy &&
          !remote.plaintextCredentialDetected &&
          !remote.credentialProtocolMismatch)
      ) {
        const ls = await lsRemoteBranchHead(remote.rawTarget, branchValidation.targetRef, {
          ...(remote.remoteFingerprint ? { expectedFingerprint: remote.remoteFingerprint } : {}),
          timeoutMs: this.policy.readTimeoutMs ?? 15_000,
          allowFileProtocol: remote.remoteKind === "local_bare",
          ...(this.policy.credential !== undefined ? { credential: this.policy.credential } : {}),
          ...(this.policy.env !== undefined ? { credentialEnv: this.policy.env } : {}),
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

    // Project a consistent read-only view for the banner, current delivery and history.
    // A live branch can advance after delivery. Verify the original event, not today's tip.
    const history = await Promise.all(historyRecords.map(async (record): Promise<DeliveryRecordView> => {
      const view = toDeliveryRecordView(record);
      if (!validatePersistedDeliveryRecord(this.stateStore, record).ok) {
        return {
          ...view, status: "needs_inspection", commitSha: null, remoteHeadSha: null, pushedAt: null,
          failureCode: "delivery_record_corrupted", failureMessage: "交付记录与原始提交不一致，请人工核查。",
          retryToken: null, canRetrySameCommit: false,
        };
      }
      if (!view.canRetrySameCommit) return view;
      const sameTarget = remote?.remoteAllowedByPolicy === true &&
        !remote.plaintextCredentialDetected &&
        remote.remoteFingerprint === record.remoteFingerprint && remoteName === record.remoteName &&
        branchValidation.targetRef === record.targetRef;
      if (sameTarget && ((bindingAllowsRealDelivery && hostAuthAllowsDelivery && sourceAllowsRemoteKind) || localDrillAuthorized) && remoteBranchState === "absent" &&
          repo?.currentHeadSha === record.baselineSha && task.status === "needs_inspection" && view.retryToken) {
        try {
          await this.checkRetryBundle(record, view.retryToken);
          return view;
        } catch (error: unknown) {
          if (!(error instanceof GitDeliveryError)) throw error;
          return { ...view, retryToken: null, canRetrySameCommit: false,
            failureCode: error.code, failureMessage: error.message };
        }
      }

      const conflict = sameTarget && remoteBranchState === "exists" && remoteBranchSha !== record.commitSha;
      return {
        ...view, retryToken: null, canRetrySameCommit: false, remoteCheckAt: null,
        remoteHeadSha: sameTarget ? remoteBranchSha : null,
        failureCode: conflict ? "delivery_remote_conflict" : "delivery_reconcile_required",
        failureMessage: conflict
          ? "最新查询发现远端同名分支指向其他提交，禁止重推。"
          : "当前快照无法确认原提交可安全重推，请重新核查原目标。",
      };
    }));
    const pushedView = history.find((view) => view.deliveryId === pushedRecord?.deliveryId);
    const activeView = history.find((view) => view.deliveryId === activeRecord?.deliveryId) ?? null;
    const damaged = [pushedView, activeView].find((view) => view?.failureCode === "delivery_record_corrupted");
    if (damaged) {
      addBlocker("delivery_record_corrupted", "交付记录完整性异常，请人工核查，禁止重复交付。");
    } else if (pushedRecord !== null) {
      addBlocker("delivery_already_pushed", `该任务已完成交付（提交 ${pushedRecord.commitSha?.slice(0, 12) ?? "unknown"} -> ${pushedRecord.targetBranch}）。`);
    } else if (activeRecord !== null) {
      if (activeRecord.status === "needs_inspection") {
        addBlocker("delivery_needs_inspection", activeView?.failureMessage ?? "存在结果未知或待核查的交付记录，请先核查远端分支状态。");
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
        .filter((ev) => ev.evidenceType === "candidate_diff" && ev.candidateId === finalCandidate.candidateId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
      if (diffEv === undefined) {
        candidateTreeError = "找不到当前候选的 candidate_diff 证据记录。";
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
              expectedChangedFiles: finalCandidate.changedFiles,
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

    if (
      candidateTreeVerified &&
      candidateTreeSha !== null &&
      finalCandidate !== null &&
      repo?.baselineSha !== null &&
      repo?.baselineSha !== undefined &&
      pushedRecord === null
    ) {
      const profileTreeCheck = await this.verifyProjectProfileEvidenceForCandidate({
        task,
        candidate: finalCandidate,
        expectedBaselineSha: repo.baselineSha,
        expectedCandidateTreeSha: candidateTreeSha,
      });
      if (!profileTreeCheck.ok) {
        candidateTreeVerified = false;
        candidateTreeError = profileTreeCheck.message;
        addBlocker(profileTreeCheck.code, profileTreeCheck.message);
      }
    }

    if (!candidateTreeVerified && pushedRecord === null) {
      addBlocker("delivery_candidate_tree_invalid", candidateTreeError ?? "候选树未通过只读重放校验。");
    }

    const realDeliveryAuthorized =
      !damaged &&
      bindingAllowsRealDelivery &&
      hostAuthAllowsDelivery &&
      sourceAllowsRemoteKind &&
      !remote?.plaintextCredentialDetected &&
      (authorizationPassed || pushedRecord !== null);
    const credentialStatus =
      remote?.credentialStatus ??
      (this.policy.credential !== undefined
        ? validateDeliveryCredentialRef(this.policy.credential, this.policy.env).status
        : undefined);
    const contentDigest = computeSnapshotDigest({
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
      (realDeliveryAuthorized || localDrillAuthorized) &&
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
      ...(localDrillAuthorized ? { localProfileDrill: true as const } : {}),
      ...(hostAuth !== null ? { hostAuthorization: hostAuth.view } : {}),
      ...(credentialStatus !== undefined ? { credentialStatus } : {}),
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
      snapshotDigest: grant ? sha256Hex(contentDigest + "." + grant) : contentDigest,
      activeDelivery: damaged ?? activeView,
      latestDelivery: history[0] ?? null,
      history,
    };

    return {
      preview,
      repo,
      remote,
      patchText,
      expectedChangedFiles: finalCandidate?.changedFiles ?? [],
      trustedAllowedPaths: pathPolicy.allowedPaths,
      forbiddenPaths: pathPolicy.forbiddenPaths,
      protectedPaths: pathPolicy.protectedPaths,
      isOfflineDrill,
      isFakeCliSupervised,
      bindingAllowsRealDelivery,
      hostAuth,
      grant,
      contentDigest,
      localDrillAuthorized,
      approvalKey,
    };
  }
}
