import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { BrowserContext, Page } from "playwright";
import {
  buildDeliveryReceiptRecord, confirmFeishuNotificationRealDelivery, FeishuConfigError,
  DecisionNotificationSenderWorker, getDecisionNotificationByDecision, LocalFeishuSimulatorServer,
  saveFeishuNotificationBinding, type FeishuNotificationDispatchPolicy,
} from "../../src/notifications/index.js";
import { RoleConfigService, type ProjectConfigurationContext } from "../../src/config/roleConfigService.js";
import { RoleConfigStore } from "../../src/config/roleConfigStore.js";
import type { ConnectionView, RoleConfig } from "../../src/config/roleConfigTypes.js";
import { SqliteStateStore } from "../../src/storage/stateStore.js";
import { ProjectService, WorkbenchStore, startWorkbenchServer } from "../../src/workbench/server.js";
import { launchBrowser } from "../helpers/browser.js";
import { acceptOfflineDelivery, offlineDeliveryPolicy } from "../helpers/feishuDelivery.js";
import { seedTaskInDb as seedTask } from "../helpers/seedTask.js";
import { connectionFactory, git } from "../helpers/workbenchFixture.js";

const TEST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..");
const WEB_DIST_DIR = path.join(REPO_ROOT, "web", "dist");

const BROWSER_APP_ID = "cli_browser_feishu_55667788";
const BROWSER_APP_SECRET = "FAKE_SECRET_BROWSER_FEISHU_NEVER_VISIBLE_9900";
const BROWSER_ENV: Readonly<Record<string, string | undefined>> = {
  SOLOFORGE_FEISHU_APP_ID: BROWSER_APP_ID,
  SOLOFORGE_FEISHU_APP_SECRET: BROWSER_APP_SECRET,
};
const SIM_POLICY: FeishuNotificationDispatchPolicy = {
  transportMode: "local_simulator",
  realDeliveryAuthorization: null,
};

const connectionPayload = connectionFactory("FEISHU_BROWSER", "Feishu Browser Gateway");
const seedTaskInDb = seedTask.bind(null, "V04-B3 飞书工作台配置与发送状态浏览器端到端回归任务。");

async function createGitRepo(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "feishu-browser@example.invalid");
  git(dir, "config", "user.name", "Feishu Browser Test");
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "feishu-browser-repo", scripts: { test: "node --test" } }));
  git(dir, "add", ".");
  git(dir, "commit", "-m", "initial");
  return dir;
}

async function setupProjectAndRoles(dbPath: string, repoDir: string): Promise<string> {
  const projectStore = new WorkbenchStore(dbPath);
  const projectService = new ProjectService(projectStore);
  const project = await projectService.create({ path: repoDir, name: "Feishu Browser Repo" });
  const roleStore = new RoleConfigStore(dbPath);
  const roleConfigService = new RoleConfigService(roleStore, {
    getProject: (id): ProjectConfigurationContext | null => {
      const item = projectStore.get(id);
      return item === null ? null : { id: item.id, name: item.name, hardLimits: item.hardLimits };
    },
    listProjects: () => projectStore.list().map((item) => ({ id: item.id, name: item.name })),
  });
  const designer = roleConfigService.createConnection(connectionPayload("Feishu Browser Designer", "openai"));
  const developer = roleConfigService.createConnection(connectionPayload("Feishu Browser Developer", "gateway"));
  const tester = roleConfigService.createConnection(connectionPayload("Feishu Browser Tester", "deepseek"));
  const reviewer = roleConfigService.createConnection(connectionPayload("Feishu Browser Reviewer", "openai"));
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
    name: "Feishu Browser Template",
    description: "V04-B3 browser fixture",
    independencePolicy: "independent_session",
    roles: {
      designer: role("codex_cli", designer, "gpt-fb-designer", "openai", "plan", ["Read"]),
      developer: role("claude_code_cli", developer, "gemini-fb-dev", "gemini", "acceptEdits", ["Read", "Edit"]),
      tester: role("codex_cli", tester, "deepseek-fb-tester", "deepseek", "plan", ["Read"]),
      reviewer: role("codex_cli", reviewer, "gpt-fb-reviewer", "openai", "plan", ["Read"]),
    },
  });
  roleConfigService.saveProjectBinding(project.id, { templateId: template.id, templateVersion: template.configVersion });
  roleStore.close();
  projectStore.close();
  return project.id;
}

