import { readFileSync } from "node:fs";
import { detectCanonicalModelFamily, isSameModelOrVersionSnapshot } from "../adapters/adapterCommon.js";
import { isShortModelAlias } from "../config/executionConfig.js";
import { resolveEvidencePath } from "../security/redaction.js";
import type { CandidateAuthorizationResult, ExecutionAttemptRecord, TaskRecord } from "../storage/stateTypes.js";
import { computeBufferSha256 as sha256, hasUnconfirmedExit } from "./taskPrimitives.js";
import {
  deriveV02BIndependenceOutcome, validateV02BDesignReportContent,
  validateV02BDeveloperReportContent, validateV02BReviewReportContent,
  validateV02BVerificationReportContent, type V02BIndependenceFacts,
} from "./sealedPlan/contracts.js";
import { resolveTaskPathPolicy } from "../workspace/pathPolicy.js";
import {
  matchesInitialProfileCriteria, parseProjectProfileBinding,
  validateProfileVerificationEvidenceContent,
} from "../verification/projectProfileVerifier.js";
import type { V02BMinimalFailureHandoff } from "../verification/planVerifier.js";
import { inspectV02CHardChecks, sortEvidenceByExecutionOrder } from "./fourRole/policies.js";
import { isIndependencePolicy, isRecord, type IndependencePolicy } from "../types.js";
import { auditUsageHistory } from "./v02cRecovery.js";
import { readJsonRecordSync, evidenceDiskOk } from "./v02cEvidence.js";
import type { V02COrchestrator } from "./fourRole/orchestrator.js";
import { isSupportedFrozenIntent } from "../scenarios/isolatedIntent.js";

