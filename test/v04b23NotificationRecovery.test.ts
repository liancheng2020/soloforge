import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  claimNextDecisionNotification,
  commitDecisionNotificationDeliveryOutcome,
  computeNotificationPayloadSha256,
  DecisionNotificationSenderWorker,
  getDecisionNotification,
  getDecisionNotificationByDecision,
  listDecisionNotifications,
  LocalMockNotificationAdapter,
  NOTIFICATION_RECOVERY_ERROR_CODE_LEASE_EXPIRED,
  NOTIFICATION_RECOVERY_ERROR_CODE_LEASE_EXPIRED_AFTER_DEADLINE,
  recoverInterruptedDecisionNotifications,
  updateDecisionNotificationStatus,
  verifyClaimedDecisionNotificationBeforeSend,
  type DecisionNotificationAttemptAudit,
  type DecisionNotificationPayloadV1,
  type DecisionNotificationRecord,
  type DecisionNotificationChannel,
  type RecoverDecisionNotificationsResult,
} from "../src/notifications/index.js";
import { SqliteStateStore } from "../src/stateStore.js";
import { V02COrchestrator } from "../src/v02cOrchestrator.js";
import {
  createManualV02CClock,
  resumeV02CFourRoleTask,
  runV02CFourRoleTask,
} from "../src/v02cRunner.js";

const RECOVERY_CHILD_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "v04b23RecoveryChild.js",
);

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04b23-recovery-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

interface ChildRunResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly lines: readonly string[];
  readonly lastLine: string;
  readonly stderr: string;
}

async function runChildToExit(args: readonly string[]): Promise<ChildRunResult> {
  return await new Promise<ChildRunResult>((resolve, reject) => {
    const child = spawn(process.execPath, [RECOVERY_CHILD_PATH, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      const lines = stdout
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      resolve({
        code,
        signal,
        lines,
        lastLine: lines.at(-1) ?? "",
        stderr,
      });
    });
  });
}

async function spawnHandshakenChild(
  args: readonly string[],
  waitPredicate: (parsed: Record<string, unknown>) => boolean,
): Promise<{
  readonly handshake: Record<string, unknown>;
  readonly trigger: () => Promise<ChildRunResult>;
}> {
  const child = spawn(process.execPath, [RECOVERY_CHILD_PATH, ...args], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const handshake = await new Promise<Record<string, unknown>>((resolve, reject) => {
    const onData = (chunk: Buffer): void => {
      stdout += chunk.toString("utf8");
      const lines = stdout
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      for (const line of lines) {
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (waitPredicate(parsed)) {
            child.stdout.off("data", onData);
            resolve(parsed);
            return;
          }
        } catch {
          // Wait for complete JSON line.
        }
      }
    };
    child.stdout.on("data", onData);
    child.once("error", reject);
    child.once("close", (code, signal) => {
      reject(
        new Error(
          `Recovery child exited before handshake (code=${String(code)}, signal=${String(signal)}): ${stderr}`,
        ),
      );
    });
  });
  const donePromise = new Promise<ChildRunResult>((resolve, reject) => {
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      const lines = stdout
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      resolve({
        code,
        signal,
        lines,
        lastLine: lines.at(-1) ?? "",
        stderr,
      });
    });
  });
  return {
    handshake,
    trigger: (): Promise<ChildRunResult> => {
      child.stdin.write("go\n");
      child.stdin.end();
      return donePromise;
    },
  };
}

async function spawnLockHolder(
  args: readonly string[],
): Promise<{
  readonly lockedAtMs: number;
  readonly done: Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly releasedAtMs: number;
    readonly stderr: string;
  }>;
}> {
  const child = spawn(process.execPath, [RECOVERY_CHILD_PATH, "hold_write_lock", ...args], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const lockedAtMs = await new Promise<number>((resolve, reject) => {
    const onData = (chunk: Buffer): void => {
      stdout += chunk.toString("utf8");
      const nl = stdout.indexOf("\n");
      if (nl !== -1) {
        const firstLine = stdout.slice(0, nl).trim();
        try {
          const parsed = JSON.parse(firstLine) as { locked?: boolean; lockedAtMs?: number };
          if (parsed.locked === true && typeof parsed.lockedAtMs === "number") {
            child.stdout.off("data", onData);
            resolve(parsed.lockedAtMs);
          }
        } catch (err: unknown) {
          reject(err);
        }
      }
    };
    child.stdout.on("data", onData);
    child.once("error", reject);
    child.once("close", (code, signal) => {
      reject(
        new Error(
          `Lock holder exited before acquiring lock (code=${String(code)}, signal=${String(signal)}): ${stderr}`,
        ),
      );
    });
  });
  const done = new Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly releasedAtMs: number;
    readonly stderr: string;
  }>((resolve, reject) => {
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      const lines = stdout
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      const lastLine = lines.at(-1);
      let releasedAtMs = 0;
      if (lastLine !== undefined) {
        try {
          const parsed = JSON.parse(lastLine) as { releasedAtMs?: number };
          if (typeof parsed.releasedAtMs === "number") {
            releasedAtMs = parsed.releasedAtMs;
          }
        } catch {
          // Surface via exit code / stderr assertions.
        }
      }
      resolve({ code, signal, releasedAtMs, stderr });
    });
  });
  return { lockedAtMs, done };
}

