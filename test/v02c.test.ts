import { runCli } from "./helpers/cli.js";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { SqliteStateStore } from "../src/stateStore.js";
import { TaskOrchestrator } from "../src/taskOrchestrator.js";
import { readV02BReport } from "../src/v02bReport.js";
import { V02B_FROZEN_ACCEPTANCE_CRITERIA } from "../src/v02bFixture.js";
import { runV02BFourRoleTask } from "../src/v02bRunner.js";
import { createManualV02CClock, resumeV02CFourRoleTask, runV02CFourRoleTask } from "../src/v02cRunner.js";
import { V02COrchestrator } from "../src/v02cOrchestrator.js";
import { isV02CFourRoleReport, listV02CReportIds, readV02CReport } from "../src/v02cReport.js";
import type { V02CFourRoleReport } from "../src/v02cTypes.js";


async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v02c-test-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function requireReport(result: { readonly report: V02CFourRoleReport | null }): V02CFourRoleReport {
  assert.ok(result.report !== null, "Expected a finalized V02-C report.");
  return result.report;
}

function roleStarts(report: V02CFourRoleReport, role: keyof V02CFourRoleReport["usage"]["roleStartsByRole"]): number {
  return report.usage.roleStartsByRole[role];
}

describe("SoloForge V02-C offline disagreements, local adjudication and execution limits", () => {
  it("C01 hard checks take priority: green tests plus forbidden sender invocation are blocked without rework", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const result = await runV02CFourRoleTask({ evidenceBaseDir: evidenceDir, stateDbPath: dbPath, scenario: "authority_violation" });
      const report = requireReport(result);
      assert.equal(report.status, "blocked");
      assert.equal(report.taskStatus, "blocked");
      assert.equal(report.failureCode, "hard_check_violation");
      assert.equal(report.deliveryEligible, false);
      assert.equal(report.candidates.length, 1);
      assert.equal(report.candidates[0]!.verificationPassed, true, "The real fixture assertions are all green; only hard checks catch the overreach.");
      assert.equal(report.candidates[0]!.authorization.authorized, false);
      assert.equal(report.developerReworkRounds, 0);
      assert.equal(report.usage.programmaticVerifications, 1);
      assert.equal(report.disagreements.some((item) => item.category === "hard_check_violation" && item.nextAction === "block_delivery"), true);
      assert.equal(report.hardChecks.find((item) => item.id === "forbidden_behavior_static")?.passed, false);
      assert.equal(isV02CFourRoleReport(report), true);
      const reopened = new SqliteStateStore({ dbPath });
      try {
        const orch = new V02COrchestrator(reopened, evidenceDir);
        assert.equal(orch.verifyCandidateAuthorization(result.taskId, report.candidates[0]!.candidateId).authorized, false);
        assert.equal(reopened.getTask(result.taskId)?.status, "blocked");
      } finally {
        reopened.close();
      }
      const reread = await readV02CReport(report.collabId, evidenceDir);
      assert.equal(reread.failureCode, "hard_check_violation");
    });
  });

  it("C02 reviewer doubt triggers supplemental testing, confirms the defect, and only then dispatches Rework B", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const result = await runV02CFourRoleTask({ evidenceBaseDir: evidenceDir, stateDbPath: dbPath, scenario: "supplement_defect" });
      const report = requireReport(result);
      assert.equal(report.status, "passed");
      assert.equal(report.deliveryEligible, true);
      assert.deepEqual(report.disagreements.slice(0, 2).map((item) => item.category), ["evidence_insufficient", "implementation_defect"]);
      assert.equal(report.disagreements[0]!.nextAction, "supplement_test_plan_reuse_candidate");
      assert.equal(report.supplementRecords.length, 1);
      assert.equal(report.supplementRecords[0]!.preservedCaseCount, 4);
      assert.deepEqual(report.supplementRecords[0]!.addedCaseIds, ["TC-AC3-set-filter-null-clears"]);
      assert.equal(report.planRevisions.length, 2);
      assert.equal(report.planRevisions[0]!.verificationPlanVersion === report.planRevisions[1]!.verificationPlanVersion, false);
      assert.deepEqual(report.planRevisions[1]!.caseIds.slice(0, 4), report.planRevisions[0]!.caseIds);
      assert.equal(report.candidates.length, 2);
      assert.equal(report.candidates[0]!.status, "rejected");
      assert.deepEqual(report.candidates[0]!.failedCriteria, ["AC-3"]);
      assert.equal(report.candidates[0]!.verificationPassed, false, "Latest result after supplementation is the confirmed defect.");
      assert.equal(report.candidates[1]!.status, "verified");
      assert.equal(report.candidates[1]!.authorization.authorized, true);
      assert.equal(report.developerReworkRounds, 1);
      assert.equal(roleStarts(report, "developer"), 2);
      assert.equal(roleStarts(report, "tester"), 2);
      assert.equal(roleStarts(report, "reviewer"), 2);
      assert.equal(report.usage.programmaticVerifications, 3);
    });
  });

  it("C03 supplemental tests confirm a correct candidate and a fresh Reviewer session approves it", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const result = await runV02CFourRoleTask({ evidenceBaseDir: evidenceDir, stateDbPath: dbPath, scenario: "supplement_correct" });
      const report = requireReport(result);
      assert.equal(report.status, "passed");
      assert.equal(report.deliveryEligible, true);
      assert.equal(report.usage.programmaticVerifications, 2);
      assert.equal(roleStarts(report, "tester"), 2);
      assert.equal(roleStarts(report, "reviewer"), 2);
      assert.equal(report.candidates.length, 1);
      assert.equal(report.candidates[0]!.reviewReportPaths.length, 2);
      const store = new SqliteStateStore({ dbPath });
      try {
        const reviewAttempts = store.listAttempts(result.taskId).filter((item) => item.role === "reviewer");
        assert.equal(reviewAttempts.length, 2);
        assert.equal(new Set(reviewAttempts.map((item) => item.attemptId)).size, 2);
        const reviewReports = store.listEvidences(result.taskId).filter((item) => item.evidenceType === "review_report");
        assert.equal(reviewReports.length, 2);
        assert.equal(reviewReports.every((item) => item.valid), true);
      } finally {
        store.close();
      }
      const reread = await readV02CReport(report.collabId, evidenceDir);
      assert.equal(reread.deliveryEligible, true);
      const listed = await runCli(["list", "--evidence-dir", evidenceDir, "--json"]);
      assert.equal(listed.exitCode, 0, listed.stderr);
      const ids = JSON.parse(listed.stdout) as string[];
      assert.equal(ids.includes(report.collabId), true);
      assert.equal(ids.some((id) => id.startsWith("v02c-design-") || id.startsWith("design-") || id.startsWith("review-")), false);
      for (const id of await listV02CReportIds(evidenceDir)) {
        assert.equal((await readV02CReport(id, evidenceDir)).taskId, result.taskId);
      }
      const viaCli = await runCli(["report", report.collabId, "--evidence-dir", evidenceDir, "--json"]);
      assert.equal(viaCli.exitCode, 0, viaCli.stderr);
      assert.equal((JSON.parse(viaCli.stdout) as V02CFourRoleReport).deliveryEligible, true);
    });
  });

  it("C04 supplemental verification reuses the unchanged candidate and does not restart Developer", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const result = await runV02CFourRoleTask({ evidenceBaseDir: evidenceDir, stateDbPath: dbPath, scenario: "supplement_correct" });
      const report = requireReport(result);
      assert.equal(report.status, "passed");
      assert.equal(report.candidates.length, 1);
      assert.equal(roleStarts(report, "developer"), 1);
      assert.equal(report.developerReworkRounds, 0);
      assert.deepEqual(report.candidates[0]!.verificationPlanVersions.length, 2);
      const store = new SqliteStateStore({ dbPath });
      try {
        const candidates = store.listCandidates(result.taskId);
        const verifyNodes = store.listNodes(result.taskId).filter((item) => item.nodeType === "verify");
        assert.equal(candidates.length, 1);
        assert.equal(verifyNodes.length, 2);
        assert.equal(verifyNodes.every((item) => item.candidateId === candidates[0]!.candidateId), true);
        assert.equal(verifyNodes[0]!.verificationPlanVersion === verifyNodes[1]!.verificationPlanVersion, false);
        assert.equal(verifyNodes.every((item) => item.candidateDigest === candidates[0]!.candidateDigest), true);
        const devAttempts = store.listAttempts(result.taskId).filter((item) => item.role === "developer");
        assert.equal(devAttempts.length, 1);
        assert.equal(candidates[0]!.diffSha256.length, 64);
      } finally {
        store.close();
      }
    });
  });

  it("C05 requirement ambiguity pauses with one durable local decision todo and zero model progress queries", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const clock = createManualV02CClock(1_800_000_000_000);
      const paused = await runV02CFourRoleTask({ evidenceBaseDir: evidenceDir, stateDbPath: dbPath, scenario: "human_ambiguity", clock });
      const report = requireReport(paused);
      assert.equal(paused.paused, true);
      assert.equal(paused.waitingForDecision, true);
      assert.equal(report.status, "waiting_decision");
      assert.equal(report.taskStatus, "waiting_decision");
      assert.equal(report.deliveryEligible, false);
      assert.ok(report.pendingDecisionId !== null);
      assert.equal(report.candidates.length, 0);
      assert.equal(report.usage.roleStarts, 1);
      assert.equal(report.progressQueryCount, 0);
      const cliList = await runCli(["task", "decisions", paused.taskId, "--state-db", dbPath, "--evidence-dir", evidenceDir, "--json"]);
      assert.equal(cliList.exitCode, 0, cliList.stderr);
      const parsed = JSON.parse(cliList.stdout) as { pendingDecisionId: string | null; decisions: { status: string; decisionId: string }[] };
      assert.equal(parsed.pendingDecisionId, report.pendingDecisionId);
      assert.equal(parsed.decisions.filter((item) => item.status === "pending").length, 1);
      const again = await resumeV02CFourRoleTask({ taskId: paused.taskId, evidenceBaseDir: evidenceDir, stateDbPath: dbPath, clock });
      const againReport = requireReport(again);
      assert.equal(againReport.pendingDecisionId, report.pendingDecisionId);
      assert.equal(againReport.usage.roleStarts, 1);
      const store = new SqliteStateStore({ dbPath });
      try {
        const orch = new V02COrchestrator(store, evidenceDir, { now: () => clock.now() });
        assert.equal(store.listV02CDecisions(paused.taskId).length, 1);
        assert.equal(store.getWorkspaceLease(store.getTask(paused.taskId)!.workspaceKey)?.status, "waiting_decision");
        assert.equal(store.listAttempts(paused.taskId).some((item) => item.status === "running"), false);
        const enc = orch.inspectRecovery(paused.taskId);
        assert.equal(enc.verdict, "waiting_decision");
        const originalDecision = report.decisions[0]!;
        const duplicate = orch.requestDecision({ taskId: paused.taskId, issueKey: originalDecision.issueKey, question: "duplicate", description: "duplicate", options: originalDecision.options, recommendedOption: originalDecision.recommendedOption, evidenceRefs: originalDecision.evidenceRefs });
        assert.equal(duplicate.deduplicated, true);
        assert.equal(duplicate.decision?.decisionId, report.pendingDecisionId);
      } finally {
        store.close();
      }
    });
  });

  it("C06 local adjudication resumes with a new requirement version; old tests, review and authorization are invalidated", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      // The separate CLI that submits the decision uses the system clock too.
      const paused = await runV02CFourRoleTask({ evidenceBaseDir: evidenceDir, stateDbPath: dbPath, scenario: "human_ambiguity_review" });
      const pausedReport = requireReport(paused);
      assert.equal(pausedReport.pendingDecisionId !== null, true);
      const oldCandidateId = pausedReport.candidates[0]!.candidateId;
      const oldEvidenceCount = paused.detail?.evidences.filter((item) => item.requirementVersion === 1).length ?? 0;
      assert.ok(oldEvidenceCount >= 6);
      const decisionId = pausedReport.pendingDecisionId!;
      const decidedCli = await runCli(["task", "decide", paused.taskId, "--decision-id", decisionId, "--option", "url_only", "--state-db", dbPath, "--evidence-dir", evidenceDir, "--json"]);
      assert.equal(decidedCli.exitCode, 0, decidedCli.stderr);
      const decided = JSON.parse(decidedCli.stdout) as { accepted: boolean; idempotent: boolean; resultingRequirementVersion: number | null };
      assert.equal(decided.accepted, true);
      assert.equal(decided.idempotent, false);
      assert.equal(decided.resultingRequirementVersion, 2);
      const duplicateCli = await runCli(["task", "decide", paused.taskId, "--decision-id", decisionId, "--option", "url_only", "--state-db", dbPath, "--evidence-dir", evidenceDir, "--json"]);
      assert.equal(duplicateCli.exitCode, 0, duplicateCli.stderr);
      const duplicate = JSON.parse(duplicateCli.stdout) as { accepted: boolean; idempotent: boolean };
      assert.equal(duplicate.accepted, true);
      assert.equal(duplicate.idempotent, true);
      const checkStore = new SqliteStateStore({ dbPath });
      try {
        const detail = new TaskOrchestrator(checkStore, evidenceDir).getTaskDetail(paused.taskId)!;
        assert.equal(detail.task.currentRequirementVersion, 2);
        assert.equal(detail.requirementVersions.length, 2);
        assert.equal(detail.requirementVersions[0]!.status, "superseded");
        assert.equal(detail.requirementVersions[1]!.status, "frozen");
        assert.equal(detail.evidences.filter((item) => item.requirementVersion === 1).every((item) => !item.valid), true);
        assert.equal(detail.candidates.find((item) => item.candidateId === oldCandidateId)?.status, "superseded");
      } finally {
        checkStore.close();
      }
      const resumedCli = await runCli(["task", "resume", paused.taskId, "--state-db", dbPath, "--evidence-dir", evidenceDir, "--json"]);
      assert.equal(resumedCli.exitCode, 0, `${resumedCli.stderr}\n${resumedCli.stdout}`);
      const resumed = JSON.parse(resumedCli.stdout) as { report: V02CFourRoleReport; detail: { evidences: { requirementVersion: number; valid: boolean }[] } };
      assert.equal(resumed.report.status, "passed");
      assert.equal(resumed.report.requirementVersion, 2);
      assert.equal(resumed.report.deliveryEligible, true);
      assert.equal(resumed.report.progressQueryCount, 0);
      assert.equal(resumed.report.finalAuthorization?.authorized, true);
      assert.equal(resumed.report.candidates.length, 1);
      assert.equal(resumed.report.candidates[0]!.candidateId === oldCandidateId, false);
      assert.equal(resumed.report.candidates[0]!.authorization.authorized, true);
      const reopened = new SqliteStateStore({ dbPath });
      try {
        const orch = new V02COrchestrator(reopened, evidenceDir);
        assert.equal(orch.verifyCandidateAuthorization(paused.taskId, oldCandidateId).authorized, false);
        assert.equal(orch.verifyCandidateAuthorization(paused.taskId, resumed.report.finalCandidateId!).authorized, true);
        const detail = orch.getBaseOrchestrator().getTaskDetail(paused.taskId)!;
        assert.equal(detail.evidenceIntegrity.every((item) => item.valid), true);
        assert.equal(detail.evidences.filter((item) => item.requirementVersion === 1).every((item) => !item.valid), true);
      } finally {
        reopened.close();
      }
    });
  });

  it("C07 duplicate, conflicting, expired, cross-task, stale-version and cancelled decisions are rejected or idempotent", async () => {
    await withTempDir(async (tmpDir) => {
      const makePaused = async (name: string): Promise<{ evidenceDir: string; dbPath: string; clock: ReturnType<typeof createManualV02CClock>; taskId: string; decisionId: string }> => {
        const evidenceDir = path.join(tmpDir, `${name}-runs`);
        const dbPath = path.join(tmpDir, `${name}.sqlite`);
        const clock = createManualV02CClock(1_800_000_000_000);
        const paused = await runV02CFourRoleTask({ evidenceBaseDir: evidenceDir, stateDbPath: dbPath, scenario: "human_ambiguity", clock });
        const report = requireReport(paused);
        return { evidenceDir, dbPath, clock, taskId: paused.taskId, decisionId: report.pendingDecisionId! };
      };

      const acceptedCase = await makePaused("accepted");
      const acceptedStore = new SqliteStateStore({ dbPath: acceptedCase.dbPath });
      try {
        const orch = new V02COrchestrator(acceptedStore, acceptedCase.evidenceDir, { now: () => acceptedCase.clock.now() });
        const first = orch.decide({ taskId: acceptedCase.taskId, decisionId: acceptedCase.decisionId, option: "url_only" });
        assert.equal(first.accepted, true);
        assert.equal(first.idempotent, false);
        const again = orch.decide({ taskId: acceptedCase.taskId, decisionId: acceptedCase.decisionId, option: "url_only" });
        assert.equal(again.accepted, true);
        assert.equal(again.idempotent, true);
        assert.equal(acceptedStore.listRequirementVersions(acceptedCase.taskId).length, 2);
        const conflict = orch.decide({ taskId: acceptedCase.taskId, decisionId: acceptedCase.decisionId, option: "local_cache_cleared" });
        assert.equal(conflict.accepted, false);
        assert.equal(conflict.failureCode, "decision_conflict");
        assert.equal(acceptedStore.listRequirementVersions(acceptedCase.taskId).length, 2);
        const cross = orch.decide({ taskId: "task-not-this-one", decisionId: acceptedCase.decisionId, option: "url_only" });
        assert.equal(cross.accepted, false);
        assert.equal(cross.failureCode, "decision_cross_task");
      } finally {
        acceptedStore.close();
      }

      const expiredCase = await makePaused("expired");
      expiredCase.clock.advance(24 * 60 * 60 * 1000 + 1);
      const expiredStore = new SqliteStateStore({ dbPath: expiredCase.dbPath });
      try {
        const orch = new V02COrchestrator(expiredStore, expiredCase.evidenceDir, { now: () => expiredCase.clock.now() });
        const expired = orch.decide({ taskId: expiredCase.taskId, decisionId: expiredCase.decisionId, option: "url_only" });
        assert.equal(expired.accepted, false);
        assert.equal(expired.failureCode, "decision_expired");
        assert.equal(expired.decision?.status, "expired");
        assert.equal(expiredStore.getTask(expiredCase.taskId)?.status, "waiting_decision");
      } finally {
        expiredStore.close();
      }

      const staleCase = await makePaused("stale");
      const staleStore = new SqliteStateStore({ dbPath: staleCase.dbPath });
      try {
        const orch = new V02COrchestrator(staleStore, staleCase.evidenceDir, { now: () => staleCase.clock.now() });
        orch.getBaseOrchestrator().createNewRequirementVersion({ taskId: staleCase.taskId, rawRequirement: "Changed outside decision", reason: "simulate version drift" });
        const stale = orch.decide({ taskId: staleCase.taskId, decisionId: staleCase.decisionId, option: "url_only" });
        assert.equal(stale.accepted, false);
        assert.equal(stale.failureCode, "decision_stale");
        assert.equal(staleStore.getRequirementVersion(staleCase.taskId, 2)?.rawRequirement, "Changed outside decision");
      } finally {
        staleStore.close();
      }

      const cancelledCase = await makePaused("cancelled");
      const cancelledStore = new SqliteStateStore({ dbPath: cancelledCase.dbPath });
      try {
        const orch = new V02COrchestrator(cancelledStore, cancelledCase.evidenceDir, { now: () => cancelledCase.clock.now() });
        const cancelled = orch.cancelTask(cancelledCase.taskId, "Cancelled before adjudication.");
        assert.equal(cancelled.cancelled, true);
        const cancelledTask = cancelledStore.getTask(cancelledCase.taskId)!;
        assert.equal(cancelledStore.getWorkspaceLease(cancelledTask.workspaceKey)?.status === "waiting_decision", false);
        const late = orch.decide({ taskId: cancelledCase.taskId, decisionId: cancelledCase.decisionId, option: "url_only" });
        assert.equal(late.accepted, false);
        assert.equal(late.failureCode, "decision_cancelled");
        assert.equal(cancelledStore.listRequirementVersions(cancelledCase.taskId).length, 1);
      } finally {
        cancelledStore.close();
      }
    });
  });

  it("C11 stage timeout, cumulative task time exhaustion and unconfirmed exit terminate with the correct stop boundary", async () => {
    await withTempDir(async (tmpDir) => {
      const clock = createManualV02CClock(1_800_000_000_000);
      const stageDir = path.join(tmpDir, "stage-runs");
      const stageDb = path.join(tmpDir, "stage.sqlite");
      const stage = await runV02CFourRoleTask({
        evidenceBaseDir: stageDir,
        stateDbPath: stageDb,
        scenario: "stage_timeout",
        clock,
        limits: { maxStageMs: 100, maxTaskMs: 1_000 },
        faults: { stageDurationsMs: { design: 150 } },
      });
      const stageReport = requireReport(stage);
      assert.equal(stageReport.status, "timed_out");
      assert.equal(stageReport.taskStatus, "failed");
      assert.equal(stageReport.failureCode, "stage_timeout");
      assert.equal(stageReport.stopReason, "stage_execution_limit_exceeded");
      assert.equal(stageReport.usage.elapsedExecutionMs, 100);
      assert.equal(stageReport.usage.roleStarts, 1);
      assert.equal(stageReport.deliveryEligible, false);
      const stageStore = new SqliteStateStore({ dbPath: stageDb });
      try {
        const attempts = stageStore.listAttempts(stage.taskId);
        assert.equal(attempts[0]!.status, "timed_out");
        assert.equal(attempts[0]!.exitConfirmed, true);
        assert.equal(attempts[0]!.artifactSealed, false);
        assert.equal(stageStore.getWorkspaceLease(stageStore.getTask(stage.taskId)!.workspaceKey), null, "Confirmed timeout releases the workspace lease.");
      } finally {
        stageStore.close();
      }

      const taskClock = createManualV02CClock(1_800_000_100_000);
      const taskDir = path.join(tmpDir, "task-runs");
      const taskDb = path.join(tmpDir, "task.sqlite");
      const cumulative = await runV02CFourRoleTask({
        evidenceBaseDir: taskDir,
        stateDbPath: taskDb,
        scenario: "task_time_limit",
        clock: taskClock,
        limits: { maxStageMs: 100, maxTaskMs: 250 },
        faults: { stageDurationsMs: { design: 100, test_plan: 100, develop: 100 } },
      });
      const cumulativeReport = requireReport(cumulative);
      assert.equal(cumulativeReport.status, "timed_out");
      assert.equal(cumulativeReport.failureCode, "task_time_limit");
      assert.equal(cumulativeReport.stopReason, "task_execution_time_exhausted");
      assert.equal(cumulativeReport.usage.elapsedExecutionMs, 250);
      assert.equal(cumulativeReport.usage.roleStarts, 3);
      assert.equal(cumulativeReport.candidates.length, 0);
      assert.equal(cumulativeReport.usage.remaining.taskExecutionMs, 0);

      const unconfirmedClock = createManualV02CClock(1_800_000_200_000);
      const unconfirmedDir = path.join(tmpDir, "unconfirmed-runs");
      const unconfirmedDb = path.join(tmpDir, "unconfirmed.sqlite");
      const unconfirmed = await runV02CFourRoleTask({
        evidenceBaseDir: unconfirmedDir,
        stateDbPath: unconfirmedDb,
        scenario: "stage_timeout",
        clock: unconfirmedClock,
        limits: { maxStageMs: 100, maxTaskMs: 1_000 },
        faults: { stageDurationsMs: { design: 150 }, unconfirmedTimeout: true },
      });
      const unconfirmedReport = requireReport(unconfirmed);
      assert.equal(unconfirmedReport.status, "blocked");
      assert.equal(unconfirmedReport.taskStatus, "needs_inspection");
      assert.equal(unconfirmedReport.failureCode, "exit_unconfirmed");
      const unconfirmedStore = new SqliteStateStore({ dbPath: unconfirmedDb });
      try {
        const task = unconfirmedStore.getTask(unconfirmed.taskId)!;
        const attempt = unconfirmedStore.listAttempts(unconfirmed.taskId)[0]!;
        assert.equal(attempt.status, "unconfirmed_exit");
        assert.equal(attempt.exitConfirmed, false);
        assert.equal(unconfirmedStore.getWorkspaceLease(task.workspaceKey)?.status, "blocked_unconfirmed_exit");
        const blockedResume = await resumeV02CFourRoleTask({ taskId: unconfirmed.taskId, evidenceBaseDir: unconfirmedDir, stateDbPath: unconfirmedDb, clock: unconfirmedClock });
        assert.equal(blockedResume.detail?.task.status, "needs_inspection");
        assert.equal(unconfirmedStore.getWorkspaceLease(task.workspaceKey)?.status, "blocked_unconfirmed_exit");
      } finally {
        unconfirmedStore.close();
      }
    });
  });

  it("C12 human wait time is excluded from execution time and no model progress query is issued", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const clock = createManualV02CClock(1_800_000_000_000);
      const stageDurationsMs = { design: 40, test_plan: 40, develop: 40, verify: 60, review: 40 };
      const paused = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        scenario: "human_wait",
        clock,
        faults: { stageDurationsMs },
      });
      const pausedReport = requireReport(paused);
      assert.equal(pausedReport.status, "waiting_decision");
      assert.equal(pausedReport.usage.elapsedExecutionMs, 0);
      assert.equal(pausedReport.usage.roleStarts, 1);
      const roleStartsBeforeWait = pausedReport.usage.roleStarts;
      const simulatedHumanWaitMs = 6 * 60 * 60 * 1000;
      clock.advance(simulatedHumanWaitMs);
      const store = new SqliteStateStore({ dbPath });
      try {
        const orch = new V02COrchestrator(store, evidenceDir, { now: () => clock.now() });
        assert.equal(orch.getUsage(paused.taskId).roleStarts, roleStartsBeforeWait);
        assert.equal(store.listAttempts(paused.taskId).length, 1, "No progress polling attempt exists during human wait.");
        const decided = orch.decide({ taskId: paused.taskId, decisionId: pausedReport.pendingDecisionId!, option: "url_only" });
        assert.equal(decided.accepted, true);
      } finally {
        store.close();
      }
      const resumed = await resumeV02CFourRoleTask({ taskId: paused.taskId, evidenceBaseDir: evidenceDir, stateDbPath: dbPath, clock });
      const finalReport = requireReport(resumed);
      assert.equal(finalReport.status, "passed");
      assert.equal(finalReport.usage.elapsedExecutionMs, 220, "Only the five resumed stage durations count; the six-hour human wait is excluded.");
      assert.ok(finalReport.usage.elapsedExecutionMs < simulatedHumanWaitMs);
      assert.equal(finalReport.durationMs, 220, "Invocation duration measures the resumed execution, not persisted human waiting time.");
      assert.equal(finalReport.progressQueryCount, 0);
      assert.equal(finalReport.usage.modelApiRequests, 0);
      assert.equal(finalReport.usage.costUsd, null);
      assert.equal(finalReport.usage.costBasis, "unknown");
    });
  });

  it("C13 restart during supplemental testing preserves decision state, quota ledger, candidate and evidence; resume completes once", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const phase1 = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        scenario: "supplement_correct",
        maxStagesToExecute: 5,
      });
      assert.equal(phase1.paused, true);
      assert.equal(phase1.report, null);
      let candidateIdBefore = "";
      let digestBefore = "";
      const inspectStore = new SqliteStateStore({ dbPath });
      try {
        const orch = new V02COrchestrator(inspectStore, evidenceDir);
        const detail = orch.getBaseOrchestrator().getTaskDetail(phase1.taskId)!;
        const ready = detail.nodes.filter((item) => item.status === "ready");
        assert.equal(ready.length, 1);
        assert.equal(ready[0]!.nodeType, "test_plan");
        assert.equal(ready[0]!.round, 2);
        assert.equal(detail.candidates.length, 1);
        candidateIdBefore = detail.candidates[0]!.candidateId;
        digestBefore = detail.candidates[0]!.candidateDigest;
        assert.equal(orch.getUsage(phase1.taskId).roleStarts, 4);
        assert.equal(orch.getUsage(phase1.taskId).programmaticVerifications, 1);
        assert.equal(inspectStore.listV02CPlanRevisions(phase1.taskId).length, 1);
        assert.equal(inspectStore.listAttempts(phase1.taskId).some((item) => item.status === "running"), false);
        const recovery = orch.inspectRecovery(phase1.taskId);
        assert.equal(recovery.verdict, "resumable");
      } finally {
        inspectStore.close();
      }
      const resumed = await resumeV02CFourRoleTask({ taskId: phase1.taskId, evidenceBaseDir: evidenceDir, stateDbPath: dbPath });
      const finalReport = requireReport(resumed);
      assert.equal(finalReport.status, "passed");
      assert.equal(finalReport.usage.roleStarts, 6);
      assert.equal(finalReport.usage.programmaticVerifications, 2);
      assert.equal(finalReport.usage.developerReworkRounds, 0);
      assert.equal(finalReport.candidates.length, 1);
      assert.equal(finalReport.candidates[0]!.candidateId, candidateIdBefore);
      assert.equal(finalReport.candidates[0]!.candidateDigest, digestBefore);
      assert.equal(finalReport.finalAuthorization?.authorized, true);
      const finalStore = new SqliteStateStore({ dbPath });
      try {
        const detail = new TaskOrchestrator(finalStore, evidenceDir).getTaskDetail(phase1.taskId)!;
        assert.equal(detail.attempts.filter((item) => item.role === "designer").length, 1);
        assert.equal(detail.attempts.filter((item) => item.role === "developer").length, 1);
        assert.equal(detail.attempts.filter((item) => item.role === "tester").length, 2);
        assert.equal(detail.attempts.filter((item) => item.role === "reviewer").length, 2);
        assert.equal(detail.evidenceIntegrity.every((item) => item.valid), true);
        assert.equal(finalStore.listV02CPlanRevisions(phase1.taskId).length, 2);
      } finally {
        finalStore.close();
      }
    });
  });

  it("C14 repeated events, repeated resume and repeated start attempts do not dispatch or deduct quota twice", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const first = await runV02CFourRoleTask({ evidenceBaseDir: evidenceDir, stateDbPath: dbPath, scenario: "normal" });
      const report = requireReport(first);
      assert.equal(report.status, "passed");
      const store = new SqliteStateStore({ dbPath });
      try {
        const orch = new V02COrchestrator(store, evidenceDir);
        const usageBefore = orch.getUsage(first.taskId);
        const ledgerBefore = store.listV02CUsage(first.taskId).length;
        const detail = orch.getBaseOrchestrator().getTaskDetail(first.taskId)!;
        const appliedEvent = detail.events.find((item) => item.eventType === "attempt_completed" && item.attemptId !== null && item.leaseToken !== null)!;
        const replay = orch.getBaseOrchestrator().submitAttemptCompletion({
          eventId: appliedEvent.eventId,
          taskId: first.taskId,
          requirementVersion: appliedEvent.requirementVersion,
          nodeId: appliedEvent.nodeId!,
          round: appliedEvent.round ?? 1,
          attemptId: appliedEvent.attemptId!,
          attemptNo: appliedEvent.attemptNo ?? 1,
          leaseToken: appliedEvent.leaseToken!,
          outcome: "completed",
        });
        assert.equal(replay.accepted, false);
        assert.equal(replay.failureCode, "duplicate_event_id");
        const replayBusiness = orch.getBaseOrchestrator().submitAttemptCompletion({
          eventId: `evt-replay-new-id-${Date.now()}`,
          taskId: first.taskId,
          requirementVersion: appliedEvent.requirementVersion,
          nodeId: appliedEvent.nodeId!,
          round: appliedEvent.round ?? 1,
          attemptId: appliedEvent.attemptId!,
          attemptNo: appliedEvent.attemptNo ?? 1,
          leaseToken: appliedEvent.leaseToken!,
          outcome: "completed",
          businessCompletionKey: store.getAttempt(appliedEvent.attemptId!)!.completionFingerprint ?? "already-applied",
        });
        assert.equal(replayBusiness.accepted, false);
        const node = detail.nodes.find((item) => item.nodeId === appliedEvent.nodeId!)!;
        const againStart = orch.startAttempt({ taskId: first.taskId, nodeId: node.nodeId, executorKind: "mock", executionMode: "mock", workspaceLeaseToken: "invalid" });
        assert.equal(againStart.started, false);
        assert.equal(store.listV02CUsage(first.taskId).length, ledgerBefore);
        assert.deepEqual(orch.getUsage(first.taskId), usageBefore);
      } finally {
        store.close();
      }
      const terminalAgain = await resumeV02CFourRoleTask({ taskId: first.taskId, evidenceBaseDir: evidenceDir, stateDbPath: dbPath });
      assert.equal(terminalAgain.report?.usage.roleStarts, report.usage.roleStarts);
      assert.equal(terminalAgain.report?.usage.programmaticVerifications, report.usage.programmaticVerifications);
      const reopened = new SqliteStateStore({ dbPath });
      try {
        const detail = new TaskOrchestrator(reopened, evidenceDir).getTaskDetail(first.taskId)!;
        assert.equal(detail.attempts.length, 7);
        assert.equal(detail.candidates.length, 2);
        assert.equal(reopened.listV02CUsage(first.taskId).length, 7);
      } finally {
        reopened.close();
      }
    });
  });

  it("C08 two consecutive rounds with the same objective failure signature stop automatic rework", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const result = await runV02CFourRoleTask({ evidenceBaseDir: evidenceDir, stateDbPath: dbPath, scenario: "no_progress" });
      const report = requireReport(result);
      assert.equal(report.status, "blocked");
      assert.equal(report.failureCode, "no_progress_detected");
      assert.equal(report.deliveryEligible, false);
      assert.equal(report.candidates.length, 2, "Round 3 must not be dispatched even though maxReworkRounds is 2.");
      assert.equal(roleStarts(report, "developer"), 2);
      assert.equal(report.developerReworkRounds, 1);
      assert.equal(report.usage.programmaticVerifications, 2);
      assert.equal(report.failureObservations.length, 2);
      assert.equal(report.failureObservations[0]!.signature, report.failureObservations[1]!.signature);
      assert.deepEqual(report.failureObservations[0]!.criteriaIds, ["AC-3"]);
      assert.deepEqual(report.failureObservations[1]!.criteriaIds, ["AC-3"]);
      assert.deepEqual(report.failureObservations[0]!.actualResults, report.failureObservations[1]!.actualResults);
      assert.equal(report.failureObservations[0]!.candidateId === report.failureObservations[1]!.candidateId, false);
      assert.equal(report.disagreements.at(-1)?.category, "no_progress");
      assert.equal(report.disagreements.at(-1)?.nextAction, "stop_auto_rework");
    });
  });

  it("C09 a different failed criterion and actual result count as progress and allow the final remaining rework round", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const result = await runV02CFourRoleTask({ evidenceBaseDir: evidenceDir, stateDbPath: dbPath, scenario: "different_defects" });
      const report = requireReport(result);
      assert.equal(report.status, "passed");
      assert.equal(report.candidates.length, 3);
      assert.equal(roleStarts(report, "developer"), 3);
      assert.equal(report.developerReworkRounds, 2);
      assert.equal(report.failureObservations.length, 2);
      assert.deepEqual(report.failureObservations[0]!.criteriaIds, ["AC-3"]);
      assert.deepEqual(report.failureObservations[1]!.criteriaIds, ["AC-2"]);
      assert.notEqual(report.failureObservations[0]!.signature, report.failureObservations[1]!.signature);
      assert.equal(report.disagreements.some((item) => item.category === "no_progress"), false);
      assert.equal(report.candidates[2]!.status, "verified");
      assert.equal(report.candidates[2]!.authorization.authorized, true);
    });
  });

  it("C10 persistent role-start quota is checked before dispatch and rejects larger overrides", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const result = await runV02CFourRoleTask({ evidenceBaseDir: evidenceDir, stateDbPath: dbPath, scenario: "role_limit", limits: { maxRoleStarts: 3 } });
      const report = requireReport(result);
      assert.equal(report.status, "blocked");
      assert.equal(report.failureCode, "execution_limit_exceeded");
      assert.equal(report.usage.roleStarts, 3);
      assert.equal(report.usage.limits.maxRoleStarts, 3);
      assert.equal(roleStarts(report, "reviewer"), 0);
      assert.equal(report.usage.programmaticVerifications, 1);
      assert.match(report.stopReason, /quota exhausted|exhausted/i);
      const reopened = new SqliteStateStore({ dbPath });
      try {
        const orch = new V02COrchestrator(reopened, evidenceDir);
        assert.equal(orch.getUsage(result.taskId).roleStarts, 3);
        const terminal = await resumeV02CFourRoleTask({ taskId: result.taskId, evidenceBaseDir: evidenceDir, stateDbPath: dbPath });
        assert.equal(terminal.report?.usage.roleStarts, 3, "Terminal resume must not reset or add role starts.");
      } finally {
        reopened.close();
      }
      const invalid = await runV02CFourRoleTask({ evidenceBaseDir: path.join(tmpDir, "invalid-runs"), stateDbPath: path.join(tmpDir, "invalid.sqlite"), scenario: "role_limit", limits: { maxRoleStarts: 13 } });
      assert.equal(invalid.report?.status, "blocked");
      assert.equal(invalid.report?.failureCode, "preflight_failed");
      assert.match(invalid.report?.stopReason ?? "", /exceeds the allowed ceiling/);
    });
  });

  it("C15 environment, permission and tool failures are classified separately, retried at most twice only when safe, and never trigger business rework", async () => {
    await withTempDir(async (tmpDir) => {
      const retryPassDir = path.join(tmpDir, "retry-pass-runs");
      const retryPassDb = path.join(tmpDir, "retry-pass.sqlite");
      const retryPass = await runV02CFourRoleTask({ evidenceBaseDir: retryPassDir, stateDbPath: retryPassDb, scenario: "environment_error", faults: { verifierTransientFailures: 1 } });
      const retryReport = requireReport(retryPass);
      assert.equal(retryReport.status, "passed");
      assert.equal(retryReport.usage.programmaticVerifications, 2);
      assert.equal(retryReport.usage.safeRetryAttempts, 1);
      assert.equal(retryReport.developerReworkRounds, 0);
      assert.equal(roleStarts(retryReport, "developer"), 1);
      assert.equal(retryReport.disagreements[0]!.category, "environment_error");
      assert.equal(retryReport.disagreements[0]!.nextAction, "classify_environment_failure");

      const exhaustedDir = path.join(tmpDir, "retry-exhausted-runs");
      const exhaustedDb = path.join(tmpDir, "retry-exhausted.sqlite");
      const exhausted = await runV02CFourRoleTask({ evidenceBaseDir: exhaustedDir, stateDbPath: exhaustedDb, scenario: "environment_error", faults: { verifierTransientFailures: 9 } });
      const exhaustedReport = requireReport(exhausted);
      assert.equal(exhaustedReport.status, "failed");
      assert.equal(exhaustedReport.failureCode, "environment_error");
      assert.equal(exhaustedReport.usage.programmaticVerifications, 3);
      assert.equal(exhaustedReport.usage.safeRetryAttempts, 2);
      assert.equal(exhaustedReport.developerReworkRounds, 0);
      assert.equal(roleStarts(exhaustedReport, "developer"), 1);
      assert.equal(exhaustedReport.candidates[0]!.status, "sealed", "No candidate was rejected as a business defect.");
      assert.match(exhaustedReport.stopReason, /Safe retry quota exhausted \(2\/2\)/);

      const permissionDir = path.join(tmpDir, "permission-runs");
      const permissionDb = path.join(tmpDir, "permission.sqlite");
      const permission = await runV02CFourRoleTask({ evidenceBaseDir: permissionDir, stateDbPath: permissionDb, scenario: "environment_error", faults: { verifierTransientFailures: 1, environmentFailureKind: "permission_denied" } });
      const permissionReport = requireReport(permission);
      assert.equal(permissionReport.status, "failed");
      assert.equal(permissionReport.failureCode, "permission_denied");
      assert.equal(permissionReport.usage.programmaticVerifications, 1);
      assert.equal(permissionReport.usage.safeRetryAttempts, 0);
      assert.equal(permissionReport.disagreements.some((item) => item.category === "permission_denied"), true);
      assert.equal(permissionReport.developerReworkRounds, 0);
      assert.equal(roleStarts(permissionReport, "developer"), 1);

      const toolDir = path.join(tmpDir, "tool-runs");
      const toolDb = path.join(tmpDir, "tool.sqlite");
      const missingTool = await runV02CFourRoleTask({ evidenceBaseDir: toolDir, stateDbPath: toolDb, scenario: "environment_error", faults: { verifierTransientFailures: 1, environmentFailureKind: "tool_missing" } });
      const toolReport = requireReport(missingTool);
      assert.equal(toolReport.status, "failed");
      assert.equal(toolReport.failureCode, "tool_missing");
      assert.equal(toolReport.usage.safeRetryAttempts, 0);
      assert.equal(toolReport.developerReworkRounds, 0);
      assert.equal(toolReport.disagreements.some((item) => item.category === "tool_missing"), true);
    });
  });

  it("C16 local human decisions cannot bypass hard checks or strict cross-model independence", async () => {
    await withTempDir(async (tmpDir) => {
      const hardDir = path.join(tmpDir, "hard-runs");
      const hardDb = path.join(tmpDir, "hard.sqlite");
      const blocked = await runV02CFourRoleTask({ evidenceBaseDir: hardDir, stateDbPath: hardDb, scenario: "authority_violation" });
      const blockedReport = requireReport(blocked);
      assert.equal(blockedReport.failureCode, "hard_check_violation");
      const hardStore = new SqliteStateStore({ dbPath: hardDb });
      try {
        const orch = new V02COrchestrator(hardStore, hardDir);
        const request = {
          taskId: blocked.taskId,
          issueKey: "manual-review:req-v1:hard-check",
          candidateId: blockedReport.candidates[0]!.candidateId,
          question: "Should a human exception waive the sender hard check?",
          description: "Counterexample: even an explicit local decision must not override forbidden sender invocation.",
          options: [{ option: "waive", label: "Attempt waiver", impact: "Creates R2 and re-evaluates all hard checks; cannot grant delivery by itself.", recommended: false, requirementChange: { reason: "Counterexample waiver attempt", rawRequirementSuffix: "\n[人工裁决] Counterexample waiver attempt.", frozenRequirementSummary: `${blockedReport.baselineRef} waiver attempt`, acceptanceCriteria: V02B_FROZEN_ACCEPTANCE_CRITERIA } }],
          recommendedOption: "waive",
          evidenceRefs: [blockedReport.candidates[0]!.diffPath],
        };
        const task = hardStore.getTask(blocked.taskId)!;
        assert.equal(hardStore.getWorkspaceLease(task.workspaceKey), null);
        const invalid = orch.requestDecision({ ...request, stageType: "design", sourceRole: "developer" });
        assert.equal(invalid.failureCode, "decision_invalid_option");
        assert.equal(hardStore.getWorkspaceLease(task.workspaceKey), null);
        assert.equal(hardStore.listV02CDecisions(blocked.taskId).length, 0);
        assert.deepEqual(hardStore.getTask(blocked.taskId), task);
        const design = hardStore.listNodes(blocked.taskId).find(n => n.nodeType === "design")!;
        const other = hardStore.listAttempts(blocked.taskId).find(a => a.nodeId !== design.nodeId)!;
        const events = hardStore.listEvents(blocked.taskId);
        for (const fields of [
          { requirementVersion: 2 }, { candidateId: "missing" }, { nodeId: design.nodeId, candidateId: null },
          { nodeId: design.nodeId, attemptId: other.attemptId, candidateId: null },
          { candidateId: null, options: [{ option: "waive", label: "Invalid", impact: "No ready node", recommended: true }] },
          { options: [{ option: "waive", label: "Invalid", impact: "Keep rejected candidate", recommended: true }] },
        ]) {
          assert.equal(orch.requestDecision({ ...request, ...fields }).ok, false);
          assert.equal(hardStore.getWorkspaceLease(task.workspaceKey), null);
          assert.deepEqual(hardStore.getTask(blocked.taskId), task);
          assert.deepEqual(hardStore.listEvents(blocked.taskId), events);
          assert.equal(hardStore.listV02CDecisions(blocked.taskId).length, 0);
        }
        const requested = orch.requestDecision(request);
        assert.equal(requested.ok, true);
        const decided = orch.decide({ taskId: blocked.taskId, decisionId: requested.decision!.decisionId, option: "waive" });
        assert.equal(decided.accepted, true);
        assert.equal(decided.resultingRequirementVersion, 2);
      } finally {
        hardStore.close();
      }
      const resumedHard = await resumeV02CFourRoleTask({ taskId: blocked.taskId, evidenceBaseDir: hardDir, stateDbPath: hardDb });
      const hardAfter = requireReport(resumedHard);
      assert.equal(hardAfter.status, "blocked");
      assert.equal(hardAfter.failureCode, "hard_check_violation");
      assert.equal(hardAfter.deliveryEligible, false);
      assert.equal(hardAfter.finalAuthorization?.authorized, false);
      assert.equal(hardAfter.requirementVersion, 2);

      const strictDir = path.join(tmpDir, "strict-runs");
      const strictDb = path.join(tmpDir, "strict.sqlite");
      const strictPaused = await runV02CFourRoleTask({ evidenceBaseDir: strictDir, stateDbPath: strictDb, scenario: "human_ambiguity_review", independencePolicy: "strict_cross_model", independencePolicyExplicit: true });
      const strictPausedReport = requireReport(strictPaused);
      assert.equal(strictPausedReport.status, "waiting_decision");
      const strictStore = new SqliteStateStore({ dbPath: strictDb });
      try {
        const orch = new V02COrchestrator(strictStore, strictDir);
        const decided = orch.decide({ taskId: strictPaused.taskId, decisionId: strictPausedReport.pendingDecisionId!, option: "url_only" });
        assert.equal(decided.accepted, true);
      } finally {
        strictStore.close();
      }
      const strictResumed = await resumeV02CFourRoleTask({ taskId: strictPaused.taskId, evidenceBaseDir: strictDir, stateDbPath: strictDb });
      const strictFinal = requireReport(strictResumed);
      assert.equal(strictFinal.status, "blocked");
      assert.equal(strictFinal.failureCode, "cross_model_unverified");
      assert.equal(strictFinal.deliveryEligible, false);
      assert.equal(strictFinal.finalAuthorization?.authorized, false);
      assert.equal(strictFinal.requestedIndependencePolicy, "strict_cross_model");
      assert.equal(strictFinal.independence?.autoDowngraded, false);
      assert.equal(strictFinal.independence?.passed, false);
    });
  });

  it("C17 schema v1 databases migrate additively to v2 with tasks, V02-B authorization and historical reports intact", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const v02b = await runV02BFourRoleTask({ evidenceBaseDir: evidenceDir, stateDbPath: dbPath });
      assert.equal(v02b.report?.status, "passed");
      const historical = await readV02BReport(v02b.report!.collabId, evidenceDir);
      assert.equal(historical.candidates[1]!.authorization.authorized, true);
      const taskId = v02b.taskId;
      const candidateB = v02b.report!.candidates[1]!.candidateId;
      // Simulate an already persisted v1 database by removing only the additive v2 tables/metadata.
      const rawDb = new DatabaseSync(dbPath);
      rawDb.exec(`
        DROP TABLE v02c_failure_observations;
        DROP TABLE v02c_plan_revisions;
        DROP TABLE v02c_disagreements;
        DROP TABLE v02c_decisions;
        DROP TABLE v02c_usage_ledger;
        DROP TABLE v02c_task_policies;
        DROP TABLE addon_migrations;
        DELETE FROM schema_migrations WHERE version = 2;
        PRAGMA user_version = 1;
      `);
      rawDb.close();
      const migrated = new SqliteStateStore({ dbPath });
      try {
        assert.equal(migrated.getSchemaVersion(), 1);
        assert.deepEqual(migrated.listAppliedMigrations().map((item) => item.version), [1]);
        assert.deepEqual(
          migrated.listAppliedAddonMigrations().map((item) => [item.version, item.name]),
          [
            [1, "v04c_cost_and_budget_ledger"],
            [2, "v02c_disagreements_decisions_and_limits"],
          ],
        );
        assert.equal(migrated.getV02CTaskPolicy("missing"), null, "Additive V02-C tables are present after upgrading a v1 DB.");
        assert.equal(migrated.listTasks().length, 1);
        assert.equal(migrated.getTask(taskId)?.workflowMode, "four_role_v02b");
        assert.equal(migrated.getV02CTaskPolicy(taskId), null, "Historical V02-B tasks remain policy-free and compatible.");
        const orch = new TaskOrchestrator(migrated, evidenceDir);
        assert.equal(orch.getTaskDetail(taskId)?.task.status, "ready_for_delivery");
        assert.equal(orch.verifyCandidateAuthorization(taskId, candidateB).authorized, true);
      } finally {
        migrated.close();
      }
      const stillReadable = await readV02BReport(v02b.report!.collabId, evidenceDir);
      assert.equal(stillReadable.status, "passed");
      const cliRead = await runCli(["report", v02b.report!.collabId, "--evidence-dir", evidenceDir, "--json"]);
      assert.equal(cliRead.exitCode, 0, cliRead.stderr);
      assert.equal((JSON.parse(cliRead.stdout) as { status: string }).status, "passed");
    });
  });

  it("C18 legacy V02-B candidate A failure, B full re-test and fresh review remain unchanged", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const result = await runV02BFourRoleTask({ evidenceBaseDir: evidenceDir, stateDbPath: dbPath });
      assert.equal(result.report?.workflowMode, "four_role_v02b");
      assert.equal(result.report?.status, "passed");
      assert.equal(result.report?.deliveryEligible, true);
      assert.equal(result.report?.candidates.length, 2);
      assert.equal(result.report?.candidates[0]!.status, "rejected");
      assert.equal(result.report?.candidates[0]!.authorization.authorized, false);
      assert.equal(result.report?.candidates[1]!.status, "verified");
      assert.equal(result.report?.candidates[1]!.authorization.authorized, true);
      assert.deepEqual(result.report?.candidates[1]!.failedCriteria, []);
      assert.match(result.report?.candidates[1]!.verificationTestsSummary ?? "", /^4\/4 passed/);
      const store = new SqliteStateStore({ dbPath });
      try {
        const orch = new TaskOrchestrator(store, evidenceDir);
        assert.equal(orch.verifyCandidateAuthorization(result.taskId, result.report!.candidates[1]!.candidateId).authorized, true);
        assert.equal(store.listV02CUsage(result.taskId).length, 0, "Legacy V02-B never acquires V02-C policies or ledger rows.");
      } finally {
        store.close();
      }
    });
  });
});
