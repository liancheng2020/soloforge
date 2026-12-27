import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  claimNextDecisionNotification,
  DecisionNotificationSenderWorker,
  getDecisionNotification,
  getDecisionNotificationByDecision,
  getDecisionNotificationCommitListenerCount,
  inspectDecisionNotifications,
  listDecisionNotifications,
  LocalMockNotificationAdapter,
  NOTIFICATION_RECOVERY_ERROR_CODE_LEASE_EXPIRED,
  type DecisionNotificationAdapter,
  type DecisionNotificationWorkerCycleResult,
} from "../src/notifications/index.js";
import { SqliteStateStore } from "../src/stateStore.js";
import { V02B_FROZEN_ACCEPTANCE_CRITERIA } from "../src/v02bFixture.js";
import type { V02CDecisionRequestInput } from "../src/v02cTypes.js";
import { V02COrchestrator } from "../src/v02cOrchestrator.js";
import {
  createManualV02CClock,
  resumeV02CFourRoleTask,
  runV02CFourRoleTask,
} from "../src/v02cRunner.js";
import { startWorkbenchServer, WorkbenchError } from "../src/workbench.js";

const SERVER_CHILD_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "v04b232ServerChild.js",
);

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04b232-sched-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function createMinimalWebDist(tmpDir: string): Promise<string> {
  const webDistDir = path.join(tmpDir, "web-dist");
  await mkdir(webDistDir, { recursive: true });
  await writeFile(path.join(webDistDir, "index.html"), "<!doctype html><html><body>SoloForge Test</body></html>", "utf8");
  return webDistDir;
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5_000,
  pollMs = 15,
  label = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${String(timeoutMs)}ms waiting for ${label}.`);
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

async function sleepMs(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

interface ChildExitResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly lines: readonly string[];
  readonly stderr: string;
}

async function runServerChildToExit(args: readonly string[]): Promise<ChildExitResult> {
  return await new Promise<ChildExitResult>((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER_CHILD_PATH, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 15_000,
      killSignal: "SIGTERM",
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
      resolve({ code, signal, lines, stderr });
    });
  });
}

async function spawnCompeteServerChild(args: readonly string[]): Promise<{
  readonly ready: { readonly workerId: string; readonly port: number };
  readonly release: (expectedIds: readonly string[]) => Promise<ChildExitResult>;
  readonly kill: () => void;
}> {
  const child = spawn(process.execPath, [SERVER_CHILD_PATH, "compete_claim", ...args], {
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 30_000,
  });
  let stdout = "";
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const ready = await new Promise<{ readonly workerId: string; readonly port: number }>((resolve, reject) => {
    const onData = (chunk: Buffer): void => {
      stdout += chunk.toString("utf8");
      const nl = stdout.indexOf("\n");
      if (nl >= 0) {
        const firstLine = stdout.slice(0, nl).trim();
        try {
          const parsed = JSON.parse(firstLine) as {
            ready?: boolean;
            workerId?: string;
            port?: number;
          };
          if (parsed.ready === true && typeof parsed.workerId === "string" && typeof parsed.port === "number") {
            child.stdout.off("data", onData);
            resolve({ workerId: parsed.workerId, port: parsed.port });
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
          `Compete child exited before ready (code=${String(code)}, signal=${String(signal)}): ${stderr}`,
        ),
      );
    });
  });
  const donePromise = new Promise<ChildExitResult>((resolve, reject) => {
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      const lines = stdout
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      resolve({ code, signal, lines, stderr });
    });
  });
  return {
    ready,
    release: (expectedIds: readonly string[]): Promise<ChildExitResult> => {
      child.stdin.write(`${JSON.stringify(expectedIds)}\n`);
      child.stdin.end();
      return donePromise;
    },
    kill: (): void => {
      if (!child.killed) {
        child.kill("SIGKILL");
      }
    },
  };
}

async function seedPausedDecisionTask(params: {
  readonly dbPath: string;
  readonly evidenceDir: string;
  readonly workspaceKey: string;
  readonly scenario?: "human_ambiguity" | "human_ambiguity_review";
  readonly clock?: ReturnType<typeof createManualV02CClock>;
}): Promise<{
  readonly taskId: string;
  readonly decisionId: string;
  readonly notificationId: string;
}> {
  const paused = await runV02CFourRoleTask({
    evidenceBaseDir: params.evidenceDir,
    stateDbPath: params.dbPath,
    workspaceKey: params.workspaceKey,
    scenario: params.scenario ?? "human_ambiguity",
    ...(params.clock !== undefined ? { clock: params.clock } : {}),
  });
  const decisionId = paused.report?.pendingDecisionId;
  assert.ok(decisionId, "Seeded task must pause in waiting_decision with a pendingDecisionId.");
  const store = new SqliteStateStore({ dbPath: params.dbPath, readOnly: true });
  try {
    const notif = getDecisionNotificationByDecision(store, decisionId);
    assert.ok(notif, "Seeded decision must atomically enqueue a notification.");
    return {
      taskId: paused.taskId,
      decisionId,
      notificationId: notif.notificationId,
    };
  } finally {
    store.close();
  }
}

async function prepareDecisionRequest(dbPath: string, evidenceDir: string): Promise<V02CDecisionRequestInput> {
  const blockedTask = await runV02CFourRoleTask({
    evidenceBaseDir: evidenceDir,
    stateDbPath: dbPath,
    workspaceKey: "ws-commit-wake",
    scenario: "authority_violation",
  });
  const blockedCand = blockedTask.report?.candidates[0];
  assert.ok(blockedCand, "Blocked fixture task must record a candidate.");
  return {
    taskId: blockedTask.taskId,
    issueKey: "decision:after-commit",
    candidateId: blockedCand.candidateId,
    question: "是否调整当前约束？",
    description: "验证通知仅在事务提交后触发。",
    options: [
      {
        option: "revise_scope",
        label: "调整当前约束",
        impact: "生成新版本。",
        recommended: true,
        requirementChange: {
          reason: "Review revised scope",
          rawRequirementSuffix: " Updated scope",
          frozenRequirementSummary: "Revised scope",
          acceptanceCriteria: V02B_FROZEN_ACCEPTANCE_CRITERIA,
        },
      },
    ],
    recommendedOption: "revise_scope",
    evidenceRefs: [blockedCand.diffPath],
  };
}

describe("V04-B2-3-2 workbench background notification scheduling and bounded finite retry", () => {
  it("recovers expired sending row after real SIGKILL on server restart before claiming, never auto-replays it, and delivers healthy siblings", async () => {
    await withTempDir(async (tmpDir) => {
      const dbPath = path.join(tmpDir, "workbench.sqlite");
      const evidenceDir = path.join(tmpDir, "tasks");
      const webDistDir = await createMinimalWebDist(tmpDir);

      const taskA = await seedPausedDecisionTask({
        dbPath,
        evidenceDir,
        workspaceKey: "ws-restart-a",
        scenario: "human_ambiguity_review",
      });

      // Spawn real server child that receives SIGKILL mid-send.
      const crashed = await runServerChildToExit([
        "crash_mid_send",
        dbPath,
        evidenceDir,
        webDistDir,
        "server-sigkill-a",
        "150",
      ]);
      assert.equal(crashed.signal, "SIGKILL", `Expected SIGKILL, got stderr=${crashed.stderr}`);
      const inFlightLine = crashed.lines.find((line) => line.includes("\"inFlight\":true"));
      assert.ok(inFlightLine !== undefined, "Child server must report in-flight delivery before SIGKILL.");
      const inFlight = JSON.parse(inFlightLine) as {
        notificationId: string;
        dedupKey: string;
        idempotencyKey: string;
        leaseOwner: string;
        leaseExpiresAt: string;
        attemptNumber: number;
      };
      assert.equal(inFlight.notificationId, taskA.notificationId);
      assert.equal(inFlight.attemptNumber, 1);

      // Seed a healthy sibling pending notification before restart.
      const taskB = await seedPausedDecisionTask({
        dbPath,
        evidenceDir,
        workspaceKey: "ws-restart-b",
        scenario: "human_ambiguity",
      });

      // Wait until the crashed child's short lease is definitely expired.
      const waitRemaining = Date.parse(inFlight.leaseExpiresAt) - Date.now() + 40;
      if (waitRemaining > 0) {
        await sleepMs(waitRemaining);
      }

      const adapter = new LocalMockNotificationAdapter({
        adapterId: "mock-restart-server",
        defaultBehavior: { mode: "sent" },
      });
      const handle = await startWorkbenchServer({
        port: 0,
        dbPath,
        evidenceBaseDir: evidenceDir,
        webDistDir,
        quiet: true,
        notifications: {
          adapter,
          workerId: "server-restarted",
          pollIntervalMs: 5_000,
        },
      });
      const observer = new SqliteStateStore({ dbPath, readOnly: true });
      try {
        // Startup recovery ran BEFORE worker started claiming.
        assert.equal(handle.notificationStartupRecovery.recoveredCount, 1);
        assert.equal(handle.notificationStartupRecovery.activeCount, 0);
        assert.equal(handle.notificationStartupRecovery.isolatedCount, 0);
        assert.equal(handle.notificationStartupRecovery.recovered[0]!.notificationId, taskA.notificationId);
        assert.equal(handle.notificationStartupRecovery.recovered[0]!.previousLeaseOwner, inFlight.leaseOwner);
        assert.equal(handle.notifications.startupRecovery.recoveredCount, 1);

        // Wait for healthy sibling B to be delivered.
        await waitForCondition(
          () => getDecisionNotification(observer, taskB.notificationId)?.status === "sent",
          5_000,
          15,
          "healthy sibling delivery after restart",
        );
        await waitForCondition(
          () => handle.notifications.isIdleWaiting,
          2_000,
          15,
          "worker idle after restart delivery",
        );

        // Crashed notification A must stay needs_inspection and must NEVER be auto-replayed.
        const notifA = getDecisionNotification(observer, taskA.notificationId)!;
        assert.equal(notifA.status, "needs_inspection");
        assert.equal(notifA.attemptCount, 1);
        assert.equal(notifA.leaseOwner, null);
        assert.equal(notifA.leaseExpiresAt, null);
        assert.equal(notifA.sentAt, null);
        assert.equal(notifA.externalMessageId, null);
        assert.equal(notifA.lastErrorCode, NOTIFICATION_RECOVERY_ERROR_CODE_LEASE_EXPIRED);

        // Healthy sibling B was sent via local mock.
        const notifB = getDecisionNotification(observer, taskB.notificationId)!;
        assert.equal(notifB.status, "sent");
        assert.equal(notifB.attemptCount, 1);
        assert.match(notifB.externalMessageId ?? "", /^mock:/);
        const delivered = adapter.recordedAttempts[0]?.result;
        assert.ok(delivered?.outcome === "sent");
        assert.equal(delivered.deliverySource, "mock");
        assert.equal(delivered.realDeliveryVerified, false);

        assert.deepEqual(
          adapter.recordedRequests.map((req) => req.notificationId),
          [taskB.notificationId],
        );
        assert.equal(handle.notifications.hasPendingTimer, true);
      } finally {
        observer.close();
        await handle.close();
      }
      assert.equal(getDecisionNotificationCommitListenerCount(dbPath), 0);
    });
  });

  it("preserves active sending lease at startup and wakes automatically when lease_expires_at elapses without idle polling", async () => {
    await withTempDir(async (tmpDir) => {
      const dbPath = path.join(tmpDir, "workbench.sqlite");
      const evidenceDir = path.join(tmpDir, "tasks");
      const webDistDir = await createMinimalWebDist(tmpDir);

      const seeded = await seedPausedDecisionTask({
        dbPath,
        evidenceDir,
        workspaceKey: "ws-active-lease",
      });

      // Simulate another worker actively holding a 180ms lease.
      // Start elapsed lease time at server readiness, independent of CI load.
      const claimTime = Date.now();
      let readyAt: number | undefined;
      const claimStore = new SqliteStateStore({ dbPath });
      let leaseOwner: string;
      try {
        const claim = claimNextDecisionNotification(claimStore, {
          workerId: "other-live-worker",
          now: () => claimTime,
          leaseDurationMs: 180,
        });
        assert.ok(claim.claimed !== null && claim.leaseOwner !== null);
        leaseOwner = claim.leaseOwner;
      } finally {
        claimStore.close();
      }

      const adapter = new LocalMockNotificationAdapter({ defaultBehavior: { mode: "sent" } });
      const handle = await startWorkbenchServer({
        port: 0,
        dbPath,
        evidenceBaseDir: evidenceDir,
        webDistDir,
        quiet: true,
        notifications: {
          adapter,
          workerId: "server-active-lease-watch",
          now: () => readyAt === undefined ? claimTime : claimTime + (Date.now() - readyAt),
          beforeWorkerStart: () => { readyAt = Date.now(); },
          // Huge fallback poll interval proves wake comes from scheduled lease_expires_at timer.
          pollIntervalMs: 30_000,
        },
      });
      const observer = new SqliteStateStore({ dbPath, readOnly: true });
      try {
        assert.equal(handle.notificationStartupRecovery.activeCount, 1);
        assert.equal(handle.notificationStartupRecovery.recoveredCount, 0);
        assert.equal(handle.notificationStartupRecovery.active[0]!.leaseOwner, leaseOwner);

        // Worker should automatically schedule a wake for lease_expires_at and recover once expired.
        await waitForCondition(
          () => getDecisionNotification(observer, seeded.notificationId)?.status === "needs_inspection",
          2_000,
          15,
          "scheduled lease-expiry recovery",
        );
        await waitForCondition(
          () => handle.notifications.isIdleWaiting && handle.notifications.hasPendingTimer,
          2_000,
          15,
          "idle with version monitor after lease recovery",
        );

        const recovered = getDecisionNotification(observer, seeded.notificationId)!;
        assert.equal(recovered.status, "needs_inspection");
        assert.equal(recovered.attemptCount, 1);
        assert.equal(recovered.leaseOwner, null);
        assert.equal(adapter.recordedRequests.length, 0);
      } finally {
        observer.close();
        await handle.close();
      }
    });
  });

  it("wakes a standalone worker only after a same-connection commit and releases its listener across restarts", async () => {
    await withTempDir(async dir => {
      const dbPath = path.join(dir, "worker.sqlite");
      const evidenceDir = path.join(dir, "tasks");
      const request = await prepareDecisionRequest(dbPath, evidenceDir);
      const store = new SqliteStateStore({ dbPath });
      const adapter = new LocalMockNotificationAdapter({ behaviors: [{ mode: "failed", retryable: true }, { mode: "sent" }] });
      let cycles = 0;
      const worker = new DecisionNotificationSenderWorker({
        store, adapter, pollIntervalMs: 30_000, retryDelayMs: 50,
        onCycleComplete: () => { cycles += 1; },
      });
      try {
        worker.start();
        worker.start();
        await waitForCondition(() => worker.isIdleWaiting);
        const orchestrator = new V02COrchestrator(store, evidenceDir);
        const beforeRollback = cycles;
        assert.throws(() => orchestrator.requestDecision({
          ...request,
          beforeCommitHook: () => {
            assert.equal(listDecisionNotifications(store).length, 1);
            throw new Error("rollback same connection");
          },
        }), /rollback same connection/);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(cycles, beforeRollback);
        assert.equal(listDecisionNotifications(store).length, 0);
        assert.equal(adapter.recordedRequests.length, 0);

        assert.equal(orchestrator.requestDecision(request).ok, true);
        await waitForCondition(() => listDecisionNotifications(store)[0]?.status === "sent", 3_000, 15, "same-connection automatic retry");
        assert.equal(adapter.recordedRequests.length, 2);
        assert.equal(new Set(adapter.recordedRequests.map(r => r.idempotencyKey)).size, 1);
        assert.equal(getDecisionNotificationCommitListenerCount(store), 1);
        assert.equal((await worker.stop()).stopped, true);
        assert.equal(getDecisionNotificationCommitListenerCount(store), 0);
        assert.equal(worker.hasPendingTimer, false);
        worker.start();
        await waitForCondition(() => worker.isIdleWaiting);
        assert.equal(getDecisionNotificationCommitListenerCount(store), 1);
        assert.equal(adapter.recordedRequests.length, 2);
      } finally {
        await worker.stop();
        store.close();
      }
      assert.throws(() => worker.start(), /already closed/);
      assert.equal(getDecisionNotificationCommitListenerCount(dbPath), 0);
      assert.equal(worker.hasPendingTimer, false);
      assert.equal(worker.isRunning, false);
    });
  });

  it("replans a sleeping standalone worker after runOnce persists an earlier retry without another enqueue", async () => {
    await withTempDir(async dir => {
      const dbPath = path.join(dir, "worker.sqlite");
      const clock = createManualV02CClock(1_900_000_000_000);
      const row = await seedPausedDecisionTask({ dbPath, evidenceDir: path.join(dir, "tasks"), workspaceKey: "replan", clock });
      const store = new SqliteStateStore({ dbPath });
      const adapter = new LocalMockNotificationAdapter({
        behaviors: [{ mode: "failed", retryable: true }, { mode: "failed", retryable: true }, { mode: "sent" }],
      });
      const worker = new DecisionNotificationSenderWorker({
        store, adapter, now: clock.now, pollIntervalMs: 30_000, retryDelayMs: 50, retryBackoffFactor: 1,
      });
      const read = () => getDecisionNotification(store, row.notificationId);
      try {
        const initial = new DecisionNotificationSenderWorker({ store, adapter, now: clock.now, retryDelayMs: 30_000 });
        assert.equal((await initial.runOnce()).retryScheduledCount, 1);
        assert.equal(read()?.nextAttemptAt, new Date(clock.now() + 30_000).toISOString());
        worker.start();
        await waitForCondition(() => worker.isIdleWaiting);
        // Advance only the trusted clock. The original 30s wall timer must be replaced.
        clock.advance(30_000);
        assert.equal((await worker.runOnce({ maxBatchSize: 1 })).retryScheduledCount, 1);
        assert.equal(read()?.nextAttemptAt, new Date(clock.now() + 50).toISOString());
        await waitForCondition(() => worker.isIdleWaiting);
        assert.equal(adapter.recordedRequests.length, 2);
        clock.advance(50);
        await waitForCondition(() => read()?.status === "sent", 3_000, 15, "replanned retry");
        assert.equal(adapter.recordedRequests.length, 3);
        assert.equal(new Set(adapter.recordedRequests.map(r => r.idempotencyKey)).size, 1);
      } finally {
        await worker.stop();
        store.close();
      }
    });
  });

  it("wakes strictly after transaction commit (never on rollback), coalesces repeated wakes without re-entry, and avoids idle busy-spinning", async () => {
    await withTempDir(async (tmpDir) => {
      const dbPath = path.join(tmpDir, "workbench.sqlite");
      const evidenceDir = path.join(tmpDir, "tasks");
      const webDistDir = await createMinimalWebDist(tmpDir);

      let activeCalls = 0;
      let maxConcurrentCalls = 0;
      let releaseFirstSend!: () => void;
      const releaseFirstSendGate = new Promise<void>(resolve => { releaseFirstSend = resolve; });
      let firstSendEnteredResolve: (() => void) | null = null;
      const firstSendEntered = new Promise<void>((resolve) => {
        firstSendEnteredResolve = resolve;
      });

      const adapter = new LocalMockNotificationAdapter({
        adapterId: "mock-coalesce",
        defaultBehavior: {
          mode: "custom",
          handler: async (request) => {
            activeCalls += 1;
            maxConcurrentCalls = Math.max(maxConcurrentCalls, activeCalls);
            try {
              if (adapter.recordedRequests.length === 1) {
                firstSendEnteredResolve?.();
                await releaseFirstSendGate;
              }
              return {
                outcome: "sent",
                deliverySource: "mock",
                realDeliveryVerified: false,
                externalMessageId: `mock:coalesce:${request.notificationId}`,
              };
            } finally {
              activeCalls -= 1;
            }
          },
        },
      });

      let cycleCount = 0;
      const handle = await startWorkbenchServer({
        port: 0,
        dbPath,
        evidenceBaseDir: evidenceDir,
        webDistDir,
        quiet: true,
        notifications: {
          adapter,
          workerId: "server-coalesce",
          pollIntervalMs: 30_000,
          onCycleComplete: () => {
            cycleCount += 1;
          },
        },
      });
      const observer = new SqliteStateStore({ dbPath, readOnly: true });
      try {
        assert.equal(getDecisionNotificationCommitListenerCount(dbPath), 1);
        await waitForCondition(() => handle.notifications.isIdleWaiting, 2_000, 15, "initial idle");
        assert.equal(handle.notifications.hasPendingTimer, true, "Keep the cross-process version check active.");
        const cyclesBeforeRollback = cycleCount;

        // Rolled-back decision transaction (where enqueueDecisionNotification ran before rollback)
        // must discard the after-commit wake callback and leave zero persisted notifications.
        const request = await prepareDecisionRequest(dbPath, evidenceDir);
        const rollbackStore = new SqliteStateStore({ dbPath });
        try {
          const rollbackOrch = new V02COrchestrator(rollbackStore, evidenceDir);
          let reachedCommit = false;
          assert.throws(() => {
            rollbackOrch.requestDecision({
              ...request,
              beforeCommitHook: () => {
                reachedCommit = true;
                assert.equal(listDecisionNotifications(rollbackStore).length, 1);
                assert.equal(listDecisionNotifications(observer).length, 0);
                throw new Error("Simulated decision pause commit rollback");
              },
            });
          }, /Simulated decision pause commit rollback/);
          assert.equal(reachedCommit, true);
        } finally {
          rollbackStore.close();
        }
        await sleepMs(60);
        assert.equal(listDecisionNotifications(observer).length, 0);
        assert.equal(cycleCount, cyclesBeforeRollback, "Rolled-back enqueue must NOT wake the notification worker.");
        assert.equal(adapter.recordedRequests.length, 0);

        // Commit Task 1 via normal V02C runner on same dbPath -> post-commit listener wakes server automatically.
        const task1 = await seedPausedDecisionTask({
          dbPath,
          evidenceDir,
          workspaceKey: "ws-wake-1",
        });
        await firstSendEntered;

        // Spam repeated wakes while Task 1 is in-flight AND commit Task 2 mid-flight.
        for (let i = 0; i < 20; i += 1) {
          handle.notifications.wake();
        }
        const task2 = await seedPausedDecisionTask({
          dbPath,
          evidenceDir,
          workspaceKey: "ws-wake-2",
        });
        for (let i = 0; i < 10; i += 1) {
          handle.notifications.wake();
        }
        assert.equal(maxConcurrentCalls, 1, "Repeated wakes must never cause re-entrant adapter calls.");

        // Release Task 1 -> coalesced wake must immediately consume Task 2 without dropping wake.
        releaseFirstSend();
        await waitForCondition(
          () =>
            getDecisionNotification(observer, task1.notificationId)?.status === "sent" &&
            getDecisionNotification(observer, task2.notificationId)?.status === "sent",
          5_000,
          15,
          "both committed notifications delivered",
        );
        await waitForCondition(
          () => handle.notifications.isIdleWaiting && handle.notifications.hasPendingTimer,
          2_000,
          15,
          "worker idle with version monitor after coalesced batch",
        );

        assert.equal(maxConcurrentCalls, 1);
        assert.equal(adapter.recordedRequests.length, 2);
        assert.equal(getDecisionNotification(observer, task1.notificationId)?.attemptCount, 1);
        assert.equal(getDecisionNotification(observer, task2.notificationId)?.attemptCount, 1);
      } finally {
        releaseFirstSend();
        observer.close();
        await handle.close();
      }
      assert.equal(getDecisionNotificationCommitListenerCount(dbPath), 0);
    });
  });

  it("executes bounded retry with persisted exponential backoff, preserves idempotency key, and respects max_attempts, non-retryable failure, timeout/ambiguous, and decision deadline", async () => {
    await withTempDir(async (tmpDir) => {
      const dbPath = path.join(tmpDir, "workbench.sqlite");
      const evidenceDir = path.join(tmpDir, "tasks");
      const webDistDir = await createMinimalWebDist(tmpDir);

      // Part A: exponential backoff retry (attempt 1 fail -> 60ms -> attempt 2 fail -> 120ms -> attempt 3 sent)
      const taskRetryOk = await seedPausedDecisionTask({
        dbPath,
        evidenceDir,
        workspaceKey: "ws-retry-ok",
      });
      const scheduledDelays: number[] = [];
      const observer = new SqliteStateStore({ dbPath, readOnly: true });
      const retryAdapter = new LocalMockNotificationAdapter({
        adapterId: "mock-retry-backoff",
        behaviors: [
          { mode: "failed", retryable: true, errorCode: "rate_limited", errorSummary: "429 rate limited" },
          { mode: "failed", retryable: true, errorCode: "service_busy", errorSummary: "503 service busy" },
          { mode: "sent" },
        ],
      });
      const cycles: DecisionNotificationWorkerCycleResult[] = [];
      const handleA = await startWorkbenchServer({
        port: 0,
        dbPath,
        evidenceBaseDir: evidenceDir,
        webDistDir,
        quiet: true,
        notifications: {
          adapter: retryAdapter,
          workerId: "server-retry-backoff",
          retryDelayMs: 60,
          retryBackoffFactor: 2,
          maxRetryDelayMs: 500,
          pollIntervalMs: 30_000,
          onCycleComplete: (cycle) => {
            cycles.push(cycle);
            const current = getDecisionNotification(observer, taskRetryOk.notificationId);
            if (current?.status === "retry_scheduled" && current.nextAttemptAt !== null && current.lastAttemptAt !== null) {
              scheduledDelays.push(Date.parse(current.nextAttemptAt) - Date.parse(current.lastAttemptAt));
            }
          },
        },
      });
      try {
        await waitForCondition(
          () => getDecisionNotification(observer, taskRetryOk.notificationId)?.status === "sent",
          5_000,
          15,
          "exponential backoff retry to succeed",
        );
        await waitForCondition(
          () => handleA.notifications.isIdleWaiting && handleA.notifications.hasPendingTimer,
          2_000,
          15,
          "idle after backoff retry success",
        );
        const finalOk = getDecisionNotification(observer, taskRetryOk.notificationId)!;
        assert.equal(finalOk.status, "sent");
        assert.equal(finalOk.attemptCount, 3);
        assert.equal(finalOk.nextAttemptAt, null);
        const audit = cycles.flatMap(cycle => cycle.attempts);
        assert.equal(audit.length, 3);
        assert.ok(audit.every(attempt => attempt.deliverySource === "mock" && !attempt.realDeliveryVerified));
        assert.match(finalOk.externalMessageId ?? "", /^mock:/);

        assert.equal(retryAdapter.recordedRequests.length, 3);
        const keys = retryAdapter.recordedRequests.map((req) => req.idempotencyKey);
        assert.equal(new Set(keys).size, 1, "All retry attempts must preserve the exact same idempotencyKey.");
        assert.deepEqual(
          retryAdapter.recordedRequests.map((req) => req.attemptNumber),
          [1, 2, 3],
        );
        assert.ok(scheduledDelays.length >= 2, `Expected at least 2 retry schedules, got ${String(scheduledDelays.length)}`);
        assert.ok(
          scheduledDelays[1]! >= scheduledDelays[0]!,
          `Second retry delay (${String(scheduledDelays[1])}) should grow with backoff over first (${String(scheduledDelays[0])}).`,
        );
        assert.ok(cycles.length >= 3);
      } finally {
        await handleA.close();
      }

      // Part B: max_attempts exhaustion, non-retryable failure, timeout -> needs_inspection, ambiguous -> needs_inspection
      const taskCap = await seedPausedDecisionTask({ dbPath, evidenceDir, workspaceKey: "ws-cap" });
      const taskNonRetry = await seedPausedDecisionTask({ dbPath, evidenceDir, workspaceKey: "ws-nonretry" });
      const taskTimeout = await seedPausedDecisionTask({ dbPath, evidenceDir, workspaceKey: "ws-timeout" });
      const taskAmbiguous = await seedPausedDecisionTask({ dbPath, evidenceDir, workspaceKey: "ws-ambig" });

      // Lower max_attempts on taskCap to 2 to verify bounded attempt cap.
      const rawDb = new DatabaseSync(dbPath);
      try {
        rawDb
          .prepare("UPDATE decision_notifications SET max_attempts = 2 WHERE notification_id = ?")
          .run(taskCap.notificationId);
      } finally {
        rawDb.close();
      }

      const matrixAdapter = new LocalMockNotificationAdapter({
        adapterId: "mock-retry-matrix",
        defaultBehavior: {
          mode: "custom",
          handler: async (request, context) => {
            if (request.notificationId === taskCap.notificationId) {
              return {
                outcome: "failed",
                deliverySource: "mock",
                retryable: true,
                errorCode: "transient_err",
                errorSummary: "temporary failure",
              };
            }
            if (request.notificationId === taskNonRetry.notificationId) {
              return {
                outcome: "failed",
                deliverySource: "mock",
                retryable: false,
                errorCode: "bad_recipient",
                errorSummary: "permanent error",
              };
            }
            if (request.notificationId === taskTimeout.notificationId) {
              await new Promise<void>((resolve) => {
                if (context.signal.aborted) {
                  resolve();
                  return;
                }
                context.signal.addEventListener("abort", () => resolve(), { once: true });
              });
              return {
                outcome: "timeout",
                deliverySource: "mock",
                errorCode: "adapter_timeout",
                errorSummary: "timed out",
              };
            }
            return {
              outcome: "ambiguous",
              deliverySource: "mock",
              errorCode: "upstream_unknown",
              errorSummary: "ambiguous response",
            };
          },
        },
      });

      const handleB = await startWorkbenchServer({
        port: 0,
        dbPath,
        evidenceBaseDir: evidenceDir,
        webDistDir,
        quiet: true,
        notifications: {
          adapter: matrixAdapter,
          workerId: "server-retry-matrix",
          retryDelayMs: 40,
          retryBackoffFactor: 1,
          sendTimeoutMs: 60,
          pollIntervalMs: 30_000,
        },
      });
      try {
        await waitForCondition(
          () =>
            getDecisionNotification(observer, taskCap.notificationId)?.status === "failed" &&
            getDecisionNotification(observer, taskNonRetry.notificationId)?.status === "failed" &&
            getDecisionNotification(observer, taskTimeout.notificationId)?.status === "needs_inspection" &&
            getDecisionNotification(observer, taskAmbiguous.notificationId)?.status === "needs_inspection",
          5_000,
          15,
          "all four failure modes settled",
        );
        await waitForCondition(
          () => handleB.notifications.isIdleWaiting && handleB.notifications.hasPendingTimer,
          2_000,
          15,
          "idle after failure matrix",
        );
        const callCountAtSettle = matrixAdapter.recordedRequests.length;
        await sleepMs(120);
        assert.equal(matrixAdapter.recordedRequests.length, callCountAtSettle, "Must never retry terminal/needs_inspection rows.");

        const capRow = getDecisionNotification(observer, taskCap.notificationId)!;
        assert.equal(capRow.status, "failed");
        assert.equal(capRow.attemptCount, 2);
        assert.equal(capRow.nextAttemptAt, null);

        const nonRetryRow = getDecisionNotification(observer, taskNonRetry.notificationId)!;
        assert.equal(nonRetryRow.status, "failed");
        assert.equal(nonRetryRow.attemptCount, 1);
        assert.equal(nonRetryRow.nextAttemptAt, null);

        const timeoutRow = getDecisionNotification(observer, taskTimeout.notificationId)!;
        assert.equal(timeoutRow.status, "needs_inspection");
        assert.equal(timeoutRow.attemptCount, 1);
        assert.equal(timeoutRow.nextAttemptAt, null);

        const ambigRow = getDecisionNotification(observer, taskAmbiguous.notificationId)!;
        assert.equal(ambigRow.status, "needs_inspection");
        assert.equal(ambigRow.attemptCount, 1);
        assert.equal(ambigRow.nextAttemptAt, null);
      } finally {
        await handleB.close();
      }

      // Part C: decision deadline prevents scheduling retry at or after payload.expiresAt
      const clock = createManualV02CClock(1_900_000_000_000);
      const deadlineDbPath = path.join(tmpDir, "deadline.sqlite");
      const deadlineTask = await seedPausedDecisionTask({
        dbPath: deadlineDbPath,
        evidenceDir: path.join(tmpDir, "deadline-tasks"),
        workspaceKey: "ws-deadline",
        clock,
      });
      const deadlineObserver = new SqliteStateStore({ dbPath: deadlineDbPath, readOnly: true });
      try {
        const initialNotif = getDecisionNotification(deadlineObserver, deadlineTask.notificationId)!;
        const expiresMs = Date.parse(initialNotif.payload.expiresAt);
        // Advance manual clock to 150ms before original deadline; retryDelayMs=500 exceeds deadline.
        clock.advance(expiresMs - clock.now() - 150);
        const deadlineAdapter = new LocalMockNotificationAdapter({
          adapterId: "mock-deadline",
          behaviors: [
            { mode: "failed", retryable: true, errorCode: "rate_limited", errorSummary: "429 near deadline" },
          ],
        });
        const handleC = await startWorkbenchServer({
          port: 0,
          dbPath: deadlineDbPath,
          evidenceBaseDir: path.join(tmpDir, "deadline-tasks"),
          webDistDir,
          quiet: true,
          notifications: {
            adapter: deadlineAdapter,
            workerId: "server-deadline",
            retryDelayMs: 500,
            now: () => clock.now(),
          },
        });
        try {
          await waitForCondition(
            () => getDecisionNotification(deadlineObserver, deadlineTask.notificationId)?.status === "failed",
            5_000,
            15,
            "deadline-capped retry to fail permanently",
          );
          const afterDeadlineFail = getDecisionNotification(deadlineObserver, deadlineTask.notificationId)!;
          assert.equal(afterDeadlineFail.status, "failed");
          assert.equal(afterDeadlineFail.attemptCount, 1);
          assert.equal(afterDeadlineFail.nextAttemptAt, null);
          assert.equal(deadlineAdapter.recordedRequests.length, 1);
        } finally {
          await handleC.close();
        }
      } finally {
        deadlineObserver.close();
        observer.close();
      }
    });
  });

  it("invalidates scheduled retries on local decision/cancellation, isolates corrupted rows without busy-spinning, and never blocks local adjudication", async () => {
    await withTempDir(async (tmpDir) => {
      const dbPath = path.join(tmpDir, "workbench.sqlite");
      const evidenceDir = path.join(tmpDir, "tasks");
      const webDistDir = await createMinimalWebDist(tmpDir);

      const taskResolve = await seedPausedDecisionTask({
        dbPath,
        evidenceDir,
        workspaceKey: "ws-resolve",
        scenario: "human_ambiguity_review",
      });
      const taskCancel = await seedPausedDecisionTask({
        dbPath,
        evidenceDir,
        workspaceKey: "ws-cancel",
        scenario: "human_ambiguity",
      });
      const taskCorrupt = await seedPausedDecisionTask({
        dbPath,
        evidenceDir,
        workspaceKey: "ws-corrupt",
        scenario: "human_ambiguity",
      });
      const taskHealthy = await seedPausedDecisionTask({
        dbPath,
        evidenceDir,
        workspaceKey: "ws-healthy",
        scenario: "human_ambiguity",
      });

      // Corrupt taskCorrupt's notification row (bad sha256 + oversized 64-bit attempt_count).
      const rawDb = new DatabaseSync(dbPath);
      try {
        rawDb
          .prepare(
            "UPDATE decision_notifications SET payload_sha256 = '0000000000000000000000000000000000000000000000000000000000000000', attempt_count = 9223372036854775807 WHERE notification_id = ?",
          )
          .run(taskCorrupt.notificationId);
      } finally {
        rawDb.close();
      }

      const adapter = new LocalMockNotificationAdapter({
        adapterId: "mock-isolation",
        defaultBehavior: {
          mode: "custom",
          handler: async (request) => {
            if (
              request.notificationId === taskResolve.notificationId ||
              request.notificationId === taskCancel.notificationId
            ) {
              return {
                outcome: "failed",
                deliverySource: "mock",
                retryable: true,
                errorCode: "temp_unavailable",
                errorSummary: "retry later",
              };
            }
            return {
              outcome: "sent",
              deliverySource: "mock",
              realDeliveryVerified: false,
              externalMessageId: `mock:healthy:${request.notificationId}`,
            };
          },
        },
      });

      const errors: unknown[] = [];
      const handle = await startWorkbenchServer({
        port: 0,
        dbPath,
        evidenceBaseDir: evidenceDir,
        webDistDir,
        quiet: true,
        notifications: {
          adapter,
          workerId: "server-isolation",
          retryDelayMs: 60_000,
          pollIntervalMs: 30_000,
          onError: (err) => errors.push(err),
        },
      });
      const rwStore = new SqliteStateStore({ dbPath });
      try {
        await waitForCondition(
          () =>
            getDecisionNotification(rwStore, taskHealthy.notificationId)?.status === "sent" &&
            getDecisionNotification(rwStore, taskResolve.notificationId)?.status === "retry_scheduled" &&
            getDecisionNotification(rwStore, taskCancel.notificationId)?.status === "retry_scheduled",
          5_000,
          15,
          "healthy sent and two retry_scheduled",
        );
        assert.equal(errors.length, 0);

        // Corrupted row is isolated cleanly.
        const inspected = inspectDecisionNotifications(rwStore, { taskId: taskCorrupt.taskId });
        assert.equal(inspected.corrupted.length, 1);

        // Locally resolve taskResolve and cancel taskCancel while their notifications are retry_scheduled.
        const orch = new V02COrchestrator(rwStore, evidenceDir);
        const decided = orch.decide({
          taskId: taskResolve.taskId,
          decisionId: taskResolve.decisionId,
          option: "keep_current_requirement",
          note: "Local adjudication succeeds despite retry_scheduled notification",
        });
        assert.equal(decided.accepted, true);
        assert.equal(getDecisionNotification(rwStore, taskResolve.notificationId)?.status, "invalidated");
        assert.equal(
          getDecisionNotification(rwStore, taskResolve.notificationId)?.invalidationReason,
          "decision_resolved",
        );

        const cancelled = orch.cancelTask(taskCancel.taskId, "Cancelled by operator");
        assert.equal(cancelled.task?.status, "cancelled");
        assert.equal(getDecisionNotification(rwStore, taskCancel.notificationId)?.status, "invalidated");
        assert.equal(
          getDecisionNotification(rwStore, taskCancel.notificationId)?.invalidationReason,
          "decision_cancelled",
        );

        // Local adjudication on taskCorrupt also stays completely unblocked despite corrupted notification row.
        const decidedCorrupt = orch.decide({
          taskId: taskCorrupt.taskId,
          decisionId: taskCorrupt.decisionId,
          option: "keep_current_requirement",
          note: "Corrupted notification must never block local adjudication",
        });
        assert.equal(decidedCorrupt.accepted, true);

        // Wake worker once -> only corrupted row remains non-terminal, so only the version monitor remains active.
        handle.notifications.wake();
        await waitForCondition(
          () => handle.notifications.isIdleWaiting && handle.notifications.hasPendingTimer,
          2_000,
          15,
          "idle with version monitor despite isolated corrupted row",
        );
        assert.equal(errors.length, 0);
      } finally {
        rwStore.close();
        await handle.close();
      }

      // Resuming locally adjudicated task succeeds cleanly.
      const resumed = await resumeV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        taskId: taskResolve.taskId,
      });
      assert.equal(resumed.report?.status, "passed");
    });
  });

  it("coordinates concurrent claiming across two real workbench server processes with zero duplicate sends", async () => {
    await withTempDir(async (tmpDir) => {
      const dbPath = path.join(tmpDir, "workbench.sqlite");
      const evidenceDir = path.join(tmpDir, "tasks");
      const webDistDir = await createMinimalWebDist(tmpDir);

      // Initialize DB schema before starting both child servers.
      const initStore = new SqliteStateStore({ dbPath });
      initStore.close();

      const childA = await spawnCompeteServerChild([dbPath, evidenceDir, webDistDir, "proc-server-a"]);
      const childB = await spawnCompeteServerChild([dbPath, evidenceDir, webDistDir, "proc-server-b"]);
      try {
        assert.notEqual(childA.ready.port, childB.ready.port);
        // Seed 6 notifications while both child servers watch for external commits.
        const expectedIds: string[] = [];
        for (let i = 0; i < 6; i += 1) {
          const seeded = await seedPausedDecisionTask({
            dbPath,
            evidenceDir,
            workspaceKey: `ws-compete-${String(i)}`,
          });
          expectedIds.push(seeded.notificationId);
        }

        // Give both observers the expected IDs without waking either worker.
        const [resA, resB] = await Promise.all([
          childA.release(expectedIds),
          childB.release(expectedIds),
        ]);
        assert.equal(resA.code, 0, `Child A failed: ${resA.stderr}`);
        assert.equal(resB.code, 0, `Child B failed: ${resB.stderr}`);

        const doneA = JSON.parse(resA.lines.at(-1)!) as {
          done: boolean;
          workerId: string;
          sentNotificationIds: string[];
          idempotencyKeys: string[];
        };
        const doneB = JSON.parse(resB.lines.at(-1)!) as {
          done: boolean;
          workerId: string;
          sentNotificationIds: string[];
          idempotencyKeys: string[];
        };
        assert.equal(doneA.done, true);
        assert.equal(doneB.done, true);

        const combined = [...doneA.sentNotificationIds, ...doneB.sentNotificationIds];
        assert.equal(combined.length, expectedIds.length, "Total deliveries across both processes must equal N (no duplicates).");
        assert.deepEqual([...combined].sort(), [...expectedIds].sort());
        assert.equal(new Set(combined).size, expectedIds.length);

        const verifyStore = new SqliteStateStore({ dbPath, readOnly: true });
        try {
          for (const id of expectedIds) {
            const row = getDecisionNotification(verifyStore, id)!;
            assert.equal(row.status, "sent");
            assert.equal(row.attemptCount, 1);
            assert.match(row.externalMessageId ?? "", /^mock:proc-server-[ab]:/);
          }
        } finally {
          verifyStore.close();
        }
      } finally {
        childA.kill();
        childB.kill();
      }
    });
  });

  it("cleans up listeners, timers, HTTP server, and stores on startup failures (port in use, non-mock adapter, invalid config, beforeWorkerStart error)", async () => {
    await withTempDir(async (tmpDir) => {
      const dbPath = path.join(tmpDir, "workbench.sqlite");
      const evidenceDir = path.join(tmpDir, "tasks");
      const webDistDir = await createMinimalWebDist(tmpDir);

      // 1. Reject non-mock adapter
      const fakeRealAdapter: DecisionNotificationAdapter = {
        adapterId: "real_feishu_blocked",
        deliverySource: "real",
        supportedChannels: ["feishu"],
        send: async () => ({
          outcome: "sent",
          deliverySource: "real",
          realDeliveryVerified: true,
          externalMessageId: "feishu:blocked",
        }),
      };
      await assert.rejects(
        async () =>
          await startWorkbenchServer({
            port: 0,
            dbPath,
            evidenceBaseDir: evidenceDir,
            webDistDir,
            quiet: true,
            notifications: { adapter: fakeRealAdapter },
          }),
        (err: unknown) => err instanceof WorkbenchError && err.code === "notification_mock_adapter_required",
      );
      assert.equal(getDecisionNotificationCommitListenerCount(dbPath), 0);

      // 2. Reject invalid stopTimeoutMs
      await assert.rejects(
        async () =>
          await startWorkbenchServer({
            port: 0,
            dbPath,
            evidenceBaseDir: evidenceDir,
            webDistDir,
            quiet: true,
            notifications: { stopTimeoutMs: -5 },
          }),
        (err: unknown) => err instanceof WorkbenchError && err.code === "invalid_notification_config",
      );
      assert.equal(getDecisionNotificationCommitListenerCount(dbPath), 0);

      // 3. Port already in use -> cleans up stores and leaks zero commit listeners
      const blocker = http.createServer((_req, res) => res.end("busy"));
      const occupiedPort = await new Promise<number>((resolve, reject) => {
        blocker.once("error", reject);
        blocker.listen(0, "127.0.0.1", () => {
          const addr = blocker.address();
          if (addr === null || typeof addr === "string") {
            reject(new Error("Unexpected address"));
            return;
          }
          resolve(addr.port);
        });
      });
      try {
        await assert.rejects(
          async () =>
            await startWorkbenchServer({
              port: occupiedPort,
              dbPath,
              evidenceBaseDir: evidenceDir,
              webDistDir,
              quiet: true,
            }),
          (err: unknown) => err instanceof WorkbenchError && err.code === "port_in_use",
        );
        assert.equal(getDecisionNotificationCommitListenerCount(dbPath), 0);
      } finally {
        await new Promise<void>((resolve) => blocker.close(() => resolve()));
      }

      // 4. beforeWorkerStart throws -> HTTP port, stores, and listeners are all cleaned up
      await assert.rejects(
        async () =>
          await startWorkbenchServer({
            port: 0,
            dbPath,
            evidenceBaseDir: evidenceDir,
            webDistDir,
            quiet: true,
            notifications: {
              beforeWorkerStart: () => {
                throw new Error("Injected startup failure before worker start");
              },
            },
          }),
        /Injected startup failure before worker start/,
      );
      assert.equal(getDecisionNotificationCommitListenerCount(dbPath), 0);

      // Subsequent clean start succeeds on the same DB.
      const healthy = await startWorkbenchServer({
        port: 0,
        dbPath,
        evidenceBaseDir: evidenceDir,
        webDistDir,
        quiet: true,
      });
      try {
        assert.equal(healthy.notifications.isRunning, true);
        assert.equal(getDecisionNotificationCommitListenerCount(dbPath), 1);
      } finally {
        await healthy.close();
      }
      assert.equal(getDecisionNotificationCommitListenerCount(dbPath), 0);
    });
  });

  it("stops gracefully during in-flight delivery (draining writeback, refusing new claims) and aborts+drains cleanly on shutdown timeout", async () => {
    await withTempDir(async (tmpDir) => {
      const dbPath = path.join(tmpDir, "graceful.sqlite");
      const evidenceDir = path.join(tmpDir, "graceful-tasks");
      const webDistDir = await createMinimalWebDist(tmpDir);

      const task1 = await seedPausedDecisionTask({ dbPath, evidenceDir, workspaceKey: "ws-close-1" });
      const task2 = await seedPausedDecisionTask({ dbPath, evidenceDir, workspaceKey: "ws-close-2" });

      let firstEnteredResolve: (() => void) | null = null;
      const firstEntered = new Promise<void>((resolve) => {
        firstEnteredResolve = resolve;
      });
      let releaseFirst!: () => void;
      const releaseFirstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
      const gracefulErrors: unknown[] = [];
      const gracefulAdapter = new LocalMockNotificationAdapter({
        adapterId: "mock-graceful-close",
        defaultBehavior: {
          mode: "custom",
          handler: async (request) => {
            firstEnteredResolve?.();
            await releaseFirstGate;
            return {
              outcome: "sent",
              deliverySource: "mock",
              realDeliveryVerified: false,
              externalMessageId: `mock:graceful:${request.notificationId}`,
            };
          },
        },
      });

      const handleGraceful = await startWorkbenchServer({
        port: 0,
        dbPath,
        evidenceBaseDir: evidenceDir,
        webDistDir,
        quiet: true,
        notifications: {
          adapter: gracefulAdapter,
          workerId: "server-graceful-close",
          stopTimeoutMs: 2_000,
          onError: (err) => gracefulErrors.push(err),
        },
      });
      await firstEntered;
      const closePromise = handleGraceful.close();
      // Commit listener is removed immediately on close initiation.
      assert.equal(getDecisionNotificationCommitListenerCount(dbPath), 0);
      await sleepMs(40);
      releaseFirst();
      await closePromise;
      // Idempotent repeat close.
      await handleGraceful.close();

      assert.equal(handleGraceful.notifications.isRunning, false);
      assert.equal(handleGraceful.notifications.hasPendingTimer, false);
      assert.equal(gracefulErrors.length, 0);
      assert.equal(gracefulAdapter.recordedRequests.length, 1, "Must stop claiming new notifications during shutdown.");

      const readGraceful = new SqliteStateStore({ dbPath, readOnly: true });
      try {
        const n1 = getDecisionNotification(readGraceful, task1.notificationId)!;
        const n2 = getDecisionNotification(readGraceful, task2.notificationId)!;
        const statuses = [n1.status, n2.status].sort();
        assert.deepEqual(statuses, ["pending", "sent"], "In-flight notification must finish writeback while queued sibling stays pending.");
      } finally {
        readGraceful.close();
      }

      // Part B: Timeout shutdown aborts hanging adapter and drains needs_inspection writeback before closing SQLite.
      const timeoutDbPath = path.join(tmpDir, "timeout-close.sqlite");
      const timeoutEvidenceDir = path.join(tmpDir, "timeout-tasks");
      const taskHang = await seedPausedDecisionTask({
        dbPath: timeoutDbPath,
        evidenceDir: timeoutEvidenceDir,
        workspaceKey: "ws-hang-close",
      });
      let hangEnteredResolve: (() => void) | null = null;
      const hangEntered = new Promise<void>((resolve) => {
        hangEnteredResolve = resolve;
      });
      const timeoutErrors: unknown[] = [];
      const hangAdapter = new LocalMockNotificationAdapter({
        adapterId: "mock-timeout-close",
        defaultBehavior: { mode: "timeout", hangUntilAbort: true },
        onSendStart: () => {
          hangEnteredResolve?.();
        },
      });
      const handleTimeout = await startWorkbenchServer({
        port: 0,
        dbPath: timeoutDbPath,
        evidenceBaseDir: timeoutEvidenceDir,
        webDistDir,
        quiet: true,
        notifications: {
          adapter: hangAdapter,
          workerId: "server-timeout-close",
          sendTimeoutMs: 10_000,
          stopTimeoutMs: 80,
          abortDrainTimeoutMs: 1_000,
          onError: (err) => timeoutErrors.push(err),
        },
      });
      await hangEntered;
      await handleTimeout.close();
      assert.equal(getDecisionNotificationCommitListenerCount(timeoutDbPath), 0);
      assert.equal(handleTimeout.notifications.isRunning, false);
      assert.equal(handleTimeout.notifications.hasPendingTimer, false);
      assert.equal(timeoutErrors.length, 0, "Aborted writeback must drain cleanly before SQLite closes.");

      const readTimeout = new SqliteStateStore({ dbPath: timeoutDbPath, readOnly: true });
      try {
        const row = getDecisionNotification(readTimeout, taskHang.notificationId)!;
        assert.equal(row.status, "needs_inspection");
        assert.equal(row.attemptCount, 1);
        assert.equal(row.leaseOwner, null);
      } finally {
        readTimeout.close();
      }
    });
  });

  it("only retries intact, due plans across restart and isolates damaged rows without spinning", async () => {
    await withTempDir(async dir => {
      const dbPath = path.join(dir, "workbench.sqlite");
      const evidenceDir = path.join(dir, "tasks");
      const options = { port: 0, dbPath, evidenceBaseDir: evidenceDir, quiet: true };
      const clock = createManualV02CClock(1_900_000_000_000);
      const changes = [
        "attempt_count=1", "max_attempts=6", "next_attempt_at=NULL",
        "next_attempt_at=last_attempt_at", "attempt_binding=NULL", "attempt_binding=zeroblob(32)",
        "status='pending'", "last_error_code='changed'",
      ];
      const seed = (workspaceKey: string) => seedPausedDecisionTask({ dbPath, evidenceDir, workspaceKey, clock });
      const damaged: Awaited<ReturnType<typeof seed>>[] = [];
      for (const key of changes.keys()) damaged.push(await seed("bad-" + String(key)));
      const unknown = await seed("unknown");
      const valid = await seed("valid");
      const firstAdapter = new LocalMockNotificationAdapter({
        defaultBehavior: { mode: "custom", handler: request => request.notificationId === unknown.notificationId
          ? { outcome: "ambiguous", deliverySource: "mock", errorCode: "uncertain", errorSummary: "unknown" }
          : { outcome: "failed", deliverySource: "mock", retryable: true, errorCode: "busy", errorSummary: "busy" } },
      });
      const now = () => clock.now();
      const observer = new SqliteStateStore({ dbPath });
      const read = (id: string) => getDecisionNotification(observer, id);
      try {
        const first = await startWorkbenchServer({ ...options, notifications: {
          adapter: firstAdapter, now, retryDelayMs: 5000, retryBackoffFactor: 1,
        } });
        try {
          await waitForCondition(() => first.notifications.isIdleWaiting);
          assert.equal(read(unknown.notificationId)?.status, "needs_inspection");
          clock.advance(5000);
          first.notifications.wake();
          await waitForCondition(() => first.notifications.isIdleWaiting);
          for (const row of [...damaged, valid]) {
            assert.equal(read(row.notificationId)?.status, "retry_scheduled");
            assert.equal(read(row.notificationId)?.attemptCount, 2);
          }
        } finally {
          await first.close();
        }
        observer.runInTransactionWithConnection(db => {
          for (const [i, change] of changes.entries()) {
            db.prepare("UPDATE decision_notifications SET " + change + " WHERE notification_id=?")
              .run(damaged[i]!.notificationId);
          }
          db.prepare("UPDATE decision_notifications SET status='retry_scheduled' WHERE notification_id=?")
            .run(unknown.notificationId);
        });
        const healthy = await seed("new-pending");
        const adapter = new LocalMockNotificationAdapter();
        const cycles: DecisionNotificationWorkerCycleResult[] = [];
        const second = await startWorkbenchServer({ ...options, notifications: {
          adapter, now, pollIntervalMs: 20, onCycleComplete: result => cycles.push(result),
        } });
        try {
          await waitForCondition(() => second.notifications.isIdleWaiting);
          assert.deepEqual(adapter.recordedRequests.map(r => r.notificationId), [healthy.notificationId]);
          assert.equal(cycles[0]?.skippedCorrupted.length, changes.length + 1);
          clock.advance(5000);
          second.notifications.wake();
          await waitForCondition(() => second.notifications.isIdleWaiting);
          assert.deepEqual(adapter.recordedRequests.map(r => [r.notificationId, r.attemptNumber]),
            [[healthy.notificationId, 1], [valid.notificationId, 3]]);
          const prior = firstAdapter.recordedRequests.find(r => r.notificationId === valid.notificationId);
          assert.equal(adapter.recordedRequests[1]?.idempotencyKey, prior?.idempotencyKey);
          const count = cycles.length;
          await sleepMs(100);
          assert.equal(cycles.length, count, "unchanged data_version must not start another scan");
          const decision = new V02COrchestrator(observer, evidenceDir, { now }).decide({
            taskId: damaged[0]!.taskId, decisionId: damaged[0]!.decisionId,
            option: "keep_current_requirement", note: "Local decision remains available",
          });
          assert.equal(decision.accepted, true);
        } finally {
          await second.close();
        }
        assert.equal(second.notifications.hasPendingTimer, false);
      } finally {
        observer.close();
      }
    });
  });

  it("detects another process committing during a distant retry without a manual wake", async () => {
    await withTempDir(async dir => {
      const dbPath = path.join(dir, "workbench.sqlite");
      const evidenceDir = path.join(dir, "tasks");
      const old = await seedPausedDecisionTask({ dbPath, evidenceDir, workspaceKey: "long-delay" });
      const adapter = new LocalMockNotificationAdapter({ behaviors: [{ mode: "failed", retryable: true }] });
      const server = await startWorkbenchServer({ port: 0, dbPath, quiet: true, evidenceBaseDir: evidenceDir,
        notifications: { adapter, pollIntervalMs: 30, retryDelayMs: 60_000 } });
      const store = new SqliteStateStore({ dbPath, readOnly: true });
      try {
        await waitForCondition(() => server.notifications.isIdleWaiting);
        assert.equal(getDecisionNotification(store, old.notificationId)?.status, "retry_scheduled");
        const child = await runServerChildToExit(["enqueue", dbPath, evidenceDir]);
        assert.equal(child.code, 0, child.stderr);
        await waitForCondition(() => listDecisionNotifications(store).some(row => row.status === "sent"));
        assert.equal(getDecisionNotification(store, old.notificationId)?.attemptCount, 1);
        assert.equal(adapter.recordedRequests.length, 2);
      } finally {
        store.close();
        await server.close();
      }
    });
  });

  it("drains an uncooperative send and ignores its late success after SQLite closes", async () => {
    await withTempDir(async dir => {
      const dbPath = path.join(dir, "workbench.sqlite");
      const evidenceDir = path.join(dir, "tasks");
      const row = await seedPausedDecisionTask({ dbPath, evidenceDir, workspaceKey: "late" });
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      let aborted = false;
      const adapter: DecisionNotificationAdapter = {
        adapterId: "ignore_abort", deliverySource: "mock", supportedChannels: ["local_outbox"],
        async send(_request, context) {
          context.signal.addEventListener("abort", () => { aborted = true; }, { once: true });
          await gate;
          return { outcome: "sent", deliverySource: "mock", realDeliveryVerified: false, externalMessageId: "mock:late" };
        },
      };
      const audits: DecisionNotificationWorkerCycleResult[] = [];
      const handle = await startWorkbenchServer({ port: 0, dbPath, quiet: true, evidenceBaseDir: evidenceDir,
        notifications: { adapter, stopTimeoutMs: 20, abortDrainTimeoutMs: 50, sendTimeoutMs: 10_000,
          hooks: { afterAdapterSend: () => gate },
          onCycleComplete: result => audits.push(result) } });
      const observer = new SqliteStateStore({ dbPath, readOnly: true });
      try {
        await handle.close();
        assert.ok(aborted);
        assert.equal(handle.notifications.worker.hasInFlightCycle, false);
        assert.equal(handle.notifications.isRunning, false);
        assert.equal(handle.notifications.hasPendingTimer, false);
        assert.equal(audits[0]?.attempts[0]?.writebackCommitted, true);
        const before = getDecisionNotification(observer, row.notificationId);
        assert.equal(before?.status, "needs_inspection");
        assert.equal(before.leaseOwner, null);
        release();
        await sleepMs(20);
        assert.deepEqual(getDecisionNotification(observer, row.notificationId), before);
      } finally {
        release();
        observer.close();
        await handle.close();
      }
    });
  });

  it("yields between batches for shutdown and disables default workbench mock history", async () => {
    await withTempDir(async dir => {
      const dbPath = path.join(dir, "workbench.sqlite");
      const evidenceDir = path.join(dir, "tasks");
      for (let i = 0; i < 5; i++) {
        await seedPausedDecisionTask({ dbPath, evidenceDir, workspaceKey: "yield-" + String(i) });
      }
      let first = true;
      let requestClose!: () => void;
      const closeRequested = new Promise<void>(resolve => { requestClose = resolve; });
      const handle = await startWorkbenchServer({ port: 0, dbPath, quiet: true, evidenceBaseDir: evidenceDir,
        notifications: { maxBatchSize: 2, hooks: { afterClaim: () => {
          if (first) {
            first = false;
            setImmediate(requestClose);
          }
        } } } });
      await closeRequested;
      await handle.close();
      const store = new SqliteStateStore({ dbPath, readOnly: true });
      try {
        const records = listDecisionNotifications(store);
        assert.equal(records.filter(r => r.status === "sent").length, 2);
        assert.equal(records.filter(r => r.status === "pending").length, 3);
        const adapter = handle.notifications.adapter;
        assert.ok(adapter instanceof LocalMockNotificationAdapter);
        assert.deepEqual(adapter.recordedRequests, []);
        assert.deepEqual(adapter.recordedAttempts, []);
        assert.equal(handle.notifications.hasPendingTimer, false);
      } finally {
        store.close();
      }
    });
  });

  for (const factor of [1, 2]) {
    it(`caps base and subsequent retry delays with backoff factor ${factor}`, async () => {
      await withTempDir(async dir => {
        const dbPath = path.join(dir, "workbench.sqlite");
        const evidenceDir = path.join(dir, "tasks");
        const clock = createManualV02CClock(1_900_000_000_000);
        const row = await seedPausedDecisionTask({ dbPath, evidenceDir, workspaceKey: "cap", clock });
        const adapter = new LocalMockNotificationAdapter({ defaultBehavior: { mode: "failed", retryable: true } });
        const handle = await startWorkbenchServer({ port: 0, dbPath, quiet: true, evidenceBaseDir: evidenceDir,
          notifications: { adapter, retryBackoffFactor: factor, retryDelayMs: 4000, maxRetryDelayMs: 50, now: clock.now } });
        const store = new SqliteStateStore({ dbPath, readOnly: true });
        try {
          for (const attempt of [1, 2]) {
            await waitForCondition(() => handle.notifications.isIdleWaiting);
            const saved = getDecisionNotification(store, row.notificationId);
            assert.equal(saved?.attemptCount, attempt);
            assert.equal(saved.nextAttemptAt, new Date(clock.now() + 50).toISOString());
            clock.advance(50);
            handle.notifications.wake();
          }
          await waitForCondition(() => handle.notifications.isIdleWaiting);
          assert.equal(getDecisionNotification(store, row.notificationId)?.status, "failed");
          assert.equal(adapter.recordedRequests.length, 3);
        } finally {
          store.close();
          await handle.close();
        }
      });
    });
  }
});
