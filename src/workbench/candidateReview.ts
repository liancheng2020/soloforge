import {
  type ReviewVerificationRun, type ReviewReviewerRun, type ReviewCandidateReworkTransition,
  type ReviewCandidateDetail,
} from "./reviewTypes.js";
import type { CandidateLifecycleRole } from "../../shared/contracts/review.js";
import { parseUnifiedDiff, type ParsedDiffFileSummary } from "../workspace/diffParser.js";
import { resolveTaskPathPolicy } from "../workspace/pathPolicy.js";
import { redactText } from "../security/redaction.js";
import type { CandidateRecord, EvidenceRecord } from "../storage/stateTypes.js";
import { isRecord, type CrossModelIndependenceReport, type NumberedAcceptanceCriterion } from "../types.js";
import type { V02BMinimalFailureHandoff, V02BSealedTestPlan } from "../verification/planVerifier.js";
import { inspectV02CHardChecks, sortEvidenceByExecutionOrder } from "../orchestration/fourRole/policies.js";
import type { V02CHardCheckResult, V02CPlanRevisionRecord } from "../orchestration/fourRole/types.js";
import { getCachedCandidateDiffValidation, validateRegisteredEvidence } from "./evidenceValidator.js";
import type { EvidenceValidationContext, TaskEvidenceAudit } from "./evidenceValidator.js";
import type { WorkbenchTaskView } from "./taskService.js";

import { buildCriteriaMatrix } from "./criteriaMatrix.js";

function lifecycleLabelFor(role: CandidateLifecycleRole): string {
  switch (role) {
    case "current_final":
      return "当前最终候选";
    case "historical":
      return "历史候选";
    case "superseded":
      return "已被替代";
    case "invalidated":
      return "已失效";
    case "rejected":
      return "已退回";
  }
}

export function indexPlans(validationCtx: EvidenceValidationContext) {
  const { planRevisions, detail, nodeById } = validationCtx;
  const planRevByKey = new Map<string, V02CPlanRevisionRecord>();
  const latestPlanVersionByReq = new Map<number, string>();
  const sortedPlanRevs = [...planRevisions].sort(
    (a, b) => a.requirementVersion - b.requirementVersion || a.revision - b.revision || a.id - b.id,
  );
  for (const rev of sortedPlanRevs) {
    planRevByKey.set(`${String(rev.requirementVersion)}::${rev.verificationPlanVersion}`, rev);
    latestPlanVersionByReq.set(rev.requirementVersion, rev.verificationPlanVersion);
  }

  const plansByReq = new Map<
    number,
    { readonly evidence: EvidenceRecord; readonly valid: boolean; readonly plan: V02BSealedTestPlan | null; readonly reason: string; readonly revision: number }[]
  >();
  const planByKey = new Map<
    string,
    { readonly evidence: EvidenceRecord; readonly valid: boolean; readonly plan: V02BSealedTestPlan | null; readonly reason: string; readonly revision: number }
  >();

  for (const ev of detail.evidences) {
    if (ev.evidenceType !== "test_plan" || ev.verificationPlanVersion === null) continue;
    const checked = validateRegisteredEvidence(validationCtx, ev);
    const revRec = planRevByKey.get(`${String(ev.requirementVersion)}::${ev.verificationPlanVersion}`);
    const revision = revRec?.revision ?? checked.plan?.planRevision ?? (ev.nodeId ? nodeById.get(ev.nodeId)?.round : undefined) ?? 1;
    const entry = { evidence: ev, valid: checked.valid, plan: checked.plan, reason: checked.reason, revision };
    planByKey.set(`${String(ev.requirementVersion)}::${ev.verificationPlanVersion}`, entry);
    const list = plansByReq.get(ev.requirementVersion) ?? [];
    list.push(entry);
    plansByReq.set(ev.requirementVersion, list);
  }
  for (const list of plansByReq.values()) {
    list.sort((a, b) => a.revision - b.revision || a.evidence.createdAt.localeCompare(b.evidence.createdAt));
    const latest = list.at(-1);
    if (latest !== undefined && latest.evidence.verificationPlanVersion !== null && !latestPlanVersionByReq.has(latest.evidence.requirementVersion)) {
      latestPlanVersionByReq.set(latest.evidence.requirementVersion, latest.evidence.verificationPlanVersion);
    }
  }
  return { sortedPlanRevs, planRevByKey, latestPlanVersionByReq, plansByReq, planByKey };
}