async function assertNoHorizontalOverflow(page: Page, selector: string, label: string): Promise<void> {
  for (const width of [1440, 390] as const) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 980 });
    const metrics = await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      return {
        docOverflow: document.documentElement.scrollWidth - window.innerWidth,
        elOverflow: el ? el.scrollWidth - el.clientWidth : null,
      };
    }, selector);
    assert.ok(metrics.docOverflow <= 1, `${label} 页面在 ${String(width)}px 横向溢出: ${String(metrics.docOverflow)}`);
    assert.ok(
      metrics.elOverflow !== null && metrics.elOverflow <= 1,
      `${label} 面板在 ${String(width)}px 横向溢出: ${String(metrics.elOverflow)}`,
    );
  }
  await page.setViewportSize({ width: 1440, height: 980 });
}

describe("V04-B3 Workbench browser regression: Feishu config/preflight and delivery feedback states", () => {
  it("renders project Feishu binding form, offline preflight, conflict recovery, revocation, zero secret leak, local arrival confirmation, and all 4 delivery feedback states", async (t) => {
    const browser = await launchBrowser(t);
    if (browser === null) return;

    const tempDir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04b3-browser-"));
    const dbPath = path.join(tempDir, "workbench.sqlite");
    const evidenceDir = path.join(tempDir, "tasks");
    const repoDir = await createGitRepo(path.join(tempDir, "repo"));
    const simulator = new LocalFeishuSimulatorServer({
      expectedAppId: BROWSER_APP_ID,
      expectedAppSecret: BROWSER_APP_SECRET,
    });
    const simUrl = await simulator.start();

    let context: BrowserContext | null = null;
    const projectId = await setupProjectAndRoles(dbPath, repoDir);
    const handle = await startWorkbenchServer({
      port: 0,
      dbPath,
      evidenceBaseDir: evidenceDir,
      webDistDir: WEB_DIST_DIR,
      quiet: true,
      notifications: {
        feishu: { transportMode: "local_simulator", apiBaseUrl: simUrl, env: BROWSER_ENV },
        pollIntervalMs: 50,
      },
    });

    const expectedHttpErrorStatuses: number[] = [];
    const observedExpectedHttpErrorStatuses: number[] = [];
    const unexpectedHttpErrors: string[] = [];
    const unexpectedConsoleErrors: string[] = [];
    const pageErrors: string[] = [];
    const capturedResponses: string[] = [];

    try {
      context = await browser.newContext({ viewport: { width: 1440, height: 980 } });
      const page = await context.newPage();
      page.on("console", (msg) => {
        if (msg.type() !== "error") return;
        const text = msg.text();
        const match = /status of (400|409)\b/.exec(text);
        if (match !== null) {
          const status = Number(match[1]);
          const idx = expectedHttpErrorStatuses.indexOf(status);
          if (idx >= 0) {
            expectedHttpErrorStatuses.splice(idx, 1);
            return;
          }
        }
        unexpectedConsoleErrors.push(text);
      });
      page.on("pageerror", (err) => pageErrors.push(err.message));
      page.on("response", async (res) => {
        const url = res.url();
        const status = res.status();
        if (url.includes("/api/projects/") && url.includes("feishu-notification")) {
          if (status === 400 || status === 409) {
            observedExpectedHttpErrorStatuses.push(status);
          } else if (status >= 400) {
            unexpectedHttpErrors.push(`${String(status)} ${url}`);
          }
          try {
            capturedResponses.push(await res.text());
          } catch {
            // ignore closed body
          }
        } else if (url.includes("/api/") && status >= 400) {
          unexpectedHttpErrors.push(`${String(status)} ${url}`);
        }
      });

      await page.goto(handle.url, { waitUntil: "networkidle" });
      await page.getByRole("button", { name: "项目", exact: true }).click();
      const feishuSection = page.getByTestId("project-feishu-settings");
      await feishuSection.waitFor({ state: "visible" });

      // 1. Initial empty state: 未配置 + 真实送达未验证
      await page.getByTestId("feishu-preflight-status").waitFor({ state: "visible" });
      assert.equal((await page.getByTestId("feishu-preflight-status").textContent())?.trim(), "未配置");
      assert.equal((await page.getByTestId("feishu-real-delivery-badge").textContent())?.trim(), "真实送达未验证");

      // 2. Invalid input (plaintext secret in env var field) -> exact 400 error banner shown
      expectedHttpErrorStatuses.push(400);
      await page.getByTestId("feishu-chat-id-input").fill("oc_browser_chat_0001");
      await page.getByTestId("feishu-recipient-id-input").fill("ou_browser_user_0001");
      await page.getByTestId("feishu-appsecret-env-input").fill(BROWSER_APP_SECRET);
      const [badSaveResp] = await Promise.all([
        page.waitForResponse(
          (res) => res.url().includes("/feishu-notification") && res.request().method() === "PUT",
        ),
        page.getByTestId("feishu-save-btn").click(),
      ]);
      assert.equal(badSaveResp.status(), 400);
      await page.getByTestId("feishu-error").waitFor({ state: "visible" });
      assert.ok(!(await page.getByTestId("feishu-error").textContent())?.includes(BROWSER_APP_SECRET));

      // 3. Valid env var names -> save default disabled -> 离线预检通过 + 默认关闭（v1）
      await page.getByTestId("feishu-display-name-input").fill("前端回归负责人");
      await page.getByTestId("feishu-appid-env-input").fill("SOLOFORGE_FEISHU_APP_ID");
      await page.getByTestId("feishu-appsecret-env-input").fill("SOLOFORGE_FEISHU_APP_SECRET");
      await page.getByTestId("feishu-save-btn").click();
      await page.getByTestId("feishu-notice").waitFor({ state: "visible" });
      assert.equal((await page.getByTestId("feishu-preflight-status").textContent())?.trim(), "离线预检通过");
      assert.equal((await page.getByTestId("feishu-binding-status").textContent())?.trim(), "默认关闭（v1）");
      assert.equal((await page.getByTestId("feishu-real-delivery-badge").textContent())?.trim(), "真实送达未验证");

      // Desktop + 390px narrow layout check on Feishu config panel
      await assertNoHorizontalOverflow(page, '[data-testid="project-feishu-settings"]', "飞书绑定设置");

      // 4. Draft preflight with missing env var -> 凭据缺失 without mutating saved binding
      await page.getByTestId("feishu-appid-env-input").fill("FEISHU_MISSING_TEST_APP_ID");
      await page.getByTestId("feishu-preflight-draft-btn").click();
      await page.getByTestId("feishu-notice").waitFor({ state: "visible" });
      assert.equal((await page.getByTestId("feishu-preflight-status").textContent())?.trim(), "凭据缺失");

      // 5. Restore valid env var and trigger exact 409 optimistic version conflict recovery
      await page.getByTestId("feishu-appid-env-input").fill("SOLOFORGE_FEISHU_APP_ID");
      const conflictStore = new SqliteStateStore({ dbPath });
      saveFeishuNotificationBinding(conflictStore, {
        projectId,
        targetChatId: "oc_browser_chat_0001",
        recipientIdType: "open_id",
        recipientId: "ou_browser_user_0001",
        recipientDisplayName: "后端并发更新",
        credentialRef: {
          kind: "env",
          appIdEnvVar: "SOLOFORGE_FEISHU_APP_ID",
          appSecretEnvVar: "SOLOFORGE_FEISHU_APP_SECRET",
        },
        enabled: true,
        expectedBindingVersion: 1,
      });
      conflictStore.close();

      expectedHttpErrorStatuses.push(409);
      const [conflictResp] = await Promise.all([
        page.waitForResponse(
          (res) => res.url().includes("/feishu-notification") && res.request().method() === "PUT",
        ),
        page.getByTestId("feishu-save-btn").click(),
      ]);
      assert.equal(conflictResp.status(), 409);
      await page.getByTestId("feishu-error").waitFor({ state: "visible" });
      await page.getByRole("button", { name: "重新载入最新绑定" }).click();
      await page.waitForFunction(() => {
        const el = document.querySelector('[data-testid="feishu-binding-status"]');
        return el?.textContent?.includes("已启用（v2）") === true;
      });

      // 6. Revoke binding -> 已撤销（v3） + 配置无效
      await page.getByTestId("feishu-revoke-btn").click();
      await page.waitForFunction(() => {
        const el = document.querySelector('[data-testid="feishu-binding-status"]');
        return el?.textContent?.includes("已撤销（v3）") === true;
      });
      assert.equal((await page.getByTestId("feishu-preflight-status").textContent())?.trim(), "配置无效");

      // Verify ZERO secret values appeared anywhere in DOM or network responses
      const domText = await page.evaluate(() => document.body.innerText);
      assert.equal(domText.includes(BROWSER_APP_ID), false);
      assert.equal(domText.includes(BROWSER_APP_SECRET), false);
      for (const resp of capturedResponses) {
        assert.equal(resp.includes(BROWSER_APP_ID), false);
        assert.equal(resp.includes(BROWSER_APP_SECRET), false);
      }

      // 7. Re-enable binding -> seed task -> verify all 4 delivery feedback states & UI arrival confirmation
      const seedStore = new SqliteStateStore({ dbPath });
      const binding = saveFeishuNotificationBinding(seedStore, {
        projectId,
        targetChatId: "oc_browser_chat_0001",
        recipientIdType: "open_id",
        recipientId: "ou_browser_user_0001",
        recipientDisplayName: "前端回归负责人",
        credentialRef: {
          kind: "env",
          appIdEnvVar: "SOLOFORGE_FEISHU_APP_ID",
          appSecretEnvVar: "SOLOFORGE_FEISHU_APP_SECRET",
        },
        enabled: true,
        expectedBindingVersion: 3,
      });
      seedStore.close();

      const taskId = await seedTaskInDb({
        db: dbPath,
        evidenceDir,
        projectId,
        key: "v04b3-browser-states",
        title: "飞书四种发送反馈状态回归",
        scenario: "human_ambiguity",
        feishuDispatchPolicy: SIM_POLICY,
      });

      // Wait for background worker to deliver via LocalFeishuSimulatorServer -> simulated_mock
      const waitDeadline = Date.now() + 5_000;
      while (simulator.recordedMessages.length === 0 && Date.now() < waitDeadline) {
        await page.waitForTimeout(50);
      }
      assert.ok(simulator.recordedMessages.length >= 1, "worker should deliver via local Feishu simulator");
      await page.reload({ waitUntil: "networkidle" });
      await page.getByRole("button", { name: "任务", exact: true }).click();
      await page.getByRole("button", { name: /飞书四种发送反馈状态回归/ }).click();
      await page.getByTestId("decision-notification-status").waitFor({ state: "visible" });

      // 7a. simulated_mock (confirm-feishu-delivery-box MUST NOT be shown for simulated mock)
      assert.equal(
        (await page.getByTestId("decision-notification-status-badge").textContent())?.trim(),
        "已发送（模拟发送）",
      );
      assert.equal(
        (await page.getByTestId("decision-notification-delivery-badge").textContent())?.trim(),
        "模拟发送（本地替身，非真实送达）",
      );
      assert.equal(await page.getByTestId("confirm-feishu-delivery-box").count(), 0);

      // A structurally correct real receipt on a simulator row must never enable confirmation.
      assert.equal((await handle.notifications.worker.stop()).stopped, true);
      const st = new SqliteStateStore({ dbPath });
      t.after(() => { if (!st.isClosed()) st.close(); });
      const simulatedDecision = st.listV02CDecisions(taskId)[0]!;
      const notif = getDecisionNotificationByDecision(st, simulatedDecision.decisionId)!;
      const acceptedAt = notif.sentAt!;
      const apiReceipt = buildDeliveryReceiptRecord({
        notificationId: notif.notificationId,
        decisionId: notif.decisionId,
        kind: "api_accepted",
        transportMode: "authorized_real",
        deliverySource: "real",
        simulated: false,
        externalMessageId: "om_browser_api_accepted_01",
        bindingId: notif.targetBinding?.bindingId ?? null,
        bindingVersion: notif.targetBinding?.bindingVersion ?? null,
        acceptedAt,
        verifiedAt: null,
        verifiedBy: null,
      });
      st.runInTransactionWithConnection((db) => {
        db.prepare(
          `UPDATE decision_notifications
           SET status = 'sent', external_message_id = 'om_browser_api_accepted_01', sent_at = ?, delivery_receipt_json = ?, updated_at = ?
           WHERE notification_id = ?`,
        ).run(acceptedAt, JSON.stringify(apiReceipt), acceptedAt, notif.notificationId);
      });
      assert.throws(() => confirmFeishuNotificationRealDelivery(st, {
        notificationId: notif.notificationId, taskId, decisionId: simulatedDecision.decisionId,
        expectedReceiptDigest: apiReceipt.receiptDigest, verifiedBy: "owner_verified",
      }), (err: unknown) => err instanceof FeishuConfigError && err.code === "notification_corrupted");

      // 7b. A separate, authorized task must reach API acceptance through the Worker.
      const policy = offlineDeliveryPolicy(binding);
      const acceptedTaskId = await seedTaskInDb({
        db: dbPath, evidenceDir, projectId, key: "browser-api", title: "飞书本人送达确认",
        scenario: "human_ambiguity", feishuDispatchPolicy: policy,
      });
      await acceptOfflineDelivery(t, st, policy, BROWSER_ENV);
      const dec = st.listV02CDecisions(acceptedTaskId)[0]!;
      const openTask = async (id: string): Promise<void> => {
        const url = new URL(page.url());
        url.searchParams.set("task", id);
        await page.goto(url.href, { waitUntil: "networkidle" });
        await page.getByTestId("decision-notification-status").waitFor({ state: "visible" });
      };
      await openTask(acceptedTaskId);
      assert.equal(
        (await page.getByTestId("decision-notification-status-badge").textContent())?.trim(),
        "已发送（接口已受理）",
      );
      assert.equal(
        (await page.getByTestId("decision-notification-delivery-badge").textContent())?.trim(),
        "接口已受理（真实送达未核实）",
      );
      await page.getByTestId("confirm-feishu-delivery-box").waitFor({ state: "visible" });
      await assertNoHorizontalOverflow(page, '[data-testid="decision-notification-status"]', "接口受理与确认框");

      // 7c. Trigger local arrival confirmation from UI -> transitions to real_verified WITHOUT resolving decision
      const verifier = page.getByRole("textbox", { name: "飞书送达确认人标识" });
      await verifier.fill(" ");
      assert.equal(await page.getByTestId("confirm-delivery-btn").isDisabled(), true);
      await verifier.fill("owner_verified");
      const confirmation = page.waitForResponse(res =>
        res.request().method() === "POST" && res.url().endsWith(`/decisions/${dec.decisionId}/notification/confirm-delivery`),
      );
      await page.getByTestId("confirm-delivery-btn").press("Enter");
      assert.equal((await confirmation).status(), 200);
      await page.waitForFunction(() => {
        const badge = document.querySelector('[data-testid="decision-notification-status-badge"]');
        return badge?.textContent?.trim() === "已发送（真实送达）";
      });
      assert.equal(
        (await page.getByTestId("decision-notification-delivery-badge").textContent())?.trim(),
        "真实送达（已核实本人收到）",
      );
      assert.ok((await page.getByTestId("decision-notification-verified-meta").textContent())?.includes("owner_verified"));
      assert.equal(await page.getByTestId("confirm-feishu-delivery-box").count(), 0);
      assert.equal(await page.getByTestId("review-refresh-error").count(), 0);
      await assertNoHorizontalOverflow(page, '[data-testid="decision-notification-status"]', "本人确认后");
      // Local decision must remain pending after arrival confirmation
      assert.equal(st.getV02CDecision(dec.decisionId)?.status, "pending");

      // 7d. needs_inspection (and local adjudication button remains enabled after selecting an option!)
      const ambiguousTaskId = await seedTaskInDb({
        db: dbPath, evidenceDir, projectId, key: "browser-unknown", title: "飞书结果待核查",
        scenario: "human_ambiguity", feishuDispatchPolicy: SIM_POLICY,
      });
      simulator.enqueueBehavior({ mode: "drop_socket" });
      const cycle = await new DecisionNotificationSenderWorker({
        store: st, adapter: handle.notifications.adapter, feishuDispatchPolicy: SIM_POLICY,
      }).runOnce();
      assert.equal(cycle.needsInspectionCount, 1);
      st.close();
      await openTask(ambiguousTaskId);
      assert.equal(
        (await page.getByTestId("decision-notification-status-badge").textContent())?.trim(),
        "结果不明 · 待核查",
      );
      await assertNoHorizontalOverflow(page, '[data-testid="decision-notification-status"]', "通知状态卡片");
      await page.locator('[data-testid^="decision-option-"]').first().click();
      const submitDecisionBtn = page.getByTestId("submit-decision-btn");
      assert.equal((await submitDecisionBtn.textContent())?.trim(), "确认提交裁决");
      assert.equal(await submitDecisionBtn.isEnabled(), true, "通知待核查不得禁用本地人工裁决");

      assert.deepEqual(observedExpectedHttpErrorStatuses, [400, 409]);
      assert.deepEqual(unexpectedHttpErrors, [], `Unexpected HTTP errors: ${unexpectedHttpErrors.join("; ")}`);
      assert.deepEqual(unexpectedConsoleErrors, [], `Unexpected console errors: ${unexpectedConsoleErrors.join("; ")}`);
      assert.deepEqual(pageErrors, [], `Page errors observed: ${pageErrors.join("; ")}`);
    } finally {
      await context?.close();
      await browser.close();
      await handle.close();
      await simulator.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
