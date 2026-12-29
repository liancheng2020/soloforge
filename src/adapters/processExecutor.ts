import { spawn } from "node:child_process";
import type { ProcessExecutionSummary } from "../types.js";

export interface ProcessExecutionOptions {
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly stdin?: string;
  readonly timeoutMs: number;
  readonly killGraceMs?: number;
  readonly confirmExitTimeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly signal?: AbortSignal;
  /**
   * Optional streaming chunk callbacks invoked for every raw chunk BEFORE log buffer
   * truncation applies. Separates incremental stream parsing from bounded log storage.
   */
  readonly onStdoutChunk?: (chunk: Buffer, elapsedMs: number) => void;
  readonly onStderrChunk?: (chunk: Buffer, elapsedMs: number) => void;
  /**
   * Optional override used in tests to deterministically simulate an unconfirmed exit
   * without requiring an unkillable OS process.
   */
  readonly confirmExitProbe?: (pid: number) => Promise<boolean>;
}

export interface ProcessExecutionResult {
  readonly summary: ProcessExecutionSummary;
  readonly stdout: string;
  readonly stderr: string;
}

const DEFAULT_KILL_GRACE_MS = 400;
const DEFAULT_CONFIRM_EXIT_TIMEOUT_MS = 1500;
const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024;
const POLL_INTERVAL_MS = 40;

const SAFE_BASE_ENV_KEYS = ["PATH", "LANG", "LC_ALL", "TMPDIR", "TEMP", "TMP"] as const;

export function buildMinimalEnv(
  cwd: string,
  extraEnv?: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of SAFE_BASE_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  // Never inherit user HOME directory; isolate HOME to the disposable cwd.
  env["HOME"] = cwd;
  env["NODE_NO_WARNINGS"] = "1";
  if (extraEnv !== undefined) {
    for (const [key, value] of Object.entries(extraEnv)) {
      env[key] = value;
    }
  }
  return env;
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = getErrnoCode(err);
    return code === "EPERM";
  }
}

export function isProcessGroupAlive(pid: number): boolean {
  if (process.platform === "win32") {
    return isPidAlive(pid);
  }
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err: unknown) {
    const code = getErrnoCode(err);
    if (code === "EPERM") {
      return true;
    }
    return isPidAlive(pid);
  }
}

function sendSignalToProcessGroup(pid: number, signal: NodeJS.Signals): void {
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Fall through to direct PID signal if process group lookup fails
    }
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Already exited
  }
}

function getErrnoCode(err: unknown): string | null {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : null;
  }
  return null;
}

function delay(ms: number): Promise<void> {
  // Keep timer ref'd so the parent process never exits before process-group cleanup and exit confirmation complete.
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitForProcessGroupExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessGroupAlive(pid)) {
      return true;
    }
    await delay(POLL_INTERVAL_MS);
  }
  return !isProcessGroupAlive(pid);
}

