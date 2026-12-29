import { realpathSync } from "node:fs";
import path from "node:path";
import type { SqliteStateStore } from "../storage/stateStore.js";

const fileDbCommitListeners = new Map<string, Set<() => void>>();
const memoryDbCommitListeners = new WeakMap<SqliteStateStore, Set<() => void>>();

function normalizeDbCommitKey(dbPath: string): string {
  const resolved = path.resolve(dbPath);
  try {
    const canonicalDir = realpathSync(path.dirname(resolved));
    return path.join(canonicalDir, path.basename(resolved));
  } catch {
    return resolved;
  }
}

/**
 * Subscribes a wake listener invoked strictly AFTER a SQLite transaction commits a newly
 * enqueued decision notification for the same database. Always returns an idempotent
 * unsubscribe function so shutdown and startup failures release listeners without leaks.
 */
export function subscribeDecisionNotificationCommits(
  target: SqliteStateStore | string,
  listener: () => void,
): () => void {
  let active = true;
  if (typeof target !== "string" && target.dbPath === ":memory:") {
    let bucket = memoryDbCommitListeners.get(target);
    if (bucket === undefined) {
      bucket = new Set<() => void>();
      memoryDbCommitListeners.set(target, bucket);
    }
    bucket.add(listener);
    return () => {
      if (!active) return;
      active = false;
      const existing = memoryDbCommitListeners.get(target);
      if (existing !== undefined) {
        existing.delete(listener);
        if (existing.size === 0) {
          memoryDbCommitListeners.delete(target);
        }
      }
    };
  }
  const rawPath = typeof target === "string" ? target : target.dbPath;
  const key = normalizeDbCommitKey(rawPath);
  let bucket = fileDbCommitListeners.get(key);
  if (bucket === undefined) {
    bucket = new Set<() => void>();
    fileDbCommitListeners.set(key, bucket);
  }
  bucket.add(listener);
  return () => {
    if (!active) return;
    active = false;
    const existing = fileDbCommitListeners.get(key);
    if (existing !== undefined) {
      existing.delete(listener);
      if (existing.size === 0) {
        fileDbCommitListeners.delete(key);
      }
    }
  };
}

export function getDecisionNotificationCommitListenerCount(target: SqliteStateStore | string): number {
  if (typeof target !== "string" && target.dbPath === ":memory:") {
    return memoryDbCommitListeners.get(target)?.size ?? 0;
  }
  const rawPath = typeof target === "string" ? target : target.dbPath;
  return fileDbCommitListeners.get(normalizeDbCommitKey(rawPath))?.size ?? 0;
}

export function emitDecisionNotificationCommitted(store: SqliteStateStore): void {
  const bucket =
    store.dbPath === ":memory:"
      ? memoryDbCommitListeners.get(store)
      : fileDbCommitListeners.get(normalizeDbCommitKey(store.dbPath));
  if (bucket === undefined || bucket.size === 0) {
    return;
  }
  for (const listener of [...bucket]) {
    try {
      listener();
    } catch {
      // Listener failures must never disturb an already-committed business transaction.
    }
  }
}
