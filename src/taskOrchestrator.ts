import { randomUUID } from "node:crypto";
import path from "node:path";
import { invalidateDecisionNotificationsForTask } from "./notifications/index.js";
import { SqliteStateStore, type AcquireWorkspaceLeaseResult } from "./stateStore.js";
import {
  canTransitionCandidate,
  canTransitionNode,
  canTransitionTask,
  type CandidateAuthorizationResult,
  type EvidenceInput,
  type EvidenceIntegrityCheck,
  type EvidenceRecord,
  type ExecutionAttemptRecord,
  type ExecutionNodeRecord,
  type OrchestrationEventRecord,
  type RecoveryInspectionResult,
  type RequirementVersionRecord,
  type TaskDetailSnapshot,
  type TaskRecord,
  type TaskStatus,
  type WorkflowMode,
} from "./stateTypes.js";
import type { NumberedAcceptanceCriterion } from "./types.js";
import {
  DEFAULT_WORKSPACE_KEY,
  DEFAULT_ATTEMPT_LEASE_TTL_MS,
  computeBufferSha256,
  hasUnconfirmedExit,
  computeRequirementDigest,
  computeBaselineFixtureDigest,
  makeId,
} from "./orchestration/taskPrimitives.js";
import type {
  CreateTaskInput,
  StartAttemptInput,
  StartAttemptResult,
  SubmitCompletionInput,
  SubmitCompletionResult,
  TransitionTaskResult,
  CancelTaskResult,
} from "./orchestration/taskContracts.js";
import { isFanInWorkflowMode, isFourRoleV02BWorkflow } from "./orchestration/reportValidation.js";
import {
  TaskEvidenceAudit,
  type V02BReworkResolution,
  type V02BEvidenceAuditResult,
} from "./orchestration/evidenceAudit.js";
import { invalidateCandidatesForCancellation, cancelTask } from "./orchestration/cancellation.js";
import { verifyCandidateAuthorization } from "./orchestration/authorization.js";
import { inspectTaskRecovery } from "./orchestration/recovery.js";
import { createNodeInternal } from "./orchestration/nodeDispatch.js";
import { AttemptCompletion } from "./orchestration/attemptCompletion.js";

export * from "./orchestration/taskContracts.js";
export type { V02BEvidenceAuditResult } from "./orchestration/evidenceAudit.js";
export {
  DEFAULT_VERIFICATION_PLAN_VERSION,
  DEFAULT_WORKSPACE_KEY,
  computeBufferSha256,
  hasUnconfirmedExit,
  matchesWorkbenchExecutionProfile,
  computeFileSha256Sync,
  computeRequirementDigest,
  computeBaselineFixtureDigest,
} from "./orchestration/taskPrimitives.js";

export class TaskOrchestrator {
  readonly store: SqliteStateStore;
  readonly evidenceBaseDir: string;

  private readonly audit: TaskEvidenceAudit;
  private readonly completion: AttemptCompletion;

  constructor(store: SqliteStateStore, evidenceBaseDir: string) {
    this.store = store;
    this.evidenceBaseDir = path.resolve(evidenceBaseDir);
    this.audit = new TaskEvidenceAudit(store, this.evidenceBaseDir);
    this.completion = new AttemptCompletion(store, this.audit);
  }

  verifyEvidenceFileOnDisk(
    evidenceId: string,
    evidenceType: EvidenceRecord["evidenceType"],
    filePath: string,
    expectedSha256: string,
    evidenceBaseDirOverride?: string,
  ): EvidenceIntegrityCheck {
    return this.audit.verifyEvidenceFileOnDisk(evidenceId, evidenceType, filePath, expectedSha256, evidenceBaseDirOverride);
  }

  public resolveV02BReworkHandoff(
    taskId: string,
    reworkNode: ExecutionNodeRecord,
  ): V02BReworkResolution {
    return this.audit.resolveV02BReworkHandoff(taskId, reworkNode);
  }

  public auditV02BEvidenceIntegrity(taskId: string): V02BEvidenceAuditResult {
    return this.audit.auditV02BEvidenceIntegrity(taskId);
  }

