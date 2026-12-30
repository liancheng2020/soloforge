import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { BrowserContext, Page } from "playwright";
import {
  LocalMockNotificationAdapter, NOTIFICATION_RECOVERY_ERROR_CODE_LEASE_EXPIRED,
  claimNextDecisionNotification, commitDecisionNotificationDeliveryOutcome,
  getDecisionNotificationByDecision,
} from "../../src/notifications/index.js";
import { RoleConfigService, type ProjectConfigurationContext } from "../../src/config/roleConfigService.js";
import { RoleConfigStore } from "../../src/config/roleConfigStore.js";
import type { ConnectionView, RoleConfig } from "../../src/config/roleConfigTypes.js";
import { SqliteStateStore } from "../../src/storage/stateStore.js";
import { ProjectService, WorkbenchStore, startWorkbenchServer } from "../../src/workbench/server.js";
import { launchBrowser } from "../helpers/browser.js";
import { seedTaskInDb as seedTask } from "../helpers/seedTask.js";
import { connectionFactory, git } from "../helpers/workbenchFixture.js";

const TEST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..");

const connectionPayload = connectionFactory("NOTIF_BROWSER", "Notification Status Browser Gateway");
const seedTaskInDb = seedTask.bind(null, "工作台通知状态只读展示浏览器端到端回归任务。");

async function createRepo(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "notif-browser@example.invalid");
  git(dir, "config", "user.name", "Notif Browser Test");
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "notif-browser-project", scripts: { test: "node --test" } }));
  git(dir, "add", ".");
  git(dir, "commit", "-m", "initial");
  return dir;
}

async function setupProjectAndRoles(db: string, repoDir: string): Promise<string> {
  const projectStore = new WorkbenchStore(db);
  const projectService = new ProjectService(projectStore);
  const project = await projectService.create({ path: repoDir, name: "Notif Browser Repo" });
  const roleStore = new RoleConfigStore(db);
  const roleConfigService = new RoleConfigService(roleStore, {
    getProject: (id): ProjectConfigurationContext | null => {
      const item = projectStore.get(id);
      return item === null ? null : { id: item.id, name: item.name, hardLimits: item.hardLimits };
    },
    listProjects: () => projectStore.list().map((item) => ({ id: item.id, name: item.name })),
  });
  const designer = roleConfigService.createConnection(connectionPayload("Notif Browser Designer", "openai"));
  const developer = roleConfigService.createConnection(connectionPayload("Notif Browser Developer", "gateway"));
  const tester = roleConfigService.createConnection(connectionPayload("Notif Browser Tester", "deepseek"));
  const reviewer = roleConfigService.createConnection(connectionPayload("Notif Browser Reviewer", "openai"));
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
    name: "Notif Browser Template",
    description: "V04-B2-3-3 browser E2E fixture",
    independencePolicy: "independent_session",
    roles: {
      designer: role("codex_cli", designer, "gpt-notif-browser-designer", "openai", "plan", ["Read"]),
      developer: role("claude_code_cli", developer, "gemini-notif-browser-dev", "gemini", "acceptEdits", ["Read", "Edit"]),
      tester: role("codex_cli", tester, "deepseek-notif-browser-tester", "deepseek", "plan", ["Read"]),
      reviewer: role("codex_cli", reviewer, "gpt-notif-browser-reviewer", "openai", "plan", ["Read"]),
    },
  });
  roleConfigService.saveProjectBinding(project.id, { templateId: template.id, templateVersion: template.configVersion });
  roleStore.close();
  projectStore.close();
  return project.id;
}

function snapshotNotificationsRaw(dbPath: string): string {
  const raw = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const stmt = raw.prepare("SELECT * FROM decision_notifications ORDER BY notification_id ASC");
    stmt.setReadBigInts(true);
    const rows = stmt.all();
    return JSON.stringify(rows, (_k, v) => {
      if (typeof v === "bigint") return `BIGINT:${v.toString()}`;
      if (v instanceof Uint8Array) return `BYTES:${Buffer.from(v).toString("hex")}`;
      return v;
    });
  } finally {
    raw.close();
  }
}