describe("V04-B2-3-1 safe recovery for interrupted decision notification sends", () => {
  it("recovers expired sending row after real SIGKILL and DB reopen, preserves active lease and audit metadata, blocks auto-resend, is idempotent on repeat, and keeps local adjudication unblocked", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const clock = createManualV02CClock(1_800_000_000_000);
      const paused = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        scenario: "human_ambiguity_review",
        clock,
      });
      const decisionId = paused.report!.pendingDecisionId!;

      const crashed = await runChildToExit([
        "crash_mid_send",
        dbPath,
        "proc-crash-sigkill",
        String(clock.now()),
        "5000",
      ]);
      assert.equal(crashed.signal, "SIGKILL");
      const inFlightLine = crashed.lines.find((line) => line.includes("\"inFlight\":true"));
      assert.ok(inFlightLine !== undefined, "Child must confirm in-flight adapter invocation before SIGKILL.");
      const inFlightMeta = JSON.parse(inFlightLine) as {
        notificationId: string;
        dedupKey: string;
        idempotencyKey: string;
        leaseOwner: string;
        leaseExpiresAt: string;
        attemptNumber: number;
      };

      // Reopen DB from scratch after process crash.
      const storeAfterCrash = new SqliteStateStore({ dbPath });
      let snapshotTask: ReturnType<SqliteStateStore["getTask"]>;
      let snapshotDecisions: ReturnType<SqliteStateStore["listV02CDecisions"]>;
      let snapshotNodes: ReturnType<SqliteStateStore["listNodes"]>;
      let snapshotAttempts: ReturnType<SqliteStateStore["listAttempts"]>;
      let snapshotEvents: ReturnType<SqliteStateStore["listEvents"]>;
      let snapshotUsage: ReturnType<SqliteStateStore["listV02CUsage"]>;
      let sendingBeforeRecovery: NonNullable<ReturnType<typeof getDecisionNotificationByDecision>>;
      try {
        sendingBeforeRecovery = getDecisionNotificationByDecision(storeAfterCrash, decisionId)!;
        assert.equal(sendingBeforeRecovery.notificationId, inFlightMeta.notificationId);
        assert.equal(sendingBeforeRecovery.status, "sending");
        assert.equal(sendingBeforeRecovery.attemptCount, 1);
        assert.equal(sendingBeforeRecovery.leaseOwner, inFlightMeta.leaseOwner);
        assert.equal(sendingBeforeRecovery.leaseExpiresAt, inFlightMeta.leaseExpiresAt);

        snapshotTask = storeAfterCrash.getTask(paused.taskId);
        snapshotDecisions = storeAfterCrash.listV02CDecisions(paused.taskId);
        snapshotNodes = storeAfterCrash.listNodes(paused.taskId);
        snapshotAttempts = storeAfterCrash.listAttempts(paused.taskId);
        snapshotEvents = storeAfterCrash.listEvents(paused.taskId);
        snapshotUsage = storeAfterCrash.listV02CUsage(paused.taskId);

        // Recovery must refuse to run inside an open SQLite transaction.
        assert.throws(() => {
          storeAfterCrash.runInTransaction(() => {
            recoverInterruptedDecisionNotifications(storeAfterCrash, {
              now: () => clock.now() + 6_000,
            });
          });
        }, /active SQLite transaction/i);

        // Before lease expiry (1ms remaining): active lease stays completely untouched.
        const activeCheck = recoverInterruptedDecisionNotifications(storeAfterCrash, {
          now: () => clock.now() + 4_999,
        });
        assert.equal(activeCheck.scannedCount, 1);
        assert.equal(activeCheck.recoveredCount, 0);
        assert.equal(activeCheck.activeCount, 1);
        assert.equal(activeCheck.isolatedCount, 0);
        assert.equal(activeCheck.active[0]!.notificationId, sendingBeforeRecovery.notificationId);
        assert.equal(activeCheck.active[0]!.leaseOwner, inFlightMeta.leaseOwner);
        assert.equal(activeCheck.active[0]!.remainingLeaseMs, 1);
        assert.equal(activeCheck.active[0]!.decisionDeadlineExpired, false);
        assert.deepEqual(
          getDecisionNotification(storeAfterCrash, sendingBeforeRecovery.notificationId),
          sendingBeforeRecovery,
        );
      } finally {
        storeAfterCrash.close();
      }

      // Reopen DB again at exact lease expiry boundary (leaseDurationMs = 5_000).
      const storeReopened = new SqliteStateStore({ dbPath });
      try {
        const recovered = recoverInterruptedDecisionNotifications(storeReopened, {
          now: () => clock.now() + 5_000,
        });
        assert.equal(recovered.scannedCount, 1);
        assert.equal(recovered.recoveredCount, 1);
        assert.equal(recovered.activeCount, 0);
        assert.equal(recovered.isolatedCount, 0);
        const entry = recovered.recovered[0]!;
        assert.equal(entry.notificationId, sendingBeforeRecovery.notificationId);
        assert.equal(entry.decisionId, decisionId);
        assert.equal(entry.dedupKey, inFlightMeta.dedupKey);
        assert.equal(entry.idempotencyKey, inFlightMeta.idempotencyKey);
        assert.equal(entry.attemptCount, 1);
        assert.equal(entry.maxAttempts, sendingBeforeRecovery.maxAttempts);
        assert.equal(entry.previousLeaseOwner, inFlightMeta.leaseOwner);
        assert.equal(entry.previousLeaseExpiresAt, inFlightMeta.leaseExpiresAt);
        assert.equal(entry.decisionDeadlineExpired, false);
        assert.equal(entry.originalDeadlineMismatch, false);
        assert.equal(entry.status, "needs_inspection");
        assert.equal(entry.lastErrorCode, NOTIFICATION_RECOVERY_ERROR_CODE_LEASE_EXPIRED);
        assert.ok(entry.lastErrorSummary !== null && entry.lastErrorSummary.includes("待核查"));

        const storedAfterRecovery = getDecisionNotification(
          storeReopened,
          sendingBeforeRecovery.notificationId,
        )!;
        assert.equal(storedAfterRecovery.status, "needs_inspection");
        assert.equal(storedAfterRecovery.attemptCount, 1);
        assert.equal(storedAfterRecovery.maxAttempts, sendingBeforeRecovery.maxAttempts);
        assert.equal(storedAfterRecovery.dedupKey, sendingBeforeRecovery.dedupKey);
        assert.equal(storedAfterRecovery.payloadJson, sendingBeforeRecovery.payloadJson);
        assert.equal(storedAfterRecovery.payloadSha256, sendingBeforeRecovery.payloadSha256);
        assert.equal(storedAfterRecovery.lastAttemptAt, sendingBeforeRecovery.lastAttemptAt);
        assert.equal(storedAfterRecovery.createdAt, sendingBeforeRecovery.createdAt);
        assert.equal(storedAfterRecovery.leaseOwner, null);
        assert.equal(storedAfterRecovery.leaseExpiresAt, null);
        assert.equal(storedAfterRecovery.nextAttemptAt, null);
        assert.equal(storedAfterRecovery.sentAt, null);
        assert.equal(storedAfterRecovery.externalMessageId, null);
        assert.equal(storedAfterRecovery.lastErrorCode, NOTIFICATION_RECOVERY_ERROR_CODE_LEASE_EXPIRED);
        assert.equal(storedAfterRecovery.updatedAt, new Date(clock.now() + 5_000).toISOString());

        // Recovery must never mutate task, decision, nodes, attempts, events, or usage.
        assert.deepEqual(storeReopened.getTask(paused.taskId), snapshotTask);
        assert.deepEqual(storeReopened.listV02CDecisions(paused.taskId), snapshotDecisions);
        assert.deepEqual(storeReopened.listNodes(paused.taskId), snapshotNodes);
        assert.deepEqual(storeReopened.listAttempts(paused.taskId), snapshotAttempts);
        assert.deepEqual(storeReopened.listEvents(paused.taskId), snapshotEvents);
        assert.deepEqual(storeReopened.listV02CUsage(paused.taskId), snapshotUsage);

        // Repeated recovery is strictly idempotent and does not touch updatedAt or any audit fields.
        for (const offset of [6_000, 12_000]) {
          const repeat = recoverInterruptedDecisionNotifications(storeReopened, {
            now: () => clock.now() + offset,
          });
          assert.equal(repeat.scannedCount, 0);
          assert.equal(repeat.recoveredCount, 0);
          assert.equal(repeat.activeCount, 0);
          assert.equal(repeat.isolatedCount, 0);
          assert.deepEqual(
            getDecisionNotification(storeReopened, sendingBeforeRecovery.notificationId),
            storedAfterRecovery,
          );
        }

        // Sender worker must NEVER auto-resend a recovered needs_inspection row.
        const adapter = new LocalMockNotificationAdapter({ defaultBehavior: { mode: "sent" } });
        const worker = new DecisionNotificationSenderWorker({
          store: storeReopened,
          adapter,
          workerId: "worker-post-recovery",
          now: () => clock.now() + 15_000,
        });
        const cycle = await worker.runOnce();
        assert.equal(cycle.claimedCount, 0);
        assert.equal(cycle.sentCount, 0);
        assert.equal(adapter.recordedRequests.length, 0);

        // Local adjudication and task resume remain completely unblocked.
        const orch = new V02COrchestrator(storeReopened, evidenceDir, {
          now: () => clock.now() + 16_000,
        });
        const decided = orch.decide({
          taskId: paused.taskId,
          decisionId,
          option: "keep_current_requirement",
          note: "Decide locally after notification send crash recovery",
        });
        assert.equal(decided.accepted, true);
        assert.equal(
          getDecisionNotification(storeReopened, sendingBeforeRecovery.notificationId)?.status,
          "needs_inspection",
        );
      } finally {
        storeReopened.close();
      }

      clock.advance(20_000);
      const resumed = await resumeV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        taskId: paused.taskId,
        clock,
      });
      assert.equal(resumed.report?.status, "passed");
    });
  });

  it("validates original decision deadline against payload metadata even when v02c_decisions.expires_at is tampered", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const clock = createManualV02CClock(1_800_000_000_000);

      const p1 = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        workspaceKey: "ws-deadline-1",
        scenario: "human_ambiguity",
        clock,
      });
      // Equal creation times are ordered by a random notification ID.
      clock.advance(1_000);
      const p2 = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        workspaceKey: "ws-deadline-2",
        scenario: "human_ambiguity_develop",
        clock,
      });
      const d1 = p1.report!.pendingDecisionId!;
      const d2 = p2.report!.pendingDecisionId!;

      const store = new SqliteStateStore({ dbPath });
      try {
        const orch = new V02COrchestrator(store, evidenceDir, { now: () => clock.now() });
        const policy1 = orch.getPolicy(p1.taskId);

        // Claim d1 with lease extending PAST decisionTtlMs, and d2 with short 5s lease.
        const c1 = claimNextDecisionNotification(store, {
          workerId: "worker-long-lease",
          leaseDurationMs: policy1.decisionTtlMs + 60_000,
          now: () => clock.now(),
        });
        assert.ok(c1.claimed !== null && c1.claimed.decisionId === d1);
        const c2 = claimNextDecisionNotification(store, {
          workerId: "worker-short-lease",
          leaseDurationMs: 5_000,
          now: () => clock.now(),
        });
        assert.ok(c2.claimed !== null && c2.claimed.decisionId === d2);

        // Tamper d2's v02c_decisions.expires_at far into the future to prove recovery uses original payload deadline.
        const rawDb = new DatabaseSync(dbPath);
        try {
          rawDb
            .prepare("UPDATE v02c_decisions SET expires_at = ? WHERE decision_id = ?")
            .run("2099-01-01T00:00:00.000Z", d2);
        } finally {
          rawDb.close();
        }

        const afterDeadlineMs = clock.now() + policy1.decisionTtlMs + 10_000;
        const res = recoverInterruptedDecisionNotifications(store, {
          now: () => afterDeadlineMs,
        });
        assert.equal(res.scannedCount, 2);
        // d1 has an active (unexpired) lease -> kept untouched even though original decision deadline passed.
        assert.equal(res.activeCount, 1);
        assert.equal(res.active[0]!.decisionId, d1);
        assert.equal(res.active[0]!.decisionDeadlineExpired, true);
        assert.equal(getDecisionNotificationByDecision(store, d1)?.status, "sending");

        // d2 has an expired lease AND original payload deadline passed (despite tampered v02c_decisions.expires_at).
        assert.equal(res.recoveredCount, 1);
        assert.equal(res.recovered[0]!.decisionId, d2);
        assert.equal(res.recovered[0]!.status, "needs_inspection");
        assert.equal(res.recovered[0]!.decisionDeadlineExpired, true);
        assert.equal(res.recovered[0]!.originalDeadlineMismatch, true);
        assert.equal(
          res.recovered[0]!.lastErrorCode,
          NOTIFICATION_RECOVERY_ERROR_CODE_LEASE_EXPIRED_AFTER_DEADLINE,
        );
        const d2Notif = getDecisionNotificationByDecision(store, d2)!;
        assert.equal(d2Notif.status, "needs_inspection");
        assert.equal(
          d2Notif.lastErrorCode,
          NOTIFICATION_RECOVERY_ERROR_CODE_LEASE_EXPIRED_AFTER_DEADLINE,
        );
      } finally {
        store.close();
      }
    });
  });

  it("serializes concurrent recovery across real competing Node processes with exactly one winner", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const clock = createManualV02CClock(1_800_000_000_000);
      const paused = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        scenario: "human_ambiguity_test_plan",
        clock,
      });
      const decisionId = paused.report!.pendingDecisionId!;

      const crashed = await runChildToExit([
        "crash_mid_send",
        dbPath,
        "proc-crash-race",
        String(clock.now()),
        "5000",
      ]);
      assert.equal(crashed.signal, "SIGKILL");

      const recoveryClockMs = String(clock.now() + 10_000);
      const racers = await Promise.all([
        spawnHandshakenChild(["recover_race", dbPath, recoveryClockMs], (m) => m["ready"] === true),
        spawnHandshakenChild(["recover_race", dbPath, recoveryClockMs], (m) => m["ready"] === true),
        spawnHandshakenChild(["recover_race", dbPath, recoveryClockMs], (m) => m["ready"] === true),
      ]);
      const exits = await Promise.all(racers.map((r) => r.trigger()));
      const outcomes = exits.map((res) => {
        assert.equal(res.code, 0, res.stderr);
        return JSON.parse(res.lastLine) as {
          ok: boolean;
          result: RecoverDecisionNotificationsResult;
        };
      });

      const totalRecovered = outcomes.reduce((sum, item) => sum + item.result.recoveredCount, 0);
      assert.equal(totalRecovered, 1);
      assert.equal(outcomes.filter((item) => item.result.recoveredCount === 1).length, 1);
      assert.equal(outcomes.filter((item) => item.result.recoveredCount === 0).length, 2);

      const store = new SqliteStateStore({ dbPath });
      try {
        const notif = getDecisionNotificationByDecision(store, decisionId)!;
        assert.equal(notif.status, "needs_inspection");
        assert.equal(notif.attemptCount, 1);
        assert.equal(notif.leaseOwner, null);
        assert.equal(notif.leaseExpiresAt, null);
        assert.equal(notif.lastErrorCode, NOTIFICATION_RECOVERY_ERROR_CODE_LEASE_EXPIRED);
      } finally {
        store.close();
      }
    });
  });

  it("re-reads trusted clock after acquiring SQLite write lock across real dual-process lock contention (cross-lock expiry, active, and concurrent completion)", async () => {
    // Sub-case A: Lock held across lease expiration -> recovery starts before expiry, acquires lock after expiry, recovers to needs_inspection.
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const paused = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        scenario: "human_ambiguity",
      });
      const decisionId = paused.report!.pendingDecisionId!;

      // Pre-spawn recovery child so Node startup completes BEFORE the short lease begins.
      const recoveryChild = await spawnHandshakenChild(
        ["recover_race", dbPath, "wall"],
        (m) => m["ready"] === true,
      );

      let leaseExpiresMs = 0;
      let notifId = "";
      const store = new SqliteStateStore({ dbPath, busyTimeoutMs: 10_000 });
      try {
        const claimed = claimNextDecisionNotification(store, {
          workerId: "worker-cross-lock-exp",
          leaseDurationMs: 800,
        });
        assert.ok(claimed.claimed !== null && claimed.leaseExpiresAt !== null);
        notifId = claimed.claimed.notificationId;
        leaseExpiresMs = Date.parse(claimed.leaseExpiresAt);
      } finally {
        store.close();
      }

      const lockHolder = await spawnLockHolder([dbPath, String(leaseExpiresMs + 250)]);
      assert.ok(lockHolder.lockedAtMs < leaseExpiresMs, "Write lock must be acquired before lease expires.");

      const [lockDone, recoveryRes] = await Promise.all([lockHolder.done, recoveryChild.trigger()]);
      assert.equal(lockDone.code, 0, lockDone.stderr);
      assert.equal(recoveryRes.code, 0, recoveryRes.stderr);
      const parsed = JSON.parse(recoveryRes.lastLine) as {
        ok: boolean;
        invokedAtMs: number;
        finishedAtMs: number;
        result: RecoverDecisionNotificationsResult;
      };
      assert.equal(parsed.ok, true);
      assert.ok(parsed.invokedAtMs < leaseExpiresMs, "Recovery must invoke before lease expiration.");
      assert.ok(parsed.finishedAtMs >= leaseExpiresMs);
      assert.ok(Date.parse(parsed.result.recoveredAt) >= leaseExpiresMs);
      assert.equal(parsed.result.recoveredCount, 1);
      assert.equal(parsed.result.activeCount, 0);

      const verifyStore = new SqliteStateStore({ dbPath });
      try {
        const after = getDecisionNotification(verifyStore, notifId)!;
        assert.equal(after.status, "needs_inspection");
        assert.equal(after.decisionId, decisionId);
        assert.equal(after.leaseOwner, null);
      } finally {
        verifyStore.close();
      }
    });

    // Sub-case B: Lock held and released BEFORE lease expiration -> recovery sees active lease and leaves it untouched.
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const paused = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        scenario: "human_ambiguity_develop",
      });
      const decisionId = paused.report!.pendingDecisionId!;

      const recoveryChild = await spawnHandshakenChild(
        ["recover_race", dbPath, "wall"],
        (m) => m["ready"] === true,
      );

      let leaseExpiresMs = 0;
      let leaseOwner = "";
      const store = new SqliteStateStore({ dbPath, busyTimeoutMs: 10_000 });
      try {
        const claimed = claimNextDecisionNotification(store, {
          workerId: "worker-cross-lock-active",
          leaseDurationMs: 10_000,
        });
        assert.ok(claimed.claimed !== null && claimed.leaseOwner !== null && claimed.leaseExpiresAt !== null);
        leaseOwner = claimed.leaseOwner;
        leaseExpiresMs = Date.parse(claimed.leaseExpiresAt);
      } finally {
        store.close();
      }

      const lockHolder = await spawnLockHolder([dbPath, String(Date.now() + 150)]);
      const [lockDone, recoveryRes] = await Promise.all([lockHolder.done, recoveryChild.trigger()]);
      assert.equal(lockDone.code, 0, lockDone.stderr);
      assert.equal(recoveryRes.code, 0, recoveryRes.stderr);
      const parsed = JSON.parse(recoveryRes.lastLine) as {
        ok: boolean;
        result: RecoverDecisionNotificationsResult;
      };
      assert.ok(Date.parse(parsed.result.recoveredAt) < leaseExpiresMs);
      assert.equal(parsed.result.recoveredCount, 0);
      assert.equal(parsed.result.activeCount, 1);

      const verifyStore = new SqliteStateStore({ dbPath });
      try {
        const after = getDecisionNotificationByDecision(verifyStore, decisionId)!;
        assert.equal(after.status, "sending");
        assert.equal(after.leaseOwner, leaseOwner);
      } finally {
        verifyStore.close();
      }
    });

    // Sub-case C: Lock holder completes sending -> sent before releasing -> waiting recovery sees 0 sending rows.
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const paused = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        scenario: "human_ambiguity_review",
      });
      const decisionId = paused.report!.pendingDecisionId!;

      const recoveryChild = await spawnHandshakenChild(
        ["recover_race", dbPath, "wall"],
        (m) => m["ready"] === true,
      );

      let notifId = "";
      let leaseOwner = "";
      let leaseExpiresAt = "";
      const store = new SqliteStateStore({ dbPath, busyTimeoutMs: 10_000 });
      try {
        const claimed = claimNextDecisionNotification(store, {
          workerId: "worker-cross-lock-done",
          leaseDurationMs: 800,
        });
        assert.ok(claimed.claimed !== null && claimed.leaseOwner !== null && claimed.leaseExpiresAt !== null);
        notifId = claimed.claimed.notificationId;
        leaseOwner = claimed.leaseOwner;
        leaseExpiresAt = claimed.leaseExpiresAt;
      } finally {
        store.close();
      }

      const lockHolder = await spawnLockHolder([
        dbPath,
        String(Date.parse(leaseExpiresAt) + 200),
        notifId,
        leaseOwner,
        leaseExpiresAt,
      ]);
      const [lockDone, recoveryRes] = await Promise.all([lockHolder.done, recoveryChild.trigger()]);
      assert.equal(lockDone.code, 0, lockDone.stderr);
      assert.equal(recoveryRes.code, 0, recoveryRes.stderr);
      const parsed = JSON.parse(recoveryRes.lastLine) as {
        ok: boolean;
        result: RecoverDecisionNotificationsResult;
      };
      assert.equal(parsed.result.scannedCount, 0);
      assert.equal(parsed.result.recoveredCount, 0);

      const verifyStore = new SqliteStateStore({ dbPath });
      try {
        const after = getDecisionNotificationByDecision(verifyStore, decisionId)!;
        assert.equal(after.status, "sent");
        assert.equal(after.externalMessageId, `mock:cross-lock:${notifId}`);
      } finally {
        verifyStore.close();
      }
    });
  });

  it("rejects late writebacks from an old worker process and direct API calls after recovery transitions sending to needs_inspection", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const clock = createManualV02CClock(1_800_000_000_000);
      const paused = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        scenario: "human_ambiguity_develop",
        clock,
      });
      const decisionId = paused.report!.pendingDecisionId!;

      // Old worker claims (leaseDurationMs = 5_000) and pauses before committing with a stale pre-expiry clock.
      const oldWorker = await spawnHandshakenChild(
        [
          "pause_before_commit",
          dbPath,
          "proc-old-worker",
          String(clock.now()),
          String(clock.now() + 1_000),
          "5000",
        ],
        (m) => m["pausedBeforeCommit"] === true,
      );
      const notifId = oldWorker.handshake["notificationId"] as string;
      const oldLeaseOwner = oldWorker.handshake["leaseOwner"] as string;
      const oldLeaseExpiresAt = oldWorker.handshake["leaseExpiresAt"] as string;
      const oldChannel = oldWorker.handshake["channel"] as DecisionNotificationChannel;

      const store = new SqliteStateStore({ dbPath, busyTimeoutMs: 10_000 });
      try {
        // Recovery runs after lease expiry and moves row to needs_inspection.
        const rec = recoverInterruptedDecisionNotifications(store, {
          now: () => clock.now() + 6_000,
        });
        assert.equal(rec.recoveredCount, 1);
        assert.equal(rec.recovered[0]!.notificationId, notifId);

        // Trigger old worker to attempt its late writeback (even with a pre-expiry clock).
        const childRes = await oldWorker.trigger();
        assert.equal(childRes.code, 0, childRes.stderr);
        const parsedChild = JSON.parse(childRes.lastLine) as {
          ok: boolean;
          sentCount: number;
          rejectedWritebackCount: number;
          attempts: DecisionNotificationAttemptAudit[];
        };
        assert.equal(parsedChild.ok, true);
        assert.equal(parsedChild.sentCount, 0);
        assert.equal(parsedChild.rejectedWritebackCount, 1);
        assert.equal(parsedChild.attempts[0]!.writebackCommitted, false);
        assert.equal(parsedChild.attempts[0]!.writebackRejectedReason, "status_changed");

        // Direct API calls with the old lease credentials must also be rejected.
        const lateCommit = commitDecisionNotificationDeliveryOutcome(store, {
          notificationId: notifId,
          leaseOwner: oldLeaseOwner,
          expectedLeaseExpiresAt: oldLeaseExpiresAt,
          expectedChannel: oldChannel,
          outcome: {
            kind: "sent",
            deliverySource: "mock",
            realDeliveryVerified: false,
            externalMessageId: `mock:late:${notifId}`,
          },
          now: () => clock.now() + 1_000,
        });
        assert.equal(lateCommit.committed, false);
        assert.equal(lateCommit.rejectedReason, "status_changed");
        assert.equal(lateCommit.finalStatus, "needs_inspection");

        const latePreSend = verifyClaimedDecisionNotificationBeforeSend(store, {
          notificationId: notifId,
          leaseOwner: oldLeaseOwner,
          expectedLeaseExpiresAt: oldLeaseExpiresAt,
          expectedChannel: oldChannel,
          now: () => clock.now() + 1_000,
        });
        assert.equal(latePreSend.eligible, false);
        assert.equal(latePreSend.outcome, "lease_lost");

        assert.throws(() => {
          updateDecisionNotificationStatus(store, {
            notificationId: notifId,
            status: "sent",
            expectedLeaseOwner: oldLeaseOwner,
            sentAt: new Date(clock.now() + 1_000).toISOString(),
            externalMessageId: `mock:late2:${notifId}`,
            updatedAt: new Date(clock.now() + 1_000).toISOString(),
          });
        }, /Stale lease owner/);

        assert.throws(() => {
          updateDecisionNotificationStatus(store, {
            notificationId: notifId,
            status: "sent",
            requireActiveLease: true,
            expectedLeaseOwner: oldLeaseOwner,
            now: () => clock.now() + 1_000,
            updatedAt: new Date(clock.now() + 1_000).toISOString(),
          });
        }, /Stale lease owner|Active lease required/);

        const finalRow = getDecisionNotificationByDecision(store, decisionId)!;
        assert.equal(finalRow.status, "needs_inspection");
        assert.equal(finalRow.attemptCount, 1);
        assert.equal(finalRow.sentAt, null);
        assert.equal(finalRow.externalMessageId, null);
        assert.equal(finalRow.leaseOwner, null);
        assert.equal(finalRow.leaseExpiresAt, null);
      } finally {
        store.close();
      }
    });
  });

  it("conservatively isolates missing, incomplete, corrupted, NUL-byte, oversized-int, secret-contaminated, inconsistent, and clock-skewed leases without leaking extraSecrets or blocking healthy rows and local adjudication", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const clock = createManualV02CClock(1_800_000_000_000);

      const secretOwner = "RECOV_SECRET_OWNER_11";
      const secretNotif = "RECOV_SECRET_NOTIF_22";
      const allSecrets = [secretOwner, secretNotif];

      const tasks: { readonly key: string; readonly taskId: string; readonly decisionId: string }[] = [];
      const keys = [
        "missing_lease",
        "incomplete_no_expiry",
        "incomplete_no_owner",
        "non_canonical_expiry",
        "nul_lease_owner",
        "secret_lease_owner",
        "oversized_attempt_count",
        "zero_attempt_count",
        "invalid_lease_window",
        "settled_field_inconsistent",
        "invalid_original_deadline",
        "corrupted_decision_row",
        "healthy_expired_sending",
        "healthy_pending_sibling",
      ] as const;

      for (const key of keys) {
        const paused = await runV02CFourRoleTask({
          evidenceBaseDir: evidenceDir,
          stateDbPath: dbPath,
          workspaceKey: `ws-iso-${key}`,
          scenario: key === "missing_lease" ? "human_ambiguity_review" : "human_ambiguity",
          clock,
        });
        tasks.push({
          key,
          taskId: paused.taskId,
          decisionId: paused.report!.pendingDecisionId!,
        });
        clock.advance(1_000);
      }

      const store = new SqliteStateStore({ dbPath, extraSecrets: allSecrets });
      try {
        const notifIdByKey = new Map<string, string>();
        for (const t of tasks) {
          const n = getDecisionNotificationByDecision(store, t.decisionId)!;
          notifIdByKey.set(t.key, n.notificationId);
        }

        // Legitimately claim healthy_expired_sending and corrupted_decision_row.
        const healthyExpId = notifIdByKey.get("healthy_expired_sending")!;
        const corruptDecId = notifIdByKey.get("corrupted_decision_row")!;
        const badOrigDeadlineNotif = getDecisionNotification(
          store,
          notifIdByKey.get("invalid_original_deadline")!,
        )!;
        const badOrigPayloadJson = JSON.stringify({
          ...badOrigDeadlineNotif.payload,
          expiresAt: badOrigDeadlineNotif.payload.createdAt,
        });
        const badOrigPayloadSha = computeNotificationPayloadSha256(badOrigPayloadJson);
        const leaseIso = new Date(clock.now() + 5_000).toISOString();
        const nowIso = new Date(clock.now()).toISOString();

        const rawDb = new DatabaseSync(dbPath);
        try {
          // 1. missing_lease: status='sending', lease_owner=NULL, lease_expires_at=NULL
          rawDb
            .prepare(
              "UPDATE decision_notifications SET status='sending', attempt_count=1, lease_owner=NULL, lease_expires_at=NULL, last_attempt_at=? WHERE notification_id=?",
            )
            .run(nowIso, notifIdByKey.get("missing_lease")!);
          // 2. incomplete_no_expiry: lease_owner set, lease_expires_at=NULL
          rawDb
            .prepare(
              "UPDATE decision_notifications SET status='sending', attempt_count=1, lease_owner='worker-inc:aaa111', lease_expires_at=NULL, last_attempt_at=? WHERE notification_id=?",
            )
            .run(nowIso, notifIdByKey.get("incomplete_no_expiry")!);
          // 3. incomplete_no_owner: lease_owner=NULL, lease_expires_at set
          rawDb
            .prepare(
              "UPDATE decision_notifications SET status='sending', attempt_count=1, lease_owner=NULL, lease_expires_at=?, last_attempt_at=? WHERE notification_id=?",
            )
            .run(leaseIso, nowIso, notifIdByKey.get("incomplete_no_owner")!);
          // 4. non_canonical_expiry
          rawDb
            .prepare(
              "UPDATE decision_notifications SET status='sending', attempt_count=1, lease_owner='worker-nc:bbb222', lease_expires_at='2027-01-15 08:00:30', last_attempt_at=? WHERE notification_id=?",
            )
            .run(nowIso, notifIdByKey.get("non_canonical_expiry")!);
          // 5. nul_lease_owner (with embedded NUL + secret)
          rawDb
            .prepare(
              "UPDATE decision_notifications SET status='sending', attempt_count=1, lease_owner=('worker-nul:ccc333' || char(0) || ?), lease_expires_at=?, last_attempt_at=? WHERE notification_id=?",
            )
            .run(secretOwner, leaseIso, nowIso, notifIdByKey.get("nul_lease_owner")!);
          // 6. secret_lease_owner (extraSecret in lease_owner & notification_id)
          rawDb
            .prepare(
              "UPDATE decision_notifications SET notification_id=?, status='sending', attempt_count=1, lease_owner=?, lease_expires_at=?, last_attempt_at=? WHERE notification_id=?",
            )
            .run(
              `notif-${secretNotif}`,
              `worker:${secretOwner}`,
              leaseIso,
              nowIso,
              notifIdByKey.get("secret_lease_owner")!,
            );
          // 7. oversized_attempt_count (64-bit integer > MAX_SAFE_INTEGER)
          rawDb
            .prepare(
              "UPDATE decision_notifications SET status='sending', attempt_count=9223372036854775807, lease_owner='worker-big:ddd444', lease_expires_at=?, last_attempt_at=? WHERE notification_id=?",
            )
            .run(leaseIso, nowIso, notifIdByKey.get("oversized_attempt_count")!);
          // 8. zero_attempt_count (attempt_count=0 on sending)
          rawDb
            .prepare(
              "UPDATE decision_notifications SET status='sending', attempt_count=0, lease_owner='worker-zero:eee555', lease_expires_at=?, last_attempt_at=? WHERE notification_id=?",
            )
            .run(leaseIso, nowIso, notifIdByKey.get("zero_attempt_count")!);
          // 9. invalid_lease_window (lease_expires_at <= last_attempt_at)
          rawDb
            .prepare(
              "UPDATE decision_notifications SET status='sending', attempt_count=1, lease_owner='worker-win:fff666', lease_expires_at=?, last_attempt_at=? WHERE notification_id=?",
            )
            .run(nowIso, new Date(clock.now() + 1_000).toISOString(), notifIdByKey.get("invalid_lease_window")!);
          // 10. settled_field_inconsistent (sent_at set while status='sending')
          rawDb
            .prepare(
              "UPDATE decision_notifications SET status='sending', attempt_count=1, lease_owner='worker-inc2:ggg777', lease_expires_at=?, last_attempt_at=?, sent_at=? WHERE notification_id=?",
            )
            .run(leaseIso, nowIso, nowIso, notifIdByKey.get("settled_field_inconsistent")!);
          // 11. invalid_original_deadline (payload.expiresAt <= payload.createdAt with valid sha256)
          rawDb
            .prepare(
              "UPDATE decision_notifications SET status='sending', attempt_count=1, lease_owner='worker-odl:jjj000', lease_expires_at=?, last_attempt_at=?, payload_json=?, payload_sha256=? WHERE notification_id=?",
            )
            .run(leaseIso, nowIso, badOrigPayloadJson, badOrigPayloadSha, badOrigDeadlineNotif.notificationId);
          // 12. corrupted_decision_row: valid expired sending row, but v02c_decisions.options_json is broken
          rawDb
            .prepare(
              "UPDATE decision_notifications SET status='sending', attempt_count=1, lease_owner='worker-cdec:hhh888', lease_expires_at=?, last_attempt_at=?, updated_at=? WHERE notification_id=?",
            )
            .run(leaseIso, nowIso, nowIso, corruptDecId);
          rawDb
            .prepare("UPDATE v02c_decisions SET options_json='{broken' WHERE decision_id=?")
            .run(tasks.find((t) => t.key === "corrupted_decision_row")!.decisionId);
          // 13. healthy_expired_sending
          rawDb
            .prepare(
              "UPDATE decision_notifications SET status='sending', attempt_count=1, lease_owner='worker-ok:iii999', lease_expires_at=?, last_attempt_at=?, updated_at=? WHERE notification_id=?",
            )
            .run(leaseIso, nowIso, nowIso, healthyExpId);
        } finally {
          rawDb.close();
        }

        // Clock-before-createdAt check on healthy_expired_sending isolates without mutating.
        const skewRes = recoverInterruptedDecisionNotifications(store, {
          notificationId: healthyExpId,
          now: () => 1_700_000_000_000,
        });
        assert.equal(skewRes.scannedCount, 1);
        assert.equal(skewRes.recoveredCount, 0);
        assert.equal(skewRes.isolatedCount, 1);
        assert.equal(skewRes.isolated[0]!.isolationCode, "clock_before_created_at");
        assert.equal(getDecisionNotification(store, healthyExpId)?.status, "sending");

        // Full recovery at expired time isolates all 11 abnormal rows and recovers both valid expired sending rows.
        const fullRes = recoverInterruptedDecisionNotifications(store, {
          now: () => clock.now() + 10_000,
        });
        assert.equal(fullRes.scannedCount, 13);
        assert.equal(fullRes.isolatedCount, 11);
        assert.equal(fullRes.recoveredCount, 2);
        assert.equal(fullRes.activeCount, 0);

        const codes = new Set(fullRes.isolated.map((item) => item.isolationCode));
        for (const expectedCode of [
          "lease_missing",
          "lease_incomplete",
          "row_corrupted",
          "lease_unverifiable",
          "lease_window_invalid",
          "sending_state_inconsistent",
          "original_deadline_invalid",
        ] as const) {
          assert.equal(codes.has(expectedCode), true, `Expected isolation code ${expectedCode}`);
        }

        // Zero extraSecrets leak anywhere in recovery diagnostics.
        const serializedDiagnostics = JSON.stringify(fullRes);
        for (const secret of allSecrets) {
          assert.equal(
            serializedDiagnostics.includes(secret),
            false,
            `Leaked extraSecret in recovery result: ${secret}`,
          );
        }

        // Healthy expired sending rows transitioned to needs_inspection.
        assert.equal(getDecisionNotification(store, healthyExpId)?.status, "needs_inspection");
        assert.equal(getDecisionNotification(store, corruptDecId)?.status, "needs_inspection");
        assert.equal(
          fullRes.recovered.find((r) => r.notificationId === corruptDecId)?.originalDeadlineMismatch,
          true,
        );

        // Isolated abnormal sending rows remain conservatively unmutated in SQLite.
        const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
        try {
          for (const key of [
            "missing_lease",
            "incomplete_no_expiry",
            "incomplete_no_owner",
            "non_canonical_expiry",
            "nul_lease_owner",
            "oversized_attempt_count",
            "zero_attempt_count",
            "invalid_lease_window",
            "settled_field_inconsistent",
            "invalid_original_deadline",
          ] as const) {
            const row = verifyDb
              .prepare("SELECT status FROM decision_notifications WHERE notification_id = ?")
              .get(notifIdByKey.get(key)!) as { status?: string } | undefined;
            assert.equal(row?.status, "sending", `Isolated row ${key} must not be mutated.`);
          }
          const secretRow = verifyDb
            .prepare("SELECT status FROM decision_notifications WHERE notification_id = ?")
            .get(`notif-${secretNotif}`) as { status?: string } | undefined;
          assert.equal(secretRow?.status, "sending", "Isolated secret_lease_owner row must not be mutated.");
        } finally {
          verifyDb.close();
        }

        // Healthy pending sibling is untouched by recovery and still delivered normally by sender worker.
        const healthyPendingId = notifIdByKey.get("healthy_pending_sibling")!;
        assert.equal(getDecisionNotification(store, healthyPendingId)?.status, "pending");
        const adapter = new LocalMockNotificationAdapter({ defaultBehavior: { mode: "sent" } });
        const worker = new DecisionNotificationSenderWorker({
          store,
          adapter,
          workerId: "worker-healthy-sibling",
          now: () => clock.now() + 10_000,
        });
        const cycle = await worker.runOnce();
        assert.equal(cycle.claimedCount, 1);
        assert.equal(cycle.sentCount, 1);
        assert.equal(getDecisionNotification(store, healthyPendingId)?.status, "sent");

        // Local adjudication on a task whose notification is isolated STILL succeeds cleanly.
        const missingTask = tasks.find((t) => t.key === "missing_lease")!;
        const orch = new V02COrchestrator(store, evidenceDir, { now: () => clock.now() + 11_000 });
        const decided = orch.decide({
          taskId: missingTask.taskId,
          decisionId: missingTask.decisionId,
          option: "keep_current_requirement",
          note: "Local adjudication unaffected by isolated notification",
        });
        assert.equal(decided.accepted, true);
      } finally {
        store.close();
      }
    });
  });

  it("leaves pending, retry_scheduled schedules, and terminal states untouched, honors channel filters, and degrades cleanly on legacy DBs without decision_notifications", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const clock = createManualV02CClock(1_800_000_000_000);

      const createTask = async (ws: string, scenario: "human_ambiguity" | "human_ambiguity_review" = "human_ambiguity") => {
        const paused = await runV02CFourRoleTask({
          evidenceBaseDir: evidenceDir,
          stateDbPath: dbPath,
          workspaceKey: ws,
          scenario,
          clock,
        });
        clock.advance(1_000);
        return { taskId: paused.taskId, decisionId: paused.report!.pendingDecisionId! };
      };

      const tPending = await createTask("ws-st-pending");
      const tRetry = await createTask("ws-st-retry");
      const tSent = await createTask("ws-st-sent");
      const tFailed = await createTask("ws-st-failed");
      const tInspect = await createTask("ws-st-inspect");
      const tInvalidated = await createTask("ws-st-inv", "human_ambiguity_review");
      const tSendingExpired = await createTask("ws-st-sending");

      const store = new SqliteStateStore({ dbPath });
      try {
        const nPending = getDecisionNotificationByDecision(store, tPending.decisionId)!;
        const nRetry = getDecisionNotificationByDecision(store, tRetry.decisionId)!;
        const nSent = getDecisionNotificationByDecision(store, tSent.decisionId)!;
        const nFailed = getDecisionNotificationByDecision(store, tFailed.decisionId)!;
        const nInspect = getDecisionNotificationByDecision(store, tInspect.decisionId)!;
        const nInvalidated = getDecisionNotificationByDecision(store, tInvalidated.decisionId)!;
        const nSending = getDecisionNotificationByDecision(store, tSendingExpired.decisionId)!;

        const nowIso = new Date(clock.now()).toISOString();
        const leaseExpIso = new Date(clock.now() + 5_000).toISOString();

        // Move rows into their respective non-sending states.
        const claimAndTransition = (
          notificationId: string,
          target: "retry_scheduled" | "sent" | "failed" | "needs_inspection",
        ) => {
          updateDecisionNotificationStatus(store, {
            notificationId,
            status: "sending",
            attemptCount: 1,
            leaseOwner: `setup:${notificationId}`,
            leaseExpiresAt: leaseExpIso,
            lastAttemptAt: nowIso,
            now: () => clock.now(),
            updatedAt: nowIso,
          });
          updateDecisionNotificationStatus(store, {
            notificationId,
            status: target,
            expectedLeaseOwner: `setup:${notificationId}`,
            now: () => clock.now(),
            ...(target === "retry_scheduled"
              ? {
                  nextAttemptAt: new Date(clock.now() + 60_000).toISOString(),
                  lastErrorCode: "transient_rate_limit",
                  lastErrorSummary: "限流等待重试。",
                }
              : {}),
            ...(target === "sent"
              ? {
                  sentAt: nowIso,
                  externalMessageId: `mock:sent:${notificationId}`,
                }
              : {}),
            ...(target === "failed"
              ? {
                  lastErrorCode: "recipient_unbound",
                  lastErrorSummary: "未绑定接收人。",
                }
              : {}),
            ...(target === "needs_inspection"
              ? {
                  lastErrorCode: "adapter_timeout",
                  lastErrorSummary: "超时待核查。",
                }
              : {}),
            updatedAt: nowIso,
          });
        };

        claimAndTransition(nRetry.notificationId, "retry_scheduled");
        claimAndTransition(nSent.notificationId, "sent");
        claimAndTransition(nFailed.notificationId, "failed");
        claimAndTransition(nInspect.notificationId, "needs_inspection");
        const orch = new V02COrchestrator(store, evidenceDir, { now: () => clock.now() });
        assert.equal(
          orch.decide({
            taskId: tInvalidated.taskId,
            decisionId: tInvalidated.decisionId,
            option: "keep_current_requirement",
          }).accepted,
          true,
        );
        updateDecisionNotificationStatus(store, {
          notificationId: nSending.notificationId,
          status: "sending",
          attemptCount: 1,
          leaseOwner: "setup:expired-sender",
          leaseExpiresAt: leaseExpIso,
          lastAttemptAt: nowIso,
          now: () => clock.now(),
          updatedAt: nowIso,
        });

        // Snapshot all 6 non-sending rows.
        const beforeSnapshots = [
          nPending.notificationId,
          nRetry.notificationId,
          nSent.notificationId,
          nFailed.notificationId,
          nInspect.notificationId,
          nInvalidated.notificationId,
        ].map((id) => getDecisionNotification(store, id)!);

        // Filter validation & channel filtering.
        assert.throws(
          () => recoverInterruptedDecisionNotifications(store, { taskId: "   " }),
          /taskId must not be empty/,
        );
        const emptyChannelRes = recoverInterruptedDecisionNotifications(store, {
          channels: [],
          now: () => clock.now() + 10_000,
        });
        assert.equal(emptyChannelRes.scannedCount, 0);
        assert.equal(emptyChannelRes.recoveredCount, 0);

        const feishuOnlyRes = recoverInterruptedDecisionNotifications(store, {
          channels: ["feishu"],
          now: () => clock.now() + 10_000,
        });
        assert.equal(feishuOnlyRes.scannedCount, 0);
        assert.equal(feishuOnlyRes.recoveredCount, 0);
        assert.equal(getDecisionNotification(store, nSending.notificationId)?.status, "sending");

        // Full recovery recovers ONLY the expired sending row and leaves all 6 other rows untouched.
        const rec = recoverInterruptedDecisionNotifications(store, {
          now: () => clock.now() + 10_000,
        });
        assert.equal(rec.scannedCount, 1);
        assert.equal(rec.recoveredCount, 1);
        assert.equal(rec.recovered[0]!.notificationId, nSending.notificationId);
        assert.equal(getDecisionNotification(store, nSending.notificationId)?.status, "needs_inspection");

        for (const before of beforeSnapshots) {
          const after = getDecisionNotification(store, before.notificationId)!;
          assert.deepEqual(after, before, `Non-sending row (${before.status}) must remain untouched.`);
        }

        // Verify listDecisionNotifications still reflects exact count (7 rows total, none deleted).
        assert.equal(listDecisionNotifications(store).length, 7);

        // Verify graceful handling when decision_notifications table does not exist (legacy DB).
        store.runInTransactionWithConnection((db) => {
          db.exec("DROP TABLE decision_notifications;");
        });
        const legacyRes = recoverInterruptedDecisionNotifications(store, {
          now: () => clock.now() + 15_000,
        });
        assert.equal(legacyRes.scannedCount, 0);
        assert.equal(legacyRes.recoveredCount, 0);
        assert.equal(legacyRes.activeCount, 0);
        assert.equal(legacyRes.isolatedCount, 0);
      } finally {
        store.close();
      }
    });
  });
});

