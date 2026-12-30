import { writeSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  DecisionNotificationSenderWorker,
  LocalMockNotificationAdapter,
  recoverInterruptedDecisionNotifications,
} from "../src/notifications/index.js";
import { SqliteStateStore } from "../src/storage/stateStore.js";

async function waitUntil(targetEpochMs: number): Promise<void> {
  const remaining = targetEpochMs - Date.now();
  if (remaining > 0) {
    await new Promise((resolve) => setTimeout(resolve, remaining));
  }
}

async function waitForGoSignal(): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let buf = "";
    const onData = (chunk: Buffer): void => {
      buf += chunk.toString("utf8");
      if (buf.includes("\n")) {
        process.stdin.off("data", onData);
        process.stdin.pause();
        resolve();
      }
    };
    process.stdin.resume();
    process.stdin.on("data", onData);
    process.stdin.once("end", () => resolve());
    process.stdin.once("error", reject);
  });
}

async function main(): Promise<void> {
  const [mode, ...rest] = process.argv.slice(2);

  if (mode === "crash_mid_send") {
    const [dbPath, workerId, clockMsRaw, leaseDurationMsRaw] = rest;
    if (
      dbPath === undefined ||
      workerId === undefined ||
      clockMsRaw === undefined ||
      leaseDurationMsRaw === undefined
    ) {
      throw new Error(
        "Usage: notificationRecoveryChild crash_mid_send <dbPath> <workerId> <clockMs> <leaseDurationMs>",
      );
    }
    const clockMs = Number(clockMsRaw);
    const leaseDurationMs = Number(leaseDurationMsRaw);
    const store = new SqliteStateStore({ dbPath, busyTimeoutMs: 10_000 });
    const adapter = new LocalMockNotificationAdapter({
      adapterId: `mock-${workerId}`,
      defaultBehavior: {
        mode: "custom",
        handler: async (request, context) => {
          writeSync(
            1,
            `${JSON.stringify({
              inFlight: true,
              notificationId: request.notificationId,
              dedupKey: request.dedupKey,
              idempotencyKey: request.idempotencyKey,
              leaseOwner: context.leaseOwner,
              leaseExpiresAt: context.leaseExpiresAt,
              attemptNumber: request.attemptNumber,
            })}\n`,
          );
          process.kill(process.pid, "SIGKILL");
          return {
            outcome: "sent",
            deliverySource: "mock",
            realDeliveryVerified: false,
            externalMessageId: `mock:unreachable:${request.notificationId}`,
          };
        },
      },
    });
    const worker = new DecisionNotificationSenderWorker({
      store,
      adapter,
      workerId,
      leaseDurationMs,
      now: () => clockMs,
    });
    await worker.runOnce();
    throw new Error("Expected SIGKILL during in-flight adapter send.");
  }

  if (mode === "recover_race") {
    const [dbPath, clockMsRaw] = rest;
    if (dbPath === undefined || clockMsRaw === undefined) {
      throw new Error("Usage: notificationRecoveryChild recover_race <dbPath> <clockMs|wall>");
    }
    const store = new SqliteStateStore({ dbPath, busyTimeoutMs: 10_000 });
    try {
      writeSync(1, `${JSON.stringify({ ready: true })}\n`);
      await waitForGoSignal();
      const invokedAtMs = Date.now();
      const result =
        clockMsRaw === "wall"
          ? recoverInterruptedDecisionNotifications(store)
          : recoverInterruptedDecisionNotifications(store, { now: () => Number(clockMsRaw) });
      const finishedAtMs = Date.now();
      writeSync(
        1,
        `${JSON.stringify({
          ok: true,
          invokedAtMs,
          finishedAtMs,
          result,
        })}\n`,
      );
    } finally {
      store.close();
    }
    return;
  }

  if (mode === "hold_write_lock") {
    const [dbPath, releaseAtRaw, completeNotifId, completeLeaseOwner, completeLeaseExpiresAt] = rest;
    if (dbPath === undefined || releaseAtRaw === undefined) {
      throw new Error(
        "Usage: notificationRecoveryChild hold_write_lock <dbPath> <releaseAtEpochMs> [completeNotifId] [leaseOwner] [leaseExpiresAt]",
      );
    }
    const releaseAtMs = Number(releaseAtRaw);
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("PRAGMA busy_timeout = 10000;");
      db.exec("BEGIN IMMEDIATE");
      writeSync(1, `${JSON.stringify({ locked: true, lockedAtMs: Date.now() })}\n`);
      await waitUntil(releaseAtMs);
      if (
        completeNotifId !== undefined &&
        completeNotifId.length > 0 &&
        completeLeaseOwner !== undefined &&
        completeLeaseExpiresAt !== undefined
      ) {
        const nowIso = new Date().toISOString();
        db.prepare(
          `UPDATE decision_notifications
           SET status = 'sent',
               sent_at = ?,
               external_message_id = ?,
               lease_owner = NULL,
               lease_expires_at = NULL,
               next_attempt_at = NULL,
               updated_at = ?
           WHERE notification_id = ?
             AND status = 'sending'
             AND lease_owner = ?
             AND lease_expires_at = ?`,
        ).run(
          nowIso,
          `mock:cross-lock:${completeNotifId}`,
          nowIso,
          completeNotifId,
          completeLeaseOwner,
          completeLeaseExpiresAt,
        );
      }
      db.exec("COMMIT");
      writeSync(1, `${JSON.stringify({ released: true, releasedAtMs: Date.now() })}\n`);
    } finally {
      db.close();
    }
    return;
  }

  if (mode === "pause_before_commit") {
    const [dbPath, workerId, claimClockMsRaw, commitClockMsRaw, leaseDurationMsRaw] = rest;
    if (
      dbPath === undefined ||
      workerId === undefined ||
      claimClockMsRaw === undefined ||
      commitClockMsRaw === undefined ||
      leaseDurationMsRaw === undefined
    ) {
      throw new Error(
        "Usage: notificationRecoveryChild pause_before_commit <dbPath> <workerId> <claimClockMs> <commitClockMs> <leaseDurationMs>",
      );
    }
    let currentClockMs = Number(claimClockMsRaw);
    const commitClockMs = Number(commitClockMsRaw);
    const leaseDurationMs = Number(leaseDurationMsRaw);
    const store = new SqliteStateStore({ dbPath, busyTimeoutMs: 10_000 });
    try {
      const adapter = new LocalMockNotificationAdapter({
        adapterId: `mock-${workerId}`,
        defaultBehavior: { mode: "sent" },
      });
      const worker = new DecisionNotificationSenderWorker({
        store,
        adapter,
        workerId,
        leaseDurationMs,
        now: () => currentClockMs,
        hooks: {
          afterAdapterSend: async (notification) => {
            writeSync(
              1,
              `${JSON.stringify({
                pausedBeforeCommit: true,
                notificationId: notification.notificationId,
                leaseOwner: notification.leaseOwner,
                leaseExpiresAt: notification.leaseExpiresAt,
                channel: notification.channel,
              })}\n`,
            );
            await waitForGoSignal();
            currentClockMs = commitClockMs;
          },
        },
      });
      const cycle = await worker.runOnce();
      writeSync(
        1,
        `${JSON.stringify({
          ok: true,
          claimedCount: cycle.claimedCount,
          sentCount: cycle.sentCount,
          rejectedWritebackCount: cycle.rejectedWritebackCount,
          attempts: cycle.attempts,
        })}\n`,
      );
    } finally {
      store.close();
    }
    return;
  }

  throw new Error(`Unknown notificationRecoveryChild mode: ${String(mode)}`);
}

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
});
