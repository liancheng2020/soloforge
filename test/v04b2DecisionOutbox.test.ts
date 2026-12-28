import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildDecisionNotificationPayload,
  buildNotificationDedupKey,
  canTransitionDecisionNotificationStatus,
  computeNotificationPayloadSha256,
  DECISION_NOTIFICATION_ACTION_HINT,
  DECISION_NOTIFICATION_STATUSES,
  enqueueDecisionNotification,
  getDecisionNotification,
  getDecisionNotificationByDecision,
  hasDecisionNotificationsTable,
  inspectDecisionNotification,
  inspectDecisionNotificationByDecision,
  inspectDecisionNotifications,
  isConfirmedSafeNotificationText,
  listDecisionNotifications,
  parseDecisionNotificationPayload,
  sanitizeNotificationText,
  updateDecisionNotificationStatus,
} from "../src/notifications/index.js";
import { SqliteStateStore } from "../src/stateStore.js";
import { V02B_FROZEN_ACCEPTANCE_CRITERIA } from "../src/v02bFixture.js";
import { V02COrchestrator } from "../src/v02cOrchestrator.js";
import {
  createManualV02CClock,
  resumeV02CFourRoleTask,
  runV02CFourRoleTask,
} from "../src/v02cRunner.js";
import type { V02CDecisionOption, V02CScenario } from "../src/v02cTypes.js";

const OUTBOX_WORKER_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "v04b2OutboxWorker.js",
);

async function runOutboxWorker(args: readonly string[]): Promise<{
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}> {
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [OUTBOX_WORKER_PATH, ...args], {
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
      resolve({ code, signal, stdout, stderr });
    });
  });
}

async function spawnLockHolder(
  dbPath: string,
  releaseAtMs: number,
): Promise<{
  readonly lockedAtMs: number;
  readonly done: Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly releasedAtMs: number;
    readonly stderr: string;
  }>;
}> {
  const child = spawn(process.execPath, [OUTBOX_WORKER_PATH, "hold_write_lock", dbPath, String(releaseAtMs)], {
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
      reject(new Error(`Lock holder exited before acquiring lock (code=${String(code)}, signal=${String(signal)}): ${stderr}`));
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

async function spawnReadyOutboxWorker(args: readonly string[]): Promise<{
  readonly trigger: () => Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly lastLine: string;
    readonly stderr: string;
  }>;
}> {
  const child = spawn(process.execPath, [OUTBOX_WORKER_PATH, ...args], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  await new Promise<void>((resolve, reject) => {
    const onData = (chunk: Buffer): void => {
      stdout += chunk.toString("utf8");
      const nl = stdout.indexOf("\n");
      if (nl !== -1) {
        const firstLine = stdout.slice(0, nl).trim();
        try {
          const parsed = JSON.parse(firstLine) as { ready?: boolean };
          if (parsed.ready === true) {
            child.stdout.off("data", onData);
            resolve();
          }
        } catch (err: unknown) {
          reject(err);
        }
      }
    };
    child.stdout.on("data", onData);
    child.once("error", reject);
    child.once("close", (code, signal) => {
      reject(new Error(`Worker exited before ready (code=${String(code)}, signal=${String(signal)}): ${stderr}`));
    });
  });
  const donePromise = new Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly lastLine: string;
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
      resolve({ code, signal, lastLine: lines.at(-1) ?? "", stderr });
    });
  });
  return {
    trigger: (): Promise<{
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
      readonly lastLine: string;
      readonly stderr: string;
    }> => {
      child.stdin.write("go\n");
      child.stdin.end();
      return donePromise;
    },
  };
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04b2-outbox-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function sampleUpgradeDecisionOptions(): readonly V02CDecisionOption[] {
  return [
    {
      option: "upgrade_url_only",
      label: "升级需求：仅以 URL 参数为准",
      impact: "生成新需求版本并重跑验证与审阅，旧候选与旧证据失效。",
      recommended: true,
      requirementChange: {
        reason: "Upgrade requirement to URL-only persistence",
        rawRequirementSuffix: "\n[人工裁决] 仅保留 URL 参数筛选，不从旧本地缓存恢复。",
        frozenRequirementSummary: "Upgraded frozen requirement (URL-only)",
        acceptanceCriteria: V02B_FROZEN_ACCEPTANCE_CRITERIA,
      },
    },
    {
      option: "upgrade_clear_storage",
      label: "升级需求：清除筛选同时清空缓存",
      impact: "生成新需求版本并强制显式清空历史本地缓存。",
      recommended: false,
      requirementChange: {
        reason: "Upgrade requirement to explicitly clear legacy storage",
        rawRequirementSuffix: "\n[人工裁决] 清除筛选时必须同步清空历史本地缓存。",
        frozenRequirementSummary: "Upgraded frozen requirement (clear storage)",
        acceptanceCriteria: V02B_FROZEN_ACCEPTANCE_CRITERIA,
      },
    },
  ];
}

