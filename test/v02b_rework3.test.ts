import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { executeProcess } from "../src/processExecutor.js";
import { SqliteStateStore } from "../src/stateStore.js";
import { TaskOrchestrator } from "../src/taskOrchestrator.js";
import {
  runV02BFourRoleTask,
  type V02BFourRoleReport,
  type V02BRunResult,
} from "../src/v02bRunner.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(CURRENT_DIR, "..", "..");
const CLI_JS = path.join(REPO_ROOT, "dist", "src", "cli.js");

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v02b-rework3-"));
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

async function pauseTaskWithDamagedDeveloperHandoff(params: {
  readonly tmpDir: string;
  readonly taskId: string;
}): Promise<{
  readonly evidenceDir: string;
  readonly dbPath: string;
  readonly paused: V02BRunResult;
  readonly candBId: string;
}> {
  const evidenceDir = path.join(params.tmpDir, `${params.taskId}-runs`);
  const dbPath = path.join(params.tmpDir, `${params.taskId}.sqlite`);
  const paused = await runV02BFourRoleTask({
    taskId: params.taskId,
    evidenceBaseDir: evidenceDir,
    stateDbPath: dbPath,
    maxStagesToExecute: 5,
  });
  assert.equal(paused.paused, true);
  const candB = paused.detail!.candidates.find((c) => c.round === 2)!;
  assert.ok(candB !== undefined);
  const reportAbs = path.join(evidenceDir, candB.reportPath);
  const developerReport = JSON.parse(await readFile(reportAbs, "utf8")) as Record<string, unknown>;
  assert.ok(
    typeof developerReport["receivedReworkHandoff"] === "object" &&
      developerReport["receivedReworkHandoff"] !== null,
    "normal paused state must contain the canonical rework handoff before corruption",
  );
  developerReport["receivedReworkHandoff"] = {};
  await writeFile(reportAbs, `${JSON.stringify(developerReport, null, 2)}\n`, "utf8");
  return { evidenceDir, dbPath, paused, candBId: candB.candidateId };
}

async function assertBlockedAndUnauthorized(params: {
  readonly dbPath: string;
  readonly evidenceDir: string;
  readonly taskId: string;
}): Promise<void> {
  const store = new SqliteStateStore({ dbPath: params.dbPath });
  try {
    const orch = new TaskOrchestrator(store, params.evidenceDir);
    const detail = orch.getTaskDetail(params.taskId)!;
    assert.equal(detail.task.status, "needs_inspection");
    for (const candidate of detail.candidates) {
      const auth = orch.verifyCandidateAuthorization(params.taskId, candidate.candidateId, {
        requireVerificationAndReview: true,
      });
      assert.equal(auth.authorized, false);
    }
  } finally {
    store.close();
  }
}