  createTask(input: CreateTaskInput): {
    readonly task: TaskRecord;
    readonly requirementVersion: RequirementVersionRecord;
    readonly initialNodes: readonly ExecutionNodeRecord[];
  } {
    const taskId = input.taskId ?? makeId("task");
    const workflowMode: WorkflowMode = input.workflowMode ?? "collab_v01";
    const workspaceKey = input.workspaceKey ?? DEFAULT_WORKSPACE_KEY;
    const baselineRef = input.baselineRef ?? computeBaselineFixtureDigest();
    const now = new Date().toISOString();

    return this.store.runInTransaction(() => {
      const task = this.store.insertTask({
        taskId,
        collabId: input.collabId ?? null,
        workflowMode,
        workspaceKey,
        baselineRef,
        currentRequirementVersion: 1,
        status: "queued",
        configSnapshot: input.configSnapshot,
        evidenceDir: input.evidenceDir,
        statusReason: "Task created and queued for orchestration.",
        createdAt: now,
      });

      const frozen = input.initialFrozenRequirement;
      const reqDigest =
        frozen !== undefined
          ? computeRequirementDigest(frozen.frozenRequirementSummary, frozen.acceptanceCriteria)
          : null;
      const reqVersion = this.store.insertRequirementVersion({
        taskId,
        version: 1,
        status: frozen !== undefined ? "frozen" : "draft",
        rawRequirement: input.rawRequirement,
        frozenRequirementSummary: frozen?.frozenRequirementSummary ?? null,
        acceptanceCriteria: frozen?.acceptanceCriteria ?? [],
        requirementDigest: reqDigest,
        sourceDesignId: frozen?.sourceDesignId ?? null,
        sourceReportPath: frozen?.sourceReportPath ?? null,
        parentVersion: null,
        createdAt: now,
        frozenAt: frozen !== undefined ? now : null,
      });

      this.store.appendEvent({
        taskId,
        requirementVersion: 1,
        eventType: "task_created",
        processingResult: "applied",
        payload: {
          workflowMode,
          workspaceKey,
          baselineRef,
          ...(workflowMode === "four_role_v02c" || task.configSnapshot["v03b1"] !== undefined
            ? { executionProfileDigest: computeBufferSha256(JSON.stringify(task.configSnapshot)) }
            : {}),
          ...(workflowMode === "four_role_v02c" ? { policyBindingVersion: 1 } : {}),
          collabId: input.collabId ?? null,
        },
        createdAt: now,
      });

      this.store.appendEvent({
        taskId,
        requirementVersion: 1,
        eventType: frozen !== undefined ? "requirement_frozen" : "requirement_created",
        processingResult: "applied",
        payload: {
          version: 1,
          requirementDigest: reqDigest,
          ...(workflowMode === "four_role_v02c" ? { rawRequirementDigest: computeBufferSha256(reqVersion.rawRequirement) } : {}),
        },
        createdAt: now,
      });

      const initialNodes: ExecutionNodeRecord[] = [];
      if (frozen !== undefined && isFanInWorkflowMode(workflowMode)) {
        const testPlanNode = createNodeInternal(this.store, {
          taskId,
          nodeKey: "test_plan:req-v1:r1",
          nodeType: "test_plan",
          role: "tester",
          requirementVersion: 1,
          round: 1,
          status: "ready",
          inputVersion: `req:v1:${reqDigest ?? "none"}`,
          dispatchDedupKey: "test_plan:req-v1:r1",
          createdAt: now,
        });
        const devNode = createNodeInternal(this.store, {
          taskId,
          nodeKey: "develop:req-v1:r1",
          nodeType: "develop",
          role: "developer",
          requirementVersion: 1,
          round: 1,
          status: "ready",
          inputVersion: `req:v1:${reqDigest ?? "none"}`,
          dispatchDedupKey: "develop:req-v1:r1",
          ...(isFourRoleV02BWorkflow(workflowMode)
            ? {
                dependencies: [
                  {
                    dependsOnNodeId: testPlanNode.nodeId,
                    dependencyType: "test_plan" as const,
                  },
                ],
              }
            : {}),
          createdAt: now,
        });
        initialNodes.push(devNode, testPlanNode);
      } else {
        const designNode = createNodeInternal(this.store, {
          taskId,
          nodeKey: "design:req-v1:r1",
          nodeType: "design",
          role: "designer",
          requirementVersion: 1,
          round: 1,
          status: "ready",
          inputVersion: "req:v1:draft",
          dispatchDedupKey: "design:req-v1:r1",
          createdAt: now,
        });
        initialNodes.push(designNode);
      }

      return { task, requirementVersion: reqVersion, initialNodes };
    });
  }