async function assertNoHorizontalOverflow(page: Page, contextLabel: string): Promise<void> {
  for (const width of [1440, 390] as const) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 980 });
    const titles = await page.locator(".option-card .option-title").allTextContents();
    const timeline = await page.locator(".decision-card .option-list li").allTextContents();
    for (const options of [titles, timeline]) {
      assert.ok(options.length > 1);
      assert.equal(options.join("").match(/（建议）|推荐/g)?.length, 1, contextLabel);
    }
    const metrics = await page.evaluate(() => {
      const docOverflow = document.documentElement.scrollWidth - window.innerWidth;
      const box = document.querySelector('[data-testid="decision-notification-status"]');
      const card = document.querySelector('[data-testid="pending-decision-card"]');
      return {
        docOverflow,
        boxOverflow: box ? box.scrollWidth - box.clientWidth : null,
        cardOverflow: card ? card.scrollWidth - card.clientWidth : null,
      };
    });
    assert.ok(
      metrics.docOverflow <= 1,
      `${contextLabel} 页面在 ${width}px 发生横向溢出: docOverflow=${String(metrics.docOverflow)}`,
    );
    assert.ok(
      metrics.boxOverflow !== null && metrics.boxOverflow <= 1,
      `${contextLabel} 通知状态卡片在 ${width}px 发生横向溢出: boxOverflow=${String(metrics.boxOverflow)}`,
    );
    assert.ok(
      metrics.cardOverflow !== null && metrics.cardOverflow <= 1,
      `${contextLabel} 待裁决卡片在 ${width}px 发生横向溢出: cardOverflow=${String(metrics.cardOverflow)}`,
    );
  }
  await page.setViewportSize({ width: 1440, height: 980 });
}

