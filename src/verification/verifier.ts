import path from "node:path";
import { fileURLToPath } from "node:url";
import { executeProcess } from "../adapters/processExecutor.js";
import { redactText } from "../security/redaction.js";
import {
  isRecord,
  type AssertionCaseResult,
  type AssertionPhase,
  type AssertionRunResult,
} from "../types.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const INDEPENDENT_ASSERTIONS_SCRIPT = path.join(CURRENT_DIR, "independentAssertions.js");

export interface VerifierOptions {
  readonly phase: AssertionPhase;
  readonly targetFilePath: string;
  readonly cwd: string;
  readonly timeoutMs?: number;
  readonly killGraceMs?: number;
  readonly confirmExitTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly simulateZeroTests?: boolean;
  /**
   * Optional override used in automated tests to deterministically simulate an unconfirmed exit.
   */
  readonly confirmExitProbe?: (pid: number) => Promise<boolean>;
}

export interface VerifierOutcome {
  readonly result: AssertionRunResult;
  readonly redactedStdout: string;
  readonly redactedStderr: string;
  readonly pid: number | null;
  readonly cancelled: boolean;
  readonly exitConfirmed: boolean;
}

interface ParsedAssertionPayload {
  readonly totalTests: number;
  readonly passedTests: number;
  readonly failedTests: number;
  readonly cases: readonly AssertionCaseResult[];
}

function parseAssertionCase(value: unknown): AssertionCaseResult | null {
  if (!isRecord(value)) {
    return null;
  }
  const name = value["name"];
  const passed = value["passed"];
  const expected = value["expected"];
  const actual = value["actual"];
  const message = value["message"];
  if (
    typeof name !== "string" ||
    typeof passed !== "boolean" ||
    typeof expected !== "string" ||
    typeof actual !== "string" ||
    (message !== null && typeof message !== "string")
  ) {
    return null;
  }
  return {
    name: redactText(name),
    passed,
    expected: redactText(expected),
    actual: redactText(actual),
    message: message === null ? null : redactText(message),
  };
}

function parseAssertionPayload(rawStdout: string): ParsedAssertionPayload | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawStdout.trim());
  } catch {
    return null;
  }
  if (!isRecord(parsed)) {
    return null;
  }
  const totalTests = parsed["totalTests"];
  const passedTests = parsed["passedTests"];
  const failedTests = parsed["failedTests"];
  const rawCases = parsed["cases"];
  if (
    typeof totalTests !== "number" ||
    !Number.isInteger(totalTests) ||
    totalTests < 0 ||
    typeof passedTests !== "number" ||
    !Number.isInteger(passedTests) ||
    passedTests < 0 ||
    typeof failedTests !== "number" ||
    !Number.isInteger(failedTests) ||
    failedTests < 0 ||
    !Array.isArray(rawCases)
  ) {
    return null;
  }
  const cases: AssertionCaseResult[] = [];
  for (const item of rawCases) {
    const parsedCase = parseAssertionCase(item);
    if (parsedCase === null) {
      return null;
    }
    cases.push(parsedCase);
  }
  if (cases.length !== totalTests || passedTests + failedTests !== totalTests) {
    return null;
  }
  return {
    totalTests,
    passedTests,
    failedTests,
    cases,
  };
}

export async function runIndependentAssertions(
  options: VerifierOptions,
): Promise<VerifierOutcome> {
  const args: string[] = [INDEPENDENT_ASSERTIONS_SCRIPT, "--target", options.targetFilePath];
  if (options.simulateZeroTests === true) {
    args.push("--simulate-zero-tests");
  }

  const execResult = await executeProcess({
    executable: process.execPath,
    args,
    cwd: options.cwd,
    timeoutMs: options.timeoutMs ?? 10_000,
    ...(options.killGraceMs !== undefined ? { killGraceMs: options.killGraceMs } : {}),
    ...(options.confirmExitTimeoutMs !== undefined
      ? { confirmExitTimeoutMs: options.confirmExitTimeoutMs }
      : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.confirmExitProbe !== undefined
      ? { confirmExitProbe: options.confirmExitProbe }
      : {}),
  });

  const redactedStdout = redactText(execResult.stdout);
  const redactedStderr = redactText(execResult.stderr);
  const { pid, exitCode, signal, durationMs, spawnErrorCode, timedOut, cancelled, exitConfirmed } =
    execResult.summary;
  const wasCancelled = cancelled || options.signal?.aborted === true;

  if (!exitConfirmed) {
    return {
      result: {
        phase: options.phase,
        status: "error",
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        exitCode,
        signal,
        durationMs,
        cases: [],
        error: `Independent assertion verifier process exit could not be confirmed (pid=${String(pid)}).`,
      },
      redactedStdout,
      redactedStderr,
      pid,
      cancelled: wasCancelled,
      exitConfirmed: false,
    };
  }

  if (wasCancelled) {
    return {
      result: {
        phase: options.phase,
        status: "cancelled",
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        exitCode,
        signal,
        durationMs,
        cases: [],
        error: "Independent assertion verifier was cancelled.",
      },
      redactedStdout,
      redactedStderr,
      pid,
      cancelled: true,
      exitConfirmed: true,
    };
  }

  if (spawnErrorCode !== null) {
    return {
      result: {
        phase: options.phase,
        status: "error",
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        exitCode,
        signal,
        durationMs,
        cases: [],
        error: redactText(`Failed to start verifier process (${spawnErrorCode}): ${redactedStderr}`),
      },
      redactedStdout,
      redactedStderr,
      pid,
      cancelled: false,
      exitConfirmed: true,
    };
  }

  if (timedOut) {
    return {
      result: {
        phase: options.phase,
        status: "error",
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        exitCode,
        signal,
        durationMs,
        cases: [],
        error: "Independent assertion verifier timed out.",
      },
      redactedStdout,
      redactedStderr,
      pid,
      cancelled: false,
      exitConfirmed: true,
    };
  }

  const payload = parseAssertionPayload(execResult.stdout);
  if (payload === null) {
    return {
      result: {
        phase: options.phase,
        status: "error",
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        exitCode,
        signal,
        durationMs,
        cases: [],
        error: redactText(
          `Independent verifier produced invalid or empty JSON output (exitCode=${String(exitCode)}): ${redactedStderr || redactedStdout}`,
        ),
      },
      redactedStdout,
      redactedStderr,
      pid,
      cancelled: false,
      exitConfirmed: true,
    };
  }

  if (payload.totalTests === 0) {
    return {
      result: {
        phase: options.phase,
        status: "zero_tests",
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        exitCode,
        signal,
        durationMs,
        cases: [],
        error: "Verifier exited without executing any assertions (zero tests cannot mask a failure as passed).",
      },
      redactedStdout,
      redactedStderr,
      pid,
      cancelled: false,
      exitConfirmed: true,
    };
  }

  const allPassed =
    exitCode === 0 && payload.failedTests === 0 && payload.passedTests === payload.totalTests;
  return {
    result: {
      phase: options.phase,
      status: allPassed ? "passed" : "failed",
      totalTests: payload.totalTests,
      passedTests: payload.passedTests,
      failedTests: payload.failedTests,
      exitCode,
      signal,
      durationMs,
      cases: payload.cases,
      error: allPassed
        ? null
        : `${payload.failedTests} of ${payload.totalTests} independent assertions failed.`,
    },
    redactedStdout,
    redactedStderr,
    pid,
    cancelled: false,
    exitConfirmed: true,
  };
}