describe("V02-B Final Acceptance Rework", () => {
  it("P2-1: normal output returns structured diagnostics for damaged receivedReworkHandoff and its failed report is re-readable", async () => {
    await withTempDir(async (tmpDir) => {
      const prepared = await pauseTaskWithDamagedDeveloperHandoff({
        tmpDir,
        taskId: "task-v02b-damaged-handoff-human",
      });
      const res = await runCli([
        "task",
        "resume",
        prepared.paused.taskId,
        "--state-db",
        prepared.dbPath,
      ]);
      assert.equal(res.exitCode, 1, `expected structured failure exit 1, stderr=${res.stderr}`);
      assert.doesNotMatch(res.stderr, /TypeError|undefined\.slice/);
      assert.match(res.stdout, /V02-B Offline Four-Role Loop Report/);
      assert.match(res.stdout, /Status:\s+failed \(taskStatus=needs_inspection, localDeliveryEligible=false, failureCode=candidate_evidence_mismatch\)/);
      assert.match(res.stdout, /Diagnostics:/);
      assert.match(res.stdout, /receivedReworkHandoff|developer_report/);
      const reportIdMatch = res.stdout.match(/Collab Report ID:\s+(v02b-[A-Za-z0-9_-]+)/);
      assert.ok(reportIdMatch !== null, "human output must expose the failed report ID");
      const reportId = reportIdMatch[1]!;

      const reread = await runCli([
        "report",
        reportId,
        "--evidence-dir",
        prepared.evidenceDir,
        "--json",
      ]);
      assert.equal(reread.exitCode, 0, `failed report must remain readable: ${reread.stderr}`);
      const report = JSON.parse(reread.stdout) as V02BFourRoleReport;
      assert.equal(report.taskStatus, "needs_inspection");
      assert.equal(report.deliveryEligible, false);
      assert.equal(report.reworkHandoff, null);
      const candB = report.candidates.find((c) => c.candidateId === prepared.candBId)!;
      assert.ok(candB.diagnostics?.some((item) => /receivedReworkHandoff|developer_report/.test(item)));
      await assertBlockedAndUnauthorized({
        dbPath: prepared.dbPath,
        evidenceDir: prepared.evidenceDir,
        taskId: prepared.paused.taskId,
      });
    });
  });

  it("P2-1: --json returns structured diagnostics for damaged receivedReworkHandoff and its failed report is re-readable", async () => {
    await withTempDir(async (tmpDir) => {
      const prepared = await pauseTaskWithDamagedDeveloperHandoff({
        tmpDir,
        taskId: "task-v02b-damaged-handoff-json",
      });
      const res = await runCli([
        "task",
        "resume",
        prepared.paused.taskId,
        "--state-db",
        prepared.dbPath,
        "--json",
      ]);
      assert.equal(res.exitCode, 1, `expected structured failure exit 1, stderr=${res.stderr}`);
      assert.doesNotMatch(res.stderr, /TypeError|undefined\.slice/);
      const parsed = JSON.parse(res.stdout) as V02BRunResult;
      assert.ok(parsed.report !== null);
      assert.equal(parsed.report.taskStatus, "needs_inspection");
      assert.equal(parsed.report.deliveryEligible, false);
      assert.equal(parsed.report.failureCode, "candidate_evidence_mismatch");
      assert.equal(parsed.report.reworkHandoff, null);
      const candB = parsed.report.candidates.find((c) => c.candidateId === prepared.candBId)!;
      assert.ok(candB !== undefined);
      assert.ok(candB.diagnostics?.some((item) => /receivedReworkHandoff|developer_report/.test(item)));
      assert.equal(candB.authorization.authorized, false);

      const reread = await runCli([
        "report",
        parsed.report.collabId,
        "--evidence-dir",
        prepared.evidenceDir,
        "--json",
      ]);
      assert.equal(reread.exitCode, 0, `failed report must remain readable: ${reread.stderr}`);
      const report = JSON.parse(reread.stdout) as V02BFourRoleReport;
      assert.equal(report.taskStatus, "needs_inspection");
      assert.equal(report.reworkHandoff, null);
      assert.ok(
        report.candidates
          .find((c) => c.candidateId === prepared.candBId)
          ?.diagnostics?.some((item) => /receivedReworkHandoff|developer_report/.test(item)),
      );
      await assertBlockedAndUnauthorized({
        dbPath: prepared.dbPath,
        evidenceDir: prepared.evidenceDir,
        taskId: prepared.paused.taskId,
      });
    });
  });

  it("P2-2: report rejects successful summaries with missing verification evidence, failed criteria, invalid evidence IDs, or mismatched authorization ID sets", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const run = await runV02BFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: path.join(tmpDir, "summary.sqlite"),
      });
      assert.equal(run.report?.status, "passed");
      const reportAbs = path.join(evidenceDir, run.report!.reportPath);
      const original = JSON.parse(await readFile(reportAbs, "utf8")) as Record<string, unknown>;
      const candidates = original["candidates"] as readonly Record<string, unknown>[];
      const finalCandidateId = original["finalCandidateId"];
      const finalIndex = candidates.findIndex((c) => c["candidateId"] === finalCandidateId);
      assert.ok(finalIndex >= 0);
      const finalCandidate = candidates[finalIndex]!;
      const originalFinalAuth = original["finalAuthorization"] as Record<string, unknown>;
      const originalTraceAuth = finalCandidate["authorization"] as Record<string, unknown>;
      const originalIds = originalFinalAuth["matchedEvidenceIds"] as readonly string[];
      assert.ok(originalIds.length >= 2 && new Set(originalIds).size >= 2);
      assert.deepEqual(originalTraceAuth["matchedEvidenceIds"], originalIds);

      const replaceFinalCandidate = (patch: Record<string, unknown>): Record<string, unknown>[] =>
        candidates.map((candidate, index) =>
          index === finalIndex ? { ...candidate, ...patch } : { ...candidate },
        );
      const withFinalEvidenceIds = (
        finalIds: readonly string[],
        traceIds: readonly string[],
      ): Record<string, unknown> => ({
        ...original,
        finalAuthorization: { ...originalFinalAuth, matchedEvidenceIds: finalIds },
        candidates: replaceFinalCandidate({
          authorization: { ...originalTraceAuth, matchedEvidenceIds: traceIds },
        }),
      });

      const variants: readonly (readonly [string, Record<string, unknown>])[] = [
        [
          "missing final verificationReportPath",
          { ...original, candidates: replaceFinalCandidate({ verificationReportPath: null }) },
        ],
        [
          "non-empty failedCriteria",
          { ...original, candidates: replaceFinalCandidate({ failedCriteria: ["AC-3"] }) },
        ],
        [
          "only one matched evidence ID",
          withFinalEvidenceIds([originalIds[0]!], [originalIds[0]!]),
        ],
        [
          "duplicate matched evidence IDs",
          withFinalEvidenceIds(["ev-duplicate", "ev-duplicate"], ["ev-duplicate", "ev-duplicate"]),
        ],
        [
          "empty matched evidence ID",
          withFinalEvidenceIds(["", "ev-valid"], ["", "ev-valid"]),
        ],
        [
          "final and trace authorization evidence ID sets differ",
          withFinalEvidenceIds(["ev-final-a", "ev-final-b"], ["ev-trace-a", "ev-trace-b"]),
        ],
      ];

      for (const [label, variant] of variants) {
        await writeFile(reportAbs, `${JSON.stringify(variant, null, 2)}\n`, "utf8");
        const res = await runCli([
          "report",
          run.report!.collabId,
          "--evidence-dir",
          evidenceDir,
          "--json",
        ]);
        assert.notEqual(res.exitCode, 0, `${label}: report must exit non-zero`);
        assert.match(res.stderr, /V02-B|invalid|not a valid/i, `${label}: expected schema diagnostic`);
      }
    });
  });
});
