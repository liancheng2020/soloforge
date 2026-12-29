import { invalidateDecisionNotificationsForTask } from "../notifications/index.js";
import { isPidAlive } from "../adapters/processExecutor.js";
import { SqliteStateStore } from "../storage/stateStore.js";
import { canTransitionCandidate, canTransitionNode, canTransitionTask } from "../storage/stateTypes.js";
import { hasUnconfirmedExit } from "./taskPrimitives.js";
import type { CancelTaskResult } from "./taskContracts.js";

export function invalidateCandidatesForCancellation(
  store: SqliteStateStore,
  taskId: string,
  requirementVersion: number,
  reason: string,
  nowIso: string,
): void {
  for (const cand of store.listCandidates(taskId)) {
    if (canTransitionCandidate(cand.status, "invalidated")) {
      store.updateCandidateStatus(cand.candidateId, "invalidated");
      store.appendEvent({
        taskId,
        requirementVersion,
        nodeId: cand.nodeId,
        round: cand.round,
        candidateId: cand.candidateId,
        eventType: "candidate_status_changed",
        processingResult: "applied",
        payload: {
          from: cand.status,
          to: "invalidated",
          reason: `Task cancelled: ${reason}`,
        },
        createdAt: nowIso,
      });
    }
  }
}

export function cancelTask(
  store: SqliteStateStore,
  taskId: string,
  reason: string = "Cancelled by user request.",
  workspaceLeaseToken?: string | null,
): CancelTaskResult {
  return store.runInTransaction<CancelTaskResult>(() => {
    const task = store.getTask(taskId);
    if (task === null) {
      throw new Error(`Task not found: ${taskId}`);
    }
    const preservedEvidenceCount = store.listEvidences(taskId).length;
    if (task.status === "cancelled") {
      return {
        cancelled: true,
        alreadyCancelled: true,
        cancellationRequested: false,
        cancellationState: "cancelled",
        activeHolderPid: null,
        task,
        preservedEvidenceCount,
        reason: "Task was already cancelled; existing evidence remains preserved.",
      };
    }
    if (!canTransitionTask(task.status, "cancelled") && !canTransitionTask(task.status, "cancelling")) {
      throw new Error(
        `Cannot cancel task ${taskId} in terminal status "${task.status}".`,
      );
    }
    const now = new Date().toISOString();
    const wsLease = store.getWorkspaceLease(task.workspaceKey);
    const attempts = store.listAttempts(taskId);
    const runningAttempts = attempts.filter((att) => att.status === "running");
    const confirmedIdleOwner =
      wsLease !== null &&
      wsLease.taskId === taskId &&
      wsLease.status === "active" &&
      wsLease.holderPid === process.pid &&
      wsLease.leaseToken === workspaceLeaseToken &&
      (wsLease.childPid === null || !isPidAlive(wsLease.childPid)) &&
      !attempts.some((att) => att.status === "running" || hasUnconfirmedExit(att));

    if (wsLease !== null && wsLease.taskId === taskId && wsLease.status !== "waiting_decision" && !confirmedIdleOwner) {
      if (wsLease.status === "blocked_unconfirmed_exit") {
        let updatedTask = task;
        if (canTransitionTask(task.status, "needs_inspection")) {
          updatedTask = store.updateTask({
            taskId,
            expectedStateVersion: task.stateVersion,
            status: "needs_inspection",
            statusReason: `Cannot complete cancellation cleanly: workspace lease is blocked_unconfirmed_exit (${wsLease.reason}).`,
            failureCode: "exit_unconfirmed",
            updatedAt: now,
          });
        }
        return {
          cancelled: false,
          alreadyCancelled: false,
          cancellationRequested: true,
          cancellationState: "needs_inspection",
          activeHolderPid: wsLease.holderPid,
          task: updatedTask,
          preservedEvidenceCount,
          reason: `Workspace lease is blocked_unconfirmed_exit (${wsLease.reason}); refusing to release lease until inspected.`,
        };
      }
      const holderAlive = isPidAlive(wsLease.holderPid);
      const childAlive = wsLease.childPid !== null && isPidAlive(wsLease.childPid);
      if (holderAlive || childAlive) {
        let updatedTask = task;
        if (task.status !== "cancelling") {
          updatedTask = store.updateTask({
            taskId,
            expectedStateVersion: task.stateVersion,
            status: "cancelling",
            statusReason: reason,
            failureCode: "cancelled",
            updatedAt: now,
          });
        }
        store.appendEvent({
          taskId,
          requirementVersion: task.currentRequirementVersion,
          leaseToken: wsLease.leaseToken,
          eventType: "task_cancel_requested",
          processingResult: "applied",
          payload: {
            previousStatus: task.status,
            reason,
            activeHolderPid: wsLease.holderPid,
            childPid: wsLease.childPid,
            preservedEvidenceCount,
          },
          createdAt: now,
        });
        return {
          cancelled: false,
          alreadyCancelled: false,
          cancellationRequested: true,
          cancellationState: "cancelling",
          activeHolderPid: wsLease.holderPid,
          task: updatedTask,
          preservedEvidenceCount,
          reason: `Cancellation requested for active executor pid=${String(wsLease.holderPid)}; workspace lease retained until process-group exit is confirmed.`,
        };
      }
      if (!holderAlive) {
        store.forceMarkWorkspaceLeaseBlocked(
          task.workspaceKey,
          `Cancel requested while stale workspace lease from dead pid=${String(wsLease.holderPid)} was unreleased; exit cannot be confirmed.`,
        );
        let updatedTask = task;
        if (canTransitionTask(task.status, "needs_inspection")) {
          updatedTask = store.updateTask({
            taskId,
            expectedStateVersion: task.stateVersion,
            status: "needs_inspection",
            statusReason: `Executor pid=${String(wsLease.holderPid)} died without releasing lease; cannot confirm child exit.`,
            failureCode: "unknown_process_state",
            updatedAt: now,
          });
        }
        store.appendEvent({
          taskId,
          requirementVersion: task.currentRequirementVersion,
          leaseToken: wsLease.leaseToken,
          eventType: "recovery_blocked",
          processingResult: "applied",
          rejectionReason: `Stale lease from dead pid=${String(wsLease.holderPid)} during cancellation; blocked for inspection.`,
          payload: { action: "cancelTask", deadHolderPid: wsLease.holderPid },
          createdAt: now,
        });
        return {
          cancelled: false,
          alreadyCancelled: false,
          cancellationRequested: true,
          cancellationState: "needs_inspection",
          activeHolderPid: wsLease.holderPid,
          task: updatedTask,
          preservedEvidenceCount,
          reason: `Executor pid=${String(wsLease.holderPid)} exited unexpectedly without releasing lease; moved to needs_inspection and retained blocked lease.`,
        };
      }
    }

    const unconfirmedAttempts = attempts.filter(hasUnconfirmedExit);
    const noActiveTaskLease =
      wsLease === null || wsLease.taskId !== taskId || wsLease.status !== "active";
    const v02cUnleasedRunningAttempts =
      task.workflowMode === "four_role_v02c" && noActiveTaskLease ? runningAttempts : [];
    if (unconfirmedAttempts.length > 0 || v02cUnleasedRunningAttempts.length > 0) {
      const offending = unconfirmedAttempts[0] ?? v02cUnleasedRunningAttempts[0]!;
      const failureCode = unconfirmedAttempts.length > 0 ? "exit_unconfirmed" : "unknown_process_state";
      const unconfirmedIds = unconfirmedAttempts.map((att) => att.attemptId);
      const orphanRunningIds = v02cUnleasedRunningAttempts.map((att) => att.attemptId);
      const blockReason =
        unconfirmedIds.length > 0 && orphanRunningIds.length > 0
          ? `Cannot fabricate cancelled status: ${String(unconfirmedIds.length)} attempt(s) have unconfirmed/unknown exit (${unconfirmedIds.join(", ")}) and ${String(orphanRunningIds.length)} attempt(s) remain running without a live workspace lease (${orphanRunningIds.join(", ")}); moved to needs_inspection.`
          : unconfirmedIds.length > 0
            ? `Cannot fabricate cancelled status: ${String(unconfirmedIds.length)} attempt(s) have unconfirmed or unknown process exit (${unconfirmedIds.join(", ")}); moved to needs_inspection.`
            : `Cannot fabricate cancelled status: ${String(orphanRunningIds.length)} attempt(s) remain running without a live workspace lease (${orphanRunningIds.join(", ")}); process exit cannot be confirmed, moved to needs_inspection.`;
      let updatedTask = task;
      if (task.status !== "needs_inspection" && canTransitionTask(task.status, "needs_inspection")) {
        updatedTask = store.updateTask({
          taskId,
          expectedStateVersion: task.stateVersion,
          status: "needs_inspection",
          statusReason: blockReason,
          failureCode,
          updatedAt: now,
        });
      }
      store.appendEvent({
        taskId,
        requirementVersion: task.currentRequirementVersion,
        nodeId: offending.nodeId,
        attemptId: offending.attemptId,
        attemptNo: offending.attemptNo,
        leaseToken: offending.leaseToken,
        eventType: "recovery_blocked",
        processingResult: "applied",
        rejectionReason: blockReason,
        payload: {
          action: "cancelTask",
          failureCode,
          unconfirmedAttemptIds: unconfirmedIds,
          orphanRunningAttemptIds: orphanRunningIds,
        },
        createdAt: now,
      });
      return {
        cancelled: false,
        alreadyCancelled: false,
        cancellationRequested: true,
        cancellationState: "needs_inspection",
        activeHolderPid: offending.holderPid,
        task: updatedTask,
        preservedEvidenceCount,
        reason: blockReason,
      };
    }

    // Also check if a remote process has a running attempt even without a workspace lease
    const remoteRunning = runningAttempts.find(
      (att) =>
        (att.holderPid !== null && att.holderPid !== process.pid && isPidAlive(att.holderPid)) ||
        (att.childPid !== null && isPidAlive(att.childPid)),
    );
    if (remoteRunning !== undefined) {
      let updatedTask = task;
      if (task.status !== "cancelling") {
        updatedTask = store.updateTask({
          taskId,
          expectedStateVersion: task.stateVersion,
          status: "cancelling",
          statusReason: reason,
          failureCode: "cancelled",
          updatedAt: now,
        });
      }
      store.appendEvent({
        taskId,
        requirementVersion: task.currentRequirementVersion,
        nodeId: remoteRunning.nodeId,
        attemptId: remoteRunning.attemptId,
        attemptNo: remoteRunning.attemptNo,
        leaseToken: remoteRunning.leaseToken,
        eventType: "task_cancel_requested",
        processingResult: "applied",
        payload: {
          previousStatus: task.status,
          reason,
          activeHolderPid: remoteRunning.holderPid,
          childPid: remoteRunning.childPid,
        },
        createdAt: now,
      });
      invalidateDecisionNotificationsForTask(store, taskId, "decision_cancelled", now, { isolateOutboxWriteError: true });
      return {
        cancelled: false,
        alreadyCancelled: false,
        cancellationRequested: true,
        cancellationState: "cancelling",
        activeHolderPid: remoteRunning.holderPid,
        task: updatedTask,
        preservedEvidenceCount,
        reason: `Cancellation requested for running attempt ${remoteRunning.attemptId} (pid=${String(remoteRunning.holderPid)}).`,
      };
    }

    const orphanRunningAttempts = runningAttempts.filter(
      (att) =>
        att.holderPid === null ||
        att.holderPid !== process.pid ||
        att.childPid !== null,
    );
    if (orphanRunningAttempts.length > 0) {
      const offending = orphanRunningAttempts[0]!;
      const orphanRunningIds = orphanRunningAttempts.map((att) => att.attemptId);
      const blockReason = `Cannot fabricate cancelled status: ${String(orphanRunningIds.length)} attempt(s) remain running without a live workspace lease (${orphanRunningIds.join(", ")}); process exit cannot be confirmed, moved to needs_inspection.`;
      let updatedTask = task;
      if (task.status !== "needs_inspection" && canTransitionTask(task.status, "needs_inspection")) {
        updatedTask = store.updateTask({
          taskId,
          expectedStateVersion: task.stateVersion,
          status: "needs_inspection",
          statusReason: blockReason,
          failureCode: "unknown_process_state",
          updatedAt: now,
        });
      }
      store.appendEvent({
        taskId,
        requirementVersion: task.currentRequirementVersion,
        nodeId: offending.nodeId,
        attemptId: offending.attemptId,
        attemptNo: offending.attemptNo,
        leaseToken: offending.leaseToken,
        eventType: "recovery_blocked",
        processingResult: "applied",
        rejectionReason: blockReason,
        payload: {
          action: "cancelTask",
          failureCode: "unknown_process_state",
          orphanRunningAttemptIds: orphanRunningIds,
        },
        createdAt: now,
      });
      return {
        cancelled: false,
        alreadyCancelled: false,
        cancellationRequested: true,
        cancellationState: "needs_inspection",
        activeHolderPid: offending.holderPid,
        task: updatedTask,
        preservedEvidenceCount,
        reason: blockReason,
      };
    }

    // Either the current owner is between stages, or no workspace lease is held for this task.
    for (const attempt of runningAttempts) {
      const confirmedNotStarted =
        attempt.childPid === null &&
        (attempt.cliLaunchCount === null || attempt.cliLaunchCount === 0);
      store.updateAttempt({
        attemptId: attempt.attemptId,
        status: "cancelled",
        leaseStatus: "revoked",
        exitConfirmed: true,
        failureCode: "cancelled",
        errorSummary: reason,
        finishedAt: now,
        ...(confirmedNotStarted ? { cliLaunchCount: 0 } : {}),
        costUsd: null,
      });
      store.settleV02CUsage({
        attemptId: attempt.attemptId,
        elapsedMs: 0,
        finishedAt: now,
        ...(confirmedNotStarted ? { releaseReservation: true, cliLaunches: 0, modelApiRequests: 0 } : {}),
        settledCostUsd: null,
      });
    }
    for (const node of store.listNodes(taskId)) {
      if (canTransitionNode(node.status, "cancelled")) {
        store.updateNode({
          nodeId: node.nodeId,
          status: "cancelled",
          activeAttemptId: null,
          failureCode: "cancelled",
          resultSummary: reason,
          updatedAt: now,
        });
      }
    }

    invalidateCandidatesForCancellation(
      store,
      taskId,
      task.currentRequirementVersion,
      reason,
      now,
    );

    if (
      wsLease !== null &&
      (confirmedIdleOwner || (wsLease.taskId === taskId && wsLease.status === "waiting_decision"))
    ) {
      store.releaseWorkspaceLease(task.workspaceKey, wsLease.leaseToken);
    }

    const updatedTask = store.updateTask({
      taskId,
      expectedStateVersion: task.stateVersion,
      status: "cancelled",
      statusReason: reason,
      failureCode: "cancelled",
      updatedAt: now,
    });

    store.appendEvent({
      taskId,
      requirementVersion: task.currentRequirementVersion,
      eventType: "task_cancelled",
      processingResult: "applied",
      payload: {
        previousStatus: task.status,
        reason,
        preservedEvidenceCount,
      },
      createdAt: now,
    });
    invalidateDecisionNotificationsForTask(store, taskId, "decision_cancelled", now, { isolateOutboxWriteError: true });

    return {
      cancelled: true,
      alreadyCancelled: false,
      cancellationRequested: true,
      cancellationState: "cancelled",
      activeHolderPid: null,
      task: updatedTask,
      preservedEvidenceCount,
      reason,
    };
  });
}