export async function executeProcess(
  options: ProcessExecutionOptions,
): Promise<ProcessExecutionResult> {
  const startedAt = Date.now();
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const confirmExitTimeoutMs = options.confirmExitTimeoutMs ?? DEFAULT_CONFIRM_EXIT_TIMEOUT_MS;

  if (options.signal?.aborted) {
    const durationMs = Math.max(0, Date.now() - startedAt);
    return {
      summary: {
        executable: options.executable,
        pid: null,
        exitCode: null,
        signal: null,
        timedOut: false,
        cancelled: true,
        exitConfirmed: true,
        outputTruncated: false,
        durationMs,
        spawnErrorCode: null,
        stdoutBytes: 0,
        stderrBytes: 0,
        firstOutputMs: null,
        lastOutputMs: null,
        silentDurationMs: durationMs,
      },
      stdout: "",
      stderr: "Execution cancelled before process start.",
    };
  }

  const env = buildMinimalEnv(options.cwd, options.env);
  const useProcessGroup = process.platform !== "win32";

  const child = spawn(options.executable, [...options.args], {
    cwd: options.cwd,
    env,
    shell: false,
    detached: useProcessGroup,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const pid = child.pid ?? null;
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  let bufferedStdoutBytes = 0;
  let bufferedStderrBytes = 0;
  let totalStdoutBytes = 0;
  let totalStderrBytes = 0;
  let firstOutputMs: number | null = null;
  let lastOutputMs: number | null = null;
  let outputTruncated = false;

  let timedOut = false;
  let cancelled = false;
  let terminating = false;
  let spawnErrorCode: string | null = null;
  let closeResolved = false;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;

  const appendChunk = (target: Buffer[], chunk: Buffer, isStdout: boolean): void => {
    const currentBytes = isStdout ? bufferedStdoutBytes : bufferedStderrBytes;
    const remaining = maxOutputBytes - currentBytes;
    if (remaining <= 0) {
      outputTruncated = true;
      return;
    }
    if (chunk.length > remaining) {
      target.push(chunk.subarray(0, remaining));
      outputTruncated = true;
      if (isStdout) {
        bufferedStdoutBytes = maxOutputBytes;
      } else {
        bufferedStderrBytes = maxOutputBytes;
      }
      return;
    }
    target.push(chunk);
    if (isStdout) {
      bufferedStdoutBytes += chunk.length;
    } else {
      bufferedStderrBytes += chunk.length;
    }
  };

  child.stdout.on("data", (rawChunk: Buffer | string) => {
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk, "utf8");
    const elapsedMs = Math.max(0, Date.now() - startedAt);
    if (chunk.length > 0) {
      totalStdoutBytes += chunk.length;
      if (firstOutputMs === null) {
        firstOutputMs = elapsedMs;
      }
      lastOutputMs = elapsedMs;
    }
    appendChunk(stdoutChunks, chunk, true);
    if (options.onStdoutChunk !== undefined) {
      try {
        options.onStdoutChunk(chunk, elapsedMs);
      } catch {
        // Never let streaming observer faults interfere with subprocess lifecycle or reaping.
      }
    }
  });
  child.stderr.on("data", (rawChunk: Buffer | string) => {
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk, "utf8");
    const elapsedMs = Math.max(0, Date.now() - startedAt);
    if (chunk.length > 0) {
      totalStderrBytes += chunk.length;
      if (firstOutputMs === null) {
        firstOutputMs = elapsedMs;
      }
      lastOutputMs = elapsedMs;
    }
    appendChunk(stderrChunks, chunk, false);
    if (options.onStderrChunk !== undefined) {
      try {
        options.onStderrChunk(chunk, elapsedMs);
      } catch {
        // Never let streaming observer faults interfere with subprocess lifecycle or reaping.
      }
    }
  });

  child.stdin.on("error", () => {
    // Ignore EPIPE when child fails to spawn or exits before closing stdin
  });
  if (options.stdin !== undefined) {
    child.stdin.end(options.stdin, "utf8");
  } else {
    child.stdin.end();
  }

  let graceTimer: NodeJS.Timeout | null = null;
  let hardCloseTimer: NodeJS.Timeout | null = null;
  let resolveWait: (() => void) | null = null;

  const finishWait = (): void => {
    if (!closeResolved) {
      closeResolved = true;
      resolveWait?.();
    }
  };

  const initiateTermination = (reason: "timeout" | "cancel"): void => {
    if (terminating || closeResolved) {
      return;
    }
    terminating = true;
    if (reason === "timeout") {
      timedOut = true;
    } else {
      cancelled = true;
    }
    if (pid === null) {
      finishWait();
      return;
    }
    sendSignalToProcessGroup(pid, "SIGTERM");
    // Keep termination timers ref'd (cleared in finally) so SIGKILL escalation and close fallback always complete.
    graceTimer = setTimeout(() => {
      if (!closeResolved || isProcessGroupAlive(pid)) {
        sendSignalToProcessGroup(pid, "SIGKILL");
      }
    }, killGraceMs);
    hardCloseTimer = setTimeout(() => {
      child.stdout.destroy();
      child.stderr.destroy();
      finishWait();
    }, killGraceMs + confirmExitTimeoutMs);
  };

  const timeoutTimer = setTimeout(() => {
    initiateTermination("timeout");
  }, options.timeoutMs);

  const onAbort = (): void => {
    initiateTermination("cancel");
  };
  if (options.signal !== undefined) {
    if (options.signal.aborted) {
      initiateTermination("cancel");
    } else {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  try {
    await new Promise<void>((resolve) => {
      resolveWait = resolve;
      if (closeResolved) {
        resolve();
        return;
      }

      child.once("error", (err: Error) => {
        spawnErrorCode = getErrnoCode(err) ?? "SPAWN_ERROR";
        stderrChunks.push(Buffer.from(err.message, "utf8"));
        finishWait();
      });

      child.once("close", (code: number | null, signal: NodeJS.Signals | null) => {
        exitCode = code;
        exitSignal = signal;
        finishWait();
      });
    });
  } finally {
    clearTimeout(timeoutTimer);
    if (graceTimer !== null) {
      clearTimeout(graceTimer);
    }
    if (hardCloseTimer !== null) {
      clearTimeout(hardCloseTimer);
    }
    if (options.signal !== undefined) {
      options.signal.removeEventListener("abort", onAbort);
    }
  }

  let exitConfirmed = true;
  if (pid !== null && spawnErrorCode === null) {
    // Ensure no orphaned descendants remain in the process group.
    if (isProcessGroupAlive(pid)) {
      sendSignalToProcessGroup(pid, "SIGTERM");
      const stoppedGracefully = await waitForProcessGroupExit(pid, killGraceMs);
      if (!stoppedGracefully) {
        sendSignalToProcessGroup(pid, "SIGKILL");
      }
    }
    exitConfirmed = await waitForProcessGroupExit(pid, confirmExitTimeoutMs);
    if (exitConfirmed && options.confirmExitProbe !== undefined) {
      try {
        exitConfirmed = await options.confirmExitProbe(pid);
      } catch {
        exitConfirmed = false;
      }
    }
  }

  const stdout = Buffer.concat(stdoutChunks).toString("utf8");
  const stderr = Buffer.concat(stderrChunks).toString("utf8");
  const rawDurationMs = Math.max(0, Date.now() - startedAt);
  const durationMs =
    lastOutputMs !== null ? Math.max(rawDurationMs, lastOutputMs) : rawDurationMs;
  const silentDurationMs =
    lastOutputMs !== null ? Math.max(0, durationMs - lastOutputMs) : durationMs;

  return {
    summary: {
      executable: options.executable,
      pid,
      exitCode,
      signal: exitSignal,
      timedOut,
      cancelled,
      exitConfirmed,
      outputTruncated,
      durationMs,
      spawnErrorCode,
      stdoutBytes: totalStdoutBytes,
      stderrBytes: totalStderrBytes,
      firstOutputMs,
      lastOutputMs,
      silentDurationMs,
    },
    stdout,
    stderr,
  };
}
