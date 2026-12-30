import { writeSync } from "node:fs";
import {
  DecisionNotificationSenderWorker,
  LocalMockNotificationAdapter,
} from "../src/notifications/index.js";
import { SqliteStateStore } from "../src/storage/stateStore.js";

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

  if (mode === "race_send") {
    const [dbPath, workerId, clockMsRaw, delayMsRaw] = rest;
    if (dbPath === undefined || workerId === undefined || clockMsRaw === undefined) {
      throw new Error("Usage: notificationWorkerChild race_send <dbPath> <workerId> <clockMs> [delayMs]");
    }
    const clockMs = Number(clockMsRaw);
    const delayMs = delayMsRaw !== undefined ? Number(delayMsRaw) : 25;
    const store = new SqliteStateStore({ dbPath, busyTimeoutMs: 10_000 });
    try {
      const adapter = new LocalMockNotificationAdapter({
        adapterId: `mock-${workerId}`,
        defaultBehavior: { mode: "sent", delayMs },
      });
      const worker = new DecisionNotificationSenderWorker({
        store,
        adapter,
        workerId,
        leaseDurationMs: 30_000,
        now: () => clockMs,
      });
      writeSync(1, `${JSON.stringify({ ready: true })}\n`);
      await waitForGoSignal();
      const cycle = await worker.runOnce();
      writeSync(
        1,
        `${JSON.stringify({
          ok: true,
          workerId,
          claimedCount: cycle.claimedCount,
          sentCount: cycle.sentCount,
          rejectedWritebackCount: cycle.rejectedWritebackCount,
          adapterCallCount: adapter.recordedRequests.length,
          attempts: cycle.attempts,
        })}\n`,
      );
    } finally {
      store.close();
    }
    return;
  }

  if (mode === "crash_mid_send") {
    const [dbPath, workerId, clockMsRaw] = rest;
    if (dbPath === undefined || workerId === undefined || clockMsRaw === undefined) {
      throw new Error("Usage: notificationWorkerChild crash_mid_send <dbPath> <workerId> <clockMs>");
    }
    const clockMs = Number(clockMsRaw);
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
              leaseOwner: context.leaseOwner,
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
      leaseDurationMs: 5_000,
      now: () => clockMs,
    });
    await worker.runOnce();
    throw new Error("Expected SIGKILL during in-flight adapter send.");
  }

  if (mode === "pause_before_commit") {
    const [dbPath, workerId, clockMsRaw, commitClockMsRaw] = rest;
    if (
      dbPath === undefined ||
      workerId === undefined ||
      clockMsRaw === undefined ||
      commitClockMsRaw === undefined
    ) {
      throw new Error(
        "Usage: notificationWorkerChild pause_before_commit <dbPath> <workerId> <claimClockMs> <commitClockMs>",
      );
    }
    let currentClockMs = Number(clockMsRaw);
    const commitClockMs = Number(commitClockMsRaw);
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
        leaseDurationMs: 5_000,
        now: () => currentClockMs,
        hooks: {
          afterAdapterSend: async (notification) => {
            writeSync(
              1,
              `${JSON.stringify({
                pausedBeforeCommit: true,
                notificationId: notification.notificationId,
                leaseOwner: notification.leaseOwner,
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

  throw new Error(`Unknown notificationWorkerChild mode: ${String(mode)}`);
}

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
});