  createNewRequirementVersion(input: {
    readonly sourceDecisionId?: string;
    readonly taskId: string;
    readonly rawRequirement: string;
    readonly frozenRequirementSummary?: string;
    readonly acceptanceCriteria?: readonly NumberedAcceptanceCriterion[];
    readonly reason: string;
  }): {
    readonly task: TaskRecord;
    readonly requirementVersion: RequirementVersionRecord;
    readonly createdNodes: readonly ExecutionNodeRecord[];
  } {
    return this.store.runInTransaction(() => {
      const task = this.store.getTask(input.taskId);
      if (task === null) {
        throw new Error(`Task not found: ${input.taskId}`);
      }
      if (task.status === "cancelled" || task.status === "completed") {
        throw new Error(`Cannot create new requirement version for terminal task ${task.taskId} (${task.status}).`);
      }
      if (task.workflowMode === "four_role_v02c" && this.store.listAttempts(task.taskId).some(
        (attempt) => attempt.status === "running" || hasUnconfirmedExit(attempt),
      )) {
        throw new Error("Cannot supersede a requirement while execution or process exit remains unresolved.");
      }
      const prevVersion = task.currentRequirementVersion;
      const nextVersion = prevVersion + 1;
      const now = new Date().toISOString();

      const prevReq = this.store.getRequirementVersion(task.taskId, prevVersion);
      if (prevReq !== null && prevReq.status !== "superseded") {
        this.store.updateRequirementVersion({
          taskId: task.taskId,
          version: prevVersion,
          status: "superseded",
        });
      }

      for (const node of this.store.listNodes(task.taskId)) {
        if (node.requirementVersion === prevVersion && canTransitionNode(node.status, "superseded")) {
          this.store.updateNode({
            nodeId: node.nodeId,
            status: "superseded",
            activeAttemptId: null,
            resultSummary: `Superseded by requirement v${String(nextVersion)}: ${input.reason}`,
            updatedAt: now,
          });
        }
      }
      for (const attempt of this.store.listAttempts(task.taskId)) {
        if (attempt.requirementVersion === prevVersion && attempt.status === "running") {
          this.store.updateAttempt({
            attemptId: attempt.attemptId,
            status: "superseded",
            leaseStatus: "revoked",
            finishedAt: now,
            errorSummary: `Superseded by requirement v${String(nextVersion)}.`,
          });
        }
      }
      for (const candidate of this.store.listCandidates(task.taskId)) {
        if (candidate.requirementVersion === prevVersion && canTransitionCandidate(candidate.status, "superseded")) {
          this.store.updateCandidateStatus(candidate.candidateId, "superseded");
        }
      }
      this.store.invalidateEvidencesForRequirement(task.taskId, prevVersion);
      invalidateDecisionNotificationsForTask(this.store, task.taskId, "requirement_superseded", now, {
        maxRequirementVersion: prevVersion,
        isolateOutboxWriteError: true,
      });

      const isFrozen =
        input.frozenRequirementSummary !== undefined && input.acceptanceCriteria !== undefined;
      const reqDigest = isFrozen
        ? computeRequirementDigest(input.frozenRequirementSummary, input.acceptanceCriteria)
        : null;
      const reqRecord = this.store.insertRequirementVersion({
        taskId: task.taskId,
        version: nextVersion,
        status: isFrozen ? "frozen" : "draft",
        rawRequirement: input.rawRequirement,
        frozenRequirementSummary: input.frozenRequirementSummary ?? null,
        acceptanceCriteria: input.acceptanceCriteria ?? [],
        requirementDigest: reqDigest,
        parentVersion: prevVersion,
        createdAt: now,
        frozenAt: isFrozen ? now : null,
      });

      const nextTaskStatus: TaskStatus = task.status === "queued" ? "queued" : "running";
      const updatedTask = this.store.updateTask({
        taskId: task.taskId,
        expectedStateVersion: task.stateVersion,
        currentRequirementVersion: nextVersion,
        status: nextTaskStatus,
        statusReason: `Requirement upgraded from v${String(prevVersion)} to v${String(nextVersion)}: ${input.reason}`,
        failureCode: null,
        updatedAt: now,
      });

      this.store.appendEvent({
        taskId: task.taskId,
        requirementVersion: nextVersion,
        eventType: "requirement_superseded",
        processingResult: "applied",
        payload: {
          previousVersion: prevVersion,
          newVersion: nextVersion,
          ...(task.workflowMode === "four_role_v02c" ? {
            ...(input.sourceDecisionId !== undefined ? { sourceDecisionId: input.sourceDecisionId } : {}),
            rawRequirementDigest: computeBufferSha256(reqRecord.rawRequirement),
            requirementDigest: reqRecord.requirementDigest,
          } : {}),
          reason: input.reason,
        },
        createdAt: now,
      });

      const createdNodes: ExecutionNodeRecord[] = [];
      if (isFrozen && isFanInWorkflowMode(task.workflowMode)) {
        createdNodes.push(
          createNodeInternal(this.store, {
            taskId: task.taskId,
            nodeKey: `develop:req-v${String(nextVersion)}:r1`,
            nodeType: "develop",
            role: "developer",
            requirementVersion: nextVersion,
            round: 1,
            status: "ready",
            inputVersion: `req:v${String(nextVersion)}:${reqDigest ?? "none"}`,
            dispatchDedupKey: `develop:req-v${String(nextVersion)}:r1`,
            createdAt: now,
          }),
          createNodeInternal(this.store, {
            taskId: task.taskId,
            nodeKey: `test_plan:req-v${String(nextVersion)}:r1`,
            nodeType: "test_plan",
            role: "tester",
            requirementVersion: nextVersion,
            round: 1,
            status: "ready",
            inputVersion: `req:v${String(nextVersion)}:${reqDigest ?? "none"}`,
            dispatchDedupKey: `test_plan:req-v${String(nextVersion)}:r1`,
            createdAt: now,
          }),
        );
      } else {
        createdNodes.push(
          createNodeInternal(this.store, {
            taskId: task.taskId,
            nodeKey: `design:req-v${String(nextVersion)}:r1`,
            nodeType: "design",
            role: "designer",
            requirementVersion: nextVersion,
            round: 1,
            status: "ready",
            inputVersion: `req:v${String(nextVersion)}:draft`,
            dispatchDedupKey: `design:req-v${String(nextVersion)}:r1`,
            createdAt: now,
          }),
        );
      }

      return { task: updatedTask, requirementVersion: reqRecord, createdNodes };
    });
  }

