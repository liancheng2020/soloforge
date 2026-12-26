import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { detectCanonicalModelFamily, isSameModelOrVersionSnapshot } from "./adapterCommon.js";
import { isShortModelAlias } from "./executionConfig.js";
import { isPidAlive } from "./processExecutor.js";
import { resolveEvidencePath } from "./redaction.js";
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
  deriveV02BIndependenceOutcome,
  validateV02BDesignReportContent,
  validateV02BDeveloperReportContent,
  validateV02BMinimalFailureHandoff,
  validateV02BReviewReportContent,
  validateV02BSealedTestPlanContent,
  validateV02BVerificationReportContent,
  type V02BIndependenceFacts,
} from "./v02bContracts.js";
import { resolveTaskPathPolicy } from "./pathPolicy.js";
import type { V02BReviewReport } from "./v02bRunner.js";
import type { V02BMinimalFailureHandoff, V02BSealedTestPlan, V02BVerificationReport } from "./v02bVerifier.js";
import {
  checkV02CDispatchQuota,
  classifyVerifierFailure,
  failureActualResults,
  failureObservationSignature,
  inspectV02CHardChecks,
  isConsecutiveNoProgress,
  limitsFromPolicy,
  sortEvidenceByExecutionOrder,
  summarizeV02CUsage,
} from "./v02cPolicies.js";
import type {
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
  isIndependencePolicy,
  isRecord,
  type BillingMode,
  type IndependencePolicy,
  type NumberedAcceptanceCriterion,
  type UsageDataSource,
} from "./types.js";
import { resolveLatestTesterPlan, validateTesterPlanPair } from "./workbenchEvidenceValidator.js";

export interface V02CCreateTaskInput {
  readonly taskId: string;
  readonly workspaceKey: string;
  readonly baselineRef: string;
  readonly rawRequirement: string;
  readonly configSnapshot: Readonly<Record<string, unknown>>;
  readonly evidenceDir: string;
  readonly limits: V02CLimits;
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

type StoredRoleLaunchLimits = Readonly<Partial<Record<"designer" | "tester" | "developer" | "reviewer", number>>>;

function parseStoredRoleLaunchLimits(value: unknown): StoredRoleLaunchLimits | null {
  if (!isRecord(value)) return null;
  const result: Partial<Record<"designer" | "tester" | "developer" | "reviewer", number>> = {};
  for (const role of ["designer", "tester", "developer", "reviewer"] as const) {
    const item = value[role];
    if (typeof item !== "number" || !Number.isSafeInteger(item) || item < 1 || item > 4) return null;
    result[role] = item;
  }
  return result;
}

function storedRoleLaunchLimits(task: TaskRecord | null): StoredRoleLaunchLimits | undefined {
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
  readonly telemetry?: {
    readonly cliVersion?: string | null;
    readonly requestedModel?: string | null;
    readonly returnedModel?: string | null;
    readonly verifiedUpstreamModel?: string | null;
    readonly modelVerificationStatus?: ExecutionAttemptRecord["modelVerificationStatus"];
    readonly usageSource?: UsageDataSource | null;
    readonly billingMode?: BillingMode | null;
    readonly cliLaunchCount?: number | null;
    readonly totalTokens?: number | null;
    readonly costUsd?: number | null;
    readonly artifactRefs?: Readonly<Record<string, string | null>>;
  };
}

export interface V02CFinishAttemptResult {
  readonly task: TaskRecord;
  readonly node: ExecutionNodeRecord;
  readonly attempt: ExecutionAttemptRecord;
  readonly candidate: CandidateRecord | null;
  readonly evidences: readonly EvidenceRecord[];
}

export type V02CWorkflowAction =
  | { readonly kind: "dispatch_review"; readonly node: ExecutionNodeRecord }
  | { readonly kind: "dispatch_rework"; readonly node: ExecutionNodeRecord }
  | { readonly kind: "dispatch_supplement"; readonly node: ExecutionNodeRecord }
  | { readonly kind: "retry_verify"; readonly node: ExecutionNodeRecord }
  | { readonly kind: "waiting_decision"; readonly decision: V02CDecisionRecord }
  | { readonly kind: "approved"; readonly candidate: CandidateRecord }
  | { readonly kind: "stopped"; readonly failureCode: string; readonly reason: string }; 

export interface V02CDesignCommitInput {
  readonly node: ExecutionNodeRecord;
  readonly attempt: ExecutionAttemptRecord;
  readonly elapsedMs: number;
  readonly frozenRequirementSummary: string;
  readonly acceptanceCriteria: readonly NumberedAcceptanceCriterion[];
  readonly sourceDesignId: string;
  readonly evidence: EvidenceInput;
  readonly resultSummary: string;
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

function readJsonRecordSync(
  evidenceBaseDir: string,
  relPath: string,
): { readonly ok: true; readonly record: Readonly<Record<string, unknown>> } | { readonly ok: false; readonly reason: string } {
  let raw: string;
  try {
    raw = readFileSync(resolveEvidencePath(evidenceBaseDir, relPath), "utf8");
  } catch {
    return { ok: false, reason: `Evidence JSON could not be read: ${relPath}.` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return { ok: false, reason: `Evidence JSON is malformed: ${relPath}.` };
  }
  if (!isRecord(parsed)) {
    return { ok: false, reason: `Evidence JSON must be an object: ${relPath}.` };
  }
  return { ok: true, record: parsed };
}

function evidenceDiskOk(
  evidenceBaseDir: string,
  record: EvidenceRecord,
): boolean {
  if (!existsSync(resolveEvidencePath(evidenceBaseDir, record.filePath))) {
    return false;
  }
  const actual = computeFileSha256Sync(resolveEvidencePath(evidenceBaseDir, record.filePath));
  return actual !== null && actual === record.contentSha256;
}

export class V02COrchestrator {
  readonly store: SqliteStateStore;
  readonly evidenceBaseDir: string;
  private readonly nowMs: () => number;
  private readonly base: TaskOrchestrator;

  constructor(
    store: SqliteStateStore,
    evidenceBaseDir: string,
    options?: { readonly now?: () => number },
  ) {
    this.store = store;
    this.evidenceBaseDir = path.resolve(evidenceBaseDir);
    this.nowMs = options?.now ?? (() => Date.now());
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
      const policy = this.store.upsertV02CTaskPolicy({
        taskId: input.taskId,
        maxStageMs: input.limits.maxStageMs,
        maxTaskMs: input.limits.maxTaskMs,
        maxReworkRounds: input.limits.maxReworkRounds,
        maxRoleStarts: input.limits.maxRoleStarts,
        maxSafeRetries: input.limits.maxSafeRetries,
        decisionTtlMs: input.limits.decisionTtlMs,
        createdAt: created.task.createdAt,
      });
      return { ...created, policy };
    });
  }

