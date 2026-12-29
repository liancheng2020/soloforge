import { parseIsolatedProjectConfig } from "../workspace/isolatedWorkspace.js";
import { isProjectProfileTask, matchesInitialProfileCriteria } from "../verification/projectProfileVerifier.js";
import { redactText } from "../security/redaction.js";
import type { V02CDecisionRecord, V02CTaskPolicy, V02CUsageLedgerEntry } from "./fourRole/types.js";
import { isPidAlive } from "../adapters/processExecutor.js";
import {
  canTransitionNode, canTransitionTask, type EvidenceIntegrityCheck, type EvidenceRecord,
  type EvidenceType, type ExecutionAttemptRecord, type ExecutionNodeRecord,
  type OrchestrationEventRecord, type WorkspaceLeaseRecord, type NodeType,
  type RecoveryInspectionResult, type TaskRecord, type TaskStatus,
} from "../storage/stateTypes.js";
import { InvalidUsageRowError } from "../storage/stateStore.js";
import { readAttemptParticipant } from "../roles/executor.js";
import { AGENT_ROLES, isRecord } from "../types.js";
import { createEvidenceValidationContext, validateRegisteredEvidence } from "../workbench/evidenceValidator.js";
import {
  lacksUsageExtension, matchesLegacyParticipantApi, matchesParticipantUsage, isV02COfflineFixture,
  isTrustedVerifiableCostSource, MAX_BUDGET_USD_CEILING, parseStoredRoleLaunchLimits,
  V02C_LIMIT_CEILINGS,
} from "./fourRole/policies.js";
import {
  computeBufferSha256, computeRequirementDigest, hasUnconfirmedExit,
  matchesWorkbenchExecutionProfile, ownsWorkspaceLease, validLeaseTime,
} from "./taskPrimitives.js";
import { checkEvidenceDiskIntegrity, readJsonRecordSync } from "./v02cEvidence.js";
import type { V02COrchestrator } from "./fourRole/orchestrator.js";

export const MAX_DECISION_NOTE_LENGTH = 500;

const DISALLOWED_DECISION_NOTE_CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

export function normalizeDecisionNote(
  raw: string | null | undefined,
  sanitize: (text: string) => string = redactText,
): { readonly ok: true; readonly value: string | null } | { readonly ok: false; readonly reason: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, value: null };
  }
  if (typeof raw !== "string" || DISALLOWED_DECISION_NOTE_CONTROL.test(raw)) {
    return { ok: false, reason: "Decision supplementary note contains invalid control characters." };
  }
  const normalized = raw.replace(/\r\n?/g, "\n").trim();
  if (normalized.length === 0) {
    return { ok: true, value: null };
  }
  const stored = normalized.length <= MAX_DECISION_NOTE_LENGTH ? sanitize(normalized) : null;
  if (stored === null || stored.length > MAX_DECISION_NOTE_LENGTH) {
    return {
      ok: false,
      reason: `Decision supplementary note must be at most ${String(MAX_DECISION_NOTE_LENGTH)} characters.`,
    };
  }
  // The CLI, persistence layer and recovery all process this value again.
  if (stored !== sanitize(stored) || (sanitize !== redactText && stored !== redactText(stored)) ||
      stored !== Buffer.from(stored).toString("utf8")) {
    return { ok: false, reason: "Decision supplementary note cannot be persisted consistently." };
  }
  return { ok: true, value: stored };
}

const LIMIT_KEYS = [
  "maxStageMs",
  "maxTaskMs",
  "maxReworkRounds",
  "maxRoleStarts",
  "maxSafeRetries",
  "decisionTtlMs",
] as const;

export function budgetPolicySnapshotMatches(raw: unknown, policy: V02CTaskPolicy): boolean {
  if (!isRecord(raw)) return false;
  return (
    (raw["enforcementMode"] === undefined || raw["enforcementMode"] === policy.budgetMode) &&
    (raw["maxBudgetUsd"] === undefined || raw["maxBudgetUsd"] === policy.maxBudgetUsd) &&
    (raw["estimatedAttemptCostUsd"] === undefined || raw["estimatedAttemptCostUsd"] === policy.estimatedAttemptCostUsd) &&
    (raw["hardCapEnforced"] === undefined || raw["hardCapEnforced"] === policy.hardCapEnforced) &&
    (raw["countAndTimeLimitsAccepted"] === undefined || raw["countAndTimeLimitsAccepted"] === policy.countAndTimeLimitsAccepted)
  );
}

function auditBudgetPolicyIntegrity(
  workflow: Pick<V02COrchestrator, "store" | "executorBudgetCapability">,
  task: TaskRecord,
): { readonly blockers: readonly string[]; readonly failureCodes: readonly string[]; readonly policy: V02CTaskPolicy | null } {
  const policy = workflow.store.getV02CTaskPolicy(task.taskId);
  if (policy === null) {
    return {
      blockers: ["Persisted task budget policy (v02c_task_policies) is missing or malformed; refusing resume until inspected."],
      failureCodes: ["budget_policy_missing"],
      policy: null,
    };
  }
  for (const key of LIMIT_KEYS) {
    const value = policy[key];
    const ceiling = V02C_LIMIT_CEILINGS[key];
    if (!Number.isSafeInteger(value) || value < 1 || value > ceiling) {
      return {
        blockers: [`Persisted budget policy limit ${key}=${String(value)} is out of allowed bounds (1..${String(ceiling)}).`],
        failureCodes: ["config_snapshot_mismatch"],
        policy,
      };
    }
  }
  if (
    policy.maxBudgetUsd !== null &&
    (!Number.isFinite(policy.maxBudgetUsd) || policy.maxBudgetUsd <= 0 || policy.maxBudgetUsd > MAX_BUDGET_USD_CEILING)
  ) {
    return {
      blockers: [`Persisted budget policy maxBudgetUsd=${String(policy.maxBudgetUsd)} is invalid.`],
      failureCodes: ["config_snapshot_mismatch"],
      policy,
    };
  }
  if (
    policy.estimatedAttemptCostUsd !== null &&
    (!Number.isFinite(policy.estimatedAttemptCostUsd) ||
      policy.estimatedAttemptCostUsd <= 0 ||
      policy.estimatedAttemptCostUsd > MAX_BUDGET_USD_CEILING ||
      (policy.maxBudgetUsd !== null && policy.estimatedAttemptCostUsd > policy.maxBudgetUsd))
  ) {
    return {
      blockers: [`Persisted budget policy estimatedAttemptCostUsd=${String(policy.estimatedAttemptCostUsd)} is invalid.`],
      failureCodes: ["config_snapshot_mismatch"],
      policy,
    };
  }
  const rawV02c = task.configSnapshot["v02c"];
  const roleLimits = isRecord(rawV02c) ? rawV02c["roleMaxLaunches"] : undefined;
  const binding = task.configSnapshot["v03b1"];
  const budgets = isRecord(binding) ? binding["budgets"] : undefined;
  const boundLimits = isRecord(budgets) ? budgets["roleMaxLaunches"] : undefined;
  const parsed = parseStoredRoleLaunchLimits(roleLimits);
  const bound = parseStoredRoleLaunchLimits(boundLimits);
  const bindingMismatch = boundLimits !== undefined && AGENT_ROLES.some(role =>
    bound?.[role] === undefined || (parsed !== null && parsed[role] !== bound[role]));
  if (!matchesWorkbenchExecutionProfile(workflow.store, task) || (roleLimits !== undefined && !parsed) || bindingMismatch) {
    return { blockers: ["Invalid or conflicting persisted role launch limits."], failureCodes: ["config_snapshot_mismatch"], policy };
  }
  const rawLimits = isRecord(rawV02c) ? rawV02c["limits"] : undefined;
  if (isRecord(rawLimits)) {
    for (const key of LIMIT_KEYS) {
      if (rawLimits[key] !== undefined && rawLimits[key] !== policy[key]) {
        return {
          blockers: [`Persisted budget policy ${key} (${String(policy[key])}) conflicts with frozen configSnapshot limit (${String(rawLimits[key])}).`],
          failureCodes: ["config_snapshot_mismatch"],
          policy,
        };
      }
    }
  }
  const executorHardCapTrusted =
    workflow.executorBudgetCapability.verified === true && workflow.executorBudgetCapability.hardCapEnforced === true;
  if (policy.budgetMode === "strict_monetary") {
    if (!policy.hardCapEnforced || !executorHardCapTrusted) {
      return {
        blockers: ["Persisted budget policy enables strict_monetary without trusted executor hard monetary cap enforcement; refusing resume."],
        failureCodes: ["strict_monetary_budget_unsupported"],
        policy,
      };
    }
    if (policy.maxBudgetUsd === null || policy.estimatedAttemptCostUsd === null) {
      return {
        blockers: ["Persisted strict_monetary budget policy is missing maxBudgetUsd or estimatedAttemptCostUsd; refusing resume."],
        failureCodes: ["config_snapshot_mismatch"],
        policy,
      };
    }
  } else if (!policy.hardCapEnforced && !policy.countAndTimeLimitsAccepted && policy.legacyPreV04CPolicy !== true &&
      !isV02COfflineFixture(task.configSnapshot)) {
    return {
      blockers: ["Persisted non-legacy count_and_time budget policy lacks explicit user acceptance; refusing resume."],
      failureCodes: ["count_and_time_acceptance_required"],
      policy,
    };
  }
  if (policy.hardCapEnforced && !executorHardCapTrusted) {
    return {
      blockers: ["Persisted budget policy claims hardCapEnforced=true without trusted executor capability; refusing resume."],
      failureCodes: ["strict_monetary_budget_unsupported"],
      policy,
    };
  }
  const rawBudgetPolicy = isRecord(rawV02c) ? rawV02c["budgetPolicy"] : undefined;
  if (rawBudgetPolicy !== undefined && !budgetPolicySnapshotMatches(rawBudgetPolicy, policy)) {
    return {
      blockers: ["Persisted V04-C budget policy conflicts with frozen configSnapshot.v02c.budgetPolicy."],
      failureCodes: ["config_snapshot_mismatch"],
      policy,
    };
  }
  const rawBoundBudgetPolicy = isRecord(budgets) ? budgets["policy"] : undefined;
  if (rawBoundBudgetPolicy !== undefined && !budgetPolicySnapshotMatches(rawBoundBudgetPolicy, policy)) {
    return {
      blockers: ["Persisted V04-C budget policy conflicts with frozen configSnapshot.v03b1.budgets.policy."],
      failureCodes: ["config_snapshot_mismatch"],
      policy,
    };
  }
  return { blockers: [], failureCodes: [], policy };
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
  const fields: unknown[] = [
    d.taskId, d.decisionId, d.issueKey, d.nodeId, d.attemptId, d.candidateId, d.requirementVersion,
    d.question, d.description, d.options, d.recommendedOption, d.evidenceRefs, d.createdAt, d.expiresAt,
  ];
  if (d.sourceRole !== null || d.stageType !== null || d.round !== null) {
    fields.push(d.sourceRole, d.stageType, d.round);
  }
  return computeBufferSha256(JSON.stringify(fields));
}