  dispatchNextDevelopRound(input: {
    readonly taskId: string;
    readonly reason: string;
    readonly previousCandidateId?: string;
  }): { readonly task: TaskRecord; readonly developNode: ExecutionNodeRecord } {
    return this.store.runInTransaction(() => {
      const task = this.store.getTask(input.taskId);
      if (task === null) {
        throw new Error(`Task not found: ${input.taskId}`);
      }
      if (task.status === "cancelled" || task.status === "completed") {
        throw new Error(`Cannot dispatch new round for terminal task ${task.taskId} (${task.status}).`);
      }
      const reqVersion = task.currentRequirementVersion;
      const reqRecord = this.store.getRequirementVersion(task.taskId, reqVersion);
      if (reqRecord === null || reqRecord.status !== "frozen") {
        throw new Error(`Requirement v${String(reqVersion)} must be frozen before dispatching a new develop round.`);
      }
      const existingDevNodes = this.store
        .listNodes(task.taskId)
        .filter((n) => n.nodeType === "develop" && n.requirementVersion === reqVersion);
      const maxRound = existingDevNodes.reduce((max, n) => Math.max(max, n.round), 0);
      const nextRound = maxRound + 1;
      const now = new Date().toISOString();

      // Supersede any non-terminal develop/verify/review nodes and running attempts from prior rounds
      for (const oldNode of this.store.listNodes(task.taskId)) {
        if (
          oldNode.requirementVersion === reqVersion &&
          oldNode.round < nextRound &&
          (oldNode.nodeType === "develop" ||
            oldNode.nodeType === "verify" ||
            oldNode.nodeType === "review") &&
          canTransitionNode(oldNode.status, "superseded")
        ) {
          this.store.updateNode({
            nodeId: oldNode.nodeId,
            status: "superseded",
            activeAttemptId: null,
            resultSummary: `Superseded by develop round ${String(nextRound)}: ${input.reason}`,
            updatedAt: now,
          });
        }
      }
      for (const oldAttempt of this.store.listAttempts(task.taskId)) {
        if (
          oldAttempt.requirementVersion === reqVersion &&
          oldAttempt.round < nextRound &&
          oldAttempt.status === "running"
        ) {
          this.store.updateAttempt({
            attemptId: oldAttempt.attemptId,
            status: "superseded",
            leaseStatus: "revoked",
            finishedAt: now,
            errorSummary: `Superseded by develop round ${String(nextRound)}.`,
          });
        }
      }

      // ALWAYS supersede ALL prior-round candidates for this requirement version (even if previousCandidateId is omitted)
      // and invalidate their evidences so old approvals can NEVER continue authorizing delivery.
      const candidatesToSupersede = new Set<string>();
      for (const cand of this.store.listCandidates(task.taskId)) {
        if (cand.requirementVersion === reqVersion && cand.round < nextRound) {
          candidatesToSupersede.add(cand.candidateId);
        }
      }
      if (input.previousCandidateId !== undefined) {
        candidatesToSupersede.add(input.previousCandidateId);
      }
      for (const candId of candidatesToSupersede) {
        const prevCand = this.store.getCandidate(candId);
        if (prevCand !== null && prevCand.taskId === task.taskId) {
          if (canTransitionCandidate(prevCand.status, "superseded")) {
            this.store.updateCandidateStatus(prevCand.candidateId, "superseded");
            this.store.appendEvent({
              taskId: task.taskId,
              requirementVersion: reqVersion,
              candidateId: prevCand.candidateId,
              eventType: "candidate_status_changed",
              processingResult: "applied",
              payload: {
                from: prevCand.status,
                to: "superseded",
                reason: input.reason,
                nextRound,
              },
              createdAt: now,
            });
          }
          this.store.invalidateEvidencesForCandidate(task.taskId, prevCand.candidateId);
        }
      }

      const designNode = this.store
        .listNodes(task.taskId)
        .find((n) => n.nodeType === "design" && n.requirementVersion === reqVersion && n.status === "completed");

      const developNode = createNodeInternal(this.store, {
        taskId: task.taskId,
        nodeKey: `develop:req-v${String(reqVersion)}:r${String(nextRound)}`,
        nodeType: "develop",
        role: "developer",
        requirementVersion: reqVersion,
        round: nextRound,
        status: "ready",
        inputVersion: `req:v${String(reqVersion)}:${reqRecord.requirementDigest ?? "none"}:r${String(nextRound)}`,
        dispatchDedupKey: `develop:req-v${String(reqVersion)}:r${String(nextRound)}`,
        ...(designNode !== undefined
          ? { dependencies: [{ dependsOnNodeId: designNode.nodeId, dependencyType: "requirement" as const }] }
          : {}),
        createdAt: now,
      });

      let updatedTask = task;
      if (task.status !== "running" && canTransitionTask(task.status, "running")) {
        updatedTask = this.store.updateTask({
          taskId: task.taskId,
          expectedStateVersion: task.stateVersion,
          status: "running",
          statusReason: `Dispatched develop round ${String(nextRound)}: ${input.reason}`,
          failureCode: null,
          updatedAt: now,
        });
        this.store.appendEvent({
          taskId: task.taskId,
          requirementVersion: reqVersion,
          round: nextRound,
          nodeId: developNode.nodeId,
          eventType: "task_status_changed",
          processingResult: "applied",
          payload: { from: task.status, to: "running", reason: input.reason },
          createdAt: now,
        });
      }

      return { task: updatedTask, developNode };
    });
  }