  getPolicy(taskId: string): V02CTaskPolicy {
    const policy = this.store.getV02CTaskPolicy(taskId);
    if (policy === null) {
      throw new Error(`V02-C policy missing for task ${taskId}.`);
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
    );
    return task?.configSnapshot["sourceMode"] === "real_cli"
      ? { ...usage, modelApiRequests: null, costNote: "Actual API requests and aggregate billing are unverified." }
      : usage;
  }

  acquireWorkspaceLease(input: {
    readonly workspaceKey: string;
    readonly taskId: string;
    readonly reason?: string;
  }): ReturnType<TaskOrchestrator["acquireWorkspaceLease"]> {
    return this.base.acquireWorkspaceLease({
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
        status: decision.status,
        chosenOption: decision.chosenOption,
        resultingRequirementVersion: decision.resultingRequirementVersion,
        ...payload,
      },
      createdAt: this.nowIso(),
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
      if (task.status === "cancelled" || task.status === "completed" || task.status === "failed") {
        return {
          ok: false,
          deduplicated: false,
          decision: null,
          failureCode: "invalid_state_transition",
          reason: `Cannot request a decision for terminal task ${task.taskId} (${task.status}).`,
        };
      }
      const optionIds = new Set<string>();
      for (const option of input.options) {
        if (!option.option.trim() || optionIds.has(option.option)) {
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
          reason: `Recommended option ${input.recommendedOption} is not one of the offered options.`,
        };
      }
      const nowMs = this.nowMs();
      const nowIso = new Date(nowMs).toISOString();
      const existing = this.store.getV02CPendingDecision(task.taskId, input.issueKey);
      if (existing !== null) {
        if (Date.parse(existing.expiresAt) > nowMs) {
          return {
            ok: true,
            deduplicated: true,
            decision: existing,
            failureCode: null,
            reason: `Issue ${input.issueKey} already has one active pending decision ${existing.decisionId}; no duplicate todo was created.`,
          };
        }
        const expired = this.store.updateV02CDecision({
          decisionId: existing.decisionId,
          status: "expired",
          statusReason: "Decision expired before reprocessing the same issue.",
        });
        this.appendDecisionEvent(task, "decision_expired", expired);
      }
      const policy = this.getPolicy(task.taskId);
      const decisionId = makeId("decision", nowMs);
      const decision = this.store.insertV02CDecision({
        decisionId,
        taskId: task.taskId,
        issueKey: input.issueKey,
        nodeId: input.nodeId ?? null,
        attemptId: input.attemptId ?? null,
        requirementVersion: input.requirementVersion ?? task.currentRequirementVersion,
        candidateId: input.candidateId ?? null,
        question: input.question,
        description: input.description,
        options: input.options,
        recommendedOption: input.recommendedOption,
        evidenceRefs: input.evidenceRefs,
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
      this.appendDecisionEvent(task, "decision_requested", decision);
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
      const expired = this.store.expirePendingV02CDecisions(
        taskId,
        this.nowIso(),
        "Decision validity deadline passed; no automatic approval was granted.",
      );
      for (const decision of expired) {
        this.appendDecisionEvent(task, "decision_expired", decision);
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
      if (decision.status === "resolved") {
        if (decision.chosenOption === input.option) {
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
      if (Date.parse(decision.expiresAt) <= nowMs) {
        const expired = this.store.updateV02CDecision({
          decisionId: decision.decisionId,
          status: "expired",
          statusReason: "Decision validity deadline passed before submission.",
        });
        this.appendDecisionEvent(task, "decision_expired", expired);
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
      if (recovery.verdict !== "waiting_decision") {
        if (recovery.verdict === "needs_inspection") {
          this.markNeedsInspection(task.taskId, recovery.summary, recovery.failureCodes[0] ?? "unknown_process_state");
        }
        return reject(
          recovery.verdict === "blocked_active_writer" ? "recovery_active_writer" : "recovery_needs_inspection",
          recovery.summary,
        );
      }
      const nowIso = new Date(nowMs).toISOString();
      let resultingRequirementVersion: number | null = task.currentRequirementVersion;
      let updatedTask = task;
      const change = option.requirementChange;
      if (change !== undefined) {
        const currentReq = this.store.getRequirementVersion(task.taskId, task.currentRequirementVersion);
        if (currentReq === null) {
          return reject("evidence_missing", "Current requirement version is missing.");
        }
        const alreadySuffixed = currentReq.rawRequirement.includes(`[人工裁决 ${decision.decisionId}]`);
        const nextRaw = alreadySuffixed
          ? currentReq.rawRequirement
          : `${currentReq.rawRequirement}${change.rawRequirementSuffix}`;
        const created = this.base.createNewRequirementVersion({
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
      }
      const resolved = this.store.updateV02CDecision({
        decisionId: decision.decisionId,
        status: "resolved",
        resolvedAt: nowIso,
        chosenOption: option.option,
        finalDecisionSummary: `${option.label} — ${option.impact}`,
        resultingRequirementVersion,
        statusReason: "Locally adjudicated by human; no automatic approval outside the offered options.",
      });
      this.appendDecisionEvent(updatedTask, "decision_resolved", resolved, {
        option: option.option,
        changeReason: change?.reason ?? null,
      });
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
        }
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
      if (
        lease === null ||
        lease.taskId !== task.taskId ||
        lease.status !== "active" ||
        lease.leaseToken !== input.workspaceLeaseToken
      ) {
        return { started: false, failureCode: "writer_lease_busy", reason: `Workspace ${task.workspaceKey} is not held by task ${task.taskId} under the supplied token.`, quotaDenied: false };
      }
      const policy = this.getPolicy(task.taskId);
      const roleMaxLaunches = storedRoleLaunchLimits(task);
      const usage = summarizeV02CUsage(
        this.store.listV02CUsage(task.taskId),
        limitsFromPolicy(policy),
        roleMaxLaunches,
      );
      const category = node.role === "verifier" ? "programmatic_verify" : "role_start";
      const previousProgrammatic = this.store
        .listV02CUsage(task.taskId)
        .filter((entry) => entry.nodeId === node.nodeId && entry.category === "programmatic_verify").length;
      const safeRetry = category === "programmatic_verify" && previousProgrammatic > 0;
      const denial = checkV02CDispatchQuota({
        category,
        usage,
        ...(category === "role_start" ? { role: node.role } : {}),
        ...(category === "role_start" && node.role !== "verifier" && roleMaxLaunches?.[node.role] !== undefined
          ? { roleLimit: roleMaxLaunches[node.role] }
          : {}),
        logicalRound: node.round,
        safeRetry,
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
          statusReason: `Dispatching ${node.nodeKey} attempt ${String(node.latestAttemptNo + 1)}.`,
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
      const attemptNo = node.latestAttemptNo + 1;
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
      this.store.insertV02CUsageLedger({
        quotaKey: `attempt:${attemptId}`,
        taskId: task.taskId,
        nodeId: node.nodeId,
        attemptId,
        role: node.role,
        category,
        units: 1,
        modelApiRequests: input.executionMode === "real_cli" ? null : 0,
        safeRetry,
        logicalRound: node.round,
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
        eventType: safeRetry ? "safe_retry_scheduled" : "attempt_started",
        processingResult: "applied",
        payload: {
          nodeKey: node.nodeKey,
          nodeType: node.nodeType,
          role: node.role,
          executorKind: input.executorKind,
          executionMode: input.executionMode,
          quotaCategory: category,
          safeRetry,
          modelApiRequests: input.executionMode === "real_cli" ? null : 0,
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
    if (Date.parse(attempt.leaseExpiresAt) <= Date.now()) {
      throw new Error(`Completion rejected: attempt lease ${attempt.attemptId} is expired.`);
    }
    const workspaceLease = this.store.getWorkspaceLease(task.workspaceKey);
    if (
      workspaceLease === null ||
      workspaceLease.status !== "active" ||
      workspaceLease.taskId !== task.taskId ||
      workspaceLease.attemptId !== attempt.attemptId
    ) {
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
    if (node.activeAttemptId !== attempt.attemptId || attempt.leaseToken !== input.leaseToken) {
      throw new Error(`Stale lease or active attempt mismatch while finishing ${input.attemptId}.`);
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
      ...(input.telemetry?.requestedModel !== undefined ? { requestedModel: input.telemetry.requestedModel } : {}),
      ...(input.telemetry?.returnedModel !== undefined ? { returnedModel: input.telemetry.returnedModel } : {}),
      ...(input.telemetry?.verifiedUpstreamModel !== undefined ? { verifiedUpstreamModel: input.telemetry.verifiedUpstreamModel } : {}),
      ...(input.telemetry?.modelVerificationStatus !== undefined ? { modelVerificationStatus: input.telemetry.modelVerificationStatus } : {}),
      ...(input.telemetry?.usageSource !== undefined ? { usageSource: input.telemetry.usageSource } : {}),
      ...(input.telemetry?.billingMode !== undefined ? { billingMode: input.telemetry.billingMode } : {}),
      ...(input.telemetry?.cliLaunchCount !== undefined ? { cliLaunchCount: input.telemetry.cliLaunchCount } : {}),
      ...(input.telemetry?.totalTokens !== undefined ? { totalTokens: input.telemetry.totalTokens } : {}),
      ...(input.telemetry?.costUsd !== undefined ? { costUsd: input.telemetry.costUsd } : {}),
      ...(input.telemetry?.artifactRefs !== undefined ? { artifactRefs: { ...attempt.artifactRefs, ...input.telemetry.artifactRefs } } : {}),
    });
    this.store.completeV02CUsage(attempt.attemptId, input.elapsedMs, nowIso);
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
      },
      createdAt: nowIso,
    });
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

  abortAttempt(input: Omit<V02CFinishAttemptInput, "evidences" | "candidate" | "telemetry">): V02CFinishAttemptResult {
    return this.store.runInTransaction(() => this.finishAttemptInternal(input));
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
    return this.store.runInTransaction(() => this.setTaskStatus(taskId, target, reason, failureCode));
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
    const existingReviews = this.store
      .listNodes(input.taskId)
      .filter(
        (node) =>
          node.nodeType === "review" &&
          node.candidateId === input.candidate.candidateId &&
          node.verificationPlanVersion === input.planVersion,
      );
    const sequence = existingReviews.length + 1;
    const completedVerify = this.store
      .listNodes(input.taskId)
      .filter(
        (node) =>
          node.nodeType === "verify" &&
          node.status === "completed" &&
          node.candidateId === input.candidate.candidateId &&
          node.verificationPlanVersion === input.planVersion,
      )
      .at(-1);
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
      dependencies:
        completedVerify !== undefined
          ? [{ dependsOnNodeId: completedVerify.nodeId, dependencyType: "verification" }]
          : [],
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
          },
        },
        evidences: [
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
        ],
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
    });
  }

  commitReview(input: V02CReviewCommitInput): V02CWorkflowAction {
    return this.store.runInTransaction<V02CWorkflowAction>(() => {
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
      const independence = this.persistedIndependenceFacts(task, developerAttempt, context.attempt);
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
        const decisionRes = this.requestDecision({
          taskId: node.taskId,
          issueKey: request.issueKey,
          nodeId: node.nodeId,
          attemptId: input.attempt.attemptId,
          candidateId: candidate.candidateId,
          requirementVersion: node.requirementVersion,
          question: request.question,
          description: request.description,
          options: request.options,
          recommendedOption: request.recommendedOption,
          evidenceRefs,
        });
        if (!decisionRes.ok || decisionRes.decision === null) {
          const reason = decisionRes.reason;
          this.setTaskStatus(node.taskId, "blocked", reason, decisionRes.failureCode ?? "requirement_ambiguous");
          return { kind: "stopped", failureCode: decisionRes.failureCode ?? "requirement_ambiguous", reason };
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
          evidenceRefs,
          failureSignature: null,
          nextAction: "waiting_decision",
        });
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
    });
  }

  private persistedIndependenceFacts(
    task: TaskRecord,
    developerAttempt: ExecutionAttemptRecord,
    reviewerAttempt: ExecutionAttemptRecord,
  ): { readonly ok: true; readonly policy: IndependencePolicy; readonly facts: V02BIndependenceFacts } | { readonly ok: false; readonly reason: string } {
    const policy = task.configSnapshot["independencePolicy"];
    if (!isIndependencePolicy(policy)) {
      return { ok: false, reason: "Persisted task has no valid independencePolicy." };
    }
    const roles = task.configSnapshot["roles"];
    if (!isRecord(roles)) return { ok: false, reason: "Persisted task roles snapshot is missing." };
    const devCfg = roles["developer"];
    const revCfg = roles["reviewer"];
    if (!isRecord(devCfg) || !isRecord(revCfg)) {
      return { ok: false, reason: "Persisted task lacks developer/reviewer role bindings." };
    }
    const devTool = devCfg["toolKind"];
    const revTool = revCfg["toolKind"];
    const devMode = devCfg["executionMode"];
    const revMode = revCfg["executionMode"];
    if (
      typeof devTool !== "string" ||
      typeof revTool !== "string" ||
      typeof devMode !== "string" ||
      typeof revMode !== "string" ||
      devMode !== developerAttempt.executionMode ||
      revMode !== reviewerAttempt.executionMode ||
      devTool !== developerAttempt.executorKind ||
      revTool !== reviewerAttempt.executorKind
    ) {
      return { ok: false, reason: "Persisted developer/reviewer attempts do not match frozen role configuration." };
    }
    const isVerified = (mode: string, attempt: ExecutionAttemptRecord): boolean =>
      mode === "real_cli" &&
      attempt.executionMode === "real_cli" &&
      attempt.modelVerificationStatus === "verified" &&
      attempt.verifiedUpstreamModel !== null &&
      attempt.verifiedUpstreamModel.trim().length > 0 &&
      !isShortModelAlias(attempt.verifiedUpstreamModel);
    const developerModelVerified = isVerified(devMode, developerAttempt);
    const reviewerModelVerified = isVerified(revMode, reviewerAttempt);
    const observed = (verified: boolean, attempt: ExecutionAttemptRecord): string | null => {
      if (verified && attempt.verifiedUpstreamModel !== null) return attempt.verifiedUpstreamModel.trim();
      const returned = attempt.returnedModel?.trim() ?? "";
      return returned.length > 0 ? returned : null;
    };
    const devObserved = observed(developerModelVerified, developerAttempt);
    const revObserved = observed(reviewerModelVerified, reviewerAttempt);
    let differentModels: boolean | null = null;
    if (devObserved !== null && revObserved !== null) {
      const a = devObserved.toLowerCase();
      const b = revObserved.toLowerCase();
      if (a === b || isSameModelOrVersionSnapshot(a, b) || isSameModelOrVersionSnapshot(b, a)) {
        differentModels = false;
      } else if (!isShortModelAlias(devObserved) && !isShortModelAlias(revObserved)) {
        differentModels = true;
      }
    }
    const devFamily = devObserved !== null ? detectCanonicalModelFamily(devObserved) : null;
    const revFamily = revObserved !== null ? detectCanonicalModelFamily(revObserved) : null;
    const differentModelFamilies =
      devFamily !== null && revFamily !== null ? devFamily.trim().toLowerCase() !== revFamily.trim().toLowerCase() : null;
    return {
      ok: true,
      policy,
      facts: {
        differentTools: devTool !== revTool,
        differentModels,
        differentModelFamilies,
        developerModelVerified,
        reviewerModelVerified,
        developerCanonicalFamily: devFamily,
        reviewerCanonicalFamily: revFamily,
      },
    };
  }

  verifyCandidateAuthorization(taskId: string, candidateId: string): CandidateAuthorizationResult {
    const task = this.store.getTask(taskId);
    const candidate = this.store.getCandidate(candidateId);
    const fallbackDigest = candidate?.candidateDigest ?? "unknown";
    const fallbackVersion = candidate?.requirementVersion ?? task?.currentRequirementVersion ?? 0;
    const deny = (failureCode: string, reason: string): CandidateAuthorizationResult => ({
      authorized: false,
      taskId,
      candidateId,
      candidateDigest: fallbackDigest,
      requirementVersion: fallbackVersion,
      verificationPlanVersion: null,
      failureCode,
      reason,
      matchedEvidenceIds: [],
    });
    if (task === null || task.workflowMode !== "four_role_v02c") {
      return deny("workflow_mode_unsupported", "Candidate authorization requires a persisted four_role_v02c task.");
    }
    if (task.status !== "ready_for_delivery") {
      return deny("task_cancelled", `Task is ${task.status}; only locally ready_for_delivery tasks can authorize a candidate.`);
    }
    if (this.store.listAttempts(taskId).some((attempt) => attempt.status === "running" || hasUnconfirmedExit(attempt))) {
      return deny("exit_unconfirmed", "Cannot authorize a candidate while an execution outcome is unresolved.");
    }
    if (candidate === null || candidate.taskId !== taskId || candidate.requirementVersion !== task.currentRequirementVersion) {
      return deny("candidate_not_authorized", "Candidate is missing or belongs to an old requirement version.");
    }
    if (candidate.status !== "verified") {
      return deny("candidate_not_authorized", `Candidate status is ${candidate.status}, expected verified.`);
    }
    const currentCandidates = this.store
      .listCandidates(taskId)
      .filter((item) => item.requirementVersion === task.currentRequirementVersion)
      .sort((a, b) => a.round - b.round || a.createdAt.localeCompare(b.createdAt));
    if (currentCandidates.at(-1)?.candidateId !== candidateId) {
      return deny("candidate_not_authorized", "Only the latest candidate of the current requirement may be authorized.");
    }
    const frozenReq = this.store.getRequirementVersion(taskId, task.currentRequirementVersion);
    if (frozenReq === null || frozenReq.status !== "frozen" || frozenReq.sourceDesignId === null) {
      return deny("evidence_missing", "Frozen requirement/design binding is missing.");
    }
    const evidences = this.store.listEvidences(taskId);
    const designNode = this.store
      .listNodes(taskId)
      .find(
        (node) =>
          node.nodeType === "design" &&
          node.status === "completed" &&
          node.requirementVersion === task.currentRequirementVersion,
      );
    if (designNode === undefined) {
      return deny("evidence_missing", "Completed design node is missing for the current requirement.");
    }
    const designAttempt =
      this.store
        .listAttemptsForNode(designNode.nodeId)
        .find((item) => item.attemptNo === designNode.latestAttemptNo) ?? null;
    if (
      designAttempt === null ||
      designAttempt.status !== "completed" ||
      !designAttempt.artifactSealed ||
      designAttempt.exitConfirmed !== true
    ) {
      return deny("candidate_evidence_mismatch", "Design evidence is not bound to a completed sealed exit-confirmed attempt.");
    }
    const designEv = evidences.find(
      (ev) =>
        ev.valid &&
        ev.evidenceType === "design_report" &&
        ev.nodeId === designNode.nodeId &&
        ev.attemptId === designAttempt.attemptId &&
        ev.requirementVersion === task.currentRequirementVersion,
    );
    if (designEv === undefined || !evidenceDiskOk(this.evidenceBaseDir, designEv)) {
      return deny("evidence_missing", "Design report evidence is missing, unbound, or failed disk integrity verification.");
    }
    const parsedDesign = readJsonRecordSync(this.evidenceBaseDir, designEv.filePath);
    if (!parsedDesign.ok) return deny("candidate_evidence_mismatch", parsedDesign.reason);
    const pathPolicy = resolveTaskPathPolicy(task);
    const designCheck = validateV02BDesignReportContent(parsedDesign.record, {
      sourceMode: task.configSnapshot["sourceMode"],
      taskId,
      requirementVersion: task.currentRequirementVersion,
      baselineRef: task.baselineRef,
      rawRequirement: frozenReq.rawRequirement,
      requirementSummary: frozenReq.frozenRequirementSummary ?? "",
      acceptanceCriteria: frozenReq.acceptanceCriteria,
      sourceDesignId: frozenReq.sourceDesignId,
      expectedAllowedPaths: pathPolicy.allowedPaths,
      expectedProtectedPaths: pathPolicy.protectedPaths,
    });
    if (!designCheck.ok) {
      return deny(designCheck.failureCode, `Design report validation failed: ${designCheck.reason}`);
    }
    const planArtifacts = this.latestPlanArtifacts(taskId, task.currentRequirementVersion);
    const planVersion = planArtifacts?.plan.verificationPlanVersion ?? null;
    if (planArtifacts === null) {
      return deny("evidence_missing", "Current sealed test plan artifacts are missing or invalid.");
    }
    if (!evidenceDiskOk(this.evidenceBaseDir, planArtifacts.planEvidence) || !evidenceDiskOk(this.evidenceBaseDir, planArtifacts.casesEvidence)) {
      return deny("evidence_digest_mismatch", "Sealed test plan or independent cases failed disk digest verification.");
    }
    const verificationCandidates = evidences.filter(
        (ev) =>
          ev.valid &&
          ev.evidenceType === "verification_report" &&
          ev.candidateId === candidateId &&
          ev.candidateDigest === candidate.candidateDigest &&
          ev.requirementVersion === task.currentRequirementVersion &&
          ev.verificationPlanVersion === planVersion,
      );
    const verificationEv = sortEvidenceByExecutionOrder(this.store, verificationCandidates).at(-1);
    if (verificationEv === undefined || verificationEv.nodeId === null || verificationEv.attemptId === null) {
      return deny("evidence_missing", "No node/attempt-bound verification evidence exists for the current candidate and plan.");
    }
    const verifyNode = this.store.getNode(verificationEv.nodeId);
    const verifyAttempt = this.store.getAttempt(verificationEv.attemptId);
    if (
      verifyNode === null ||
      verifyAttempt === null ||
      verifyNode.nodeType !== "verify" ||
      verifyNode.status !== "completed" ||
      verifyAttempt.status !== "completed" ||
      !verifyAttempt.artifactSealed ||
      verifyAttempt.exitConfirmed !== true ||
      verifyNode.activeAttemptId !== null
    ) {
      return deny("candidate_evidence_mismatch", "Verification evidence is not bound to a completed, sealed, exit-confirmed attempt.");
    }
    if (!evidenceDiskOk(this.evidenceBaseDir, verificationEv)) {
      return deny("evidence_digest_mismatch", "Verification report failed disk digest verification.");
    }
    const parsedVerification = readJsonRecordSync(this.evidenceBaseDir, verificationEv.filePath);
    if (!parsedVerification.ok) return deny("candidate_evidence_mismatch", parsedVerification.reason);
    const verificationCheck = validateV02BVerificationReportContent(parsedVerification.record, {
      taskId,
      candidate,
      plan: planArtifacts.plan,
      expectedReqVersion: task.currentRequirementVersion,
      expectedNodeId: verifyNode.nodeId,
      expectedAttemptId: verifyAttempt.attemptId,
      expectedReportPath: verificationEv.filePath,
      expectedTestPlanPath: planArtifacts.planEvidence.filePath,
      expectedTestPlanSha256: planArtifacts.planEvidence.contentSha256,
      expectedPassed: true,
    });
    if (!verificationCheck.ok || verificationCheck.report === undefined || verificationCheck.passed !== true) {
      return deny(
        verificationCheck.ok ? "candidate_evidence_mismatch" : verificationCheck.failureCode,
        verificationCheck.ok ? "Verification report did not pass." : verificationCheck.reason,
      );
    }
    const diffAbs = resolveEvidencePath(this.evidenceBaseDir, candidate.diffPath);
    let diffText: string;
    try {
      diffText = readFileSync(diffAbs, "utf8");
    } catch {
      return deny("evidence_missing", "Candidate diff is unreadable.");
    }
    if (sha256(diffText) !== candidate.diffSha256) {
      return deny("candidate_digest_mismatch", "Candidate diff content does not match its sealed SHA-256.");
    }
    const hardChecks = inspectV02CHardChecks({
      candidate,
      diffText,
      verifierReport: verificationCheck.report,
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
    if (!hardChecks.every((check) => check.passed)) {
      return deny("hard_check_violation", hardChecks.filter((check) => !check.passed).map((check) => `${check.id}: ${check.reason}`).join(" "));
    }
    const developerAttempt = this.store.getAttempt(candidate.attemptId);
    const devNodes = this.store.listNodes(taskId);
    const developerEvidence = evidences
      .filter(
        (ev) =>
          ev.valid &&
          ev.evidenceType === "developer_report" &&
          ev.candidateId === candidateId &&
          ev.candidateDigest === candidate.candidateDigest &&
          ev.nodeId === candidate.nodeId &&
          ev.attemptId === candidate.attemptId,
      )[0];
    if (developerAttempt === null || developerEvidence === undefined || !evidenceDiskOk(this.evidenceBaseDir, developerEvidence)) {
      return deny("evidence_missing", "Developer report evidence or attempt binding is missing or tampered.");
    }
    const parsedDeveloper = readJsonRecordSync(this.evidenceBaseDir, developerEvidence.filePath);
    if (!parsedDeveloper.ok) return deny("candidate_evidence_mismatch", parsedDeveloper.reason);
    let expectedHandoff: V02BMinimalFailureHandoff | null;
    try {
      expectedHandoff = this.resolveReworkHandoff(taskId, task.currentRequirementVersion, candidate.round);
    } catch {
      return deny("evidence_missing", "Rework handoff lacks an intact prior verification or reviewer rejection.");
    }
    const devReportCheck = validateV02BDeveloperReportContent(parsedDeveloper.record, {
      sourceMode: task.configSnapshot["sourceMode"],
      taskId,
      requirementVersion: candidate.requirementVersion,
      round: candidate.round,
      baselineRef: task.baselineRef,
      frozenDesignId: frozenReq.sourceDesignId,
      sourceRunId: candidate.sourceRunId,
      diffPath: candidate.diffPath,
      diffSha256: candidate.diffSha256,
      snapshotSha256: candidate.snapshotSha256,
      changedFiles: candidate.changedFiles,
      expectedReworkHandoff: expectedHandoff,
    });
    if (!devReportCheck.ok || devReportCheck.developerSessionId === undefined) {
      return deny(devReportCheck.ok ? "candidate_evidence_mismatch" : devReportCheck.failureCode, devReportCheck.ok ? "Developer session ID missing." : devReportCheck.reason);
    }
    const reviewCandidates = evidences.filter(
        (ev) =>
          ev.valid &&
          ev.evidenceType === "review_report" &&
          ev.candidateId === candidateId &&
          ev.candidateDigest === candidate.candidateDigest &&
          ev.requirementVersion === task.currentRequirementVersion &&
          ev.verificationPlanVersion === planVersion,
      );
    const reviewEv = sortEvidenceByExecutionOrder(this.store, reviewCandidates).at(-1);
    if (reviewEv === undefined || reviewEv.nodeId === null || reviewEv.attemptId === null) {
      return deny("evidence_missing", "No current-plan independent review evidence exists for the candidate.");
    }
    const reviewNode = this.store.getNode(reviewEv.nodeId);
    const reviewAttempt = this.store.getAttempt(reviewEv.attemptId);
    if (
      reviewNode === null ||
      reviewAttempt === null ||
      reviewNode.nodeType !== "review" ||
      reviewNode.status !== "completed" ||
      reviewAttempt.status !== "completed" ||
      !reviewAttempt.artifactSealed ||
      reviewAttempt.exitConfirmed !== true ||
      reviewNode.activeAttemptId !== null
    ) {
      return deny("candidate_evidence_mismatch", "Review evidence is not bound to a completed, sealed, exit-confirmed attempt.");
    }
    if (!evidenceDiskOk(this.evidenceBaseDir, reviewEv)) {
      return deny("evidence_digest_mismatch", "Review report failed disk digest verification.");
    }
    const parsedReview = readJsonRecordSync(this.evidenceBaseDir, reviewEv.filePath);
    if (!parsedReview.ok) return deny("candidate_evidence_mismatch", parsedReview.reason);
    const independence = this.persistedIndependenceFacts(task, developerAttempt, reviewAttempt);
    if (!independence.ok) return deny("candidate_evidence_mismatch", independence.reason);
    const reviewCheck = validateV02BReviewReportContent(parsedReview.record, {
      sourceMode: task.configSnapshot["sourceMode"],
      taskId,
      candidate,
      frozenReq,
      expectedPlanVersion: planArtifacts.plan.verificationPlanVersion,
      expectedNodeId: reviewNode.nodeId,
      expectedAttemptId: reviewAttempt.attemptId,
      expectedReportPath: reviewEv.filePath,
      expectedVerificationReportPath: verificationEv.filePath,
      expectedDeveloperSessionId: devReportCheck.developerSessionId,
      expectedTesterSessionId: planArtifacts.plan.testerSessionId,
      expectedIndependencePolicy: independence.policy,
      actualIndependenceFacts: independence.facts,
      claimedDeliveryEligible: true,
    });
    if (!reviewCheck.ok || reviewCheck.deliveryEligible !== true) {
      return deny(reviewCheck.ok ? "candidate_not_authorized" : reviewCheck.failureCode, reviewCheck.ok ? "Review report is not delivery eligible." : reviewCheck.reason);
    }
    const mergedFacts = independence.facts;
    const outcome = deriveV02BIndependenceOutcome(independence.policy, mergedFacts, true);
    if (!outcome.passed) {
      return deny(outcome.failureCode ?? "cross_model_unverified", "Persisted independence facts do not satisfy the task policy.");
    }
    void devNodes;
    return {
      authorized: true,
      taskId,
      candidateId,
      candidateDigest: candidate.candidateDigest,
      requirementVersion: candidate.requirementVersion,
      verificationPlanVersion: planArtifacts.plan.verificationPlanVersion,
      failureCode: null,
      reason: `Candidate ${candidate.candidateId} is authorized by current-plan verification, fresh-session review, hard checks, and persisted ${independence.policy} independence facts. Local authorization only; no remote push.`,
      matchedEvidenceIds: [verificationEv.evidenceId, reviewEv.evidenceId],
    };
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
    const readOnly = options?.readOnly === true;
    const task = this.store.getTask(taskId);
    if (task === null) throw new Error(`Task not found: ${taskId}`);
    const lease = this.store.getWorkspaceLease(task.workspaceKey);
    const attempts = this.store.listAttempts(taskId);
    const evidences = this.store.listEvidences(taskId);
    const evidenceFailures = evidences
      .filter((ev) => ev.valid && !evidenceDiskOk(this.evidenceBaseDir, ev))
      .map((ev) => ({
        evidenceId: ev.evidenceId,
        evidenceType: ev.evidenceType,
        filePath: ev.filePath,
        expectedSha256: ev.contentSha256,
        actualSha256: existsSync(resolveEvidencePath(this.evidenceBaseDir, ev.filePath))
          ? computeFileSha256Sync(resolveEvidencePath(this.evidenceBaseDir, ev.filePath))
          : null,
        exists: existsSync(resolveEvidencePath(this.evidenceBaseDir, ev.filePath)),
        digestMatches: false,
        valid: false,
        reason: `Evidence ${ev.evidenceId} failed disk integrity verification.`,
      }));
    const blockers: string[] = [];
    const failureCodes: string[] = [];
    const unsealed = attempts
      .filter(hasUnconfirmedExit)
      .map((att) => att.attemptId);
    const runningAttempts = attempts
      .filter((att) => att.status === "running")
      .map((att) => att.attemptId);
    const allowedLeaseOwnedByCaller =
      lease !== null &&
      options?.allowedLeaseToken !== undefined &&
      lease.leaseToken === options.allowedLeaseToken &&
      lease.taskId === taskId &&
      lease.status === "active";
    const leaseActiveAlive =
      lease !== null &&
      !allowedLeaseOwnedByCaller &&
      lease.status === "active" &&
      (isPidAlive(lease.holderPid) || (lease.childPid !== null && isPidAlive(lease.childPid)));
    const leaseActiveDead =
      lease !== null &&
      !allowedLeaseOwnedByCaller &&
      lease.status === "active" &&
      !leaseActiveAlive;
    const leaseHeldByOtherWaiting =
      lease !== null &&
      lease.status === "waiting_decision" &&
      lease.taskId !== taskId;

    if (task.status === "waiting_decision" &&
        (lease === null || (lease.taskId === taskId && lease.status === "waiting_decision")) &&
        runningAttempts.length === 0 && unsealed.length === 0 && evidenceFailures.length === 0) {
      const nowMs = this.nowMs();
      const decisions = readOnly
        ? this.store.listV02CDecisions(taskId)
        : this.refreshDecisions(taskId);
      const pending = decisions
        .filter((item) => item.status === "pending" && Date.parse(item.expiresAt) > nowMs)
        .at(-1);
      blockers.push(
        pending !== undefined
          ? `Waiting for human decision ${pending.decisionId} (expires ${pending.expiresAt}); no model queries are issued while waiting.`
          : "No active decision remains; expired decisions never auto-approve. Explicit cancellation or a fresh decision is required.",
      );
      failureCodes.push(pending !== undefined ? "decision_pending" : "decision_expired");
      return {
        taskId,
        verdict: "waiting_decision",
        canResume: false,
        taskStatus: task.status,
        requiresExplicitPaidAuthorization: false,
        nextReadyNodeIds: [],
        blockers,
        failureCodes,
        workspaceLease: lease,
        writerLockPresent: false,
        writerLockStatus: null,
        unsealedAttemptIds: unsealed,
        evidenceFailures,
        summary: blockers.join(" "),
      };
    }
    if (lease !== null && (leaseActiveAlive || leaseHeldByOtherWaiting)) {
      const busyReason = leaseHeldByOtherWaiting
        ? `Workspace "${task.workspaceKey}" is reserved by waiting task ${lease.taskId}.`
        : `Workspace "${task.workspaceKey}" is actively held by task ${lease.taskId} (pid=${String(lease.holderPid)}${lease.childPid !== null ? `, childPid=${String(lease.childPid)}` : ""}).`;
      return {
        taskId,
        verdict: "blocked_active_writer",
        canResume: false,
        taskStatus: task.status,
        requiresExplicitPaidAuthorization: false,
        nextReadyNodeIds: [],
        blockers: [busyReason],
        failureCodes: ["writer_lease_busy"],
        workspaceLease: lease,
        writerLockPresent: true,
        writerLockStatus: "active",
        unsealedAttemptIds: [...new Set([...unsealed, ...runningAttempts])],
        evidenceFailures,
        summary: busyReason,
      };
    }
    if (lease !== null && lease.status === "blocked_unconfirmed_exit") {
      blockers.push(`Workspace writer lease remains blocked: ${lease.reason}`);
      failureCodes.push("writer_blocked_unconfirmed_exit");
    }
    if (lease !== null && leaseActiveDead) {
      blockers.push(
        `Stale active workspace lease from task ${lease.taskId} (dead pid=${String(lease.holderPid)}) was not cleanly released; refusing resume until inspected.`,
      );
      failureCodes.push("writer_lease_blocked");
    }
    if (evidenceFailures.length > 0) {
      blockers.push(`${String(evidenceFailures.length)} persisted evidence file(s) failed disk integrity verification.`);
      failureCodes.push("evidence_digest_mismatch");
    }
    const allUnsealed = [...new Set([...unsealed, ...runningAttempts])];
    if (unsealed.length > 0) {
      blockers.push(`${String(unsealed.length)} attempt(s) have unconfirmed or unknown process outcomes.`);
      failureCodes.push("exit_unconfirmed");
    }
    if (runningAttempts.length > 0) {
      blockers.push(`${String(runningAttempts.length)} attempt(s) remain in running status without a live writer lease; process outcome is unknown.`);
      failureCodes.push("unknown_process_state");
    }
    if (blockers.length > 0) {
      let inspectedTask = task;
      if (!readOnly && task.status !== "needs_inspection" && canTransitionTask(task.status, "needs_inspection")) {
        inspectedTask = this.setTaskStatus(
          taskId,
          "needs_inspection",
          `Recovery inspection blocked: ${blockers.join(" ")}`,
          failureCodes[0] ?? "candidate_not_authorized",
        );
      }
      return {
        taskId,
        verdict: "needs_inspection",
        canResume: false,
        taskStatus: inspectedTask.status,
        requiresExplicitPaidAuthorization: false,
        nextReadyNodeIds: [],
        blockers,
        failureCodes: [...new Set(failureCodes)],
        workspaceLease: lease,
        writerLockPresent: lease !== null && (lease.status === "blocked_unconfirmed_exit" || leaseActiveDead),
        writerLockStatus: lease?.status === "blocked_unconfirmed_exit" ? "blocked_unconfirmed_exit" : leaseActiveDead ? "stale_dead" : null,
        unsealedAttemptIds: allUnsealed,
        evidenceFailures,
        summary: blockers.join(" "),
      };
    }
    if (task.status === "cancelled") {
      return {
        taskId,
        verdict: "cancelled",
        canResume: false,
        taskStatus: task.status,
        requiresExplicitPaidAuthorization: false,
        nextReadyNodeIds: [],
        blockers: [],
        failureCodes: [],
        workspaceLease: lease,
        writerLockPresent: false,
        writerLockStatus: null,
        unsealedAttemptIds: [],
        evidenceFailures,
        summary: "Task is cancelled; evidence is preserved for audit.",
      };
    }
    if (task.status === "cancelling") {
      const reason = "Task cancellation was requested and has not been finalized; confirm cancellation instead of resuming.";
      return {
        taskId,
        verdict: "needs_inspection",
        canResume: false,
        taskStatus: task.status,
        requiresExplicitPaidAuthorization: false,
        nextReadyNodeIds: [],
        blockers: [reason],
        failureCodes: ["task_cancelled"],
        workspaceLease: lease,
        writerLockPresent: false,
        writerLockStatus: null,
        unsealedAttemptIds: [],
        evidenceFailures,
        summary: reason,
      };
    }
    if (task.status === "needs_inspection") {
      const reason = task.statusReason ?? "Task requires manual inspection before any resume or delivery.";
      return {
        taskId,
        verdict: "needs_inspection",
        canResume: false,
        taskStatus: task.status,
        requiresExplicitPaidAuthorization: false,
        nextReadyNodeIds: [],
        blockers: [reason],
        failureCodes: task.failureCode !== null ? [task.failureCode] : ["unknown_process_state"],
        workspaceLease: lease,
        writerLockPresent: false,
        writerLockStatus: null,
        unsealedAttemptIds: [],
        evidenceFailures,
        summary: reason,
      };
    }
    if (task.status === "ready_for_delivery" || task.status === "completed") {
      const latest = this.store
        .listCandidates(taskId)
        .filter((item) => item.requirementVersion === task.currentRequirementVersion)
        .at(-1);
      const auth = latest !== undefined ? this.verifyCandidateAuthorization(taskId, latest.candidateId) : null;
      if (auth?.authorized !== true) {
        const reason = auth?.reason ?? "No authorized candidate exists for the current requirement.";
        const inspected = readOnly
          ? task
          : this.setTaskStatus(
              taskId,
              "needs_inspection",
              `Terminal local authorization re-check failed: ${reason}`,
              auth?.failureCode ?? "candidate_not_authorized",
            );
        return {
          taskId,
          verdict: "needs_inspection",
          canResume: false,
          taskStatus: inspected.status,
          requiresExplicitPaidAuthorization: false,
          nextReadyNodeIds: [],
          blockers: [reason],
          failureCodes: [auth?.failureCode ?? "candidate_not_authorized"],
          workspaceLease: lease,
          writerLockPresent: false,
          writerLockStatus: null,
          unsealedAttemptIds: [],
          evidenceFailures,
          summary: `Recovery blocked (needs_inspection): ${reason}`,
        };
      }
      return {
        taskId,
        verdict: "already_terminal",
        canResume: false,
        taskStatus: task.status,
        requiresExplicitPaidAuthorization: false,
        nextReadyNodeIds: [],
        blockers: [],
        failureCodes: [],
        workspaceLease: lease,
        writerLockPresent: false,
        writerLockStatus: null,
        unsealedAttemptIds: [],
        evidenceFailures,
        summary: "Task is already ready_for_delivery and local authorization re-check passed.",
      };
    }
    if (task.status === "blocked" || task.status === "failed") {
      const reason = task.statusReason ?? `Task stopped in terminal status ${task.status}.`;
      return {
        taskId,
        verdict: "already_terminal",
        canResume: false,
        taskStatus: task.status,
        requiresExplicitPaidAuthorization: false,
        nextReadyNodeIds: [],
        blockers: [reason],
        failureCodes: task.failureCode !== null ? [task.failureCode] : [],
        workspaceLease: lease,
        writerLockPresent: false,
        writerLockStatus: null,
        unsealedAttemptIds: [],
        evidenceFailures,
        summary: reason,
      };
    }
    const readyNodes = this.store
      .listNodes(taskId)
      .filter((node) => node.requirementVersion === task.currentRequirementVersion && node.status === "ready");
    if (readyNodes.length === 0) {
      return {
        taskId,
        verdict: "needs_inspection",
        canResume: false,
        taskStatus: task.status,
        requiresExplicitPaidAuthorization: false,
        nextReadyNodeIds: [],
        blockers: [`Task ${taskId} has no ready nodes to resume (status=${task.status}).`],
        failureCodes: task.failureCode !== null ? [task.failureCode] : [],
        workspaceLease: lease,
        writerLockPresent: false,
        writerLockStatus: null,
        unsealedAttemptIds: [],
        evidenceFailures,
        summary: `Task ${taskId} has no ready nodes to resume.`,
      };
    }
    return {
      taskId,
      verdict: "resumable",
      canResume: true,
      taskStatus: task.status,
      requiresExplicitPaidAuthorization: false,
      nextReadyNodeIds: readyNodes.map((node) => node.nodeId),
      blockers: [],
      failureCodes: [],
      workspaceLease: lease,
      writerLockPresent: false,
      writerLockStatus: null,
      unsealedAttemptIds: [],
      evidenceFailures,
      summary: `Task ${taskId} is clean and resumable with ${String(readyNodes.length)} ready node(s).`,
    };
  }
}
