import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  cleanupDisposableFixture,
  createDisposableFixture,
  FIXTURE_ALLOWED_FILE,
  rejectRealRepositoryPath,
} from "./fixture.js";
import {
  executeProcess,
  isProcessGroupAlive,
  type ProcessExecutionOptions,
} from "./processExecutor.js";
import {
  normalizeLegacyReportEvidence,
  redactText,
  resolveEvidencePath,
  sanitizeActorClaim,
  sanitizeRunReport,
  toRelativeEvidencePath,
} from "./redaction.js";
import {
  isRunReport,
  isSafeRunId,
  parseActorProtocolOutput,
  type ActorProtocolOutput,
  type AssertionRunResult,
  type EvidencePaths,
  type FailureCode,
  type MockScenario,
  type ProcessExecutionSummary,
  type RunReport,
  type RunStatus,
  type WorkspaceDiffSummary,
} from "./types.js";
import { runIndependentAssertions } from "./verifier.js";
import { captureWorkspaceSnapshot, computeWorkspaceDiff } from "./workspaceDiff.js";
import {
  acquireWriterLock,
  markWriterBlockedUnconfirmedExit,
  releaseWriterLock,
} from "./writerLock.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const MOCK_ACTOR_SCRIPT = path.join(CURRENT_DIR, "mockActor.js");

export const ISOLATION_NOTICE =
  "Workspace diff and path/symlink scans enforce V01-A fixture boundaries but do not replace OS-level process/filesystem sandboxing.";

export { resolveEvidencePath };

export interface OfflineRunOptions {
  readonly scenario?: MockScenario;
  readonly evidenceBaseDir?: string;
  readonly repoPath?: string;
  readonly timeoutMs?: number;
  readonly killGraceMs?: number;
  readonly confirmExitTimeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly signal?: AbortSignal;
  readonly simulateZeroTests?: boolean;
}

/**
 * Internal fault-injection hooks restricted to automated tests.
 * Never exposed by the CLI or the production runOfflineTask entry point.
 */
export interface InternalTestHooks {
  readonly simulateMissingExecutable?: boolean;
  readonly childPidFile?: string;
  readonly confirmExitProbe?: (pid: number) => Promise<boolean>;
  readonly baselineConfirmExitProbe?: (pid: number) => Promise<boolean>;
  readonly candidateConfirmExitProbe?: (pid: number) => Promise<boolean>;
  readonly beforeBaselineVerify?: () => void | Promise<void>;
  readonly afterActorExit?: () => void | Promise<void>;
  readonly beforeCandidateVerify?: () => void | Promise<void>;
  readonly afterCandidateVerify?: () => void | Promise<void>;
}

export function getDefaultEvidenceBaseDir(): string {
  return path.resolve(process.cwd(), ".soloforge", "runs");
}

function createRunId(): string {
  const now = new Date();
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace("T", "-")
    .replace(/\.\d+Z$/, "");
  const suffix = randomUUID().slice(0, 8);
  return `run-${stamp}-${suffix}`;
}

async function writeEvidenceText(filePath: string, content: string): Promise<string> {
  await writeFile(filePath, redactText(content), "utf8");
  return filePath;
}

async function writeJsonFile(filePath: string, data: unknown): Promise<string> {
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  await writeFile(filePath, serialized, "utf8");
  return filePath;
}

