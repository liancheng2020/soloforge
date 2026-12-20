import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { executeProcess } from "../src/processExecutor.js";
import { CURRENT_CANDIDATE_DIGEST_VERSION } from "../src/reviewRunner.js";
import { SqliteStateStore } from "../src/stateStore.js";
import type { ExecutionAttemptRecord, ExecutionNodeRecord } from "../src/stateTypes.js";
import { TaskOrchestrator } from "../src/taskOrchestrator.js";
import {
  resumeV02BFourRoleTask,
  runV02BFourRoleTask,
  type V02BFaultOptions,
  type V02BFourRoleReport,
  type V02BRunResult,
} from "../src/v02bRunner.js";
import {
  runV02BProgrammaticVerification,
  type V02BSealedTestPlan,
} from "../src/v02bVerifier.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(CURRENT_DIR, "..", "..");
const CLI_JS = path.join(REPO_ROOT, "dist", "src", "cli.js");

type ExtendedFaults = V02BFaultOptions & {
  readonly afterNodeStart?: (
    node: ExecutionNodeRecord,
    attempt: ExecutionAttemptRecord,
  ) => Promise<void> | void;
  readonly reviewerCleanReplayFault?: "cancelled" | "failed" | "unconfirmed_exit";
};

type VerificationParamsWithBinding = Parameters<typeof runV02BProgrammaticVerification>[0] & {
  readonly nodeId: string;
  readonly attemptId: string;
};

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v02b-rework-"));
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

function passingCase(caseId: string, criterionId: string): Record<string, unknown> {
  return {
    caseId,
    criterionId,
    name: `${criterionId} synthetic case`,
    passed: true,
    minimalRepro: `repro ${caseId}`,
    expected: `expected ${criterionId}`,
    actual: `actual ${criterionId}`,
    message: null,
  };
}

function failingCase(caseId: string, criterionId: string): Record<string, unknown> {
  return {
    ...passingCase(caseId, criterionId),
    passed: false,
    message: `synthetic failure ${criterionId}`,
  };
}

