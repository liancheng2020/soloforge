import { mkdir, open, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { isPidAlive } from "./processExecutor.js";
import { isRecord } from "./types.js";

export interface WriterLockState {
  readonly status: "active" | "blocked_unconfirmed_exit";
  readonly runId: string;
  readonly holderPid: number;
  readonly childPid: number | null;
  readonly updatedAt: string;
  readonly reason: string;
}

export type AcquireLockResult =
  | { readonly acquired: true; readonly lockPath: string }
  | {
      readonly acquired: false;
      readonly failureCode: "writer_busy" | "writer_blocked_unconfirmed_exit";
      readonly reason: string;
      readonly state: WriterLockState | null;
    };

const LOCK_FILENAME = ".writer-lock.json";

function parseLockState(raw: string): WriterLockState | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) {
    return null;
  }
  const status = parsed["status"];
  const runId = parsed["runId"];
  const holderPid = parsed["holderPid"];
  const childPid = parsed["childPid"];
  const updatedAt = parsed["updatedAt"];
  const reason = parsed["reason"];

  if (status !== "active" && status !== "blocked_unconfirmed_exit") {
    return null;
  }
  if (typeof runId !== "string" || typeof holderPid !== "number" || typeof updatedAt !== "string" || typeof reason !== "string") {
    return null;
  }
  if (childPid !== null && typeof childPid !== "number") {
    return null;
  }
  return {
    status,
    runId,
    holderPid,
    childPid,
    updatedAt,
    reason,
  };
}

export function getWriterLockPath(evidenceDir: string): string {
  return path.join(evidenceDir, LOCK_FILENAME);
}

export async function readWriterLockState(evidenceDir: string): Promise<WriterLockState | null> {
  const lockPath = getWriterLockPath(evidenceDir);
  try {
    const content = await readFile(lockPath, "utf8");
    return parseLockState(content);
  } catch {
    return null;
  }
}

export async function acquireWriterLock(
  evidenceDir: string,
  runId: string,
): Promise<AcquireLockResult> {
  await mkdir(evidenceDir, { recursive: true });
  const lockPath = getWriterLockPath(evidenceDir);
  const initialState: WriterLockState = {
    status: "active",
    runId,
    holderPid: process.pid,
    childPid: null,
    updatedAt: new Date().toISOString(),
    reason: `Run ${runId} holds single-writer lease.`,
  };

  try {
    const handle = await open(lockPath, "wx");
    try {
      await handle.writeFile(`${JSON.stringify(initialState, null, 2)}\n`, "utf8");
    } finally {
      await handle.close();
    }
    return { acquired: true, lockPath };
  } catch {
    // Lock file already exists; inspect existing state.
  }

  let existingRaw: string;
  try {
    existingRaw = await readFile(lockPath, "utf8");
  } catch {
    return {
      acquired: false,
      failureCode: "writer_blocked_unconfirmed_exit",
      reason: "Writer lock file exists but could not be read; refusing to start a second writer.",
      state: null,
    };
  }

  const state = parseLockState(existingRaw);
  if (state === null) {
    return {
      acquired: false,
      failureCode: "writer_blocked_unconfirmed_exit",
      reason: "Writer lock file is corrupted; manual inspection is required before starting another writer.",
      state: null,
    };
  }

  if (state.status === "blocked_unconfirmed_exit") {
    return {
      acquired: false,
      failureCode: "writer_blocked_unconfirmed_exit",
      reason: `Rerun blocked: previous run ${state.runId} could not confirm process exit (${state.reason}). Manual verification is required before clearing ${LOCK_FILENAME}.`,
      state,
    };
  }

  if (isPidAlive(state.holderPid) || (state.childPid !== null && isPidAlive(state.childPid))) {
    return {
      acquired: false,
      failureCode: "writer_busy",
      reason: `Another writer run (${state.runId}, pid=${state.holderPid}) is still active; concurrent writers are prohibited.`,
      state,
    };
  }

  return {
    acquired: false,
    failureCode: "writer_blocked_unconfirmed_exit",
    reason: `Stale active writer lock from run ${state.runId} was not cleanly released; refusing automatic rerun until verified.`,
    state,
  };
}

export async function markWriterBlockedUnconfirmedExit(
  evidenceDir: string,
  runId: string,
  childPid: number | null,
  reason: string,
): Promise<void> {
  const lockPath = getWriterLockPath(evidenceDir);
  const blockedState: WriterLockState = {
    status: "blocked_unconfirmed_exit",
    runId,
    holderPid: process.pid,
    childPid,
    updatedAt: new Date().toISOString(),
    reason,
  };
  await writeFile(lockPath, `${JSON.stringify(blockedState, null, 2)}\n`, "utf8");
}

export async function releaseWriterLock(evidenceDir: string): Promise<void> {
  const lockPath = getWriterLockPath(evidenceDir);
  await rm(lockPath, { force: true });
}
