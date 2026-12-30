import { runV02CFourRoleTask } from "../src/orchestration/fourRole/runner.js";
import { writeSync } from "node:fs";
import {
  getDecisionNotification,
  LocalMockNotificationAdapter,
} from "../src/notifications/index.js";
import { SqliteStateStore } from "../src/storage/stateStore.js";
import { startWorkbenchServer } from "../src/workbench/server.js";

async function waitForGoLine(): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    let buf = "";
    const onData = (chunk: Buffer): void => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        process.stdin.off("data", onData);
        process.stdin.pause();
        resolve(buf.slice(0, nl).trim());
      }
    };
    process.stdin.resume();
    process.stdin.on("data", onData);
    process.stdin.once("end", () => resolve(buf.trim()));
    process.stdin.once("error", reject);
  });
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5_000,
  pollMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for child condition.");
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

async function main(): Promise<void> {
  const [mode, ...rest] = process.argv.slice(2);

  if (mode === "enqueue") {
    const [stateDbPath, evidenceBaseDir] = rest;
    if (!stateDbPath || !evidenceBaseDir) throw new Error("Missing enqueue paths");
    const task = await runV02CFourRoleTask({
      stateDbPath, evidenceBaseDir, workspaceKey: "external-writer", scenario: "human_ambiguity",
    });
    if (!task.report?.pendingDecisionId) throw new Error("Expected a pending decision");
    return;
  }

  if (mode === "crash_mid_send") {
    const [dbPath, evidenceDir, webDistDir, workerId, leaseDurationMsRaw] = rest;
    if (
      dbPath === undefined ||
      evidenceDir === undefined ||
      webDistDir === undefined ||
      workerId === undefined ||
      leaseDurationMsRaw === undefined
    ) {
      throw new Error(
        "Usage: notificationSchedulingChild crash_mid_send <dbPath> <evidenceDir> <webDistDir> <workerId> <leaseDurationMs>",
      );
    }
    // Only the child uses a fixed lease clock. The parent waits for expiry
    // using wall time after observing the real SIGKILL from inside send().
    const dispatchTime = Date.now();
    const leaseDurationMs = Number(leaseDurationMsRaw);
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
    const handle = await startWorkbenchServer({
      port: 0,
      dbPath,
      evidenceBaseDir: evidenceDir,
      webDistDir,
      quiet: true,
      notifications: {
        adapter,
        workerId,
        leaseDurationMs,
        now: () => dispatchTime,
      },
    });
    // Keep process alive until SIGKILL triggers inside adapter.send.
    await new Promise<void>(() => {
      void handle;
    });
    return;
  }

  if (mode === "compete_claim") {
    const [dbPath, evidenceDir, webDistDir, workerId] = rest;
    if (
      dbPath === undefined ||
      evidenceDir === undefined ||
      webDistDir === undefined ||
      workerId === undefined
    ) {
      throw new Error(
        "Usage: notificationSchedulingChild compete_claim <dbPath> <evidenceDir> <webDistDir> <workerId>",
      );
    }
    const adapter = new LocalMockNotificationAdapter({
      adapterId: `mock-${workerId}`,
      defaultBehavior: {
        mode: "custom",
        handler: async (request) => {
          await new Promise((resolve) => setTimeout(resolve, 25));
          return {
            outcome: "sent",
            deliverySource: "mock",
            realDeliveryVerified: false,
            externalMessageId: `mock:${workerId}:${request.notificationId}`,
          };
        },
      },
    });
    const handle = await startWorkbenchServer({
      port: 0,
      dbPath,
      evidenceBaseDir: evidenceDir,
      webDistDir,
      quiet: true,
      notifications: {
        adapter,
        workerId,
        leaseDurationMs: 5_000,
        maxBatchSize: 10,
      },
    });
    const observer = new SqliteStateStore({ dbPath, readOnly: true });
    try {
      writeSync(1, `${JSON.stringify({ ready: true, workerId, port: handle.port })}\n`);
      const goLine = await waitForGoLine();
      const expectedIds = JSON.parse(goLine) as string[];
      // No explicit wake: commits from the parent must be discovered through SQLite.
      await waitForCondition(
        () => expectedIds.every((id) => getDecisionNotification(observer, id)?.status === "sent"),
        10_000,
      );
      await handle.close();
      writeSync(
        1,
        `${JSON.stringify({
          done: true,
          workerId,
          sentNotificationIds: adapter.recordedRequests.map((entry) => entry.notificationId),
          idempotencyKeys: adapter.recordedRequests.map((entry) => entry.idempotencyKey),
        })}\n`,
      );
    } finally {
      observer.close();
    }
    return;
  }

  throw new Error(`Unknown notificationSchedulingChild mode: ${String(mode)}`);
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.stack ?? err.message : String(err);
  process.stderr.write(`${message}\n`);
  process.exit(1);
});
