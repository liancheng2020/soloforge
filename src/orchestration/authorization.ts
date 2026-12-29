import type { CandidateAuthorizationResult } from "../storage/stateTypes.js";
import { V02COrchestrator } from "./fourRole/orchestrator.js";
import {
  readEvidenceJsonRecordSync, isFourRoleV02BWorkflow, validateVerificationReportContent,
  validateReviewReportContent,
} from "./reportValidation.js";
import { TaskEvidenceAudit } from "./evidenceAudit.js";

export function verifyCandidateAuthorization(
  audit: TaskEvidenceAudit,
  taskId: string,
  candidateId: string,
  options?: {
    readonly expectedRequirementVersion?: number;
    readonly expectedVerificationPlanVersion?: string;
    readonly requireReviewPass?: boolean;
    readonly requireVerificationAndReview?: boolean;
  },
): CandidateAuthorizationResult {
  const task = audit.store.getTask(taskId);
  if (task === null) {
    return {
      authorized: false,
      taskId,
      candidateId,
      candidateDigest: "",
      requirementVersion: 0,
      verificationPlanVersion: null,
      failureCode: "candidate_not_authorized",
      reason: `Task not found: ${taskId}`,
      matchedEvidenceIds: [],
    };
  }
  if (task.workflowMode === "four_role_v02c") {
    const authoritative = new V02COrchestrator(
      audit.store,
      audit.resolveTaskEvidenceDir(task),
    ).verifyCandidateAuthorization(taskId, candidateId);
    if (!authoritative.authorized) return authoritative;
    if (
      options?.expectedRequirementVersion !== undefined &&
      authoritative.requirementVersion !== options.expectedRequirementVersion
    ) {
      return {
        ...authoritative,
        authorized: false,
        failureCode: "stale_requirement_version",
        reason: `V02-C candidate belongs to requirement v${String(authoritative.requirementVersion)}, expected v${String(options.expectedRequirementVersion)}.`,
        matchedEvidenceIds: [],
      };
    }
    if (
      options?.expectedVerificationPlanVersion !== undefined &&
      authoritative.verificationPlanVersion !== options.expectedVerificationPlanVersion
    ) {
      return {
        ...authoritative,
        authorized: false,
        failureCode: "evidence_version_mismatch",
        reason: `V02-C candidate is authorized under plan ${String(authoritative.verificationPlanVersion)}, not expected ${options.expectedVerificationPlanVersion}.`,
        matchedEvidenceIds: [],
      };
    }
    return authoritative;
  }
  const candidate = audit.store.getCandidate(candidateId);
  if (candidate === null || candidate.taskId !== taskId) {
    return {
      authorized: false,
      taskId,
      candidateId,
      candidateDigest: "",
      requirementVersion: task.currentRequirementVersion,
      verificationPlanVersion: null,
      failureCode: task.status === "cancelled" || task.status === "cancelling" ? "task_cancelled" : "candidate_not_authorized",
      reason:
        task.status === "cancelled" || task.status === "cancelling"
          ? `Task ${taskId} is ${task.status}; candidate authorization is revoked.`
          : `Candidate ${candidateId} not found on task ${taskId}.`,
      matchedEvidenceIds: [],
    };
  }
  if (task.status === "cancelled" || task.status === "cancelling") {
    return {
      authorized: false,
      taskId,
      candidateId,
      candidateDigest: candidate.candidateDigest,
      requirementVersion: candidate.requirementVersion,
      verificationPlanVersion: null,
      failureCode: "task_cancelled",
      reason: `Task ${taskId} is ${task.status}; candidate ${candidateId} authorization is revoked (historical evidence remains preserved).`,
      matchedEvidenceIds: [],
    };
  }
  const targetReqVersion = options?.expectedRequirementVersion ?? task.currentRequirementVersion;
  if (candidate.requirementVersion !== targetReqVersion) {
    return {
      authorized: false,
      taskId,
      candidateId,
      candidateDigest: candidate.candidateDigest,
      requirementVersion: candidate.requirementVersion,
      verificationPlanVersion: null,
      failureCode: "stale_requirement_version",
      reason: `Candidate ${candidateId} belongs to requirement v${String(candidate.requirementVersion)}, expected v${String(targetReqVersion)}.`,
      matchedEvidenceIds: [],
    };
  }
  if (candidate.status === "invalidated" || candidate.status === "superseded" || candidate.status === "rejected") {
    return {
      authorized: false,
      taskId,
      candidateId,
      candidateDigest: candidate.candidateDigest,
      requirementVersion: candidate.requirementVersion,
      verificationPlanVersion: null,
      failureCode: "candidate_not_authorized",
      reason: `Candidate ${candidateId} status is "${candidate.status}" and cannot be authorized.`,
      matchedEvidenceIds: [],
    };
  }

  if (isFourRoleV02BWorkflow(task.workflowMode)) {
    const deny = (failureCode: string, reason: string, planVersion: string | null = null): CandidateAuthorizationResult => ({
      authorized: false,
      taskId,
      candidateId,
      candidateDigest: candidate.candidateDigest,
      requirementVersion: candidate.requirementVersion,
      verificationPlanVersion: planVersion,
      failureCode,
      reason,
      matchedEvidenceIds: [],
    });
    if (task.status !== "ready_for_delivery" && task.status !== "completed") {
      return deny(
        "candidate_not_authorized",
        `Task ${taskId} status is "${task.status}"; V02-B delivery authorization requires ready_for_delivery/completed.`,
      );
    }
    if (candidate.status !== "verified") {
      return deny(
        "candidate_not_authorized",
        `Candidate ${candidateId} status is "${candidate.status}"; V02-B delivery authorization requires verified.`,
      );
    }
    const result = audit.auditV02BEvidenceIntegrity(taskId);
    if (!result.ok) {
      return deny(result.failureCode ?? "candidate_not_authorized", result.reason);
    }
    const nodes = audit.store.listNodes(taskId);
    const evidences = audit.store.listEvidences(taskId);
    const reviewNodes = nodes.filter(
      (node) =>
        node.nodeType === "review" &&
        node.status === "completed" &&
        node.requirementVersion === targetReqVersion &&
        node.candidateId === candidate.candidateId &&
        node.candidateDigest === candidate.candidateDigest &&
        node.verificationPlanVersion !== null &&
        (options?.expectedVerificationPlanVersion === undefined ||
          node.verificationPlanVersion === options.expectedVerificationPlanVersion),
    );
    for (const reviewNode of reviewNodes) {
      const planVersion = reviewNode.verificationPlanVersion!;
      const verifyNode = nodes.find(
        (node) =>
          node.nodeType === "verify" &&
          node.status === "completed" &&
          node.requirementVersion === targetReqVersion &&
          node.candidateId === candidate.candidateId &&
          node.candidateDigest === candidate.candidateDigest &&
          node.round === reviewNode.round &&
          node.verificationPlanVersion === planVersion,
      );
      if (verifyNode === undefined) continue;
      const verifyAttempt = audit.getV02BCompletedAttempt(taskId, verifyNode);
      const reviewAttempt = audit.getV02BCompletedAttempt(taskId, reviewNode);
      if (!verifyAttempt.ok || !reviewAttempt.ok) continue;
      const verifyEvs = evidences.filter(
        (ev) =>
          ev.valid &&
          ev.evidenceType === "verification_report" &&
          ev.taskId === taskId &&
          ev.nodeId === verifyNode.nodeId &&
          ev.attemptId === verifyAttempt.attempt.attemptId &&
          ev.candidateId === candidate.candidateId &&
          ev.candidateDigest === candidate.candidateDigest &&
          ev.requirementVersion === targetReqVersion &&
          ev.verificationPlanVersion === planVersion,
      );
      const reviewEvs = evidences.filter(
        (ev) =>
          ev.valid &&
          ev.evidenceType === "review_report" &&
          ev.taskId === taskId &&
          ev.nodeId === reviewNode.nodeId &&
          ev.attemptId === reviewAttempt.attempt.attemptId &&
          ev.candidateId === candidate.candidateId &&
          ev.candidateDigest === candidate.candidateDigest &&
          ev.requirementVersion === targetReqVersion &&
          ev.verificationPlanVersion === planVersion,
      );
      if (verifyEvs.length !== 1 || reviewEvs.length !== 1) continue;
      return {
        authorized: true,
        taskId,
        candidateId,
        candidateDigest: candidate.candidateDigest,
        requirementVersion: candidate.requirementVersion,
        verificationPlanVersion: planVersion,
        failureCode: null,
        reason: `Candidate ${candidateId} (digest=${candidate.candidateDigest.slice(0, 12)}, plan=${planVersion}) is authorized by its completed verify attempt ${verifyAttempt.attempt.attemptId} and completed fresh-session review attempt ${reviewAttempt.attempt.attemptId}, with all required evidence re-validated on disk.`,
        matchedEvidenceIds: [verifyEvs[0]!.evidenceId, reviewEvs[0]!.evidenceId],
      };
    }
    return deny(
      "candidate_not_authorized",
      `Candidate ${candidateId} has no matching completed verify attempt and completed fresh-session review attempt for the same plan.`,
    );
  }

  const upstreamIntegrity = audit.verifyCandidateUpstreamEvidenceIntegrity(taskId, candidateId);
  if (!upstreamIntegrity.ok) {
    return {
      authorized: false,
      taskId,
      candidateId,
      candidateDigest: candidate.candidateDigest,
      requirementVersion: candidate.requirementVersion,
      verificationPlanVersion: null,
      failureCode: upstreamIntegrity.failureCode,
      reason: upstreamIntegrity.reason,
      matchedEvidenceIds: [],
    };
  }

  const requireBoth =
    options?.requireVerificationAndReview === true || task.workflowMode === "four_role_v02b";
  const frozenReq = audit.store.getRequirementVersion(taskId, targetReqVersion);
  const allEvidences = audit.store.listEvidences(taskId);
  const candidateAuthEvidences = allEvidences.filter((ev) => {
    if (!ev.valid) {
      return false;
    }
    if (ev.candidateId !== candidate.candidateId) {
      return false;
    }
    if (ev.candidateDigest !== candidate.candidateDigest) {
      return false;
    }
    if (ev.requirementVersion !== targetReqVersion) {
      return false;
    }
    if (
      options?.expectedVerificationPlanVersion !== undefined &&
      ev.verificationPlanVersion !== options.expectedVerificationPlanVersion
    ) {
      return false;
    }
    if (!requireBoth && options?.requireReviewPass === true) {
      return ev.evidenceType === "review_report";
    }
    return ev.evidenceType === "review_report" || ev.evidenceType === "verification_report";
  });

  const taskEvidenceDir = audit.resolveTaskEvidenceDir(task);
  const verifiedAuthEvidenceIds: string[] = [];
  const verifiedVerificationPlanVersions = new Map<string, string>();
  const verifiedReviewPlanVersions = new Map<string, string>();
  let verifiedPlanVersion: string | null = null;
  let lastContentFailure: { readonly code: string; readonly reason: string } | null = null;

  for (const ev of candidateAuthEvidences) {
    const check = audit.verifyEvidenceFileOnDisk(
      ev.evidenceId,
      ev.evidenceType,
      ev.filePath,
      ev.contentSha256,
      taskEvidenceDir,
    );
    if (!check.valid) {
      return {
        authorized: false,
        taskId,
        candidateId,
        candidateDigest: candidate.candidateDigest,
        requirementVersion: candidate.requirementVersion,
        verificationPlanVersion: ev.verificationPlanVersion,
        failureCode: check.exists ? "evidence_digest_mismatch" : "evidence_missing",
        reason: check.reason,
        matchedEvidenceIds: [],
      };
    }
    const parsedEv = readEvidenceJsonRecordSync(taskEvidenceDir, ev.filePath);
    if (!parsedEv.ok) {
      lastContentFailure = { code: parsedEv.failureCode, reason: parsedEv.reason };
      continue;
    }
    if (ev.evidenceType === "review_report") {
      const revCheck = validateReviewReportContent(parsedEv.record, {
        candidate,
        frozenReq,
        expectedPlanVersion: options?.expectedVerificationPlanVersion ?? ev.verificationPlanVersion,
        claimedDeliveryEligible: true,
        requirePlanVersionMatch: requireBoth,
      });
      if (revCheck.ok && revCheck.deliveryEligible === true) {
        verifiedAuthEvidenceIds.push(ev.evidenceId);
        verifiedPlanVersion ??= ev.verificationPlanVersion;
        if (ev.verificationPlanVersion !== null) {
          verifiedReviewPlanVersions.set(ev.verificationPlanVersion, ev.evidenceId);
        }
      } else if (!revCheck.ok) {
        lastContentFailure = { code: revCheck.failureCode, reason: revCheck.reason };
      }
    } else if (ev.evidenceType === "verification_report") {
      const verCheck = validateVerificationReportContent(parsedEv.record, {
        candidate,
        expectedPlanVersion: options?.expectedVerificationPlanVersion ?? ev.verificationPlanVersion,
        expectedReqVersion: targetReqVersion,
        claimedPassed: true,
        requireNonZeroTests: requireBoth,
      });
      if (verCheck.ok && verCheck.passed === true) {
        verifiedAuthEvidenceIds.push(ev.evidenceId);
        verifiedPlanVersion ??= ev.verificationPlanVersion;
        if (ev.verificationPlanVersion !== null) {
          verifiedVerificationPlanVersions.set(ev.verificationPlanVersion, ev.evidenceId);
        }
      } else if (!verCheck.ok) {
        lastContentFailure = { code: verCheck.failureCode, reason: verCheck.reason };
      }
    }
  }

  if (requireBoth) {
    let matchedPlan: string | null = null;
    let matchedIds: string[] = [];
    for (const [planVer, verId] of verifiedVerificationPlanVersions.entries()) {
      const revId = verifiedReviewPlanVersions.get(planVer);
      if (revId !== undefined) {
        matchedPlan = planVer;
        matchedIds = [verId, revId];
        break;
      }
    }
    if (matchedPlan === null) {
      return {
        authorized: false,
        taskId,
        candidateId,
        candidateDigest: candidate.candidateDigest,
        requirementVersion: candidate.requirementVersion,
        verificationPlanVersion: options?.expectedVerificationPlanVersion ?? verifiedPlanVersion,
        failureCode: lastContentFailure?.code ?? "candidate_not_authorized",
        reason:
          lastContentFailure?.reason ??
          `Candidate ${candidateId} requires BOTH a passing verification_report and an independent passing review_report bound to the same requirementVersion (v${String(targetReqVersion)}), candidateDigest (${candidate.candidateDigest.slice(0, 12)}), round (${String(candidate.round)}), and verificationPlanVersion.`,
        matchedEvidenceIds: [],
      };
    }
    return {
      authorized: true,
      taskId,
      candidateId,
      candidateDigest: candidate.candidateDigest,
      requirementVersion: candidate.requirementVersion,
      verificationPlanVersion: matchedPlan,
      failureCode: null,
      reason: `Candidate ${candidateId} (digest=${candidate.candidateDigest.slice(0, 12)}, plan=${matchedPlan}) is authorized by paired verification_report + review_report evidence.`,
      matchedEvidenceIds: matchedIds,
    };
  }

  if (verifiedAuthEvidenceIds.length === 0) {
    return {
      authorized: false,
      taskId,
      candidateId,
      candidateDigest: candidate.candidateDigest,
      requirementVersion: candidate.requirementVersion,
      verificationPlanVersion: options?.expectedVerificationPlanVersion ?? null,
      failureCode: lastContentFailure?.code ?? "candidate_not_authorized",
      reason:
        lastContentFailure?.reason ??
        `No valid passing verification/review evidence on disk matches candidate ${candidateId} (digest=${candidate.candidateDigest.slice(0, 12)}, req=v${String(targetReqVersion)}); pass records from other candidates cannot authorize this candidate.`,
      matchedEvidenceIds: [],
    };
  }

  return {
    authorized: true,
    taskId,
    candidateId,
    candidateDigest: candidate.candidateDigest,
    requirementVersion: candidate.requirementVersion,
    verificationPlanVersion: verifiedPlanVersion,
    failureCode: null,
    reason: `Candidate ${candidateId} (digest=${candidate.candidateDigest.slice(0, 12)}) is authorized by ${String(verifiedAuthEvidenceIds.length)} content-verified evidence record(s).`,
    matchedEvidenceIds: verifiedAuthEvidenceIds,
  };
}