export function expectedSourceRoleForStage(stageType: NodeType): "designer" | "tester" | "developer" | "reviewer" | null {
  if (stageType === "design") return "designer";
  if (stageType === "test_plan") return "tester";
  if (stageType === "develop") return "developer";
  if (stageType === "review") return "reviewer";
  return null;
}

export function validDecisionDeadline(decision: V02CDecisionRecord): boolean {
  return validLeaseTime(decision.expiresAt);
}

export function findCompletedVerifyForReview(
  store: V02COrchestrator["store"],
  allNodes: readonly ExecutionNodeRecord[],
  allEvidences: readonly EvidenceRecord[],
  evidenceBaseDir: string,
  params: {
    readonly taskId: string;
    readonly requirementVersion: number;
    readonly candidateId: string;
    readonly candidateDigest: string;
    readonly verificationPlanVersion: string;
  },
): {
  readonly verifyNode: ExecutionNodeRecord;
  readonly verifyAttempt: ExecutionAttemptRecord;
  readonly verificationEv: EvidenceRecord;
} | null {
  const verifyNodes = allNodes.filter(
    (n) =>
      n.nodeType === "verify" &&
      n.status === "completed" &&
      n.taskId === params.taskId &&
      n.requirementVersion === params.requirementVersion &&
      n.candidateId === params.candidateId &&
      n.candidateDigest === params.candidateDigest &&
      n.verificationPlanVersion === params.verificationPlanVersion,
  );
  const verifyNode = verifyNodes.at(-1);
  if (verifyNode === undefined) return null;
  const verifyAttempt = store
    .listAttemptsForNode(verifyNode.nodeId)
    .find(
      (a) =>
        a.attemptNo === verifyNode.latestAttemptNo &&
        a.status === "completed" &&
        a.exitConfirmed === true &&
        a.artifactSealed === true &&
        a.requirementVersion === params.requirementVersion,
    );
  if (verifyAttempt === undefined) return null;
  const verificationEv = allEvidences
    .filter(
      (ev) =>
        ev.valid &&
        ev.evidenceType === "verification_report" &&
        ev.nodeId === verifyNode.nodeId &&
        ev.attemptId === verifyAttempt.attemptId &&
        ev.candidateId === params.candidateId &&
        ev.candidateDigest === params.candidateDigest &&
        ev.requirementVersion === params.requirementVersion &&
        ev.verificationPlanVersion === params.verificationPlanVersion,
    )
    .at(-1);
  if (verificationEv === undefined) return null;
  if (!checkEvidenceDiskIntegrity(evidenceBaseDir, verificationEv).valid) return null;
  const parsed = readJsonRecordSync(evidenceBaseDir, verificationEv.filePath);
  if (!parsed.ok) return null;
  if (
    parsed.record["passed"] !== true ||
    parsed.record["candidateDigest"] !== params.candidateDigest ||
    parsed.record["verificationPlanVersion"] !== params.verificationPlanVersion
  ) {
    return null;
  }
  return { verifyNode, verifyAttempt, verificationEv };
}

// V04-A bound the immutable request but did not persist role metadata.
// Never infer legacy format from a missing digest or a partially stripped event.
function legacyRequest(todo: V02CDecisionRecord, request: OrchestrationEventRecord): boolean {
  return todo.sourceRole === null && todo.stageType === null && todo.round === null &&
    ["sourceRole", "stageType", "round", "userNote"].every(key => !Object.hasOwn(request.payload, key)) &&
    request.payload["requestDigest"] === decisionRequestDigest(todo);
}

function matchesDecisionEvent(event: OrchestrationEventRecord, decision: V02CDecisionRecord): boolean {
  return event.taskId === decision.taskId && event.requirementVersion === decision.requirementVersion &&
    event.nodeId === decision.nodeId && event.attemptId === decision.attemptId &&
    event.candidateId === decision.candidateId && event.payload["decisionId"] === decision.decisionId;
}

function matchesRoleMetadata(event: OrchestrationEventRecord, decision: V02CDecisionRecord): boolean {
  return event.payload["sourceRole"] === decision.sourceRole &&
    event.payload["stageType"] === decision.stageType && event.payload["round"] === decision.round;
}

export function validRequestEvent(todo: V02CDecisionRecord, request: OrchestrationEventRecord): boolean {
  const legacy = legacyRequest(todo, request);
  return request.eventType === "decision_requested" && request.processingResult === "applied" &&
    matchesDecisionEvent(request, todo) && request.payload["issueKey"] === todo.issueKey &&
    request.payload["status"] === "pending" && request.payload["chosenOption"] === null &&
    request.payload["resultingRequirementVersion"] === null &&
    request.payload["requestDigest"] === decisionRequestDigest(todo) &&
    validLeaseTime(todo.createdAt) && validLeaseTime(request.createdAt) &&
    (legacy
      ? request.createdAt >= todo.createdAt && request.createdAt < todo.expiresAt &&
        (todo.resolvedAt === null || request.createdAt <= todo.resolvedAt)
      : request.createdAt === todo.createdAt && matchesRoleMetadata(request, todo) && request.payload["userNote"] === null);
}

export function validDecisionBindings(
  workflow: V02COrchestrator,
  task: TaskRecord,
  todo: V02CDecisionRecord,
  request: OrchestrationEventRecord,
): boolean {
  return validRequestEvent(todo, request) && validDecisionSource(workflow, task, todo, legacyRequest(todo, request));
}

