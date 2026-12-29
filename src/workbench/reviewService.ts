import { buildCriteriaMatrix } from "./criteriaMatrix.js";
import { indexPlans, buildCandidateReview } from "./candidateReview.js";
import { buildReviewTimeline } from "./reviewTimeline.js";
import {
  type ReviewCandidateDetail, type ReviewEvidenceDiagnosticItem, type ReviewCommitSuggestion,
  type ReviewHistoricalVerificationFallback, type ReviewHistoricalReviewFallback,
  type TaskReviewBundle, type CandidateDiffResponse, type ControlledEvidenceResponse,
} from "./reviewTypes.js";
import { projectDecisionNotificationSummary } from "./notificationSummary.js";
import type { DeliveryVerificationStatus, DeliveryReviewStatus } from "../../shared/contracts/review.js";
import { projectNotificationSchedule } from "../../shared/contracts/review.js";
import { parseUnifiedDiff } from "../workspace/diffParser.js";
import { buildDefaultDeliveryBranch } from "../delivery/gitPrimitives.js";
import { redactText, redactUnknown } from "../security/redaction.js";
import { InvalidUsageRowError, type SqliteStateStore } from "../storage/stateStore.js";
import { isRecord, isSafeRelativePosixPath, type NumberedAcceptanceCriterion } from "../types.js";
import { V02COrchestrator } from "../orchestration/fourRole/orchestrator.js";
import {
  auditTaskEvidences, createEvidenceValidationContext, validateCandidateDiffEvidence,
  validateRegisteredEvidence,
} from "./evidenceValidator.js";
import { WorkbenchTaskError, type WorkbenchTaskExecutionMode, type WorkbenchTaskService } from "./taskService.js";
export {
  type ReviewTimelineDependency, type ReviewTimelineAttempt, type ReviewTimelineNode,
  type
  ReviewEventHighlight, type ReviewVerificationRun, type ReviewReviewerRun,
  type
  ReviewCriterionTesterCase, type ReviewCriterionProgrammaticCase,
  type
  ReviewCriterionReviewerRecord, type ReviewCriterionEvidenceItem,
  type
  ReviewCandidateReworkTransition, type ReviewCandidateDetail,
  type ReviewEvidenceDiagnosticItem, type ReviewCommitSuggestion,
  type ReviewHistoricalVerificationFallback, type
  ReviewHistoricalReviewFallback,
  type ReviewDeliverySummary, type ReviewDecisionRecord, type
  TaskReviewBundle,
  type CandidateDiffResponse, type ControlledEvidenceResponse,
} from "./reviewTypes.js";
export {
  type ReviewDecisionNotificationSummary, projectDecisionNotificationSummary,
} from "./notificationSummary.js";

const SAFE_ID_PATTERN = /^[A-Za-z0-9._-]{1,120}$/;
const MAX_EVIDENCE_TEXT_CHARS = 120_000;

export type {
  CriterionReviewStatus,
  CandidateLifecycleRole,
  EvidenceImpactScope,
  DeliveryVerificationStatus,
  DeliveryReviewStatus,
} from "../../shared/contracts/review.js";

export interface WorkbenchReviewServiceOptions {
  readonly stateStore: SqliteStateStore;
  readonly taskService: WorkbenchTaskService;
}

function assertSafeId(value: string, field: string): string {
  if (!SAFE_ID_PATTERN.test(value)) {
    throw new WorkbenchTaskError(400, "validation_error", `${field} 格式无效。`);
  }
  return value;
}

function buildDeterministicCommitSuggestion(params: {
  readonly isProfileDrill: boolean;
  readonly executionMode: WorkbenchTaskExecutionMode | null;
  readonly title: string;
  readonly requirement: string | null;
  readonly requirementVersion: number;
  readonly candidate: ReviewCandidateDetail | null;
  readonly eligibleForUse: boolean;
  readonly reviewRecord: Readonly<Record<string, unknown>> | null;
}): ReviewCommitSuggestion {
  if (params.reviewRecord !== null) {
    const rawSuggested = params.reviewRecord["suggestedCommitMessage"] ?? params.reviewRecord["commitMessageDraft"];
    if (typeof rawSuggested === "string" && rawSuggested.trim().length > 0) {
      const cleaned = redactText(rawSuggested.trim());
      return {
        message: cleaned,
        source: "sealed_review_report",
        sourceLabel: "已封存 Reviewer 审阅报告",
        note: params.eligibleForUse
          ? "来自已通过 SHA-256 与结构校验的 Reviewer 审阅报告；仅展示与复制，不会执行 git add/commit/push。"
          : "来自已封存审阅报告，但当前候选尚未满足本地交付条件，仅作草案参考，不得用于提交。",
        eligibleForUse: params.eligibleForUse,
      };
    }
  }

  const rawSubject = redactText(params.title).replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  const alreadyConventional = /^(feat|fix|docs|refactor|test|chore)(\([^)]+\))?:\s+/.test(rawSubject);
  let subjectLine: string;
  if (alreadyConventional) {
    subjectLine = rawSubject.slice(0, 72);
  } else {
    const reqText = `${rawSubject} ${params.requirement ?? ""}`;
    const looksLikeFix = /(修复|缺陷|故障|bug|error|异常)/i.test(reqText) && !/^(增加|新增|支持|实现)/.test(rawSubject);
    const prefix = looksLikeFix ? "fix" : "feat";
    const body = rawSubject.length > 0 ? rawSubject : "完成本地验证候选改动";
    subjectLine = `${prefix}: ${body}`.slice(0, 72);
  }
  const changedFiles = params.candidate?.changedFiles ?? [];
  const changedCount = changedFiles.length;
  const fileScope = changedCount > 0
    ? changedFiles.slice(0, 5).join(", ") + (changedCount > 5 ? ` 等 ${String(changedCount)} 个文件` : "")
    : "尚无封存改动文件";
  let verificationScope = "任务绑定不可用，无法确认执行模式";
  if (params.executionMode === "supervised_delivery") {
    verificationScope = "受控项目交付（隔离副本验证，推送须单独确认）";
  } else if (params.executionMode === "isolated_project_practice") {
    verificationScope = "隔离项目演练（离线角色替身，验证范围限受控副本，未执行目标仓库脚本，未授权真实交付）";
  } else if (params.executionMode === "offline_mock_fixture") {
    verificationScope = params.isProfileDrill ? "项目档案离线演练（隔离副本，未授权真实交付）" : "离线 Mock 固定样例演练（非真实仓库交付）";
  }
  const detailLines = [
    subjectLine,
    "",
    `需求版本：R${String(params.requirementVersion)}${params.candidate !== null ? ` · 候选 ${params.candidate.candidateId}（第 ${String(params.candidate.round)} 轮）` : ""}`,
    `变更范围：${fileScope}`,
    `验证口径：${verificationScope}`,
  ];
  return {
    message: detailLines.join("\n"),
    source: "deterministic_local_fallback",
    sourceLabel: "本地确定性生成（非 Reviewer 原始输出）",
    note: params.eligibleForUse
      ? "当前封存审阅报告未包含提交建议字段；该建议基于冻结任务意图与已验证候选信息在本地确定性生成，未调用额外模型，也不会执行 git add/commit/push。"
      : "当前候选尚未满足本地交付条件，此建议仅基于冻结任务信息本地确定性生成供草案参考，不代表允许提交或推送。",
    eligibleForUse: params.eligibleForUse,
  };
}