  acquireWorkspaceLease(input: {
    readonly workspaceKey: string;
    readonly taskId: string;
    readonly nodeId?: string | null;
    readonly attemptId?: string | null;
    readonly holderPid?: number;
    readonly leaseTtlMs?: number;
    readonly reason?: string;
  }): AcquireWorkspaceLeaseResult {
    const result = this.store.acquireWorkspaceLease(input);
    const task = this.store.getTask(input.taskId);
    if (task !== null) {
      this.store.appendEvent({
        taskId: task.taskId,
        requirementVersion: task.currentRequirementVersion,
        nodeId: input.nodeId ?? null,
        attemptId: input.attemptId ?? null,
        leaseToken: result.acquired ? result.lease.leaseToken : result.existingLease.leaseToken,
        eventType: result.acquired ? "lease_acquired" : "lease_blocked",
        processingResult: result.acquired ? "applied" : "rejected_conflict",
        rejectionReason: result.acquired ? null : result.reason,
        payload: result.acquired
          ? { workspaceKey: input.workspaceKey, holderPid: result.lease.holderPid }
          : {
              workspaceKey: input.workspaceKey,
              failureCode: result.failureCode,
              existingHolderPid: result.existingLease.holderPid,
              existingTaskId: result.existingLease.taskId,
            },
      });
    }
    return result;
  }

  releaseWorkspaceLease(workspaceKey: string, leaseToken: string, taskId?: string): boolean {
    const released = this.store.releaseWorkspaceLease(workspaceKey, leaseToken);
    if (released && taskId !== undefined) {
      const task = this.store.getTask(taskId);
      if (task !== null) {
        this.store.appendEvent({
          taskId: task.taskId,
          requirementVersion: task.currentRequirementVersion,
          leaseToken,
          eventType: "lease_released",
          processingResult: "applied",
          payload: { workspaceKey },
        });
      }
    }
    return released;
  }