async function withInterruptedSends(
  count: number,
  check: (store: SqliteStateStore, rows: readonly DecisionNotificationRecord[], now: number) => void,
  extraSecrets: string[] = [],
): Promise<void> {
  await withTempDir(async (dir) => {
    const dbPath = path.join(dir, "state.sqlite");
    const clock = createManualV02CClock(1_800_000_000_000);
    for (let i = 0; i < count; i++) {
      await runV02CFourRoleTask({
        stateDbPath: dbPath,
        evidenceBaseDir: dir,
        workspaceKey: "recovery-case-" + String(i),
        scenario: "human_ambiguity",
        clock,
      });
      clock.advance(1_000);
    }
    const store = new SqliteStateStore({ dbPath });
    const rows: DecisionNotificationRecord[] = [];
    try {
      const adapter = new LocalMockNotificationAdapter();
      const worker = new DecisionNotificationSenderWorker({
        store, adapter, now: () => clock.now(), leaseDurationMs: 5_000,
        hooks: {
          afterAdapterSend(record) {
            rows.push(record);
            throw new Error("interrupt before writeback");
          },
        },
      });
      for (let i = 0; i < count; i++) {
        await assert.rejects(worker.runOnce(), /interrupt before writeback/);
      }
      assert.equal(adapter.recordedRequests.length, count);
      assert.deepEqual(rows.map((r) => r.notificationId), adapter.recordedRequests.map((r) => r.notificationId));
    } finally {
      store.close();
    }
    const reopened = new SqliteStateStore({ dbPath, extraSecrets });
    try {
      check(reopened, rows, clock.now() + 6_000);
    } finally {
      reopened.close();
    }
  });
}

