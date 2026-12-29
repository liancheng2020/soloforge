import { type FinalReportInput } from "../stageBudget.js";
import { participantHistory } from "../../roles/executor.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { redactText, toRelativeEvidencePath } from "../../security/redaction.js";
import { InvalidUsageRowError } from "../../storage/stateStore.js";
import { computeFileSha256Sync } from "../taskOrchestrator.js";
import { computeDeliveryRecordsBaselineRef } from "../sealedPlan/fixture.js";
import {
  resolveV02CLimits, sortEvidenceByExecutionOrder, summarizeV02CUsage, V02C_LIMIT_CEILINGS,
} from "./policies.js";
import { validLeaseTime } from "../taskPrimitives.js";
import { BudgetLedgerMismatchError, BudgetPolicyUnavailableError } from "./orchestrator.js";
import { readV02CReport } from "./report.js";
import type {
  V02CCandidateTrace, V02CDecisionRecord, V02CFourRoleReport, V02CHardCheckResult, V02CLimits,
  V02CRunResult, V02CUsageSummary,
} from "./types.js";
import { isCrossModelIndependenceReport, isRecord, type CrossModelIndependenceReport } from "../../types.js";

import type { ReportContext } from "./stageContext.js";

export async function finishRun({
  clock, taskPersisted, store, activeTaskId, orchestrator, reportEvidenceBaseDir, options,
  assertBudgetIntegrity, workspaceLeaseToken, stateDbPath, resumed, supervisedRun, mode, collabId,
  source, effectiveScenario, startedAt, startedAtMs, effectiveIndependencePolicy,
  effectiveWorkspaceKey,
}: ReportContext, params: FinalReportInput): Promise<V02CRunResult> {
  const finishedAt = new Date(clock.now()).toISOString();
  const taskSnap = taskPersisted ? store.getTask(activeTaskId) : null;
  const evidences = taskPersisted ? store.listEvidences(activeTaskId) : [];
  const currentReqVersion = taskSnap?.currentRequirementVersion ?? 1;
  const traces: readonly V02CCandidateTrace[] = taskPersisted ? orchestrator.getCandidateTraces(activeTaskId) : [];
  const finalTrace = traces.at(-1) ?? null;
  const planArtifacts = taskPersisted ? orchestrator.latestPlanArtifacts(activeTaskId, currentReqVersion) : null;
  const designEv = sortEvidenceByExecutionOrder(
    store,
    evidences.filter(
      (ev) =>
        ev.valid &&
        ev.evidenceType === "design_report" &&
        ev.requirementVersion === currentReqVersion,
    ),
  ).at(-1);
  const reviewEv = sortEvidenceByExecutionOrder(
    store,
    evidences.filter(
      (ev) =>
        ev.valid &&
        ev.evidenceType === "review_report" &&
        ev.requirementVersion === currentReqVersion &&
        (planArtifacts === null ||
          ev.verificationPlanVersion === planArtifacts.plan.verificationPlanVersion) &&
        (finalTrace === null || ev.candidateId === finalTrace.candidateId),
    ),
  ).at(-1);
  let independence: CrossModelIndependenceReport | null = null;
  let criteriaResults: Array<V02CFourRoleReport["criteriaResults"][number]> = [];
  if (reviewEv !== undefined) {
    try {
      const parsed = JSON.parse(await readFile(path.join(reportEvidenceBaseDir, reviewEv.filePath), "utf8")) as unknown;
      if (isRecord(parsed)) {
        if (isRecord(parsed["independence"]) && isCrossModelIndependenceReport(parsed["independence"])) {
          independence = parsed["independence"];
        }
        if (Array.isArray(parsed["criteriaResults"])) {
          criteriaResults = [];
          for (const item of parsed["criteriaResults"]) {
            if (
              isRecord(item) &&
              typeof item["id"] === "string" &&
              (item["status"] === "pass" || item["status"] === "fail" || item["status"] === "insufficient_evidence") &&
              typeof item["evidence"] === "string"
            ) {
              criteriaResults.push({ id: item["id"], status: item["status"], evidence: item["evidence"] });
            }
          }
        }
      }
    } catch {
      // Corrupt optional display evidence is reflected through diagnostics/stop reason; authorization revalidates.
    }
  }
  const decisions: readonly V02CDecisionRecord[] = taskPersisted
    ? params.status === "waiting_decision"
      ? orchestrator.refreshDecisions(activeTaskId)
      : store.listV02CDecisions(activeTaskId)
    : [];
  const pendingDecision = decisions.find((item) => item.status === "pending") ?? null;
  const disagreements = taskPersisted ? store.listV02CDisagreements(activeTaskId) : [];
  const planRevisions = taskPersisted ? store.listV02CPlanRevisions(activeTaskId) : [];
  const observations = taskPersisted ? store.listV02CFailureObservations(activeTaskId) : [];
  const initialLimitRes = resolveV02CLimits(options.limits);
  const initialLimits: V02CLimits = initialLimitRes.ok
    ? initialLimitRes.limits
    : { ...V02C_LIMIT_CEILINGS };
  const fallbackUsage: V02CUsageSummary = summarizeV02CUsage(
    [],
    initialLimits,
    options.roleMaxLaunches,
  );
  if (params.deliveryEligible && taskSnap) assertBudgetIntegrity();
  let ledger: V02CUsageSummary;
  try {
    ledger = taskPersisted ? orchestrator.getUsage(activeTaskId) : fallbackUsage;
  } catch (error) {
    if (!taskPersisted || !(error instanceof InvalidUsageRowError || error instanceof BudgetPolicyUnavailableError)) throw error;
    // A report requires a complete ledger. Return task diagnostics without inventing a balance.
    const code = error instanceof BudgetPolicyUnavailableError ? "budget_policy_missing" : "budget_ledger_mismatch";
    if (workspaceLeaseToken === null) orchestrator.inspectRecovery(activeTaskId);
    else orchestrator.markNeedsInspection(activeTaskId, error.message, code);
    return {
      taskId: activeTaskId, stateDbPath, evidenceDir: reportEvidenceBaseDir, resumed,
      paused: false, waitingForDecision: false, report: null,
      detail: orchestrator.getBaseOrchestrator().getTaskDetail(activeTaskId),
    };
  }
  const hasParticipants = Boolean(options.external || supervisedRun);
  const participants = hasParticipants && taskPersisted
    ? participantHistory(store, activeTaskId, !params.deliveryEligible) : [];
  const usage: V02CUsageSummary = mode === "mock"
    ? ledger
    : {
        ...ledger,
        ...(mode === "real_cli" && ledger.roleStarts === 0
          ? { modelApiRequests: null, modelApiRequestsCompleteness: "unknown" as const }
          : {}),
        costNote:
          ledger.costCompleteness === "unknown"
            ? "See participants for CLI usage, cache and billing sources. Aggregate upstream cost is unverified."
            : ledger.costNote,
      };
  const finalAuthorization = finalTrace?.authorization ?? null;
  const effectiveDelivery = params.deliveryEligible && finalAuthorization?.authorized === true;
  const reportRelPath = toRelativeEvidencePath(collabId, "report.json");
  const hardChecks: readonly V02CHardCheckResult[] =
    taskPersisted && finalTrace !== null
      ? orchestrator.getHardChecksForCandidate(activeTaskId, finalTrace.candidateId)
      : [];
  let reworkHandoff = null;
  const lastRejection = disagreements.filter(d => d.requirementVersion === currentReqVersion &&
    d.category === "implementation_defect").at(-1);
  const failedRound = Math.max(lastRejection?.round ?? 0, observations.at(-1)?.developerRound ?? 0);
  if (failedRound > 0) {
    try { reworkHandoff = orchestrator.resolveReworkHandoff(activeTaskId, currentReqVersion, failedRound + 1); }
    catch { /* The authorization gate rejects missing or corrupt evidence. */ }
  }
  const report: V02CFourRoleReport = {
    schemaVersion: "v02c-four-role-report.1",
    workflowMode: "four_role_v02c",
    collabId,
    taskId: activeTaskId,
    ...source,
    ...(hasParticipants ? { participants } : {}),
    verifierIsAgent: false,
    scenario: effectiveScenario,
    stateDbPath,
    evidenceDir: reportEvidenceBaseDir,
    status: effectiveDelivery ? "passed" : params.status,
    taskStatus: taskSnap?.status ?? (params.status === "passed" ? "ready_for_delivery" : "failed"),
    deliveryEligible: effectiveDelivery,
    failureCode: effectiveDelivery ? null : params.failureCode,
    stopReason: redactText(params.stopReason),
    startedAt,
    finishedAt,
    durationMs: Math.max(0, clock.now() - startedAtMs),
    requestedIndependencePolicy: effectiveIndependencePolicy,
    independence,
    requirementVersion: currentReqVersion,
    baselineRef: taskSnap?.baselineRef ?? computeDeliveryRecordsBaselineRef(),
    designReportPath: designEv?.filePath ?? null,
    testPlanPath: planArtifacts?.planEvidence.filePath ?? null,
    verificationPlanVersion: planArtifacts?.plan.verificationPlanVersion ?? null,
    candidates: traces,
    reworkHandoff,
    finalCandidateId: finalTrace?.candidateId ?? null,
    finalAuthorization,
    criteriaResults,
    hardChecks,
    disagreements,
    decisions,
    pendingDecisionId: pendingDecision?.decisionId ?? null,
    planRevisions,
    supplementRecords: planRevisions
      .filter((item) => item.revision > 1)
      .map((item) => ({
        verificationPlanVersion: item.verificationPlanVersion,
        previousPlanVersion: item.previousPlanVersion,
        reason: item.changeReason,
        preservedCaseCount: item.caseIds.length - item.addedCaseIds.length,
        addedCaseIds: item.addedCaseIds,
      })),
    failureObservations: observations,
    developerReworkRounds: usage.developerReworkRounds,
    usage,
    progressQueryCount: 0,
    orchestratorDecision: redactText(params.orchestratorDecision),
    sanitizedError: params.sanitizedError === undefined || params.sanitizedError === null ? null : redactText(params.sanitizedError),
    reportPath: reportRelPath,
  };
  const stillOwnsWorkspace = (): boolean => {
    if (workspaceLeaseToken === null) return true;
    const lease = store.getWorkspaceLease(effectiveWorkspaceKey);
    if (lease?.taskId !== activeTaskId || lease.leaseToken !== workspaceLeaseToken ||
        lease.holderPid !== process.pid || !validLeaseTime(lease.expiresAt, Date.now())) return false;
    // A rejected settlement must not silently become a task-level report.
    return !store.listAttempts(activeTaskId).some(a => a.status === "running");
  };
  if (params.writeReport && stillOwnsWorkspace()) {
    const dir = path.join(reportEvidenceBaseDir, collabId);
    await mkdir(dir, { recursive: true });
    const abs = path.join(dir, "report.json");
    await writeFile(abs, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    const existingTaskCollabId = taskSnap?.collabId ?? null;
    let previousReportWasAuthorizedSuccess = false;
    if (!params.preserveTaskReportPointer && resumed && existingTaskCollabId !== null && !report.deliveryEligible) {
      try {
        const previousReport = await readV02CReport(existingTaskCollabId, reportEvidenceBaseDir);
        previousReportWasAuthorizedSuccess =
          previousReport.taskId === activeTaskId &&
          previousReport.status === "passed" &&
          previousReport.deliveryEligible === true &&
          previousReport.finalAuthorization?.authorized === true;
      } catch {
        previousReportWasAuthorizedSuccess = false;
      }
    }
    if (taskPersisted && params.preserveTaskReportPointer !== true) {
      const sha = computeFileSha256Sync(abs);
      if (sha !== null) {
        try {
          store.runInTransaction(() => {
            if (!stillOwnsWorkspace()) return;
            if (report.deliveryEligible) assertBudgetIntegrity();
            orchestrator.getBaseOrchestrator().recordTaskEvidence(activeTaskId, {
              evidenceType: "collab_report",
              filePath: reportRelPath,
              contentSha256: sha,
              summary: {
                collabId,
                workflowMode: "four_role_v02c",
                simulated: source.simulated,
                status: report.status,
                deliveryEligible: report.deliveryEligible,
                failureCode: report.failureCode,
              },
            });
            if (!previousReportWasAuthorizedSuccess) {
              orchestrator.getBaseOrchestrator().setTaskCollabId(activeTaskId, collabId);
            }
          });
        } catch (error) {
          if (error instanceof BudgetLedgerMismatchError) throw error;
          // Final report persistence is best-effort if task is already terminal or integrity is under inspection.
        }
      }
    }
  }
  return {
    taskId: activeTaskId,
    stateDbPath,
    evidenceDir: reportEvidenceBaseDir,
    paused: params.status === "waiting_decision",
    waitingForDecision: params.status === "waiting_decision",
    resumed,
    report: params.writeReport || options.external || supervisedRun ? report : null,
    detail: taskPersisted ? orchestrator.getBaseOrchestrator().getTaskDetail(activeTaskId) : null,
  };
}