export class WorkbenchReviewService {
  private readonly stateStore: SqliteStateStore;
  private readonly taskService: WorkbenchTaskService;

  constructor(options: WorkbenchReviewServiceOptions) {
    this.stateStore = options.stateStore;
    this.taskService = options.taskService;
  }

  getReview(taskId: string): TaskReviewBundle {
    assertSafeId(taskId, "taskId");
    const task = this.taskService.getTaskRecord(taskId);
    let taskView = this.taskService.get(taskId);
    const orchestrator = new V02COrchestrator(this.stateStore, task.evidenceDir, { now: () => this.taskService.nowMs() });
    const detail = orchestrator.getBaseOrchestrator().getTaskDetail(taskId);
    if (detail === null) {
      throw new WorkbenchTaskError(500, "task_detail_unavailable", "任务运行明细不可读取，无法构建审阅视图。");
    }
    const decisions = this.stateStore.listV02CDecisions(taskId);
    const disagreements = this.stateStore.listV02CDisagreements(taskId);
    const planRevisions = this.stateStore.listV02CPlanRevisions(taskId);
    const failureObservations = this.stateStore.listV02CFailureObservations(taskId);
    let usageEntries: ReturnType<SqliteStateStore["listV02CUsage"]>;
    try { usageEntries = this.stateStore.listV02CUsage(taskId); }
    catch (error) {
      if (!(error instanceof InvalidUsageRowError)) throw error;
      throw new WorkbenchTaskError(409, "budget_ledger_mismatch", "任务用量台账损坏，请核查原始记录。");
    }

    const validationCtx = createEvidenceValidationContext(task, detail, orchestrator, planRevisions);
    const { reqByVersion } = validationCtx;
    const allCandidates = [...detail.candidates].sort(
      (a, b) =>
        a.requirementVersion - b.requirementVersion ||
        a.round - b.round ||
        a.createdAt.localeCompare(b.createdAt) ||
        a.candidateId.localeCompare(b.candidateId),
    );
    const currentReqCandidates = allCandidates.filter(
      (c) => c.requirementVersion === task.currentRequirementVersion,
    );
    const finalCandidate = currentReqCandidates.at(-1) ?? null;

    const planIndex = indexPlans(validationCtx);
    const { sortedPlanRevs, planRevByKey, plansByReq } = planIndex;
    const audit = auditTaskEvidences(validationCtx, {
      finalCandidate,
      failureObservations,
      disagreements,
    });
    const currentReqLatestPlanVersion = audit.currentPlanVersion;
    const { collabReport, collabReportError, designReportError, criticalInvalidCount, historicalInvalidCount } = audit;
    const rawV02cSnapshot = task.configSnapshot["v02c"];
    const persistedV02cScenario = isRecord(rawV02cSnapshot) && typeof rawV02cSnapshot["scenario"] === "string"
      ? rawV02cSnapshot["scenario"]
      : null;

    if ((criticalInvalidCount > 0 || collabReportError !== null || designReportError !== null) && taskView.result.fixtureDeliveryEligible) {
      const failure = audit.criticalFailure;
      taskView = {
        ...taskView,
        result: {
          ...taskView.result,
          integrityValid: false,
          fixtureStatus: null,
          fixtureDeliveryEligible: false,
          realDeliveryAuthorized: false,
          diagnostic: {
            code: failure?.code ?? (designReportError !== null
              ? "design_report_validation_failed"
              : collabReportError !== null
                ? "report_validation_failed"
                : "critical_evidence_integrity_failed"),
            message: failure?.message ?? designReportError ?? collabReportError ?? "最终候选必要证据缺失、被篡改或包含非法符号链接，已撤销当前有效结论展示。",
          },
        },
      };
    }

    const { candidateDetails, candidateReviewRawById } = buildCandidateReview(
      validationCtx, audit, taskView, allCandidates, finalCandidate, planIndex,
    );
    const currentReq = reqByVersion.get(task.currentRequirementVersion);
    const fallbackCriteria: readonly NumberedAcceptanceCriterion[] =
      currentReq !== undefined && currentReq.acceptanceCriteria.length > 0
        ? currentReq.acceptanceCriteria
        : (taskView.binding?.fixture.acceptanceCriteria ?? []);
    const fallbackCriteriaEvidence = buildCriteriaMatrix({
      criteria: fallbackCriteria,
      requirementVersion: task.currentRequirementVersion,
      baselineRef: task.baselineRef,
      candidate: null,
      lifecycleRole: "current_final",
      plansForReq: plansByReq.get(task.currentRequirementVersion) ?? [],
      latestPlanForReq: currentReqLatestPlanVersion,
      planRevByKey,
      verifications: [],
      hardChecks: [],
      hardGate: { status: "not_run", label: "尚未执行硬性检查", failedIds: [], summary: "尚无封存候选。" },
      reviews: [],
      hasBaselineVerifierEvidence: detail.evidences.some(
        (ev) => ev.evidenceType === "baseline_verifier" && ev.requirementVersion === task.currentRequirementVersion,
      ),
      finalCriticalInvalid: criticalInvalidCount > 0 || taskView.bindingIntegrity !== "valid" || !taskView.configuration.valid,
      finalCriticalReason: audit.criticalFailure?.message ?? null,
    });

    const { timelineNodes, events, deduplicatedEventCount, rejectedEventCount } =
      buildReviewTimeline(validationCtx, usageEntries, planRevByKey);

    const finalCandidateDetail = finalCandidate !== null
      ? (candidateDetails.find((c) => c.candidateId === finalCandidate.candidateId) ?? null)
      : null;
    const defaultCandidateDetail = finalCandidateDetail ?? candidateDetails.at(-1) ?? null;

    const activeBlockers: string[] = [];
    if (taskView.bindingIntegrity !== "valid") {
      activeBlockers.push("任务冻结绑定完整性校验失败，当前结果不可采信。");
    }
    if (!taskView.configuration.valid) {
      activeBlockers.push(`冻结四角色配置快照异常：${redactText(String(taskView.configuration.diagnostic?.["message"] ?? "快照不可用"))}`);
    }
    if (criticalInvalidCount > 0) {
      activeBlockers.push(
        `最终候选必要证据链存在 ${String(audit.missingCount)} 项缺失、${String(audit.corruptedCount)} 项损坏或身份不匹配，已撤销有效授权展示。`,
      );
    }
    if (collabReportError !== null) {
      activeBlockers.push(`汇总报告校验异常：${redactText(collabReportError)}`);
    }
    if (designReportError !== null) {
      activeBlockers.push(`设计报告校验异常：${redactText(designReportError)}`);
    }
    if (
      !taskView.result.fixtureDeliveryEligible &&
      taskView.result.diagnostic !== null &&
      [
        "project_unregistered",
        "project_permissions_changed",
        "project_unavailable",
        "repository_identity_mismatch",
        "project_head_changed",
        "project_branch_changed",
        "project_baseline_missing",
        "delivery_record_corrupted",
      ].includes(taskView.result.diagnostic.code)
    ) {
      activeBlockers.push(redactText(taskView.result.diagnostic.message));
    }
    const pendingDecisions = decisions.filter((d) => d.status === "pending");
    const nowMs = this.taskService.nowMs();
    for (const pending of pendingDecisions) {
      const expired = Date.parse(pending.expiresAt) <= nowMs;
      activeBlockers.push(
        expired
          ? `人工裁决已过期（不会自动批准）：${redactText(pending.question)}`
          : `等待本地人工裁决：${redactText(pending.question)}`,
      );
    }
    if (taskView.recovery.viewOnlyAfterRestart) {
      activeBlockers.push(
        taskView.controls.canResume
          ? "服务重启后不会自动续跑；已通过只读恢复检查，可由用户手动确认安全恢复。"
          : "服务重启后不会自动续跑；当前存在未解决的恢复阻断，仅支持只读查看。",
      );
    }
    const completedDelivery = taskView.executionMode === "supervised_delivery" && task.status === "completed";
    if (task.status !== "ready_for_delivery" && !completedDelivery && pendingDecisions.length === 0) {
      activeBlockers.push(`当前任务状态为 ${task.status}${task.failureCode !== null ? `（${task.failureCode}）` : ""}：${redactText(task.statusReason ?? "尚未达到本地可交付状态。")}`);
    }
    if (finalCandidateDetail !== null) {
      if (!finalCandidateDetail.diffSummary.integrityValid) {
        activeBlockers.push(`候选 Diff 证据校验失败：${finalCandidateDetail.diffSummary.diagnostic ?? "缺少有效的 candidate_diff 登记证据。"}`);
      }
      if (finalCandidateDetail.threeWayGate.hardChecks.status === "failed") {
        activeBlockers.push(`硬性检查未通过：${finalCandidateDetail.threeWayGate.hardChecks.summary}`);
      } else if (finalCandidateDetail.threeWayGate.hardChecks.status === "stale") {
        activeBlockers.push(`硬性检查已过期：${finalCandidateDetail.threeWayGate.hardChecks.summary}`);
      }
      if (finalCandidateDetail.threeWayGate.programmaticVerification.status === "failed") {
        activeBlockers.push(`程序验证未通过：${finalCandidateDetail.threeWayGate.programmaticVerification.summary}`);
      } else if (finalCandidateDetail.threeWayGate.programmaticVerification.status === "stale") {
        activeBlockers.push(`程序验证已过期：${finalCandidateDetail.threeWayGate.programmaticVerification.summary}`);
      }
      if (
        finalCandidateDetail.threeWayGate.reviewerJudgment.status !== "approved" &&
        finalCandidateDetail.threeWayGate.hardChecks.status !== "failed" &&
        finalCandidateDetail.threeWayGate.programmaticVerification.status === "passed"
      ) {
        activeBlockers.push(`Reviewer 未批准：${finalCandidateDetail.threeWayGate.reviewerJudgment.summary}`);
      }
      if (!finalCandidateDetail.threeWayGate.orchestratorAuthorization.authorized && task.status === "ready_for_delivery") {
        activeBlockers.push(`编排器授权未通过：${redactText(finalCandidateDetail.threeWayGate.orchestratorAuthorization.reason)}`);
      }
    } else if (task.status === "ready_for_delivery") {
      activeBlockers.push("当前需求版本尚无封存候选。");
    }

    const fixtureDeliveryEligible = taskView.result.fixtureDeliveryEligible && finalCandidateDetail?.threeWayGate.orchestratorAuthorization.authorized === true;
    if (taskView.result.fixtureDeliveryEligible && !fixtureDeliveryEligible) {
      taskView = {
        ...taskView,
        result: {
          ...taskView.result,
          integrityValid: false,
          fixtureStatus: null,
          fixtureDeliveryEligible: false,
          realDeliveryAuthorized: false,
          diagnostic: {
            code: finalCandidateDetail?.threeWayGate.orchestratorAuthorization.failureCode ?? "candidate_authorization_revoked",
            message: finalCandidateDetail?.threeWayGate.orchestratorAuthorization.reason ?? "最终候选未通过授权复核。",
          },
        },
      };
    }

    const isProfileDrill = taskView.binding?.fixture.kind === "project_profile_offline_drill";
    const isIsolatedPractice = taskView.executionMode === "isolated_project_practice";
    const isSupervisedDelivery = taskView.executionMode === "supervised_delivery";
    const isSupervisedFakeCli = isSupervisedDelivery && task.configSnapshot["sourceMode"] === "fake_cli";
    const remainingRisks: string[] = isSupervisedDelivery
      ? isSupervisedFakeCli
        ? [
            "受控交付任务使用可信宿主配置的 fake_cli 离线角色替身（simulated=true），未调用付费模型；仅允许交付到本地临时裸仓库。",
            "Token 与实际模型费用保持 unknown；独立性仅停留在会话与配置层级，不代表严格跨模型真实核验。",
          ]
        : []
      : isIsolatedPractice
        ? [
            "当前任务为隔离项目端到端演练（isolated_project_practice），在受控临时副本上由离线角色替身与受控本地 Vite + Playwright 工具链实测，未修改原登记仓库，未执行目标仓库脚本，realDeliveryAuthorized 固定为 false。",
            "Token 与实际模型费用保持 unknown；独立性仅停留在离线配置/会话层级，不代表严格跨模型真实核验。",
          ]
        : [
            isProfileDrill
              ? "项目档案演练使用离线角色和隔离副本。交付仅限测试进程指定的临时裸库，真实交付权限关闭。"
              : "当前任务为离线 Mock 固定样例演练（offline_mock_fixture），未在真实登记仓库执行，realDeliveryAuthorized 固定为 false。",
            "Token 与实际模型费用保持 unknown；独立性仅停留在离线配置/会话层级，不代表严格跨模型真实核验。",
          ];
    if (historicalInvalidCount > 0) {
      remainingRisks.push(`存在 ${String(historicalInvalidCount)} 项历史非必要证据异常（不影响当前最终候选授权链，但建议复核原因）。`);
    }
    if (finalCandidateDetail !== null) {
      const latestRev = finalCandidateDetail.reviews.filter((r) => r.isCurrentPlan && r.integrityValid).at(-1);
      if (latestRev !== undefined) {
        for (const risk of latestRev.risks) remainingRisks.push(risk);
      }
      if (finalCandidateDetail.reworkTransition !== null && !finalCandidateDetail.reworkTransition.reworkResolved) {
        remainingRisks.push("返工后尚未完成全量重测与重新审阅。");
      }
    }
    const unmetConditions = fixtureDeliveryEligible || (completedDelivery && taskView.result.integrityValid && !activeBlockers.length)
      ? []
      : (activeBlockers.length > 0 ? [...new Set(activeBlockers)] : ["当前任务尚未满足本地离线交付条件。"]);

    // P1-4: Current delivery verification & review summary MUST strictly use current-plan valid evidence only.
    const finalCurrentVerRaw = finalCandidateDetail?.verifications.filter((v) => v.isCurrentPlan).at(-1) ?? null;
    const finalCurrentVerValid = finalCurrentVerRaw !== null && finalCurrentVerRaw.integrityValid ? finalCurrentVerRaw : null;
    const finalHistoricalVerValid = finalCandidateDetail?.verifications.filter((v) => !v.isCurrentPlan && v.integrityValid).at(-1) ?? null;

    let deliveryVerStatus: DeliveryVerificationStatus;
    let deliveryVerDiagnostic: string | null = null;
    if (finalCurrentVerRaw !== null && !finalCurrentVerRaw.integrityValid) {
      deliveryVerStatus = "corrupted";
      deliveryVerDiagnostic = finalCurrentVerRaw.validationError ?? "当前测试方案的验证报告校验失败。";
    } else if (finalCurrentVerValid !== null) {
      deliveryVerStatus = finalCurrentVerValid.passed === true ? "passed" : "failed";
      if (finalCurrentVerValid.passed !== true) {
        deliveryVerDiagnostic = finalCurrentVerValid.sanitizedError ?? finalCurrentVerValid.summary;
      }
    } else if (audit.missingFinalVerificationReport) {
      deliveryVerStatus = "missing";
      deliveryVerDiagnostic = "当前最终候选已完成验证或声称可交付，但缺少已登记的 verification_report 必要证据记录。";
    } else if (finalHistoricalVerValid !== null) {
      deliveryVerStatus = "stale";
      deliveryVerDiagnostic = `当前测试方案 ${currentReqLatestPlanVersion ?? "-"} 尚未完成重测；旧方案 ${finalHistoricalVerValid.verificationPlanVersion ?? "-"} 的历史记录已过期，不得冒充当前验证结论。`;
    } else {
      deliveryVerStatus = "not_executed";
      deliveryVerDiagnostic = null;
    }

    const verificationHistoricalFallback: ReviewHistoricalVerificationFallback | null =
      finalCurrentVerRaw === null && !audit.missingFinalVerificationReport && finalHistoricalVerValid !== null
        ? {
            planVersion: finalHistoricalVerValid.verificationPlanVersion,
            passed: finalHistoricalVerValid.passed,
            totalCases: finalHistoricalVerValid.totalTests ?? 0,
            passedCases: finalHistoricalVerValid.passedTests ?? 0,
            failedCases: finalHistoricalVerValid.failedTests ?? 0,
            cleanReplayVerified: finalHistoricalVerValid.cleanReplayVerified,
            hardChecksPassed: finalCandidateDetail?.historicalHardChecks.filter((item) => item.passed).length ?? 0,
            hardChecksTotal: finalCandidateDetail?.historicalHardChecks.length ?? 0,
            statusLabel: "已过期（旧测试方案）",
          }
        : null;

    const finalCurrentRevRaw = finalCandidateDetail?.reviews.filter((r) => r.isCurrentPlan).at(-1) ?? null;
    const finalCurrentRevValid = finalCurrentRevRaw !== null && finalCurrentRevRaw.integrityValid ? finalCurrentRevRaw : null;
    const finalHistoricalRevValid = finalCandidateDetail?.reviews.filter((r) => !r.isCurrentPlan && r.integrityValid).at(-1) ?? null;

    let deliveryRevStatus: DeliveryReviewStatus;
    let deliveryRevDiagnostic: string | null = null;
    if (finalCurrentRevRaw !== null && !finalCurrentRevRaw.integrityValid) {
      deliveryRevStatus = "corrupted";
      deliveryRevDiagnostic = finalCurrentRevRaw.validationError ?? "当前测试方案的审阅报告校验失败。";
    } else if (finalCurrentRevValid !== null) {
      if (finalCurrentRevValid.verdict === "approve" && finalCurrentRevValid.reviewerClaimedDeliveryEligible === true) {
        deliveryRevStatus = "approved";
      } else if (finalCurrentRevValid.verdict === "request_changes") {
        deliveryRevStatus = "request_changes";
        deliveryRevDiagnostic = finalCurrentRevValid.summary;
      } else if (finalCurrentRevValid.criteriaResults.some((c) => c.status === "insufficient_evidence")) {
        deliveryRevStatus = "insufficient_evidence";
        deliveryRevDiagnostic = finalCurrentRevValid.summary;
      } else {
        deliveryRevStatus = "blocked";
        deliveryRevDiagnostic = finalCurrentRevValid.summary;
      }
    } else if (audit.missingFinalReviewReport) {
      deliveryRevStatus = "missing";
      deliveryRevDiagnostic = "当前最终候选已完成审阅或声称可交付，但缺少已登记的 review_report 必要证据记录。";
    } else if (finalHistoricalRevValid !== null) {
      deliveryRevStatus = "stale";
      deliveryRevDiagnostic = `当前测试方案 ${currentReqLatestPlanVersion ?? "-"} 尚未重新审阅；旧方案 ${finalHistoricalRevValid.verificationPlanVersion ?? "-"} 的审阅结论已过期。`;
    } else {
      deliveryRevStatus = "not_executed";
      deliveryRevDiagnostic = null;
    }

    const reviewHistoricalFallback: ReviewHistoricalReviewFallback | null =
      finalCurrentRevRaw === null && !audit.missingFinalReviewReport && finalHistoricalRevValid !== null
        ? {
            planVersion: finalHistoricalRevValid.verificationPlanVersion,
            verdict: finalHistoricalRevValid.verdict,
            summary: finalHistoricalRevValid.summary,
            statusLabel: "已过期（旧测试方案）",
          }
        : null;

    const commitSuggestion = buildDeterministicCommitSuggestion({
      isProfileDrill,
      executionMode: taskView.binding?.executionMode ?? null,
      title: taskView.binding?.title ?? taskView.title,
      requirement: taskView.binding?.requirement ?? currentReq?.rawRequirement ?? null,
      requirementVersion: task.currentRequirementVersion,
      candidate: finalCandidateDetail,
      eligibleForUse: fixtureDeliveryEligible,
      reviewRecord: finalCandidateDetail !== null ? (candidateReviewRawById.get(finalCandidateDetail.candidateId) ?? null) : null,
    });

    const v02cSourceMode = typeof task.configSnapshot["sourceMode"] === "string" ? task.configSnapshot["sourceMode"] : "mock";
    const evidenceDiagnostics: ReviewEvidenceDiagnosticItem[] = audit.diagnostics.map((item) => ({
      evidenceId: item.evidenceId,
      evidenceType: item.evidenceType,
      requirementVersion: item.requirementVersion,
      candidateId: item.candidateId,
      verificationPlanVersion: item.verificationPlanVersion,
      filePath: item.filePath,
      valid: item.valid,
      scope: item.scope,
      issueKind: item.issueKind,
      affectedScopeLabel: item.affectedScopeLabel,
      reason: item.reason,
    }));
    const evidenceSummary = evidenceDiagnostics.length === 0
      ? `全部 ${String(audit.total)} 项登记证据通过路径隔离、防符号链接、报告身份合同与 SHA-256 完整性校验，且当前生命周期必要证据齐全。`
      : criticalInvalidCount > 0
        ? `检测到 ${String(audit.missingCount)} 项必要证据缺失、${String(audit.corruptedCount)} 项必要证据损坏/身份异常、${String(historicalInvalidCount)} 项历史非必要证据异常；已撤销当前有效授权展示。`
        : `检测到 ${String(historicalInvalidCount)} 项历史非必要证据异常；当前最终候选必要证据链完整，未误伤最终候选授权。`;

    return {
      schemaVersion: "v03b2.task-review.1",
      task: taskView,
      header: {
        stopReason: collabReport !== null ? redactText(collabReport.stopReason) : (task.statusReason !== null ? redactText(task.statusReason) : null),
        orchestratorDecision: collabReport !== null ? redactText(collabReport.orchestratorDecision) : null,
        activeBlockers: [...new Set(activeBlockers)],
        currentRequirementVersion: task.currentRequirementVersion,
        finalCandidateId: finalCandidate?.candidateId ?? null,
        defaultCandidateId: defaultCandidateDetail?.candidateId ?? null,
        v02cScenario: persistedV02cScenario,
        executionProvenance: {
          simulated: !isSupervisedDelivery || isSupervisedFakeCli,
          workbenchMode: taskView.executionMode,
          v02cSourceMode,
          verifierIsAgent: false,
          roleActorLabel:
            v02cSourceMode === "real_cli"
              ? "真实外部 CLI 角色"
              : isSupervisedFakeCli ? "模拟 CLI 角色（仅临时裸库）"
              : isIsolatedPractice
                ? "离线角色替身（隔离项目演练，非真实模型）"
                : "离线 Mock 角色（非真实模型）",
          verifierLabel: isIsolatedPractice
            ? "程序验证器（SoloForge 受控 Vite + Playwright 干净副本浏览器实测，非 Agent）"
            : "程序验证器（Node.js 干净副本实测，非 Agent）",
          reviewerLabel: "Reviewer 角色判断（独立会话，不替代程序验证与编排器授权）",
        },
      },
      requirementVersions: [...detail.requirementVersions]
        .sort((a, b) => a.version - b.version)
        .map((item) => ({
          version: item.version,
          status: item.status,
          rawRequirement: redactText(item.rawRequirement),
          frozenRequirementSummary: item.frozenRequirementSummary !== null ? redactText(item.frozenRequirementSummary) : null,
          requirementDigest: item.requirementDigest,
          sourceDesignId: item.sourceDesignId,
          parentVersion: item.parentVersion,
          createdAt: item.createdAt,
          frozenAt: item.frozenAt,
          acceptanceCriteria: item.acceptanceCriteria,
        })),
      timeline: {
        nodes: timelineNodes,
        decisions: decisions.map((decision) => {
          const expired = decision.status === "expired" || (decision.status === "pending" && Date.parse(decision.expiresAt) <= nowMs);
          return {
            ...decision,
            expired,
            notification: projectNotificationSchedule(
              projectDecisionNotificationSummary(this.stateStore, taskId, decision),
              task,
              { ...decision, expired },
              nowMs,
            ),
          };
        }),
        disagreements,
        planRevisions: sortedPlanRevs,
        failureObservations,
        events,
        deduplicatedEventCount,
        rejectedEventCount,
      },
      candidates: candidateDetails,
      fallbackCriteriaEvidence,
      evidenceIntegrity: {
        total: audit.total,
        valid: audit.valid,
        invalid: audit.invalid,
        criticalInvalidCount,
        missingCount: audit.missingCount,
        corruptedCount: audit.corruptedCount,
        historicalInvalidCount,
        diagnostics: evidenceDiagnostics,
        summary: evidenceSummary,
      },
      deliverySummary: {
        currentCandidateId: finalCandidateDetail?.candidateId ?? null,
        currentCandidateRound: finalCandidateDetail?.round ?? null,
        currentCandidateDigest: finalCandidateDetail?.candidateDigest ?? null,
        baselineRef: task.baselineRef,
        changedFiles: finalCandidateDetail?.changedFiles ?? [],
        additions: finalCandidateDetail?.diffSummary.additions ?? 0,
        deletions: finalCandidateDetail?.diffSummary.deletions ?? 0,
        verificationSummary: {
          status: deliveryVerStatus,
          executed: finalCurrentVerValid !== null,
          passed: finalCurrentVerValid?.passed ?? null,
          planVersion: currentReqLatestPlanVersion,
          totalCases: finalCurrentVerValid?.totalTests ?? 0,
          passedCases: finalCurrentVerValid?.passedTests ?? 0,
          failedCases: finalCurrentVerValid?.failedTests ?? 0,
          cleanReplayVerified: finalCurrentVerValid?.cleanReplayVerified ?? null,
          hardChecksStatus: finalCandidateDetail?.threeWayGate.hardChecks.status ?? "not_run",
          hardChecksPassed: finalCandidateDetail?.hardChecks.filter((item) => item.passed).length ?? 0,
          hardChecksTotal: finalCandidateDetail?.hardChecks.length ?? 0,
          diagnostic: deliveryVerDiagnostic,
          historicalFallback: verificationHistoricalFallback,
        },
        reviewSummary: {
          status: deliveryRevStatus,
          executed: finalCurrentRevValid !== null,
          verdict: finalCurrentRevValid?.verdict ?? null,
          planVersion: currentReqLatestPlanVersion,
          reviewerSessionId: finalCurrentRevValid?.reviewerSessionId ?? null,
          freshSessionVerified: finalCurrentRevValid?.freshSessionVerified ?? null,
          independencePolicy: taskView.configuration.independencePolicy,
          independenceEffectiveLevel: finalCurrentRevValid?.independence?.effectiveLevel ?? null,
          independencePassed: finalCurrentRevValid?.independence?.passed ?? null,
          diagnostic: deliveryRevDiagnostic,
          historicalFallback: reviewHistoricalFallback,
        },
        remainingRisks: [...new Set(remainingRisks)],
        unmetConditions,
        authorizationBasis: completedDelivery
          ? taskView.result.diagnostic?.message ?? "交付已完成，历史回执不授予再次推送权限。"
          : taskView.result.diagnostic?.code === "delivery_record_corrupted"
          ? taskView.result.diagnostic.message
          : finalCandidateDetail !== null
            ? redactText(finalCandidateDetail.threeWayGate.orchestratorAuthorization.reason)
            : "当前需求版本尚未生成封存候选，无有效授权依据。",
        targetBranch: completedDelivery ? null : isSupervisedDelivery
          ? buildDefaultDeliveryBranch(task.taskId, taskView.title)
          : isIsolatedPractice
            ? `soloforge/${task.taskId.replace(/[^a-zA-Z0-9._-]/g, "-").slice(-16)}-r${String(task.currentRequirementVersion)}`
            : null,
        reworkReason:
          finalCandidateDetail?.reworkTransition !== null && finalCandidateDetail?.reworkTransition !== undefined
            ? redactText(
                `第 ${String(finalCandidateDetail.reworkTransition.previousRound)} 轮候选 ${finalCandidateDetail.reworkTransition.previousCandidateId} 触发 ${finalCandidateDetail.reworkTransition.failedCriteria.join(", ")} 失败：${finalCandidateDetail.reworkTransition.actual}`,
              )
            : null,
        unverifiedItems: isSupervisedDelivery
          ? isSupervisedFakeCli
            ? ["使用 fake_cli 离线角色替身（未调用付费模型）", "仅允许交付到本地临时裸仓库，未推送真实网络远端"]
            : []
          : isProfileDrill
            ? ["未调用真实模型或外部 CLI", "未推送真实网络远端"]
          : isIsolatedPractice
            ? [
                "未执行目标仓库自带脚本（package.json 中的 typecheck / test / build），仅使用 SoloForge 受控本地工具链验证",
                "未调用真实付费模型或外部 CLI，严格跨模型独立性未核验",
                "未执行 git commit 或 git push（realDeliveryAuthorized=false）",
              ]
            : [
                "仅运行内置虚构 deliveryFilter 样例，未在登记项目代码上执行",
                "未调用真实付费模型或外部 CLI，严格跨模型独立性未核验",
                "未执行 git commit 或 git push（realDeliveryAuthorized=false）",
              ],
        fixtureDeliveryEligible,
        realDeliveryAuthorized: isSupervisedDelivery && taskView.result.realDeliveryAuthorized === true,
        commitSuggestion: completedDelivery ? { ...commitSuggestion, note: "历史提交建议仅供核对，实际提交与分支见交付回执。" } : commitSuggestion,
      },
    };
  }

