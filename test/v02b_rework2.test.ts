import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { executeProcess } from "../src/processExecutor.js";
import { CURRENT_CANDIDATE_DIGEST_VERSION } from "../src/reviewRunner.js";
import { SqliteStateStore } from "../src/stateStore.js";
import type { TaskDetailSnapshot } from "../src/stateTypes.js";
import { TaskOrchestrator } from "../src/taskOrchestrator.js";
import { isV02BFourRoleReport } from "../src/v02bReport.js";
import {
  runV02BFourRoleTask,
  type V02BRunResult,
} from "../src/v02bRunner.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(CURRENT_DIR, "..", "..");
const CLI_JS = path.join(REPO_ROOT, "dist", "src", "cli.js");

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v02b-rework2-"));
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

async function buildIndependentSessionReviewForStrictTask(params: {
  readonly paused: V02BRunResult;
  readonly evidenceDir: string;
  readonly donorReview: Readonly<Record<string, unknown>>;
  readonly reviewAttemptId: string;
  readonly reviewerSessionId: string;
}): Promise<{
  readonly reportRelPath: string;
  readonly reportText: string;
  readonly report: Readonly<Record<string, unknown>>;
}> {
  const detail = params.paused.detail as TaskDetailSnapshot;
  const candB = detail.candidates.find((c) => c.round === 2)!;
  const reviewNode = detail.nodes.find((n) => n.nodeType === "review" && n.round === 2 && n.status === "ready")!;
  const verifyNode = detail.nodes.find(
    (n) =>
      n.nodeType === "verify" &&
      n.round === 2 &&
      n.status === "completed" &&
      n.candidateId === candB.candidateId &&
      n.candidateDigest === candB.candidateDigest,
  )!;
  const verifyAttempt = detail.attempts.find(
    (a) =>
      a.nodeId === verifyNode.nodeId &&
      a.attemptNo === verifyNode.latestAttemptNo &&
      a.status === "completed" &&
      a.artifactSealed === true &&
      a.exitConfirmed === true,
  )!;
  const verifyEv = detail.evidences.find(
    (e) =>
      e.valid &&
      e.evidenceType === "verification_report" &&
      e.nodeId === verifyNode.nodeId &&
      e.attemptId === verifyAttempt.attemptId &&
      e.candidateId === candB.candidateId &&
      e.candidateDigest === candB.candidateDigest,
  )!;
  const testPlanEv = detail.evidences.find(
    (e) =>
      e.valid &&
      e.evidenceType === "test_plan" &&
      e.requirementVersion === 1 &&
      e.verificationPlanVersion === reviewNode.verificationPlanVersion,
  )!;
  const frozenReq = detail.requirementVersions.find((r) => r.version === 1)!;
  const devReport = JSON.parse(
    await readFile(path.join(params.evidenceDir, candB.reportPath), "utf8"),
  ) as Record<string, unknown>;
  const testPlan = JSON.parse(
    await readFile(path.join(params.evidenceDir, testPlanEv.filePath), "utf8"),
  ) as Record<string, unknown>;
  const developerSessionId = devReport["developerSessionId"];
  const testerSessionId = testPlan["testerSessionId"];
  assert.equal(typeof developerSessionId, "string");
  assert.equal(typeof testerSessionId, "string");
  const donorIndependence = params.donorReview["independence"];
  assert.ok(typeof donorIndependence === "object" && donorIndependence !== null && !Array.isArray(donorIndependence));
  const independence: Record<string, unknown> = {
    ...(donorIndependence as Record<string, unknown>),
    policy: "independent_session",
    passed: true,
    effectiveLevel: "independent_session_only",
    failureCode: null,
    autoDowngraded: false,
    differentSessions: true,
    developerModelVerified: false,
    reviewerModelVerified: false,
    developerCanonicalFamily: null,
    reviewerCanonicalFamily: null,
    differentModels: null,
    differentModelFamilies: null,
  };
  const report: Record<string, unknown> = {
    ...params.donorReview,
    taskId: params.paused.taskId,
    requirementVersion: 1,
    round: 2,
    nodeId: reviewNode.nodeId,
    attemptId: params.reviewAttemptId,
    candidateId: candB.candidateId,
    candidateDigest: candB.candidateDigest,
    candidateDigestVersion: CURRENT_CANDIDATE_DIGEST_VERSION,
    diffSha256: candB.diffSha256,
    snapshotSha256: candB.snapshotSha256,
    developerRunId: candB.sourceRunId,
    developerSessionId,
    testerSessionId,
    reviewerSessionId: params.reviewerSessionId,
    verificationPlanVersion: reviewNode.verificationPlanVersion,
    verificationReportPath: verifyEv.filePath,
    frozenDesignId: frozenReq.sourceDesignId,
    frozenRequirementSummary: frozenReq.frozenRequirementSummary,
    independence,
    status: "passed",
    verdict: "approve",
    deliveryEligible: true,
    failureCode: null,
    protectedPathsVerifiedUntouched: true,
    isolationProof: {
      freshSession: true,
      readOnly: true,
      modifiedBusinessCode: false,
      reliedOnlyOnVerifiedArtifacts: true,
    },
  };
  const reportRelPath = "forged-independent-session-review/report.json";
  const reportText = `${JSON.stringify(report, null, 2)}\n`;
  await mkdir(path.join(params.evidenceDir, "forged-independent-session-review"), { recursive: true });
  await writeFile(path.join(params.evidenceDir, reportRelPath), reportText, "utf8");
  return { reportRelPath, reportText, report };
}

