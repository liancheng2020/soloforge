import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { executeProcess } from "../src/processExecutor.js";
import { SqliteStateStore } from "../src/stateStore.js";
import { V02COrchestrator } from "../src/v02cOrchestrator.js";
import { resumeV02CFourRoleTask, runV02CFourRoleTask } from "../src/v02cRunner.js";
import { isV02CFourRoleReport, readV02CReport } from "../src/v02cReport.js";
import type { V02CFourRoleReport } from "../src/v02cTypes.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(CURRENT_DIR, "..", "..");
const CLI_JS = path.join(REPO_ROOT, "dist", "src", "cli.js");

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v02c-rework2-"));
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
  const result = await executeProcess({
    executable: process.execPath,
    args: [CLI_JS, ...args],
    cwd: REPO_ROOT,
    timeoutMs: 30_000,
  });
  return { exitCode: result.summary.exitCode, stdout: result.stdout, stderr: result.stderr };
}

function reportOf(result: { readonly report: V02CFourRoleReport | null }): V02CFourRoleReport {
  assert.ok(result.report !== null, "Expected finalized V02-C report.");
  return result.report;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

describe("V02-C second independent acceptance rework counterexamples", () => {
  it("P1-1 terminal resume revalidates current state/evidence/authorization and never returns stale passed after cancel or missing evidence", async () => {
    await withTempDir(async (tmpDir) => {
      const cancelledDir = path.join(tmpDir, "cancelled-runs");
      const cancelledDb = path.join(tmpDir, "cancelled.sqlite");
      const completed = await runV02CFourRoleTask({ evidenceBaseDir: cancelledDir, stateDbPath: cancelledDb, scenario: "normal" });
      const passed = reportOf(completed);
      assert.equal(passed.status, "passed");
      const oldCollabId = passed.collabId;
      const store = new SqliteStateStore({ dbPath: cancelledDb });
      let cancelState = "";
      try {
        cancelState = new V02COrchestrator(store, cancelledDir).cancelTask(completed.taskId, "Cancel after successful run.").cancellationState;
      } finally {
        store.close();
      }
      assert.equal(cancelState, "cancelled");
      const resumedAfterCancel = await resumeV02CFourRoleTask({ taskId: completed.taskId, evidenceBaseDir: cancelledDir, stateDbPath: cancelledDb });
      assert.notEqual(resumedAfterCancel.report?.status, "passed");
      assert.equal(resumedAfterCancel.report?.status, "cancelled");
      assert.equal(resumedAfterCancel.report?.taskStatus, "cancelled");
      assert.equal(resumedAfterCancel.report?.deliveryEligible, false);
      assert.notEqual(resumedAfterCancel.report?.collabId, oldCollabId);
      assert.equal((await readV02CReport(oldCollabId, cancelledDir)).status, "passed", "Historical passed report stays readable but cannot authorize current cancelled task.");
      const cliAfterCancel = await runCli(["task", "resume", completed.taskId, "--state-db", cancelledDb, "--evidence-dir", cancelledDir, "--json"]);
      assert.notEqual(cliAfterCancel.exitCode, 0);
      const cliCancelled = JSON.parse(cliAfterCancel.stdout) as { report: V02CFourRoleReport };
      assert.equal(cliCancelled.report.status, "cancelled");
      assert.equal(cliCancelled.report.deliveryEligible, false);
      assert.equal((await readV02CReport(cliCancelled.report.collabId, cancelledDir)).taskStatus, "cancelled");

      const scenarios: readonly {
        readonly name: string;
        readonly corrupt: (dbPath: string, evidenceDir: string) => Promise<void>;
      }[] = [
        {
          name: "design-report-missing",
          corrupt: async (dbPath) => {
            const raw = new DatabaseSync(dbPath);
            raw.exec("DELETE FROM evidences WHERE evidence_type = 'design_report'");
            raw.close();
          },
        },
        {
          name: "test-plan-missing",
          corrupt: async (dbPath) => {
            const raw = new DatabaseSync(dbPath);
            raw.exec("DELETE FROM evidences WHERE evidence_type IN ('test_plan', 'independent_cases')");
            raw.close();
          },
        },
        {
          name: "candidate-diff-file-missing",
          corrupt: async (_dbPath, evidenceDir) => {
            const raw = new DatabaseSync(_dbPath);
            let diffPath = "";
            try {
              const row = raw.prepare("SELECT diff_path FROM candidates ORDER BY created_at DESC LIMIT 1").get() as { diff_path?: string } | undefined;
              diffPath = row?.diff_path ?? "";
            } finally {
              raw.close();
            }
            assert.ok(diffPath.length > 0);
            await rm(path.join(evidenceDir, diffPath));
          },
        },
      ];
      for (const item of scenarios) {
        const evidenceDir = path.join(tmpDir, `${item.name}-runs`);
        const dbPath = path.join(tmpDir, `${item.name}.sqlite`);
        const completedCase = await runV02CFourRoleTask({ evidenceBaseDir: evidenceDir, stateDbPath: dbPath, scenario: "normal" });
        const original = reportOf(completedCase);
        assert.equal(original.status, "passed");
        await item.corrupt(dbPath, evidenceDir);
        const resumed = await resumeV02CFourRoleTask({ taskId: completedCase.taskId, evidenceBaseDir: evidenceDir, stateDbPath: dbPath });
        assert.equal(resumed.report?.status, "blocked", item.name);
        assert.equal(resumed.report?.taskStatus, "needs_inspection", item.name);
        assert.equal(resumed.report?.deliveryEligible, false, item.name);
        assert.equal((await readV02CReport(resumed.report!.collabId, evidenceDir)).deliveryEligible, false, item.name);
        const cli = await runCli(["task", "resume", completedCase.taskId, "--state-db", dbPath, "--evidence-dir", evidenceDir, "--json"]);
        assert.notEqual(cli.exitCode, 0, item.name);
        const cliParsed = JSON.parse(cli.stdout) as { report: V02CFourRoleReport };
        assert.equal(cliParsed.report.deliveryEligible, false, item.name);
        assert.equal(cliParsed.report.status, "blocked", item.name);
        const reopened = new SqliteStateStore({ dbPath });
        try {
          const orch = new V02COrchestrator(reopened, evidenceDir);
          assert.equal(reopened.getTask(completedCase.taskId)?.status, "needs_inspection", item.name);
          assert.equal(orch.verifyCandidateAuthorization(completedCase.taskId, original.finalCandidateId!).authorized, false, item.name);
        } finally {
          reopened.close();
        }
      }
    });
  });

  it("P1-2 losing design evidence immediately before approval rolls back every review success mutation", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      let hookObserved = false;
      let approvalNodeId = "";
      let approvalAttemptId = "";
      let approvalReviewReportPath = "";
      const result = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        scenario: "supplement_correct",
        faults: {
          beforeReviewCommit: (context) => {
            hookObserved = true;
            approvalNodeId = context.nodeId;
            approvalAttemptId = context.attemptId;
            approvalReviewReportPath = context.reviewReportPath;
            assert.ok(context.reviewReportPath.endsWith("report.json"));
            const raw = new DatabaseSync(dbPath);
            raw.exec("DELETE FROM evidences WHERE evidence_type = 'design_report'");
            raw.close();
          },
        },
      });
      assert.equal(hookObserved, true, "The rework regression must reach the real pre-commit approval seam.");
      const report = reportOf(result);
      assert.notEqual(report.status, "passed");
      assert.equal(report.deliveryEligible, false);
      assert.equal(report.finalAuthorization?.authorized ?? false, false);
      const reopened = new SqliteStateStore({ dbPath });
      try {
        const orch = new V02COrchestrator(reopened, evidenceDir);
        const detail = orch.getBaseOrchestrator().getTaskDetail(result.taskId)!;
        assert.equal(detail.task.status, "failed");
        assert.equal(detail.candidates.every((item) => item.status !== "verified"), true);
        assert.equal(detail.candidates.every((item) => item.status === "sealed" || item.status === "rejected" || item.status === "invalidated"), true);
        assert.equal(detail.evidences.some((item) => item.evidenceType === "review_report" && item.filePath === approvalReviewReportPath), false);
        assert.equal(reopened.listV02CDisagreements(result.taskId).some((item) => item.category === "candidate_passed"), false);
        assert.equal(detail.events.some((item) => item.eventType === "attempt_completed" && item.nodeId === approvalNodeId && item.attemptId === approvalAttemptId && item.processingResult === "applied"), false);
        assert.equal(orch.verifyCandidateAuthorization(result.taskId, detail.candidates[0]!.candidateId).authorized, false);
      } finally {
        reopened.close();
      }
      assert.equal((await readV02CReport(report.collabId, evidenceDir)).deliveryEligible, false);
      const cliRead = await runCli(["report", report.collabId, "--evidence-dir", evidenceDir, "--json"]);
      assert.equal(cliRead.exitCode, 0, cliRead.stderr);
      assert.equal((JSON.parse(cliRead.stdout) as V02CFourRoleReport).deliveryEligible, false);
    });
  });

  it("P1-3 Developer clean replay cancelled with exitConfirmed=false becomes unconfirmed_exit/needs_inspection, never cancelled", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const result = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        scenario: "normal",
        faults: { developerReplayFault: "cancelled_unconfirmed" },
      });
      const report = reportOf(result);
      assert.equal(report.status, "blocked");
      assert.equal(report.taskStatus, "needs_inspection");
      assert.equal(report.failureCode, "exit_unconfirmed");
      assert.equal(report.deliveryEligible, false);
      assert.equal(report.finalAuthorization?.authorized ?? false, false);
      const store = new SqliteStateStore({ dbPath });
      try {
        const task = store.getTask(result.taskId)!;
        assert.equal(task.status, "needs_inspection");
        assert.equal(task.failureCode, "exit_unconfirmed");
        const developer = store.listAttempts(result.taskId).filter((item) => item.role === "developer").at(-1)!;
        assert.equal(developer.status, "unconfirmed_exit");
        assert.equal(developer.exitConfirmed, false);
        assert.equal(developer.artifactSealed, false);
        assert.equal(store.getWorkspaceLease(task.workspaceKey)?.status, "blocked_unconfirmed_exit");
        assert.equal(store.listCandidates(result.taskId).length, 0);
        const orch = new V02COrchestrator(store, evidenceDir);
        const recovery = orch.inspectRecovery(result.taskId);
        assert.equal(recovery.verdict, "needs_inspection");
        assert.equal(recovery.canResume, false);
        const again = await resumeV02CFourRoleTask({ taskId: result.taskId, evidenceBaseDir: evidenceDir, stateDbPath: dbPath });
        assert.equal(again.report?.status, "blocked");
        assert.equal(again.report?.taskStatus, "needs_inspection");
        assert.equal(again.detail?.task.status, "needs_inspection");
        assert.equal(store.listAttempts(result.taskId).filter((item) => item.role === "reviewer").length, 0);
      } finally {
        store.close();
      }
    });
  });

  it("P1-3/P2-3 Verify cancellation prioritizes unconfirmed exit and confirmed cancellation stays cancelled across DB, report and repeated resume", async () => {
    await withTempDir(async (tmpDir) => {
      const unconfirmedDir = path.join(tmpDir, "unconfirmed-runs");
      const unconfirmedDb = path.join(tmpDir, "unconfirmed.sqlite");
      const unconfirmedResult = await runV02CFourRoleTask({
        evidenceBaseDir: unconfirmedDir,
        stateDbPath: unconfirmedDb,
        scenario: "normal",
        faults: { verifierCancellationFault: "cancelled_unconfirmed" },
      });
      const unconfirmed = reportOf(unconfirmedResult);
      assert.equal(unconfirmed.status, "blocked");
      assert.equal(unconfirmed.taskStatus, "needs_inspection");
      assert.equal(unconfirmed.failureCode, "exit_unconfirmed");
      assert.equal(unconfirmed.deliveryEligible, false);
      const unconfirmedStore = new SqliteStateStore({ dbPath: unconfirmedDb });
      try {
        const task = unconfirmedStore.getTask(unconfirmedResult.taskId)!;
        assert.equal(task.status, "needs_inspection");
        const verifier = unconfirmedStore.listAttempts(unconfirmedResult.taskId).filter((item) => item.role === "verifier").at(-1)!;
        assert.equal(verifier.status, "unconfirmed_exit");
        assert.equal(verifier.exitConfirmed, false);
        assert.equal(verifier.artifactSealed, false);
        assert.equal(unconfirmedStore.getWorkspaceLease(task.workspaceKey)?.status, "blocked_unconfirmed_exit");
        assert.equal(unconfirmedStore.listCandidates(unconfirmedResult.taskId)[0]!.status, "sealed");
        const orch = new V02COrchestrator(unconfirmedStore, unconfirmedDir);
        assert.equal(orch.verifyCandidateAuthorization(unconfirmedResult.taskId, unconfirmedStore.listCandidates(unconfirmedResult.taskId)[0]!.candidateId).authorized, false);
        const repeated = await resumeV02CFourRoleTask({ taskId: unconfirmedResult.taskId, evidenceBaseDir: unconfirmedDir, stateDbPath: unconfirmedDb });
        assert.equal(repeated.report?.taskStatus, "needs_inspection");
        assert.equal(repeated.report?.deliveryEligible, false);
        assert.equal(unconfirmedStore.listAttempts(unconfirmedResult.taskId).filter((item) => item.role === "verifier").length, 1);
        assert.equal(unconfirmedStore.listAttempts(unconfirmedResult.taskId).some((item) => item.role === "reviewer"), false);
      } finally {
        unconfirmedStore.close();
      }

      const confirmedDir = path.join(tmpDir, "confirmed-runs");
      const confirmedDb = path.join(tmpDir, "confirmed.sqlite");
      const confirmedResult = await runV02CFourRoleTask({
        evidenceBaseDir: confirmedDir,
        stateDbPath: confirmedDb,
        scenario: "normal",
        faults: { verifierCancellationFault: "cancelled_confirmed" },
      });
      const confirmed = reportOf(confirmedResult);
      assert.equal(confirmed.status, "cancelled");
      assert.equal(confirmed.taskStatus, "cancelled");
      assert.equal(confirmed.failureCode, "cancelled");
      assert.equal(confirmed.deliveryEligible, false);
      assert.equal(confirmed.finalAuthorization?.authorized ?? false, false);
      const confirmedStore = new SqliteStateStore({ dbPath: confirmedDb });
      try {
        const task = confirmedStore.getTask(confirmedResult.taskId)!;
        assert.equal(task.status, "cancelled");
        assert.equal(task.collabId, confirmed.collabId);
        assert.equal(confirmedStore.getWorkspaceLease(task.workspaceKey), null);
        const verifier = confirmedStore.listAttempts(confirmedResult.taskId).filter((item) => item.role === "verifier").at(-1)!;
        assert.equal(verifier.status, "cancelled");
        assert.equal(verifier.exitConfirmed, true);
        assert.equal(verifier.artifactSealed, true, "A confirmed cancellation may keep its sealed cancellation report; the candidate is still invalidated.");
        assert.equal(confirmedStore.listCandidates(confirmedResult.taskId)[0]!.status, "invalidated");
        const orch = new V02COrchestrator(confirmedStore, confirmedDir);
        assert.equal(orch.verifyCandidateAuthorization(confirmedResult.taskId, confirmedStore.listCandidates(confirmedResult.taskId)[0]!.candidateId).authorized, false);
      } finally {
        confirmedStore.close();
      }
      const cliRepeat = await runCli(["task", "resume", confirmedResult.taskId, "--state-db", confirmedDb, "--evidence-dir", confirmedDir, "--json"]);
      assert.notEqual(cliRepeat.exitCode, 0, "Cancelled is not a delivered success; structured JSON must still be returned.");
      const repeated = JSON.parse(cliRepeat.stdout) as { report: V02CFourRoleReport; resumed: boolean; detail: { task: { collabId: string | null } } };
      assert.equal(repeated.resumed, true);
      assert.equal(repeated.report.status, "cancelled");
      assert.equal(repeated.report.taskStatus, "cancelled");
      assert.equal(repeated.report.collabId, confirmed.collabId);
      assert.equal(repeated.detail.task.collabId, confirmed.collabId);
      assert.equal((await readV02CReport(repeated.report.collabId, confirmedDir)).deliveryEligible, false);
    });
  });

  it("P2-1 human decision followed by a real strict-policy terminal failure updates task.collabId to the latest terminal report", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const paused = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        scenario: "human_ambiguity",
        independencePolicy: "strict_cross_model",
        independencePolicyExplicit: true,
      });
      const waiting = reportOf(paused);
      assert.equal(waiting.status, "waiting_decision");
      assert.ok(waiting.pendingDecisionId !== null);
      assert.equal(paused.detail?.task.collabId, waiting.collabId);
      const waitingCollabId = waiting.collabId;
      const store = new SqliteStateStore({ dbPath });
      try {
        const decided = new V02COrchestrator(store, evidenceDir).decide({
          taskId: paused.taskId,
          decisionId: waiting.pendingDecisionId!,
          option: "url_only",
        });
        assert.equal(decided.accepted, true);
        assert.equal(decided.resultingRequirementVersion, 2);
      } finally {
        store.close();
      }
      const resumed = await resumeV02CFourRoleTask({ taskId: paused.taskId, evidenceBaseDir: evidenceDir, stateDbPath: dbPath });
      const terminal = reportOf(resumed);
      assert.equal(terminal.status, "blocked");
      assert.equal(terminal.taskStatus, "blocked");
      assert.equal(terminal.failureCode, "cross_model_unverified");
      assert.equal(terminal.deliveryEligible, false);
      assert.equal(terminal.finalAuthorization?.authorized ?? false, false);
      assert.notEqual(terminal.collabId, waitingCollabId);
      const reopened = new SqliteStateStore({ dbPath });
      try {
        const task = reopened.getTask(paused.taskId)!;
        assert.equal(task.status, "blocked");
        assert.equal(task.collabId, terminal.collabId, "task.collabId must point to the latest terminal failure, not waiting_decision.");
        assert.equal(task.collabId === waitingCollabId, false);
      } finally {
        reopened.close();
      }
      const cliRead = await runCli(["report", terminal.collabId, "--evidence-dir", evidenceDir, "--json"]);
      assert.equal(cliRead.exitCode, 0, cliRead.stderr);
      const cliReport = JSON.parse(cliRead.stdout) as V02CFourRoleReport;
      assert.equal(cliReport.taskStatus, "blocked");
      assert.equal(cliReport.failureCode, "cross_model_unverified");
      assert.equal(cliReport.deliveryEligible, false);
      assert.equal((await readV02CReport(waitingCollabId, evidenceDir)).status, "waiting_decision", "Historical waiting report remains readable.");
    });
  });

  it("P2-2 aggregate validator enforces strict independence facts, rejects authorized old/rejected candidates and couples passed/delivery/authorization", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const result = await runV02CFourRoleTask({ evidenceBaseDir: evidenceDir, stateDbPath: dbPath, scenario: "normal" });
      const valid = reportOf(result);
      assert.equal(isV02CFourRoleReport(valid), true);
      const tamperedDir = path.join(evidenceDir, "tampered-rework2");
      await mkdir(tamperedDir, { recursive: true });
      const variants: readonly [string, (record: Record<string, unknown>) => void][] = [
        ["strict-policy-unverified-models", (record) => {
          record["requestedIndependencePolicy"] = "strict_cross_model";
          const independence = record["independence"] as Record<string, unknown>;
          independence["policy"] = "strict_cross_model";
          independence["effectiveLevel"] = "strict_cross_model_verified";
          independence["developerModelVerified"] = false;
          independence["reviewerModelVerified"] = false;
        }],
        ["strict-policy-claims-verified-without-facts", (record) => {
          record["requestedIndependencePolicy"] = "strict_cross_model";
          const independence = record["independence"] as Record<string, unknown>;
          independence["policy"] = "strict_cross_model";
          independence["effectiveLevel"] = "strict_cross_model_verified";
          independence["differentModels"] = true;
          independence["differentModelFamilies"] = true;
          independence["developerCanonicalFamily"] = "openai";
          independence["reviewerCanonicalFamily"] = "other";
        }],
        ["rejected-old-candidate-authorized", (record) => {
          const candidates = record["candidates"] as Record<string, unknown>[];
          const oldAuth = cloneJson(candidates[0]!["authorization"] as Record<string, unknown>);
          oldAuth["authorized"] = true;
          oldAuth["failureCode"] = null;
          oldAuth["matchedEvidenceIds"] = ["old-ev-1", "old-ev-2"];
          candidates[0]!["authorization"] = oldAuth;
        }],
        ["passed-but-not-delivery-eligible", (record) => {
          record["deliveryEligible"] = false;
          const auth = record["finalAuthorization"] as Record<string, unknown>;
          auth["authorized"] = false;
          auth["failureCode"] = "candidate_not_authorized";
          auth["matchedEvidenceIds"] = [];
          record["finalAuthorization"] = auth;
          const candidates = record["candidates"] as Record<string, unknown>[];
          const traceAuth = candidates.at(-1)!["authorization"] as Record<string, unknown>;
          traceAuth["authorized"] = false;
          traceAuth["failureCode"] = "candidate_not_authorized";
          traceAuth["matchedEvidenceIds"] = [];
        }],
        ["not-passed-but-delivery-eligible", (record) => {
          record["status"] = "failed";
        }],
        ["passed-without-final-authorization", (record) => {
          record["deliveryEligible"] = false;
          record["finalAuthorization"] = null;
          const candidates = record["candidates"] as Record<string, unknown>[];
          const traceAuth = candidates.at(-1)!["authorization"] as Record<string, unknown>;
          traceAuth["authorized"] = false;
          traceAuth["failureCode"] = "candidate_not_authorized";
          traceAuth["matchedEvidenceIds"] = [];
        }],
      ];
      for (const [name, mutate] of variants) {
        const clone = cloneJson(valid) as unknown as Record<string, unknown>;
        mutate(clone);
        assert.equal(isV02CFourRoleReport(clone), false, `Variant ${name} must be rejected.`);
        const rel = `tampered-rework2/${name}.json`;
        await writeFile(path.join(evidenceDir, rel), `${JSON.stringify(clone, null, 2)}\n`, "utf8");
        const cli = await runCli(["report", path.join(evidenceDir, rel), "--json"]);
        assert.notEqual(cli.exitCode, 0, name);
        assert.match(cli.stderr, /not a valid SoloForge V02-C/i, name);
      }
      assert.equal((await readV02CReport(valid.collabId, evidenceDir)).deliveryEligible, true);
      const failedDir = path.join(tmpDir, "failed-runs");
      const failedDb = path.join(tmpDir, "failed.sqlite");
      const failed = reportOf(await runV02CFourRoleTask({ evidenceBaseDir: failedDir, stateDbPath: failedDb, scenario: "no_progress" }));
      assert.equal(isV02CFourRoleReport(failed), true);
      assert.equal((await readV02CReport(failed.collabId, failedDir)).failureCode, "no_progress_detected");
    });
  });
});