  startNodeAttempt(input: StartAttemptInput): StartAttemptResult {
    return this.store.runInTransaction<StartAttemptResult>(() => {
      const task = this.store.getTask(input.taskId);
      if (task === null) {
        return {
          started: false,
          failureCode: "invalid_state_transition",
          reason: `Task not found: ${input.taskId}`,
        };
      }
      if (task.status === "cancelled" || task.status === "cancelling") {
        this.store.appendEvent({
          taskId: task.taskId,
          requirementVersion: task.currentRequirementVersion,
          nodeId: input.nodeId,
          eventType: "event_rejected",
          processingResult: "rejected_cancelled",
          rejectionReason: `Cannot start attempt on ${task.status} task.`,
          payload: { action: "startNodeAttempt", taskStatus: task.status },
        });
        return {
          started: false,
          failureCode: "task_cancelled",
          reason: `Task ${task.taskId} is ${task.status} and cannot execute new attempts.`,
        };
      }
      const node = this.store.getNode(input.nodeId);
      if (node === null || node.taskId !== task.taskId) {
        return {
          started: false,
          failureCode: "invalid_state_transition",
          reason: `Execution node not found for task ${task.taskId}: ${input.nodeId}`,
        };
      }
      if (node.requirementVersion !== task.currentRequirementVersion) {
        this.store.appendEvent({
          taskId: task.taskId,
          requirementVersion: node.requirementVersion,
          nodeId: node.nodeId,
          round: node.round,
          eventType: "event_rejected",
          processingResult: "rejected_stale",
          rejectionReason: `Node belongs to requirement v${String(node.requirementVersion)} while current requirement is v${String(task.currentRequirementVersion)}.`,
          payload: { action: "startNodeAttempt" },
        });
        return {
          started: false,
          failureCode: "stale_requirement_version",
          reason: `Node ${node.nodeId} targets stale requirement v${String(node.requirementVersion)} (current v${String(task.currentRequirementVersion)}).`,
        };
      }
      if (!canTransitionNode(node.status, "running") || node.status !== "ready") {
        this.store.appendEvent({
          taskId: task.taskId,
          requirementVersion: node.requirementVersion,
          nodeId: node.nodeId,
          round: node.round,
          eventType: "event_rejected",
          processingResult: "rejected_invalid_transition",
          rejectionReason: `Node ${node.nodeId} is in status "${node.status}", expected "ready" before starting attempt.`,
          payload: { currentStatus: node.status, targetStatus: "running" },
        });
        return {
          started: false,
          failureCode: "invalid_state_transition",
          reason: `Node ${node.nodeId} cannot transition from "${node.status}" to "running".`,
        };
      }
      if (node.activeAttemptId !== null) {
        return {
          started: false,
          failureCode: "invalid_state_transition",
          reason: `Node ${node.nodeId} already has active attempt ${node.activeAttemptId}.`,
        };
      }

      const deps = this.store.listDependenciesForNode(node.nodeId);
      for (const dep of deps) {
        const upstream = this.store.getNode(dep.dependsOnNodeId);
        if (upstream === null || upstream.status !== dep.requiredStatus) {
          this.store.appendEvent({
            taskId: task.taskId,
            requirementVersion: node.requirementVersion,
            nodeId: node.nodeId,
            round: node.round,
            eventType: "event_rejected",
            processingResult: "rejected_invalid_transition",
            rejectionReason: `Dependency ${dep.dependsOnNodeId} is not in required status "${dep.requiredStatus}" (actual: ${String(upstream?.status ?? "missing")}).`,
            payload: { dependsOnNodeId: dep.dependsOnNodeId, dependencyType: dep.dependencyType },
          });
          return {
            started: false,
            failureCode: "dependencies_incomplete",
            reason: `Node ${node.nodeId} dependency ${dep.dependsOnNodeId} is not satisfied.`,
          };
        }
      }

      if (input.requireWorkspaceLease === true || input.workspaceLeaseToken !== undefined) {
        const activeLease = this.store.getWorkspaceLease(task.workspaceKey);
        if (
          activeLease === null ||
          activeLease.status !== "active" ||
          activeLease.taskId !== task.taskId ||
          (input.workspaceLeaseToken !== undefined &&
            input.workspaceLeaseToken !== null &&
            activeLease.leaseToken !== input.workspaceLeaseToken)
        ) {
          return {
            started: false,
            failureCode: "writer_lease_busy",
            reason: `Workspace "${task.workspaceKey}" lease is missing, blocked, or owned by another writer.`,
          };
        }
      }

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const leaseTtlMs = Math.max(100, input.leaseTtlMs ?? DEFAULT_ATTEMPT_LEASE_TTL_MS);
      const leaseExpiresAt = new Date(nowMs + leaseTtlMs).toISOString();
      const nextAttemptNo = node.latestAttemptNo + 1;
      const attemptId = makeId("att");
      const leaseToken = `lease-${randomUUID()}`;

      let updatedTask = task;
      if (task.status !== "running") {
        if (!canTransitionTask(task.status, "running")) {
          return {
            started: false,
            failureCode: "invalid_state_transition",
            reason: `Task ${task.taskId} cannot transition from "${task.status}" to "running".`,
          };
        }
        updatedTask = this.store.updateTask({
          taskId: task.taskId,
          expectedStateVersion: task.stateVersion,
          status: "running",
          statusReason: `Running node ${node.nodeKey} (attempt ${String(nextAttemptNo)}).`,
          failureCode: null,
          updatedAt: nowIso,
        });
        this.store.appendEvent({
          taskId: task.taskId,
          requirementVersion: node.requirementVersion,
          nodeId: node.nodeId,
          round: node.round,
          eventType: "task_status_changed",
          processingResult: "applied",
          payload: { from: task.status, to: "running" },
          createdAt: nowIso,
        });
      }

      const attempt = this.store.insertAttempt({
        attemptId,
        taskId: task.taskId,
        nodeId: node.nodeId,
        attemptNo: nextAttemptNo,
        requirementVersion: node.requirementVersion,
        round: node.round,
        role: node.role,
        executorKind: input.executorKind,
        executionMode: input.executionMode,
        leaseToken,
        holderPid: input.holderPid ?? process.pid,
        childPid: input.childPid ?? null,
        leaseExpiresAt,
        leaseStatus: "active",
        inputVersion: node.inputVersion,
        status: "running",
        startedAt: nowIso,
      });

      const updatedNode = this.store.updateNode({
        nodeId: node.nodeId,
        status: "running",
        latestAttemptNo: nextAttemptNo,
        activeAttemptId: attemptId,
        failureCode: null,
        updatedAt: nowIso,
      });

      if (input.workspaceLeaseToken !== undefined && input.workspaceLeaseToken !== null) {
        this.store.updateWorkspaceLease({
          workspaceKey: task.workspaceKey,
          leaseToken: input.workspaceLeaseToken,
          nodeId: node.nodeId,
          attemptId,
          childPid: input.childPid ?? null,
          reason: `Executing ${node.nodeKey} attempt ${String(nextAttemptNo)}.`,
        });
      }

      this.store.appendEvent({
        taskId: task.taskId,
        requirementVersion: node.requirementVersion,
        nodeId: node.nodeId,
        round: node.round,
        attemptId,
        attemptNo: nextAttemptNo,
        leaseToken,
        candidateId: node.candidateId,
        eventType: "attempt_started",
        processingResult: "applied",
        payload: {
          nodeKey: node.nodeKey,
          role: node.role,
          executorKind: input.executorKind,
          executionMode: input.executionMode,
          inputVersion: node.inputVersion,
          leaseExpiresAt,
        },
        createdAt: nowIso,
      });

      return {
        started: true,
        attempt,
        node: updatedNode,
        task: updatedTask,
      };
    });
  }