function rewritePayload(db: DatabaseSync, row: DecisionNotificationRecord, patch: Partial<DecisionNotificationPayloadV1>): void {
  const json = JSON.stringify({ ...row.payload, ...patch });
  db.prepare("UPDATE decision_notifications SET payload_json=?, payload_sha256=? WHERE notification_id=?")
    .run(json, computeNotificationPayloadSha256(json), row.notificationId);
}

describe("V04-B2-3-1 recovery integrity regressions", () => {
  it("rejects noncanonical deadlines and audit dates without echoing annotations", async () => {
    await withInterruptedSends(5, (store, rows, at) => {
      const annotated = new Date(rows[0]!.payload.expiresAt).toUTCString() + " (/Users/sample/private.txt)";
      store.runInTransactionWithConnection((db) => {
        rewritePayload(db, rows[0]!, { expiresAt: annotated });
        rewritePayload(db, rows[1]!, { expiresAt: "2027-02-30T08:00:00.000Z" });
        rewritePayload(db, rows[2]!, { createdAt: new Date(rows[2]!.createdAt).toUTCString() });
        db.prepare("UPDATE decision_notifications SET updated_at=CAST(? || x'FF' || ')' AS TEXT) WHERE notification_id=?")
          .run(new Date(at).toUTCString() + " (", rows[3]!.notificationId);
      });
      const result = recoverInterruptedDecisionNotifications(store, { now: () => at });
      assert.doesNotMatch(JSON.stringify(result), /private\.txt|2027-02-30/);
      assert.deepEqual(result.isolated.map((r) => r.isolationCode), [
        "original_deadline_invalid", "original_deadline_invalid", "original_deadline_invalid", "lease_window_invalid",
      ]);
      assert.equal(result.recovered[0]?.notificationId, rows[4]!.notificationId);
    });
  });

  it("detects post-dispatch changes to content, channel and valid-looking deadlines even with a fresh payload hash", async () => {
    await withInterruptedSends(4, (store, rows, at) => {
      store.runInTransactionWithConnection((db) => {
        rewritePayload(db, rows[0]!, { summary: "请核查变更" });
        rewritePayload(db, rows[1]!, { expiresAt: new Date(at - 1_000).toISOString() });
        db.prepare("UPDATE decision_notifications SET channel='feishu' WHERE notification_id=?").run(rows[2]!.notificationId);
      });
      for (const time of [at - 2_000, at, at + 1]) {
        const result = recoverInterruptedDecisionNotifications(store, { now: () => time });
        assert.deepEqual(result.isolated.map((r) => r.notificationId), rows.slice(0, 3).map((r) => r.notificationId));
        assert.equal(result.activeCount, time < at ? 1 : 0);
        assert.equal(result.recoveredCount, time === at ? 1 : 0);
      }
      for (const row of rows.slice(0, 3)) {
        assert.equal(getDecisionNotification(store, row.notificationId)?.leaseOwner, row.leaseOwner);
      }
    });
  });

  it("keeps healthy recoveries when the expired-deadline error code conflicts with redaction", async () => {
    await withInterruptedSends(2, (store, rows) => {
      const at = Date.parse(rows[0]!.payload.expiresAt);
      const result = recoverInterruptedDecisionNotifications(store, { now: () => at });
      assert.equal(result.recoveredCount, 2);
      assert.deepEqual(result.recovered.map((r) => r.decisionDeadlineExpired), [true, false]);
      assert.equal(result.recovered[1]?.lastErrorCode, NOTIFICATION_RECOVERY_ERROR_CODE_LEASE_EXPIRED);
      assert.ok(result.recovered.every((r) => !r.lastErrorCode.includes("deadline")));
      assert.equal(recoverInterruptedDecisionNotifications(store, { now: () => at }).scannedCount, 0);
    }, ["deadline"]);
  });

  it("preserves the affected row if neither recovery code is safe", async () => {
    await withInterruptedSends(2, (store, rows) => {
      const at = Date.parse(rows[0]!.payload.expiresAt);
      const result = recoverInterruptedDecisionNotifications(store, { now: () => at });
      assert.equal(result.isolated[0]?.isolationCode, "unsafe_recovery_diagnostic");
      assert.equal(result.recovered[0]?.notificationId, rows[1]!.notificationId);
      assert.equal(getDecisionNotification(store, rows[0]!.notificationId)?.status, "sending");
      assert.doesNotMatch(JSON.stringify(result), /sending_lease_expired_after_deadline|outcome_unknown/);
    }, ["sending_lease_expired_after_deadline", "outcome_unknown"]);
  });

  it("isolates impossible attempts and embedded NULs in error columns without replacing evidence", async () => {
    await withInterruptedSends(5, (store, rows) => {
      const at = Date.parse(rows[1]!.payload.expiresAt);
      store.runInTransactionWithConnection((db) => {
        db.prepare("UPDATE decision_notifications SET attempt_count=max_attempts+1 WHERE notification_id=?")
          .run(rows[0]!.notificationId);
        db.prepare("UPDATE decision_notifications SET last_attempt_at=?, lease_expires_at=? WHERE notification_id=?")
          .run(new Date(at).toISOString(), new Date(at + 1_000).toISOString(), rows[1]!.notificationId);
        db.prepare("UPDATE decision_notifications SET last_error_code='busy'||char(0)||'hidden' WHERE notification_id=?")
          .run(rows[2]!.notificationId);
        db.prepare("UPDATE decision_notifications SET last_error_summary='摘要'||char(0)||'hidden' WHERE notification_id=?")
          .run(rows[3]!.notificationId);
      });
      const result = recoverInterruptedDecisionNotifications(store, { now: () => at + 2_000 });
      assert.deepEqual(result.isolated.map((r) => r.isolationCode), [
        "lease_unverifiable", "lease_window_invalid", "row_corrupted", "row_corrupted",
      ]);
      assert.equal(result.recoveredCount, 1);
      const retained = store.withReadConnection((db) =>
        db.prepare("SELECT notification_id FROM decision_notifications WHERE status='sending' AND lease_owner IS NOT NULL").all(),
      );
      assert.equal(retained.length, 4);
    });
  });

  it("upgrades a legacy sending row without backfilling unverified delivery facts", async () => {
    await withInterruptedSends(1, (store, rows, at) => {
      store.runInTransactionWithConnection((db) => db.exec("ALTER TABLE decision_notifications DROP COLUMN attempt_binding"));
      const upgraded = new SqliteStateStore({ dbPath: store.dbPath });
      try {
        const live = recoverInterruptedDecisionNotifications(upgraded, { now: () => at - 2_000 });
        assert.equal(live.activeCount, 1);
        assert.equal(live.active[0]?.channel, null);
        assert.equal(live.active[0]?.decisionDeadlineExpired, null);
        const result = recoverInterruptedDecisionNotifications(upgraded, { now: () => at });
        const entry = result.recovered[0];
        assert.ok(entry);
        assert.equal(entry.notificationId, rows[0]!.notificationId);
        assert.equal(entry.status, "needs_inspection");
        assert.equal(entry.channel, null);
        assert.equal(entry.idempotencyKey, null);
        assert.equal(entry.originalDecisionExpiresAt, null);
        assert.equal(entry.decisionDeadlineExpired, null);
        assert.equal(recoverInterruptedDecisionNotifications(upgraded, { now: () => at }).scannedCount, 0);
        assert.equal(claimNextDecisionNotification(upgraded, { workerId: "restart", now: () => at }).claimed, null);
      } finally {
        upgraded.close();
      }
    });
  });

  it("blocks dispatch if an attempt drifts between claim and pre-send verification", async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, "state.sqlite");
      const clock = createManualV02CClock(1_800_000_000_000);
      await runV02CFourRoleTask({
        stateDbPath: dbPath, evidenceBaseDir: dir, workspaceKey: "pre-send", scenario: "human_ambiguity", clock,
      });
      const store = new SqliteStateStore({ dbPath });
      try {
        const adapter = new LocalMockNotificationAdapter();
        const worker = new DecisionNotificationSenderWorker({
          store, adapter, now: () => clock.now(),
          hooks: {
            beforeAdapterSend() {
              store.runInTransactionWithConnection((db) =>
                db.exec("UPDATE decision_notifications SET attempt_count=attempt_count+1 WHERE status='sending'"),
              );
            },
          },
        });
        await worker.runOnce();
        assert.equal(adapter.recordedRequests.length, 0);
        assert.equal(listDecisionNotifications(store)[0]?.status, "needs_inspection");
      } finally {
        store.close();
      }
    });
  });

  it("accounts for a missed conditional update and permits a later recovery", async () => {
    await withInterruptedSends(2, (store, rows, at) => {
      store.runInTransactionWithConnection((db) => db.exec(`
        CREATE TEMP TRIGGER miss_update BEFORE UPDATE ON decision_notifications
        WHEN OLD.created_at=(SELECT MIN(created_at) FROM decision_notifications)
        BEGIN SELECT RAISE(IGNORE); END;
      `));
      const now = () => at;
      const result = recoverInterruptedDecisionNotifications(store, { now });
      assert.equal(result.scannedCount, result.isolatedCount + result.activeCount + result.recoveredCount);
      assert.equal(result.isolated[0]?.notificationId, rows[0]!.notificationId);
      assert.equal(result.recovered[0]?.notificationId, rows[1]!.notificationId);
      store.runInTransactionWithConnection((db) => db.exec("DROP TRIGGER miss_update"));
      assert.equal(recoverInterruptedDecisionNotifications(store, { now }).recoveredCount, 1);
    });
  });
});
