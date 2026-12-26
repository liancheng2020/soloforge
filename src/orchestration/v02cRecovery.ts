import { existsSync } from "node:fs";
import { isPidAlive } from "../processExecutor.js";
import { resolveEvidencePath } from "../redaction.js";
import {
  canTransitionTask,
  type RecoveryInspectionResult,
  type TaskRecord,
  type TaskStatus,
} from "../stateTypes.js";
import { computeFileSha256Sync, hasUnconfirmedExit } from "./taskPrimitives.js";
import { evidenceDiskOk } from "./v02cEvidence.js";
import type { V02COrchestrator } from "../v02cOrchestrator.js";

export function inspectWorkflowRecovery(
  workflow: Pick<V02COrchestrator, "store" | "evidenceBaseDir" | "refreshDecisions" | "verifyCandidateAuthorization">,
  now: () => number,
  setTaskStatus: (taskId: string, target: TaskStatus, reason: string, failureCode: string | null) => TaskRecord,
  taskId: string,
  options?: { readonly readOnly?: boolean; readonly allowedLeaseToken?: string },
): RecoveryInspectionResult {
  const readOnly = options?.readOnly === true;
  const task = workflow.store.getTask(taskId);
  if (task === null) throw new Error(`Task not found: ${taskId}`);
  const lease = workflow.store.getWorkspaceLease(task.workspaceKey);
  const attempts = workflow.store.listAttempts(taskId);
  const evidences = workflow.store.listEvidences(taskId);
  const evidenceFailures = evidences
    .filter((ev) => ev.valid && !evidenceDiskOk(workflow.evidenceBaseDir, ev))
    .map((ev) => ({
      evidenceId: ev.evidenceId,
      evidenceType: ev.evidenceType,
      filePath: ev.filePath,
      expectedSha256: ev.contentSha256,
      actualSha256: existsSync(resolveEvidencePath(workflow.evidenceBaseDir, ev.filePath))
        ? computeFileSha256Sync(resolveEvidencePath(workflow.evidenceBaseDir, ev.filePath))
        : null,
      exists: existsSync(resolveEvidencePath(workflow.evidenceBaseDir, ev.filePath)),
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
    const nowMs = now();
    const decisions = readOnly
      ? workflow.store.listV02CDecisions(taskId)
      : workflow.refreshDecisions(taskId);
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
      inspectedTask = setTaskStatus(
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
    const latest = workflow.store
      .listCandidates(taskId)
      .filter((item) => item.requirementVersion === task.currentRequirementVersion)
      .at(-1);
    const auth = latest !== undefined ? workflow.verifyCandidateAuthorization(taskId, latest.candidateId) : null;
    if (auth?.authorized !== true) {
      const reason = auth?.reason ?? "No authorized candidate exists for the current requirement.";
      const inspected = readOnly
        ? task
        : setTaskStatus(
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
  const readyNodes = workflow.store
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