  revokeAttemptLease(
    taskId: string,
    attemptId: string,
    reason: string,
    mode: "revoked" | "expired" = "revoked",
  ): ExecutionAttemptRecord {
    return this.store.runInTransaction(() => {
      const attempt = this.store.getAttempt(attemptId);
      if (attempt === null || attempt.taskId !== taskId) {
        throw new Error(`Attempt not found for task ${taskId}: ${attemptId}`);
      }
      const now = new Date().toISOString();
      const updated = this.store.updateAttempt({
        attemptId,
        leaseStatus: mode,
        status: attempt.status === "running" ? "superseded" : attempt.status,
        errorSummary: reason,
        finishedAt: attempt.finishedAt ?? now,
      });
      const node = this.store.getNode(attempt.nodeId);
      if (node !== null && node.activeAttemptId === attemptId) {
        this.store.updateNode({
          nodeId: node.nodeId,
          status: node.status === "running" ? "ready" : node.status,
          activeAttemptId: null,
          updatedAt: now,
        });
      }
      this.store.appendEvent({
        taskId,
        requirementVersion: attempt.requirementVersion,
        nodeId: attempt.nodeId,
        round: attempt.round,
        attemptId,
        attemptNo: attempt.attemptNo,
        leaseToken: attempt.leaseToken,
        eventType: "lease_released",
        processingResult: "applied",
        payload: { mode, reason },
        createdAt: now,
      });
      return updated;
    });
  }

  submitAttemptCompletion(input: SubmitCompletionInput): SubmitCompletionResult {
    return this.completion.submitAttemptCompletion(input);
  }

  transitionTaskStatus(input: {
    readonly taskId: string;
    readonly targetStatus: TaskStatus;
    readonly reason: string;
    readonly failureCode?: string | null;
  }): TransitionTaskResult {
    return this.store.runInTransaction<TransitionTaskResult>(() => {
      const task = this.store.getTask(input.taskId);
      if (task === null) {
        return {
          transitioned: false,
          failureCode: "invalid_state_transition",
          reason: `Task not found: ${input.taskId}`,
          task: null,
        };
      }
      if (!canTransitionTask(task.status, input.targetStatus)) {
        const reason = `Illegal task status transition: ${task.status} -> ${input.targetStatus}.`;
        this.store.appendEvent({
          taskId: task.taskId,
          requirementVersion: task.currentRequirementVersion,
          eventType: "event_rejected",
          processingResult: "rejected_invalid_transition",
          rejectionReason: reason,
          payload: {
            from: task.status,
            to: input.targetStatus,
            requestedReason: input.reason,
          },
        });
        return {
          transitioned: false,
          failureCode: "invalid_state_transition",
          reason,
          task,
        };
      }
      const nowIso = new Date().toISOString();
      const updated = this.store.updateTask({
        taskId: task.taskId,
        expectedStateVersion: task.stateVersion,
        status: input.targetStatus,
        statusReason: input.reason,
        failureCode: input.failureCode ?? null,
        updatedAt: nowIso,
      });
      if (input.targetStatus === "cancelled") {
        invalidateCandidatesForCancellation(
          this.store,
          task.taskId,
          task.currentRequirementVersion,
          input.reason,
          nowIso,
        );
      }
      this.store.appendEvent({
        taskId: task.taskId,
        requirementVersion: task.currentRequirementVersion,
        eventType: "task_status_changed",
        processingResult: "applied",
        payload: {
          from: task.status,
          to: input.targetStatus,
          reason: input.reason,
          failureCode: input.failureCode ?? null,
        },
        createdAt: nowIso,
      });
      return {
        transitioned: true,
        failureCode: null,
        reason: input.reason,
        task: updated,
      };
    });
  }

