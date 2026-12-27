import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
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
  inspectDecisionNotifications,
  listDecisionNotifications,
  LocalMockNotificationAdapter,
  recoverInterruptedDecisionNotifications,
  updateDecisionNotificationStatus,
  type DecisionNotificationAdapter,
  type DecisionNotificationAttemptAudit,
  type DecisionNotificationDeliveryRequest,
  type DecisionNotificationRecord,
  type NormalizedDeliveryOutcome,
} from "../src/notifications/index.js";
import { notificationAttemptBinding } from "../src/notifications/decisionOutbox.js";
import { SqliteStateStore } from "../src/stateStore.js";
import { TaskOrchestrator } from "../src/taskOrchestrator.js";
import { V02B_FROZEN_ACCEPTANCE_CRITERIA } from "../src/v02bFixture.js";
import { V02COrchestrator } from "../src/v02cOrchestrator.js";
import {
  createManualV02CClock,
  resumeV02CFourRoleTask,
  runV02CFourRoleTask,
} from "../src/v02cRunner.js";
import type { V02CScenario } from "../src/v02cTypes.js";

const WORKER_CHILD_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "v04b22WorkerChild.js",
);

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04b22-worker-"));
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

async function spawnHandshakenChild(
  args: readonly string[],
  waitPredicate: (parsed: Record<string, unknown>) => boolean,
): Promise<{
  readonly handshake: Record<string, unknown>;
  readonly trigger: () => Promise<ChildRunResult>;
}> {
  const child = spawn(process.execPath, [WORKER_CHILD_PATH, ...args], {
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
          `Child exited before handshake (code=${String(code)}, signal=${String(signal)}): ${stderr}`,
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

async function runChildToExit(args: readonly string[]): Promise<ChildRunResult> {
  return await new Promise<ChildRunResult>((resolve, reject) => {
    const child = spawn(process.execPath, [WORKER_CHILD_PATH, ...args], {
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

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3_000,
  intervalMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  assert.equal(predicate(), true, `Condition not met within ${String(timeoutMs)}ms`);
}

async function withPendingNotifications(
  ids: readonly string[],
  check: (store: SqliteStateStore, now: () => number) => Promise<void>,
  extraSecrets: readonly string[] = [],
): Promise<void> {
  await withTempDir(async dir => {
    const dbPath = path.join(dir, "state.sqlite");
    const clock = createManualV02CClock(1_800_000_000_000);
    for (const [i, taskId] of ids.entries()) {
      const task = await runV02CFourRoleTask({
        taskId, workspaceKey: `fixture-${i}`, scenario: "human_ambiguity", clock,
        stateDbPath: dbPath, evidenceBaseDir: path.join(dir, "runs"),
      });
      assert.ok(task.report?.pendingDecisionId);
      clock.advance(10);
    }
    const store = new SqliteStateStore({ dbPath, extraSecrets });
    try {
      await check(store, clock.now);
    } finally {
      store.close();
    }
  });
}

describe("V04-B2-2 async notification sender worker & local mock adapter", () => {
  it("delivers notifications asynchronously for all four roles without holding SQLite write locks and enforces strict delivery envelope whitelist", async () => {
    const roleCases: readonly {
      readonly scenario: V02CScenario;
      readonly expectedRole: "designer" | "tester" | "developer" | "reviewer";
      readonly expectedTitle: string;
    }[] = [
      { scenario: "human_ambiguity", expectedRole: "designer", expectedTitle: "设计待裁决" },
      { scenario: "human_ambiguity_test_plan", expectedRole: "tester", expectedTitle: "测试待裁决" },
      { scenario: "human_ambiguity_develop", expectedRole: "developer", expectedTitle: "开发待裁决" },
      { scenario: "human_ambiguity_review", expectedRole: "reviewer", expectedTitle: "验收待裁决" },
    ];

    const expectedRequestKeys = [
      "attemptNumber",
      "channel",
      "dedupKey",
      "idempotencyKey",
      "maxAttempts",
      "notificationId",
      "payload",
      "payloadSha256",
      "payloadVersion",
    ];

    for (const item of roleCases) {
      await withTempDir(async (tmpDir) => {
        const evidenceDir = path.join(tmpDir, "runs");
        const dbPath = path.join(tmpDir, "state.sqlite");
        const clock = createManualV02CClock(1_800_000_000_000);
        const paused = await runV02CFourRoleTask({
          evidenceBaseDir: evidenceDir,
          stateDbPath: dbPath,
          scenario: item.scenario,
          clock,
        });
        assert.equal(paused.report?.status, "waiting_decision", item.scenario);
        const decisionId = paused.report?.pendingDecisionId;
        assert.ok(decisionId, item.scenario);

        const store = new SqliteStateStore({ dbPath });
        try {
          let externalWriteLockAcquiredDuringSend = false;
          let inTxDuringSend = true;
          const adapter = new LocalMockNotificationAdapter({
            adapterId: `mock-${item.expectedRole}`,
            defaultBehavior: { mode: "sent", delayMs: 10 },
            onSendStart: () => {
              inTxDuringSend = store.isInTransaction();
              const peerDb = new DatabaseSync(dbPath);
              try {
                peerDb.exec("PRAGMA busy_timeout = 200;");
                peerDb.exec("BEGIN IMMEDIATE;");
                peerDb.exec("COMMIT;");
                externalWriteLockAcquiredDuringSend = true;
              } finally {
                peerDb.close();
              }
            },
          });
          const worker = new DecisionNotificationSenderWorker({
            store,
            adapter,
            workerId: `worker-${item.expectedRole}`,
            now: () => clock.now(),
          });

          // Worker and claim helper must refuse to execute inside an open SQLite transaction.
          assert.throws(() => {
            store.runInTransaction(() => {
              claimNextDecisionNotification(store, {
                workerId: "tx-guard",
                now: () => clock.now(),
              });
            });
          }, /active SQLite transaction/i);
          await assert.rejects(async () => {
            await store.runInTransaction(async () => {
              await worker.runOnce();
            });
          }, /active SQLite transaction/i);

          const cycle = await worker.runOnce();
          assert.equal(cycle.claimedCount, 1, item.scenario);
          assert.equal(cycle.sentCount, 1, item.scenario);
          assert.equal(cycle.failedCount, 0, item.scenario);
          assert.equal(cycle.needsInspectionCount, 0, item.scenario);
          assert.equal(inTxDuringSend, false, item.scenario);
          assert.equal(externalWriteLockAcquiredDuringSend, true, item.scenario);
          assert.equal(adapter.recordedRequests.length, 1, item.scenario);

          const deliveredReq = adapter.recordedRequests[0]!;
          assert.deepEqual(Object.keys(deliveredReq).sort(), expectedRequestKeys, item.scenario);
          assert.equal(Object.isFrozen(deliveredReq), true, item.scenario);
          assert.equal(Object.isFrozen(deliveredReq.payload), true, item.scenario);
          assert.equal(deliveredReq.payload.sourceRole, item.expectedRole, item.scenario);
          assert.equal(deliveredReq.payload.title, item.expectedTitle, item.scenario);
          assert.equal(deliveredReq.attemptNumber, 1, item.scenario);

          const attempt = cycle.attempts[0]!;
          assert.equal(attempt.adapterInvoked, true, item.scenario);
          assert.equal(attempt.deliverySource, "mock", item.scenario);
          assert.equal(attempt.realDeliveryVerified, false, item.scenario);
          assert.equal(attempt.finalStatus, "sent", item.scenario);
          assert.equal(attempt.writebackCommitted, true, item.scenario);

          const stored = getDecisionNotificationByDecision(store, decisionId);
          assert.ok(stored, item.scenario);
          assert.equal(stored.status, "sent", item.scenario);
          assert.equal(stored.attemptCount, 1, item.scenario);
          assert.equal(stored.leaseOwner, null, item.scenario);
          assert.equal(stored.leaseExpiresAt, null, item.scenario);
          assert.ok(stored.sentAt !== null, item.scenario);
          assert.ok(stored.externalMessageId?.startsWith("mock:"), item.scenario);

          // Duplicate consumption must not re-claim or re-send.
          const secondCycle = await worker.runOnce();
          assert.equal(secondCycle.claimedCount, 0, item.scenario);
          assert.equal(secondCycle.sentCount, 0, item.scenario);
          assert.equal(adapter.recordedRequests.length, 1, item.scenario);
          const afterRepeat = getDecisionNotification(store, stored.notificationId)!;
          assert.equal(afterRepeat.attemptCount, 1, item.scenario);
          assert.equal(afterRepeat.externalMessageId, stored.externalMessageId, item.scenario);
        } finally {
          store.close();
        }
      });
    }
  });

  it("never sends notifications when the decision creation transaction rolls back", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const clock = createManualV02CClock(1_800_000_000_000);

      const aborted = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        scenario: "human_ambiguity",
        clock,
        testHooks: {
          beforeDecisionPauseCommit: () => {
            throw new Error("Injected rollback before decision pause commit");
          },
        },
      });
      assert.equal(aborted.report?.status, "failed");
      assert.ok(aborted.report?.sanitizedError?.includes("Injected rollback before decision pause commit"));

      const store = new SqliteStateStore({ dbPath });
      try {
        assert.equal(store.listV02CDecisions(aborted.taskId).length, 0);
        assert.equal(listDecisionNotifications(store).length, 0);
        const adapter = new LocalMockNotificationAdapter({ defaultBehavior: { mode: "sent" } });
        const worker = new DecisionNotificationSenderWorker({
          store,
          adapter,
          workerId: "worker-rollback-check",
          now: () => clock.now(),
        });
        const cycle = await worker.runOnce();
        assert.equal(cycle.claimedCount, 0);
        assert.equal(cycle.sentCount, 0);
        assert.equal(adapter.recordedRequests.length, 0);
      } finally {
        store.close();
      }
    });
  });

  it("enforces single-winner atomic claiming across real competing Node processes and blocks duplicate consumption", async () => {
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

      const racers = await Promise.all([
        spawnHandshakenChild(
          ["race_send", dbPath, "proc-worker-A", String(clock.now()), "30"],
          (msg) => msg["ready"] === true,
        ),
        spawnHandshakenChild(
          ["race_send", dbPath, "proc-worker-B", String(clock.now()), "30"],
          (msg) => msg["ready"] === true,
        ),
        spawnHandshakenChild(
          ["race_send", dbPath, "proc-worker-C", String(clock.now()), "30"],
          (msg) => msg["ready"] === true,
        ),
      ]);

      const results = await Promise.all(racers.map((r) => r.trigger()));
      const parsedResults = results.map((res) => {
        assert.equal(res.code, 0, res.stderr);
        return JSON.parse(res.lastLine) as {
          ok: boolean;
          workerId: string;
          claimedCount: number;
          sentCount: number;
          adapterCallCount: number;
          attempts: DecisionNotificationAttemptAudit[];
        };
      });

      const totalClaimed = parsedResults.reduce((sum, r) => sum + r.claimedCount, 0);
      const totalSent = parsedResults.reduce((sum, r) => sum + r.sentCount, 0);
      const totalAdapterCalls = parsedResults.reduce((sum, r) => sum + r.adapterCallCount, 0);
      assert.equal(totalClaimed, 1);
      assert.equal(totalSent, 1);
      assert.equal(totalAdapterCalls, 1);

      const winners = parsedResults.filter((r) => r.claimedCount === 1);
      assert.equal(winners.length, 1);
      assert.equal(winners[0]!.attempts[0]!.realDeliveryVerified, false);

      const store = new SqliteStateStore({ dbPath });
      try {
        const notif = getDecisionNotificationByDecision(store, decisionId)!;
        assert.equal(notif.status, "sent");
        assert.equal(notif.attemptCount, 1);
        assert.equal(notif.leaseOwner, null);
        assert.ok(notif.externalMessageId?.startsWith("mock:"));

        // Subsequent local worker cycle sees nothing left to consume.
        const adapter = new LocalMockNotificationAdapter({ defaultBehavior: { mode: "sent" } });
        const worker = new DecisionNotificationSenderWorker({
          store,
          adapter,
          workerId: "worker-post-race",
          now: () => clock.now(),
        });
        const repeat = await worker.runOnce();
        assert.equal(repeat.claimedCount, 0);
        assert.equal(adapter.recordedRequests.length, 0);
      } finally {
        store.close();
      }
    });
  });

  it("aborts send before adapter invocation when decision is resolved, cancelled, expired, or requirement-superseded after claim", async () => {
    const lifecycleCases = [
      "resolve",
      "cancel",
      "expire",
      "requirement_superseded",
    ] as const;

    for (const mode of lifecycleCases) {
      await withTempDir(async (tmpDir) => {
        const evidenceDir = path.join(tmpDir, "runs");
        const dbPath = path.join(tmpDir, "state.sqlite");
        const clock = createManualV02CClock(1_800_000_000_000);
        const paused = await runV02CFourRoleTask({
          evidenceBaseDir: evidenceDir,
          stateDbPath: dbPath,
          scenario: mode === "resolve" ? "human_ambiguity_review" : "human_ambiguity",
          clock,
        });
        const decisionId = paused.report!.pendingDecisionId!;

        const store = new SqliteStateStore({ dbPath });
        try {
          const orch = new V02COrchestrator(store, evidenceDir, { now: () => clock.now() });
          const taskOrch = new TaskOrchestrator(store, evidenceDir);
          const policy = orch.getPolicy(paused.taskId);
          // Keep lease longer than decisionTtlMs for the expiry case so lease stays valid while decision expires.
          const leaseDurationMs = mode === "expire" ? policy.decisionTtlMs + 60_000 : 30_000;

          const adapter = new LocalMockNotificationAdapter({ defaultBehavior: { mode: "sent" } });
          const worker = new DecisionNotificationSenderWorker({
            store,
            adapter,
            workerId: `worker-lifecycle-${mode}`,
            leaseDurationMs,
            now: () => clock.now(),
            hooks: {
              afterClaim: () => {
                if (mode === "resolve") {
                  const res = orch.decide({
                    taskId: paused.taskId,
                    decisionId,
                    option: "keep_current_requirement",
                    note: "Resolved after notification claim",
                  });
                  assert.equal(res.accepted, true, mode);
                } else if (mode === "cancel") {
                  const res = orch.cancelTask(paused.taskId, "Cancelled after notification claim");
                  assert.equal(res.cancelled, true, mode);
                } else if (mode === "expire") {
                  clock.advance(policy.decisionTtlMs + 5_000);
                } else {
                  taskOrch.createNewRequirementVersion({
                    taskId: paused.taskId,
                    rawRequirement: "Upgraded requirement while notification claimed",
                    frozenRequirementSummary: "Upgraded frozen summary",
                    acceptanceCriteria: V02B_FROZEN_ACCEPTANCE_CRITERIA,
                    reason: "Requirement upgraded after notification claim",
                  });
                }
              },
            },
          });

          const cycle = await worker.runOnce();
          assert.equal(cycle.claimedCount, 1, mode);
          assert.equal(cycle.sentCount, 0, mode);
          assert.equal(cycle.invalidatedCount, 1, mode);
          assert.equal(adapter.recordedRequests.length, 0, mode);

          const attempt = cycle.attempts[0]!;
          assert.equal(attempt.adapterInvoked, false, mode);
          assert.equal(attempt.preSendOutcome, "invalidated", mode);
          assert.equal(attempt.finalStatus, "invalidated", mode);

          const stored = getDecisionNotificationByDecision(store, decisionId)!;
          assert.equal(stored.status, "invalidated", mode);
          assert.equal(stored.leaseOwner, null, mode);
          assert.equal(stored.sentAt, null, mode);
          assert.equal(
            stored.invalidationReason,
            mode === "resolve"
              ? "decision_resolved"
              : mode === "cancel"
                ? "decision_cancelled"
                : mode === "expire"
                  ? "decision_expired"
                  : "requirement_superseded",
            mode,
          );
        } finally {
          store.close();
        }
      });
    }
  });

  it("blocks expired leases before send and rejects late writebacks (both in-process and across real processes)", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const clock = createManualV02CClock(1_800_000_000_000);

      // Case 1: Lease expires between claim and pre-send verify -> adapter never called.
      const paused1 = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        workspaceKey: "ws-lease-presend",
        scenario: "human_ambiguity",
        clock,
      });
      const decision1 = paused1.report!.pendingDecisionId!;
      const store = new SqliteStateStore({ dbPath });
      try {
        const adapter1 = new LocalMockNotificationAdapter({ defaultBehavior: { mode: "sent" } });
        const worker1 = new DecisionNotificationSenderWorker({
          store,
          adapter: adapter1,
          workerId: "worker-lease-presend",
          leaseDurationMs: 1_000,
          now: () => clock.now(),
          hooks: {
            afterClaim: () => {
              clock.advance(2_000);
            },
          },
        });
        const cycle1 = await worker1.runOnce();
        assert.equal(cycle1.claimedCount, 1);
        assert.equal(cycle1.sentCount, 0);
        assert.equal(cycle1.rejectedWritebackCount, 1);
        assert.equal(adapter1.recordedRequests.length, 0);
        assert.equal(cycle1.attempts[0]!.preSendOutcome, "lease_expired");
        assert.equal(cycle1.attempts[0]!.adapterInvoked, false);
        const notif1 = getDecisionNotificationByDecision(store, decision1)!;
        assert.equal(notif1.status, "sending");
        assert.equal(notif1.sentAt, null);

        // Case 2: Lease expires while adapter.send is in flight -> late writeback rejected.
        const paused2 = await runV02CFourRoleTask({
          evidenceBaseDir: evidenceDir,
          stateDbPath: dbPath,
          workspaceKey: "ws-lease-inflight",
          scenario: "human_ambiguity_test_plan",
          clock,
        });
        const decision2 = paused2.report!.pendingDecisionId!;
        const adapter2 = new LocalMockNotificationAdapter({
          defaultBehavior: { mode: "sent" },
          onSendStart: () => {
            clock.advance(2_500);
          },
        });
        const worker2 = new DecisionNotificationSenderWorker({
          store,
          adapter: adapter2,
          workerId: "worker-lease-inflight",
          leaseDurationMs: 1_000,
          now: () => clock.now(),
        });
        const cycle2 = await worker2.runOnce();
        assert.equal(cycle2.claimedCount, 1);
        assert.equal(cycle2.sentCount, 0);
        assert.equal(cycle2.rejectedWritebackCount, 1);
        assert.equal(adapter2.recordedRequests.length, 1);
        assert.equal(cycle2.attempts[0]!.writebackCommitted, false);
        assert.equal(cycle2.attempts[0]!.writebackRejectedReason, "lease_expired");
        const notif2 = getDecisionNotificationByDecision(store, decision2)!;
        assert.equal(notif2.status, "sending");
        assert.equal(notif2.sentAt, null);

        // Case 3: Real child process holds a lease, pauses before commit; parent transitions row
        // to invalidated -> child's late writeback is rejected and never overwrites invalidated state.
        const paused3 = await runV02CFourRoleTask({
          evidenceBaseDir: evidenceDir,
          stateDbPath: dbPath,
          workspaceKey: "ws-lease-dualproc",
          scenario: "human_ambiguity_develop",
          clock,
        });
        const decision3 = paused3.report!.pendingDecisionId!;
        const notif3Before = getDecisionNotificationByDecision(store, decision3)!;

        const child = await spawnHandshakenChild(
          [
            "pause_before_commit",
            dbPath,
            "proc-stale-writer",
            String(clock.now()),
            String(clock.now() + 500),
          ],
          (msg) => msg["pausedBeforeCommit"] === true,
        );
        assert.equal(child.handshake["notificationId"], notif3Before.notificationId);
        const childLeaseOwner = child.handshake["leaseOwner"] as string;

        // Parent transitions the notification to invalidated before child commits.
        updateDecisionNotificationStatus(store, {
          notificationId: notif3Before.notificationId,
          status: "invalidated",
          expectedLeaseOwner: childLeaseOwner,
          invalidationReason: "decision_cancelled",
          updatedAt: new Date(clock.now() + 200).toISOString(),
          now: () => clock.now() + 200,
        });

        const childRes = await child.trigger();
        assert.equal(childRes.code, 0, childRes.stderr);
        const childParsed = JSON.parse(childRes.lastLine) as {
          ok: boolean;
          sentCount: number;
          rejectedWritebackCount: number;
          attempts: DecisionNotificationAttemptAudit[];
        };
        assert.equal(childParsed.ok, true);
        assert.equal(childParsed.sentCount, 0);
        assert.equal(childParsed.rejectedWritebackCount, 1);
        assert.equal(childParsed.attempts[0]!.writebackCommitted, false);
        assert.equal(childParsed.attempts[0]!.writebackRejectedReason, "status_changed");

        const notif3After = getDecisionNotification(store, notif3Before.notificationId)!;
        assert.equal(notif3After.status, "invalidated");
        assert.equal(notif3After.invalidationReason, "decision_cancelled");
        assert.equal(notif3After.sentAt, null);
        assert.equal(notif3After.externalMessageId, null);
      } finally {
        store.close();
      }
    });
  });

  it("handles mid-send process crash (SIGKILL), timeout, ambiguous outcome, adapter exception, and spoofed real-delivery claims without blind resend", async () => {
    // Sub-case A: Real child process killed with SIGKILL mid-send.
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
        "proc-crasher",
        String(clock.now()),
      ]);
      assert.equal(crashed.signal, "SIGKILL");
      assert.ok(crashed.lines.some((line) => line.includes("\"inFlight\":true")));

      const store = new SqliteStateStore({ dbPath });
      try {
        const afterCrash = getDecisionNotificationByDecision(store, decisionId)!;
        assert.equal(afterCrash.status, "sending");
        assert.equal(afterCrash.attemptCount, 1);
        assert.ok(afterCrash.leaseOwner?.startsWith("proc-crasher:"));

        // Even after lease expiry, V04-B2-2 worker must NOT blindly re-claim or double-send an ambiguous sending row.
        clock.advance(60_000);
        const adapter = new LocalMockNotificationAdapter({ defaultBehavior: { mode: "sent" } });
        const worker = new DecisionNotificationSenderWorker({
          store,
          adapter,
          workerId: "worker-after-crash",
          now: () => clock.now(),
        });
        const cycle = await worker.runOnce();
        assert.equal(cycle.claimedCount, 0);
        assert.equal(adapter.recordedRequests.length, 0);

        // Local adjudication and task resumption remain completely unblocked.
        const orch = new V02COrchestrator(store, evidenceDir, { now: () => clock.now() });
        const decided = orch.decide({
          taskId: paused.taskId,
          decisionId,
          option: "keep_current_requirement",
          note: "Decide locally despite crashed sender worker",
        });
        assert.equal(decided.accepted, true);
      } finally {
        store.close();
      }
      const resumed = await resumeV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        taskId: paused.taskId,
        clock,
      });
      assert.equal(resumed.report?.status, "passed");
    });

    // Sub-case B: Timeout (worker-enforced & adapter-returned), ambiguous, exception with secrets, and spoofed real claim.
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const clock = createManualV02CClock(1_800_000_000_000);

      const scenarios: readonly {
        readonly workspaceKey: string;
        readonly label: string;
        readonly adapterFactory: () => DecisionNotificationAdapter;
        readonly expectedErrorCode: string;
        readonly forbiddenText?: readonly string[];
      }[] = [
        {
          workspaceKey: "ws-hang-timeout",
          label: "worker_timeout",
          adapterFactory: () =>
            new LocalMockNotificationAdapter({
              defaultBehavior: { mode: "timeout", hangUntilAbort: true },
            }),
          expectedErrorCode: "adapter_timeout",
        },
        {
          workspaceKey: "ws-ambiguous",
          label: "ambiguous",
          adapterFactory: () =>
            new LocalMockNotificationAdapter({
              defaultBehavior: { mode: "ambiguous" },
            }),
          expectedErrorCode: "delivery_outcome_ambiguous",
        },
        {
          workspaceKey: "ws-exception",
          label: "exception_with_secrets",
          adapterFactory: () =>
            new LocalMockNotificationAdapter({
              defaultBehavior: {
                mode: "throw",
                errorMessage:
                  "Authorization: Bearer sk-secret-998877 failed at /Users/alice/private.key on http://127.0.0.1:9000/hook",
              },
            }),
          expectedErrorCode: "adapter_exception",
          forbiddenText: ["sk-secret-998877", "/Users/alice/private.key", "127.0.0.1"],
        },
        {
          workspaceKey: "ws-spoof-real",
          label: "mock_claiming_real",
          adapterFactory: () =>
            new LocalMockNotificationAdapter({
              defaultBehavior: { mode: "sent", claimRealDeliveryForTest: true },
            }),
          expectedErrorCode: "mock_real_delivery_claim_rejected",
        },
      ];

      const store = new SqliteStateStore({ dbPath });
      try {
        for (const item of scenarios) {
          const paused = await runV02CFourRoleTask({
            evidenceBaseDir: evidenceDir,
            stateDbPath: dbPath,
            workspaceKey: item.workspaceKey,
            scenario: "human_ambiguity",
            clock,
          });
          const decisionId = paused.report!.pendingDecisionId!;
          const adapter = item.adapterFactory();
          const worker = new DecisionNotificationSenderWorker({
            store,
            adapter,
            workerId: `worker-${item.label}`,
            sendTimeoutMs: 40,
            now: () => clock.now(),
          });
          const cycle = await worker.runOnce();
          assert.equal(cycle.claimedCount, 1, item.label);
          assert.equal(cycle.sentCount, 0, item.label);
          assert.equal(cycle.needsInspectionCount, 1, item.label);

          const stored = getDecisionNotificationByDecision(store, decisionId)!;
          assert.equal(stored.status, "needs_inspection", item.label);
          assert.equal(stored.attemptCount, 1, item.label);
          assert.equal(stored.leaseOwner, null, item.label);
          assert.equal(stored.sentAt, null, item.label);
          assert.equal(stored.lastErrorCode, item.expectedErrorCode, item.label);
          assert.ok(stored.lastErrorSummary !== null, item.label);
          if (item.forbiddenText !== undefined) {
            for (const secret of item.forbiddenText) {
              assert.equal(stored.lastErrorSummary.includes(secret), false, `${item.label}:${secret}`);
            }
          }

          // Must NEVER blind-resend a needs_inspection notification.
          const repeat = await worker.runOnce();
          assert.equal(repeat.claimedCount, 0, item.label);
        }
      } finally {
        store.close();
      }
    });
  });

  it("records definitive failures, schedules bounded retryable failures, and invalidates retryable failures when decision is resolved in flight", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const clock = createManualV02CClock(1_800_000_000_000);

      const store = new SqliteStateStore({ dbPath });
      try {
        // 1. Non-retryable definitive failure -> failed.
        const pausedFail = await runV02CFourRoleTask({
          evidenceBaseDir: evidenceDir,
          stateDbPath: dbPath,
          workspaceKey: "ws-def-fail",
          scenario: "human_ambiguity",
          clock,
        });
        const failDecisionId = pausedFail.report!.pendingDecisionId!;
        const failAdapter = new LocalMockNotificationAdapter({
          defaultBehavior: {
            mode: "failed",
            retryable: false,
            errorCode: "recipient_unbound",
            errorSummary: "未绑定有效接收人，已停止发送。",
          },
        });
        const failWorker = new DecisionNotificationSenderWorker({
          store,
          adapter: failAdapter,
          workerId: "worker-def-fail",
          now: () => clock.now(),
        });
        const failCycle = await failWorker.runOnce();
        assert.equal(failCycle.failedCount, 1);
        const failNotif = getDecisionNotificationByDecision(store, failDecisionId)!;
        assert.equal(failNotif.status, "failed");
        assert.equal(failNotif.attemptCount, 1);
        assert.equal(failNotif.nextAttemptAt, null);
        assert.equal(failNotif.lastErrorCode, "recipient_unbound");
        assert.equal(failNotif.lastErrorSummary, "未绑定有效接收人，已停止发送。");
        assert.equal((await failWorker.runOnce()).claimedCount, 0);

        // 2. Retryable failure -> retry_scheduled -> not due yet -> due -> sent.
        const pausedRetry = await runV02CFourRoleTask({
          evidenceBaseDir: evidenceDir,
          stateDbPath: dbPath,
          workspaceKey: "ws-retry-ok",
          scenario: "human_ambiguity_test_plan",
          clock,
        });
        const retryDecisionId = pausedRetry.report!.pendingDecisionId!;
        const retryAdapter = new LocalMockNotificationAdapter({
          behaviors: [
            {
              mode: "failed",
              retryable: true,
              errorCode: "transient_rate_limit",
              errorSummary: "本地通道临时限流，稍后重试。",
            },
            { mode: "sent" },
          ],
        });
        const retryWorker = new DecisionNotificationSenderWorker({
          store,
          adapter: retryAdapter,
          workerId: "worker-retry",
          retryDelayMs: 5_000,
          now: () => clock.now(),
        });
        const r1 = await retryWorker.runOnce();
        assert.equal(r1.retryScheduledCount, 1);
        const midNotif = getDecisionNotificationByDecision(store, retryDecisionId)!;
        assert.equal(midNotif.status, "retry_scheduled");
        assert.equal(midNotif.attemptCount, 1);
        assert.equal(midNotif.nextAttemptAt, new Date(clock.now() + 5_000).toISOString());

        // Before nextAttemptAt, must not claim.
        clock.advance(4_000);
        assert.equal((await retryWorker.runOnce()).claimedCount, 0);

        // At nextAttemptAt, claims attempt 2 and succeeds.
        clock.advance(1_000);
        const r2 = await retryWorker.runOnce();
        assert.equal(r2.claimedCount, 1);
        assert.equal(r2.sentCount, 1);
        const sentRetryNotif = getDecisionNotificationByDecision(store, retryDecisionId)!;
        assert.equal(sentRetryNotif.status, "sent");
        assert.equal(sentRetryNotif.attemptCount, 2);

        // 3. Decision resolved while adapter.send is in flight and returns retryable failure -> invalidated (not retry_scheduled).
        const pausedResolveInFlight = await runV02CFourRoleTask({
          evidenceBaseDir: evidenceDir,
          stateDbPath: dbPath,
          workspaceKey: "ws-resolve-inflight",
          scenario: "human_ambiguity_review",
          clock,
        });
        const resolveDecisionId = pausedResolveInFlight.report!.pendingDecisionId!;
        const orch = new V02COrchestrator(store, evidenceDir, { now: () => clock.now() });
        const inFlightAdapter = new LocalMockNotificationAdapter({
          defaultBehavior: {
            mode: "failed",
            retryable: true,
            errorCode: "transient_error",
            errorSummary: "临时失败。",
          },
          onSendStart: () => {
            const decided = orch.decide({
              taskId: pausedResolveInFlight.taskId,
              decisionId: resolveDecisionId,
              option: "keep_current_requirement",
            });
            assert.equal(decided.accepted, true);
          },
        });
        const inFlightWorker = new DecisionNotificationSenderWorker({
          store,
          adapter: inFlightAdapter,
          workerId: "worker-resolve-inflight",
          now: () => clock.now(),
        });
        const r3 = await inFlightWorker.runOnce();
        assert.equal(r3.invalidatedCount, 1);
        assert.equal(r3.retryScheduledCount, 0);
        const invNotif = getDecisionNotificationByDecision(store, resolveDecisionId)!;
        assert.equal(invNotif.status, "invalidated");
        assert.equal(invNotif.invalidationReason, "decision_resolved");
      } finally {
        store.close();
      }
    });
  });

  it("isolates corrupted, oversized-int, tampered, and failing rows while delivering healthy sibling notifications without leaking secrets or blocking local adjudication", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const clock = createManualV02CClock(1_800_000_000_000);

      const tCorruptSha = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        workspaceKey: "ws-iso-1",
        scenario: "human_ambiguity",
        clock,
      });
      clock.advance(1_000);
      const tBigInt = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        workspaceKey: "ws-iso-2",
        scenario: "human_ambiguity_test_plan",
        clock,
      });
      clock.advance(1_000);
      const tTampered = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        workspaceKey: "ws-iso-3",
        scenario: "human_ambiguity_develop",
        clock,
      });
      clock.advance(1_000);
      const tHealthyFail = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        workspaceKey: "ws-iso-4",
        scenario: "human_ambiguity_review",
        clock,
      });
      clock.advance(1_000);
      const tHealthySend = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        workspaceKey: "ws-iso-5",
        scenario: "human_ambiguity",
        clock,
      });

      const store = new SqliteStateStore({ dbPath });
      try {
        const nCorruptSha = getDecisionNotificationByDecision(store, tCorruptSha.report!.pendingDecisionId!)!;
        const nBigInt = getDecisionNotificationByDecision(store, tBigInt.report!.pendingDecisionId!)!;
        const nTampered = getDecisionNotificationByDecision(store, tTampered.report!.pendingDecisionId!)!;
        const nHealthyFail = getDecisionNotificationByDecision(store, tHealthyFail.report!.pendingDecisionId!)!;
        const nHealthySend = getDecisionNotificationByDecision(store, tHealthySend.report!.pendingDecisionId!)!;

        // Inject 3 distinct row faults before the 2 healthy rows.
        const rawDb = new DatabaseSync(dbPath);
        try {
          rawDb
            .prepare("UPDATE decision_notifications SET payload_sha256 = ? WHERE notification_id = ?")
            .run("deadbeef".repeat(8), nCorruptSha.notificationId);
          rawDb
            .prepare("UPDATE decision_notifications SET attempt_count = 9223372036854775807 WHERE notification_id = ?")
            .run(nBigInt.notificationId);
          const tamperedPayload = {
            ...nTampered.payload,
            question: "被篡改但身份一致的通知正文",
          };
          const tamperedJson = JSON.stringify(tamperedPayload);
          rawDb
            .prepare(
              "UPDATE decision_notifications SET payload_json = ?, payload_sha256 = ? WHERE notification_id = ?",
            )
            .run(tamperedJson, computeNotificationPayloadSha256(tamperedJson), nTampered.notificationId);
        } finally {
          rawDb.close();
        }

        // Snapshot task, decision, and usage records for the failing healthy notification to prove isolation.
        const taskBefore = store.getTask(tHealthyFail.taskId);
        const decisionsBefore = store.listV02CDecisions(tHealthyFail.taskId);
        const usageBefore = store.listV02CUsage(tHealthyFail.taskId);

        const adapter = new LocalMockNotificationAdapter({
          behaviors: [
            {
              mode: "failed",
              retryable: false,
              errorCode: "channel_down",
              errorSummary: "通道不可用。",
            },
            { mode: "sent" },
          ],
        });
        const worker = new DecisionNotificationSenderWorker({
          store,
          adapter,
          workerId: "worker-isolation",
          now: () => clock.now(),
        });
        const cycle = await worker.runOnce();

        assert.equal(cycle.skippedCorrupted.length, 2);
        assert.equal(cycle.skippedIneligible.length, 1);
        assert.equal(cycle.skippedIneligible[0]!.notificationId, nTampered.notificationId);
        assert.equal(cycle.claimedCount, 2);
        assert.equal(cycle.failedCount, 1);
        assert.equal(cycle.sentCount, 1);
        assert.equal(adapter.recordedRequests.length, 2);
        assert.deepEqual(
          adapter.recordedRequests.map((req: DecisionNotificationDeliveryRequest) => req.notificationId),
          [nHealthyFail.notificationId, nHealthySend.notificationId],
        );

        // Notification processing must never mutate tasks, decisions, or usage ledger.
        assert.deepEqual(store.getTask(tHealthyFail.taskId), taskBefore);
        assert.deepEqual(store.listV02CDecisions(tHealthyFail.taskId), decisionsBefore);
        assert.deepEqual(store.listV02CUsage(tHealthyFail.taskId), usageBefore);

        // Inspection confirms corrupted rows remain isolated while healthy rows transitioned.
        const inspected = inspectDecisionNotifications(store);
        assert.equal(inspected.corrupted.length, 2);
        assert.equal(getDecisionNotification(store, nHealthyFail.notificationId)?.status, "failed");
        assert.equal(getDecisionNotification(store, nHealthySend.notificationId)?.status, "sent");

        // Even when its notification failed, the task can still be adjudicated locally and resumed to passed.
        const orch = new V02COrchestrator(store, evidenceDir, { now: () => clock.now() });
        const decided = orch.decide({
          taskId: tHealthyFail.taskId,
          decisionId: tHealthyFail.report!.pendingDecisionId!,
          option: "keep_current_requirement",
        });
        assert.equal(decided.accepted, true);
      } finally {
        store.close();
      }
      const resumed = await resumeV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        taskId: tHealthyFail.taskId,
        clock,
      });
      assert.equal(resumed.report?.status, "passed");
    });
  });

  it("never leaks sensitive secrets, paths, internal addresses, code, or raw logs in delivered adapter requests", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const clock = createManualV02CClock(1_800_000_000_000);
      const secretToken = "SECRET_B22_TOKEN_ABC999";
      const store = new SqliteStateStore({ dbPath, extraSecrets: [secretToken] });
      try {
        const blocked = await runV02CFourRoleTask({
          evidenceBaseDir: evidenceDir,
          stateDbPath: dbPath,
          scenario: "authority_violation",
          clock,
        });
        const cand = blocked.report!.candidates[0]!;
        const orch = new V02COrchestrator(store, evidenceDir, { now: () => clock.now() });
        const req = orch.requestDecision({
          taskId: blocked.taskId,
          issueKey: "sanitize:issue:/Users/dev/app.ts",
          candidateId: cand.candidateId,
          question: `Authorization: Bearer ${secretToken}，请检查 /Users/dev/secret.env 与 http://127.0.0.1:8080/api`,
          description:
            "ERROR failed to read /etc/passwd; def leak(): return os.getenv('API_KEY')",
          options: [
            {
              option: "opt:/Users/dev/secret_option",
              label: "const secret = 'sk-live-1234567890abcdef'",
              impact: "2026-12-27T10:00:00Z ERROR stderr: /Users/dev/repo/main.ts",
              recommended: true,
              requirementChange: {
                reason: "INTERNAL_REQUIREMENT_CHANGE_NEVER_LEAKS",
                rawRequirementSuffix: `\n${secretToken}`,
                frozenRequirementSummary: "Upgraded summary never copied to notification",
                acceptanceCriteria: V02B_FROZEN_ACCEPTANCE_CRITERIA,
              },
            },
            {
              option: "keep_current_requirement",
              label: "保持当前需求范围",
              impact: "仅在本地工作台核对后继续。",
              recommended: false,
              requirementChange: {
                reason: "Secondary upgrade option for manual decision source",
                rawRequirementSuffix: "\n[人工裁决] 保持原边界。",
                frozenRequirementSummary: "Secondary frozen summary",
                acceptanceCriteria: V02B_FROZEN_ACCEPTANCE_CRITERIA,
              },
            },
          ],
          recommendedOption: "opt:/Users/dev/secret_option",
          evidenceRefs: [cand.diffPath, path.join(tmpDir, "secret-evidence.json")],
        });
        assert.equal(req.ok, true, req.reason);
        assert.ok(req.decision);

        const adapter = new LocalMockNotificationAdapter({
          defaultBehavior: { mode: "sent" },
          extraRedactor: (text) => store.sanitizeText(text),
        });
        const worker = new DecisionNotificationSenderWorker({
          store,
          adapter,
          workerId: "worker-redaction",
          now: () => clock.now(),
        });
        const cycle = await worker.runOnce();
        assert.equal(cycle.sentCount, 1);
        assert.equal(adapter.recordedRequests.length, 1);

        const serialized = JSON.stringify(adapter.recordedRequests[0]);
        for (const forbidden of [
          secretToken,
          "sk-live-1234567890abcdef",
          "/Users/dev/secret.env",
          "/Users/dev/app.ts",
          "/Users/dev/secret_option",
          "/etc/passwd",
          "127.0.0.1",
          "os.getenv",
          "secret-evidence.json",
          "Authorization",
          "INTERNAL_REQUIREMENT_CHANGE_NEVER_LEAKS",
        ]) {
          assert.equal(serialized.includes(forbidden), false, `Leaked forbidden token: ${forbidden}`);
        }
      } finally {
        store.close();
      }
    });
  });

  it("supports background polling (start/wake), graceful stop waiting for in-flight send, and forced abort on stop timeout", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const clock = createManualV02CClock(1_800_000_000_000);

      const store = new SqliteStateStore({ dbPath });
      try {
        // 1. Background loop picks up a decision created after start() and stops cleanly while idle.
        const bgAdapter = new LocalMockNotificationAdapter({ defaultBehavior: { mode: "sent" } });
        const bgWorker = new DecisionNotificationSenderWorker({
          store,
          adapter: bgAdapter,
          workerId: "worker-bg-1",
          pollIntervalMs: 25,
          now: () => clock.now(),
        });
        bgWorker.start();
        assert.equal(bgWorker.isRunning, true);

        const paused1 = await runV02CFourRoleTask({
          evidenceBaseDir: evidenceDir,
          stateDbPath: dbPath,
          workspaceKey: "ws-bg-1",
          scenario: "human_ambiguity",
          clock,
        });
        const decision1 = paused1.report!.pendingDecisionId!;
        bgWorker.wake();

        await waitForCondition(
          () => getDecisionNotificationByDecision(store, decision1)?.status === "sent",
        );
        assert.equal(bgAdapter.recordedRequests.length, 1);

        const idleStop = await bgWorker.stop({ timeoutMs: 2_000 });
        assert.equal(idleStop.stopped, true);
        assert.equal(idleStop.wasRunning, true);
        assert.equal(idleStop.timedOut, false);
        assert.equal(bgWorker.isRunning, false);

        // 2. Graceful stop waits for an in-flight delivery to finish and persist sent.
        const paused2 = await runV02CFourRoleTask({
          evidenceBaseDir: evidenceDir,
          stateDbPath: dbPath,
          workspaceKey: "ws-bg-2",
          scenario: "human_ambiguity_develop",
          clock,
        });
        const decision2 = paused2.report!.pendingDecisionId!;
        let sendStarted = false;
        const releaseHolder: { resolve: (() => void) | null } = { resolve: null };
        const inFlightAdapter = new LocalMockNotificationAdapter({
          defaultBehavior: {
            mode: "custom",
            handler: async (request) => {
              sendStarted = true;
              await new Promise<void>((resolve) => {
                releaseHolder.resolve = resolve;
              });
              return {
                outcome: "sent",
                deliverySource: "mock",
                realDeliveryVerified: false,
                externalMessageId: `mock:graceful:${request.notificationId}`,
              };
            },
          },
        });
        const gracefulWorker = new DecisionNotificationSenderWorker({
          store,
          adapter: inFlightAdapter,
          workerId: "worker-bg-graceful",
          pollIntervalMs: 20,
          now: () => clock.now(),
        });
        gracefulWorker.start();
        await waitForCondition(() => sendStarted);
        const stopPromise = gracefulWorker.stop({ timeoutMs: 2_000 });
        await new Promise((resolve) => setTimeout(resolve, 25));
        assert.ok(releaseHolder.resolve !== null);
        releaseHolder.resolve();
        const gracefulStop = await stopPromise;
        assert.equal(gracefulStop.stopped, true);
        assert.equal(gracefulStop.waitedForInFlight, true);
        assert.equal(gracefulStop.abortedInFlight, false);
        assert.equal(gracefulStop.timedOut, false);
        assert.equal(getDecisionNotificationByDecision(store, decision2)?.status, "sent");

        // 3. Forced stop timeout aborts hanging adapter signal cleanly.
        const paused3 = await runV02CFourRoleTask({
          evidenceBaseDir: evidenceDir,
          stateDbPath: dbPath,
          workspaceKey: "ws-bg-3",
          scenario: "human_ambiguity_review",
          clock,
        });
        const decision3 = paused3.report!.pendingDecisionId!;
        let hangStarted = false;
        let signalAborted = false;
        const hangingAdapter = new LocalMockNotificationAdapter({
          defaultBehavior: {
            mode: "custom",
            handler: async (_request, context) => {
              hangStarted = true;
              await new Promise<void>((resolve) => {
                context.signal.addEventListener(
                  "abort",
                  () => {
                    signalAborted = true;
                    resolve();
                  },
                  { once: true },
                );
              });
              return {
                outcome: "timeout",
                deliverySource: "mock",
              };
            },
          },
        });
        const abortWorker = new DecisionNotificationSenderWorker({
          store,
          adapter: hangingAdapter,
          workerId: "worker-bg-abort",
          pollIntervalMs: 20,
          sendTimeoutMs: 5_000,
          now: () => clock.now(),
        });
        abortWorker.start();
        await waitForCondition(() => hangStarted);
        const forcedStop = await abortWorker.stop({ timeoutMs: 40 });
        assert.equal(forcedStop.timedOut, true);
        assert.equal(forcedStop.abortedInFlight, true);
        await waitForCondition(() => signalAborted);
        await waitForCondition(
          () => getDecisionNotificationByDecision(store, decision3)?.status === "needs_inspection",
        );
        await waitForCondition(() => !abortWorker.isRunning);
      } finally {
        store.close();
      }
    });
  });

  it("eliminates async race between final pre-send verification and adapter.send across beforeAdapterSend awaits and microtasks", async () => {
    const modes = ["resolve", "cancel", "expire", "requirement_superseded", "lease_expired"] as const;

    for (const mode of modes) {
      await withTempDir(async (tmpDir) => {
        const evidenceDir = path.join(tmpDir, "runs");
        const dbPath = path.join(tmpDir, "state.sqlite");
        const clock = createManualV02CClock(1_800_000_000_000);
        const paused = await runV02CFourRoleTask({
          evidenceBaseDir: evidenceDir,
          stateDbPath: dbPath,
          scenario: mode === "resolve" ? "human_ambiguity_review" : "human_ambiguity",
          clock,
        });
        const decisionId = paused.report!.pendingDecisionId!;

        const store = new SqliteStateStore({ dbPath });
        try {
          const orch = new V02COrchestrator(store, evidenceDir, { now: () => clock.now() });
          const taskOrch = new TaskOrchestrator(store, evidenceDir);
          const policy = orch.getPolicy(paused.taskId);
          const leaseDurationMs = mode === "expire" ? policy.decisionTtlMs + 60_000 : 1_000;
          const adapter = new LocalMockNotificationAdapter({ defaultBehavior: { mode: "sent" } });

          const worker = new DecisionNotificationSenderWorker({
            store,
            adapter,
            workerId: `worker-race-${mode}`,
            leaseDurationMs,
            now: () => clock.now(),
            hooks: {
              beforeAdapterSend: async () => {
                await new Promise((resolve) => setTimeout(resolve, 10));
                if (mode === "resolve") {
                  assert.equal(
                    orch.decide({
                      taskId: paused.taskId,
                      decisionId,
                      option: "keep_current_requirement",
                    }).accepted,
                    true,
                    mode,
                  );
                } else if (mode === "cancel") {
                  assert.equal(orch.cancelTask(paused.taskId, "Cancelled during beforeAdapterSend").cancelled, true, mode);
                } else if (mode === "expire") {
                  clock.advance(policy.decisionTtlMs + 5_000);
                } else if (mode === "requirement_superseded") {
                  taskOrch.createNewRequirementVersion({
                    taskId: paused.taskId,
                    rawRequirement: "Superseded during beforeAdapterSend",
                    frozenRequirementSummary: "Superseded summary",
                    acceptanceCriteria: V02B_FROZEN_ACCEPTANCE_CRITERIA,
                    reason: "Requirement upgraded during beforeAdapterSend",
                  });
                } else {
                  clock.advance(2_000);
                }
              },
            },
          });

          const cycle = await worker.runOnce();
          assert.equal(cycle.claimedCount, 1, mode);
          assert.equal(cycle.sentCount, 0, mode);
          assert.equal(adapter.recordedRequests.length, 0, mode);
          assert.equal(cycle.attempts[0]!.adapterInvoked, false, mode);
          if (mode === "lease_expired") {
            assert.equal(cycle.attempts[0]!.preSendOutcome, "lease_expired", mode);
            assert.equal(getDecisionNotificationByDecision(store, decisionId)?.status, "sending", mode);
          } else {
            assert.equal(cycle.attempts[0]!.preSendOutcome, "invalidated", mode);
            assert.equal(getDecisionNotificationByDecision(store, decisionId)?.status, "invalidated", mode);
          }
        } finally {
          store.close();
        }
      });
    }

    // Prove adapter.send starts synchronously right after releasing final pre-send verification (no microtask gap).
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const clock = createManualV02CClock(1_800_000_000_000);
      await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        scenario: "human_ambiguity",
        clock,
      });
      const store = new SqliteStateStore({ dbPath });
      try {
        const events: string[] = [];
        let hookFinished = false;
        let observedFinalVerifyRelease = false;
        const origRunInTx = store.runInTransactionWithConnection.bind(store);
        store.runInTransactionWithConnection = function <T>(
          fn: (connection: DatabaseSync) => T,
          options?: { readonly faultInjectBeforeCommit?: () => void },
        ): T {
          const result = options !== undefined ? origRunInTx(fn, options) : origRunInTx(fn);
          if (hookFinished && !observedFinalVerifyRelease) {
            observedFinalVerifyRelease = true;
            events.push("verify_tx_released");
            queueMicrotask(() => {
              events.push("post_verify_microtask");
            });
          }
          return result;
        };

        const syncAdapter: DecisionNotificationAdapter = {
          adapterId: "sync_start_adapter",
          deliverySource: "mock",
          supportedChannels: ["local_outbox"],
          send(request) {
            events.push("adapter_send_started");
            return Promise.resolve({
              outcome: "sent",
              deliverySource: "mock",
              realDeliveryVerified: false,
              externalMessageId: `mock:sync:${request.notificationId}`,
            });
          },
        };
        const worker = new DecisionNotificationSenderWorker({
          store,
          adapter: syncAdapter,
          workerId: "worker-sync-start",
          now: () => clock.now(),
          hooks: {
            beforeAdapterSend: async () => {
              await Promise.resolve();
              hookFinished = true;
            },
          },
        });
        const cycle = await worker.runOnce();
        assert.equal(cycle.sentCount, 1);
        assert.deepEqual(events, ["verify_tx_released", "adapter_send_started", "post_verify_microtask"]);
      } finally {
        store.close();
      }
    });
  });

  it("enforces active lease ownership on updateDecisionNotificationStatus and prevents duplicate sends across dual SQLite connections", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const clock = createManualV02CClock(1_800_000_000_000);
      const paused = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        workspaceKey: "ws-dual-conn-1",
        scenario: "human_ambiguity",
        clock,
      });
      const decisionId = paused.report!.pendingDecisionId!;

      const storeA = new SqliteStateStore({ dbPath, busyTimeoutMs: 5_000 });
      const storeB = new SqliteStateStore({ dbPath, busyTimeoutMs: 5_000 });
      try {
        const notifBefore = getDecisionNotificationByDecision(storeA, decisionId)!;
        let workerBChecked = false;
        let workerBClaimed = -1;
        let capturedLeaseOwner = "";

        const adapterB = new LocalMockNotificationAdapter({ defaultBehavior: { mode: "sent" } });
        const workerB = new DecisionNotificationSenderWorker({
          store: storeB,
          adapter: adapterB,
          workerId: "worker-conn-B",
          leaseDurationMs: 5_000,
          now: () => clock.now(),
        });

        const adapterA = new LocalMockNotificationAdapter({
          defaultBehavior: { mode: "sent" },
          onSendStart: async (_req, ctx) => {
            capturedLeaseOwner = ctx.leaseOwner;
            const nowIso = new Date(clock.now() + 100).toISOString();

            // Connection B without expectedLeaseOwner CANNOT requeue, clear lease, or overwrite leased sending row.
            assert.throws(() => {
              updateDecisionNotificationStatus(storeB, {
                notificationId: notifBefore.notificationId,
                status: "retry_scheduled",
                now: () => clock.now() + 100,
                nextAttemptAt: new Date(clock.now() + 1_000).toISOString(),
                leaseOwner: null,
                leaseExpiresAt: null,
                updatedAt: nowIso,
              });
            }, /requires matching expectedLeaseOwner/);
            for (const target of ["sent", "failed", "needs_inspection", "invalidated"] as const) {
              assert.throws(() => {
                updateDecisionNotificationStatus(storeB, {
                  notificationId: notifBefore.notificationId,
                  status: target,
                  now: () => clock.now() + 100,
                  ...(target === "invalidated" ? { invalidationReason: "decision_cancelled" as const } : {}),
                  updatedAt: nowIso,
                });
              }, /requires matching expectedLeaseOwner/, target);
            }

            // Connection B with wrong expectedLeaseOwner is also rejected.
            assert.throws(() => {
              updateDecisionNotificationStatus(storeB, {
                notificationId: notifBefore.notificationId,
                status: "retry_scheduled",
                expectedLeaseOwner: "worker-conn-B:wrong",
                now: () => clock.now() + 100,
                nextAttemptAt: new Date(clock.now() + 1_000).toISOString(),
                updatedAt: nowIso,
              });
            }, /Stale lease owner/);

            // Even with matching leaseOwner, an expired lease is rejected.
            const leaseExpiresMs = Date.parse(ctx.leaseExpiresAt);
            assert.throws(() => {
              updateDecisionNotificationStatus(storeB, {
                notificationId: notifBefore.notificationId,
                status: "sent",
                expectedLeaseOwner: ctx.leaseOwner,
                now: () => leaseExpiresMs,
                sentAt: new Date(leaseExpiresMs).toISOString(),
                externalMessageId: "mock:expired:1",
                updatedAt: new Date(leaseExpiresMs).toISOString(),
              });
            }, /Lease expired/);

            // Concurrent Worker B runOnce on Connection B sees nothing to claim and never sends.
            const cycleB = await workerB.runOnce();
            workerBClaimed = cycleB.claimedCount;
            workerBChecked = true;
          },
        });

        const workerA = new DecisionNotificationSenderWorker({
          store: storeA,
          adapter: adapterA,
          workerId: "worker-conn-A",
          leaseDurationMs: 5_000,
          now: () => clock.now(),
        });

        const cycleA = await workerA.runOnce();
        assert.equal(workerBChecked, true);
        assert.equal(workerBClaimed, 0);
        assert.ok(capturedLeaseOwner.startsWith("worker-conn-A:"));
        assert.equal(cycleA.sentCount, 1);
        assert.equal(adapterA.recordedRequests.length, 1);
        assert.equal(adapterB.recordedRequests.length, 0);

        // Dual-connection concurrent race on a fresh pending notification sends strictly once.
        const paused2 = await runV02CFourRoleTask({
          evidenceBaseDir: evidenceDir,
          stateDbPath: dbPath,
          workspaceKey: "ws-dual-conn-2",
          scenario: "human_ambiguity_develop",
          clock,
        });
        const raceAdapterA = new LocalMockNotificationAdapter({ defaultBehavior: { mode: "sent", delayMs: 20 } });
        const raceAdapterB = new LocalMockNotificationAdapter({ defaultBehavior: { mode: "sent", delayMs: 20 } });
        const raceWorkerA = new DecisionNotificationSenderWorker({
          store: storeA,
          adapter: raceAdapterA,
          workerId: "race-conn-A",
          now: () => clock.now(),
        });
        const raceWorkerB = new DecisionNotificationSenderWorker({
          store: storeB,
          adapter: raceAdapterB,
          workerId: "race-conn-B",
          now: () => clock.now(),
        });
        const [rA, rB] = await Promise.all([raceWorkerA.runOnce(), raceWorkerB.runOnce()]);
        assert.equal(rA.claimedCount + rB.claimedCount, 1);
        assert.equal(rA.sentCount + rB.sentCount, 1);
        assert.equal(raceAdapterA.recordedRequests.length + raceAdapterB.recordedRequests.length, 1);
        assert.equal(getDecisionNotificationByDecision(storeA, paused2.report!.pendingDecisionId!)?.status, "sent");
      } finally {
        storeA.close();
        storeB.close();
      }
    });
  });

  it("isolates corrupted decision, task config, and event records across claim, pre-send verification, and commit without blocking healthy notifications", async () => {
    // Phase 1: Claim phase isolation.
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const clock = createManualV02CClock(1_800_000_000_000);

      const tBadDecision = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        workspaceKey: "ws-corrupt-claim-1",
        scenario: "human_ambiguity",
        clock,
      });
      clock.advance(1_000);
      const tBadTaskConfig = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        workspaceKey: "ws-corrupt-claim-2",
        scenario: "human_ambiguity_test_plan",
        clock,
      });
      clock.advance(1_000);
      const tBadEvent = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        workspaceKey: "ws-corrupt-claim-3",
        scenario: "human_ambiguity_develop",
        clock,
      });
      clock.advance(1_000);
      const tHealthy = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        workspaceKey: "ws-corrupt-claim-4",
        scenario: "human_ambiguity_review",
        clock,
      });

      const rawDb = new DatabaseSync(dbPath);
      try {
        rawDb
          .prepare("UPDATE v02c_decisions SET options_json = '{broken' WHERE decision_id = ?")
          .run(tBadDecision.report!.pendingDecisionId!);
        rawDb
          .prepare("UPDATE tasks SET config_snapshot_json = '{broken' WHERE task_id = ?")
          .run(tBadTaskConfig.taskId);
        rawDb
          .prepare("UPDATE events SET payload_json = '{broken' WHERE task_id = ? AND event_type = 'decision_requested'")
          .run(tBadEvent.taskId);
      } finally {
        rawDb.close();
      }

      const store = new SqliteStateStore({ dbPath });
      try {
        const adapter = new LocalMockNotificationAdapter({ defaultBehavior: { mode: "sent" } });
        const worker = new DecisionNotificationSenderWorker({
          store,
          adapter,
          workerId: "worker-claim-isolation",
          now: () => clock.now(),
        });
        const cycle = await worker.runOnce();
        assert.equal(cycle.claimedCount, 1);
        assert.equal(cycle.sentCount, 1);
        assert.ok(cycle.skippedIneligible.length + cycle.skippedCorrupted.length >= 3);
        const healthyNotif = getDecisionNotificationByDecision(store, tHealthy.report!.pendingDecisionId!)!;
        assert.equal(healthyNotif.status, "sent");
        assert.deepEqual(
          adapter.recordedRequests.map((r) => r.notificationId),
          [healthyNotif.notificationId],
        );
      } finally {
        store.close();
      }
    });

    // Phase 2: Pre-send verification isolation (decision options_json corrupted AFTER claim).
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const clock = createManualV02CClock(1_800_000_000_000);

      const tCorruptAfterClaim = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        workspaceKey: "ws-corrupt-presend-1",
        scenario: "human_ambiguity",
        clock,
      });
      clock.advance(1_000);
      const tHealthySibling = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        workspaceKey: "ws-corrupt-presend-2",
        scenario: "human_ambiguity_develop",
        clock,
      });

      const store = new SqliteStateStore({ dbPath });
      try {
        const badDecisionId = tCorruptAfterClaim.report!.pendingDecisionId!;
        const badNotif = getDecisionNotificationByDecision(store, badDecisionId)!;
        const healthyNotif = getDecisionNotificationByDecision(store, tHealthySibling.report!.pendingDecisionId!)!;
        const adapter = new LocalMockNotificationAdapter({ defaultBehavior: { mode: "sent" } });
        const worker = new DecisionNotificationSenderWorker({
          store,
          adapter,
          workerId: "worker-presend-isolation",
          now: () => clock.now(),
          hooks: {
            afterClaim: (claimed) => {
              if (claimed.notificationId === badNotif.notificationId) {
                const rawDb = new DatabaseSync(dbPath);
                try {
                  rawDb
                    .prepare("UPDATE v02c_decisions SET options_json = '{broken' WHERE decision_id = ?")
                    .run(badDecisionId);
                } finally {
                  rawDb.close();
                }
              }
            },
          },
        });
        const cycle = await worker.runOnce();
        assert.equal(cycle.claimedCount, 2);
        assert.equal(cycle.needsInspectionCount, 1);
        assert.equal(cycle.sentCount, 1);
        assert.equal(getDecisionNotification(store, badNotif.notificationId)?.status, "needs_inspection");
        assert.equal(getDecisionNotification(store, healthyNotif.notificationId)?.status, "sent");
        assert.deepEqual(
          adapter.recordedRequests.map((r) => r.notificationId),
          [healthyNotif.notificationId],
        );
      } finally {
        store.close();
      }
    });

    // Phase 3: Commit phase isolation (decision options_json corrupted during in-flight retryable failure).
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const clock = createManualV02CClock(1_800_000_000_000);

      const tCorruptInFlight = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        workspaceKey: "ws-corrupt-commit-1",
        scenario: "human_ambiguity",
        clock,
      });
      clock.advance(1_000);
      const tHealthySibling = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        workspaceKey: "ws-corrupt-commit-2",
        scenario: "human_ambiguity_review",
        clock,
      });

      const store = new SqliteStateStore({ dbPath });
      try {
        const badDecisionId = tCorruptInFlight.report!.pendingDecisionId!;
        const badNotif = getDecisionNotificationByDecision(store, badDecisionId)!;
        const healthyNotif = getDecisionNotificationByDecision(store, tHealthySibling.report!.pendingDecisionId!)!;
        const adapter = new LocalMockNotificationAdapter({
          behaviors: [
            {
              mode: "failed",
              retryable: true,
              errorCode: "transient_failure",
              errorSummary: "临时故障。",
            },
            { mode: "sent" },
          ],
          onSendStart: (req) => {
            if (req.notificationId === badNotif.notificationId) {
              const rawDb = new DatabaseSync(dbPath);
              try {
                rawDb
                  .prepare("UPDATE v02c_decisions SET options_json = '{broken' WHERE decision_id = ?")
                  .run(badDecisionId);
              } finally {
                rawDb.close();
              }
            }
          },
        });
        const worker = new DecisionNotificationSenderWorker({
          store,
          adapter,
          workerId: "worker-commit-isolation",
          now: () => clock.now(),
        });
        const cycle = await worker.runOnce();
        assert.equal(cycle.claimedCount, 2);
        assert.equal(cycle.failedCount, 1);
        assert.equal(cycle.sentCount, 1);
        assert.equal(getDecisionNotification(store, badNotif.notificationId)?.status, "failed");
        assert.equal(getDecisionNotification(store, badNotif.notificationId)?.leaseOwner, null);
        assert.equal(getDecisionNotification(store, healthyNotif.notificationId)?.status, "sent");
      } finally {
        store.close();
      }
    });
  });

  it("validates and redacts notificationId, workerId, leaseOwner, errorCode, and externalMessageId without leaking extraSecrets across request, context, audit, and SQLite", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const clock = createManualV02CClock(1_800_000_000_000);

      const secretWorker = "EXTRA_WORKER_SECRET_771";
      const secretErrCode = "extra_secret_err_code_882";
      const secretMsgId = "EXTRA_MSG_SECRET_993";
      const secretNotif = "EXTRA_NOTIF_SECRET_664";
      const allSecrets = [secretWorker, secretErrCode, secretMsgId, secretNotif];

      const store = new SqliteStateStore({ dbPath, extraSecrets: allSecrets });
      try {
        const tFail = await runV02CFourRoleTask({
          evidenceBaseDir: evidenceDir,
          stateDbPath: dbPath,
          workspaceKey: "ws-meta-1",
          scenario: "human_ambiguity",
          clock,
        });
        clock.advance(1_000);
        const tBadMsg = await runV02CFourRoleTask({
          evidenceBaseDir: evidenceDir,
          stateDbPath: dbPath,
          workspaceKey: "ws-meta-2",
          scenario: "human_ambiguity_test_plan",
          clock,
        });
        clock.advance(1_000);
        const tBadRow = await runV02CFourRoleTask({
          evidenceBaseDir: evidenceDir,
          stateDbPath: dbPath,
          workspaceKey: "ws-meta-3",
          scenario: "human_ambiguity_develop",
          clock,
        });
        clock.advance(1_000);
        const tHealthy = await runV02CFourRoleTask({
          evidenceBaseDir: evidenceDir,
          stateDbPath: dbPath,
          workspaceKey: "ws-meta-4",
          scenario: "human_ambiguity_review",
          clock,
        });

        const nFail = getDecisionNotificationByDecision(store, tFail.report!.pendingDecisionId!)!;
        const nBadMsg = getDecisionNotificationByDecision(store, tBadMsg.report!.pendingDecisionId!)!;
        const nBadRow = getDecisionNotificationByDecision(store, tBadRow.report!.pendingDecisionId!)!;
        const nHealthy = getDecisionNotificationByDecision(store, tHealthy.report!.pendingDecisionId!)!;

        // 1. Reject unsafe workerId and adapterId containing extraSecrets without echoing the secret.
        const baseAdapter = new LocalMockNotificationAdapter({ defaultBehavior: { mode: "sent" } });
        assert.throws(() => {
          new DecisionNotificationSenderWorker({
            store,
            adapter: baseAdapter,
            workerId: `worker-${secretWorker}`,
          });
        }, (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.equal(err.message.includes(secretWorker), false);
          return true;
        });
        assert.throws(() => {
          claimNextDecisionNotification(store, {
            workerId: `worker-${secretWorker}`,
            now: () => clock.now(),
          });
        }, (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.equal(err.message.includes(secretWorker), false);
          return true;
        });
        const secretAdapter: DecisionNotificationAdapter = {
          adapterId: `adapter-${secretWorker}`,
          deliverySource: "mock",
          supportedChannels: ["local_outbox"],
          send: async () => ({ outcome: "ambiguous", deliverySource: "mock" }),
        };
        assert.throws(() => {
          new DecisionNotificationSenderWorker({
            store,
            adapter: secretAdapter,
            workerId: "worker-safe-1",
          });
        }, (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.equal(err.message.includes(secretWorker), false);
          return true;
        });

        // 2. Reject unsafe leaseOwner, lastErrorCode, externalMessageId in updateDecisionNotificationStatus.
        assert.throws(() => {
          updateDecisionNotificationStatus(store, {
            notificationId: nHealthy.notificationId,
            status: "sending",
            now: () => clock.now(),
            leaseOwner: `lease-${secretWorker}`,
            updatedAt: new Date(clock.now()).toISOString(),
          });
        }, (err: unknown) => err instanceof Error && !err.message.includes(secretWorker));
        assert.throws(() => {
          updateDecisionNotificationStatus(store, {
            notificationId: nHealthy.notificationId,
            status: "sending",
            now: () => clock.now(),
            lastErrorCode: secretErrCode,
            updatedAt: new Date(clock.now()).toISOString(),
          });
        }, (err: unknown) => err instanceof Error && !err.message.includes(secretErrCode));
        assert.throws(() => {
          updateDecisionNotificationStatus(store, {
            notificationId: nHealthy.notificationId,
            status: "sending",
            now: () => clock.now(),
            externalMessageId: `mock:${secretMsgId}`,
            updatedAt: new Date(clock.now()).toISOString(),
          });
        }, (err: unknown) => err instanceof Error && !err.message.includes(secretMsgId));

        // 3. Tamper one row's notification_id with an extraSecret -> isolated without leaking in audit.
        const rawDb = new DatabaseSync(dbPath);
        try {
          rawDb
            .prepare("UPDATE decision_notifications SET notification_id = ? WHERE notification_id = ?")
            .run(`notif-${secretNotif}`, nBadRow.notificationId);
        } finally {
          rawDb.close();
        }

        // 4. Adapter returns secret-contaminated errorCode/errorSummary and secret-contaminated externalMessageId.
        const hookOutcomes: NormalizedDeliveryOutcome[] = [];
        const capturedContexts: string[] = [];
        const adapter = new LocalMockNotificationAdapter({
          adapterId: "safe_meta_mock",
          behaviors: [
            {
              mode: "failed",
              retryable: false,
              errorCode: secretErrCode,
              errorSummary: `Provider failed with ${secretWorker} and ${secretErrCode}`,
            },
            {
              mode: "sent",
              externalMessageId: `mock:${secretMsgId}`,
            },
            { mode: "sent" },
          ],
          onSendStart: (_req, ctx) => {
            capturedContexts.push(JSON.stringify({ leaseOwner: ctx.leaseOwner, leaseExpiresAt: ctx.leaseExpiresAt }));
          },
        });
        const worker = new DecisionNotificationSenderWorker({
          store,
          adapter,
          workerId: "worker-meta-safe",
          now: () => clock.now(),
          hooks: {
            afterAdapterSend: (_notif, outcome) => {
              hookOutcomes.push(outcome);
            },
          },
        });
        const cycle = await worker.runOnce();
        assert.equal(cycle.skippedCorrupted.length, 1);
        assert.equal(cycle.claimedCount, 3);
        assert.equal(cycle.failedCount, 1);
        assert.equal(cycle.needsInspectionCount, 1);
        assert.equal(cycle.sentCount, 1);

        assert.equal(getDecisionNotification(store, nFail.notificationId)?.lastErrorCode, "delivery_failed");
        assert.equal(getDecisionNotification(store, nBadMsg.notificationId)?.status, "needs_inspection");
        assert.equal(getDecisionNotification(store, nBadMsg.notificationId)?.lastErrorCode, "invalid_external_message_id");
        assert.equal(getDecisionNotification(store, nBadMsg.notificationId)?.externalMessageId, null);
        assert.equal(getDecisionNotification(store, nHealthy.notificationId)?.status, "sent");

        // Verify ZERO extraSecrets leak across requests, contexts, hooks, worker audit, adapter audit, inspection, or SQLite.
        const inspected = inspectDecisionNotifications(store);
        const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
        let allPersistedRowsJson = "";
        try {
          allPersistedRowsJson = JSON.stringify(
            verifyDb.prepare("SELECT * FROM decision_notifications WHERE notification_id != ?").all(`notif-${secretNotif}`),
          );
        } finally {
          verifyDb.close();
        }
        const auditBlobs = [
          JSON.stringify(adapter.recordedRequests),
          JSON.stringify(capturedContexts),
          JSON.stringify(adapter.recordedAttempts),
          JSON.stringify(hookOutcomes),
          JSON.stringify(cycle),
          JSON.stringify(inspected),
          allPersistedRowsJson,
        ];
        for (const secret of allSecrets) {
          for (const blob of auditBlobs) {
            assert.equal(blob.includes(secret), false, `Extra secret leaked: ${secret}`);
          }
        }
      } finally {
        store.close();
      }
    });
  });

  it("waits for standalone runOnce and combined start+runOnce in stop(), blocks new consumption while stopping, and prevents post-stop DB writebacks", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const clock = createManualV02CClock(1_800_000_000_000);

      const p1 = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        workspaceKey: "ws-stop-1",
        scenario: "human_ambiguity",
        clock,
      });
      clock.advance(1_000);
      const p2 = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        workspaceKey: "ws-stop-2",
        scenario: "human_ambiguity_test_plan",
        clock,
      });

      const store = new SqliteStateStore({ dbPath });
      try {
        const n1 = getDecisionNotificationByDecision(store, p1.report!.pendingDecisionId!)!;
        const n2 = getDecisionNotificationByDecision(store, p2.report!.pendingDecisionId!)!;

        // Case A: Standalone runOnce (with batch size 5) + background start() running simultaneously.
        let send1Started = false;
        let commitAfterStop = false;
        let stopResolved = false;
        const release1: { fn: (() => void) | null } = { fn: null };

        const adapter = new LocalMockNotificationAdapter({
          defaultBehavior: {
            mode: "custom",
            handler: async (request) => {
              send1Started = true;
              await new Promise<void>((resolve) => {
                release1.fn = resolve;
              });
              return {
                outcome: "sent",
                deliverySource: "mock",
                realDeliveryVerified: false,
                externalMessageId: `mock:stop:${request.notificationId}`,
              };
            },
          },
        });
        const worker = new DecisionNotificationSenderWorker({
          store,
          adapter,
          workerId: "worker-stop-standalone",
          pollIntervalMs: 15,
          maxBatchSize: 5,
          now: () => clock.now(),
          hooks: {
            afterAdapterSend: async () => {
              await new Promise((resolve) => setTimeout(resolve, 25));
              if (stopResolved) {
                commitAfterStop = true;
              }
            },
          },
        });

        // Start standalone runOnce first, then also start background loop.
        const runOncePromise = worker.runOnce({ maxBatchSize: 5 });
        await waitForCondition(() => send1Started);
        worker.start();
        assert.equal(worker.isRunning, true);

        const stopPromise = worker.stop({ timeoutMs: 2_000 }).then((res) => {
          stopResolved = true;
          return res;
        });

        // While stopping, new runOnce() and start() must be refused.
        await assert.rejects(() => worker.runOnce(), /stopping/i);
        assert.throws(() => worker.start(), /stopping/i);

        // stop() must NOT resolve while standalone runOnce() is still in flight (even after background loop exits).
        await new Promise((resolve) => setTimeout(resolve, 40));
        assert.equal(stopResolved, false);

        assert.ok(release1.fn !== null);
        release1.fn();

        const [stopResult, runOnceResult] = await Promise.all([stopPromise, runOncePromise]);
        assert.equal(stopResult.stopped, true);
        assert.equal(stopResult.wasRunning, true);
        assert.equal(stopResult.waitedForInFlight, true);
        assert.equal(stopResult.timedOut, false);
        assert.equal(commitAfterStop, false);
        assert.equal(runOnceResult.claimedCount, 1);
        assert.equal(runOnceResult.sentCount, 1);

        // Notification 1 was committed BEFORE stop() returned; Notification 2 was NEVER claimed during stop.
        assert.equal(getDecisionNotification(store, n1.notificationId)?.status, "sent");
        assert.equal(getDecisionNotification(store, n2.notificationId)?.status, "pending");
        assert.equal(getDecisionNotification(store, n2.notificationId)?.attemptCount, 0);

        // Case B: Standalone runOnce WITHOUT start() -> stop() still waits for it to finish and commit.
        let send2Started = false;
        let stop2Resolved = false;
        const release2: { fn: (() => void) | null } = { fn: null };
        const adapter2 = new LocalMockNotificationAdapter({
          defaultBehavior: {
            mode: "custom",
            handler: async (request) => {
              send2Started = true;
              await new Promise<void>((resolve) => {
                release2.fn = resolve;
              });
              return {
                outcome: "sent",
                deliverySource: "mock",
                realDeliveryVerified: false,
                externalMessageId: `mock:stop2:${request.notificationId}`,
              };
            },
          },
        });
        const worker2 = new DecisionNotificationSenderWorker({
          store,
          adapter: adapter2,
          workerId: "worker-stop-only-runonce",
          now: () => clock.now(),
        });
        const run2Promise = worker2.runOnce();
        await waitForCondition(() => send2Started);
        const stop2Promise = worker2.stop({ timeoutMs: 2_000 }).then((res) => {
          stop2Resolved = true;
          return res;
        });
        await new Promise((resolve) => setTimeout(resolve, 30));
        assert.equal(stop2Resolved, false);
        assert.ok(release2.fn !== null);
        release2.fn();
        const [stop2Res, run2Res] = await Promise.all([stop2Promise, run2Promise]);
        assert.equal(stop2Res.stopped, true);
        assert.equal(stop2Res.wasRunning, false);
        assert.equal(stop2Res.waitedForInFlight, true);
        assert.equal(run2Res.sentCount, 1);
        assert.equal(getDecisionNotification(store, n2.notificationId)?.status, "sent");
      } finally {
        store.close();
      }
    });
  });

  it("enforces worker channel narrowing against adapter.supportedChannels and validates channel at both claim and pre-send", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const clock = createManualV02CClock(1_800_000_000_000);

      const pFeishu = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        workspaceKey: "ws-ch-feishu",
        scenario: "human_ambiguity",
        clock,
      });
      clock.advance(1_000);
      const pLocal = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        workspaceKey: "ws-ch-local",
        scenario: "human_ambiguity_develop",
        clock,
      });
      clock.advance(1_000);
      const pMutate = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        workspaceKey: "ws-ch-mutate",
        scenario: "human_ambiguity_review",
        clock,
      });

      const store = new SqliteStateStore({ dbPath });
      try {
        const nFeishu = getDecisionNotificationByDecision(store, pFeishu.report!.pendingDecisionId!)!;
        const nLocal = getDecisionNotificationByDecision(store, pLocal.report!.pendingDecisionId!)!;
        const nMutate = getDecisionNotificationByDecision(store, pMutate.report!.pendingDecisionId!)!;

        // Mark the first notification's channel as 'feishu'.
        const rawDb = new DatabaseSync(dbPath);
        try {
          rawDb
            .prepare("UPDATE decision_notifications SET channel = 'feishu' WHERE notification_id = ?")
            .run(nFeishu.notificationId);
        } finally {
          rawDb.close();
        }

        // 1. Worker channels CANNOT expand beyond adapter.supportedChannels and cannot be empty.
        const localOnlyAdapter = new LocalMockNotificationAdapter({
          adapterId: "local_only_mock",
          supportedChannels: ["local_outbox"],
        });
        assert.throws(() => {
          new DecisionNotificationSenderWorker({
            store,
            adapter: localOnlyAdapter,
            channels: ["feishu"],
          });
        }, /not supported by adapter/);
        assert.throws(() => {
          new DecisionNotificationSenderWorker({
            store,
            adapter: localOnlyAdapter,
            channels: ["local_outbox", "feishu"],
          });
        }, /not supported by adapter/);
        assert.throws(() => {
          new DecisionNotificationSenderWorker({
            store,
            adapter: localOnlyAdapter,
            channels: [],
          });
        }, /must not be empty/);

        // 2. Worker narrowing a multi-channel adapter to ['local_outbox'] must NOT touch 'feishu' notifications.
        const dualChannelAdapter = new LocalMockNotificationAdapter({
          adapterId: "dual_channel_mock",
          supportedChannels: ["local_outbox", "feishu"],
          defaultBehavior: { mode: "sent" },
        });
        const narrowedWorker = new DecisionNotificationSenderWorker({
          store,
          adapter: dualChannelAdapter,
          workerId: "worker-narrow-local",
          channels: ["local_outbox"],
          now: () => clock.now(),
          hooks: {
            afterClaim: (claimed) => {
              // Mutate nMutate's channel to 'feishu' after claim to verify pre-send channel check blocks adapter.send.
              if (claimed.notificationId === nMutate.notificationId) {
                const mutateDb = new DatabaseSync(dbPath);
                try {
                  mutateDb
                    .prepare("UPDATE decision_notifications SET channel = 'feishu' WHERE notification_id = ?")
                    .run(nMutate.notificationId);
                } finally {
                  mutateDb.close();
                }
              }
            },
          },
        });

        const cycle = await narrowedWorker.runOnce();
        assert.equal(cycle.claimedCount, 2);
        assert.equal(cycle.sentCount, 1);
        assert.equal(cycle.needsInspectionCount, 1);
        assert.deepEqual(
          dualChannelAdapter.recordedRequests.map((r) => r.notificationId),
          [nLocal.notificationId],
        );

        // Feishu notification was completely untouched (pending, 0 attempts).
        const feishuAfter = getDecisionNotification(store, nFeishu.notificationId)!;
        assert.equal(feishuAfter.status, "pending");
        assert.equal(feishuAfter.attemptCount, 0);
        assert.equal(feishuAfter.leaseOwner, null);

        // Local notification succeeded; mutated-channel notification was blocked pre-send.
        assert.equal(getDecisionNotification(store, nLocal.notificationId)?.status, "sent");
        const mutateAfter = getDecisionNotification(store, nMutate.notificationId)!;
        assert.equal(mutateAfter.status, "needs_inspection");
        assert.equal(mutateAfter.lastErrorCode, "unsupported_channel");
      } finally {
        store.close();
      }
    });
  });

  for (const [trigger, reply] of [
    ["send", "sent"], ["send", "retryable"], ["send", "reject"],
    ["stop", "sent"], ["stop", "retryable"], ["stop", "reject"],
    ["abort", "sent"], ["abort", "retryable"],
  ] as const) {
    it(`keeps ${trigger} interruption authoritative when the abort listener responds with ${reply}`, async () => {
      await withPendingNotifications(["timeout-case"], async (store, now) => {
        let calls = 0;
        const adapter: DecisionNotificationAdapter = {
          adapterId: "abort_listener",
          supportedChannels: ["local_outbox"],
          deliverySource: "mock",
          send(_request, { signal }) {
            calls++;
            return new Promise((resolve, reject) => {
              signal.addEventListener("abort", () => {
                if (reply === "reject") reject(new Error("aborted"));
                else if (reply === "sent") resolve({
                  outcome: "sent", deliverySource: "mock", realDeliveryVerified: false, externalMessageId: "mock:late",
                });
                else resolve({
                  outcome: "failed", deliverySource: "mock", retryable: true,
                  errorCode: "transport_closed", errorSummary: "已中断",
                });
              }, { once: true });
            });
          },
        };
        const worker = new DecisionNotificationSenderWorker({
          store, now, adapter, sendTimeoutMs: trigger === "send" ? 25 : 2_000, retryDelayMs: 0,
        });
        const pending = worker.runOnce();
        if (trigger !== "send") {
          const stop = await worker.stop({ timeoutMs: trigger === "stop" ? 25 : 1_000, abortInFlight: trigger === "abort" });
          assert.equal(stop.abortedInFlight, true);
          assert.equal(stop.timedOut, trigger === "stop");
        }
        const cycle = await pending;
        assert.equal(cycle.needsInspectionCount, 1);
        assert.equal((await worker.runOnce()).claimedCount, 0);
        assert.equal(calls, 1);
        const [row] = listDecisionNotifications(store);
        assert.ok(row);
        assert.equal(row.status, "needs_inspection");
        assert.equal(row.lastErrorCode, trigger === "abort" ? "adapter_aborted" : "adapter_timeout");
        assert.equal(row.nextAttemptAt, null);
        assert.equal(row.externalMessageId, null);
      });
    });
  }

  for (const mode of ["manual", "background"] as const) {
    it(`tracks the ${mode} cycle before a synchronous send callback can reenter or stop it`, async () => {
      await withPendingNotifications(["first", "second"], async (store, now) => {
        let stop: ReturnType<DecisionNotificationSenderWorker["stop"]> | undefined;
        let reentry: Promise<string> | undefined;
        const adapter = new LocalMockNotificationAdapter({
          defaultBehavior: { mode: "sent", delayMs: 25 },
          onSendStart: () => {
            if (adapter.recordedRequests.length !== 1) return;
            reentry = worker.runOnce().then(() => "accepted", (err: unknown) => String(err));
            stop = worker.stop({ timeoutMs: 2_000 });
          },
        });
        const worker = new DecisionNotificationSenderWorker({ store, now, adapter });
        const cycle = mode === "manual" ? worker.runOnce() : worker.start();
        try {
          await waitForCondition(() => stop !== undefined);
          const result = await stop;
          assert.ok(result?.stopped && result.waitedForInFlight);
          assert.equal(worker.hasInFlightCycle, false);
          assert.equal(worker.isRunning, false);
          assert.match(await reentry ?? "", /active cycle/);
          assert.equal(adapter.recordedRequests.length, 1);
          assert.deepEqual(listDecisionNotifications(store).map(n => n.status), ["sent", "pending"]);
        } finally {
          await worker.stop();
          await cycle;
        }
      });
    });
  }

  it("uses only task aliases for corrupted, exhausted and ineligible custom tasks", async () => {
    const ids = ["secret_date", "secret_count", "secret_decision", "ordinary_custom_id"];
    await withPendingNotifications(ids, async (store, now) => {
      const aliases = listDecisionNotifications(store).map(n => n.payload.taskId).sort();
      store.runInTransactionWithConnection(db => {
        db.prepare("UPDATE decision_notifications SET next_attempt_at='bad' WHERE task_id=?").run(ids[0]!);
        db.prepare("UPDATE decision_notifications SET attempt_count=max_attempts WHERE task_id=?").run(ids[1]!);
        db.prepare("UPDATE v02c_decisions SET options_json='[]' WHERE task_id=?").run(ids[2]!);
        db.prepare("UPDATE decision_notifications SET payload_sha256='bad' WHERE task_id=?").run(ids[3]!);
      });
      const adapter = new LocalMockNotificationAdapter();
      const cycle = await new DecisionNotificationSenderWorker({ store, now, adapter }).runOnce();
      assert.equal(adapter.recordedRequests.length, 0);
      const skipped = [...cycle.skippedCorrupted, ...cycle.skippedIneligible];
      assert.deepEqual(skipped.map(n => n.taskId).sort(), aliases);
      for (const id of ids) assert.equal(JSON.stringify(cycle).includes(id), false);
    }, ids.slice(0, 3));
  });

  it("rejects channel drift even when both channels are supported", async () => {
    await withPendingNotifications(["local", "remote"], async (store, now) => {
      store.runInTransactionWithConnection(db => {
        db.prepare("UPDATE decision_notifications SET channel='feishu' WHERE task_id='remote'").run();
      });
      const adapter = new LocalMockNotificationAdapter({ supportedChannels: ["local_outbox", "feishu"] });
      const cycle = await new DecisionNotificationSenderWorker({
        store, now, adapter,
        hooks: {
          beforeAdapterSend: async n => {
            await Promise.resolve();
            store.runInTransactionWithConnection(db => {
              db.prepare("UPDATE decision_notifications SET channel=? WHERE notification_id=?")
                .run(n.channel === "feishu" ? "local_outbox" : "feishu", n.notificationId);
            });
          },
        },
      }).runOnce();
      assert.equal(adapter.recordedRequests.length, 0);
      assert.equal(cycle.needsInspectionCount, 2);
      assert.ok(listDecisionNotifications(store).every(n => n.status === "needs_inspection" && !n.leaseOwner));
    });
  });

  for (const mode of ["immediate", "microtask", "throw"] as const) {
    it(`enforces the elapsed deadline for a blocking ${mode} adapter`, async () => {
      await withPendingNotifications(["slow"], async (store, now) => {
        const adapter = new LocalMockNotificationAdapter({
          defaultBehavior: { mode: "custom", handler: async () => {
            if (mode === "microtask") await Promise.resolve();
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 55);
            if (mode === "throw") throw new Error("late");
            if (mode === "immediate") return {
              outcome: "sent", deliverySource: "mock", realDeliveryVerified: false, externalMessageId: "mock:late",
            };
            return { outcome: "failed", deliverySource: "mock", retryable: true, errorCode: "busy", errorSummary: "忙" };
          } },
        });
        const worker = new DecisionNotificationSenderWorker({ store, now, adapter, sendTimeoutMs: 25, retryDelayMs: 0 });
        const cycle = await worker.runOnce();
        assert.equal(cycle.needsInspectionCount, 1);
        assert.equal((await worker.runOnce()).claimedCount, 0);
        assert.equal(adapter.recordedRequests.length, 1);
        assert.equal(listDecisionNotifications(store)[0]?.lastErrorCode, "adapter_timeout");
      });
    });
  }

  for (const hook of ["afterClaim", "beforeAdapterSend", "afterAdapterSend"] as const) {
    it(`binds the original lease deadline through ${hook}`, async () => {
      const marker = "synthetic_private_time";
      await withPendingNotifications(["bad", "extended", "healthy"], async (store, now) => {
        const dirty = new Date(now() + 30_000).toUTCString() + " (" + marker + ")";
        const adapter = new LocalMockNotificationAdapter();
        let time = now();
        const worker = new DecisionNotificationSenderWorker({
          store, now: () => time, adapter, leaseDurationMs: 500,
          hooks: { [hook]: (n: DecisionNotificationRecord) => {
            if (n.taskId === "healthy") return;
            const expiry = n.taskId === "bad" ? dirty : new Date(time + 5_000).toISOString();
            store.runInTransactionWithConnection(db => {
              db.prepare("UPDATE decision_notifications SET lease_expires_at=? WHERE notification_id=?")
                .run(expiry, n.notificationId);
            });
            if (n.taskId === "extended") time += 501;
          } },
        });
        const cycle = await worker.runOnce();
        assert.equal(cycle.sentCount, 1);
        assert.equal(adapter.recordedRequests.length, hook === "afterAdapterSend" ? 3 : 1);
        assert.equal(JSON.stringify([cycle, adapter.recordedAttempts, inspectDecisionNotifications(store)]).includes(marker), false);
        assert.equal(listDecisionNotifications(store).find(n => n.taskId === "healthy")?.status, "sent");
      }, [marker]);
    });
  }

  it("rejects noncanonical lease timestamps without echoing them", async () => {
    await withPendingNotifications(["setter"], async (store, now) => {
      const n = listDecisionNotifications(store)[0]!;
      assert.throws(() => updateDecisionNotificationStatus(store, {
        notificationId: n.notificationId, status: "sending", now, updatedAt: n.createdAt,
        leaseOwner: "safe-worker", leaseExpiresAt: new Date(now() + 30_000).toUTCString() + " (private_marker)",
      }), (err: unknown) => err instanceof Error && !err.message.includes("private_marker"));
      assert.equal(listDecisionNotifications(store)[0]?.status, "pending");
    });
  });

  for (const mode of ["failed", "sent"] as const) {
    it(`rejects in-flight channel changes on ${mode} writeback`, async () => {
      await withPendingNotifications(["changed"], async (store, now) => {
        const adapter = new LocalMockNotificationAdapter({
          supportedChannels: ["local_outbox", "feishu"],
          behaviors: [mode === "failed" ? { mode, retryable: true } : { mode }],
        });
        const worker = new DecisionNotificationSenderWorker({
          store, now, adapter, retryDelayMs: 0,
          hooks: { afterAdapterSend: () => {
            store.runInTransactionWithConnection(db => {
              db.prepare("UPDATE decision_notifications SET channel='feishu'").run();
            });
          } },
        });
        const result = await worker.runOnce();
        assert.equal(result.needsInspectionCount, 1);
        assert.equal((await worker.runOnce()).claimedCount, 0);
        assert.deepEqual(adapter.recordedRequests.map(r => r.channel), ["local_outbox"]);
        const row = listDecisionNotifications(store)[0]!;
        assert.equal(row.externalMessageId, null);
        assert.equal(row.nextAttemptAt, null);
        assert.equal(row.leaseOwner, null);
      });
    });
  }

  it("rejects untyped mock result fields before recording them", async () => {
    const marker = "synthetic_invalid_result";
    await withPendingNotifications(["source", "verified", "retry"], async (store, now) => {
      const adapter = new LocalMockNotificationAdapter({
        behaviors: ["deliverySource", "realDeliveryVerified", "retryable"].map(field => ({
          mode: "custom", handler: () => {
            const result = field === "retryable"
              ? { outcome: "failed", deliverySource: "mock", retryable: true, errorCode: "busy", errorSummary: "忙" } as const
              : { outcome: "sent", deliverySource: "mock", realDeliveryVerified: false, externalMessageId: "mock:test" } as const;
            return { ...result, [field]: marker };
          },
        })),
      });
      const cycle = await new DecisionNotificationSenderWorker({ store, now, adapter }).runOnce();
      assert.equal(cycle.needsInspectionCount, 3);
      assert.equal(adapter.recordedAttempts.length, 3);
      assert.equal(JSON.stringify([adapter.recordedAttempts, cycle, listDecisionNotifications(store)]).includes(marker), false);
    }, [marker]);
  });

  it("isolates arbitrary adapter rejections including non-coercible values", async () => {
    await withPendingNotifications(["nullproto", "object", "getter", "healthy"], async (store, now) => {
      const errors: unknown[] = [Object.create(null), { toString: 1 },
        Object.defineProperty(new Error(), "message", { get() { throw new Error("getter"); } })];
      const adapter: DecisionNotificationAdapter = {
        adapterId: "odd_errors", deliverySource: "mock", supportedChannels: ["local_outbox"],
        async send() {
          if (errors.length) throw errors.shift();
          return { outcome: "sent", deliverySource: "mock", realDeliveryVerified: false, externalMessageId: "mock:ok" };
        },
      };
      const result = await new DecisionNotificationSenderWorker({ store, now, adapter }).runOnce();
      assert.equal(result.needsInspectionCount, 3);
      assert.equal(result.sentCount, 1);
    });
  });

  for (const hook of ["afterClaim", "beforeAdapterSend"] as const) {
    for (const mode of ["abort", "timeout", "graceful"] as const) {
      it(`honors ${mode} stop during ${hook} before dispatch`, async () => {
        await withPendingNotifications(["first", "second"], async (store, now) => {
          const adapter = new LocalMockNotificationAdapter();
          let release!: () => void;
          const gate = new Promise<void>(resolve => { release = resolve; });
          const worker = new DecisionNotificationSenderWorker({ store, now, adapter, hooks: { [hook]: () => gate } });
          const pending = worker.runOnce();
          const stopping = worker.stop({ abortInFlight: mode === "abort", timeoutMs: mode === "timeout" ? 20 : 2_000 });
          if (mode === "timeout") assert.equal((await stopping).timedOut, true);
          release();
          await pending;
          const stopped = await stopping;
          const graceful = mode === "graceful";
          assert.equal(stopped.abortedInFlight, !graceful);
          assert.equal(adapter.recordedRequests.length, graceful ? 1 : 0);
          const [first, second] = listDecisionNotifications(store);
          assert.equal(first?.leaseOwner, null);
          assert.equal(first?.status, graceful ? "sent" : "pending");
          assert.equal(first?.attemptCount, graceful ? 1 : 0);
          assert.equal(second?.attemptCount, 0);
          assert.equal((await worker.runOnce()).sentCount, graceful ? 1 : 2);
        });
      });
    }
  }

  for (const expired of [false, true]) {
    it(`rechecks the decision before restoring an interrupted retry (expired=${expired})`, async () => {
      await withPendingNotifications(["retry-stop"], async (store, now) => {
        let time = now();
        const adapter = new LocalMockNotificationAdapter({ behaviors: [{ mode: "failed", retryable: true }] });
        const options = { store, adapter, now: () => time, retryDelayMs: 100 };
        const first = new DecisionNotificationSenderWorker(options);
        assert.equal((await first.runOnce()).retryScheduledCount, 1);
        const retry = listDecisionNotifications(store)[0]!;
        time += 100;
        const deadline = Date.parse(retry.payload.expiresAt);
        const worker = new DecisionNotificationSenderWorker({
          ...options, leaseDurationMs: deadline - time + 1_000,
          hooks: { afterClaim: async () => { await Promise.resolve(); } },
        });
        const pending = worker.runOnce();
        if (expired) time = deadline;
        const stopped = await worker.stop({ abortInFlight: true });
        assert.ok(stopped.stopped && stopped.abortedInFlight);
        const cycle = await pending;
        assert.equal(cycle.attempts[0]?.adapterInvoked, false);
        assert.equal(adapter.recordedRequests.length, 1);
        const row = listDecisionNotifications(store)[0]!;
        assert.equal(row.leaseOwner, null);
        if (expired) {
          assert.equal(row.status, "invalidated");
          assert.equal(row.invalidationReason, "decision_expired");
        } else {
          assert.deepEqual(row, { ...retry, updatedAt: new Date(time).toISOString() });
          assert.equal((await first.runOnce()).sentCount, 1);
          assert.equal(adapter.recordedRequests[1]?.attemptNumber, 2);
        }
      });
    });
  }

  it("releases an interrupted claim even if its pre-send hook rejects", async () => {
    await withPendingNotifications(["hook"], async (store, now) => {
      const adapter = new LocalMockNotificationAdapter();
      const worker = new DecisionNotificationSenderWorker({
        store, now, adapter,
        hooks: { beforeAdapterSend: async () => { await Promise.resolve(); throw new Error("hook stopped"); } },
      });
      const rejected = assert.rejects(worker.runOnce(), /hook stopped/);
      const stopped = await worker.stop({ abortInFlight: true });
      await rejected;
      assert.ok(stopped.stopped && stopped.abortedInFlight);
      const row = listDecisionNotifications(store)[0]!;
      assert.equal(row.status, "pending");
      assert.equal(row.attemptCount, 0);
      assert.equal(row.leaseOwner, null);
      assert.equal(adapter.recordedRequests.length, 0);
    });
  });

  it("keeps a safe mock audit when custom behavior throws an opaque value", async () => {
    await withPendingNotifications(["opaque", "next"], async (store, now) => {
      const adapter = new LocalMockNotificationAdapter({
        behaviors: [{ mode: "custom", handler: () => { throw Object.create(null); } }],
      });
      const cycle = await new DecisionNotificationSenderWorker({ store, now, adapter }).runOnce();
      assert.equal(cycle.needsInspectionCount, 1);
      assert.equal(cycle.sentCount, 1);
      assert.equal(adapter.recordedAttempts.length, 2);
      assert.equal(adapter.recordedAttempts[0]?.errorMessage, "[REDACTED]");
    });
  });

  for (const column of ["lease_owner", "lease_expires_at", "payload_json"] as const) {
    it(`rejects an embedded NUL in ${column} before SQLite text decoding can hide it`, async () => {
      const marker = "synthetic_nul_tail";
      await withPendingNotifications(["corrupt", "healthy"], async (store, now) => {
        const adapter = new LocalMockNotificationAdapter();
        const worker = new DecisionNotificationSenderWorker({
          store, now, adapter,
          hooks: { beforeAdapterSend: n => {
            if (n.taskId !== "corrupt") return;
            store.runInTransactionWithConnection(db => {
              db.prepare(`UPDATE decision_notifications SET ${column} = ${column} || char(0) || ? WHERE notification_id = ?`)
                .run(marker, n.notificationId);
            });
          } },
        });
        const cycle = await worker.runOnce();
        assert.equal(adapter.recordedRequests.length, 1);
        assert.equal(cycle.attempts[0]?.adapterInvoked, false);
        assert.equal(cycle.attempts[0]?.preSendOutcome, "corrupted");
        assert.equal(cycle.attempts[1]?.finalStatus, "sent");
        const inspected = inspectDecisionNotifications(store);
        assert.equal(inspected.corrupted.length, 1);
        assert.equal(JSON.stringify([cycle, adapter.recordedAttempts, inspected]).includes(marker), false);
      }, [marker]);
    });
  }

  for (const hook of ["afterClaim", "beforeAdapterSend"] as const) {
    it(`checks an elapsed stop timeout after a blocking ${hook}`, async () => {
      await withPendingNotifications(["blocked"], async (store, now) => {
        const adapter = new LocalMockNotificationAdapter();
        const worker = new DecisionNotificationSenderWorker({
          store, now, adapter, hooks: { [hook]: async () => {
            await Promise.resolve();
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 55);
          } },
        });
        const pending = worker.runOnce();
        const stop = await worker.stop({ timeoutMs: 20 });
        await pending;
        assert.ok(stop.timedOut && stop.abortedInFlight && !stop.stopped);
        assert.equal(adapter.recordedRequests.length, 0);
        assert.equal(listDecisionNotifications(store)[0]?.attemptCount, 0);
      });
    });
  }

  for (const mode of ["throws", "times out"] as const) {
    it(`isolates mock behavior and audit when the first start callback ${mode}`, async () => {
      await withPendingNotifications(["first", "healthy"], async (store, now) => {
        let invoked = 0;
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const adapter = new LocalMockNotificationAdapter({
          behaviors: [
            { mode: "custom", handler: () => {
              invoked++;
              return { outcome: "failed", deliverySource: "mock", retryable: false, errorCode: "busy", errorSummary: "忙" };
            } },
            { mode: "sent" },
          ],
          onSendStart: () => {
            if (adapter.recordedRequests.length !== 1) return;
            if (mode === "throws") throw Object.create(null);
            return gate;
          },
        });
        const worker = new DecisionNotificationSenderWorker({ store, now, adapter, sendTimeoutMs: 40 });
        await worker.runOnce();
        await worker.stop();
        release();
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(invoked, 0);
        assert.deepEqual(listDecisionNotifications(store).map(n => n.status), ["needs_inspection", "sent"]);
        assert.equal(adapter.recordedAttempts.length, 2);
        assert.equal(adapter.recordedAttempts.find(n => n.sequence === 1)?.result, null);
      });
    });
  }

  it("checks the stop deadline again after the final pre-send write lock", async () => {
    await withPendingNotifications(["locked"], async (store, now) => {
      const adapter = new LocalMockNotificationAdapter();
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const worker = new DecisionNotificationSenderWorker({
        store, now, adapter, hooks: { beforeAdapterSend: () => gate },
      });
      const pending = worker.runOnce();
      const child = spawn(process.execPath, [
        fileURLToPath(new URL("./v04b2OutboxWorker.js", import.meta.url)),
        "hold_write_lock", store.dbPath, String(Date.now() + 700),
      ], { stdio: ["ignore", "pipe", "inherit"] });
      const closed = once(child, "close");
      try {
        const [chunk] = await Promise.race([
          once(child.stdout, "data"),
          closed.then(() => { throw new Error("Lock holder exited before acquiring the lock"); }),
        ]);
        assert.match(String(chunk), /"locked":true/);
        const stopping = worker.stop({ timeoutMs: 25 });
        release();
        const stopped = await stopping;
        const cycle = await pending;
        assert.equal((await closed)[0], 0);
        assert.ok(stopped.timedOut && stopped.abortedInFlight);
        assert.equal(adapter.recordedRequests.length, 0);
        assert.equal(cycle.attempts[0]?.preSendOutcome, "released_before_send");
        assert.equal(listDecisionNotifications(store)[0]?.attemptCount, 0);
      } finally {
        release();
        await Promise.allSettled([pending, closed]);
      }
    });
  });
});

