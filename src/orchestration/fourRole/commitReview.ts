import { parseProjectProfileBinding } from "../../verification/projectProfileVerifier.js";
import { MOCK_TELEMETRY, type V02CWorkflowAction, type V02CReviewCommitInput } from "./attemptContracts.js";
import { canTransitionCandidate } from "../../storage/stateTypes.js";
import {
  validateV02BDeveloperReportContent, validateV02BReviewReportContent,
  validateV02BVerificationReportContent,
} from "../sealedPlan/contracts.js";
import { sortEvidenceByExecutionOrder } from "./policies.js";
import { readJsonRecordSync, evidenceDiskOk } from "../v02cEvidence.js";
import { persistedIndependenceFacts } from "../v02cAuthorization.js";
import type { CommitContext } from "./commitContext.js";

export function commitReviewInTx(flow: CommitContext, input: V02CReviewCommitInput): V02CWorkflowAction {
  const { node, candidate, disposition } = input;
  const context = flow.assertCommitContext({
    taskId: node.taskId,
    nodeId: node.nodeId,
    attemptId: input.attempt.attemptId,
    leaseToken: input.attempt.leaseToken,
    expectedNodeType: "review",
  });
  const task = context.task;
  const storedCandidate = flow.store.getCandidate(candidate.candidateId);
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
  const planArtifacts = flow.latestPlanArtifacts(task.taskId, node.requirementVersion);
  if (
    planArtifacts === null ||
    planArtifacts.plan.verificationPlanVersion !== node.verificationPlanVersion ||
    planArtifacts.plan.verificationPlanVersion !== input.report.verificationPlanVersion
  ) {
    throw new Error("Completion rejected: review report is not bound to the latest sealed plan revision.");
  }
  const frozenReq = flow.store.getRequirementVersion(task.taskId, node.requirementVersion);
  if (
    frozenReq === null ||
    frozenReq.status !== "frozen" ||
    frozenReq.sourceDesignId === null ||
    frozenReq.frozenRequirementSummary === null
  ) {
    throw new Error("Completion rejected: frozen requirement/design binding is missing for review.");
  }
  const evidences = flow.store.listEvidences(task.taskId);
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
  const verificationEv = sortEvidenceByExecutionOrder(flow.store, verificationCandidates).at(-1);
  if (verificationEv === undefined || verificationEv.nodeId === null || verificationEv.attemptId === null) {
    throw new Error("Completion rejected: review lacks bound passing verification evidence for the current plan.");
  }
  const verifyNode = flow.store.getNode(verificationEv.nodeId);
  const verifyAttempt = flow.store.getAttempt(verificationEv.attemptId);
  if (
    verifyNode === null ||
    verifyAttempt === null ||
    verifyNode.status !== "completed" ||
    verifyAttempt.status !== "completed" ||
    !verifyAttempt.artifactSealed ||
    verifyAttempt.exitConfirmed !== true ||
    !evidenceDiskOk(flow.evidenceBaseDir, verificationEv)
  ) {
    throw new Error("Completion rejected: bound verification attempt/report is incomplete, unconfirmed, or tampered.");
  }
  const parsedVerification = readJsonRecordSync(flow.evidenceBaseDir, verificationEv.filePath);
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
  const developerAttempt = flow.store.getAttempt(storedCandidate.attemptId);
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
    !evidenceDiskOk(flow.evidenceBaseDir, developerEvidence)
  ) {
    throw new Error("Completion rejected: developer report/attempt binding is missing or tampered for review.");
  }
  const parsedDeveloper = readJsonRecordSync(flow.evidenceBaseDir, developerEvidence.filePath);
  if (!parsedDeveloper.ok) throw new Error(`Completion rejected: ${parsedDeveloper.reason}`);
  const expectedHandoff = flow.resolveReworkHandoff(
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
  flow.verifyCompletionFileOrThrow(input.reportRelPath, input.reportSha256, "review report");
  const parsedReview = readJsonRecordSync(flow.evidenceBaseDir, input.reportRelPath);
  if (!parsedReview.ok) throw new Error(`Completion rejected: ${parsedReview.reason}`);
  const claimedDelivery = disposition === "approve";
  const reviewCheck = validateV02BReviewReportContent(parsedReview.record, {
    projectTestCommand: parseProjectProfileBinding(task.configSnapshot)?.commands.test,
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
  const finished = flow.finishAttemptInternal({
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
      flow.store.updateCandidateStatus(candidate.candidateId, "verified");
    }
    flow.recordDisagreement({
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
    flow.setTaskStatus(
      node.taskId,
      "ready_for_delivery",
      `Independent reviewer approved candidate ${candidate.candidateId}; full local authorization recheck completed atomically.`,
      null,
    );
    const verified = flow.store.getCandidate(candidate.candidateId) ?? candidate;
    const authorizationRecheck = flow.verifyCandidateAuthorization(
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
      flow.setTaskStatus(node.taskId, "blocked", reason, "requirement_ambiguous");
      return { kind: "stopped", failureCode: "requirement_ambiguous", reason };
    }
    const reviewDecisionEvidenceRefs = [
      ...(finished.evidences[0] !== undefined ? [finished.evidences[0].evidenceId] : []),
      verificationEv.evidenceId,
      ...evidenceRefs,
    ];
    const priorResolved = flow.store
      .listV02CDecisions(node.taskId)
      .find(
        (item) =>
          item.status === "resolved" &&
          item.issueKey === request.issueKey &&
          item.requirementVersion === node.requirementVersion,
      );
    if (priorResolved !== undefined) {
      const reason = `Reviewer reported recurring ambiguity ${request.issueKey} on requirement v${String(node.requirementVersion)} after local decision ${priorResolved.decisionId} (${priorResolved.chosenOption ?? "unknown"}) was already resolved; stopped safely without creating a duplicate todo, continuing infinitely, or auto-approving.`;
      flow.recordDisagreement({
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
      flow.setTaskStatus(node.taskId, "blocked", reason, "decision_issue_repeated");
      return { kind: "stopped", failureCode: "decision_issue_repeated", reason };
    }
    const decisionRes = flow.requestDecision({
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
    flow.recordDisagreement({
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
    flow.recordDisagreement({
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
    const revisions = flow.store
      .listV02CPlanRevisions(node.taskId)
      .filter((item) => item.requirementVersion === node.requirementVersion);
    const previous = revisions.at(-1);
    if (previous === undefined) throw new Error("Review requested supplemental evidence without an existing plan revision.");
    const supplementNode = flow.dispatchTestPlan({
      taskId: node.taskId,
      requirementVersion: node.requirementVersion,
      revision: previous.revision + 1,
      previousPlanVersion: previous.verificationPlanVersion,
      reason: input.reviewSessionReason ?? "reviewer_evidence_insufficient",
      requestedByReviewNodeId: finished.node.nodeId,
    });
    flow.store.appendEvent({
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
      createdAt: flow.nowIso(),
    });
    flow.setTaskStatus(
      node.taskId,
      "running",
      reason,
      null,
    );
    return { kind: "dispatch_supplement", node: supplementNode };
  }
  if (disposition === "implementation_defect") {
    if (canTransitionCandidate(candidate.status, "rejected")) {
      flow.store.updateCandidateStatus(candidate.candidateId, "rejected");
    }
    flow.recordDisagreement({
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
    const usage = flow.getUsage(node.taskId);
    if (usage.developerReworkRounds >= usage.limits.maxReworkRounds) {
      const reason = `Reviewer confirmed implementation defect, but developer rework quota is exhausted (${String(usage.developerReworkRounds)}/${String(usage.limits.maxReworkRounds)}).`;
      flow.setTaskStatus(node.taskId, "blocked", reason, "execution_limit_exceeded");
      return { kind: "stopped", failureCode: "execution_limit_exceeded", reason };
    }
    const reworkNode = flow.dispatchDevelop({
      taskId: node.taskId,
      requirementVersion: node.requirementVersion,
      round: candidate.round + 1,
    });
    flow.setTaskStatus(node.taskId, "running", `Reviewer confirmed implementation defect; rework round ${String(candidate.round + 1)} dispatched.`, null);
    return { kind: "dispatch_rework", node: reworkNode };
  }
  const failureCode = report.failureCode ?? "cross_model_unverified";
  if (canTransitionCandidate(candidate.status, "rejected")) {
    flow.store.updateCandidateStatus(candidate.candidateId, "rejected");
  }
  flow.recordDisagreement({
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
  flow.setTaskStatus(node.taskId, "blocked", report.summary, failureCode);
  return { kind: "stopped", failureCode, reason: report.summary };
}
