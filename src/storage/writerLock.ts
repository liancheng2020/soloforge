import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { isPidAlive } from "../adapters/processExecutor.js";
import { isRecord } from "../types.js";

export interface WriterLockState {
  readonly status: "active" | "blocked_unconfirmed_exit";
  readonly runId: string;
  readonly holderPid: number;
  readonly leaseToken?: string;
  readonly childPid: number | null;
  readonly updatedAt: string;
  readonly reason: string;
}

export interface WriterLockOwner {
  readonly runId: string;
  readonly holderPid?: number;
  readonly leaseToken?: string;
}

export interface WriterLockLease {
  readonly lockPath: string;
  readonly runId: string;
  readonly holderPid: number;
  readonly leaseToken: string;
}

export type AcquireLockResult =
  | {
      readonly acquired: true;
      readonly lockPath: string;
      readonly lease: WriterLockLease;
    }
  | {
      readonly acquired: false;
      readonly failureCode: "writer_busy" | "writer_blocked_unconfirmed_exit";
      readonly reason: string;
      readonly state: WriterLockState | null;
    };

export type UpdateLockResult =
  | { readonly updated: true; readonly state: WriterLockState }
  | {
      readonly updated: false;
      readonly reason: "lock_missing" | "lock_corrupted" | "owner_mismatch" | "invalid_status";
      readonly state: WriterLockState | null;
    };

export type ReleaseLockResult =
  | { readonly released: true }
  | {
      readonly released: false;
      readonly reason:
        | "lock_missing"
        | "lock_corrupted"
        | "owner_mismatch"
        | "blocked_unconfirmed_exit";
      readonly state: WriterLockState | null;
    };

const LOCK_FILENAME = ".writer-lock.json";

function isNodeErrorWithCode(err: unknown, code: string): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === code
  );
}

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
  const leaseToken = parsed["leaseToken"];
  const childPid = parsed["childPid"];
  const updatedAt = parsed["updatedAt"];
  const reason = parsed["reason"];

  if (status !== "active" && status !== "blocked_unconfirmed_exit") {
    return null;
  }
  if (
    typeof runId !== "string" ||
    typeof holderPid !== "number" ||
    typeof updatedAt !== "string" ||
    typeof reason !== "string"
  ) {
    return null;
  }
  if (leaseToken !== undefined && (typeof leaseToken !== "string" || leaseToken.trim().length === 0)) {
    return null;
  }
  if (childPid !== null && typeof childPid !== "number") {
    return null;
  }
  return {
    status,
    runId,
    holderPid,
    ...(leaseToken !== undefined ? { leaseToken } : {}),
    childPid,
    updatedAt,
    reason,
  };
}

function isLockOwnedBy(state: WriterLockState, owner: WriterLockOwner): boolean {
  const expectedHolderPid = owner.holderPid ?? process.pid;
  if (state.runId !== owner.runId || state.holderPid !== expectedHolderPid) {
    return false;
  }
  if (state.leaseToken !== undefined) {
    return owner.leaseToken !== undefined && state.leaseToken === owner.leaseToken;
  }
  return owner.leaseToken === undefined;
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
  const holderPid = process.pid;
  const leaseToken = randomUUID();
  const initialState: WriterLockState = {
    status: "active",
    runId,
    holderPid,
    leaseToken,
    childPid: null,
    updatedAt: new Date().toISOString(),
    reason: `Run ${runId} holds single-writer lease.`,
  };
  const serialized = `${JSON.stringify(initialState, null, 2)}\n`;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const tempPath = path.join(
      evidenceDir,
      `.writer-lock.${String(holderPid)}.${randomUUID()}.tmp`,
    );
    try {
      await writeFile(tempPath, serialized, { encoding: "utf8", flag: "wx" });
      await link(tempPath, lockPath);
      return {
        acquired: true,
        lockPath,
        lease: {
          lockPath,
          runId,
          holderPid,
          leaseToken,
        },
      };
    } catch (err: unknown) {
      if (!isNodeErrorWithCode(err, "EEXIST")) {
        throw err;
      }
    } finally {
      await rm(tempPath, { force: true }).catch(() => {
        // Best-effort temp file cleanup
      });
    }

    let existingRaw: string;
    try {
      existingRaw = await readFile(lockPath, "utf8");
    } catch (err: unknown) {
      if (isNodeErrorWithCode(err, "ENOENT") && attempt === 0) {
        // Previous holder released the lock between link(EEXIST) and readFile; retry once.
        continue;
      }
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
        reason:
          "Writer lock file is corrupted; manual inspection is required before starting another writer.",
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

  return {
    acquired: false,
    failureCode: "writer_busy",
    reason: "Writer lock contention persisted across retry; refusing to start a second writer.",
    state: null,
  };
}

export async function markWriterBlockedUnconfirmedExit(
  evidenceDir: string,
  owner: WriterLockOwner,
  childPid: number | null,
  reason: string,
): Promise<UpdateLockResult> {
  const lockPath = getWriterLockPath(evidenceDir);
  let existingRaw: string;
  try {
    existingRaw = await readFile(lockPath, "utf8");
  } catch (err: unknown) {
    if (isNodeErrorWithCode(err, "ENOENT")) {
      return {
        updated: false,
        reason: "lock_missing",
        state: null,
      };
    }
    throw err;
  }

  const currentState = parseLockState(existingRaw);
  if (currentState === null) {
    return {
      updated: false,
      reason: "lock_corrupted",
      state: null,
    };
  }

  if (!isLockOwnedBy(currentState, owner)) {
    return {
      updated: false,
      reason: "owner_mismatch",
      state: currentState,
    };
  }

  if (currentState.status !== "active") {
    return {
      updated: false,
      reason: "invalid_status",
      state: currentState,
    };
  }

  const blockedState: WriterLockState = {
    status: "blocked_unconfirmed_exit",
    runId: currentState.runId,
    holderPid: currentState.holderPid,
    ...(currentState.leaseToken !== undefined ? { leaseToken: currentState.leaseToken } : {}),
    childPid,
    updatedAt: new Date().toISOString(),
    reason,
  };
  await writeFile(lockPath, `${JSON.stringify(blockedState, null, 2)}\n`, "utf8");
  return {
    updated: true,
    state: blockedState,
  };
}

export async function releaseWriterLock(
  evidenceDir: string,
  owner: WriterLockOwner,
): Promise<ReleaseLockResult> {
  const lockPath = getWriterLockPath(evidenceDir);
  let existingRaw: string;
  try {
    existingRaw = await readFile(lockPath, "utf8");
  } catch (err: unknown) {
    if (isNodeErrorWithCode(err, "ENOENT")) {
      return {
        released: false,
        reason: "lock_missing",
        state: null,
      };
    }
    throw err;
  }

  const currentState = parseLockState(existingRaw);
  if (currentState === null) {
    return {
      released: false,
      reason: "lock_corrupted",
      state: null,
    };
  }

  if (!isLockOwnedBy(currentState, owner)) {
    return {
      released: false,
      reason: "owner_mismatch",
      state: currentState,
    };
  }

  if (currentState.status !== "active") {
    return {
      released: false,
      reason: "blocked_unconfirmed_exit",
      state: currentState,
    };
  }

  await rm(lockPath, { force: true });
  return { released: true };
}
