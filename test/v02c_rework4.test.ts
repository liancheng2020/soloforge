import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { executeProcess } from "../src/processExecutor.js";
import { SqliteStateStore } from "../src/stateStore.js";
import { V02COrchestrator } from "../src/v02cOrchestrator.js";
import { resumeV02CFourRoleTask, runV02CFourRoleTask } from "../src/v02cRunner.js";
import { readV02CReport } from "../src/v02cReport.js";
import type { V02CFourRoleReport } from "../src/v02cTypes.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(CURRENT_DIR, "..", "..");
const CLI_JS = path.join(REPO_ROOT, "dist", "src", "cli.js");

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v02c-rework4-"));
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

describe("V02-C final targeted acceptance rework counterexamples", () => {
  for (const cancel of [false, true]) {
    it(`Verify exit stays unconfirmed on evidence write failure (CLI cancel=${cancel})`, async () => {
      await withTempDir(async (tmpDir) => {
        const taskId = "verify-io-error";
        const dbPath = path.join(tmpDir, "state.sqlite");
        const evidenceDir = path.join(tmpDir, "runs");
        // Keep module mocks in a child. Exercise the actual verifier, not verifierCancellationFault.
        const script = `
          import assert from "node:assert/strict";
          import { spawnSync } from "node:child_process";
          import { mock } from "node:test";
          import * as fs from "node:fs/promises";
          import * as executor from "./dist/src/processExecutor.js";
          const [taskId, stateDbPath, evidenceBaseDir, cancel] = process.argv.slice(1);
          const target = cancel === "true" ? "verifier.stdout.log" : "report.json";
          let unconfirmed = false;
          mock.module("./dist/src/processExecutor.js", { namedExports: {
            ...executor,
            async executeProcess(options) {
              if (!options.args.includes("--workspace")) return executor.executeProcess(options);
              const result = await executor.executeProcess({ ...options, confirmExitProbe: async () => false });
              unconfirmed = !result.summary.exitConfirmed;
              if (cancel === "true") {
                const cli = spawnSync(process.execPath, ["dist/src/cli.js", "task", "cancel", taskId,
                  "--state-db", stateDbPath, "--timeout-ms", "100", "--json"], { encoding: "utf8" });
                assert.equal(JSON.parse(cli.stdout).cancellationState, "cancelling");
              }
              return result;
            },
          }});
          mock.module("node:fs/promises", { namedExports: {
            ...fs,
            async writeFile(file, ...args) {
              if (unconfirmed && file.includes("verify-v02c-") && file.endsWith(target)) {
                if (target === "report.json") await new Promise(resolve => setTimeout(resolve, 40));
                throw Object.assign(new Error("EIO writing " + target), { code: "EIO" });
              }
              return fs.writeFile(file, ...args);
            },
          }});
          const { runV02CFourRoleTask } = await import("./dist/src/v02cRunner.js");
          const { report } = await runV02CFourRoleTask({ taskId, stateDbPath, evidenceBaseDir, scenario: "normal" });
          assert.equal(unconfirmed, true);
          process.stdout.write(JSON.stringify(report));
        `;
        const child = await executeProcess({
          executable: process.execPath,
          args: ["--experimental-test-module-mocks", "--unhandled-rejections=strict", "--input-type=module",
            "-e", script, taskId, dbPath, evidenceDir, String(cancel)],
          cwd: REPO_ROOT,
          timeoutMs: 30_000,
        });
        assert.equal(child.summary.exitCode, 0, child.stderr);
        const report = JSON.parse(child.stdout) as V02CFourRoleReport;
        assert.equal(report.failureCode, "exit_unconfirmed");
        assert.equal(report.deliveryEligible, false);
        assert.match(report.sanitizedError ?? "", /EIO writing/);
        const store = new SqliteStateStore({ dbPath });
        try {
          const task = store.getTask(taskId)!;
          const attempt = store.listAttempts(taskId).find((item) => item.role === "verifier")!;
          assert.equal(task.status, "needs_inspection");
          assert.equal(attempt.status, "unconfirmed_exit");
          assert.equal(attempt.exitConfirmed, false);
          assert.equal(attempt.artifactSealed, false);
          assert.equal(store.getWorkspaceLease(task.workspaceKey)?.status, "blocked_unconfirmed_exit");
          assert.equal(new V02COrchestrator(store, evidenceDir).inspectRecovery(taskId).canResume, false);
          assert.equal(store.listAttempts(taskId).some((item) => item.role === "reviewer"), false);
        } finally {
          store.close();
        }
      });
    });
  }

  it("cancelled resume rejects a changed report even when its JSON and task binding remain valid", async () => {
    await withTempDir(async (tmpDir) => {
      const opts = { taskId: "cancel-integrity", stateDbPath: path.join(tmpDir, "state.sqlite"),
        evidenceBaseDir: path.join(tmpDir, "runs") };
      const success = reportOf(await runV02CFourRoleTask(opts));
      const cancel = await runCli(["task", "cancel", opts.taskId, "--state-db", opts.stateDbPath, "--json"]);
      assert.equal(cancel.exitCode, 0, cancel.stderr);
      const first = reportOf(await resumeV02CFourRoleTask(opts));
      const file = path.join(opts.evidenceBaseDir, first.reportPath);
      const modified = JSON.stringify({ ...first, orchestratorDecision: "changed after sealing" });
      await writeFile(file, modified);
      const recovered = await resumeV02CFourRoleTask(opts);
      const replacement = reportOf(recovered);
      assert.notEqual(replacement.collabId, first.collabId);
      assert.notEqual(replacement.orchestratorDecision, "changed after sealing");
      assert.equal(replacement.status, "cancelled");
      assert.equal(replacement.deliveryEligible, false);
      assert.equal(recovered.detail?.task.collabId, success.collabId);
      assert.equal(await readFile(file, "utf8"), modified);
      assert.equal(reportOf(await resumeV02CFourRoleTask(opts)).collabId, replacement.collabId);
    });
  });

  for (const corruption of ["test-plan-missing", "candidate-diff-unreadable"] as const) {
    it(`P1 unconfirmed Verify exit is persisted independently of business evidence anomaly: ${corruption}`, async () => {
      await withTempDir(async (tmpDir) => {
        const evidenceDir = path.join(tmpDir, `${corruption}-runs`);
        const dbPath = path.join(tmpDir, `${corruption}.sqlite`);
        const taskId = `task-v02c-${corruption}`;
        const script = `
          import { runV02CFourRoleTask } from './dist/src/v02cRunner.js';
          const result = await runV02CFourRoleTask({
            evidenceBaseDir: process.env.V02C_R4_EVIDENCE,
            stateDbPath: process.env.V02C_R4_DB,
            taskId: process.env.V02C_R4_TASK,
            scenario: 'normal',
            faults: {
              verifierCancellationFault: 'cancelled_unconfirmed',
              verifierWorkDelayMs: 800,
            },
          });
          process.stdout.write(JSON.stringify(result));
        `;
        const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
          cwd: REPO_ROOT,
          env: {
            ...process.env,
            V02C_R4_EVIDENCE: evidenceDir,
            V02C_R4_DB: dbPath,
            V02C_R4_TASK: taskId,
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
        try {
          let running = false;
          for (let i = 0; i < 500; i += 1) {
            await new Promise<void>((resolve) => setTimeout(resolve, 10));
            if (!existsSync(dbPath)) continue;
            const probe = new SqliteStateStore({ dbPath });
            try {
              if (probe.listAttempts(taskId).some((item) => item.role === "verifier" && item.status === "running")) {
                running = true;
                break;
              }
            } finally {
              probe.close();
            }
          }
          assert.equal(running, true, "Parent must observe Verify running before corrupting business evidence.");
          if (corruption === "test-plan-missing") {
            const raw = new DatabaseSync(dbPath);
            raw.exec("DELETE FROM evidences WHERE evidence_type IN ('test_plan', 'independent_cases')");
            raw.close();
          } else {
            const raw = new DatabaseSync(dbPath);
            const row = raw.prepare("SELECT diff_path FROM candidates WHERE task_id = ? ORDER BY round DESC LIMIT 1").get(taskId) as { diff_path?: string } | undefined;
            raw.close();
            assert.ok(row?.diff_path !== undefined && row.diff_path.length > 0);
            await rm(path.join(evidenceDir, row.diff_path));
          }
          const cancelCli = await runCli([
            "task", "cancel", taskId, "--reason", `Independent CLI cancellation with ${corruption}.`,
            "--state-db", dbPath, "--evidence-dir", evidenceDir, "--timeout-ms", "10000", "--json",
          ]);
          assert.equal(cancelCli.exitCode, 1, `${cancelCli.stderr}\n${cancelCli.stdout}`);
          const cancelPayload = JSON.parse(cancelCli.stdout) as { cancellationState: string; task: { status: string } };
          assert.equal(cancelPayload.cancellationState, "needs_inspection");
          assert.equal(cancelPayload.task.status, "needs_inspection");
          const exit = await exitPromise;
          assert.equal(exit.code, 0, `child exit=${String(exit.code)} signal=${String(exit.signal)} stderr=${stderr}`);
          const childOutput = JSON.parse(stdout) as { report: V02CFourRoleReport };
          const report = childOutput.report;
          assert.equal(report.status, "blocked");
          assert.equal(report.taskStatus, "needs_inspection");
          assert.equal(report.failureCode, "exit_unconfirmed");
          assert.equal(report.deliveryEligible, false);
          assert.equal(report.finalAuthorization?.authorized ?? false, false);
          assert.match(report.orchestratorDecision, /Lifecycle state was persisted independently/i);
          const anomalyPattern = corruption === "test-plan-missing"
            ? /current sealed test plan is missing/i
            : /candidate diff is missing or unreadable/i;
          assert.match(report.sanitizedError ?? "", anomalyPattern, "Original business evidence anomaly must be preserved in aggregate diagnostics.");
          const reopened = new SqliteStateStore({ dbPath });
          try {
            const task = reopened.getTask(taskId)!;
            assert.equal(task.status, "needs_inspection");
            assert.equal(task.failureCode, "exit_unconfirmed");
            assert.match(task.statusReason ?? "", anomalyPattern);
            const verifier = reopened.listAttempts(taskId).filter((item) => item.role === "verifier").at(-1)!;
            assert.equal(verifier.status, "unconfirmed_exit");
            assert.equal(verifier.exitConfirmed, false);
            assert.equal(verifier.artifactSealed, false);
            assert.equal(verifier.failureCode, "exit_unconfirmed");
            assert.match(verifier.errorSummary ?? "", anomalyPattern);
            assert.equal(reopened.getWorkspaceLease(task.workspaceKey)?.status, "blocked_unconfirmed_exit");
            assert.equal(reopened.listEvidences(taskId).some((item) => item.evidenceType === "verification_report"), false);
            assert.equal(reopened.listAttempts(taskId).some((item) => item.role === "reviewer"), false);
            const candidate = reopened.listCandidates(taskId)[0]!;
            assert.equal(candidate.status, "sealed");
            const orch = new V02COrchestrator(reopened, evidenceDir);
            const auth = orch.verifyCandidateAuthorization(taskId, candidate.candidateId);
            assert.equal(auth.authorized, false);
            const beforeResumeCounts = {
              attempts: reopened.listAttempts(taskId).length,
            };
            const resumed = await resumeV02CFourRoleTask({ taskId, evidenceBaseDir: evidenceDir, stateDbPath: dbPath });
            assert.equal(resumed.report?.taskStatus, "needs_inspection");
            assert.equal(resumed.report?.deliveryEligible, false);
            assert.equal(resumed.detail?.task.status, "needs_inspection");
            assert.equal(reopened.getWorkspaceLease(task.workspaceKey)?.status, "blocked_unconfirmed_exit");
            assert.equal(reopened.listAttempts(taskId).length, beforeResumeCounts.attempts);
            assert.equal(reopened.listEvidences(taskId).some((item) => item.evidenceType === "verification_report" || item.evidenceType === "review_report"), false);
            assert.equal(reopened.listAttempts(taskId).some((item) => item.role === "reviewer"), false);
          } finally {
            reopened.close();
          }
        } finally {
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
          await exitPromise;
        }
      });
    });
  }

  it("P2 cancelling a successful task preserves its history and reuses one ledger-bound cancellation report across at least three resumes", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const completed = await runV02CFourRoleTask({ evidenceBaseDir: evidenceDir, stateDbPath: dbPath, scenario: "normal" });
      const original = reportOf(completed);
      const originalCollabId = original.collabId;
      const originalReportPath = path.join(evidenceDir, original.reportPath);
      const originalBytes = await readFile(originalReportPath, "utf8");
      const directoriesBeforeCancel = (await readdir(evidenceDir)).sort();
      const beforeCancel = new SqliteStateStore({ dbPath });
      let collabEvidenceBefore = 0;
      let eventsBeforeCancel = 0;
      try {
        collabEvidenceBefore = beforeCancel.listEvidences(completed.taskId).filter((item) => item.evidenceType === "collab_report").length;
        eventsBeforeCancel = beforeCancel.listEvents(completed.taskId).length;
      } finally {
        beforeCancel.close();
      }
      const cancelCli = await runCli(["task", "cancel", completed.taskId, "--reason", "Cancel after success but preserve history.", "--state-db", dbPath, "--evidence-dir", evidenceDir, "--json"]);
      assert.equal(cancelCli.exitCode, 0, `${cancelCli.stderr}\n${cancelCli.stdout}`);
      assert.deepEqual((await readdir(evidenceDir)).sort(), directoriesBeforeCancel, "Cancelling itself must not write another aggregate report.");

      const firstResumeCli = await runCli(["task", "resume", completed.taskId, "--state-db", dbPath, "--evidence-dir", evidenceDir, "--json"]);
      assert.notEqual(firstResumeCli.exitCode, 0);
      const firstResume = JSON.parse(firstResumeCli.stdout) as { report: V02CFourRoleReport; detail: { task: { collabId: string | null; status: string }; events: unknown[]; evidences: { evidenceType: string }[] } };
      const cancellationCollabId = firstResume.report.collabId;
      assert.notEqual(cancellationCollabId, originalCollabId);
      assert.equal(firstResume.report.status, "cancelled");
      assert.equal(firstResume.report.taskStatus, "cancelled");
      assert.equal(firstResume.report.failureCode, "cancelled");
      assert.equal(firstResume.report.deliveryEligible, false);
      assert.equal(firstResume.report.finalAuthorization?.authorized ?? false, false);
      assert.equal(firstResume.detail.task.collabId, originalCollabId, "task.collabId remains protected for the historical successful report.");
      const directoriesAfterFirstResume = (await readdir(evidenceDir)).sort();
      const newlyAddedDirectories = directoriesAfterFirstResume.filter((name) => !directoriesBeforeCancel.includes(name));
      assert.deepEqual(newlyAddedDirectories, [cancellationCollabId], "First cancellation resume creates exactly one referenced cancellation report directory.");
      const cancellationReportPath = path.join(evidenceDir, cancellationCollabId, "report.json");
      const cancellationBytes = await readFile(cancellationReportPath, "utf8");
      assert.equal((await readV02CReport(cancellationCollabId, evidenceDir)).failureCode, "cancelled");
      assert.equal(await readFile(originalReportPath, "utf8"), originalBytes, "Historical successful report bytes must remain untouched.");
      assert.equal((await readV02CReport(originalCollabId, evidenceDir)).status, "passed");

      const afterFirst = new SqliteStateStore({ dbPath });
      let eventsAfterFirst = 0;
      let evidencesAfterFirst = 0;
      let collabEvidenceAfterFirst = 0;
      try {
        eventsAfterFirst = afterFirst.listEvents(completed.taskId).length;
        evidencesAfterFirst = afterFirst.listEvidences(completed.taskId).length;
        collabEvidenceAfterFirst = afterFirst.listEvidences(completed.taskId).filter((item) => item.evidenceType === "collab_report").length;
        assert.equal(collabEvidenceAfterFirst, collabEvidenceBefore + 1, "Cancellation report is persisted in the evidence ledger, not left orphaned.");
        assert.equal(afterFirst.getTask(completed.taskId)?.collabId, originalCollabId);
        assert.equal(afterFirst.getTask(completed.taskId)?.status, "cancelled");
        assert.equal(eventsAfterFirst > eventsBeforeCancel, true);
      } finally {
        afterFirst.close();
      }

      for (let resumeIndex = 0; resumeIndex < 3; resumeIndex += 1) {
        const repeatedCli = await runCli(["task", "resume", completed.taskId, "--state-db", dbPath, "--evidence-dir", evidenceDir, "--json"]);
        assert.notEqual(repeatedCli.exitCode, 0, `Repeat ${String(resumeIndex + 1)} is still a cancellation, not a passed delivery.`);
        const repeated = JSON.parse(repeatedCli.stdout) as { report: V02CFourRoleReport; detail: { task: { collabId: string | null }; events: unknown[]; evidences: unknown[] } };
        assert.equal(repeated.report.collabId, cancellationCollabId, `Repeat ${String(resumeIndex + 1)} must reuse the first cancellation report.`);
        assert.equal(repeated.report.status, "cancelled");
        assert.equal(repeated.report.taskStatus, "cancelled");
        assert.equal(repeated.report.failureCode, "cancelled");
        assert.equal(repeated.report.deliveryEligible, false);
        assert.equal(repeated.report.finalAuthorization?.authorized ?? false, false);
        assert.equal(repeated.detail.task.collabId, originalCollabId);
        assert.equal(repeated.detail.events.length, eventsAfterFirst);
        assert.equal(repeated.detail.evidences.length, evidencesAfterFirst);
        assert.deepEqual((await readdir(evidenceDir)).sort(), directoriesAfterFirstResume, `Repeat ${String(resumeIndex + 1)} must not create new report directories or orphan files.`);
        assert.equal(await readFile(cancellationReportPath, "utf8"), cancellationBytes);
        assert.equal(await readFile(originalReportPath, "utf8"), originalBytes);
      }
      const reopened = new SqliteStateStore({ dbPath });
      try {
        const task = reopened.getTask(completed.taskId)!;
        assert.equal(task.status, "cancelled");
        assert.equal(task.collabId, originalCollabId);
        assert.equal(reopened.listEvidences(completed.taskId).filter((item) => item.evidenceType === "collab_report").length, collabEvidenceAfterFirst);
        assert.equal(new V02COrchestrator(reopened, evidenceDir).verifyCandidateAuthorization(completed.taskId, original.finalCandidateId!).authorized, false);
      } finally {
        reopened.close();
      }
    });
  });
});
