import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { executeProcess } from "../src/processExecutor.js";
import { SqliteStateStore } from "../src/stateStore.js";
import { TaskOrchestrator } from "../src/taskOrchestrator.js";
import { resumeV02CFourRoleTask, runV02CFourRoleTask } from "../src/v02cRunner.js";
import { V02COrchestrator } from "../src/v02cOrchestrator.js";
import { isV02CFourRoleReport, readV02CReport } from "../src/v02cReport.js";
import type { V02BReviewReport } from "../src/v02bRunner.js";
import type { V02BVerificationReport } from "../src/v02bVerifier.js";
import type { V02CFourRoleReport } from "../src/v02cTypes.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(CURRENT_DIR, "..", "..");
const CLI_JS = path.join(REPO_ROOT, "dist", "src", "cli.js");

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v02c-rework-"));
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

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function reportOf(result: { readonly report: V02CFourRoleReport | null }): V02CFourRoleReport {
  assert.ok(result.report !== null, "Expected finalized V02-C report.");
  return result.report;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

async function pickReportFile(
  files: readonly string[],
  evidenceDir: string,
  predicate: (record: Readonly<Record<string, unknown>>) => boolean,
): Promise<{ readonly relPath: string; readonly text: string; readonly record: Record<string, unknown> }> {
  for (const relPath of files) {
    const text = await readFile(path.join(evidenceDir, relPath), "utf8");
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      if (predicate(record)) return { relPath, text, record };
    }
  }
  throw new Error("No matching report file found in fixture evidence.");
}