  getCandidateDiff(
    taskId: string,
    candidateId: string,
    options?: { readonly file?: string | null; readonly requirementVersion?: number | null },
  ): CandidateDiffResponse {
    assertSafeId(taskId, "taskId");
    assertSafeId(candidateId, "candidateId");
    const task = this.taskService.getTaskRecord(taskId);
    const candidate = this.stateStore.getCandidate(candidateId);
    if (candidate === null) {
      throw new WorkbenchTaskError(404, "candidate_not_found", "候选版本不存在。");
    }
    if (candidate.taskId !== task.taskId) {
      throw new WorkbenchTaskError(403, "candidate_cross_task", "候选不属于当前任务，已拒绝跨任务访问。");
    }
    if (
      options?.requirementVersion !== undefined &&
      options.requirementVersion !== null &&
      candidate.requirementVersion !== options.requirementVersion
    ) {
      throw new WorkbenchTaskError(403, "requirement_version_mismatch", "候选需求版本与请求版本不一致，已拒绝跨版本引用。");
    }
    let fileFilter: string | null = null;
    if (options?.file !== undefined && options.file !== null && options.file.length > 0) {
      if (!isSafeRelativePosixPath(options.file)) {
        throw new WorkbenchTaskError(400, "invalid_file_path", "请求的文件过滤路径不安全。");
      }
      fileFilter = options.file;
    }

    const reqByVersion = new Map(
      this.stateStore.listRequirementVersions(task.taskId).map((item) => [item.version, item]),
    );
    const diffCheck = validateCandidateDiffEvidence(
      task,
      candidate,
      this.stateStore.listEvidences(task.taskId),
      undefined,
      reqByVersion,
    );
    if (!diffCheck.valid || diffCheck.diffText === null) {
      return {
        taskId: task.taskId,
        candidateId: candidate.candidateId,
        round: candidate.round,
        requirementVersion: candidate.requirementVersion,
        candidateDigest: candidate.candidateDigest,
        diffSha256: candidate.diffSha256,
        baselineRef: task.baselineRef,
        diffBasisNote: `该 Diff 为候选 ${candidate.candidateId} 相对于冻结基线 ${task.baselineRef.slice(0, 12)} 的封存差异。`,
        integrityValid: false,
        diagnostic: redactText(diffCheck.reason),
        diff: null,
      };
    }
    const parsed = parseUnifiedDiff(diffCheck.diffText, { fileFilter });
    return {
      taskId: task.taskId,
      candidateId: candidate.candidateId,
      round: candidate.round,
      requirementVersion: candidate.requirementVersion,
      candidateDigest: candidate.candidateDigest,
      diffSha256: candidate.diffSha256,
      baselineRef: task.baselineRef,
      diffBasisNote: `该 Diff 为候选 ${candidate.candidateId}（第 ${String(candidate.round)} 轮 · R${String(candidate.requirementVersion)}）相对于冻结基线 ${task.baselineRef.slice(0, 12)} 的真实封存差异。`,
      integrityValid: true,
      diagnostic: null,
      diff: parsed,
    };
  }

