import { computeBufferSha256 } from "../taskPrimitives.js";
import {
  type V02CFinishAttemptInput, type V02CWorkflowAction, type V02CVerificationCommitInput,
} from "./attemptContracts.js";
import { readFileSync } from "node:fs";
import { resolveEvidencePath } from "../../security/redaction.js";
import { canTransitionCandidate, type EvidenceInput } from "../../storage/stateTypes.js";
import { validateV02BVerificationReportContent } from "../sealedPlan/contracts.js";
import { resolveTaskPathPolicy } from "../../workspace/pathPolicy.js";
import {
  parseProjectProfileBinding, validateProfileVerificationEvidenceContent,
} from "../../verification/projectProfileVerifier.js";
import {
  classifyVerifierFailure, failureActualResults, failureObservationSignature, inspectV02CHardChecks,
  isConsecutiveNoProgress,
} from "./policies.js";
import { readJsonRecordSync } from "../v02cEvidence.js";
import type { CommitContext } from "./commitContext.js";

export function commitVerificationInTx(flow: CommitContext, input: V02CVerificationCommitInput): V02CWorkflowAction {
  const { candidate, node } = input;
  const context = flow.assertCommitContext({
    taskId: node.taskId,
    nodeId: node.nodeId,
    attemptId: input.attempt.attemptId,
    leaseToken: input.attempt.leaseToken,
    expectedNodeType: "verify",
    allowCancellingForUnconfirmed: input.report.exitConfirmed === false,
  });
  const storedCandidate = flow.store.getCandidate(candidate.candidateId);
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
  const planArtifacts = flow.latestPlanArtifacts(
    context.task.taskId,
    context.node.requirementVersion,
  );
  if (
    planArtifacts === null ||
    planArtifacts.plan.verificationPlanVersion !== node.verificationPlanVersion
  ) {
    throw new Error("Completion rejected: verify node is not bound to the latest sealed plan revision.");
  }
  flow.verifyCompletionFileOrThrow(
    input.reportRelPath,
    input.reportSha256,
    "verification report",
  );
  const parsedVerification = readJsonRecordSync(flow.evidenceBaseDir, input.reportRelPath);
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
  const actualDiff = readFileSync(resolveEvidencePath(flow.evidenceBaseDir, storedCandidate.diffPath), "utf8");
  if (computeBufferSha256(actualDiff) !== storedCandidate.diffSha256 || actualDiff !== input.diffText) {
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
    flow.verifyCompletionFileOrThrow(
      input.profileEvidenceRelPath,
      input.profileEvidenceSha256,
      "profile verification evidence",
    );
    const parsedProfile = readJsonRecordSync(flow.evidenceBaseDir, input.profileEvidenceRelPath);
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
  const finished = flow.finishAttemptInternal({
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
    flow.recordDisagreement({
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
    for (const item of flow.store.listCandidates(node.taskId)) {
      if (
        item.requirementVersion === node.requirementVersion &&
        canTransitionCandidate(item.status, "invalidated")
      ) {
        flow.store.updateCandidateStatus(item.candidateId, "invalidated");
        flow.store.appendEvent({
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
          createdAt: flow.nowIso(),
        });
      }
    }
    flow.setTaskStatus(node.taskId, "cancelled", "Programmatic verification cancelled.", "cancelled");
    return { kind: "stopped", failureCode: "cancelled", reason: "Programmatic verification was cancelled." };
  }
  if (report.status === "timed_out") {
    flow.recordDisagreement({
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
    flow.setTaskStatus(node.taskId, "failed", report.summary, "timed_out");
    return { kind: "stopped", failureCode: "timed_out", reason: report.summary };
  }
  if (!report.passed) {
    const category = classifyVerifierFailure(report.failureCode, report.status);
    if (category !== "implementation_defect") {
      flow.recordDisagreement({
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
      const usage = flow.getUsage(node.taskId);
      if (retryable && usage.safeRetryAttempts < usage.limits.maxSafeRetries) {
        flow.store.updateNode({
          nodeId: node.nodeId,
          status: "ready",
          activeAttemptId: null,
          failureCode: null,
          resultSummary: `Transient read-only verifier failure; safe retry ${String(usage.safeRetryAttempts + 1)}/${String(usage.limits.maxSafeRetries)} scheduled.`,
          updatedAt: flow.nowIso(),
        });
        const retried = flow.store.getNode(node.nodeId);
        if (retried === null) throw new Error("Failed to reload verify node for retry.");
        flow.setTaskStatus(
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
      flow.recordDisagreement({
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
      flow.setTaskStatus(node.taskId, "failed", stopReason, category);
      return { kind: "stopped", failureCode: category, reason: stopReason };
    }
  }
  if (report.passed) {
    const pathPolicy = resolveTaskPathPolicy(flow.store.getTask(node.taskId));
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
        flow.store.updateCandidateStatus(candidate.candidateId, "rejected");
      }
      const reason = `Hard check priority blocked delivery: ${failedChecks.map((item) => item.reason).join(" ")}`;
      flow.recordDisagreement({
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
      flow.setTaskStatus(node.taskId, "blocked", reason, "hard_check_violation");
      return { kind: "stopped", failureCode: "hard_check_violation", reason };
    }
    const reviewNode = flow.dispatchReview({
      taskId: node.taskId,
      requirementVersion: node.requirementVersion,
      candidate,
      planVersion: report.verificationPlanVersion,
    });
    flow.setTaskStatus(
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
  const observation = flow.store.insertV02CFailureObservation({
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
    createdAt: flow.nowIso(),
  });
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
    reason: `Programmatic cases found implementation defect on [${criteriaIds.join(", ")}]; minimal actual results are attached for controlled rework.`,
    criterionIds: criteriaIds,
    evidenceRefs,
    failureSignature: signature,
    nextAction: "rework_developer_if_progress_and_quota_allow",
  });
  const observations = flow.store.listV02CFailureObservations(node.taskId, node.requirementVersion);
  if (isConsecutiveNoProgress(observations, observation)) {
    const reason = `Two consecutive developer rounds (r${String(observation.developerRound - 1)} and r${String(observation.developerRound)}) reproduced the same failure criteria, category, and actual results; automatic rework stopped to prevent a loop.`;
    flow.recordDisagreement({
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
    flow.setTaskStatus(node.taskId, "blocked", reason, "no_progress_detected");
    return { kind: "stopped", failureCode: "no_progress_detected", reason };
  }
  const usage = flow.getUsage(node.taskId);
  if (usage.developerReworkRounds >= usage.limits.maxReworkRounds) {
    const reason = `Developer rework limit reached (${String(usage.developerReworkRounds)}/${String(usage.limits.maxReworkRounds)}); no further developer round is dispatched.`;
    flow.recordDisagreement({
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
    flow.setTaskStatus(node.taskId, "blocked", reason, "execution_limit_exceeded");
    return { kind: "stopped", failureCode: "execution_limit_exceeded", reason };
  }
  const nextRound = candidate.round + 1;
  const reworkNode = flow.dispatchDevelop({
    taskId: node.taskId,
    requirementVersion: node.requirementVersion,
    round: nextRound,
    previousVerifyNode: finished.node,
  });
  flow.setTaskStatus(
    node.taskId,
    "running",
    `Candidate ${candidate.candidateId} failed [${criteriaIds.join(", ")}] with objective defect evidence; rework round ${String(nextRound)} dispatched.`,
    null,
  );
  return { kind: "dispatch_rework", node: reworkNode };
}