describe("V04-B2-3-1 in-flight delivery writeback integrity", () => {
  for (const mode of ["sent", "failed"] as const) {
    for (const elapsed of [4_999, 5_000]) {
      it(`checks the active attempt on ${mode} at ${elapsed}ms without overwriting damaged evidence`, async () => {
        const cases = ["zero", "increment", "limit", "body", "missing", "corrupt", "rebound", "healthy"] as const;
        await withPendingNotifications(cases, async (store, now) => {
          const peer = new SqliteStateStore({ dbPath: store.dbPath });
          let time = now();
          const read = (id: string) => peer.withReadConnection(db =>
            db.prepare("SELECT * FROM decision_notifications WHERE notification_id=?").get(id),
          );
          const snapshots = new Map<string, ReturnType<typeof read>>();
          const adapter = new LocalMockNotificationAdapter({
            defaultBehavior: mode === "failed" ? { mode, retryable: true } : { mode },
          });
          try {
            const worker = new DecisionNotificationSenderWorker({
              store, adapter, now: () => time, leaseDurationMs: 5_000, retryDelayMs: 60_000,
              hooks: {
                afterAdapterSend: n => {
                  time += elapsed;
                  peer.runInTransactionWithConnection(db => {
                    const set = (sql: string) => db.prepare(
                      "UPDATE decision_notifications SET " + sql + " WHERE notification_id=?",
                    ).run(n.notificationId);
                    switch (n.taskId) {
                      case "zero": set("attempt_count=0"); break;
                      case "increment": set("attempt_count=attempt_count+1"); break;
                      case "limit": set("max_attempts=max_attempts+1"); break;
                      case "missing": set("attempt_binding=NULL"); break;
                      case "corrupt": set("attempt_binding=zeroblob(32)"); break;
                      case "rebound": {
                        // Internally consistent database row, but not the one handed to the adapter.
                        const binding = notificationAttemptBinding({ ...n, attemptCount: 2 });
                        db.prepare("UPDATE decision_notifications SET attempt_count=2, attempt_binding=? WHERE notification_id=?")
                          .run(binding, n.notificationId);
                        break;
                      }
                      case "body": {
                        const json = JSON.stringify({ ...n.payload, summary: "发送期间变更" });
                        db.prepare("UPDATE decision_notifications SET payload_json=?,payload_sha256=? WHERE notification_id=?")
                          .run(json, computeNotificationPayloadSha256(json), n.notificationId);
                        break;
                      }
                    }
                  });
                  const scan = recoverInterruptedDecisionNotifications(peer, {
                    notificationId: n.notificationId, now: () => time,
                  });
                  assert.equal(scan.scannedCount, 1);
                  snapshots.set(n.taskId, read(n.notificationId));
                },
              },
            });
            const result = await worker.runOnce({ maxBatchSize: cases.length });
            assert.equal(result.claimedCount, cases.length);
            assert.equal(result.rejectedWritebackCount, elapsed === 5_000 ? cases.length : cases.length - 1);
            for (const row of listDecisionNotifications(peer)) {
              const audit = result.attempts.find(a => a.notificationId === row.notificationId)!;
              if (row.taskId === "healthy" && elapsed < 5_000) {
                assert.equal(audit.writebackCommitted, true);
                assert.equal(row.status, mode === "sent" ? "sent" : "retry_scheduled");
                continue;
              }
              assert.equal(audit.writebackCommitted, false, row.taskId);
              assert.equal(audit.realDeliveryVerified, false);
              assert.equal(audit.writebackRejectedReason, elapsed < 5_000
                ? "attempt_binding_mismatch" : row.status === "needs_inspection" ? "status_changed" : "lease_expired");
              assert.deepEqual(read(row.notificationId), snapshots.get(row.taskId), row.taskId);
            }
            assert.equal((await worker.runOnce()).claimedCount, 0);
            assert.equal(adapter.recordedRequests.length, cases.length);
          } finally {
            peer.close();
          }
        });
      });
    }
  }

  it("checks the stored binding even on direct commits without a Worker snapshot", async () => {
    await withPendingNotifications(["valid", "missing", "changed"], async (store, now) => {
      for (const id of ["valid", "missing", "changed"]) {
        const { claimed: row } = claimNextDecisionNotification(store, { now, workerId: "direct" });
        assert.ok(row?.leaseOwner && row.leaseExpiresAt);
        assert.equal(row.taskId, id);
        if (id !== "valid") {
          store.runInTransactionWithConnection(db => {
            const sql = id === "missing" ? "attempt_binding=NULL" : "attempt_count=2";
            db.prepare("UPDATE decision_notifications SET " + sql + " WHERE notification_id=?").run(row.notificationId);
          });
        }
        const result = commitDecisionNotificationDeliveryOutcome(store, {
          notificationId: row.notificationId, leaseOwner: row.leaseOwner, now,
          expectedChannel: row.channel, expectedLeaseExpiresAt: row.leaseExpiresAt,
          outcome: { kind: "sent", deliverySource: "mock", realDeliveryVerified: false, externalMessageId: "mock:direct" },
        });
        assert.equal(result.committed, id === "valid");
        assert.equal(result.rejectedReason, id === "valid" ? null : "attempt_binding_mismatch");
        assert.equal(getDecisionNotification(store, row.notificationId)?.status, id === "valid" ? "sent" : "sending");
      }
    });
  });

  it("never schedules a fourth call if attempt three is rolled back to two during delivery", async () => {
    await withPendingNotifications(["last-attempt"], async (store, now) => {
      const peer = new SqliteStateStore({ dbPath: store.dbPath });
      let time = now();
      const adapter = new LocalMockNotificationAdapter({
        defaultBehavior: { mode: "failed", retryable: true, errorCode: "busy" },
      });
      try {
        const worker = new DecisionNotificationSenderWorker({
          store, adapter, now: () => time, leaseDurationMs: 5_000, retryDelayMs: 10_000,
          hooks: {
            afterAdapterSend: n => {
              if (n.attemptCount !== 3) return;
              assert.equal(n.maxAttempts, 3);
              time += 4_999;
              peer.runInTransactionWithConnection(db => {
                db.exec("UPDATE decision_notifications SET attempt_count=2 WHERE status='sending'");
              });
              const scan = recoverInterruptedDecisionNotifications(peer, { now: () => time });
              assert.equal(scan.isolated[0]?.isolationCode, "attempt_binding_mismatch");
            },
          },
        });
        for (let i = 0; i < 2; i++) {
          assert.equal((await worker.runOnce()).retryScheduledCount, 1);
          time += 10_000;
        }
        const third = await worker.runOnce();
        time += 10_000;
        await worker.runOnce();
        assert.deepEqual(adapter.recordedRequests.map(r => r.attemptNumber), [1, 2, 3]);
        assert.equal(third.rejectedWritebackCount, 1);
        assert.equal(third.retryScheduledCount, 0);
        assert.equal(listDecisionNotifications(peer)[0]?.nextAttemptAt, null);
      } finally {
        peer.close();
      }
    });
  });
});
