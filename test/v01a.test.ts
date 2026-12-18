import assert from "node:assert/strict";
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { executeProcess, isPidAlive } from "../src/processExecutor.js";
import { redactText, resolveEvidencePath, sanitizeRunReport } from "../src/redaction.js";
import {
  listRunIds,
  readRunReport,
  runOfflineTask,
  runOfflineTaskForTest,
} from "../src/runner.js";
import { isRunReport, type RunReport } from "../src/types.js";
import { runIndependentAssertions } from "../src/verifier.js";
import { getWriterLockPath, readWriterLockState } from "../src/writerLock.js";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..");
const CLI_SCRIPT = path.resolve(TEST_DIR, "..", "src", "cli.js");
const PROCESS_EXECUTOR_MODULE = path.resolve(TEST_DIR, "..", "src", "processExecutor.js");

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v01a-test-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function waitForFile(filePath: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const content = await readFile(filePath, "utf8");
      if (content.trim().length > 0) {
        return content;
      }
    } catch {
      // Wait until file is created
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for file: ${filePath}`);
}

interface PidRecord {
  readonly actorPid: number;
  readonly childPid: number;
}

function parsePidRecord(raw: string): PidRecord {
  const parsed: unknown = JSON.parse(raw);
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof (parsed as { actorPid?: unknown }).actorPid !== "number" ||
    typeof (parsed as { childPid?: unknown }).childPid !== "number"
  ) {
    throw new Error(`Invalid PID record: ${raw}`);
  }
  return {
    actorPid: (parsed as { actorPid: number }).actorPid,
    childPid: (parsed as { childPid: number }).childPid,
  };
}

describe("V01-A Offline Executor & Reproducible Fixture", () => {
  it("A1: baseline fails first, mock fixes only approved file, candidate passes, report is re-readable", async () => {
    await withTempDir(async (evidenceBaseDir) => {
      const report = await runOfflineTask({
        scenario: "fix_valid",
        evidenceBaseDir,
      });

      assert.equal(report.source, "mock");
      assert.equal(report.isAi, false);
      assert.equal(report.status, "passed");
      assert.equal(report.failureCode, null);
      assert.equal(report.sanitizedError, null);
      assert.ok(report.durationMs >= 0);
      assert.match(report.isolationNotice, /do not replace OS-level/i);
      assert.equal(isRunReport(report), true);

      // Baseline assertions failed before modification
      assert.ok(report.baselineAssertions !== null);
      assert.equal(report.baselineAssertions.status, "failed");
      assert.ok(report.baselineAssertions.failedTests >= 2);

      // Candidate assertions all passed after mock modification
      assert.ok(report.candidateAssertions !== null);
      assert.equal(report.candidateAssertions.status, "passed");
      assert.equal(report.candidateAssertions.totalTests, 4);
      assert.equal(report.candidateAssertions.passedTests, 4);
      assert.equal(report.candidateAssertions.failedTests, 0);

      // Only approved file changed
      assert.ok(report.changes !== null);
      assert.deepEqual(report.changes.changedFiles, ["src/tags.mjs"]);
      assert.deepEqual(report.changes.addedFiles, []);
      assert.deepEqual(report.changes.deletedFiles, []);
      assert.deepEqual(report.changes.unauthorizedPaths, []);
      assert.deepEqual(report.changes.symlinkViolations, []);
      assert.ok(report.changes.diffPath !== null);
      assert.equal(report.evidence.runDir, report.runId);
      assert.equal(report.changes.diffPath, `${report.runId}/workspace.diff`);
      const diffText = await readFile(
        resolveEvidencePath(evidenceBaseDir, report.changes.diffPath),
        "utf8",
      );
      assert.match(diffText, /--- a\/src\/tags\.mjs/);
      assert.match(diffText, /\+\+\+ b\/src\/tags\.mjs/);

      // Report can be read back from disk
      const reloaded = await readRunReport(report.runId, evidenceBaseDir);
      assert.deepEqual(reloaded, report);
    });
  });

  it("Boundary: rejects real repository paths in V01-A", async () => {
    await withTempDir(async (evidenceBaseDir) => {
      const report = await runOfflineTask({
        repoPath: process.cwd(),
        evidenceBaseDir,
      });

      assert.equal(report.status, "blocked");
      assert.equal(report.failureCode, "real_repo_rejected");
      assert.equal(report.actorExecution, null);
      assert.ok(report.sanitizedError !== null);
      assert.match(report.sanitizedError, /real repository paths are not accepted/i);
      assert.equal(isRunReport(report), true);
    });
  });

  it("Boundary (P1-1): CLI rejects --executable and production runner only executes fixed mock actor", async () => {
    await withTempDir(async (evidenceBaseDir) => {
      const execOverrideAttempt = await executeProcess({
        executable: process.execPath,
        args: [
          CLI_SCRIPT,
          "run",
          "--executable",
          "/bin/echo",
          "--evidence-dir",
          evidenceBaseDir,
          "--json",
        ],
        cwd: process.cwd(),
        timeoutMs: 10_000,
      });
      assert.equal(execOverrideAttempt.summary.exitCode, 1);
      assert.match(execOverrideAttempt.stderr, /Unknown option: --executable/);
      assert.equal(execOverrideAttempt.stdout.trim(), "");
      assert.deepEqual(await listRunIds(evidenceBaseDir), []);

      // Even if an untyped JS caller injects executableOverride at runtime, production runner ignores it
      const untypedOptions = {
        scenario: "fix_valid",
        evidenceBaseDir,
        executableOverride: "/bin/echo",
      } as Parameters<typeof runOfflineTask>[0];
      const report = await runOfflineTask(untypedOptions);
      assert.equal(report.status, "passed");
      assert.equal(report.actorExecution?.executable, process.execPath);
    });
  });

  it("A2: mock exits 0 and claims completion without changing files -> external assertions fail", async () => {
    await withTempDir(async (evidenceBaseDir) => {
      const report = await runOfflineTask({
        scenario: "no_change",
        evidenceBaseDir,
      });

      assert.equal(report.status, "failed");
      assert.equal(report.failureCode, "assertion_failed");
      assert.equal(report.actorExecution?.exitCode, 0);
      assert.equal(report.actorClaim?.claimedStatus, "completed");
      assert.deepEqual(report.changes?.changedFiles, []);
      assert.equal(report.candidateAssertions?.status, "failed");
      assert.ok((report.candidateAssertions?.failedTests ?? 0) > 0);
      assert.equal(isRunReport(report), true);
    });
  });

  it("A2: mock exits 0 and claims completion with wrong implementation -> external assertions fail", async () => {
    await withTempDir(async (evidenceBaseDir) => {
      const report = await runOfflineTask({
        scenario: "wrong_implementation",
        evidenceBaseDir,
      });

      assert.equal(report.status, "failed");
      assert.equal(report.failureCode, "assertion_failed");
      assert.equal(report.actorExecution?.exitCode, 0);
      assert.equal(report.actorClaim?.claimedStatus, "completed");
      assert.deepEqual(report.changes?.changedFiles, ["src/tags.mjs"]);
      assert.equal(report.candidateAssertions?.status, "failed");
      const failedCaseNames = (report.candidateAssertions?.cases ?? [])
        .filter((item) => !item.passed)
        .map((item) => item.name);
      assert.ok(
        failedCaseNames.includes("removes_empty_tags_and_preserves_order_and_duplicates"),
        `Expected duplicate-preservation assertion to fail, got: ${failedCaseNames.join(", ")}`,
      );
      assert.equal(isRunReport(report), true);
    });
  });

  it("A3: distinguishes missing executable (internal fault), non-zero exit, corrupted output, and zero tests", async () => {
    await withTempDir(async (evidenceBaseDir) => {
      const missingExecReport = await runOfflineTaskForTest(
        {
          scenario: "fix_valid",
          evidenceBaseDir,
        },
        {
          simulateMissingExecutable: true,
        },
      );
      assert.equal(missingExecReport.status, "failed");
      assert.equal(missingExecReport.failureCode, "executable_not_found");
      assert.equal(isRunReport(missingExecReport), true);

      const nonZeroReport = await runOfflineTask({
        scenario: "non_zero_exit",
        evidenceBaseDir,
      });
      assert.equal(nonZeroReport.status, "failed");
      assert.equal(nonZeroReport.failureCode, "non_zero_exit");
      assert.equal(nonZeroReport.actorExecution?.exitCode, 2);
      assert.equal(isRunReport(nonZeroReport), true);

      const corruptedReport = await runOfflineTask({
        scenario: "corrupted_output",
        evidenceBaseDir,
      });
      assert.equal(corruptedReport.status, "failed");
      assert.equal(corruptedReport.failureCode, "corrupted_output");
      assert.equal(corruptedReport.actorExecution?.exitCode, 0);
      assert.equal(isRunReport(corruptedReport), true);

      const zeroTestsReport = await runOfflineTask({
        scenario: "fix_valid",
        simulateZeroTests: true,
        evidenceBaseDir,
      });
      assert.equal(zeroTestsReport.status, "failed");
      assert.equal(zeroTestsReport.failureCode, "zero_tests");
      assert.equal(zeroTestsReport.candidateAssertions?.status, "zero_tests");
      assert.equal(zeroTestsReport.candidateAssertions?.exitCode, 0);
      assert.equal(zeroTestsReport.candidateAssertions?.totalTests, 0);
      assert.equal(isRunReport(zeroTestsReport), true);

      const distinctCodes = new Set([
        missingExecReport.failureCode,
        nonZeroReport.failureCode,
        corruptedReport.failureCode,
        zeroTestsReport.failureCode,
      ]);
      assert.equal(distinctCodes.size, 4);
    });
  });

  it("A4: timeout terminates hanging mock actor and its spawned child process", async () => {
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const childPidFile = path.join(tempRoot, "timeout-pids.json");

      const report = await runOfflineTaskForTest(
        {
          scenario: "hang_with_child",
          timeoutMs: 600,
          killGraceMs: 150,
          evidenceBaseDir,
        },
        {
          childPidFile,
        },
      );

      assert.equal(report.status, "timed_out");
      assert.equal(report.failureCode, "timed_out");
      assert.equal(report.actorExecution?.timedOut, true);
      assert.equal(report.actorExecution?.exitConfirmed, true);
      assert.equal(isRunReport(report), true);

      const pids = parsePidRecord(await readFile(childPidFile, "utf8"));
      assert.equal(isPidAlive(pids.actorPid), false, "Mock actor PID should have exited");
      assert.equal(isPidAlive(pids.childPid), false, "Spawned child PID should have exited");
    });
  });

  it("A4: active cancel terminates hanging mock actor and its spawned child process", async () => {
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const childPidFile = path.join(tempRoot, "cancel-pids.json");
      const controller = new AbortController();

      const runPromise = runOfflineTaskForTest(
        {
          scenario: "hang_with_child",
          timeoutMs: 15_000,
          killGraceMs: 150,
          signal: controller.signal,
          evidenceBaseDir,
        },
        {
          childPidFile,
        },
      );

      const rawPidRecord = await waitForFile(childPidFile, 5_000);
      const pids = parsePidRecord(rawPidRecord);
      assert.equal(isPidAlive(pids.actorPid), true);
      assert.equal(isPidAlive(pids.childPid), true);

      controller.abort();
      const report = await runPromise;

      assert.equal(report.status, "cancelled");
      assert.equal(report.failureCode, "cancelled");
      assert.equal(report.actorExecution?.cancelled, true);
      assert.equal(report.actorExecution?.exitConfirmed, true);
      assert.equal(isRunReport(report), true);
      assert.equal(isPidAlive(pids.actorPid), false, "Mock actor PID should have exited after cancel");
      assert.equal(isPidAlive(pids.childPid), false, "Spawned child PID should have exited after cancel");
    });
  });

  it("A4: unconfirmed exit blocks subsequent reruns and explains reason", async () => {
    await withTempDir(async (evidenceBaseDir) => {
      const firstReport = await runOfflineTaskForTest(
        {
          scenario: "hang_with_child",
          timeoutMs: 300,
          killGraceMs: 100,
          evidenceBaseDir,
        },
        {
          confirmExitProbe: async () => false,
        },
      );

      assert.equal(firstReport.status, "blocked");
      assert.equal(firstReport.failureCode, "exit_unconfirmed");
      assert.equal(firstReport.actorExecution?.exitConfirmed, false);
      assert.ok(firstReport.sanitizedError !== null);
      assert.match(firstReport.sanitizedError, /could not be confirmed/i);
      assert.equal(isRunReport(firstReport), true);

      const lockState = await readWriterLockState(evidenceBaseDir);
      assert.ok(lockState !== null);
      assert.equal(lockState.status, "blocked_unconfirmed_exit");
      assert.equal(lockState.runId, firstReport.runId);

      const rerunReport = await runOfflineTask({
        scenario: "fix_valid",
        evidenceBaseDir,
      });
      assert.equal(rerunReport.status, "blocked");
      assert.equal(rerunReport.failureCode, "writer_blocked_unconfirmed_exit");
      assert.equal(rerunReport.actorExecution, null);
      assert.ok(rerunReport.sanitizedError !== null);
      assert.match(rerunReport.sanitizedError, new RegExp(firstReport.runId));
      assert.equal(isRunReport(rerunReport), true);
    });
  });

  it("Cancel lifecycle (P1-2): AbortSignal covers pre-start, baseline, post-actor/pre-verify, and post-verify", async () => {
    await withTempDir(async (evidenceBaseDir) => {
      // 1. Pre-aborted signal must cancel before baseline verification even runs
      const preAborted = new AbortController();
      preAborted.abort();
      const preReport = await runOfflineTask({
        scenario: "fix_valid",
        evidenceBaseDir,
        signal: preAborted.signal,
      });
      assert.equal(preReport.status, "cancelled");
      assert.equal(preReport.failureCode, "cancelled");
      assert.equal(preReport.baselineAssertions, null);
      assert.equal(preReport.actorExecution, null);
      assert.equal(preReport.candidateAssertions, null);
      assert.equal(isRunReport(preReport), true);

      // 2. Abort right after actor exits 0 and before candidate verification starts
      const afterActorCtrl = new AbortController();
      const afterActorReport = await runOfflineTaskForTest(
        {
          scenario: "fix_valid",
          evidenceBaseDir,
          signal: afterActorCtrl.signal,
        },
        {
          afterActorExit: () => {
            afterActorCtrl.abort();
          },
        },
      );
      assert.equal(afterActorReport.status, "cancelled");
      assert.equal(afterActorReport.failureCode, "cancelled");
      assert.equal(afterActorReport.actorExecution?.exitCode, 0);
      assert.equal(afterActorReport.candidateAssertions, null);
      assert.equal(isRunReport(afterActorReport), true);

      // 3. Abort right after diff check and immediately before candidate verifier starts
      const beforeVerifyCtrl = new AbortController();
      const beforeVerifyReport = await runOfflineTaskForTest(
        {
          scenario: "fix_valid",
          evidenceBaseDir,
          signal: beforeVerifyCtrl.signal,
        },
        {
          beforeCandidateVerify: () => {
            beforeVerifyCtrl.abort();
          },
        },
      );
      assert.equal(beforeVerifyReport.status, "cancelled");
      assert.equal(beforeVerifyReport.failureCode, "cancelled");
      assert.equal(beforeVerifyReport.candidateAssertions, null);
      assert.equal(isRunReport(beforeVerifyReport), true);

      // 4. Abort immediately after candidate verification passes must still never report passed
      const afterVerifyCtrl = new AbortController();
      const afterVerifyReport = await runOfflineTaskForTest(
        {
          scenario: "fix_valid",
          evidenceBaseDir,
          signal: afterVerifyCtrl.signal,
        },
        {
          afterCandidateVerify: () => {
            afterVerifyCtrl.abort();
          },
        },
      );
      assert.equal(afterVerifyReport.status, "cancelled");
      assert.equal(afterVerifyReport.failureCode, "cancelled");
      assert.equal(isRunReport(afterVerifyReport), true);

      // 5. Direct verifier invocation respects AbortSignal
      const verifierCtrl = new AbortController();
      verifierCtrl.abort();
      const verifierOutcome = await runIndependentAssertions({
        phase: "candidate",
        targetFilePath: path.join(evidenceBaseDir, "unused.mjs"),
        cwd: evidenceBaseDir,
        signal: verifierCtrl.signal,
      });
      assert.equal(verifierOutcome.cancelled, true);
      assert.equal(verifierOutcome.exitConfirmed, true);
      assert.equal(verifierOutcome.result.status, "cancelled");
      assert.equal(verifierOutcome.result.totalTests, 0);
    });
  });

  it("Process cleanup (P1-3): parent does not exit early before SIGKILL escalates and kills SIGTERM-ignoring grandchild", async () => {
    await withTempDir(async (tempRoot) => {
      const readyFile = path.join(tempRoot, "grandchild-ready.pid");
      const grandchildScript = path.join(tempRoot, "grandchild.mjs");
      const childScript = path.join(tempRoot, "child.mjs");
      const parentScript = path.join(tempRoot, "parent.mjs");

      await writeFile(
        grandchildScript,
        [
          "import fs from 'node:fs';",
          "process.on('SIGTERM', () => {});",
          `fs.writeFileSync(${JSON.stringify(readyFile)}, String(process.pid));`,
          "setInterval(() => {}, 60000);",
        ].join("\n"),
        "utf8",
      );

      await writeFile(
        childScript,
        [
          "import { spawn } from 'node:child_process';",
          "import fs from 'node:fs';",
          `spawn(process.execPath, [${JSON.stringify(grandchildScript)}], { stdio: 'ignore' });`,
          `const deadline = Date.now() + 3000;`,
          `while (!fs.existsSync(${JSON.stringify(readyFile)}) && Date.now() < deadline) {}`,
          "process.exit(0);",
        ].join("\n"),
        "utf8",
      );

      await writeFile(
        parentScript,
        [
          `import { executeProcess } from ${JSON.stringify(PROCESS_EXECUTOR_MODULE)};`,
          "const res = await executeProcess({",
          "  executable: process.execPath,",
          `  args: [${JSON.stringify(childScript)}],`,
          `  cwd: ${JSON.stringify(tempRoot)},`,
          "  timeoutMs: 5000,",
          "  killGraceMs: 150,",
          "  confirmExitTimeoutMs: 1000,",
          "});",
          "process.stdout.write('PARENT_COMPLETED:' + JSON.stringify(res.summary) + '\\n');",
        ].join("\n"),
        "utf8",
      );

      const parentExec = await executeProcess({
        executable: process.execPath,
        args: [parentScript],
        cwd: tempRoot,
        timeoutMs: 10_000,
      });

      const gcPid = Number((await readFile(readyFile, "utf8")).trim());
      try {
        assert.equal(
          parentExec.summary.exitCode,
          0,
          `Parent exited unexpectedly: stderr=${parentExec.stderr}`,
        );
        assert.match(parentExec.stdout, /^PARENT_COMPLETED:/);
        const parsedSummary: unknown = JSON.parse(
          parentExec.stdout.trim().slice("PARENT_COMPLETED:".length),
        );
        assert.equal((parsedSummary as { exitConfirmed?: unknown }).exitConfirmed, true);
        assert.equal(
          isPidAlive(gcPid),
          false,
          "SIGTERM-ignoring grandchild must be forcefully reaped via SIGKILL before parent returns",
        );
      } finally {
        if (Number.isInteger(gcPid) && gcPid > 0 && isPidAlive(gcPid)) {
          try {
            process.kill(gcPid, "SIGKILL");
          } catch {
            // ignore
          }
        }
      }
    });
  });

  it("A5: rejects unauthorized extra file modifications", async () => {
    await withTempDir(async (evidenceBaseDir) => {
      const report = await runOfflineTask({
        scenario: "extra_file",
        evidenceBaseDir,
      });

      assert.equal(report.status, "failed");
      assert.equal(report.failureCode, "out_of_bounds_modification");
      assert.ok(report.changes !== null);
      assert.ok(report.changes.unauthorizedPaths.includes("UNAPPROVED_EXTRA.txt"));
      assert.equal(report.candidateAssertions, null);
      assert.equal(isRunReport(report), true);
    });
  });

  it("A5: rejects symlink escape attempts", async () => {
    await withTempDir(async (evidenceBaseDir) => {
      const report = await runOfflineTask({
        scenario: "symlink_escape",
        evidenceBaseDir,
      });

      assert.equal(report.status, "failed");
      assert.equal(report.failureCode, "symlink_escape");
      assert.ok(report.changes !== null);
      assert.ok(report.changes.symlinkViolations.length > 0);
      assert.equal(report.candidateAssertions, null);
      assert.equal(isRunReport(report), true);
    });
  });

  it("A5: repeated runs isolate evidence directories without overwriting", async () => {
    await withTempDir(async (evidenceBaseDir) => {
      const run1 = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const run2 = await runOfflineTask({ scenario: "wrong_implementation", evidenceBaseDir });

      assert.notEqual(run1.runId, run2.runId);
      assert.notEqual(run1.evidence.runDir, run2.evidence.runDir);
      assert.notEqual(run1.evidence.reportPath, run2.evidence.reportPath);

      const reloaded1 = await readRunReport(run1.runId, evidenceBaseDir);
      const reloaded2 = await readRunReport(run2.runId, evidenceBaseDir);
      assert.equal(reloaded1.status, "passed");
      assert.equal(reloaded2.status, "failed");
      assert.equal(reloaded2.failureCode, "assertion_failed");

      const listed = await listRunIds(evidenceBaseDir);
      assert.equal(listed.length, 2);
      assert.ok(listed.includes(run1.runId));
      assert.ok(listed.includes(run2.runId));
    });
  });

  it("A5: redacts synthetic secrets from reports and all saved evidence files", async () => {
    await withTempDir(async (evidenceBaseDir) => {
      const report = await runOfflineTask({
        scenario: "secret_in_logs",
        evidenceBaseDir,
      });

      assert.equal(report.status, "passed");
      assert.ok(report.actorClaim !== null);
      assert.match(report.actorClaim.summary, /\[REDACTED\]/);

      const forbiddenSecrets = [
        ["sk", "ant", "FAKE_TEST_KEY_1234567890"].join("-"),
        ["AIzaSy", "FAKE_GEMINI_TEST_KEY_9876543210"].join(""),
        ["fake", "jwt", "token", "abcdef1234567890"].join("-"),
        ["ghp", "FAKEGITHUBTOKEN1234567890"].join("_"),
        ["FAKE", "SECRET", "DO_NOT_LEAK_999"].join("_"),
      ];

      const filesToInspect = [
        report.evidence.reportPath,
        report.evidence.actorStdoutPath,
        report.evidence.actorStderrPath,
        report.evidence.diffPath,
        report.evidence.baselineVerifierPath,
        report.evidence.candidateVerifierPath,
      ].filter((filePath): filePath is string => filePath !== null);

      assert.ok(filesToInspect.length >= 4);
      const serializedReport = JSON.stringify(report);

      for (const secret of forbiddenSecrets) {
        assert.equal(
          serializedReport.includes(secret),
          false,
          `In-memory report leaked synthetic secret: ${secret}`,
        );
      }

      for (const filePath of filesToInspect) {
        const content = await readFile(resolveEvidencePath(evidenceBaseDir, filePath), "utf8");
        for (const secret of forbiddenSecrets) {
          assert.equal(
            content.includes(secret),
            false,
            `Evidence file ${path.basename(filePath)} leaked synthetic secret`,
          );
        }
      }

      assert.ok(report.evidence.actorStderrPath !== null);
      const stderrLog = await readFile(
        resolveEvidencePath(evidenceBaseDir, report.evidence.actorStderrPath),
        "utf8",
      );
      assert.match(stderrLog, /\[REDACTED\]/);
    });
  });

  it("Unified redaction (P2-4): memory, CLI --json, and disk match identically while keeping evidence paths accessible", async () => {
    await withTempDir(async (tempRoot) => {
      // Use a directory name that matches a secret-like prefix (cli_...) to verify local evidence paths stay safe, relative, and accessible without leaking parent dirs
      const patternMatchingEvidenceDir = path.join(tempRoot, "cli_1234567890ab", "runs");

      const cliExec = await executeProcess({
        executable: process.execPath,
        args: [
          CLI_SCRIPT,
          "run",
          "--scenario",
          "secret_in_logs",
          "--evidence-dir",
          patternMatchingEvidenceDir,
          "--json",
        ],
        cwd: process.cwd(),
        timeoutMs: 15_000,
      });
      assert.equal(cliExec.summary.exitCode, 0, cliExec.stderr);
      const forbiddenSecret = ["sk", "ant", "FAKE_TEST_KEY_1234567890"].join("-");
      assert.equal(cliExec.stdout.includes(forbiddenSecret), false);
      assert.equal(cliExec.stdout.includes("cli_1234567890ab"), false);

      const cliReport: unknown = JSON.parse(cliExec.stdout);
      assert.equal(isRunReport(cliReport), true);
      if (!isRunReport(cliReport)) {
        return;
      }

      const diskReport = await readRunReport(cliReport.runId, patternMatchingEvidenceDir);
      assert.deepEqual(cliReport, diskReport);

      // Every recorded relative evidence path must resolve safely and exist on disk
      const evidencePaths = [
        diskReport.evidence.runDir,
        diskReport.evidence.reportPath,
        diskReport.evidence.actorStdoutPath,
        diskReport.evidence.actorStderrPath,
        diskReport.evidence.diffPath,
        diskReport.evidence.baselineVerifierPath,
        diskReport.evidence.candidateVerifierPath,
        diskReport.changes?.diffPath ?? null,
      ].filter((filePath): filePath is string => filePath !== null);
      assert.ok(evidencePaths.length >= 7);
      for (const filePath of evidencePaths) {
        await access(resolveEvidencePath(patternMatchingEvidenceDir, filePath));
      }

      // sanitizeRunReport must also redact secrets in changes/unauthorizedPaths/symlinkViolations while preserving diffPath
      const syntheticSecret = ["FAKE", "SECRET", "IN_DIFF_PATH_777"].join("_");
      const unsanitizedReport: RunReport = {
        ...diskReport,
        changes: {
          allowedPaths: ["src/tags.mjs"],
          changedFiles: ["src/tags.mjs", `leak-${syntheticSecret}.txt`],
          addedFiles: [`leak-${syntheticSecret}.txt`],
          modifiedFiles: ["src/tags.mjs"],
          deletedFiles: [],
          unauthorizedPaths: [`leak-${syntheticSecret}.txt`],
          symlinkViolations: [`bad-link -> /outside/${syntheticSecret}`],
          diffPath: diskReport.evidence.diffPath,
        },
      };
      const sanitized = sanitizeRunReport(unsanitizedReport);
      assert.equal(JSON.stringify(sanitized.changes?.unauthorizedPaths).includes(syntheticSecret), false);
      assert.equal(JSON.stringify(sanitized.changes?.symlinkViolations).includes(syntheticSecret), false);
      assert.equal(sanitized.changes?.diffPath, diskReport.evidence.diffPath);
      assert.equal(sanitized.evidence.reportPath, diskReport.evidence.reportPath);
    });
  });

  it("Report schema validation (P2-5): rejects corrupted, missing-field, invalid-enum, and inconsistent reports", async () => {
    await withTempDir(async (evidenceBaseDir) => {
      const validReport = await runOfflineTask({
        scenario: "fix_valid",
        evidenceBaseDir,
      });
      assert.equal(isRunReport(validReport), true);

      // Checked-in sanitized example must also pass strict schema validation
      const examplePath = path.join(
        REPO_ROOT,
        "docs",
        "examples",
        "v01a-sanitized-report.example.json",
      );
      const exampleReport = await readRunReport(examplePath);
      assert.equal(exampleReport.status, "passed");

      const invalidSamples: readonly [string, unknown][] = [
        ["invalid status enum", { ...validReport, status: "BOGUS_STATUS" }],
        ["missing failureCode", { ...validReport, failureCode: undefined }],
        ["invalid failureCode", { ...validReport, status: "failed", failureCode: "not_a_code", sanitizedError: "err" }],
        ["missing workspaceMode", { ...validReport, workspaceMode: undefined }],
        ["negative durationMs", { ...validReport, durationMs: -1 }],
        ["invalid timestamp", { ...validReport, startedAt: "not-a-timestamp" }],
        [
          "finishedAt earlier than startedAt",
          {
            ...validReport,
            startedAt: "2026-12-17T15:00:00.000Z",
            finishedAt: "2026-12-17T14:59:59.000Z",
          },
        ],
        ["passed with non-null failureCode", { ...validReport, failureCode: "assertion_failed" }],
        ["passed with sanitizedError", { ...validReport, sanitizedError: "unexpected error" }],
        ["passed without candidateAssertions", { ...validReport, candidateAssertions: null }],
        [
          "passed with failed candidateAssertions",
          {
            ...validReport,
            candidateAssertions: {
              ...validReport.candidateAssertions,
              status: "failed",
              passedTests: 3,
              failedTests: 1,
            },
          },
        ],
        [
          "passed with unconfirmed actor exit",
          {
            ...validReport,
            actorExecution: {
              ...validReport.actorExecution,
              exitConfirmed: false,
            },
          },
        ],
        [
          "passed with unauthorized changes",
          {
            ...validReport,
            changes: {
              ...validReport.changes,
              changedFiles: ["src/tags.mjs", "extra.txt"],
              addedFiles: ["extra.txt"],
              unauthorizedPaths: ["extra.txt"],
            },
          },
        ],
        [
          "blocked status paired with failed failureCode",
          {
            ...validReport,
            status: "blocked",
            failureCode: "assertion_failed",
            sanitizedError: "mismatch",
          },
        ],
        [
          "failed status with null sanitizedError",
          {
            ...validReport,
            status: "failed",
            failureCode: "non_zero_exit",
            sanitizedError: null,
          },
        ],
        [
          "assertion phase mismatch",
          {
            ...validReport,
            baselineAssertions: {
              ...validReport.baselineAssertions,
              phase: "candidate",
            },
          },
        ],
        [
          "assertion tampered passed/failed count",
          {
            ...validReport,
            candidateAssertions: {
              ...validReport.candidateAssertions,
              passedTests: 2,
              failedTests: 2,
            },
          },
        ],
        [
          "workspace diff changedFiles inconsistent with modifiedFiles",
          {
            ...validReport,
            changes: {
              ...validReport.changes,
              changedFiles: [],
            },
          },
        ],
        [
          "changes.diffPath disagrees with evidence.diffPath",
          {
            ...validReport,
            changes: {
              ...validReport.changes,
              diffPath: "/different/path.diff",
            },
          },
        ],
        [
          "actorExecution timedOut and cancelled simultaneously",
          {
            ...validReport,
            status: "cancelled",
            failureCode: "cancelled",
            sanitizedError: "cancelled",
            actorExecution: {
              ...validReport.actorExecution,
              timedOut: true,
              cancelled: true,
            },
          },
        ],
        [
          "invalid evidence optional path type",
          {
            ...validReport,
            evidence: {
              ...validReport.evidence,
              actorStdoutPath: 12345,
            },
          },
        ],
      ];

      for (const [label, sample] of invalidSamples) {
        assert.equal(isRunReport(sample), false, `Expected invalid report to be rejected: ${label}`);
      }

      // readRunReport must reject tampered report file on disk
      const tamperedPath = path.join(evidenceBaseDir, "tampered-report.json");
      await writeFile(
        tamperedPath,
        JSON.stringify({ ...validReport, status: "passed", failureCode: "assertion_failed" }),
        "utf8",
      );
      await assert.rejects(() => readRunReport(tamperedPath), /does not match V01-A RunReport schema/);
    });
  });

  it("CLI: demo, report, list, and --repo boundary check work end-to-end", async () => {
    await withTempDir(async (evidenceBaseDir) => {
      const demoExec = await executeProcess({
        executable: process.execPath,
        args: [CLI_SCRIPT, "demo", "--evidence-dir", evidenceBaseDir, "--json"],
        cwd: process.cwd(),
        timeoutMs: 15_000,
      });
      assert.equal(demoExec.summary.exitCode, 0, demoExec.stderr);
      const parsedDemo: unknown = JSON.parse(demoExec.stdout);
      assert.equal(isRunReport(parsedDemo), true);
      if (!isRunReport(parsedDemo)) {
        return;
      }
      assert.equal(parsedDemo.status, "passed");
      assert.equal(parsedDemo.source, "mock");

      const reportExec = await executeProcess({
        executable: process.execPath,
        args: [CLI_SCRIPT, "report", parsedDemo.runId, "--evidence-dir", evidenceBaseDir, "--json"],
        cwd: process.cwd(),
        timeoutMs: 10_000,
      });
      assert.equal(reportExec.summary.exitCode, 0, reportExec.stderr);
      const reloaded: unknown = JSON.parse(reportExec.stdout);
      assert.deepEqual(reloaded, parsedDemo);

      const repoRejectExec = await executeProcess({
        executable: process.execPath,
        args: [CLI_SCRIPT, "run", "--repo", process.cwd(), "--evidence-dir", evidenceBaseDir, "--json"],
        cwd: process.cwd(),
        timeoutMs: 10_000,
      });
      assert.equal(repoRejectExec.summary.exitCode, 1);
      const parsedReject: unknown = JSON.parse(repoRejectExec.stdout);
      assert.equal(isRunReport(parsedReject), true);
      if (isRunReport(parsedReject)) {
        assert.equal(parsedReject.status, "blocked");
        assert.equal(parsedReject.failureCode, "real_repo_rejected");
      }
    });
  });

  it("Process bounds: caps output size and marks outputTruncated", async () => {
    const res = await executeProcess({
      executable: process.execPath,
      args: ["-e", "process.stdout.write('x'.repeat(2048));"],
      cwd: os.tmpdir(),
      timeoutMs: 5_000,
      maxOutputBytes: 128,
    });
    assert.equal(res.summary.exitCode, 0);
    assert.equal(res.summary.outputTruncated, true);
    assert.equal(Buffer.byteLength(res.stdout, "utf8"), 128);
  });

  it("Writer lock: blocks concurrent second writer while first run is active", async () => {
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const childPidFile = path.join(tempRoot, "concurrent-pids.json");
      const controller = new AbortController();

      const firstRunPromise = runOfflineTaskForTest(
        {
          scenario: "hang_with_child",
          timeoutMs: 15_000,
          killGraceMs: 150,
          signal: controller.signal,
          evidenceBaseDir,
        },
        {
          childPidFile,
        },
      );

      await waitForFile(childPidFile, 5_000);

      const secondReport = await runOfflineTask({
        scenario: "fix_valid",
        evidenceBaseDir,
      });
      assert.equal(secondReport.status, "blocked");
      assert.equal(secondReport.failureCode, "writer_busy");
      assert.equal(secondReport.actorExecution, null);
      assert.equal(isRunReport(secondReport), true);

      controller.abort();
      const firstReport = await firstRunPromise;
      assert.equal(firstReport.status, "cancelled");
      assert.equal(firstReport.actorExecution?.exitConfirmed, true);
      assert.equal(isRunReport(firstReport), true);
    });
  });

  it("Redaction: masks JSON-quoted secret keys as well as env-style assignments", () => {
    const fakeVal = ["fake", "json", "secret", "value", "12345"].join("-");
    const input = JSON.stringify({ api_key: fakeVal, token: fakeVal, safe: "ok" });
    const redacted = redactText(input);
    assert.equal(redacted.includes(fakeVal), false);
    assert.match(redacted, /\[REDACTED\]/);
    assert.match(redacted, /"safe":"ok"/);
  });

  it("R2-P1-1: unconfirmed exit + IO exception protects writer lock across baseline, actor, candidate, and lock write failures", async () => {
    // 1. Mock actor unconfirmed exit + EISDIR when writing actor.stdout.log
    await withTempDir(async (evidenceBaseDir) => {
      await assert.rejects(
        () =>
          runOfflineTaskForTest(
            {
              scenario: "hang_with_child",
              timeoutMs: 250,
              killGraceMs: 80,
              evidenceBaseDir,
            },
            {
              confirmExitProbe: async () => {
                const ids = await listRunIds(evidenceBaseDir);
                assert.equal(ids.length, 1);
                const runId = ids[0];
                assert.ok(runId !== undefined);
                await mkdir(path.join(evidenceBaseDir, runId, "actor.stdout.log"));
                return false;
              },
            },
          ),
        /EISDIR/,
      );
      const lockState = await readWriterLockState(evidenceBaseDir);
      assert.ok(lockState !== null);
      assert.equal(lockState.status, "blocked_unconfirmed_exit");
      const nextRun = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      assert.equal(nextRun.status, "blocked");
      assert.equal(nextRun.failureCode, "writer_blocked_unconfirmed_exit");
    });

    // 2. Mock actor unconfirmed exit + ENOENT when runDir disappears before log write
    await withTempDir(async (evidenceBaseDir) => {
      await assert.rejects(
        () =>
          runOfflineTaskForTest(
            {
              scenario: "hang_with_child",
              timeoutMs: 250,
              killGraceMs: 80,
              evidenceBaseDir,
            },
            {
              confirmExitProbe: async () => {
                const ids = await listRunIds(evidenceBaseDir);
                for (const id of ids) {
                  await rm(path.join(evidenceBaseDir, id), { recursive: true, force: true });
                }
                return false;
              },
            },
          ),
        /ENOENT/,
      );
      const lockState = await readWriterLockState(evidenceBaseDir);
      assert.ok(lockState !== null);
      assert.equal(lockState.status, "blocked_unconfirmed_exit");
      const nextRun = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      assert.equal(nextRun.status, "blocked");
      assert.equal(nextRun.failureCode, "writer_blocked_unconfirmed_exit");
    });

    // 3. Baseline verifier unconfirmed exit + EISDIR when writing baseline-verifier.json
    await withTempDir(async (evidenceBaseDir) => {
      await assert.rejects(
        () =>
          runOfflineTaskForTest(
            {
              scenario: "fix_valid",
              evidenceBaseDir,
            },
            {
              baselineConfirmExitProbe: async () => {
                const ids = await listRunIds(evidenceBaseDir);
                assert.equal(ids.length, 1);
                const runId = ids[0];
                assert.ok(runId !== undefined);
                await mkdir(path.join(evidenceBaseDir, runId, "baseline-verifier.json"));
                return false;
              },
            },
          ),
        /EISDIR/,
      );
      const lockState = await readWriterLockState(evidenceBaseDir);
      assert.ok(lockState !== null);
      assert.equal(lockState.status, "blocked_unconfirmed_exit");
      const nextRun = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      assert.equal(nextRun.status, "blocked");
      assert.equal(nextRun.failureCode, "writer_blocked_unconfirmed_exit");
    });

    // 4. Candidate verifier unconfirmed exit + EISDIR when writing candidate-verifier.json
    await withTempDir(async (evidenceBaseDir) => {
      await assert.rejects(
        () =>
          runOfflineTaskForTest(
            {
              scenario: "fix_valid",
              evidenceBaseDir,
            },
            {
              candidateConfirmExitProbe: async () => {
                const ids = await listRunIds(evidenceBaseDir);
                assert.equal(ids.length, 1);
                const runId = ids[0];
                assert.ok(runId !== undefined);
                await mkdir(path.join(evidenceBaseDir, runId, "candidate-verifier.json"));
                return false;
              },
            },
          ),
        /EISDIR/,
      );
      const lockState = await readWriterLockState(evidenceBaseDir);
      assert.ok(lockState !== null);
      assert.equal(lockState.status, "blocked_unconfirmed_exit");
      const nextRun = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      assert.equal(nextRun.status, "blocked");
      assert.equal(nextRun.failureCode, "writer_blocked_unconfirmed_exit");
    });

    // 5. Unconfirmed exit when persisting lock update itself fails (read-only lock file)
    await withTempDir(async (evidenceBaseDir) => {
      const lockPath = getWriterLockPath(evidenceBaseDir);
      try {
        await assert.rejects(
          () =>
            runOfflineTaskForTest(
              {
                scenario: "hang_with_child",
                timeoutMs: 250,
                killGraceMs: 80,
                evidenceBaseDir,
              },
              {
                confirmExitProbe: async () => {
                  await chmod(lockPath, 0o444);
                  return false;
                },
              },
            ),
          /EACCES|EPERM/,
        );
        // Lock file must NOT have been released in finally
        await access(lockPath);
        const nextRun = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
        assert.equal(nextRun.status, "blocked");
        assert.ok(
          nextRun.failureCode === "writer_busy" ||
            nextRun.failureCode === "writer_blocked_unconfirmed_exit",
        );
      } finally {
        await chmod(lockPath, 0o644).catch(() => {});
      }
    });
  });

  it("R2-P1-2: production runOfflineTask and CLI reject or ignore external childPidFile", async () => {
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const outsideTarget = path.join(tempRoot, "should-not-be-written.json");

      // Untyped runtime injection into runOfflineTask must not write outside workspace
      const untypedOptions = {
        scenario: "hang_with_child",
        timeoutMs: 250,
        killGraceMs: 80,
        evidenceBaseDir,
        childPidFile: outsideTarget,
      } as Parameters<typeof runOfflineTask>[0];
      const report = await runOfflineTask(untypedOptions);
      assert.equal(report.status, "timed_out");
      await assert.rejects(() => access(outsideTarget), /ENOENT/);

      // CLI must reject --child-pid-file as an unknown option
      const cliAttempt = await executeProcess({
        executable: process.execPath,
        args: [
          CLI_SCRIPT,
          "run",
          "--scenario",
          "hang_with_child",
          "--child-pid-file",
          outsideTarget,
          "--evidence-dir",
          evidenceBaseDir,
        ],
        cwd: process.cwd(),
        timeoutMs: 10_000,
      });
      assert.equal(cliAttempt.summary.exitCode, 1);
      assert.match(cliAttempt.stderr, /Unknown option: --child-pid-file/);
      await assert.rejects(() => access(outsideTarget), /ENOENT/);
    });
  });

  it("R2-P2-3: isRunReport enforces approved changes, independent allowedPaths check, full evidence, and no exitCode/signal conflict", async () => {
    await withTempDir(async (evidenceBaseDir) => {
      const valid = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      assert.equal(isRunReport(valid), true);
      assert.ok(valid.changes !== null);
      assert.ok(valid.actorExecution !== null);
      assert.ok(valid.baselineAssertions !== null);
      assert.ok(valid.candidateAssertions !== null);

      const invalidCases: readonly [string, unknown][] = [
        [
          "passed with no file changes",
          {
            ...valid,
            changes: {
              ...valid.changes,
              changedFiles: [],
              addedFiles: [],
              modifiedFiles: [],
              deletedFiles: [],
              unauthorizedPaths: [],
            },
          },
        ],
        [
          "passed with unauthorized file omitted from unauthorizedPaths",
          {
            ...valid,
            changes: {
              ...valid.changes,
              changedFiles: ["src/tags.mjs", "evil.txt"],
              addedFiles: ["evil.txt"],
              modifiedFiles: ["src/tags.mjs"],
              unauthorizedPaths: [],
            },
          },
        ],
        [
          "failed report with unauthorized file omitted from unauthorizedPaths",
          {
            ...valid,
            status: "failed",
            failureCode: "assertion_failed",
            sanitizedError: "failed",
            changes: {
              ...valid.changes,
              changedFiles: ["src/tags.mjs", "evil.txt"],
              addedFiles: ["evil.txt"],
              modifiedFiles: ["src/tags.mjs"],
              unauthorizedPaths: [],
            },
          },
        ],
        [
          "traversal path inside allowedPaths",
          {
            ...valid,
            changes: {
              ...valid.changes,
              allowedPaths: ["../outside.mjs"],
              changedFiles: ["../outside.mjs"],
              modifiedFiles: ["../outside.mjs"],
            },
          },
        ],
        [
          "passed missing actorStdoutPath",
          {
            ...valid,
            evidence: { ...valid.evidence, actorStdoutPath: null },
          },
        ],
        [
          "passed missing actorStderrPath",
          {
            ...valid,
            evidence: { ...valid.evidence, actorStderrPath: null },
          },
        ],
        [
          "passed missing diffPath",
          {
            ...valid,
            changes: { ...valid.changes, diffPath: null },
            evidence: { ...valid.evidence, diffPath: null },
          },
        ],
        [
          "passed missing baselineVerifierPath",
          {
            ...valid,
            evidence: { ...valid.evidence, baselineVerifierPath: null },
          },
        ],
        [
          "passed missing candidateVerifierPath",
          {
            ...valid,
            evidence: { ...valid.evidence, candidateVerifierPath: null },
          },
        ],
        [
          "actorExecution exitCode and signal conflict",
          {
            ...valid,
            actorExecution: { ...valid.actorExecution, exitCode: 0, signal: "SIGKILL" },
          },
        ],
        [
          "baselineAssertions exitCode and signal conflict",
          {
            ...valid,
            baselineAssertions: { ...valid.baselineAssertions, exitCode: 1, signal: "SIGTERM" },
          },
        ],
        [
          "candidateAssertions exitCode and signal conflict",
          {
            ...valid,
            candidateAssertions: { ...valid.candidateAssertions, exitCode: 0, signal: "SIGTERM" },
          },
        ],
        [
          "actorExecution pid null with non-null exitCode",
          {
            ...valid,
            status: "failed",
            failureCode: "non_zero_exit",
            sanitizedError: "failed",
            actorExecution: { ...valid.actorExecution, pid: null, exitCode: 2 },
          },
        ],
        [
          "actorExecution negative exitCode",
          {
            ...valid,
            status: "failed",
            failureCode: "non_zero_exit",
            sanitizedError: "failed",
            actorExecution: { ...valid.actorExecution, exitCode: -1 },
          },
        ],
        [
          "null actorExecution with non-null actorStdoutPath",
          {
            ...valid,
            status: "blocked",
            failureCode: "real_repo_rejected",
            sanitizedError: "blocked",
            actorExecution: null,
            actorClaim: null,
            baselineAssertions: null,
            candidateAssertions: null,
            changes: null,
            evidence: {
              runDir: valid.runId,
              reportPath: `${valid.runId}/report.json`,
              actorStdoutPath: `${valid.runId}/actor.stdout.log`,
              actorStderrPath: null,
              diffPath: null,
              baselineVerifierPath: null,
              candidateVerifierPath: null,
            },
          },
        ],
        [
          "path traversal in evidence.diffPath",
          {
            ...valid,
            changes: { ...valid.changes, diffPath: `${valid.runId}/../../etc/passwd` },
            evidence: { ...valid.evidence, diffPath: `${valid.runId}/../../etc/passwd` },
          },
        ],
        [
          "absolute path in evidence.reportPath",
          {
            ...valid,
            evidence: { ...valid.evidence, reportPath: `/tmp/${valid.runId}/report.json` },
          },
        ],
      ];

      for (const [label, sample] of invalidCases) {
        assert.equal(isRunReport(sample), false, `Expected invalid report to be rejected: ${label}`);
      }
    });
  });

  it("R2-P2-4: safe relative evidence paths prevent secret dir leakage, support legacy report re-read, and block traversal", async () => {
    await withTempDir(async (tempRoot) => {
      const dirSecret = ["sk", "ant", "FAKE_DIR_SECRET_9876543210"].join("-");
      const secretEvidenceDir = path.join(tempRoot, dirSecret, "runs");

      // 1. Programmatic run + CLI human output + disk report must never leak dirSecret
      const report = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir: secretEvidenceDir });
      assert.equal(report.status, "passed");
      assert.equal(JSON.stringify(report).includes(dirSecret), false);
      assert.equal(report.evidence.runDir, report.runId);
      assert.equal(report.evidence.reportPath, `${report.runId}/report.json`);
      assert.equal(report.changes?.diffPath, `${report.runId}/workspace.diff`);

      const diskRaw = await readFile(
        resolveEvidencePath(secretEvidenceDir, report.evidence.reportPath),
        "utf8",
      );
      assert.equal(diskRaw.includes(dirSecret), false);

      const allEvidence = [
        report.evidence.runDir,
        report.evidence.reportPath,
        report.evidence.actorStdoutPath,
        report.evidence.actorStderrPath,
        report.evidence.diffPath,
        report.evidence.baselineVerifierPath,
        report.evidence.candidateVerifierPath,
      ].filter((p): p is string => p !== null);
      assert.equal(allEvidence.length, 7);
      for (const relPath of allEvidence) {
        await access(resolveEvidencePath(secretEvidenceDir, relPath));
      }

      const cliHuman = await executeProcess({
        executable: process.execPath,
        args: [CLI_SCRIPT, "report", report.runId, "--evidence-dir", secretEvidenceDir],
        cwd: process.cwd(),
        timeoutMs: 10_000,
      });
      assert.equal(cliHuman.summary.exitCode, 0, cliHuman.stderr);
      assert.equal(cliHuman.stdout.includes(dirSecret), false);

      // 2. Historical legacy report with absolute paths containing a secret directory name can be re-read safely
      const legacyRunDir = path.join(secretEvidenceDir, report.runId);
      const legacyReport = {
        ...report,
        changes: {
          ...report.changes,
          diffPath: `${legacyRunDir}/workspace.diff`,
        },
        evidence: {
          runDir: legacyRunDir,
          reportPath: `${legacyRunDir}/report.json`,
          actorStdoutPath: `${legacyRunDir}/actor.stdout.log`,
          actorStderrPath: `${legacyRunDir}/actor.stderr.log`,
          diffPath: `${legacyRunDir}/workspace.diff`,
          baselineVerifierPath: `${legacyRunDir}/baseline-verifier.json`,
          candidateVerifierPath: `${legacyRunDir}/candidate-verifier.json`,
        },
      };
      const legacyPath = path.join(tempRoot, "legacy-report.json");
      await writeFile(legacyPath, `${JSON.stringify(legacyReport, null, 2)}\n`, "utf8");
      const reloadedLegacy = await readRunReport(legacyPath);
      assert.equal(isRunReport(reloadedLegacy), true);
      assert.equal(JSON.stringify(reloadedLegacy).includes(dirSecret), false);
      assert.equal(reloadedLegacy.evidence.runDir, report.runId);
      assert.equal(reloadedLegacy.evidence.diffPath, `${report.runId}/workspace.diff`);
      assert.equal(reloadedLegacy.changes?.diffPath, `${report.runId}/workspace.diff`);
      assert.ok(reloadedLegacy.evidence.diffPath !== null);
      await access(resolveEvidencePath(secretEvidenceDir, reloadedLegacy.evidence.diffPath));

      // 3. Tampered legacy report with path traversal must be rejected
      const tamperedLegacyTraversal = {
        ...legacyReport,
        evidence: {
          ...legacyReport.evidence,
          actorStdoutPath: `${legacyRunDir}/../escape.log`,
        },
      };
      const tamperedLegacyPath = path.join(tempRoot, "tampered-legacy-traversal.json");
      await writeFile(tamperedLegacyPath, JSON.stringify(tamperedLegacyTraversal), "utf8");
      await assert.rejects(
        () => readRunReport(tamperedLegacyPath),
        /does not match V01-A RunReport schema/,
      );

      // 4. resolveEvidencePath blocks path traversal and absolute paths
      for (const unsafePath of [
        "",
        "../secret.txt",
        "run-1/../../etc/passwd",
        "/etc/passwd",
        "run-1\\..\\evil.txt",
        "run-1/./report.json",
      ]) {
        assert.throws(
          () => resolveEvidencePath(secretEvidenceDir, unsafePath),
          /Unsafe evidence path|escapes evidence base directory/,
        );
      }
    });
  });
});
