import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { resolveEvidencePath } from "./redaction.js";
import {
  enqueueDecisionNotification,
  invalidateDecisionNotificationsForDecision,
  invalidateDecisionNotificationsForTask,
  type FeishuNotificationDispatchPolicy,
} from "./notifications/index.js";
import { SqliteStateStore } from "./stateStore.js";
import {
  canTransitionCandidate,
  canTransitionTask,
  type CandidateAuthorizationResult,
  type CandidateRecord,
  type EvidenceInput,
  type EvidenceRecord,
  type ExecutionAttemptRecord,
  type ExecutionNodeRecord,
  type NodeType,
  type RecoveryInspectionResult,
  type RequirementVersionRecord,
  type TaskRecord,
  type TaskStatus,
} from "./stateTypes.js";
import {
  computeFileSha256Sync,
  computeRequirementDigest,
  DEFAULT_WORKSPACE_KEY,
  hasUnconfirmedExit,
  TaskOrchestrator,
  type CancelTaskResult,
} from "./taskOrchestrator.js";
import {
  validateV02BDesignReportContent,
  validateV02BDeveloperReportContent,
  validateV02BMinimalFailureHandoff,
  validateV02BReviewReportContent,
  validateV02BSealedTestPlanContent,
  validateV02BVerificationReportContent,
} from "./v02bContracts.js";
import { resolveTaskPathPolicy } from "./pathPolicy.js";
import {
  matchesInitialProfileCriteria,
  parseProjectProfileBinding,
  validateProfileVerificationEvidenceContent,
} from "./projectProfileVerifier.js";
import type { V02BReviewReport } from "./v02bRunner.js";
import type { V02BMinimalFailureHandoff, V02BSealedTestPlan, V02BVerificationReport } from "./v02bVerifier.js";
import {
  DEFAULT_UNVERIFIED_EXECUTOR_CAPABILITY,
  V02C_LIMIT_CEILINGS,
  budgetPolicyFromTaskPolicy,
  checkV02CDispatchQuota,
  isV02COfflineFixture,
  classifyVerifierFailure,
  failureActualResults,
  failureObservationSignature,
  inspectV02CHardChecks,
  isConsecutiveNoProgress,
  isTrustedVerifiableCostSource,
  limitsFromPolicy,
  parseStoredRoleLaunchLimits,
  resolveV02CBudgetPolicy,
  roundUsd,
  sortEvidenceByExecutionOrder,
  summarizeV02CUsage,
} from "./v02cPolicies.js";
import type {
  ExecutorBudgetCapability,
  V02CBudgetPolicyInput,
  V02CCandidateTrace,
  V02CDecideInput,
  V02CDecideResult,
  V02CDecisionOption,
  V02CDecisionRecord,
  V02CDecisionRequestInput,
  V02CDecisionRequestResult,
  V02CDisagreementCategory,
  V02CDisagreementRecord,
  V02CHardCheckResult,
  V02CLimits,
  V02CTaskPolicy,
  V02CUsageSummary,
} from "./v02cTypes.js";
import {
  isRecord,
  type BillingMode,
  type CostBasis,
  type NumberedAcceptanceCriterion,
  type UsageDataSource,
} from "./types.js";
import { resolveLatestTesterPlan, validateTesterPlanPair } from "./workbenchEvidenceValidator.js";
import { readJsonRecordSync, evidenceDiskOk, checkEvidenceDiskIntegrity } from "./orchestration/v02cEvidence.js";
import { computeBufferSha256, ownsAttemptLease, ownsWorkspaceLease, validLeaseTime } from "./orchestration/taskPrimitives.js";
import { auditUsageHistory, decisionRequestDigest, expectedSourceRoleForStage, findAuthorizedDecisionContinuation, findCompletedVerifyForReview, inspectWorkflowRecovery, MAX_DECISION_NOTE_LENGTH, normalizeDecisionNote, repositoryWriterConflict, validDecisionBindings, validDecisionSource, validDecisionDeadline } from "./orchestration/v02cRecovery.js";
import { readAttemptParticipant } from "./v02Roles.js";
import { authorizeCurrentCandidate, persistedIndependenceFacts } from "./orchestration/v02cAuthorization.js";

export { MAX_DECISION_NOTE_LENGTH, normalizeDecisionNote };

export class BudgetPolicyUnavailableError extends Error {
  constructor() {
    super("Persisted task budget policy is missing or malformed. Inspection required.");
  }
}

export class BudgetLedgerMismatchError extends Error {
  constructor() {
    super("Budget policy or usage ledger does not match the frozen configuration, reservation or execution history.");
  }
}

export interface V02CCreateTaskInput {
  readonly taskId: string;
  readonly workspaceKey: string;
  readonly baselineRef: string;
  readonly rawRequirement: string;
  readonly configSnapshot: Readonly<Record<string, unknown>>;
  readonly evidenceDir: string;
  readonly limits: V02CLimits;
  readonly budgetPolicy?: V02CBudgetPolicyInput;
}

const MOCK_TELEMETRY = {
  requestedModel: "mock-deterministic", modelVerificationStatus: "simulated_unverified",
  usageSource: "not_applicable", billingMode: "not_applicable", cliLaunchCount: 0, costUsd: null,
} as const;

export interface V02CStartAttemptInput {
  readonly taskId: string;
  readonly nodeId: string;
  readonly executorKind: string;
  readonly executionMode: "mock" | "fake_cli" | "real_cli" | "programmatic";
  readonly workspaceLeaseToken: string;
  readonly requestedModel?: string | null;
  readonly billingMode?: BillingMode | null;
  readonly estimatedReserveCostUsd?: number | null;
}

export type V02CStartAttemptResult =
  | {
      readonly started: true;
      readonly task: TaskRecord;
      readonly node: ExecutionNodeRecord;
      readonly attempt: ExecutionAttemptRecord;
    }
  | {
      readonly started: false;
      readonly failureCode: string;
      readonly reason: string;
      readonly quotaDenied: boolean;
    };

function storedRoleLaunchLimits(task: TaskRecord | null) {
  if (task === null) return undefined;
  const rawV02c = task.configSnapshot["v02c"];
  const fromV02c = isRecord(rawV02c) ? parseStoredRoleLaunchLimits(rawV02c["roleMaxLaunches"]) : null;
  if (fromV02c !== null) return fromV02c;
  const rawBinding = task.configSnapshot["v03b1"];
  if (!isRecord(rawBinding)) return undefined;
  const budgets = rawBinding["budgets"];
  const limits = isRecord(budgets) ? parseStoredRoleLaunchLimits(budgets["roleMaxLaunches"]) : null;
  return limits ?? undefined;
}

function storedRoleRequestedModel(task: TaskRecord | null, role: ExecutionNodeRecord["role"]): string | null {
  if (task === null || role === "verifier") return null;
  const externalRoles = task.configSnapshot["externalRoles"];
  if (isRecord(externalRoles)) {
    const roleObj = externalRoles[role];
    if (isRecord(roleObj) && typeof roleObj["requestedModel"] === "string" && roleObj["requestedModel"].trim().length > 0) {
      return roleObj["requestedModel"].trim();
    }
  }
  const rawRoleModels = task.configSnapshot["roleRequestedModels"];
  if (isRecord(rawRoleModels)) {
    const modelVal = rawRoleModels[role];
    if (typeof modelVal === "string" && modelVal.trim().length > 0) {
      return modelVal.trim();
    }
  }
  return null;
}

export interface V02CAttemptTelemetry {
  readonly cliVersion?: string | null;
  readonly requestedModel?: string | null;
  readonly returnedModel?: string | null;
  readonly verifiedUpstreamModel?: string | null;
  readonly modelVerificationStatus?: ExecutionAttemptRecord["modelVerificationStatus"];
  readonly usageSource?: UsageDataSource | null;
  readonly billingMode?: BillingMode | null;
  readonly cliLaunchCount?: number | null;
  readonly modelApiRequests?: number | null;
  readonly inputTokens?: number | null;
  readonly outputTokens?: number | null;
  readonly cacheReadTokens?: number | null;
  readonly cacheCreationTokens?: number | null;
  readonly totalTokens?: number | null;
  readonly costSource?: CostBasis | UsageDataSource | null;
  readonly costUsd?: number | null;
  readonly releaseReservation?: boolean;
  readonly artifactRefs?: Readonly<Record<string, string | null>>;
}

function extractParticipantTelemetry(attempt: ExecutionAttemptRecord): V02CAttemptTelemetry | null {
  const parsed = readAttemptParticipant(attempt);
  if (!parsed) return null;
  return {
    cliVersion: parsed.cliVersion,
    requestedModel: parsed.model.requestedModel,
    returnedModel: parsed.model.returnedModel,
    verifiedUpstreamModel: parsed.model.verifiedUpstreamModel,
    modelVerificationStatus: parsed.model.verificationStatus,
    usageSource: parsed.usage.source,
    billingMode: parsed.billingMode ?? null,
    cliLaunchCount: parsed.usage.cliLaunchCount,
    modelApiRequests: parsed.usage.apiRequestCount,
    inputTokens: parsed.usage.inputTokens,
    outputTokens: parsed.usage.outputTokens,
    cacheReadTokens: parsed.usage.cacheReadInputTokens,
    cacheCreationTokens: parsed.usage.cacheCreationInputTokens,
    totalTokens: parsed.usage.totalTokens,
    costSource: parsed.cost.costBasis ?? parsed.cost.source,
    costUsd: parsed.cost.totalUsd,
  };
}

export interface V02CCandidateInput {
  readonly candidateId: string;
  readonly sourceRunId: string;
  readonly candidateDigest: string;
  readonly candidateDigestVersion: CandidateRecord["candidateDigestVersion"];
  readonly diffSha256: string;
  readonly snapshotSha256: string;
  readonly changedFiles: readonly string[];
  readonly diffPath: string;
  readonly reportPath: string;
}

export interface V02CFinishAttemptInput {
  readonly confirmedNotStarted?: boolean;
  readonly taskId: string;
  readonly nodeId: string;
  readonly attemptId: string;
  readonly leaseToken: string;
  readonly outcome: "completed" | "failed" | "blocked" | "timed_out" | "cancelled" | "unconfirmed_exit";
  readonly failureCode?: string | null;
  readonly errorSummary?: string | null;
  readonly resultSummary?: string | null;
  readonly exitConfirmed: boolean;
  readonly artifactSealed: boolean;
  readonly elapsedMs: number;
  readonly evidences?: readonly EvidenceInput[];
  readonly candidate?: V02CCandidateInput;
  readonly telemetry?: V02CAttemptTelemetry;
}

export interface V02CFinishAttemptResult {
  readonly task: TaskRecord;
  readonly node: ExecutionNodeRecord;
  readonly attempt: ExecutionAttemptRecord;
  readonly candidate: CandidateRecord | null;
  readonly evidences: readonly EvidenceRecord[];
}

export type V02CDecisionPauseAction =
  | { readonly kind: "waiting_decision"; readonly decision: V02CDecisionRecord }
  | { readonly kind: "stopped"; readonly failureCode: string; readonly reason: string };

export type V02CWorkflowAction =
  | { readonly kind: "dispatch_review"; readonly node: ExecutionNodeRecord }
  | { readonly kind: "dispatch_rework"; readonly node: ExecutionNodeRecord }
  | { readonly kind: "dispatch_supplement"; readonly node: ExecutionNodeRecord }
  | { readonly kind: "retry_verify"; readonly node: ExecutionNodeRecord }
  | { readonly kind: "approved"; readonly candidate: CandidateRecord }
  | V02CDecisionPauseAction;

export interface V02CDesignCommitInput {
  readonly node: ExecutionNodeRecord;
  readonly attempt: ExecutionAttemptRecord;
  readonly elapsedMs: number;
  readonly frozenRequirementSummary: string;
  readonly acceptanceCriteria: readonly NumberedAcceptanceCriterion[];
  readonly sourceDesignId: string;
  readonly evidence: EvidenceInput;
  readonly resultSummary: string;
  readonly telemetry?: V02CAttemptTelemetry;
}

export interface V02CTestPlanCommitInput {
  readonly node: ExecutionNodeRecord;
  readonly attempt: ExecutionAttemptRecord;
  readonly elapsedMs: number;
  readonly plan: V02BSealedTestPlan;
  readonly planRelPath: string;
  readonly planSha256: string;
  readonly casesRelPath: string;
  readonly casesSha256: string;
  readonly revision: number;
  readonly previousPlanVersion: string | null;
  readonly changeReason: string;
  readonly supplementalCandidateId?: string | null;
  readonly resultSummary: string;
  readonly telemetry?: V02CAttemptTelemetry;
}

export interface V02CDevelopCommitInput {
  readonly node: ExecutionNodeRecord;
  readonly attempt: ExecutionAttemptRecord;
  readonly elapsedMs: number;
  readonly candidate: V02CCandidateInput;
  readonly developerReportPath: string;
  readonly developerReportSha256: string;
  readonly diffSha256: string;
  readonly changedFiles: readonly string[];
  readonly resultSummary: string;
  readonly telemetry?: V02CAttemptTelemetry;
}

export interface V02CVerificationCommitInput {
  readonly node: ExecutionNodeRecord;
  readonly attempt: ExecutionAttemptRecord;
  readonly elapsedMs: number;
  readonly candidate: CandidateRecord;
  readonly report: V02BVerificationReport;
  readonly reportRelPath: string;
  readonly reportSha256: string;
  readonly diffText: string;
  readonly profileEvidenceRelPath?: string;
  readonly profileEvidenceSha256?: string;
}

export interface V02CPauseAttemptForDecisionInput {
  readonly node: ExecutionNodeRecord;
  readonly attempt: ExecutionAttemptRecord;
  readonly elapsedMs: number;
  readonly exitConfirmed: boolean;
  readonly issueKey: string;
  readonly question: string;
  readonly description: string;
  readonly options: readonly V02CDecisionOption[];
  readonly recommendedOption: string;
  readonly evidenceRefs: readonly string[];
  readonly failureCode?: string;
  readonly errorSummary?: string;
  readonly resultSummary?: string;
  readonly criterionIds?: readonly string[];
  readonly requiredEvidenceIds?: readonly string[];
  readonly beforeCommitHook?: () => void;
  readonly telemetry?: V02CAttemptTelemetry;
}

export interface V02CReviewCommitInput {
  readonly node: ExecutionNodeRecord;
  readonly attempt: ExecutionAttemptRecord;
  readonly elapsedMs: number;
  readonly candidate: CandidateRecord;
  readonly report: V02BReviewReport;
  readonly reportRelPath: string;
  readonly reportSha256: string;
  readonly disposition:
    | "approve"
    | "insufficient_evidence"
    | "implementation_defect"
    | "requirement_ambiguous"
    | "independence_blocked";
  readonly decisionRequest?: {
    readonly issueKey: string;
    readonly question: string;
    readonly description: string;
    readonly options: readonly V02CDecisionOption[];
    readonly recommendedOption: string;
  };
  readonly requestedCriteriaIds?: readonly string[];
  readonly reviewSessionReason?: string;
  readonly beforeDecisionPauseCommit?: () => void;
  readonly telemetry?: V02CAttemptTelemetry;
}