type DecisionSource = Pick<V02CDecisionRecord, "sourceRole" | "stageType" | "round" | "nodeId" |
  "attemptId" | "candidateId" | "requirementVersion" | "options" | "recommendedOption" | "evidenceRefs">;

export function validDecisionSource(
  workflow: V02COrchestrator, task: TaskRecord, todo: DecisionSource, legacy = false,
): boolean {
  const { store, evidenceBaseDir } = workflow;
  if (todo.requirementVersion !== task.currentRequirementVersion || todo.options.length === 0) return false;
  const optionIds = new Set<string>();
  for (const option of todo.options) {
    if (!option.option.trim() || optionIds.has(option.option)) return false;
    optionIds.add(option.option);
  }
  if (!optionIds.has(todo.recommendedOption)) return false;
  if (todo.stageType !== null && expectedSourceRoleForStage(todo.stageType) !== todo.sourceRole) return false;
  if (todo.stageType === "review" && (todo.candidateId === null || todo.nodeId === null || todo.attemptId === null)) {
    return false;
  }
  if (
    (todo.stageType === "design" || todo.stageType === "test_plan" || todo.stageType === "develop") &&
    (todo.nodeId === null || todo.attemptId === null)
  ) {
    return false;
  }
  // A manual same-version choice cannot create a continuation node by itself.
  if (todo.nodeId === null && todo.options.some(option => !option.requirementChange) &&
      !store.listNodes(task.taskId).some(node => node.requirementVersion === task.currentRequirementVersion &&
        node.status === "ready" && node.activeAttemptId === null)) return false;
  if (todo.attemptId !== null && todo.nodeId === null) return false;
  let node: ExecutionNodeRecord | null = null;
  if (todo.nodeId !== null) {
    node = store.getNode(todo.nodeId);
    if (
      !node ||
      node.taskId !== task.taskId ||
      node.requirementVersion !== todo.requirementVersion ||
      node.activeAttemptId !== null
    ) {
      return false;
    }
    if (todo.stageType !== null && node.nodeType !== todo.stageType) return false;
    if (todo.sourceRole !== null && node.role !== todo.sourceRole) return false;
    if (todo.round !== null && node.round !== todo.round) return false;
    if (node.nodeType === "review") {
      if (
        node.status !== "completed" ||
        node.candidateId === null ||
        node.candidateId !== todo.candidateId ||
        node.candidateDigest === null ||
        node.verificationPlanVersion === null
      ) {
        return false;
      }
    } else if (node.nodeType === "design" || node.nodeType === "test_plan" || node.nodeType === "develop") {
      if (node.status !== "blocked" || todo.candidateId !== null) return false;
    } else {
      return false;
    }
  }
  if (todo.attemptId !== null) {
    const attempt = store.getAttempt(todo.attemptId);
    if (
      !attempt ||
      attempt.taskId !== task.taskId ||
      attempt.nodeId !== todo.nodeId ||
      attempt.requirementVersion !== todo.requirementVersion ||
      attempt.exitConfirmed !== true ||
      attempt.leaseStatus !== "released" ||
      attempt.childPid !== null
    ) {
      return false;
    }
    if (todo.sourceRole !== null && attempt.role !== todo.sourceRole) return false;
    if (node !== null) {
      if (attempt.role !== node.role || attempt.round !== node.round || attempt.attemptNo !== node.latestAttemptNo) {
        return false;
      }
      if (node.nodeType === "review" && (attempt.status !== "completed" || !attempt.artifactSealed)) return false;
      const legacyDesignPause = legacy && node.nodeType === "design" &&
        attempt.failureCode === "requirement_ambiguous" && todo.options.every(option => option.requirementChange) &&
        !store.listEvidences(task.taskId).some(ev => ev.attemptId === attempt.attemptId);
      if (node.nodeType !== "review" && (attempt.status !== "blocked" ||
          (!attempt.artifactSealed && !legacyDesignPause))) return false;
    }
  }
  const allEvidences = store.listEvidences(task.taskId);
  const evidenceById = new Map(allEvidences.map((ev) => [ev.evidenceId, ev]));
  const evidenceByPath = new Map(allEvidences.map((ev) => [ev.filePath, ev]));
  for (const ref of todo.evidenceRefs) {
    if (node?.nodeType === "develop") {
      const refEv = evidenceById.get(ref) ?? evidenceByPath.get(ref);
      if (
        refEv?.evidenceType === "test_plan" ||
        refEv?.evidenceType === "independent_cases" ||
        /test-plan|independent-cases/i.test(ref)
      ) {
        return false;
      }
    }
    if (ref.startsWith("ev-") || evidenceById.has(ref) || evidenceByPath.has(ref)) {
      const refEv = evidenceById.get(ref) ?? evidenceByPath.get(ref);
      if (refEv === undefined || !refEv.valid || refEv.requirementVersion !== todo.requirementVersion) {
        return false;
      }
      if (!checkEvidenceDiskIntegrity(evidenceBaseDir, refEv).valid) return false;
    }
  }
  if (node !== null && (node.nodeType === "test_plan" || node.nodeType === "develop" || node.nodeType === "review")) {
    const designEv = allEvidences
      .filter((ev) => ev.valid && ev.evidenceType === "design_report" && ev.requirementVersion === todo.requirementVersion)
      .at(-1);
    if (designEv === undefined || !checkEvidenceDiskIntegrity(evidenceBaseDir, designEv).valid) return false;
  }
  if (todo.candidateId !== null) {
    const candidate = store.getCandidate(todo.candidateId);
    // A rejected candidate can only be cited to start a new requirement, never re-approved.
    const manualUpgrade = node === null && todo.attemptId === null && todo.sourceRole === null &&
      todo.stageType === null && todo.round === null && todo.options.every(option => option.requirementChange);
    if (
      !candidate ||
      candidate.taskId !== task.taskId ||
      candidate.requirementVersion !== todo.requirementVersion ||
      (candidate.status !== "sealed" && !(manualUpgrade && candidate.status === "rejected"))
    ) {
      return false;
    }
    if (node !== null && node.candidateDigest !== null && candidate.candidateDigest !== node.candidateDigest) {
      return false;
    }
    const diffEv = allEvidences.find(
      (ev) =>
        ev.valid &&
        ev.evidenceType === "candidate_diff" &&
        ev.candidateId === candidate.candidateId &&
        ev.candidateDigest === candidate.candidateDigest &&
        ev.attemptId === candidate.attemptId &&
        ev.requirementVersion === todo.requirementVersion &&
        ev.filePath === candidate.diffPath &&
        ev.contentSha256 === candidate.diffSha256,
    );
    const devEv = allEvidences.find(
      (ev) =>
        ev.valid &&
        ev.evidenceType === "developer_report" &&
        ev.candidateId === candidate.candidateId &&
        ev.candidateDigest === candidate.candidateDigest &&
        ev.attemptId === candidate.attemptId &&
        ev.requirementVersion === todo.requirementVersion &&
        ev.filePath === candidate.reportPath,
    );
    if (
      diffEv === undefined ||
      devEv === undefined ||
      !checkEvidenceDiskIntegrity(evidenceBaseDir, diffEv).valid ||
      !checkEvidenceDiskIntegrity(evidenceBaseDir, devEv).valid
    ) {
      return false;
    }
    const detail = workflow.getBaseOrchestrator().getTaskDetail(task.taskId);
    if (!detail || diffEv.nodeId !== candidate.nodeId) return false;
    const ctx = createEvidenceValidationContext(task, detail, workflow);
    if (!validateRegisteredEvidence(ctx, devEv).valid) return false;
    if (node !== null && node.nodeType === "review") {
      if (node.verificationPlanVersion === null || node.round !== candidate.round) return false;
      const planVersion = node.verificationPlanVersion;
      const planRevisions = store
        .listV02CPlanRevisions(task.taskId)
        .filter((rev) => rev.requirementVersion === todo.requirementVersion);
      const latestPlan = planRevisions.at(-1);
      if (latestPlan?.verificationPlanVersion !== planVersion) return false;
      const planEv = allEvidences.find(
        (ev) =>
          ev.valid &&
          ev.evidenceType === "test_plan" &&
          ev.requirementVersion === todo.requirementVersion &&
          ev.verificationPlanVersion === planVersion &&
          ev.evidenceId === latestPlan.planEvidenceId,
      );
      const casesEv = allEvidences.find(
        (ev) =>
          ev.valid &&
          ev.evidenceType === "independent_cases" &&
          ev.requirementVersion === todo.requirementVersion &&
          ev.verificationPlanVersion === planVersion,
      );
      if (
        planEv === undefined ||
        casesEv === undefined ||
        !checkEvidenceDiskIntegrity(evidenceBaseDir, planEv).valid ||
        !checkEvidenceDiskIntegrity(evidenceBaseDir, casesEv).valid
      ) {
        return false;
      }
      const parsedPlan = readJsonRecordSync(evidenceBaseDir, planEv.filePath);
      if (
        !parsedPlan.ok ||
        parsedPlan.record["verificationPlanVersion"] !== planVersion ||
        parsedPlan.record["casesSha256"] !== casesEv.contentSha256
      ) {
        return false;
      }
      const verifyMatch = findCompletedVerifyForReview(store, store.listNodes(task.taskId), allEvidences, evidenceBaseDir, {
        taskId: task.taskId,
        requirementVersion: todo.requirementVersion,
        candidateId: candidate.candidateId,
        candidateDigest: candidate.candidateDigest,
        verificationPlanVersion: planVersion,
      });
      if (verifyMatch === null) return false;
      const deps = store.listDependenciesForNode(node.nodeId);
      const hasVerifyDep = deps.some(
        (dep) =>
          dep.dependencyType === "verification" &&
          dep.dependsOnNodeId === verifyMatch.verifyNode.nodeId &&
          dep.requiredStatus === "completed",
      );
      if (!hasVerifyDep) return false;
      const reviewEv = allEvidences.find(
        (ev) =>
          ev.valid &&
          ev.evidenceType === "review_report" &&
          ev.nodeId === node.nodeId &&
          ev.attemptId === todo.attemptId &&
          ev.candidateId === candidate.candidateId &&
          ev.candidateDigest === candidate.candidateDigest &&
          ev.requirementVersion === todo.requirementVersion &&
          ev.verificationPlanVersion === planVersion,
      );
      if (reviewEv === undefined || !validateRegisteredEvidence(ctx, reviewEv).valid) return false;
    }
  }
  return true;
}

