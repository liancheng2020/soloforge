import { isPidAlive } from "../adapters/processExecutor.js";
import {
  canTransitionNode, canTransitionTask, type EvidenceIntegrityCheck, type RecoveryInspectionResult,
} from "../storage/stateTypes.js";
import { V02COrchestrator } from "./fourRole/orchestrator.js";
import { readWriterLockState } from "../storage/writerLock.js";
import { isFourRoleV02BWorkflow, hasNonMockRoleInConfigSnapshot } from "./reportValidation.js";
import { TaskEvidenceAudit } from "./evidenceAudit.js";

export async function inspectTaskRecovery(
  audit: TaskEvidenceAudit,
  taskId: string,
): Promise<RecoveryInspectionResult> {
  const preTask = audit.store.getTask(taskId);
  if (preTask === null) {
    throw new Error(`Task not found: ${taskId}`);
  }
  if (preTask.workflowMode === "four_role_v02c") {
    return new V02COrchestrator(
      audit.store,
      audit.resolveTaskEvidenceDir(preTask),
    ).inspectRecovery(taskId);
  }
  const preTaskEvidenceDir = audit.resolveTaskEvidenceDir(preTask);
  const writerLock = await readWriterLockState(preTaskEvidenceDir);
  return audit.store.runInTransaction<RecoveryInspectionResult>(() => {
    const task = audit.store.getTask(taskId);
    if (task === null) {
      throw new Error(`Task not found: ${taskId}`);
    }
    const taskEvidenceDir = audit.resolveTaskEvidenceDir(task);
    const now = new Date().toISOString();
    const workspaceLease = audit.store.getWorkspaceLease(task.workspaceKey);
    const attempts = audit.store.listAttempts(taskId);
    const evidences = audit.store.listEvidences(taskId);
    const requiresExplicitPaidAuthorization = hasNonMockRoleInConfigSnapshot(task.configSnapshot);

    const blockers: string[] = [];
    const failureCodes: string[] = [];
    const unsealedAttemptIds: string[] = [];
    const evidenceFailures: EvidenceIntegrityCheck[] = [];

    if (task.status === "cancelled") {
      audit.store.appendEvent({
        taskId,
        requirementVersion: task.currentRequirementVersion,
        eventType: "recovery_checked",
        processingResult: "applied",
        payload: { verdict: "cancelled" },
        createdAt: now,
      });
      return {
        taskId,
        verdict: "cancelled",
        canResume: false,
        taskStatus: task.status,
        requiresExplicitPaidAuthorization,
        nextReadyNodeIds: [],
        blockers: ["Task is cancelled and cannot be resumed."],
        failureCodes: ["task_cancelled"],
        workspaceLease,
        writerLockPresent: writerLock !== null,
        writerLockStatus: writerLock?.status ?? null,
        unsealedAttemptIds: [],
        evidenceFailures: [],
        summary: "Task is cancelled; existing evidence is preserved and restart will not revive it.",
      };
    }

    if (task.status === "completed" || task.status === "ready_for_delivery") {
      for (const ev of evidences) {
        if (!ev.valid) {
          continue;
        }
        const check = audit.verifyEvidenceFileOnDisk(
          ev.evidenceId,
          ev.evidenceType,
          ev.filePath,
          ev.contentSha256,
          taskEvidenceDir,
        );
        if (!check.valid) {
          evidenceFailures.push(check);
          failureCodes.push(check.exists ? "evidence_digest_mismatch" : "evidence_missing");
        }
      }
      if (isFourRoleV02BWorkflow(task.workflowMode)) {
        const terminalAudit = audit.auditV02BEvidenceIntegrity(taskId);
        if (!terminalAudit.ok) {
          blockers.push(terminalAudit.reason);
          failureCodes.push(terminalAudit.failureCode ?? "candidate_evidence_mismatch");
          for (const failure of terminalAudit.failures) {
            if (!evidenceFailures.some((item) => item.evidenceId === failure.evidenceId)) {
              evidenceFailures.push(failure);
            }
          }
        }
      }
      if (evidenceFailures.length > 0 || blockers.length > 0) {
        const terminalBlockers = blockers.length > 0
          ? blockers
          : [`Terminal task ${taskId} has ${String(evidenceFailures.length)} missing or tampered evidence file(s).`];
        let inspectedTask = task;
        if (canTransitionTask(task.status, "needs_inspection")) {
          inspectedTask = audit.store.updateTask({
            taskId,
            expectedStateVersion: task.stateVersion,
            status: "needs_inspection",
            statusReason: terminalBlockers.join(" "),
            failureCode: failureCodes[0] ?? "candidate_evidence_mismatch",
            updatedAt: now,
          });
          audit.store.appendEvent({
            taskId,
            requirementVersion: inspectedTask.currentRequirementVersion,
            eventType: "task_status_changed",
            processingResult: "applied",
            payload: {
              from: task.status,
              to: "needs_inspection",
              reason: inspectedTask.statusReason,
            },
            createdAt: now,
          });
        }
        blockers.push(
          `Terminal task ${taskId} evidence/integrity re-validation failed; delivery authorization is blocked.`,
        );
        return {
          taskId,
          verdict: "needs_inspection",
          canResume: false,
          taskStatus: inspectedTask.status,
          requiresExplicitPaidAuthorization,
          nextReadyNodeIds: [],
          blockers,
          failureCodes: [...new Set(failureCodes)],
          workspaceLease,
          writerLockPresent: writerLock !== null,
          writerLockStatus: writerLock?.status ?? null,
          unsealedAttemptIds: [],
          evidenceFailures,
          summary: `Recovery blocked (needs_inspection): ${blockers.join(" ")}`,
        };
      }
      return {
        taskId,
        verdict: "already_terminal",
        canResume: false,
        taskStatus: task.status,
        requiresExplicitPaidAuthorization,
        nextReadyNodeIds: [],
        blockers: [],
        failureCodes: [],
        workspaceLease,
        writerLockPresent: writerLock !== null,
        writerLockStatus: writerLock?.status ?? null,
        unsealedAttemptIds: [],
        evidenceFailures: [],
        summary: `Task ${taskId} is already in terminal/ready status "${task.status}".`,
      };
    }

    let activeWriterDetected = false;
    if (workspaceLease !== null) {
      if (workspaceLease.status === "waiting_decision") {
        if (workspaceLease.taskId !== task.taskId) {
          blockers.push(
            `Workspace "${task.workspaceKey}" is reserved by waiting task ${workspaceLease.taskId}; its compute slot is released but the repository mutex remains held.`,
          );
          failureCodes.push("writer_busy");
        }
      } else if (workspaceLease.status === "blocked_unconfirmed_exit") {
        blockers.push(
          `Workspace lease is blocked due to unconfirmed exit (${workspaceLease.reason}).`,
        );
        failureCodes.push("writer_lease_blocked");
      } else {
        const holderAlive = isPidAlive(workspaceLease.holderPid);
        const childAlive =
          workspaceLease.childPid !== null && isPidAlive(workspaceLease.childPid);
        if (holderAlive || childAlive) {
          activeWriterDetected = true;
          blockers.push(
            `Active writer process still running for workspace "${task.workspaceKey}" (holderPid=${String(workspaceLease.holderPid)}, childPid=${String(workspaceLease.childPid)}).`,
          );
          failureCodes.push("writer_lease_busy");
        } else {
          blockers.push(
            `Stale workspace lease left by dead process pid=${String(workspaceLease.holderPid)} without clean release; refusing automatic second writer.`,
          );
          failureCodes.push("unknown_process_state");
          audit.store.forceMarkWorkspaceLeaseBlocked(
            task.workspaceKey,
            `Stale workspace lease detected during recovery (dead holderPid=${String(workspaceLease.holderPid)}).`,
          );
        }
      }
    }

    if (writerLock !== null) {
      if (writerLock.status === "blocked_unconfirmed_exit") {
        blockers.push(
          `Filesystem .writer-lock.json is blocked_unconfirmed_exit (run=${writerLock.runId}: ${writerLock.reason}).`,
        );
        failureCodes.push("writer_blocked_unconfirmed_exit");
      } else {
        const lockHolderAlive = isPidAlive(writerLock.holderPid);
        const lockChildAlive = writerLock.childPid !== null && isPidAlive(writerLock.childPid);
        if (lockHolderAlive || lockChildAlive) {
          activeWriterDetected = true;
          blockers.push(
            `Filesystem .writer-lock.json is actively held by pid=${String(writerLock.holderPid)} (run=${writerLock.runId}).`,
          );
          failureCodes.push("writer_busy");
        } else {
          blockers.push(
            `Stale .writer-lock.json from run ${writerLock.runId} (dead pid=${String(writerLock.holderPid)}) was not cleanly released.`,
          );
          failureCodes.push("writer_blocked_unconfirmed_exit");
        }
      }
    }

    for (const att of attempts) {
      if (att.status === "running") {
        const holderAlive = att.holderPid !== null && isPidAlive(att.holderPid);
        const childAlive = att.childPid !== null && isPidAlive(att.childPid);
        if (holderAlive || childAlive) {
          activeWriterDetected = true;
          blockers.push(
            `Attempt ${att.attemptId} on node ${att.nodeId} is still running (holderPid=${String(att.holderPid)}, childPid=${String(att.childPid)}).`,
          );
          failureCodes.push("writer_lease_busy");
        } else {
          unsealedAttemptIds.push(att.attemptId);
          blockers.push(
            `Attempt ${att.attemptId} on node ${att.nodeId} terminated without sealing artifacts or confirming clean exit (dead holderPid=${String(att.holderPid)}); refusing automatic second writer.`,
          );
          failureCodes.push("unknown_process_state", "unsealed_attempt_artifact");
          audit.store.updateAttempt({
            attemptId: att.attemptId,
            status: "unknown_outcome",
            leaseStatus: "unconfirmed_exit",
            errorSummary: "Detected running attempt with dead holder process during restart recovery; outcome unknown.",
            finishedAt: now,
          });
          const attNode = audit.store.getNode(att.nodeId);
          if (attNode !== null && canTransitionNode(attNode.status, "needs_inspection")) {
            audit.store.updateNode({
              nodeId: attNode.nodeId,
              status: "needs_inspection",
              activeAttemptId: null,
              failureCode: "unknown_process_state",
              resultSummary: "Process exited unexpectedly without sealing artifacts; inspection required.",
              updatedAt: now,
            });
          }
        }
      } else if (
        att.status === "unconfirmed_exit" ||
        att.status === "unknown_outcome" ||
        att.exitConfirmed === false
      ) {
        unsealedAttemptIds.push(att.attemptId);
        blockers.push(
          `Attempt ${att.attemptId} has unconfirmed/unknown exit state (status=${att.status}, exitConfirmed=${String(att.exitConfirmed)}).`,
        );
        failureCodes.push("unknown_process_state");
        if (!att.artifactSealed) {
          failureCodes.push("unsealed_attempt_artifact");
        }
      } else if (att.status === "completed" && !att.artifactSealed) {
        unsealedAttemptIds.push(att.attemptId);
        blockers.push(
          `Attempt ${att.attemptId} is marked completed but artifact_sealed=0; refusing automatic continuation.`,
        );
        failureCodes.push("unsealed_attempt_artifact");
      }
    }

    for (const ev of evidences) {
      if (!ev.valid) {
        continue;
      }
      const check = audit.verifyEvidenceFileOnDisk(
        ev.evidenceId,
        ev.evidenceType,
        ev.filePath,
        ev.contentSha256,
        taskEvidenceDir,
      );
      if (!check.valid) {
        evidenceFailures.push(check);
        blockers.push(check.reason);
        failureCodes.push(check.exists ? "evidence_digest_mismatch" : "evidence_missing");
      }
    }

    if (task.workflowMode === "four_role_v02c" && task.status === "waiting_decision" && blockers.length === 0) {
      const decisions = audit.store.listV02CDecisions(taskId);
      const pending = decisions.find((item) => item.status === "pending");
      const activePending = pending !== undefined && Date.parse(pending.expiresAt) > Date.now();
      return {
        taskId,
        verdict: "waiting_decision",
        canResume: false,
        taskStatus: task.status,
        requiresExplicitPaidAuthorization,
        nextReadyNodeIds: [],
        blockers: [
          activePending
            ? `Waiting for local human decision ${pending.decisionId}; no model progress query is issued.`
            : "Pending decision expired without automatic approval; an explicit fresh decision or cancellation is required.",
        ],
        failureCodes: [activePending ? "decision_pending" : "decision_expired"],
        workspaceLease: audit.store.getWorkspaceLease(task.workspaceKey),
        writerLockPresent: writerLock !== null,
        writerLockStatus: writerLock?.status ?? null,
        unsealedAttemptIds: [],
        evidenceFailures,
        summary: activePending
          ? "Task is waiting_decision; the repository mutex is retained and the compute slot is released."
          : "Task decision expired without automatic approval.",
      };
    }
    if (isFourRoleV02BWorkflow(task.workflowMode)) {
      const v02bAudit = audit.auditV02BEvidenceIntegrity(taskId);
      if (!v02bAudit.ok) {
        blockers.push(v02bAudit.reason);
        failureCodes.push(v02bAudit.failureCode ?? "candidate_evidence_mismatch");
        for (const failure of v02bAudit.failures) {
          if (!evidenceFailures.some((item) => item.evidenceId === failure.evidenceId)) {
            evidenceFailures.push(failure);
          }
        }
      }
    }

    const refreshedTask = audit.store.getTask(taskId) ?? task;
    const refreshedNodes = audit.store.listNodes(taskId);
    const readyNodeIds = refreshedNodes
      .filter(
        (n) =>
          n.requirementVersion === refreshedTask.currentRequirementVersion &&
          n.status === "ready",
      )
      .map((n) => n.nodeId);

    if (activeWriterDetected) {
      audit.store.appendEvent({
        taskId,
        requirementVersion: refreshedTask.currentRequirementVersion,
        eventType: "recovery_blocked",
        processingResult: "rejected_conflict",
        rejectionReason: blockers.join(" "),
        payload: { verdict: "blocked_active_writer", failureCodes },
        createdAt: now,
      });
      return {
        taskId,
        verdict: "blocked_active_writer",
        canResume: false,
        taskStatus: refreshedTask.status,
        requiresExplicitPaidAuthorization,
        nextReadyNodeIds: [],
        blockers,
        failureCodes: [...new Set(failureCodes)],
        workspaceLease: audit.store.getWorkspaceLease(refreshedTask.workspaceKey),
        writerLockPresent: writerLock !== null,
        writerLockStatus: writerLock?.status ?? null,
        unsealedAttemptIds,
        evidenceFailures,
        summary: blockers.join(" "),
      };
    }

    if (task.status === "cancelling" && !activeWriterDetected) {
      blockers.push(
        `Task ${taskId} was in "cancelling" state without confirmed cancellation completion; manual inspection is required before taking further action.`,
      );
      failureCodes.push("unknown_process_state");
    }

    if (blockers.length > 0 || refreshedTask.status === "needs_inspection") {
      let finalTask = refreshedTask;
      if (
        refreshedTask.status !== "needs_inspection" &&
        canTransitionTask(refreshedTask.status, "needs_inspection")
      ) {
        finalTask = audit.store.updateTask({
          taskId,
          expectedStateVersion: refreshedTask.stateVersion,
          status: "needs_inspection",
          statusReason: blockers.join(" ") || "Task requires manual inspection before resuming.",
          failureCode: failureCodes[0] ?? "unknown_process_state",
          updatedAt: now,
        });
        audit.store.appendEvent({
          taskId,
          requirementVersion: finalTask.currentRequirementVersion,
          eventType: "task_status_changed",
          processingResult: "applied",
          payload: {
            from: refreshedTask.status,
            to: "needs_inspection",
            reason: finalTask.statusReason,
          },
          createdAt: now,
        });
      }
      audit.store.appendEvent({
        taskId,
        requirementVersion: finalTask.currentRequirementVersion,
        eventType: "recovery_blocked",
        processingResult: "applied",
        rejectionReason: blockers.join(" "),
        payload: {
          verdict: "needs_inspection",
          failureCodes: [...new Set(failureCodes)],
          unsealedAttemptIds,
        },
        createdAt: now,
      });
      return {
        taskId,
        verdict: "needs_inspection",
        canResume: false,
        taskStatus: finalTask.status,
        requiresExplicitPaidAuthorization,
        nextReadyNodeIds: [],
        blockers: blockers.length > 0 ? blockers : [finalTask.statusReason ?? "Needs manual inspection."],
        failureCodes: [...new Set(failureCodes)],
        workspaceLease: audit.store.getWorkspaceLease(finalTask.workspaceKey),
        writerLockPresent: writerLock !== null,
        writerLockStatus: writerLock?.status ?? null,
        unsealedAttemptIds,
        evidenceFailures,
        summary: `Recovery blocked (needs_inspection): ${blockers.join(" ")}`,
      };
    }

    if (readyNodeIds.length === 0) {
      const verdict =
        refreshedTask.status === "failed" || refreshedTask.status === "blocked"
          ? "already_terminal"
          : "needs_inspection";
      return {
        taskId,
        verdict,
        canResume: false,
        taskStatus: refreshedTask.status,
        requiresExplicitPaidAuthorization,
        nextReadyNodeIds: [],
        blockers: ["No ready execution nodes available to resume."],
        failureCodes: [],
        workspaceLease: audit.store.getWorkspaceLease(refreshedTask.workspaceKey),
        writerLockPresent: writerLock !== null,
        writerLockStatus: writerLock?.status ?? null,
        unsealedAttemptIds: [],
        evidenceFailures: [],
        summary: `Task ${taskId} (${refreshedTask.status}) has no ready nodes to resume.`,
      };
    }

    audit.store.appendEvent({
      taskId,
      requirementVersion: refreshedTask.currentRequirementVersion,
      eventType: "recovery_checked",
      processingResult: "applied",
      payload: {
        verdict: "resumable",
        nextReadyNodeIds: readyNodeIds,
        requiresExplicitPaidAuthorization,
      },
      createdAt: now,
    });

    return {
      taskId,
      verdict: "resumable",
      canResume: true,
      taskStatus: refreshedTask.status,
      requiresExplicitPaidAuthorization,
      nextReadyNodeIds: readyNodeIds,
      blockers: [],
      failureCodes: [],
      workspaceLease: audit.store.getWorkspaceLease(refreshedTask.workspaceKey),
      writerLockPresent: writerLock !== null,
      writerLockStatus: writerLock?.status ?? null,
      unsealedAttemptIds: [],
      evidenceFailures: [],
      summary: requiresExplicitPaidAuthorization
        ? `Task ${taskId} is clean and resumable (${String(readyNodeIds.length)} ready node(s)), but requires explicit --allow-real-execution authorization before launching non-mock CLIs.`
        : `Task ${taskId} is clean and resumable (${String(readyNodeIds.length)} ready node(s)).`,
    };
  });
}
