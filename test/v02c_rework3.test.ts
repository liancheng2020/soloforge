import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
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
  const dir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v02c-rework3-"));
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

async function runVerifierCancelWithCli(args: {
  readonly tmpDir: string;
  readonly name: string;
  readonly fault: "cancelled_unconfirmed" | "cancelled_confirmed";
}): Promise<{
  readonly childResult: V02CFourRoleReport;
  readonly dbPath: string;
  readonly evidenceDir: string;
  readonly taskId: string;
  readonly cancelCli: { readonly exitCode: number | null; readonly stdout: string; readonly stderr: string };
  readonly cancelPayload: { readonly cancellationState: string; readonly task: { readonly status: string } };
}> {
  const evidenceDir = path.join(args.tmpDir, `${args.name}-runs`);
  const dbPath = path.join(args.tmpDir, `${args.name}.sqlite`);
  const taskId = `task-v02c-${args.name}`;
  const script = `
    import { runV02CFourRoleTask } from './dist/src/v02cRunner.js';
    const result = await runV02CFourRoleTask({
      evidenceBaseDir: process.env.V02C_R3_EVIDENCE,
      stateDbPath: process.env.V02C_R3_DB,
      taskId: process.env.V02C_R3_TASK,
      scenario: 'normal',
      faults: {
        verifierCancellationFault: process.env.V02C_R3_FAULT,
        verifierWorkDelayMs: 800,
      },
    });
    process.stdout.write(JSON.stringify(result.report));
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      V02C_R3_EVIDENCE: evidenceDir,
      V02C_R3_DB: dbPath,
      V02C_R3_TASK: taskId,
      V02C_R3_FAULT: args.fault,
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
    let observedRunningVerifier = false;
    for (let i = 0; i < 500; i += 1) {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      if (!existsSync(dbPath)) continue;
      const probe = new SqliteStateStore({ dbPath });
      try {
        if (probe.listAttempts(taskId).some((item) => item.role === "verifier" && item.status === "running")) {
          observedRunningVerifier = true;
          break;
        }
      } finally {
        probe.close();
      }
    }
    assert.equal(observedRunningVerifier, true, "Parent must observe the verifier attempt while the OS child is running it.");
    // Independent CLI process performs the cross-process cancellation while Verify is running.
    const cancelCli = await runCli([
      "task", "cancel", taskId, "--reason", `Independent CLI cancel during ${args.fault} verifier.`,
      "--state-db", dbPath, "--evidence-dir", evidenceDir, "--timeout-ms", "10000", "--json",
    ]);
    const exit = await exitPromise;
    assert.equal(exit.code, 0, `child exit=${String(exit.code)} signal=${String(exit.signal)} stderr=${stderr}`);
    const childResult = JSON.parse(stdout) as V02CFourRoleReport;
    const cancelPayload = JSON.parse(cancelCli.stdout) as { cancellationState: string; task: { status: string } };
    return { childResult, dbPath, evidenceDir, taskId, cancelCli, cancelPayload };
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exitPromise;
  }
}

describe("V02-C third independent acceptance rework counterexamples", () => {
  it("P1-1 independent CLI cancel plus verifier exitConfirmed=false converges to unconfirmed_exit/needs_inspection with blocked lease", async () => {
    await withTempDir(async (tmpDir) => {
      const run = await runVerifierCancelWithCli({ tmpDir, name: "verify-cancel-unconfirmed", fault: "cancelled_unconfirmed" });
      assert.equal(run.cancelCli.exitCode, 1, `${run.cancelCli.stderr}\n${run.cancelCli.stdout}`);
      assert.equal(run.cancelPayload.cancellationState, "needs_inspection");
      assert.equal(run.cancelPayload.task.status, "needs_inspection");
      assert.equal(run.childResult.status, "blocked");
      assert.equal(run.childResult.taskStatus, "needs_inspection");
      assert.equal(run.childResult.failureCode, "exit_unconfirmed");
      assert.equal(run.childResult.deliveryEligible, false);
      assert.equal(run.childResult.finalAuthorization?.authorized ?? false, false);
      const reopened = new SqliteStateStore({ dbPath: run.dbPath });
      try {
        const task = reopened.getTask(run.taskId)!;
        assert.equal(task.status, "needs_inspection");
        assert.equal(task.failureCode, "exit_unconfirmed");
        const verifier = reopened.listAttempts(run.taskId).filter((item) => item.role === "verifier").at(-1)!;
        assert.equal(verifier.status, "unconfirmed_exit");
        assert.equal(verifier.exitConfirmed, false);
        assert.equal(verifier.artifactSealed, false);
        assert.equal(reopened.getWorkspaceLease(task.workspaceKey)?.status, "blocked_unconfirmed_exit");
        const candidate = reopened.listCandidates(run.taskId)[0]!;
        assert.equal(candidate.status, "sealed");
        const orch = new V02COrchestrator(reopened, run.evidenceDir);
        assert.equal(orch.verifyCandidateAuthorization(run.taskId, candidate.candidateId).authorized, false);
        assert.equal(orch.inspectRecovery(run.taskId).verdict, "needs_inspection");
        assert.equal(orch.inspectRecovery(run.taskId).canResume, false);
        assert.equal(reopened.listAttempts(run.taskId).some((item) => item.role === "reviewer"), false);
      } finally {
        reopened.close();
      }
      const repeated = await resumeV02CFourRoleTask({ taskId: run.taskId, evidenceBaseDir: run.evidenceDir, stateDbPath: run.dbPath });
      assert.equal(repeated.report?.taskStatus, "needs_inspection");
      assert.equal(repeated.report?.deliveryEligible, false);
      assert.equal(repeated.detail?.attempts.filter((item) => item.role === "verifier").length, 1);
    });
  });

  it("P1-1 confirmed-exit control under the same independent CLI cancellation finishes cancelled and releases the lease", async () => {
    await withTempDir(async (tmpDir) => {
      const run = await runVerifierCancelWithCli({ tmpDir, name: "verify-cancel-confirmed", fault: "cancelled_confirmed" });
      assert.equal(run.cancelCli.exitCode, 0, `${run.cancelCli.stderr}\n${run.cancelCli.stdout}`);
      assert.equal(run.cancelPayload.cancellationState, "cancelled");
      assert.equal(run.cancelPayload.task.status, "cancelled");
      assert.equal(run.childResult.status, "cancelled");
      assert.equal(run.childResult.taskStatus, "cancelled");
      assert.equal(run.childResult.failureCode, "cancelled");
      assert.equal(run.childResult.deliveryEligible, false);
      const reopened = new SqliteStateStore({ dbPath: run.dbPath });
      try {
        const task = reopened.getTask(run.taskId)!;
        assert.equal(task.status, "cancelled");
        const verifier = reopened.listAttempts(run.taskId).filter((item) => item.role === "verifier").at(-1)!;
        assert.equal(verifier.status, "cancelled");
        assert.equal(verifier.exitConfirmed, true);
        assert.equal(reopened.getWorkspaceLease(task.workspaceKey), null);
        assert.equal(reopened.listCandidates(run.taskId)[0]!.status, "invalidated");
      } finally {
        reopened.close();
      }
    });
  });

  it("P2-1 cancelling a paused or waiting-decision task yields one valid cancelled report and idempotent repeated resume", async () => {
    await withTempDir(async (tmpDir) => {
      const cases: readonly {
        readonly name: string;
        readonly scenario: "supplement_correct" | "human_ambiguity";
        readonly maxStages?: number;
      }[] = [
        { name: "paused", scenario: "supplement_correct", maxStages: 2 },
        { name: "waiting-decision", scenario: "human_ambiguity" },
      ];
      for (const item of cases) {
        const evidenceDir = path.join(tmpDir, `${item.name}-runs`);
        const dbPath = path.join(tmpDir, `${item.name}.sqlite`);
        const initial = await runV02CFourRoleTask({
          taskId: `task-v02c-${item.name}`,
          evidenceBaseDir: evidenceDir,
          stateDbPath: dbPath,
          scenario: item.scenario,
          ...(item.maxStages !== undefined ? { maxStagesToExecute: item.maxStages } : {}),
        });
        if (item.scenario === "human_ambiguity") assert.equal(initial.report?.status, "waiting_decision");
        else assert.equal(initial.paused, true);
        const beforeCancel = new SqliteStateStore({ dbPath });
        let historicalWaitingCollabId: string | null = null;
        try {
          const taskBefore = beforeCancel.getTask(initial.taskId)!;
          historicalWaitingCollabId = item.scenario === "human_ambiguity" ? taskBefore.collabId : null;
        } finally {
          beforeCancel.close();
        }
        const cancelCli = await runCli([
          "task", "cancel", initial.taskId, "--reason", `Cancel ${item.name} before resume.`,
          "--state-db", dbPath, "--evidence-dir", evidenceDir, "--json",
        ]);
        assert.equal(cancelCli.exitCode, 0, `${item.name}: ${cancelCli.stderr}\n${cancelCli.stdout}`);
        const cancelPayload = JSON.parse(cancelCli.stdout) as { cancellationState: string; task: { status: string; failureCode: string | null } };
        assert.equal(cancelPayload.cancellationState, "cancelled", item.name);
        assert.equal(cancelPayload.task.status, "cancelled", item.name);
        assert.equal(cancelPayload.task.failureCode, "cancelled", item.name);

        const firstResume = await runCli([
          "task", "resume", initial.taskId, "--state-db", dbPath, "--evidence-dir", evidenceDir, "--json",
        ]);
        assert.notEqual(firstResume.exitCode, 0, item.name);
        const first = JSON.parse(firstResume.stdout) as { report: V02CFourRoleReport; detail: { task: { collabId: string | null; failureCode: string | null }; events: unknown[]; evidences: unknown[] } };
        assert.equal(first.report.status, "cancelled", item.name);
        assert.equal(first.report.taskStatus, "cancelled", item.name);
        assert.equal(first.report.failureCode, "cancelled", item.name);
        assert.equal(first.report.deliveryEligible, false, item.name);
        assert.equal(first.detail.task.collabId, first.report.collabId, item.name);
        assert.equal(first.detail.task.failureCode, "cancelled", item.name);
        assert.notEqual(first.report.collabId, historicalWaitingCollabId, item.name);
        assert.equal((await readV02CReport(first.report.collabId, evidenceDir)).failureCode, "cancelled", item.name);
        if (historicalWaitingCollabId !== null) {
          assert.equal((await readV02CReport(historicalWaitingCollabId, evidenceDir)).status, "waiting_decision", "Historical waiting report remains readable.");
        }
        const afterFirst = new SqliteStateStore({ dbPath });
        let eventsAfterFirst = 0;
        let evidencesAfterFirst = 0;
        try {
          eventsAfterFirst = afterFirst.listEvents(initial.taskId).length;
          evidencesAfterFirst = afterFirst.listEvidences(initial.taskId).length;
        } finally {
          afterFirst.close();
        }
        const secondResume = await runCli([
          "task", "resume", initial.taskId, "--state-db", dbPath, "--evidence-dir", evidenceDir, "--json",
        ]);
        assert.notEqual(secondResume.exitCode, 0, item.name);
        const second = JSON.parse(secondResume.stdout) as { report: V02CFourRoleReport; detail: { task: { collabId: string | null }; events: unknown[]; evidences: unknown[] } };
        assert.equal(second.report.collabId, first.report.collabId, item.name);
        assert.equal(second.report.status, "cancelled", item.name);
        assert.equal(second.report.failureCode, "cancelled", item.name);
        assert.equal(second.report.deliveryEligible, false, item.name);
        assert.equal(second.detail.task.collabId, first.report.collabId, item.name);
        assert.equal(second.detail.events.length, eventsAfterFirst, `${item.name} repeated resume must not append events.`);
        assert.equal(second.detail.evidences.length, evidencesAfterFirst, `${item.name} repeated resume must not add report evidence.`);
      }
    });
  });

  it("P2-2 report validation rejects same-family strict claims and authorized rejected/invalidated/superseded candidates in every terminal status", async () => {
    await withTempDir(async (tmpDir) => {
      const successDir = path.join(tmpDir, "success-runs");
      const successDb = path.join(tmpDir, "success.sqlite");
      const success = reportOf(await runV02CFourRoleTask({ evidenceBaseDir: successDir, stateDbPath: successDb, scenario: "normal" }));
      assert.equal(isV02CFourRoleReport(success), true);
      const tamperedDir = path.join(successDir, "tampered-rework3");
      await mkdir(tamperedDir, { recursive: true });

      const sameFamilyClaim = cloneJson(success) as unknown as Record<string, unknown>;
      sameFamilyClaim["requestedIndependencePolicy"] = "strict_cross_model";
      const sameFamilyLedger = sameFamilyClaim["independence"] as Record<string, unknown>;
      sameFamilyLedger["policy"] = "strict_cross_model";
      sameFamilyLedger["effectiveLevel"] = "strict_cross_model_verified";
      sameFamilyLedger["failureCode"] = null;
      sameFamilyLedger["passed"] = true;
      sameFamilyLedger["developerModelVerified"] = true;
      sameFamilyLedger["reviewerModelVerified"] = true;
      sameFamilyLedger["differentModels"] = true;
      sameFamilyLedger["differentModelFamilies"] = true;
      sameFamilyLedger["developerCanonicalFamily"] = "OpenAI";
      sameFamilyLedger["reviewerCanonicalFamily"] = "openai";
      sameFamilyLedger["reason"] = "Tampered strict verification claim with same canonical family.";
      const sameFamilyPath = "tampered-rework3/strict-same-canonical-family.json";
      await writeFile(path.join(successDir, sameFamilyPath), `${JSON.stringify(sameFamilyClaim, null, 2)}\n`, "utf8");
      assert.equal(isV02CFourRoleReport(sameFamilyClaim), false, "Same canonical family must not satisfy strict_cross_model.");
      const sameFamilyCli = await runCli(["report", path.join(successDir, sameFamilyPath), "--json"]);
      assert.notEqual(sameFamilyCli.exitCode, 0);
      assert.match(sameFamilyCli.stderr, /not a valid SoloForge V02-C/i);

      const failedDir = path.join(tmpDir, "failed-runs");
      const failedDb = path.join(tmpDir, "failed.sqlite");
      const failed = reportOf(await runV02CFourRoleTask({ evidenceBaseDir: failedDir, stateDbPath: failedDb, scenario: "no_progress" }));
      assert.equal(failed.status, "blocked");
      assert.equal(isV02CFourRoleReport(failed), true);
      const blockedDir = path.join(tmpDir, "blocked-runs");
      const blockedDb = path.join(tmpDir, "blocked.sqlite");
      const blocked = reportOf(await runV02CFourRoleTask({ evidenceBaseDir: blockedDir, stateDbPath: blockedDb, scenario: "authority_violation" }));
      assert.equal(blocked.status, "blocked");
      assert.equal(isV02CFourRoleReport(blocked), true);
      const cancelledDir = path.join(tmpDir, "cancelled-runs");
      const cancelledDb = path.join(tmpDir, "cancelled.sqlite");
      const cancelled = reportOf(await runV02CFourRoleTask({ evidenceBaseDir: cancelledDir, stateDbPath: cancelledDb, scenario: "normal", faults: { verifierCancellationFault: "cancelled_confirmed" } }));
      assert.equal(cancelled.status, "cancelled");
      assert.equal(isV02CFourRoleReport(cancelled), true);
      const failedStatusDir = path.join(tmpDir, "failed-status-runs");
      const failedStatusDb = path.join(tmpDir, "failed-status.sqlite");
      const failedStatus = reportOf(await runV02CFourRoleTask({ evidenceBaseDir: failedStatusDir, stateDbPath: failedStatusDb, scenario: "environment_error", faults: { verifierTransientFailures: 1, environmentFailureKind: "permission_denied" } }));
      assert.equal(failedStatus.status, "failed");
      assert.equal(isV02CFourRoleReport(failedStatus), true);

      const mutateRestrictedAuthorization = (
        source: V02CFourRoleReport,
        status: "rejected" | "invalidated" | "superseded",
      ): Record<string, unknown> => {
        const copy = cloneJson(source) as unknown as Record<string, unknown>;
        const candidates = copy["candidates"] as Record<string, unknown>[];
        candidates[0]!["status"] = status;
        const auth = candidates[0]!["authorization"] as Record<string, unknown>;
        auth["authorized"] = true;
        auth["failureCode"] = null;
        auth["matchedEvidenceIds"] = ["stale-evidence-1", "stale-evidence-2"];
        return copy;
      };
      const negativeCases: readonly [string, string, Record<string, unknown>][] = [
        ["failed-rejected-authorized", failedDir, mutateRestrictedAuthorization(failed, "rejected")],
        ["failed-status-rejected-authorized", failedStatusDir, mutateRestrictedAuthorization(failedStatus, "rejected")],
        ["blocked-rejected-authorized", blockedDir, mutateRestrictedAuthorization(blocked, "rejected")],
        ["cancelled-invalidated-authorized", cancelledDir, mutateRestrictedAuthorization(cancelled, "invalidated")],
        ["failed-superseded-authorized", failedDir, mutateRestrictedAuthorization(failed, "superseded")],
      ];
      for (const [name, dir, value] of negativeCases) {
        assert.equal(isV02CFourRoleReport(value), false, `${name} must be rejected.`);
        const rel = `tampered-rework3/${name}.json`;
        await mkdir(path.join(dir, "tampered-rework3"), { recursive: true });
        await writeFile(path.join(dir, rel), `${JSON.stringify(value, null, 2)}\n`, "utf8");
        const cli = await runCli(["report", path.join(dir, rel), "--json"]);
        assert.notEqual(cli.exitCode, 0, name);
        assert.match(cli.stderr, /not a valid SoloForge V02-C/i, name);
      }

      for (const [name, dir, report] of [
        ["success", successDir, success],
        ["blocked", blockedDir, blocked],
        ["cancelled", cancelledDir, cancelled],
        ["failed-blocked", failedDir, failed],
        ["failed-status", failedStatusDir, failedStatus],
      ] as const) {
        assert.equal(isV02CFourRoleReport(report), true, `${name} legal report remains valid.`);
        const cli = await runCli(["report", report.collabId, "--evidence-dir", dir, "--json"]);
        assert.equal(cli.exitCode, 0, `${name}: ${cli.stderr}`);
        assert.equal((JSON.parse(cli.stdout) as V02CFourRoleReport).collabId, report.collabId);
      }
    });
  });
});
