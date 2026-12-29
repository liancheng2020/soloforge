import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { redactText } from "../../security/redaction.js";
import { getDefaultStateDbPath, SqliteStateStore } from "../../storage/stateStore.js";
import { V02COrchestrator } from "./orchestrator.js";
import { createManualV02CClock, resumeV02CFourRoleTask, runV02CFourRoleTask } from "./runner.js";
import type { V02CFourRoleReport, V02CRunResult } from "./types.js";

export interface V02CDemoScenarioResult {
  readonly scenario: string;
  readonly taskId: string;
  readonly status: V02CFourRoleReport["status"];
  readonly taskStatus: string;
  readonly failureCode: string | null;
  readonly stopReason: string;
  readonly deliveryEligible: boolean;
  readonly roleStarts: number;
  readonly developerReworkRounds: number;
  readonly programmaticVerifications: number;
  readonly safeRetryAttempts: number;
  readonly elapsedExecutionMs: number;
  readonly reportPath: string;
}

export interface V02CDemoSummary {
  readonly demoMode: "v02c_offline_disagreement_decision_limits";
  readonly simulated: true;
  readonly executionMode: "mock";
  readonly verifierIsAgent: false;
  readonly evidenceDir: string;
  readonly stateDbPath: string;
  readonly schemaVersion: number;
  readonly addonSchemaVersion: number;
  readonly scenarios: readonly V02CDemoScenarioResult[];
  readonly reopenedVerification: {
    readonly taskStatus: string;
    readonly allEvidenceIntegrityValid: boolean;
    readonly finalCandidateAuthorized: boolean;
    readonly oldVersionEvidenceInvalidated: boolean;
    readonly pendingDecisionResolved: boolean;
  };
  readonly progressQueryCount: 0;
  readonly allExpectedBehaviorsObserved: boolean;
}