function validWaitingState(
  workflow: V02COrchestrator,
  task: TaskRecord,
  lease: WorkspaceLeaseRecord | null,
  events: readonly OrchestrationEventRecord[],
  now: number,
): boolean {
  const { store } = workflow;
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
  const requests = events.filter(e => e.eventType === "decision_requested" && e.processingResult === "applied" &&
    e.payload["decisionId"] === todo.decisionId);
  if (requests.length !== 1) return false;
  const expires = Date.parse(todo.expiresAt);
  if (expires <= now) {
    // A displayed expiration cannot authorize a transition.
    return validDecisionSource(workflow, task, todo, legacyRequest(todo, request));
  }
  if (!validDecisionBindings(workflow, task, todo, request)) return false;
  const policy = store.getV02CTaskPolicy(task.taskId);
  return todo.status === "pending" && policy !== null && expires === Date.parse(todo.createdAt) + policy.decisionTtlMs &&
    !events.some(e => e.seq > request.seq && e.processingResult === "applied" &&
      e.payload["decisionId"] === todo.decisionId &&
      (e.eventType === "decision_expired" || e.eventType === "decision_resolved"));
}

export interface AuthorizedDecisionContinuation {
  readonly decision: V02CDecisionRecord;
  readonly requestEvent: OrchestrationEventRecord;
  readonly resolvedEvent: OrchestrationEventRecord;
  readonly continuationNodeId: string;
  readonly continuationAttemptNo: number;
  readonly sourceNode: ExecutionNodeRecord;
  readonly sourceAttempt: ExecutionAttemptRecord;
}

export interface ResolvedDecisionAuditResult {
  readonly ok: boolean;
  readonly blockers: readonly string[];
  readonly continuationsByTarget: ReadonlyMap<string, AuthorizedDecisionContinuation>;
  readonly continuationsByDecisionId: ReadonlyMap<string, AuthorizedDecisionContinuation>;
}

export function continuationTargetKey(nodeId: string, attemptNo: number): string {
  return `${nodeId}#${String(attemptNo)}`;
}

function matchesDispatch(node: ExecutionNodeRecord, event: OrchestrationEventRecord): boolean {
  const role = node.nodeType === "verify" ? "verifier" : expectedSourceRoleForStage(node.nodeType);
  // Development produces a candidate on completion. Only verify/review receive one at dispatch.
  const hasCandidateInput = node.nodeType === "verify" || node.nodeType === "review";
  return event.eventType === (node.nodeType === "design" ? "node_created" : "node_dispatched") &&
    event.taskId === node.taskId && event.nodeId === node.nodeId && event.round === node.round &&
    event.requirementVersion === node.requirementVersion && event.payload["nodeType"] === node.nodeType &&
    node.role === role && event.payload["role"] === role && event.payload["nodeKey"] === node.nodeKey &&
    node.dispatchDedupKey === node.nodeKey && event.payload["inputVersion"] === node.inputVersion &&
    event.candidateId === (hasCandidateInput ? node.candidateId : null) &&
    event.payload["candidateDigest"] === (hasCandidateInput ? node.candidateDigest : null) &&
    event.payload["verificationPlanVersion"] === node.verificationPlanVersion;
}

function hasDecisionDependencies(
  store: V02COrchestrator["store"],
  node: ExecutionNodeRecord,
  nodes: ReadonlyMap<string, ExecutionNodeRecord>,
): boolean {
  if (node.nodeType === "design") return true;
  const dependencies = store.listDependenciesForNode(node.nodeId);
  const requires = (type: "requirement" | "verification" | "candidate" | "test_plan", upstream: NodeType) =>
    dependencies.some(dep => {
      const parent = nodes.get(dep.dependsOnNodeId);
      if (dep.dependencyType !== type || dep.requiredStatus !== "completed" ||
          parent?.nodeType !== upstream || parent.taskId !== node.taskId ||
          parent.requirementVersion !== node.requirementVersion || parent.status !== "completed") return false;
      if (type === "requirement" || type === "test_plan") return true;
      return parent.candidateId === node.candidateId && parent.candidateDigest === node.candidateDigest &&
        parent.round === node.round && (type !== "verification" || parent.verificationPlanVersion === node.verificationPlanVersion);
    });
  if (node.nodeType === "review") return requires("verification", "verify");
  if (node.nodeType === "verify") return requires("candidate", "develop") && requires("test_plan", "test_plan");
  return requires("requirement", "design");
}

function validResolutionTime(
  decision: V02CDecisionRecord, resolution: OrchestrationEventRecord, ttl: number | undefined,
): boolean {
  const { createdAt, resolvedAt, expiresAt } = decision;
  if (!resolvedAt || !validLeaseTime(createdAt) || !validLeaseTime(resolvedAt) ||
      !validLeaseTime(expiresAt) || !validLeaseTime(resolution.createdAt) || ttl === undefined) return false;
  const effectiveAt = resolution.payload["effectiveAt"];
  // Older writers timestamped event persistence separately from the decision.
  return Date.parse(expiresAt) === Date.parse(createdAt) + ttl && createdAt <= resolvedAt &&
    resolvedAt <= resolution.createdAt && resolution.createdAt < expiresAt &&
    (effectiveAt === undefined || (effectiveAt === resolvedAt && resolvedAt === resolution.createdAt));
}