  getEvidence(
    taskId: string,
    evidenceId: string,
    checks?: {
      readonly candidateId?: string | null;
      readonly requirementVersion?: number | null;
      readonly verificationPlanVersion?: string | null;
    },
  ): ControlledEvidenceResponse {
    assertSafeId(taskId, "taskId");
    assertSafeId(evidenceId, "evidenceId");
    const task = this.taskService.getTaskRecord(taskId);
    const evidence = this.stateStore.getEvidence(evidenceId);
    if (evidence === null) {
      throw new WorkbenchTaskError(404, "evidence_not_found", "登记证据不存在。");
    }
    if (evidence.taskId !== task.taskId) {
      throw new WorkbenchTaskError(403, "evidence_cross_task", "证据不属于当前任务，已拒绝跨任务引用。");
    }
    if (checks?.candidateId !== undefined && checks.candidateId !== null) {
      assertSafeId(checks.candidateId, "candidateId");
      const candidate = this.stateStore.getCandidate(checks.candidateId);
      if (candidate === null || candidate.taskId !== task.taskId) {
        throw new WorkbenchTaskError(403, "candidate_cross_task", "请求的候选不存在或不属于当前任务。");
      }
      if (evidence.candidateId !== candidate.candidateId || evidence.candidateDigest !== candidate.candidateDigest) {
        throw new WorkbenchTaskError(403, "evidence_cross_candidate", "证据与目标候选或候选摘要不匹配，已拒绝跨候选复用。");
      }
    }
    if (checks?.requirementVersion !== undefined && checks.requirementVersion !== null) {
      if (evidence.requirementVersion !== checks.requirementVersion) {
        throw new WorkbenchTaskError(403, "evidence_version_mismatch", "证据所属需求版本与请求版本不一致，已拒绝跨版本复用。");
      }
    }
    if (checks?.verificationPlanVersion !== undefined && checks.verificationPlanVersion !== null) {
      if (evidence.verificationPlanVersion !== checks.verificationPlanVersion) {
        throw new WorkbenchTaskError(403, "evidence_plan_version_mismatch", "证据所属测试方案版本与请求版本不一致，已拒绝错配引用。");
      }
    }

    const orchestrator = new V02COrchestrator(this.stateStore, task.evidenceDir);
    const detail = orchestrator.getBaseOrchestrator().getTaskDetail(task.taskId);
    if (detail === null) {
      throw new WorkbenchTaskError(500, "task_detail_unavailable", "任务运行明细不可读取，无法校验证据完整性与身份合同。");
    }
    const validationCtx = createEvidenceValidationContext(task, detail, orchestrator);
    const validated = validateRegisteredEvidence(validationCtx, evidence);

    if (!validated.valid || validated.disk.text === null) {
      return {
        taskId: task.taskId,
        evidenceId: evidence.evidenceId,
        evidenceType: evidence.evidenceType,
        requirementVersion: evidence.requirementVersion,
        candidateId: evidence.candidateId,
        candidateDigest: evidence.candidateDigest,
        verificationPlanVersion: evidence.verificationPlanVersion,
        nodeId: evidence.nodeId,
        attemptId: evidence.attemptId,
        filePath: evidence.filePath,
        contentSha256: evidence.contentSha256,
        createdAt: evidence.createdAt,
        integrity: {
          valid: false,
          code: validated.code ?? "evidence_validation_failed",
          exists: validated.disk.exists,
          symlinkRejected: validated.disk.symlinkRejected,
          digestMatches: validated.disk.digestMatches,
          reason: validated.reason,
        },
        contentFormat: "unavailable",
        truncated: false,
        content: null,
      };
    }

    if (validated.parsedJson !== null) {
      return {
        taskId: task.taskId,
        evidenceId: evidence.evidenceId,
        evidenceType: evidence.evidenceType,
        requirementVersion: evidence.requirementVersion,
        candidateId: evidence.candidateId,
        candidateDigest: evidence.candidateDigest,
        verificationPlanVersion: evidence.verificationPlanVersion,
        nodeId: evidence.nodeId,
        attemptId: evidence.attemptId,
        filePath: evidence.filePath,
        contentSha256: evidence.contentSha256,
        createdAt: evidence.createdAt,
        integrity: {
          valid: true,
          code: null,
          exists: true,
          symlinkRejected: false,
          digestMatches: true,
          reason: validated.supersededByRequirementUpgrade ? "ok（历史需求版本已作废）" : "ok",
        },
        contentFormat: "json",
        truncated: false,
        content: redactUnknown(validated.parsedJson),
      };
    }
    const redactedText = redactText(validated.disk.text);
    const truncated = redactedText.length > MAX_EVIDENCE_TEXT_CHARS;
    return {
      taskId: task.taskId,
      evidenceId: evidence.evidenceId,
      evidenceType: evidence.evidenceType,
      requirementVersion: evidence.requirementVersion,
      candidateId: evidence.candidateId,
      candidateDigest: evidence.candidateDigest,
      verificationPlanVersion: evidence.verificationPlanVersion,
      nodeId: evidence.nodeId,
      attemptId: evidence.attemptId,
      filePath: evidence.filePath,
      contentSha256: evidence.contentSha256,
      createdAt: evidence.createdAt,
      integrity: {
        valid: true,
        code: null,
        exists: true,
        symlinkRejected: false,
        digestMatches: true,
        reason: validated.supersededByRequirementUpgrade ? "ok（历史需求版本已作废）" : "ok",
      },
      contentFormat: "text",
      truncated,
      content: truncated ? `${redactedText.slice(0, MAX_EVIDENCE_TEXT_CHARS)}\n… [已截断]` : redactedText,
    };
  }
}