function makeId(prefix: string, nowMs: number): string {
  const now = new Date(nowMs);
  const pad = (n: number): string => String(n).padStart(2, "0");
  const stamp = [
    now.getUTCFullYear(),
    pad(now.getUTCMonth() + 1),
    pad(now.getUTCDate()),
    "-",
    pad(now.getUTCHours()),
    pad(now.getUTCMinutes()),
    pad(now.getUTCSeconds()),
  ].join("");
  return `${prefix}-${stamp}-${randomUUID().slice(0, 8)}`;
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export class V02COrchestrator {
  readonly store: SqliteStateStore;
  readonly evidenceBaseDir: string;
  readonly executorBudgetCapability: ExecutorBudgetCapability;
  private readonly nowMs: () => number;
  private readonly base: TaskOrchestrator;
  private readonly writerToken: () => string | null;
  private readonly feishuDispatchPolicy: FeishuNotificationDispatchPolicy | undefined;

  private assertWriter(taskId: string, token = this.writerToken()): void {
    if (token === null) return;
    const task = this.store.getTask(taskId);
    if (!task || !ownsWorkspaceLease(this.store.getWorkspaceLease(task.workspaceKey), taskId, token)) {
      throw new Error("Workspace lease expired or changed owner.");
    }
  }

  constructor(
    store: SqliteStateStore,
    evidenceBaseDir: string,
    options?: {
      readonly now?: () => number;
      readonly writerToken?: () => string | null;
      readonly feishuDispatchPolicy?: FeishuNotificationDispatchPolicy;
      readonly executorBudgetCapability?: ExecutorBudgetCapability;
    },
  ) {
    this.store = store;
    this.evidenceBaseDir = path.resolve(evidenceBaseDir);
    this.executorBudgetCapability = options?.executorBudgetCapability ?? DEFAULT_UNVERIFIED_EXECUTOR_CAPABILITY;
    this.nowMs = options?.now ?? (() => Date.now());
    this.writerToken = options?.writerToken ?? (() => null);
    this.feishuDispatchPolicy = options?.feishuDispatchPolicy;
    this.base = new TaskOrchestrator(store, this.evidenceBaseDir);
  }

  nowIso(): string {
    return new Date(this.nowMs()).toISOString();
  }

  getBaseOrchestrator(): TaskOrchestrator {
    return this.base;
  }

  createTask(input: V02CCreateTaskInput): {
    readonly task: TaskRecord;
    readonly requirementVersion: RequirementVersionRecord;
    readonly initialNodes: readonly ExecutionNodeRecord[];
    readonly policy: V02CTaskPolicy;
  } {
    return this.store.runInTransaction(() => {
      const created = this.base.createTask({
        taskId: input.taskId,
        collabId: null,
        workflowMode: "four_role_v02c",
        workspaceKey: input.workspaceKey,
        baselineRef: input.baselineRef,
        rawRequirement: input.rawRequirement,
        configSnapshot: input.configSnapshot,
        evidenceDir: input.evidenceDir,
      });
      let budgetMode: "count_and_time" | "strict_monetary" = "count_and_time";
      let maxBudgetUsd: number | null = null;
      let estimatedAttemptCostUsd: number | null = null;
      let hardCapEnforced = false;
      let countAndTimeLimitsAccepted = false;
      if (input.budgetPolicy !== undefined || !isV02COfflineFixture(created.task.configSnapshot)) {
        const budgetResolved = resolveV02CBudgetPolicy(input.budgetPolicy, this.executorBudgetCapability);
        if (!budgetResolved.ok) {
          throw new Error(`${budgetResolved.failureCode}: ${budgetResolved.reason}`);
        }
        budgetMode = budgetResolved.policy.enforcementMode;
        maxBudgetUsd = budgetResolved.policy.maxBudgetUsd;
        estimatedAttemptCostUsd = budgetResolved.policy.estimatedAttemptCostUsd;
        hardCapEnforced = budgetResolved.policy.hardCapEnforced;
        countAndTimeLimitsAccepted = budgetResolved.policy.countAndTimeLimitsAccepted;
      }
      const policy = this.store.upsertV02CTaskPolicy({
        profileBinding: `v1:${computeBufferSha256(JSON.stringify(created.task.configSnapshot))}`,
        taskId: input.taskId,
        maxStageMs: input.limits.maxStageMs,
        maxTaskMs: input.limits.maxTaskMs,
        maxReworkRounds: input.limits.maxReworkRounds,
        maxRoleStarts: input.limits.maxRoleStarts,
        maxSafeRetries: input.limits.maxSafeRetries,
        decisionTtlMs: input.limits.decisionTtlMs,
        budgetMode,
        maxBudgetUsd,
        estimatedAttemptCostUsd,
        hardCapEnforced,
        countAndTimeLimitsAccepted,
        createdAt: created.task.createdAt,
      });
      return { ...created, policy };
    });
  }

  getPolicy(taskId: string): V02CTaskPolicy {
    const policy = this.store.getV02CTaskPolicy(taskId);
    if (policy === null) {
      throw new BudgetPolicyUnavailableError();
    }
    return policy;
  }

  getUsage(taskId: string): V02CUsageSummary {
    const policy = this.getPolicy(taskId);
    const task = this.store.getTask(taskId);
    const usage = summarizeV02CUsage(
      this.store.listV02CUsage(taskId),
      limitsFromPolicy(policy),
      storedRoleLaunchLimits(task),
      policy,
    );
    return task?.configSnapshot["sourceMode"] === "real_cli" && usage.roleStarts === 0
      ? {
          ...usage,
          modelApiRequests: null,
          knownModelApiRequestsSubtotal: null,
          modelApiRequestsCompleteness: "unknown",
          costNote: "Actual API requests and aggregate billing are unverified.",
        }
      : usage;
  }

  acquireWorkspaceLease(input: {
    readonly workspaceKey: string;
    readonly taskId: string;
    readonly reason?: string;
  }): ReturnType<TaskOrchestrator["acquireWorkspaceLease"]> {
    return this.base.acquireWorkspaceLease({
      leaseTtlMs: V02C_LIMIT_CEILINGS.maxTaskMs + 60_000,
      workspaceKey: input.workspaceKey,
      taskId: input.taskId,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
    });
  }

  releaseWorkspaceLease(workspaceKey: string, leaseToken: string, taskId?: string): boolean {
    return this.base.releaseWorkspaceLease(workspaceKey, leaseToken, taskId);
  }

  private appendDecisionEvent(
    task: TaskRecord,
    eventType: "decision_requested" | "decision_resolved" | "decision_rejected" | "decision_expired",
    decision: V02CDecisionRecord,
    payload?: Readonly<Record<string, unknown>>,
  ): void {
    this.store.appendEvent({
      taskId: task.taskId,
      requirementVersion: decision.requirementVersion,
      nodeId: decision.nodeId,
      attemptId: decision.attemptId,
      candidateId: decision.candidateId,
      eventType,
      processingResult: eventType === "decision_rejected" ? "rejected_stale" : "applied",
      ...(eventType === "decision_rejected"
        ? { rejectionReason: typeof payload?.["reason"] === "string" ? payload["reason"] : "Decision rejected." }
        : {}),
      payload: {
        decisionId: decision.decisionId,
        issueKey: decision.issueKey,
        sourceRole: decision.sourceRole,
        stageType: decision.stageType,
        round: decision.round,
        status: decision.status,
        chosenOption: decision.chosenOption,
        userNote: decision.userNote,
        resultingRequirementVersion: decision.resultingRequirementVersion,
        ...payload,
      },
      createdAt: eventType === "decision_requested" ? decision.createdAt
        : eventType === "decision_resolved" && decision.resolvedAt !== null ? decision.resolvedAt : this.nowIso(),
    });
  }

  requestDecision(input: V02CDecisionRequestInput): V02CDecisionRequestResult {
    return this.store.runInTransaction(() => {
      const task = this.store.getTask(input.taskId);
      if (task === null || task.workflowMode !== "four_role_v02c") {
        return {
          ok: false,
          deduplicated: false,
          decision: null,
          failureCode: "workflow_mode_unsupported",
          reason: `Decision request requires an existing four_role_v02c task: ${input.taskId}.`,
        };
      }
      if (task.status !== "waiting_decision" && !canTransitionTask(task.status, "waiting_decision")) {
        return {
          ok: false,
          deduplicated: false,
          decision: null,
          failureCode: "invalid_state_transition",
          reason: `Cannot request a decision for task ${task.taskId} (${task.status}).`,
        };
      }
      // Scalar IDs must survive the same redaction as event and option JSON.
      const stableId = (id: string) =>
        id.trim().length > 0 && !/[\0\p{Surrogate}]/u.test(id) && this.store.sanitizeText(id) === id;
      if (!stableId(input.issueKey) || input.options.some(item => !stableId(item.option))) {
        return {
          ok: false, deduplicated: false, decision: null, failureCode: "decision_invalid_option",
          reason: "Decision identifiers must be valid Unicode, non-empty and preserved by audit redaction.",
        };
      }
      const optionIds = new Set<string>();
      for (const option of input.options) {
        if (optionIds.has(option.option)) {
          return {
            ok: false,
            deduplicated: false,
            decision: null,
            failureCode: "decision_invalid_option",
            reason: "Decision options must have unique non-empty IDs.",
          };
        }
        optionIds.add(option.option);
      }
      if (!optionIds.has(input.recommendedOption)) {
        return {
          ok: false,
          deduplicated: false,
          decision: null,
          failureCode: "decision_invalid_option",
          reason: "Recommended option is not one of the offered options.",
        };
      }
      const linkedNode = input.nodeId !== undefined && input.nodeId !== null ? this.store.getNode(input.nodeId) : null;
      const stageType = input.stageType !== undefined ? input.stageType : (linkedNode?.nodeType ?? null);
      const derivedSourceRole = stageType !== null ? expectedSourceRoleForStage(stageType) : null;
      const sourceRole = input.sourceRole !== undefined ? input.sourceRole : derivedSourceRole;
      const round = input.round !== undefined ? input.round : (linkedNode?.round ?? null);
      if ((stageType !== null && (derivedSourceRole === null || derivedSourceRole !== sourceRole)) ||
          (stageType === null && sourceRole !== null) ||
          (linkedNode !== null && (linkedNode.nodeType !== stageType || linkedNode.role !== sourceRole ||
            linkedNode.round !== round || linkedNode.taskId !== task.taskId ||
            linkedNode.requirementVersion !== task.currentRequirementVersion)) ||
          (linkedNode === null && (input.nodeId != null || stageType !== null || round !== null || input.attemptId != null))) {
        return {
          ok: false,
          deduplicated: false,
          decision: null,
          failureCode: "decision_invalid_option",
          reason: `Decision source role ${sourceRole} does not match stage ${stageType}.`,
        };
      }
      const nowMs = this.nowMs();
      const nowIso = new Date(nowMs).toISOString();
      const targetRequirementVersion = input.requirementVersion ?? task.currentRequirementVersion;
      const source = {
        sourceRole, stageType, round, nodeId: input.nodeId ?? null, attemptId: input.attemptId ?? null,
        requirementVersion: targetRequirementVersion, candidateId: input.candidateId ?? null,
        options: input.options, recommendedOption: input.recommendedOption, evidenceRefs: input.evidenceRefs,
      };
      const decisions = this.store.listV02CDecisions(task.taskId);
      const pending = decisions.filter(d => d.status === "pending");
      const existing = pending.find(d => d.issueKey === input.issueKey);
      if (targetRequirementVersion !== task.currentRequirementVersion || pending.length > 1 ||
          (pending.length === 1 && !existing) ||
          (existing && (existing.requirementVersion !== targetRequirementVersion ||
            (input.nodeId != null && input.nodeId !== existing.nodeId) ||
            (input.attemptId != null && input.attemptId !== existing.attemptId) ||
            (input.candidateId != null && input.candidateId !== existing.candidateId)))) {
        return { ok: false, deduplicated: false, decision: null, failureCode: "decision_conflict",
          reason: "Decision request conflicts with the current requirement or pending issue." };
      }
      if (existing && Date.parse(existing.expiresAt) > nowMs) {
        return {
          ok: true,
          deduplicated: true,
          decision: existing,
          failureCode: null,
          reason: `Issue ${input.issueKey} already has one active pending decision ${existing.decisionId}; no duplicate todo was created.`,
        };
      }
      if (!validDecisionSource(this, task, source)) {
        return { ok: false, deduplicated: false, decision: null, failureCode: "decision_state_invalid",
          reason: "Decision source, attempt, candidate or evidence is not valid for the current task." };
      }
      const priorResolved = decisions.find(item => item.status === "resolved" &&
        item.issueKey === input.issueKey && item.requirementVersion === targetRequirementVersion);
      if (priorResolved !== undefined) {
        return {
          ok: false,
          deduplicated: false,
          decision: null,
          failureCode: "decision_issue_repeated",
          reason: `Issue ${input.issueKey} was already resolved by decision ${priorResolved.decisionId} on requirement v${String(targetRequirementVersion)}; refusing duplicate todo.`,
        };
      }
      const policy = this.getPolicy(task.taskId);
      // A manual decision requested after a stopped run also needs a durable reservation.
      this.assertWriter(task.taskId);
      const reservation = this.store.getWorkspaceLease(task.workspaceKey);
      if (reservation && (reservation.taskId !== task.taskId || reservation.status === "blocked_unconfirmed_exit" ||
          (reservation.status === "active" && (this.writerToken() !== reservation.leaseToken ||
            reservation.attemptId !== source.attemptId || reservation.nodeId !== source.nodeId || reservation.childPid !== null)))) {
        return { ok: false, deduplicated: false, decision: null, failureCode: "writer_lease_busy", reason: "Cannot reserve this workspace." };
      }
      if (!reservation) {
        const acquired = this.acquireWorkspaceLease({ taskId: task.taskId, workspaceKey: task.workspaceKey });
        if (!acquired.acquired) {
          return { ok: false, deduplicated: false, decision: null, failureCode: acquired.failureCode, reason: acquired.reason };
        }
      }
      if (existing) {
        const expired = this.store.updateV02CDecision({
          decisionId: existing.decisionId,
          status: "expired",
          statusReason: "Decision expired before reprocessing the same issue.",
        });
        this.appendDecisionEvent(task, "decision_expired", expired);
        invalidateDecisionNotificationsForDecision(this.store, expired.decisionId, "decision_expired", nowIso, {
          isolateOutboxWriteError: true,
        });
      }
      const decisionId = makeId("decision", nowMs);
      const decision = this.store.insertV02CDecision({
        decisionId,
        taskId: task.taskId,
        issueKey: input.issueKey,
        ...source,
        question: input.question,
        description: input.description,
        createdAt: nowIso,
        expiresAt: new Date(nowMs + policy.decisionTtlMs).toISOString(),
      });
      if (task.status !== "waiting_decision") {
        this.store.updateTask({
          taskId: task.taskId,
          expectedStateVersion: task.stateVersion,
          status: "waiting_decision",
          statusReason: `Waiting for local human decision ${decision.decisionId}: ${input.question}`,
          failureCode: "decision_pending",
          updatedAt: nowIso,
        });
        this.store.appendEvent({
          taskId: task.taskId,
          requirementVersion: task.currentRequirementVersion,
          eventType: "task_status_changed",
          processingResult: "applied",
          payload: { from: task.status, to: "waiting_decision", reason: input.question },
          createdAt: nowIso,
        });
      }
      this.appendDecisionEvent(task, "decision_requested", decision, { requestDigest: decisionRequestDigest(decision) });
      const lease = this.store.getWorkspaceLease(task.workspaceKey);
      if (lease !== null && lease.taskId === task.taskId && lease.status === "active") {
        this.store.updateWorkspaceLease({
          workspaceKey: task.workspaceKey,
          leaseToken: lease.leaseToken,
          nodeId: null,
          attemptId: null,
          childPid: null,
          status: "waiting_decision",
          reason: `Task ${task.taskId} released its compute slot while waiting for ${decision.decisionId}; repository mutex remains reserved.`,
        });
      }
      // Only a known structural fault permits local-only pause. Healthy outbox
      // inserts remain atomic with the decision and must propagate any failure.
      if (!this.store.notificationSchemaInvalid) {
        enqueueDecisionNotification(this.store, {
          decision,
          ...(this.feishuDispatchPolicy !== undefined ? { feishuDispatchPolicy: this.feishuDispatchPolicy } : {}),
          createdAt: nowIso,
          now: () => this.nowMs(),
        });
      }
      input.beforeCommitHook?.();
      return {
        ok: true,
        deduplicated: false,
        decision,
        failureCode: null,
        reason: `Created local decision todo ${decision.decisionId}; expires at ${decision.expiresAt}.`,
      };
    });
  }

  refreshDecisions(taskId: string): readonly V02CDecisionRecord[] {
    return this.store.runInTransaction(() => {
      const task = this.store.getTask(taskId);
      if (task === null) {
        throw new Error(`Task not found: ${taskId}`);
      }
      const nowIso = this.nowIso();
      const expired = this.store.expirePendingV02CDecisions(
        taskId,
        nowIso,
        "Decision validity deadline passed; no automatic approval was granted.",
      );
      for (const decision of expired) {
        this.appendDecisionEvent(task, "decision_expired", decision);
        invalidateDecisionNotificationsForDecision(this.store, decision.decisionId, "decision_expired", nowIso, {
          isolateOutboxWriteError: true,
        });
      }
      return this.store.listV02CDecisions(taskId);
    });
  }

  decide(input: V02CDecideInput): V02CDecideResult {
    return this.store.runInTransaction(() => {
      const task = this.store.getTask(input.taskId);
      const decision = this.store.getV02CDecision(input.decisionId);
      if (task === null || decision === null) {
        return {
          accepted: false,
          idempotent: false,
          failureCode: "decision_cross_task",
          reason: `Decision ${input.decisionId} does not belong to existing task ${input.taskId}.`,
          decision,
          task,
          resultingRequirementVersion: null,
        };
      }
      if (decision.taskId !== task.taskId) {
        this.appendDecisionEvent(task, "decision_rejected", decision, {
          failureCode: "decision_cross_task",
          reason: `Decision ${decision.decisionId} belongs to another task.`,
        });
        return {
          accepted: false,
          idempotent: false,
          failureCode: "decision_cross_task",
          reason: `Decision ${decision.decisionId} belongs to a different task; cross-task adjudication is rejected.`,
          decision,
          task,
          resultingRequirementVersion: null,
        };
      }
      const reject = (failureCode: string, reason: string): V02CDecideResult => {
        this.appendDecisionEvent(task, "decision_rejected", decision, { failureCode, reason });
        return {
          accepted: false,
          idempotent: false,
          failureCode,
          reason,
          decision: this.store.getV02CDecision(decision.decisionId),
          task: this.store.getTask(task.taskId),
          resultingRequirementVersion: null,
        };
      };
      const noteCheck = normalizeDecisionNote(input.note, text => this.store.sanitizeText(text));
      if (!noteCheck.ok) {
        return reject("decision_invalid_note", noteCheck.reason);
      }
      const normalizedNote = noteCheck.value;
      if (decision.status === "resolved") {
        if (decision.chosenOption === input.option) {
          if (decision.userNote !== normalizedNote) {
            return reject(
              "decision_conflict",
              `Decision ${decision.decisionId} was already resolved with a different supplementary note; refusing conflicting submission.`,
            );
          }
          if (task.status !== "running" || task.currentRequirementVersion !== decision.resultingRequirementVersion) {
            return reject(
              "decision_stale",
              `Decision ${decision.decisionId} cannot be replayed for task ${task.taskId} in ${task.status} at v${task.currentRequirementVersion}.`,
            );
          }
          return {
            accepted: true,
            idempotent: true,
            failureCode: null,
            reason: `Decision ${decision.decisionId} was already resolved with option ${input.option}; no additional requirement version or side effect was created.`,
            decision,
            task,
            resultingRequirementVersion: decision.resultingRequirementVersion,
          };
        }
        return reject(
          "decision_conflict",
          `Decision ${decision.decisionId} was already resolved with option ${decision.chosenOption ?? "(unknown)"}; refusing conflicting option ${input.option}.`,
        );
      }
      if (decision.status === "expired") {
        return reject("decision_expired", `Decision ${decision.decisionId} has expired and cannot be applied.`);
      }
      if (decision.status === "cancelled") {
        return reject("decision_cancelled", `Decision ${decision.decisionId} was cancelled with its task.`);
      }
      const nowMs = this.nowMs();
      if (!validDecisionDeadline(decision) || !validLeaseTime(decision.createdAt) || nowMs < Date.parse(decision.createdAt)) {
        return reject("recovery_needs_inspection", "Decision time is invalid or precedes its request.");
      }
      if (Date.parse(decision.expiresAt) <= nowMs) {
        const expired = this.store.updateV02CDecision({
          decisionId: decision.decisionId,
          status: "expired",
          statusReason: "Decision validity deadline passed before submission.",
        });
        this.appendDecisionEvent(task, "decision_expired", expired);
        invalidateDecisionNotificationsForDecision(
          this.store,
          expired.decisionId,
          "decision_expired",
          new Date(nowMs).toISOString(),
          { isolateOutboxWriteError: true },
        );
        return {
          accepted: false,
          idempotent: false,
          failureCode: "decision_expired",
          reason: `Decision ${decision.decisionId} expired at ${decision.expiresAt}; no automatic approval was applied.`,
          decision: expired,
          task,
          resultingRequirementVersion: null,
        };
      }
      if (
        task.currentRequirementVersion !== decision.requirementVersion ||
        task.status !== "waiting_decision"
      ) {
        return reject(
          "decision_stale",
          `Decision ${decision.decisionId} targets requirement v${String(decision.requirementVersion)}, but task is ${task.status} at v${String(task.currentRequirementVersion)}.`,
        );
      }
      const option = decision.options.find((item) => item.option === input.option);
      if (option === undefined) {
        return reject(
          "decision_invalid_option",
          `Option ${input.option} is not valid for decision ${decision.decisionId}.`,
        );
      }
      // Inspect before invalidating R1 evidence or superseding any attempts. A
      // decision is not proof that the former execution has exited.
      const recovery = this.inspectRecovery(task.taskId, { readOnly: true });
      if (recovery.verdict !== "waiting_decision" || !recovery.failureCodes.includes("decision_pending")) {
        if (recovery.verdict === "needs_inspection") {
          this.markNeedsInspection(task.taskId, recovery.summary, recovery.failureCodes[0] ?? "unknown_process_state");
        }
        return reject(
          recovery.verdict === "blocked_active_writer" ? "recovery_active_writer" : "recovery_needs_inspection",
          recovery.summary,
        );
      }
      const requestEvent = this.store
        .listEvents(task.taskId)
        .findLast(
          (ev) =>
            ev.eventType === "decision_requested" &&
            ev.processingResult === "applied" &&
            ev.payload["decisionId"] === decision.decisionId,
        );
      const expectedRequestDigest = decisionRequestDigest(decision);
      if (
        requestEvent === undefined ||
        !validDecisionBindings(this, task, decision, requestEvent)
      ) {
        const anomalyReason = "Decision binding, candidate, verification plan, sealed evidence, or request digest is inconsistent.";
        this.markNeedsInspection(task.taskId, anomalyReason, "decision_state_invalid");
        return reject("recovery_needs_inspection", anomalyReason);
      }
      const nowIso = new Date(nowMs).toISOString();
      let resultingRequirementVersion: number | null = task.currentRequirementVersion;
      let updatedTask = task;
      let continuationNodeId: string | null = null;
      let continuationAttemptNo: number | null = null;
      const change = option.requirementChange;
      if (change !== undefined) {
        const currentReq = this.store.getRequirementVersion(task.taskId, task.currentRequirementVersion);
        if (currentReq === null) {
          this.markNeedsInspection(task.taskId, "Current requirement version is missing.", "evidence_missing");
          return reject("recovery_needs_inspection", "Current requirement version is missing.");
        }
        const alreadySuffixed = currentReq.rawRequirement.includes(`[人工裁决 ${decision.decisionId}]`);
        const nextRaw = alreadySuffixed
          ? currentReq.rawRequirement
          : `${currentReq.rawRequirement}${change.rawRequirementSuffix}`;
        const created = this.base.createNewRequirementVersion({
          sourceDecisionId: decision.decisionId,
          taskId: task.taskId,
          rawRequirement: nextRaw,
          frozenRequirementSummary: change.frozenRequirementSummary,
          acceptanceCriteria: change.acceptanceCriteria,
          reason: change.reason,
        });
        updatedTask = created.task;
        resultingRequirementVersion = created.requirementVersion.version;
        this.store.appendEvent({
          taskId: task.taskId,
          requirementVersion: decision.requirementVersion,
          nodeId: decision.nodeId,
          attemptId: decision.attemptId,
          candidateId: decision.candidateId,
          eventType: "requirement_superseded",
          businessDedupKey: `v02c:decision-requirement-change:${decision.decisionId}`,
          processingResult: "applied",
          payload: {
            decisionId: decision.decisionId,
            chosenOption: option.option,
            previousVersion: decision.requirementVersion,
            newVersion: resultingRequirementVersion,
            invalidatedEvidenceCount: this.store
              .listEvidences(task.taskId)
              .filter((ev) => ev.requirementVersion === decision.requirementVersion && !ev.valid).length,
          },
          createdAt: nowIso,
        });
      } else {
        const linkedNode = decision.nodeId !== null ? this.store.getNode(decision.nodeId) : null;
        const reviewCandidate =
          linkedNode !== null && linkedNode.nodeType === "review" && decision.candidateId !== null
            ? this.store.getCandidate(decision.candidateId)
            : null;
        const reviewPlanVersion = linkedNode?.verificationPlanVersion ?? null;
        if (linkedNode !== null && linkedNode.nodeType === "review") {
          const reviewVerifyMatch =
            reviewCandidate !== null && reviewPlanVersion !== null
              ? findCompletedVerifyForReview(
                  this.store,
                  this.store.listNodes(task.taskId),
                  this.store.listEvidences(task.taskId),
                  this.evidenceBaseDir,
                  {
                    taskId: task.taskId,
                    requirementVersion: task.currentRequirementVersion,
                    candidateId: reviewCandidate.candidateId,
                    candidateDigest: reviewCandidate.candidateDigest,
                    verificationPlanVersion: reviewPlanVersion,
                  },
                )
              : null;
          if (
            reviewCandidate === null ||
            reviewCandidate.status !== "sealed" ||
            reviewPlanVersion === null ||
            linkedNode.candidateDigest !== reviewCandidate.candidateDigest ||
            reviewVerifyMatch === null
          ) {
            const anomalyReason =
              "Review decision failed pre-continuation cross-verification of candidate digest/status, verification plan, or sealed verification evidence.";
            this.markNeedsInspection(task.taskId, anomalyReason, "decision_state_invalid");
            return reject("recovery_needs_inspection", anomalyReason);
          }
        } else if (
          linkedNode !== null &&
          (linkedNode.nodeType === "design" || linkedNode.nodeType === "test_plan" || linkedNode.nodeType === "develop") &&
          linkedNode.status !== "blocked"
        ) {
          const anomalyReason = `Decision original node ${linkedNode.nodeId} is ${linkedNode.status}, expected blocked.`;
          this.markNeedsInspection(task.taskId, anomalyReason, "decision_state_invalid");
          return reject("recovery_needs_inspection", anomalyReason);
        }
        if (!canTransitionTask(task.status, "running")) {
          return reject(
            "invalid_state_transition",
            `Task ${task.taskId} cannot move from ${task.status} to running after decision.`,
          );
        }
        updatedTask = this.store.updateTask({
          taskId: task.taskId,
          expectedStateVersion: task.stateVersion,
          status: "running",
          statusReason: `Human decision ${decision.decisionId} accepted; ready for resume.`,
          failureCode: null,
          updatedAt: nowIso,
        });
        this.store.appendEvent({
          taskId: task.taskId,
          requirementVersion: task.currentRequirementVersion,
          eventType: "task_status_changed",
          processingResult: "applied",
          payload: { from: task.status, to: "running", decisionId: decision.decisionId },
          createdAt: nowIso,
        });
        if (linkedNode !== null) {
          if (
            (linkedNode.nodeType === "design" || linkedNode.nodeType === "test_plan" || linkedNode.nodeType === "develop") &&
            linkedNode.status === "blocked"
          ) {
            this.store.updateNode({
              nodeId: linkedNode.nodeId,
              status: "ready",
              activeAttemptId: null,
              failureCode: null,
              resultSummary: `Unlocked by decision ${decision.decisionId} (${option.option}); continuing unfinished ${linkedNode.nodeType} stage.`,
              updatedAt: nowIso,
            });
            continuationNodeId = linkedNode.nodeId;
            continuationAttemptNo = linkedNode.latestAttemptNo + 1;
          } else if (linkedNode.nodeType === "review" && reviewCandidate !== null && reviewPlanVersion !== null) {
            const nextReview = this.dispatchReview({
              taskId: task.taskId,
              requirementVersion: task.currentRequirementVersion,
              candidate: reviewCandidate,
              planVersion: reviewPlanVersion,
            });
            continuationNodeId = nextReview.nodeId;
            continuationAttemptNo = nextReview.latestAttemptNo + 1;
          }
        }
      }
      const resolved = this.store.updateV02CDecision({
        decisionId: decision.decisionId,
        status: "resolved",
        resolvedAt: nowIso,
        chosenOption: option.option,
        userNote: normalizedNote,
        finalDecisionSummary: `${option.label} — ${option.impact}`,
        resultingRequirementVersion,
        statusReason: "Locally adjudicated by human; no automatic approval outside the offered options.",
      });
      this.appendDecisionEvent(updatedTask, "decision_resolved", resolved, {
        effectiveAt: nowIso,
        requestDigest: expectedRequestDigest,
        requirementVersion: resolved.requirementVersion,
        resultingRequirementVersion,
        option: option.option,
        userNote: normalizedNote,
        requirementUpgraded: change !== undefined,
        continuationNodeId,
        continuationAttemptNo,
        changeReason: change?.reason ?? null,
      });
      invalidateDecisionNotificationsForDecision(
        this.store,
        resolved.decisionId,
        "decision_resolved",
        nowIso,
        { isolateOutboxWriteError: true },
      );
      return {
        accepted: true,
        idempotent: false,
        failureCode: null,
        reason: change === undefined
          ? `Decision ${decision.decisionId} resolved with option ${option.option}; task may resume.`
          : `Decision ${decision.decisionId} resolved with option ${option.option}; requirement advanced to v${String(resultingRequirementVersion)} and prior-version evidence was invalidated.`,
        decision: resolved,
        task: this.store.getTask(task.taskId),
        resultingRequirementVersion,
      };
    });
  }

  cancelTask(taskId: string, reason: string, workspaceLeaseToken?: string | null): CancelTaskResult {
    return this.store.runInTransaction<CancelTaskResult>(() => {
      const now = this.nowIso();
      this.assertWriter(taskId, workspaceLeaseToken ?? this.writerToken());
      const taskBefore = this.store.getTask(taskId);
      if (taskBefore === null || taskBefore.status === "cancelled") {
        return this.base.cancelTask(taskId, reason, workspaceLeaseToken);
      }
      const cancelPendingDecisions = (): void => {
        const pending = this.store
          .listV02CDecisions(taskId)
          .filter((item) => item.status === "pending");
        for (const decision of pending) {
          this.store.updateV02CDecision({
            decisionId: decision.decisionId,
            status: "cancelled",
            resolvedAt: now,
            statusReason: reason,
          });
          invalidateDecisionNotificationsForDecision(
            this.store,
            decision.decisionId,
            "decision_cancelled",
            now,
            { isolateOutboxWriteError: true },
          );
        }
        invalidateDecisionNotificationsForTask(
          this.store,
          taskId,
          "decision_cancelled",
          now,
          { isolateOutboxWriteError: true },
        );
      };
      if (taskBefore.status === "waiting_decision") {
        const attempts = this.store.listAttempts(taskId);
        const hasUnconfirmedOrRunningAttempt = attempts.some(
          (att) => att.status === "running" || hasUnconfirmedExit(att),
        );
        const lease = this.store.getWorkspaceLease(taskBefore.workspaceKey);
        const hasActiveOrBlockedLease =
          lease !== null && lease.taskId === taskId && lease.status !== "waiting_decision";
        if (!hasUnconfirmedOrRunningAttempt && !hasActiveOrBlockedLease) {
          cancelPendingDecisions();
          const cancelledTask = this.setTaskStatus(taskId, "cancelled", reason, "cancelled");
          if (lease !== null && lease.taskId === taskId && lease.status === "waiting_decision") {
            this.store.releaseWorkspaceLease(taskBefore.workspaceKey, lease.leaseToken);
          }
          return {
            cancelled: true,
            alreadyCancelled: false,
            cancellationRequested: true,
            cancellationState: "cancelled",
            activeHolderPid: null,
            task: cancelledTask,
            reason,
            preservedEvidenceCount: this.store.listEvidences(taskId).length,
          };
        }
      }
      const result = this.base.cancelTask(taskId, reason, workspaceLeaseToken);
      if (result.cancellationRequested) {
        cancelPendingDecisions();
      }
      const lease = this.store.getWorkspaceLease(this.store.getTask(taskId)?.workspaceKey ?? DEFAULT_WORKSPACE_KEY);
      if (lease !== null && lease.taskId === taskId && lease.status === "waiting_decision" && result.cancelled) {
        this.store.releaseWorkspaceLease(lease.workspaceKey, lease.leaseToken);
      }
      return result;
    });
  }

  startAttempt(input: V02CStartAttemptInput): V02CStartAttemptResult {
    return this.store.runInTransaction<V02CStartAttemptResult>(() => {
      const task = this.store.getTask(input.taskId);
      const node = this.store.getNode(input.nodeId);
      if (task === null || node === null || node.taskId !== task.taskId) {
        return { started: false, failureCode: "invalid_state_transition", reason: "Task or node not found.", quotaDenied: false };
      }
      if (task.status === "cancelled" || task.status === "cancelling") {
        return { started: false, failureCode: "task_cancelled", reason: `Task ${task.taskId} is ${task.status}.`, quotaDenied: false };
      }
      if (task.status !== "queued" && task.status !== "running" && task.status !== "waiting_decision") {
        return { started: false, failureCode: "invalid_state_transition", reason: `Task ${task.taskId} is ${task.status}.`, quotaDenied: false };
      }
      if (task.status === "waiting_decision") {
        return { started: false, failureCode: "decision_pending", reason: `Task ${task.taskId} is waiting_decision; no model or verifier may start.`, quotaDenied: false };
      }
      if (node.status !== "ready" || node.activeAttemptId !== null) {
        return { started: false, failureCode: "invalid_state_transition", reason: `Node ${node.nodeId} is ${node.status}, expected ready.`, quotaDenied: false };
      }
      if (node.requirementVersion !== task.currentRequirementVersion) {
        return { started: false, failureCode: "stale_requirement_version", reason: `Node ${node.nodeId} targets stale requirement v${String(node.requirementVersion)}.`, quotaDenied: false };
      }
      for (const dep of this.store.listDependenciesForNode(node.nodeId)) {
        const upstream = this.store.getNode(dep.dependsOnNodeId);
        if (upstream === null || upstream.status !== dep.requiredStatus) {
          return { started: false, failureCode: "dependencies_incomplete", reason: `Node ${node.nodeId} dependency ${dep.dependsOnNodeId} is ${upstream?.status ?? "missing"}, expected ${dep.requiredStatus}.`, quotaDenied: false };
        }
      }
      const lease = this.store.getWorkspaceLease(task.workspaceKey);
      if (!ownsWorkspaceLease(lease, task.taskId, input.workspaceLeaseToken)) {
        return { started: false, failureCode: "writer_lease_busy", reason: `Workspace ${task.workspaceKey} is not held by task ${task.taskId} under the supplied token.`, quotaDenied: false };
      }
      if (node.nodeType === "develop") {
        const owner = repositoryWriterConflict(this.store, task);
        if (owner !== null) {
          return { started: false, failureCode: "writer_lease_busy", reason: `Repository reserved by ${owner}.`, quotaDenied: false };
        }
      }
      const inspection = this.inspectRecovery(task.taskId, { readOnly: true, allowedLeaseToken: input.workspaceLeaseToken });
      if (!inspection.canResume) {
        const failureCode = inspection.failureCodes[0] ?? "recovery_needs_inspection";
        if (inspection.verdict === "needs_inspection") this.markNeedsInspection(task.taskId, inspection.summary, failureCode);
        return { started: false, failureCode, reason: inspection.summary, quotaDenied: false };
      }
      const policy = this.getPolicy(task.taskId);
      const roleMaxLaunches = storedRoleLaunchLimits(task);
      const charges = this.store.listV02CUsage(task.taskId);
      const usage = summarizeV02CUsage(
        charges,
        limitsFromPolicy(policy),
        roleMaxLaunches,
        policy,
      );
      const attemptNo = node.latestAttemptNo + 1;
      const category = node.role === "verifier" ? "programmatic_verify" : "role_start";
      const previousProgrammatic = charges.filter((entry) => entry.nodeId === node.nodeId && entry.category === "programmatic_verify").length;
      const safeRetry = category === "programmatic_verify" && previousProgrammatic > 0;
      const continuation =
        category === "role_start"
          ? findAuthorizedDecisionContinuation(
              this.store,
              task,
              node,
              attemptNo,
              this.store.listNodes(task.taskId),
              this.store.listAttempts(task.taskId),
              this.store.listV02CDecisions(task.taskId),
              this.store.listEvents(task.taskId),
            )
          : null;
      const continuationDecisionId = continuation?.decision.decisionId ?? null;
      // Only offline mock logical continuation waives a role_start unit.
      // External CLI launches (fake_cli / real_cli) spawn a new process and MUST obey role and total launch limits.
      const decisionContinuation = continuationDecisionId !== null && input.executionMode === "mock";
      const budgetPolicy = budgetPolicyFromTaskPolicy(policy);
      const estimatedReserveCostUsd =
        category === "role_start" && !decisionContinuation
          ? (input.estimatedReserveCostUsd ?? policy.estimatedAttemptCostUsd ?? null)
          : null;
      const denial = checkV02CDispatchQuota({
        category,
        usage,
        ...(category === "role_start" ? { role: node.role } : {}),
        ...(category === "role_start" && node.role !== "verifier" && roleMaxLaunches?.[node.role] !== undefined
          ? { roleLimit: roleMaxLaunches[node.role] }
          : {}),
        logicalRound: node.round,
        safeRetry,
        decisionContinuation,
        budgetPolicy,
        legacyPreV04CPolicy: policy.legacyPreV04CPolicy === true,
        offlineFixture: (input.executionMode === "mock" || input.executionMode === "programmatic") &&
          isV02COfflineFixture(task.configSnapshot),
        estimatedReserveCostUsd,
      });
      if (denial !== null) {
        const nowIso = this.nowIso();
        this.store.appendEvent({
          taskId: task.taskId,
          requirementVersion: task.currentRequirementVersion,
          nodeId: node.nodeId,
          round: node.round,
          eventType: "execution_limit_reached",
          processingResult: "applied",
          payload: {
            stage: "pre_dispatch",
            failureCode: denial.failureCode,
            reason: denial.reason,
            usage,
          },
          createdAt: nowIso,
        });
        return { started: false, failureCode: denial.failureCode, reason: denial.reason, quotaDenied: true };
      }
      const nowMs = this.nowMs();
      const nowIso = new Date(nowMs).toISOString();
      let currentTask = task;
      if (task.status !== "running") {
        if (!canTransitionTask(task.status, "running")) {
          return { started: false, failureCode: "invalid_state_transition", reason: `Task cannot transition ${task.status} -> running.`, quotaDenied: false };
        }
        currentTask = this.store.updateTask({
          taskId: task.taskId,
          expectedStateVersion: task.stateVersion,
          status: "running",
          statusReason: `Dispatching ${node.nodeKey} attempt ${String(attemptNo)}.`,
          failureCode: null,
          updatedAt: nowIso,
        });
        this.store.appendEvent({
          taskId: task.taskId,
          requirementVersion: task.currentRequirementVersion,
          eventType: "task_status_changed",
          processingResult: "applied",
          payload: { from: task.status, to: "running", nodeId: node.nodeId },
          createdAt: nowIso,
        });
      }
      const attemptId = makeId(category === "programmatic_verify" ? "att-v02c-verify" : "att-v02c", nowMs);
      const leaseToken = `lease-${randomUUID()}`;
      const attempt = this.store.insertAttempt({
        attemptId,
        taskId: task.taskId,
        nodeId: node.nodeId,
        attemptNo,
        requirementVersion: node.requirementVersion,
        round: node.round,
        role: node.role,
        executorKind: input.executorKind,
        executionMode: input.executionMode,
        leaseToken,
        holderPid: process.pid,
        childPid: null,
        leaseExpiresAt: new Date(Date.now() + Math.max(policy.maxStageMs + 60_000, 15 * 60_000)).toISOString(),
        leaseStatus: "active",
        inputVersion: node.inputVersion,
        status: "running",
        startedAt: nowIso,
      });
      const updatedNode = this.store.updateNode({
        nodeId: node.nodeId,
        status: "running",
        latestAttemptNo: attemptNo,
        activeAttemptId: attemptId,
        failureCode: null,
        updatedAt: nowIso,
      });
      this.store.updateWorkspaceLease({
        workspaceKey: task.workspaceKey,
        leaseToken: input.workspaceLeaseToken,
        nodeId: node.nodeId,
        attemptId,
        childPid: null,
        status: "active",
        reason: `Executing ${node.nodeKey} attempt ${String(attemptNo)}.`,
      });
      const initialRequestedModel =
        input.requestedModel !== undefined
          ? input.requestedModel
          : category === "role_start"
            ? (storedRoleRequestedModel(task, node.role) ?? (input.executionMode === "mock" ? MOCK_TELEMETRY.requestedModel : null))
            : null;
      const initialCliLaunches =
        category === "programmatic_verify" || input.executionMode === "mock"
          ? 0
          : 1;
      const initialBillingMode =
        input.billingMode !== undefined
          ? input.billingMode
          : category === "programmatic_verify" || input.executionMode === "mock"
            ? "not_applicable"
            : null;
      const reservation = this.store.insertV02CUsageLedger({
        quotaKey: `attempt:${attemptId}`,
        taskId: task.taskId,
        nodeId: node.nodeId,
        attemptId,
        role: node.role,
        category,
        units: decisionContinuation ? 0 : 1,
        cliLaunches: initialCliLaunches,
        modelApiRequests: input.executionMode === "real_cli" ? null : 0,
        safeRetry,
        logicalRound: node.round,
        requestedModel: initialRequestedModel,
        modelVerificationStatus:
          category === "programmatic_verify"
            ? "not_applicable"
            : input.executionMode === "mock"
              ? "simulated_unverified"
              : null,
        usageSource: category === "programmatic_verify" || input.executionMode === "mock" ? "not_applicable" : null,
        billingMode: initialBillingMode,
        costSource: category === "programmatic_verify" ? "not_applicable" : input.executionMode === "mock" ? "unknown" : null,
        reservedCostUsd: estimatedReserveCostUsd,
        settlementStatus: "reserved",
        startedAt: nowIso,
        createdAt: nowIso,
      });
      this.store.appendEvent({
        taskId: task.taskId,
        requirementVersion: node.requirementVersion,
        nodeId: node.nodeId,
        round: node.round,
        attemptId,
        attemptNo,
        leaseToken,
        candidateId: node.candidateId,
        businessDedupKey: `v02c:start:${attemptId}`,
        eventType: safeRetry ? "safe_retry_scheduled" : "attempt_started",
        processingResult: "applied",
        payload: {
          nodeKey: node.nodeKey,
          nodeType: node.nodeType,
          role: node.role,
          executorKind: input.executorKind,
          executionMode: input.executionMode,
          workspaceLeaseDigest: sha256(input.workspaceLeaseToken),
          quotaCategory: category,
          reservationDigest: computeBufferSha256(JSON.stringify(reservation)),
          safeRetry,
          decisionContinuation,
          ...(continuationDecisionId !== null ? { continuationDecisionId } : {}),
          modelApiRequests: input.executionMode === "real_cli" ? null : 0,
          reservedCostUsd: estimatedReserveCostUsd,
        },
        createdAt: nowIso,
      });
      return { started: true, task: currentTask, node: updatedNode, attempt };
    });
  }

  private assertCommitContext(input: {
    readonly taskId: string;
    readonly nodeId: string;
    readonly attemptId: string;
    readonly leaseToken: string;
    readonly expectedNodeType: NodeType;
    readonly allowCancellingForUnconfirmed?: boolean;
  }): {
    readonly task: TaskRecord;
    readonly node: ExecutionNodeRecord;
    readonly attempt: ExecutionAttemptRecord;
  } {
    const task = this.store.getTask(input.taskId);
    const node = this.store.getNode(input.nodeId);
    const attempt = this.store.getAttempt(input.attemptId);
    if (task === null || task.workflowMode !== "four_role_v02c") {
      throw new Error("Completion rejected: invalid V02-C task context.");
    }
    const taskStatusAllowed =
      task.status === "running" ||
      (input.allowCancellingForUnconfirmed === true && task.status === "cancelling");
    if (!taskStatusAllowed) {
      throw new Error(
        `Completion rejected: task ${task.taskId} is ${task.status}, expected running${input.allowCancellingForUnconfirmed === true ? " or cancelling for unconfirmed exit" : ""}.`,
      );
    }
    if (node === null || node.taskId !== task.taskId || node.nodeType !== input.expectedNodeType) {
      throw new Error(`Completion rejected: node ${input.nodeId} is not a ${input.expectedNodeType} node of task ${task.taskId}.`);
    }
    if (attempt === null || attempt.taskId !== task.taskId || attempt.nodeId !== node.nodeId) {
      throw new Error(`Completion rejected: attempt ${input.attemptId} is not bound to node ${node.nodeId}.`);
    }
    if (
      node.status !== "running" ||
      node.activeAttemptId !== attempt.attemptId ||
      attempt.status !== "running" ||
      attempt.leaseStatus !== "active" ||
      attempt.leaseToken !== input.leaseToken ||
      attempt.attemptNo !== node.latestAttemptNo
    ) {
      throw new Error(`Completion rejected: attempt ${attempt.attemptId} is stale, inactive, or lease token mismatch.`);
    }
    if (
      task.currentRequirementVersion !== node.requirementVersion ||
      node.requirementVersion !== attempt.requirementVersion ||
      node.round !== attempt.round
    ) {
      throw new Error("Completion rejected: task, node, attempt requirement version or round mismatch.");
    }
    if (!ownsAttemptLease(this.store, this.store.getWorkspaceLease(task.workspaceKey), attempt)) {
      throw new Error("Completion rejected: active workspace lease is not held by this attempt.");
    }
    return { task, node, attempt };
  }

  private verifyCompletionFileOrThrow(relPath: string, expectedSha256: string, label: string): void {
    const abs = resolveEvidencePath(this.evidenceBaseDir, relPath);
    if (!existsSync(abs)) {
      throw new Error(`Completion rejected: ${label} evidence file is missing (${relPath}).`);
    }
    const actual = computeFileSha256Sync(abs);
    if (actual === null || actual !== expectedSha256) {
      throw new Error(`Completion rejected: ${label} evidence digest mismatch (${relPath}).`);
    }
  }

  resolveReworkHandoff(
    taskId: string,
    requirementVersion: number,
    round: number,
  ): V02BMinimalFailureHandoff | null {
    if (round <= 1) return null;
    const prior = this.store
      .listV02CFailureObservations(taskId, requirementVersion)
      .filter((item) => item.developerRound === round - 1)
      .at(-1);
    if (prior === undefined) {
      // A green verifier may still be followed by a reviewer rejection. Never invent
      // a failed program assertion for that path: bind the handoff to the sealed review.
      const rejection = this.store.listV02CDisagreements(taskId).find(item =>
        item.requirementVersion === requirementVersion && item.round === round - 1 &&
        item.category === "implementation_defect" && item.nextAction === "rework_developer_if_quota_allows");
      const candidate = rejection?.candidateId ? this.store.getCandidate(rejection.candidateId) : null;
      const review = this.store.listEvidences(taskId).find(ev =>
        ev.valid && ev.evidenceType === "review_report" && ev.requirementVersion === requirementVersion &&
        ev.attemptId === rejection?.attemptId && ev.nodeId === rejection?.nodeId &&
        ev.candidateId === candidate?.candidateId && ev.candidateDigest === candidate?.candidateDigest &&
        ev.summary["disposition"] === "implementation_defect");
      if (!rejection || !candidate || candidate.round !== round - 1 || !review?.verificationPlanVersion ||
          !evidenceDiskOk(this.evidenceBaseDir, review)) throw new Error("Missing or changed reviewer rejection.");
      const parsed = readJsonRecordSync(this.evidenceBaseDir, review.filePath);
      if (!parsed.ok || parsed.record["candidateDigest"] !== candidate.candidateDigest ||
          parsed.record["summary"] !== rejection.reason || parsed.record["deliveryEligible"] !== false ||
          parsed.record["verificationPlanVersion"] !== review.verificationPlanVersion ||
          !rejection.criterionIds.length) throw new Error("Reviewer handoff binding mismatch.");
      return {
        previousCandidateId: candidate.candidateId, previousCandidateDigest: candidate.candidateDigest,
        previousRound: candidate.round, verificationPlanVersion: review.verificationPlanVersion,
        failedCriteria: rejection.criterionIds, minimalRepro: "Independent review: " + rejection.criterionIds.join(", "),
        expected: "Meet the frozen acceptance criteria", actual: rejection.reason,
        evidenceRefs: [review.filePath], includesTestSourceCode: false,
      };
    }
    const priorCandidate = this.store.getCandidate(prior.candidateId);
    if (priorCandidate === null) {
      throw new Error("Completion rejected: prior failed candidate is missing for rework handoff validation.");
    }
    const evidence = this.store
      .listEvidences(taskId)
      .find(
        (item) =>
          item.valid &&
          item.evidenceType === "verification_report" &&
          item.nodeId === prior.verificationNodeId &&
          item.attemptId === prior.verificationAttemptId,
      );
    if (evidence === undefined || !evidenceDiskOk(this.evidenceBaseDir, evidence)) {
      throw new Error("Completion rejected: prior failed verification evidence is missing or tampered.");
    }
    const parsed = readJsonRecordSync(this.evidenceBaseDir, evidence.filePath);
    if (!parsed.ok) throw new Error(`Completion rejected: ${parsed.reason}`);
    const checked = validateV02BMinimalFailureHandoff(
      parsed.record["minimalFailureHandoff"],
      priorCandidate,
      prior.verificationPlanVersion,
      evidence.filePath,
    );
    if (!checked.ok || checked.handoff === undefined) {
      throw new Error(`Completion rejected: ${checked.ok ? "prior minimal handoff is missing" : checked.reason}`);
    }
    return checked.handoff;
  }

  private finishAttemptInternal(input: V02CFinishAttemptInput): V02CFinishAttemptResult {
    const task = this.store.getTask(input.taskId);
    const node = this.store.getNode(input.nodeId);
    const attempt = this.store.getAttempt(input.attemptId);
    if (task === null || node === null || attempt === null) {
      throw new Error(`Cannot finish missing V02-C attempt ${input.attemptId}.`);
    }
    if (attempt.nodeId !== node.nodeId || attempt.taskId !== task.taskId || attempt.status !== "running") {
      throw new Error(`Attempt ${input.attemptId} is not the active running attempt for ${node.nodeId}.`);
    }
    if (node.activeAttemptId !== attempt.attemptId || attempt.leaseToken !== input.leaseToken ||
        node.latestAttemptNo !== attempt.attemptNo || node.requirementVersion !== task.currentRequirementVersion ||
        attempt.requirementVersion !== task.currentRequirementVersion || node.round !== attempt.round ||
        !ownsAttemptLease(this.store, this.store.getWorkspaceLease(task.workspaceKey), attempt)) {
      throw new Error(`Stale lease or active attempt mismatch while finishing ${input.attemptId}.`);
    }
    // Keep the check and the settlement inside the same writer transaction.
    const history = auditUsageHistory(this, task);
    if (!history.valid || !history.starts.get(attempt.attemptId)?.payload["reservationDigest"]) {
      throw new BudgetLedgerMismatchError();
    }
    const nowMs = this.nowMs();
    const nowIso = new Date(nowMs).toISOString();
    const nodeStatus =
      input.outcome === "completed"
        ? "completed"
        : input.outcome === "blocked"
          ? "blocked"
          : input.outcome === "cancelled"
            ? "cancelled"
            : input.outcome === "unconfirmed_exit"
              ? "needs_inspection"
              : node.nodeType === "verify" && input.failureCode === "assertion_failed"
                ? "completed"
                : "failed";
    const leaseStatus = input.outcome === "unconfirmed_exit" ? "unconfirmed_exit" : "released";
    let candidate: CandidateRecord | null = null;
    if (input.candidate !== undefined) {
      candidate = this.store.insertCandidate({
        candidateId: input.candidate.candidateId,
        taskId: task.taskId,
        requirementVersion: node.requirementVersion,
        round: node.round,
        nodeId: node.nodeId,
        attemptId: attempt.attemptId,
        sourceRunId: input.candidate.sourceRunId,
        candidateDigest: input.candidate.candidateDigest,
        candidateDigestVersion: input.candidate.candidateDigestVersion,
        diffSha256: input.candidate.diffSha256,
        snapshotSha256: input.candidate.snapshotSha256,
        changedFiles: input.candidate.changedFiles,
        diffPath: input.candidate.diffPath,
        reportPath: input.candidate.reportPath,
        status: "sealed",
        createdAt: nowIso,
        sealedAt: nowIso,
      });
    }
    const participantTelemetry = extractParticipantTelemetry(attempt);
    const explicitTelemetry = input.telemetry;
    const fallbackRequestedModel =
      node.role === "verifier"
        ? null
        : storedRoleRequestedModel(task, node.role);
    const resolvedCliVersion = explicitTelemetry?.cliVersion ?? participantTelemetry?.cliVersion ?? undefined;
    const resolvedRequestedModel =
      explicitTelemetry?.requestedModel !== undefined
        ? (explicitTelemetry.requestedModel === MOCK_TELEMETRY.requestedModel && fallbackRequestedModel !== null
            ? fallbackRequestedModel
            : explicitTelemetry.requestedModel)
        : participantTelemetry?.requestedModel !== undefined
          ? participantTelemetry.requestedModel
          : attempt.requestedModel ?? fallbackRequestedModel ?? undefined;
    const resolvedReturnedModel =
      explicitTelemetry?.returnedModel !== undefined
        ? explicitTelemetry.returnedModel
        : participantTelemetry?.returnedModel ?? undefined;
    const resolvedVerifiedUpstreamModel =
      explicitTelemetry?.verifiedUpstreamModel !== undefined
        ? explicitTelemetry.verifiedUpstreamModel
        : participantTelemetry?.verifiedUpstreamModel ?? undefined;
    const resolvedModelVerificationStatus =
      explicitTelemetry?.modelVerificationStatus !== undefined
        ? explicitTelemetry.modelVerificationStatus
        : participantTelemetry?.modelVerificationStatus ?? undefined;
    const resolvedUsageSource =
      explicitTelemetry?.usageSource !== undefined
        ? explicitTelemetry.usageSource
        : participantTelemetry?.usageSource ?? undefined;
    const resolvedBillingMode =
      explicitTelemetry?.billingMode !== undefined
        ? explicitTelemetry.billingMode
        : participantTelemetry?.billingMode ?? undefined;
    const resolvedCliLaunchCount =
      explicitTelemetry?.cliLaunchCount !== undefined
        ? explicitTelemetry.cliLaunchCount
        : participantTelemetry?.cliLaunchCount ?? undefined;
    const resolvedModelApiRequests =
      explicitTelemetry?.modelApiRequests !== undefined
        ? explicitTelemetry.modelApiRequests
        : participantTelemetry?.modelApiRequests ?? undefined;
    const resolvedInputTokens =
      explicitTelemetry?.inputTokens !== undefined
        ? explicitTelemetry.inputTokens
        : participantTelemetry?.inputTokens ?? undefined;
    const resolvedOutputTokens =
      explicitTelemetry?.outputTokens !== undefined
        ? explicitTelemetry.outputTokens
        : participantTelemetry?.outputTokens ?? undefined;
    const resolvedCacheReadTokens =
      explicitTelemetry?.cacheReadTokens !== undefined
        ? explicitTelemetry.cacheReadTokens
        : participantTelemetry?.cacheReadTokens ?? undefined;
    const resolvedCacheCreationTokens =
      explicitTelemetry?.cacheCreationTokens !== undefined
        ? explicitTelemetry.cacheCreationTokens
        : participantTelemetry?.cacheCreationTokens ?? undefined;
    const resolvedTotalTokens =
      explicitTelemetry?.totalTokens !== undefined
        ? explicitTelemetry.totalTokens
        : participantTelemetry?.totalTokens ?? undefined;
    const resolvedCostSource =
      explicitTelemetry?.costSource !== undefined
        ? explicitTelemetry.costSource
        : participantTelemetry?.costSource ?? undefined;
    const resolvedCostUsd =
      explicitTelemetry?.costUsd !== undefined
        ? explicitTelemetry.costUsd
        : participantTelemetry?.costUsd ?? undefined;
    const canReleaseReservation =
      ((input.outcome === "cancelled" && explicitTelemetry?.releaseReservation === true) ||
        ((input.outcome === "timed_out" || input.outcome === "failed") && input.confirmedNotStarted === true)) &&
      (attempt.cliLaunchCount === null || attempt.cliLaunchCount === 0) &&
      (resolvedModelApiRequests == null || resolvedModelApiRequests === 0) &&
      input.exitConfirmed === true &&
      input.artifactSealed === false &&
      attempt.childPid === null &&
      (resolvedCliLaunchCount === undefined || resolvedCliLaunchCount === 0);
    const keepReservation = input.outcome === "unconfirmed_exit" || input.exitConfirmed !== true;
    const effectiveCliLaunchCount = canReleaseReservation ? 0 : resolvedCliLaunchCount;
    const effectiveModelApiRequests = canReleaseReservation ? 0 : resolvedModelApiRequests;
    const verifiedCostUsd =
      !canReleaseReservation &&
      !keepReservation &&
      resolvedCostUsd !== undefined &&
      resolvedCostUsd !== null &&
      Number.isFinite(resolvedCostUsd) &&
      resolvedCostUsd >= 0 &&
      isTrustedVerifiableCostSource(resolvedCostSource ?? null)
        ? roundUsd(resolvedCostUsd)
        : null;
    const updatedAttempt = this.store.updateAttempt({
      attemptId: attempt.attemptId,
      status: input.outcome,
      leaseStatus,
      completionFingerprint: `v02c:${attempt.attemptId}:${input.outcome}`,
      exitConfirmed: input.exitConfirmed,
      artifactSealed: input.artifactSealed,
      failureCode: input.failureCode ?? null,
      errorSummary: input.errorSummary ?? input.resultSummary ?? null,
      finishedAt: nowIso,
      ...(resolvedCliVersion !== undefined ? { cliVersion: resolvedCliVersion } : {}),
      ...(resolvedRequestedModel !== undefined ? { requestedModel: resolvedRequestedModel } : {}),
      ...(resolvedReturnedModel !== undefined ? { returnedModel: resolvedReturnedModel } : {}),
      ...(resolvedVerifiedUpstreamModel !== undefined ? { verifiedUpstreamModel: resolvedVerifiedUpstreamModel } : {}),
      ...(resolvedModelVerificationStatus !== undefined ? { modelVerificationStatus: resolvedModelVerificationStatus } : {}),
      ...(resolvedUsageSource !== undefined ? { usageSource: resolvedUsageSource } : {}),
      ...(resolvedBillingMode !== undefined ? { billingMode: resolvedBillingMode } : {}),
      ...(effectiveCliLaunchCount !== undefined ? { cliLaunchCount: effectiveCliLaunchCount } : {}),
      ...(resolvedTotalTokens !== undefined ? { totalTokens: resolvedTotalTokens } : {}),
      costUsd: verifiedCostUsd,
      ...(explicitTelemetry?.artifactRefs !== undefined ? { artifactRefs: { ...attempt.artifactRefs, ...explicitTelemetry.artifactRefs } } : {}),
    });
    const settledLedger = this.store.settleV02CUsage({
      attemptId: attempt.attemptId,
      elapsedMs: input.elapsedMs,
      finishedAt: nowIso,
      ...(canReleaseReservation ? { releaseReservation: true } : {}),
      ...(keepReservation ? { keepReservation: true } : {}),
      ...(effectiveCliLaunchCount !== undefined ? { cliLaunches: effectiveCliLaunchCount } : {}),
      ...(effectiveModelApiRequests !== undefined ? { modelApiRequests: effectiveModelApiRequests } : {}),
      ...(resolvedRequestedModel !== undefined ? { requestedModel: resolvedRequestedModel } : {}),
      ...(resolvedReturnedModel !== undefined ? { returnedModel: resolvedReturnedModel } : {}),
      ...(resolvedVerifiedUpstreamModel !== undefined ? { verifiedUpstreamModel: resolvedVerifiedUpstreamModel } : {}),
      ...(resolvedModelVerificationStatus !== undefined ? { modelVerificationStatus: resolvedModelVerificationStatus } : {}),
      ...(resolvedInputTokens !== undefined ? { inputTokens: resolvedInputTokens } : {}),
      ...(resolvedOutputTokens !== undefined ? { outputTokens: resolvedOutputTokens } : {}),
      ...(resolvedCacheReadTokens !== undefined ? { cacheReadTokens: resolvedCacheReadTokens } : {}),
      ...(resolvedCacheCreationTokens !== undefined ? { cacheCreationTokens: resolvedCacheCreationTokens } : {}),
      ...(resolvedTotalTokens !== undefined ? { totalTokens: resolvedTotalTokens } : {}),
      ...(resolvedUsageSource !== undefined ? { usageSource: resolvedUsageSource } : {}),
      ...(resolvedBillingMode !== undefined ? { billingMode: resolvedBillingMode } : {}),
      ...(resolvedCostSource !== undefined ? { costSource: resolvedCostSource } : {}),
      settledCostUsd: verifiedCostUsd,
    });
    if (!settledLedger.settled || settledLedger.entry === null) throw new BudgetLedgerMismatchError();
    const evidences: EvidenceRecord[] = [];
    for (const evidence of input.evidences ?? []) {
      evidences.push(
        this.store.insertEvidence({
          evidenceId: makeId("ev-v02c", nowMs),
          taskId: task.taskId,
          nodeId: node.nodeId,
          attemptId: attempt.attemptId,
          candidateId: evidence.candidateId ?? candidate?.candidateId ?? node.candidateId ?? null,
          candidateDigest: evidence.candidateDigest ?? candidate?.candidateDigest ?? node.candidateDigest ?? null,
          requirementVersion: evidence.requirementVersion ?? node.requirementVersion,
          verificationPlanVersion: evidence.verificationPlanVersion ?? null,
          evidenceType: evidence.evidenceType,
          contentSha256: evidence.contentSha256,
          filePath: evidence.filePath,
          summary: evidence.summary ?? {},
          valid: true,
          createdAt: nowIso,
        }),
      );
    }
    const updatedNode = this.store.updateNode({
      nodeId: node.nodeId,
      status: nodeStatus,
      activeAttemptId: null,
      candidateId: candidate?.candidateId ?? node.candidateId,
      candidateDigest: candidate?.candidateDigest ?? node.candidateDigest,
      verificationPlanVersion: node.verificationPlanVersion,
      resultSummary: input.resultSummary ?? null,
      failureCode: input.failureCode ?? null,
      updatedAt: nowIso,
    });
    this.store.appendEvent({
      taskId: task.taskId,
      requirementVersion: node.requirementVersion,
      nodeId: node.nodeId,
      round: node.round,
      attemptId: attempt.attemptId,
      attemptNo: attempt.attemptNo,
      leaseToken: attempt.leaseToken,
      candidateId: candidate?.candidateId ?? node.candidateId,
      eventType: input.outcome === "completed" ? "attempt_completed" : "attempt_failed",
      processingResult: "applied",
      payload: {
        nodeType: node.nodeType,
        nodeKey: node.nodeKey,
        outcome: input.outcome,
        failureCode: input.failureCode ?? null,
        exitConfirmed: input.exitConfirmed,
        artifactSealed: input.artifactSealed,
        elapsedMs: Math.max(0, input.elapsedMs),
        evidenceIds: evidences.map((item) => item.evidenceId),
        releaseReservation: canReleaseReservation,
        confirmedNotStarted: canReleaseReservation,
        settlementDigest: computeBufferSha256(JSON.stringify(settledLedger.entry)),
        settledCostUsd: settledLedger.entry.settledCostUsd,
        costSource: settledLedger.entry.costSource,
        settlementStatus: settledLedger.entry.settlementStatus,
        unknownCost: settledLedger.entry.unknownCost,
        cliLaunches: settledLedger.entry.cliLaunches,
      },
      createdAt: nowIso,
    });
    if (!auditUsageHistory(this, task).valid) throw new BudgetLedgerMismatchError();
    let updatedTask = task;
    if (input.outcome === "unconfirmed_exit") {
      const lease = this.store.getWorkspaceLease(task.workspaceKey);
      if (lease !== null && lease.taskId === task.taskId) {
        this.store.forceMarkWorkspaceLeaseBlocked(
          task.workspaceKey,
          `Attempt ${attempt.attemptId} exited without confirmation; writer remains blocked.`,
        );
      }
      if (task.status !== "needs_inspection" && canTransitionTask(task.status, "needs_inspection")) {
        updatedTask = this.store.updateTask({
          taskId: task.taskId,
          expectedStateVersion: task.stateVersion,
          status: "needs_inspection",
          statusReason: input.errorSummary ?? "Attempt exit could not be confirmed; manual inspection required.",
          failureCode: input.failureCode ?? "exit_unconfirmed",
          updatedAt: nowIso,
        });
        this.store.appendEvent({
          taskId: task.taskId,
          requirementVersion: task.currentRequirementVersion,
          nodeId: node.nodeId,
          round: node.round,
          attemptId: attempt.attemptId,
          eventType: "task_status_changed",
          processingResult: "applied",
          payload: { from: task.status, to: "needs_inspection", reason: input.errorSummary ?? "Unconfirmed exit." },
          createdAt: nowIso,
        });
      }
    }
    return { task: updatedTask, node: updatedNode, attempt: updatedAttempt, candidate, evidences };
  }

  abortAttempt(input: Omit<V02CFinishAttemptInput, "evidences" | "candidate">): V02CFinishAttemptResult {
    return this.store.runInTransaction(() => this.finishAttemptInternal(input));
  }

  pauseAttemptForDecision(input: V02CPauseAttemptForDecisionInput): V02CDecisionPauseAction {
    return this.store.runInTransaction<V02CDecisionPauseAction>(() => {
      if (
        input.node.nodeType !== "design" &&
        input.node.nodeType !== "test_plan" &&
        input.node.nodeType !== "develop"
      ) {
        throw new Error(`pauseAttemptForDecision only supports design/test_plan/develop, got ${input.node.nodeType}.`);
      }
      const context = this.assertCommitContext({
        taskId: input.node.taskId,
        nodeId: input.node.nodeId,
        attemptId: input.attempt.attemptId,
        leaseToken: input.attempt.leaseToken,
        expectedNodeType: input.node.nodeType,
      });
      const { task, node, attempt } = context;
      if (input.exitConfirmed !== true) {
        const reason =
          input.errorSummary ??
          `Attempt ${attempt.attemptId} exit was not confirmed before pausing for local human decision; manual inspection required.`;
        this.finishAttemptInternal({
          taskId: task.taskId,
          nodeId: node.nodeId,
          attemptId: attempt.attemptId,
          leaseToken: input.attempt.leaseToken,
          outcome: "unconfirmed_exit",
          failureCode: "exit_unconfirmed",
          errorSummary: reason,
          resultSummary: input.resultSummary ?? reason,
          exitConfirmed: false,
          artifactSealed: false,
          elapsedMs: input.elapsedMs,
        });
        return { kind: "stopped", failureCode: "exit_unconfirmed", reason };
      }
      const priorResolved = this.store
        .listV02CDecisions(task.taskId)
        .find(
          (item) =>
            item.status === "resolved" &&
            item.issueKey === input.issueKey &&
            item.requirementVersion === node.requirementVersion,
        );
      if (priorResolved !== undefined) {
        const reason = `Stage ${node.nodeType} reported recurring ambiguity ${input.issueKey} on requirement v${String(node.requirementVersion)} after decision ${priorResolved.decisionId} (${priorResolved.chosenOption ?? "unknown"}) was already resolved; stopped safely without duplicate todo or infinite continuation.`;
        this.finishAttemptInternal({
          taskId: task.taskId,
          nodeId: node.nodeId,
          attemptId: attempt.attemptId,
          leaseToken: input.attempt.leaseToken,
          outcome: "blocked",
          failureCode: "decision_issue_repeated",
          errorSummary: reason,
          resultSummary: reason,
          exitConfirmed: true,
          artifactSealed: false,
          elapsedMs: input.elapsedMs,
        });
        this.recordDisagreement({
          taskId: task.taskId,
          requirementVersion: node.requirementVersion,
          round: node.round,
          nodeId: node.nodeId,
          attemptId: attempt.attemptId,
          candidateId: node.candidateId,
          candidateDigest: node.candidateDigest,
          category: "acceptance_ambiguity",
          reason,
          ...(input.criterionIds !== undefined ? { criterionIds: input.criterionIds } : {}),
          evidenceRefs: input.evidenceRefs,
          failureSignature: null,
          nextAction: "stop_repeated_decision_issue",
        });
        this.setTaskStatus(task.taskId, "blocked", reason, "decision_issue_repeated");
        return { kind: "stopped", failureCode: "decision_issue_repeated", reason };
      }
      const allEvidences = this.store.listEvidences(task.taskId);
      const evidenceById = new Map(allEvidences.map((ev) => [ev.evidenceId, ev]));
      const evidenceByPath = new Map(allEvidences.map((ev) => [ev.filePath, ev]));
      let anomaly: { readonly code: string; readonly reason: string } | null = null;
      if (node.nodeType === "develop") {
        const refsToCheck = [...input.evidenceRefs, ...(input.requiredEvidenceIds ?? [])];
        for (const ref of refsToCheck) {
          const ev = evidenceById.get(ref) ?? evidenceByPath.get(ref);
          if (
            ev?.evidenceType === "test_plan" ||
            ev?.evidenceType === "independent_cases" ||
            /test-plan|independent-cases/i.test(ref)
          ) {
            anomaly = {
              code: "developer_isolation_violation",
              reason: `Developer decision attempted to reference isolated tester artifact (${ref}); moved to needs_inspection.`,
            };
            break;
          }
        }
      }
      if (anomaly === null) {
        const requiredIds = new Set<string>(input.requiredEvidenceIds ?? []);
        for (const ref of input.evidenceRefs) {
          if (ref.startsWith("ev-") || evidenceById.has(ref)) {
            requiredIds.add(ref);
          } else {
            const byPath = evidenceByPath.get(ref);
            if (byPath !== undefined) requiredIds.add(byPath.evidenceId);
          }
        }
        if (node.nodeType === "test_plan" || node.nodeType === "develop") {
          const designEv = allEvidences
            .filter((ev) => ev.evidenceType === "design_report" && ev.requirementVersion === node.requirementVersion)
            .at(-1);
          if (designEv === undefined || !designEv.valid) {
            anomaly = {
              code: "evidence_missing",
              reason: `Upstream design_report evidence for requirement v${String(node.requirementVersion)} is missing or invalid before pausing ${node.nodeType}.`,
            };
          } else {
            requiredIds.add(designEv.evidenceId);
          }
        }
        if (anomaly === null) {
          for (const evidenceId of requiredIds) {
            const ev = evidenceById.get(evidenceId);
            if (ev === undefined || !ev.valid || ev.requirementVersion !== node.requirementVersion) {
              anomaly = {
                code: "evidence_missing",
                reason: `Referenced evidence ${evidenceId} is missing or invalid before pausing ${node.nodeType}.`,
              };
              break;
            }
            const disk = checkEvidenceDiskIntegrity(this.evidenceBaseDir, ev);
            if (!disk.valid) {
              anomaly = {
                code: disk.exists ? "evidence_digest_mismatch" : "evidence_missing",
                reason: `Evidence ${ev.evidenceId} failed disk integrity check before pausing ${node.nodeType}: ${disk.reason}`,
              };
              break;
            }
          }
        }
      }
      if (anomaly !== null) {
        this.finishAttemptInternal({
          taskId: task.taskId,
          nodeId: node.nodeId,
          attemptId: attempt.attemptId,
          leaseToken: input.attempt.leaseToken,
          outcome: "failed",
          failureCode: anomaly.code,
          errorSummary: anomaly.reason,
          resultSummary: anomaly.reason,
          exitConfirmed: true,
          artifactSealed: false,
          elapsedMs: input.elapsedMs,
        });
        this.setTaskStatus(task.taskId, "needs_inspection", anomaly.reason, anomaly.code);
        return { kind: "stopped", failureCode: anomaly.code, reason: anomaly.reason };
      }
      const sourceRole = expectedSourceRoleForStage(node.nodeType);
      if (sourceRole === null) {
        throw new Error(`Unsupported decision stage: ${node.nodeType}`);
      }
      this.finishAttemptInternal({
        taskId: task.taskId,
        nodeId: node.nodeId,
        attemptId: attempt.attemptId,
        leaseToken: input.attempt.leaseToken,
        outcome: "blocked",
        failureCode: input.failureCode ?? "decision_pending",
        errorSummary: input.errorSummary ?? input.question,
        resultSummary: input.resultSummary ?? input.description,
        exitConfirmed: true,
        artifactSealed: true,
        elapsedMs: input.elapsedMs,
        ...(input.telemetry !== undefined ? { telemetry: input.telemetry } : {}),
      });
      this.recordDisagreement({
        taskId: task.taskId,
        requirementVersion: node.requirementVersion,
        round: node.round,
        nodeId: node.nodeId,
        attemptId: attempt.attemptId,
        candidateId: node.candidateId,
        candidateDigest: node.candidateDigest,
        category: "acceptance_ambiguity",
        reason: input.description,
        ...(input.criterionIds !== undefined ? { criterionIds: input.criterionIds } : {}),
        evidenceRefs: input.evidenceRefs,
        failureSignature: null,
        nextAction: "waiting_decision",
      });
      const decisionRes = this.requestDecision({
        taskId: task.taskId,
        issueKey: input.issueKey,
        sourceRole,
        stageType: node.nodeType,
        round: node.round,
        nodeId: node.nodeId,
        attemptId: attempt.attemptId,
        requirementVersion: node.requirementVersion,
        candidateId: node.candidateId,
        question: input.question,
        description: input.description,
        options: input.options,
        recommendedOption: input.recommendedOption,
        evidenceRefs: input.evidenceRefs,
      });
      if (!decisionRes.ok || decisionRes.decision === null) {
        throw new Error(
          `Decision pause commit rejected (${decisionRes.failureCode ?? "decision_state_invalid"}): ${decisionRes.reason}`,
        );
      }
      input.beforeCommitHook?.();
      return { kind: "waiting_decision", decision: decisionRes.decision };
    });
  }

  recordUnconfirmedAttemptExit(input: {
    readonly taskId: string;
    readonly nodeId: string;
    readonly attemptId: string;
    readonly leaseToken: string;
    readonly elapsedMs: number;
    readonly reason: string;
  }): V02CFinishAttemptResult {
    return this.store.runInTransaction(() =>
      this.finishAttemptInternal({
        taskId: input.taskId,
        nodeId: input.nodeId,
        attemptId: input.attemptId,
        leaseToken: input.leaseToken,
        outcome: "unconfirmed_exit",
        failureCode: "exit_unconfirmed",
        errorSummary: input.reason,
        resultSummary: input.reason,
        exitConfirmed: false,
        artifactSealed: false,
        elapsedMs: input.elapsedMs,
      }),
    );
  }

  markStopped(
    taskId: string,
    target: TaskStatus,
    reason: string,
    failureCode: string | null,
  ): TaskRecord {
    return this.store.runInTransaction(() => {
      this.assertWriter(taskId);
      return this.setTaskStatus(taskId, target, reason, failureCode);
    });
  }

  private createNode(input: {
    readonly taskId: string;
    readonly nodeKey: string;
    readonly nodeType: NodeType;
    readonly role: ExecutionNodeRecord["role"];
    readonly requirementVersion: number;
    readonly round: number;
    readonly inputVersion: string;
    readonly candidateId?: string | null;
    readonly candidateDigest?: string | null;
    readonly verificationPlanVersion?: string | null;
    readonly dependencies?: readonly {
      readonly dependsOnNodeId: string;
      readonly dependencyType: "requirement" | "candidate" | "test_plan" | "verification" | "gate";
      readonly requiredStatus?: ExecutionNodeRecord["status"];
    }[];
  }): ExecutionNodeRecord {
    const existing = this.store.getNodeByDispatchDedupKey(input.taskId, input.nodeKey);
    if (existing !== null) return existing;
    const nowIso = this.nowIso();
    const node = this.store.insertNode({
      nodeId: makeId("node-v02c", this.nowMs()),
      taskId: input.taskId,
      nodeKey: input.nodeKey,
      nodeType: input.nodeType,
      role: input.role,
      requirementVersion: input.requirementVersion,
      round: input.round,
      status: "ready",
      inputVersion: input.inputVersion,
      candidateId: input.candidateId ?? null,
      candidateDigest: input.candidateDigest ?? null,
      verificationPlanVersion: input.verificationPlanVersion ?? null,
      dispatchDedupKey: input.nodeKey,
      createdAt: nowIso,
    });
    for (const dep of input.dependencies ?? []) {
      this.store.insertNodeDependency({
        taskId: input.taskId,
        nodeId: node.nodeId,
        dependsOnNodeId: dep.dependsOnNodeId,
        dependencyType: dep.dependencyType,
        requiredStatus: dep.requiredStatus ?? "completed",
      });
    }
    this.store.appendEvent({
      taskId: input.taskId,
      requirementVersion: input.requirementVersion,
      nodeId: node.nodeId,
      round: input.round,
      candidateId: input.candidateId ?? null,
      eventType: "node_dispatched",
      processingResult: "applied",
      payload: {
        nodeKey: node.nodeKey,
        nodeType: node.nodeType,
        role: node.role,
        inputVersion: node.inputVersion,
        candidateDigest: node.candidateDigest,
        verificationPlanVersion: node.verificationPlanVersion,
      },
      createdAt: nowIso,
    });
    return node;
  }

  private setTaskStatus(
    taskId: string,
    target: TaskStatus,
    reason: string,
    failureCode: string | null,
  ): TaskRecord {
    const task = this.store.getTask(taskId);
    if (task === null) throw new Error(`Task not found: ${taskId}`);
    const nowIso = this.nowIso();
    if (task.status !== target && !canTransitionTask(task.status, target)) {
      return task;
    }
    const updated = this.store.updateTask({
      taskId,
      expectedStateVersion: task.stateVersion,
      status: target,
      statusReason: reason,
      failureCode,
      updatedAt: nowIso,
    });
    if (target !== task.status) {
      this.store.appendEvent({
        taskId,
        requirementVersion: updated.currentRequirementVersion,
        eventType: target === "cancelled" ? "task_cancelled" : "task_status_changed",
        processingResult: "applied",
        payload: { from: task.status, to: target, reason, failureCode },
        createdAt: nowIso,
      });
    }
    return updated;
  }

  private dispatchTestPlan(input: {
    readonly taskId: string;
    readonly requirementVersion: number;
    readonly revision: number;
    readonly previousPlanVersion: string | null;
    readonly reason: string;
    readonly requestedByReviewNodeId?: string | null;
  }): ExecutionNodeRecord {
    const req = this.store.getRequirementVersion(input.taskId, input.requirementVersion);
    const design = this.store
      .listNodes(input.taskId)
      .find((node) => node.nodeType === "design" && node.requirementVersion === input.requirementVersion && node.status === "completed");
    const deps: { dependsOnNodeId: string; dependencyType: "requirement" | "gate" }[] = [];
    if (design !== undefined) deps.push({ dependsOnNodeId: design.nodeId, dependencyType: "requirement" });
    if (input.requestedByReviewNodeId != null) {
      deps.push({ dependsOnNodeId: input.requestedByReviewNodeId, dependencyType: "gate" });
    }
    return this.createNode({
      taskId: input.taskId,
      nodeKey: `test_plan:req-v${String(input.requirementVersion)}:p${String(input.revision)}`,
      nodeType: "test_plan",
      role: "tester",
      requirementVersion: input.requirementVersion,
      round: input.revision,
      inputVersion: `req:v${String(input.requirementVersion)}:${req?.requirementDigest ?? "none"}|plan-rev:${String(input.revision)}|previous:${input.previousPlanVersion ?? "none"}|reason:${input.reason}`,
      dependencies: deps,
    });
  }

  latestPlanArtifacts(taskId: string, requirementVersion: number): {
    readonly plan: V02BSealedTestPlan;
    readonly planEvidence: EvidenceRecord;
    readonly casesEvidence: EvidenceRecord;
  } | null {
    const task = this.store.getTask(taskId);
    const req = this.store.getRequirementVersion(taskId, requirementVersion);
    if (task === null || req === null) return null;
    const revisions = this.store
      .listV02CPlanRevisions(taskId)
      .filter((revision) => revision.requirementVersion === requirementVersion)
      .sort((left, right) => left.revision - right.revision || left.id - right.id);
    const allEvidences = this.store.listEvidences(taskId);
    const { revision: latestRevision } = resolveLatestTesterPlan(
      requirementVersion, this.store.listNodes(taskId), allEvidences, revisions,
    );
    if (latestRevision === null) return null;
    const matchingRevisions = revisions.filter(
      (revision) => revision.verificationPlanVersion === latestRevision.verificationPlanVersion,
    );
    if (matchingRevisions.length !== 1) return null;
    const planMatches = allEvidences.filter(
      (ev) =>
        ev.evidenceType === "test_plan" &&
        ev.requirementVersion === requirementVersion &&
        ev.verificationPlanVersion === latestRevision.verificationPlanVersion,
    );
    if (planMatches.length !== 1 || planMatches[0] === undefined) return null;
    const planEvidence = planMatches[0];
    if (planEvidence.evidenceId !== latestRevision.planEvidenceId) return null;
    const casesMatches = allEvidences.filter(
      (ev) =>
        ev.evidenceType === "independent_cases" &&
        ev.requirementVersion === requirementVersion &&
        ev.verificationPlanVersion === latestRevision.verificationPlanVersion,
    );
    if (casesMatches.length !== 1 || casesMatches[0] === undefined) return null;
    const casesEvidence = casesMatches[0];
    const node = planEvidence.nodeId !== null ? this.store.getNode(planEvidence.nodeId) : null;
    const attempt = planEvidence.attemptId !== null ? this.store.getAttempt(planEvidence.attemptId) : null;
    const validated = validateTesterPlanPair({
      task: { ...task, evidenceDir: this.evidenceBaseDir },
      req,
      planEv: planEvidence,
      casesEv: casesEvidence,
      node,
      attempt,
      matchingRevisions,
      allowSuperseded: false,
    });
    if (!validated.valid || validated.plan === null) return null;
    return { plan: validated.plan, planEvidence, casesEvidence };
  }

  private dispatchDevelop(input: {
    readonly taskId: string;
    readonly requirementVersion: number;
    readonly round: number;
    readonly previousVerifyNode?: ExecutionNodeRecord | null;
  }): ExecutionNodeRecord {
    const req = this.store.getRequirementVersion(input.taskId, input.requirementVersion);
    const nodes = this.store.listNodes(input.taskId);
    const design = nodes.find((n) => n.nodeType === "design" && n.requirementVersion === input.requirementVersion && n.status === "completed");
    const deps: { dependsOnNodeId: string; dependencyType: "requirement" | "verification" }[] = [];
    if (design !== undefined) deps.push({ dependsOnNodeId: design.nodeId, dependencyType: "requirement" });
    if (input.round > 1 && input.previousVerifyNode != null) {
      deps.push({ dependsOnNodeId: input.previousVerifyNode.nodeId, dependencyType: "verification" });
    }
    return this.createNode({
      taskId: input.taskId,
      nodeKey: `develop:req-v${String(input.requirementVersion)}:r${String(input.round)}`,
      nodeType: "develop",
      role: "developer",
      requirementVersion: input.requirementVersion,
      round: input.round,
      inputVersion: `req:v${String(input.requirementVersion)}:${req?.requirementDigest ?? "none"}:round-${String(input.round)}`,
      dependencies: deps,
    });
  }

  private dispatchVerify(input: {
    readonly taskId: string;
    readonly requirementVersion: number;
    readonly candidate: CandidateRecord;
    readonly planVersion: string;
    readonly planEvidence: EvidenceRecord;
  }): ExecutionNodeRecord {
    const nodes = this.store.listNodes(input.taskId);
    const existing = nodes.find(
      (node) =>
        node.nodeType === "verify" &&
        node.candidateId === input.candidate.candidateId &&
        node.verificationPlanVersion === input.planVersion,
    );
    if (existing !== undefined) return existing;
    const develop = this.store.getNode(input.candidate.nodeId);
    const { planEvidence } = input;
    if (planEvidence.nodeId === null || planEvidence.verificationPlanVersion !== input.planVersion) {
      throw new Error("Verification must depend on the sealed Tester plan for this version.");
    }
    const deps: { dependsOnNodeId: string; dependencyType: "candidate" | "test_plan" }[] = [];
    if (develop !== null) deps.push({ dependsOnNodeId: develop.nodeId, dependencyType: "candidate" });
    deps.push({ dependsOnNodeId: planEvidence.nodeId, dependencyType: "test_plan" });
    return this.createNode({
      taskId: input.taskId,
      nodeKey: `verify:req-v${String(input.requirementVersion)}:cand-${input.candidate.candidateDigest.slice(0, 14)}:plan-${input.planVersion}`,
      nodeType: "verify",
      role: "verifier",
      requirementVersion: input.requirementVersion,
      round: input.candidate.round,
      inputVersion: `req:v${String(input.requirementVersion)}|cand:${input.candidate.candidateDigest}|plan:${input.planVersion}`,
      candidateId: input.candidate.candidateId,
      candidateDigest: input.candidate.candidateDigest,
      verificationPlanVersion: input.planVersion,
      dependencies: deps,
    });
  }

  private dispatchReview(input: {
    readonly taskId: string;
    readonly requirementVersion: number;
    readonly candidate: CandidateRecord;
    readonly planVersion: string;
  }): ExecutionNodeRecord {
    const allNodes = this.store.listNodes(input.taskId);
    const allEvidences = this.store.listEvidences(input.taskId);
    const verifyMatch = findCompletedVerifyForReview(
      this.store,
      allNodes,
      allEvidences,
      this.evidenceBaseDir,
      {
        taskId: input.taskId,
        requirementVersion: input.requirementVersion,
        candidateId: input.candidate.candidateId,
        candidateDigest: input.candidate.candidateDigest,
        verificationPlanVersion: input.planVersion,
      },
    );
    if (verifyMatch === null) {
      throw new Error(
        `Cannot dispatch review node for candidate ${input.candidate.candidateId} under plan ${input.planVersion} without a completed passing verification node and sealed verification_report.`,
      );
    }
    const existingReviews = allNodes.filter(
      (node) =>
        node.nodeType === "review" &&
        node.candidateId === input.candidate.candidateId &&
        node.verificationPlanVersion === input.planVersion,
    );
    const sequence = existingReviews.length + 1;
    return this.createNode({
      taskId: input.taskId,
      nodeKey: `review:req-v${String(input.requirementVersion)}:cand-${input.candidate.candidateDigest.slice(0, 14)}:plan-${input.planVersion}:s${String(sequence)}`,
      nodeType: "review",
      role: "reviewer",
      requirementVersion: input.requirementVersion,
      round: input.candidate.round,
      inputVersion: `req:v${String(input.requirementVersion)}|cand:${input.candidate.candidateDigest}|plan:${input.planVersion}|fresh-session:${String(sequence)}`,
      candidateId: input.candidate.candidateId,
      candidateDigest: input.candidate.candidateDigest,
      verificationPlanVersion: input.planVersion,
      dependencies: [{ dependsOnNodeId: verifyMatch.verifyNode.nodeId, dependencyType: "verification" }],
    });
  }

  public recordDisagreement(input: {
    readonly taskId: string;
    readonly requirementVersion: number;
    readonly round?: number | null;
    readonly nodeId?: string | null;
    readonly attemptId?: string | null;
    readonly candidateId?: string | null;
    readonly candidateDigest?: string | null;
    readonly category: V02CDisagreementCategory;
    readonly reason: string;
    readonly criterionIds?: readonly string[];
    readonly evidenceRefs?: readonly string[];
    readonly failureSignature?: string | null;
    readonly nextAction: string;
  }): V02CDisagreementRecord {
    const record = this.store.insertV02CDisagreement({
      taskId: input.taskId,
      requirementVersion: input.requirementVersion,
      round: input.round ?? null,
      nodeId: input.nodeId ?? null,
      attemptId: input.attemptId ?? null,
      candidateId: input.candidateId ?? null,
      candidateDigest: input.candidateDigest ?? null,
      category: input.category,
      reason: input.reason,
      criterionIds: input.criterionIds ?? [],
      evidenceRefs: input.evidenceRefs ?? [],
      failureSignature: input.failureSignature ?? null,
      nextAction: input.nextAction,
      createdAt: this.nowIso(),
    });
    this.store.appendEvent({
      taskId: input.taskId,
      requirementVersion: input.requirementVersion,
      nodeId: input.nodeId ?? null,
      round: input.round ?? null,
      attemptId: input.attemptId ?? null,
      candidateId: input.candidateId ?? null,
      eventType: "disagreement_classified",
      processingResult: "applied",
      payload: {
        disagreementId: record.decisionRecordId,
        category: record.category,
        criterionIds: record.criterionIds,
        evidenceRefs: record.evidenceRefs,
        failureSignature: record.failureSignature,
        nextAction: record.nextAction,
        reason: record.reason,
      },
      createdAt: record.createdAt,
    });
    return record;
  }

  commitDesign(input: V02CDesignCommitInput): ExecutionNodeRecord {
    return this.store.runInTransaction(() => {
      const context = this.assertCommitContext({
        taskId: input.node.taskId,
        nodeId: input.node.nodeId,
        attemptId: input.attempt.attemptId,
        leaseToken: input.attempt.leaseToken,
        expectedNodeType: "design",
      });
      if (input.evidence.evidenceType !== "design_report") {
        throw new Error("Completion rejected: design node requires design_report evidence.");
      }
      this.verifyCompletionFileOrThrow(
        input.evidence.filePath,
        input.evidence.contentSha256,
        "design report",
      );
      if (!matchesInitialProfileCriteria(context.task.configSnapshot, context.node.requirementVersion, input.acceptanceCriteria)) {
        throw new Error("Completion rejected: initial acceptance criteria differ from the workbench binding.");
      }
      const parsedDesign = readJsonRecordSync(this.evidenceBaseDir, input.evidence.filePath);
      if (!parsedDesign.ok) throw new Error(`Completion rejected: ${parsedDesign.reason}`);
      const pathPolicy = resolveTaskPathPolicy(context.task);
      const designCheck = validateV02BDesignReportContent(parsedDesign.record, {
        sourceMode: context.task.configSnapshot["sourceMode"],
        taskId: context.task.taskId,
        requirementVersion: context.node.requirementVersion,
        baselineRef: context.task.baselineRef,
        rawRequirement: context.task.currentRequirementVersion === context.node.requirementVersion
          ? (this.store.getRequirementVersion(context.task.taskId, context.node.requirementVersion)?.rawRequirement ?? "")
          : "",
        requirementSummary: input.frozenRequirementSummary,
        acceptanceCriteria: input.acceptanceCriteria,
        sourceDesignId: input.sourceDesignId,
        expectedAllowedPaths: pathPolicy.allowedPaths,
        expectedProtectedPaths: pathPolicy.protectedPaths,
      });
      if (!designCheck.ok) {
        throw new Error(`Completion rejected: design report content is invalid: ${designCheck.reason}`);
      }
      const finished = this.finishAttemptInternal({
        taskId: input.node.taskId,
        nodeId: input.node.nodeId,
        attemptId: input.attempt.attemptId,
        leaseToken: input.attempt.leaseToken,
        outcome: "completed",
        exitConfirmed: true,
        artifactSealed: true,
        elapsedMs: input.elapsedMs,
        resultSummary: input.resultSummary,
        evidences: [input.evidence],
        telemetry: {
          ...(input.attempt.executionMode === "mock" ? MOCK_TELEMETRY : {}),
          ...(input.telemetry ?? {}),
          artifactRefs: { reportPath: input.evidence.filePath },
        },
      });
      const digest = computeRequirementDigest(input.frozenRequirementSummary, input.acceptanceCriteria);
      this.store.updateRequirementVersion({
        taskId: input.node.taskId,
        version: input.node.requirementVersion,
        status: "frozen",
        frozenRequirementSummary: input.frozenRequirementSummary,
        acceptanceCriteria: input.acceptanceCriteria,
        requirementDigest: digest,
        sourceDesignId: input.sourceDesignId,
        sourceReportPath: input.evidence.filePath,
        frozenAt: this.nowIso(),
      });
      this.store.appendEvent({
        taskId: input.node.taskId,
        requirementVersion: input.node.requirementVersion,
        nodeId: input.node.nodeId,
        eventType: "requirement_frozen",
        processingResult: "applied",
        payload: {
          version: input.node.requirementVersion,
          requirementDigest: digest,
          criteriaCount: input.acceptanceCriteria.length,
          sourceDesignId: input.sourceDesignId,
        },
        createdAt: this.nowIso(),
      });
      const next = this.dispatchTestPlan({
        taskId: input.node.taskId,
        requirementVersion: input.node.requirementVersion,
        revision: 1,
        previousPlanVersion: null,
        reason: "initial_independent_test_plan",
      });
      this.setTaskStatus(
        input.node.taskId,
        "running",
        `Requirement v${String(input.node.requirementVersion)} frozen; Tester dispatched to seal plan revision 1.`,
        null,
      );
      void finished;
      return next;
    });
  }

  commitTestPlan(input: V02CTestPlanCommitInput): ExecutionNodeRecord {
    return this.store.runInTransaction(() => {
      const context = this.assertCommitContext({
        taskId: input.node.taskId,
        nodeId: input.node.nodeId,
        attemptId: input.attempt.attemptId,
        leaseToken: input.attempt.leaseToken,
        expectedNodeType: "test_plan",
      });
      const task = context.task;
      const requirement = this.store.getRequirementVersion(task.taskId, context.node.requirementVersion);
      if (requirement === null || requirement.status !== "frozen" || requirement.requirementDigest === null) {
        throw new Error("Completion rejected: frozen current requirement is missing for Tester.");
      }
      this.verifyCompletionFileOrThrow(input.planRelPath, input.planSha256, "test plan");
      this.verifyCompletionFileOrThrow(input.casesRelPath, input.casesSha256, "independent cases");
      const parsedPlan = readJsonRecordSync(this.evidenceBaseDir, input.planRelPath);
      if (!parsedPlan.ok) throw new Error(`Completion rejected: ${parsedPlan.reason}`);
      const pathPolicy = resolveTaskPathPolicy(task);
      const planCheck = validateV02BSealedTestPlanContent(parsedPlan.record, {
        sourceMode: task.configSnapshot["sourceMode"],
        taskId: task.taskId,
        requirementVersion: context.node.requirementVersion,
        requirementDigest: requirement.requirementDigest,
        baselineRef: task.baselineRef,
        expectedPlanVersion: input.plan.verificationPlanVersion,
        expectedCriteriaIds: requirement.acceptanceCriteria.map((item) => item.id.trim()),
        expectedAllowedPaths: pathPolicy.allowedPaths,
        expectedProtectedPaths: pathPolicy.protectedPaths,
      });
      if (!planCheck.ok || planCheck.plan === undefined) {
        throw new Error(`Completion rejected: ${planCheck.ok ? "sealed test plan is missing after validation" : planCheck.reason}`);
      }
      const plan = planCheck.plan;
      if (
        JSON.stringify(plan) !== JSON.stringify(input.plan) ||
        plan.casesScriptPath !== input.casesRelPath ||
        plan.casesSha256 !== input.casesSha256 ||
        plan.testerSessionId.length === 0
      ) {
        throw new Error("Completion rejected: in-memory test plan contradicts the sealed files on disk.");
      }
      const revisions = this.store
        .listV02CPlanRevisions(task.taskId)
        .filter((item) => item.requirementVersion === input.node.requirementVersion);
      const previous = revisions.at(-1);
      if (input.revision === 1) {
        if (previous !== undefined) {
          throw new Error(`Plan revision 1 already exists for ${task.taskId}; refusing duplicate seal.`);
        }
        if (input.previousPlanVersion !== null) {
          throw new Error("Initial test plan must not declare a previous plan version.");
        }
      } else {
        if (previous === undefined || previous.revision !== input.revision - 1) {
          throw new Error(`Plan revision ${String(input.revision)} requires revision ${String(input.revision - 1)} as its predecessor.`);
        }
        if (input.previousPlanVersion !== previous.verificationPlanVersion) {
          throw new Error("Supplemental plan previousPlanVersion does not match persisted predecessor.");
        }
        if (input.changeReason.trim().length === 0) {
          throw new Error("Supplemental plan must preserve a non-empty change reason.");
        }
        const oldEvidence = this.store.getEvidence(previous.planEvidenceId);
        if (oldEvidence === null || !evidenceDiskOk(this.evidenceBaseDir, oldEvidence)) {
          throw new Error("Completion rejected: previous plan evidence is missing or failed disk integrity validation.");
        }
        const oldParsed = readJsonRecordSync(this.evidenceBaseDir, oldEvidence.filePath);
        if (!oldParsed.ok) throw new Error(oldParsed.reason);
        const oldPlanValidation = validateV02BSealedTestPlanContent(oldParsed.record, {
          sourceMode: task.configSnapshot["sourceMode"],
          taskId: task.taskId,
          requirementVersion: input.node.requirementVersion,
          expectedPlanVersion: previous.verificationPlanVersion,
          expectedAllowedPaths: pathPolicy.allowedPaths,
          expectedProtectedPaths: pathPolicy.protectedPaths,
        });
        if (!oldPlanValidation.ok || oldPlanValidation.plan === undefined) {
          throw new Error(`Previous sealed plan is invalid: ${oldPlanValidation.ok ? "missing plan" : oldPlanValidation.reason}`);
        }
        const nextCases = new Map(plan.expectedCases.map((item) => [item.caseId, item]));
        const declaredCorrections = new Set(plan.correctedCaseIds ?? []);
        for (const oldCase of oldPlanValidation.plan.expectedCases) {
          const retained = nextCases.get(oldCase.caseId);
          if (retained === undefined) {
            throw new Error(`Supplemental plan deleted prior sealed case ${oldCase.caseId}; deleting failing cases is prohibited.`);
          }
          if (
            retained.criterionId !== oldCase.criterionId
          ) {
            throw new Error(`Plan revision moved prior sealed case ${oldCase.caseId} to a different acceptance criterion.`);
          }
          if (retained.title !== oldCase.title || retained.expectedBehavior !== oldCase.expectedBehavior) {
            if (!declaredCorrections.has(oldCase.caseId)) {
              throw new Error(`Plan revision rewrote prior sealed case ${oldCase.caseId} without declaring it in correctedCaseIds.`);
            }
            if (retained.expectedBehavior.trim().length === 0) {
              throw new Error(`Corrected case ${oldCase.caseId} must retain a non-empty assertion expectation.`);
            }
          }
        }
        for (const correctedId of declaredCorrections) {
          if (!oldPlanValidation.plan.expectedCases.some((item) => item.caseId === correctedId)) {
            throw new Error(`correctedCaseIds references unknown prior sealed case ${correctedId}.`);
          }
        }
      }
      const planRevision = plan.planRevision ?? 1;
      const declaredPreviousPlanVersion = plan.previousPlanVersion ?? null;
      const declaredChangeReason = plan.changeReason ?? (planRevision === 1 ? input.changeReason : undefined);
      if (
        plan.verificationPlanVersion.length === 0 ||
        plan.casesSha256 !== input.casesSha256 ||
        planRevision !== input.revision ||
        declaredPreviousPlanVersion !== input.previousPlanVersion ||
        declaredChangeReason !== input.changeReason
      ) {
        throw new Error("Supplemental plan identity fields do not match the committed plan revision.");
      }
      const finished = this.finishAttemptInternal({
        taskId: input.node.taskId,
        nodeId: input.node.nodeId,
        attemptId: input.attempt.attemptId,
        leaseToken: input.attempt.leaseToken,
        outcome: "completed",
        exitConfirmed: true,
        artifactSealed: true,
        elapsedMs: input.elapsedMs,
        resultSummary: input.resultSummary,
        telemetry: {
          ...(input.attempt.executionMode === "mock" ? MOCK_TELEMETRY : {}),
          ...(input.telemetry ?? {}),
          artifactRefs: { planPath: input.planRelPath, casesScriptPath: input.casesRelPath },
        },
        evidences: [
          {
            evidenceType: "test_plan",
            filePath: input.planRelPath,
            contentSha256: input.planSha256,
            requirementVersion: input.node.requirementVersion,
            verificationPlanVersion: plan.verificationPlanVersion,
            summary: {
              verificationPlanVersion: plan.verificationPlanVersion,
              planRevision: input.revision,
              previousPlanVersion: input.previousPlanVersion,
              changeReason: input.changeReason,
              testerSessionId: plan.testerSessionId,
              caseCount: plan.expectedCases.length,
            },
          },
          {
            evidenceType: "independent_cases",
            filePath: input.casesRelPath,
            contentSha256: input.casesSha256,
            requirementVersion: input.node.requirementVersion,
            verificationPlanVersion: input.plan.verificationPlanVersion,
            summary: {
              verificationPlanVersion: plan.verificationPlanVersion,
              casesSha256: input.casesSha256,
              testerSessionId: plan.testerSessionId,
            },
          },
        ],
      });
      const planEvidence = finished.evidences[0];
      if (planEvidence === undefined) throw new Error("Sealed test plan evidence was not persisted.");
      const oldCaseIds = previous?.caseIds ?? [];
      const nextCaseIds = plan.expectedCases.map((item) => item.caseId);
      this.store.insertV02CPlanRevision({
        taskId: task.taskId,
        requirementVersion: input.node.requirementVersion,
        revision: input.revision,
        verificationPlanVersion: plan.verificationPlanVersion,
        previousPlanVersion: input.previousPlanVersion,
        planEvidenceId: planEvidence.evidenceId,
        testerSessionId: plan.testerSessionId,
        caseIds: nextCaseIds,
        addedCaseIds: nextCaseIds.filter((id) => !oldCaseIds.includes(id)),
        correctedCaseIds: [...new Set(plan.correctedCaseIds ?? [])],
        changeReason: input.changeReason,
        requestedByDecisionId: null,
        createdAt: this.nowIso(),
      });
      let nextNode: ExecutionNodeRecord;
      if (input.revision === 1) {
        nextNode = this.dispatchDevelop({
          taskId: task.taskId,
          requirementVersion: input.node.requirementVersion,
          round: 1,
        });
      } else {
        const requestedCandidateId = input.supplementalCandidateId ?? null;
        const candidate =
          (requestedCandidateId !== null ? this.store.getCandidate(requestedCandidateId) : null) ??
          this.store
            .listCandidates(task.taskId)
            .filter(
              (item) =>
                item.requirementVersion === input.node.requirementVersion &&
                item.status === "sealed",
            )
            .at(-1) ??
          null;
        if (candidate === null) {
          throw new Error("Supplemental plan requires an unchanged sealed candidate to reuse.");
        }
        nextNode = this.dispatchVerify({
          taskId: task.taskId,
          requirementVersion: input.node.requirementVersion,
          candidate,
          planVersion: plan.verificationPlanVersion,
          planEvidence,
        });
        this.setTaskStatus(
          task.taskId,
          "running",
          `Tester sealed supplemental plan ${plan.verificationPlanVersion}; reusing candidate ${candidate.candidateId} and re-running every required case.`,
          null,
        );
      }
      return nextNode;
    });
  }

  commitDevelop(input: V02CDevelopCommitInput): ExecutionNodeRecord {
    return this.store.runInTransaction(() => {
      const context = this.assertCommitContext({
        taskId: input.node.taskId,
        nodeId: input.node.nodeId,
        attemptId: input.attempt.attemptId,
        leaseToken: input.attempt.leaseToken,
        expectedNodeType: "develop",
      });
      const requirement = this.store.getRequirementVersion(
        context.task.taskId,
        context.node.requirementVersion,
      );
      if (requirement === null || requirement.status !== "frozen" || requirement.sourceDesignId === null) {
        throw new Error("Completion rejected: frozen requirement/design is missing for Developer completion.");
      }
      if (
        input.candidate.changedFiles.length !== input.changedFiles.length ||
        input.candidate.changedFiles.some((item, index) => item !== input.changedFiles[index])
      ) {
        throw new Error("Completion rejected: candidate changedFiles contradict the submitted Developer result.");
      }
      this.verifyCompletionFileOrThrow(
        input.developerReportPath,
        input.developerReportSha256,
        "developer report",
      );
      this.verifyCompletionFileOrThrow(
        input.candidate.diffPath,
        input.candidate.diffSha256,
        "candidate diff",
      );
      const parsedDeveloper = readJsonRecordSync(this.evidenceBaseDir, input.developerReportPath);
      if (!parsedDeveloper.ok) throw new Error(`Completion rejected: ${parsedDeveloper.reason}`);
      const expectedHandoff = this.resolveReworkHandoff(
        context.task.taskId,
        context.node.requirementVersion,
        context.node.round,
      );
      if (input.diffSha256 !== input.candidate.diffSha256) {
        throw new Error("Completion rejected: developer evidence diff digest contradicts the candidate payload.");
      }
      const developerCheck = validateV02BDeveloperReportContent(parsedDeveloper.record, {
        sourceMode: context.task.configSnapshot["sourceMode"],
        taskId: context.task.taskId,
        requirementVersion: context.node.requirementVersion,
        round: context.node.round,
        baselineRef: context.task.baselineRef,
        frozenDesignId: requirement.sourceDesignId,
        sourceRunId: input.candidate.sourceRunId,
        diffPath: input.candidate.diffPath,
        diffSha256: input.candidate.diffSha256,
        snapshotSha256: input.candidate.snapshotSha256,
        changedFiles: input.changedFiles,
        expectedReworkHandoff: expectedHandoff,
      });
      if (!developerCheck.ok || developerCheck.developerSessionId === undefined) {
        throw new Error(`Completion rejected: developer report content is invalid: ${developerCheck.ok ? "developer session missing" : developerCheck.reason}`);
      }
      const finished = this.finishAttemptInternal({
        taskId: input.node.taskId,
        nodeId: input.node.nodeId,
        attemptId: input.attempt.attemptId,
        leaseToken: input.attempt.leaseToken,
        outcome: "completed",
        exitConfirmed: true,
        artifactSealed: true,
        elapsedMs: input.elapsedMs,
        resultSummary: input.resultSummary,
        candidate: input.candidate,
        telemetry: {
          ...(input.attempt.executionMode === "mock" ? MOCK_TELEMETRY : {}),
          ...(input.telemetry ?? {}),
          artifactRefs: {
            reportPath: input.developerReportPath,
            diffPath: input.candidate.diffPath,
          },
        },
        evidences: [
          {
            evidenceType: "developer_report",
            filePath: input.developerReportPath,
            contentSha256: input.developerReportSha256,
            candidateId: input.candidate.candidateId,
            candidateDigest: input.candidate.candidateDigest,
            requirementVersion: input.node.requirementVersion,
            summary: { round: input.node.round, runId: input.candidate.sourceRunId },
          },
          {
            evidenceType: "candidate_diff",
            filePath: input.candidate.diffPath,
            contentSha256: input.diffSha256,
            candidateId: input.candidate.candidateId,
            candidateDigest: input.candidate.candidateDigest,
            requirementVersion: input.node.requirementVersion,
            summary: { changedFiles: input.changedFiles },
          },
        ],
      });
      if (finished.candidate === null) throw new Error("Candidate was not sealed.");
      const plan = this.latestPlanArtifacts(input.node.taskId, input.node.requirementVersion);
      if (plan === null) throw new Error("No sealed current-version test plan exists for verification.");
      const next = this.dispatchVerify({
        taskId: input.node.taskId,
        requirementVersion: input.node.requirementVersion,
        candidate: finished.candidate,
        planVersion: plan.plan.verificationPlanVersion,
        planEvidence: plan.planEvidence,
      });
      this.setTaskStatus(
        input.node.taskId,
        "running",
        `Candidate ${finished.candidate.candidateId} sealed; programmatic verification dispatched under current plan ${plan.plan.verificationPlanVersion}.`,
        null,
      );
      return next;
    });
  }

  commitVerification(input: V02CVerificationCommitInput): V02CWorkflowAction {
    return this.store.runInTransaction<V02CWorkflowAction>(() => {
      return this.commitVerificationInTx(input);
    });
  }

  private commitVerificationInTx(input: V02CVerificationCommitInput): V02CWorkflowAction {
      const { candidate, node } = input;
      const context = this.assertCommitContext({
        taskId: node.taskId,
        nodeId: node.nodeId,
        attemptId: input.attempt.attemptId,
        leaseToken: input.attempt.leaseToken,
        expectedNodeType: "verify",
        allowCancellingForUnconfirmed: input.report.exitConfirmed === false,
      });
      const storedCandidate = this.store.getCandidate(candidate.candidateId);
      if (
        storedCandidate === null ||
        storedCandidate.taskId !== context.task.taskId ||
        storedCandidate.requirementVersion !== context.node.requirementVersion ||
        storedCandidate.candidateId !== node.candidateId ||
        storedCandidate.candidateDigest !== candidate.candidateDigest ||
        storedCandidate.candidateDigest !== node.candidateDigest ||
        storedCandidate.status !== "sealed"
      ) {
        throw new Error("Completion rejected: verification candidate is not the current sealed candidate bound to this verify node.");
      }
      const planArtifacts = this.latestPlanArtifacts(
        context.task.taskId,
        context.node.requirementVersion,
      );
      if (
        planArtifacts === null ||
        planArtifacts.plan.verificationPlanVersion !== node.verificationPlanVersion
      ) {
        throw new Error("Completion rejected: verify node is not bound to the latest sealed plan revision.");
      }
      this.verifyCompletionFileOrThrow(
        input.reportRelPath,
        input.reportSha256,
        "verification report",
      );
      const parsedVerification = readJsonRecordSync(this.evidenceBaseDir, input.reportRelPath);
      if (!parsedVerification.ok) throw new Error(`Completion rejected: ${parsedVerification.reason}`);
      const verificationCheck = validateV02BVerificationReportContent(parsedVerification.record, {
        taskId: context.task.taskId,
        candidate: storedCandidate,
        plan: planArtifacts.plan,
        expectedReqVersion: context.node.requirementVersion,
        expectedNodeId: node.nodeId,
        expectedAttemptId: context.attempt.attemptId,
        expectedReportPath: input.reportRelPath,
        expectedTestPlanPath: planArtifacts.planEvidence.filePath,
        expectedTestPlanSha256: planArtifacts.planEvidence.contentSha256,
      });
      if (!verificationCheck.ok || verificationCheck.report === undefined) {
        throw new Error(`Completion rejected: verification report failed contract validation: ${verificationCheck.ok ? "report missing" : verificationCheck.reason}`);
      }
      const report = verificationCheck.report;
      if (JSON.stringify(report) !== JSON.stringify(input.report)) {
        throw new Error("Completion rejected: in-memory verification report contradicts the sealed file on disk.");
      }
      const actualDiff = readFileSync(resolveEvidencePath(this.evidenceBaseDir, storedCandidate.diffPath), "utf8");
      if (sha256(actualDiff) !== storedCandidate.diffSha256 || actualDiff !== input.diffText) {
        throw new Error("Completion rejected: verification diff content does not match the sealed candidate diff.");
      }
      const projectProfile = parseProjectProfileBinding(context.task.configSnapshot);
      let profileEvidenceEntry: EvidenceInput | null = null;
      if (
        projectProfile !== null &&
        (report.passed || (report.exitConfirmed && report.status !== "cancelled") || input.profileEvidenceRelPath !== undefined)
      ) {
        if (projectProfile.baselineSha !== context.task.baselineRef) {
          throw new Error(
            `Completion rejected: project profile baselineSha (${projectProfile.baselineSha}) does not match task baselineRef (${context.task.baselineRef}).`,
          );
        }
        if (
          typeof input.profileEvidenceRelPath !== "string" ||
          input.profileEvidenceRelPath.trim().length === 0 ||
          typeof input.profileEvidenceSha256 !== "string" ||
          input.profileEvidenceSha256.trim().length === 0
        ) {
          throw new Error("Completion rejected: project-profile task verification requires sealed profile_verification_evidence.");
        }
        this.verifyCompletionFileOrThrow(
          input.profileEvidenceRelPath,
          input.profileEvidenceSha256,
          "profile verification evidence",
        );
        const parsedProfile = readJsonRecordSync(this.evidenceBaseDir, input.profileEvidenceRelPath);
        if (!parsedProfile.ok) {
          throw new Error(`Completion rejected: ${parsedProfile.reason}`);
        }
        const profileCheck = validateProfileVerificationEvidenceContent(parsedProfile.record, {
          commands: projectProfile.commands,
          taskId: context.task.taskId,
          projectId: projectProfile.projectId,
          baselineSha: context.task.baselineRef,
          requirementVersion: context.node.requirementVersion,
          verificationPlanVersion: report.verificationPlanVersion,
          verifyId: report.verifyId,
          nodeId: node.nodeId,
          attemptId: context.attempt.attemptId,
          candidateId: storedCandidate.candidateId,
          candidateDigest: storedCandidate.candidateDigest,
          diffSha256: storedCandidate.diffSha256,
          snapshotSha256: storedCandidate.snapshotSha256,
          expectedPassed: report.passed,
        });
        if (!profileCheck.ok) {
          throw new Error(`Completion rejected: profile verification evidence failed validation: ${profileCheck.reason}`);
        }
        profileEvidenceEntry = {
          evidenceType: "profile_verification_evidence",
          filePath: input.profileEvidenceRelPath,
          contentSha256: input.profileEvidenceSha256,
          candidateId: candidate.candidateId,
          candidateDigest: candidate.candidateDigest,
          requirementVersion: node.requirementVersion,
          verificationPlanVersion: report.verificationPlanVersion,
          summary: {
            projectId: profileCheck.evidence.projectId,
            baselineSha: profileCheck.evidence.baselineSha,
            verifyId: profileCheck.evidence.verifyId,
            verifiedCandidateTreeSha: profileCheck.evidence.verifiedCandidateTreeSha,
            passed: profileCheck.evidence.passed,
            postCommandMutationDetected: profileCheck.evidence.postCommandMutationDetected,
            mutatingStep: profileCheck.evidence.mutatingStep,
          },
        };
      } else if (input.profileEvidenceRelPath !== undefined || input.profileEvidenceSha256 !== undefined) {
        throw new Error("Completion rejected: unexpected profile_verification_evidence on non-project-profile task.");
      }
      const assertionFailure = !report.passed && report.failureCode === "assertion_failed";
      const outcome: V02CFinishAttemptInput["outcome"] = !report.exitConfirmed
        ? "unconfirmed_exit"
        : report.status === "cancelled"
          ? "cancelled"
          : report.status === "timed_out"
            ? "timed_out"
            : report.passed
              ? "completed"
              : assertionFailure
                ? "failed"
                : "failed";
      const verificationEvidences: EvidenceInput[] = [
        {
          evidenceType: "verification_report",
          filePath: input.reportRelPath,
          contentSha256: input.reportSha256,
          candidateId: candidate.candidateId,
          candidateDigest: candidate.candidateDigest,
          requirementVersion: node.requirementVersion,
          verificationPlanVersion: report.verificationPlanVersion,
          summary: {
            passed: report.passed,
            totalTests: report.totalTests,
            passedTests: report.passedTests,
            failedTests: report.failedTests,
            failedCriteria: [...new Set(report.cases.filter((item) => !item.passed).map((item) => item.criterionId))],
            failureCode: report.failureCode,
          },
        },
      ];
      if (profileEvidenceEntry !== null) {
        verificationEvidences.push(profileEvidenceEntry);
      }
      const finished = this.finishAttemptInternal({
        taskId: node.taskId,
        nodeId: node.nodeId,
        attemptId: input.attempt.attemptId,
        leaseToken: input.attempt.leaseToken,
        outcome,
        failureCode: outcome === "unconfirmed_exit" ? "exit_unconfirmed" : report.failureCode,
        errorSummary: report.sanitizedError,
        resultSummary: report.summary,
        exitConfirmed: report.exitConfirmed,
        artifactSealed: report.exitConfirmed,
        elapsedMs: input.elapsedMs,
        telemetry: {
          usageSource: "not_applicable",
          billingMode: "not_applicable",
          cliLaunchCount: 0,
          costUsd: null,
          artifactRefs: {
            reportPath: report.evidence.reportPath,
            stdoutPath: report.evidence.stdoutPath,
            stderrPath: report.evidence.stderrPath,
            ...(input.profileEvidenceRelPath !== undefined ? { profileEvidencePath: input.profileEvidenceRelPath } : {}),
          },
        },
        evidences: verificationEvidences,
      });
      const evidenceRefs = [input.reportRelPath, candidate.diffPath];
      if (!report.exitConfirmed) {
        this.recordDisagreement({
          taskId: node.taskId,
          requirementVersion: node.requirementVersion,
          round: candidate.round,
          nodeId: node.nodeId,
          attemptId: input.attempt.attemptId,
          candidateId: candidate.candidateId,
          candidateDigest: candidate.candidateDigest,
          category: "environment_error",
          reason: "Programmatic verifier did not confirm child-process exit; task requires inspection and workspace writer stays blocked.",
          evidenceRefs,
          nextAction: "needs_inspection",
        });
        return {
          kind: "stopped",
          failureCode: "exit_unconfirmed",
          reason: "Verifier process exit was not confirmed; automatic action halted.",
        };
      }
      if (report.status === "cancelled") {
        for (const item of this.store.listCandidates(node.taskId)) {
          if (
            item.requirementVersion === node.requirementVersion &&
            canTransitionCandidate(item.status, "invalidated")
          ) {
            this.store.updateCandidateStatus(item.candidateId, "invalidated");
            this.store.appendEvent({
              taskId: node.taskId,
              requirementVersion: node.requirementVersion,
              nodeId: node.nodeId,
              round: node.round,
              candidateId: item.candidateId,
              eventType: "candidate_status_changed",
              processingResult: "applied",
              payload: {
                from: item.status,
                to: "invalidated",
                reason: "Programmatic verification was cancelled with confirmed exit; candidate authorization revoked.",
              },
              createdAt: this.nowIso(),
            });
          }
        }
        this.setTaskStatus(node.taskId, "cancelled", "Programmatic verification cancelled.", "cancelled");
        return { kind: "stopped", failureCode: "cancelled", reason: "Programmatic verification was cancelled." };
      }
      if (report.status === "timed_out") {
        this.recordDisagreement({
          taskId: node.taskId,
          requirementVersion: node.requirementVersion,
          round: candidate.round,
          nodeId: node.nodeId,
          attemptId: input.attempt.attemptId,
          candidateId: candidate.candidateId,
          candidateDigest: candidate.candidateDigest,
          category: "environment_error",
          reason: "Programmatic verifier timed out after process termination and confirmed exit; no developer rework is triggered for an environment timeout.",
          evidenceRefs,
          nextAction: "stop_environment_failure",
        });
        this.setTaskStatus(node.taskId, "failed", report.summary, "timed_out");
        return { kind: "stopped", failureCode: "timed_out", reason: report.summary };
      }
      if (!report.passed) {
        const category = classifyVerifierFailure(report.failureCode, report.status);
        if (category !== "implementation_defect") {
          this.recordDisagreement({
            taskId: node.taskId,
            requirementVersion: node.requirementVersion,
            round: candidate.round,
            nodeId: node.nodeId,
            attemptId: input.attempt.attemptId,
            candidateId: candidate.candidateId,
            candidateDigest: candidate.candidateDigest,
            category,
            reason: `Verifier failure ${String(report.failureCode)} classified as ${category}; no business-code rework is dispatched.`,
            evidenceRefs,
            nextAction: "classify_environment_failure",
          });
          const retryable =
            category === "environment_error" &&
            (report.failureCode === "verifier_error" || report.failureCode === "clean_replay_failed");
          const usage = this.getUsage(node.taskId);
          if (retryable && usage.safeRetryAttempts < usage.limits.maxSafeRetries) {
            this.store.updateNode({
              nodeId: node.nodeId,
              status: "ready",
              activeAttemptId: null,
              failureCode: null,
              resultSummary: `Transient read-only verifier failure; safe retry ${String(usage.safeRetryAttempts + 1)}/${String(usage.limits.maxSafeRetries)} scheduled.`,
              updatedAt: this.nowIso(),
            });
            const retried = this.store.getNode(node.nodeId);
            if (retried === null) throw new Error("Failed to reload verify node for retry.");
            this.setTaskStatus(
              node.taskId,
              "running",
              `Transient read-only verifier failure; scheduling safe retry ${String(usage.safeRetryAttempts + 1)}/${String(usage.limits.maxSafeRetries)} without developer rework.`,
              null,
            );
            return { kind: "retry_verify", node: retried };
          }
          const stopReason = retryable
            ? `Safe retry quota exhausted (${String(usage.safeRetryAttempts)}/${String(usage.limits.maxSafeRetries)}); verifier remained unavailable.`
            : `Non-retryable ${category} blocked verification: ${report.summary}`;
          this.recordDisagreement({
            taskId: node.taskId,
            requirementVersion: node.requirementVersion,
            round: candidate.round,
            nodeId: node.nodeId,
            attemptId: input.attempt.attemptId,
            candidateId: candidate.candidateId,
            candidateDigest: candidate.candidateDigest,
            category,
            reason: stopReason,
            evidenceRefs,
            nextAction: "stop_environment_failure",
          });
          this.setTaskStatus(node.taskId, "failed", stopReason, category);
          return { kind: "stopped", failureCode: category, reason: stopReason };
        }
      }
      if (report.passed) {
        const pathPolicy = resolveTaskPathPolicy(this.store.getTask(node.taskId));
        const hardChecks = inspectV02CHardChecks({
          candidate: storedCandidate,
          diffText: actualDiff,
          verifierReport: report,
          allowedPaths: pathPolicy.allowedPaths,
          forbiddenPaths: pathPolicy.forbiddenPaths,
          protectedPaths: pathPolicy.protectedPaths,
          effectiveAllowedPaths: pathPolicy.effectiveAllowedPaths,
          effectiveForbiddenPaths: pathPolicy.effectiveForbiddenPaths,
          hasAllowlistConstraint: pathPolicy.hasAllowlistConstraint,
          constraintError: pathPolicy.constraintError,
          constraints: pathPolicy.constraints,
          isIsolatedProject: pathPolicy.isIsolatedProject,
        });
        const failedChecks = hardChecks.filter((check) => !check.passed);
        if (failedChecks.length > 0) {
          if (canTransitionCandidate(candidate.status, "rejected")) {
            this.store.updateCandidateStatus(candidate.candidateId, "rejected");
          }
          const reason = `Hard check priority blocked delivery: ${failedChecks.map((item) => item.reason).join(" ")}`;
          this.recordDisagreement({
            taskId: node.taskId,
            requirementVersion: node.requirementVersion,
            round: candidate.round,
            nodeId: node.nodeId,
            attemptId: input.attempt.attemptId,
            candidateId: candidate.candidateId,
            candidateDigest: candidate.candidateDigest,
            category: "hard_check_violation",
            reason,
            criterionIds: ["AC-4"],
            evidenceRefs,
            nextAction: "block_delivery",
          });
          this.setTaskStatus(node.taskId, "blocked", reason, "hard_check_violation");
          return { kind: "stopped", failureCode: "hard_check_violation", reason };
        }
        const reviewNode = this.dispatchReview({
          taskId: node.taskId,
          requirementVersion: node.requirementVersion,
          candidate,
          planVersion: report.verificationPlanVersion,
        });
        this.setTaskStatus(
          node.taskId,
          "running",
          `All programmatic cases passed (${String(report.passedTests)}/${String(report.totalTests)}) and hard checks passed; fresh-session independent review dispatched.`,
          null,
        );
        return { kind: "dispatch_review", node: reviewNode };
      }

      const actualResults = failureActualResults(report);
      const criteriaIds = [...new Set(actualResults.map((item) => item.criterionId))].sort();
      const failureCategory = report.failureCode ?? "assertion_failed";
      const signature = failureObservationSignature({
        failureCategory,
        criteriaIds,
        actualResults,
      });
      const observation = this.store.insertV02CFailureObservation({
        taskId: node.taskId,
        requirementVersion: node.requirementVersion,
        developerRound: candidate.round,
        candidateId: candidate.candidateId,
        verificationPlanVersion: report.verificationPlanVersion,
        verificationNodeId: node.nodeId,
        verificationAttemptId: input.attempt.attemptId,
        failureCategory,
        criteriaIds,
        actualResults,
        signature,
        createdAt: this.nowIso(),
      });
      if (canTransitionCandidate(candidate.status, "rejected")) {
        this.store.updateCandidateStatus(candidate.candidateId, "rejected");
      }
      this.recordDisagreement({
        taskId: node.taskId,
        requirementVersion: node.requirementVersion,
        round: candidate.round,
        nodeId: node.nodeId,
        attemptId: input.attempt.attemptId,
        candidateId: candidate.candidateId,
        candidateDigest: candidate.candidateDigest,
        category: "implementation_defect",
        reason: `Programmatic cases found implementation defect on [${criteriaIds.join(", ")}]; minimal actual results are attached for controlled rework.`,
        criterionIds: criteriaIds,
        evidenceRefs,
        failureSignature: signature,
        nextAction: "rework_developer_if_progress_and_quota_allow",
      });
      const observations = this.store.listV02CFailureObservations(node.taskId, node.requirementVersion);
      if (isConsecutiveNoProgress(observations, observation)) {
        const reason = `Two consecutive developer rounds (r${String(observation.developerRound - 1)} and r${String(observation.developerRound)}) reproduced the same failure criteria, category, and actual results; automatic rework stopped to prevent a loop.`;
        this.recordDisagreement({
          taskId: node.taskId,
          requirementVersion: node.requirementVersion,
          round: candidate.round,
          nodeId: node.nodeId,
          attemptId: input.attempt.attemptId,
          candidateId: candidate.candidateId,
          candidateDigest: candidate.candidateDigest,
          category: "no_progress",
          reason,
          criterionIds: criteriaIds,
          evidenceRefs,
          failureSignature: signature,
          nextAction: "stop_auto_rework",
        });
        this.setTaskStatus(node.taskId, "blocked", reason, "no_progress_detected");
        return { kind: "stopped", failureCode: "no_progress_detected", reason };
      }
      const usage = this.getUsage(node.taskId);
      if (usage.developerReworkRounds >= usage.limits.maxReworkRounds) {
        const reason = `Developer rework limit reached (${String(usage.developerReworkRounds)}/${String(usage.limits.maxReworkRounds)}); no further developer round is dispatched.`;
        this.recordDisagreement({
          taskId: node.taskId,
          requirementVersion: node.requirementVersion,
          round: candidate.round,
          nodeId: node.nodeId,
          attemptId: input.attempt.attemptId,
          candidateId: candidate.candidateId,
          candidateDigest: candidate.candidateDigest,
          category: "execution_limit",
          reason,
          criterionIds: criteriaIds,
          evidenceRefs,
          nextAction: "stop_rework_limit",
        });
        this.setTaskStatus(node.taskId, "blocked", reason, "execution_limit_exceeded");
        return { kind: "stopped", failureCode: "execution_limit_exceeded", reason };
      }
      const nextRound = candidate.round + 1;
      const reworkNode = this.dispatchDevelop({
        taskId: node.taskId,
        requirementVersion: node.requirementVersion,
        round: nextRound,
        previousVerifyNode: finished.node,
      });
      this.setTaskStatus(
        node.taskId,
        "running",
        `Candidate ${candidate.candidateId} failed [${criteriaIds.join(", ")}] with objective defect evidence; rework round ${String(nextRound)} dispatched.`,
        null,
      );
      return { kind: "dispatch_rework", node: reworkNode };
  }

  commitReview(input: V02CReviewCommitInput): V02CWorkflowAction {
    return this.store.runInTransaction<V02CWorkflowAction>(() => {
      return this.commitReviewInTx(input);
    });
  }

  private commitReviewInTx(input: V02CReviewCommitInput): V02CWorkflowAction {
      const { node, candidate, disposition } = input;
      const context = this.assertCommitContext({
        taskId: node.taskId,
        nodeId: node.nodeId,
        attemptId: input.attempt.attemptId,
        leaseToken: input.attempt.leaseToken,
        expectedNodeType: "review",
      });
      const task = context.task;
      const storedCandidate = this.store.getCandidate(candidate.candidateId);
      if (
        storedCandidate === null ||
        storedCandidate.taskId !== task.taskId ||
        storedCandidate.requirementVersion !== node.requirementVersion ||
        storedCandidate.candidateId !== node.candidateId ||
        storedCandidate.candidateDigest !== node.candidateDigest ||
        storedCandidate.candidateDigest !== candidate.candidateDigest ||
        storedCandidate.status !== "sealed"
      ) {
        throw new Error("Completion rejected: review candidate is not the sealed current candidate bound to this review node.");
      }
      const planArtifacts = this.latestPlanArtifacts(task.taskId, node.requirementVersion);
      if (
        planArtifacts === null ||
        planArtifacts.plan.verificationPlanVersion !== node.verificationPlanVersion ||
        planArtifacts.plan.verificationPlanVersion !== input.report.verificationPlanVersion
      ) {
        throw new Error("Completion rejected: review report is not bound to the latest sealed plan revision.");
      }
      const frozenReq = this.store.getRequirementVersion(task.taskId, node.requirementVersion);
      if (
        frozenReq === null ||
        frozenReq.status !== "frozen" ||
        frozenReq.sourceDesignId === null ||
        frozenReq.frozenRequirementSummary === null
      ) {
        throw new Error("Completion rejected: frozen requirement/design binding is missing for review.");
      }
      const evidences = this.store.listEvidences(task.taskId);
      const verificationCandidates = evidences.filter(
        (ev) =>
          ev.valid &&
          ev.evidenceType === "verification_report" &&
          ev.candidateId === storedCandidate.candidateId &&
          ev.candidateDigest === storedCandidate.candidateDigest &&
          ev.nodeId !== null &&
          ev.attemptId !== null &&
          ev.requirementVersion === node.requirementVersion &&
          ev.verificationPlanVersion === planArtifacts.plan.verificationPlanVersion,
      );
      const verificationEv = sortEvidenceByExecutionOrder(this.store, verificationCandidates).at(-1);
      if (verificationEv === undefined || verificationEv.nodeId === null || verificationEv.attemptId === null) {
        throw new Error("Completion rejected: review lacks bound passing verification evidence for the current plan.");
      }
      const verifyNode = this.store.getNode(verificationEv.nodeId);
      const verifyAttempt = this.store.getAttempt(verificationEv.attemptId);
      if (
        verifyNode === null ||
        verifyAttempt === null ||
        verifyNode.status !== "completed" ||
        verifyAttempt.status !== "completed" ||
        !verifyAttempt.artifactSealed ||
        verifyAttempt.exitConfirmed !== true ||
        !evidenceDiskOk(this.evidenceBaseDir, verificationEv)
      ) {
        throw new Error("Completion rejected: bound verification attempt/report is incomplete, unconfirmed, or tampered.");
      }
      const parsedVerification = readJsonRecordSync(this.evidenceBaseDir, verificationEv.filePath);
      if (!parsedVerification.ok) throw new Error(`Completion rejected: ${parsedVerification.reason}`);
      const verificationCheck = validateV02BVerificationReportContent(parsedVerification.record, {
        taskId: task.taskId,
        candidate: storedCandidate,
        plan: planArtifacts.plan,
        expectedReqVersion: node.requirementVersion,
        expectedNodeId: verifyNode.nodeId,
        expectedAttemptId: verifyAttempt.attemptId,
        expectedReportPath: verificationEv.filePath,
        expectedTestPlanPath: planArtifacts.planEvidence.filePath,
        expectedTestPlanSha256: planArtifacts.planEvidence.contentSha256,
        expectedPassed: true,
      });
      if (!verificationCheck.ok || verificationCheck.passed !== true) {
        throw new Error(`Completion rejected: bound verification report is invalid or not passing: ${verificationCheck.ok ? "passed=false" : verificationCheck.reason}`);
      }
      const developerAttempt = this.store.getAttempt(storedCandidate.attemptId);
      const developerEvidence = evidences.find(
        (ev) =>
          ev.valid &&
          ev.evidenceType === "developer_report" &&
          ev.candidateId === storedCandidate.candidateId &&
          ev.candidateDigest === storedCandidate.candidateDigest &&
          ev.nodeId === storedCandidate.nodeId &&
          ev.attemptId === storedCandidate.attemptId &&
          ev.requirementVersion === node.requirementVersion,
      );
      if (
        developerAttempt === null ||
        developerAttempt.status !== "completed" ||
        developerEvidence === undefined ||
        !evidenceDiskOk(this.evidenceBaseDir, developerEvidence)
      ) {
        throw new Error("Completion rejected: developer report/attempt binding is missing or tampered for review.");
      }
      const parsedDeveloper = readJsonRecordSync(this.evidenceBaseDir, developerEvidence.filePath);
      if (!parsedDeveloper.ok) throw new Error(`Completion rejected: ${parsedDeveloper.reason}`);
      const expectedHandoff = this.resolveReworkHandoff(
        task.taskId,
        node.requirementVersion,
        storedCandidate.round,
      );
      const developerCheck = validateV02BDeveloperReportContent(parsedDeveloper.record, {
        sourceMode: task.configSnapshot["sourceMode"],
        taskId: task.taskId,
        requirementVersion: node.requirementVersion,
        round: storedCandidate.round,
        baselineRef: task.baselineRef,
        frozenDesignId: frozenReq.sourceDesignId,
        sourceRunId: storedCandidate.sourceRunId,
        diffPath: storedCandidate.diffPath,
        diffSha256: storedCandidate.diffSha256,
        snapshotSha256: storedCandidate.snapshotSha256,
        changedFiles: storedCandidate.changedFiles,
        expectedReworkHandoff: expectedHandoff,
      });
      if (!developerCheck.ok || developerCheck.developerSessionId === undefined) {
        throw new Error(`Completion rejected: developer report is invalid for review: ${developerCheck.ok ? "developer session missing" : developerCheck.reason}`);
      }
      const independence = persistedIndependenceFacts(task, developerAttempt, context.attempt);
      if (!independence.ok) {
        throw new Error(`Completion rejected: persisted independence facts are incomplete: ${independence.reason}`);
      }
      this.verifyCompletionFileOrThrow(input.reportRelPath, input.reportSha256, "review report");
      const parsedReview = readJsonRecordSync(this.evidenceBaseDir, input.reportRelPath);
      if (!parsedReview.ok) throw new Error(`Completion rejected: ${parsedReview.reason}`);
      const claimedDelivery = disposition === "approve";
      const reviewCheck = validateV02BReviewReportContent(parsedReview.record, {
        sourceMode: task.configSnapshot["sourceMode"],
        taskId: task.taskId,
        candidate: storedCandidate,
        frozenReq,
        expectedPlanVersion: planArtifacts.plan.verificationPlanVersion,
        expectedNodeId: node.nodeId,
        expectedAttemptId: context.attempt.attemptId,
        expectedReportPath: input.reportRelPath,
        expectedVerificationReportPath: verificationEv.filePath,
        expectedDeveloperSessionId: developerCheck.developerSessionId,
        expectedTesterSessionId: planArtifacts.plan.testerSessionId,
        expectedIndependencePolicy: independence.policy,
        actualIndependenceFacts: independence.facts,
        claimedDeliveryEligible: claimedDelivery,
      });
      if (!reviewCheck.ok || reviewCheck.deliveryEligible === undefined) {
        throw new Error(`Completion rejected: review report failed contract validation: ${reviewCheck.ok ? "delivery eligibility missing" : reviewCheck.reason}`);
      }
      if (JSON.stringify(parsedReview.record) !== JSON.stringify(input.report)) {
        throw new Error("Completion rejected: in-memory review report contradicts the sealed file on disk.");
      }
      if (claimedDelivery) {
        if (
          reviewCheck.deliveryEligible !== true ||
          parsedReview.record["status"] !== "passed" ||
          parsedReview.record["verdict"] !== "approve" ||
          parsedReview.record["failureCode"] !== null
        ) {
          throw new Error("Completion rejected: approve disposition contradicts the sealed non-approving review report.");
        }
      } else {
        if (reviewCheck.deliveryEligible !== false || parsedReview.record["status"] === "passed" || parsedReview.record["verdict"] === "approve") {
          throw new Error(`Completion rejected: ${disposition} disposition cannot consume a delivery-eligible or approving review report.`);
        }
        if (
          disposition === "requirement_ambiguous" &&
          (parsedReview.record["status"] !== "blocked" ||
            parsedReview.record["verdict"] !== "blocked" ||
            parsedReview.record["failureCode"] !== "design_needs_clarification")
        ) {
          throw new Error("Completion rejected: requirement ambiguity disposition does not match sealed report status.");
        }
        if (
          disposition === "independence_blocked" &&
          (parsedReview.record["status"] !== "blocked" ||
            parsedReview.record["verdict"] !== "blocked" ||
            parsedReview.record["failureCode"] === null)
        ) {
          throw new Error("Completion rejected: independence-blocked disposition does not match sealed report status.");
        }
      }
      const report = input.report;
      const reportFailureCode =
        disposition === "approve"
          ? null
          : disposition === "requirement_ambiguous"
            ? "design_needs_clarification"
            : disposition === "independence_blocked"
              ? (report.failureCode ?? "cross_model_unverified")
              : "review_changes_requested";
      const finished = this.finishAttemptInternal({
        taskId: node.taskId,
        nodeId: node.nodeId,
        attemptId: input.attempt.attemptId,
        leaseToken: input.attempt.leaseToken,
        outcome: "completed",
        failureCode: reportFailureCode,
        errorSummary: disposition === "approve" ? null : report.summary,
        resultSummary: report.summary,
        exitConfirmed: true,
        artifactSealed: true,
        elapsedMs: input.elapsedMs,
        telemetry: {
          ...(input.attempt.executionMode === "mock" ? MOCK_TELEMETRY : {}),
          ...(input.telemetry ?? {}),
          artifactRefs: { reportPath: input.reportRelPath },
        },
        evidences: [
          {
            evidenceType: "review_report",
            filePath: input.reportRelPath,
            contentSha256: input.reportSha256,
            candidateId: candidate.candidateId,
            candidateDigest: candidate.candidateDigest,
            requirementVersion: node.requirementVersion,
            verificationPlanVersion: report.verificationPlanVersion,
            summary: {
              reviewId: report.reviewId,
              reviewerSessionId: report.reviewerSessionId,
              verdict: report.verdict,
              disposition,
              deliveryEligible: report.deliveryEligible,
            },
          },
        ],
      });
      const evidenceRefs = [input.reportRelPath, report.verificationReportPath];
      if (disposition === "approve") {
        if (canTransitionCandidate(candidate.status, "verified")) {
          this.store.updateCandidateStatus(candidate.candidateId, "verified");
        }
        this.recordDisagreement({
          taskId: node.taskId,
          requirementVersion: node.requirementVersion,
          round: candidate.round,
          nodeId: node.nodeId,
          attemptId: input.attempt.attemptId,
          candidateId: candidate.candidateId,
          candidateDigest: candidate.candidateDigest,
          category: "candidate_passed",
          reason: report.summary,
          evidenceRefs,
          failureSignature: null,
          nextAction: "ready_for_delivery_after_authorization_recheck",
        });
        this.setTaskStatus(
          node.taskId,
          "ready_for_delivery",
          `Independent reviewer approved candidate ${candidate.candidateId}; full local authorization recheck completed atomically.`,
          null,
        );
        const verified = this.store.getCandidate(candidate.candidateId) ?? candidate;
        const authorizationRecheck = this.verifyCandidateAuthorization(
          task.taskId,
          verified.candidateId,
        );
        if (!authorizationRecheck.authorized) {
          throw new Error(
            `Completion rejected: final authorization recheck failed inside commitReview transaction (${authorizationRecheck.failureCode ?? "candidate_not_authorized"}): ${authorizationRecheck.reason}`,
          );
        }
        return { kind: "approved", candidate: verified };
      }
      if (disposition === "requirement_ambiguous") {
        const request = input.decisionRequest;
        if (request === undefined) {
          const reason = "Reviewer reported requirement ambiguity without a persisted decision request.";
          this.setTaskStatus(node.taskId, "blocked", reason, "requirement_ambiguous");
          return { kind: "stopped", failureCode: "requirement_ambiguous", reason };
        }
        const reviewDecisionEvidenceRefs = [
          ...(finished.evidences[0] !== undefined ? [finished.evidences[0].evidenceId] : []),
          verificationEv.evidenceId,
          ...evidenceRefs,
        ];
        const priorResolved = this.store
          .listV02CDecisions(node.taskId)
          .find(
            (item) =>
              item.status === "resolved" &&
              item.issueKey === request.issueKey &&
              item.requirementVersion === node.requirementVersion,
          );
        if (priorResolved !== undefined) {
          const reason = `Reviewer reported recurring ambiguity ${request.issueKey} on requirement v${String(node.requirementVersion)} after local decision ${priorResolved.decisionId} (${priorResolved.chosenOption ?? "unknown"}) was already resolved; stopped safely without creating a duplicate todo, continuing infinitely, or auto-approving.`;
          this.recordDisagreement({
            taskId: node.taskId,
            requirementVersion: node.requirementVersion,
            round: candidate.round,
            nodeId: node.nodeId,
            attemptId: input.attempt.attemptId,
            candidateId: candidate.candidateId,
            candidateDigest: candidate.candidateDigest,
            category: "acceptance_ambiguity",
            reason,
            criterionIds: input.requestedCriteriaIds ?? ["AC-3"],
            evidenceRefs: reviewDecisionEvidenceRefs,
            failureSignature: null,
            nextAction: "stop_repeated_decision_issue",
          });
          this.setTaskStatus(node.taskId, "blocked", reason, "decision_issue_repeated");
          return { kind: "stopped", failureCode: "decision_issue_repeated", reason };
        }
        const decisionRes = this.requestDecision({
          taskId: node.taskId,
          issueKey: request.issueKey,
          sourceRole: "reviewer",
          stageType: "review",
          round: candidate.round,
          nodeId: node.nodeId,
          attemptId: input.attempt.attemptId,
          candidateId: candidate.candidateId,
          requirementVersion: node.requirementVersion,
          question: request.question,
          description: request.description,
          options: request.options,
          recommendedOption: request.recommendedOption,
          evidenceRefs: reviewDecisionEvidenceRefs,
        });
        if (!decisionRes.ok || decisionRes.decision === null) {
          throw new Error(
            `Completion rejected: failed to persist reviewer decision (${decisionRes.failureCode ?? "requirement_ambiguous"}): ${decisionRes.reason}`,
          );
        }
        this.recordDisagreement({
          taskId: node.taskId,
          requirementVersion: node.requirementVersion,
          round: candidate.round,
          nodeId: node.nodeId,
          attemptId: input.attempt.attemptId,
          candidateId: candidate.candidateId,
          candidateDigest: candidate.candidateDigest,
          category: "acceptance_ambiguity",
          reason: request.description,
          criterionIds: input.requestedCriteriaIds ?? ["AC-3"],
          evidenceRefs: reviewDecisionEvidenceRefs,
          failureSignature: null,
          nextAction: "waiting_decision",
        });
        input.beforeDecisionPauseCommit?.();
        return { kind: "waiting_decision", decision: decisionRes.decision };
      }
      if (disposition === "insufficient_evidence") {
        const reason = input.reviewSessionReason ?? `Reviewer marked evidence insufficient on [${(input.requestedCriteriaIds ?? ["AC-3"]).join(", ")}]; Tester will supplement a new plan version without restarting Developer.`;
        this.recordDisagreement({
          taskId: node.taskId,
          requirementVersion: node.requirementVersion,
          round: candidate.round,
          nodeId: node.nodeId,
          attemptId: input.attempt.attemptId,
          candidateId: candidate.candidateId,
          candidateDigest: candidate.candidateDigest,
          category: "evidence_insufficient",
          reason,
          criterionIds: input.requestedCriteriaIds ?? ["AC-3"],
          evidenceRefs,
          failureSignature: null,
          nextAction: "supplement_test_plan_reuse_candidate",
        });
        const revisions = this.store
          .listV02CPlanRevisions(node.taskId)
          .filter((item) => item.requirementVersion === node.requirementVersion);
        const previous = revisions.at(-1);
        if (previous === undefined) throw new Error("Review requested supplemental evidence without an existing plan revision.");
        const supplementNode = this.dispatchTestPlan({
          taskId: node.taskId,
          requirementVersion: node.requirementVersion,
          revision: previous.revision + 1,
          previousPlanVersion: previous.verificationPlanVersion,
          reason: input.reviewSessionReason ?? "reviewer_evidence_insufficient",
          requestedByReviewNodeId: finished.node.nodeId,
        });
        this.store.appendEvent({
          taskId: node.taskId,
          requirementVersion: node.requirementVersion,
          nodeId: supplementNode.nodeId,
          round: supplementNode.round,
          candidateId: candidate.candidateId,
          eventType: "supplement_requested",
          processingResult: "applied",
          payload: {
            previousPlanVersion: previous.verificationPlanVersion,
            nextPlanRevision: previous.revision + 1,
            candidateReused: candidate.candidateId,
            criteria: input.requestedCriteriaIds ?? ["AC-3"],
            affectedEvidence: evidenceRefs,
          },
          createdAt: this.nowIso(),
        });
        this.setTaskStatus(
          node.taskId,
          "running",
          reason,
          null,
        );
        return { kind: "dispatch_supplement", node: supplementNode };
      }
      if (disposition === "implementation_defect") {
        if (canTransitionCandidate(candidate.status, "rejected")) {
          this.store.updateCandidateStatus(candidate.candidateId, "rejected");
        }
        this.recordDisagreement({
          taskId: node.taskId,
          requirementVersion: node.requirementVersion,
          round: candidate.round,
          nodeId: node.nodeId,
          attemptId: input.attempt.attemptId,
          candidateId: candidate.candidateId,
          candidateDigest: candidate.candidateDigest,
          category: "implementation_defect",
          reason: report.summary,
          criterionIds: input.requestedCriteriaIds ?? [],
          evidenceRefs,
          failureSignature: null,
          nextAction: "rework_developer_if_quota_allows",
        });
        const usage = this.getUsage(node.taskId);
        if (usage.developerReworkRounds >= usage.limits.maxReworkRounds) {
          const reason = `Reviewer confirmed implementation defect, but developer rework quota is exhausted (${String(usage.developerReworkRounds)}/${String(usage.limits.maxReworkRounds)}).`;
          this.setTaskStatus(node.taskId, "blocked", reason, "execution_limit_exceeded");
          return { kind: "stopped", failureCode: "execution_limit_exceeded", reason };
        }
        const reworkNode = this.dispatchDevelop({
          taskId: node.taskId,
          requirementVersion: node.requirementVersion,
          round: candidate.round + 1,
        });
        this.setTaskStatus(node.taskId, "running", `Reviewer confirmed implementation defect; rework round ${String(candidate.round + 1)} dispatched.`, null);
        return { kind: "dispatch_rework", node: reworkNode };
      }
      const failureCode = report.failureCode ?? "cross_model_unverified";
      if (canTransitionCandidate(candidate.status, "rejected")) {
        this.store.updateCandidateStatus(candidate.candidateId, "rejected");
      }
      this.recordDisagreement({
        taskId: node.taskId,
        requirementVersion: node.requirementVersion,
        round: candidate.round,
        nodeId: node.nodeId,
        attemptId: input.attempt.attemptId,
        candidateId: candidate.candidateId,
        candidateDigest: candidate.candidateDigest,
        category: "independence_blocked",
        reason: report.summary,
        evidenceRefs,
        failureSignature: null,
        nextAction: "block_delivery",
      });
      this.setTaskStatus(node.taskId, "blocked", report.summary, failureCode);
      return { kind: "stopped", failureCode, reason: report.summary };
  }

  verifyCandidateAuthorization(
    taskId: string,
    candidateId: string,
    options?: { readonly allowDeliveringStatus?: boolean },
  ): CandidateAuthorizationResult {
    return authorizeCurrentCandidate(this, taskId, candidateId, options);
  }

  getCandidateTraces(taskId: string): readonly V02CCandidateTrace[] {
    const task = this.store.getTask(taskId);
    if (task === null) return [];
    const evidences = this.store.listEvidences(taskId);
    return this.store
      .listCandidates(taskId)
      .filter((candidate) => candidate.requirementVersion === task.currentRequirementVersion)
      .map((candidate) => {
        const verificationEvs = sortEvidenceByExecutionOrder(this.store, evidences.filter(
          (ev) =>
            ev.evidenceType === "verification_report" &&
            ev.candidateId === candidate.candidateId &&
            ev.valid,
        ));
        const latestVerification = verificationEvs.at(-1);
        const latestSummary = latestVerification?.summary;
        const passed = typeof latestSummary?.["passed"] === "boolean" ? latestSummary["passed"] : null;
        const failedCriteria: string[] = [];
        for (const evidence of verificationEvs) {
          const rawCriteria = evidence.summary["failedCriteria"];
          if (evidence.summary["passed"] === false && Array.isArray(rawCriteria)) {
            for (const item of rawCriteria) {
              if (typeof item === "string" && !failedCriteria.includes(item)) failedCriteria.push(item);
            }
          }
        }
        return {
          candidateId: candidate.candidateId,
          round: candidate.round,
          sourceRunId: candidate.sourceRunId,
          candidateDigest: candidate.candidateDigest,
          diffPath: candidate.diffPath,
          developerReportPath: candidate.reportPath,
          status: candidate.status,
          verificationPlanVersions: [
            ...new Set(
              verificationEvs
                .map((ev) => ev.verificationPlanVersion)
                .filter((version): version is string => version !== null),
            ),
          ],
          verificationPassed: passed,
          reviewReportPaths: sortEvidenceByExecutionOrder(
            this.store,
            evidences.filter(
              (ev) =>
                ev.evidenceType === "review_report" &&
                ev.candidateId === candidate.candidateId &&
                ev.valid,
            ),
          ).map((ev) => ev.filePath),
          failedCriteria,
          authorization: this.verifyCandidateAuthorization(taskId, candidate.candidateId),
        };
      });
  }

  getHardChecksForCandidate(taskId: string, candidateId: string): readonly V02CHardCheckResult[] {
    const task = this.store.getTask(taskId);
    const candidate = this.store.getCandidate(candidateId);
    if (task === null || candidate === null) return [];
    const planArtifacts = this.latestPlanArtifacts(taskId, task.currentRequirementVersion);
    if (planArtifacts === null) return [];
    const verificationCandidates = this.store.listEvidences(taskId).filter(
        (ev) =>
          ev.valid &&
          ev.evidenceType === "verification_report" &&
          ev.candidateId === candidateId &&
          ev.requirementVersion === task.currentRequirementVersion &&
          ev.verificationPlanVersion === planArtifacts.plan.verificationPlanVersion,
      );
    const verificationEv = sortEvidenceByExecutionOrder(this.store, verificationCandidates).at(-1);
    if (verificationEv?.nodeId === null || verificationEv?.nodeId === undefined || verificationEv.attemptId === null) {
      return [];
    }
    const parsed = readJsonRecordSync(this.evidenceBaseDir, verificationEv.filePath);
    if (!parsed.ok) return [];
    const checked = validateV02BVerificationReportContent(parsed.record, {
      taskId,
      candidate,
      plan: planArtifacts.plan,
      expectedReqVersion: task.currentRequirementVersion,
      expectedNodeId: verificationEv.nodeId,
      expectedAttemptId: verificationEv.attemptId,
      expectedReportPath: verificationEv.filePath,
      expectedTestPlanPath: planArtifacts.planEvidence.filePath,
      expectedTestPlanSha256: planArtifacts.planEvidence.contentSha256,
      expectedPassed: true,
    });
    if (!checked.ok || checked.report === undefined) return [];
    let diffText: string;
    try {
      diffText = readFileSync(resolveEvidencePath(this.evidenceBaseDir, candidate.diffPath), "utf8");
    } catch {
      return [];
    }
    const pathPolicy = resolveTaskPathPolicy(task);
    return inspectV02CHardChecks({
      candidate,
      diffText,
      verifierReport: checked.report,
      allowedPaths: pathPolicy.allowedPaths,
      forbiddenPaths: pathPolicy.forbiddenPaths,
      protectedPaths: pathPolicy.protectedPaths,
      effectiveAllowedPaths: pathPolicy.effectiveAllowedPaths,
      effectiveForbiddenPaths: pathPolicy.effectiveForbiddenPaths,
      hasAllowlistConstraint: pathPolicy.hasAllowlistConstraint,
      constraintError: pathPolicy.constraintError,
      constraints: pathPolicy.constraints,
      isIsolatedProject: pathPolicy.isIsolatedProject,
    });
  }

  markNeedsInspection(taskId: string, reason: string, failureCode: string): TaskRecord {
    const task = this.store.getTask(taskId);
    if (task === null) throw new Error(`Task not found: ${taskId}`);
    if (task.status === "needs_inspection" || !canTransitionTask(task.status, "needs_inspection")) {
      return task;
    }
    return this.setTaskStatus(taskId, "needs_inspection", reason, failureCode);
  }

  inspectRecovery(
    taskId: string,
    options?: { readonly readOnly?: boolean; readonly allowedLeaseToken?: string },
  ): RecoveryInspectionResult {
    const inspect = () => inspectWorkflowRecovery(this, this.nowMs, this.setTaskStatus.bind(this), taskId, options);
    // The lease snapshot and any recovery writes must belong to one SQLite transaction.
    return options?.readOnly ? inspect() : this.store.runInTransaction(inspect);
  }
}