export function auditResolvedDecisions(params: {
  readonly store: V02COrchestrator["store"];
  readonly task: TaskRecord;
  readonly allNodes: readonly ExecutionNodeRecord[];
  readonly attempts: readonly ExecutionAttemptRecord[];
  readonly decisions: readonly V02CDecisionRecord[];
  readonly events: readonly OrchestrationEventRecord[];
  readonly starts: ReadonlyMap<string | null, OrchestrationEventRecord>;
  readonly finished: ReadonlyMap<string | null, OrchestrationEventRecord>;
}): ResolvedDecisionAuditResult {
  const { store, task, allNodes, attempts, decisions, events, starts, finished } = params;
  const blockers: string[] = [];
  const continuationsByTarget = new Map<string, AuthorizedDecisionContinuation>();
  const continuationsByDecisionId = new Map<string, AuthorizedDecisionContinuation>();
  const nodeById = new Map(allNodes.map((n) => [n.nodeId, n]));
  const attemptById = new Map(attempts.map((a) => [a.attemptId, a]));
  const appliedEvents = events.filter((e) => e.processingResult === "applied");

  const dispatches = new Map<string, OrchestrationEventRecord>();
  for (const event of appliedEvents) {
    if (event.eventType !== "node_dispatched" && event.eventType !== "node_created") continue;
    if (!event.nodeId || !nodeById.has(event.nodeId) || dispatches.has(event.nodeId)) {
      blockers.push(`Unbound or duplicate node dispatch at event ${event.seq}.`);
      continue;
    }
    dispatches.set(event.nodeId, event);
  }
  for (const node of allNodes) {
    const dispatch = dispatches.get(node.nodeId);
    if (!dispatch || !matchesDispatch(node, dispatch) ||
        (node.requirementVersion === task.currentRequirementVersion && !hasDecisionDependencies(store, node, nodeById))) {
      blockers.push(`Node ${node.nodeId} disagrees with its role, dispatch or required dependencies.`);
    }
  }
  for (const start of starts.values()) {
    const dispatch = start.nodeId && dispatches.get(start.nodeId);
    if (!dispatch || dispatch.seq >= start.seq || start.payload["role"] !== dispatch.payload["role"] ||
        start.payload["nodeKey"] !== dispatch.payload["nodeKey"]) {
      blockers.push(`Attempt start ${start.seq} does not match its dispatch.`);
    }
  }

  // Audit both directions. A removed/cancelled row must not turn an applied
  // decision into an ordinary requirement upgrade with no human authorization.
  const byId = new Map(decisions.map(d => [d.decisionId, d]));
  const resolved = new Map(decisions.filter(d => d.status === "resolved").map(d => [d.decisionId, d]));
  const upgradeEvents = new Map<string, OrchestrationEventRecord>();
  for (const event of appliedEvents) {
    const id = event.payload["decisionId"];
    if (event.eventType === "decision_requested") {
      const decision = typeof id === "string" ? byId.get(id) : undefined;
      if (!decision || !matchesDecisionEvent(event, decision) ||
          (decision.status === "pending" && decision.requirementVersion !== task.currentRequirementVersion) ||
          (decision.status === "cancelled" && task.status !== "cancelled" && task.status !== "cancelling") ||
          (decision.status === "expired" && !appliedEvents.some(e => e.eventType === "decision_expired" &&
            e.seq > event.seq && matchesDecisionEvent(e, decision)))) {
        blockers.push(`Decision request ${event.seq} lacks a consistent decision record or outcome.`);
      }
      continue;
    }
    const sourceId = event.payload["sourceDecisionId"];
    if (event.eventType === "requirement_superseded" && sourceId !== undefined) {
      const source = typeof sourceId === "string" ? resolved.get(sourceId) : undefined;
      if (!source || source.requirementVersion + 1 !== event.requirementVersion ||
          source.resultingRequirementVersion !== event.requirementVersion) {
        blockers.push(`Requirement upgrade ${event.seq} lacks its originating decision.`);
      }
    }
    const upgrade = event.eventType === "requirement_superseded" &&
      (id !== undefined || event.businessDedupKey?.startsWith("v02c:decision-requirement-change:"));
    if (event.eventType !== "decision_resolved" && !upgrade) continue;
    const decision = typeof id === "string" ? resolved.get(id) : undefined;
    if (!decision || !matchesDecisionEvent(event, decision)) {
      blockers.push(`Applied ${event.eventType} event ${event.seq} lacks a matching resolved decision.`);
    } else if (upgrade) {
      if (upgradeEvents.has(decision.decisionId)) blockers.push(`Duplicate upgrade for ${decision.decisionId}.`);
      upgradeEvents.set(decision.decisionId, event);
    }
  }

  const ttl = resolved.size ? store.getV02CTaskPolicy(task.taskId)?.decisionTtlMs : undefined;
  for (const decision of resolved.values()) {
    if (decision.taskId !== task.taskId) {
      blockers.push(`Resolved decision ${decision.decisionId} belongs to a different task.`);
      continue;
    }
    const reqEvents = appliedEvents.filter(
      (e) => e.eventType === "decision_requested" && e.payload["decisionId"] === decision.decisionId,
    );
    const resEvents = appliedEvents.filter(
      (e) => e.eventType === "decision_resolved" && e.payload["decisionId"] === decision.decisionId,
    );
    if (reqEvents.length !== 1 || resEvents.length !== 1) {
      blockers.push(`Resolved decision ${decision.decisionId} is missing its unique request/resolution audit events.`);
      continue;
    }
    const reqEv = reqEvents[0]!;
    const resEv = resEvents[0]!;
    if (resEv.seq <= reqEv.seq || !validResolutionTime(decision, resEv, ttl)) {
      blockers.push(`Resolved decision ${decision.decisionId} has out-of-order audit events.`);
      continue;
    }
    if (
      appliedEvents.some(
        (e) =>
          e.seq > reqEv.seq &&
          e.eventType === "decision_expired" &&
          e.payload["decisionId"] === decision.decisionId,
      )
    ) {
      blockers.push(`Resolved decision ${decision.decisionId} conflicts with an applied decision_expired event.`);
      continue;
    }
    const expectedDigest = decisionRequestDigest(decision);
    const oldRequest = legacyRequest(decision, reqEv);
    const oldResolution = oldRequest && decision.userNote === null &&
      ["requestDigest", "sourceRole", "stageType", "round", "userNote", "requirementVersion",
        "requirementUpgraded", "continuationNodeId", "continuationAttemptNo"]
        .every(key => !Object.hasOwn(resEv.payload, key));
    if (
      !validRequestEvent(decision, reqEv) || resEv.payload["status"] !== "resolved" ||
      resEv.payload["issueKey"] !== decision.issueKey ||
      (!oldResolution && (!matchesRoleMetadata(resEv, decision) || resEv.payload["requestDigest"] !== expectedDigest))
    ) {
      blockers.push(`Resolved decision ${decision.decisionId} failed requestDigest or metadata integrity verification.`);
      continue;
    }
    if (decision.chosenOption === null) {
      blockers.push(`Resolved decision ${decision.decisionId} has no chosenOption.`);
      continue;
    }
    const chosenOpt = decision.options.find((o) => o.option === decision.chosenOption);
    if (
      chosenOpt === undefined ||
      decision.finalDecisionSummary !== redactText(`${chosenOpt.label} — ${chosenOpt.impact}`) ||
      resEv.payload["changeReason"] !== (chosenOpt.requirementChange?.reason ?? null) ||
      resEv.payload["option"] !== decision.chosenOption ||
      resEv.payload["chosenOption"] !== decision.chosenOption
    ) {
      blockers.push(`Resolved decision ${decision.decisionId} chosenOption does not match its offered options or audit event.`);
      continue;
    }
    const noteCheck = normalizeDecisionNote(decision.userNote);
    if (!noteCheck.ok || noteCheck.value !== decision.userNote || (!oldResolution && resEv.payload["userNote"] !== decision.userNote)) {
      blockers.push(`Resolved decision ${decision.decisionId} supplementary note failed validation or disagrees with audit event.`);
      continue;
    }
    const upgraded = chosenOpt.requirementChange !== undefined;
    if (
      resEv.payload["resultingRequirementVersion"] !== decision.resultingRequirementVersion ||
      upgraded !== upgradeEvents.has(decision.decisionId) ||
      (oldResolution ? !upgraded : (resEv.payload["requirementVersion"] !== decision.requirementVersion ||
        resEv.payload["requirementUpgraded"] !== upgraded))
    ) {
      blockers.push(`Resolved decision ${decision.decisionId} version or upgrade flags disagree with audit event.`);
      continue;
    }
    const rawContNodeId = resEv.payload["continuationNodeId"];
    const rawContAttemptNo = resEv.payload["continuationAttemptNo"];
    const change = chosenOpt.requirementChange;
    if (change !== undefined) {
      const previous = decision.requirementVersion;
      const next = previous + 1;
      const supersededEv = upgradeEvents.get(decision.decisionId);
      const before = store.getRequirementVersion(task.taskId, previous);
      const after = store.getRequirementVersion(task.taskId, next);
      // R2 may have been frozen again by Designer. Check its original creation event.
      const created = appliedEvents.find(e => e.eventType === "requirement_superseded" &&
        e.requirementVersion === next && e.payload["previousVersion"] === previous &&
        e.payload["newVersion"] === next && e.payload["decisionId"] === undefined);
      if (
        decision.resultingRequirementVersion !== next ||
        (!oldResolution && (rawContNodeId !== null || rawContAttemptNo !== null)) ||
        !supersededEv || !created || !(reqEv.seq < created.seq && created.seq < supersededEv.seq && supersededEv.seq < resEv.seq) ||
        (created.payload["sourceDecisionId"] !== undefined && created.payload["sourceDecisionId"] !== decision.decisionId) ||
        supersededEv.businessDedupKey !== `v02c:decision-requirement-change:${decision.decisionId}` ||
        supersededEv.payload["chosenOption"] !== decision.chosenOption ||
        supersededEv.payload["previousVersion"] !== previous || supersededEv.payload["newVersion"] !== next ||
        before?.status !== "superseded" || after?.parentVersion !== previous ||
        after.rawRequirement !== (before.rawRequirement.includes(`[人工裁决 ${decision.decisionId}]`)
          ? before.rawRequirement : before.rawRequirement + change.rawRequirementSuffix) ||
        created.payload["rawRequirementDigest"] !== computeBufferSha256(after.rawRequirement) ||
        created.payload["requirementDigest"] !== computeRequirementDigest(change.frozenRequirementSummary, change.acceptanceCriteria)
      ) {
        blockers.push(`Upgraded decision ${decision.decisionId} has inconsistent requirement history or continuation binding.`);
      }
      continue;
    }
    if (decision.resultingRequirementVersion !== decision.requirementVersion) {
      blockers.push(`Same-version decision ${decision.decisionId} has mismatched resultingRequirementVersion.`);
      continue;
    }
    if (decision.nodeId === null) {
      if (decision.stageType !== null || decision.attemptId !== null || rawContNodeId !== null || rawContAttemptNo !== null) {
        blockers.push(`Decision ${decision.decisionId} is missing original node/attempt bindings.`);
      }
      continue;
    }
    if (
      decision.attemptId === null ||
      typeof rawContNodeId !== "string" ||
      typeof rawContAttemptNo !== "number" ||
      !Number.isSafeInteger(rawContAttemptNo) ||
      rawContAttemptNo < 1
    ) {
      blockers.push(`Same-version decision ${decision.decisionId} is missing valid continuation node/attempt metadata.`);
      continue;
    }
    const sourceNode = nodeById.get(decision.nodeId);
    const sourceAttempt = attemptById.get(decision.attemptId);
    const sourceEnd = finished.get(decision.attemptId);
    if (
      sourceNode === undefined ||
      sourceAttempt === undefined ||
      sourceEnd === undefined ||
      sourceEnd.seq >= reqEv.seq ||
      sourceNode.requirementVersion !== decision.requirementVersion ||
      sourceAttempt.nodeId !== sourceNode.nodeId ||
      sourceAttempt.requirementVersion !== decision.requirementVersion ||
      sourceAttempt.exitConfirmed !== true ||
      sourceAttempt.leaseStatus !== "released" ||
      !sourceAttempt.artifactSealed
    ) {
      blockers.push(`Same-version decision ${decision.decisionId} source node/attempt or completion event is inconsistent.`);
      continue;
    }
    let validTarget = false;
    if (sourceNode.nodeType === "review") {
      const contNode = nodeById.get(rawContNodeId);
      const dispatchedEv = dispatches.get(rawContNodeId);
      validTarget =
        rawContAttemptNo === 1 &&
        sourceNode.status === "completed" &&
        sourceAttempt.status === "completed" &&
        contNode !== undefined &&
        contNode.nodeId !== sourceNode.nodeId &&
        contNode.nodeType === "review" &&
        contNode.round === sourceNode.round &&
        contNode.requirementVersion === decision.requirementVersion &&
        decision.candidateId !== null &&
        contNode.candidateId === decision.candidateId &&
        sourceNode.candidateId === decision.candidateId &&
        contNode.candidateDigest === sourceNode.candidateDigest &&
        contNode.verificationPlanVersion !== null &&
        contNode.verificationPlanVersion === sourceNode.verificationPlanVersion &&
        dispatchedEv !== undefined && dispatchedEv.seq > reqEv.seq && dispatchedEv.seq < resEv.seq;
    } else if (
      sourceNode.nodeType === "design" ||
      sourceNode.nodeType === "test_plan" ||
      sourceNode.nodeType === "develop"
    ) {
      validTarget =
        rawContNodeId === sourceNode.nodeId &&
        sourceAttempt.status === "blocked" &&
        rawContAttemptNo === sourceAttempt.attemptNo + 1;
    }
    if (!validTarget) {
      blockers.push(`Same-version decision ${decision.decisionId} continuation target ${rawContNodeId}#${String(rawContAttemptNo)} failed binding checks.`);
      continue;
    }
    const targetKey = continuationTargetKey(rawContNodeId, rawContAttemptNo);
    if (continuationsByTarget.has(targetKey)) {
      blockers.push(`Duplicate continuation target ${targetKey} claimed by decision ${decision.decisionId}.`);
      continue;
    }
    const matchingAttempts = attempts.filter(
      (a) => a.nodeId === rawContNodeId && a.attemptNo === rawContAttemptNo,
    );
    if (matchingAttempts.length > 1) {
      blockers.push(`Duplicate continuation attempts persisted for ${targetKey}.`);
      continue;
    }
    if (matchingAttempts.length === 1) {
      const contAttempt = matchingAttempts[0]!;
      const contStart = starts.get(contAttempt.attemptId);
      const expectedLogicalContinuation = contAttempt.executionMode === "mock";
      if (
        contStart === undefined ||
        contStart.seq <= resEv.seq ||
        contStart.payload["continuationDecisionId"] !== decision.decisionId ||
        contStart.payload["decisionContinuation"] !== expectedLogicalContinuation
      ) {
        blockers.push(`Continuation attempt ${contAttempt.attemptId} does not match decision ${decision.decisionId} dispatch contract.`);
        continue;
      }
    }
    const entry: AuthorizedDecisionContinuation = {
      decision,
      requestEvent: reqEv,
      resolvedEvent: resEv,
      continuationNodeId: rawContNodeId,
      continuationAttemptNo: rawContAttemptNo,
      sourceNode,
      sourceAttempt,
    };
    continuationsByTarget.set(targetKey, entry);
    continuationsByDecisionId.set(decision.decisionId, entry);
  }

  // Reverse check: no attempt_started event may falsely claim decisionContinuation or continuationDecisionId.
  for (const attempt of attempts) {
    const startEv = starts.get(attempt.attemptId);
    if (startEv === undefined) continue;
    const claimedDecisionId = startEv.payload["continuationDecisionId"];
    const claimedContinuation = startEv.payload["decisionContinuation"] === true;
    if (claimedDecisionId !== undefined || claimedContinuation) {
      const targetKey = continuationTargetKey(attempt.nodeId, attempt.attemptNo);
      const entry = continuationsByTarget.get(targetKey);
      if (
        entry === undefined ||
        claimedDecisionId !== entry.decision.decisionId ||
        claimedContinuation !== (attempt.executionMode === "mock")
      ) {
        blockers.push(`Attempt ${attempt.attemptId} claims unauthorized or mismatched decision continuation metadata.`);
      }
    }
  }

  // Reverse check: a second review node for the same candidate & verification plan is only legal via a verified same-version review decision.
  // Events are read in SQLite seq order. Wall time and random IDs cannot order siblings.
  const previousReviews = new Map<string, ExecutionNodeRecord>();
  for (const id of dispatches.keys()) {
    const node = nodeById.get(id);
    if (!node || node.nodeType !== "review") continue;
    const key = JSON.stringify([node.requirementVersion, node.candidateId, node.verificationPlanVersion]);
    const previous = previousReviews.get(key);
    const continuation = continuationsByTarget.get(continuationTargetKey(id, 1));
    if (continuation?.sourceNode.nodeId !== previous?.nodeId) {
      blockers.push(`Review node ${id} lacks the expected predecessor or continuation decision.`);
    }
    previousReviews.set(key, node);
  }

  return {
    ok: blockers.length === 0,
    blockers,
    continuationsByTarget,
    continuationsByDecisionId,
  };
}

