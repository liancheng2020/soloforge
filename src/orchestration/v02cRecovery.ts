import { parseIsolatedProjectConfig } from "../isolatedWorkspace.js";
import type { V02CDecisionRecord, V02CUsageLedgerEntry } from "../v02cTypes.js";
import { isPidAlive } from "../processExecutor.js";
import {
  canTransitionNode,
  canTransitionTask,
  type EvidenceIntegrityCheck,
  type EvidenceType,
  type ExecutionAttemptRecord,
  type ExecutionNodeRecord,
  type OrchestrationEventRecord,
  type WorkspaceLeaseRecord,
  type NodeType,
  type RecoveryInspectionResult,
  type TaskRecord,
  type TaskStatus,
} from "../stateTypes.js";
import { isRecord } from "../types.js";
import { V02C_LIMIT_CEILINGS } from "../v02cPolicies.js";
import { computeBufferSha256, computeRequirementDigest, hasUnconfirmedExit, ownsWorkspaceLease, validLeaseTime } from "./taskPrimitives.js";
import { checkEvidenceDiskIntegrity } from "./v02cEvidence.js";
import type { V02COrchestrator } from "../v02cOrchestrator.js";

const LIMIT_KEYS = [
  "maxStageMs",
  "maxTaskMs",
  "maxReworkRounds",
  "maxRoleStarts",
  "maxSafeRetries",
  "decisionTtlMs",
] as const;

function auditBudgetPolicyIntegrity(
  workflow: Pick<V02COrchestrator, "store">,
  task: TaskRecord,
): { readonly blockers: readonly string[]; readonly failureCodes: readonly string[] } {
  const policy = workflow.store.getV02CTaskPolicy(task.taskId);
  if (policy === null) {
    return {
      blockers: ["Persisted task budget policy (v02c_task_policies) is missing; refusing resume until inspected."],
      failureCodes: ["budget_policy_missing"],
    };
  }
  for (const key of LIMIT_KEYS) {
    const value = policy[key];
    const ceiling = V02C_LIMIT_CEILINGS[key];
    if (!Number.isSafeInteger(value) || value < 1 || value > ceiling) {
      return {
        blockers: [`Persisted budget policy limit ${key}=${String(value)} is out of allowed bounds (1..${String(ceiling)}).`],
        failureCodes: ["config_snapshot_mismatch"],
      };
    }
  }
  const rawV02c = task.configSnapshot["v02c"];
  const rawLimits = isRecord(rawV02c) ? rawV02c["limits"] : undefined;
  if (isRecord(rawLimits)) {
    for (const key of LIMIT_KEYS) {
      if (rawLimits[key] !== undefined && rawLimits[key] !== policy[key]) {
        return {
          blockers: [`Persisted budget policy ${key} (${String(policy[key])}) conflicts with frozen configSnapshot limit (${String(rawLimits[key])}).`],
          failureCodes: ["config_snapshot_mismatch"],
        };
      }
    }
  }
  return { blockers: [], failureCodes: [] };
}

const REQUIRED_EVIDENCE: Record<NodeType, readonly EvidenceType[]> = {
  design: ["design_report"],
  test_plan: ["test_plan", "independent_cases"],
  develop: ["developer_report", "candidate_diff"],
  verify: ["verification_report"],
  review: ["review_report"],
};

// Only immutable fields, read back after storage redaction. A legacy request
// without this binding can be displayed but cannot authorize a new version.
export function decisionRequestDigest(d: V02CDecisionRecord): string {
  return computeBufferSha256(JSON.stringify([
    d.taskId, d.decisionId, d.issueKey, d.nodeId, d.attemptId, d.candidateId, d.requirementVersion,
    d.question, d.description, d.options, d.recommendedOption, d.evidenceRefs, d.createdAt, d.expiresAt,
  ]));
}

export function validDecisionDeadline(decision: V02CDecisionRecord): boolean {
  return validLeaseTime(decision.expiresAt);
}

