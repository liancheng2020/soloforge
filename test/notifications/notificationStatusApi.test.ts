import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  DecisionNotificationSenderWorker, LocalMockNotificationAdapter,
  NOTIFICATION_RECOVERY_ERROR_CODE_LEASE_EXPIRED, claimNextDecisionNotification,
  commitDecisionNotificationDeliveryOutcome, getDecisionNotificationByDecision,
  invalidateDecisionNotificationsForDecision, invalidateDecisionNotificationsForTask,
  recoverInterruptedDecisionNotifications,
} from "../../src/notifications/index.js";
import { RoleConfigService, type ProjectConfigurationContext } from "../../src/config/roleConfigService.js";
import { RoleConfigStore } from "../../src/config/roleConfigStore.js";
import type { ConnectionView, RoleConfig } from "../../src/config/roleConfigTypes.js";
import { SqliteStateStore } from "../../src/storage/stateStore.js";
import { ProjectService, WorkbenchStore, startWorkbenchServer } from "../../src/workbench/server.js";
import { WorkbenchReviewService } from "../../src/workbench/reviewService.js";
import { WorkbenchTaskService } from "../../src/workbench/taskService.js";
import {
  isValidDecisionNotificationSummary, normalizeWorkbenchResponse, validWorkbenchResponse,
} from "../../web/src/workbenchResponses.js";
import { jsonRequest, record, sessionCookie } from "../helpers/http.js";
import { seedTaskInDb as seedTask } from "../helpers/seedTask.js";
import { connectionFactory, git } from "../helpers/workbenchFixture.js";

const TEST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..");

const connectionPayload = connectionFactory("NOTIF_API", "Notification Status API Gateway");
const seedTaskInDb = seedTask.bind(null, "工作台通知状态只读展示 HTTP/Service 回归验证任务。");

async function createRepo(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "notif-status-api@example.invalid");
  git(dir, "config", "user.name", "Notif Status API Test");
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "notif-status-api-project", scripts: { test: "node --test" } }));
  git(dir, "add", ".");
  git(dir, "commit", "-m", "initial");
  return dir;
}

async function setupProjectAndRoles(db: string, repoDir: string): Promise<string> {
  const projectStore = new WorkbenchStore(db);
  const projectService = new ProjectService(projectStore);
  const project = await projectService.create({ path: repoDir, name: "Notif Status Repo" });
  const roleStore = new RoleConfigStore(db);
  const roleConfigService = new RoleConfigService(roleStore, {
    getProject: (id): ProjectConfigurationContext | null => {
      const item = projectStore.get(id);
      return item === null ? null : { id: item.id, name: item.name, hardLimits: item.hardLimits };
    },
    listProjects: () => projectStore.list().map((item) => ({ id: item.id, name: item.name })),
  });
  const designer = roleConfigService.createConnection(connectionPayload("Notif Designer", "openai"));
  const developer = roleConfigService.createConnection(connectionPayload("Notif Developer", "gateway"));
  const tester = roleConfigService.createConnection(connectionPayload("Notif Tester", "deepseek"));
  const reviewer = roleConfigService.createConnection(connectionPayload("Notif Reviewer", "openai"));
  const role = (
    toolKind: RoleConfig["toolKind"],
    connection: ConnectionView,
    requestedModel: string,
    family: string,
    permissionMode: RoleConfig["permissionMode"],
    allowedTools: string[],
  ): RoleConfig => ({
    toolKind,
    connectionId: connection.id,
    connectionVersion: connection.configVersion,
    requestedModel,
    expectedModelFamily: family,
    strictModelVerification: true,
    timeoutMs: 60_000,
    maxLaunches: 4,
    permissionMode,
    allowedTools,
  });
  const template = roleConfigService.createTemplate({
    name: "Notif Status Template",
    description: "V04-B2-3-3 API fixture",
    independencePolicy: "independent_session",
    roles: {
      designer: role("codex_cli", designer, "gpt-notif-designer", "openai", "plan", ["Read"]),
      developer: role("claude_code_cli", developer, "gemini-notif-dev", "gemini", "acceptEdits", ["Read", "Edit"]),
      tester: role("codex_cli", tester, "deepseek-notif-tester", "deepseek", "plan", ["Read"]),
      reviewer: role("codex_cli", reviewer, "gpt-notif-reviewer", "openai", "plan", ["Read"]),
    },
  });
  roleConfigService.saveProjectBinding(project.id, {
    templateId: template.id,
    templateVersion: template.configVersion,
  });
  roleStore.close();
  projectStore.close();
  return project.id;
}

function snapshotNotificationsTable(dbPath: string): string {
  const raw = new DatabaseSync(dbPath, { open: true, readOnly: true });
  try {
    const exists = raw
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'decision_notifications'")
      .get();
    if (exists === undefined) return "<no-table>";
    const stmt = raw.prepare("SELECT * FROM decision_notifications ORDER BY notification_id ASC");
    stmt.setReadBigInts(true);
    const rows = stmt.all();
    return JSON.stringify(rows, (_k, v: unknown) => {
      if (typeof v === "bigint") return `${v.toString()}n`;
      if (v instanceof Uint8Array) return Buffer.from(v).toString("hex");
      return v;
    });
  } finally {
    raw.close();
  }
}

function createReviewStack(db: string, evidenceDir: string, extraSecrets?: readonly string[]): {
  readonly reviewService: WorkbenchReviewService;
  readonly stateStore: SqliteStateStore;
  readonly close: () => void;
} {
  const store = new WorkbenchStore(db);
  const projectService = new ProjectService(store);
  const roleStore = new RoleConfigStore(db);
  const roleConfigService = new RoleConfigService(roleStore, {
    getProject: (id): ProjectConfigurationContext | null => {
      const item = store.get(id);
      return item === null ? null : { id: item.id, name: item.name, hardLimits: item.hardLimits };
    },
    listProjects: () => store.list().map((item) => ({ id: item.id, name: item.name })),
  });
  const stateStore = new SqliteStateStore({
    dbPath: db,
    ...(extraSecrets !== undefined ? { extraSecrets } : {}),
  });
  const taskService = new WorkbenchTaskService({
    store,
    roleConfigService,
    stateStore,
    stateDbPath: db,
    evidenceBaseDir: evidenceDir,
    inspectProject: (projectPath) => projectService.inspect(projectPath),
  });
  const reviewService = new WorkbenchReviewService({ stateStore, taskService });
  return {
    reviewService,
    stateStore,
    close: () => {
      stateStore.close();
      roleStore.close();
      store.close();
    },
  };
}