describe("V02-C first independent acceptance rework counterexamples", () => {
  it("P1-1 CLI resume validates all persisted config dimensions and honors --max-stages", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const pausedCli = await runCli([
        "task", "run", "--workflow-mode", "four_role_v02c", "--scenario", "supplement_correct",
        "--max-stages", "4", "--evidence-dir", evidenceDir, "--state-db", dbPath, "--json",
      ]);
      assert.equal(pausedCli.exitCode, 0, pausedCli.stderr);
      const paused = JSON.parse(pausedCli.stdout) as { taskId: string; paused: boolean; report: V02CFourRoleReport | null; detail: { task: { workspaceKey: string; stateVersion: number }; attempts: unknown[] } };
      assert.equal(paused.paused, true);
      assert.equal(paused.report, null);
      const attemptsBefore = paused.detail.attempts.length;
      const stateVersionBefore = paused.detail.task.stateVersion;
      const conflicts: readonly string[][] = [
        ["--independence-policy", "strict_cross_model"],
        ["--requirement", "A conflicting requirement must not be ignored."],
        ["--workspace-key", "another-workspace"],
        ["--evidence-dir", path.join(tmpDir, "other-runs")],
        ["--timeout-ms", "23456"],
        ["--limit-rework", "1"],
        ["--scenario", "no_progress"],
      ];
      for (const conflict of conflicts) {
        const hasEvidenceOverride = conflict.includes("--evidence-dir");
        const rejected = await runCli([
          "task", "resume", paused.taskId, ...conflict,
          "--state-db", dbPath, ...(hasEvidenceOverride ? [] : ["--evidence-dir", evidenceDir]), "--json",
        ]);
        assert.notEqual(rejected.exitCode, 0, `Conflict ${conflict.join(" ")} must be rejected.\n${rejected.stdout}\n${rejected.stderr}`);
        const parsed = JSON.parse(rejected.stdout) as { report: V02CFourRoleReport | null; paused: boolean };
        assert.equal(parsed.paused, false);
        assert.equal(parsed.report?.status, "blocked", `Conflict ${conflict.join(" ")} must return blocked diagnostic.`);
        assert.equal(parsed.report?.failureCode, "config_snapshot_mismatch");
        assert.equal(parsed.report?.deliveryEligible, false);
        assert.equal((await readV02CReport(parsed.report!.collabId, evidenceDir)).failureCode, "config_snapshot_mismatch");
        const probe = new SqliteStateStore({ dbPath });
        try {
          assert.equal(probe.listAttempts(paused.taskId).length, attemptsBefore, `Rejected resume ${conflict.join(" ")} must not dispatch a role.`);
          assert.equal(probe.getTask(paused.taskId)?.stateVersion, stateVersionBefore, `Rejected resume ${conflict.join(" ")} must not mutate task state.`);
          assert.equal(probe.getTask(paused.taskId)?.status, "running");
        } finally {
          probe.close();
        }
      }
      const ordinaryConflict = await runCli([
        "task", "resume", paused.taskId, "--independence-policy", "strict_cross_model",
        "--state-db", dbPath, "--evidence-dir", evidenceDir,
      ]);
      assert.notEqual(ordinaryConflict.exitCode, 0);
      assert.match(ordinaryConflict.stdout, /config_snapshot_mismatch/);
      assert.match(ordinaryConflict.stdout, /deliveryEligible=false/i);
      const limited = await runCli([
        "task", "resume", paused.taskId, "--max-stages", "1",
        "--state-db", dbPath, "--evidence-dir", evidenceDir, "--json",
      ]);
      assert.equal(limited.exitCode, 0, limited.stderr);
      const limitedParsed = JSON.parse(limited.stdout) as { paused: boolean; report: V02CFourRoleReport | null; detail: { attempts: { role: string }[] } };
      assert.equal(limitedParsed.paused, true, "--max-stages 1 must be propagated to V02-C resume.");
      assert.equal(limitedParsed.report, null);
      assert.equal(limitedParsed.detail.attempts.filter((item) => item.role === "reviewer").length, 1);
      assert.equal(limitedParsed.detail.attempts.length, attemptsBefore + 1);
    });
  });

  it("P1-2 real Developer execution is timed and rejected instead of recording 0ms or clean_replay_failed", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const result = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        scenario: "normal",
        limits: { maxStageMs: 20, maxTaskMs: 100 },
        // Keep the Developer on wall time, but do not let slow setup I/O consume its test budget.
        clock: { now: Date.now },
        faults: { stageDurationsMs: { design: 1, test_plan: 1 }, roleDelaysMs: { develop: 80 } },
      });
      const report = reportOf(result);
      assert.equal(report.status, "timed_out");
      assert.equal(report.failureCode, "stage_timeout");
      assert.equal(report.deliveryEligible, false);
      assert.ok(report.usage.elapsedExecutionMs > 20, `Developer wall time must be settled beyond the 20ms limit; got ${String(report.usage.elapsedExecutionMs)}ms.`);
      assert.equal(report.candidates.length, 0, "Timed-out Developer work must not seal a candidate.");
      const store = new SqliteStateStore({ dbPath });
      try {
        const attempts = store.listAttempts(result.taskId);
        const developer = attempts.find((item) => item.role === "developer");
        assert.ok(developer !== undefined);
        assert.equal(developer.status, "timed_out");
        assert.equal(developer.exitConfirmed, true);
        const developerEvidence = store.listEvidences(result.taskId).filter((item) => item.nodeId === developer.nodeId);
        assert.equal(developerEvidence.length, 0, "No developer report/diff evidence may be committed after timeout.");
        const wallMs = Date.parse(developer.finishedAt!) - Date.parse(developer.startedAt);
        const ledger = store.listV02CUsage(result.taskId).find((item) => item.attemptId === developer.attemptId);
        assert.ok(ledger !== undefined);
        assert.ok(ledger.elapsedMs > 20, `Ledger must contain real elapsed time, got ${String(ledger.elapsedMs)}ms (attempt wall=${String(wallMs)}ms).`);
        assert.ok(Math.abs(ledger.elapsedMs - wallMs) <= 5, `Ledger ${String(ledger.elapsedMs)}ms should agree with attempt wall ${String(wallMs)}ms.`);
        assert.equal(store.getTask(result.taskId)?.status, "failed");
      } finally {
        store.close();
      }
    });
  });

  it("P1-2 restart preserves actual elapsed time and remaining cumulative budget; exact-boundary clock is controlled", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "restart-runs");
      const dbPath = path.join(tmpDir, "restart.sqlite");
      const phase1 = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        scenario: "normal",
        maxStagesToExecute: 2,
        limits: { maxStageMs: 100, maxTaskMs: 100 },
        faults: { roleDelaysMs: { design: 5, test_plan: 5, develop: 120 } },
      });
      assert.equal(phase1.paused, true);
      const firstStore = new SqliteStateStore({ dbPath });
      let elapsedAfterDesignAndTester = 0;
      try {
        const orch = new V02COrchestrator(firstStore, evidenceDir);
        elapsedAfterDesignAndTester = orch.getUsage(phase1.taskId).elapsedExecutionMs;
        assert.ok(elapsedAfterDesignAndTester > 0, "Designer/Tester real work must already be recorded.");
        assert.equal(firstStore.listAttempts(phase1.taskId).filter((item) => item.role === "developer").length, 0);
      } finally {
        firstStore.close();
      }
      const resumed = await resumeV02CFourRoleTask({ taskId: phase1.taskId, evidenceBaseDir: evidenceDir, stateDbPath: dbPath });
      const report = reportOf(resumed);
      assert.equal(report.status, "timed_out");
      assert.equal(report.failureCode, "task_time_limit");
      assert.equal(report.deliveryEligible, false);
      assert.equal(report.candidates.length, 0);
      assert.ok(report.usage.elapsedExecutionMs > 100);
      assert.equal(report.usage.remaining.taskExecutionMs, 0);
      const reopened = new SqliteStateStore({ dbPath });
      try {
        const developer = reopened.listAttempts(phase1.taskId).find((item) => item.role === "developer");
        assert.ok(developer !== undefined);
        assert.equal(developer.status, "timed_out");
        assert.ok((reopened.listV02CUsage(phase1.taskId).find((item) => item.attemptId === developer.attemptId)?.elapsedMs ?? 0) > 0);
        assert.equal(reopened.getTask(phase1.taskId)?.status, "failed");
      } finally {
        reopened.close();
      }

      const boundaryDir = path.join(tmpDir, "boundary-runs");
      const boundaryDb = path.join(tmpDir, "boundary.sqlite");
      const boundary = await runV02CFourRoleTask({
        evidenceBaseDir: boundaryDir,
        stateDbPath: boundaryDb,
        scenario: "task_time_limit",
        limits: { maxStageMs: 100, maxTaskMs: 100 },
        faults: { stageDurationsMs: { design: 100 } },
      });
      const boundaryReport = reportOf(boundary);
      assert.equal(boundaryReport.status, "timed_out");
      assert.equal(boundaryReport.failureCode, "task_time_limit");
      assert.equal(boundaryReport.usage.elapsedExecutionMs, 100);
      assert.equal(boundaryReport.usage.roleStarts, 1, "After exact budget consumption, Tester must not be dispatched.");
    });
  });

  it("P1-3 pre-aborted invocation dispatches no role; pre-aborted resume before Reviewer cancels without authorization", async () => {
    await withTempDir(async (tmpDir) => {
      const preAborted = new AbortController();
      preAborted.abort(new Error("Cancelled before dispatch"));
      const newDir = path.join(tmpDir, "preabort-runs");
      const newDb = path.join(tmpDir, "preabort.sqlite");
      const newRun = await runV02CFourRoleTask({ evidenceBaseDir: newDir, stateDbPath: newDb, scenario: "normal", signal: preAborted.signal });
      assert.equal(newRun.report?.status, "cancelled");
      assert.equal(newRun.report?.taskStatus, "cancelled");
      assert.equal(newRun.report?.deliveryEligible, false);
      assert.equal(newRun.report?.usage.roleStarts, 0);
      assert.equal(newRun.detail?.attempts.length, 0);
      assert.equal(newRun.report?.finalAuthorization?.authorized ?? false, false);

      const evidenceDir = path.join(tmpDir, "review-runs");
      const dbPath = path.join(tmpDir, "review.sqlite");
      const paused = await runV02CFourRoleTask({ evidenceBaseDir: evidenceDir, stateDbPath: dbPath, scenario: "supplement_correct", maxStagesToExecute: 4 });
      assert.equal(paused.paused, true);
      const pausedStore = new SqliteStateStore({ dbPath });
      let usageBefore = 0;
      try {
        const detail = new TaskOrchestrator(pausedStore, evidenceDir).getTaskDetail(paused.taskId)!;
        assert.equal(detail.nodes.some((item) => item.nodeType === "review" && item.status === "ready"), true);
        usageBefore = new V02COrchestrator(pausedStore, evidenceDir).getUsage(paused.taskId).roleStarts;
      } finally {
        pausedStore.close();
      }
      const abortReview = new AbortController();
      abortReview.abort(new Error("Cancelled immediately before Reviewer resume"));
      const cancelled = await resumeV02CFourRoleTask({ taskId: paused.taskId, evidenceBaseDir: evidenceDir, stateDbPath: dbPath, signal: abortReview.signal });
      assert.equal(cancelled.report?.status, "cancelled");
      assert.equal(cancelled.report?.taskStatus, "cancelled");
      assert.equal(cancelled.report?.deliveryEligible, false);
      assert.equal(cancelled.report?.usage.roleStarts, usageBefore);
      const reopened = new SqliteStateStore({ dbPath });
      try {
        const orch = new V02COrchestrator(reopened, evidenceDir);
        const detail = orch.getBaseOrchestrator().getTaskDetail(paused.taskId)!;
        assert.equal(detail.attempts.filter((item) => item.role === "reviewer").length, 0);
        assert.equal(detail.candidates[0]!.status, "invalidated");
        const auth = orch.verifyCandidateAuthorization(paused.taskId, detail.candidates[0]!.candidateId);
        assert.equal(auth.authorized, false);
        assert.equal(auth.failureCode, "task_cancelled");
        assert.equal(orch.getUsage(paused.taskId).roleStarts, usageBefore);
        assert.equal(reopened.listEvidences(paused.taskId).some((item) => item.evidenceType === "review_report"), false);
      } finally {
        reopened.close();
      }
    });
  });

  it("P1-3 cross-connection cancel during real Developer execution reports cancelling, reaps confirmed exit and preserves evidence without authorization", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const runPromise = runV02CFourRoleTask({ evidenceBaseDir: evidenceDir, stateDbPath: dbPath, scenario: "normal", taskId: "task-v02c-cancel-live", faults: { roleDelaysMs: { develop: 180 } } });
      let cancelResult: { cancellationState: string; activeHolderPid: number | null } | null = null;
      for (let i = 0; i < 200; i += 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
        if (!existsSync(dbPath)) continue;
        const probe = new SqliteStateStore({ dbPath });
        try {
          const runningDeveloper = probe.listAttempts("task-v02c-cancel-live").some((item) => item.role === "developer" && item.status === "running");
          if (runningDeveloper) {
            const orch = new V02COrchestrator(probe, evidenceDir);
            const rawCancel: unknown = orch.cancelTask("task-v02c-cancel-live", "Cross-connection cancellation during Developer execution.");
            cancelResult = {
              cancellationState:
                typeof rawCancel === "object" && rawCancel !== null && "cancellationState" in rawCancel
                  ? String((rawCancel as { cancellationState: unknown }).cancellationState)
                  : "missing",
              activeHolderPid:
                typeof rawCancel === "object" && rawCancel !== null && "activeHolderPid" in rawCancel && typeof (rawCancel as { activeHolderPid: unknown }).activeHolderPid === "number"
                  ? (rawCancel as { activeHolderPid: number }).activeHolderPid
                  : null,
            };
            break;
          }
        } finally {
          probe.close();
        }
      }
      assert.ok(cancelResult !== null, "Test must observe the running Developer attempt before cancelling.");
      assert.equal(cancelResult.cancellationState, "cancelling");
      assert.ok(cancelResult.activeHolderPid !== null);
      const result = await runPromise;
      assert.equal(result.report?.status, "cancelled", `got ${String(result.report?.status)} ${String(result.report?.failureCode)} ${String(result.report?.sanitizedError)}`);
      assert.equal(result.report?.taskStatus, "cancelled");
      assert.equal(result.report?.deliveryEligible, false);
      const reopened = new SqliteStateStore({ dbPath });
      try {
        const task = reopened.getTask("task-v02c-cancel-live")!;
        assert.equal(task.status, "cancelled");
        const developer = reopened.listAttempts(task.taskId).filter((item) => item.role === "developer").at(-1)!;
        assert.equal(developer.status, "cancelled");
        assert.equal(developer.exitConfirmed, true);
        assert.equal(developer.artifactSealed, false);
        assert.equal(reopened.listCandidates(task.taskId).length, 0);
        assert.equal(reopened.getWorkspaceLease(task.workspaceKey), null, "Confirmed cancellation must release the workspace reservation.");
        const orch = new V02COrchestrator(reopened, evidenceDir);
        assert.equal(orch.getUsage(task.taskId).roleStarts, 3);
        assert.equal(reopened.listEvidences(task.taskId).some((item) => item.evidenceType === "design_report"), true, "Historical evidence remains preserved.");
      } finally {
        reopened.close();
      }
    });
  });

  it("P1-3 real OS child process observes cancelling, confirms exit, releases the lease and returns cancelled without authorization", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "os-cancel-runs");
      const dbPath = path.join(tmpDir, "os-cancel.sqlite");
      const taskId = "task-v02c-cancel-os";
      const script = `
        import { runV02CFourRoleTask } from './dist/src/v02cRunner.js';
        const result = await runV02CFourRoleTask({
          evidenceBaseDir: process.env.V02C_CANCEL_EVIDENCE,
          stateDbPath: process.env.V02C_CANCEL_DB,
          taskId: process.env.V02C_CANCEL_TASK,
          scenario: 'normal',
          faults: { roleDelaysMs: { develop: 1000 } },
        });
        process.stdout.write(JSON.stringify({ report: result.report, detail: result.detail }));
      `;
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          V02C_CANCEL_EVIDENCE: evidenceDir,
          V02C_CANCEL_DB: dbPath,
          V02C_CANCEL_TASK: taskId,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
      const exitPromise = new Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>((resolve) => {
        child.once("exit", (code, signal) => resolve({ code, signal }));
      });
      let cancelResult: { readonly cancellationState: string; readonly activeHolderPid: number | null } | null = null;
      try {
        for (let i = 0; i < 400; i += 1) {
          await new Promise<void>((resolve) => setTimeout(resolve, 10));
          if (!existsSync(dbPath)) continue;
          const probe = new SqliteStateStore({ dbPath });
          try {
            const runningDeveloper = probe.listAttempts(taskId).some((item) => item.role === "developer" && item.status === "running");
            if (runningDeveloper) {
              cancelResult = new V02COrchestrator(probe, evidenceDir).cancelTask(taskId, "Parent OS process cancelled the running child task.");
              break;
            }
          } finally {
            probe.close();
          }
        }
        assert.ok(cancelResult !== null, "Parent must observe running Developer attempt in child OS process.");
        assert.equal(cancelResult.cancellationState, "cancelling");
        assert.equal(cancelResult.activeHolderPid, child.pid);
        const exit = await exitPromise;
        assert.equal(exit.code, 0, `child exit=${String(exit.code)} signal=${String(exit.signal)} stderr=${stderr}`);
        const childResult = JSON.parse(stdout) as { report: V02CFourRoleReport; detail: { task: { status: string }; attempts: { role: string; status: string; exitConfirmed: boolean | null }[] } };
        assert.equal(childResult.report.status, "cancelled");
        assert.equal(childResult.report.taskStatus, "cancelled");
        assert.equal(childResult.report.deliveryEligible, false);
        assert.equal(childResult.report.finalAuthorization?.authorized ?? false, false);
        const reopened = new SqliteStateStore({ dbPath });
        try {
          const task = reopened.getTask(taskId)!;
          assert.equal(task.status, "cancelled");
          assert.equal(reopened.getWorkspaceLease(task.workspaceKey), null);
          const developer = reopened.listAttempts(taskId).filter((item) => item.role === "developer").at(-1)!;
          assert.equal(developer.status, "cancelled");
          assert.equal(developer.exitConfirmed, true);
          assert.equal(reopened.listCandidates(taskId).length, 0);
          assert.equal(reopened.listEvidences(taskId).some((item) => item.evidenceType === "design_report"), true);
        } finally {
          reopened.close();
        }
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await exitPromise;
      }
    });
  });

  it("P1-4 deleting test plan or design evidence denies both generic and V02-C authorization and recovery", async () => {
    await withTempDir(async (tmpDir) => {
      const missingPlanDir = path.join(tmpDir, "missing-plan-runs");
      const missingPlanDb = path.join(tmpDir, "missing-plan.sqlite");
      const missingPlanRun = await runV02CFourRoleTask({ evidenceBaseDir: missingPlanDir, stateDbPath: missingPlanDb, scenario: "normal" });
      const missingPlanReport = reportOf(missingPlanRun);
      assert.equal(missingPlanReport.status, "passed");
      const rawA = new DatabaseSync(missingPlanDb);
      rawA.exec("DELETE FROM evidences WHERE evidence_type IN ('test_plan', 'independent_cases')");
      rawA.close();
      const storeA = new SqliteStateStore({ dbPath: missingPlanDb });
      try {
        const generic = new TaskOrchestrator(storeA, missingPlanDir);
        const strict = new V02COrchestrator(storeA, missingPlanDir);
        const candidateId = missingPlanReport.candidates.at(-1)!.candidateId;
        assert.equal(generic.verifyCandidateAuthorization(missingPlanReport.taskId, candidateId).authorized, false, "Generic TaskOrchestrator must not use its loose path for V02-C.");
        assert.equal(generic.verifyCandidateAuthorization(missingPlanReport.taskId, candidateId, { requireVerificationAndReview: true }).authorized, false);
        assert.equal(strict.verifyCandidateAuthorization(missingPlanReport.taskId, candidateId).authorized, false);
        const genericInspection = await generic.inspectTaskRecovery(missingPlanReport.taskId);
        const strictInspection = strict.inspectRecovery(missingPlanReport.taskId);
        assert.equal(genericInspection.verdict, "needs_inspection");
        assert.equal(strictInspection.verdict, "needs_inspection");
        assert.equal(genericInspection.blockers.length > 0 && strictInspection.blockers.length > 0, true);
      } finally {
        storeA.close();
      }

      const missingDesignDir = path.join(tmpDir, "missing-design-runs");
      const missingDesignDb = path.join(tmpDir, "missing-design.sqlite");
      const missingDesignRun = await runV02CFourRoleTask({ evidenceBaseDir: missingDesignDir, stateDbPath: missingDesignDb, scenario: "normal" });
      const missingDesignReport = reportOf(missingDesignRun);
      const rawB = new DatabaseSync(missingDesignDb);
      rawB.exec("DELETE FROM evidences WHERE evidence_type = 'design_report'");
      rawB.close();
      const storeB = new SqliteStateStore({ dbPath: missingDesignDb });
      try {
        const generic = new TaskOrchestrator(storeB, missingDesignDir);
        const strict = new V02COrchestrator(storeB, missingDesignDir);
        const candidateId = missingDesignReport.candidates.at(-1)!.candidateId;
        assert.equal(strict.verifyCandidateAuthorization(missingDesignReport.taskId, candidateId).authorized, false, "V02-C authorization must bind and revalidate the design report.");
        assert.equal(generic.verifyCandidateAuthorization(missingDesignReport.taskId, candidateId).authorized, false);
        assert.equal((await generic.inspectTaskRecovery(missingDesignReport.taskId)).verdict, "needs_inspection");
        assert.equal(strict.inspectRecovery(missingDesignReport.taskId).verdict, "needs_inspection");
      } finally {
        storeB.close();
      }
    });
  });

  it("P1-5 commitReview rejects approve disposition when the sealed report is foreign or not delivery eligible without mutating state", async () => {
    await withTempDir(async (tmpDir) => {
      const targetDir = path.join(tmpDir, "target-runs");
      const targetDb = path.join(tmpDir, "target.sqlite");
      const target = await runV02CFourRoleTask({ evidenceBaseDir: targetDir, stateDbPath: targetDb, scenario: "supplement_correct", maxStagesToExecute: 4 });
      assert.equal(target.paused, true);
      const donorDir = path.join(tmpDir, "donor-runs");
      const donorDb = path.join(tmpDir, "donor.sqlite");
      const donor = await runV02CFourRoleTask({ evidenceBaseDir: donorDir, stateDbPath: donorDb, scenario: "supplement_correct" });
      const donorReport = reportOf(donor);
      const foreignReview = await pickReportFile(donorReport.candidates[0]!.reviewReportPaths, donorDir, (record) => record["deliveryEligible"] === true);
      const store = new SqliteStateStore({ dbPath: targetDb });
      try {
        const orch = new V02COrchestrator(store, targetDir);
        const detail = orch.getBaseOrchestrator().getTaskDetail(target.taskId)!;
        const reviewNode = detail.nodes.find((item) => item.nodeType === "review" && item.status === "ready")!;
        const candidate = detail.candidates[0]!;
        const lease = orch.acquireWorkspaceLease({ workspaceKey: detail.task.workspaceKey, taskId: target.taskId });
        assert.equal(lease.acquired, true);
        if (!lease.acquired) return;
        const started = orch.startAttempt({ taskId: target.taskId, nodeId: reviewNode.nodeId, executorKind: "mock", executionMode: "mock", workspaceLeaseToken: lease.lease.leaseToken });
        assert.equal(started.started, true);
        if (!started.started) return;
        const forgedRel = "forged-foreign-review.json";
        await writeFile(path.join(targetDir, forgedRel), foreignReview.text, "utf8");
        const forgedReport = foreignReview.record as unknown as V02BReviewReport;
        assert.throws(
          () => orch.commitReview({
            node: started.node,
            attempt: started.attempt,
            elapsedMs: 1,
            candidate,
            report: forgedReport,
            reportRelPath: forgedRel,
            reportSha256: sha256(foreignReview.text),
            disposition: "approve",
          }),
          /report|task|evidence|approve|delivery|mismatch|invalid|sealed/i,
        );
        const after = orch.getBaseOrchestrator().getTaskDetail(target.taskId)!;
        assert.equal(after.task.status, "running");
        assert.equal(store.getCandidate(candidate.candidateId)?.status, "sealed");
        assert.equal(store.getNode(reviewNode.nodeId)?.status, "running");
        assert.equal(store.getAttempt(started.attempt.attemptId)?.status, "running");
        assert.equal(after.evidences.some((item) => item.evidenceType === "review_report"), false);
        assert.equal(store.listV02CDisagreements(target.taskId).some((item) => item.category === "candidate_passed"), false);
        orch.releaseWorkspaceLease(detail.task.workspaceKey, lease.lease.leaseToken, target.taskId);
      } finally {
        store.close();
      }
    });
  });

  it("P1-5 commitVerification validates report identity, bindings and disk content inside the transaction", async () => {
    await withTempDir(async (tmpDir) => {
      const targetDir = path.join(tmpDir, "verify-target-runs");
      const targetDb = path.join(tmpDir, "verify-target.sqlite");
      const target = await runV02CFourRoleTask({ evidenceBaseDir: targetDir, stateDbPath: targetDb, scenario: "normal", maxStagesToExecute: 3 });
      assert.equal(target.paused, true);
      const donorDir = path.join(tmpDir, "verify-donor-runs");
      const donorDb = path.join(tmpDir, "verify-donor.sqlite");
      const donor = await runV02CFourRoleTask({ evidenceBaseDir: donorDir, stateDbPath: donorDb, scenario: "normal" });
      const donorReport = reportOf(donor);
      const donorStore = new SqliteStateStore({ dbPath: donorDb });
      let foreignVerification: { relPath: string; text: string; record: V02BVerificationReport };
      try {
        const ev = donorStore.listEvidences(donorReport.taskId).find((item) => item.evidenceType === "verification_report" && item.summary["passed"] === true)!;
        const text = await readFile(path.join(donorDir, ev.filePath), "utf8");
        foreignVerification = { relPath: ev.filePath, text, record: JSON.parse(text) as V02BVerificationReport };
      } finally {
        donorStore.close();
      }
      const store = new SqliteStateStore({ dbPath: targetDb });
      try {
        const orch = new V02COrchestrator(store, targetDir);
        const detail = orch.getBaseOrchestrator().getTaskDetail(target.taskId)!;
        const verifyNode = detail.nodes.find((item) => item.nodeType === "verify" && item.status === "ready")!;
        const candidate = detail.candidates[0]!;
        const lease = orch.acquireWorkspaceLease({ workspaceKey: detail.task.workspaceKey, taskId: target.taskId });
        assert.equal(lease.acquired, true);
        if (!lease.acquired) return;
        const started = orch.startAttempt({ taskId: target.taskId, nodeId: verifyNode.nodeId, executorKind: "programmatic_verifier", executionMode: "programmatic", workspaceLeaseToken: lease.lease.leaseToken });
        assert.equal(started.started, true);
        if (!started.started) return;
        const forgedRel = "forged-foreign-verification.json";
        await writeFile(path.join(targetDir, forgedRel), foreignVerification.text, "utf8");
        const diffText = await readFile(path.join(targetDir, candidate.diffPath), "utf8");
        assert.throws(
          () => orch.commitVerification({
            node: started.node,
            attempt: started.attempt,
            elapsedMs: 1,
            candidate,
            report: foreignVerification.record,
            reportRelPath: forgedRel,
            reportSha256: sha256(foreignVerification.text),
            diffText,
          }),
          /report|task|candidate|evidence|mismatch|invalid|plan/i,
        );
        const after = orch.getBaseOrchestrator().getTaskDetail(target.taskId)!;
        assert.equal(after.task.status, "running");
        assert.equal(store.getNode(verifyNode.nodeId)?.status, "running");
        assert.equal(store.getAttempt(started.attempt.attemptId)?.status, "running");
        assert.equal(after.evidences.some((item) => item.evidenceType === "verification_report"), false);
        assert.equal(after.nodes.some((item) => item.nodeType === "review"), false);
        orch.releaseWorkspaceLease(detail.task.workspaceKey, lease.lease.leaseToken, target.taskId);
      } finally {
        store.close();
      }
    });
  });

  it("P1-6 supplemental plan selection is revision-bound and stable across 20 identical-timestamp runs and reopen", async () => {
    await withTempDir(async (tmpDir) => {
      for (let runIndex = 0; runIndex < 20; runIndex += 1) {
        const evidenceDir = path.join(tmpDir, `runs-${String(runIndex)}`);
        const dbPath = path.join(tmpDir, `state-${String(runIndex)}.sqlite`);
        const clock = { now: () => 1_800_000_000_000 };
        const result = await runV02CFourRoleTask({ evidenceBaseDir: evidenceDir, stateDbPath: dbPath, scenario: "supplement_defect", clock });
        const report = reportOf(result);
        assert.equal(report.status, "passed", `run ${String(runIndex)} failed: ${String(report.failureCode)} ${report.stopReason}`);
        assert.equal(report.deliveryEligible, true);
        assert.equal(report.planRevisions.length, 2, `run ${String(runIndex)} must use exactly the original and one supplemental revision.`);
        assert.deepEqual(report.planRevisions.map((item) => item.revision), [1, 2]);
        assert.equal(report.verificationPlanVersion, report.planRevisions[1]!.verificationPlanVersion);
        assert.equal(report.finalAuthorization?.verificationPlanVersion, report.planRevisions[1]!.verificationPlanVersion);
        assert.equal(report.candidates[0]!.verificationPlanVersions.includes(report.planRevisions[1]!.verificationPlanVersion), true);
        assert.equal(report.candidates[1]!.verificationPlanVersions.includes(report.planRevisions[1]!.verificationPlanVersion), true);
        assert.equal(report.failureObservations.length, 1);
        assert.equal(report.failureObservations[0]!.verificationPlanVersion, report.planRevisions[1]!.verificationPlanVersion);
        const store = new SqliteStateStore({ dbPath });
        try {
          const orch = new V02COrchestrator(store, evidenceDir, { now: () => clock.now() });
          const reopenedPlan = orch.latestPlanArtifacts(result.taskId, report.requirementVersion);
          assert.equal(reopenedPlan?.plan.verificationPlanVersion, report.planRevisions[1]!.verificationPlanVersion);
          assert.equal(orch.verifyCandidateAuthorization(result.taskId, report.finalCandidateId!).authorized, true);
        } finally {
          store.close();
        }
      }
    });
  });

  it("P2-1 resuming a successful task is idempotent and never replaces its valid report or collabId", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const completed = await runV02CFourRoleTask({ evidenceBaseDir: evidenceDir, stateDbPath: dbPath, scenario: "normal" });
      const original = reportOf(completed);
      assert.equal(original.status, "passed");
      const originalCollabId = original.collabId;
      const originalReportText = await readFile(path.join(evidenceDir, original.reportPath), "utf8");
      const before = new SqliteStateStore({ dbPath });
      let stateVersionBefore = 0;
      let eventsBefore = 0;
      let collabEvidenceBefore = 0;
      try {
        const task = before.getTask(completed.taskId)!;
        stateVersionBefore = task.stateVersion;
        eventsBefore = before.listEvents(completed.taskId).length;
        collabEvidenceBefore = before.listEvidences(completed.taskId).filter((item) => item.evidenceType === "collab_report").length;
      } finally {
        before.close();
      }
      const resumedCli = await runCli(["task", "resume", completed.taskId, "--state-db", dbPath, "--evidence-dir", evidenceDir, "--json"]);
      assert.equal(resumedCli.exitCode, 0, `${resumedCli.stderr}\n${resumedCli.stdout}`);
      const resumed = JSON.parse(resumedCli.stdout) as { resumed: boolean; report: V02CFourRoleReport; detail: { task: { collabId: string | null } } };
      assert.equal(resumed.resumed, true);
      assert.equal(resumed.report.collabId, originalCollabId);
      assert.equal(resumed.report.status, "passed");
      assert.equal(resumed.report.deliveryEligible, true);
      assert.equal(resumed.report.finalAuthorization?.authorized, true);
      assert.equal(resumed.detail.task.collabId, originalCollabId);
      assert.equal(await readFile(path.join(evidenceDir, original.reportPath), "utf8"), originalReportText, "Original successful report bytes must remain untouched.");
      assert.equal((await readV02CReport(originalCollabId, evidenceDir)).status, "passed");
      const after = new SqliteStateStore({ dbPath });
      try {
        const task = after.getTask(completed.taskId)!;
        assert.equal(task.status, "ready_for_delivery");
        assert.equal(task.collabId, originalCollabId);
        assert.equal(task.stateVersion, stateVersionBefore, "Terminal resume must not append state changes.");
        assert.equal(after.listEvents(completed.taskId).length, eventsBefore);
        assert.equal(after.listEvidences(completed.taskId).filter((item) => item.evidenceType === "collab_report").length, collabEvidenceBefore);
      } finally {
        after.close();
      }
    });
  });

  it("P2-2 successful aggregate report validator rejects policy, hard-check, evidence, candidate and revision inconsistencies while failure reports stay readable", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const passed = await runV02CFourRoleTask({ evidenceBaseDir: evidenceDir, stateDbPath: dbPath, scenario: "supplement_defect" });
      const valid = reportOf(passed);
      assert.equal(isV02CFourRoleReport(valid), true);
      const variants: readonly [string, (report: Record<string, unknown>) => void][] = [
        ["independence-policy-mismatch", (r) => { r["requestedIndependencePolicy"] = "strict_cross_model"; }],
        ["missing-required-hard-check", (r) => { (r["hardChecks"] as Record<string, unknown>[]).pop(); }],
        ["duplicate-hard-check", (r) => { const h = r["hardChecks"] as Record<string, unknown>[]; h[1] = cloneJson(h[0]!); }],
        ["failed-hard-check", (r) => { (r["hardChecks"] as Record<string, unknown>[])[0]!["passed"] = false; }],
        ["empty-design-path", (r) => { r["designReportPath"] = ""; }],
        ["null-test-plan-path", (r) => { r["testPlanPath"] = null; }],
        ["final-verification-passed-false", (r) => { const cs = r["candidates"] as Record<string, unknown>[]; cs.at(-1)!["verificationPassed"] = false; }],
        ["final-nonempty-failed-criteria", (r) => { const cs = r["candidates"] as Record<string, unknown>[]; cs.at(-1)!["failedCriteria"] = ["AC-3"]; }],
        ["final-empty-review-paths", (r) => { const cs = r["candidates"] as Record<string, unknown>[]; cs.at(-1)!["reviewReportPaths"] = []; }],
        ["candidate-missing-current-plan", (r) => { const cs = r["candidates"] as Record<string, unknown>[]; cs.at(-1)!["verificationPlanVersions"] = ["old-plan-only"]; }],
        ["candidate-version-mismatch", (r) => { const cs = r["candidates"] as Record<string, unknown>[]; cs.at(-1)!["candidateDigest"] = "different-candidate-digest"; }],
        ["supplement-record-mismatch", (r) => { const s = r["supplementRecords"] as Record<string, unknown>[]; s[0]!["verificationPlanVersion"] = "wrong-plan"; }],
        ["revision-gap", (r) => { const p = r["planRevisions"] as Record<string, unknown>[]; p[1]!["revision"] = 3; }],
      ];
      for (const [name, mutate] of variants) {
        const malformed = cloneJson(valid) as unknown as Record<string, unknown>;
        mutate(malformed);
        assert.equal(isV02CFourRoleReport(malformed), false, `Malformed success report variant ${name} must be rejected.`);
        const rel = `tampered/${name}.json`;
        const dir = path.join(evidenceDir, "tampered");
        await writeFile(path.join(evidenceDir, rel), `${JSON.stringify(malformed, null, 2)}\n`, "utf8").catch(async () => {
          const { mkdir } = await import("node:fs/promises");
          await mkdir(dir, { recursive: true });
          await writeFile(path.join(evidenceDir, rel), `${JSON.stringify(malformed, null, 2)}\n`, "utf8");
        });
      }
      const rejectedCli = await runCli(["report", path.join(evidenceDir, "tampered/independence-policy-mismatch.json"), "--json"]);
      assert.notEqual(rejectedCli.exitCode, 0);
      assert.match(rejectedCli.stderr, /not a valid SoloForge V02-C/i);
      const failedDir = path.join(tmpDir, "failed-runs");
      const failedDb = path.join(tmpDir, "failed.sqlite");
      const failed = await runV02CFourRoleTask({ evidenceBaseDir: failedDir, stateDbPath: failedDb, scenario: "authority_violation" });
      const failedReport = reportOf(failed);
      assert.equal(failedReport.deliveryEligible, false);
      assert.equal((await readV02CReport(failedReport.collabId, failedDir)).failureCode, "hard_check_violation");
    });
  });

  it("P2-3 CLI scenario names alone reproduce their documented failures and explicit limit overrides win", async () => {
    await withTempDir(async (tmpDir) => {
      const expectations: readonly {
        readonly scenario: string;
        readonly code: string;
        readonly status: string;
        readonly roleStarts?: number;
        readonly elapsed?: number;
      }[] = [
        { scenario: "environment_error", code: "environment_error", status: "failed", roleStarts: 3 },
        { scenario: "role_limit", code: "execution_limit_exceeded", status: "blocked", roleStarts: 3 },
        { scenario: "stage_timeout", code: "stage_timeout", status: "timed_out", elapsed: 100 },
        { scenario: "task_time_limit", code: "task_time_limit", status: "timed_out", elapsed: 250 },
      ];
      for (const expected of expectations) {
        const evidenceDir = path.join(tmpDir, `${expected.scenario}-runs`);
        const dbPath = path.join(tmpDir, `${expected.scenario}.sqlite`);
        const cli = await runCli([
          "task", "run", "--workflow-mode", "four_role_v02c", "--scenario", expected.scenario,
          "--evidence-dir", evidenceDir, "--state-db", dbPath, "--json",
        ]);
        assert.notEqual(cli.exitCode, 0, `${expected.scenario} alone must fail rather than return success.\n${cli.stdout}\n${cli.stderr}`);
        const parsed = JSON.parse(cli.stdout) as { report: V02CFourRoleReport; detail: { task: { status: string } } };
        assert.equal(parsed.report.status, expected.status, `scenario ${expected.scenario}`);
        assert.equal(parsed.report.failureCode, expected.code, `scenario ${expected.scenario}`);
        assert.equal(parsed.report.deliveryEligible, false);
        if (expected.roleStarts !== undefined) assert.equal(parsed.report.usage.roleStarts, expected.roleStarts);
        if (expected.elapsed !== undefined) assert.equal(parsed.report.usage.elapsedExecutionMs, expected.elapsed);
        const reopen = await readV02CReport(parsed.report.collabId, evidenceDir);
        assert.equal(reopen.failureCode, expected.code);
      }
      const roleOverride = await runCli([
        "task", "run", "--workflow-mode", "four_role_v02c", "--scenario", "role_limit", "--max-role-starts", "4",
        "--evidence-dir", path.join(tmpDir, "role-override-runs"), "--state-db", path.join(tmpDir, "role-override.sqlite"), "--json",
      ]);
      assert.equal(roleOverride.exitCode, 0, `${roleOverride.stderr}\n${roleOverride.stdout}`);
      const roleReport = (JSON.parse(roleOverride.stdout) as { report: V02CFourRoleReport }).report;
      assert.equal(roleReport.status, "passed");
      assert.equal(roleReport.usage.roleStarts, 4);
      const stageOverride = await runCli([
        "task", "run", "--workflow-mode", "four_role_v02c", "--scenario", "stage_timeout",
        "--limit-stage-ms", "500", "--limit-task-ms", "5000",
        "--evidence-dir", path.join(tmpDir, "stage-override-runs"), "--state-db", path.join(tmpDir, "stage-override.sqlite"), "--json",
      ]);
      assert.equal(stageOverride.exitCode, 0, `${stageOverride.stderr}\n${stageOverride.stdout}`);
      const stageReport = (JSON.parse(stageOverride.stdout) as { report: V02CFourRoleReport }).report;
      assert.equal(stageReport.status, "passed");
      assert.equal(stageReport.usage.elapsedExecutionMs, 150);
    });
  });
});