function validWaitingState(
  store: V02COrchestrator["store"],
  task: TaskRecord,
  lease: WorkspaceLeaseRecord | null,
  events: readonly OrchestrationEventRecord[],
  now: number,
): boolean {
  if (!lease || lease.taskId !== task.taskId || lease.status !== "waiting_decision" ||
      lease.attemptId !== null || lease.nodeId !== null || lease.childPid !== null) return false;
  const decisions = store.listV02CDecisions(task.taskId);
  const pending = decisions.filter(d => d.status === "pending");
  const request = events.findLast(e => e.eventType === "decision_requested" && e.requirementVersion === task.currentRequirementVersion);
  if (!request || request.processingResult !== "applied" || pending.length > 1) return false;
  const todo = pending[0] ?? decisions.find(d => d.status === "expired" && d.decisionId === request.payload["decisionId"]);
  if (!todo || !validDecisionDeadline(todo) || request.requirementVersion !== todo.requirementVersion ||
      request.payload["decisionId"] !== todo.decisionId || request.payload["issueKey"] !== todo.issueKey ||
      request.attemptId !== todo.attemptId || request.nodeId !== todo.nodeId || request.candidateId !== todo.candidateId) return false;
  const expires = Date.parse(todo.expiresAt);
  if (expires <= now) return true; // Preserve the normal expired-decision response.
  const policy = store.getV02CTaskPolicy(task.taskId);
  return todo.status === "pending" && policy !== null && expires === Date.parse(todo.createdAt) + policy.decisionTtlMs &&
    request.payload["requestDigest"] === decisionRequestDigest(todo) &&
    !events.some(e => e.seq > request.seq && e.processingResult === "applied" &&
      e.payload["decisionId"] === todo.decisionId &&
      (e.eventType === "decision_expired" || e.eventType === "decision_resolved"));
}

function usageMatchesAttempts(
  usage: readonly V02CUsageLedgerEntry[],
  attempts: readonly ExecutionAttemptRecord[],
  finished: ReadonlyMap<string | null, OrchestrationEventRecord>,
): boolean {
  const charges = new Map(usage.map(row => [row.attemptId, row]));
  return usage.length === attempts.length && !attempts.some(attempt => {
    const row = charges.get(attempt.attemptId);
    const verifier = attempt.role === "verifier";
    const elapsed = finished.get(attempt.attemptId)?.payload["elapsedMs"];
    return !row || row.quotaKey !== `attempt:${attempt.attemptId}` ||
      row.nodeId !== attempt.nodeId || row.role !== attempt.role || row.logicalRound !== attempt.round ||
      row.units !== 1 || row.category !== (verifier ? "programmatic_verify" : "role_start") ||
      row.safeRetry !== (verifier && attempt.attemptNo > 1) || row.startedAt !== attempt.startedAt ||
      row.finishedAt !== attempt.finishedAt || !Number.isSafeInteger(row.elapsedMs) || row.elapsedMs < 0 ||
      (typeof elapsed === "number" && row.elapsedMs !== Math.floor(elapsed));
  });
}

// Task workspaces are private, but the registered Git common directory is shared.
// Admit read-only design requests. Once a decision is needed, the earliest
// unfinished task retains priority until it finishes or is cancelled.
export function repositoryWriterConflict(store: V02COrchestrator["store"], task: TaskRecord): string | null {
  const identity = parseIsolatedProjectConfig(task.configSnapshot)?.repositoryIdentity.commonDir;
  if (!identity) return null;
  return store.findRepositoryOwner(identity, task.taskId);
}

function requirementMatchesHistory(
  store: V02COrchestrator["store"], task: TaskRecord, events: readonly OrchestrationEventRecord[],
): boolean {
  const req = store.getRequirementVersion(task.taskId, task.currentRequirementVersion);
  const origin = events.find(e => e.requirementVersion === task.currentRequirementVersion &&
    e.processingResult === "applied" && (e.eventType === "requirement_created" || e.eventType === "requirement_superseded"));
  const frozen = events.findLast(e => e.requirementVersion === task.currentRequirementVersion &&
    e.processingResult === "applied" && e.eventType === "requirement_frozen");
  const binding = task.configSnapshot["v03b1"];
  const fixture = isRecord(binding) ? binding["fixture"] : null;
  if (!req || !origin) return false;
  const rawDigest = origin.payload["rawRequirementDigest"];
  if (rawDigest !== undefined && rawDigest !== computeBufferSha256(req.rawRequirement)) return false;
  if (req.version === 1 && isRecord(fixture) && fixture["rawRequirement"] !== req.rawRequirement) return false;
  if (frozen && (req.status !== "frozen" || frozen.payload["sourceDesignId"] !== req.sourceDesignId)) return false;
  if (req.status !== "frozen") return req.status === "draft" && !origin.payload["requirementDigest"];
  return req.frozenRequirementSummary !== null &&
    req.requirementDigest === computeRequirementDigest(req.frozenRequirementSummary, req.acceptanceCriteria) &&
    req.requirementDigest === (frozen ?? origin).payload["requirementDigest"];
}