async function executeOfflineRun(
  options: OfflineRunOptions,
  hooks: InternalTestHooks | undefined,
): Promise<RunReport> {
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const scenario: MockScenario = options.scenario ?? "fix_valid";
  const evidenceBaseDir = path.resolve(options.evidenceBaseDir ?? getDefaultEvidenceBaseDir());
  const runId = createRunId();
  const isCancelled = (): boolean => options.signal?.aborted === true;

  await mkdir(evidenceBaseDir, { recursive: true });
  const runDir = path.join(evidenceBaseDir, runId);
  // Create run directory without recursive:true to guarantee unique non-overlapping run storage.
  await mkdir(runDir);

  const reportPath = path.join(runDir, "report.json");
  const evidence: {
    runDir: string;
    reportPath: string;
    actorStdoutPath: string | null;
    actorStderrPath: string | null;
    diffPath: string | null;
    baselineVerifierPath: string | null;
    candidateVerifierPath: string | null;
  } = {
    runDir: runId,
    reportPath: toRelativeEvidencePath(runId, "report.json"),
    actorStdoutPath: null,
    actorStderrPath: null,
    diffPath: null,
    baselineVerifierPath: null,
    candidateVerifierPath: null,
  };

  let actorExecution: ProcessExecutionSummary | null = null;
  let actorClaim: ActorProtocolOutput | null = null;
  let baselineAssertions: AssertionRunResult | null = null;
  let candidateAssertions: AssertionRunResult | null = null;
  let changes: WorkspaceDiffSummary | null = null;

  const finalize = async (
    status: RunStatus,
    failureCode: FailureCode | null,
    errorMessage: string | null,
  ): Promise<RunReport> => {
    // Final safeguard: never report a cancelled run as passed.
    const effectiveStatus: RunStatus =
      status === "passed" && isCancelled() ? "cancelled" : status;
    const effectiveFailureCode: FailureCode | null =
      effectiveStatus === "cancelled" && status === "passed" ? "cancelled" : failureCode;
    const effectiveError: string | null =
      effectiveStatus === "cancelled" && status === "passed"
        ? "Run was cancelled before final completion."
        : errorMessage;

    const finishedAtMs = Date.now();
    const rawReport: RunReport = {
      schemaVersion: "v01-a.1",
      runId,
      source: "mock",
      isAi: false,
      scenario,
      status: effectiveStatus,
      failureCode: effectiveFailureCode,
      startedAt,
      finishedAt: new Date(finishedAtMs).toISOString(),
      durationMs: Math.max(0, finishedAtMs - startedAtMs),
      isolationNotice: ISOLATION_NOTICE,
      workspaceMode: "disposable_temp_fixture",
      actorExecution,
      actorClaim,
      baselineAssertions,
      candidateAssertions,
      changes,
      sanitizedError: effectiveError,
      evidence: { ...evidence } satisfies EvidencePaths,
    };
    const sanitizedReport = sanitizeRunReport(rawReport);
    await writeJsonFile(reportPath, sanitizedReport);
    return sanitizedReport;
  };

  // Boundary check 1: reject real repository paths.
  try {
    rejectRealRepositoryPath(options.repoPath);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return finalize("blocked", "real_repo_rejected", message);
  }

  // Lifecycle cancellation check before acquiring lock or spawning any subprocess.
  if (isCancelled()) {
    return finalize("cancelled", "cancelled", "Run was cancelled before execution started.");
  }

  // Boundary check 2: single-writer lock (blocks if previous exit was unconfirmed or writer is busy).
  const lockResult = await acquireWriterLock(evidenceBaseDir, runId);
  if (!lockResult.acquired) {
    return finalize("blocked", lockResult.failureCode, lockResult.reason);
  }

  let shouldReleaseLock = true;
  let fixtureRootDir: string | null = null;
  let preserveFixture = false;

  const blockOnUnconfirmedExit = async (
    pid: number | null,
    stageLabel: string,
    persistEvidence?: () => Promise<void>,
  ): Promise<RunReport> => {
    // Protect lock state BEFORE any potentially failing evidence or report IO.
    shouldReleaseLock = false;
    if (pid !== null && isProcessGroupAlive(pid)) {
      preserveFixture = true;
    }
    const reason = `${stageLabel} process exit could not be confirmed for run ${runId} (pid=${String(pid)}). Subsequent writer runs are blocked until manual verification clears the writer lock.`;
    await markWriterBlockedUnconfirmedExit(evidenceBaseDir, runId, pid, reason);
    if (persistEvidence !== undefined) {
      await persistEvidence();
    }
    return finalize("blocked", "exit_unconfirmed", reason);
  };

  try {
    if (isCancelled()) {
      return await finalize("cancelled", "cancelled", "Run was cancelled before fixture setup.");
    }

    const fixture = await createDisposableFixture();
    fixtureRootDir = fixture.rootDir;

    await hooks?.beforeBaselineVerify?.();
    if (isCancelled()) {
      return await finalize(
        "cancelled",
        "cancelled",
        "Run was cancelled before baseline verification.",
      );
    }

    // Step 1: Run independent baseline assertions (saved outside fixture) to prove defect exists.
    const baselineOutcome = await runIndependentAssertions({
      phase: "baseline",
      targetFilePath: fixture.targetFilePath,
      cwd: fixture.rootDir,
      ...(options.killGraceMs !== undefined ? { killGraceMs: options.killGraceMs } : {}),
      ...(options.confirmExitTimeoutMs !== undefined
        ? { confirmExitTimeoutMs: options.confirmExitTimeoutMs }
        : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(hooks?.baselineConfirmExitProbe !== undefined
        ? { confirmExitProbe: hooks.baselineConfirmExitProbe }
        : {}),
    });
    baselineAssertions = baselineOutcome.result;
    const persistBaselineEvidence = async (): Promise<void> => {
      await writeJsonFile(path.join(runDir, "baseline-verifier.json"), baselineOutcome);
      evidence.baselineVerifierPath = toRelativeEvidencePath(runId, "baseline-verifier.json");
    };

    if (!baselineOutcome.exitConfirmed) {
      return await blockOnUnconfirmedExit(
        baselineOutcome.pid,
        "Baseline verifier",
        persistBaselineEvidence,
      );
    }
    await persistBaselineEvidence();

    if (baselineOutcome.cancelled || baselineOutcome.result.status === "cancelled" || isCancelled()) {
      return await finalize(
        "cancelled",
        "cancelled",
        "Run was cancelled during baseline verification.",
      );
    }

    if (baselineOutcome.result.status !== "failed") {
      const reason =
        baselineOutcome.result.status === "passed"
          ? "Baseline fixture unexpectedly passed assertions before mock actor ran."
          : `Baseline verifier did not report expected failure (status=${baselineOutcome.result.status}): ${baselineOutcome.result.error ?? "unknown error"}`;
      return await finalize(
        "failed",
        baselineOutcome.result.status === "passed"
          ? "baseline_unexpectedly_passed"
          : "verifier_error",
        reason,
      );
    }

    // Step 2: Capture pre-execution workspace snapshot.
    const beforeSnapshot = await captureWorkspaceSnapshot(fixture.rootDir);

    if (isCancelled()) {
      return await finalize(
        "cancelled",
        "cancelled",
        "Run was cancelled before starting mock actor.",
      );
    }

    // Step 3: Execute fixed local mock actor as a controlled child process (shell: false).
    // Production entry point never accepts arbitrary executables or external PID file paths;
    // fault-injection hooks are restricted strictly to internal tests.
    const executable =
      hooks?.simulateMissingExecutable === true
        ? path.join(fixture.rootDir, "__soloforge_nonexistent_mock_actor__")
        : process.execPath;
    const actorArgs: string[] = [
      MOCK_ACTOR_SCRIPT,
      "--scenario",
      scenario,
      "--workspace",
      fixture.rootDir,
      "--target",
      FIXTURE_ALLOWED_FILE,
    ];
    if (hooks?.childPidFile !== undefined) {
      actorArgs.push("--child-pid-file", hooks.childPidFile);
    }

    const execOptions: ProcessExecutionOptions = {
      executable,
      args: actorArgs,
      cwd: fixture.rootDir,
      timeoutMs: options.timeoutMs ?? 15_000,
      ...(options.killGraceMs !== undefined ? { killGraceMs: options.killGraceMs } : {}),
      ...(options.confirmExitTimeoutMs !== undefined
        ? { confirmExitTimeoutMs: options.confirmExitTimeoutMs }
        : {}),
      ...(options.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(hooks?.confirmExitProbe !== undefined
        ? { confirmExitProbe: hooks.confirmExitProbe }
        : {}),
    };

    const execResult = await executeProcess(execOptions);
    actorExecution = execResult.summary;
    const persistActorLogs = async (): Promise<void> => {
      await writeEvidenceText(path.join(runDir, "actor.stdout.log"), execResult.stdout);
      evidence.actorStdoutPath = toRelativeEvidencePath(runId, "actor.stdout.log");
      await writeEvidenceText(path.join(runDir, "actor.stderr.log"), execResult.stderr);
      evidence.actorStderrPath = toRelativeEvidencePath(runId, "actor.stderr.log");
    };

    // Step 4: Protect writer lock BEFORE any potentially failing evidence IO if exit is unconfirmed.
    if (!execResult.summary.exitConfirmed) {
      return await blockOnUnconfirmedExit(execResult.summary.pid, "Mock actor", persistActorLogs);
    }
    await persistActorLogs();

    // Capture workspace diff after actor exit for auditability (even on failure or cancel).
    const captureAndSaveDiff = async (): Promise<WorkspaceDiffSummary> => {
      const afterSnapshot = await captureWorkspaceSnapshot(fixture.rootDir);
      const computed = computeWorkspaceDiff(beforeSnapshot, afterSnapshot, fixture.allowedPaths);
      await writeEvidenceText(path.join(runDir, "workspace.diff"), computed.diffText);
      const diffRelPath = toRelativeEvidencePath(runId, "workspace.diff");
      evidence.diffPath = diffRelPath;
      const summaryWithPath: WorkspaceDiffSummary = {
        ...computed.summary,
        diffPath: diffRelPath,
      };
      changes = summaryWithPath;
      return summaryWithPath;
    };

    await hooks?.afterActorExit?.();

    if (execResult.summary.spawnErrorCode !== null) {
      const isMissing = execResult.summary.spawnErrorCode === "ENOENT";
      return await finalize(
        "failed",
        isMissing ? "executable_not_found" : "spawn_error",
        isMissing
          ? `Configured executable was not found: ${executable} (${execResult.summary.spawnErrorCode}).`
          : `Failed to spawn executable ${executable}: ${execResult.summary.spawnErrorCode} (${execResult.stderr.trim()}).`,
      );
    }

    if (execResult.summary.timedOut) {
      await captureAndSaveDiff();
      return await finalize(
        "timed_out",
        "timed_out",
        `Mock actor exceeded timeout of ${String(execOptions.timeoutMs)}ms and process group termination was confirmed.`,
      );
    }

    if (execResult.summary.cancelled || isCancelled()) {
      await captureAndSaveDiff();
      return await finalize(
        "cancelled",
        "cancelled",
        execResult.summary.cancelled
          ? "Mock actor was actively cancelled and process group termination was confirmed."
          : "Run was cancelled after mock actor exited; candidate verification was skipped.",
      );
    }

    if (execResult.summary.exitCode !== 0) {
      await captureAndSaveDiff();
      return await finalize(
        "failed",
        "non_zero_exit",
        `Mock actor exited with non-zero status (exitCode=${String(execResult.summary.exitCode)}, signal=${String(execResult.summary.signal)}): ${execResult.stderr.trim()}`,
      );
    }

    // Step 5: Parse and validate actor protocol output.
    const parsedClaim = parseActorProtocolOutput(execResult.stdout);
    if (parsedClaim === null) {
      await captureAndSaveDiff();
      return await finalize(
        "failed",
        "corrupted_output",
        "Mock actor exited 0 but emitted corrupted or schema-invalid protocol output.",
      );
    }
    actorClaim = sanitizeActorClaim(parsedClaim);

    // Step 6: Inspect workspace changes, rejecting symlink escapes and unauthorized paths.
    const diffSummary = await captureAndSaveDiff();

    if (diffSummary.symlinkViolations.length > 0) {
      return await finalize(
        "failed",
        "symlink_escape",
        `Rejected symlink escape/violation in workspace: ${diffSummary.symlinkViolations.join("; ")}`,
      );
    }

    if (diffSummary.unauthorizedPaths.length > 0) {
      return await finalize(
        "failed",
        "out_of_bounds_modification",
        `Rejected unauthorized file modifications outside allowedPaths (${diffSummary.allowedPaths.join(", ")}): ${diffSummary.unauthorizedPaths.join(", ")}`,
      );
    }

    await hooks?.beforeCandidateVerify?.();
    if (isCancelled()) {
      return await finalize(
        "cancelled",
        "cancelled",
        "Run was cancelled before candidate verification started.",
      );
    }

    // Step 7: Run external independent assertions against the candidate file.
    const candidateOutcome = await runIndependentAssertions({
      phase: "candidate",
      targetFilePath: fixture.targetFilePath,
      cwd: fixture.rootDir,
      ...(options.killGraceMs !== undefined ? { killGraceMs: options.killGraceMs } : {}),
      ...(options.confirmExitTimeoutMs !== undefined
        ? { confirmExitTimeoutMs: options.confirmExitTimeoutMs }
        : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(options.simulateZeroTests === true ? { simulateZeroTests: true } : {}),
      ...(hooks?.candidateConfirmExitProbe !== undefined
        ? { confirmExitProbe: hooks.candidateConfirmExitProbe }
        : {}),
    });
    candidateAssertions = candidateOutcome.result;
    const persistCandidateEvidence = async (): Promise<void> => {
      await writeJsonFile(path.join(runDir, "candidate-verifier.json"), candidateOutcome);
      evidence.candidateVerifierPath = toRelativeEvidencePath(runId, "candidate-verifier.json");
    };

    if (!candidateOutcome.exitConfirmed) {
      return await blockOnUnconfirmedExit(
        candidateOutcome.pid,
        "Candidate verifier",
        persistCandidateEvidence,
      );
    }
    await persistCandidateEvidence();

    await hooks?.afterCandidateVerify?.();
    if (candidateOutcome.cancelled || candidateOutcome.result.status === "cancelled" || isCancelled()) {
      return await finalize(
        "cancelled",
        "cancelled",
        "Run was cancelled during or after candidate verification.",
      );
    }

    if (candidateOutcome.result.status === "zero_tests") {
      return await finalize(
        "failed",
        "zero_tests",
        candidateOutcome.result.error ??
          "Verifier exited 0 without executing any tests; zero tests cannot pass.",
      );
    }

    if (candidateOutcome.result.status === "error") {
      return await finalize(
        "failed",
        "verifier_error",
        candidateOutcome.result.error ?? "Independent assertion verifier encountered an error.",
      );
    }

    if (candidateOutcome.result.status === "failed") {
      const failedNames = candidateOutcome.result.cases
        .filter((testCase) => !testCase.passed)
        .map((testCase) => testCase.name)
        .join(", ");
      return await finalize(
        "failed",
        "assertion_failed",
        `Independent assertions failed (${String(candidateOutcome.result.failedTests)}/${String(candidateOutcome.result.totalTests)} failed: ${failedNames}), overriding actor claim (${actorClaim.claimedStatus}).`,
      );
    }

    if (actorClaim.claimedStatus !== "completed") {
      return await finalize(
        "failed",
        "non_zero_exit",
        `Actor claimed status "${actorClaim.claimedStatus}" despite passing assertions.`,
      );
    }

    return await finalize("passed", null, null);
  } finally {
    if (fixtureRootDir !== null && !preserveFixture) {
      await cleanupDisposableFixture(fixtureRootDir).catch(() => {
        // Best-effort cleanup of disposable temp dir
      });
    }
    if (shouldReleaseLock) {
      await releaseWriterLock(evidenceBaseDir).catch(() => {
        // Best-effort lock release
      });
    }
  }
}

export async function runOfflineTask(options: OfflineRunOptions = {}): Promise<RunReport> {
  return executeOfflineRun(options, undefined);
}

export async function runOfflineTaskForTest(
  options: OfflineRunOptions = {},
  hooks: InternalTestHooks = {},
): Promise<RunReport> {
  return executeOfflineRun(options, hooks);
}

export async function readRunReport(
  runIdOrPath: string,
  evidenceBaseDir: string = getDefaultEvidenceBaseDir(),
): Promise<RunReport> {
  const reportPath = runIdOrPath.endsWith(".json")
    ? path.resolve(runIdOrPath)
    : (() => {
        if (!isSafeRunId(runIdOrPath)) {
          throw new Error(`Invalid runId format: ${runIdOrPath}`);
        }
        return path.join(path.resolve(evidenceBaseDir), runIdOrPath, "report.json");
      })();

  const content = await readFile(reportPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new Error(`Report file is not valid JSON: ${reportPath}`);
  }
  const normalized = normalizeLegacyReportEvidence(parsed);
  if (!isRunReport(normalized)) {
    throw new Error(`File does not match V01-A RunReport schema: ${reportPath}`);
  }
  return sanitizeRunReport(normalized);
}

export async function listRunIds(
  evidenceBaseDir: string = getDefaultEvidenceBaseDir(),
): Promise<string[]> {
  const resolved = path.resolve(evidenceBaseDir);
  let entries: string[];
  try {
    entries = await readdir(resolved);
  } catch {
    return [];
  }
  return entries.filter((name) => name.startsWith("run-")).sort();
}