export function findAuthorizedDecisionContinuation(
  store: V02COrchestrator["store"],
  task: TaskRecord,
  node: ExecutionNodeRecord,
  attemptNo: number,
  allNodes: readonly ExecutionNodeRecord[],
  attempts: readonly ExecutionAttemptRecord[],
  decisions: readonly V02CDecisionRecord[],
  events: readonly OrchestrationEventRecord[],
): AuthorizedDecisionContinuation | null {
  if (node.role === "verifier") return null;
  const starts = new Map(
    events
      .filter((e) => e.processingResult === "applied" && (e.eventType === "attempt_started" || e.eventType === "safe_retry_scheduled"))
      .map((e) => [e.attemptId, e]),
  );
  const finished = new Map(
    events
      .filter((e) => e.processingResult === "applied" && (e.eventType === "attempt_completed" || e.eventType === "attempt_failed"))
      .map((e) => [e.attemptId, e]),
  );
  const audit = auditResolvedDecisions({ store, task, allNodes, attempts, decisions, events, starts, finished });
  if (!audit.ok) return null;
  return audit.continuationsByTarget.get(continuationTargetKey(node.nodeId, attemptNo)) ?? null;
}

export function auditUsageHistory(
  workflow: Pick<V02COrchestrator, "store" | "executorBudgetCapability">,
  task: TaskRecord,
  attempts = workflow.store.listAttempts(task.taskId),
) {
  const { store } = workflow;
  const budgetAudit = auditBudgetPolicyIntegrity(workflow, task);
  const taskId = task.taskId;
  const events = store.listEvents(taskId);
  const starts = new Map(events.filter(e => e.processingResult === "applied" &&
    (e.eventType === "attempt_started" || e.eventType === "safe_retry_scheduled")).map(e => [e.attemptId, e]));
  const finished = new Map(events.filter(e => e.processingResult === "applied" &&
    (e.eventType === "attempt_completed" || e.eventType === "attempt_failed")).map(e => [e.attemptId, e]));
  const allNodes = store.listNodes(taskId);
  const allDecisions = store.listV02CDecisions(taskId);
  const resolvedAudit = auditResolvedDecisions({
    store,
    task,
    allNodes,
    attempts,
    decisions: allDecisions,
    events,
    starts,
    finished,
  });
  let ledgerMatches = false;
  try {
    ledgerMatches = usageMatchesAttempts(store.listV02CUsage(taskId), attempts, allNodes,
      resolvedAudit.continuationsByTarget, starts, finished, budgetAudit.policy);
  } catch (error) {
    if (!(error instanceof InvalidUsageRowError)) throw error;
  }
  const valid = ledgerMatches && budgetAudit.blockers.length === 0;
  return { events, starts, finished, allNodes, resolvedAudit, ledgerMatches, budgetAudit, valid };
}