export function formatV02CFourRoleReportHuman(report: V02CFourRoleReport): string {
  const lines = [
    report.executionMode === "mock"
      ? "=== SoloForge V02-C Offline Disagreement, Local Decision & Limits Report (SIMULATED / MOCK) ==="
      : "=== SoloForge V02-C Four-Role Report (" + (report.simulated ? "SIMULATED / FAKE CLI" : "REAL CLI") + ") ===",
    ...(report.requestedIndependencePolicy === "independent_session"
      ? ["Evidence scope:      DIAGNOSTIC ONLY | local eligibility is not strict cross-model acceptance."]
      : []),
    `Task ID:             ${report.taskId}`,
    `Report ID:           ${report.collabId} (${report.reportPath})`,
    `Workflow / Source:   ${report.workflowMode} | simulated=${String(report.simulated)} | executionMode=${report.executionMode} | verifierIsAgent=${String(report.verifierIsAgent)}`,
    `SQLite DB:           ${report.stateDbPath}`,
    `Evidence Dir:        ${report.evidenceDir}`,
    `Scenario / Status:   ${report.scenario} | ${report.status} | taskStatus=${report.taskStatus} | deliveryEligible=${String(report.deliveryEligible)}${report.failureCode !== null ? ` | failureCode=${report.failureCode}` : ""}`,
    `Stop Reason:         ${redactText(report.stopReason)}`,
    `Requirement / Plan:  v${String(report.requirementVersion)} | plan=${report.verificationPlanVersion ?? "(none)"} | independence=${report.requestedIndependencePolicy} (${report.independence?.effectiveLevel ?? "n/a"})`,
    `Limits Usage:        roles=${String(report.usage.roleStarts)}/${String(report.usage.limits.maxRoleStarts)} | rework=${String(report.developerReworkRounds)}/${String(report.usage.limits.maxReworkRounds)} | verifications=${String(report.usage.programmaticVerifications)} | safeRetries=${String(report.usage.safeRetryAttempts)}/${String(report.usage.limits.maxSafeRetries)} | elapsedMs=${String(report.usage.elapsedExecutionMs)}/${String(report.usage.limits.maxTaskMs)}`,
    `Accounting:          programmaticVerifications=${String(report.usage.programmaticVerifications)} | roleStarts=${String(report.usage.roleStarts)} | modelApiRequests=${String(report.usage.modelApiRequests ?? "unknown")}${report.executionMode === "mock" ? " (offline mock, no API calls)" : ""} | cost=${report.usage.costBasis} (${String(report.usage.costUsd)})`,
    `Progress Queries:    ${String(report.progressQueryCount)} (event/human wait driven; no model polling)`,
    `Decision:            ${redactText(report.orchestratorDecision)}`,
  ];
  for (const p of report.participants ?? []) {
    lines.push(redactText(`${p.role}: ${p.adapterName} (${p.cliVersion ?? "unknown"}) ${p.billingMode ?? "unknown"} requested=${p.model.requestedModel} returned=${p.model.returnedModel ?? "unknown"} verified=${p.model.verificationStatus} tokens=${p.usage.totalTokens ?? "unknown"} cacheRead=${p.usage.cacheReadInputTokens ?? "unknown"}`));
  }
  if (report.pendingDecisionId !== null) {
    const pending = report.decisions.find((item) => item.decisionId === report.pendingDecisionId);
    lines.push("", "--- Pending Local Decision ---");
    if (pending !== undefined) {
      lines.push(`Decision ID: ${pending.decisionId} | req=v${String(pending.requirementVersion)} | expires=${pending.expiresAt}`);
      lines.push(`Question: ${redactText(pending.question)}`);
      for (const option of pending.options) {
        lines.push(`- ${option.option}${option.recommended ? " (recommended)" : ""}: ${redactText(option.label)} — ${redactText(option.impact)}`);
      }
    }
  }
  if (report.decisions.length > 0) {
    lines.push("", `--- Decision History (${String(report.decisions.length)}) ---`);
    for (const decision of report.decisions) {
      lines.push(`- ${decision.decisionId} [${decision.status}] req=v${String(decision.requirementVersion)} option=${decision.chosenOption ?? "(none)"} resultingReq=${decision.resultingRequirementVersion === null ? "(none)" : `v${String(decision.resultingRequirementVersion)}`} expires=${decision.expiresAt}`);
    }
  }
  lines.push("", `--- Candidates (${String(report.candidates.length)}) ---`);
  for (const candidate of report.candidates) {
    lines.push(`- r${String(candidate.round)} ${candidate.candidateId} status=${candidate.status} verify=${String(candidate.verificationPassed)} plans=[${candidate.verificationPlanVersions.join(", ")}] authorized=${String(candidate.authorization.authorized)}${candidate.failedCriteria.length > 0 ? ` failed=[${candidate.failedCriteria.join(", ")}]` : ""}`);
  }
  if (report.supplementRecords.length > 0) {
    lines.push("", `--- Supplemental Test Plans (${String(report.supplementRecords.length)}) ---`);
    for (const item of report.supplementRecords) {
      lines.push(`- ${item.verificationPlanVersion} supersedes ${item.previousPlanVersion ?? "(none)"}; preserved=${String(item.preservedCaseCount)} added=[${item.addedCaseIds.join(", ")}]; reason=${redactText(item.reason)}`);
    }
  }
  if (report.disagreements.length > 0) {
    lines.push("", `--- Orchestrator Disagreement Decisions (${String(report.disagreements.length)}) ---`);
    for (const item of report.disagreements) {
      lines.push(`- [${item.category}] criteria=[${item.criterionIds.join(", ")}] next=${item.nextAction}: ${redactText(item.reason)}`);
    }
  }
  if (report.hardChecks.length > 0) {
    lines.push("", "--- Hard Checks ---");
    for (const check of report.hardChecks) {
      lines.push(`- ${check.id}: ${check.passed ? "PASS" : "BLOCK"} — ${redactText(check.reason)}`);
    }
  }
  if (report.sanitizedError !== null) lines.push(`Sanitized Error: ${redactText(report.sanitizedError)}`);
  return `${lines.join("\n")}\n`;
}