describe("V04-B2-3-3 Workbench Notification Status Browser E2E", () => {
  it("renders all notification statuses, mock vs real delivery distinction, redaction, 1440px/390px layout, zero polling/writes, restart recovery, and unblocked local decision", async (t) => {
    const browser = await launchBrowser(t);
    if (browser === null) return;

    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04b233-browser-"));
    const db = path.join(tmp, "workbench.sqlite");
    const evidenceDir = path.join(tmp, "evidence");
    const repoDir = await createRepo(path.join(tmp, "repo"));
    let context: BrowserContext | null = null;

    try {
      const projectId = await setupProjectAndRoles(db, repoDir);
      const statesTaskId = await seedTaskInDb({
        db,
        evidenceDir,
        projectId,
        key: "notif-browser-states",
        title: "通知全状态展示与响应式布局验证",
        scenario: "human_ambiguity_review",
      });
      const restartTaskId = await seedTaskInDb({
        db,
        evidenceDir,
        projectId,
        key: "notif-browser-restart",
        title: "重启恢复待核查与本地裁决隔离验证",
        scenario: "human_ambiguity",
      });

      const readStore = new SqliteStateStore({ dbPath: db, readOnly: true });
      const statesDecision = readStore.listV02CDecisions(statesTaskId).find((item) => item.status === "pending");
      const restartDecision = readStore.listV02CDecisions(restartTaskId).find((item) => item.status === "pending");
      assert.ok(statesDecision, "statesTaskId must have a pending decision");
      assert.ok(restartDecision, "restartTaskId must have a pending decision");
      const origStatesNotif = getDecisionNotificationByDecision(readStore, statesDecision.decisionId);
      assert.ok(origStatesNotif, "statesDecision must have a persisted notification");
      readStore.close();

      const runtimeErrors: string[] = [];
      const adapter1 = new LocalMockNotificationAdapter({
        supportedChannels: ["feishu"],
        defaultBehavior: { mode: "sent" },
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
        },
      });
      await server1.notifications.worker.stop({ timeoutMs: 2_000, abortInFlight: true });

      try {
        context = await browser.newContext({ viewport: { width: 1440, height: 980 } });
        const page = await context.newPage();
        page.on("pageerror", (error) => runtimeErrors.push(`pageerror: ${error.message}`));
        page.on("console", (message) => {
          if (message.type() === "error" && !message.text().includes("Failed to load resource")) {
            runtimeErrors.push(`console.error: ${message.text()}`);
          }
        });

        const reviewRequests: string[] = [];
        page.on("request", (req) => {
          if (req.url().includes(`/api/tasks/${encodeURIComponent(statesTaskId)}/review`)) {
            reviewRequests.push(req.url());
          }
        });

        const openStatesTask = async (): Promise<void> => {
          await page.goto(`${server1.url}/?task=${encodeURIComponent(statesTaskId)}`, {
            waitUntil: "domcontentloaded",
            timeout: 15_000,
          });
          await page.locator('[data-testid="decision-notification-status"]').waitFor({ timeout: 15_000 });
        };

        const updateNotifRow = (sql: string, ...params: (string | number | null)[]): void => {
          const raw = new DatabaseSync(db);
          try {
            raw.prepare(sql).run(...params);
          } finally {
            raw.close();
          }
        };

        const baseMs = Date.parse(statesDecision.createdAt);
        const attemptMs = baseMs + 1_000;
        const attemptIso = new Date(attemptMs).toISOString();
        const sentIso = new Date(attemptMs + 1_000).toISOString();
        const invalidatedIso = new Date(attemptMs + 2_000).toISOString();

        // 1. pending (initial state) + zero writes + zero high-frequency polling
        const beforeViewSnapshot = snapshotNotificationsRaw(db);
        await openStatesTask();
        assert.equal(await page.locator('[data-testid="decision-notification-status-badge"]').innerText(), "待发送");
        assert.equal(
          await page.locator('[data-testid="decision-notification-delivery-badge"]').innerText(),
          "模拟发送（本地替身，非真实送达）",
        );
        assert.equal(await page.locator('[data-testid="decision-notification-attempts"]').innerText(), "已尝试 0 / 3 次");
        assert.equal(
          await page.locator('[data-testid="decision-notification-status"]').getAttribute("data-notification-delivery-mode"),
          "simulated_mock",
        );

        // Reload once and wait 1.5s idle to confirm zero polling and zero DB writes.
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.locator('[data-testid="decision-notification-status"]').waitFor({ timeout: 15_000 });
        const reviewCountAfterLoad = reviewRequests.length;
        await page.waitForTimeout(1_500);
        assert.equal(
          reviewRequests.length,
          reviewCountAfterLoad,
          "Idle task view must not trigger high-frequency review polling.",
        );
        assert.equal(snapshotNotificationsRaw(db), beforeViewSnapshot, "Viewing/reloading must not write decision_notifications.");
        assert.equal(adapter1.recordedRequests.length, 0, "Viewing/reloading must not call notification adapter.");

        // 2. sending (genuine Worker claim with valid attempt_binding; must not expose lease_owner)
        const secretWorkerId = "worker-secret-browser";
        const transitionStore = new SqliteStateStore({ dbPath: db });
        let claimedLeaseOwner = "";
        let claimedLeaseExpiresAt = "";
        try {
          const claimed = claimNextDecisionNotification(transitionStore, {
            workerId: secretWorkerId,
            channels: ["local_outbox"],
            leaseDurationMs: 30_000,
            now: () => attemptMs,
          });
          assert.ok(claimed.claimed && claimed.leaseOwner && claimed.leaseExpiresAt, "must claim statesTaskId notification");
          assert.equal(claimed.claimed.decisionId, statesDecision.decisionId);
          claimedLeaseOwner = claimed.leaseOwner;
          claimedLeaseExpiresAt = claimed.leaseExpiresAt;
        } finally {
          transitionStore.close();
        }
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.locator('[data-testid="decision-notification-status"]').waitFor({ timeout: 15_000 });
        assert.equal(await page.locator('[data-testid="decision-notification-status-badge"]').innerText(), "发送中");
        assert.equal(await page.locator('[data-testid="decision-notification-attempts"]').innerText(), "已尝试 1 / 3 次");
        const sendingPageText = await page.locator("body").innerText();
        assert.ok(!sendingPageText.includes(secretWorkerId), "sending view must never leak lease_owner.");
        assert.ok(!sendingPageText.includes(claimedLeaseOwner), "sending view must never leak full lease_owner.");

        // 3a. retry_scheduled (genuine retryable failure commit with valid retryPlanBinding) + redaction + 1440px/390px layout
        const leakedInternalUrl = "http://127.0.0.1:8080/internal/notify-hook";
        const leakedPath = "/Users/alice/private-browser-repo/secrets.env";
        const retryStore = new SqliteStateStore({ dbPath: db });
        try {
          const committed = commitDecisionNotificationDeliveryOutcome(retryStore, {
            notificationId: origStatesNotif.notificationId,
            leaseOwner: claimedLeaseOwner,
            expectedLeaseExpiresAt: claimedLeaseExpiresAt,
            expectedChannel: "local_outbox",
            outcome: {
              kind: "failed",
              deliverySource: "mock",
              retryable: true,
              errorCode: "network_timeout",
              errorSummary: `请求 ${leakedInternalUrl} 失败并涉及 ${leakedPath}`,
            },
            retryDelayMs: 45_000,
            now: () => attemptMs,
          });
          assert.equal(committed.committed, true);
          assert.equal(committed.finalStatus, "retry_scheduled");
        } finally {
          retryStore.close();
        }
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.locator('[data-testid="decision-notification-status"]').waitFor({ timeout: 15_000 });
        assert.equal(await page.locator('[data-testid="decision-notification-status-badge"]').innerText(), "等待重试");
        assert.equal(await page.locator('[data-testid="decision-notification-attempts"]').innerText(), "已尝试 1 / 3 次");
        const nextRetryText = await page.locator('[data-testid="decision-notification-next-retry"]').innerText();
        assert.ok(nextRetryText.trim().length > 0 && nextRetryText !== "未排期");
        const retryReasonText = await page.locator('[data-testid="decision-notification-reason"]').innerText();
        assert.match(retryReasonText, /network_timeout/);
        assert.match(retryReasonText, /\[REDACTED\]/);
        const retryBodyText = await page.locator("body").innerText();
        assert.ok(!retryBodyText.includes(leakedInternalUrl), "UI must never render internal URL.");
        assert.ok(!retryBodyText.includes(leakedPath), "UI must never render private host path.");
        assert.ok(!retryBodyText.includes(origStatesNotif.payloadSha256), "UI must never expose payloadSha256.");
        await assertNoHorizontalOverflow(page, "retry_scheduled");

        // A still-open tab must retire the plan at the deadline without refetching.
        const live = await browser.newPage({ viewport: { width: 390, height: 844 } });
        try {
          const deadline = Date.parse(statesDecision.expiresAt);
          await live.clock.install({ time: deadline - 60_000 });
          await live.goto(page.url(), { waitUntil: "domcontentloaded" });
          await live.getByTestId("decision-notification-next-retry").waitFor({ timeout: 10_000 });
          await live.clock.fastForward(61_000);
          const expired = live.getByTestId("expired-decision-notification");
          await expired.waitFor({ timeout: 10_000 });
          assert.match(await expired.innerText(), /已停止发送/);
          assert.doesNotMatch(await expired.innerText(), /等待重试|下次重试|已作废/);
        } finally {
          await live.close();
        }

        // A valid persisted retry plan becomes non-executable when the decision closes.
        const beforeClose = snapshotNotificationsRaw(db);
        const decisionStore = new SqliteStateStore({ dbPath: db });
        try {
          decisionStore.updateV02CDecision({ decisionId: statesDecision.decisionId, status: "resolved" });
          await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
          const history = page.getByTestId("history-decision-notification");
          await history.waitFor({ timeout: 15_000 });
          assert.equal(await history.getAttribute("data-notification-status"), "stopped");
          assert.match(await history.innerText(), /已停止发送/);
          assert.match(await history.innerText(), /待同步/);
          assert.doesNotMatch(await history.innerText(), /待发送|等待重试|下次重试|已作废/);
          assert.equal(snapshotNotificationsRaw(db), beforeClose);
          decisionStore.updateV02CDecision({ decisionId: statesDecision.decisionId, status: "pending" });
        } finally {
          decisionStore.close();
        }

        // 3b. forged retry_scheduled without valid retryPlanBinding -> MUST quarantine as corrupted, NOT show 等待重试
        updateNotifRow(
          `UPDATE decision_notifications SET attempt_binding = NULL WHERE notification_id = ?`,
          origStatesNotif.notificationId,
        );
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.locator('[data-testid="decision-notification-status"]').waitFor({ timeout: 15_000 });
        assert.equal(
          await page.locator('[data-testid="decision-notification-status"]').getAttribute("data-notification-presence"),
          "corrupted",
        );
        assert.equal(await page.locator('[data-testid="decision-notification-status-badge"]').innerText(), "通知异常（已隔离）");
        assert.equal(await page.locator('[data-testid="decision-notification-delivery-badge"]').innerText(), "送达未核实（记录异常）");
        assert.equal(await page.locator('[data-testid="submit-decision-btn"]').isDisabled(), false);

        // 4a. sent (simulated_mock via local_outbox)
        const mockExtId = "mock:local_outbox:browser-sim-001";
        updateNotifRow(
          `UPDATE decision_notifications
           SET status = 'sent', channel = 'local_outbox', attempt_count = 1, next_attempt_at = NULL,
               lease_owner = NULL, lease_expires_at = NULL, last_attempt_at = ?, sent_at = ?,
               external_message_id = ?, last_error_code = NULL, last_error_summary = NULL, updated_at = ?
           WHERE notification_id = ?`,
          attemptIso,
          sentIso,
          mockExtId,
          sentIso,
          origStatesNotif.notificationId,
        );
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.locator('[data-testid="decision-notification-status"]').waitFor({ timeout: 15_000 });
        assert.equal(await page.locator('[data-testid="decision-notification-status-badge"]').innerText(), "已发送（模拟发送）");
        const mockDeliveryBadge = await page.locator('[data-testid="decision-notification-delivery-badge"]').innerText();
        assert.equal(mockDeliveryBadge, "模拟发送（本地替身，非真实送达）");
        assert.ok(!(await page.locator("body").innerText()).includes(mockExtId), "must not expose external_message_id");

        // 4b. sent via feishu with non-mock external_message_id -> MUST show unverified + unified 送达未核实 (Findings 1 & 4)
        const realExtId = "om_feishu_browser_verified_9988";
        updateNotifRow(
          `UPDATE decision_notifications
           SET status = 'sent', channel = 'feishu', attempt_count = 1, sent_at = ?, external_message_id = ?, updated_at = ?
           WHERE notification_id = ?`,
          sentIso,
          realExtId,
          sentIso,
          origStatesNotif.notificationId,
        );
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.locator('[data-testid="decision-notification-status"]').waitFor({ timeout: 15_000 });
        assert.equal(
          await page.locator('[data-testid="decision-notification-status-badge"]').innerText(),
          "已发送（送达未核实）",
        );
        assert.equal(
          await page.locator('[data-testid="decision-notification-delivery-badge"]').innerText(),
          "送达未核实",
        );
        assert.equal(
          await page.locator('[data-testid="decision-notification-status"]').getAttribute("data-notification-delivery-mode"),
          "unverified",
        );
        const unverifiedBodyText = await page.locator("body").innerText();
        assert.ok(!unverifiedBodyText.includes("尚未真实送达"), "must not display contradictory 尚未真实送达 copy");
        assert.ok(!unverifiedBodyText.includes(realExtId), "must not expose external_message_id");

        // 6. failed
        updateNotifRow(
          `UPDATE decision_notifications
           SET status = 'failed', channel = 'local_outbox', attempt_count = 3, next_attempt_at = NULL,
               sent_at = NULL, external_message_id = NULL,
               last_error_code = 'max_attempts_exhausted', last_error_summary = '已达到最大重试次数，停止重试。', updated_at = ?
           WHERE notification_id = ?`,
          sentIso,
          origStatesNotif.notificationId,
        );
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.locator('[data-testid="decision-notification-status"]').waitFor({ timeout: 15_000 });
        assert.equal(await page.locator('[data-testid="decision-notification-status-badge"]').innerText(), "发送失败");
        assert.equal(await page.locator('[data-testid="decision-notification-attempts"]').innerText(), "已尝试 3 / 3 次");
        assert.match(
          await page.locator('[data-testid="decision-notification-reason"]').innerText(),
          /max_attempts_exhausted/,
        );

        // 7. invalidated
        updateNotifRow(
          `UPDATE decision_notifications
           SET status = 'invalidated', invalidated_at = ?, invalidation_reason = 'decision_resolved',
               last_error_code = NULL, last_error_summary = NULL, updated_at = ?
           WHERE notification_id = ?`,
          invalidatedIso,
          invalidatedIso,
          origStatesNotif.notificationId,
        );
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.locator('[data-testid="decision-notification-status"]').waitFor({ timeout: 15_000 });
        assert.equal(await page.locator('[data-testid="decision-notification-status-badge"]').innerText(), "已作废");
        assert.match(
          await page.locator('[data-testid="decision-notification-reason"]').innerText(),
          /decision_resolved/,
        );

        // 8a. corrupted (raw secret injected into last_error_summary -> quarantined with zero leak)
        const injectedToken = ["sk", "proj", "browserLeakCheck99887766"].join("-");
        updateNotifRow(
          `UPDATE decision_notifications
           SET status = 'failed', invalidated_at = NULL, invalidation_reason = NULL,
               last_error_code = 'auth_error', last_error_summary = ?, updated_at = ?
           WHERE notification_id = ?`,
          `Authorization: Bearer ${injectedToken}`,
          invalidatedIso,
          origStatesNotif.notificationId,
        );
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.locator('[data-testid="decision-notification-status"]').waitFor({ timeout: 15_000 });
        assert.equal(
          await page.locator('[data-testid="decision-notification-status"]').getAttribute("data-notification-presence"),
          "corrupted",
        );
        assert.ok(
          !(await page.locator("body").innerText()).includes(injectedToken),
          "Corrupted notification with raw secret must never leak secret into UI.",
        );

        // 8b. corrupted (digest mismatch) + 1440px/390px layout check + local decision still enabled
        updateNotifRow(
          `UPDATE decision_notifications
           SET status = 'pending', last_error_code = NULL, last_error_summary = NULL, payload_sha256 = ?
           WHERE notification_id = ?`,
          "c".repeat(64),
          origStatesNotif.notificationId,
        );
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.locator('[data-testid="decision-notification-status"]').waitFor({ timeout: 15_000 });
        assert.equal(
          await page.locator('[data-testid="decision-notification-status"]').getAttribute("data-notification-presence"),
          "corrupted",
        );
        assert.equal(await page.locator('[data-testid="decision-notification-status-badge"]').innerText(), "通知异常（已隔离）");
        assert.equal(
          await page.locator('[data-testid="decision-notification-delivery-badge"]').innerText(),
          "送达未核实（记录异常）",
        );
        assert.equal(
          await page.locator('[data-testid="submit-decision-btn"]').isDisabled(),
          false,
          "Corrupted notification must not disable local decision submission.",
        );
        await assertNoHorizontalOverflow(page, "corrupted");

        // 9a. missing (row deleted) + local decision still enabled
        updateNotifRow("DELETE FROM decision_notifications WHERE notification_id = ?", origStatesNotif.notificationId);
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.locator('[data-testid="decision-notification-status"]').waitFor({ timeout: 15_000 });
        assert.equal(
          await page.locator('[data-testid="decision-notification-status"]').getAttribute("data-notification-presence"),
          "missing",
        );
        assert.equal(await page.locator('[data-testid="decision-notification-status-badge"]').innerText(), "通知缺失");
        assert.equal(
          await page.locator('[data-testid="decision-notification-delivery-badge"]').innerText(),
          "送达未核实（无发送记录）",
        );
        assert.equal(
          await page.locator('[data-testid="submit-decision-btn"]').isDisabled(),
          false,
          "Missing notification must not disable local decision submission.",
        );

        // 9b. Legacy review HTTP response omitting decision.notification MUST still render review & local adjudication controls
        const reviewRouteGlob = `**/api/tasks/${encodeURIComponent(statesTaskId)}/review`;
        await page.route(reviewRouteGlob, async (route) => {
          const upstream = await route.fetch();
          const body = (await upstream.json()) as Record<string, unknown>;
          const rev = body["review"] as Record<string, unknown>;
          const tl = rev["timeline"] as Record<string, unknown>;
          const decs = tl["decisions"] as Record<string, unknown>[];
          for (const d of decs) {
            delete d["notification"];
          }
          await route.fulfill({ response: upstream, json: body });
        });
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.locator('[data-testid="decision-notification-status"]').waitFor({ timeout: 15_000 });
        assert.equal(
          await page.locator('[data-testid="decision-notification-status"]').getAttribute("data-notification-presence"),
          "missing",
        );
        assert.equal(await page.locator('[data-testid="decision-notification-status-badge"]').innerText(), "通知缺失");
        assert.equal(
          await page.locator('[data-testid="submit-decision-btn"]').isDisabled(),
          false,
          "Legacy response without notification must keep local decision button available.",
        );
        await page.unroute(reviewRouteGlob);

        // 9c. Malformed / internal-field-leaking notification payload in HTTP response MUST be isolated without hiding adjudication
        await page.route(reviewRouteGlob, async (route) => {
          const upstream = await route.fetch();
          const body = (await upstream.json()) as Record<string, unknown>;
          const rev = body["review"] as Record<string, unknown>;
          const tl = rev["timeline"] as Record<string, unknown>;
          const decs = tl["decisions"] as Record<string, unknown>[];
          decs[0]!["notification"] = {
            presence: "present",
            status: "sent",
            channel: "feishu",
            deliveryMode: "real_verified",
            realDeliveryVerified: true,
            attemptCount: 99,
            maxAttempts: 3,
            nextAttemptAt: "not-a-timestamp",
            lastAttemptAt: attemptIso,
            sentAt: sentIso,
            invalidatedAt: null,
            invalidationReason: null,
            reasonCode: null,
            reasonSummary: "spoofed",
            updatedAt: sentIso,
            leaseOwner: "leaked-browser-lease:secret",
            internalDebugSecret: "DO_NOT_SHOW_IN_UI",
          };
          await route.fulfill({ response: upstream, json: body });
        });
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.locator('[data-testid="decision-notification-status"]').waitFor({ timeout: 15_000 });
        assert.equal(
          await page.locator('[data-testid="decision-notification-status"]').getAttribute("data-notification-presence"),
          "corrupted",
        );
        assert.equal(await page.locator('[data-testid="decision-notification-status-badge"]').innerText(), "通知异常（已隔离）");
        assert.equal(
          await page.locator('[data-testid="decision-notification-delivery-badge"]').innerText(),
          "送达未核实（记录异常）",
        );
        const isolatedBodyText = await page.locator("body").innerText();
        assert.ok(!isolatedBodyText.includes("leaked-browser-lease"), "Malformed notification must strip leaseOwner.");
        assert.ok(!isolatedBodyText.includes("DO_NOT_SHOW_IN_UI"), "Malformed notification must strip unknown internal keys.");
        assert.equal(
          await page.locator('[data-testid="submit-decision-btn"]').isDisabled(),
          false,
          "Malformed single notification must never break review or disable local adjudication.",
        );
        await page.unroute(reviewRouteGlob);

        // 9d. Legacy erroneous HTTP response claiming feishu real_verified MUST downgrade to unverified (never show 真实送达)
        await page.route(reviewRouteGlob, async (route) => {
          const upstream = await route.fetch();
          const body = (await upstream.json()) as Record<string, unknown>;
          const rev = body["review"] as Record<string, unknown>;
          const tl = rev["timeline"] as Record<string, unknown>;
          const decs = tl["decisions"] as Record<string, unknown>[];
          decs[0]!["notification"] = {
            presence: "present",
            status: "sent",
            channel: "feishu",
            deliveryMode: "real_verified",
            realDeliveryVerified: true,
            attemptCount: 1,
            maxAttempts: 3,
            nextAttemptAt: null,
            lastAttemptAt: attemptIso,
            sentAt: sentIso,
            invalidatedAt: null,
            invalidationReason: null,
            reasonCode: null,
            reasonSummary: "飞书外部通道已返回送达回执；仍需回到本机工作台完成裁决。",
            updatedAt: sentIso,
          };
          await route.fulfill({ response: upstream, json: body });
        });
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.locator('[data-testid="decision-notification-status"]').waitFor({ timeout: 15_000 });
        assert.equal(
          await page.locator('[data-testid="decision-notification-status"]').getAttribute("data-notification-presence"),
          "present",
        );
        assert.equal(
          await page.locator('[data-testid="decision-notification-status"]').getAttribute("data-notification-delivery-mode"),
          "unverified",
        );
        assert.equal(
          await page.locator('[data-testid="decision-notification-status-badge"]').innerText(),
          "已发送（送达未核实）",
        );
        assert.equal(
          await page.locator('[data-testid="decision-notification-delivery-badge"]').innerText(),
          "送达未核实",
        );
        const legacyRealBodyText = await page.locator("body").innerText();
        assert.ok(!legacyRealBodyText.includes("真实送达"), "UI must never render 真实送达 from unbacked real_verified flag.");
        assert.ok(!legacyRealBodyText.includes("已返回送达回执"), "UI must replace legacy unbacked receipt summary.");
        assert.equal(
          await page.locator('[data-testid="submit-decision-btn"]').isDisabled(),
          false,
          "Legacy real_verified downgrade must keep local adjudication enabled.",
        );
        await page.unroute(reviewRouteGlob);

        await context.close();
        context = null;
      } finally {
        await server1.close();
      }

      // 10. Post-restart recovery display (needs_inspection) & unblocked local human decision in browser
      const claimStore = new SqliteStateStore({ dbPath: db });
      const claimTime = Date.parse(restartDecision.createdAt) + 1_000;
      const claimed = claimNextDecisionNotification(claimStore, {
        workerId: "browser-crash-worker",
        channels: ["local_outbox"],
        leaseDurationMs: 5_000,
        now: () => claimTime,
      });
      assert.ok(claimed.claimed, "Expected restartTaskId notification to be claimed into sending");
      assert.equal(claimed.claimed.decisionId, restartDecision.decisionId);
      claimStore.close();

      const adapter2 = new LocalMockNotificationAdapter({
        supportedChannels: ["local_outbox"],
        defaultBehavior: { mode: "sent" },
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
          now: () => claimTime + 10_000,
        },
      });
      await server2.notifications.worker.stop({ timeoutMs: 2_000, abortInFlight: true });

      try {
        assert.equal(server2.notifications.startupRecovery.recoveredCount, 1);
        assert.equal(adapter2.recordedRequests.length, 0, "Startup recovery must never invoke adapter.");

        context = await browser.newContext({ viewport: { width: 1440, height: 980 } });
        const page = await context.newPage();
        page.on("pageerror", (error) => runtimeErrors.push(`pageerror: ${error.message}`));
        page.on("console", (message) => {
          if (message.type() === "error" && !message.text().includes("Failed to load resource")) {
            runtimeErrors.push(`console.error: ${message.text()}`);
          }
        });

        const preViewRestartSnapshot = snapshotNotificationsRaw(db);
        await page.goto(`${server2.url}/?task=${encodeURIComponent(restartTaskId)}`, {
          waitUntil: "domcontentloaded",
          timeout: 15_000,
        });
        await page.locator('[data-testid="decision-notification-status"]').waitFor({ timeout: 15_000 });
        assert.equal(
          await page.locator('[data-testid="decision-notification-status-badge"]').innerText(),
          "结果不明 · 待核查",
        );
        assert.equal(
          await page.locator('[data-testid="decision-notification-attempts"]').innerText(),
          "已尝试 1 / 3 次",
        );
        assert.match(
          await page.locator('[data-testid="decision-notification-reason"]').innerText(),
          new RegExp(NOTIFICATION_RECOVERY_ERROR_CODE_LEASE_EXPIRED),
        );
        assert.equal(snapshotNotificationsRaw(db), preViewRestartSnapshot, "Viewing recovered status must be read-only.");
        assert.equal(adapter2.recordedRequests.length, 0);
        await assertNoHorizontalOverflow(page, "needs_inspection_after_restart");

        // Submit local human decision despite needs_inspection notification.
        await page.locator('[data-testid="submit-decision-btn"]').click();
        await page.locator('[data-testid="control-action-feedback"]').waitFor({ timeout: 15_000 });
        assert.match(await page.locator('[data-testid="control-action-feedback"]').innerText(), /裁决已持久化/);
        await page.locator('[data-testid="history-decision-notification"]').waitFor({ timeout: 15_000 });
        assert.match(
          await page.locator('[data-testid="history-decision-notification"]').innerText(),
          /结果不明 · 待核查/,
        );
        assert.equal(adapter2.recordedRequests.length, 0, "Local decision must not re-dispatch needs_inspection notification.");

        assert.deepEqual(runtimeErrors, [], `Unexpected browser runtime errors: ${runtimeErrors.join(" | ")}`);
      } finally {
        if (context !== null) await context.close();
        await server2.close();
      }
    } finally {
      await browser.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