describe("V04-B2-1 transactional decision notification outbox", () => {
  it("persists one pending notification atomically for each of the four roles (designer, tester, developer, reviewer)", async () => {
    const cases: readonly {
      readonly scenario: V02CScenario;
      readonly expectedRole: "designer" | "tester" | "developer" | "reviewer";
      readonly expectedStage: "design" | "test_plan" | "develop" | "review";
      readonly expectedTitle: string;
    }[] = [
      {
        scenario: "human_ambiguity",
        expectedRole: "designer",
        expectedStage: "design",
        expectedTitle: "设计待裁决",
      },
      {
        scenario: "human_ambiguity_test_plan",
        expectedRole: "tester",
        expectedStage: "test_plan",
        expectedTitle: "测试待裁决",
      },
      {
        scenario: "human_ambiguity_develop",
        expectedRole: "developer",
        expectedStage: "develop",
        expectedTitle: "开发待裁决",
      },
      {
        scenario: "human_ambiguity_review",
        expectedRole: "reviewer",
        expectedStage: "review",
        expectedTitle: "验收待裁决",
      },
    ];

    for (const item of cases) {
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
        const pendingDecisionId = paused.report?.pendingDecisionId;
        assert.ok(pendingDecisionId, item.scenario);

        const store = new SqliteStateStore({ dbPath });
        try {
          const task = store.getTask(paused.taskId);
          assert.equal(task?.status, "waiting_decision", item.scenario);
          const lease = store.getWorkspaceLease(task!.workspaceKey);
          assert.equal(lease?.status, "waiting_decision", item.scenario);
          const decision = store.getV02CDecision(pendingDecisionId);
          assert.ok(decision, item.scenario);
          assert.equal(decision.sourceRole, item.expectedRole, item.scenario);
          assert.equal(decision.stageType, item.expectedStage, item.scenario);

          const notifications = listDecisionNotifications(store, { taskId: paused.taskId });
          assert.equal(notifications.length, 1, item.scenario);
          const notif = notifications[0]!;
          assert.equal(notif.taskId, paused.taskId, item.scenario);
          assert.equal(notif.decisionId, decision.decisionId, item.scenario);
          assert.equal(notif.requirementVersion, decision.requirementVersion, item.scenario);
          assert.equal(notif.notificationType, "decision_requested", item.scenario);
          assert.equal(
            notif.dedupKey,
            buildNotificationDedupKey(decision.decisionId, "decision_requested"),
            item.scenario,
          );
          assert.equal(notif.channel, "local_outbox", item.scenario);
          assert.equal(notif.status, "pending", item.scenario);
          assert.equal(notif.payloadVersion, 1, item.scenario);
          assert.equal(notif.attemptCount, 0, item.scenario);
          assert.equal(notif.maxAttempts, 3, item.scenario);
          assert.equal(notif.createdAt, decision.createdAt, item.scenario);
          assert.equal(notif.sentAt, null, item.scenario);
          assert.equal(notif.invalidatedAt, null, item.scenario);
          assert.equal(notif.invalidationReason, null, item.scenario);
          assert.equal(
            notif.payloadSha256,
            computeNotificationPayloadSha256(notif.payloadJson),
            item.scenario,
          );

          assert.equal(notif.payload.schemaVersion, 1, item.scenario);
          assert.equal(notif.payload.title, item.expectedTitle, item.scenario);
          assert.equal(notif.payload.sourceRole, item.expectedRole, item.scenario);
          assert.equal(notif.payload.stageType, item.expectedStage, item.scenario);
          assert.equal(notif.payload.round, decision.round, item.scenario);
          assert.equal(notif.payload.evidenceCount, decision.evidenceRefs.length, item.scenario);
          assert.equal(notif.payload.options.length, decision.options.length, item.scenario);
          assert.equal(notif.payload.issueKey, decision.issueKey, item.scenario);
          assert.deepEqual(notif.payload.options.map(o => o.option), decision.options.map(o => o.option), item.scenario);
          assert.equal(notif.payload.recommendedOption, decision.recommendedOption, item.scenario);
          assert.equal(notif.payload.expiresAt, decision.expiresAt, item.scenario);

          const byDecision = getDecisionNotificationByDecision(store, decision.decisionId);
          assert.deepEqual(byDecision, notif, item.scenario);
          const byId = getDecisionNotification(store, notif.notificationId);
          assert.deepEqual(byId, notif, item.scenario);

          // Payload must be whitelisted and must never leak evidenceRefs or requirementChange internals.
          const rawObj = JSON.parse(notif.payloadJson) as Record<string, unknown>;
          assert.equal("evidenceRefs" in rawObj, false, item.scenario);
          assert.equal("nodeId" in rawObj, false, item.scenario);
          assert.equal("attemptId" in rawObj, false, item.scenario);
          assert.equal("candidateId" in rawObj, false, item.scenario);
          assert.equal("userNote" in rawObj, false, item.scenario);
          for (const opt of rawObj["options"] as Record<string, unknown>[]) {
            assert.equal("requirementChange" in opt, false, item.scenario);
            assert.equal(typeof opt["changesRequirement"], "boolean", item.scenario);
          }
        } finally {
          store.close();
        }
      });
    }
  });

  it("rolls back decision, task pause, events, lease, and notification atomically when any step fails", async () => {
    await withTempDir(async (tmpDir) => {
      // Case 1: Failure during decision_notifications insert rolls back decision, task, events, and lease.
      const evidenceDirA = path.join(tmpDir, "runs-a");
      const dbPathA = path.join(tmpDir, "state-a.sqlite");
      const blockedA = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDirA,
        stateDbPath: dbPathA,
        scenario: "authority_violation",
      });
      assert.equal(blockedA.report?.status, "blocked");
      const candA = blockedA.report!.candidates[0]!;
      const storeA = new SqliteStateStore({ dbPath: dbPathA });
      try {
        const taskBefore = storeA.getTask(blockedA.taskId)!;
        const eventsBefore = storeA.listEvents(blockedA.taskId);
        const leaseBefore = storeA.getWorkspaceLease(taskBefore.workspaceKey);
        assert.equal(leaseBefore, null);

        storeA.runInTransactionWithConnection((db) => {
          db.exec(`
            CREATE TRIGGER fail_outbox_insert
            BEFORE INSERT ON decision_notifications
            BEGIN
              SELECT RAISE(ABORT, 'simulated_outbox_write_failure');
            END;
          `);
        });

        const orchA = new V02COrchestrator(storeA, evidenceDirA);
        assert.throws(
          () =>
            orchA.requestDecision({
              taskId: blockedA.taskId,
              issueKey: "rollback:outbox-insert-fail",
              candidateId: candA.candidateId,
              question: "Should outbox failure roll back the entire decision transaction?",
              description: "Verifying transactional outbox atomicity on notification insert failure.",
              options: sampleUpgradeDecisionOptions(),
              recommendedOption: "upgrade_url_only",
              evidenceRefs: [candA.diffPath],
            }),
          /simulated_outbox_write_failure/,
        );

        assert.deepEqual(storeA.getTask(blockedA.taskId), taskBefore);
        assert.equal(storeA.listV02CDecisions(blockedA.taskId).length, 0);
        assert.equal(listDecisionNotifications(storeA, { taskId: blockedA.taskId }).length, 0);
        assert.deepEqual(storeA.listEvents(blockedA.taskId), eventsBefore);
        assert.equal(storeA.getWorkspaceLease(taskBefore.workspaceKey), null);

        // Case 2: Failure AFTER outbox insert (beforeCommitHook) also rolls back notification + decision + task.
        storeA.runInTransactionWithConnection((db) => {
          db.exec("DROP TRIGGER fail_outbox_insert;");
        });
        assert.throws(
          () =>
            orchA.requestDecision({
              taskId: blockedA.taskId,
              issueKey: "rollback:post-outbox-fail",
              candidateId: candA.candidateId,
              question: "Should post-outbox failure roll back notification too?",
              description: "Verifying rollback after notification insert before commit.",
              options: sampleUpgradeDecisionOptions(),
              recommendedOption: "upgrade_url_only",
              evidenceRefs: [candA.diffPath],
              beforeCommitHook: () => {
                throw new Error("simulated_post_outbox_failure");
              },
            }),
          /simulated_post_outbox_failure/,
        );

        assert.deepEqual(storeA.getTask(blockedA.taskId), taskBefore);
        assert.equal(storeA.listV02CDecisions(blockedA.taskId).length, 0);
        assert.equal(listDecisionNotifications(storeA, { taskId: blockedA.taskId }).length, 0);
        assert.deepEqual(storeA.listEvents(blockedA.taskId), eventsBefore);
        assert.equal(storeA.getWorkspaceLease(taskBefore.workspaceKey), null);

        // Case 3: Rejects enqueuing notification for non-existent decision.
        assert.throws(
          () =>
            enqueueDecisionNotification(storeA, {
              decision: {
                decisionId: "dec-nonexistent",
                taskId: blockedA.taskId,
                issueKey: "missing",
                sourceRole: null,
                stageType: null,
                round: null,
                nodeId: null,
                attemptId: null,
                requirementVersion: 1,
                candidateId: null,
                status: "pending",
                question: "missing",
                description: "missing",
                options: sampleUpgradeDecisionOptions(),
                recommendedOption: "upgrade_url_only",
                evidenceRefs: [],
                createdAt: "2026-12-27T00:00:00.000Z",
                expiresAt: "2026-12-28T00:00:00.000Z",
                resolvedAt: null,
                chosenOption: null,
                userNote: null,
                finalDecisionSummary: null,
                resultingRequirementVersion: null,
                statusReason: null,
              },
            }),
          /missing or mismatched decision/,
        );
        assert.equal(listDecisionNotifications(storeA, { taskId: blockedA.taskId }).length, 0);
      } finally {
        storeA.close();
      }

      // Case 4: Mid-stage pause failure via runner beforeDecisionPauseCommit rolls back all pause artifacts & outbox.
      const evidenceDirB = path.join(tmpDir, "runs-b");
      const dbPathB = path.join(tmpDir, "state-b.sqlite");
      const abortedB = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDirB,
        stateDbPath: dbPathB,
        scenario: "human_ambiguity",
        testHooks: {
          beforeDecisionPauseCommit: () => {
            throw new Error("simulated_stage_pause_abort");
          },
        },
      });
      assert.equal(abortedB.report?.status, "failed");
      assert.ok(abortedB.report?.sanitizedError?.includes("simulated_stage_pause_abort"));
      const storeB = new SqliteStateStore({ dbPath: dbPathB });
      try {
        const taskB = storeB.getTask(abortedB.taskId);
        assert.ok(taskB);
        assert.equal(taskB.status, "failed");
        assert.equal(storeB.listV02CDecisions(abortedB.taskId).length, 0);
        assert.equal(listDecisionNotifications(storeB, { taskId: abortedB.taskId }).length, 0);
        assert.equal(
          storeB.listEvents(abortedB.taskId).some((ev) => ev.eventType === "decision_requested"),
          false,
        );
        assert.equal(storeB.getWorkspaceLease(taskB.workspaceKey), null);
      } finally {
        storeB.close();
      }
    });
  });

  it("enforces DB-level uniqueness on (decision_id, notification_type) across duplicates, concurrency, restart replay, and allows new notification after expiry", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const clock = createManualV02CClock(1_800_000_000_000);
      const blocked = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        scenario: "authority_violation",
        clock,
      });
      const cand = blocked.report!.candidates[0]!;
      const baseRequest = {
        taskId: blocked.taskId,
        issueKey: "dedup:req-v1:shared-issue",
        candidateId: cand.candidateId,
        question: "是否需要升级需求以明确验收边界？",
        description: "测试重复、并发与重启重放的去重约束。",
        options: sampleUpgradeDecisionOptions(),
        recommendedOption: "upgrade_url_only",
        evidenceRefs: [cand.diffPath],
      };

      // Concurrent requests across two independent SQLite connections.
      const store1 = new SqliteStateStore({ dbPath });
      const store2 = new SqliteStateStore({ dbPath });
      let firstDecisionId: string;
      let firstNotificationId: string;
      try {
        const orch1 = new V02COrchestrator(store1, evidenceDir, { now: () => clock.now() });
        const orch2 = new V02COrchestrator(store2, evidenceDir, { now: () => clock.now() });
        const [r1, r2] = await Promise.all([
          Promise.resolve().then(() => orch1.requestDecision(baseRequest)),
          Promise.resolve().then(() => orch2.requestDecision(baseRequest)),
        ]);
        assert.equal(r1.ok, true);
        assert.equal(r2.ok, true);
        assert.ok(r1.decision);
        assert.ok(r2.decision);
        assert.equal(r1.decision.decisionId, r2.decision.decisionId);
        assert.equal(Number(r1.deduplicated) + Number(r2.deduplicated), 1);
        firstDecisionId = r1.decision.decisionId;

        const notifs = listDecisionNotifications(store1, { taskId: blocked.taskId });
        assert.equal(notifs.length, 1);
        firstNotificationId = notifs[0]!.notificationId;

        // Direct duplicate enqueue returns deduplicated=true with same notificationId.
        const dupEnqueue = enqueueDecisionNotification(store1, {
          decision: r1.decision,
          notificationType: "decision_requested",
          now: () => clock.now(),
        });
        assert.equal(dupEnqueue.created, false);
        assert.equal(dupEnqueue.deduplicated, true);
        assert.equal(dupEnqueue.notification.notificationId, firstNotificationId);

        // Raw SQL insert violating UNIQUE(decision_id, notification_type) is rejected by SQLite.
        assert.throws(() => {
          store1.runInTransactionWithConnection((db) => {
            db.prepare(
              `INSERT INTO decision_notifications (
                notification_id, task_id, decision_id, requirement_version,
                notification_type, dedup_key, channel, status,
                payload_version, payload_json, payload_sha256,
                created_at, updated_at
              ) VALUES (?, ?, ?, 1, 'decision_requested', ?, 'local_outbox', 'pending', 1, ?, ?, ?, ?)`,
            ).run(
              "notif-raw-dup",
              blocked.taskId,
              firstDecisionId,
              "other-dedup-key",
              notifs[0]!.payloadJson,
              notifs[0]!.payloadSha256,
              notifs[0]!.createdAt,
              notifs[0]!.updatedAt,
            );
          });
        }, /UNIQUE constraint failed/);
      } finally {
        store1.close();
        store2.close();
      }

      // Simulate restart: reopen store, replay recovery & requestDecision -> still 1 persisted pending notification.
      const reopened = new SqliteStateStore({ dbPath });
      try {
        const orchReopened = new V02COrchestrator(reopened, evidenceDir, { now: () => clock.now() });
        const inspection = orchReopened.inspectRecovery(blocked.taskId, { readOnly: true });
        assert.equal(inspection.verdict, "waiting_decision");

        const replayed = orchReopened.requestDecision(baseRequest);
        assert.equal(replayed.ok, true);
        assert.equal(replayed.deduplicated, true);
        assert.equal(replayed.decision?.decisionId, firstDecisionId);
        const afterReplay = listDecisionNotifications(reopened, { taskId: blocked.taskId });
        assert.equal(afterReplay.length, 1);
        assert.equal(afterReplay[0]!.notificationId, firstNotificationId);
        assert.equal(afterReplay[0]!.status, "pending");

        // Advance clock past decision TTL -> legally re-requesting creates a new decision + new pending notification
        // while invalidating the expired decision's notification and retaining its audit row.
        const policy = orchReopened.getPolicy(blocked.taskId);
        clock.advance(policy.decisionTtlMs + 60_000);
        const reissued = orchReopened.requestDecision(baseRequest);
        assert.equal(reissued.ok, true);
        assert.equal(reissued.deduplicated, false);
        assert.ok(reissued.decision);
        assert.notEqual(reissued.decision.decisionId, firstDecisionId);

        const allNotifs = listDecisionNotifications(reopened, { taskId: blocked.taskId });
        assert.equal(allNotifs.length, 2);
        const oldNotif = getDecisionNotificationByDecision(reopened, firstDecisionId);
        const newNotif = getDecisionNotificationByDecision(reopened, reissued.decision.decisionId);
        assert.ok(oldNotif);
        assert.ok(newNotif);
        assert.equal(oldNotif.status, "invalidated");
        assert.equal(oldNotif.invalidationReason, "decision_expired");
        assert.ok(oldNotif.invalidatedAt);
        assert.equal(newNotif.status, "pending");
        assert.notEqual(newNotif.notificationId, oldNotif.notificationId);
        assert.notEqual(newNotif.dedupKey, oldNotif.dedupKey);
      } finally {
        reopened.close();
      }
    });
  });

  it("invalidates unsent notifications on resolve, expire, cancel, and requirement upgrade while preserving audit and strict isolation", async () => {
    // 1. Same-version resolution -> invalidated(decision_resolved)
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
      const store = new SqliteStateStore({ dbPath });
      try {
        const orch = new V02COrchestrator(store, evidenceDir, { now: () => clock.now() });
        const decided = orch.decide({
          taskId: paused.taskId,
          decisionId,
          option: "keep_current_requirement",
          note: "Keep R1",
        });
        assert.equal(decided.accepted, true);
        const notif = getDecisionNotificationByDecision(store, decisionId);
        assert.ok(notif);
        assert.equal(notif.status, "invalidated");
        assert.equal(notif.invalidationReason, "decision_resolved");
        assert.ok(notif.invalidatedAt);
        assert.equal(notif.nextAttemptAt, null);
        assert.equal(notif.payload.decisionId, decisionId);
      } finally {
        store.close();
      }
    });

    // 2. Expiry via refreshDecisions (including retry_scheduled) AND lazy expiry via decide()
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const clock = createManualV02CClock(1_800_000_000_000);
      const paused = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        scenario: "human_ambiguity",
        clock,
      });
      const decisionId = paused.report!.pendingDecisionId!;
      const store = new SqliteStateStore({ dbPath });
      try {
        const orch = new V02COrchestrator(store, evidenceDir, { now: () => clock.now() });
        const notif = getDecisionNotificationByDecision(store, decisionId)!;
        // Move pending -> sending -> retry_scheduled to verify retry_scheduled is also invalidated.
        updateDecisionNotificationStatus(store, {
          notificationId: notif.notificationId,
          status: "sending",
          now: () => clock.now(),
          attemptCount: 1,
          leaseOwner: "worker-1",
          leaseExpiresAt: new Date(clock.now() + 30_000).toISOString(),
          lastAttemptAt: new Date(clock.now()).toISOString(),
          updatedAt: new Date(clock.now()).toISOString(),
        });
        updateDecisionNotificationStatus(store, {
          notificationId: notif.notificationId,
          status: "retry_scheduled",
          now: () => clock.now(),
          expectedLeaseOwner: "worker-1",
          attemptCount: 1,
          nextAttemptAt: new Date(clock.now() + 60_000).toISOString(),
          leaseOwner: null,
          leaseExpiresAt: null,
          lastErrorCode: "transient_timeout",
          lastErrorSummary: "Transient timeout at http://127.0.0.1:4318 with sk-ant-secret999",
          updatedAt: new Date(clock.now()).toISOString(),
        });
        const afterRetry = getDecisionNotification(store, notif.notificationId)!;
        assert.equal(afterRetry.status, "retry_scheduled");
        assert.equal(afterRetry.lastErrorSummary?.includes("127.0.0.1"), false);
        assert.equal(afterRetry.lastErrorSummary?.includes("sk-ant-secret999"), false);

        const policy = orch.getPolicy(paused.taskId);
        clock.advance(policy.decisionTtlMs + 5_000);
        orch.refreshDecisions(paused.taskId);

        const afterExpire = getDecisionNotification(store, notif.notificationId)!;
        assert.equal(afterExpire.status, "invalidated");
        assert.equal(afterExpire.invalidationReason, "decision_expired");
        assert.equal(afterExpire.nextAttemptAt, null);
        assert.equal(afterExpire.attemptCount, 1);
      } finally {
        store.close();
      }
    });

    // 2b. Lazy expiry during decide()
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
      const store = new SqliteStateStore({ dbPath });
      try {
        const orch = new V02COrchestrator(store, evidenceDir, { now: () => clock.now() });
        const policy = orch.getPolicy(paused.taskId);
        clock.advance(policy.decisionTtlMs + 10_000);
        const decided = orch.decide({
          taskId: paused.taskId,
          decisionId,
          option: "keep_current_requirement",
        });
        assert.equal(decided.accepted, false);
        assert.equal(decided.failureCode, "decision_expired");
        const notif = getDecisionNotificationByDecision(store, decisionId)!;
        assert.equal(notif.status, "invalidated");
        assert.equal(notif.invalidationReason, "decision_expired");
      } finally {
        store.close();
      }
    });

    // 3. Cancellation -> invalidated(decision_cancelled)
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
      const store = new SqliteStateStore({ dbPath });
      try {
        const orch = new V02COrchestrator(store, evidenceDir, { now: () => clock.now() });
        const cancelled = orch.cancelTask(paused.taskId, "User cancelled while waiting for decision");
        assert.equal(cancelled.cancelled, true);
        const notif = getDecisionNotificationByDecision(store, decisionId)!;
        assert.equal(notif.status, "invalidated");
        assert.equal(notif.invalidationReason, "decision_cancelled");
        assert.ok(notif.invalidatedAt);
      } finally {
        store.close();
      }
    });

    // 4. Requirement version upgrade -> invalidated(requirement_superseded)
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const clock = createManualV02CClock(1_800_000_000_000);
      const paused = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        scenario: "human_ambiguity",
        clock,
      });
      const decisionId = paused.report!.pendingDecisionId!;
      const store = new SqliteStateStore({ dbPath });
      try {
        const orch = new V02COrchestrator(store, evidenceDir, { now: () => clock.now() });
        const decided = orch.decide({
          taskId: paused.taskId,
          decisionId,
          option: "url_only",
        });
        assert.equal(decided.accepted, true);
        assert.equal(decided.resultingRequirementVersion, 2);
        const notif = getDecisionNotificationByDecision(store, decisionId)!;
        assert.equal(notif.status, "invalidated");
        assert.equal(notif.invalidationReason, "requirement_superseded");
      } finally {
        store.close();
      }
    });

    // 5. Notification status contract + isolation: failed/needs_inspection/sent never mutate task, decision, or budget,
    //    and never block local adjudication or resume; sent audit rows are not overwritten by later invalidation.
    await withTempDir(async (tmpDir) => {
      assert.deepEqual(DECISION_NOTIFICATION_STATUSES, [
        "pending",
        "sending",
        "sent",
        "retry_scheduled",
        "failed",
        "needs_inspection",
        "invalidated",
      ]);
      assert.equal(canTransitionDecisionNotificationStatus("pending", "sending"), true);
      assert.equal(canTransitionDecisionNotificationStatus("pending", "sent"), false);
      assert.equal(canTransitionDecisionNotificationStatus("sent", "invalidated"), false);
      assert.equal(canTransitionDecisionNotificationStatus("invalidated", "pending"), false);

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
      const store = new SqliteStateStore({ dbPath });
      try {
        const taskBefore = store.getTask(paused.taskId)!;
        const decisionsBefore = store.listV02CDecisions(paused.taskId);
        const nodesBefore = store.listNodes(paused.taskId);
        const attemptsBefore = store.listAttempts(paused.taskId);
        const eventsBefore = store.listEvents(paused.taskId);
        const usageBefore = store.listV02CUsage(paused.taskId);

        const notif = getDecisionNotificationByDecision(store, decisionId)!;
        assert.throws(() => {
          updateDecisionNotificationStatus(store, {
            notificationId: notif.notificationId,
            status: "sent",
            updatedAt: new Date(clock.now()).toISOString(),
          });
        }, /Illegal decision notification status transition/);

        updateDecisionNotificationStatus(store, {
          notificationId: notif.notificationId,
          status: "sending",
          now: () => clock.now(),
          attemptCount: 1,
          lastAttemptAt: new Date(clock.now()).toISOString(),
          updatedAt: new Date(clock.now()).toISOString(),
        });
        updateDecisionNotificationStatus(store, {
          notificationId: notif.notificationId,
          status: "failed",
          attemptCount: 3,
          lastErrorCode: "channel_unreachable",
          lastErrorSummary: "Mock channel unreachable",
          updatedAt: new Date(clock.now() + 1_000).toISOString(),
        });

        // Notification status transitions MUST NOT alter task, decisions, nodes, attempts, events, or usage ledger.
        assert.deepEqual(store.getTask(paused.taskId), taskBefore);
        assert.deepEqual(store.listV02CDecisions(paused.taskId), decisionsBefore);
        assert.deepEqual(store.listNodes(paused.taskId), nodesBefore);
        assert.deepEqual(store.listAttempts(paused.taskId), attemptsBefore);
        assert.deepEqual(store.listEvents(paused.taskId), eventsBefore);
        assert.deepEqual(store.listV02CUsage(paused.taskId), usageBefore);

        // Even with a failed notification, local adjudication and resume still work cleanly.
        const orch = new V02COrchestrator(store, evidenceDir, { now: () => clock.now() + 2_000 });
        const decided = orch.decide({
          taskId: paused.taskId,
          decisionId,
          option: "keep_current_requirement",
        });
        assert.equal(decided.accepted, true);
        // Already-failed notification keeps its audit status rather than being overwritten to invalidated.
        const afterDecideNotif = getDecisionNotification(store, notif.notificationId)!;
        assert.equal(afterDecideNotif.status, "failed");
        assert.equal(afterDecideNotif.invalidationReason, null);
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
  });

  it("strictly whitelists fields and redacts source code, raw logs, secrets, internal addresses, and local paths", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const extraSecret = "CUSTOM_EXTRA_SECRET_TOKEN_7788";
      const store = new SqliteStateStore({ dbPath, extraSecrets: [extraSecret] });
      try {
        const blocked = await runV02CFourRoleTask({
          evidenceBaseDir: evidenceDir,
          stateDbPath: dbPath,
          scenario: "authority_violation",
        });
        const cand = blocked.report!.candidates[0]!;
        const orch = new V02COrchestrator(store, evidenceDir);
        const reqRes = orch.requestDecision({
          taskId: blocked.taskId,
          issueKey: "sanitize:issue:/Users/alice/secret/repo",
          candidateId: cand.candidateId,
          question:
            "请确认是否保留 sk-ant-api03-SECRETTOKEN123456 与 http://127.0.0.1:4318/api/tasks 以及请检查/Users/alice/private/repo/src/index.ts",
          description: [
            "异常上下文包含敏感数据，通知必须剥离：",
            "```ts\nexport function leakSecret() { return 'PRIVATE_CODE_BODY'; }\n```",
            "diff --git a/src/auth.ts b/src/auth.ts",
            "@@ -1,2 +1,2 @@",
            "import { vaultKey } from './vault.js';",
            "SELECT * FROM credentials WHERE active = 1;",
            "2026-12-27T12:00:00Z ERROR worker crashed at http://localhost:5173/admin",
            "stderr: ECONNREFUSED 192.168.1.50:8080 [::1]:4318 service.internal:9000/v1 10.20.30.40 172.16.5.4",
            "    at handleRequest (/Users/dev/soloforge/src/server.ts:42:9)",
            "Traceback (most recent call last):\n  File \"/tmp/run.py\", line 1",
            "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123 FAKE_SECRET_999",
            "https://open.feishu.cn/open-apis/bot/v2/hook/abc123webhooksecret",
            "postgres://admin:superpass@10.0.0.8:5432/prod app_secret=my_feishu_secret",
            `C:\\Users\\alice\\work\\secret.env ~/Documents/keys/id_rsa file:///var/folders/tmp/run.log \\\\fileserver\\share\\config.json ${extraSecret}`,
          ].join("\n"),
          options: [
            {
              option: "safe_opt",
              label: "方案 A（不含 C:\\Windows\\secret.ini 与 http://10.0.0.2:8080）",
              impact: "影响说明不含 const leakedFn = () => { return 1; }; 与 /etc/passwd",
              recommended: true,
              requirementChange: {
                reason: "INTERNAL_REQUIREMENT_CHANGE_SHOULD_NOT_BE_COPIED",
                rawRequirementSuffix: "\nRAW_SUFFIX_NEVER_IN_NOTIFICATION",
                frozenRequirementSummary: "FROZEN_SUMMARY_NEVER_IN_NOTIFICATION",
                acceptanceCriteria: V02B_FROZEN_ACCEPTANCE_CRITERIA,
              },
            },
          ],
          recommendedOption: "safe_opt",
          evidenceRefs: [cand.diffPath, "/Users/alice/runs/r1/developer-report.json"],
        });
        assert.equal(reqRes.ok, true);
        assert.ok(reqRes.decision);

        const notif = getDecisionNotificationByDecision(store, reqRes.decision.decisionId)!;
        assert.ok(notif);
        const parsed = parseDecisionNotificationPayload(notif.payloadJson);
        assert.equal(parsed.evidenceCount, 2);
        assert.equal(parsed.options[0]!.changesRequirement, true);

        const forbiddenSubstrings = [
          "sk-ant-api03-SECRETTOKEN123456",
          "eyJhbGciOiJIUzI1NiJ9",
          "FAKE_SECRET_999",
          "abc123webhooksecret",
          "superpass",
          "my_feishu_secret",
          extraSecret,
          "PRIVATE_CODE_BODY",
          "leakSecret",
          "diff --git",
          "vaultKey",
          "SELECT * FROM credentials",
          "handleRequest",
          "Traceback",
          "ECONNREFUSED",
          "127.0.0.1",
          "localhost:5173",
          "192.168.1.50",
          "[::1]:4318",
          "service.internal",
          "10.20.30.40",
          "172.16.5.4",
          "10.0.0.2",
          "/Users/alice",
          "/Users/dev",
          "/etc/passwd",
          "C:\\Users\\alice",
          "C:\\Windows\\secret.ini",
          "~/Documents/keys/id_rsa",
          "file:///var/folders",
          "fileserver\\share",
          "INTERNAL_REQUIREMENT_CHANGE_SHOULD_NOT_BE_COPIED",
          "RAW_SUFFIX_NEVER_IN_NOTIFICATION",
          "FROZEN_SUMMARY_NEVER_IN_NOTIFICATION",
          "developer-report.json",
          cand.diffPath,
        ];
        for (const forbidden of forbiddenSubstrings) {
          assert.equal(
            notif.payloadJson.includes(forbidden),
            false,
            `Notification payload leaked forbidden content: ${forbidden}`,
          );
        }

        // Direct helper check: verify every category is explicitly redacted (not merely truncated).
        const secretSanitized = sanitizeNotificationText(
          `key sk-ant-api03-SECRETTOKEN123456 Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123 https://open.feishu.cn/open-apis/bot/v2/hook/abc123webhooksecret postgres://admin:superpass@10.0.0.8:5432/prod app_secret=my_feishu_secret ${extraSecret}`,
          { extraSecrets: [extraSecret] },
        );
        assert.equal(secretSanitized.includes("SECRETTOKEN123456"), false);
        assert.equal(secretSanitized.includes("superpass"), false);
        assert.equal(secretSanitized.includes("abc123webhooksecret"), false);
        assert.equal(secretSanitized.includes(extraSecret), false);
        assert.ok(secretSanitized.includes("[REDACTED]"));

        const codeAndLogSanitized = sanitizeNotificationText(
          [
            "```ts\nexport function leakSecret() { return 'PRIVATE_CODE_BODY'; }\n```",
            "diff --git a/src/auth.ts b/src/auth.ts",
            "const leakedFn = () => { return 1; };",
            "2026-12-27T12:00:00Z ERROR worker crashed",
            "stderr: ECONNREFUSED 127.0.0.1:4318",
            "    at handleRequest (/Users/dev/soloforge/src/server.ts:42:9)",
          ].join("\n"),
        );
        assert.equal(codeAndLogSanitized.includes("PRIVATE_CODE_BODY"), false);
        assert.equal(codeAndLogSanitized.includes("leakedFn"), false);
        assert.equal(codeAndLogSanitized.includes("handleRequest"), false);
        assert.equal(codeAndLogSanitized.includes("ECONNREFUSED"), false);
        assert.ok(codeAndLogSanitized.includes("[REDACTED_CODE]"));
        assert.ok(codeAndLogSanitized.includes("[REDACTED_LOG]"));

        const addrAndPathSanitized = sanitizeNotificationText(
          "请检查/Users/alice/private/repo/src/index.ts和http://127.0.0.1:4318/api/tasks及[::1]:4318与C:\\Users\\alice\\work\\secret.env以及~/Documents/keys/id_rsa和file:///var/folders/tmp/run.log",
        );
        assert.equal(addrAndPathSanitized.includes("/Users/alice"), false);
        assert.equal(addrAndPathSanitized.includes("127.0.0.1"), false);
        assert.equal(addrAndPathSanitized.includes("[::1]"), false);
        assert.equal(addrAndPathSanitized.includes("C:\\Users"), false);
        assert.equal(addrAndPathSanitized.includes("~/Documents"), false);
        assert.equal(addrAndPathSanitized.includes("file:///"), false);
        assert.ok(addrAndPathSanitized.includes("[REDACTED_PATH]"));
        assert.ok(addrAndPathSanitized.includes("[REDACTED_INTERNAL_ADDRESS]"));

        // Direct helper check: non-whitelisted keys rejected by parser.
        assert.throws(() => {
          parseDecisionNotificationPayload(
            JSON.stringify({ ...parsed, extraUnexpectedField: "should_fail" }),
          );
        }, /Unexpected non-whitelisted key/);

        // Normal Chinese/English decision wording remains readable after sanitization.
        const clean = sanitizeNotificationText("清除筛选后，旧本地存储中的 uncertain 是否还能恢复筛选？");
        assert.equal(clean, "清除筛选后，旧本地存储中的 uncertain 是否还能恢复筛选？");

        // Payload builder enforces exact whitelist keys.
        const built = buildDecisionNotificationPayload(reqRes.decision);
        assert.equal(built.payloadSha256, computeNotificationPayloadSha256(built.payloadJson));
      } finally {
        store.close();
      }
    });
  });

  it("migrates pre-V04-B2 databases idempotently without backfilling historical pending decisions", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "legacy.sqlite");
      const paused = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        scenario: "human_ambiguity",
      });
      const historicalDecisionId = paused.report!.pendingDecisionId!;

      // Simulate a pre-V04-B2 database by dropping decision_notifications while keeping historical pending decision.
      const raw = new DatabaseSync(dbPath);
      try {
        raw.exec("DROP TABLE decision_notifications;");
      } finally {
        raw.close();
      }

      // Read-only inspection of unmigrated DB does not crash and reports no notifications.
      const ro = new SqliteStateStore({ dbPath, readOnly: true });
      try {
        assert.equal(ro.withReadConnection((db) => hasDecisionNotificationsTable(db)), false);
        assert.deepEqual(listDecisionNotifications(ro, { taskId: paused.taskId }), []);
        assert.equal(getDecisionNotificationByDecision(ro, historicalDecisionId), null);
      } finally {
        ro.close();
      }

      // Opening in read-write mode runs additive migration without backfilling historical pending decisions.
      const migrated = new SqliteStateStore({ dbPath });
      try {
        assert.equal(migrated.getSchemaVersion(), 1);
        assert.deepEqual(
          migrated.listAppliedMigrations().map((item) => item.version),
          [1],
        );
        assert.deepEqual(
          migrated.listAppliedAddonMigrations().map((item) => [item.version, item.name]),
          [
            [1, "v04c_cost_and_budget_ledger"],
            [2, "v02c_disagreements_decisions_and_limits"],
          ],
        );
        assert.equal(migrated.withReadConnection((db) => hasDecisionNotificationsTable(db)), true);

        // Verify all expected indexes exist.
        const indexes = migrated.withReadConnection((db) =>
          (db
            .prepare(
              "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'decision_notifications'",
            )
            .all() as Record<string, unknown>[]).map((row) => String(row["name"])),
        );
        assert.ok(indexes.includes("idx_decision_notifications_task_created"));
        assert.ok(indexes.includes("idx_decision_notifications_status_next"));
        assert.ok(indexes.includes("idx_decision_notifications_task_req_status"));

        // Historical pending decision MUST NOT be backfilled.
        assert.equal(migrated.getV02CDecision(historicalDecisionId)?.status, "pending");
        assert.equal(listDecisionNotifications(migrated).length, 0);
        assert.equal(getDecisionNotificationByDecision(migrated, historicalDecisionId), null);

        // Resolving a historical pending decision without an outbox row succeeds cleanly.
        const orch = new V02COrchestrator(migrated, evidenceDir);
        const decided = orch.decide({
          taskId: paused.taskId,
          decisionId: historicalDecisionId,
          option: "url_only",
        });
        assert.equal(decided.accepted, true);
        assert.equal(listDecisionNotifications(migrated).length, 0);
      } finally {
        migrated.close();
      }

      // Re-opening migrated DB is idempotent, and subsequent new decisions do create outbox rows.
      const reopened = new SqliteStateStore({ dbPath });
      try {
        assert.equal(reopened.withReadConnection((db) => hasDecisionNotificationsTable(db)), true);
        assert.equal(listDecisionNotifications(reopened).length, 0);
      } finally {
        reopened.close();
      }

      const newTask = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        workspaceKey: "ws-post-migration-new-task",
        scenario: "human_ambiguity_review",
      });
      const afterNew = new SqliteStateStore({ dbPath });
      try {
        const notifs = listDecisionNotifications(afterNew, { taskId: newTask.taskId });
        assert.equal(notifs.length, 1);
        assert.equal(notifs[0]!.status, "pending");
        assert.equal(notifs[0]!.decisionId, newTask.report!.pendingDecisionId);
      } finally {
        afterNew.close();
      }
    });
  });

  it("redacts colon-preceded paths, Chinese/space paths, internal IPv6, single-line source code, raw logs, and falls back to controlled templates for unsafe free text", async () => {
    const colonAndUnicodePaths = sanitizeNotificationText(
      [
        "key:/Users/alice/secret/repo",
        "路径:/Users/张三/我的 项目/测试 文件.ts",
        "位置：/opt/内部 项目/服务 配置.yaml",
        "file:C:\\Users\\张三\\我的 文档\\config.env",
        "win:D:/工作 目录/项目 A/secret.json",
        "home:~/我的 密钥/id_rsa",
        "url:file:///Users/张三/My Project/secret.txt",
        "winurl:file:///C:/Users/张三/My Project/key.pem",
      ].join(" "),
    );
    for (const leaked of [
      "/Users/alice",
      "/Users/张三",
      "我的 项目",
      "测试 文件",
      "/opt/内部",
      "服务 配置",
      "C:\\Users",
      "我的 文档",
      "D:/工作",
      "项目 A",
      "~/我的",
      "id_rsa",
      "My Project",
      "secret.txt",
      "key.pem",
    ]) {
      assert.equal(
        colonAndUnicodePaths.includes(leaked),
        false,
        `Colon/Chinese/space path leaked: ${leaked} in ${colonAndUnicodePaths}`,
      );
    }
    assert.ok(colonAndUnicodePaths.includes("[REDACTED_PATH]"));

    const ipv6Text = sanitizeNotificationText(
      [
        "loopback=::1",
        "full=0:0:0:0:0:0:0:1",
        "bracket=[::1]:4318/api",
        "unspec=[::]:8080",
        "url=http://[fd12:3456:789a::1]:8080/health",
        "ula=fd00::1234",
        "ula2:fc00::abcd",
        "ll:fe80::1%eth0",
        "llurl=http://[fe80::1%25en0]:4318/admin",
        "mapped=::ffff:127.0.0.1",
        "mapped2=::ffff:10.0.0.5",
        "mappedhex=::ffff:7f00:1",
      ].join(" "),
    );
    for (const leaked of [
      "::1",
      "0:0:0:0:0:0:0:1",
      "[::]",
      "fd12:3456",
      "fd00::",
      "fc00::",
      "fe80::",
      "ffff:127",
      "ffff:10",
      "ffff:7f00",
    ]) {
      assert.equal(ipv6Text.includes(leaked), false, `Internal IPv6 leaked: ${leaked} in ${ipv6Text}`);
    }
    assert.ok(ipv6Text.includes("[REDACTED_INTERNAL_ADDRESS]"));

    const singleLineCodeAndLogs = sanitizeNotificationText(
      [
        "代码: const secret = process.env.API_KEY;",
        "导出: export default authHandler;",
        "判断: if (user.isAdmin) allowRoot();",
        "函数: def check_secret(x): return x",
        "方法: fn main() { run_hidden(); }",
        "异步: await fetch('/internal');",
        "日志:2026-12-27 12:00:00 INFO worker started",
        "错误：[ERROR] database pool exhausted",
        "结构化:{\"level\":\"error\",\"msg\":\"pool_dead\"}",
        "报错: TypeError: cannot read properties of undefined",
        "工具: npm ERR! code ELIFECYCLE",
        "内部: node:internal/modules/cjs/loader:1148",
        "进程: pid=9981 exitCode=1 signal=SIGKILL",
        "访问: GET /api/secret HTTP/1.1 500",
      ].join("\n"),
    );
    for (const leaked of [
      "process.env",
      "authHandler",
      "allowRoot",
      "check_secret",
      "run_hidden",
      "fetch('/internal')",
      "worker started",
      "pool exhausted",
      "pool_dead",
      "cannot read properties",
      "ELIFECYCLE",
      "modules/cjs/loader",
      "exitCode=1",
      "HTTP/1.1 500",
    ]) {
      assert.equal(
        singleLineCodeAndLogs.includes(leaked),
        false,
        `Single-line code or raw log leaked: ${leaked} in ${singleLineCodeAndLogs}`,
      );
    }
    assert.ok(singleLineCodeAndLogs.includes("[REDACTED_CODE]"));
    assert.ok(singleLineCodeAndLogs.includes("[REDACTED_LOG]"));

    // Controlled template fallback: contaminated or unconfirmably safe free text is omitted completely.
    assert.equal(isConfirmedSafeNotificationText("请确认刷新后筛选是否仅保存在 URL？"), true);
    assert.equal(isConfirmedSafeNotificationText("包含 [REDACTED_PATH] 的文本"), false);
    assert.equal(isConfirmedSafeNotificationText("查看 src/secret/file.ts 确认"), false);
    assert.equal(isConfirmedSafeNotificationText("第一行", "第一行\n第二行"), false);

    const builtUnsafe = buildDecisionNotificationPayload({
      decisionId: "dec-template-1",
      taskId: "task-template-1",
      issueKey: "design:/Users/张三/秘密 项目",
      sourceRole: "designer",
      stageType: "design",
      round: 1,
      nodeId: "node-1",
      attemptId: "att-1",
      requirementVersion: 1,
      candidateId: null,
      status: "pending",
      question: "请检查 path:/Users/张三/我的 项目/app.ts 与 fd00::1 后决定",
      description: "单行源码 const a = 1; 以及日志 [ERROR] crashed",
      options: [
        {
          option: "opt:/Users/bad",
          label: "包含未确认安全路径 src/internal/auth.ts 的标签",
          impact: "包含 if (ok) run(); 的影响描述",
          recommended: true,
        },
      ],
      recommendedOption: "opt:/Users/bad",
      evidenceRefs: ["/Users/张三/runs/design.json"],
      createdAt: "2026-12-27T00:00:00.000Z",
      expiresAt: "2026-12-28T00:00:00.000Z",
      resolvedAt: null,
      chosenOption: null,
      userNote: null,
      finalDecisionSummary: null,
      resultingRequirementVersion: null,
      statusReason: null,
    });
    assert.match(builtUnsafe.payload.issueKey, /^issue:[0-9a-f]{12}$/);
    assert.equal(builtUnsafe.payload.options[0]!.option, "option_1");
    assert.equal(builtUnsafe.payload.recommendedOption, "option_1");
    assert.equal(builtUnsafe.payloadJson.includes("[REDACTED"), false);
    assert.equal(builtUnsafe.payloadJson.includes("张三"), false);
    assert.equal(builtUnsafe.payloadJson.includes("fd00"), false);
    assert.equal(builtUnsafe.payloadJson.includes("auth.ts"), false);
    assert.ok(builtUnsafe.payload.question.includes("返回本地工作台"));
    assert.ok(builtUnsafe.payload.summary.includes("返回本地工作台"));
  });

  it("decouples invalidation from payload parsing and isolates single corrupted notification rows across all integrity failures", async () => {
    // Part A: Corrupted notification payload MUST NOT block resolve, upgrade, expire, or cancel.
    const lifecycleCases = ["resolve", "upgrade", "expire", "cancel"] as const;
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
          const notif = getDecisionNotificationByDecision(store, decisionId)!;
          // Corrupt payload_json to unparseable garbage while status is pending.
          store.runInTransactionWithConnection((db) => {
            db.prepare("UPDATE decision_notifications SET payload_json = ? WHERE notification_id = ?").run(
              "{corrupted-json-not-valid",
              notif.notificationId,
            );
          });
          const inspectedBefore = inspectDecisionNotification(store, notif.notificationId);
          assert.equal(inspectedBefore.notification, null, mode);
          assert.equal(inspectedBefore.corrupted?.failureCode, "notification_payload_digest_mismatch", mode);

          const orch = new V02COrchestrator(store, evidenceDir, { now: () => clock.now() });
          if (mode === "resolve") {
            const decided = orch.decide({
              taskId: paused.taskId,
              decisionId,
              option: "keep_current_requirement",
            });
            assert.equal(decided.accepted, true, mode);
          } else if (mode === "upgrade") {
            const decided = orch.decide({
              taskId: paused.taskId,
              decisionId,
              option: "url_only",
            });
            assert.equal(decided.accepted, true, mode);
            assert.equal(decided.resultingRequirementVersion, 2, mode);
          } else if (mode === "expire") {
            const policy = orch.getPolicy(paused.taskId);
            clock.advance(policy.decisionTtlMs + 5_000);
            const decisions = orch.refreshDecisions(paused.taskId);
            assert.equal(decisions.find((d) => d.decisionId === decisionId)?.status, "expired", mode);
          } else {
            const cancelled = orch.cancelTask(paused.taskId, "Cancel with corrupted notification");
            assert.equal(cancelled.cancelled, true, mode);
          }

          // Row was cleanly marked invalidated in SQL without failing on corrupted payload.
          const rawStatus = store.withReadConnection((db) =>
            db
              .prepare("SELECT status, invalidation_reason FROM decision_notifications WHERE notification_id = ?")
              .get(notif.notificationId) as Record<string, unknown>,
          );
          assert.equal(rawStatus["status"], "invalidated", mode);
          assert.equal(
            rawStatus["invalidation_reason"],
            mode === "resolve"
              ? "decision_resolved"
              : mode === "upgrade"
                ? "requirement_superseded"
                : mode === "expire"
                  ? "decision_expired"
                  : "decision_cancelled",
            mode,
          );
        } finally {
          store.close();
        }
      });
    }

    // Part B: Verify every integrity failure code blocks entering sending/retry_scheduled and isolates only the bad row.
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const clock = createManualV02CClock(1_800_000_000_000);
      const healthyTask = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        workspaceKey: "ws-healthy",
        scenario: "human_ambiguity",
        clock,
      });
      const tamperedTask = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        workspaceKey: "ws-tampered",
        scenario: "human_ambiguity_review",
        clock,
      });
      const store = new SqliteStateStore({ dbPath });
      try {
        const healthyNotif = getDecisionNotificationByDecision(store, healthyTask.report!.pendingDecisionId!)!;
        const badNotif = getDecisionNotificationByDecision(store, tamperedTask.report!.pendingDecisionId!)!;
        const basePayload = JSON.parse(badNotif.payloadJson) as Record<string, unknown>;

        const corruptionCases: readonly {
          readonly name: string;
          readonly expectedCode: string;
          readonly mutate: (db: DatabaseSync) => void;
        }[] = [
          {
            name: "digest_mismatch",
            expectedCode: "notification_payload_digest_mismatch",
            mutate: (db) => {
              db.prepare("UPDATE decision_notifications SET payload_sha256 = ? WHERE notification_id = ?").run(
                "0".repeat(64),
                badNotif.notificationId,
              );
            },
          },
          {
            name: "payload_version_unsupported",
            expectedCode: "notification_payload_version_unsupported",
            mutate: (db) => {
              db.prepare("UPDATE decision_notifications SET payload_version = 2 WHERE notification_id = ?").run(
                badNotif.notificationId,
              );
            },
          },
          {
            name: "corrupted_json_with_matching_sha",
            expectedCode: "notification_payload_corrupted",
            mutate: (db) => {
              const broken = "{broken";
              db.prepare(
                "UPDATE decision_notifications SET payload_json = ?, payload_sha256 = ? WHERE notification_id = ?",
              ).run(broken, computeNotificationPayloadSha256(broken), badNotif.notificationId);
            },
          },
          {
            name: "payload_notification_type_mismatch",
            expectedCode: "notification_payload_corrupted",
            mutate: (db) => {
              const forged = JSON.stringify({ ...basePayload, notificationType: "decision_resolved" });
              db.prepare(
                "UPDATE decision_notifications SET payload_json = ?, payload_sha256 = ? WHERE notification_id = ?",
              ).run(forged, computeNotificationPayloadSha256(forged), badNotif.notificationId);
            },
          },
          {
            name: "payload_task_id_mismatch",
            expectedCode: "notification_payload_mismatch",
            mutate: (db) => {
              const forged = JSON.stringify({ ...basePayload, taskId: "task-forged" });
              db.prepare(
                "UPDATE decision_notifications SET payload_json = ?, payload_sha256 = ? WHERE notification_id = ?",
              ).run(forged, computeNotificationPayloadSha256(forged), badNotif.notificationId);
            },
          },
          {
            name: "payload_decision_id_mismatch",
            expectedCode: "notification_payload_mismatch",
            mutate: (db) => {
              const forged = JSON.stringify({ ...basePayload, decisionId: "dec-forged" });
              db.prepare(
                "UPDATE decision_notifications SET payload_json = ?, payload_sha256 = ? WHERE notification_id = ?",
              ).run(forged, computeNotificationPayloadSha256(forged), badNotif.notificationId);
            },
          },
          {
            name: "payload_requirement_version_mismatch",
            expectedCode: "notification_payload_mismatch",
            mutate: (db) => {
              const forged = JSON.stringify({ ...basePayload, requirementVersion: 99 });
              db.prepare(
                "UPDATE decision_notifications SET payload_json = ?, payload_sha256 = ? WHERE notification_id = ?",
              ).run(forged, computeNotificationPayloadSha256(forged), badNotif.notificationId);
            },
          },
          {
            name: "dedup_key_schema_invalid",
            expectedCode: "notification_schema_invalid",
            mutate: (db) => {
              db.prepare("UPDATE decision_notifications SET dedup_key = ? WHERE notification_id = ?").run(
                "forged:dedup",
                badNotif.notificationId,
              );
            },
          },
        ];

        for (const item of corruptionCases) {
          // Reset badNotif back to original valid row before each corruption mutation.
          store.runInTransactionWithConnection((db) => {
            db.prepare(
              `UPDATE decision_notifications
               SET payload_version = 1, payload_json = ?, payload_sha256 = ?, dedup_key = ?
               WHERE notification_id = ?`,
            ).run(badNotif.payloadJson, badNotif.payloadSha256, badNotif.dedupKey, badNotif.notificationId);
            item.mutate(db);
          });

          const query = inspectDecisionNotifications(store);
          assert.equal(query.notifications.length, 1, item.name);
          assert.equal(query.notifications[0]!.notificationId, healthyNotif.notificationId, item.name);
          assert.equal(query.corrupted.length, 1, item.name);
          assert.equal(query.corrupted[0]!.notificationId, badNotif.notificationId, item.name);
          assert.equal(query.corrupted[0]!.failureCode, item.expectedCode, item.name);

          assert.equal(listDecisionNotifications(store).length, 1, item.name);
          assert.equal(getDecisionNotification(store, badNotif.notificationId), null, item.name);
          assert.equal(
            inspectDecisionNotificationByDecision(store, tamperedTask.report!.pendingDecisionId!).corrupted?.failureCode,
            item.expectedCode,
            item.name,
          );

          // Corrupted notification is strictly forbidden from entering sending.
          assert.throws(() => {
            updateDecisionNotificationStatus(store, {
              notificationId: badNotif.notificationId,
              status: "sending",
              updatedAt: new Date(clock.now()).toISOString(),
            });
          }, /Corrupted decision notification/);
        }

        // Healthy sibling notification can still enter sending unaffected by the isolated corrupted row.
        const sendingHealthy = updateDecisionNotificationStatus(store, {
          notificationId: healthyNotif.notificationId,
          status: "sending",
          now: () => clock.now(),
          attemptCount: 1,
          leaseOwner: "sender-healthy",
          updatedAt: new Date(clock.now()).toISOString(),
        });
        assert.equal(sendingHealthy.status, "sending");
      } finally {
        store.close();
      }
    });
  });

  it("re-verifies task, decision, requirement version, and original deadline before sending/retry and blocks late reactivation while preserving in-flight audit", async () => {
    // Case 1: Pre-send / pre-retry eligibility checks inside the same transaction.
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const clock = createManualV02CClock(1_800_000_000_000);
      const paused = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        scenario: "human_ambiguity",
        clock,
      });
      const decisionId = paused.report!.pendingDecisionId!;
      const store = new SqliteStateStore({ dbPath });
      try {
        const notif = getDecisionNotificationByDecision(store, decisionId)!;
        const decision = store.getV02CDecision(decisionId)!;
        const expiresMs = Date.parse(decision.expiresAt);

        // Reject entering sending when trusted clock >= original expiresAt even if audit updatedAt is pre-deadline.
        assert.throws(() => {
          updateDecisionNotificationStatus(store, {
            notificationId: notif.notificationId,
            status: "sending",
            now: () => expiresMs,
            updatedAt: new Date(clock.now()).toISOString(),
          });
        }, /deadline.*expired/);

        // Enter sending legitimately within the deadline window.
        const inFlight = updateDecisionNotificationStatus(store, {
          notificationId: notif.notificationId,
          status: "sending",
          now: () => clock.now(),
          attemptCount: 1,
          leaseOwner: "worker-A",
          leaseExpiresAt: new Date(clock.now() + 30_000).toISOString(),
          lastAttemptAt: new Date(clock.now()).toISOString(),
          updatedAt: new Date(clock.now()).toISOString(),
        });
        assert.equal(inFlight.status, "sending");

        // Stale lease owner is rejected.
        assert.throws(() => {
          updateDecisionNotificationStatus(store, {
            notificationId: notif.notificationId,
            status: "sent",
            expectedLeaseOwner: "worker-B",
            sentAt: new Date(clock.now() + 1_000).toISOString(),
            updatedAt: new Date(clock.now() + 1_000).toISOString(),
          });
        }, /Stale lease owner/);

        // Reject scheduling retry at or after original decision deadline.
        assert.throws(() => {
          updateDecisionNotificationStatus(store, {
            notificationId: notif.notificationId,
            status: "retry_scheduled",
            now: () => clock.now() + 1_000,
            expectedLeaseOwner: "worker-A",
            nextAttemptAt: decision.expiresAt,
            updatedAt: new Date(clock.now() + 1_000).toISOString(),
          });
        }, /at or after decision deadline/);

        // Now locally resolve & upgrade the requirement while the notification is in-flight (sending).
        const orch = new V02COrchestrator(store, evidenceDir, { now: () => clock.now() + 2_000 });
        const decided = orch.decide({
          taskId: paused.taskId,
          decisionId,
          option: "url_only",
        });
        assert.equal(decided.accepted, true);
        assert.equal(decided.resultingRequirementVersion, 2);

        // Invalidation leaves in-flight 'sending' notification alone so in-flight audit is not destroyed.
        assert.equal(getDecisionNotification(store, notif.notificationId)?.status, "sending");

        // Late worker trying to enter retry_scheduled MUST be rejected because task/decision/version changed.
        assert.throws(() => {
          updateDecisionNotificationStatus(store, {
            notificationId: notif.notificationId,
            status: "retry_scheduled",
            now: () => clock.now() + 3_000,
            expectedLeaseOwner: "worker-A",
            nextAttemptAt: new Date(clock.now() + 10_000).toISOString(),
            updatedAt: new Date(clock.now() + 3_000).toISOString(),
          });
        }, /expected waiting_decision/);

        // Late worker reporting the in-flight send actually succeeded retains audit without touching task/decision.
        const taskBeforeAudit = store.getTask(paused.taskId)!;
        const decisionBeforeAudit = store.getV02CDecision(decisionId)!;
        const usageBeforeAudit = store.listV02CUsage(paused.taskId);
        const audited = updateDecisionNotificationStatus(store, {
          notificationId: notif.notificationId,
          status: "sent",
          now: () => clock.now() + 3_000,
          expectedLeaseOwner: "worker-A",
          sentAt: new Date(clock.now() + 3_000).toISOString(),
          externalMessageId: "ext-msg-inflight-001",
          updatedAt: new Date(clock.now() + 3_000).toISOString(),
        });
        assert.equal(audited.status, "sent");
        assert.equal(audited.externalMessageId, "ext-msg-inflight-001");
        assert.equal(audited.leaseOwner, null);
        assert.deepEqual(store.getTask(paused.taskId), taskBeforeAudit);
        assert.deepEqual(store.getV02CDecision(decisionId), decisionBeforeAudit);
        assert.deepEqual(store.listV02CUsage(paused.taskId), usageBeforeAudit);
      } finally {
        store.close();
      }
    });

    // Case 2: Once invalidated, late send results can NEVER reactivate or overwrite the invalidated notification.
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
      const store = new SqliteStateStore({ dbPath });
      try {
        const notif = getDecisionNotificationByDecision(store, decisionId)!;
        const orch = new V02COrchestrator(store, evidenceDir, { now: () => clock.now() + 1_000 });
        assert.equal(
          orch.decide({ taskId: paused.taskId, decisionId, option: "keep_current_requirement" }).accepted,
          true,
        );
        const invalidated = getDecisionNotification(store, notif.notificationId)!;
        assert.equal(invalidated.status, "invalidated");
        assert.equal(invalidated.invalidationReason, "decision_resolved");

        for (const lateStatus of ["pending", "sending", "sent", "retry_scheduled", "failed", "needs_inspection"] as const) {
          assert.throws(() => {
            updateDecisionNotificationStatus(store, {
              notificationId: notif.notificationId,
              status: lateStatus,
              now: () => clock.now() + 2_000,
              updatedAt: new Date(clock.now() + 2_000).toISOString(),
            });
          }, /Illegal decision notification status transition/);
        }
        assert.deepEqual(getDecisionNotification(store, notif.notificationId), invalidated);
      } finally {
        store.close();
      }
    });

    // Case 3: Tampering decision deadline or decision_requested event blocks entering sending.
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const clock = createManualV02CClock(1_800_000_000_000);
      const paused = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        scenario: "human_ambiguity",
        clock,
      });
      const decisionId = paused.report!.pendingDecisionId!;
      const store = new SqliteStateStore({ dbPath });
      try {
        const notif = getDecisionNotificationByDecision(store, decisionId)!;
        store.runInTransactionWithConnection((db) => {
          db.prepare("UPDATE v02c_decisions SET expires_at = ? WHERE decision_id = ?").run(
            "2099-01-01T00:00:00.000Z",
            decisionId,
          );
        });
        assert.throws(() => {
          updateDecisionNotificationStatus(store, {
            notificationId: notif.notificationId,
            status: "sending",
            now: () => clock.now() + 1_000,
            updatedAt: new Date(clock.now() + 1_000).toISOString(),
          });
        }, /deadline metadata does not match/);
      } finally {
        store.close();
      }
    });
  });

  it("enforces authoritative DB validation in enqueueDecisionNotification and rejects resolved, expired, cancelled, stale-version, and mismatched requests", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const clock = createManualV02CClock(1_800_000_000_000);
      const paused = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        scenario: "human_ambiguity",
        clock,
      });
      const decisionId = paused.report!.pendingDecisionId!;
      const store = new SqliteStateStore({ dbPath });
      try {
        const authoritative = store.getV02CDecision(decisionId)!;
        const now = () => clock.now();

        // 1. Valid idempotent replay succeeds.
        const idempotent = enqueueDecisionNotification(store, { decision: authoritative, now });
        assert.equal(idempotent.created, false);
        assert.equal(idempotent.deduplicated, true);

        // 2. Content mismatch against authoritative DB record is rejected.
        assert.throws(() => {
          enqueueDecisionNotification(store, {
            decision: { ...authoritative, question: "Tampered question" },
            now,
          });
        }, /does not match authoritative database record/);
        assert.throws(() => {
          enqueueDecisionNotification(store, {
            decision: { ...authoritative, expiresAt: "2099-01-01T00:00:00.000Z" },
            now,
          });
        }, /does not match authoritative database record/);

        // 3. Expired time window (trusted now >= expiresAt) is rejected even with pre-deadline createdAt.
        assert.throws(() => {
          enqueueDecisionNotification(store, {
            decision: authoritative,
            createdAt: authoritative.createdAt,
            now: () => Date.parse(authoritative.expiresAt),
          });
        }, /expired or out-of-window/);

        // 4. Resolved + upgraded requirement version (stale version) is rejected.
        const orch = new V02COrchestrator(store, evidenceDir, { now: () => clock.now() + 1_000 });
        assert.equal(orch.decide({ taskId: paused.taskId, decisionId, option: "url_only" }).accepted, true);
        const resolvedDecision = store.getV02CDecision(decisionId)!;
        assert.throws(() => {
          enqueueDecisionNotification(store, {
            decision: resolvedDecision,
            now: () => clock.now() + 2_000,
          });
        }, /expected waiting_decision|expected pending/);

        // Even if task status were waiting_decision, stale requirement version or resolved/expired/cancelled status is rejected.
        const paused2 = await runV02CFourRoleTask({
          evidenceBaseDir: evidenceDir,
          stateDbPath: dbPath,
          workspaceKey: "ws-cancel-enqueue",
          scenario: "human_ambiguity_develop",
          clock,
        });
        const cancelledDecisionId = paused2.report!.pendingDecisionId!;
        assert.equal(orch.cancelTask(paused2.taskId, "Cancelled for test").cancelled, true);
        const cancelledDecision = store.getV02CDecision(cancelledDecisionId)!;
        assert.throws(() => {
          enqueueDecisionNotification(store, {
            decision: cancelledDecision,
            now,
          });
        }, /expected waiting_decision|expected pending/);

        const paused3 = await runV02CFourRoleTask({
          evidenceBaseDir: evidenceDir,
          stateDbPath: dbPath,
          workspaceKey: "ws-expire-enqueue",
          scenario: "human_ambiguity_test_plan",
          clock,
        });
        const expiredDecisionId = paused3.report!.pendingDecisionId!;
        const policy3 = orch.getPolicy(paused3.taskId);
        clock.advance(policy3.decisionTtlMs + 10_000);
        const orchExpired = new V02COrchestrator(store, evidenceDir, { now: () => clock.now() });
        orchExpired.refreshDecisions(paused3.taskId);
        const expiredDecision = store.getV02CDecision(expiredDecisionId)!;
        assert.equal(expiredDecision.status, "expired");
        assert.throws(() => {
          enqueueDecisionNotification(store, {
            decision: expiredDecision,
            now,
          });
        }, /decision status is expired/);

        // 5. Stale requirementVersion while task is still waiting_decision is rejected.
        const paused4 = await runV02CFourRoleTask({
          evidenceBaseDir: evidenceDir,
          stateDbPath: dbPath,
          workspaceKey: "ws-stale-ver-enqueue",
          scenario: "human_ambiguity",
          clock,
        });
        const staleDecisionId = paused4.report!.pendingDecisionId!;
        store.runInTransactionWithConnection((db) => {
          db.prepare("UPDATE tasks SET current_requirement_version = 2 WHERE task_id = ?").run(paused4.taskId);
        });
        const staleDecision = store.getV02CDecision(staleDecisionId)!;
        assert.throws(() => {
          enqueueDecisionNotification(store, {
            decision: staleDecision,
            now,
          });
        }, /stale decision/);
      } finally {
        store.close();
      }
    });
  });

  it("handles real dual-process contention, SIGKILL before/after commit, and pre-V04-B2 historical DB replay without backfilling", { timeout: 60_000 }, async () => {
    // 1. Real dual-process contention on requestDecision AND direct enqueueDecisionNotification.
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const clockMs = 1_800_000_000_000;
      const clock = createManualV02CClock(clockMs);
      const blocked = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        scenario: "authority_violation",
        clock,
      });
      const cand = blocked.report!.candidates[0]!;
      const requestJson = JSON.stringify({
        taskId: blocked.taskId,
        issueKey: "multiprocess:req-v1:shared",
        candidateId: cand.candidateId,
        question: "双进程并发发起同一裁决时，是否只生成一条待办与一条通知？",
        description: "真实双进程竞争验证 SQLite 事务与唯一约束。",
        options: sampleUpgradeDecisionOptions(),
        recommendedOption: "upgrade_url_only",
        evidenceRefs: [cand.diffPath],
      });
      const startAtMs = Date.now() + 200;
      const [p1, p2] = await Promise.all([
        runOutboxWorker(["request_decision", dbPath, evidenceDir, requestJson, String(clockMs), String(startAtMs)]),
        runOutboxWorker(["request_decision", dbPath, evidenceDir, requestJson, String(clockMs), String(startAtMs)]),
      ]);
      assert.equal(p1.code, 0, p1.stderr);
      assert.equal(p2.code, 0, p2.stderr);
      const o1 = JSON.parse(p1.stdout.trim()) as {
        ok: boolean;
        deduplicated: boolean;
        decisionId: string | null;
        notificationId: string | null;
        notificationCount: number;
      };
      const o2 = JSON.parse(p2.stdout.trim()) as typeof o1;
      assert.equal(o1.ok, true);
      assert.equal(o2.ok, true);
      assert.ok(o1.decisionId);
      const sharedDecisionId = o1.decisionId;
      assert.equal(sharedDecisionId, o2.decisionId);
      assert.ok(o1.notificationId);
      assert.equal(o1.notificationId, o2.notificationId);
      assert.equal(Number(o1.deduplicated) + Number(o2.deduplicated), 1);

      const store = new SqliteStateStore({ dbPath });
      try {
        assert.equal(store.listV02CDecisions(blocked.taskId).length, 1);
        const notifs = listDecisionNotifications(store, { taskId: blocked.taskId });
        assert.equal(notifs.length, 1);
        assert.equal(notifs[0]!.notificationId, o1.notificationId);

        // Clear notification row to also race direct enqueueDecisionNotification across two OS processes.
        store.runInTransactionWithConnection((db) => {
          db.prepare("DELETE FROM decision_notifications WHERE decision_id = ?").run(sharedDecisionId);
        });
      } finally {
        store.close();
      }

      const enqueueStartAt = Date.now() + 200;
      const [e1, e2] = await Promise.all([
        runOutboxWorker(["enqueue_decision", dbPath, sharedDecisionId, String(clockMs), String(enqueueStartAt)]),
        runOutboxWorker(["enqueue_decision", dbPath, sharedDecisionId, String(clockMs), String(enqueueStartAt)]),
      ]);
      assert.equal(e1.code, 0, e1.stderr);
      assert.equal(e2.code, 0, e2.stderr);
      const eq1 = JSON.parse(e1.stdout.trim()) as {
        created: boolean;
        deduplicated: boolean;
        notificationId: string;
      };
      const eq2 = JSON.parse(e2.stdout.trim()) as typeof eq1;
      assert.equal(Number(eq1.created) + Number(eq2.created), 1);
      assert.equal(Number(eq1.deduplicated) + Number(eq2.deduplicated), 1);
      assert.equal(eq1.notificationId, eq2.notificationId);

      const verifyStore = new SqliteStateStore({ dbPath });
      try {
        assert.equal(listDecisionNotifications(verifyStore, { taskId: blocked.taskId }).length, 1);
      } finally {
        verifyStore.close();
      }
    });

    // 2. Real SIGKILL before commit rolls back decision + notification cleanly.
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const clockMs = 1_800_000_000_000;
      const killed = await runOutboxWorker(["crash_before_commit", dbPath, evidenceDir, String(clockMs)]);
      assert.equal(killed.signal, "SIGKILL", killed.stderr);

      const store = new SqliteStateStore({ dbPath });
      try {
        const tasks = store.listTasks();
        assert.equal(tasks.length, 1);
        const task = tasks[0]!;
        assert.notEqual(task.status, "waiting_decision");
        assert.equal(store.listV02CDecisions(task.taskId).length, 0);
        assert.equal(listDecisionNotifications(store, { taskId: task.taskId }).length, 0);
      } finally {
        store.close();
      }
    });

    // 3. Real SIGKILL after commit preserves decision + pending notification cleanly without duplication on replay.
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const clockMs = 1_800_000_000_000;
      const killed = await runOutboxWorker(["crash_after_commit", dbPath, evidenceDir, String(clockMs)]);
      assert.equal(killed.signal, "SIGKILL", killed.stderr);
      const committed = JSON.parse(killed.stdout.trim()) as { taskId: string; decisionId: string | null };
      assert.ok(committed.decisionId);
      const committedDecisionId = committed.decisionId;

      const store = new SqliteStateStore({ dbPath });
      try {
        assert.equal(store.getTask(committed.taskId)?.status, "waiting_decision");
        const decision = store.getV02CDecision(committedDecisionId)!;
        assert.equal(decision.status, "pending");
        const notif = getDecisionNotificationByDecision(store, committedDecisionId)!;
        assert.ok(notif);
        assert.equal(notif.status, "pending");
        assert.equal(notif.payloadSha256, computeNotificationPayloadSha256(notif.payloadJson));

        const orch = new V02COrchestrator(store, evidenceDir, { now: () => clockMs });
        assert.equal(orch.inspectRecovery(committed.taskId, { readOnly: true }).verdict, "waiting_decision");

        // Replaying requestDecision after restart must deduplicate without creating a second notification.
        const replay = orch.requestDecision({
          taskId: committed.taskId,
          issueKey: decision.issueKey,
          sourceRole: decision.sourceRole,
          stageType: decision.stageType,
          round: decision.round,
          nodeId: decision.nodeId,
          attemptId: decision.attemptId,
          requirementVersion: decision.requirementVersion,
          candidateId: decision.candidateId,
          question: decision.question,
          description: decision.description,
          options: decision.options,
          recommendedOption: decision.recommendedOption,
          evidenceRefs: decision.evidenceRefs,
        });
        assert.equal(replay.ok, true);
        assert.equal(replay.deduplicated, true);
        assert.equal(listDecisionNotifications(store, { taskId: committed.taskId }).length, 1);
      } finally {
        store.close();
      }
    });

    // 4. Historical pre-V04-B2 DB replay: no backfill, recovery + replay + resolve work cleanly.
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "historical.sqlite");
      const clockMs = 1_800_000_000_000;
      const clock = createManualV02CClock(clockMs);
      const paused = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        scenario: "human_ambiguity_review",
        clock,
      });
      const historicalDecisionId = paused.report!.pendingDecisionId!;

      const raw = new DatabaseSync(dbPath);
      try {
        raw.exec("DROP TABLE decision_notifications;");
      } finally {
        raw.close();
      }

      const migrated = new SqliteStateStore({ dbPath });
      try {
        assert.equal(listDecisionNotifications(migrated).length, 0);
        const orch = new V02COrchestrator(migrated, evidenceDir, { now: () => clockMs });
        assert.equal(orch.inspectRecovery(paused.taskId, { readOnly: true }).verdict, "waiting_decision");
        const histDecision = migrated.getV02CDecision(historicalDecisionId)!;
        // Replaying requestDecision for an already-pending historical decision deduplicates and does NOT backfill.
        const replayed = orch.requestDecision({
          taskId: paused.taskId,
          issueKey: histDecision.issueKey,
          sourceRole: histDecision.sourceRole,
          stageType: histDecision.stageType,
          round: histDecision.round,
          nodeId: histDecision.nodeId,
          attemptId: histDecision.attemptId,
          requirementVersion: histDecision.requirementVersion,
          candidateId: histDecision.candidateId,
          question: histDecision.question,
          description: histDecision.description,
          options: histDecision.options,
          recommendedOption: histDecision.recommendedOption,
          evidenceRefs: histDecision.evidenceRefs,
        });
        assert.equal(replayed.ok, true);
        assert.equal(replayed.deduplicated, true);
        assert.equal(listDecisionNotifications(migrated).length, 0);

        const decided = orch.decide({
          taskId: paused.taskId,
          decisionId: historicalDecisionId,
          option: "keep_current_requirement",
        });
        assert.equal(decided.accepted, true);
        assert.equal(listDecisionNotifications(migrated).length, 0);
      } finally {
        migrated.close();
      }

      const resumed = await resumeV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        taskId: paused.taskId,
        clock,
      });
      assert.equal(resumed.report?.status, "passed");
    });
  });

  it("enforces controlled templates and field-by-field allowlist on persisted DB payloads for Python one-liners, plain ERROR logs, Authorization headers, and root paths after Chinese punctuation", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const blocked = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        scenario: "authority_violation",
      });
      const cand = blocked.report!.candidates[0]!;
      const store = new SqliteStateStore({ dbPath });
      try {
        const orch = new V02COrchestrator(store, evidenceDir);
        const reqRes = orch.requestDecision({
          taskId: blocked.taskId,
          issueKey: "review:Authorization:Bearer_secret_issue",
          candidateId: cand.candidateId,
          question:
            "请检查，/secret.json 与位置：/.env 以及 Authorization: CustomScheme top_secret_cred_42，是否升级需求？",
          description:
            "from os import environ; print(environ['DB_PASS']) 以及日志，ERROR database socket hang up 与查看（/Dockerfile）和参考「/我的 配置.yaml」",
          options: [
            {
              option: "opt_bearer_token",
              label: "方案 A：检查，/etc/passwd 与 Authorization: Basic dXNlcjpwYXNz",
              impact: "单行代码 def leak_py(x): return x + 1 或 ERROR worker died",
              recommended: true,
              requirementChange: {
                reason: "Upgrade requirement cleanly",
                rawRequirementSuffix: "\n[人工裁决] 升级需求版本。",
                frozenRequirementSummary: "Upgraded frozen requirement summary",
                acceptanceCriteria: V02B_FROZEN_ACCEPTANCE_CRITERIA,
              },
            },
            {
              option: "safe_upgrade_v2",
              label: "维持受控升级方案",
              impact: "升级需求版本并重新执行验证与独立验收。",
              recommended: false,
              requirementChange: {
                reason: "Second upgrade option",
                rawRequirementSuffix: "\n[人工裁决] 升级需求版本 B。",
                frozenRequirementSummary: "Upgraded frozen requirement summary B",
                acceptanceCriteria: V02B_FROZEN_ACCEPTANCE_CRITERIA,
              },
            },
          ],
          recommendedOption: "opt_bearer_token",
          evidenceRefs: [cand.diffPath],
        });
        assert.equal(reqRes.ok, true);
        assert.ok(reqRes.decision);

        // Local v02c_decisions retains full context for workbench display, while persisted outbox payload uses controlled templates.
        const localDecision = store.getV02CDecision(reqRes.decision.decisionId)!;
        assert.ok(localDecision.question.includes("/secret.json"));

        const persisted = getDecisionNotificationByDecision(store, reqRes.decision.decisionId)!;
        assert.ok(persisted);
        const p = persisted.payload;

        // Field-by-field verification of the persisted DB payload.
        assert.equal(p.schemaVersion, 1);
        assert.equal(p.notificationType, "decision_requested");
        assert.equal(p.taskId, blocked.taskId);
        assert.equal(p.decisionId, reqRes.decision.decisionId);
        assert.equal(p.requirementVersion, 1);
        assert.match(p.issueKey, /^issue:[0-9a-f]{12}$/);
        assert.equal(p.title, "本地待裁决");
        assert.ok(p.question.includes("返回本地工作台"));
        assert.ok(p.summary.includes("返回本地工作台"));
        assert.equal(p.actionHint, DECISION_NOTIFICATION_ACTION_HINT);
        assert.equal(p.options.length, 2);
        assert.equal(p.options[0]!.option, "option_1");
        assert.equal(p.options[0]!.recommended, true);
        assert.ok(p.options[0]!.label.includes("返回本地工作台"));
        assert.ok(p.options[0]!.impact.includes("返回本地工作台"));
        // Clean safe option keeps its readable safe text and option ID.
        assert.equal(p.options[1]!.option, "safe_upgrade_v2");
        assert.equal(p.options[1]!.recommended, false);
        assert.equal(p.options[1]!.label, "维持受控升级方案");
        assert.equal(p.options[1]!.impact, "升级需求版本并重新执行验证与独立验收。");
        assert.equal(p.recommendedOption, "option_1");

        const forbiddenInPersisted = [
          "secret.json",
          "/.env",
          "top_secret_cred_42",
          "Authorization",
          "environ",
          "DB_PASS",
          "ERROR",
          "socket hang up",
          "Dockerfile",
          "我的 配置.yaml",
          "etc/passwd",
          "dXNlcjpwYXNz",
          "leak_py",
          "worker died",
          "opt_bearer_token",
          "[REDACTED",
        ];
        for (const forbidden of forbiddenInPersisted) {
          assert.equal(
            persisted.payloadJson.includes(forbidden),
            false,
            `Persisted notification payload leaked forbidden token: ${forbidden}`,
          );
        }

        // Direct sanitizer checks for all four Round 2 P1 categories.
        const pySanitized = sanitizeNotificationText(
          "from os import environ; print(secret_val) | def check(x): return x | raise RuntimeError('boom') | x = os.getenv('KEY')",
        );
        assert.equal(pySanitized.includes("environ"), false);
        assert.equal(pySanitized.includes("secret_val"), false);
        assert.equal(pySanitized.includes("RuntimeError"), false);
        assert.equal(pySanitized.includes("os.getenv"), false);
        assert.ok(pySanitized.includes("[REDACTED_CODE]"));

        const errLogSanitized = sanitizeNotificationText(
          "ERROR database pool exhausted\n请检查，ERROR socket hang up\nWARN retry budget low",
        );
        assert.equal(errLogSanitized.includes("database pool exhausted"), false);
        assert.equal(errLogSanitized.includes("socket hang up"), false);
        assert.equal(errLogSanitized.includes("retry budget low"), false);
        assert.ok(errLogSanitized.includes("[REDACTED_LOG]"));

        const authSanitized = sanitizeNotificationText(
          "Authorization: CustomScheme raw_token_999 Proxy-Authorization: Digest username=\"admin\", nonce=\"abc\" Authorization：Bearer chinese_colon_tok",
        );
        assert.equal(authSanitized.includes("raw_token_999"), false);
        assert.equal(authSanitized.includes("admin"), false);
        assert.equal(authSanitized.includes("chinese_colon_tok"), false);
        assert.ok(authSanitized.includes("[REDACTED]"));

        const cnRootPathSanitized = sanitizeNotificationText(
          "请检查，/secret.json 位置：/.env 查看（/Dockerfile）参考「/我的 配置.yaml」打开、/hosts",
        );
        assert.equal(cnRootPathSanitized.includes("secret.json"), false);
        assert.equal(cnRootPathSanitized.includes("/.env"), false);
        assert.equal(cnRootPathSanitized.includes("Dockerfile"), false);
        assert.equal(cnRootPathSanitized.includes("我的 配置.yaml"), false);
        assert.equal(cnRootPathSanitized.includes("/hosts"), false);
        assert.ok(cnRootPathSanitized.includes("[REDACTED_PATH]"));
      } finally {
        store.close();
      }
    });
  });

  it("removes whole credential fields including quoted and folded Digest parameters without accumulating markers", () => {
    for (const header of [
      'Proxy-Authorization: Digest username="demo,user", nonce="abc", response="demo-response"',
      'Authorization: Digest username="demo",\r\n  nonce="abc",\r\n  response="demo-response"',
      'authorization: CustomScheme demo Proxy-Authorization: Digest username="user", nonce="abc"',
      'Authorization：Bearer demo-value',
      'API Key：ExampleOnly123',
      '访问令牌：示例凭据',
    ]) {
      const cleaned = sanitizeNotificationText(header);
      assert.equal(cleaned, "[REDACTED]");
      assert.equal(sanitizeNotificationText(cleaned), cleaned);
    }
    assert.equal(isConfirmedSafeNotificationText("访问令牌是本地测试示例"), false);
    assert.equal(isConfirmedSafeNotificationText("未分类的文本 UnknownMarker"), false);
    const mixed = sanitizeNotificationText("Proxy-Authorization: Digest username=\"demo\"\nError worker stopped");
    assert.equal(mixed, "[REDACTED] [REDACTED_LOG]");
    assert.equal(sanitizeNotificationText(mixed), mixed);
  });

  it("keeps untrusted prose and authentication details out of SQLite on enqueue, reopen and failure", async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, "state.sqlite");
      const evidenceBaseDir = path.join(dir, "runs");
      const clock = createManualV02CClock();
      const blocked = await runV02CFourRoleTask({
        stateDbPath: dbPath, evidenceBaseDir, scenario: "authority_violation", clock,
      });
      const candidate = blocked.report?.candidates[0];
      const [first, second] = sampleUpgradeDecisionOptions();
      assert.ok(candidate && first && second);
      const writer = new SqliteStateStore({ dbPath });
      let notificationId: string;
      try {
        const result = new V02COrchestrator(writer, evidenceBaseDir, { now: clock.now }).requestDecision({
          taskId: blocked.taskId,
          issueKey: "review:privacy",
          candidateId: candidate.candidateId,
          question: "访问令牌：SyntheticExampleOnly",
          description: "error worker crashed request Demo123",
          options: [
            { ...first, label: "API Key：ExampleOnly123", impact: "dEbUg worker output Demo456" },
            second,
          ],
          recommendedOption: first.option,
          evidenceRefs: [candidate.diffPath],
        });
        assert.ok(result.ok && result.decision);
        const notification = getDecisionNotificationByDecision(writer, result.decision.decisionId);
        assert.ok(notification);
        notificationId = notification.notificationId;
        const { question, summary, options } = notification.payload;
        const [hidden, visible] = options;
        assert.ok(hidden && visible);
        for (const text of [question, summary, hidden.label, hidden.impact]) {
          assert.match(text, /本地工作台/);
        }
        assert.equal(visible.label, second.label);
      } finally {
        writer.close();
      }

      const sender = new SqliteStateStore({ dbPath });
      try {
        const common = { notificationId, now: clock.now, updatedAt: new Date(clock.now()).toISOString() };
        const sending = updateDecisionNotificationStatus(sender, { ...common, status: "sending", attemptCount: 1 });
        assert.equal(sending.status, "sending");
        updateDecisionNotificationStatus(sender, {
          ...common, status: "failed", lastErrorCode: "proxy_auth_failed",
          lastErrorSummary: 'Proxy-Authorization: Digest username="demo-user", nonce="test-nonce", response="demo-response"',
        });
      } finally {
        sender.close();
      }

      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const row = db.prepare(
          "SELECT payload_json, last_error_code, last_error_summary FROM decision_notifications WHERE notification_id = ?",
        ).get(notificationId);
        assert.ok(row && typeof row["payload_json"] === "string");
        assert.doesNotMatch(row["payload_json"], /SyntheticExampleOnly|ExampleOnly123|Demo123|Demo456/);
        assert.equal(row["last_error_code"], "proxy_auth_failed");
        assert.equal(row["last_error_summary"], "[REDACTED]");
      } finally {
        db.close();
      }
    });
  });

  it("requires both creation and policy proof before disclosing a generated task ID", async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, "state.sqlite");
      const clock = createManualV02CClock();
      const { taskId, report } = await runV02CFourRoleTask({
        stateDbPath: dbPath, evidenceBaseDir: path.join(dir, "runs"), scenario: "human_ambiguity", clock,
      });
      const store = new SqliteStateStore({ dbPath });
      try {
        assert.ok(report?.pendingDecisionId);
        const decision = store.getV02CDecision(report.pendingDecisionId);
        const n = getDecisionNotificationByDecision(store, report.pendingDecisionId);
        assert.ok(decision && n && n.payload.taskId === taskId);
        assert.equal(store.getTask(taskId)?.configSnapshot["customTaskId"], false);
        const move = (notificationId: string, status: "sending" | "retry_scheduled") =>
          updateDecisionNotificationStatus(store, { notificationId, status, now: clock.now, updatedAt: n.createdAt });
        assert.equal(move(n.notificationId, "sending").status, "sending");

        // A pre-binding task can have an untrusted false flag and an old clear-text payload.
        store.runInTransactionWithConnection(db => {
          db.prepare(`UPDATE events SET payload_json=json_remove(payload_json,
            '$.policyBindingVersion', '$.executionProfileDigest') WHERE task_id=? AND event_type='task_created'`)
            .run(taskId);
          db.prepare("UPDATE v02c_task_policies SET profile_binding=NULL WHERE task_id=?").run(taskId);
        });
        assert.equal(inspectDecisionNotification(store, n.notificationId).corrupted?.failureCode,
          "notification_payload_mismatch");
        assert.equal(inspectDecisionNotificationByDecision(store, decision.decisionId).notification, null);
        assert.equal(inspectDecisionNotifications(store, { taskId }).corrupted.length, 1);
        assert.throws(() => move(n.notificationId, "retry_scheduled"), /notification_payload_mismatch/);
        assert.throws(() => enqueueDecisionNotification(store, { decision, now: clock.now }), /notification_payload_mismatch/);

        // Simulate the other upgrade path with no historical notification yet.
        store.runInTransactionWithConnection(db => {
          db.prepare("DELETE FROM decision_notifications WHERE notification_id=?").run(n.notificationId);
        });
        const fresh = enqueueDecisionNotification(store, { decision, now: clock.now }).notification;
        assert.match(fresh.payload.taskId, /^task:[0-9a-f]{32}$/);
        assert.equal(fresh.payloadJson.includes(taskId), false);
        for (const status of ["sending", "retry_scheduled", "sending"] as const) {
          assert.equal(move(fresh.notificationId, status).payloadJson, fresh.payloadJson);
        }
      } finally {
        store.close();
      }
    });
  });

  it("never trusts a missing, malformed or forged origin for a system-shaped task ID", async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, "state.sqlite");
      const clock = createManualV02CClock();
      const taskId = "task-v02c-20261225-081234-acdc0198";
      const { report } = await runV02CFourRoleTask({
        taskId, stateDbPath: dbPath, evidenceBaseDir: path.join(dir, "runs"), scenario: "human_ambiguity", clock,
      });
      const store = new SqliteStateStore({ dbPath });
      try {
        assert.ok(report?.pendingDecisionId);
        const n = getDecisionNotificationByDecision(store, report.pendingDecisionId);
        assert.ok(n && n.payload.taskId !== taskId);
        const decision = store.getV02CDecision(n.decisionId);
        assert.ok(decision);
        const raw = JSON.stringify({ ...n.payload, taskId });
        const snapshot = store.getTask(taskId)?.configSnapshot;
        assert.ok(snapshot);
        const legacy = { ...snapshot };
        delete legacy["customTaskId"];
        for (const origin of [undefined, "false", false]) {
          const config = origin === undefined ? legacy : { ...legacy, customTaskId: origin };
          store.runInTransactionWithConnection(db => {
            db.prepare("UPDATE tasks SET config_snapshot_json=? WHERE task_id=?").run(JSON.stringify(config), taskId);
            db.prepare("UPDATE decision_notifications SET payload_json=?,payload_sha256=? WHERE notification_id=?")
              .run(raw, computeNotificationPayloadSha256(raw), n.notificationId);
          });
          if (origin !== false) {
            assert.equal(inspectDecisionNotification(store, n.notificationId).corrupted?.failureCode,
              "notification_payload_mismatch");
          }
          assert.throws(() => updateDecisionNotificationStatus(store, {
            notificationId: n.notificationId, status: "sending", now: clock.now, updatedAt: n.createdAt,
          }), /notification_payload_mismatch|execution profile/);
          assert.throws(() => enqueueDecisionNotification(store, { decision, now: clock.now }), /execution profile/);
        }
      } finally {
        store.close();
      }
    });
  });

  it("aliases custom CLI task IDs on disk and blocks raw or substituted references after reopen", async () => {
    await withTempDir(async (dir) => {
      const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
      const aliases = new Set<string>();
      for (const taskId of [
        "Authorization: Bearer SyntheticOnly123", "http://192.168.1.2:8080/demo", "/Users/demo/private.ts",
        "task_xoxb-SyntheticOnly123456", "task-v02c-20261227-123456-deadbeef", "手动任务🚀",
      ]) {
        const dbPath = path.join(dir, `task-${aliases.size}.sqlite`);
        const evidenceBaseDir = path.join(dir, `runs-${aliases.size}`);
        const result = spawnSync(process.execPath, [
          cli, "task", "run", "--workflow-mode", "four_role_v02c", "--v02c-scenario", "human_ambiguity",
          "--task-id", taskId, "--state-db", dbPath, "--evidence-dir", evidenceBaseDir, "--json",
        ], { timeout: 15_000, encoding: "utf8" });
        assert.equal(result.status, 0);
        const store = new SqliteStateStore({ dbPath });
        try {
          const orch = new V02COrchestrator(store, evidenceBaseDir);
          assert.equal(orch.inspectRecovery(taskId, { readOnly: true }).verdict, "waiting_decision");
          const [n] = listDecisionNotifications(store, { taskId });
          assert.ok(n && n.taskId === taskId);
          assert.match(n.payload.taskId, /^task:[0-9a-f]{32}$/);
          assert.ok(!n.payloadJson.includes(taskId) && !aliases.has(n.payload.taskId));
          const decision = store.getV02CDecision(n.decisionId);
          assert.ok(decision);
          const replay = enqueueDecisionNotification(store, { decision });
          assert.ok(replay.deduplicated);
          assert.equal(replay.notification.payloadJson, n.payloadJson);
          const write = (json: string) => store.runInTransactionWithConnection(db => {
            db.prepare("UPDATE decision_notifications SET payload_json=?, payload_sha256=? WHERE notification_id=?")
              .run(json, computeNotificationPayloadSha256(json), n.notificationId);
          });
          for (const status of ["sending", "retry_scheduled", "sending"] as const) {
            const change = (): ReturnType<typeof updateDecisionNotificationStatus> => updateDecisionNotificationStatus(store, {
              notificationId: n.notificationId, status, updatedAt: new Date().toISOString(),
            });
            for (const replaced of [taskId, ...aliases]) {
              write(JSON.stringify({ ...n.payload, taskId: replaced }));
              assert.equal(inspectDecisionNotification(store, n.notificationId).corrupted?.failureCode,
                "notification_payload_mismatch");
              assert.throws(change, /notification_payload_mismatch/);
            }
            write(n.payloadJson);
            assert.equal(change().payloadJson, n.payloadJson);
          }
          aliases.add(n.payload.taskId);
          assert.ok(orch.cancelTask(taskId, "local cancellation").cancelled);
          assert.equal(store.getTask(taskId)?.status, "cancelled");
        } finally {
          store.close();
        }
      }
    });
  });

  for (const mode of ["redacted request event", "malformed UTF-16"] as const) {
    it(`prevents partial writes for ${mode} and preserves valid Unicode on replay`, async () => {
      await withTempDir(async (dir) => {
        const dbPath = path.join(dir, "state.sqlite");
        const evidenceBaseDir = path.join(dir, "runs");
        const { taskId, report } = await runV02CFourRoleTask({
          stateDbPath: dbPath, evidenceBaseDir, scenario: "authority_violation",
        });
        const candidate = report?.candidates[0];
        const [first, second] = sampleUpgradeDecisionOptions();
        assert.ok(candidate && first && second);
        const request = (issueKey: string, option: string) => ({
          taskId, issueKey, candidateId: candidate.candidateId, evidenceRefs: [candidate.diffPath],
          question: "是否升级？", description: "请选择方案", recommendedOption: option,
          options: [{ ...first, option }, { ...second, option: "\ufffd" }],
        });
        const valid = request("问题🚀", "首选🌐");
        const writer = new SqliteStateStore({ dbPath, extraSecrets: mode === "redacted request event" ? ["pending"] : [] });
        const task = writer.getTask(taskId);
        assert.ok(task);
        const snapshot = (store: SqliteStateStore) => [
          store.getTask(taskId), store.getWorkspaceLease(task.workspaceKey), store.listEvents(taskId),
          store.listV02CDecisions(taskId), inspectDecisionNotifications(store),
        ];
        const before = snapshot(writer);
        try {
          const orch = new V02COrchestrator(writer, evidenceBaseDir);
          if (mode === "redacted request event") {
            assert.throws(() => orch.requestDecision(valid), /audit binding/);
          } else {
            for (const bad of [request("问题\ud800", "正常"), request("正常", "\ud800"), request("正常", "\udfff")]) {
              assert.equal(orch.requestDecision(bad).failureCode, "decision_invalid_option");
            }
          }
        } finally {
          writer.close();
        }
        const reopened = new SqliteStateStore({ dbPath });
        try {
          assert.deepEqual(snapshot(reopened), before);
          const orch = new V02COrchestrator(reopened, evidenceBaseDir);
          const result = orch.requestDecision(valid);
          assert.ok(result.ok && result.decision);
          assert.equal(result.decision.recommendedOption, valid.recommendedOption);
          assert.ok(orch.requestDecision(valid).deduplicated);
          assert.equal(listDecisionNotifications(reopened).length, 1);
          const decision = result.decision;
          reopened.runInTransactionWithConnection(db => {
            db.prepare("DELETE FROM decision_notifications WHERE decision_id=?").run(decision.decisionId);
            db.prepare("UPDATE events SET payload_json=json_set(payload_json,'$.status','invalid') WHERE task_id=? AND event_type='decision_requested'").run(taskId);
          });
          assert.throws(() => enqueueDecisionNotification(reopened, { decision }), /audit binding/);
          assert.equal(listDecisionNotifications(reopened).length, 0);
        } finally {
          reopened.close();
        }
      });
    });
  }

  it("maps untrusted identifiers to stable notification aliases across SQLite reopen and retry", async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, "state.sqlite");
      const evidenceBaseDir = path.join(dir, "runs");
      const clock = createManualV02CClock();
      const { taskId, report } = await runV02CFourRoleTask({
        stateDbPath: dbPath, evidenceBaseDir, scenario: "authority_violation", clock,
      });
      const candidate = report?.candidates[0];
      const [first, second] = sampleUpgradeDecisionOptions();
      assert.ok(candidate && first && second);
      const identifiers = [
        "choice_ghp_" + "TEST".repeat(9), "option_1", "choice_xoxb-SyntheticOnly123456",
        "choice_sk-proj-SyntheticOnly", "sk_live_" + "Synthetic".repeat(3), "unclassified_id",
      ] as const;
      const input = {
        taskId, candidateId: candidate.candidateId, evidenceRefs: [candidate.diffPath],
        issueKey: "review:" + identifiers[0], question: "是否调整需求？", description: "请选择一项",
        options: identifiers.map((option, i) => ({ ...(i === 0 ? first : second), option })),
        recommendedOption: identifiers[0],
      };
      const writer = new SqliteStateStore({ dbPath });
      try {
        const result = new V02COrchestrator(writer, evidenceBaseDir, { now: clock.now }).requestDecision(input);
        assert.ok(result.ok && result.decision);
        assert.equal(result.decision.recommendedOption, input.recommendedOption);
      } finally {
        writer.close();
      }
      const store = new SqliteStateStore({ dbPath });
      try {
        const orch = new V02COrchestrator(store, evidenceBaseDir, { now: clock.now });
        assert.equal(orch.inspectRecovery(taskId, { readOnly: true }).verdict, "waiting_decision");
        const replay = orch.requestDecision(input);
        assert.ok(replay.deduplicated && replay.decision);
        const rows = listDecisionNotifications(store, { taskId });
        assert.equal(rows.length, 1);
        const [row] = rows;
        assert.ok(row && row.decisionId === replay.decision.decisionId);
        assert.match(row.payload.issueKey, /^issue:[0-9a-f]{12}$/);
        for (const id of identifiers) {
          if (id !== "option_1") assert.ok(!row.payloadJson.includes(id));
        }
        assert.deepEqual(row.payload.options.map(o => o.option),
          ["option_2", "option_1", "option_3", "option_4", "option_5", "option_6"]);
        assert.equal(row.payload.recommendedOption, "option_2");
        assert.deepEqual(row.payload.options.filter(o => o.recommended).map(o => o.option), ["option_2"]);
        for (const status of ["sending", "retry_scheduled", "sending"] as const) {
          const moved = updateDecisionNotificationStatus(store, {
            notificationId: row.notificationId, status, now: clock.now, updatedAt: row.createdAt,
          });
          assert.equal(moved.payloadJson, row.payloadJson);
        }
        // A pre-fix payload may have a valid digest despite containing raw IDs.
        const legacy = JSON.stringify({ ...row.payload, issueKey: input.issueKey });
        store.runInTransactionWithConnection(db => {
          db.prepare("UPDATE decision_notifications SET payload_json=?, payload_sha256=? WHERE notification_id=?")
            .run(legacy, computeNotificationPayloadSha256(legacy), row.notificationId);
        });
        assert.throws(() => updateDecisionNotificationStatus(store, {
          notificationId: row.notificationId, status: "retry_scheduled", now: clock.now, updatedAt: row.createdAt,
        }), /controlled payload/);
        assert.ok(orch.cancelTask(taskId, "cancel locally").cancelled);
      } finally {
        store.close();
      }
    });
  });

  it("rejects identifiers changed by audit redaction before reserving a workspace or creating a decision", async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, "state.sqlite");
      const evidenceBaseDir = path.join(dir, "runs");
      const { taskId, report } = await runV02CFourRoleTask({
        stateDbPath: dbPath, evidenceBaseDir, scenario: "authority_violation",
      });
      const candidate = report?.candidates[0];
      const [first, second] = sampleUpgradeDecisionOptions();
      assert.ok(candidate && first && second);
      const store = new SqliteStateStore({ dbPath });
      try {
        const orch = new V02COrchestrator(store, evidenceBaseDir);
        const task = store.getTask(taskId);
        assert.ok(task);
        const events = store.listEvents(taskId);
        const lease = store.getWorkspaceLease(task.workspaceKey);
        const marker = "sk-" + "SyntheticOnly123456";
        for (const [issueKey, option] of [["review:" + marker, first.option], ["review:plan", marker]] as const) {
          const result = orch.requestDecision({
            taskId, issueKey, candidateId: candidate.candidateId, evidenceRefs: [candidate.diffPath],
            question: "是否调整需求？", description: "请选择一项",
            options: [{ ...first, option }, second], recommendedOption: option,
          });
          assert.equal(result.ok, false);
          assert.ok(!result.reason.includes(marker));
          assert.deepEqual(store.getTask(taskId), task);
          assert.deepEqual(store.getWorkspaceLease(task.workspaceKey), lease);
          assert.deepEqual(store.listEvents(taskId), events);
          assert.deepEqual(store.listV02CDecisions(taskId), []);
          assert.deepEqual(listDecisionNotifications(store, { taskId }), []);
        }
      } finally {
        store.close();
      }
    });
  });

  it("blocks sending and retry when the request event disagrees with the decision despite an intact digest", async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, "state.sqlite");
      const evidenceBaseDir = path.join(dir, "runs");
      const clock = createManualV02CClock();
      const { taskId, report } = await runV02CFourRoleTask({
        stateDbPath: dbPath, evidenceBaseDir, scenario: "human_ambiguity_review", clock,
      });
      const store = new SqliteStateStore({ dbPath });
      try {
        const orch = new V02COrchestrator(store, evidenceBaseDir, { now: clock.now });
        assert.ok(report?.pendingDecisionId);
        const row = getDecisionNotificationByDecision(store, report.pendingDecisionId);
        assert.ok(row);
        const transition = (status: "sending" | "retry_scheduled") => updateDecisionNotificationStatus(store, {
          notificationId: row.notificationId, status, now: clock.now, updatedAt: row.createdAt,
        });
        for (const target of ["sending", "retry_scheduled"] as const) {
          const before = getDecisionNotification(store, row.notificationId);
          for (const change of [
            "node_id=NULL", "attempt_id=NULL", "candidate_id=NULL",
            ...["issueKey", "sourceRole", "stageType", "round", "status", "chosenOption", "userNote",
              "resultingRequirementVersion"].map(key => `payload_json=json_set(payload_json,'$.${key}','changed')`),
          ]) {
            store.runInTransactionWithConnection(db => {
              db.exec("SAVEPOINT invalid_event");
              try {
                const result = db.prepare(
                  `UPDATE events SET ${change} WHERE task_id=? AND event_type='decision_requested'`,
                ).run(taskId);
                assert.equal(result.changes, 1);
                assert.equal(orch.inspectRecovery(taskId, { readOnly: true }).verdict, "needs_inspection", change);
                assert.throws(() => transition(target), /audit binding/, change);
                assert.deepEqual(getDecisionNotification(store, row.notificationId), before);
              } finally {
                db.exec("ROLLBACK TO invalid_event; RELEASE invalid_event");
              }
            });
          }
          assert.equal(transition(target).status, target);
        }
      } finally {
        store.close();
      }
    });
  });

  it("separates trusted clock from audit timestamps and blocks sending, retry_scheduled, and enqueue after real dual-process write lock crosses deadline", { timeout: 60_000 }, async () => {
    // Part A: Explicit separation between audit updatedAt and trusted validity clock now().
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs-clock");
      const dbPath = path.join(tmpDir, "state-clock.sqlite");
      const clock = createManualV02CClock(1_800_000_000_000);
      const paused = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        scenario: "human_ambiguity",
        clock,
      });
      const decisionId = paused.report!.pendingDecisionId!;
      const store = new SqliteStateStore({ dbPath });
      try {
        const notif = getDecisionNotificationByDecision(store, decisionId)!;
        const decision = store.getV02CDecision(decisionId)!;
        const expiresMs = Date.parse(decision.expiresAt);

        // Pre-deadline audit updatedAt CANNOT bypass post-deadline trusted clock.
        assert.throws(() => {
          updateDecisionNotificationStatus(store, {
            notificationId: notif.notificationId,
            status: "sending",
            now: () => expiresMs + 500,
            updatedAt: decision.createdAt,
          });
        }, /deadline.*expired/);

        // Post-deadline audit updatedAt is still accepted when trusted clock is within the valid window.
        const sentAttempt = updateDecisionNotificationStatus(store, {
          notificationId: notif.notificationId,
          status: "sending",
          now: () => clock.now() + 1_000,
          attemptCount: 1,
          leaseOwner: "clock-worker",
          updatedAt: new Date(expiresMs + 5_000).toISOString(),
        });
        assert.equal(sentAttempt.status, "sending");
        assert.equal(sentAttempt.updatedAt, new Date(expiresMs + 5_000).toISOString());
      } finally {
        store.close();
      }
    });

    // Part B: Real dual-process SQLite write lock held across decision expiresAt blocks sending, retry_scheduled, and enqueue.
    const ttlMs = 2_500;
    await Promise.all([
      // 1) sending blocked after lock wait crosses deadline.
      withTempDir(async (tmpDir) => {
        const evidenceDir = path.join(tmpDir, "runs");
        const dbPath = path.join(tmpDir, "state.sqlite");
        const pausedSend = await runV02CFourRoleTask({
          evidenceBaseDir: evidenceDir,
          stateDbPath: dbPath,
          workspaceKey: "ws-lock-send",
          scenario: "human_ambiguity",
          limits: { decisionTtlMs: ttlMs },
        });
        const sendDecisionId = pausedSend.report!.pendingDecisionId!;
        let sendNotifId: string;
        let sendCreatedAt: string;
        let sendExpiresMs: number;
        const storeSend = new SqliteStateStore({ dbPath });
        try {
          const decision = storeSend.getV02CDecision(sendDecisionId)!;
          const notif = getDecisionNotificationByDecision(storeSend, sendDecisionId)!;
          sendNotifId = notif.notificationId;
          sendCreatedAt = decision.createdAt;
          sendExpiresMs = Date.parse(decision.expiresAt);
        } finally {
          storeSend.close();
        }
        const sendWorker = await spawnReadyOutboxWorker([
          "transition_status",
          dbPath,
          sendNotifId,
          "sending",
          sendCreatedAt,
        ]);
        const lockSend = await spawnLockHolder(dbPath, sendExpiresMs + 250);
        assert.ok(lockSend.lockedAtMs < sendExpiresMs, "Lock must be acquired before decision deadline.");
        const [lockSendDone, sendWorkerRes] = await Promise.all([lockSend.done, sendWorker.trigger()]);
        assert.equal(lockSendDone.code, 0, lockSendDone.stderr);
        assert.equal(sendWorkerRes.code, 0, sendWorkerRes.stderr);
        const sendOutcome = JSON.parse(sendWorkerRes.lastLine) as {
          ok: boolean;
          error?: string;
          invokedAtMs: number;
          finishedAtMs: number;
        };
        assert.equal(sendOutcome.ok, false);
        assert.match(sendOutcome.error ?? "", /deadline.*expired/);
        assert.ok(sendOutcome.invokedAtMs < sendExpiresMs, "Worker must enter update before deadline.");
        assert.ok(sendOutcome.finishedAtMs >= sendExpiresMs);
        const verifySend = new SqliteStateStore({ dbPath });
        try {
          assert.equal(getDecisionNotification(verifySend, sendNotifId)?.status, "pending");
        } finally {
          verifySend.close();
        }
      }),

      // 2) retry_scheduled blocked after lock wait crosses deadline.
      withTempDir(async (tmpDir) => {
        const evidenceDir = path.join(tmpDir, "runs");
        const dbPath = path.join(tmpDir, "state.sqlite");
        const pausedRetry = await runV02CFourRoleTask({
          evidenceBaseDir: evidenceDir,
          stateDbPath: dbPath,
          workspaceKey: "ws-lock-retry",
          scenario: "human_ambiguity",
          limits: { decisionTtlMs: ttlMs },
        });
        const retryDecisionId = pausedRetry.report!.pendingDecisionId!;
        let retryNotifId: string;
        let retryCreatedAt: string;
        let retryNextAttemptAt: string;
        let retryExpiresMs: number;
        const storeRetry = new SqliteStateStore({ dbPath });
        try {
          const decision = storeRetry.getV02CDecision(retryDecisionId)!;
          const notif = getDecisionNotificationByDecision(storeRetry, retryDecisionId)!;
          retryNotifId = notif.notificationId;
          retryCreatedAt = decision.createdAt;
          retryExpiresMs = Date.parse(decision.expiresAt);
          retryNextAttemptAt = new Date(retryExpiresMs - 100).toISOString();
          updateDecisionNotificationStatus(storeRetry, {
            notificationId: retryNotifId,
            status: "sending",
            attemptCount: 1,
            leaseOwner: "lock-retry-worker",
            updatedAt: retryCreatedAt,
          });
        } finally {
          storeRetry.close();
        }
        const retryWorker = await spawnReadyOutboxWorker([
          "transition_status",
          dbPath,
          retryNotifId,
          "retry_scheduled",
          retryCreatedAt,
          retryNextAttemptAt,
          "lock-retry-worker",
        ]);
        const lockRetry = await spawnLockHolder(dbPath, retryExpiresMs + 250);
        assert.ok(lockRetry.lockedAtMs < retryExpiresMs, "Lock must be acquired before retry deadline.");
        const [lockRetryDone, retryWorkerRes] = await Promise.all([lockRetry.done, retryWorker.trigger()]);
        assert.equal(lockRetryDone.code, 0, lockRetryDone.stderr);
        assert.equal(retryWorkerRes.code, 0, retryWorkerRes.stderr);
        const retryOutcome = JSON.parse(retryWorkerRes.lastLine) as {
          ok: boolean;
          error?: string;
          invokedAtMs: number;
          finishedAtMs: number;
        };
        assert.equal(retryOutcome.ok, false);
        assert.match(retryOutcome.error ?? "", /deadline.*expired/);
        assert.ok(retryOutcome.invokedAtMs < retryExpiresMs, "Worker must enter retry update before deadline.");
        assert.ok(retryOutcome.finishedAtMs >= retryExpiresMs);
        const verifyRetry = new SqliteStateStore({ dbPath });
        try {
          assert.equal(getDecisionNotification(verifyRetry, retryNotifId)?.status, "sending");
        } finally {
          verifyRetry.close();
        }
      }),

      // 3) enqueueDecisionNotification blocked after lock wait crosses deadline.
      withTempDir(async (tmpDir) => {
        const evidenceDir = path.join(tmpDir, "runs");
        const dbPath = path.join(tmpDir, "state.sqlite");
        const pausedEnq = await runV02CFourRoleTask({
          evidenceBaseDir: evidenceDir,
          stateDbPath: dbPath,
          workspaceKey: "ws-lock-enqueue",
          scenario: "human_ambiguity",
          limits: { decisionTtlMs: ttlMs },
        });
        const enqDecisionId = pausedEnq.report!.pendingDecisionId!;
        let enqExpiresMs: number;
        const storeEnq = new SqliteStateStore({ dbPath });
        try {
          const decision = storeEnq.getV02CDecision(enqDecisionId)!;
          enqExpiresMs = Date.parse(decision.expiresAt);
          storeEnq.runInTransactionWithConnection((db) => {
            db.prepare("DELETE FROM decision_notifications WHERE decision_id = ?").run(enqDecisionId);
          });
        } finally {
          storeEnq.close();
        }
        const enqWorker = await spawnReadyOutboxWorker([
          "enqueue_decision",
          dbPath,
          enqDecisionId,
          "wall",
          "0",
        ]);
        const lockEnq = await spawnLockHolder(dbPath, enqExpiresMs + 250);
        assert.ok(lockEnq.lockedAtMs < enqExpiresMs, "Lock must be acquired before enqueue deadline.");
        const [lockEnqDone, enqWorkerRes] = await Promise.all([lockEnq.done, enqWorker.trigger()]);
        assert.equal(lockEnqDone.code, 0, lockEnqDone.stderr);
        assert.equal(enqWorkerRes.code, 0, enqWorkerRes.stderr);
        const enqOutcome = JSON.parse(enqWorkerRes.lastLine) as {
          ok: boolean;
          error?: string;
          invokedAtMs: number;
          finishedAtMs: number;
        };
        assert.equal(enqOutcome.ok, false);
        assert.match(enqOutcome.error ?? "", /expired or out-of-window/);
        assert.ok(enqOutcome.invokedAtMs < enqExpiresMs, "Worker must enter enqueue before deadline.");
        assert.ok(enqOutcome.finishedAtMs >= enqExpiresMs);
        const verifyEnq = new SqliteStateStore({ dbPath });
        try {
          assert.equal(getDecisionNotificationByDecision(verifyEnq, enqDecisionId), null);
        } finally {
          verifyEnq.close();
        }
      }),
    ]);
  });

  it("guarantees unique sanitized option IDs, single recommendedOption matching, and rejects identity-matching tampered payload content before sending", async () => {
    // Part A: Collision-free unique sanitized option IDs + unique recommended flag.
    const built = buildDecisionNotificationPayload({
      decisionId: "dec-opt-uniq-1",
      taskId: "task-opt-uniq-1",
      issueKey: "design:req-v1:options",
      sourceRole: "designer",
      stageType: "design",
      round: 1,
      nodeId: "node-1",
      attemptId: "att-1",
      requirementVersion: 1,
      candidateId: null,
      status: "pending",
      question: "请选择合理的筛选状态持久化方式？",
      description: "请确认是否保存在 URL 参数中。",
      options: [
        {
          option: "opt:/Users/a",
          label: "方案一",
          impact: "仅保留 URL 参数",
          recommended: true,
        },
        {
          option: "option_1",
          label: "方案二",
          impact: "保留本地存储",
          recommended: true,
        },
        {
          option: "opt:/Users/b",
          label: "方案三",
          impact: "双写并优先 URL",
          recommended: false,
        },
      ],
      recommendedOption: "opt:/Users/b",
      evidenceRefs: [],
      createdAt: "2026-12-27T00:00:00.000Z",
      expiresAt: "2026-12-28T00:00:00.000Z",
      resolvedAt: null,
      chosenOption: null,
      userNote: null,
      finalDecisionSummary: null,
      resultingRequirementVersion: null,
      statusReason: null,
    });
    const ids = built.payload.options.map((o) => o.option);
    assert.equal(new Set(ids).size, 3);
    assert.deepEqual(ids, ["option_2", "option_1", "option_3"]);
    assert.equal(built.payload.recommendedOption, "option_3");
    assert.deepEqual(
      built.payload.options.filter((o) => o.recommended).map((o) => o.option),
      ["option_3"],
    );

    // Parser rejects duplicate option IDs, invalid recommendedOption, multi-recommended, and tampered actionHint.
    const rawValid = JSON.parse(built.payloadJson) as Record<string, unknown>;
    assert.throws(() => {
      parseDecisionNotificationPayload(
        JSON.stringify({
          ...rawValid,
          options: [built.payload.options[0], { ...built.payload.options[1], option: built.payload.options[0]!.option }],
        }),
      );
    }, /Duplicate or empty decision notification option id/);
    assert.throws(() => {
      parseDecisionNotificationPayload(
        JSON.stringify({ ...rawValid, recommendedOption: "nonexistent_opt" }),
      );
    }, /does not match any valid option/);
    assert.throws(() => {
      parseDecisionNotificationPayload(
        JSON.stringify({
          ...rawValid,
          options: built.payload.options.map((o) => ({ ...o, recommended: true })),
        }),
      );
    }, /recommended flags must uniquely match/);
    assert.throws(() => {
      parseDecisionNotificationPayload(
        JSON.stringify({ ...rawValid, actionHint: "请点击远程审批链接直接批准" }),
      );
    }, /Invalid decision notification payload actionHint/);

    // Part B: Identity-matching payload with valid sha256 but tampered body/recommended/actionHint/options is rejected before sending.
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
      const store = new SqliteStateStore({ dbPath });
      try {
        const orig = getDecisionNotificationByDecision(store, decisionId)!;
        const baseObj = JSON.parse(orig.payloadJson) as Record<string, unknown>;
        assert.ok(orig.payload.options.length >= 2);
        const altOption = orig.payload.options.find((o) => o.option !== orig.payload.recommendedOption)!;
        assert.ok(altOption);

        const contentTampers: readonly {
          readonly name: string;
          readonly patched: Record<string, unknown>;
          readonly expectedErr: RegExp;
        }[] = [
          {
            name: "tampered_question_body",
            patched: { ...baseObj, question: "篡改后的问题正文" },
            expectedErr: /does not match authoritative controlled payload/,
          },
          {
            name: "tampered_summary_body",
            patched: { ...baseObj, summary: "篡改后的摘要说明" },
            expectedErr: /does not match authoritative controlled payload/,
          },
          {
            name: "tampered_recommended_option",
            patched: {
              ...baseObj,
              recommendedOption: altOption.option,
              options: orig.payload.options.map((o) => ({
                ...o,
                recommended: o.option === altOption.option,
              })),
            },
            expectedErr: /does not match authoritative controlled payload/,
          },
          {
            name: "tampered_action_hint",
            patched: { ...baseObj, actionHint: "点击远程链接即可免登录批准" },
            expectedErr: /Corrupted decision notification/,
          },
          {
            name: "tampered_option_label",
            patched: {
              ...baseObj,
              options: orig.payload.options.map((o, idx) =>
                idx === 0 ? { ...o, label: "伪造选项标签" } : o,
              ),
            },
            expectedErr: /does not match authoritative controlled payload/,
          },
        ];

        for (const item of contentTampers) {
          const tamperedJson = JSON.stringify(item.patched);
          const tamperedSha = computeNotificationPayloadSha256(tamperedJson);
          store.runInTransactionWithConnection((db) => {
            db.prepare(
              "UPDATE decision_notifications SET payload_json = ?, payload_sha256 = ? WHERE notification_id = ?",
            ).run(tamperedJson, tamperedSha, orig.notificationId);
          });
          assert.throws(() => {
            updateDecisionNotificationStatus(store, {
              notificationId: orig.notificationId,
              status: "sending",
              now: () => clock.now() + 1_000,
              updatedAt: new Date(clock.now() + 1_000).toISOString(),
            });
          }, item.expectedErr, item.name);
        }
      } finally {
        store.close();
      }
    });
  });

  it("isolates rows with SQLite oversized 64-bit integers without breaking batch queries or healthy sibling notifications", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const clock = createManualV02CClock(1_800_000_000_000);
      const healthyTask = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        workspaceKey: "ws-bigint-healthy",
        scenario: "human_ambiguity",
        clock,
      });
      const badTask = await runV02CFourRoleTask({
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        workspaceKey: "ws-bigint-corrupted",
        scenario: "human_ambiguity_review",
        clock,
      });
      const store = new SqliteStateStore({ dbPath });
      try {
        const healthyNotif = getDecisionNotificationByDecision(store, healthyTask.report!.pendingDecisionId!)!;
        const badNotif = getDecisionNotificationByDecision(store, badTask.report!.pendingDecisionId!)!;

        const oversizedColumns = [
          { column: "attempt_count", value: "9223372036854775807" },
          { column: "max_attempts", value: "9007199254740993" },
          { column: "payload_version", value: "9223372036854775807" },
          { column: "requirement_version", value: "9223372036854775807" },
        ] as const;

        for (const item of oversizedColumns) {
          store.runInTransactionWithConnection((db) => {
            db.prepare(
              `UPDATE decision_notifications
               SET attempt_count = 0, max_attempts = 3, payload_version = 1, requirement_version = 1
               WHERE notification_id = ?`,
            ).run(badNotif.notificationId);
            db.exec(
              `UPDATE decision_notifications SET ${item.column} = ${item.value} WHERE notification_id = '${badNotif.notificationId}'`,
            );
          });

          // Batch query MUST succeed, returning the healthy notification and isolating the oversized-int row.
          const query = inspectDecisionNotifications(store);
          assert.equal(query.notifications.length, 1, item.column);
          assert.equal(query.notifications[0]!.notificationId, healthyNotif.notificationId, item.column);
          assert.equal(query.corrupted.length, 1, item.column);
          assert.equal(query.corrupted[0]!.notificationId, badNotif.notificationId, item.column);
          assert.equal(query.corrupted[0]!.failureCode, "notification_schema_invalid", item.column);
          assert.match(query.corrupted[0]!.reason, /out of safe range/, item.column);

          assert.equal(listDecisionNotifications(store).length, 1, item.column);
          assert.equal(getDecisionNotification(store, badNotif.notificationId), null, item.column);
          assert.throws(() => {
            updateDecisionNotificationStatus(store, {
              notificationId: badNotif.notificationId,
              status: "sending",
              now: () => clock.now() + 1_000,
              updatedAt: new Date(clock.now() + 1_000).toISOString(),
            });
          }, /Corrupted decision notification/, item.column);
        }

        // Healthy sibling notification can still enter sending, and local adjudication on badTask still succeeds.
        const sendingHealthy = updateDecisionNotificationStatus(store, {
          notificationId: healthyNotif.notificationId,
          status: "sending",
          now: () => clock.now() + 1_000,
          attemptCount: 1,
          leaseOwner: "healthy-worker",
          updatedAt: new Date(clock.now() + 1_000).toISOString(),
        });
        assert.equal(sendingHealthy.status, "sending");

        const orch = new V02COrchestrator(store, evidenceDir, { now: () => clock.now() + 2_000 });
        const decidedBad = orch.decide({
          taskId: badTask.taskId,
          decisionId: badTask.report!.pendingDecisionId!,
          option: "keep_current_requirement",
        });
        assert.equal(decidedBad.accepted, true);
      } finally {
        store.close();
      }
    });
  });

  it("preserves independent code, log, and secret redaction boundaries across mixed diff and log blocks", () => {
    const mixed = [
      "diff --git a/src/auth.ts b/src/auth.ts",
      "--- a/src/auth.ts",
      "+++ b/src/auth.ts",
      "@@ -1,3 +1,3 @@",
      " const existing = 1;",
      "-const oldSecret = 'DIFF_OLD_BODY';",
      "+const newSecret = 'DIFF_NEW_BODY';",
      "2026-12-27T12:00:00Z ERROR worker crashed after patch",
      "stderr: ECONNREFUSED 127.0.0.1:4318",
      "    at handleRequest (/Users/dev/soloforge/src/server.ts:42:9)",
      "ERROR plain failure without timestamp",
      "Authorization: Bearer secret_after_diff_12345",
    ].join("\n");

    const sanitized = sanitizeNotificationText(mixed);
    for (const leaked of [
      "diff --git",
      "DIFF_OLD_BODY",
      "DIFF_NEW_BODY",
      "worker crashed after patch",
      "ECONNREFUSED",
      "127.0.0.1",
      "handleRequest",
      "/Users/dev/soloforge",
      "plain failure without timestamp",
      "secret_after_diff_12345",
    ]) {
      assert.equal(sanitized.includes(leaked), false, `Mixed diff/log leaked: ${leaked}`);
    }
    assert.ok(sanitized.includes("[REDACTED_CODE]"), `Missing [REDACTED_CODE] in: ${sanitized}`);
    assert.ok(sanitized.includes("[REDACTED_LOG]"), `Missing [REDACTED_LOG] in: ${sanitized}`);
    assert.ok(sanitized.includes("[REDACTED]"), `Missing [REDACTED] in: ${sanitized}`);
  });
});