export function buildCandidateReview(
  validationCtx: EvidenceValidationContext,
  audit: TaskEvidenceAudit,
  taskView: WorkbenchTaskView,
  allCandidates: readonly CandidateRecord[],
  finalCandidate: CandidateRecord | null,
  { planRevByKey, latestPlanVersionByReq, plansByReq, planByKey }: ReturnType<typeof indexPlans>,
) {
  const { task, detail, reqByVersion, orchestrator } = validationCtx;
  const { taskId } = task;
  const { criticalInvalidCount, currentPlanVersion: currentReqLatestPlanVersion } = audit;
  const candidateDetails: ReviewCandidateDetail[] = [];
  const candidateReviewRawById = new Map<string, Readonly<Record<string, unknown>> | null>();

  for (const candidate of allCandidates) {
    const isCurrentReq = candidate.requirementVersion === task.currentRequirementVersion;
    const isCurrentFinal = finalCandidate?.candidateId === candidate.candidateId;
    let lifecycleRole: CandidateLifecycleRole;
    if (!isCurrentReq || candidate.status === "invalidated") {
      lifecycleRole = "invalidated";
    } else if (candidate.status === "superseded") {
      lifecycleRole = "superseded";
    } else if (candidate.status === "rejected") {
      lifecycleRole = "rejected";
    } else if (isCurrentFinal) {
      lifecycleRole = "current_final";
    } else {
      lifecycleRole = "historical";
    }

    const req = reqByVersion.get(candidate.requirementVersion);
    const reqCriteria: readonly NumberedAcceptanceCriterion[] =
      req !== undefined && req.acceptanceCriteria.length > 0
        ? req.acceptanceCriteria
        : (taskView.binding?.fixture.acceptanceCriteria ?? []);
    const latestPlanForReq = isCurrentReq ? currentReqLatestPlanVersion : latestPlanVersionByReq.get(candidate.requirementVersion) ?? null;

    // 1. Developer report via unified validator
    const devEv = detail.evidences.find(
      (ev) =>
        ev.evidenceType === "developer_report" &&
        ev.candidateId === candidate.candidateId &&
        ev.candidateDigest === candidate.candidateDigest &&
        ev.requirementVersion === candidate.requirementVersion,
    );
    let devIntegrityValid = false;
    let devDiagnostic: string | null = null;
    let devSessionId: string | null = null;
    let devUnauthorizedPaths: readonly string[] = [];
    let devSymlinkViolations: readonly string[] = [];
    let devReceivedHandoff: V02BMinimalFailureHandoff | null = null;
    if (devEv === undefined) {
      devDiagnostic = "缺少开发报告证据记录。";
    } else {
      const devCheck = audit.validationByEvidenceId.get(devEv.evidenceId) ?? validateRegisteredEvidence(validationCtx, devEv);
      if (devCheck.valid && devCheck.parsedJson !== null) {
        devIntegrityValid = true;
        devSessionId = devCheck.developerSessionId;
        devReceivedHandoff = devCheck.receivedReworkHandoff;
        devUnauthorizedPaths = Array.isArray(devCheck.parsedJson["unauthorizedPaths"])
          ? devCheck.parsedJson["unauthorizedPaths"].filter((x): x is string => typeof x === "string")
          : [];
        devSymlinkViolations = Array.isArray(devCheck.parsedJson["symlinkViolations"])
          ? devCheck.parsedJson["symlinkViolations"].filter((x): x is string => typeof x === "string")
          : [];
      } else {
        devDiagnostic = devCheck.reason;
      }
    }

    // 2. Sealed candidate diff summary via unified candidate_diff validator (requires unique registered evidence)
    const diffCheck = getCachedCandidateDiffValidation(validationCtx, candidate);
    const diffIntegrityValid = diffCheck.valid && diffCheck.diffText !== null;
    const diffDiagnostic: string | null = diffIntegrityValid ? null : diffCheck.reason;
    let diffFiles: readonly ParsedDiffFileSummary[] = [];
    let diffAdditions = 0;
    let diffDeletions = 0;
    if (diffIntegrityValid && diffCheck.diffText !== null) {
      const parsedDiff = parseUnifiedDiff(diffCheck.diffText, {
        maxTotalLines: 0,
        maxLinesPerFile: 0,
        maxTotalHunks: 0,
        maxHunksPerFile: 0,
      });
      diffFiles = parsedDiff.fileSummaries;
      diffAdditions = parsedDiff.additions;
      diffDeletions = parsedDiff.deletions;
    }

    // 3. Verifications for this candidate via unified validator
    const candidateVerEvs = sortEvidenceByExecutionOrder(
      orchestrator.store,
      detail.evidences.filter(
        (ev) =>
          ev.evidenceType === "verification_report" &&
          ev.candidateId === candidate.candidateId &&
          ev.requirementVersion === candidate.requirementVersion,
      ),
    );

    const verifications: ReviewVerificationRun[] = [];
    for (const verEv of candidateVerEvs) {
      const planKey = verEv.verificationPlanVersion !== null
        ? `${String(verEv.requirementVersion)}::${verEv.verificationPlanVersion}`
        : null;
      const planEntry = planKey !== null ? planByKey.get(planKey) : undefined;
      const planRevision = planEntry?.revision ?? (planKey !== null ? planRevByKey.get(planKey)?.revision ?? null : null);
      const isCurrentPlan = latestPlanForReq !== null && verEv.verificationPlanVersion === latestPlanForReq;
      const isSupersededPlan = latestPlanForReq !== null && verEv.verificationPlanVersion !== null && verEv.verificationPlanVersion !== latestPlanForReq;
      const checked = audit.validationByEvidenceId.get(verEv.evidenceId) ?? validateRegisteredEvidence(validationCtx, verEv);
      if (!checked.valid || checked.verificationReport === null) {
        verifications.push({
          evidenceId: verEv.evidenceId,
          nodeId: verEv.nodeId,
          attemptId: verEv.attemptId,
          verificationPlanVersion: verEv.verificationPlanVersion,
          planRevision,
          isCurrentPlan,
          isSupersededPlan,
          integrityValid: false,
          validationError: redactText(checked.reason),
          status: null,
          passed: null,
          failureCode: null,
          cleanReplayVerified: null,
          protectedPathsUntouched: null,
          totalTests: null,
          passedTests: null,
          failedTests: null,
          durationMs: null,
          summary: null,
          sanitizedError: null,
          cases: [],
          minimalFailureHandoff: null,
          createdAt: verEv.createdAt,
        });
        continue;
      }
      const report = checked.verificationReport;
      verifications.push({
        evidenceId: verEv.evidenceId,
        nodeId: verEv.nodeId,
        attemptId: verEv.attemptId,
        verificationPlanVersion: report.verificationPlanVersion,
        planRevision,
        isCurrentPlan,
        isSupersededPlan,
        integrityValid: true,
        validationError: null,
        status: report.status,
        passed: report.passed,
        failureCode: report.failureCode,
        cleanReplayVerified: report.cleanReplayVerified,
        protectedPathsUntouched: report.protectedPathsUntouched,
        totalTests: report.totalTests,
        passedTests: report.passedTests,
        failedTests: report.failedTests,
        durationMs: report.durationMs,
        summary: redactText(report.summary),
        sanitizedError: report.sanitizedError !== null ? redactText(report.sanitizedError) : null,
        cases: report.cases.map((c) => ({
          ...c,
          name: redactText(c.name),
          minimalRepro: redactText(c.minimalRepro),
          expected: redactText(c.expected),
          actual: redactText(c.actual),
          message: c.message !== null ? redactText(c.message) : null,
        })),
        minimalFailureHandoff: report.minimalFailureHandoff,
        createdAt: verEv.createdAt,
      });
    }

    // 4. Hard checks: STRICTLY bound to current plan; historical plan hard checks stored separately
    const latestCurrentVer = verifications.filter((v) => v.isCurrentPlan).at(-1) ?? null;
    const latestHistoricalValidVer = verifications.filter((v) => !v.isCurrentPlan && v.integrityValid).at(-1) ?? null;
    const pathPolicy = resolveTaskPathPolicy(task);
    let hardChecks: readonly V02CHardCheckResult[] = [];
    if (latestCurrentVer !== null && latestCurrentVer.integrityValid && diffIntegrityValid && diffCheck.diffText !== null) {
      const verChecked = audit.validationByEvidenceId.get(latestCurrentVer.evidenceId);
      if (verChecked?.verificationReport !== null && verChecked?.verificationReport !== undefined) {
        hardChecks = inspectV02CHardChecks({
          candidate,
          diffText: diffCheck.diffText,
          verifierReport: verChecked.verificationReport,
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
      }
    }
    let historicalHardChecks: readonly V02CHardCheckResult[] = [];
    let historicalHardChecksPlanVersion: string | null = null;
    if (latestCurrentVer === null && latestHistoricalValidVer !== null && diffIntegrityValid && diffCheck.diffText !== null) {
      const histChecked = audit.validationByEvidenceId.get(latestHistoricalValidVer.evidenceId);
      if (histChecked?.verificationReport !== null && histChecked?.verificationReport !== undefined) {
        historicalHardChecks = inspectV02CHardChecks({
          candidate,
          diffText: diffCheck.diffText,
          verifierReport: histChecked.verificationReport,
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
        historicalHardChecksPlanVersion = latestHistoricalValidVer.verificationPlanVersion;
      }
    }

    // 5. Reviews for this candidate via unified validator
    const candidateReviewEvs = sortEvidenceByExecutionOrder(
      orchestrator.store,
      detail.evidences.filter(
        (ev) =>
          ev.evidenceType === "review_report" &&
          ev.candidateId === candidate.candidateId &&
          ev.requirementVersion === candidate.requirementVersion,
      ),
    );
    const reviews: ReviewReviewerRun[] = [];
    let latestValidCurrentReviewRaw: Readonly<Record<string, unknown>> | null = null;

    for (const revEv of candidateReviewEvs) {
      const planKey = revEv.verificationPlanVersion !== null
        ? `${String(revEv.requirementVersion)}::${revEv.verificationPlanVersion}`
        : null;
      const planEntry = planKey !== null ? planByKey.get(planKey) : undefined;
      const planRevision = planEntry?.revision ?? (planKey !== null ? planRevByKey.get(planKey)?.revision ?? null : null);
      const isCurrentPlan = latestPlanForReq !== null && revEv.verificationPlanVersion === latestPlanForReq;
      const isSupersededPlan = latestPlanForReq !== null && revEv.verificationPlanVersion !== null && revEv.verificationPlanVersion !== latestPlanForReq;
      const checked = audit.validationByEvidenceId.get(revEv.evidenceId) ?? validateRegisteredEvidence(validationCtx, revEv);
      if (!checked.valid || checked.parsedJson === null) {
        reviews.push({
          evidenceId: revEv.evidenceId,
          nodeId: revEv.nodeId,
          attemptId: revEv.attemptId,
          reviewId: null,
          verificationPlanVersion: revEv.verificationPlanVersion,
          planRevision,
          isCurrentPlan,
          isSupersededPlan,
          integrityValid: false,
          validationError: redactText(checked.reason),
          status: null,
          verdict: null,
          reviewerClaimedDeliveryEligible: null,
          failureCode: null,
          summary: null,
          reviewerSessionId: null,
          developerSessionId: null,
          testerSessionId: null,
          freshSessionVerified: null,
          protectedPathsVerifiedUntouched: null,
          independence: null,
          persistedIndependenceValid: false,
          criteriaResults: [],
          risks: [],
          createdAt: revEv.createdAt,
        });
        continue;
      }
      const parsed = checked.parsedJson;
      if (isCurrentPlan) {
        latestValidCurrentReviewRaw = parsed;
      }
      const rawCriteria = Array.isArray(parsed["criteriaResults"]) ? parsed["criteriaResults"] : [];
      const criteriaResults = rawCriteria
        .filter((item): item is Record<string, unknown> => isRecord(item))
        .map((item) => ({
          id: String(item["id"]),
          status: item["status"] as "pass" | "fail" | "insufficient_evidence",
          evidence: redactText(String(item["evidence"])),
        }));
      const independence = isRecord(parsed["independence"])
        ? (parsed["independence"] as unknown as CrossModelIndependenceReport)
        : null;
      const isolationProof = isRecord(parsed["isolationProof"]) ? parsed["isolationProof"] : null;
      const freshSessionVerified = isolationProof?.["freshSession"] === true;
      const verdict = parsed["verdict"] as "approve" | "request_changes" | "blocked";
      const risks: string[] = [];
      if (Array.isArray(parsed["risks"])) {
        for (const item of parsed["risks"]) {
          if (typeof item === "string" && item.trim().length > 0) risks.push(redactText(item.trim()));
        }
      }
      if (independence !== null && independence.effectiveLevel === "independent_session_only") {
        risks.push("独立性仅停留在离线/独立会话层级，未构成严格跨模型真实核验。");
      }
      if (independence !== null && !independence.passed) {
        risks.push(`独立性策略未满足：${redactText(independence.reason)}`);
      }
      if (verdict !== "approve") {
        risks.push(`Reviewer 结论为 ${verdict}，未批准该候选。`);
      }
      for (const item of criteriaResults) {
        if (item.status !== "pass") {
          risks.push(`${item.id} 审阅结论为 ${item.status}：${item.evidence}`);
        }
      }
      reviews.push({
        evidenceId: revEv.evidenceId,
        nodeId: revEv.nodeId,
        attemptId: revEv.attemptId,
        reviewId: typeof parsed["reviewId"] === "string" ? parsed["reviewId"] : null,
        verificationPlanVersion: typeof parsed["verificationPlanVersion"] === "string" ? parsed["verificationPlanVersion"] : revEv.verificationPlanVersion,
        planRevision,
        isCurrentPlan,
        isSupersededPlan,
        integrityValid: true,
        validationError: null,
        status: typeof parsed["status"] === "string" ? parsed["status"] : null,
        verdict,
        reviewerClaimedDeliveryEligible: parsed["deliveryEligible"] === true,
        failureCode: typeof parsed["failureCode"] === "string" ? parsed["failureCode"] : null,
        summary: typeof parsed["summary"] === "string" ? redactText(parsed["summary"]) : null,
        reviewerSessionId: typeof parsed["reviewerSessionId"] === "string" ? parsed["reviewerSessionId"] : null,
        developerSessionId: typeof parsed["developerSessionId"] === "string" ? parsed["developerSessionId"] : null,
        testerSessionId: typeof parsed["testerSessionId"] === "string" ? parsed["testerSessionId"] : null,
        freshSessionVerified,
        protectedPathsVerifiedUntouched: typeof parsed["protectedPathsVerifiedUntouched"] === "boolean" ? parsed["protectedPathsVerifiedUntouched"] : null,
        independence,
        persistedIndependenceValid: true,
        criteriaResults,
        risks: [...new Set(risks)],
        createdAt: revEv.createdAt,
      });
    }
    candidateReviewRawById.set(candidate.candidateId, latestValidCurrentReviewRaw);

    // 6. Four-way gate (Programmatic vs Hard Checks vs Reviewer vs Orchestrator Authorization)
    const latestCurrentReview = reviews.filter((r) => r.isCurrentPlan).at(-1) ?? null;
    const latestAnyReview = reviews.at(-1) ?? null;
    const latestAnyVer = verifications.at(-1) ?? null;

    let progGate: ReviewCandidateDetail["threeWayGate"]["programmaticVerification"];
    if (latestCurrentVer !== null) {
      if (!latestCurrentVer.integrityValid) {
        progGate = {
          status: "invalid_evidence",
          label: "证据损坏",
          planVersion: latestCurrentVer.verificationPlanVersion,
          summary: latestCurrentVer.validationError ?? "当前方案验证报告损坏。",
        };
      } else if (latestCurrentVer.passed === true) {
        progGate = {
          status: "passed",
          label: "程序验证通过",
          planVersion: latestCurrentVer.verificationPlanVersion,
          summary: `计划 ${latestCurrentVer.verificationPlanVersion ?? "-"}：${String(latestCurrentVer.passedTests ?? 0)}/${String(latestCurrentVer.totalTests ?? 0)} 项用例通过${latestCurrentVer.cleanReplayVerified ? "（干净副本重放已核验）" : ""}。`,
        };
      } else {
        progGate = {
          status: "failed",
          label: "程序验证失败",
          planVersion: latestCurrentVer.verificationPlanVersion,
          summary: `计划 ${latestCurrentVer.verificationPlanVersion ?? "-"}：${String(latestCurrentVer.failedTests ?? 0)}/${String(latestCurrentVer.totalTests ?? 0)} 项用例失败。`,
        };
      }
    } else if (isCurrentFinal && audit.missingFinalVerificationReport) {
      progGate = {
        status: "invalid_evidence",
        label: "验证证据缺失",
        planVersion: latestPlanForReq,
        summary: "当前最终候选已完成程序验证或声称可交付，但缺少已登记的 verification_report 必要证据记录。",
      };
    } else if (latestAnyVer !== null) {
      progGate = {
        status: "stale",
        label: "仅含旧计划验证（已过期）",
        planVersion: latestAnyVer.verificationPlanVersion,
        summary: `仅有旧方案 ${latestAnyVer.verificationPlanVersion ?? "-"} 的验证记录；当前方案 ${latestPlanForReq ?? "-"} 尚未完成重测。`,
      };
    } else {
      progGate = {
        status: "not_run",
        label: "尚未执行程序验证",
        planVersion: latestPlanForReq,
        summary: "当前候选尚无程序验证记录。",
      };
    }

    let hardGate: ReviewCandidateDetail["threeWayGate"]["hardChecks"];
    if (!diffIntegrityValid) {
      hardGate = {
        status: "invalid_evidence",
        label: "Diff 证据异常",
        failedIds: [],
        summary: diffDiagnostic ?? "候选封存 Diff 缺失、未登记或摘要不一致，无法核验硬性检查。",
      };
    } else if (latestCurrentVer !== null && !latestCurrentVer.integrityValid) {
      hardGate = {
        status: "invalid_evidence",
        label: "验证证据异常",
        failedIds: [],
        summary: latestCurrentVer.validationError ?? "当前方案程序验证报告损坏，无法核验硬性检查。",
      };
    } else if (isCurrentFinal && audit.missingFinalVerificationReport) {
      hardGate = {
        status: "invalid_evidence",
        label: "验证证据缺失",
        failedIds: [],
        summary: "缺少当前测试方案的 verification_report 必要证据记录，无法完成硬性检查核验。",
      };
    } else if (latestCurrentVer === null && latestAnyVer !== null) {
      hardGate = {
        status: "stale",
        label: "仅含旧方案硬性检查（已过期）",
        failedIds: [],
        summary: `仅有旧方案 ${latestAnyVer.verificationPlanVersion ?? "-"} 的历史硬性检查；当前方案 ${latestPlanForReq ?? "-"} 尚未完成重测，不得冒充当前通过。`,
      };
    } else if (hardChecks.length === 0) {
      hardGate = {
        status: "not_run",
        label: "尚未完成硬性检查",
        failedIds: [],
        summary: "需要当前测试方案的程序验证与封存 Diff 齐全后才可完成硬性检查。",
      };
    } else {
      const failedHard = hardChecks.filter((item) => !item.passed);
      if (failedHard.length === 0) {
        hardGate = {
          status: "passed",
          label: "硬性检查全部通过",
          failedIds: [],
          summary: `${String(hardChecks.length)}/${String(hardChecks.length)} 项硬性检查通过（允许路径、受保护路径、禁止行为静态检查）。`,
        };
      } else {
        hardGate = {
          status: "failed",
          label: "硬性检查失败（阻断交付）",
          failedIds: failedHard.map((item) => item.id),
          summary: failedHard.map((item) => `${item.id}: ${item.reason}`).join("；"),
        };
      }
    }

    let reviewGate: ReviewCandidateDetail["threeWayGate"]["reviewerJudgment"];
    if (latestCurrentReview !== null) {
      if (!latestCurrentReview.integrityValid) {
        reviewGate = {
          status: "invalid_evidence",
          label: "审阅证据损坏",
          verdict: null,
          summary: latestCurrentReview.validationError ?? "审阅报告损坏。",
        };
      } else if (latestCurrentReview.verdict === "approve" && latestCurrentReview.reviewerClaimedDeliveryEligible === true) {
        reviewGate = {
          status: "approved",
          label: "Reviewer 同意",
          verdict: "approve",
          summary: latestCurrentReview.summary ?? "Reviewer 同意当前候选（仍需编排器最终授权）。",
        };
      } else if (latestCurrentReview.verdict === "request_changes") {
        reviewGate = {
          status: "request_changes",
          label: "Reviewer 要求修改",
          verdict: "request_changes",
          summary: latestCurrentReview.summary ?? "Reviewer 指出实现缺陷并退回。",
        };
      } else if (latestCurrentReview.criteriaResults.some((c) => c.status === "insufficient_evidence")) {
        reviewGate = {
          status: "insufficient_evidence",
          label: "Reviewer 判定证据不足",
          verdict: latestCurrentReview.verdict,
          summary: latestCurrentReview.summary ?? "Reviewer 要求补充验证证据或澄清需求。",
        };
      } else {
        reviewGate = {
          status: "blocked",
          label: "Reviewer 阻断",
          verdict: latestCurrentReview.verdict,
          summary: latestCurrentReview.summary ?? "Reviewer 阻断当前候选。",
        };
      }
    } else if (isCurrentFinal && audit.missingFinalReviewReport) {
      reviewGate = {
        status: "invalid_evidence",
        label: "审阅证据缺失",
        verdict: null,
        summary: "当前最终候选已完成独立审阅或声称可交付，但缺少已登记的 review_report 必要证据记录。",
      };
    } else if (latestAnyReview !== null) {
      reviewGate = {
        status: "stale",
        label: "仅含旧计划审阅（已过期）",
        verdict: latestAnyReview.verdict,
        summary: `仅有旧方案 ${latestAnyReview.verificationPlanVersion ?? "-"} 的审阅记录；当前方案 ${latestPlanForReq ?? "-"} 尚未重新审阅。`,
      };
    } else {
      reviewGate = {
        status: "not_run",
        label: "Reviewer 未执行",
        verdict: null,
        summary: hardGate.status === "failed"
          ? "硬性检查已失败阻断流程，Reviewer 未执行。"
          : progGate.status === "failed"
            ? "程序验证未通过，候选已直接退回返工，Reviewer 未执行。"
            : "当前候选尚未进入独立审阅。",
      };
    }

    let authResult = orchestrator.verifyCandidateAuthorization(taskId, candidate.candidateId);
    if (task.status === "completed" && taskView.executionMode === "supervised_delivery" && !authResult.authorized) {
      authResult = { ...authResult, reason: taskView.result.diagnostic?.message ?? "任务已结束，不再授予重复交付权限。" };
    }
    if (authResult.authorized) {
      if (!diffIntegrityValid) {
        authResult = {
          ...authResult,
          authorized: false,
          failureCode: diffCheck.code ?? "candidate_diff_evidence_missing",
          reason: diffCheck.reason,
          matchedEvidenceIds: [],
        };
      } else if (isCurrentFinal && taskView.bindingIntegrity !== "valid") {
        authResult = {
          ...authResult,
          authorized: false,
          failureCode: "binding_integrity_failed",
          reason: "任务冻结绑定校验失败，编排器已拒绝采信当前授权。",
          matchedEvidenceIds: [],
        };
      } else if (isCurrentFinal && !taskView.configuration.valid) {
        authResult = {
          ...authResult,
          authorized: false,
          failureCode: "configuration_snapshot_invalid",
          reason: "冻结配置快照缺失或完整性校验失败，编排器已拒绝采信当前授权。",
          matchedEvidenceIds: [],
        };
      } else if (isCurrentFinal && (!taskView.result.fixtureDeliveryEligible || criticalInvalidCount > 0)) {
        authResult = {
          ...authResult,
          authorized: false,
          failureCode: taskView.result.diagnostic?.code ?? audit.criticalFailure?.code ?? "evidence_integrity_failed",
          reason: taskView.result.diagnostic?.message ?? audit.criticalFailure?.message ?? "最终候选必要证据或报告完整性校验未通过，授权已撤销。",
          matchedEvidenceIds: [],
        };
      }
    }

    // 7. Rework transition (A -> B)
    let reworkTransition: ReviewCandidateReworkTransition | null = null;
    if (candidate.round > 1) {
      const prevCandidate = allCandidates.find(
        (c) => c.requirementVersion === candidate.requirementVersion && c.round === candidate.round - 1,
      );
      const handoff = devReceivedHandoff ?? (() => {
        try {
          return orchestrator.resolveReworkHandoff(taskId, candidate.requirementVersion, candidate.round);
        } catch {
          return null;
        }
      })();
      if (prevCandidate !== undefined && handoff !== null) {
        const prevSet = new Set(prevCandidate.changedFiles);
        const currSet = new Set(candidate.changedFiles);
        reworkTransition = {
          previousCandidateId: prevCandidate.candidateId,
          previousRound: prevCandidate.round,
          previousCandidateDigest: prevCandidate.candidateDigest,
          verificationPlanVersion: handoff.verificationPlanVersion,
          failedCriteria: handoff.failedCriteria,
          minimalRepro: redactText(handoff.minimalRepro),
          expected: redactText(handoff.expected),
          actual: redactText(handoff.actual),
          handoffEvidenceRefs: handoff.evidenceRefs,
          includesTestSourceCode: false,
          changedFilesComparison: {
            previousFiles: prevCandidate.changedFiles,
            currentFiles: candidate.changedFiles,
            addedInCurrent: candidate.changedFiles.filter((f) => !prevSet.has(f)),
            removedFromPrevious: prevCandidate.changedFiles.filter((f) => !currSet.has(f)),
            presentInBoth: candidate.changedFiles.filter((f) => prevSet.has(f)),
          },
          reverifiedUnderPlanVersion: latestCurrentVer?.verificationPlanVersion ?? null,
          reverificationPassed: latestCurrentVer?.integrityValid ? latestCurrentVer.passed : null,
          rereviewVerdict: latestCurrentReview?.integrityValid ? latestCurrentReview.verdict : null,
          reworkResolved:
            latestCurrentVer?.integrityValid === true &&
            latestCurrentVer.passed === true &&
            hardGate.status === "passed" &&
            latestCurrentReview?.integrityValid === true &&
            latestCurrentReview.verdict === "approve",
        };
      }
    }

    // 8. Per-AC acceptance criteria evidence matrix
    const plansForReq = plansByReq.get(candidate.requirementVersion) ?? [];
    const criteriaEvidence = buildCriteriaMatrix({
      criteria: reqCriteria,
      requirementVersion: candidate.requirementVersion,
      baselineRef: task.baselineRef,
      candidate,
      lifecycleRole,
      plansForReq,
      latestPlanForReq,
      planRevByKey,
      verifications,
      hardChecks,
      hardGate,
      reviews,
      hasBaselineVerifierEvidence: detail.evidences.some(
        (ev) => ev.evidenceType === "baseline_verifier" && ev.requirementVersion === candidate.requirementVersion,
      ),
      finalCriticalInvalid: isCurrentFinal && (criticalInvalidCount > 0 || !diffIntegrityValid || taskView.bindingIntegrity !== "valid" || !taskView.configuration.valid),
      finalCriticalReason: isCurrentFinal ? (audit.criticalFailure?.message ?? (!diffIntegrityValid ? diffDiagnostic : null)) : null,
    });

    candidateDetails.push({
      candidateId: candidate.candidateId,
      round: candidate.round,
      requirementVersion: candidate.requirementVersion,
      sourceRunId: candidate.sourceRunId,
      candidateDigest: candidate.candidateDigest,
      diffSha256: candidate.diffSha256,
      snapshotSha256: candidate.snapshotSha256,
      status: candidate.status,
      lifecycleRole,
      lifecycleLabel: lifecycleLabelFor(lifecycleRole),
      isCurrentRequirement: isCurrentReq,
      isCurrentFinal,
      changedFiles: candidate.changedFiles,
      createdAt: candidate.createdAt,
      sealedAt: candidate.sealedAt,
      developerSummary: {
        evidenceId: devEv?.evidenceId ?? null,
        integrityValid: devIntegrityValid,
        diagnostic: devDiagnostic !== null ? redactText(devDiagnostic) : null,
        developerSessionId: devSessionId,
        unauthorizedPaths: devUnauthorizedPaths,
        symlinkViolations: devSymlinkViolations,
        receivedReworkHandoff: devReceivedHandoff,
      },
      diffSummary: {
        evidenceId: diffCheck.evidence?.evidenceId ?? null,
        integrityValid: diffIntegrityValid,
        diagnostic: diffDiagnostic !== null ? redactText(diffDiagnostic) : null,
        baselineRef: task.baselineRef,
        fileCount: diffFiles.length,
        additions: diffAdditions,
        deletions: diffDeletions,
        files: diffFiles,
      },
      verificationPlanVersions: [...new Set(verifications.map((v) => v.verificationPlanVersion).filter((v): v is string => v !== null))],
      currentPlanVersion: latestPlanForReq,
      verifications,
      hardChecks,
      historicalHardChecks,
      historicalHardChecksPlanVersion,
      reviews,
      threeWayGate: {
        programmaticVerification: progGate,
        hardChecks: hardGate,
        reviewerJudgment: reviewGate,
        orchestratorAuthorization: authResult,
      },
      reworkTransition,
      criteriaEvidence,
    });
  }

  return { candidateDetails, candidateReviewRawById };
}