function usageMatchesAttempts(
  usage: readonly V02CUsageLedgerEntry[],
  attempts: readonly ExecutionAttemptRecord[],
  allNodes: readonly ExecutionNodeRecord[],
  continuationsByTarget: ReadonlyMap<string, AuthorizedDecisionContinuation>,
  starts: ReadonlyMap<string | null, OrchestrationEventRecord>,
  finished: ReadonlyMap<string | null, OrchestrationEventRecord>,
  policy: V02CTaskPolicy | null,
): boolean {
  const charges = new Map(usage.map(row => [row.attemptId, row]));
  const nodeById = new Map(allNodes.map(n => [n.nodeId, n]));
  const usedContinuationDecisions = new Set<string>();
  return usage.length === attempts.length && !attempts.some(attempt => {
    const row = charges.get(attempt.attemptId);
    const verifier = attempt.role === "verifier";
    const startEvent = starts.get(attempt.attemptId);
    const finishedEvent = finished.get(attempt.attemptId);
    const elapsed = finishedEvent?.payload["elapsedMs"];
    const node = nodeById.get(attempt.nodeId);
    let expectedUnits = 1;
    // Only offline mock logical continuation waives a role_start unit.
    // External CLI launches (fake_cli / real_cli) always spawn a real process and consume 1 unit.
    if (!verifier && node !== undefined && attempt.executionMode === "mock") {
      const continuation = continuationsByTarget.get(continuationTargetKey(node.nodeId, attempt.attemptNo));
      if (continuation !== undefined && !usedContinuationDecisions.has(continuation.decision.decisionId)) {
        usedContinuationDecisions.add(continuation.decision.decisionId);
        expectedUnits = 0;
      }
    }
    if (!row || !startEvent || row.taskId !== attempt.taskId) return true;
    const legacy = policy?.legacyPreV04CPolicy === true && startEvent.payload["reservedCostUsd"] === undefined &&
      startEvent.payload["reservationDigest"] === undefined && finishedEvent?.payload["settlementStatus"] === undefined &&
      finishedEvent?.payload["settlementDigest"] === undefined;
    if (attempt.status === "running" && startEvent.payload["reservationDigest"] !== undefined &&
        startEvent.payload["reservationDigest"] !== computeBufferSha256(JSON.stringify(row))) return true;
    if (legacy) {
      // Pre-V04-C always persisted this field, including unknown requests for real CLI runs.
      const expectedApi = attempt.executionMode === "real_cli" ? null : 0;
      if (!lacksUsageExtension(row) || startEvent.payload["modelApiRequests"] !== expectedApi || row.modelApiRequests !== expectedApi ||
          startEvent.payload["executionMode"] !== attempt.executionMode) return true;
    }
    if (attempt.status !== "running") {
      if (startEvent.payload["reservationDigest"] !== undefined &&
          finishedEvent?.payload["settlementDigest"] !== computeBufferSha256(JSON.stringify(row))) return true;
      if (attempt.executionMode === "real_cli" || attempt.executionMode === "fake_cli") {
        const participant = readAttemptParticipant(attempt);
        const matches = legacy ? matchesLegacyParticipantApi : matchesParticipantUsage;
        if (participant === null || (participant && !matches(row, participant))) return true;
      }
    }
    const validAmounts =
      (row.reservedCostUsd === null || (Number.isFinite(row.reservedCostUsd) && row.reservedCostUsd >= 0)) &&
      (row.settledCostUsd === null || (Number.isFinite(row.settledCostUsd) && row.settledCostUsd >= 0));
    if (!validAmounts) return true;
    if (row.unknownCost !== (row.settledCostUsd === null)) return true;

    // Frozen reservation checks against start event & policy.
    if (startEvent?.payload["reservedCostUsd"] !== undefined && row.reservedCostUsd !== startEvent.payload["reservedCostUsd"]) {
      return true;
    }
    if ((verifier || expectedUnits === 0) && row.reservedCostUsd !== null) {
      return true;
    }
    if (policy !== null && policy.budgetMode === "strict_monetary" && !verifier && expectedUnits > 0) {
      if (row.reservedCostUsd === null || row.reservedCostUsd <= 0) return true;
    }

    // Finished event settlement audit reconciliation.
    if (finishedEvent !== undefined) {
      if (finishedEvent.payload["settledCostUsd"] !== undefined && row.settledCostUsd !== finishedEvent.payload["settledCostUsd"]) {
        return true;
      }
      if (finishedEvent.payload["costSource"] !== undefined && row.costSource !== finishedEvent.payload["costSource"]) {
        return true;
      }
      if (finishedEvent.payload["settlementStatus"] !== undefined && row.settlementStatus !== finishedEvent.payload["settlementStatus"]) {
        return true;
      }
      if (finishedEvent.payload["unknownCost"] !== undefined && row.unknownCost !== finishedEvent.payload["unknownCost"]) {
        return true;
      }
      if (finishedEvent.payload["cliLaunches"] !== undefined && row.cliLaunches !== finishedEvent.payload["cliLaunches"]) {
        return true;
      }
    }

    // Settlement status & release state invariants.
    let validSettlement = false;
    if (attempt.status === "running") {
      validSettlement =
        row.finishedAt === null &&
        row.settlementStatus === "reserved" &&
        row.settledCostUsd === null &&
        row.unknownCost === true;
    } else if (attempt.status === "unconfirmed_exit" || attempt.exitConfirmed === false) {
      validSettlement =
        row.settlementStatus === "reserved" &&
        row.settledCostUsd === null &&
        row.unknownCost === true;
    } else if (row.settlementStatus === "released") {
      validSettlement =
        (attempt.status === "cancelled" ||
          ((attempt.status === "timed_out" || attempt.status === "failed") &&
            finishedEvent?.payload["confirmedNotStarted"] === true)) &&
        row.modelApiRequests === 0 &&
        attempt.exitConfirmed === true &&
        attempt.artifactSealed === false &&
        attempt.childPid === null &&
        row.finishedAt !== null &&
        row.settledCostUsd === null &&
        row.unknownCost === true &&
        row.cliLaunches === 0 &&
        (attempt.cliLaunchCount === null || attempt.cliLaunchCount === 0) &&
        (finishedEvent === undefined || finishedEvent.payload["releaseReservation"] === true);
    } else if (row.settlementStatus === "settled") {
      validSettlement =
        row.finishedAt !== null &&
        attempt.exitConfirmed === true &&
        (row.settledCostUsd !== null
          ? !row.unknownCost && isTrustedVerifiableCostSource(row.costSource)
          : row.unknownCost && row.reservedCostUsd === null);
    } else if (row.settlementStatus === "reserved") {
      validSettlement =
        row.finishedAt !== null &&
        row.reservedCostUsd !== null &&
        row.settledCostUsd === null &&
        row.unknownCost === true;
    }
    if (!validSettlement) return true;

    // Attempt record telemetry reconciliation.
    const attemptMismatch =
      (attempt.costUsd ?? null) !== (row.settledCostUsd ?? null) ||
      attempt.totalTokens !== row.totalTokens ||
      (attempt.cliLaunchCount !== null && row.cliLaunches !== null && attempt.cliLaunchCount !== row.cliLaunches) ||
      (attempt.requestedModel !== null && row.requestedModel !== null && attempt.requestedModel !== row.requestedModel) ||
      (attempt.returnedModel !== null && row.returnedModel !== null && attempt.returnedModel !== row.returnedModel) ||
      (attempt.verifiedUpstreamModel !== null && row.verifiedUpstreamModel !== null && attempt.verifiedUpstreamModel !== row.verifiedUpstreamModel) ||
      (attempt.modelVerificationStatus !== null && row.modelVerificationStatus !== null && attempt.modelVerificationStatus !== row.modelVerificationStatus) ||
      (attempt.usageSource !== null && row.usageSource !== null && attempt.usageSource !== row.usageSource) ||
      (attempt.billingMode !== null && row.billingMode !== null && attempt.billingMode !== row.billingMode);
    if (attempt.status !== "running" && !legacy && attemptMismatch) return true;

    return row.quotaKey !== `attempt:${attempt.attemptId}` ||
      row.nodeId !== attempt.nodeId || row.role !== attempt.role || row.logicalRound !== attempt.round ||
      row.units !== expectedUnits || row.category !== (verifier ? "programmatic_verify" : "role_start") ||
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
  return matchesInitialProfileCriteria(task.configSnapshot, req.version, req.acceptanceCriteria) &&
    req.frozenRequirementSummary !== null &&
    req.requirementDigest === computeRequirementDigest(req.frozenRequirementSummary, req.acceptanceCriteria) &&
    req.requirementDigest === (frozen ?? origin).payload["requirementDigest"];
}

function attemptsMatchHistory(
  task: TaskRecord,
  attempts: readonly ExecutionAttemptRecord[],
  nodes: readonly ExecutionNodeRecord[],
  starts: ReadonlyMap<string | null, OrchestrationEventRecord>,
  finished: ReadonlyMap<string | null, OrchestrationEventRecord>,
  continuationsByTarget: ReadonlyMap<string, AuthorizedDecisionContinuation>,
): boolean {
  // Reconcile in both directions. A completed attempt cannot become a fresh
  // ready node. Only a transient verifier failure or a resolved same-version
  // decision pause on design/test_plan/develop permits another attempt.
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
    const nextCont = continuationsByTarget.get(continuationTargetKey(node.nodeId, a.attemptNo + 1));
    const decisionUnlocked =
      (node.nodeType === "design" || node.nodeType === "test_plan" || node.nodeType === "develop") &&
      a.status === "blocked" &&
      a.exitConfirmed === true &&
      a.artifactSealed &&
      nextCont !== undefined &&
      nextCont.sourceAttempt.attemptId === a.attemptId &&
      nextCont.resolvedEvent.seq > end.seq;
    if (a.attemptNo < node.latestAttemptNo || node.status === "ready") {
      if (!retry && !decisionUnlocked) return false;
      continue;
    }
    const completed = a.status === "completed" ||
      (node.nodeType === "verify" && a.status === "failed" && a.failureCode === "assertion_failed");
    if (node.activeAttemptId !== null || node.status !== (completed ? "completed" : a.status)) return false;
  }
  return true;
}

export function inspectWorkflowRecovery(
  workflow: V02COrchestrator,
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
  const { events, starts, finished, allNodes, resolvedAudit, ledgerMatches, budgetAudit } =
    auditUsageHistory(workflow, task, attempts);
  if (!resolvedAudit.ok) {
    blockers.push(...resolvedAudit.blockers);
    failureCodes.push("decision_state_invalid");
  }
  // A queued continuation still depends on the original sealed candidate. Recheck
  // before reserving usage, but do not demand a sealed candidate after review ends.
  for (const entry of resolvedAudit.continuationsByTarget.values()) {
    if (entry.sourceNode.nodeType !== "review" || entry.decision.requirementVersion !== task.currentRequirementVersion) continue;
    const target = allNodes.find(n => n.nodeId === entry.continuationNodeId);
    if (target?.status === "ready" && !validDecisionBindings(workflow, task, entry.decision, entry.requestEvent)) {
      blockers.push("Reviewer continuation no longer matches its candidate, plan or sealed evidence.");
      failureCodes.push("decision_state_invalid");
    }
  }
  if (!ledgerMatches) {
    blockers.push("Usage ledger disagrees with persisted attempts, frozen reservations, cost sources, release states, or completion events.");
    failureCodes.push("budget_ledger_mismatch");
  }

  const nodes = allNodes.filter(n => n.requirementVersion === task.currentRequirementVersion);
  if (!requirementMatchesHistory(workflow.store, task, events)) {
    blockers.push("Requirement does not match its original or frozen record.");
    failureCodes.push("requirement_snapshot_mismatch");
  }

  if (!attemptsMatchHistory(task, attempts, nodes, starts, finished, resolvedAudit.continuationsByTarget)) {
    blockers.push("Node, attempt and committed execution events disagree.");
    failureCodes.push("execution_history_mismatch");
  }
  for (const node of nodes) {
    if (node.status !== "completed") continue;
    const attempt = attempts.find(a => a.nodeId === node.nodeId && a.attemptNo === node.latestAttemptNo &&
      a.requirementVersion === node.requirementVersion && a.role === node.role && a.round === node.round);
    const ids = attempt && finished.get(attempt.attemptId)?.payload["evidenceIds"];
    const requiredTypes: readonly EvidenceType[] =
      node.nodeType === "verify" && isProjectProfileTask(task)
        ? ["verification_report", "profile_verification_evidence"]
        : REQUIRED_EVIDENCE[node.nodeType];
    for (const type of requiredTypes) {
      if (attempt && Array.isArray(ids) && evidences.some(ev => ev.valid && ev.nodeId === node.nodeId &&
          ev.requirementVersion === node.requirementVersion && ev.attemptId === attempt.attemptId &&
          ev.evidenceType === type && ids.includes(ev.evidenceId))) continue;
      blockers.push(`Missing sealed ${type} for ${node.nodeKey} attempt ${node.latestAttemptNo}.`);
      failureCodes.push("evidence_missing");
    }
  }
  const waiting = task.status === "waiting_decision";
  if (waiting && !validWaitingState(workflow, task, lease, events, now())) {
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
