import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { getDisposableFixturePreview } from "../scenarios/fixture.js";
import { SqliteStateStore } from "../storage/stateStore.js";
import type { ExecutionAttemptRecord, TaskRecord, WorkspaceLeaseRecord } from "../storage/stateTypes.js";
import { isRecord, type NumberedAcceptanceCriterion } from "../types.js";

export const DEFAULT_VERIFICATION_PLAN_VERSION = "v01-fixture-assertions-v1";
export const DEFAULT_WORKSPACE_KEY = "fixture:removeEmptyTags";
export const DEFAULT_ATTEMPT_LEASE_TTL_MS = 15 * 60 * 1_000;

export function computeBufferSha256(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

export function validLeaseTime(value: string, afterMs?: number): boolean {
  const ms = Date.parse(value);
  return Number.isFinite(ms) && (afterMs === undefined || ms > afterMs) && new Date(ms).toISOString() === value;
}

export function ownsWorkspaceLease(
  lease: WorkspaceLeaseRecord | null, taskId: string, token: string, nowMs = Date.now(),
): boolean {
  return lease !== null && lease.status === "active" && lease.taskId === taskId &&
    lease.holderPid === process.pid && lease.leaseToken === token && validLeaseTime(lease.expiresAt, nowMs);
}

// The attempt token alone cannot identify the workspace generation.
export function ownsAttemptLease(
  store: SqliteStateStore, lease: WorkspaceLeaseRecord | null, attempt: ExecutionAttemptRecord,
): boolean {
  const now = Date.now();
  if (!lease || !ownsWorkspaceLease(lease, attempt.taskId, lease.leaseToken, now) ||
      lease.attemptId !== attempt.attemptId || lease.nodeId !== attempt.nodeId ||
      attempt.holderPid !== lease.holderPid || attempt.leaseStatus !== "active" ||
      !validLeaseTime(attempt.leaseExpiresAt, now)) return false;
  const start = store.getAppliedEventByBusinessKey(attempt.taskId, `v02c:start:${attempt.attemptId}`);
  return start?.leaseToken === attempt.leaseToken && start.attemptId === attempt.attemptId &&
    start.nodeId === attempt.nodeId && start.requirementVersion === attempt.requirementVersion &&
    start.payload["workspaceLeaseDigest"] === computeBufferSha256(lease.leaseToken);
}

export function hasUnconfirmedExit(attempt: ExecutionAttemptRecord): boolean {
  // Earlier requirement upgrades revoked running attempts without confirming process exit.
  return attempt.status === "unconfirmed_exit" || attempt.status === "unknown_outcome" ||
    attempt.exitConfirmed === false || (attempt.status === "superseded" && attempt.exitConfirmed !== true);
}

// Bind the exact persisted (already redacted) snapshot independently of the mutable task row.
export function matchesWorkbenchExecutionProfile(store: SqliteStateStore, task: TaskRecord): boolean {
  const creation = store.getTaskCreationEvent(task.taskId);
  if (creation === null || creation.processingResult !== "applied") return false;
  const expected = creation.payload["executionProfileDigest"];
  const digest = computeBufferSha256(JSON.stringify(task.configSnapshot));
  const version = creation.payload["policyBindingVersion"];
  if (task.workflowMode === "four_role_v02c") {
    const policy = store.getV02CTaskPolicy(task.taskId);
    if (!policy) return false;
    if (version !== undefined || policy.profileBinding !== null) {
      // Both copies are written in the creation transaction. A missing standalone
      // digest must never downgrade a current per-role budget to legacy defaults.
      if (version !== 1 || policy.profileBinding !== `v1:${digest}`) return false;
      if (task.configSnapshot["v03b1"] === undefined && expected === undefined) return false;
    }
  }
  if (expected !== undefined) return expected === digest;
  const profile = task.configSnapshot["v02c"];
  // Pre-digest standalone tasks had no independent proof of per-role limits.
  if (task.configSnapshot["v03b1"] === undefined) {
    return task.workflowMode === "four_role_v02c" && isRecord(profile) && profile["roleMaxLaunches"] === undefined;
  }
  // Legacy Web creation only supported the normal fixture with no injected faults.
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

export function makeId(prefix: string, nowMs: number = Date.now()): string {
  const now = new Date(nowMs);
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
