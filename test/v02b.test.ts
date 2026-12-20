import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { getDisposableFixturePreview } from "../src/fixture.js";
import { executeProcess } from "../src/processExecutor.js";
import { SqliteStateStore } from "../src/stateStore.js";
import { TaskOrchestrator } from "../src/taskOrchestrator.js";
import {
  resumeV02BFourRoleTask,
  runV02BFourRoleTask,
  type V02BDesignReport,
  type V02BDeveloperReport,
  type V02BFourRoleReport,
  type V02BReviewReport,
  type V02BRunResult,
} from "../src/v02bRunner.js";
import type { V02BSealedTestPlan, V02BVerificationReport } from "../src/v02bVerifier.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(CURRENT_DIR, "..", "..");
const CLI_JS = path.join(REPO_ROOT, "dist", "src", "cli.js");

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v02b-test-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function runCli(args: readonly string[]): Promise<{
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}> {
  const res = await executeProcess({
    executable: process.execPath,
    args: [CLI_JS, ...args],
    cwd: REPO_ROOT,
    timeoutMs: 30_000,
  });
  return {
    exitCode: res.summary.exitCode,
    stdout: res.stdout,
    stderr: res.stderr,
  };
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

describe("V02-B Offline Four-Role Loop, Controlled Rework & Evidence Binding", () => {
  it("Normal loop: Designer freezes AC-1..AC-4, Tester seals plan first, A fails AC-3, rework B re-verifies 4/4 and passes fresh-session Reviewer", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "v02b-normal.sqlite");

      const cliRes = await runCli([
        "task",
        "run",
        "--workflow-mode",
        "four_role_v02b",
        "--evidence-dir",
        evidenceDir,
        "--state-db",
        dbPath,
        "--json",
      ]);
      assert.equal(cliRes.exitCode, 0, `Expected exit 0, got stderr=${cliRes.stderr}\nstdout=${cliRes.stdout}`);

      const parsed = JSON.parse(cliRes.stdout) as V02BRunResult;
      assert.equal(parsed.paused, false);
      assert.ok(parsed.report !== null);
      const report: V02BFourRoleReport = parsed.report;

      // Explicit offline simulation markers (programmatic verifier is NOT a 5th Agent)
      assert.equal(report.workflowMode, "four_role_v02b");
      assert.equal(report.simulated, true);
      assert.equal(report.executionMode, "mock");
      assert.equal(report.verifierIsAgent, false);
      assert.equal(report.status, "passed");
      assert.equal(report.taskStatus, "ready_for_delivery");
      assert.equal(report.deliveryEligible, true);
      assert.equal(report.requestedIndependencePolicy, "independent_session");
      assert.equal(report.independence?.effectiveLevel, "independent_session_only");
      assert.equal(report.candidates.length, 2);

      // Candidate A (round 1): real AC-3 defect caught by programmatic verifier, rejected & unauthorized
      const candA = report.candidates[0]!;
      assert.equal(candA.round, 1);
      assert.equal(candA.status, "rejected");
      assert.equal(candA.verificationPassed, false);
      assert.deepEqual(candA.failedCriteria, ["AC-3"]);
      assert.equal(candA.reviewReportPath, null);
      assert.equal(candA.authorization.authorized, false);

      // Controlled rework handoff: ONLY failed criterion, minimal repro, expected, actual, evidence ref — NEVER test source code
      assert.ok(report.reworkHandoff !== null);
      assert.equal(report.reworkHandoff.previousCandidateId, candA.candidateId);
      assert.deepEqual(report.reworkHandoff.failedCriteria, ["AC-3"]);
      assert.equal(report.reworkHandoff.includesTestSourceCode, false);
      assert.equal(report.reworkHandoff.evidenceRefs.length, 1);
      assert.ok(!JSON.stringify(report.reworkHandoff).includes("independent-cases.mjs"));
      assert.ok(!JSON.stringify(report.reworkHandoff).includes("TC-AC3-clear-then-refresh-shows-all"));

      // Candidate B (round 2): re-runs ALL 4 required tests with same plan, passes fresh-session Reviewer
      const candB = report.candidates[1]!;
      assert.equal(candB.round, 2);
      assert.equal(candB.status, "verified");
      assert.equal(candB.verificationPassed, true);
      assert.match(candB.verificationTestsSummary ?? "", /^4\/4 passed/);
      assert.deepEqual(candB.failedCriteria, []);
      assert.ok(candB.reviewReportPath !== null);
      assert.equal(candB.authorization.authorized, true);
      assert.notEqual(candA.candidateDigest, candB.candidateDigest);

      // Per-criterion Reviewer verdict covers AC-1..AC-4
      assert.deepEqual(
        report.criteriaResults.map((c) => c.id),
        ["AC-1", "AC-2", "AC-3", "AC-4"],
      );
      assert.ok(report.criteriaResults.every((c) => c.status === "pass" && c.evidence.length > 0));

      // Reopen SQLite independently & inspect all disk artifacts to verify execution order and role isolation
      const store = new SqliteStateStore({ dbPath });
      try {
        const orch = new TaskOrchestrator(store, evidenceDir);
        const detail = orch.getTaskDetail(parsed.taskId);
        assert.ok(detail !== null);
        assert.equal(detail.task.status, "ready_for_delivery");
        assert.equal(detail.attempts.length, 7);
        assert.ok(detail.evidenceIntegrity.length >= 9);
        assert.ok(detail.evidenceIntegrity.every((c) => c.valid), "Every persisted evidence file must pass SHA-256 disk check");

        // Verify strict ordering: test_plan completed BEFORE develop:r1 started
        const tpCompletedEvt = detail.events.find(
          (e) => e.eventType === "attempt_completed" && e.payload["nodeType"] === "test_plan",
        );
        const dev1StartedEvt = detail.events.find(
          (e) => e.eventType === "attempt_started" && e.payload["nodeKey"] === "develop:req-v1:r1",
        );
        assert.ok(tpCompletedEvt !== undefined && dev1StartedEvt !== undefined);
        assert.ok(
          tpCompletedEvt.seq < dev1StartedEvt.seq,
          `Tester must seal test_plan (seq=${String(tpCompletedEvt.seq)}) BEFORE Developer round 1 starts (seq=${String(dev1StartedEvt.seq)})`,
        );

        // Verify verify:r1 and verify:r2 both used the EXACT SAME sealed verificationPlanVersion
        const verifyNodes = detail.nodes.filter((n) => n.nodeType === "verify");
        assert.equal(verifyNodes.length, 2);
        assert.equal(verifyNodes[0]!.verificationPlanVersion, report.verificationPlanVersion);
        assert.equal(verifyNodes[1]!.verificationPlanVersion, report.verificationPlanVersion);

        // Verify verify:r1 has fan-in dependencies on BOTH develop:r1 and test_plan:r1
        const verify1Deps = detail.dependencies.filter((d) => d.nodeId === verifyNodes[0]!.nodeId);
        assert.deepEqual(
          verify1Deps.map((d) => d.dependencyType).sort(),
          ["candidate", "test_plan"],
        );

        // Verify all 4 roles used distinct session IDs & isolation proofs on disk
        const designJson = JSON.parse(
          await readFile(path.join(evidenceDir, report.designReportPath!), "utf8"),
        ) as V02BDesignReport;
        const testPlanJson = JSON.parse(
          await readFile(path.join(evidenceDir, report.testPlanPath!), "utf8"),
        ) as V02BSealedTestPlan;
        const devAJson = JSON.parse(
          await readFile(path.join(evidenceDir, candA.developerReportPath), "utf8"),
        ) as V02BDeveloperReport;
        const devBJson = JSON.parse(
          await readFile(path.join(evidenceDir, candB.developerReportPath), "utf8"),
        ) as V02BDeveloperReport;
        const verAJson = JSON.parse(
          await readFile(path.join(evidenceDir, candA.verificationReportPath!), "utf8"),
        ) as V02BVerificationReport;
        const verBJson = JSON.parse(
          await readFile(path.join(evidenceDir, candB.verificationReportPath!), "utf8"),
        ) as V02BVerificationReport;
        const revBJson = JSON.parse(
          await readFile(path.join(evidenceDir, candB.reviewReportPath!), "utf8"),
        ) as V02BReviewReport;

        assert.equal(verAJson.verifierIsAgent, false);
        assert.equal(verAJson.passed, false);
        assert.equal(verAJson.totalTests, 4);
        assert.equal(verAJson.failedTests, 1);
        assert.equal(verBJson.verifierIsAgent, false);
        assert.equal(verBJson.passed, true);
        assert.equal(verBJson.totalTests, 4);
        assert.equal(verBJson.passedTests, 4);
        assert.equal(verBJson.protectedPathsUntouched, true);

        const sessions = [
          designJson.designerSessionId,
          testPlanJson.testerSessionId,
          devAJson.developerSessionId,
          devBJson.developerSessionId,
          revBJson.reviewerSessionId,
        ];
        assert.equal(new Set(sessions).size, 5, "Every role invocation must use a distinct session ID");
        assert.equal(testPlanJson.isolationProof.readBusinessImplementation, false);
        assert.equal(testPlanJson.isolationProof.modifiedBusinessCode, false);
        assert.equal(devAJson.receivedReworkHandoff, null);
        assert.equal(devAJson.isolationProof.readTestSourceCode, false);
        assert.equal(devBJson.receivedReworkHandoff?.includesTestSourceCode, false);
        assert.equal(revBJson.isolationProof.freshSession, true);
        assert.equal(revBJson.protectedPathsVerifiedUntouched, true);

        // Verify CLI task show & task inspect explain the completed task without chat logs
        const showRes = await runCli(["task", "show", parsed.taskId, "--state-db", dbPath]);
        assert.equal(showRes.exitCode, 0, showRes.stderr);
        assert.match(showRes.stdout, /ready_for_delivery/);
        assert.match(showRes.stdout, /test_plan:req-v1:r1/);
        assert.match(showRes.stdout, /develop:req-v1:r2/);
      } finally {
        store.close();
      }

      // Verify demo-v02b CLI command runs cleanly in temp dir and exits 0
      const demoRes = await runCli(["task", "demo-v02b", "--json"]);
      assert.equal(demoRes.exitCode, 0, demoRes.stderr);
      const demoSummary = JSON.parse(demoRes.stdout) as {
        evidenceDir: string;
        reopenedVerification: { candidateAAuthorized: boolean; candidateBAuthorized: boolean; allEvidenceIntegrityValid: boolean };
      };
      assert.equal(demoSummary.reopenedVerification.candidateAAuthorized, false);
      assert.equal(demoSummary.reopenedVerification.candidateBAuthorized, true);
      assert.equal(demoSummary.reopenedVerification.allEvidenceIntegrityValid, true);
      await rm(demoSummary.evidenceDir, { recursive: true, force: true });
    });
  });

  it("Mismatch counterexamples: real passing report from another candidate or outer-label-only tampering is rejected for B", async () => {
    await withTempDir(async (tmpDir) => {
      // 1. Produce a REAL offline passing verification_report + review_report from Task 1 (Candidate B1)
      const donorDir = path.join(tmpDir, "donor-runs");
      const donorDb = path.join(tmpDir, "donor.sqlite");
      const donorRes = await runV02BFourRoleTask({
        evidenceBaseDir: donorDir,
        stateDbPath: donorDb,
      });
      assert.equal(donorRes.report?.status, "passed");
      const donorCandB = donorRes.report!.candidates[1]!;
      assert.ok(donorCandB.verificationReportPath !== null);
      assert.ok(donorCandB.reviewReportPath !== null);

      // 2. Run Task 2 up to round 2 develop completed (Candidate B2 sealed, verify:r2 ready — NOT yet verified)
      const targetDir = path.join(tmpDir, "target-runs");
      const targetDb = path.join(tmpDir, "target.sqlite");
      const targetPaused = await runV02BFourRoleTask({
        evidenceBaseDir: targetDir,
        stateDbPath: targetDb,
        maxStagesToExecute: 5, // design, test_plan, dev r1 (A), verify r1 (fail), dev r2 (B2)
      });
      assert.equal(targetPaused.paused, true);

      const store = new SqliteStateStore({ dbPath: targetDb });
      try {
        const orch = new TaskOrchestrator(store, targetDir);
        const detail = orch.getTaskDetail(targetPaused.taskId)!;
        const candB2 = detail.candidates.find((c) => c.round === 2)!;
        const verifyNodeB2 = detail.nodes.find((n) => n.nodeType === "verify" && n.round === 2 && n.status === "ready")!;
        assert.ok(candB2 !== undefined && verifyNodeB2 !== undefined);
        assert.notEqual(candB2.candidateDigest, donorCandB.candidateDigest);

        const lease = orch.acquireWorkspaceLease({
          workspaceKey: detail.task.workspaceKey,
          taskId: targetPaused.taskId,
          reason: "counterexample test",
        });
        assert.equal(lease.acquired, true);
        const leaseToken = lease.acquired ? lease.lease.leaseToken : "";

        const startVer = orch.startNodeAttempt({
          taskId: targetPaused.taskId,
          nodeId: verifyNodeB2.nodeId,
          executorKind: "programmatic_verifier",
          executionMode: "programmatic",
          workspaceLeaseToken: leaseToken,
        });
        assert.equal(startVer.started, true);
        if (!startVer.started) return;

        // Attack A: Copy Donor B1's REAL passing verification_report verbatim and submit for Target B2
        const forgedDir = path.join(targetDir, "forged-donor-verify");
        await mkdir(forgedDir, { recursive: true });
        const forgedVerAbs = path.join(forgedDir, "report.json");
        await copyFile(path.join(donorDir, donorCandB.verificationReportPath!), forgedVerAbs);
        const forgedVerRaw = await readFile(forgedVerAbs, "utf8");
        const forgedVerRel = "forged-donor-verify/report.json";

        const submitVerbatim = orch.submitAttemptCompletion({
          eventId: "evt-forged-verbatim-1",
          taskId: targetPaused.taskId,
          requirementVersion: 1,
          nodeId: verifyNodeB2.nodeId,
          round: 2,
          attemptId: startVer.attempt.attemptId,
          attemptNo: startVer.attempt.attemptNo,
          leaseToken: startVer.attempt.leaseToken,
          workspaceLeaseToken: leaseToken,
          outcome: "completed",
          artifactSealed: true,
          telemetry: { exitConfirmed: true },
          evidences: [
            {
              evidenceType: "verification_report",
              filePath: forgedVerRel,
              contentSha256: sha256Text(forgedVerRaw),
              candidateId: candB2.candidateId,
              candidateDigest: candB2.candidateDigest,
              requirementVersion: 1,
              verificationPlanVersion: verifyNodeB2.verificationPlanVersion,
            },
          ],
          verificationOutcome: {
            candidateId: candB2.candidateId,
            candidateDigest: candB2.candidateDigest,
            verificationPlanVersion: verifyNodeB2.verificationPlanVersion!,
            passed: true,
          },
        });
        assert.equal(submitVerbatim.accepted, false, "Verbatim donor pass report MUST be rejected for Candidate B2");
        assert.equal(submitVerbatim.processingResult, "rejected_evidence_invalid");
        assert.equal(submitVerbatim.failureCode, "candidate_evidence_mismatch");

        // Attack B: Tamper ONLY outer labels (candidateId + candidateDigest) in copied report, leaving Donor's diffSha256/developerRunId
        const parsedDonorVer = JSON.parse(forgedVerRaw) as Record<string, unknown>;
        const labelTamperedVer = {
          ...parsedDonorVer,
          taskId: targetPaused.taskId,
          candidateId: candB2.candidateId,
          candidateDigest: candB2.candidateDigest,
          verificationPlanVersion: verifyNodeB2.verificationPlanVersion,
        };
        const labelTamperedRel = "forged-donor-verify/label-tampered.json";
        const labelTamperedText = `${JSON.stringify(labelTamperedVer, null, 2)}\n`;
        await writeFile(path.join(forgedDir, "label-tampered.json"), labelTamperedText, "utf8");

        const submitLabelTampered = orch.submitAttemptCompletion({
          eventId: "evt-forged-label-2",
          taskId: targetPaused.taskId,
          requirementVersion: 1,
          nodeId: verifyNodeB2.nodeId,
          round: 2,
          attemptId: startVer.attempt.attemptId,
          attemptNo: startVer.attempt.attemptNo,
          leaseToken: startVer.attempt.leaseToken,
          workspaceLeaseToken: leaseToken,
          outcome: "completed",
          artifactSealed: true,
          telemetry: { exitConfirmed: true },
          evidences: [
            {
              evidenceType: "verification_report",
              filePath: labelTamperedRel,
              contentSha256: sha256Text(labelTamperedText),
              candidateId: candB2.candidateId,
              candidateDigest: candB2.candidateDigest,
              requirementVersion: 1,
              verificationPlanVersion: verifyNodeB2.verificationPlanVersion,
            },
          ],
          verificationOutcome: {
            candidateId: candB2.candidateId,
            candidateDigest: candB2.candidateDigest,
            verificationPlanVersion: verifyNodeB2.verificationPlanVersion!,
            passed: true,
          },
        });
        assert.equal(
          submitLabelTampered.accepted,
          false,
          "Tampering only outer candidateId/candidateDigest labels on donor report MUST be rejected",
        );
        assert.equal(submitLabelTampered.processingResult, "rejected_evidence_invalid");

        // Attack C: Directly attach Donor B1's real passing verification + review reports under Candidate B2's DB metadata labels
        const forgedRevRel = "forged-donor-verify/review-donor.json";
        await copyFile(path.join(donorDir, donorCandB.reviewReportPath!), path.join(forgedDir, "review-donor.json"));
        const forgedRevRaw = await readFile(path.join(forgedDir, "review-donor.json"), "utf8");

        orch.recordTaskEvidence(targetPaused.taskId, {
          evidenceType: "verification_report",
          filePath: forgedVerRel,
          contentSha256: sha256Text(forgedVerRaw),
          candidateId: candB2.candidateId,
          candidateDigest: candB2.candidateDigest,
          requirementVersion: 1,
          verificationPlanVersion: verifyNodeB2.verificationPlanVersion,
        });
        orch.recordTaskEvidence(targetPaused.taskId, {
          evidenceType: "review_report",
          filePath: forgedRevRel,
          contentSha256: sha256Text(forgedRevRaw),
          candidateId: candB2.candidateId,
          candidateDigest: candB2.candidateDigest,
          requirementVersion: 1,
          verificationPlanVersion: verifyNodeB2.verificationPlanVersion,
        });

        const authB2 = orch.verifyCandidateAuthorization(targetPaused.taskId, candB2.candidateId, {
          requireVerificationAndReview: true,
        });
        assert.equal(authB2.authorized, false, "Re-labeled donor pass reports MUST NOT authorize Candidate B2");

        orch.releaseWorkspaceLease(detail.task.workspaceKey, leaseToken, targetPaused.taskId);
      } finally {
        store.close();
      }
    });
  });

  it("Reliable handoff: replaying A's failure event never duplicates round 2, and close/reopen DB resume produces & reviews exactly one B", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "v02b-handoff.sqlite");

      // Phase 1: Stop right after verify:r1 fails Candidate A and enqueues develop:req-v1:r2 (4 stages)
      const phase1 = await runV02BFourRoleTask({
        taskId: "task-v02b-resume-check",
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        maxStagesToExecute: 4,
      });
      assert.equal(phase1.paused, true);
      assert.equal(phase1.report, null);

      // Phase 2: Reopen SQLite and replay A's failure event (same eventId AND different eventId)
      const replayStore = new SqliteStateStore({ dbPath });
      try {
        const orch = new TaskOrchestrator(replayStore, evidenceDir);
        const detail = orch.getTaskDetail("task-v02b-resume-check")!;
        const candA = detail.candidates.find((c) => c.round === 1)!;
        assert.equal(candA.status, "rejected");
        const r2DevNodesBefore = detail.nodes.filter((n) => n.nodeType === "develop" && n.round === 2);
        assert.equal(r2DevNodesBefore.length, 1);
        assert.equal(r2DevNodesBefore[0]!.status, "ready");

        const r1VerifyApplied = detail.events.find(
          (e) =>
            e.eventType === "attempt_completed" &&
            e.processingResult === "applied" &&
            e.round === 1 &&
            e.payload["nodeType"] === "verify",
        )!;
        assert.ok(r1VerifyApplied !== undefined);

        // Replay #1: exact same eventId -> duplicate_event_id
        const dupSameId = orch.submitAttemptCompletion({
          eventId: r1VerifyApplied.eventId,
          taskId: "task-v02b-resume-check",
          requirementVersion: 1,
          nodeId: r1VerifyApplied.nodeId!,
          round: 1,
          attemptId: r1VerifyApplied.attemptId!,
          attemptNo: r1VerifyApplied.attemptNo ?? 1,
          leaseToken: r1VerifyApplied.leaseToken ?? "replayed",
          outcome: "completed",
        });
        assert.equal(dupSameId.accepted, false);
        assert.equal(dupSameId.failureCode, "duplicate_event_id");

        // Replay #2: new eventId for the same business completion result -> duplicate_business_completion
        const dupDiffId = orch.submitAttemptCompletion({
          eventId: "evt-replayed-verify-a-different-id",
          taskId: "task-v02b-resume-check",
          requirementVersion: 1,
          nodeId: r1VerifyApplied.nodeId!,
          round: 1,
          attemptId: r1VerifyApplied.attemptId!,
          attemptNo: r1VerifyApplied.attemptNo ?? 1,
          leaseToken: r1VerifyApplied.leaseToken ?? "replayed",
          outcome: "completed",
          ...(r1VerifyApplied.businessDedupKey !== null
            ? { businessCompletionKey: r1VerifyApplied.businessDedupKey }
            : {}),
        });
        assert.equal(dupDiffId.accepted, false);
        assert.equal(dupDiffId.failureCode, "duplicate_business_completion");

        const r2DevNodesAfterReplay = replayStore
          .listNodes("task-v02b-resume-check")
          .filter((n) => n.nodeType === "develop" && n.round === 2);
        assert.equal(r2DevNodesAfterReplay.length, 1, "Replaying A's failure event must NOT duplicate round 2 develop");
      } finally {
        replayStore.close();
      }

      // Phase 3: Inspect via CLI, then resume via CLI after closing & reopening SQLite
      const inspectRes = await runCli([
        "task",
        "inspect",
        "task-v02b-resume-check",
        "--state-db",
        dbPath,
        "--json",
      ]);
      assert.equal(inspectRes.exitCode, 0, inspectRes.stderr);
      const inspection = JSON.parse(inspectRes.stdout) as { verdict: string; canResume: boolean };
      assert.equal(inspection.verdict, "resumable");
      assert.equal(inspection.canResume, true);

      const resumeRes = await runCli([
        "task",
        "resume",
        "task-v02b-resume-check",
        "--state-db",
        dbPath,
        "--json",
      ]);
      assert.equal(resumeRes.exitCode, 0, `${resumeRes.stderr}\n${resumeRes.stdout}`);
      const resumedParsed = JSON.parse(resumeRes.stdout) as V02BRunResult;
      assert.equal(resumedParsed.resumed, true);
      assert.equal(resumedParsed.paused, false);
      assert.equal(resumedParsed.report?.status, "passed");
      assert.equal(resumedParsed.report?.deliveryEligible, true);
      assert.equal(resumedParsed.report?.candidates.length, 2);
      assert.equal(resumedParsed.report?.candidates[1]!.authorization.authorized, true);

      // Verify exactly ONE Candidate B was created and reviewed across the restart boundary
      const finalStore = new SqliteStateStore({ dbPath });
      try {
        const detail = new TaskOrchestrator(finalStore, evidenceDir).getTaskDetail("task-v02b-resume-check")!;
        assert.equal(detail.candidates.filter((c) => c.round === 2).length, 1);
        assert.equal(detail.attempts.filter((a) => a.role === "developer" && a.round === 2).length, 1);
        assert.equal(detail.attempts.filter((a) => a.role === "reviewer" && a.round === 2).length, 1);
        assert.equal(detail.attempts.filter((a) => a.role === "designer").length, 1, "Must not re-run designer on resume");
        assert.equal(detail.attempts.filter((a) => a.role === "tester").length, 1, "Must not re-run tester on resume");

        // Verify round 2 developer reconstructed minimal rework handoff from disk after restart
        const candB = detail.candidates.find((c) => c.round === 2)!;
        const devB = JSON.parse(await readFile(path.join(evidenceDir, candB.reportPath), "utf8")) as V02BDeveloperReport;
        assert.deepEqual(devB.receivedReworkHandoff?.failedCriteria, ["AC-3"]);
        assert.equal(devB.receivedReworkHandoff?.includesTestSourceCode, false);
      } finally {
        finalStore.close();
      }
    });
  });

  it("Failure boundaries: zero assertions, verifier exception, insufficient reviewer evidence, and B still failing (no round 3) all block delivery", async () => {
    await withTempDir(async (tmpDir) => {
      // 1. Zero assertions (exit 0 with 0 tests must NEVER pass)
      const zeroDir = path.join(tmpDir, "zero-runs");
      const zeroDb = path.join(tmpDir, "zero.sqlite");
      const zeroRes = await runV02BFourRoleTask({
        evidenceBaseDir: zeroDir,
        stateDbPath: zeroDb,
        faults: { simulateZeroTestsOnRound: 1 },
      });
      assert.equal(zeroRes.report?.status, "failed");
      assert.equal(zeroRes.report?.failureCode, "zero_tests");
      assert.equal(zeroRes.report?.deliveryEligible, false);
      assert.equal(zeroRes.report?.candidates.length, 1);
      assert.equal(zeroRes.report?.candidates[0]!.authorization.authorized, false);

      // 2. Verifier runtime exception on round 2 must fail cleanly without review or round 3
      const errDir = path.join(tmpDir, "verr-runs");
      const errDb = path.join(tmpDir, "verr.sqlite");
      const errRes = await runV02BFourRoleTask({
        evidenceBaseDir: errDir,
        stateDbPath: errDb,
        faults: { simulateVerifierErrorOnRound: 2 },
      });
      assert.equal(errRes.report?.status, "failed");
      assert.equal(errRes.report?.failureCode, "verifier_error");
      assert.equal(errRes.report?.deliveryEligible, false);
      assert.equal(errRes.detail?.nodes.filter((n) => n.round >= 3).length, 0);
      assert.equal(errRes.detail?.attempts.filter((a) => a.role === "reviewer").length, 0);

      // 3. Programmatic tests pass 4/4, but Reviewer flags insufficient evidence -> MUST NOT pass
      const revInsuffDir = path.join(tmpDir, "rev-insuff-runs");
      const revInsuffDb = path.join(tmpDir, "rev-insuff.sqlite");
      const revInsuffRes = await runV02BFourRoleTask({
        evidenceBaseDir: revInsuffDir,
        stateDbPath: revInsuffDb,
        faults: { reviewerFaultMode: "insufficient_evidence" },
      });
      assert.equal(revInsuffRes.report?.status, "failed");
      assert.equal(revInsuffRes.report?.deliveryEligible, false);
      assert.equal(revInsuffRes.report?.taskStatus, "failed");
      assert.equal(revInsuffRes.report?.candidates[1]!.verificationPassed, true, "Programmatic tests passed 4/4");
      assert.equal(revInsuffRes.report?.candidates[1]!.authorization.authorized, false, "Insufficient reviewer evidence MUST block authorization");
      assert.equal(
        revInsuffRes.report?.criteriaResults.find((c) => c.id === "AC-3")?.status,
        "insufficient_evidence",
      );

      // 4. Reviewer reusing Developer session -> blocked by independence check
      const sameSessDir = path.join(tmpDir, "same-sess-runs");
      const sameSessDb = path.join(tmpDir, "same-sess.sqlite");
      const sameSessRes = await runV02BFourRoleTask({
        evidenceBaseDir: sameSessDir,
        stateDbPath: sameSessDb,
        faults: { reviewerFaultMode: "reuse_developer_session" },
      });
      assert.equal(sameSessRes.report?.status, "blocked");
      assert.equal(sameSessRes.report?.deliveryEligible, false);
      assert.equal(sameSessRes.report?.independence?.differentSessions, false);
      assert.equal(sameSessRes.report?.candidates[1]!.authorization.authorized, false);

      // 5. Candidate B still fails AC-3 on round 2 -> stops cleanly with NO 3rd round
      const bFailDir = path.join(tmpDir, "bfail-runs");
      const bFailDb = path.join(tmpDir, "bfail.sqlite");
      const bFailRes = await runV02BFourRoleTask({
        evidenceBaseDir: bFailDir,
        stateDbPath: bFailDb,
        faults: { candidateBMode: "still_buggy_ac3" },
      });
      assert.equal(bFailRes.report?.status, "failed");
      assert.equal(bFailRes.report?.taskStatus, "failed");
      assert.equal(bFailRes.report?.failureCode, "assertion_failed");
      assert.equal(bFailRes.report?.deliveryEligible, false);
      assert.equal(bFailRes.report?.candidates.length, 2);
      assert.equal(bFailRes.report?.candidates[0]!.status, "rejected");
      assert.equal(bFailRes.report?.candidates[1]!.status, "rejected");
      assert.deepEqual(bFailRes.report?.candidates[1]!.failedCriteria, ["AC-3"]);
      assert.equal(bFailRes.detail?.nodes.filter((n) => n.round >= 3).length, 0, "Must NOT enter a 3rd rework round");
      assert.equal(bFailRes.detail?.attempts.filter((a) => a.role === "reviewer").length, 0);
    });
  });

  it("Policy & safety boundaries: strict_cross_model never downgrades for Mock, --repo rejected, cancel revokes auth, lease blocks concurrency, original fixture intact", async () => {
    await withTempDir(async (tmpDir) => {
      // 1. strict_cross_model on Mock MUST NOT auto-downgrade
      const strictDir = path.join(tmpDir, "strict-runs");
      const strictDb = path.join(tmpDir, "strict.sqlite");
      const strictCli = await runCli([
        "task",
        "run",
        "--workflow-mode",
        "four_role_v02b",
        "--independence-policy",
        "strict_cross_model",
        "--evidence-dir",
        strictDir,
        "--state-db",
        strictDb,
        "--json",
      ]);
      assert.notEqual(strictCli.exitCode, 0, "Mock run under strict_cross_model MUST NOT exit 0");
      const strictParsed = JSON.parse(strictCli.stdout) as V02BRunResult;
      assert.equal(strictParsed.report?.status, "blocked");
      assert.equal(strictParsed.report?.failureCode, "cross_model_unverified");
      assert.equal(strictParsed.report?.deliveryEligible, false);
      assert.equal(strictParsed.report?.independence?.passed, false);
      assert.equal(strictParsed.report?.independence?.autoDowngraded, false);
      assert.equal(strictParsed.report?.candidates[1]!.authorization.authorized, false);

      // 2. Real repository path (--repo .) rejected cleanly without creating tasks
      const repoDir = path.join(tmpDir, "repo-runs");
      const repoDb = path.join(tmpDir, "repo.sqlite");
      const repoCli = await runCli([
        "task",
        "run",
        "--workflow-mode",
        "four_role_v02b",
        "--repo",
        ".",
        "--evidence-dir",
        repoDir,
        "--state-db",
        repoDb,
        "--json",
      ]);
      assert.notEqual(repoCli.exitCode, 0);
      const repoParsed = JSON.parse(repoCli.stdout) as V02BRunResult;
      assert.equal(repoParsed.report?.failureCode, "real_repo_rejected");
      if (existsSync(repoDb)) {
        const st = new SqliteStateStore({ dbPath: repoDb });
        try {
          assert.equal(st.listTasks().length, 0);
        } finally {
          st.close();
        }
      }

      // 3. Cancellation revokes Candidate B authorization while preserving historical evidence, and lease blocks concurrent writer
      const safeDir = path.join(tmpDir, "safe-runs");
      const safeDb = path.join(tmpDir, "safe.sqlite");
      const okRun = await runV02BFourRoleTask({
        taskId: "task-v02b-cancel-check",
        workspaceKey: "ws-v02b-lock",
        evidenceBaseDir: safeDir,
        stateDbPath: safeDb,
      });
      assert.equal(okRun.report?.deliveryEligible, true);
      const candBId = okRun.report!.candidates[1]!.candidateId;

      const st = new SqliteStateStore({ dbPath: safeDb });
      try {
        const orch = new TaskOrchestrator(st, safeDir);
        // Verify workspace lease contention blocks second V02-B writer
        const heldLease = orch.acquireWorkspaceLease({
          workspaceKey: "ws-v02b-lock",
          taskId: "task-v02b-cancel-check",
          reason: "simulated active writer",
        });
        assert.equal(heldLease.acquired, true);
        const blockedSecond = await runV02BFourRoleTask({
          workspaceKey: "ws-v02b-lock",
          evidenceBaseDir: safeDir,
          stateDbPath: safeDb,
        });
        assert.equal(blockedSecond.report?.status, "blocked");
        assert.equal(blockedSecond.report?.failureCode, "writer_busy");
        if (heldLease.acquired) {
          orch.releaseWorkspaceLease("ws-v02b-lock", heldLease.lease.leaseToken, "task-v02b-cancel-check");
        }

        // Verify cancelling revokes Candidate B authorization while keeping all evidence intact
        const evCountBefore = st.listEvidences("task-v02b-cancel-check").length;
        const cancelRes = orch.cancelTask("task-v02b-cancel-check", "User revoked local delivery.");
        assert.equal(cancelRes.cancelled, true);
        assert.equal(cancelRes.preservedEvidenceCount, evCountBefore);
        const authAfterCancel = orch.verifyCandidateAuthorization("task-v02b-cancel-check", candBId, {
          requireVerificationAndReview: true,
        });
        assert.equal(authAfterCancel.authorized, false);
        assert.equal(authAfterCancel.failureCode, "task_cancelled");
      } finally {
        st.close();
      }

      // 4. Resume on non-existent task fails cleanly without creating DB/state
      const missingDb = path.join(tmpDir, "missing.sqlite");
      await assert.rejects(
        () =>
          resumeV02BFourRoleTask({
            taskId: "task-does-not-exist",
            evidenceBaseDir: path.join(tmpDir, "missing-runs"),
            stateDbPath: missingDb,
          }),
        /Task not found/,
      );
      assert.equal(existsSync(missingDb), false);

      // 5. Verify original removeEmptyTags fixture was NOT replaced
      const origPreview = getDisposableFixturePreview();
      assert.deepEqual(origPreview.allowedPaths, ["src/tags.mjs"]);
      assert.match(origPreview.taskPrompt, /removeEmptyTags/);
    });
  });

  it("Sealed test-plan integrity: tampering with independent-cases.mjs on disk before verify fails cleanly instead of trusting weakened tests", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "tamper-plan.sqlite");

      // Pause right after design + test_plan + develop:r1 (before verify:r1 runs)
      const paused = await runV02BFourRoleTask({
        taskId: "task-v02b-tamper-plan",
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        maxStagesToExecute: 3,
      });
      assert.equal(paused.paused, true);
      const tpEv = paused.detail?.evidences.find((e) => e.evidenceType === "test_plan");
      assert.ok(tpEv !== undefined);
      const planJson = JSON.parse(
        await readFile(path.join(evidenceDir, tpEv.filePath), "utf8"),
      ) as V02BSealedTestPlan;

      // Tamper independent-cases.mjs to forge a fake 4/4 pass
      await writeFile(
        path.join(evidenceDir, planJson.casesScriptPath),
        "process.stdout.write(JSON.stringify({totalTests:4,passedTests:4,failedTests:0,cases:[]}));process.exit(0);\n",
        "utf8",
      );

      const resumed = await resumeV02BFourRoleTask({
        taskId: "task-v02b-tamper-plan",
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
      });
      assert.equal(resumed.report?.status, "failed");
      assert.equal(resumed.report?.failureCode, "candidate_evidence_mismatch");
      assert.equal(resumed.report?.deliveryEligible, false);
      assert.equal(resumed.report?.candidates[0]!.authorization.authorized, false);
    });
  });
});