function summarize(scenario: string, result: V02CRunResult): V02CDemoScenarioResult {
  if (result.report === null) throw new Error(`V02-C demo scenario ${scenario} unexpectedly returned no report.`);
  const r = result.report;
  return {
    scenario,
    taskId: result.taskId,
    status: r.status,
    taskStatus: r.taskStatus,
    failureCode: r.failureCode,
    stopReason: r.stopReason,
    deliveryEligible: r.deliveryEligible,
    roleStarts: r.usage.roleStarts,
    developerReworkRounds: r.developerReworkRounds,
    programmaticVerifications: r.usage.programmaticVerifications,
    safeRetryAttempts: r.usage.safeRetryAttempts,
    elapsedExecutionMs: r.usage.elapsedExecutionMs,
    reportPath: r.reportPath,
  };
}

export async function runV02COfflineDemo(options?: {
  readonly evidenceDir?: string;
  readonly stateDbPath?: string;
}): Promise<V02CDemoSummary> {
  const evidenceDir = options?.evidenceDir !== undefined
    ? path.resolve(options.evidenceDir)
    : await mkdtemp(path.join(os.tmpdir(), "soloforge-v02c-demo-"));
  const defaultDb = path.resolve(options?.stateDbPath ?? getDefaultStateDbPath(evidenceDir));
  const scenarios: V02CDemoScenarioResult[] = [];
  const runOne = async (
    name: string,
    input: Omit<Parameters<typeof runV02CFourRoleTask>[0] & object, "evidenceBaseDir" | "stateDbPath">,
  ): Promise<V02CRunResult> => {
    const dir = path.join(evidenceDir, name);
    return runV02CFourRoleTask({
      ...input,
      evidenceBaseDir: dir,
      stateDbPath: path.join(evidenceDir, `${name}.sqlite`),
    });
  };

  const authority = await runOne("authority-v02c", { scenario: "authority_violation" });
  scenarios.push(summarize("authority_violation", authority));

  const supplementDefect = await runOne("supplement-defect-v02c", { scenario: "supplement_defect" });
  scenarios.push(summarize("supplement_defect", supplementDefect));

  const supplementCorrect = await runOne("supplement-correct-v02c", { scenario: "supplement_correct" });
  scenarios.push(summarize("supplement_correct", supplementCorrect));

  const humanClock = createManualV02CClock(1_800_000_000_000);
  const humanDir = path.join(evidenceDir, "human-decision-v02c");
  const humanDb = path.join(evidenceDir, "human-decision-v02c.sqlite");
  const humanPaused = await runV02CFourRoleTask({
    evidenceBaseDir: humanDir,
    stateDbPath: humanDb,
    scenario: "human_ambiguity_review",
    clock: humanClock,
    faults: {
      stageDurationsMs: { design: 50, test_plan: 50, develop: 50, verify: 50, review: 50 },
    },
  });
  if (humanPaused.report?.pendingDecisionId === null || humanPaused.report === null) {
    throw new Error("V02-C demo expected a pending decision for the ambiguity scenario.");
  }
  let decideAccepted = false;
  let decideIdempotent = false;
  const decisionStore = new SqliteStateStore({ dbPath: humanDb });
  try {
    const decisionOrch = new V02COrchestrator(decisionStore, humanDir, { now: () => humanClock.now() });
    const decided = decisionOrch.decide({
      taskId: humanPaused.taskId,
      decisionId: humanPaused.report.pendingDecisionId,
      option: "url_only",
    });
    decideAccepted = decided.accepted;
    decideIdempotent = decisionOrch.decide({
      taskId: humanPaused.taskId,
      decisionId: humanPaused.report.pendingDecisionId,
      option: "url_only",
    }).idempotent;
  } finally {
    decisionStore.close();
  }
  const simulatedHumanWaitMs = 2 * 60 * 60 * 1000;
  humanClock.advance(simulatedHumanWaitMs);
  const humanResumed = await resumeV02CFourRoleTask({
    taskId: humanPaused.taskId,
    evidenceBaseDir: humanDir,
    stateDbPath: humanDb,
    clock: humanClock,
  });
  scenarios.push(summarize("human_ambiguity_and_resume", humanResumed));

  const noProgress = await runOne("no-progress-v02c", { scenario: "no_progress" });
  scenarios.push(summarize("no_progress", noProgress));

  const roleLimit = await runOne("role-limit-v02c", { scenario: "role_limit" });
  scenarios.push(summarize("role_limit", roleLimit));

  const timeoutClock = createManualV02CClock(1_800_000_100_000);
  const timeout = await runOne("stage-timeout-v02c", {
    scenario: "stage_timeout",
    clock: timeoutClock,
  });
  scenarios.push(summarize("stage_timeout", timeout));

  const reopenedStore = new SqliteStateStore({ dbPath: humanDb });
  const schemaVersion = reopenedStore.getSchemaVersion();
  const addonSchemaVersion = reopenedStore.listAppliedAddonMigrations().find(
    (item) => item.name === "v02c_disagreements_decisions_and_limits",
  )?.version ?? 0;
  let reopenedVerification: V02CDemoSummary["reopenedVerification"];
  try {
    const orch = new V02COrchestrator(reopenedStore, humanDir, { now: () => humanClock.now() });
    const detail = orch.getBaseOrchestrator().getTaskDetail(humanPaused.taskId);
    const finalCandidate = detail?.candidates.filter((candidate) => candidate.requirementVersion === 2).at(-1);
    const decisions = reopenedStore.listV02CDecisions(humanPaused.taskId);
    reopenedVerification = {
      taskStatus: detail?.task.status ?? "missing",
      allEvidenceIntegrityValid:
        detail !== null &&
        detail.evidenceIntegrity.length > 0 &&
        detail.evidenceIntegrity.every((item) => item.valid),
      finalCandidateAuthorized:
        finalCandidate !== undefined && orch.verifyCandidateAuthorization(humanPaused.taskId, finalCandidate.candidateId).authorized,
      oldVersionEvidenceInvalidated:
        detail !== null && detail.evidences.filter((ev) => ev.requirementVersion === 1).every((ev) => !ev.valid),
      pendingDecisionResolved: decisions.some((item) => item.status === "resolved" && item.chosenOption === "url_only"),
    };
  } finally {
    reopenedStore.close();
  }

  const summaryFind = (name: string): V02CDemoScenarioResult => {
    const found = scenarios.find((item) => item.scenario === name);
    if (found === undefined) throw new Error(`Missing V02-C demo scenario result ${name}.`);
    return found;
  };
  const allExpectedBehaviorsObserved =
    summaryFind("authority_violation").failureCode === "hard_check_violation" &&
    summaryFind("authority_violation").developerReworkRounds === 0 &&
    supplementDefect.report?.status === "passed" &&
    supplementDefect.report.candidates.length === 2 &&
    supplementDefect.report.supplementRecords.length === 1 &&
    supplementCorrect.report?.status === "passed" &&
    supplementCorrect.report.candidates.length === 1 &&
    supplementCorrect.report.usage.roleStartsByRole.developer === 1 &&
    humanPaused.report.status === "waiting_decision" &&
    decideAccepted &&
    decideIdempotent &&
    humanResumed.report?.status === "passed" &&
    humanResumed.report.requirementVersion === 2 &&
    humanResumed.report.progressQueryCount === 0 &&
    humanResumed.report.usage.elapsedExecutionMs > 0 &&
    humanResumed.report.usage.elapsedExecutionMs < simulatedHumanWaitMs &&
    noProgress.report?.failureCode === "no_progress_detected" &&
    noProgress.report.candidates.length === 2 &&
    roleLimit.report?.failureCode === "execution_limit_exceeded" &&
    roleLimit.report.usage.roleStarts === 3 &&
    timeout.report?.failureCode === "stage_timeout" &&
    reopenedVerification.taskStatus === "ready_for_delivery" &&
    reopenedVerification.allEvidenceIntegrityValid &&
    reopenedVerification.finalCandidateAuthorized &&
    reopenedVerification.oldVersionEvidenceInvalidated &&
    reopenedVerification.pendingDecisionResolved;

  return {
    demoMode: "v02c_offline_disagreement_decision_limits",
    simulated: true,
    executionMode: "mock",
    verifierIsAgent: false,
    evidenceDir,
    stateDbPath: defaultDb,
    schemaVersion,
    addonSchemaVersion,
    scenarios,
    reopenedVerification,
    progressQueryCount: 0,
    allExpectedBehaviorsObserved,
  };
}