describe("V04-B2-3-3 Workbench Notification Status (Service & HTTP API)", () => {
  it("projects all 7 statuses, missing, corrupted, simulated vs unverified delivery, and enforces frontend whitelist & isolation", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04b233-api-all-"));
    const db = path.join(tmp, "workbench.sqlite");
    const evidenceDir = path.join(tmp, "evidence");
    const repoDir = await createRepo(path.join(tmp, "repo"));
    try {
      const projectId = await setupProjectAndRoles(db, repoDir);
      const taskId = await seedTaskInDb({
        db,
        evidenceDir,
        projectId,
        key: "v04b233-all-states-01",
        title: "通知全状态投影验证",
        scenario: "human_ambiguity",
      });

      const inspectStore = new SqliteStateStore({ dbPath: db });
      const decision = inspectStore.listV02CDecisions(taskId)[0];
      assert.ok(decision, "seeded decision must exist");
      const notif = getDecisionNotificationByDecision(inspectStore, decision.decisionId);
      assert.ok(notif, "seeded decision must have transactional outbox notification");
      const decisionId = decision.decisionId;
      const notifId = notif.notificationId;
      const originalPayloadJson = notif.payloadJson;
      const originalPayloadSha = notif.payloadSha256;
      const baseMs = Date.parse(decision.createdAt);
      const attemptMs = baseMs + 1_000;
      const nextRetryIso = new Date(attemptMs + 14_000).toISOString();
      const sentIso = new Date(baseMs + 2_000).toISOString();
      const invalidatedIso = new Date(baseMs + 3_000).toISOString();
      inspectStore.close();

      const adapter = new LocalMockNotificationAdapter({
        defaultBehavior: { mode: "sent" },
        supportedChannels: ["feishu"],
      });
      const server = await startWorkbenchServer({
        port: 0,
        dbPath: db,
        evidenceBaseDir: evidenceDir,
        webDistDir: path.join(REPO_ROOT, "web", "dist"),
        quiet: true,
        notifications: {
          adapter,
          channels: ["feishu"],
          pollIntervalMs: 60_000,
        },
      });
      try {
        // Stop the background worker after startup so HTTP GET observations are strictly deterministic.
        await server.notifications.worker.stop({ timeoutMs: 2_000, abortInFlight: true });
        const cookie = await sessionCookie(server);

        const fetchDecisionNotification = async (): Promise<Record<string, unknown>> => {
          const reviewPath = `/api/tasks/${encodeURIComponent(taskId)}/review`;
          const res = await jsonRequest(`${server.url}${reviewPath}`, {
            headers: { Cookie: cookie },
          });
          assert.equal(res.status, 200);
          assert.equal(
            validWorkbenchResponse(reviewPath, "GET", res.json),
            true,
            "GET /api/tasks/:id/review must pass strict frontend contract validator",
          );
          const review = record(record(res.json)["review"]);
          const timeline = record(review["timeline"]);
          const decisions = timeline["decisions"] as Record<string, unknown>[];
          const matched = decisions.find((d) => d["decisionId"] === decisionId);
          assert.ok(matched, "decision must appear in timeline.decisions");
          const notifObj = record(matched["notification"]);
          assert.equal(
            isValidDecisionNotificationSummary(notifObj),
            true,
            "server-projected notification summary must satisfy strict whitelist contract",
          );
          return notifObj;
        };

        const rawDb = new DatabaseSync(db);
        const outboxStore = new SqliteStateStore({ dbPath: db });
        try {
          // 1. pending (local_outbox -> simulated_mock)
          const pendingView = await fetchDecisionNotification();
          assert.equal(pendingView["presence"], "present");
          assert.equal(pendingView["status"], "pending");
          assert.equal(pendingView["channel"], "local_outbox");
          assert.equal(pendingView["deliveryMode"], "simulated_mock");
          assert.equal(pendingView["realDeliveryVerified"], false);
          assert.equal(pendingView["attemptCount"], 0);
          assert.equal(pendingView["maxAttempts"], 3);
          assert.equal(pendingView["nextAttemptAt"], null);

          // 2. sending (genuine Worker claim with valid attempt_binding and lease)
          const claimed = claimNextDecisionNotification(outboxStore, {
            workerId: "worker-a",
            channels: ["local_outbox"],
            leaseDurationMs: 30_000,
            now: () => attemptMs,
          });
          assert.ok(claimed.claimed && claimed.leaseOwner && claimed.leaseExpiresAt, "must claim into sending");
          const sendingView = await fetchDecisionNotification();
          assert.equal(sendingView["presence"], "present");
          assert.equal(sendingView["status"], "sending");
          assert.equal(sendingView["attemptCount"], 1);
          assert.equal(sendingView["realDeliveryVerified"], false);
          assert.equal("leaseOwner" in sendingView, false);
          assert.equal("leaseExpiresAt" in sendingView, false);

          // 3. retry_scheduled (genuine retryable failure commit with valid retryPlanBinding)
          const retryCommit = commitDecisionNotificationDeliveryOutcome(outboxStore, {
            notificationId: notifId,
            leaseOwner: claimed.leaseOwner,
            expectedLeaseExpiresAt: claimed.leaseExpiresAt,
            expectedChannel: "local_outbox",
            outcome: {
              kind: "failed",
              deliverySource: "mock",
              retryable: true,
              errorCode: "mock_transient_503",
              errorSummary: "上游网关暂时繁忙，稍后自动重试。",
            },
            retryDelayMs: 14_000,
            now: () => attemptMs,
          });
          assert.equal(retryCommit.committed, true);
          assert.equal(retryCommit.finalStatus, "retry_scheduled");
          const retryView = await fetchDecisionNotification();
          assert.equal(retryView["presence"], "present");
          assert.equal(retryView["status"], "retry_scheduled");
          assert.equal(retryView["attemptCount"], 1);
          assert.equal(retryView["maxAttempts"], 3);
          assert.equal(retryView["nextAttemptAt"], nextRetryIso);
          assert.equal(retryView["reasonCode"], "mock_transient_503");
          assert.equal(retryView["reasonSummary"], "上游网关暂时繁忙，稍后自动重试。");
          assert.equal(retryView["realDeliveryVerified"], false);

          const beforeExpiry = snapshotNotificationsTable(db);
          outboxStore.updateV02CDecision({ decisionId, status: "expired" });
          const expiredRetry = await fetchDecisionNotification();
          assert.equal(expiredRetry["status"], "stopped");
          assert.equal(expiredRetry["nextAttemptAt"], null);
          assert.equal(expiredRetry["invalidatedAt"], null);
          assert.equal(snapshotNotificationsTable(db), beforeExpiry);
          outboxStore.updateV02CDecision({ decisionId, status: "pending" });

          // 4a. sent via local_outbox mock -> simulated_mock, realDeliveryVerified: false
          rawDb
            .prepare(
              `UPDATE decision_notifications
               SET status = 'sent', channel = 'local_outbox', attempt_count = 2, next_attempt_at = NULL,
                   sent_at = ?, external_message_id = 'mock:local:1:msg', last_error_code = NULL,
                   last_error_summary = NULL, updated_at = ?
               WHERE notification_id = ?`,
            )
            .run(sentIso, sentIso, notifId);
          const sentMockLocalView = await fetchDecisionNotification();
          assert.equal(sentMockLocalView["status"], "sent");
          assert.equal(sentMockLocalView["channel"], "local_outbox");
          assert.equal(sentMockLocalView["deliveryMode"], "simulated_mock");
          assert.equal(sentMockLocalView["realDeliveryVerified"], false);
          assert.equal(sentMockLocalView["sentAt"], sentIso);
          assert.equal("externalMessageId" in sentMockLocalView, false);

          // 4b. sent via feishu with mock: external_message_id -> STILL simulated_mock
          rawDb
            .prepare(
              `UPDATE decision_notifications
               SET status = 'sent', channel = 'feishu', sent_at = ?, external_message_id = 'mock:feishu-sim:1:msg',
                   updated_at = ?
               WHERE notification_id = ?`,
            )
            .run(sentIso, sentIso, notifId);
          const sentMockFeishuView = await fetchDecisionNotification();
          assert.equal(sentMockFeishuView["status"], "sent");
          assert.equal(sentMockFeishuView["channel"], "feishu");
          assert.equal(sentMockFeishuView["deliveryMode"], "simulated_mock");
          assert.equal(sentMockFeishuView["realDeliveryVerified"], false);

          // 4c. sent via feishu with non-mock external_message_id -> MUST remain unverified (never infer real delivery from ID prefix)
          rawDb
            .prepare(
              `UPDATE decision_notifications
               SET status = 'sent', channel = 'feishu', sent_at = ?, external_message_id = 'om_feishu_real_verified_001',
                   updated_at = ?
               WHERE notification_id = ?`,
            )
            .run(sentIso, sentIso, notifId);
          const sentUnverifiedFeishuView = await fetchDecisionNotification();
          assert.equal(sentUnverifiedFeishuView["status"], "sent");
          assert.equal(sentUnverifiedFeishuView["channel"], "feishu");
          assert.equal(sentUnverifiedFeishuView["deliveryMode"], "unverified");
          assert.equal(sentUnverifiedFeishuView["realDeliveryVerified"], false);
          assert.equal(sentUnverifiedFeishuView["sentAt"], sentIso);
          assert.match(String(sentUnverifiedFeishuView["reasonSummary"]), /送达未核实/);
          assert.equal("externalMessageId" in sentUnverifiedFeishuView, false);

          // 5. failed
          rawDb
            .prepare(
              `UPDATE decision_notifications
               SET status = 'failed', channel = 'local_outbox', attempt_count = 3, sent_at = NULL,
                   external_message_id = NULL, last_error_code = 'max_attempts_exhausted',
                   last_error_summary = '重试次数已耗尽，停止自动发送。', updated_at = ?
               WHERE notification_id = ?`,
            )
            .run(sentIso, notifId);
          const failedView = await fetchDecisionNotification();
          assert.equal(failedView["status"], "failed");
          assert.equal(failedView["attemptCount"], 3);
          assert.equal(failedView["maxAttempts"], 3);
          assert.equal(failedView["nextAttemptAt"], null);
          assert.equal(failedView["reasonCode"], "max_attempts_exhausted");
          assert.equal(failedView["reasonSummary"], "重试次数已耗尽，停止自动发送。");
          assert.equal(failedView["realDeliveryVerified"], false);

          // 6. needs_inspection
          rawDb
            .prepare(
              `UPDATE decision_notifications
               SET status = 'needs_inspection', attempt_count = 2, last_error_code = 'adapter_timeout',
                   last_error_summary = '发送请求超时，无法确认对方是否收到。', updated_at = ?
               WHERE notification_id = ?`,
            )
            .run(sentIso, notifId);
          const inspectView = await fetchDecisionNotification();
          assert.equal(inspectView["status"], "needs_inspection");
          assert.equal(inspectView["reasonCode"], "adapter_timeout");
          assert.equal(inspectView["reasonSummary"], "发送请求超时，无法确认对方是否收到。");
          assert.equal(inspectView["realDeliveryVerified"], false);

          // 7. invalidated
          rawDb
            .prepare(
              `UPDATE decision_notifications
               SET status = 'invalidated', invalidated_at = ?, invalidation_reason = 'decision_resolved',
                   last_error_code = NULL, last_error_summary = NULL, updated_at = ?
               WHERE notification_id = ?`,
            )
            .run(invalidatedIso, invalidatedIso, notifId);
          const invalidatedView = await fetchDecisionNotification();
          assert.equal(invalidatedView["status"], "invalidated");
          assert.equal(invalidatedView["invalidatedAt"], invalidatedIso);
          assert.equal(invalidatedView["invalidationReason"], "decision_resolved");
          assert.equal(invalidatedView["reasonCode"], "decision_resolved");
          assert.match(String(invalidatedView["reasonSummary"]), /本地处理/);

          // 8a. corrupted: tampered payload_sha256
          rawDb
            .prepare(
              `UPDATE decision_notifications
               SET status = 'pending', invalidated_at = NULL, invalidation_reason = NULL,
                   payload_sha256 = 'deadbeef00000000000000000000000000000000000000000000000000000000'
               WHERE notification_id = ?`,
            )
            .run(notifId);
          const digestCorrupted = await fetchDecisionNotification();
          assert.equal(digestCorrupted["presence"], "corrupted");
          assert.equal(digestCorrupted["status"], null);
          assert.equal(digestCorrupted["realDeliveryVerified"], false);
          assert.equal(digestCorrupted["reasonCode"], "notification_payload_digest_mismatch");
          assert.match(String(digestCorrupted["reasonSummary"]), /不影响本地人工裁决/);

          // 8b. corrupted: oversized 64-bit integer attempt_count
          rawDb
            .prepare(
              `UPDATE decision_notifications
               SET payload_json = ?, payload_sha256 = ?, attempt_count = 9223372036854775807
               WHERE notification_id = ?`,
            )
            .run(originalPayloadJson, originalPayloadSha, notifId);
          const bigintCorrupted = await fetchDecisionNotification();
          assert.equal(bigintCorrupted["presence"], "corrupted");
          assert.equal(bigintCorrupted["reasonCode"], "notification_schema_invalid");

          // 8c. corrupted: non-canonical timestamp / secret injected into next_attempt_at
          rawDb
            .prepare(
              `UPDATE decision_notifications
               SET status = 'retry_scheduled', attempt_count = 1, next_attempt_at = 'sk-proj-leaked-in-timestamp-999999'
               WHERE notification_id = ?`,
            )
            .run(notifId);
          const tsCorrupted = await fetchDecisionNotification();
          assert.equal(tsCorrupted["presence"], "corrupted");
          assert.equal(tsCorrupted["reasonCode"], "notification_schema_invalid");
          assert.equal(JSON.stringify(tsCorrupted).includes("sk-proj-leaked-in-timestamp"), false);

          // 9a. missing: row deleted
          rawDb.prepare("DELETE FROM decision_notifications WHERE notification_id = ?").run(notifId);
          const missingView = await fetchDecisionNotification();
          assert.equal(missingView["presence"], "missing");
          assert.equal(missingView["status"], null);
          assert.equal(missingView["deliveryMode"], "unverified");
          assert.equal(missingView["realDeliveryVerified"], false);
          assert.equal(missingView["reasonCode"], "notification_missing");
          assert.match(String(missingView["reasonSummary"]), /不影响本地人工裁决/);

          // 9b. missing on legacy DB without decision_notifications table (must NOT recreate table)
          rawDb.exec("DROP TABLE decision_notifications");
          const legacyMissingView = await fetchDecisionNotification();
          assert.equal(legacyMissingView["presence"], "missing");
          const tableAfterRead = rawDb
            .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'decision_notifications'")
            .get();
          assert.equal(tableAfterRead, undefined, "read-only review must never recreate decision_notifications table");
        } finally {
          outboxStore.close();
          rawDb.close();
        }

        // Verify strict notification whitelist, fault isolation, legacy compatibility, and strict task/auth/version checks.
        const reviewPath = `/api/tasks/${encodeURIComponent(taskId)}/review`;
        const validRes = await jsonRequest(`${server.url}${reviewPath}`, {
          headers: { Cookie: cookie },
        });
        assert.equal(validWorkbenchResponse(reviewPath, "GET", validRes.json), true);

        const validSentSummary = {
          presence: "present",
          status: "sent",
          channel: "feishu",
          deliveryMode: "unverified",
          realDeliveryVerified: false,
          attemptCount: 1,
          maxAttempts: 3,
          nextAttemptAt: null,
          lastAttemptAt: new Date(attemptMs).toISOString(),
          sentAt: sentIso,
          invalidatedAt: null,
          invalidationReason: null,
          reasonCode: null,
          reasonSummary: "已记录发送完成，但缺少可信持久化回执，送达未核实。",
          updatedAt: sentIso,
        };
        assert.equal(isValidDecisionNotificationSummary(validSentSummary), true);

        // Whitelist rejects ANY unknown or internal field.
        assert.equal(isValidDecisionNotificationSummary({ ...validSentSummary, leaseOwner: "worker-1:secret" }), false);
        assert.equal(isValidDecisionNotificationSummary({ ...validSentSummary, internalDebug: "x" }), false);
        assert.equal(isValidDecisionNotificationSummary({ ...validSentSummary, externalMessageId: "om_123" }), false);
        assert.equal(isValidDecisionNotificationSummary({ ...validSentSummary, attemptBinding: "deadbeef" }), false);
        // Strict timestamp, count, and status combination checks.
        assert.equal(isValidDecisionNotificationSummary({ ...validSentSummary, sentAt: "2026-12-28 00:00:00" }), false);
        assert.equal(isValidDecisionNotificationSummary({ ...validSentSummary, attemptCount: 4, maxAttempts: 3 }), false);
        assert.equal(isValidDecisionNotificationSummary({ ...validSentSummary, maxAttempts: 0 }), false);
        assert.equal(
          isValidDecisionNotificationSummary({
            ...validSentSummary,
            channel: "local_outbox",
            deliveryMode: "real_verified",
            realDeliveryVerified: true,
          }),
          false,
        );
        assert.equal(
          isValidDecisionNotificationSummary({
            ...validSentSummary,
            channel: "feishu",
            deliveryMode: "real_verified",
            realDeliveryVerified: true,
          }),
          false,
          "current stage lacks trusted receipt contract; strict validator must reject real_verified even for feishu",
        );
        assert.equal(
          isValidDecisionNotificationSummary({ ...validSentSummary, status: "sent", sentAt: new Date(baseMs).toISOString() }),
          false,
          "sentAt < lastAttemptAt must fail",
        );
        assert.equal(
          isValidDecisionNotificationSummary({ ...validSentSummary, status: "sent", nextAttemptAt: nextRetryIso }),
          false,
          "sent with nextAttemptAt must fail",
        );
        assert.equal(
          isValidDecisionNotificationSummary({
            ...validSentSummary,
            status: "retry_scheduled",
            attemptCount: 3,
            maxAttempts: 3,
            sentAt: null,
            nextAttemptAt: nextRetryIso,
            reasonCode: "err",
          }),
          false,
          "retry_scheduled at maxAttempts must fail",
        );
        assert.equal(
          isValidDecisionNotificationSummary({
            ...validSentSummary,
            status: "pending",
            attemptCount: 1,
            sentAt: null,
          }),
          false,
          "pending with attemptCount > 0 must fail",
        );

        // Round 2 Finding 4: Legacy erroneous response claiming feishu real_verified MUST be downgraded to unverified.
        const legacyRealVerifiedBody = structuredClone(validRes.json) as Record<string, unknown>;
        const legacyRealDecision = (
          record(record(legacyRealVerifiedBody["review"])["timeline"])["decisions"] as Record<string, unknown>[]
        )[0]!;
        legacyRealDecision["notification"] = {
          ...validSentSummary,
          channel: "feishu",
          deliveryMode: "real_verified",
          realDeliveryVerified: true,
          reasonSummary: "飞书外部通道已返回送达回执；仍需回到本机工作台完成裁决。",
        };
        assert.equal(
          validWorkbenchResponse(reviewPath, "GET", legacyRealVerifiedBody),
          true,
          "legacy erroneous feishu real_verified response must not break review response",
        );
        const normalizedLegacyReal = normalizeWorkbenchResponse(
          reviewPath,
          "GET",
          legacyRealVerifiedBody,
        ) as Record<string, unknown>;
        const downgradedRealNotif = record(
          (record(record(normalizedLegacyReal["review"])["timeline"])["decisions"] as Record<string, unknown>[])[0]![
            "notification"
          ],
        );
        assert.equal(downgradedRealNotif["presence"], "present");
        assert.equal(downgradedRealNotif["status"], "sent");
        assert.equal(downgradedRealNotif["channel"], "feishu");
        assert.equal(downgradedRealNotif["deliveryMode"], "unverified");
        assert.equal(downgradedRealNotif["realDeliveryVerified"], false);
        assert.equal(downgradedRealNotif["sentAt"], sentIso);
        assert.match(String(downgradedRealNotif["reasonSummary"]), /送达未核实/);
        assert.equal(String(downgradedRealNotif["reasonSummary"]).includes("已返回送达回执"), false);
        assert.equal(isValidDecisionNotificationSummary(downgradedRealNotif), true);

        // Finding 3: Legacy response omitting decision.notification MUST pass validWorkbenchResponse and normalize to missing.
        const legacyBody = structuredClone(validRes.json) as Record<string, unknown>;
        const legacyDecision = (
          record(record(legacyBody["review"])["timeline"])["decisions"] as Record<string, unknown>[]
        )[0]!;
        delete legacyDecision["notification"];
        assert.equal(
          validWorkbenchResponse(reviewPath, "GET", legacyBody),
          true,
          "legacy response without notification must remain valid",
        );
        const normalizedLegacy = normalizeWorkbenchResponse(reviewPath, "GET", legacyBody) as Record<string, unknown>;
        const normalizedLegacyNotif = record(
          (record(record(normalizedLegacy["review"])["timeline"])["decisions"] as Record<string, unknown>[])[0]![
            "notification"
          ],
        );
        assert.equal(normalizedLegacyNotif["presence"], "missing");
        assert.equal(isValidDecisionNotificationSummary(normalizedLegacyNotif), true);

        // Finding 3 + 5: Malformed / leaked-field notification MUST NOT break review response, and normalizer strips all internal fields.
        const leakedFieldBody = structuredClone(validRes.json) as Record<string, unknown>;
        const leakedDecision = (
          record(record(leakedFieldBody["review"])["timeline"])["decisions"] as Record<string, unknown>[]
        )[0]!;
        leakedDecision["notification"] = {
          ...validSentSummary,
          channel: "local_outbox",
          deliveryMode: "real_verified",
          realDeliveryVerified: true,
          leaseOwner: "worker-1:secret",
          unknownInternalField: "secret-payload",
        };
        assert.equal(
          validWorkbenchResponse(reviewPath, "GET", leakedFieldBody),
          true,
          "single malformed notification must not invalidate entire review response",
        );
        const normalizedLeaked = normalizeWorkbenchResponse(reviewPath, "GET", leakedFieldBody) as Record<string, unknown>;
        const isolatedNotif = record(
          (record(record(normalizedLeaked["review"])["timeline"])["decisions"] as Record<string, unknown>[])[0]![
            "notification"
          ],
        );
        assert.equal(isolatedNotif["presence"], "corrupted");
        assert.equal(isolatedNotif["realDeliveryVerified"], false);
        assert.equal("leaseOwner" in isolatedNotif, false);
        assert.equal("unknownInternalField" in isolatedNotif, false);
        assert.equal(isValidDecisionNotificationSummary(isolatedNotif), true);

        // Finding 3: Strict validation of task, authorization, and decision version MUST still fail when tampered.
        const badAuthBody = structuredClone(validRes.json) as Record<string, unknown>;
        record(record(record(badAuthBody["review"])["task"])["result"])["realDeliveryAuthorized"] = true;
        assert.equal(validWorkbenchResponse(reviewPath, "GET", badAuthBody), false, "tampered realDeliveryAuthorized must fail");

        const badVersionBody = structuredClone(validRes.json) as Record<string, unknown>;
        (record(record(badVersionBody["review"])["timeline"])["decisions"] as Record<string, unknown>[])[0]![
          "requirementVersion"
        ] = 99;
        assert.equal(validWorkbenchResponse(reviewPath, "GET", badVersionBody), false, "tampered decision requirementVersion must fail");

        const badTaskIdBody = structuredClone(validRes.json) as Record<string, unknown>;
        (record(record(badTaskIdBody["review"])["timeline"])["decisions"] as Record<string, unknown>[])[0]!["taskId"] =
          "other-task-id";
        assert.equal(validWorkbenchResponse(reviewPath, "GET", badTaskIdBody), false, "mismatched decision taskId must fail");
      } finally {
        await server.close();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("enforces cross-task, cross-decision, and cross-requirementVersion isolation and isolates corrupted rows", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04b233-api-iso-"));
    const db = path.join(tmp, "workbench.sqlite");
    const evidenceDir = path.join(tmp, "evidence");
    const repoDir = await createRepo(path.join(tmp, "repo"));
    try {
      const projectId = await setupProjectAndRoles(db, repoDir);
      const taskA = await seedTaskInDb({
        db,
        evidenceDir,
        projectId,
        key: "v04b233-iso-task-a",
        title: "隔离测试任务 A",
        scenario: "human_ambiguity",
      });
      const taskB = await seedTaskInDb({
        db,
        evidenceDir,
        projectId,
        key: "v04b233-iso-task-b",
        title: "隔离测试任务 B",
        scenario: "human_ambiguity_review",
      });

      const stack = createReviewStack(db, evidenceDir);
      try {
        const decA = stack.stateStore.listV02CDecisions(taskA)[0]!;
        const decB = stack.stateStore.listV02CDecisions(taskB)[0]!;
        const notifA = getDecisionNotificationByDecision(stack.stateStore, decA.decisionId)!;
        const notifB = getDecisionNotificationByDecision(stack.stateStore, decB.decisionId)!;

        const rawDb = new DatabaseSync(db);
        try {
          const nowIso = new Date(Date.parse(decA.createdAt) + 5_000).toISOString();
          // Mark Task B's notification as sent (simulated) while Task A stays pending.
          rawDb
            .prepare(
              `UPDATE decision_notifications
               SET status = 'sent', attempt_count = 1, next_attempt_at = NULL, last_attempt_at = ?,
                   sent_at = ?, external_message_id = 'mock:b:1', updated_at = ?
               WHERE notification_id = ?`,
            )
            .run(nowIso, nowIso, nowIso, notifB.notificationId);

          const revA1 = stack.reviewService.getReview(taskA);
          const revB1 = stack.reviewService.getReview(taskB);
          assert.equal(revA1.timeline.decisions[0]!.notification.status, "pending");
          assert.equal(revB1.timeline.decisions[0]!.notification.status, "sent");
          assert.equal(revB1.timeline.decisions[0]!.notification.deliveryMode, "simulated_mock");

          // Tamper Task A's notification requirement_version from 1 to 2 -> must NOT attach to R1 decision.
          rawDb
            .prepare("UPDATE decision_notifications SET requirement_version = 2 WHERE notification_id = ?")
            .run(notifA.notificationId);
          const revAMismatchedReq = stack.reviewService.getReview(taskA);
          assert.equal(revAMismatchedReq.timeline.decisions[0]!.notification.presence, "missing");

          // Restore requirement_version = 1, then insert a second decision on Task A at requirementVersion = 2
          // with a healthy sent notification while corrupting R1's notification.
          rawDb
            .prepare(
              "UPDATE decision_notifications SET requirement_version = 1, payload_json = '{broken' WHERE notification_id = ?",
            )
            .run(notifA.notificationId);
          const decA2Id = `${decA.decisionId}-r2`;
          const r2CreatedIso = new Date(Date.parse(decA.createdAt) + 10_000).toISOString();
          const r2ExpiresIso = new Date(Date.parse(decA.createdAt) + 70_000).toISOString();
          stack.stateStore.insertV02CDecision({
            decisionId: decA2Id,
            taskId: taskA,
            issueKey: "r2_second_decision",
            sourceRole: "reviewer",
            stageType: "review",
            round: 2,
            nodeId: decA.nodeId,
            attemptId: decA.attemptId,
            requirementVersion: 2,
            candidateId: null,
            question: "R2 二次确认",
            description: "R2 历史裁决",
            options: decA.options,
            recommendedOption: decA.recommendedOption,
            evidenceRefs: [],
            createdAt: r2CreatedIso,
            expiresAt: r2ExpiresIso,
          });
          stack.stateStore.updateV02CDecision({
            decisionId: decA2Id,
            status: "resolved",
            resolvedAt: r2CreatedIso,
            chosenOption: decA.recommendedOption,
            userNote: null,
            finalDecisionSummary: "已确认",
            resultingRequirementVersion: 2,
            statusReason: null,
          });
          const r2PayloadObj = {
            ...notifA.payload,
            decisionId: decA2Id,
            requirementVersion: 2,
            createdAt: r2CreatedIso,
            expiresAt: r2ExpiresIso,
          };
          const r2PayloadJson = JSON.stringify(r2PayloadObj);
          const { computeNotificationPayloadSha256 } = await import("../../src/notifications/index.js");
          const r2PayloadSha = computeNotificationPayloadSha256(r2PayloadJson);
          rawDb
            .prepare(
              `INSERT INTO decision_notifications (
                notification_id, task_id, decision_id, requirement_version, notification_type,
                dedup_key, channel, status, payload_version, payload_json, payload_sha256,
                attempt_count, max_attempts, last_attempt_at, sent_at, external_message_id, created_at, updated_at
              ) VALUES (?, ?, ?, 2, 'decision_requested', ?, 'local_outbox', 'sent', 1, ?, ?, 1, 3, ?, ?, 'mock:r2:1', ?, ?)`,
            )
            .run(
              "notif-r2-healthy-001",
              taskA,
              decA2Id,
              `${decA2Id}:decision_requested`,
              r2PayloadJson,
              r2PayloadSha,
              r2CreatedIso,
              r2CreatedIso,
              r2CreatedIso,
              r2CreatedIso,
            );

          const revAWithTwo = stack.reviewService.getReview(taskA);
          const d1View = revAWithTwo.timeline.decisions.find((d) => d.decisionId === decA.decisionId);
          const d2View = revAWithTwo.timeline.decisions.find((d) => d.decisionId === decA2Id);
          assert.ok(d1View && d2View);
          assert.equal(d1View.notification.presence, "corrupted", "corrupted R1 row must stay isolated");
          assert.equal(d2View.notification.presence, "present", "healthy R2 row on same task must remain readable");
          assert.equal(d2View.notification.status, "sent");
          assert.equal(d2View.notification.deliveryMode, "simulated_mock");
        } finally {
          rawDb.close();
        }
      } finally {
        stack.close();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("strictly redacts secrets/paths and never exposes raw payload or internal metadata", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04b233-api-redact-"));
    const db = path.join(tmp, "workbench.sqlite");
    const evidenceDir = path.join(tmp, "evidence");
    const repoDir = await createRepo(path.join(tmp, "repo"));
    const extraSecret = "ULTRA_SECRET_V04B233_TOKEN_987654";
    const apiKeySecret = "sk-proj-secretV04B233LeakedKey123456";
    const bearerSecret = "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.secretSig123";
    const privatePath = "/Users/alice/.ssh/id_rsa_prod";
    try {
      const projectId = await setupProjectAndRoles(db, repoDir);
      const taskId = await seedTaskInDb({
        db,
        evidenceDir,
        projectId,
        key: "v04b233-redact-01",
        title: "通知脱敏与零泄露验证",
        scenario: "human_ambiguity",
      });

      const stack = createReviewStack(db, evidenceDir, [extraSecret]);
      try {
        const dec = stack.stateStore.listV02CDecisions(taskId)[0]!;
        const notif = getDecisionNotificationByDecision(stack.stateStore, dec.decisionId)!;
        const nowIso = new Date(Date.parse(dec.createdAt) + 4_000).toISOString();
        const internalUrl = "http://127.0.0.1:8080/internal/hook";
        const rawDb = new DatabaseSync(db);
        try {
          // Case A: valid failed row with private host path & internal address -> stays failed, redacted cleanly
          rawDb
            .prepare(
              `UPDATE decision_notifications
               SET status = 'failed', attempt_count = 2, next_attempt_at = NULL, last_attempt_at = ?,
                   last_error_code = 'upstream_rejected',
                   last_error_summary = ?,
                   updated_at = ?
               WHERE notification_id = ?`,
            )
            .run(
              nowIso,
              `请求失败：无法访问 ${internalUrl} 或读取 ${privatePath}`,
              nowIso,
              notif.notificationId,
            );
          const revA = stack.reviewService.getReview(taskId);
          const jsonA = JSON.stringify(revA);
          assert.equal(jsonA.includes(privatePath), false);
          assert.equal(jsonA.includes(internalUrl), false);
          assert.equal(jsonA.includes("payloadJson"), false);
          assert.equal(jsonA.includes("leaseOwner"), false);
          assert.equal(jsonA.includes("attempt_binding"), false);
          assert.equal(jsonA.includes("externalMessageId"), false);
          assert.equal(revA.timeline.decisions[0]!.notification.presence, "present");
          assert.equal(revA.timeline.decisions[0]!.notification.status, "failed");
          assert.match(revA.timeline.decisions[0]!.notification.reasonSummary ?? "", /\[REDACTED\]/);

          // Case B1: unredacted API key / Bearer token in last_error_summary -> quarantined as corrupted, zero leak
          rawDb
            .prepare(
              `UPDATE decision_notifications
               SET last_error_summary = ?
               WHERE notification_id = ?`,
            )
            .run(`请求失败：Authorization: ${bearerSecret} key=${apiKeySecret}`, notif.notificationId);
          const revB1 = stack.reviewService.getReview(taskId);
          const jsonB1 = JSON.stringify(revB1);
          assert.equal(jsonB1.includes(apiKeySecret), false);
          assert.equal(jsonB1.includes(bearerSecret), false);
          assert.equal(revB1.timeline.decisions[0]!.notification.presence, "corrupted");
          assert.equal(revB1.timeline.decisions[0]!.notification.status, null);

          // Case B2: extraSecret injected into last_error_summary -> quarantined as corrupted, zero leak
          rawDb
            .prepare(
              `UPDATE decision_notifications
               SET last_error_summary = ?
               WHERE notification_id = ?`,
            )
            .run(`包含注册密钥 ${extraSecret}`, notif.notificationId);
          const revB2 = stack.reviewService.getReview(taskId);
          const jsonB2 = JSON.stringify(revB2);
          assert.equal(jsonB2.includes(extraSecret), false);
          assert.equal(revB2.timeline.decisions[0]!.notification.presence, "corrupted");
          assert.equal(revB2.timeline.decisions[0]!.notification.status, null);
        } finally {
          rawDb.close();
        }
      } finally {
        stack.close();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("shows post-restart recovery status, stays strictly read-only on repeated views, and never blocks local adjudication", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04b233-api-ro-"));
    const db = path.join(tmp, "workbench.sqlite");
    const evidenceDir = path.join(tmp, "evidence");
    const repoDir = await createRepo(path.join(tmp, "repo"));
    try {
      const projectId = await setupProjectAndRoles(db, repoDir);
      const recoveryTaskId = await seedTaskInDb({
        db,
        evidenceDir,
        projectId,
        key: "v04b233-restart-recovery-01",
        title: "重启恢复待核查通知展示",
        scenario: "human_ambiguity",
      });

      // Simulate a crashed sending worker holding an expired lease on recoveryTaskId.
      const seedStore = new SqliteStateStore({ dbPath: db });
      let baseMs = 0;
      let recoveryDecisionId = "";
      try {
        const recDecision = seedStore.listV02CDecisions(recoveryTaskId)[0]!;
        recoveryDecisionId = recDecision.decisionId;
        baseMs = Date.parse(recDecision.createdAt) + 1_000;
        const claimed = claimNextDecisionNotification(seedStore, {
          workerId: "crashed-worker-before-restart",
          channels: ["local_outbox"],
          leaseDurationMs: 5_000,
          now: () => baseMs,
        });
        assert.ok(claimed.claimed, "must claim recovery task notification into sending state");
        assert.equal(claimed.claimed.decisionId, recoveryDecisionId);
      } finally {
        seedStore.close();
      }

      // Restart workbench server after lease expiration (baseMs + 10_000) so V04-B2-3-1 startup recovery runs.
      const adapter = new LocalMockNotificationAdapter({
        defaultBehavior: { mode: "sent" },
        supportedChannels: ["local_outbox"],
      });
      const server = await startWorkbenchServer({
        port: 0,
        dbPath: db,
        evidenceBaseDir: evidenceDir,
        webDistDir: path.join(REPO_ROOT, "web", "dist"),
        quiet: true,
        notifications: {
          adapter,
          channels: ["local_outbox"],
          pollIntervalMs: 60_000,
          now: () => baseMs + 10_000,
        },
      });
      try {
        assert.equal(server.notificationStartupRecovery.recoveredCount, 1);
        assert.equal(adapter.recordedRequests.length, 0, "startup recovery must never auto-resend");
        await server.notifications.worker.stop({ timeoutMs: 2_000, abortInFlight: true });
        const cookie = await sessionCookie(server);

        // 1. Verify post-restart recovery status appears accurately on GET /api/tasks/:id/review.
        const recRes = await jsonRequest(`${server.url}/api/tasks/${encodeURIComponent(recoveryTaskId)}/review`, {
          headers: { Cookie: cookie },
        });
        assert.equal(recRes.status, 200);
        assert.equal(
          validWorkbenchResponse(`/api/tasks/${encodeURIComponent(recoveryTaskId)}/review`, "GET", recRes.json),
          true,
        );
        const recDecisions = record(record(recRes.json)["review"])["timeline"] as Record<string, unknown>;
        const recDecisionView = (recDecisions["decisions"] as Record<string, unknown>[]).find(
          (d) => d["decisionId"] === recoveryDecisionId,
        )!;
        const recNotif = record(recDecisionView["notification"]);
        assert.equal(recNotif["presence"], "present");
        assert.equal(recNotif["status"], "needs_inspection");
        assert.equal(recNotif["attemptCount"], 1);
        assert.equal(recNotif["realDeliveryVerified"], false);
        assert.equal(recNotif["reasonCode"], NOTIFICATION_RECOVERY_ERROR_CODE_LEASE_EXPIRED);
        assert.match(String(recNotif["reasonSummary"]), /待核查|租约/);

        // 2. Seed readOnlyTaskId AFTER worker stop and put it into an expired sending state, then query review 5 times.
        const readOnlyTaskId = await seedTaskInDb({
          db,
          evidenceDir,
          projectId,
          key: "v04b233-readonly-check-02",
          title: "只读查看零副作用验证",
          scenario: "human_ambiguity",
        });
        const roStore = new SqliteStateStore({ dbPath: db });
        try {
          const roDecision = roStore.listV02CDecisions(readOnlyTaskId)[0]!;
          const roClaimMs = Date.parse(roDecision.createdAt) + 1_000;
          const roClaimed = claimNextDecisionNotification(roStore, {
            workerId: "stale-worker",
            channels: ["local_outbox"],
            leaseDurationMs: 1_000,
            now: () => roClaimMs,
          });
          assert.ok(roClaimed.claimed, "readOnlyTaskId notification must be claimed into sending");
          assert.equal(roClaimed.claimed.decisionId, roDecision.decisionId);
        } finally {
          roStore.close();
        }

        const snapshotBefore = snapshotNotificationsTable(db);
        const adapterCallsBefore = adapter.recordedRequests.length;
        for (let i = 0; i < 5; i += 1) {
          const roRes = await jsonRequest(`${server.url}/api/tasks/${encodeURIComponent(readOnlyTaskId)}/review`, {
            headers: { Cookie: cookie },
          });
          assert.equal(roRes.status, 200);
          assert.equal(
            validWorkbenchResponse(`/api/tasks/${encodeURIComponent(readOnlyTaskId)}/review`, "GET", roRes.json),
            true,
          );
          const roDecisions = record(record(roRes.json)["review"])["timeline"] as Record<string, unknown>;
          const roNotif = record((roDecisions["decisions"] as Record<string, unknown>[])[0]!["notification"]);
          assert.equal(roNotif["presence"], "present");
          assert.equal(roNotif["status"], "sending");
        }
        assert.equal(
          snapshotNotificationsTable(db),
          snapshotBefore,
          "repeated GET /review must perform ZERO writes (no recovery, no retry, no send)",
        );
        assert.equal(
          adapter.recordedRequests.length,
          adapterCallsBefore,
          "repeated GET /review must never invoke notification adapter",
        );

        // 3. Verify local adjudication succeeds even while notification is needs_inspection.
        const taskBefore = record(record(recRes.json)["review"])["task"] as Record<string, unknown>;
        const optionId = String(recDecisionView["recommendedOption"]);
        const decideRes = await jsonRequest(
          `${server.url}/api/tasks/${encodeURIComponent(recoveryTaskId)}/decisions/${encodeURIComponent(recoveryDecisionId)}`,
          {
            method: "POST",
            headers: {
              Cookie: cookie,
              Origin: server.url,
              "Sec-Fetch-Site": "same-origin",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              option: optionId,
              expectedStateVersion: taskBefore["stateVersion"],
              expectedRequirementVersion: taskBefore["currentRequirementVersion"],
              autoResume: false,
            }),
          },
        );
        assert.equal(decideRes.status, 200, "needs_inspection notification must never block local adjudication");
      } finally {
        await server.close();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("quarantines forged retry plans, out-of-bounds counts, bad timestamps, inconsistent leases, and inconsistent terminal states", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04b233-api-worker-rules-"));
    const db = path.join(tmp, "workbench.sqlite");
    const evidenceDir = path.join(tmp, "evidence");
    const repoDir = await createRepo(path.join(tmp, "repo"));
    try {
      const projectId = await setupProjectAndRoles(db, repoDir);
      const taskId = await seedTaskInDb({
        db,
        evidenceDir,
        projectId,
        key: "v04b233-worker-rules-01",
        title: "只读状态一致性反例校验",
        scenario: "human_ambiguity",
      });

      const stack = createReviewStack(db, evidenceDir);
      try {
        const decision = stack.stateStore.listV02CDecisions(taskId)[0]!;
        const notif = getDecisionNotificationByDecision(stack.stateStore, decision.decisionId)!;
        const baseMs = Date.parse(decision.createdAt);
        const expiresMs = Date.parse(decision.expiresAt);
        const attemptMs = baseMs + 1_000;
        const attemptIso = new Date(attemptMs).toISOString();
        const leaseExpIso = new Date(attemptMs + 30_000).toISOString();
        const nextRetryIso = new Date(attemptMs + 15_000).toISOString();
        const sentIso = new Date(attemptMs + 2_000).toISOString();
        const pastBeforeCreatedIso = new Date(baseMs - 5_000).toISOString();
        const afterDeadlineIso = new Date(expiresMs + 5_000).toISOString();

        // Obtain a real sending lease binding first, then mutate to negative cases.
        const claimed = claimNextDecisionNotification(stack.stateStore, {
          workerId: "rules-worker",
          channels: ["local_outbox"],
          leaseDurationMs: 30_000,
          now: () => attemptMs,
        });
        assert.ok(claimed.claimed, "must claim initial sending row");
        const rawDb = new DatabaseSync(db);
        try {
          const bindingRow = rawDb
            .prepare("SELECT attempt_binding FROM decision_notifications WHERE notification_id = ?")
            .get(notif.notificationId) as { attempt_binding: Uint8Array };
          const staleLeaseBinding = Buffer.from(bindingRow.attempt_binding);

          const assertQuarantined = (label: string, sql: string, ...params: (string | number | Uint8Array | null)[]): void => {
            rawDb.prepare(sql).run(...params);
            const rev = stack.reviewService.getReview(taskId);
            const summary = rev.timeline.decisions[0]!.notification;
            assert.equal(summary.presence, "corrupted", `${label}: must quarantine as corrupted, got ${summary.presence}/${String(summary.status)}`);
            assert.equal(summary.status, null, `${label}: corrupted status must be null`);
            assert.equal(summary.realDeliveryVerified, false, `${label}: realDeliveryVerified must be false`);
            assert.equal(isValidDecisionNotificationSummary(summary), true, `${label}: fallback summary must satisfy whitelist`);
          };

          // 1. retry_scheduled with NULL attempt_binding (forged retry plan)
          assertQuarantined(
            "retry_scheduled without attempt_binding",
            `UPDATE decision_notifications
             SET status = 'retry_scheduled', attempt_binding = NULL, attempt_count = 1, max_attempts = 3,
                 lease_owner = NULL, lease_expires_at = NULL, last_attempt_at = ?, next_attempt_at = ?,
                 sent_at = NULL, external_message_id = NULL, invalidated_at = NULL, invalidation_reason = NULL,
                 last_error_code = 'transient_err', last_error_summary = 'forged retry', updated_at = ?
             WHERE notification_id = ?`,
            attemptIso, nextRetryIso, attemptIso, notif.notificationId,
          );

          // 2. retry_scheduled with stale lease binding instead of retryPlanBinding
          assertQuarantined(
            "retry_scheduled with stale lease binding",
            `UPDATE decision_notifications SET attempt_binding = ? WHERE notification_id = ?`,
            staleLeaseBinding, notif.notificationId,
          );

          // 3. retry_scheduled with attempt_count >= max_attempts
          assertQuarantined(
            "retry_scheduled at max_attempts",
            `UPDATE decision_notifications SET attempt_count = 3, max_attempts = 3 WHERE notification_id = ?`,
            notif.notificationId,
          );

          // 4. retry_scheduled with next_attempt_at >= decision.expiresAt
          assertQuarantined(
            "retry_scheduled next_attempt_at after deadline",
            `UPDATE decision_notifications SET attempt_count = 1, next_attempt_at = ? WHERE notification_id = ?`,
            afterDeadlineIso, notif.notificationId,
          );

          // 5. sending with NULL attempt_binding
          assertQuarantined(
            "sending without attempt_binding",
            `UPDATE decision_notifications
             SET status = 'sending', attempt_binding = NULL, attempt_count = 1, max_attempts = 3,
                 lease_owner = 'worker-x:123', lease_expires_at = ?, last_attempt_at = ?, next_attempt_at = NULL,
                 sent_at = NULL, external_message_id = NULL, last_error_code = NULL, last_error_summary = NULL,
                 updated_at = ?
             WHERE notification_id = ?`,
            leaseExpIso, attemptIso, attemptIso, notif.notificationId,
          );

          // 6. sending with incomplete lease (lease_owner set, lease_expires_at NULL)
          assertQuarantined(
            "sending missing lease_expires_at",
            `UPDATE decision_notifications SET lease_expires_at = NULL, attempt_binding = ? WHERE notification_id = ?`,
            staleLeaseBinding, notif.notificationId,
          );

          // 7. sending with attempt_count === 0 or > max_attempts
          assertQuarantined(
            "sending with attempt_count = 0",
            `UPDATE decision_notifications SET attempt_count = 0, lease_expires_at = ? WHERE notification_id = ?`,
            leaseExpIso, notif.notificationId,
          );
          assertQuarantined(
            "sending with attempt_count > max_attempts",
            `UPDATE decision_notifications SET attempt_count = 4, max_attempts = 3 WHERE notification_id = ?`,
            notif.notificationId,
          );

          // 8. sending with last_attempt_at >= lease_expires_at
          assertQuarantined(
            "sending with last_attempt_at >= lease_expires_at",
            `UPDATE decision_notifications SET attempt_count = 1, last_attempt_at = ?, lease_expires_at = ? WHERE notification_id = ?`,
            leaseExpIso, leaseExpIso, notif.notificationId,
          );

          // 9. sending carrying settled sent_at / external_message_id
          assertQuarantined(
            "sending carrying sent_at",
            `UPDATE decision_notifications SET last_attempt_at = ?, lease_expires_at = ?, sent_at = ?, external_message_id = 'mock:x:1' WHERE notification_id = ?`,
            attemptIso, leaseExpIso, sentIso, notif.notificationId,
          );

          // 10. terminal sent retaining lease_owner
          assertQuarantined(
            "sent retaining lease_owner",
            `UPDATE decision_notifications
             SET status = 'sent', attempt_count = 1, lease_owner = 'dangling-worker:1', lease_expires_at = NULL,
                 next_attempt_at = NULL, last_attempt_at = ?, sent_at = ?, external_message_id = 'mock:ok:1',
                 last_error_code = NULL, last_error_summary = NULL, updated_at = ?
             WHERE notification_id = ?`,
            attemptIso, sentIso, sentIso, notif.notificationId,
          );

          // 11. terminal sent with sent_at < last_attempt_at
          assertQuarantined(
            "sent with sent_at < last_attempt_at",
            `UPDATE decision_notifications SET lease_owner = NULL, sent_at = ?, updated_at = ? WHERE notification_id = ?`,
            pastBeforeCreatedIso, sentIso, notif.notificationId,
          );

          // 12. terminal sent missing external_message_id
          assertQuarantined(
            "sent missing external_message_id",
            `UPDATE decision_notifications SET sent_at = ?, external_message_id = NULL WHERE notification_id = ?`,
            sentIso, notif.notificationId,
          );

          // 13. terminal failed missing last_error_code
          assertQuarantined(
            "failed missing last_error_code",
            `UPDATE decision_notifications
             SET status = 'failed', sent_at = NULL, external_message_id = NULL, last_error_code = NULL, updated_at = ?
             WHERE notification_id = ?`,
            sentIso, notif.notificationId,
          );

          // 14. terminal needs_inspection carrying sent_at
          assertQuarantined(
            "needs_inspection carrying sent_at",
            `UPDATE decision_notifications
             SET status = 'needs_inspection', last_error_code = 'timeout', sent_at = ?, updated_at = ?
             WHERE notification_id = ?`,
            sentIso, sentIso, notif.notificationId,
          );

          // 15. terminal invalidated with attempt_count = 0 but non-null last_attempt_at
          assertQuarantined(
            "invalidated zero attempts with last_attempt_at",
            `UPDATE decision_notifications
             SET status = 'invalidated', attempt_count = 0, sent_at = NULL, last_error_code = NULL,
                 invalidated_at = ?, invalidation_reason = 'decision_resolved', last_attempt_at = ?, updated_at = ?
             WHERE notification_id = ?`,
            sentIso, attemptIso, sentIso, notif.notificationId,
          );

          // 16. pending with non-zero attempt_count
          assertQuarantined(
            "pending with attempt_count = 1",
            `UPDATE decision_notifications
             SET status = 'pending', attempt_count = 1, attempt_binding = NULL, invalidated_at = NULL,
                 invalidation_reason = NULL, last_attempt_at = NULL, updated_at = ?
             WHERE notification_id = ?`,
            sentIso, notif.notificationId,
          );
        } finally {
          rawDb.close();
        }
      } finally {
        stack.close();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("quarantines a missing lease_owner at startup without losing local decisions or replaying sends", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-outbox-schema-"));
    const db = path.join(tmp, "workbench.sqlite");
    const evidenceDir = path.join(tmp, "evidence");
    try {
      const projectId = await setupProjectAndRoles(db, await createRepo(path.join(tmp, "repo")));
      const seed = (key: string) => seedTaskInDb({
        db, evidenceDir, projectId, key, title: "通知表缺列", scenario: "human_ambiguity",
      });
      const sending = await seed("schema-sending");
      const store = new SqliteStateStore({ dbPath: db });
      try {
        const claim = claimNextDecisionNotification(store, { workerId: "schema-worker", leaseDurationMs: 100 });
        assert.equal(claim.claimed?.taskId, sending);
      } finally {
        store.close();
      }
      const pending = await seed("schema-pending");
      const raw = new DatabaseSync(db);
      try {
        raw.exec("ALTER TABLE decision_notifications DROP COLUMN lease_owner");
      } finally {
        raw.close();
      }
      const before = snapshotNotificationsTable(db);
      const adapter = new LocalMockNotificationAdapter();
      const errors: string[] = [];
      const start = () => startWorkbenchServer({
        dbPath: db, evidenceBaseDir: evidenceDir, port: 0, quiet: true,
        webDistDir: path.join(REPO_ROOT, "web", "dist"),
        notifications: { adapter, onError: (error) => errors.push(String(error)) },
      });
      const server = await start();
      try {
        assert.equal(server.notifications.isRunning, false);
        assert.equal(server.notifications.hasPendingTimer, false);
        assert.equal(errors.length, 1);
        assert.match(errors[0]!, /notification_schema_invalid/);
        assert.ok(!errors[0]!.includes(db));
        const cookie = await sessionCookie(server);
        const fresh = await seed("schema-fresh");
        for (const id of [sending, pending, fresh]) {
          const route = `/api/tasks/${id}/review`;
          const response = await jsonRequest(server.url + route, { headers: { Cookie: cookie } });
          assert.equal(response.status, 200);
          assert.equal(validWorkbenchResponse(route, "GET", response.json), true);
          const review = record(record(response.json)["review"]);
          const decision = (record(review["timeline"])["decisions"] as Record<string, unknown>[])[0]!;
          assert.equal(record(decision["notification"])["reasonCode"], "notification_schema_invalid");
          assert.match(String(record(decision["notification"])["reasonSummary"]), /已暂停通知/);
          assert.equal(server.tasks.get(id).controls.canDecide, true);
          await server.tasks.decide(id, String(decision["decisionId"]), { option: "url_only", autoResume: false });
        }
        await server.tasks.resume(pending, {});
        await server.tasks.waitForIdle();
        assert.equal(server.tasks.get(pending).status, "ready_for_delivery");
        assert.equal((await server.notifications.worker.runOnce()).claimedCount, 0);
      } finally {
        await server.close();
      }
      const reopened = await start();
      try {
        assert.equal(reopened.notifications.isRunning, false);
        assert.equal(reopened.tasks.get(pending).currentRequirementVersion, 2);
        assert.equal(adapter.recordedRequests.length, 0);
        assert.equal(snapshotNotificationsTable(db), before);
      } finally {
        await reopened.close();
      }

      // Only the fixture restores the column. Reopening must not infer the lost owner.
      const repaired = new DatabaseSync(db);
      try {
        repaired.exec("ALTER TABLE decision_notifications ADD COLUMN lease_owner TEXT");
      } finally {
        repaired.close();
      }
      const healthy = await start();
      try {
        assert.equal(healthy.notifications.isRunning, true);
        assert.equal(healthy.notificationStartupRecovery.isolatedCount, 1);
        assert.equal(errors.length, 2);
      } finally {
        await healthy.close();
      }
      assert.equal(adapter.recordedRequests.length, 0);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("isolates broken notification table faults identically across service GET, HTTP GET /review, and HTTP POST /decisions, and validates missing-table independently", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04b233-api-db-err-"));
    const brokenDb = path.join(tmp, "broken-table.sqlite");
    const brokenEvidenceDir = path.join(tmp, "evidence-broken");
    const missingDb = path.join(tmp, "missing-table.sqlite");
    const missingEvidenceDir = path.join(tmp, "evidence-missing");
    const repoDir = await createRepo(path.join(tmp, "repo"));
    try {
      // Part 1: Broken notification table schema — initialize BOTH service stack and server FIRST, then inject fault,
      // and verify service GET, HTTP GET /review, and HTTP POST /decisions under the EXACT SAME fault condition.
      const brokenProjectId = await setupProjectAndRoles(brokenDb, repoDir);
      const brokenTaskId = await seedTaskInDb({
        db: brokenDb,
        evidenceDir: brokenEvidenceDir,
        projectId: brokenProjectId,
        key: "v04b233-db-err-broken-01",
        title: "通知表结构损坏故障隔离验证",
        scenario: "human_ambiguity",
      });

      const brokenAdapter = new LocalMockNotificationAdapter({
        defaultBehavior: { mode: "sent" },
        supportedChannels: ["feishu"],
      });
      const brokenServer = await startWorkbenchServer({
        port: 0,
        dbPath: brokenDb,
        evidenceBaseDir: brokenEvidenceDir,
        webDistDir: path.join(REPO_ROOT, "web", "dist"),
        quiet: true,
        notifications: {
          adapter: brokenAdapter,
          channels: ["feishu"],
          pollIntervalMs: 60_000,
        },
      });
      const brokenStack = createReviewStack(brokenDb, brokenEvidenceDir);
      try {
        await brokenServer.notifications.worker.stop({ timeoutMs: 2_000, abortInFlight: true });
        const cookie = await sessionCookie(brokenServer);

        // Inject broken schema fault AFTER all services/stores are initialized.
        const rawDb = new DatabaseSync(brokenDb);
        try {
          rawDb.exec("DROP TABLE decision_notifications; CREATE TABLE decision_notifications (broken_col TEXT);");
        } finally {
          rawDb.close();
        }

        // 1a. Pre-initialized service layer isolates query error and preserves canDecide.
        const svcReview = brokenStack.reviewService.getReview(brokenTaskId);
        assert.equal(svcReview.task.controls.canDecide, true);
        assert.equal(svcReview.timeline.decisions[0]!.notification.presence, "corrupted");
        assert.equal(svcReview.timeline.decisions[0]!.notification.reasonCode, "notification_schema_invalid");

        // 1b. HTTP GET /review returns 200 and passes strict frontend validation under broken-table fault.
        const reviewPath = `/api/tasks/${encodeURIComponent(brokenTaskId)}/review`;
        const res = await jsonRequest(`${brokenServer.url}${reviewPath}`, {
          headers: { Cookie: cookie },
        });
        assert.equal(res.status, 200, "broken notification table must never fail GET /review");
        assert.equal(validWorkbenchResponse(reviewPath, "GET", res.json), true);
        const reviewObj = record(record(res.json)["review"]);
        const taskObj = record(reviewObj["task"]);
        const decisionObj = (record(reviewObj["timeline"])["decisions"] as Record<string, unknown>[])[0]!;
        const notifObj = record(decisionObj["notification"]);
        assert.equal(notifObj["presence"], "corrupted");
        assert.equal(notifObj["reasonCode"], "notification_schema_invalid");
        assert.equal(isValidDecisionNotificationSummary(notifObj), true);

        // 1c. HTTP POST /decisions succeeds under the EXACT SAME broken-table fault (do NOT drop/repair table).
        const decideRes = await jsonRequest(
          `${brokenServer.url}/api/tasks/${encodeURIComponent(brokenTaskId)}/decisions/${encodeURIComponent(String(decisionObj["decisionId"]))}`,
          {
            method: "POST",
            headers: {
              Cookie: cookie,
              Origin: brokenServer.url,
              "Sec-Fetch-Site": "same-origin",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              option: String(decisionObj["recommendedOption"]),
              expectedStateVersion: taskObj["stateVersion"],
              expectedRequirementVersion: taskObj["currentRequirementVersion"],
              autoResume: false,
            }),
          },
        );
        assert.equal(decideRes.status, 200, "broken notification table must not block local adjudication POST");
        const resolvedDecision = brokenStack.stateStore.getV02CDecision(String(decisionObj["decisionId"]));
        assert.ok(resolvedDecision, "resolved decision must remain persisted");
        assert.equal(resolvedDecision.status, "resolved");
        const resolvedEvents = brokenStack.stateStore
          .listEvents(brokenTaskId)
          .filter((ev) => ev.eventType === "decision_resolved");
        assert.equal(resolvedEvents.length, 1, "decision_resolved audit event must commit atomically");
      } finally {
        brokenStack.close();
        await brokenServer.close();
      }

      // Part 2: Independent missing-table scenario (legacy DB without decision_notifications table).
      const missingProjectId = await setupProjectAndRoles(missingDb, repoDir);
      const missingTaskId = await seedTaskInDb({
        db: missingDb,
        evidenceDir: missingEvidenceDir,
        projectId: missingProjectId,
        key: "v04b233-db-err-missing-02",
        title: "缺通知表场景独立验证",
        scenario: "human_ambiguity",
      });
      const missingAdapter = new LocalMockNotificationAdapter({
        defaultBehavior: { mode: "sent" },
        supportedChannels: ["feishu"],
      });
      const missingServer = await startWorkbenchServer({
        port: 0,
        dbPath: missingDb,
        evidenceBaseDir: missingEvidenceDir,
        webDistDir: path.join(REPO_ROOT, "web", "dist"),
        quiet: true,
        notifications: {
          adapter: missingAdapter,
          channels: ["feishu"],
          pollIntervalMs: 60_000,
        },
      });
      const missingStack = createReviewStack(missingDb, missingEvidenceDir);
      try {
        await missingServer.notifications.worker.stop({ timeoutMs: 2_000, abortInFlight: true });
        const cookie = await sessionCookie(missingServer);

        const rawMissingDb = new DatabaseSync(missingDb);
        try {
          rawMissingDb.exec("DROP TABLE decision_notifications;");
        } finally {
          rawMissingDb.close();
        }

        const svcMissing = missingStack.reviewService.getReview(missingTaskId);
        assert.equal(svcMissing.timeline.decisions[0]!.notification.presence, "missing");
        assert.equal(svcMissing.timeline.decisions[0]!.notification.reasonCode, "notification_missing");

        const reviewPath = `/api/tasks/${encodeURIComponent(missingTaskId)}/review`;
        const getRes = await jsonRequest(`${missingServer.url}${reviewPath}`, {
          headers: { Cookie: cookie },
        });
        assert.equal(getRes.status, 200);
        assert.equal(validWorkbenchResponse(reviewPath, "GET", getRes.json), true);
        const reviewObj = record(record(getRes.json)["review"]);
        const taskObj = record(reviewObj["task"]);
        const decisionObj = (record(reviewObj["timeline"])["decisions"] as Record<string, unknown>[])[0]!;
        assert.equal(record(decisionObj["notification"])["presence"], "missing");

        const postRes = await jsonRequest(
          `${missingServer.url}/api/tasks/${encodeURIComponent(missingTaskId)}/decisions/${encodeURIComponent(String(decisionObj["decisionId"]))}`,
          {
            method: "POST",
            headers: {
              Cookie: cookie,
              Origin: missingServer.url,
              "Sec-Fetch-Site": "same-origin",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              option: String(decisionObj["recommendedOption"]),
              expectedStateVersion: taskObj["stateVersion"],
              expectedRequirementVersion: taskObj["currentRequirementVersion"],
              autoResume: false,
            }),
          },
        );
        assert.equal(postRes.status, 200, "missing notification table must not block local adjudication");

        const verifyNoTable = new DatabaseSync(missingDb, { readOnly: true });
        try {
          const tableRow = verifyNoTable
            .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'decision_notifications'")
            .get();
          assert.equal(tableRow, undefined, "GET/POST under missing table must never recreate decision_notifications");
        } finally {
          verifyNoTable.close();
        }
      } finally {
        missingStack.close();
        await missingServer.close();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  for (const [initial, fault] of [
    ["pending", "ABORT"],
    ["retry_scheduled", "FAIL"],
    ["pending", "malformed_json"],
    ["retry_scheduled", "malformed_json"],
  ] as const) {
    it(`isolates ${fault} invalidating an earlier ${initial} row while delivering its sibling once`, async () => {
      const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04b233-sibling-"));
      const db = path.join(tmp, "workbench.sqlite");
      const evidenceDir = path.join(tmp, "evidence");
      try {
        const projectId = await setupProjectAndRoles(db, await createRepo(path.join(tmp, "repo")));
        const seed = { db, evidenceDir, projectId };
        const old = await seedTaskInDb({
          ...seed, key: "v04b233-stale", title: "作废写入故障", scenario: "human_ambiguity",
        });
        const stack = createReviewStack(db, evidenceDir);
        const store = stack.stateStore;
        const raw = new DatabaseSync(db);
        try {
          const decisionId = store.listV02CDecisions(old)[0]!.decisionId;
          if (initial === "retry_scheduled") {
            const first = new DecisionNotificationSenderWorker({
              store,
              adapter: new LocalMockNotificationAdapter({ defaultBehavior: { mode: "failed", retryable: true } }),
              retryDelayMs: 30_000,
            });
            assert.equal((await first.runOnce()).retryScheduledCount, 1);
          }
          const healthy = await seedTaskInDb({
            ...seed, key: "v04b233-healthy", title: "健康通知", scenario: "human_ambiguity_review",
          });
          const due = Date.now() + 60_000;
          const adapter = new LocalMockNotificationAdapter();
          const worker = new DecisionNotificationSenderWorker({ store, adapter, now: () => due });
          store.updateV02CDecision({ decisionId, status: "resolved" });
          const before = snapshotNotificationsTable(db);
          const summary = stack.reviewService.getReview(old).timeline.decisions[0]!.notification;
          assert.equal(summary.status, "stopped");
          assert.equal(summary.attemptCount, initial === "pending" ? 0 : 1);
          assert.equal(summary.invalidatedAt, null);
          assert.equal(summary.nextAttemptAt, null);
          assert.equal(isValidDecisionNotificationSummary(summary), true);
          assert.equal(isValidDecisionNotificationSummary({ ...summary, nextAttemptAt: summary.updatedAt }), false);
          assert.equal(isValidDecisionNotificationSummary({ ...summary, invalidatedAt: summary.updatedAt }), false);
          assert.equal(snapshotNotificationsTable(db), before);

          // An outer rollback is fatal. A local failure must undo even earlier trigger side effects.
          raw.exec("CREATE TABLE fault_marker (value INTEGER)");
          const inject = (action: "ROLLBACK" | "ABORT" | "FAIL" | "malformed_json" | "bad_schema") => {
            const statement = action === "bad_schema"
              ? "SELECT * FROM missing_fixture_table"
              : action === "malformed_json"
                ? "SELECT json('broken-fixture-json')"
                : `SELECT RAISE(${action}, 'private_fixture_error')`;
            raw.exec(`
              DROP TRIGGER IF EXISTS deny_stale;
              CREATE TRIGGER deny_stale BEFORE UPDATE ON decision_notifications
              WHEN NEW.status = 'invalidated' AND OLD.status = '${initial}'
                AND OLD.decision_id IN (SELECT decision_id FROM v02c_decisions WHERE status = 'resolved')
              BEGIN
                INSERT INTO fault_marker VALUES (1);
                ${statement};
              END;
            `);
          };
          inject("bad_schema");
          await assert.rejects(worker.runOnce(), /missing_fixture_table/);
          inject("ROLLBACK");
          await assert.rejects(worker.runOnce(), /private_fixture_error/);
          assert.equal(adapter.recordedRequests.length, 0);
          assert.equal(snapshotNotificationsTable(db), before);

          inject(fault);
          const cycle = await worker.runOnce();
          assert.equal(cycle.skippedIneligible.length, 1);
          assert.equal(cycle.skippedIneligible[0]!.reason, "notification_invalidation_write_failed");
          assert.equal(cycle.invalidatedCount, 0);
          assert.equal(cycle.sentCount, 1);
          const siblingId = store.listV02CDecisions(healthy)[0]!.decisionId;
          const sibling = getDecisionNotificationByDecision(store, siblingId);
          assert.equal(sibling?.status, "sent");
          assert.deepEqual(adapter.recordedRequests[0]!.payload, sibling.payload);
          assert.equal((await worker.runOnce()).claimedCount, 0);
          assert.equal(raw.prepare("SELECT * FROM fault_marker").get(), undefined);
          assert.equal(getDecisionNotificationByDecision(store, decisionId)?.status, initial);
          raw.exec("DROP TRIGGER deny_stale");
          assert.equal((await worker.runOnce()).invalidatedCount, 1);
          assert.equal(stack.reviewService.getReview(old).timeline.decisions[0]!.notification.status, "invalidated");
          assert.equal(adapter.recordedRequests.length, 1);
        } finally {
          raw.close();
          stack.close();
        }
      } finally {
        await rm(tmp, { recursive: true, force: true });
      }
    });
  }

  it("isolates outbox invalidation write faults without losing tx consistency, blocks post-recovery/restart resend, and refuses unconditional error swallowing", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04b233-api-inv-iso-"));
    const db = path.join(tmp, "workbench.sqlite");
    const evidenceDir = path.join(tmp, "evidence");
    const repoDir = await createRepo(path.join(tmp, "repo"));
    try {
      const projectId = await setupProjectAndRoles(db, repoDir);
      const pendingTaskId = await seedTaskInDb({
        db,
        evidenceDir,
        projectId,
        key: "v04b233-inv-fault-pending-01",
        title: "通知失效写入失败隔离与重启防补发（pending）",
        scenario: "human_ambiguity",
      });
      const sendingTaskId = await seedTaskInDb({
        db,
        evidenceDir,
        projectId,
        key: "v04b233-inv-fault-sending-02",
        title: "通知失效写入失败隔离与重启防补发（sending）",
        scenario: "human_ambiguity_review",
      });

      const initStore = new SqliteStateStore({ dbPath: db });
      const pendingDecision = initStore.listV02CDecisions(pendingTaskId)[0]!;
      const sendingDecision = initStore.listV02CDecisions(sendingTaskId)[0]!;
      const sendingClaimMs = Date.parse(sendingDecision.createdAt) + 1_000;
      // Claim sendingTaskId's notification into active sending lease before fault injection.
      const claimedSending = claimNextDecisionNotification(initStore, {
        workerId: "pre-fault-worker",
        channels: ["local_outbox"],
        leaseDurationMs: 60_000,
        now: () => sendingClaimMs,
      });
      assert.ok(claimedSending.claimed, "must claim one pending notification");
      // Ensure sendingDecision specifically is in sending state (if pendingTaskId was claimed first, claim second too).
      if (claimedSending.claimed.decisionId !== sendingDecision.decisionId) {
        const secondClaim = claimNextDecisionNotification(initStore, {
          workerId: "pre-fault-worker",
          channels: ["local_outbox"],
          leaseDurationMs: 60_000,
          now: () => sendingClaimMs,
        });
        assert.ok(secondClaim.claimed && secondClaim.claimed.decisionId === sendingDecision.decisionId);
        // Reset pendingTaskId notification back to pending cleanly.
        const rawReset = new DatabaseSync(db);
        try {
          rawReset
            .prepare(
              `UPDATE decision_notifications
               SET status = 'pending', attempt_count = 0, attempt_binding = NULL, lease_owner = NULL,
                   lease_expires_at = NULL, last_attempt_at = NULL, next_attempt_at = created_at, updated_at = created_at
               WHERE decision_id = ?`,
            )
            .run(pendingDecision.decisionId);
        } finally {
          rawReset.close();
        }
      }
      initStore.close();

      // Start server1 BEFORE injecting write fault (pinned clock keeps sending lease active during server1 startup).
      const adapter1 = new LocalMockNotificationAdapter({
        defaultBehavior: { mode: "sent" },
        supportedChannels: ["feishu"],
      });
      const server1 = await startWorkbenchServer({
        port: 0,
        dbPath: db,
        evidenceBaseDir: evidenceDir,
        webDistDir: path.join(REPO_ROOT, "web", "dist"),
        quiet: true,
        notifications: {
          adapter: adapter1,
          channels: ["feishu"],
          pollIntervalMs: 60_000,
          now: () => sendingClaimMs + 500,
        },
      });
      try {
        await server1.notifications.worker.stop({ timeoutMs: 2_000, abortInFlight: true });
        const cookie = await sessionCookie(server1);

        // Inject a SQLite BEFORE UPDATE trigger (RAISE ABORT) on decision_notifications.
        const faultDb = new DatabaseSync(db);
        try {
          faultDb.exec(`
            CREATE TRIGGER fail_outbox_update_abort
            BEFORE UPDATE ON decision_notifications
            BEGIN
              SELECT RAISE(ABORT, 'simulated_outbox_invalidation_write_fault');
            END;
          `);
        } finally {
          faultDb.close();
        }

        // Resolve BOTH pendingTaskId and sendingTaskId locally while outbox writes fail.
        for (const tid of [pendingTaskId, sendingTaskId]) {
          const revRes = await jsonRequest(`${server1.url}/api/tasks/${encodeURIComponent(tid)}/review`, {
            headers: { Cookie: cookie },
          });
          assert.equal(revRes.status, 200);
          const revObj = record(record(revRes.json)["review"]);
          const taskObj = record(revObj["task"]);
          const decObj = (record(revObj["timeline"])["decisions"] as Record<string, unknown>[])[0]!;
          const postRes = await jsonRequest(
            `${server1.url}/api/tasks/${encodeURIComponent(tid)}/decisions/${encodeURIComponent(String(decObj["decisionId"]))}`,
            {
              method: "POST",
              headers: {
                Cookie: cookie,
                Origin: server1.url,
                "Sec-Fetch-Site": "same-origin",
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                option: String(decObj["recommendedOption"]),
                expectedStateVersion: taskObj["stateVersion"],
                expectedRequirementVersion: taskObj["currentRequirementVersion"],
                autoResume: false,
              }),
            },
          );
          assert.equal(postRes.status, 200, `outbox write fault must not block local adjudication for ${tid}`);
          const snapshot = snapshotNotificationsTable(db);
          const after = await jsonRequest(`${server1.url}/api/tasks/${encodeURIComponent(tid)}/review`, {
            headers: { Cookie: cookie },
          });
          assert.equal(after.status, 200);
          const timeline = record(record(record(after.json)["review"])["timeline"]);
          const history = (timeline["decisions"] as Record<string, unknown>[])[0]!;
          assert.equal(history["status"], "resolved");
          const view = record(history["notification"]);
          assert.equal(view["status"], tid === pendingTaskId ? "stopped" : "sending");
          assert.equal(view["nextAttemptAt"], null);
          assert.equal(view["invalidatedAt"], null);
          assert.equal(snapshotNotificationsTable(db), snapshot);
        }

        // Verify outer transaction committed decision resolution atomically while outbox row stayed pending.
        const checkStore = new SqliteStateStore({ dbPath: db });
        try {
          assert.equal(checkStore.getV02CDecision(pendingDecision.decisionId)?.status, "resolved");
          assert.equal(checkStore.getV02CDecision(sendingDecision.decisionId)?.status, "resolved");
          const pendingNotifAfterFault = getDecisionNotificationByDecision(checkStore, pendingDecision.decisionId);
          assert.ok(pendingNotifAfterFault);
          assert.equal(
            pendingNotifAfterFault.status,
            "pending",
            "nested savepoint rollback must leave failed outbox update untouched while outer decision commit persists",
          );
          const sendingNotifAfterFault = getDecisionNotificationByDecision(checkStore, sendingDecision.decisionId);
          assert.ok(sendingNotifAfterFault);
          assert.equal(sendingNotifAfterFault.status, "sending");

          // Verify non-isolated invalidation STILL throws by default.
          assert.throws(
            () =>
              invalidateDecisionNotificationsForDecision(
                checkStore,
                pendingDecision.decisionId,
                "decision_resolved",
                new Date(sendingClaimMs + 2_000).toISOString(),
              ),
            /simulated_outbox_invalidation_write_fault/,
            "default non-isolated invalidation must throw outbox write errors",
          );
          assert.throws(
            () =>
              invalidateDecisionNotificationsForTask(
                checkStore,
                pendingTaskId,
                "decision_resolved",
                new Date(sendingClaimMs + 2_000).toISOString(),
              ),
            /simulated_outbox_invalidation_write_fault/,
          );

          // Verify caller argument errors are NEVER swallowed even when isolateOutboxWriteError is true.
          assert.throws(
            () =>
              invalidateDecisionNotificationsForDecision(checkStore, "", "decision_resolved", new Date().toISOString(), {
                isolateOutboxWriteError: true,
              }),
            /Invalid decisionId/,
          );
          assert.throws(
            () =>
              invalidateDecisionNotificationsForDecision(checkStore, pendingDecision.decisionId, "decision_resolved", "not-a-date", {
                isolateOutboxWriteError: true,
              }),
            /Invalid nowIso/,
          );
        } finally {
          checkStore.close();
        }

        // Verify read-only SQLite errors (SQLITE_READONLY) are NEVER swallowed even with isolateOutboxWriteError: true.
        const roStore = new SqliteStateStore({ dbPath: db, readOnly: true });
        try {
          assert.throws(
            () =>
              invalidateDecisionNotificationsForDecision(
                roStore,
                pendingDecision.decisionId,
                "decision_resolved",
                new Date(sendingClaimMs + 2_000).toISOString(),
                { isolateOutboxWriteError: true },
              ),
            /readonly|read-only|ERR_SQLITE_ERROR/i,
            "SQLITE_READONLY must never be swallowed",
          );
        } finally {
          roStore.close();
        }

        // Verify outer-transaction ROLLBACK trigger (RAISE ROLLBACK) is NEVER swallowed even with isolateOutboxWriteError: true.
        const rollbackDb = new DatabaseSync(db);
        try {
          rollbackDb.exec(`
            DROP TRIGGER fail_outbox_update_abort;
            CREATE TRIGGER fail_outbox_update_rollback
            BEFORE UPDATE ON decision_notifications
            BEGIN
              SELECT RAISE(ROLLBACK, 'fatal_outer_tx_rollback');
            END;
          `);
        } finally {
          rollbackDb.close();
        }
        const rollbackStore = new SqliteStateStore({ dbPath: db });
        try {
          assert.throws(
            () =>
              rollbackStore.runInTransaction(() => {
                rollbackStore.appendEvent({
                  taskId: pendingTaskId,
                  requirementVersion: 1,
                  eventType: "task_status_changed",
                  processingResult: "applied",
                  payload: { testMarker: "must_rollback_with_outer_tx" },
                  createdAt: new Date(sendingClaimMs + 3_000).toISOString(),
                });
                invalidateDecisionNotificationsForDecision(
                  rollbackStore,
                  pendingDecision.decisionId,
                  "decision_resolved",
                  new Date(sendingClaimMs + 3_000).toISOString(),
                  { isolateOutboxWriteError: true },
                );
              }),
            /fatal_outer_tx_rollback/,
            "RAISE(ROLLBACK) aborting the outer transaction must NEVER be swallowed",
          );
          const leakedMarker = rollbackStore
            .listEvents(pendingTaskId)
            .some((ev) => ev.payload["testMarker"] === "must_rollback_with_outer_tx");
          assert.equal(leakedMarker, false, "rolled-back outer transaction must not leave partial writes");
        } finally {
          rollbackStore.close();
        }
      } finally {
        await server1.close();
      }

      // Now recover outbox writability (drop trigger) and restart workbench server with active local_outbox worker:
      // verify neither the still-pending nor the expired-sending notification for resolved decisions is EVER resent.
      const repairDb = new DatabaseSync(db);
      try {
        repairDb.exec("DROP TRIGGER fail_outbox_update_rollback;");
      } finally {
        repairDb.close();
      }

      const postRestartNowMs = sendingClaimMs + 120_000;
      const adapter2 = new LocalMockNotificationAdapter({
        defaultBehavior: { mode: "sent" },
        supportedChannels: ["local_outbox"],
      });
      const server2 = await startWorkbenchServer({
        port: 0,
        dbPath: db,
        evidenceBaseDir: evidenceDir,
        webDistDir: path.join(REPO_ROOT, "web", "dist"),
        quiet: true,
        notifications: {
          adapter: adapter2,
          channels: ["local_outbox"],
          pollIntervalMs: 60_000,
          now: () => postRestartNowMs,
        },
      });
      try {
        await server2.notifications.worker.runOnce();
        await server2.notifications.worker.stop({ timeoutMs: 2_000, abortInFlight: true });
        assert.equal(
          adapter2.recordedRequests.length,
          0,
          "resolved decision notifications must NEVER be sent after recovery and restart",
        );
        assert.equal(server2.notificationStartupRecovery.recoveredCount, 1);

        const verifyStore = new SqliteStateStore({ dbPath: db, readOnly: true });
        try {
          const pendingAfterRestart = getDecisionNotificationByDecision(verifyStore, pendingDecision.decisionId);
          assert.ok(pendingAfterRestart);
          assert.equal(
            pendingAfterRestart.status,
            "invalidated",
            "dispatch eligibility check must invalidate still-pending notification for resolved decision",
          );
          assert.equal(pendingAfterRestart.invalidationReason, "decision_resolved");

          const sendingAfterRestart = getDecisionNotificationByDecision(verifyStore, sendingDecision.decisionId);
          assert.ok(sendingAfterRestart);
          assert.equal(
            sendingAfterRestart.status,
            "needs_inspection",
            "expired sending lease must recover to needs_inspection without resending",
          );
        } finally {
          verifyStore.close();
        }

        // Also verify standalone recoverInterruptedDecisionNotifications stays idempotent with zero resend.
        const recStore = new SqliteStateStore({ dbPath: db });
        try {
          const secondRec = recoverInterruptedDecisionNotifications(recStore, { now: () => postRestartNowMs + 5_000 });
          assert.equal(secondRec.recoveredCount, 0);
          assert.equal(adapter2.recordedRequests.length, 0);
        } finally {
          recStore.close();
        }
      } finally {
        await server2.close();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
