import {
  type ReviewVerificationRun, type ReviewReviewerRun, type ReviewCriterionTesterCase,
  type ReviewCriterionProgrammaticCase, type ReviewCriterionReviewerRecord,
  type ReviewCriterionEvidenceItem, type ReviewCandidateDetail,
} from "./reviewTypes.js";
import type { CriterionReviewStatus, CandidateLifecycleRole } from "../../shared/contracts/review.js";
import { redactText } from "../security/redaction.js";
import type { CandidateRecord, EvidenceRecord } from "../storage/stateTypes.js";
import { type NumberedAcceptanceCriterion } from "../types.js";
import type { V02BSealedTestPlan } from "../verification/planVerifier.js";
import type { V02CHardCheckResult, V02CPlanRevisionRecord } from "../orchestration/fourRole/types.js";

export function buildCriteriaMatrix(params: {
  readonly criteria: readonly NumberedAcceptanceCriterion[];
  readonly requirementVersion: number;
  readonly baselineRef: string;
  readonly candidate: CandidateRecord | null;
  readonly lifecycleRole: CandidateLifecycleRole;
  readonly plansForReq: readonly { readonly evidence: EvidenceRecord; readonly valid: boolean; readonly plan: V02BSealedTestPlan | null; readonly reason: string; readonly revision: number }[];
  readonly latestPlanForReq: string | null;
  readonly planRevByKey: ReadonlyMap<string, V02CPlanRevisionRecord>;
  readonly verifications: readonly ReviewVerificationRun[];
  readonly hardChecks: readonly V02CHardCheckResult[];
  readonly hardGate: ReviewCandidateDetail["threeWayGate"]["hardChecks"];
  readonly reviews: readonly ReviewReviewerRun[];
  readonly hasBaselineVerifierEvidence: boolean;
  readonly finalCriticalInvalid: boolean;
  readonly finalCriticalReason: string | null;
}): readonly ReviewCriterionEvidenceItem[] {
  const { criteria, requirementVersion, candidate, lifecycleRole, plansForReq, latestPlanForReq, planRevByKey, verifications, hardChecks, hardGate, reviews, finalCriticalInvalid, finalCriticalReason } = params;
  const latestCurrentVer = verifications.filter((v) => v.isCurrentPlan).at(-1) ?? null;
  const latestHistoricalValidVer = verifications.filter((v) => !v.isCurrentPlan && v.integrityValid).at(-1) ?? null;
  const latestCurrentRev = reviews.filter((r) => r.isCurrentPlan).at(-1) ?? null;
  const isHistoricalCandidate = lifecycleRole !== "current_final";

  return criteria.map((ac) => {
    const acId = ac.id.trim();
    const testerCases: ReviewCriterionTesterCase[] = [];
    for (const planEntry of plansForReq) {
      if (!planEntry.valid || planEntry.plan === null) continue;
      const planVersion = planEntry.plan.verificationPlanVersion;
      const revRec = planRevByKey.get(`${String(requirementVersion)}::${planVersion}`);
      const addedSet = new Set(revRec?.addedCaseIds ?? []);
      for (const item of planEntry.plan.expectedCases) {
        if (item.criterionId.trim() !== acId) continue;
        testerCases.push({
          caseId: item.caseId,
          title: redactText(item.title),
          expectedBehavior: redactText(item.expectedBehavior),
          verificationPlanVersion: planVersion,
          planRevision: planEntry.revision,
          isCurrentPlan: latestPlanForReq === planVersion,
          isAddedInRevision: planEntry.revision > 1 && addedSet.has(item.caseId),
          evidenceId: planEntry.evidence.evidenceId,
        });
      }
    }

    const currentProgrammaticResults: ReviewCriterionProgrammaticCase[] = [];
    const historicalProgrammaticResults: ReviewCriterionProgrammaticCase[] = [];
    for (const ver of verifications) {
      if (!ver.integrityValid || ver.verificationPlanVersion === null) continue;
      for (const c of ver.cases) {
        if (c.criterionId.trim() !== acId) continue;
        const mapped: ReviewCriterionProgrammaticCase = {
          caseId: c.caseId,
          name: c.name,
          passed: c.passed,
          minimalRepro: c.minimalRepro,
          expected: c.expected,
          actual: c.actual,
          message: c.message,
          verificationPlanVersion: ver.verificationPlanVersion,
          planRevision: ver.planRevision,
          isCurrentPlan: ver.isCurrentPlan,
          cleanReplayVerified: ver.cleanReplayVerified === true,
          protectedPathsUntouched: ver.protectedPathsUntouched === true,
          evidenceId: ver.evidenceId,
        };
        if (ver.isCurrentPlan) currentProgrammaticResults.push(mapped);
        else historicalProgrammaticResults.push(mapped);
      }
    }

    let reviewerCurrent: ReviewCriterionReviewerRecord | null = null;
    const reviewerHistorical: ReviewCriterionReviewerRecord[] = [];
    const reviewerRisks: string[] = [];
    for (const rev of reviews) {
      if (!rev.integrityValid) continue;
      const found = rev.criteriaResults.find((item) => item.id.trim() === acId);
      if (found === undefined) continue;
      const mapped: ReviewCriterionReviewerRecord = {
        status: found.status,
        evidence: found.evidence,
        verdict: rev.verdict,
        reviewId: rev.reviewId,
        verificationPlanVersion: rev.verificationPlanVersion,
        planRevision: rev.planRevision,
        isCurrentPlan: rev.isCurrentPlan,
        evidenceId: rev.evidenceId,
      };
      if (rev.isCurrentPlan) {
        reviewerCurrent = mapped;
        if (found.status !== "pass") reviewerRisks.push(`${acId}: ${found.evidence}`);
      } else {
        reviewerHistorical.push(mapped);
      }
    }
    if (latestCurrentRev !== null && latestCurrentRev.integrityValid) {
      for (const risk of latestCurrentRev.risks) {
        if (risk.includes(acId) || risk.includes("独立性")) reviewerRisks.push(risk);
      }
    }

    const currentCasesPass = currentProgrammaticResults.length > 0 && currentProgrammaticResults.every((c) => c.passed);
    const currentCasesFail = currentProgrammaticResults.some((c) => !c.passed);
    const historicalCasesFail = historicalProgrammaticResults.some((c) => !c.passed);
    const hardCheckFailed = hardGate.status === "failed";
    const hardCheckAffectsThisAc = hardCheckFailed && (acId === "AC-4" || hardGate.failedIds.includes("allowed_paths_only"));

    let status: CriterionReviewStatus;
    let statusReason: string;
    if (candidate === null) {
      if (finalCriticalInvalid) {
        status = "invalidated";
        statusReason = finalCriticalReason !== null
          ? `当前任务必要证据缺失或校验失败，验收结论不可采信：${finalCriticalReason}`
          : "当前任务必要证据缺失或校验失败，验收结论不可采信。";
      } else {
        status = "not_executed";
        statusReason = "尚无封存候选与程序验证记录，不得视为通过。";
      }
    } else if (lifecycleRole === "invalidated") {
      status = "invalidated";
      statusReason = "该候选属于旧需求版本或已失效，所有历史验收结论均已作废。";
    } else if (finalCriticalInvalid) {
      status = "invalidated";
      statusReason = finalCriticalReason !== null
        ? `当前最终候选必要证据缺失或校验失败，该验收项结论不可采信：${finalCriticalReason}`
        : "当前最终候选必要证据、配置快照或任务绑定校验失败，该验收项结论不可采信。";
    } else if (latestCurrentVer !== null && !latestCurrentVer.integrityValid) {
      status = "invalidated";
      statusReason = `当前测试方案下的验证证据校验失败：${latestCurrentVer.validationError ?? "证据损坏"}`;
    } else if (latestCurrentRev !== null && !latestCurrentRev.integrityValid) {
      status = "invalidated";
      statusReason = `当前测试方案下的审阅证据校验失败：${latestCurrentRev.validationError ?? "证据损坏"}`;
    } else if (currentCasesFail || (currentProgrammaticResults.length === 0 && isHistoricalCandidate && historicalCasesFail)) {
      status = "failed";
      statusReason = isHistoricalCandidate
        ? "历史候选在该验收项的程序验证中失败，并已触发返工或阻断。"
        : "当前测试方案下的程序实测未通过。";
    } else if (hardCheckAffectsThisAc) {
      status = "failed";
      statusReason = `程序用例虽未直接报错，但硬性检查失败（${hardGate.failedIds.join(", ")}）阻断该项。`;
    } else if (isHistoricalCandidate) {
      status = "invalidated";
      statusReason = "历史候选已被后续返工候选替代或退回；其历史测试通过记录不能作为当前有效验收结论。";
    } else if (currentProgrammaticResults.length === 0) {
      if (historicalProgrammaticResults.length > 0) {
        status = "invalidated";
        statusReason = "测试方案已修订，旧方案下的验证记录已失效，当前方案尚未完成重测。";
      } else {
        status = "not_executed";
        statusReason = "当前候选尚未执行该验收项的程序验证。";
      }
    } else if (hardCheckFailed) {
      status = "insufficient_evidence";
      statusReason = `程序用例通过，但全局硬性检查失败（${hardGate.failedIds.join(", ")}）已阻断独立审阅与交付授权。`;
    } else if (reviewerCurrent === null) {
      status = "insufficient_evidence";
      statusReason = reviewerHistorical.length > 0
        ? "程序已按最新测试方案重测通过，但 Reviewer 尚未按最新方案重新审阅（旧方案审阅已失效）。"
        : "程序实测已通过，但 Reviewer 尚未执行独立审阅，不得将未审阅视为最终通过。";
    } else if (reviewerCurrent.status === "fail") {
      status = "failed";
      statusReason = `Reviewer 独立判定不通过：${reviewerCurrent.evidence}`;
    } else if (reviewerCurrent.status === "insufficient_evidence") {
      status = "insufficient_evidence";
      statusReason = `Reviewer 判定证据不足：${reviewerCurrent.evidence}`;
    } else if (currentCasesPass && reviewerCurrent.status === "pass" && hardGate.status === "passed") {
      status = "passed";
      statusReason = `当前方案 ${latestPlanForReq ?? "-"} 程序实测、硬性检查与 Reviewer 独立审阅均已通过。`;
    } else {
      status = "insufficient_evidence";
      statusReason = "尚缺少完整的程序验证、硬性检查或独立审阅闭环证据。";
    }

    const provenance: string[] = [];
    if (testerCases.length > 0) provenance.push(`Tester 独立用例 (${String(testerCases.filter((c) => c.isCurrentPlan).length)} 项当前 / ${String(testerCases.length)} 项总计)`);
    if (currentProgrammaticResults.length > 0) provenance.push(`程序验证 (${latestPlanForReq ?? "-"})`);
    else if (historicalProgrammaticResults.length > 0) provenance.push("仅历史方案程序验证（已过期）");
    if (hardChecks.length > 0) provenance.push(`硬性检查 (${String(hardChecks.filter((h) => h.passed).length)}/${String(hardChecks.length)})`);
    else if (hardGate.status === "stale") provenance.push("硬性检查（旧方案已过期）");
    if (reviewerCurrent !== null) provenance.push(`Reviewer 独立审阅 (${reviewerCurrent.verificationPlanVersion ?? "-"})`);
    else if (reviewerHistorical.length > 0) provenance.push("仅历史方案审阅（已过期）");
    if (provenance.length === 0) provenance.push("尚无实测或审阅记录");

    const candidateVerStale = currentProgrammaticResults.length === 0 && historicalProgrammaticResults.length > 0;
    const cleanReplayStale = latestCurrentVer === null && latestHistoricalValidVer !== null;
    const hardChecksStale = hardGate.status === "stale";

    return {
      id: acId,
      description: redactText(ac.description),
      verificationMethod: ac.verificationMethod !== undefined ? redactText(ac.verificationMethod) : null,
      requirementVersion,
      candidateId: candidate?.candidateId ?? null,
      status,
      statusReason,
      isHistoricalConclusion: isHistoricalCandidate,
      hardCheckBlocked: hardCheckFailed,
      verificationPlanVersion: latestPlanForReq,
      testerCases,
      currentProgrammaticResults,
      historicalProgrammaticResults,
      verificationLayers: {
        baselineVerification: {
          recorded: params.hasBaselineVerifierEvidence,
          summary: params.hasBaselineVerifierEvidence
            ? `已记录独立基线验证证据（基线 ${params.baselineRef.slice(0, 12)}）。`
            : `未记录独立 baseline_verifier 报告（仅冻结基线摘要 ${params.baselineRef.slice(0, 12)}，不伪造基线通过）。`,
        },
        candidateVerification: {
          executed: currentProgrammaticResults.length > 0,
          stale: candidateVerStale,
          passed: currentProgrammaticResults.length > 0 ? currentCasesPass : null,
          summary: currentProgrammaticResults.length > 0
            ? `当前方案 ${latestPlanForReq ?? "-"} 执行 ${String(currentProgrammaticResults.length)} 项用例，通过 ${String(currentProgrammaticResults.filter((c) => c.passed).length)} 项。`
            : candidateVerStale
              ? `仅有旧方案验证记录（${String(historicalProgrammaticResults.length)} 项已过期），当前方案 ${latestPlanForReq ?? "-"} 尚未重测。`
              : "当前候选尚无程序验证记录。",
        },
        cleanCopyReplay: {
          executed: latestCurrentVer?.integrityValid === true,
          stale: cleanReplayStale,
          passed: latestCurrentVer?.integrityValid === true ? latestCurrentVer.cleanReplayVerified : null,
          summary: latestCurrentVer?.integrityValid === true
            ? (latestCurrentVer.cleanReplayVerified ? "干净副本应用补丁重放已验证通过。" : "干净副本重放未通过。")
            : cleanReplayStale
              ? `旧方案 ${latestHistoricalValidVer?.verificationPlanVersion ?? "-"} 的干净副本重放已过期；当前方案尚未重放验证。`
              : "尚无当前方案干净副本重放记录。",
        },
        hardChecks: {
          executed: hardChecks.length > 0,
          stale: hardChecksStale,
          passed: hardChecks.length > 0 ? hardChecks.every((h) => h.passed) : null,
          failedIds: hardChecks.filter((h) => !h.passed).map((h) => h.id),
          summary: hardGate.summary,
        },
      },
      reviewerCurrent,
      reviewerHistorical,
      reviewerRisks: [...new Set(reviewerRisks)],
      provenance,
    };
  });
}