export function persistedIndependenceFacts(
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

export function authorizeCurrentCandidate(
  workflow: Pick<V02COrchestrator, "store" | "executorBudgetCapability" | "evidenceBaseDir" | "latestPlanArtifacts" | "resolveReworkHandoff">,
  taskId: string,
  candidateId: string,
  options?: { readonly allowDeliveringStatus?: boolean },
): CandidateAuthorizationResult {
  const task = workflow.store.getTask(taskId);
  const candidate = workflow.store.getCandidate(candidateId);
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
  const allowedTaskStatus =
    task.status === "ready_for_delivery" ||
    (options?.allowDeliveringStatus === true && task.status === "delivering");
  if (!allowedTaskStatus) {
    return deny("task_cancelled", `Task is ${task.status}; only locally ready_for_delivery tasks can authorize a candidate.`);
  }
  const attempts = workflow.store.listAttempts(taskId);
  if (attempts.some((attempt) => attempt.status === "running" || hasUnconfirmedExit(attempt))) {
    return deny("exit_unconfirmed", "Cannot authorize a candidate while an execution outcome is unresolved.");
  }
  if (candidate === null || candidate.taskId !== taskId || candidate.requirementVersion !== task.currentRequirementVersion) {
    return deny("candidate_not_authorized", "Candidate is missing or belongs to an old requirement version.");
  }
  if (candidate.status !== "verified") {
    return deny("candidate_not_authorized", `Candidate status is ${candidate.status}, expected verified.`);
  }
  if (!auditUsageHistory(workflow, task, attempts).valid) {
    return deny("budget_ledger_mismatch", "Candidate usage no longer matches the committed attempts and reservations.");
  }
  const currentCandidates = workflow.store
    .listCandidates(taskId)
    .filter((item) => item.requirementVersion === task.currentRequirementVersion)
    .sort((a, b) => a.round - b.round || a.createdAt.localeCompare(b.createdAt));
  if (currentCandidates.at(-1)?.candidateId !== candidateId) {
    return deny("candidate_not_authorized", "Only the latest candidate of the current requirement may be authorized.");
  }
  const frozenReq = workflow.store.getRequirementVersion(taskId, task.currentRequirementVersion);
  if (frozenReq === null || frozenReq.status !== "frozen" || frozenReq.sourceDesignId === null) {
    return deny("evidence_missing", "Frozen requirement/design binding is missing.");
  }
  if (!matchesInitialProfileCriteria(task.configSnapshot, frozenReq.version, frozenReq.acceptanceCriteria)) {
    return deny("candidate_evidence_mismatch", "Initial acceptance criteria differ from the workbench binding.");
  }
  if (task.configSnapshot["v03cPractice"] !== undefined &&
      !isSupportedFrozenIntent(workflow.store.getRequirementVersion(taskId, 1), frozenReq, workflow.store.listV02CDecisions(taskId))) {
    return deny("candidate_not_authorized", "Original and frozen requirements must match the supported isolated scenario and its decision.");
  }
  const evidences = workflow.store.listEvidences(taskId);
  const designNode = workflow.store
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
    workflow.store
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
  if (designEv === undefined || !evidenceDiskOk(workflow.evidenceBaseDir, designEv)) {
    return deny("evidence_missing", "Design report evidence is missing, unbound, or failed disk integrity verification.");
  }
  const parsedDesign = readJsonRecordSync(workflow.evidenceBaseDir, designEv.filePath);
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
  const planArtifacts = workflow.latestPlanArtifacts(taskId, task.currentRequirementVersion);
  const planVersion = planArtifacts?.plan.verificationPlanVersion ?? null;
  if (planArtifacts === null) {
    return deny("evidence_missing", "Current sealed test plan artifacts are missing or invalid.");
  }
  if (!evidenceDiskOk(workflow.evidenceBaseDir, planArtifacts.planEvidence) || !evidenceDiskOk(workflow.evidenceBaseDir, planArtifacts.casesEvidence)) {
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
  const verificationEv = sortEvidenceByExecutionOrder(workflow.store, verificationCandidates).at(-1);
  if (verificationEv === undefined || verificationEv.nodeId === null || verificationEv.attemptId === null) {
    return deny("evidence_missing", "No node/attempt-bound verification evidence exists for the current candidate and plan.");
  }
  const verifyNode = workflow.store.getNode(verificationEv.nodeId);
  const verifyAttempt = workflow.store.getAttempt(verificationEv.attemptId);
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
  if (!evidenceDiskOk(workflow.evidenceBaseDir, verificationEv)) {
    return deny("evidence_digest_mismatch", "Verification report failed disk digest verification.");
  }
  const parsedVerification = readJsonRecordSync(workflow.evidenceBaseDir, verificationEv.filePath);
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
  const projectProfile = parseProjectProfileBinding(task.configSnapshot);
  if (task.configSnapshot["projectProfile"] !== undefined && projectProfile === null) {
    return deny("candidate_evidence_mismatch", "Invalid frozen project profile.");
  }
  let profileEvidenceId: string | null = null;
  if (projectProfile !== null) {
    if (projectProfile.baselineSha !== task.baselineRef) {
      return deny(
        "candidate_evidence_mismatch",
        `Project profile baselineSha (${projectProfile.baselineSha}) does not match task baselineRef (${task.baselineRef}).`,
      );
    }
    const profileCandidates = evidences.filter(
      (ev) =>
        ev.valid &&
        ev.evidenceType === "profile_verification_evidence" &&
        ev.nodeId === verifyNode.nodeId &&
        ev.attemptId === verifyAttempt.attemptId &&
        ev.candidateId === candidateId &&
        ev.candidateDigest === candidate.candidateDigest &&
        ev.requirementVersion === task.currentRequirementVersion &&
        ev.verificationPlanVersion === planVersion,
    );
    const profileEv = sortEvidenceByExecutionOrder(workflow.store, profileCandidates).at(-1);
    if (profileEv === undefined) {
      return deny(
        "evidence_missing",
        "No node/attempt-bound profile_verification_evidence exists for the current candidate and plan.",
      );
    }
    if (!evidenceDiskOk(workflow.evidenceBaseDir, profileEv)) {
      return deny(
        "evidence_digest_mismatch",
        "Project profile verification evidence failed disk digest verification.",
      );
    }
    const parsedProfile = readJsonRecordSync(workflow.evidenceBaseDir, profileEv.filePath);
    if (!parsedProfile.ok) {
      return deny("candidate_evidence_mismatch", parsedProfile.reason);
    }
    const profileCheck = validateProfileVerificationEvidenceContent(parsedProfile.record, {
      commands: projectProfile.commands,
      taskId,
      projectId: projectProfile.projectId,
      baselineSha: task.baselineRef,
      requirementVersion: task.currentRequirementVersion,
      verificationPlanVersion: planArtifacts.plan.verificationPlanVersion,
      verifyId: verificationCheck.report.verifyId,
      nodeId: verifyNode.nodeId,
      attemptId: verifyAttempt.attemptId,
      candidateId,
      candidateDigest: candidate.candidateDigest,
      diffSha256: candidate.diffSha256,
      snapshotSha256: candidate.snapshotSha256,
      expectedPassed: true,
    });
    if (!profileCheck.ok) {
      return deny(profileCheck.failureCode, `Project profile verification evidence validation failed: ${profileCheck.reason}`);
    }
    profileEvidenceId = profileEv.evidenceId;
  }
  const diffAbs = resolveEvidencePath(workflow.evidenceBaseDir, candidate.diffPath);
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
  const developerAttempt = workflow.store.getAttempt(candidate.attemptId);
  const devNodes = workflow.store.listNodes(taskId);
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
  if (developerAttempt === null || developerEvidence === undefined || !evidenceDiskOk(workflow.evidenceBaseDir, developerEvidence)) {
    return deny("evidence_missing", "Developer report evidence or attempt binding is missing or tampered.");
  }
  const parsedDeveloper = readJsonRecordSync(workflow.evidenceBaseDir, developerEvidence.filePath);
  if (!parsedDeveloper.ok) return deny("candidate_evidence_mismatch", parsedDeveloper.reason);
  let expectedHandoff: V02BMinimalFailureHandoff | null;
  try {
    expectedHandoff = workflow.resolveReworkHandoff(taskId, task.currentRequirementVersion, candidate.round);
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
  const reviewEv = sortEvidenceByExecutionOrder(workflow.store, reviewCandidates).at(-1);
  if (reviewEv === undefined || reviewEv.nodeId === null || reviewEv.attemptId === null) {
    return deny("evidence_missing", "No current-plan independent review evidence exists for the candidate.");
  }
  const reviewNode = workflow.store.getNode(reviewEv.nodeId);
  const reviewAttempt = workflow.store.getAttempt(reviewEv.attemptId);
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
  if (!evidenceDiskOk(workflow.evidenceBaseDir, reviewEv)) {
    return deny("evidence_digest_mismatch", "Review report failed disk digest verification.");
  }
  const parsedReview = readJsonRecordSync(workflow.evidenceBaseDir, reviewEv.filePath);
  if (!parsedReview.ok) return deny("candidate_evidence_mismatch", parsedReview.reason);
  const independence = persistedIndependenceFacts(task, developerAttempt, reviewAttempt);
  if (!independence.ok) return deny("candidate_evidence_mismatch", independence.reason);
  const reviewCheck = validateV02BReviewReportContent(parsedReview.record, {
    projectTestCommand: projectProfile?.commands.test,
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
    ...(profileEvidenceId !== null ? { profileEvidenceId } : {}),
    matchedEvidenceIds:
      profileEvidenceId !== null
        ? [verificationEv.evidenceId, reviewEv.evidenceId, profileEvidenceId]
        : [verificationEv.evidenceId, reviewEv.evidenceId],
  };
}
