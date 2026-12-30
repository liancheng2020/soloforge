import { changedTestScope, readTestScopeReview } from "../../verification/testScope.js";
import { computeBufferSha256, makeId } from "../taskPrimitives.js";
import { parseReview, participantHistory, RoleFailure } from "../../roles/executor.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { evaluateCrossModelIndependence } from "../../roles/crossModelIndependence.js";
import { toRelativeEvidencePath } from "../../security/redaction.js";
import { CURRENT_CANDIDATE_DIGEST_VERSION } from "../../roles/reviewRunner.js";
import { buildMockParticipantSummary, type V02BDeveloperReport, type V02BReviewReport } from "../sealedPlan/runner.js";
import type { V02BVerificationReport } from "../../verification/planVerifier.js";
import { buildV02CAmbiguityOptions, sortEvidenceByExecutionOrder } from "./policies.js";
import type { V02CRunResult } from "./types.js";
import { isRecord } from "../../types.js";
import { validateProfileVerificationEvidenceContent, type ProjectProfileReview } from "../../verification/projectProfileVerifier.js";
import { isolatedScenario } from "../../scenarios/isolated.js";

import { assertSupervisedAuthorization, type StageContext } from "./stageContext.js";

export async function reviewStage({
  node, timeoutIfPlannedExceeds, attempt, startedClockMs, plannedMs, availableMs, store,
  orchestrator, activeTaskId, reportEvidenceBaseDir, runtime, supervisedRoleProvider,
  effectiveResolvedDecisions, projectProfileBinding, runRole, clock, stageCommitTelemetry,
  effectiveScenario, effectiveFaults, hasResolvedDecisionForIssue, taskBefore,
  recordSupervisedFakeCliParticipant, supervisedRun, activeProfileRoleProvider,
  effectiveIndependencePolicy, isolatedProjectConfig, source, assertNotCancelled, settleStage,
  resolveIsolatedStageMeta, options, stageHookInfo, executionAbort, finalizeCancellation,
  stateDbPath, finalizeReport,
}: StageContext): Promise<V02CRunResult | undefined> {
  const preTimeout = await timeoutIfPlannedExceeds({ node, attempt, startedClockMs, plannedMs, availableMs });
  if (preTimeout !== null) return preTimeout;
  const candidate = node.candidateId !== null ? store.getCandidate(node.candidateId) : null;
  const planArtifacts = orchestrator.latestPlanArtifacts(activeTaskId, node.requirementVersion);
  const req = store.getRequirementVersion(activeTaskId, node.requirementVersion);
  if (candidate === null || planArtifacts === null || req === null || req.sourceDesignId === null || req.frozenRequirementSummary === null) throw new Error("Review node lacks candidate, plan, or frozen requirement binding.");
  const evidences = store.listEvidences(activeTaskId);
  const verEv = sortEvidenceByExecutionOrder(
    store,
    evidences.filter(
      (ev) =>
        ev.valid &&
        ev.evidenceType === "verification_report" &&
        ev.candidateId === candidate.candidateId &&
        ev.candidateDigest === candidate.candidateDigest &&
        ev.verificationPlanVersion === planArtifacts.plan.verificationPlanVersion,
    ),
  ).at(-1);
  const devEv = evidences.find((ev) => ev.valid && ev.evidenceType === "developer_report" && ev.candidateId === candidate.candidateId && ev.attemptId === candidate.attemptId);
  if (verEv === undefined || devEv === undefined) throw new Error("Reviewer preflight evidence is missing.");
  const readBound = async (relative: string, digest: string) => {
    const raw = await readFile(path.join(reportEvidenceBaseDir, relative), "utf8");
    if (computeBufferSha256(raw) !== digest) throw new RoleFailure("evidence_mismatch", "Review input changed before dispatch.");
    return raw;
  };
  const verReport = JSON.parse(await readBound(verEv.filePath, verEv.contentSha256)) as V02BVerificationReport;
  const devReport = JSON.parse(await readBound(devEv.filePath, devEv.contentSha256)) as V02BDeveloperReport;
  const usesParticipants = Boolean(runtime || supervisedRoleProvider);
  const devParticipant = usesParticipants
    ? participantHistory(store, activeTaskId).find(p => p.runId === candidate.attemptId && p.role === "developer")
    : buildMockParticipantSummary("developer", devReport.developerSessionId);
  if (!devParticipant || devParticipant.runId !== devReport.developerSessionId) throw new Error("Developer identity mismatch.");
  const boundCandidateDiff = await readBound(candidate.diffPath, candidate.diffSha256);
  const resolvedDecisions = effectiveResolvedDecisions(node.requirementVersion);
  const reviewed = runtime && projectProfileBinding === null ? await runRole({
    requirement: req.rawRequirement, criteria: req.acceptanceCriteria, summary: req.frozenRequirementSummary,
    diff: boundCandidateDiff,
    candidateDigest: candidate.candidateDigest, cases: verReport.cases,
    resolvedDecisions,
  }) : null;
  const judgement = reviewed ? parseReview(reviewed.data) : null;
  let reviewerSessionId = reviewed?.participant.runId ?? (supervisedRoleProvider ? attempt.attemptId : makeId(`sess-reviewer-v02c-r${String(candidate.round)}`, clock.now()));
  let revParticipant = reviewed?.participant ?? buildMockParticipantSummary("reviewer", reviewerSessionId);
  let reviewTelemetry = stageCommitTelemetry;
  const planRevision = planArtifacts.plan.planRevision ?? 1;
  const reviewIssueKey = `ambiguity:req-v${String(node.requirementVersion)}:review`;
  const triggerAmbiguity = (node.requirementVersion === 1) && (
    effectiveScenario === "human_ambiguity_review" || effectiveFaults.ambiguityAt === "review"
  ) && !hasResolvedDecisionForIssue(reviewIssueKey, node.requirementVersion);
  const triggerSupplement = planRevision === 1 && (
    effectiveScenario === "supplement_defect" || effectiveScenario === "supplement_correct"
  );
  const testScope = projectProfileBinding === null ? null :
    changedTestScope(candidate, planArtifacts.plan.verificationPlanVersion, projectProfileBinding.commands.test);
  let profileReviewOverride: ProjectProfileReview | null = null;
  let rawScopeReview: unknown;
  if (projectProfileBinding !== null) {
    const profileEv = store
      .listEvidences(activeTaskId)
      .filter(
        (ev) =>
          ev.valid &&
          ev.evidenceType === "profile_verification_evidence" &&
          ev.candidateId === candidate.candidateId &&
          ev.candidateDigest === candidate.candidateDigest &&
          ev.requirementVersion === node.requirementVersion &&
          ev.verificationPlanVersion === planArtifacts.plan.verificationPlanVersion,
      )
      .at(-1);
    if (profileEv === undefined) {
      throw new Error("Project-profile review requires sealed profile_verification_evidence.");
    }
    const parsedProfileRaw = JSON.parse(
      await readFile(path.join(reportEvidenceBaseDir, profileEv.filePath), "utf8"),
    ) as unknown;
    const profileCheck = validateProfileVerificationEvidenceContent(parsedProfileRaw, {
      commands: projectProfileBinding.commands,
      taskId: activeTaskId,
      projectId: projectProfileBinding.projectId,
      baselineSha: taskBefore.baselineRef,
      requirementVersion: node.requirementVersion,
      verificationPlanVersion: planArtifacts.plan.verificationPlanVersion,
      verifyId: verReport.verifyId,
      candidateId: candidate.candidateId,
      candidateDigest: candidate.candidateDigest,
      diffSha256: candidate.diffSha256,
      snapshotSha256: candidate.snapshotSha256,
      expectedPassed: true,
    });
    if (!profileCheck.ok) {
      const fakeRec = recordSupervisedFakeCliParticipant("reviewer", attempt.attemptId);
      if (fakeRec !== null) {
        reviewerSessionId = fakeRec.participant.runId;
        revParticipant = fakeRec.participant;
        reviewTelemetry = fakeRec.telemetry;
      }
      profileReviewOverride = {
        disposition: "insufficient_evidence",
        summary: `${supervisedRun !== undefined ? "Supervised" : "Offline mock"} Reviewer blocked candidate because profile verification evidence failed validation: ${profileCheck.reason}`,
      };
    } else if (activeProfileRoleProvider !== undefined) {
      const reviewer = activeProfileRoleProvider.review;
      if (typeof reviewer !== "function") throw new Error("Missing project-profile Reviewer.");
      assertSupervisedAuthorization(supervisedRun);
      const decision = await reviewer.call(activeProfileRoleProvider, structuredClone({
        taskId: activeTaskId,
        requirementVersion: node.requirementVersion,
        round: candidate.round,
        binding: projectProfileBinding,
        acceptanceCriteria: req.acceptanceCriteria,
        candidate,
        diffText: boundCandidateDiff,
        verificationReport: verReport,
        testScope,
        profileEvidence: profileCheck.evidence,
        hardChecks: orchestrator.getHardChecksForCandidate(activeTaskId, candidate.candidateId),
      }));
      if (!decision || !["approve", "implementation_defect", "insufficient_evidence"].includes(decision.disposition) ||
          (decision.criteriaResults !== undefined && !Array.isArray(decision.criteriaResults))) {
        throw new Error("Missing or invalid project-profile review decision.");
      }
      const fakeRec = recordSupervisedFakeCliParticipant("reviewer", attempt.attemptId);
      if (fakeRec !== null) {
        reviewerSessionId = fakeRec.participant.runId;
        revParticipant = fakeRec.participant;
        reviewTelemetry = fakeRec.telemetry;
      }
      profileReviewOverride = decision;
      rawScopeReview = decision.testScopeReview;
    } else if (runtime !== undefined) {
      const reviewedProf = await runRole({
        requirement: req.rawRequirement,
        criteria: req.acceptanceCriteria,
        summary: req.frozenRequirementSummary,
        diff: boundCandidateDiff,
        candidateDigest: candidate.candidateDigest,
        cases: verReport.cases,
        testScope,
        profileEvidence: profileCheck.evidence,
        hardChecks: orchestrator.getHardChecksForCandidate(activeTaskId, candidate.candidateId),
        resolvedDecisions,
      });
      reviewerSessionId = reviewedProf.participant.runId;
      revParticipant = reviewedProf.participant;
      const verdict = reviewedProf.data["verdict"];
      if (verdict !== "approve" && verdict !== "implementation_defect" && verdict !== "insufficient_evidence") {
        throw new RoleFailure("corrupted_output", "Supervised Reviewer returned invalid verdict.");
      }
      const rawCriteria = reviewedProf.data["criteria"];
      const rawSummary = reviewedProf.data["summary"];
      rawScopeReview = reviewedProf.data["testScopeReview"];
      profileReviewOverride = {
        disposition: verdict,
        ...(typeof rawSummary === "string" && rawSummary.trim().length > 0 ? { summary: rawSummary.trim() } : {}),
        ...(Array.isArray(rawCriteria)
          ? {
              criteriaResults: rawCriteria.map((item, idx) => {
                if (
                  !isRecord(item) ||
                  typeof item["id"] !== "string" ||
                  (item["status"] !== "pass" && item["status"] !== "fail" && item["status"] !== "insufficient_evidence") ||
                  typeof item["evidence"] !== "string"
                ) {
                  throw new RoleFailure("corrupted_output", `Invalid review criterion at index ${String(idx)}.`);
                }
                return { id: item["id"].trim(), status: item["status"], evidence: item["evidence"].trim() };
              }),
            }
          : {}),
      };
    } else {
      throw new Error("Missing project-profile Reviewer.");
    }
  }
  if (supervisedRun) {
    assertSupervisedAuthorization(supervisedRun);
    const expected = new Set(req.acceptanceCriteria.map(item => item.id));
    const results = profileReviewOverride?.criteriaResults;
    if (!results || !expected.size || results.length !== expected.size ||
        !results.every(item => item && expected.delete(item.id) &&
          (item.status === "pass" || item.status === "fail" || item.status === "insufficient_evidence") &&
          typeof item.evidence === "string" && item.evidence.trim().length > 0) ||
        expected.size !== 0) {
      throw new RoleFailure("corrupted_output", "受控审查缺少完整、唯一且带证据的逐项判定。");
    }
  }
  const scopeReview = testScope && profileReviewOverride?.disposition === "approve"
    ? readTestScopeReview(rawScopeReview, testScope) : null;
  if (testScope && profileReviewOverride?.disposition === "approve" && !scopeReview) {
    throw new RoleFailure("corrupted_output", "测试范围发生变化，审查缺少绑定当前候选、测试计划和文件的覆盖判定。");
  }
  const independence = evaluateCrossModelIndependence(devParticipant, revParticipant, effectiveIndependencePolicy);
  const isoReviewAudit = isolatedProjectConfig !== null
    ? isolatedScenario.review({
        config: isolatedProjectConfig,
        requirement: req,
        decisions: store.listV02CDecisions(activeTaskId),
        resolvedDecisions,
        candidate,
        diffText: boundCandidateDiff,
        verificationReport: verReport,
        verificationPlanVersion: planArtifacts.plan.verificationPlanVersion,
        hardChecks: orchestrator.getHardChecksForCandidate(activeTaskId, candidate.candidateId),
        reviewerSessionId,
        independencePolicy: effectiveIndependencePolicy,
      })
    : null;
  const disposition:
    | "approve"
    | "insufficient_evidence"
    | "implementation_defect"
    | "requirement_ambiguous"
    | "independence_blocked" = triggerAmbiguity
    ? "requirement_ambiguous"
    : !independence.passed
      ? "independence_blocked"
      : triggerSupplement
        ? "insufficient_evidence"
        : profileReviewOverride !== null
          ? profileReviewOverride.disposition
          : projectProfileBinding !== null
            ? "insufficient_evidence"
            : isoReviewAudit?.disposition ?? judgement?.verdict ?? "approve";
  const casesByCriterion = new Map<string, (typeof verReport.cases)[number][]>();
  for (const item of verReport.cases) {
    const bucket = casesByCriterion.get(item.criterionId) ?? [];
    bucket.push(item);
    casesByCriterion.set(item.criterionId, bucket);
  }
  const criteriaResults = profileReviewOverride?.criteriaResults !== undefined
    ? profileReviewOverride.criteriaResults
    : isoReviewAudit !== null
      ? (disposition === "requirement_ambiguous"
          ? isoReviewAudit.criteriaResults.map((item) =>
              item.id === "AC-3"
                ? { id: item.id, status: "insufficient_evidence" as const, evidence: "Frozen requirement leaves clear-filter boundary ambiguous; local human adjudication required." }
                : item,
            )
          : isoReviewAudit.criteriaResults)
      : judgement?.results ?? req.acceptanceCriteria.map((ac) => {
          const id = ac.id.trim();
          const vcs = casesByCriterion.get(id) ?? [];
          if (disposition === "insufficient_evidence" && id === "AC-3" && projectProfileBinding === null) return { id, status: "insufficient_evidence" as const, evidence: "Reviewer requires supplemental evidence for setFilter(null) clearing and persisted-state isolation." };
          if (disposition === "requirement_ambiguous" && id === "AC-3") return { id, status: "insufficient_evidence" as const, evidence: "Frozen requirement leaves legacy cached-state precedence ambiguous; local human adjudication required." };
          if (vcs.length === 0 || !verReport.passed || vcs.some((vc) => !vc.passed)) return { id, status: "insufficient_evidence" as const, evidence: `No passing programmatic evidence for ${id}.` };
          const caseIds = vcs.map((vc) => vc.caseId).join(", ");
          return { id, status: "pass" as const, evidence: `Verified diff ${candidate.diffPath} and programmatic case(s) ${caseIds} under plan ${planArtifacts.plan.verificationPlanVersion}: ${vcs[0]!.actual}` };
        });
  const deliveryEligible = disposition === "approve" && independence.passed && verReport.passed && criteriaResults.every((item) => item.status === "pass");
  const reviewStatus = disposition === "approve" && deliveryEligible ? "passed" : "blocked";
  const reviewVerdict = disposition === "approve" ? "approve" : disposition === "implementation_defect" ? "request_changes" : "blocked";
  const reviewFailureCode = disposition === "approve" ? null : disposition === "requirement_ambiguous" ? "design_needs_clarification" : disposition === "independence_blocked" ? (independence.failureCode ?? "cross_model_unverified") : "review_changes_requested";
  const appliedDecisionSuffix = resolvedDecisions.length > 0
    ? ` Applied resolved decisions: ${resolvedDecisions.map((d) => `${d.decisionId}=${d.chosenOption}`).join(", ")}.`
    : "";
  const reviewSummary = profileReviewOverride?.summary !== undefined && independence.passed && disposition !== "requirement_ambiguous"
    ? profileReviewOverride.summary
    : isoReviewAudit !== null && independence.passed && disposition !== "requirement_ambiguous"
      ? isoReviewAudit.summary
      : judgement && independence.passed && disposition !== "requirement_ambiguous" ? judgement.summary : disposition === "approve" ? `Fresh-session Reviewer (${reviewerSessionId}) approved candidate ${candidate.candidateId} under plan ${planArtifacts.plan.verificationPlanVersion} (${effectiveIndependencePolicy}).${appliedDecisionSuffix}` : disposition === "insufficient_evidence" ? `Reviewer (${reviewerSessionId}) requests supplemental evidence for AC-3; candidate remains unchanged for Tester follow-up.` : disposition === "requirement_ambiguous" ? `Reviewer (${reviewerSessionId}) found AC-3 requirement ambiguity requiring local human adjudication.` : disposition === "independence_blocked" ? `Independent review blocked by policy ${effectiveIndependencePolicy}: ${independence.reason}` : reviewFailureCode ?? "Reviewer requested changes.";
  const reviewId = makeId(`review-v02c-r${String(candidate.round)}`, clock.now());
  const rel = toRelativeEvidencePath(reviewId, "report.json");
  const dir = path.join(reportEvidenceBaseDir, reviewId);
  await mkdir(dir, { recursive: true });
  const suggestedCommitMsg =
    disposition === "approve" && deliveryEligible
      ? (profileReviewOverride?.suggestedCommitMessage ??
          (isolatedProjectConfig !== null ? isolatedScenario.suggestCommit(req.rawRequirement) : undefined))
      : undefined;
  const reviewReport: V02BReviewReport = {
    ...(scopeReview && deliveryEligible ? { testScopeReview: scopeReview } : {}),
    schemaVersion: "v02b-review-report.1", ...source, role: "reviewer", reviewId, reviewerSessionId, developerSessionId: devReport.developerSessionId, testerSessionId: planArtifacts.plan.testerSessionId, taskId: activeTaskId, requirementVersion: node.requirementVersion, round: candidate.round, candidateId: candidate.candidateId, candidateDigest: candidate.candidateDigest, candidateDigestVersion: CURRENT_CANDIDATE_DIGEST_VERSION, nodeId: node.nodeId, attemptId: attempt.attemptId, diffSha256: candidate.diffSha256, snapshotSha256: candidate.snapshotSha256, developerRunId: candidate.sourceRunId, frozenDesignId: req.sourceDesignId, frozenRequirementSummary: req.frozenRequirementSummary, verificationPlanVersion: planArtifacts.plan.verificationPlanVersion, verificationReportPath: verEv.filePath, createdAt: new Date(clock.now()).toISOString(), status: reviewStatus, verdict: reviewVerdict, deliveryEligible, failureCode: reviewFailureCode, independence, criteriaResults, protectedPathsVerifiedUntouched: verReport.protectedPathsUntouched, summary: reviewSummary, ...(suggestedCommitMsg !== undefined ? { suggestedCommitMessage: suggestedCommitMsg } : {}), isolationProof: { freshSession: reviewerSessionId !== devReport.developerSessionId && reviewerSessionId !== planArtifacts.plan.testerSessionId, readOnly: true, modifiedBusinessCode: false, reliedOnlyOnVerifiedArtifacts: true },
  };
  const reviewJson = `${JSON.stringify(reviewReport, null, 2)}\n`;
  await writeFile(path.join(dir, "report.json"), reviewJson, "utf8");
  if (disposition === "approve" && effectiveFaults.beforeReviewCommit !== undefined) {
    await effectiveFaults.beforeReviewCommit({
      taskId: activeTaskId,
      nodeId: node.nodeId,
      attemptId: attempt.attemptId,
      candidateId: candidate.candidateId,
      reviewReportPath: rel,
    });
  }
  assertNotCancelled("review completion commit");
  const settled = await settleStage({ node, attempt, startedClockMs, plannedMs, availableMs });
  if (settled.timedOut) return settled.result;
  assertNotCancelled("review completion commit");
  const isoFailedIds = isoReviewAudit !== null ? isoReviewAudit.criteriaResults.filter((r) => r.status !== "pass").map((r) => r.id) : [];
  const isoReviewMeta = disposition === "requirement_ambiguous" ? resolveIsolatedStageMeta(req) : null;
  const reviewDecisionOptions = isoReviewMeta !== null && isolatedProjectConfig !== null
    ? isolatedScenario.stageDecisionOptions({
        stage: "review",
        entryFile: isoReviewMeta.entryFile,
        baselineRef: isolatedProjectConfig.headSha,
        requirement: req,
        persistence: isoReviewMeta.persistence,
      })
    : buildV02CAmbiguityOptions({ decisionId: "待本地裁决", baseRawRequirement: req.rawRequirement });
  const reviewRecommendedOption = isoReviewMeta !== null ? "keep_current_requirement" : "url_only";
  const action = orchestrator.commitReview({
    node, attempt, elapsedMs: settled.elapsedMs, candidate, report: reviewReport, reportRelPath: rel, reportSha256: computeBufferSha256(reviewJson), disposition, requestedCriteriaIds: isoReviewAudit !== null ? (isoFailedIds.length > 0 ? isoFailedIds : ["AC-4"]) : judgement ? judgement.results.filter(r => r.status !== "pass").map(r => r.id) : ["AC-3"], reviewSessionReason: isoReviewAudit !== null ? (isoReviewAudit.findings.join(" ; ") || isoReviewAudit.summary) : judgement?.summary ?? "reviewer_evidence_insufficient_set_filter_null",
    ...(disposition === "requirement_ambiguous" ? {
      decisionRequest: {
        issueKey: reviewIssueKey,
        question: "清除筛选后，旧本地存储中的 uncertain 是否还能恢复筛选？",
        description: "Reviewer 发现冻结验收单 AC-3 没有明确旧缓存恢复规则，不能由模型多数同意或人工口头批准绕过；可维持当前冻结需求继续复核，或选择升级需求版本使旧测试、审查与授权失效重跑。",
        options: reviewDecisionOptions,
        recommendedOption: reviewRecommendedOption,
      },
      beforeDecisionPauseCommit: () => options.testHooks?.beforeDecisionPauseCommit?.(stageHookInfo),
    } : {}),
    ...(reviewTelemetry !== undefined ? { telemetry: reviewTelemetry } : {}),
  });
  if (action.kind === "approved") {
    await options.testHooks?.afterStageCommitted?.(stageHookInfo);
    const taskBeforeAuthorization = store.getTask(activeTaskId);
    if (
      executionAbort.signal.aborted ||
      taskBeforeAuthorization?.status === "cancelling" ||
      taskBeforeAuthorization?.status === "cancelled"
    ) {
      return await finalizeCancellation(
        taskBeforeAuthorization?.statusReason ??
          (executionAbort.signal.reason instanceof Error
            ? executionAbort.signal.reason.message
            : "Cancellation requested before final authorization."),
      );
    }
    if (isolatedProjectConfig !== null) {
      const liveCheck = await isolatedScenario.checkProject(stateDbPath, isolatedProjectConfig, executionAbort.signal);
      if (!liveCheck.ok) {
        orchestrator.markStopped(activeTaskId, "blocked", liveCheck.reason, liveCheck.failureCode);
        return await finalizeReport({ status: "blocked", deliveryEligible: false, failureCode: liveCheck.failureCode, stopReason: liveCheck.reason, orchestratorDecision: `Live isolated project check failed before delivery authorization: ${liveCheck.reason}`, writeReport: true });
      }
    }
    const auth = orchestrator.verifyCandidateAuthorization(activeTaskId, action.candidate.candidateId);
    if (auth.authorized) {
      return await finalizeReport({ status: "passed", deliveryEligible: true, failureCode: null, stopReason: "local_delivery_authorized", orchestratorDecision: auth.reason, writeReport: true });
    }
    orchestrator.markStopped(activeTaskId, "needs_inspection", `Authorization re-check rejected reviewer approval: ${auth.reason}`, auth.failureCode ?? "candidate_not_authorized");
    return await finalizeReport({ status: "blocked", deliveryEligible: false, failureCode: auth.failureCode ?? "candidate_not_authorized", stopReason: auth.reason, orchestratorDecision: `Orchestrator authorization gate blocked delivery: ${auth.reason}`, writeReport: true });
  }
  if (action.kind === "waiting_decision") {
    return await finalizeReport({ status: "waiting_decision", deliveryEligible: false, failureCode: "decision_pending", stopReason: "human_decision_required", orchestratorDecision: `Local decision ${action.decision.decisionId} created; compute released while repository mutex retained.`, writeReport: true });
  }
  if (action.kind === "stopped") {
    const current = store.getTask(activeTaskId);
    return await finalizeReport({ status: current?.status === "failed" ? "failed" : "blocked", deliveryEligible: false, failureCode: action.failureCode, stopReason: action.reason, orchestratorDecision: action.reason, writeReport: true });
  }
  return undefined;
}