describe("V02-B Second Independent Acceptance Rework", () => {
  it("P1-1: strict_cross_model rejects an independent_session-only review completion event", async () => {
    await withTempDir(async (tmpDir) => {
      const donorDir = path.join(tmpDir, "donor-runs");
      const donor = await runV02BFourRoleTask({
        evidenceBaseDir: donorDir,
        stateDbPath: path.join(tmpDir, "donor.sqlite"),
      });
      assert.equal(donor.report?.status, "passed");
      const donorReview = JSON.parse(
        await readFile(path.join(donorDir, donor.report!.candidates[1]!.reviewReportPath!), "utf8"),
      ) as Record<string, unknown>;

      const targetDir = path.join(tmpDir, "strict-runs");
      const targetDb = path.join(tmpDir, "strict.sqlite");
      const paused = await runV02BFourRoleTask({
        taskId: "task-v02b-strict-review-event",
        evidenceBaseDir: targetDir,
        stateDbPath: targetDb,
        independencePolicy: "strict_cross_model",
        independencePolicyExplicit: true,
        maxStagesToExecute: 6,
      });
      assert.equal(paused.paused, true);
      const detail = paused.detail!;
      assert.equal(detail.task.configSnapshot["independencePolicy"], "strict_cross_model");
      const reviewNode = detail.nodes.find((n) => n.nodeType === "review" && n.round === 2 && n.status === "ready")!;
      const candB = detail.candidates.find((c) => c.round === 2)!;

      const store = new SqliteStateStore({ dbPath: targetDb });
      let leaseToken: string | null = null;
      try {
        const orch = new TaskOrchestrator(store, targetDir);
        const lease = orch.acquireWorkspaceLease({
          workspaceKey: detail.task.workspaceKey,
          taskId: paused.taskId,
          reason: "P1-1 strict policy review event counterexample",
        });
        assert.equal(lease.acquired, true);
        if (!lease.acquired) return;
        leaseToken = lease.lease.leaseToken;
        const started = orch.startNodeAttempt({
          taskId: paused.taskId,
          nodeId: reviewNode.nodeId,
          executorKind: "mock",
          executionMode: "mock",
          workspaceLeaseToken: leaseToken,
        });
        assert.equal(started.started, true);
        if (!started.started) return;
        const forged = await buildIndependentSessionReviewForStrictTask({
          paused,
          evidenceDir: targetDir,
          donorReview,
          reviewAttemptId: started.attempt.attemptId,
          reviewerSessionId: "sess-forged-strict-reviewer",
        });
        const submit = orch.submitAttemptCompletion({
          eventId: "evt-forged-independent-session-review",
          taskId: paused.taskId,
          requirementVersion: 1,
          nodeId: reviewNode.nodeId,
          round: 2,
          attemptId: started.attempt.attemptId,
          attemptNo: started.attempt.attemptNo,
          leaseToken: started.attempt.leaseToken,
          workspaceLeaseToken: leaseToken,
          outcome: "completed",
          artifactSealed: true,
          resultSummary: "Forged independent_session-only approval for strict task",
          telemetry: { exitConfirmed: true },
          evidences: [
            {
              evidenceType: "review_report",
              filePath: forged.reportRelPath,
              contentSha256: sha256Text(forged.reportText),
              candidateId: candB.candidateId,
              candidateDigest: candB.candidateDigest,
              requirementVersion: 1,
              verificationPlanVersion: reviewNode.verificationPlanVersion,
            },
          ],
          reviewOutcome: {
            candidateId: candB.candidateId,
            candidateDigest: candB.candidateDigest,
            verificationPlanVersion: reviewNode.verificationPlanVersion!,
            deliveryEligible: true,
            summary: "forged strict approval",
          },
        });
        assert.equal(
          submit.accepted,
          false,
          "strict_cross_model must not accept a review report whose persisted policy is independent_session",
        );
        assert.equal(submit.processingResult, "rejected_evidence_invalid");
      } finally {
        if (leaseToken !== null) {
          try {
            const orch = new TaskOrchestrator(store, targetDir);
            orch.releaseWorkspaceLease(paused.detail!.task.workspaceKey, leaseToken, paused.taskId);
          } catch {
            // Best-effort cleanup for the temporary counterexample task.
          }
        }
        store.close();
      }
    });
  });

  it("P1-1: reopened database re-validates a legacy strict-policy approval against persisted facts and denies authorization", async () => {
    await withTempDir(async (tmpDir) => {
      const donorDir = path.join(tmpDir, "donor-runs");
      const donor = await runV02BFourRoleTask({
        evidenceBaseDir: donorDir,
        stateDbPath: path.join(tmpDir, "donor.sqlite"),
      });
      const donorReview = JSON.parse(
        await readFile(path.join(donorDir, donor.report!.candidates[1]!.reviewReportPath!), "utf8"),
      ) as Record<string, unknown>;

      const targetDir = path.join(tmpDir, "legacy-bad-runs");
      const targetDb = path.join(tmpDir, "legacy-bad.sqlite");
      const paused = await runV02BFourRoleTask({
        taskId: "task-v02b-strict-reopened",
        evidenceBaseDir: targetDir,
        stateDbPath: targetDb,
        independencePolicy: "strict_cross_model",
        independencePolicyExplicit: true,
        maxStagesToExecute: 6,
      });
      assert.equal(paused.paused, true);
      const detail = paused.detail!;
      const reviewNode = detail.nodes.find((n) => n.nodeType === "review" && n.round === 2 && n.status === "ready")!;
      const candB = detail.candidates.find((c) => c.round === 2)!;

      const store = new SqliteStateStore({ dbPath: targetDb });
      try {
        const orch = new TaskOrchestrator(store, targetDir);
        const lease = orch.acquireWorkspaceLease({
          workspaceKey: detail.task.workspaceKey,
          taskId: paused.taskId,
          reason: "P1-1 seeded legacy approval",
        });
        assert.equal(lease.acquired, true);
        if (!lease.acquired) return;
        const started = orch.startNodeAttempt({
          taskId: paused.taskId,
          nodeId: reviewNode.nodeId,
          executorKind: "mock",
          executionMode: "mock",
          workspaceLeaseToken: lease.lease.leaseToken,
        });
        assert.equal(started.started, true);
        if (!started.started) return;
        const forged = await buildIndependentSessionReviewForStrictTask({
          paused,
          evidenceDir: targetDir,
          donorReview,
          reviewAttemptId: started.attempt.attemptId,
          reviewerSessionId: "sess-legacy-bad-strict-reviewer",
        });
        const now = new Date().toISOString();
        store.updateAttempt({
          attemptId: started.attempt.attemptId,
          status: "completed",
          leaseStatus: "released",
          completionFingerprint: "legacy-bad-strict-approval",
          requestedModel: "mock-deterministic",
          modelVerificationStatus: "simulated_unverified",
          usageSource: "not_applicable",
          billingMode: "not_applicable",
          cliLaunchCount: 0,
          exitConfirmed: true,
          artifactSealed: true,
          artifactRefs: { reportPath: forged.reportRelPath, sessionId: "sess-legacy-bad-strict-reviewer" },
          failureCode: null,
          errorSummary: null,
          finishedAt: now,
        });
        store.updateNode({
          nodeId: reviewNode.nodeId,
          status: "completed",
          activeAttemptId: null,
          failureCode: null,
          resultSummary: "Seeded legacy bad strict approval",
          updatedAt: now,
        });
        store.insertEvidence({
          evidenceId: "ev-legacy-bad-strict-review",
          taskId: paused.taskId,
          nodeId: reviewNode.nodeId,
          attemptId: started.attempt.attemptId,
          candidateId: candB.candidateId,
          candidateDigest: candB.candidateDigest,
          requirementVersion: 1,
          verificationPlanVersion: reviewNode.verificationPlanVersion,
          evidenceType: "review_report",
          contentSha256: sha256Text(forged.reportText),
          filePath: forged.reportRelPath,
          summary: { forgedForPolicyTest: true },
          valid: true,
          createdAt: now,
        });
        store.updateCandidateStatus(candB.candidateId, "verified", now);
        const currentTask = store.getTask(paused.taskId)!;
        store.updateTask({
          taskId: paused.taskId,
          expectedStateVersion: currentTask.stateVersion,
          status: "ready_for_delivery",
          statusReason: "Seeded legacy bad strict approval",
          failureCode: null,
          updatedAt: now,
        });
        orch.releaseWorkspaceLease(detail.task.workspaceKey, lease.lease.leaseToken, paused.taskId);
      } finally {
        store.close();
      }

      const reopened = new SqliteStateStore({ dbPath: targetDb });
      try {
        const orch = new TaskOrchestrator(reopened, targetDir);
        const audit = orch.auditV02BEvidenceIntegrity(paused.taskId);
        assert.equal(audit.ok, false, "audit must reject strict policy report backed only by independent_session facts");
        const auth = orch.verifyCandidateAuthorization(paused.taskId, candB.candidateId, {
          requireVerificationAndReview: true,
        });
        assert.equal(auth.authorized, false);
        const recovery = await orch.inspectTaskRecovery(paused.taskId);
        assert.equal(recovery.verdict, "needs_inspection");
        assert.equal(reopened.getTask(paused.taskId)?.status, "needs_inspection");
      } finally {
        reopened.close();
      }
    });
  });

  it("P2-1: damaged verification_report={} on resume returns structured needs_inspection diagnostics without throwing", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "damaged-evidence.sqlite");
      const paused = await runV02BFourRoleTask({
        taskId: "task-v02b-damaged-verification-report",
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        maxStagesToExecute: 4,
      });
      assert.equal(paused.paused, true);
      const verEv = paused.detail!.evidences.find((e) => e.evidenceType === "verification_report")!;
      await writeFile(path.join(evidenceDir, verEv.filePath), "{}\n", "utf8");

      const resumedCli = await runCli([
        "task",
        "resume",
        paused.taskId,
        "--state-db",
        dbPath,
        "--json",
      ]);
      const parsed = JSON.parse(resumedCli.stdout) as V02BRunResult;
      assert.ok(parsed.report !== null, "resume must emit a structured report instead of an unhandled exception");
      assert.equal(parsed.report.taskStatus, "needs_inspection");
      assert.equal(parsed.report.deliveryEligible, false);
      assert.equal(parsed.report.failureCode, "candidate_evidence_mismatch");
      const traceA = parsed.report.candidates.find((c) => c.round === 1);
      assert.ok(traceA !== undefined);
      assert.equal(traceA.verificationPassed, null);
      assert.deepEqual(traceA.failedCriteria, []);
      assert.equal(traceA.authorization.authorized, false);
      const diagnostics = (traceA as unknown as { readonly diagnostics?: readonly string[] }).diagnostics;
      assert.ok(Array.isArray(diagnostics));
      assert.ok(diagnostics.some((item) => item.includes("verification_report")));

      const reopened = new SqliteStateStore({ dbPath });
      try {
        const orch = new TaskOrchestrator(reopened, evidenceDir);
        const detail = orch.getTaskDetail(paused.taskId)!;
        assert.equal(detail.task.status, "needs_inspection");
        for (const candidate of detail.candidates) {
          const auth = orch.verifyCandidateAuthorization(paused.taskId, candidate.candidateId, {
            requireVerificationAndReview: true,
          });
          assert.equal(auth.authorized, false);
        }
      } finally {
        reopened.close();
      }
    });
  });

  it("P2-2: successful V02-B summary requires final candidate, complete passing criteria, valid independence, and matching authorization", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "success-runs");
      const run = await runV02BFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: path.join(tmpDir, "success.sqlite"),
      });
      assert.equal(run.report?.status, "passed");
      const original = JSON.parse(
        await readFile(path.join(evidenceDir, run.report!.reportPath), "utf8"),
      ) as Record<string, unknown>;
      assert.equal(isV02BFourRoleReport(original), true);
      const originalAuth = original["finalAuthorization"] as Record<string, unknown>;
      const originalCriteria = original["criteriaResults"] as readonly Record<string, unknown>[];
      const originalCandidates = original["candidates"] as readonly Record<string, unknown>[];
      const originalIndependence = original["independence"] as Record<string, unknown>;
      const finalCandidateId = original["finalCandidateId"];

      const invalidVariants: readonly (readonly [string, Record<string, unknown>])[] = [
        ["empty candidates", { ...original, candidates: [] }],
        ["empty criteria", { ...original, criteriaResults: [] }],
        ["missing independence", { ...original, independence: null }],
        [
          "missing final candidate trace",
          { ...original, candidates: originalCandidates.filter((c) => c["candidateId"] !== finalCandidateId) },
        ],
        [
          "incomplete criteria",
          { ...original, criteriaResults: originalCriteria.slice(0, 3) },
        ],
        [
          "failed criterion on successful report",
          {
            ...original,
            criteriaResults: originalCriteria.map((c, index) =>
              index === originalCriteria.length - 1 ? { ...c, status: "fail" } : c,
            ),
          },
        ],
        [
          "authorization candidate digest mismatch",
          { ...original, finalAuthorization: { ...originalAuth, candidateDigest: "0".repeat(64) } },
        ],
        [
          "mock cannot claim strict cross-model certification",
          {
            ...original,
            requestedIndependencePolicy: "strict_cross_model",
            independence: {
              ...originalIndependence,
              policy: "strict_cross_model",
              passed: true,
              effectiveLevel: "strict_cross_model_verified",
              failureCode: null,
              developerModelVerified: true,
              reviewerModelVerified: true,
              differentModels: true,
              differentModelFamilies: true,
            },
          },
        ],
      ];
      for (const [label, variant] of invalidVariants) {
        assert.equal(isV02BFourRoleReport(variant), false, `${label} must be rejected as a successful summary`);
      }

      const failed = await runV02BFourRoleTask({
        evidenceBaseDir: path.join(tmpDir, "failed-runs"),
        stateDbPath: path.join(tmpDir, "failed.sqlite"),
        faults: { simulateZeroTestsOnRound: 1 },
      });
      assert.equal(failed.report?.status, "failed");
      assert.equal(isV02BFourRoleReport(failed.report), true, "failed report may omit independence and passing criteria");

      const blocked = await runV02BFourRoleTask({
        evidenceBaseDir: path.join(tmpDir, "blocked-runs"),
        stateDbPath: path.join(tmpDir, "blocked.sqlite"),
        requirement: "明显不匹配的退款网关需求",
      });
      assert.equal(blocked.report?.status, "blocked");
      assert.deepEqual(blocked.report?.candidates, []);
      assert.equal(isV02BFourRoleReport(blocked.report), true, "early blocked report may legitimately have no candidates");

      const cancelled = await runV02BFourRoleTask({
        evidenceBaseDir: path.join(tmpDir, "cancelled-runs"),
        stateDbPath: path.join(tmpDir, "cancelled.sqlite"),
        faults: { reviewerCleanReplayFault: "cancelled" },
      });
      assert.equal(cancelled.report?.status, "cancelled");
      assert.equal(isV02BFourRoleReport(cancelled.report), true, "cancelled report remains readable with reasonable omissions");
    });
  });

  it("P2-3: list excludes unreadable V02-B internal stage reports so every returned ID can be read by report", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const run = await runV02BFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: path.join(tmpDir, "list-report.sqlite"),
      });
      assert.equal(run.report?.status, "passed");
      const listRes = await runCli(["list", "--evidence-dir", evidenceDir, "--json"]);
      assert.equal(listRes.exitCode, 0, listRes.stderr);
      const ids = JSON.parse(listRes.stdout) as string[];
      assert.ok(ids.includes(run.report!.collabId), "summary report ID must be listed");
      assert.equal(
        ids.some((id) => id.startsWith("design-v02b-")),
        false,
        "V02-B design stage directories are internal evidence and must not be listed as readable reports",
      );
      assert.equal(
        ids.some((id) => id.startsWith("review-v02b-")),
        false,
        "V02-B review stage directories are internal evidence and must not be listed as readable reports",
      );
      for (const id of ids) {
        const reportRes = await runCli(["report", id, "--evidence-dir", evidenceDir, "--json"]);
        assert.equal(reportRes.exitCode, 0, `listed ID ${id} must be readable by report: ${reportRes.stderr}`);
        assert.doesNotThrow(() => JSON.parse(reportRes.stdout), `report ${id} must emit valid JSON`);
      }
    });
  });
});
