import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { getDisposableFixturePreview } from "../fixture.js";
import { SqliteStateStore } from "../stateStore.js";
import type { ExecutionAttemptRecord, TaskRecord } from "../stateTypes.js";
import { isRecord, type NumberedAcceptanceCriterion } from "../types.js";

export const DEFAULT_VERIFICATION_PLAN_VERSION = "v01-fixture-assertions-v1";
export const DEFAULT_WORKSPACE_KEY = "fixture:removeEmptyTags";
export const DEFAULT_ATTEMPT_LEASE_TTL_MS = 15 * 60 * 1_000;

export function computeBufferSha256(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

export function hasUnconfirmedExit(attempt: ExecutionAttemptRecord): boolean {
  // Earlier requirement upgrades revoked running attempts without confirming process exit.
  return attempt.status === "unconfirmed_exit" || attempt.status === "unknown_outcome" ||
    attempt.exitConfirmed === false || (attempt.status === "superseded" && attempt.exitConfirmed !== true);
}

// Bind the exact persisted (already redacted) snapshot independently of the mutable task row.
export function matchesWorkbenchExecutionProfile(store: SqliteStateStore, task: TaskRecord): boolean {
  const creation = store.getTaskCreationEvent(task.taskId);
  if (creation === null) return false;
  const expected = creation.payload["executionProfileDigest"];
  if (expected !== undefined) {
    return expected === computeBufferSha256(JSON.stringify(task.configSnapshot));
  }
  // Legacy Web creation only supported the normal fixture with no injected faults.
  const profile = task.configSnapshot["v02c"];
  return isRecord(profile) && profile["scenario"] === "normal" &&
    isRecord(profile["faults"]) && Object.keys(profile["faults"]).length === 0;
}

export function computeFileSha256Sync(absPath: string): string | null {
  try {
    const data = readFileSync(absPath);
    return createHash("sha256").update(data).digest("hex");
  } catch {
    return null;
  }
}

export function computeRequirementDigest(
  frozenRequirementSummary: string,
  acceptanceCriteria: readonly NumberedAcceptanceCriterion[],
): string {
  const payload = {
    frozenRequirementSummary: frozenRequirementSummary.trim(),
    acceptanceCriteria: acceptanceCriteria.map((item) => ({
      id: item.id.trim(),
      description: item.description.trim(),
      verificationMethod: item.verificationMethod?.trim() ?? null,
    })),
  };
  return createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex");
}

export function computeBaselineFixtureDigest(): string {
  const preview = getDisposableFixturePreview();
  const normalized = {
    allowedPaths: [...preview.allowedPaths].sort(),
    files: [...preview.files]
      .sort((a, b) => a.path.localeCompare(b.path))
      .map((f) => ({ path: f.path, sha256: computeBufferSha256(f.content) })),
  };
  return `fixture-sha256:${createHash("sha256").update(JSON.stringify(normalized), "utf8").digest("hex").slice(0, 16)}`;
}

export function makeId(prefix: string): string {
  const now = new Date();
  const pad = (n: number): string => String(n).padStart(2, "0");
  const stamp = [
    now.getUTCFullYear(),
    pad(now.getUTCMonth() + 1),
    pad(now.getUTCDate()),
    "-",
    pad(now.getUTCHours()),
    pad(now.getUTCMinutes()),
    pad(now.getUTCSeconds()),
  ].join("");
  return `${prefix}-${stamp}-${randomUUID().slice(0, 8)}`;
}
