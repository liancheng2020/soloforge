import type {
  EventProcessingResult, ExecutionNodeRecord, TaskRecord, ExecutionAttemptRecord, EvidenceInput,
} from "../storage/stateTypes.js";
import {
  validateV02BDesignReportContent, validateV02BDeveloperReportContent,
  validateV02BReviewReportContent, validateV02BSealedTestPlanContent,
  validateV02BVerificationReportContent,
} from "./sealedPlan/contracts.js";
import type { V02BMinimalFailureHandoff } from "../verification/planVerifier.js";
import type { SubmitCompletionInput, SubmitCompletionResult } from "./taskContracts.js";
import {
  readEvidenceJsonRecordSync, validateDesignReportContent, validateDeveloperReportContent,
  isFourRoleV02BWorkflow, validateVerificationReportContent, validateReviewReportContent,
} from "./reportValidation.js";
import { TaskEvidenceAudit } from "./evidenceAudit.js";

interface ValidatedCompletion {
  readonly evidenceInputs: readonly EvidenceInput[];
  readonly isDiagnosticBlockedDispatch: boolean;
  readonly isExternalAttempt: boolean;
  readonly handoff: V02BMinimalFailureHandoff | null;
}

// Called inside the completion transaction, before any lease or node transition.
export function validateCompletion(
  audit: TaskEvidenceAudit,
  input: SubmitCompletionInput,
  task: TaskRecord,
  node: ExecutionNodeRecord,
  attempt: ExecutionAttemptRecord,
  rejectAndLog: (result: EventProcessingResult, code: string, reason: string) => SubmitCompletionResult,
): ValidatedCompletion | SubmitCompletionResult {
  const taskEvidenceDir = audit.resolveTaskEvidenceDir(task);
  const isExternalAttempt = attempt.executionMode !== "programmatic";
  const isDiagnosticBlockedDispatch =
    node.nodeType === "develop" &&
    input.outcome === "blocked" &&
    input.allowDiagnosticDispatchOnBlocked === true;

  // P1-5 / P1-C: Strictly validate artifact sealing and process exit confirmation BEFORE any state mutation.
  if (input.outcome === "completed") {
    if (input.artifactSealed === false) {
      return rejectAndLog(
        "rejected_evidence_invalid",
        "unsealed_attempt_artifact",
        `Cannot accept outcome=completed for node ${node.nodeKey} when artifactSealed=false; unsealed artifacts cannot seal candidates or dispatch successors.`,
      );
    }
    if (input.telemetry?.exitConfirmed === false) {
      return rejectAndLog(
        "rejected_evidence_invalid",
        "exit_unconfirmed",
        `Cannot accept outcome=completed for node ${node.nodeKey} when telemetry.exitConfirmed=false.`,
      );
    }
    if (isExternalAttempt && input.telemetry?.exitConfirmed !== true) {
      return rejectAndLog(
        "rejected_evidence_invalid",
        "unknown_process_state",
        `External execution attempt ${attempt.attemptId} (${attempt.executionMode}) cannot complete with unknown process exit status (telemetry.exitConfirmed must be true).`,
      );
    }
  } else if (isDiagnosticBlockedDispatch) {
    if (input.artifactSealed !== true) {
      return rejectAndLog(
        "rejected_evidence_invalid",
        "unsealed_attempt_artifact",
        `Cannot seal candidate or dispatch diagnostic review for blocked node ${node.nodeKey} unless artifactSealed=true (got ${String(input.artifactSealed)}).`,
      );
    }
    if (input.telemetry?.exitConfirmed === false) {
      return rejectAndLog(
        "rejected_evidence_invalid",
        "exit_unconfirmed",
        `Cannot seal candidate or dispatch diagnostic review for blocked node ${node.nodeKey} when telemetry.exitConfirmed=false.`,
      );
    }
    if (isExternalAttempt && input.telemetry?.exitConfirmed !== true) {
      return rejectAndLog(
        "rejected_evidence_invalid",
        "unknown_process_state",
        `External blocked attempt ${attempt.attemptId} (${attempt.executionMode}) cannot seal candidate or dispatch diagnostic review with unknown process exit status (telemetry.exitConfirmed must be true).`,
      );
    }
  } else if (
    input.outcome === "cancelled" &&
    isExternalAttempt &&
    input.telemetry?.exitConfirmed === false
  ) {
    return rejectAndLog(
      "rejected_evidence_invalid",
      "exit_unconfirmed",
      `Cannot finalize cancelled outcome for external attempt ${attempt.attemptId} when telemetry.exitConfirmed=false; report unconfirmed_exit instead.`,
    );
  }

  const evidenceInputs = input.evidences ?? [];
  const shouldVerifyEvidence = input.outcome === "completed" || isDiagnosticBlockedDispatch;

  if (shouldVerifyEvidence) {
    if (evidenceInputs.length === 0) {
      return rejectAndLog(
        "rejected_evidence_invalid",
        "evidence_missing",
        `Completion of node ${node.nodeKey} requires at least one verified evidence artifact.`,
      );
    }
    for (const evInput of evidenceInputs) {
      const evReqVer = evInput.requirementVersion ?? input.requirementVersion;
      if (evReqVer !== node.requirementVersion) {
        return rejectAndLog(
          "rejected_evidence_invalid",
          "evidence_version_mismatch",
          `Evidence ${evInput.evidenceType} targets requirement v${String(evReqVer)}, expected v${String(node.requirementVersion)}.`,
        );
      }
      const diskCheck = audit.verifyEvidenceFileOnDisk(
        "pending",
        evInput.evidenceType,
        evInput.filePath,
        evInput.contentSha256,
        taskEvidenceDir,
      );
      if (!diskCheck.valid) {
        return rejectAndLog(
          "rejected_evidence_invalid",
          diskCheck.exists ? "evidence_digest_mismatch" : "evidence_missing",
          diskCheck.reason,
        );
      }
    }
  }

  const reqVersionRecordForCheck = audit.store.getRequirementVersion(
    task.taskId,
    node.requirementVersion,
  );
  let v02bExpectedReworkHandoff: V02BMinimalFailureHandoff | null = null;
  let handoff: V02BMinimalFailureHandoff | null = null;

  // P1-1 / P1-C: Strictly validate ACTUAL evidence file contents on disk (never trust caller summary/metadata alone).
  if (input.outcome === "completed") {
    if (node.nodeType === "design") {
      if (
        input.frozenDesign === undefined ||
        input.frozenDesign.requirementSummary.trim().length === 0 ||
        input.frozenDesign.acceptanceCriteria.length === 0
      ) {
        return rejectAndLog(
          "rejected_evidence_invalid",
          "missing_acceptance_criteria",
          "Design node completion requires non-empty frozen requirementSummary and acceptanceCriteria.",
        );
      }
      const designEv = evidenceInputs.find(
        (e) =>
          e.evidenceType === "design_report" &&
          e.filePath === input.frozenDesign!.sourceReportPath,
      );
      if (designEv === undefined) {
        return rejectAndLog(
          "rejected_evidence_invalid",
          "evidence_missing",
          `Design node completion requires design_report evidence matching sourceReportPath (${input.frozenDesign.sourceReportPath}).`,
        );
      }
      const parsedDesign = readEvidenceJsonRecordSync(taskEvidenceDir, designEv.filePath);
      if (!parsedDesign.ok) {
        return rejectAndLog(
          "rejected_evidence_invalid",
          parsedDesign.failureCode,
          parsedDesign.reason,
        );
      }
      const designContentCheck = validateDesignReportContent(
        parsedDesign.record,
        input.frozenDesign,
      );
      if (!designContentCheck.ok) {
        return rejectAndLog(
          "rejected_evidence_invalid",
          designContentCheck.failureCode,
          designContentCheck.reason,
        );
      }
      if (isFourRoleV02BWorkflow(task.workflowMode)) {
        const strictDesignCheck = validateV02BDesignReportContent(parsedDesign.record, {
          taskId: task.taskId,
          requirementVersion: node.requirementVersion,
          baselineRef: task.baselineRef,
          rawRequirement: reqVersionRecordForCheck?.rawRequirement ?? "",
          requirementSummary: input.frozenDesign.requirementSummary,
          acceptanceCriteria: input.frozenDesign.acceptanceCriteria,
          sourceDesignId: input.frozenDesign.sourceDesignId,
        });
        if (!strictDesignCheck.ok) {
          return rejectAndLog(
            "rejected_evidence_invalid",
            strictDesignCheck.failureCode,
            strictDesignCheck.reason,
          );
        }
      }
    } else if (node.nodeType === "develop") {
      if (input.sealedCandidate === undefined) {
        return rejectAndLog(
          "rejected_evidence_invalid",
          "evidence_missing",
          "Develop node completion requires a sealedCandidate payload.",
        );
      }
      const diffCheck = audit.verifyEvidenceFileOnDisk(
        "candidate-diff",
        "candidate_diff",
        input.sealedCandidate.diffPath,
        input.sealedCandidate.diffSha256,
        taskEvidenceDir,
      );
      if (!diffCheck.valid) {
        return rejectAndLog(
          "rejected_evidence_invalid",
          diffCheck.exists ? "evidence_digest_mismatch" : "evidence_missing",
          diffCheck.reason,
        );
      }
      const devRepEv = evidenceInputs.find(
        (e) =>
          e.evidenceType === "developer_report" &&
          e.filePath === input.sealedCandidate!.reportPath,
      );
      if (devRepEv === undefined) {
        return rejectAndLog(
          "rejected_evidence_invalid",
          "evidence_missing",
          `Develop node completion requires developer_report evidence matching reportPath (${input.sealedCandidate.reportPath}).`,
        );
      }
      const parsedDev = readEvidenceJsonRecordSync(taskEvidenceDir, devRepEv.filePath);
      if (!parsedDev.ok) {
        return rejectAndLog(
          "rejected_evidence_invalid",
          parsedDev.failureCode,
          parsedDev.reason,
        );
      }
      const devContentCheck = validateDeveloperReportContent(
        parsedDev.record,
        input.sealedCandidate,
        reqVersionRecordForCheck,
        true,
      );
      if (!devContentCheck.ok) {
        return rejectAndLog(
          "rejected_evidence_invalid",
          devContentCheck.failureCode,
          devContentCheck.reason,
        );
      }
      if (isFourRoleV02BWorkflow(task.workflowMode)) {
        if (node.round > 1) {
          const reworkRes = audit.resolveV02BReworkHandoff(task.taskId, node);
          if (!reworkRes.ok) {
            return rejectAndLog(
              "rejected_evidence_invalid",
              reworkRes.failureCode,
              reworkRes.reason,
            );
          }
          v02bExpectedReworkHandoff = reworkRes.handoff;
        }
        if (
          reqVersionRecordForCheck === null ||
          reqVersionRecordForCheck.sourceDesignId === null
        ) {
          return rejectAndLog(
            "rejected_evidence_invalid",
            "evidence_version_mismatch",
            "V02-B developer report cannot be validated without a frozen sourceDesignId.",
          );
        }
        const strictDevCheck = validateV02BDeveloperReportContent(parsedDev.record, {
          taskId: task.taskId,
          requirementVersion: node.requirementVersion,
          round: node.round,
          baselineRef: task.baselineRef,
          frozenDesignId: reqVersionRecordForCheck.sourceDesignId,
          sourceRunId: input.sealedCandidate.sourceRunId,
          diffPath: input.sealedCandidate.diffPath,
          diffSha256: input.sealedCandidate.diffSha256,
          snapshotSha256: input.sealedCandidate.snapshotSha256,
          changedFiles: input.sealedCandidate.changedFiles,
          expectedReworkHandoff: v02bExpectedReworkHandoff,
        });
        if (!strictDevCheck.ok) {
          return rejectAndLog(
            "rejected_evidence_invalid",
            strictDevCheck.failureCode,
            strictDevCheck.reason,
          );
        }
      }
    } else if (node.nodeType === "test_plan") {
      if (
        input.testPlan === undefined ||
        input.testPlan.verificationPlanVersion.trim().length === 0
      ) {
        return rejectAndLog(
          "rejected_evidence_invalid",
          "evidence_version_mismatch",
          "Test plan node completion requires a non-empty verificationPlanVersion.",
        );
      }
      const tpEvs = evidenceInputs.filter((e) => e.evidenceType === "test_plan");
      if (tpEvs.length === 0 || (isFourRoleV02BWorkflow(task.workflowMode) && tpEvs.length !== 1)) {
        return rejectAndLog(
          "rejected_evidence_invalid",
          "evidence_missing",
          "Test plan node completion requires a test_plan evidence artifact.",
        );
      }
      const tpEv = tpEvs[0]!;
      const parsedTp = readEvidenceJsonRecordSync(taskEvidenceDir, tpEv.filePath);
      if (!parsedTp.ok) {
        return rejectAndLog(
          "rejected_evidence_invalid",
          parsedTp.failureCode,
          parsedTp.reason,
        );
      }
      const rawPlanVer = parsedTp.record["verificationPlanVersion"];
      if (
        typeof rawPlanVer === "string" &&
        rawPlanVer !== input.testPlan.verificationPlanVersion
      ) {
        return rejectAndLog(
          "rejected_evidence_invalid",
          "evidence_version_mismatch",
          `Test plan artifact verificationPlanVersion (${rawPlanVer}) does not match submitted plan (${input.testPlan.verificationPlanVersion}).`,
        );
      }
      if (isFourRoleV02BWorkflow(task.workflowMode)) {
        if (
          reqVersionRecordForCheck === null ||
          reqVersionRecordForCheck.status !== "frozen" ||
          reqVersionRecordForCheck.requirementDigest === null
        ) {
          return rejectAndLog(
            "rejected_evidence_invalid",
            "evidence_version_mismatch",
            "V02-B test plan requires a frozen requirement digest.",
          );
        }
        const casesEvs = evidenceInputs.filter((e) => e.evidenceType === "independent_cases");
        if (casesEvs.length !== 1) {
          return rejectAndLog(
            "rejected_evidence_invalid",
            "evidence_missing",
            "V02-B test plan completion requires exactly one independent_cases evidence artifact.",
          );
        }
        const casesEv = casesEvs[0]!;
        const strictPlanCheck = validateV02BSealedTestPlanContent(parsedTp.record, {
          taskId: task.taskId,
          requirementVersion: node.requirementVersion,
          requirementDigest: reqVersionRecordForCheck.requirementDigest,
          baselineRef: task.baselineRef,
          expectedPlanVersion: input.testPlan.verificationPlanVersion,
          expectedCriteriaIds: reqVersionRecordForCheck.acceptanceCriteria.map((item) => item.id.trim()),
        });
        if (!strictPlanCheck.ok || strictPlanCheck.plan === undefined) {
          return rejectAndLog(
            "rejected_evidence_invalid",
            strictPlanCheck.ok ? "candidate_evidence_mismatch" : strictPlanCheck.failureCode,
            strictPlanCheck.ok ? "Sealed test plan validation returned no plan." : strictPlanCheck.reason,
          );
        }
        const sealedPlan = strictPlanCheck.plan;
        if (
          tpEv.verificationPlanVersion !== sealedPlan.verificationPlanVersion ||
          casesEv.verificationPlanVersion !== sealedPlan.verificationPlanVersion ||
          casesEv.filePath !== sealedPlan.casesScriptPath ||
          casesEv.contentSha256 !== sealedPlan.casesSha256
        ) {
          return rejectAndLog(
            "rejected_evidence_invalid",
            "candidate_evidence_mismatch",
            "V02-B test plan/independent_cases evidence is not bound to the sealed plan version and hashes.",
          );
        }
      }
    } else if (node.nodeType === "verify") {
      const vo = input.verificationOutcome;
      if (vo === undefined) {
        return rejectAndLog(
          "rejected_evidence_invalid",
          "evidence_missing",
          "Verify node completion requires verificationOutcome binding candidate & plan version.",
        );
      }
      if (
        node.candidateId !== vo.candidateId ||
        node.candidateDigest !== vo.candidateDigest
      ) {
        return rejectAndLog(
          "rejected_evidence_invalid",
          "candidate_digest_mismatch",
          `Verify outcome candidate (${vo.candidateId}/${vo.candidateDigest.slice(0, 12)}) does not match node binding (${String(node.candidateId)}/${String(node.candidateDigest?.slice(0, 12))}).`,
        );
      }
      if (node.verificationPlanVersion !== vo.verificationPlanVersion) {
        return rejectAndLog(
          "rejected_evidence_invalid",
          "evidence_version_mismatch",
          `Verify outcome plan version (${vo.verificationPlanVersion}) does not match node binding (${String(node.verificationPlanVersion)}).`,
        );
      }
      const upstreamCheck = audit.verifyCandidateUpstreamEvidenceIntegrity(task.taskId, vo.candidateId);
      if (!upstreamCheck.ok) {
        return rejectAndLog(
          "rejected_evidence_invalid",
          upstreamCheck.failureCode,
          upstreamCheck.reason,
        );
      }
      const verifyCand = audit.store.getCandidate(vo.candidateId);
      if (verifyCand === null) {
        return rejectAndLog(
          "rejected_evidence_invalid",
          "candidate_digest_mismatch",
          `Candidate ${vo.candidateId} not found.`,
        );
      }
      const verEvs = evidenceInputs.filter((e) => e.evidenceType === "verification_report");
      if (verEvs.length === 0 || (isFourRoleV02BWorkflow(task.workflowMode) && verEvs.length !== 1)) {
        return rejectAndLog(
          "rejected_evidence_invalid",
          "evidence_missing",
          "Verify node completion requires a verification_report evidence artifact.",
        );
      }
      const verEv = verEvs[0]!;
      const parsedVer = readEvidenceJsonRecordSync(taskEvidenceDir, verEv.filePath);
      if (!parsedVer.ok) {
        return rejectAndLog(
          "rejected_evidence_invalid",
          parsedVer.failureCode,
          parsedVer.reason,
        );
      }
      if (isFourRoleV02BWorkflow(task.workflowMode)) {
        if (
          verEv.candidateId !== verifyCand.candidateId ||
          verEv.candidateDigest !== verifyCand.candidateDigest ||
          verEv.requirementVersion !== node.requirementVersion ||
          verEv.verificationPlanVersion !== node.verificationPlanVersion
        ) {
          return rejectAndLog(
            "rejected_evidence_invalid",
            "candidate_evidence_mismatch",
            "V02-B verification evidence input is not explicitly bound to the candidate, requirement, and plan version.",
          );
        }
        const planRes = audit.getV02BValidatedPlan(
          task.taskId,
          node.requirementVersion,
          node.verificationPlanVersion,
        );
        if (!planRes.ok) {
          return rejectAndLog("rejected_evidence_invalid", planRes.failureCode, planRes.reason);
        }
        const strictVerCheck = validateV02BVerificationReportContent(parsedVer.record, {
          taskId: task.taskId,
          candidate: verifyCand,
          plan: planRes.plan,
          expectedReqVersion: node.requirementVersion,
          expectedNodeId: node.nodeId,
          expectedAttemptId: attempt.attemptId,
          expectedReportPath: verEv.filePath,
          expectedTestPlanPath: planRes.testPlanEvidence.filePath,
          expectedTestPlanSha256: planRes.testPlanEvidence.contentSha256,
          expectedPassed: vo.passed,
        });
        if (!strictVerCheck.ok || strictVerCheck.report === undefined) {
          return rejectAndLog(
            "rejected_evidence_invalid",
            strictVerCheck.ok ? "candidate_evidence_mismatch" : strictVerCheck.failureCode,
            strictVerCheck.ok ? "Strict verification validation returned no report." : strictVerCheck.reason,
          );
        }
        handoff = strictVerCheck.handoff ?? null;
      } else {
        const verContentCheck = validateVerificationReportContent(parsedVer.record, {
          candidate: verifyCand,
          expectedPlanVersion: node.verificationPlanVersion,
          expectedReqVersion: node.requirementVersion,
          claimedPassed: vo.passed,
          requireNonZeroTests: false,
        });
        if (!verContentCheck.ok) {
          return rejectAndLog(
            "rejected_evidence_invalid",
            verContentCheck.failureCode,
            verContentCheck.reason,
          );
        }
      }
    } else if (node.nodeType === "review") {
      const ro = input.reviewOutcome;
      if (ro === undefined) {
        return rejectAndLog(
          "rejected_evidence_invalid",
          "evidence_missing",
          "Review node completion requires reviewOutcome binding candidate digest.",
        );
      }
      if (
        node.candidateId !== ro.candidateId ||
        node.candidateDigest !== ro.candidateDigest
      ) {
        return rejectAndLog(
          "rejected_evidence_invalid",
          "candidate_digest_mismatch",
          `Review outcome candidate (${ro.candidateId}/${ro.candidateDigest.slice(0, 12)}) does not match node binding (${String(node.candidateId)}/${String(node.candidateDigest?.slice(0, 12))}).`,
        );
      }
      if (
        ro.verificationPlanVersion !== undefined &&
        node.verificationPlanVersion !== null &&
        ro.verificationPlanVersion !== node.verificationPlanVersion
      ) {
        return rejectAndLog(
          "rejected_evidence_invalid",
          "evidence_version_mismatch",
          `Review outcome plan version (${ro.verificationPlanVersion}) does not match node binding (${node.verificationPlanVersion}).`,
        );
      }
      const upstreamCheck = audit.verifyCandidateUpstreamEvidenceIntegrity(task.taskId, ro.candidateId);
      if (!upstreamCheck.ok) {
        return rejectAndLog(
          "rejected_evidence_invalid",
          upstreamCheck.failureCode,
          upstreamCheck.reason,
        );
      }
      const reviewCand = audit.store.getCandidate(ro.candidateId);
      if (reviewCand === null) {
        return rejectAndLog(
          "rejected_evidence_invalid",
          "candidate_digest_mismatch",
          `Candidate ${ro.candidateId} not found.`,
        );
      }
      const revEvs = evidenceInputs.filter((e) => e.evidenceType === "review_report");
      if (revEvs.length === 0 || (isFourRoleV02BWorkflow(task.workflowMode) && revEvs.length !== 1)) {
        return rejectAndLog(
          "rejected_evidence_invalid",
          "evidence_missing",
          "Review node completion requires a review_report evidence artifact on disk.",
        );
      }
      const revEv = revEvs[0]!;
      const parsedRev = readEvidenceJsonRecordSync(taskEvidenceDir, revEv.filePath);
      if (!parsedRev.ok) {
        return rejectAndLog(
          "rejected_evidence_invalid",
          parsedRev.failureCode,
          parsedRev.reason,
        );
      }
      if (isFourRoleV02BWorkflow(task.workflowMode)) {
        if (
          reqVersionRecordForCheck === null ||
          reqVersionRecordForCheck.status !== "frozen" ||
          reqVersionRecordForCheck.sourceDesignId === null ||
          node.verificationPlanVersion === null ||
          revEv.candidateId !== reviewCand.candidateId ||
          revEv.candidateDigest !== reviewCand.candidateDigest ||
          revEv.requirementVersion !== node.requirementVersion ||
          revEv.verificationPlanVersion !== node.verificationPlanVersion
        ) {
          return rejectAndLog(
            "rejected_evidence_invalid",
            "candidate_evidence_mismatch",
            "V02-B review evidence input is not explicitly bound to the candidate, frozen requirement, and plan version.",
          );
        }
        const planRes = audit.getV02BValidatedPlan(
          task.taskId,
          node.requirementVersion,
          node.verificationPlanVersion,
        );
        if (!planRes.ok) {
          return rejectAndLog("rejected_evidence_invalid", planRes.failureCode, planRes.reason);
        }
        const bundle = audit.getV02BValidatedCandidateBundle(task.taskId, reviewCand);
        if (!bundle.ok) {
          return rejectAndLog("rejected_evidence_invalid", bundle.failureCode, bundle.reason);
        }
        const verifyNode = audit.store
          .listNodes(task.taskId)
          .find(
            (n) =>
              n.nodeType === "verify" &&
              n.status === "completed" &&
              n.candidateId === reviewCand.candidateId &&
              n.candidateDigest === reviewCand.candidateDigest &&
              n.requirementVersion === node.requirementVersion &&
              n.round === node.round &&
              n.verificationPlanVersion === node.verificationPlanVersion,
          );
        if (verifyNode === undefined) {
          return rejectAndLog(
            "rejected_evidence_invalid",
            "candidate_not_authorized",
            `Review node ${node.nodeId} has no matching completed verify node for ${reviewCand.candidateId}.`,
          );
        }
        const verifyAttempt = audit.getV02BCompletedAttempt(task.taskId, verifyNode);
        if (!verifyAttempt.ok) {
          return rejectAndLog("rejected_evidence_invalid", verifyAttempt.failureCode, verifyAttempt.reason);
        }
        const boundVerifyEvs = audit.store
          .listEvidences(task.taskId)
          .filter(
            (ev) =>
              ev.valid &&
              ev.evidenceType === "verification_report" &&
              ev.nodeId === verifyNode.nodeId &&
              ev.attemptId === verifyAttempt.attempt.attemptId &&
              ev.candidateId === reviewCand.candidateId &&
              ev.candidateDigest === reviewCand.candidateDigest &&
              ev.requirementVersion === node.requirementVersion &&
              ev.verificationPlanVersion === node.verificationPlanVersion,
          );
        if (boundVerifyEvs.length !== 1) {
          return rejectAndLog(
            "rejected_evidence_invalid",
            "candidate_not_authorized",
            `Review approval for ${reviewCand.candidateId} lacks exactly one execution-bound verification report.`,
          );
        }
        const parsedBoundVerify = readEvidenceJsonRecordSync(taskEvidenceDir, boundVerifyEvs[0]!.filePath);
        if (!parsedBoundVerify.ok) {
          return rejectAndLog("rejected_evidence_invalid", parsedBoundVerify.failureCode, parsedBoundVerify.reason);
        }
        const boundVerifyCheck = validateV02BVerificationReportContent(parsedBoundVerify.record, {
          taskId: task.taskId,
          candidate: reviewCand,
          plan: planRes.plan,
          expectedReqVersion: node.requirementVersion,
          expectedNodeId: verifyNode.nodeId,
          expectedAttemptId: verifyAttempt.attempt.attemptId,
          expectedReportPath: boundVerifyEvs[0]!.filePath,
          expectedTestPlanPath: planRes.testPlanEvidence.filePath,
          expectedTestPlanSha256: planRes.testPlanEvidence.contentSha256,
          expectedPassed: true,
        });
        if (!boundVerifyCheck.ok || boundVerifyCheck.passed !== true) {
          return rejectAndLog(
            "rejected_evidence_invalid",
            boundVerifyCheck.ok ? "candidate_not_authorized" : boundVerifyCheck.failureCode,
            boundVerifyCheck.ok ? "Bound verification is not passing." : boundVerifyCheck.reason,
          );
        }
        const persistedIndependence = audit.getV02BPersistedIndependence(
          task,
          bundle.developAttempt,
          attempt,
        );
        if (!persistedIndependence.ok) {
          return rejectAndLog(
            "rejected_evidence_invalid",
            persistedIndependence.failureCode,
            persistedIndependence.reason,
          );
        }
        const strictReviewCheck = validateV02BReviewReportContent(parsedRev.record, {
          taskId: task.taskId,
          candidate: reviewCand,
          frozenReq: reqVersionRecordForCheck,
          expectedPlanVersion: planRes.plan.verificationPlanVersion,
          expectedNodeId: node.nodeId,
          expectedAttemptId: attempt.attemptId,
          expectedReportPath: revEv.filePath,
          expectedVerificationReportPath: boundVerifyEvs[0]!.filePath,
          expectedDeveloperSessionId: bundle.developerSessionId,
          expectedTesterSessionId: planRes.plan.testerSessionId,
          expectedIndependencePolicy: persistedIndependence.policy,
          actualIndependenceFacts: persistedIndependence.facts,
          claimedDeliveryEligible: ro.deliveryEligible,
        });
        if (!strictReviewCheck.ok || strictReviewCheck.deliveryEligible !== ro.deliveryEligible) {
          return rejectAndLog(
            "rejected_evidence_invalid",
            strictReviewCheck.ok ? "candidate_evidence_mismatch" : strictReviewCheck.failureCode,
            strictReviewCheck.ok
              ? "Review outcome deliveryEligible contradicts the strict report on disk."
              : strictReviewCheck.reason,
          );
        }
      } else {
        const revContentCheck = validateReviewReportContent(parsedRev.record, {
          candidate: reviewCand,
          frozenReq: reqVersionRecordForCheck,
          expectedPlanVersion: node.verificationPlanVersion,
          claimedDeliveryEligible: ro.deliveryEligible,
          requirePlanVersionMatch: false,
        });
        if (!revContentCheck.ok) {
          return rejectAndLog(
            "rejected_evidence_invalid",
            revContentCheck.failureCode,
            revContentCheck.reason,
          );
        }
      }
    }
  } else if (isDiagnosticBlockedDispatch) {
    if (input.sealedCandidate === undefined) {
      return rejectAndLog(
        "rejected_evidence_invalid",
        "evidence_missing",
        "Diagnostic blocked develop dispatch requires a sealedCandidate payload.",
      );
    }
    const diffCheck = audit.verifyEvidenceFileOnDisk(
      "candidate-diff",
      "candidate_diff",
      input.sealedCandidate.diffPath,
      input.sealedCandidate.diffSha256,
      taskEvidenceDir,
    );
    if (!diffCheck.valid) {
      return rejectAndLog(
        "rejected_evidence_invalid",
        diffCheck.exists ? "evidence_digest_mismatch" : "evidence_missing",
        diffCheck.reason,
      );
    }
    const devRepEv = evidenceInputs.find(
      (e) =>
        e.evidenceType === "developer_report" &&
        e.filePath === input.sealedCandidate!.reportPath,
    );
    if (devRepEv === undefined) {
      return rejectAndLog(
        "rejected_evidence_invalid",
        "evidence_missing",
        `Diagnostic blocked develop dispatch requires developer_report evidence matching reportPath (${input.sealedCandidate.reportPath}).`,
      );
    }
    const parsedDev = readEvidenceJsonRecordSync(taskEvidenceDir, devRepEv.filePath);
    if (!parsedDev.ok) {
      return rejectAndLog(
        "rejected_evidence_invalid",
        parsedDev.failureCode,
        parsedDev.reason,
      );
    }
    const devContentCheck = validateDeveloperReportContent(
      parsedDev.record,
      input.sealedCandidate,
      reqVersionRecordForCheck,
      false,
    );
    if (!devContentCheck.ok) {
      return rejectAndLog(
        "rejected_evidence_invalid",
        devContentCheck.failureCode,
        devContentCheck.reason,
      );
    }
  }

  return { evidenceInputs, isDiagnosticBlockedDispatch, isExternalAttempt, handoff };
}