  cancelTask(
    taskId: string,
    reason: string = "Cancelled by user request.",
    workspaceLeaseToken?: string | null,
  ): CancelTaskResult {
    return cancelTask(this.store, taskId, reason, workspaceLeaseToken);
  }

  setTaskCollabId(taskId: string, collabId: string | null): TaskRecord {
    return this.store.runInTransaction(() => {
      const task = this.store.getTask(taskId);
      if (task === null) {
        throw new Error(`Task not found: ${taskId}`);
      }
      if (task.collabId === collabId) {
        return task;
      }
      return this.store.updateTask({
        taskId,
        expectedStateVersion: task.stateVersion,
        collabId,
      });
    });
  }

  verifyCandidateAuthorization(
    taskId: string,
    candidateId: string,
    options?: {
      readonly expectedRequirementVersion?: number;
      readonly expectedVerificationPlanVersion?: string;
      readonly requireReviewPass?: boolean;
      readonly requireVerificationAndReview?: boolean;
    },
  ): CandidateAuthorizationResult {
    return verifyCandidateAuthorization(this.audit, taskId, candidateId, options);
  }

  async inspectTaskRecovery(taskId: string): Promise<RecoveryInspectionResult> {
    return inspectTaskRecovery(this.audit, taskId);
  }

  getTaskDetail(taskId: string): TaskDetailSnapshot | null {
    const task = this.store.getTask(taskId);
    if (task === null) {
      return null;
    }
    const taskEvidenceDir = this.audit.resolveTaskEvidenceDir(task);
    const evidences = this.store.listEvidences(taskId);
    const evidenceIntegrity = evidences.map((ev) =>
      this.verifyEvidenceFileOnDisk(
        ev.evidenceId,
        ev.evidenceType,
        ev.filePath,
        ev.contentSha256,
        taskEvidenceDir,
      ),
    );
    return {
      task,
      requirementVersions: this.store.listRequirementVersions(taskId),
      nodes: this.store.listNodes(taskId),
      dependencies: this.store.listNodeDependencies(taskId),
      attempts: this.store.listAttempts(taskId),
      candidates: this.store.listCandidates(taskId),
      evidences,
      events: this.store.listEvents(taskId),
      workspaceLease: this.store.getWorkspaceLease(task.workspaceKey),
      evidenceIntegrity,
    };
  }

  recordTaskEvidence(taskId: string, evInput: EvidenceInput): EvidenceRecord {
    return this.store.runInTransaction(() => {
      const task = this.store.getTask(taskId);
      if (task === null) {
        throw new Error(`Task not found: ${taskId}`);
      }
      const taskEvidenceDir = this.audit.resolveTaskEvidenceDir(task);
      const diskCheck = this.verifyEvidenceFileOnDisk(
        "pending",
        evInput.evidenceType,
        evInput.filePath,
        evInput.contentSha256,
        taskEvidenceDir,
      );
      if (!diskCheck.valid) {
        throw new Error(`Cannot record invalid evidence: ${diskCheck.reason}`);
      }
      const evidenceId = makeId("ev");
      const nowIso = new Date().toISOString();
      const reqVer = evInput.requirementVersion ?? task.currentRequirementVersion;
      const record = this.store.insertEvidence({
        evidenceId,
        taskId,
        nodeId: null,
        attemptId: null,
        candidateId: evInput.candidateId ?? null,
        candidateDigest: evInput.candidateDigest ?? null,
        requirementVersion: reqVer,
        verificationPlanVersion: evInput.verificationPlanVersion ?? null,
        evidenceType: evInput.evidenceType,
        contentSha256: evInput.contentSha256,
        filePath: evInput.filePath,
        summary: evInput.summary ?? {},
        valid: true,
        createdAt: nowIso,
      });
      this.store.appendEvent({
        taskId,
        requirementVersion: reqVer,
        candidateId: evInput.candidateId ?? null,
        eventType: "evidence_recorded",
        processingResult: "applied",
        payload: {
          evidenceId,
          evidenceType: evInput.evidenceType,
          filePath: evInput.filePath,
          contentSha256: evInput.contentSha256,
        },
        createdAt: nowIso,
      });
      return record;
    });
  }

  listTasks(options?: { readonly status?: TaskStatus; readonly workspaceKey?: string }): readonly TaskRecord[] {
    return this.store.listTasks(options);
  }

  listEvents(taskId: string, afterSeq: number = 0): readonly OrchestrationEventRecord[] {
    return this.store.listEvents(taskId, { afterSeq });
  }
}