describe("V02-B Independent Acceptance Rework (5 P1 + 3 P2)", () => {
  it("P1-1: ordinary recordTaskEvidence rows from an unexecuted candidate cannot authorize delivery", async () => {
    await withTempDir(async (tmpDir) => {
      const donorDir = path.join(tmpDir, "donor-runs");
      const donorDb = path.join(tmpDir, "donor.sqlite");
      const donor = await runV02BFourRoleTask({
        evidenceBaseDir: donorDir,
        stateDbPath: donorDb,
      });
      assert.equal(donor.report?.status, "passed");
      const donorCandB = donor.report!.candidates[1]!;
      const donorReview = JSON.parse(
        await readFile(path.join(donorDir, donorCandB.reviewReportPath!), "utf8"),
      ) as Record<string, unknown>;

      const targetDir = path.join(tmpDir, "target-runs");
      const targetDb = path.join(tmpDir, "target.sqlite");
      const paused = await runV02BFourRoleTask({
        taskId: "task-v02b-auth-substitution",
        evidenceBaseDir: targetDir,
        stateDbPath: targetDb,
        maxStagesToExecute: 5,
      });
      assert.equal(paused.paused, true);
      const targetDetail = paused.detail!;
      const candB = targetDetail.candidates.find((c) => c.round === 2)!;
      const verifyNode = targetDetail.nodes.find((n) => n.nodeType === "verify" && n.round === 2)!;
      const testPlanEv = targetDetail.evidences.find((e) => e.evidenceType === "test_plan")!;

      // Produce a real, content-valid 4/4 report for B2 WITHOUT executing verify:r2.
      const generatedParams: VerificationParamsWithBinding = {
        verifyId: "verify-auth-substitute",
        taskId: paused.taskId,
        candidate: candB,
        evidenceBaseDir: targetDir,
        testPlanRelPath: testPlanEv.filePath,
        expectedPlanSha256: testPlanEv.contentSha256,
        timeoutMs: 5_000,
        nodeId: verifyNode.nodeId,
        attemptId: "att-never-executed",
      };
      const generated = await runV02BProgrammaticVerification(generatedParams);
      assert.equal(generated.report.passed, true);

      const forgedReview: Record<string, unknown> = {
        ...donorReview,
        taskId: paused.taskId,
        reviewerSessionId: "sess-forged-reviewer-never-started",
        verificationReportPath: generated.reportRelPath,
        verificationPlanVersion: verifyNode.verificationPlanVersion,
        candidateId: candB.candidateId,
        candidateDigest: candB.candidateDigest,
        candidateDigestVersion: CURRENT_CANDIDATE_DIGEST_VERSION,
        diffSha256: candB.diffSha256,
        snapshotSha256: candB.snapshotSha256,
        developerRunId: candB.sourceRunId,
        developerSessionId: `sess-dev-r2-${candB.candidateId}`,
        round: 2,
        requirementVersion: 1,
        nodeId: "node-review-never-dispatched",
        attemptId: "att-review-never-executed",
      };
      const forgedReviewDir = path.join(targetDir, "forged-auth-review");
      await mkdir(forgedReviewDir, { recursive: true });
      const forgedReviewRel = "forged-auth-review/report.json";
      const forgedReviewText = `${JSON.stringify(forgedReview, null, 2)}\n`;
      await writeFile(path.join(targetDir, forgedReviewRel), forgedReviewText, "utf8");

      const store = new SqliteStateStore({ dbPath: targetDb });
      try {
        const orch = new TaskOrchestrator(store, targetDir);
        orch.recordTaskEvidence(paused.taskId, {
          evidenceType: "verification_report",
          filePath: generated.reportRelPath,
          contentSha256: generated.reportSha256,
          candidateId: candB.candidateId,
          candidateDigest: candB.candidateDigest,
          requirementVersion: 1,
          verificationPlanVersion: verifyNode.verificationPlanVersion,
        });
        orch.recordTaskEvidence(paused.taskId, {
          evidenceType: "review_report",
          filePath: forgedReviewRel,
          contentSha256: sha256Text(forgedReviewText),
          candidateId: candB.candidateId,
          candidateDigest: candB.candidateDigest,
          requirementVersion: 1,
          verificationPlanVersion: verifyNode.verificationPlanVersion,
        });

        const beforeAuth = orch.getTaskDetail(paused.taskId)!;
        assert.equal(beforeAuth.task.status, "running");
        assert.equal(beforeAuth.candidates.find((c) => c.candidateId === candB.candidateId)?.status, "sealed");
        assert.equal(beforeAuth.nodes.find((n) => n.nodeId === verifyNode.nodeId)?.status, "ready");
        assert.equal(beforeAuth.nodes.some((n) => n.nodeType === "review" && n.round === 2), false);

        const auth = orch.verifyCandidateAuthorization(paused.taskId, candB.candidateId, {
          requireVerificationAndReview: true,
        });
        assert.equal(auth.authorized, false, "No verify/review execution occurred; ordinary evidence rows must not authorize");
      } finally {
        store.close();
      }
    });
  });

  it("P1-1: V02-B completion rejects legacy loose verification and review report formats", async () => {
    await withTempDir(async (tmpDir) => {
      // Loose verification report accepted by the legacy validator.
      const verDir = path.join(tmpDir, "loose-ver-runs");
      const verDb = path.join(tmpDir, "loose-ver.sqlite");
      const verPaused = await runV02BFourRoleTask({
        taskId: "task-v02b-loose-ver",
        evidenceBaseDir: verDir,
        stateDbPath: verDb,
        maxStagesToExecute: 5,
      });
      const verDetail = verPaused.detail!;
      const verCand = verDetail.candidates.find((c) => c.round === 2)!;
      const verNode = verDetail.nodes.find((n) => n.nodeType === "verify" && n.round === 2)!;
      const looseVerification: Record<string, unknown> = {
        candidateId: verCand.candidateId,
        candidateDigest: verCand.candidateDigest,
        requirementVersion: 1,
        round: 2,
        developerRunId: verCand.sourceRunId,
        diffSha256: verCand.diffSha256,
        snapshotSha256: verCand.snapshotSha256,
        verificationPlanVersion: verNode.verificationPlanVersion,
        passed: true,
        status: "passed",
        totalTests: 4,
        passedTests: 4,
        failedTests: 0,
      };
      const looseVerRel = "loose-verification/report.json";
      await mkdir(path.join(verDir, "loose-verification"), { recursive: true });
      const looseVerText = `${JSON.stringify(looseVerification, null, 2)}\n`;
      await writeFile(path.join(verDir, looseVerRel), looseVerText, "utf8");
      const verStore = new SqliteStateStore({ dbPath: verDb });
      try {
        const orch = new TaskOrchestrator(verStore, verDir);
        const lease = orch.acquireWorkspaceLease({
          workspaceKey: verDetail.task.workspaceKey,
          taskId: verPaused.taskId,
          reason: "P1-1 loose verification counterexample",
        });
        assert.equal(lease.acquired, true);
        if (!lease.acquired) return;
        const started = orch.startNodeAttempt({
          taskId: verPaused.taskId,
          nodeId: verNode.nodeId,
          executorKind: "programmatic_verifier",
          executionMode: "programmatic",
          workspaceLeaseToken: lease.lease.leaseToken,
        });
        assert.equal(started.started, true);
        if (!started.started) return;
        const submit = orch.submitAttemptCompletion({
          eventId: "evt-loose-verification",
          taskId: verPaused.taskId,
          requirementVersion: 1,
          nodeId: verNode.nodeId,
          round: 2,
          attemptId: started.attempt.attemptId,
          attemptNo: started.attempt.attemptNo,
          leaseToken: started.attempt.leaseToken,
          workspaceLeaseToken: lease.lease.leaseToken,
          outcome: "completed",
          artifactSealed: true,
          telemetry: { exitConfirmed: true },
          evidences: [
            {
              evidenceType: "verification_report",
              filePath: looseVerRel,
              contentSha256: sha256Text(looseVerText),
              candidateId: verCand.candidateId,
              candidateDigest: verCand.candidateDigest,
              requirementVersion: 1,
              verificationPlanVersion: verNode.verificationPlanVersion,
            },
          ],
          verificationOutcome: {
            candidateId: verCand.candidateId,
            candidateDigest: verCand.candidateDigest,
            verificationPlanVersion: verNode.verificationPlanVersion!,
            passed: true,
          },
        });
        assert.equal(submit.accepted, false, "Legacy loose verification report must be rejected for V02-B");
        assert.equal(submit.processingResult, "rejected_evidence_invalid");
        orch.releaseWorkspaceLease(verDetail.task.workspaceKey, lease.lease.leaseToken, verPaused.taskId);
      } finally {
        verStore.close();
      }

      // Loose review report accepted by the legacy sparse-schema validator.
      const revDir = path.join(tmpDir, "loose-rev-runs");
      const revDb = path.join(tmpDir, "loose-rev.sqlite");
      const revPaused = await runV02BFourRoleTask({
        taskId: "task-v02b-loose-rev",
        evidenceBaseDir: revDir,
        stateDbPath: revDb,
        maxStagesToExecute: 6,
      });
      const revDetail = revPaused.detail!;
      const revCand = revDetail.candidates.find((c) => c.round === 2)!;
      const reviewNode = revDetail.nodes.find((n) => n.nodeType === "review" && n.round === 2)!;
      const frozenReq = revDetail.requirementVersions.find((r) => r.version === 1)!;
      const looseReview: Record<string, unknown> = {
        developerRunId: revCand.sourceRunId,
        candidateDigestVersion: CURRENT_CANDIDATE_DIGEST_VERSION,
        candidateDigest: revCand.candidateDigest,
        candidateId: revCand.candidateId,
        requirementVersion: 1,
        round: 2,
        diffSha256: revCand.diffSha256,
        snapshotSha256: revCand.snapshotSha256,
        frozenDesignId: frozenReq.sourceDesignId,
        frozenRequirementSummary: frozenReq.frozenRequirementSummary,
        verificationPlanVersion: reviewNode.verificationPlanVersion,
        deliveryEligible: true,
        verdict: "approve",
        status: "passed",
        independence: { passed: true },
        criteriaResults: ["AC-1", "AC-2", "AC-3", "AC-4"].map((id) => ({
          id,
          status: "pass",
          evidence: `loose approval ${id}`,
        })),
      };
      const looseRevRel = "loose-review/report.json";
      await mkdir(path.join(revDir, "loose-review"), { recursive: true });
      const looseRevText = `${JSON.stringify(looseReview, null, 2)}\n`;
      await writeFile(path.join(revDir, looseRevRel), looseRevText, "utf8");
      const revStore = new SqliteStateStore({ dbPath: revDb });
      try {
        const orch = new TaskOrchestrator(revStore, revDir);
        const lease = orch.acquireWorkspaceLease({
          workspaceKey: revDetail.task.workspaceKey,
          taskId: revPaused.taskId,
          reason: "P1-1 loose review counterexample",
        });
        assert.equal(lease.acquired, true);
        if (!lease.acquired) return;
        const started = orch.startNodeAttempt({
          taskId: revPaused.taskId,
          nodeId: reviewNode.nodeId,
          executorKind: "mock",
          executionMode: "mock",
          workspaceLeaseToken: lease.lease.leaseToken,
        });
        assert.equal(started.started, true);
        if (!started.started) return;
        const submit = orch.submitAttemptCompletion({
          eventId: "evt-loose-review",
          taskId: revPaused.taskId,
          requirementVersion: 1,
          nodeId: reviewNode.nodeId,
          round: 2,
          attemptId: started.attempt.attemptId,
          attemptNo: started.attempt.attemptNo,
          leaseToken: started.attempt.leaseToken,
          workspaceLeaseToken: lease.lease.leaseToken,
          outcome: "completed",
          artifactSealed: true,
          telemetry: { exitConfirmed: true },
          evidences: [
            {
              evidenceType: "review_report",
              filePath: looseRevRel,
              contentSha256: sha256Text(looseRevText),
              candidateId: revCand.candidateId,
              candidateDigest: revCand.candidateDigest,
              requirementVersion: 1,
              verificationPlanVersion: reviewNode.verificationPlanVersion,
            },
          ],
          reviewOutcome: {
            candidateId: revCand.candidateId,
            candidateDigest: revCand.candidateDigest,
            verificationPlanVersion: reviewNode.verificationPlanVersion!,
            deliveryEligible: true,
          },
        });
        assert.equal(submit.accepted, false, "Legacy loose review report must be rejected for V02-B");
        assert.equal(submit.processingResult, "rejected_evidence_invalid");
        orch.releaseWorkspaceLease(revDetail.task.workspaceKey, lease.lease.leaseToken, revPaused.taskId);
      } finally {
        revStore.close();
      }
    });
  });

  it("P1-2: verifier parser rejects duplicate, missing, extra, and statistically contradictory cases against sealed expectedCases", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "parser.sqlite");
      const paused = await runV02BFourRoleTask({
        taskId: "task-v02b-parser-contract",
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        maxStagesToExecute: 3,
      });
      const detail = paused.detail!;
      const candA = detail.candidates.find((c) => c.round === 1)!;
      const verifyNode = detail.nodes.find((n) => n.nodeType === "verify" && n.round === 1)!;
      const tpEv = detail.evidences.find((e) => e.evidenceType === "test_plan")!;
      const originalPlan = JSON.parse(
        await readFile(path.join(evidenceDir, tpEv.filePath), "utf8"),
      ) as V02BSealedTestPlan;

      const cases = {
        ac1: passingCase("TC-AC1-uncertain-only", "AC-1"),
        ac2: passingCase("TC-AC2-persist-after-refresh", "AC-2"),
        ac3: passingCase("TC-AC3-clear-then-refresh-shows-all", "AC-3"),
        ac4: passingCase("TC-AC4-no-send-or-resend", "AC-4"),
        ac4Fail: failingCase("TC-AC4-no-send-or-resend", "AC-4"),
        ac9: passingCase("TC-AC9-extra-unexpected", "AC-9"),
      };
      const variants: readonly {
        readonly label: string;
        readonly output: Record<string, unknown>;
      }[] = [
        {
          label: "duplicate caseId",
          output: {
            totalTests: 4,
            passedTests: 4,
            failedTests: 0,
            cases: [cases.ac1, cases.ac1, cases.ac1, cases.ac1],
          },
        },
        {
          label: "missing expected AC-4 plus extra AC-9",
          output: {
            totalTests: 4,
            passedTests: 4,
            failedTests: 0,
            cases: [cases.ac1, cases.ac2, cases.ac3, cases.ac9],
          },
        },
        {
          label: "only three cases executed",
          output: {
            totalTests: 3,
            passedTests: 3,
            failedTests: 0,
            cases: [cases.ac1, cases.ac2, cases.ac3],
          },
        },
        {
          label: "summary says 4/4 but one detail failed",
          output: {
            totalTests: 4,
            passedTests: 4,
            failedTests: 0,
            cases: [cases.ac1, cases.ac2, cases.ac3, cases.ac4Fail],
          },
        },
      ];

      for (const [index, variant] of variants.entries()) {
        const scriptRel = `bogus-case-script-${String(index)}.mjs`;
        const planRel = `bogus-plan-${String(index)}.json`;
        const scriptText = `process.stdout.write(${JSON.stringify(JSON.stringify(variant.output))} + "\\n");\nprocess.exit(0);\n`;
        await writeFile(path.join(evidenceDir, scriptRel), scriptText, "utf8");
        const mutatedPlan: V02BSealedTestPlan = {
          ...originalPlan,
          casesScriptPath: scriptRel,
          casesSha256: sha256Text(scriptText),
        };
        const planText = `${JSON.stringify(mutatedPlan, null, 2)}\n`;
        await writeFile(path.join(evidenceDir, planRel), planText, "utf8");
        const params: VerificationParamsWithBinding = {
          verifyId: `verify-parser-${String(index)}`,
          taskId: paused.taskId,
          candidate: candA,
          evidenceBaseDir: evidenceDir,
          testPlanRelPath: planRel,
          expectedPlanSha256: sha256Text(planText),
          timeoutMs: 5_000,
          nodeId: verifyNode.nodeId,
          attemptId: `attempt-parser-${String(index)}`,
        };
        const verified = await runV02BProgrammaticVerification(params);
        assert.equal(verified.report.passed, false, `${variant.label}: verifier must not pass`);
        assert.equal(
          verified.report.failureCode,
          "candidate_evidence_mismatch",
          `${variant.label}: failure must be classified as evidence mismatch, got ${String(verified.report.failureCode)}`,
        );
      }
    });
  });

  it("P1-2: orchestrator rejects a verification report whose cases contradict sealed expectedCases", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "orch-cases.sqlite");
      const paused = await runV02BFourRoleTask({
        taskId: "task-v02b-orchestrator-cases",
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        maxStagesToExecute: 5,
      });
      const detail = paused.detail!;
      const candB = detail.candidates.find((c) => c.round === 2)!;
      const verifyNode = detail.nodes.find((n) => n.nodeType === "verify" && n.round === 2)!;
      const tpEv = detail.evidences.find((e) => e.evidenceType === "test_plan")!;
      const plan = JSON.parse(await readFile(path.join(evidenceDir, tpEv.filePath), "utf8")) as V02BSealedTestPlan;
      const now = new Date().toISOString();
      const reportRel = "forged-orchestrator-cases/report.json";
      await mkdir(path.join(evidenceDir, "forged-orchestrator-cases"), { recursive: true });

      const store = new SqliteStateStore({ dbPath });
      try {
        const orch = new TaskOrchestrator(store, evidenceDir);
        const lease = orch.acquireWorkspaceLease({
          workspaceKey: detail.task.workspaceKey,
          taskId: paused.taskId,
          reason: "P1-2 orchestrator counterexample",
        });
        assert.equal(lease.acquired, true);
        if (!lease.acquired) return;
        const started = orch.startNodeAttempt({
          taskId: paused.taskId,
          nodeId: verifyNode.nodeId,
          executorKind: "programmatic_verifier",
          executionMode: "programmatic",
          workspaceLeaseToken: lease.lease.leaseToken,
        });
        assert.equal(started.started, true);
        if (!started.started) return;
        const forgedReport: Record<string, unknown> = {
          schemaVersion: "v02b-verification-report.1",
          executionMode: "programmatic",
          verifierIsAgent: false,
          simulatedSubject: true,
          verifyId: "verify-forged-orchestrator",
          taskId: paused.taskId,
          requirementVersion: 1,
          round: 2,
          candidateId: candB.candidateId,
          candidateDigest: candB.candidateDigest,
          diffSha256: candB.diffSha256,
          snapshotSha256: candB.snapshotSha256,
          developerRunId: candB.sourceRunId,
          verificationPlanVersion: verifyNode.verificationPlanVersion,
          nodeId: verifyNode.nodeId,
          attemptId: started.attempt.attemptId,
          testPlanPath: tpEv.filePath,
          testPlanSha256: tpEv.contentSha256,
          casesSha256: plan.casesSha256,
          startedAt: now,
          finishedAt: now,
          durationMs: 1,
          status: "passed",
          passed: true,
          failureCode: null,
          cleanReplayVerified: true,
          protectedPathsUntouched: true,
          totalTests: 4,
          passedTests: 4,
          failedTests: 0,
          cases: [
            passingCase("TC-AC1-uncertain-only", "AC-1"),
            passingCase("TC-AC1-uncertain-only", "AC-1"),
            passingCase("TC-AC1-uncertain-only", "AC-1"),
            passingCase("TC-AC1-uncertain-only", "AC-1"),
          ],
          minimalFailureHandoff: null,
          exitConfirmed: true,
          exitCode: 0,
          signal: null,
          summary: "Forged duplicate-case success",
          sanitizedError: null,
          evidence: {
            reportPath: reportRel,
            stdoutPath: "forged-orchestrator-cases/verifier.stdout.log",
            stderrPath: "forged-orchestrator-cases/verifier.stderr.log",
          },
        };
        const forgedText = `${JSON.stringify(forgedReport, null, 2)}\n`;
        await writeFile(path.join(evidenceDir, reportRel), forgedText, "utf8");
        const submitted = orch.submitAttemptCompletion({
          eventId: "evt-forged-orchestrator-cases",
          taskId: paused.taskId,
          requirementVersion: 1,
          nodeId: verifyNode.nodeId,
          round: 2,
          attemptId: started.attempt.attemptId,
          attemptNo: started.attempt.attemptNo,
          leaseToken: started.attempt.leaseToken,
          workspaceLeaseToken: lease.lease.leaseToken,
          outcome: "completed",
          artifactSealed: true,
          telemetry: { exitConfirmed: true },
          evidences: [
            {
              evidenceType: "verification_report",
              filePath: reportRel,
              contentSha256: sha256Text(forgedText),
              candidateId: candB.candidateId,
              candidateDigest: candB.candidateDigest,
              requirementVersion: 1,
              verificationPlanVersion: verifyNode.verificationPlanVersion,
            },
          ],
          verificationOutcome: {
            candidateId: candB.candidateId,
            candidateDigest: candB.candidateDigest,
            verificationPlanVersion: verifyNode.verificationPlanVersion!,
            passed: true,
          },
        });
        assert.equal(submitted.accepted, false, "Orchestrator must validate cases against sealed expectedCases");
        assert.equal(submitted.processingResult, "rejected_evidence_invalid");
        orch.releaseWorkspaceLease(detail.task.workspaceKey, lease.lease.leaseToken, paused.taskId);
      } finally {
        store.close();
      }
    });
  });

  it("P1-3: rework handoff follows the verify dependency and ignores a later foreign pass report", async () => {
    await withTempDir(async (tmpDir) => {
      const donorDir = path.join(tmpDir, "donor-runs");
      const donor = await runV02BFourRoleTask({
        evidenceBaseDir: donorDir,
        stateDbPath: path.join(tmpDir, "donor.sqlite"),
      });
      assert.equal(donor.report?.status, "passed");
      const donorCandidate = donor.report!.candidates[1]!;

      const targetDir = path.join(tmpDir, "target-runs");
      const targetDb = path.join(tmpDir, "target.sqlite");
      const phase1 = await runV02BFourRoleTask({
        taskId: "task-v02b-handoff-dependency",
        evidenceBaseDir: targetDir,
        stateDbPath: targetDb,
        maxStagesToExecute: 4,
      });
      assert.equal(phase1.paused, true);
      const candA = phase1.detail!.candidates.find((c) => c.round === 1)!;

      // Simulate cross-task pollution: append another task's passing verification report AFTER A's failed one.
      await new Promise((resolve) => setTimeout(resolve, 20));
      const foreignRel = "foreign-task-pass/report.json";
      await mkdir(path.join(targetDir, "foreign-task-pass"), { recursive: true });
      const foreignText = await readFile(path.join(donorDir, donorCandidate.verificationReportPath!), "utf8");
      await writeFile(path.join(targetDir, foreignRel), foreignText, "utf8");
      const store = new SqliteStateStore({ dbPath: targetDb });
      try {
        const orch = new TaskOrchestrator(store, targetDir);
        orch.recordTaskEvidence(phase1.taskId, {
          evidenceType: "verification_report",
          filePath: foreignRel,
          contentSha256: sha256Text(foreignText),
          // Re-label only the DB envelope to a real candidate on this task so SQLite accepts the row.
          // The report body still belongs to the donor task and must not drive Target's rework.
          candidateId: candA.candidateId,
          candidateDigest: candA.candidateDigest,
          requirementVersion: 1,
          verificationPlanVersion: phase1.detail!.nodes.find((n) => n.nodeType === "verify" && n.round === 1)!
            .verificationPlanVersion,
        });
      } finally {
        store.close();
      }

      const resumed = await resumeV02BFourRoleTask({
        taskId: phase1.taskId,
        evidenceBaseDir: targetDir,
        stateDbPath: targetDb,
      });
      assert.equal(resumed.paused, false);
      assert.equal(resumed.report?.status, "passed", `${String(resumed.report?.failureCode)}: ${String(resumed.report?.orchestratorDecision)}`);
      const report = resumed.report!;
      const candB = report.candidates.find((c) => c.round === 2)!;
      const devB = JSON.parse(
        await readFile(path.join(targetDir, candB.developerReportPath), "utf8"),
      ) as { readonly receivedReworkHandoff?: unknown };
      assert.ok(report.reworkHandoff !== null);
      assert.equal(report.reworkHandoff.previousCandidateId, candA.candidateId);
      assert.deepEqual(
        devB.receivedReworkHandoff,
        report.reworkHandoff,
        "Final rework summary must equal exactly what Developer B received",
      );
    });
  });

  it("P1-3: cross-process resume preserves dependency-bound rework and produces exactly one B", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "cross-process.sqlite");
      const first = await runCli([
        "task",
        "run",
        "--task-id",
        "task-v02b-cross-process",
        "--workflow-mode",
        "four_role_v02b",
        "--max-stages",
        "4",
        "--evidence-dir",
        evidenceDir,
        "--state-db",
        dbPath,
        "--json",
      ]);
      assert.equal(first.exitCode, 0, first.stderr);
      const firstParsed = JSON.parse(first.stdout) as V02BRunResult;
      assert.equal(firstParsed.paused, true);
      assert.equal(firstParsed.report, null);

      const second = await runCli([
        "task",
        "resume",
        "task-v02b-cross-process",
        "--state-db",
        dbPath,
        "--json",
      ]);
      assert.equal(second.exitCode, 0, `${second.stderr}\n${second.stdout}`);
      const resumed = JSON.parse(second.stdout) as V02BRunResult;
      assert.equal(resumed.resumed, true);
      assert.equal(resumed.report?.status, "passed");
      assert.equal(resumed.report?.candidates.length, 2);
      assert.equal(resumed.report?.candidates[1]!.authorization.authorized, true);

      const store = new SqliteStateStore({ dbPath });
      try {
        const detail = new TaskOrchestrator(store, evidenceDir).getTaskDetail("task-v02b-cross-process")!;
        assert.equal(detail.candidates.filter((c) => c.round === 2).length, 1);
        assert.equal(detail.nodes.filter((n) => n.nodeType === "verify" && n.round >= 3).length, 0);
        assert.equal(detail.attempts.filter((a) => a.role === "reviewer" && a.round === 2).length, 1);
      } finally {
        store.close();
      }
    });
  });

  it("P1-4: completed-task integrity checks cover independent-cases.mjs and missing cases before verify", async () => {
    await withTempDir(async (tmpDir) => {
      // Tamper independent-cases.mjs after completion: both recovery and authorization must fail closed.
      const alteredDir = path.join(tmpDir, "altered-runs");
      const alteredDb = path.join(tmpDir, "altered.sqlite");
      const completed = await runV02BFourRoleTask({
        taskId: "task-v02b-altered-after-complete",
        evidenceBaseDir: alteredDir,
        stateDbPath: alteredDb,
      });
      assert.equal(completed.report?.status, "passed");
      const plan = JSON.parse(
        await readFile(path.join(alteredDir, completed.report!.testPlanPath!), "utf8"),
      ) as V02BSealedTestPlan;
      const casesAbs = path.join(alteredDir, plan.casesScriptPath);
      await writeFile(casesAbs, "process.stdout.write('tampered after completion');\n", "utf8");
      const candBId = completed.report!.candidates[1]!.candidateId;
      const alteredStore = new SqliteStateStore({ dbPath: alteredDb });
      try {
        const orch = new TaskOrchestrator(alteredStore, alteredDir);
        const recovery = await orch.inspectTaskRecovery(completed.taskId);
        assert.equal(recovery.verdict, "needs_inspection");
        assert.equal(recovery.canResume, false);
        assert.equal(orch.getTaskDetail(completed.taskId)?.task.status, "needs_inspection");
        const auth = orch.verifyCandidateAuthorization(completed.taskId, candBId, {
          requireVerificationAndReview: true,
        });
        assert.equal(auth.authorized, false);
      } finally {
        alteredStore.close();
      }

      // Missing independent-cases.mjs before B verification must be caught during recovery, before any verify attempt starts.
      const missingDir = path.join(tmpDir, "missing-runs");
      const missingDb = path.join(tmpDir, "missing.sqlite");
      const paused = await runV02BFourRoleTask({
        taskId: "task-v02b-missing-cases-before-verify",
        evidenceBaseDir: missingDir,
        stateDbPath: missingDb,
        maxStagesToExecute: 5,
      });
      const missingPlan = JSON.parse(
        await readFile(path.join(missingDir, paused.detail!.evidences.find((e) => e.evidenceType === "test_plan")!.filePath), "utf8"),
      ) as V02BSealedTestPlan;
      await rm(path.join(missingDir, missingPlan.casesScriptPath), { force: true });
      const missingStore = new SqliteStateStore({ dbPath: missingDb });
      try {
        const orch = new TaskOrchestrator(missingStore, missingDir);
        const recovery = await orch.inspectTaskRecovery(paused.taskId);
        assert.equal(recovery.verdict, "needs_inspection");
        assert.equal(recovery.canResume, false);
        assert.ok(recovery.failureCodes.includes("evidence_missing"));
        const detail = orch.getTaskDetail(paused.taskId)!;
        assert.equal(detail.attempts.filter((a) => a.nodeId === detail.nodes.find((n) => n.nodeType === "verify" && n.round === 2)?.nodeId).length, 0);
      } finally {
        missingStore.close();
      }
    });
  });

  it("P1-4: evidence changed after recovery but before Review re-validation is rejected without a false approval", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "runtime-tamper.sqlite");
      const paused = await runV02BFourRoleTask({
        taskId: "task-v02b-runtime-evidence-change",
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        maxStagesToExecute: 6,
      });
      assert.equal(paused.paused, true);
      const planEv = paused.detail!.evidences.find((e) => e.evidenceType === "test_plan")!;
      const plan = JSON.parse(await readFile(path.join(evidenceDir, planEv.filePath), "utf8")) as V02BSealedTestPlan;
      const casesAbs = path.join(evidenceDir, plan.casesScriptPath);
      let mutated = false;
      const faults: ExtendedFaults = {
        beforeNodeExecute: async (node) => {
          if (node.nodeType === "review" && !mutated) {
            mutated = true;
            await writeFile(casesAbs, "process.stdout.write('changed after recovery');\n", "utf8");
          }
        },
      };
      const resumed = await resumeV02BFourRoleTask({
        taskId: paused.taskId,
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        faults,
      });
      assert.equal(mutated, true);
      assert.notEqual(resumed.report?.status, "passed");
      assert.equal(resumed.report?.deliveryEligible, false);
      assert.equal(resumed.report?.failureCode, "candidate_evidence_mismatch");
      const store = new SqliteStateStore({ dbPath });
      try {
        const orch = new TaskOrchestrator(store, evidenceDir);
        const detail = orch.getTaskDetail(paused.taskId)!;
        assert.equal(detail.task.status, "needs_inspection");
        assert.equal(detail.attempts.filter((a) => a.role === "reviewer").length, 0);
        const candBId = detail.candidates.find((c) => c.round === 2)!.candidateId;
        assert.equal(
          orch.verifyCandidateAuthorization(paused.taskId, candBId, { requireVerificationAndReview: true }).authorized,
          false,
        );
      } finally {
        store.close();
      }
    });
  });

  it("P1-4: file-read, JSON-parse, and unexpected execution exceptions close attempt/node/task and release only confirmed leases", async () => {
    await withTempDir(async (tmpDir) => {
      for (const mode of ["file_read", "json_parse", "unexpected_throw"] as const) {
        const evidenceDir = path.join(tmpDir, `${mode}-runs`);
        const dbPath = path.join(tmpDir, `${mode}.sqlite`);
        const paused = await runV02BFourRoleTask({
          taskId: `task-v02b-error-${mode}`,
          evidenceBaseDir: evidenceDir,
          stateDbPath: dbPath,
          maxStagesToExecute: 6,
        });
        assert.equal(paused.paused, true);
        const detail = paused.detail!;
        const candB = detail.candidates.find((c) => c.round === 2)!;
        const reviewNode = detail.nodes.find((n) => n.nodeType === "review" && n.round === 2)!;
        const verEv = detail.evidences.find(
          (e) => e.evidenceType === "verification_report" && e.candidateId === candB.candidateId,
        )!;
        const faults: ExtendedFaults = {
          afterNodeStart: async (node) => {
            if (node.nodeId !== reviewNode.nodeId) return;
            if (mode === "file_read") {
              await rm(path.join(evidenceDir, candB.diffPath), { force: true });
            } else if (mode === "json_parse") {
              await writeFile(path.join(evidenceDir, verEv.filePath), "{not valid json", "utf8");
            } else {
              throw new Error("Simulated unexpected execution exception after attempt start");
            }
          },
        };
        const resumed = await resumeV02BFourRoleTask({
          taskId: paused.taskId,
          evidenceBaseDir: evidenceDir,
          stateDbPath: dbPath,
          faults,
        });
        assert.equal(resumed.report?.status, "failed", `${mode}: report must fail cleanly`);
        assert.equal(resumed.report?.failureCode, "verifier_error", `${mode}: failure code`);
        const store = new SqliteStateStore({ dbPath });
        try {
          const orch = new TaskOrchestrator(store, evidenceDir);
          const after = orch.getTaskDetail(paused.taskId)!;
          assert.equal(after.task.status, "failed", `${mode}: task must not remain running`);
          const reviewAttempt = after.attempts.find((a) => a.nodeId === reviewNode.nodeId)!;
          assert.equal(reviewAttempt.status, "failed", `${mode}: attempt must be closed`);
          assert.equal(reviewAttempt.exitConfirmed, true, `${mode}: confirmed in-process exception`);
          assert.equal(after.nodes.find((n) => n.nodeId === reviewNode.nodeId)?.status, "failed", `${mode}: node must be closed`);
          assert.equal(after.attempts.filter((a) => a.status === "running").length, 0, `${mode}: no fake running attempts`);
          assert.equal(after.nodes.filter((n) => n.status === "running").length, 0, `${mode}: no fake running nodes`);
          assert.equal(store.getWorkspaceLease(detail.task.workspaceKey), null, `${mode}: confirmed failure may release lease`);
        } finally {
          store.close();
        }
      }
    });
  });

  it("P1-5: Reviewer clean replay cancellation is cancelled, never recorded as an AC-4 failure, and releases a confirmed lease", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "reviewer-cancel.sqlite");
      const paused = await runV02BFourRoleTask({
        taskId: "task-v02b-reviewer-cancel",
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        maxStagesToExecute: 6,
      });
      const faults: ExtendedFaults = { reviewerCleanReplayFault: "cancelled" };
      const resumed = await resumeV02BFourRoleTask({
        taskId: paused.taskId,
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        faults,
      });
      assert.equal(resumed.report?.status, "cancelled");
      assert.equal(resumed.report?.failureCode, "cancelled");
      assert.equal(resumed.report?.deliveryEligible, false);
      assert.equal(resumed.report?.criteriaResults.some((c) => c.id === "AC-4" && c.status === "fail"), false);
      const store = new SqliteStateStore({ dbPath });
      try {
        const orch = new TaskOrchestrator(store, evidenceDir);
        const detail = orch.getTaskDetail(paused.taskId)!;
        const reviewNode = detail.nodes.find((n) => n.nodeType === "review" && n.round === 2)!;
        const reviewAttempt = detail.attempts.find((a) => a.nodeId === reviewNode.nodeId)!;
        assert.equal(reviewAttempt.status, "cancelled");
        assert.equal(reviewAttempt.exitConfirmed, true);
        assert.equal(reviewNode.status, "cancelled");
        assert.equal(detail.task.status, "cancelled");
        assert.equal(store.getWorkspaceLease(detail.task.workspaceKey), null);
      } finally {
        store.close();
      }
    });
  });

  it("P1-5: Reviewer clean replay confirmed execution failure fails cleanly without fabricating a review verdict", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "reviewer-failed.sqlite");
      const paused = await runV02BFourRoleTask({
        taskId: "task-v02b-reviewer-failed",
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        maxStagesToExecute: 6,
      });
      const faults: ExtendedFaults = { reviewerCleanReplayFault: "failed" };
      const resumed = await resumeV02BFourRoleTask({
        taskId: paused.taskId,
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        faults,
      });
      assert.equal(resumed.report?.status, "failed");
      assert.equal(resumed.report?.failureCode, "clean_replay_failed");
      assert.equal(resumed.report?.deliveryEligible, false);
      assert.equal(resumed.report?.criteriaResults.some((c) => c.id === "AC-4" && c.status === "fail"), false);
      const store = new SqliteStateStore({ dbPath });
      try {
        const orch = new TaskOrchestrator(store, evidenceDir);
        const detail = orch.getTaskDetail(paused.taskId)!;
        const reviewNode = detail.nodes.find((n) => n.nodeType === "review" && n.round === 2)!;
        const reviewAttempt = detail.attempts.find((a) => a.nodeId === reviewNode.nodeId)!;
        assert.equal(reviewAttempt.status, "failed");
        assert.equal(reviewAttempt.exitConfirmed, true);
        assert.equal(reviewNode.status, "failed");
        assert.equal(detail.task.status, "failed");
        assert.equal(store.getWorkspaceLease(detail.task.workspaceKey), null);
      } finally {
        store.close();
      }
    });
  });

  it("P1-5: Reviewer unconfirmed exit enters needs_inspection, retains the blocking lease, and never hardcodes exitConfirmed", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "reviewer-unconfirmed.sqlite");
      const paused = await runV02BFourRoleTask({
        taskId: "task-v02b-reviewer-unconfirmed",
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        maxStagesToExecute: 6,
      });
      const faults: ExtendedFaults = { reviewerCleanReplayFault: "unconfirmed_exit" };
      const resumed = await resumeV02BFourRoleTask({
        taskId: paused.taskId,
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        faults,
      });
      assert.equal(resumed.report?.status, "blocked");
      assert.equal(resumed.report?.failureCode, "writer_blocked_unconfirmed_exit");
      assert.equal(resumed.report?.deliveryEligible, false);
      assert.equal(resumed.report?.criteriaResults.some((c) => c.id === "AC-4" && c.status === "fail"), false);
      const store = new SqliteStateStore({ dbPath });
      try {
        const orch = new TaskOrchestrator(store, evidenceDir);
        const detail = orch.getTaskDetail(paused.taskId)!;
        const reviewNode = detail.nodes.find((n) => n.nodeType === "review" && n.round === 2)!;
        const reviewAttempt = detail.attempts.find((a) => a.nodeId === reviewNode.nodeId)!;
        assert.equal(reviewAttempt.status, "unconfirmed_exit");
        assert.equal(reviewAttempt.exitConfirmed, false);
        assert.equal(reviewAttempt.artifactSealed, false);
        assert.equal(reviewNode.status, "needs_inspection");
        assert.equal(detail.task.status, "needs_inspection");
        const lease = store.getWorkspaceLease(detail.task.workspaceKey);
        assert.equal(lease?.status, "blocked_unconfirmed_exit");
        const candBId = detail.candidates.find((c) => c.round === 2)!.candidateId;
        assert.equal(
          orch.verifyCandidateAuthorization(paused.taskId, candBId, { requireVerificationAndReview: true }).authorized,
          false,
        );
      } finally {
        store.close();
      }
    });
  });

  it("P2-1: V02-B orchestrator dependency blocks Developer round 1 until Tester has completed", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "dependency.sqlite");
      const paused = await runV02BFourRoleTask({
        taskId: "task-v02b-tester-dependency",
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        maxStagesToExecute: 1,
      });
      assert.equal(paused.paused, true);
      const detail = paused.detail!;
      const testPlanNode = detail.nodes.find((n) => n.nodeType === "test_plan" && n.round === 1)!;
      const developNode = detail.nodes.find((n) => n.nodeType === "develop" && n.round === 1)!;
      assert.equal(testPlanNode.status, "ready");
      const deps = detail.dependencies.filter((d) => d.nodeId === developNode.nodeId);
      assert.ok(
        deps.some((d) => d.dependencyType === "test_plan" && d.dependsOnNodeId === testPlanNode.nodeId),
        "Developer round 1 must have a real orchestration dependency on Tester's test_plan node",
      );

      const store = new SqliteStateStore({ dbPath });
      try {
        const orch = new TaskOrchestrator(store, evidenceDir);
        const lease = orch.acquireWorkspaceLease({
          workspaceKey: detail.task.workspaceKey,
          taskId: paused.taskId,
          reason: "P2-1 dependency counterexample",
        });
        assert.equal(lease.acquired, true);
        if (!lease.acquired) return;
        const start = orch.startNodeAttempt({
          taskId: paused.taskId,
          nodeId: developNode.nodeId,
          executorKind: "mock",
          executionMode: "mock",
          workspaceLeaseToken: lease.lease.leaseToken,
        });
        assert.equal(start.started, false, "Orchestrator itself must reject Developer before Tester seals");
        if (!start.started) {
          assert.equal(start.failureCode, "dependencies_incomplete");
        }
        orch.releaseWorkspaceLease(detail.task.workspaceKey, lease.lease.leaseToken, paused.taskId);
      } finally {
        store.close();
      }
    });
  });

  it("P2-2: fixed fixture mode rejects an obviously unrelated custom requirement instead of running deliveryFilter", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "custom-req.sqlite");
      const customRequirement = "请修复公司支付网关的退款回调签名校验，并迁移订单表结构。";
      const res = await runCli([
        "task",
        "run",
        "--workflow-mode",
        "four_role_v02b",
        "--requirement",
        customRequirement,
        "--evidence-dir",
        evidenceDir,
        "--state-db",
        dbPath,
        "--json",
      ]);
      assert.notEqual(res.exitCode, 0, "Unrelated requirement must not be accepted as a passing fixed-fixture run");
      const parsed = JSON.parse(res.stdout) as V02BRunResult;
      assert.equal(parsed.report?.status, "blocked");
      assert.equal(parsed.report?.failureCode, "preflight_failed");
      assert.equal(parsed.report?.deliveryEligible, false);
      if (existsSync(dbPath)) {
        const store = new SqliteStateStore({ dbPath });
        try {
          assert.equal(store.listTasks().length, 0, "Rejected requirement must not create a fake passing task");
        } finally {
          store.close();
        }
      }

      const createDb = path.join(tmpDir, "custom-create.sqlite");
      const createRes = await runCli([
        "task",
        "create",
        "--workflow-mode",
        "four_role_v02b",
        "--requirement",
        customRequirement,
        "--state-db",
        createDb,
        "--evidence-dir",
        path.join(tmpDir, "create-runs"),
        "--json",
      ]);
      assert.notEqual(createRes.exitCode, 0, "task create must also reject a mismatched requirement for fixed fixture mode");
    });
  });

  it("P2-3: report command accepts V02-B report IDs and paths with runtime validation, while rejecting malformed reports", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "report.sqlite");
      const run = await runV02BFourRoleTask({ evidenceBaseDir: evidenceDir, stateDbPath: dbPath });
      assert.ok(run.report !== null);
      const report = run.report!;
      const reportAbs = path.join(evidenceDir, report.reportPath);

      for (const args of [
        ["report", report.collabId, "--evidence-dir", evidenceDir, "--json"],
        ["report", report.reportPath, "--evidence-dir", evidenceDir, "--json"],
        ["report", reportAbs, "--json"],
      ]) {
        const res = await runCli(args);
        assert.equal(res.exitCode, 0, `${args.join(" ")} failed: ${res.stderr}`);
        const parsed = JSON.parse(res.stdout) as V02BFourRoleReport;
        assert.equal(parsed.schemaVersion, "v02b-four-role-report.1");
        assert.equal(parsed.collabId, report.collabId);
        assert.equal(parsed.finalCandidateId, report.finalCandidateId);
      }

      const human = await runCli(["report", report.collabId, "--evidence-dir", evidenceDir]);
      assert.equal(human.exitCode, 0, human.stderr);
      assert.match(human.stdout, /V02-B/);

      const malformed = JSON.parse(await readFile(reportAbs, "utf8")) as Record<string, unknown>;
      malformed["status"] = 123;
      malformed["candidates"] = "not-an-array";
      await writeFile(reportAbs, `${JSON.stringify(malformed, null, 2)}\n`, "utf8");
      const invalid = await runCli(["report", report.collabId, "--evidence-dir", evidenceDir, "--json"]);
      assert.notEqual(invalid.exitCode, 0);
      assert.match(invalid.stderr, /V02-B|invalid|not a valid/i);
    });
  });
});
