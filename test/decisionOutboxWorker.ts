import { writeSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  enqueueDecisionNotification,
  getDecisionNotificationByDecision,
  listDecisionNotifications,
  updateDecisionNotificationStatus,
} from "../src/notifications/index.js";
import { SqliteStateStore } from "../src/storage/stateStore.js";
import { V02COrchestrator } from "../src/orchestration/fourRole/orchestrator.js";
import { createManualV02CClock, runV02CFourRoleTask } from "../src/orchestration/fourRole/runner.js";
import type { V02CDecisionRequestInput } from "../src/orchestration/fourRole/types.js";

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
  if (mode === "request_decision") {
    const [dbPath, evidenceDir, requestJson, clockMsRaw, startAtRaw] = rest;
    if (
      dbPath === undefined ||
      evidenceDir === undefined ||
      requestJson === undefined ||
      clockMsRaw === undefined ||
      startAtRaw === undefined
    ) {
      throw new Error("Usage: decisionOutboxWorker request_decision <db> <evidenceDir> <requestJson> <clockMs> <startAtMs>");
    }
    const clockMs = Number(clockMsRaw);
    const startAtMs = Number(startAtRaw);
    const request = JSON.parse(requestJson) as V02CDecisionRequestInput;
    await waitUntil(startAtMs);
    const store = new SqliteStateStore({ dbPath });
    try {
      const orch = new V02COrchestrator(store, evidenceDir, { now: () => clockMs });
      const res = orch.requestDecision(request);
      const notif =
        res.decision !== null ? getDecisionNotificationByDecision(store, res.decision.decisionId) : null;
      const allForTask = listDecisionNotifications(store, { taskId: request.taskId });
      process.stdout.write(
        `${JSON.stringify({
          ok: res.ok,
          deduplicated: res.deduplicated,
          decisionId: res.decision?.decisionId ?? null,
          failureCode: res.failureCode,
          reason: res.reason,
          notificationId: notif?.notificationId ?? null,
          notificationCount: allForTask.length,
        })}\n`,
      );
    } finally {
      store.close();
    }
    return;
  }

  if (mode === "enqueue_decision") {
    const [dbPath, decisionId, clockMsRaw, startAtRaw] = rest;
    if (
      dbPath === undefined ||
      decisionId === undefined ||
      clockMsRaw === undefined ||
      startAtRaw === undefined
    ) {
      throw new Error("Usage: decisionOutboxWorker enqueue_decision <db> <decisionId> <clockMs|wall> <startAtMs>");
    }
    if (clockMsRaw === "wall") {
      const store = new SqliteStateStore({ dbPath, busyTimeoutMs: 10_000 });
      try {
        const decision = store.getV02CDecision(decisionId);
        if (decision === null) {
          throw new Error(`Decision not found in worker: ${decisionId}`);
        }
        writeSync(1, `${JSON.stringify({ ready: true })}\n`);
        await waitForGoSignal();
        const invokedAtMs = Date.now();
        try {
          const res = enqueueDecisionNotification(store, {
            decision,
            createdAt: decision.createdAt,
          });
          writeSync(
            1,
            `${JSON.stringify({
              ok: true,
              created: res.created,
              deduplicated: res.deduplicated,
              notificationId: res.notification.notificationId,
              dedupKey: res.notification.dedupKey,
              invokedAtMs,
              finishedAtMs: Date.now(),
            })}\n`,
          );
        } catch (err: unknown) {
          writeSync(
            1,
            `${JSON.stringify({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
              invokedAtMs,
              finishedAtMs: Date.now(),
            })}\n`,
          );
        }
      } finally {
        store.close();
      }
      return;
    }
    const startAtMs = Number(startAtRaw);
    await waitUntil(startAtMs);
    const store = new SqliteStateStore({ dbPath, busyTimeoutMs: 10_000 });
    try {
      const decision = store.getV02CDecision(decisionId);
      if (decision === null) {
        throw new Error(`Decision not found in worker: ${decisionId}`);
      }
      const clockMs = Number(clockMsRaw);
      const res = enqueueDecisionNotification(store, {
        decision,
        now: () => clockMs,
      });
      process.stdout.write(
        `${JSON.stringify({
          created: res.created,
          deduplicated: res.deduplicated,
          notificationId: res.notification.notificationId,
          dedupKey: res.notification.dedupKey,
        })}\n`,
      );
    } finally {
      store.close();
    }
    return;
  }

  if (mode === "hold_write_lock") {
    const [dbPath, releaseAtRaw] = rest;
    if (dbPath === undefined || releaseAtRaw === undefined) {
      throw new Error("Usage: decisionOutboxWorker hold_write_lock <db> <releaseAtEpochMs>");
    }
    const releaseAtMs = Number(releaseAtRaw);
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("PRAGMA busy_timeout = 10000;");
      db.exec("BEGIN IMMEDIATE");
      writeSync(1, `${JSON.stringify({ locked: true, lockedAtMs: Date.now() })}\n`);
      await waitUntil(releaseAtMs);
      db.exec("COMMIT");
      writeSync(1, `${JSON.stringify({ released: true, releasedAtMs: Date.now() })}\n`);
    } finally {
      db.close();
    }
    return;
  }

  if (mode === "transition_status") {
    const [dbPath, notificationId, targetStatus, updatedAt, nextAttemptAtRaw, expectedLeaseOwnerRaw] = rest;
    if (
      dbPath === undefined ||
      notificationId === undefined ||
      targetStatus === undefined ||
      updatedAt === undefined
    ) {
      throw new Error(
        "Usage: decisionOutboxWorker transition_status <db> <notificationId> <sending|retry_scheduled> <updatedAt> [nextAttemptAt] [expectedLeaseOwner]",
      );
    }
    if (targetStatus !== "sending" && targetStatus !== "retry_scheduled") {
      throw new Error(`Unsupported worker targetStatus: ${targetStatus}`);
    }
    const store = new SqliteStateStore({ dbPath, busyTimeoutMs: 10_000 });
    try {
      writeSync(1, `${JSON.stringify({ ready: true })}\n`);
      await waitForGoSignal();
      const invokedAtMs = Date.now();
      try {
        const updated = updateDecisionNotificationStatus(store, {
          notificationId,
          status: targetStatus,
          ...(expectedLeaseOwnerRaw !== undefined && expectedLeaseOwnerRaw !== ""
            ? { expectedLeaseOwner: expectedLeaseOwnerRaw }
            : {}),
          ...(nextAttemptAtRaw !== undefined && nextAttemptAtRaw !== ""
            ? { nextAttemptAt: nextAttemptAtRaw }
            : {}),
          updatedAt,
        });
        writeSync(
          1,
          `${JSON.stringify({
            ok: true,
            status: updated.status,
            invokedAtMs,
            finishedAtMs: Date.now(),
          })}\n`,
        );
      } catch (err: unknown) {
        writeSync(
          1,
          `${JSON.stringify({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
            invokedAtMs,
            finishedAtMs: Date.now(),
          })}\n`,
        );
      }
    } finally {
      store.close();
    }
    return;
  }

  if (mode === "crash_before_commit") {
    const [dbPath, evidenceDir, clockMsRaw] = rest;
    if (dbPath === undefined || evidenceDir === undefined || clockMsRaw === undefined) {
      throw new Error("Usage: decisionOutboxWorker crash_before_commit <db> <evidenceDir> <clockMs>");
    }
    const clock = createManualV02CClock(Number(clockMsRaw));
    await runV02CFourRoleTask({
      evidenceBaseDir: evidenceDir,
      stateDbPath: dbPath,
      scenario: "human_ambiguity",
      clock,
      testHooks: {
        beforeDecisionPauseCommit: () => {
          process.kill(process.pid, "SIGKILL");
        },
      },
    });
    throw new Error("Expected SIGKILL before decision commit.");
  }

  if (mode === "crash_after_commit") {
    const [dbPath, evidenceDir, clockMsRaw] = rest;
    if (dbPath === undefined || evidenceDir === undefined || clockMsRaw === undefined) {
      throw new Error("Usage: decisionOutboxWorker crash_after_commit <db> <evidenceDir> <clockMs>");
    }
    const clock = createManualV02CClock(Number(clockMsRaw));
    const paused = await runV02CFourRoleTask({
      evidenceBaseDir: evidenceDir,
      stateDbPath: dbPath,
      scenario: "human_ambiguity",
      clock,
    });
    writeSync(
      1,
      `${JSON.stringify({
        taskId: paused.taskId,
        decisionId: paused.report?.pendingDecisionId ?? null,
      })}\n`,
    );
    process.kill(process.pid, "SIGKILL");
    return;
  }

  throw new Error(`Unknown decisionOutboxWorker mode: ${String(mode)}`);
}

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
});