function attemptsMatchHistory(
  task: TaskRecord, attempts: readonly ExecutionAttemptRecord[], nodes: readonly ExecutionNodeRecord[],
  starts: ReadonlyMap<string | null, OrchestrationEventRecord>,
  finished: ReadonlyMap<string | null, OrchestrationEventRecord>,
): boolean {
  // Reconcile in both directions. A completed attempt cannot become a fresh
  // ready node. Only a transient verifier failure permits another attempt.
  const current = attempts.filter(a => a.requirementVersion === task.currentRequirementVersion);
  const nodeById = new Map(nodes.map(n => [n.nodeId, n]));
  const counts = new Map<string, number>();
  for (const a of current) counts.set(a.nodeId, (counts.get(a.nodeId) ?? 0) + 1);
  if (nodes.some(n => n.latestAttemptNo !== (counts.get(n.nodeId) ?? 0))) return false;
  for (const a of current) {
    const node = nodeById.get(a.nodeId);
    if (!node || a.role !== node.role || a.round !== node.round || a.attemptNo > node.latestAttemptNo) return false;
    if (a.status === "running" || hasUnconfirmedExit(a)) continue; // handled separately below
    const start = starts.get(a.attemptId);
    const end = finished.get(a.attemptId);
    if (!start || !end || start.seq >= end.seq || [start, end].some(e =>
        e.attemptNo !== a.attemptNo || e.leaseToken !== a.leaseToken || e.nodeId !== a.nodeId ||
        e.requirementVersion !== a.requirementVersion || e.round !== a.round || e.payload["nodeType"] !== node.nodeType) ||
        a.leaseStatus !== "released" || !validLeaseTime(a.leaseExpiresAt) ||
        end.payload["outcome"] !== a.status || end.payload["failureCode"] !== a.failureCode ||
        end.payload["exitConfirmed"] !== a.exitConfirmed || end.payload["artifactSealed"] !== a.artifactSealed ||
        (end.eventType === "attempt_completed") !== (a.status === "completed")) return false;
    if (node.nodeType === "verify" && a.status === "failed" &&
        (!a.artifactSealed || a.exitConfirmed !== true)) return false;
    const retry = node.nodeType === "verify" && a.status === "failed" &&
      (a.failureCode === "verifier_error" || a.failureCode === "clean_replay_failed");
    if (a.attemptNo < node.latestAttemptNo || node.status === "ready") {
      if (!retry) return false;
      continue;
    }
    const completed = a.status === "completed" ||
      (node.nodeType === "verify" && a.status === "failed" && a.failureCode === "assertion_failed");
    if (node.activeAttemptId !== null || node.status !== (completed ? "completed" : a.status)) return false;
  }
  return true;
}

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
  let lease = workflow.store.getWorkspaceLease(task.workspaceKey);
  const attempts = workflow.store.listAttempts(taskId);
  const evidences = workflow.store.listEvidences(taskId);
  const evidenceFailures: EvidenceIntegrityCheck[] = [];
  for (const ev of evidences) {
    if (!ev.valid) continue;
    const disk = checkEvidenceDiskIntegrity(workflow.evidenceBaseDir, ev);
    if (!disk.valid) {
      evidenceFailures.push({
        evidenceId: ev.evidenceId,
        evidenceType: ev.evidenceType,
        filePath: ev.filePath,
        expectedSha256: ev.contentSha256,
        actualSha256: disk.actualSha256,
        exists: disk.exists,
        digestMatches: disk.digestMatches,
        valid: false,
        reason: disk.reason,
      });
    }
  }
  const blockers: string[] = [];
  const failureCodes: string[] = [];
  const unsealed = attempts
    .filter(hasUnconfirmedExit)
    .map((att) => att.attemptId);
  const unsealedCompleted = attempts
    .filter((att) => att.status === "completed" && (!att.artifactSealed || att.exitConfirmed !== true))
    .map((att) => att.attemptId);
  const runningAttemptRecords = attempts.filter((att) => att.status === "running");
  const runningAttempts = runningAttemptRecords.map((att) => att.attemptId);
  const budgetAudit = auditBudgetPolicyIntegrity(workflow, task);
  const events = workflow.store.listEvents(taskId);
  const starts = new Map(events.filter(e => e.processingResult === "applied" &&
    (e.eventType === "attempt_started" || e.eventType === "safe_retry_scheduled")).map(e => [e.attemptId, e]));
  const finished = new Map(events.filter(e => e.processingResult === "applied" &&
    (e.eventType === "attempt_completed" || e.eventType === "attempt_failed")).map(e => [e.attemptId, e]));
  const usage = workflow.store.listV02CUsage(taskId);
  if (!usageMatchesAttempts(usage, attempts, finished)) {
    blockers.push("Usage ledger disagrees with persisted attempts or their completion events.");
    failureCodes.push("budget_ledger_mismatch");
  }

  const nodes = workflow.store.listNodes(taskId).filter(n => n.requirementVersion === task.currentRequirementVersion);
  if (!requirementMatchesHistory(workflow.store, task, events)) {
    blockers.push("Requirement does not match its original or frozen record.");
    failureCodes.push("requirement_snapshot_mismatch");
  }

  if (!attemptsMatchHistory(task, attempts, nodes, starts, finished)) {
    blockers.push("Node, attempt and committed execution events disagree.");
    failureCodes.push("execution_history_mismatch");
  }
  for (const node of nodes) {
    if (node.status !== "completed") continue;
    const attempt = attempts.find(a => a.nodeId === node.nodeId && a.attemptNo === node.latestAttemptNo &&
      a.requirementVersion === node.requirementVersion && a.role === node.role && a.round === node.round);
    const ids = attempt && finished.get(attempt.attemptId)?.payload["evidenceIds"];
    for (const type of REQUIRED_EVIDENCE[node.nodeType]) {
      if (attempt && Array.isArray(ids) && evidences.some(ev => ev.valid && ev.nodeId === node.nodeId &&
          ev.requirementVersion === node.requirementVersion && ev.attemptId === attempt.attemptId &&
          ev.evidenceType === type && ids.includes(ev.evidenceId))) continue;
      blockers.push(`Missing sealed ${type} for ${node.nodeKey} attempt ${node.latestAttemptNo}.`);
      failureCodes.push("evidence_missing");
    }
  }
  const waiting = task.status === "waiting_decision";
  if (waiting && !validWaitingState(workflow.store, task, lease, events, now())) {
    blockers.push("Waiting decision, deadline or workspace reservation is missing or inconsistent.");
    failureCodes.push("decision_state_invalid");
  }
  const allowedLeaseOwnedByCaller =
    lease !== null &&
    options?.allowedLeaseToken !== undefined &&
    ownsWorkspaceLease(lease, taskId, options.allowedLeaseToken);
  const leaseActiveAlive =
    lease !== null &&
    !allowedLeaseOwnedByCaller &&
    lease.status === "active" &&
    (isPidAlive(lease.holderPid) || (lease.childPid !== null && isPidAlive(lease.childPid)));
  let leaseActiveDead =
    lease !== null &&
    !allowedLeaseOwnedByCaller &&
    lease.status === "active" &&
    !leaseActiveAlive;
  // Keep the lease between stages. Only the transaction that sees a dead
  // owner and its sealed, committed attempt may retire that exact token.
  const checkpoint = attempts.find(a => a.attemptId === lease?.attemptId);
  const dispatch = checkpoint && starts.get(checkpoint.attemptId);
  if (leaseActiveDead && lease && lease.taskId === taskId && lease.childPid === null &&
      dispatch?.payload["workspaceLeaseDigest"] === computeBufferSha256(lease.leaseToken) &&
      validLeaseTime(lease.expiresAt) &&
      checkpoint && checkpoint.holderPid === lease.holderPid && checkpoint.nodeId === lease.nodeId &&
      checkpoint.requirementVersion === task.currentRequirementVersion && checkpoint.leaseStatus === "released" &&
      checkpoint.exitConfirmed === true && checkpoint.artifactSealed && checkpoint.childPid === null &&
      finished.get(checkpoint.attemptId)?.leaseToken === checkpoint.leaseToken &&
      runningAttempts.length === 0 && unsealed.length === 0 && unsealedCompleted.length === 0 &&
      blockers.length === 0 && evidenceFailures.length === 0 && budgetAudit.blockers.length === 0) {
    if (!readOnly) {
      if (!workflow.store.releaseWorkspaceLease(task.workspaceKey, lease.leaseToken)) throw new Error("Workspace ownership changed.");
      workflow.store.appendEvent({
        taskId, requirementVersion: task.currentRequirementVersion, eventType: "lease_released",
        nodeId: lease.nodeId, attemptId: lease.attemptId, leaseToken: lease.leaseToken,
        processingResult: "applied", payload: { workspaceKey: task.workspaceKey, reason: "sealed_checkpoint" },
      });
    }
    lease = null;
    leaseActiveDead = false;
  }
  const leaseHeldByOtherWaiting =
    lease !== null &&
    lease.status === "waiting_decision" &&
    lease.taskId !== taskId;

  if (waiting && blockers.length === 0 &&
      runningAttempts.length === 0 &&
      unsealed.length === 0 &&
      unsealedCompleted.length === 0 &&
      evidenceFailures.length === 0 &&
      budgetAudit.blockers.length === 0) {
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
      unsealedAttemptIds: [...new Set([...unsealed, ...unsealedCompleted, ...runningAttempts])],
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
    failureCodes.push(evidenceFailures.some((item) => !item.exists) ? "evidence_missing" : "evidence_digest_mismatch");
  }
  const allUnsealed = [...new Set([...unsealed, ...unsealedCompleted, ...runningAttempts])];
  if (unsealed.length > 0) {
    blockers.push(`${String(unsealed.length)} attempt(s) have unconfirmed or unknown process outcomes.`);
    failureCodes.push("exit_unconfirmed");
  }
  if (unsealedCompleted.length > 0) {
    blockers.push(`${String(unsealedCompleted.length)} completed attempt(s) lack sealed artifacts or exit confirmation; refusing continuation.`);
    failureCodes.push("unsealed_attempt_artifact");
  }
  if (runningAttempts.length > 0) {
    blockers.push(`${String(runningAttempts.length)} attempt(s) remain in running status without a live writer lease; process outcome is unknown.`);
    failureCodes.push("unknown_process_state");
  }
  if (budgetAudit.blockers.length > 0) {
    blockers.push(...budgetAudit.blockers);
    failureCodes.push(...budgetAudit.failureCodes);
  }
  if (blockers.length > 0) {
    let inspectedTask = task;
    let effectiveLease = lease;
    if (!readOnly) {
      const nowIso = new Date(now()).toISOString();
      workflow.store.runInTransaction(() => {
        let mutated = false;
        if (lease !== null && leaseActiveDead) {
          const blockedReason = `Stale active workspace lease from task ${lease.taskId} (dead pid=${String(lease.holderPid)}) was not cleanly released; blocked for inspection.`;
          effectiveLease = workflow.store.forceMarkWorkspaceLeaseBlocked(task.workspaceKey, blockedReason) ?? lease;
          workflow.store.appendEvent({
            taskId,
            requirementVersion: task.currentRequirementVersion,
            nodeId: lease.nodeId,
            attemptId: lease.attemptId,
            leaseToken: lease.leaseToken,
            eventType: "lease_blocked",
            processingResult: "applied",
            payload: {
              workspaceKey: task.workspaceKey,
              holderPid: lease.holderPid,
              childPid: lease.childPid,
              reason: blockedReason,
            },
            createdAt: nowIso,
          });
          mutated = true;
        }
        for (const att of runningAttemptRecords) {
          const holderAlive = att.holderPid !== null && isPidAlive(att.holderPid);
          const childAlive = att.childPid !== null && isPidAlive(att.childPid);
          if (!holderAlive && !childAlive) {
            workflow.store.updateAttempt({
              attemptId: att.attemptId,
              status: "unknown_outcome",
              leaseStatus: "unconfirmed_exit",
              exitConfirmed: false,
              failureCode: "unknown_process_state",
              errorSummary: "Detected running attempt with dead holder process during recovery; exit and artifact sealing unconfirmed.",
              finishedAt: nowIso,
            });
            const attNode = workflow.store.getNode(att.nodeId);
            if (attNode !== null && canTransitionNode(attNode.status, "needs_inspection")) {
              workflow.store.updateNode({
                nodeId: attNode.nodeId,
                status: "needs_inspection",
                activeAttemptId: null,
                failureCode: "unknown_process_state",
                resultSummary: "Previous process exited unexpectedly without sealing artifacts; preserved for inspection.",
                updatedAt: nowIso,
              });
            }
            mutated = true;
          }
        }
        if (task.status !== "needs_inspection" && canTransitionTask(task.status, "needs_inspection")) {
          inspectedTask = setTaskStatus(
            taskId,
            "needs_inspection",
            `Recovery inspection blocked: ${blockers.join(" ")}`,
            failureCodes[0] ?? "candidate_not_authorized",
          );
          mutated = true;
        }
        if (mutated) {
          workflow.store.appendEvent({
            taskId,
            requirementVersion: inspectedTask.currentRequirementVersion,
            eventType: "recovery_blocked",
            processingResult: "applied",
            rejectionReason: blockers.join(" "),
            payload: {
              verdict: "needs_inspection",
              failureCodes: [...new Set(failureCodes)],
              unsealedAttemptIds: allUnsealed,
              evidenceFailureCount: evidenceFailures.length,
            },
            createdAt: nowIso,
          });
        }
      });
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
      workspaceLease: effectiveLease,
      writerLockPresent: effectiveLease !== null && (effectiveLease.status === "blocked_unconfirmed_exit" || leaseActiveDead),
      writerLockStatus: effectiveLease?.status === "blocked_unconfirmed_exit" ? "blocked_unconfirmed_exit" : leaseActiveDead ? "stale_dead" : null,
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
    // Final approval commits before the summary file. Only an approved review
    // without a subsequent report event is a repairable interruption. Deleting
    // an already recorded report must never grant permission to recreate it.
    if (task.status === "ready_for_delivery" && task.configSnapshot["v03b1"] !== undefined) {
      const approval = events.findLast(e => e.eventType === "attempt_completed" && e.candidateId === latest?.candidateId &&
        e.requirementVersion === task.currentRequirementVersion && e.payload["nodeType"] === "review" &&
        e.processingResult === "applied");
      const reportEvent = events.findLast(e => e.eventType === "evidence_recorded" && e.payload["evidenceType"] === "collab_report");
      if (approval && (!reportEvent || reportEvent.seq < approval.seq)) {
        return {
          taskId, verdict: "resumable", canResume: true, taskStatus: task.status,
          requiresExplicitPaidAuthorization: false, nextReadyNodeIds: [], blockers: [], failureCodes: [],
          workspaceLease: lease, writerLockPresent: false, writerLockStatus: null,
          unsealedAttemptIds: [], evidenceFailures, summary: "Final approval sealed. Resume only to save the missing summary.",
        };
      }
      if (!evidences.some(ev => ev.valid && ev.evidenceType === "collab_report" &&
          ev.requirementVersion === task.currentRequirementVersion && task.collabId !== null &&
          ev.summary["collabId"] === task.collabId && ev.summary["deliveryEligible"] === true)) {
        const reason = "Final report is missing or not bound to this approved task.";
        const status = readOnly ? task.status : setTaskStatus(taskId, "needs_inspection", reason, "evidence_missing").status;
        return {
          taskId, verdict: "needs_inspection", canResume: false, taskStatus: status,
          requiresExplicitPaidAuthorization: false, nextReadyNodeIds: [], blockers: [reason], failureCodes: ["evidence_missing"],
          workspaceLease: lease, writerLockPresent: false, writerLockStatus: null,
          unsealedAttemptIds: [], evidenceFailures, summary: reason,
        };
      }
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
  if (task.status === "running" &&
      nodes.some(n => n.status === "ready" && (n.nodeType !== "design" || n.requirementVersion > 1))) {
    const owner = repositoryWriterConflict(workflow.store, task);
    if (owner !== null) {
      const reason = `Repository reserved by task ${owner}; no new writer may start.`;
      return {
        taskId, verdict: "blocked_active_writer", canResume: false, taskStatus: task.status,
        requiresExplicitPaidAuthorization: false, nextReadyNodeIds: [], blockers: [reason],
        failureCodes: ["writer_lease_busy"], workspaceLease: lease, writerLockPresent: true,
        writerLockStatus: "active", unsealedAttemptIds: [], evidenceFailures, summary: reason,
      };
    }
  }
  const readyNodes = nodes.filter(node => node.status === "ready");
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
