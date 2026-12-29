import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { BrowserContext, Page } from "playwright";
import { LocalMockNotificationAdapter } from "../src/notifications/index.js";
import { startWorkbenchServer } from "../src/workbench.js";
import { launchBrowser } from "./helpers/browser.js";
import { seedTaskInDb } from "./helpers/seedTask.js";
import {
  captureRepoState,
  createV05ATestWorkspace,
  listBareRemoteBranches,
  seedSupervisedDeliveryTask,
} from "./helpers/v05aDeliveryFixture.js";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..");
const WEB_DIST_DIR = path.join(REPO_ROOT, "web", "dist");

async function assertNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
    innerWidth: window.innerWidth,
  }));
  assert.ok(
    metrics.scrollWidth <= metrics.innerWidth + 1,
    `${label}: horizontal overflow detected (scrollWidth=${String(metrics.scrollWidth)}, innerWidth=${String(metrics.innerWidth)})`,
  );
}

describe("V05-A Workbench Delivery Browser E2E (desktop 1440px & mobile 390px)", () => {
  it("renders delivery panel with zero pre-confirm side effects, edits & rechecks, delivers to temp bare remote, blocks offline drills, and passes 390px layout check", async (t) => {
    const browser = await launchBrowser(t);
    if (browser === null) return;
    const ws = await createV05ATestWorkspace({ withDirtyUserRepo: true, projectName: "V05A 浏览器交付演练项目" });
    const server = await startWorkbenchServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ws.dbPath,
      evidenceBaseDir: ws.evidenceBaseDir,
      webDistDir: WEB_DIST_DIR,
      quiet: true,
      notifications: { adapter: new LocalMockNotificationAdapter({ recordHistory: false }) },
      delivery: {
        mode: "local_bare_test_remote",
        allowedBareRemoteRoot: ws.rootDir,
      },
    });
    let desktopCtx: BrowserContext | null = null;
    let desktopPage: Page | null = null;
    let mobileCtx: BrowserContext | null = null;
    let mobilePage: Page | null = null;
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];

    try {
      const supervised = await seedSupervisedDeliveryTask(ws, { key: "v05a-browser-supervised" });
      const offlineId = await seedTaskInDb("V05A 浏览器离线禁推测试", {
        db: ws.dbPath,
        evidenceDir: ws.evidenceBaseDir,
        projectId: ws.projectId,
        key: "v05a-browser-offline",
        title: "浏览器离线演练任务",
        scenario: "normal",
      });
      const repoBefore = captureRepoState(ws.userRepoDir);

      desktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      desktopPage = await desktopCtx.newPage();
      desktopPage.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });
      desktopPage.on("pageerror", (err) => pageErrors.push(err.message));

      // 1. Open supervised task -> delivery tab.
      await desktopPage.goto(`${server.url}/?task=${encodeURIComponent(supervised.taskId)}`, {
        waitUntil: "domcontentloaded",
        timeout: 15_000,
      });
      await desktopPage.getByRole("tab", { name: "交付摘要与提交建议" }).click();
      const panel = desktopPage.getByTestId("git-delivery-panel");
      await panel.waitFor({ state: "visible", timeout: 10_000 });
      await desktopPage.getByTestId("delivery-repo-card").waitFor({ state: "visible", timeout: 10_000 });

      const panelText = await panel.innerText();
      assert.match(panelText, /V05A 浏览器交付演练项目/);
      assert.match(panelText, /local_bare/);
      assert.match(panelText, new RegExp(ws.baselineSha.slice(0, 12)));
      assert.match(panelText, /src\/greeting\.ts/);
      assert.match(panelText, /仅覆盖 greet 单函数/);
      await assertNoHorizontalOverflow(desktopPage, "桌面端 1440px 交付面板");

      // Zero side effects before confirm!
      assert.equal(listBareRemoteBranches(ws.bareRemoteDir).size, 1);
      assert.equal(await desktopPage.getByTestId("delivery-execute-btn").isDisabled(), true);

      // 2. Edit branch & Chinese commit message -> dirty warning disables execute until re-checked.
      const editedBranch = "soloforge/browser-e2e-delivery";
      const editedMsg = "feat: 浏览器人工确认后交付 greet 中文问候兜底";
      await desktopPage.getByTestId("delivery-branch-input").fill(editedBranch);
      await desktopPage.getByTestId("delivery-message-input").fill(editedMsg);
      await desktopPage.getByTestId("delivery-dirty-warning").waitFor({ state: "visible", timeout: 5_000 });
      assert.equal(await desktopPage.getByTestId("delivery-execute-btn").isDisabled(), true);
      assert.equal(listBareRemoteBranches(ws.bareRemoteDir).size, 1);

      // 3. Click recheck -> still zero side effects, now confirmation checkbox becomes enabled.
      await desktopPage.getByTestId("delivery-recheck-btn").click();
      await desktopPage.getByTestId("delivery-dirty-warning").waitFor({ state: "hidden", timeout: 10_000 });
      assert.equal(listBareRemoteBranches(ws.bareRemoteDir).size, 1);

      // 4. Confirm checkbox & click "提交并推送".
      await desktopPage.getByTestId("delivery-confirm-checkbox").check();
      assert.equal(await desktopPage.getByTestId("delivery-execute-btn").isDisabled(), false);
      await desktopPage.getByTestId("delivery-execute-btn").click();
      await desktopPage.getByTestId("delivery-pushed-banner").waitFor({ state: "visible", timeout: 15_000 });
      const pushedText = await desktopPage.getByTestId("delivery-pushed-banner").innerText();
      assert.match(pushedText, /已完成 Git 交付/);
      assert.match(pushedText, new RegExp(editedBranch));

      // Verify bare remote has the new branch and user dirty repo is untouched.
      const remoteBranches = listBareRemoteBranches(ws.bareRemoteDir);
      assert.equal(remoteBranches.size, 2);
      assert.ok(remoteBranches.has(`refs/heads/${editedBranch}`));
      assert.deepEqual(captureRepoState(ws.userRepoDir), repoBefore);

      // 5. Open offline drill task -> real delivery MUST be strictly disabled.
      await desktopPage.goto(`${server.url}/?task=${encodeURIComponent(offlineId)}`, {
        waitUntil: "domcontentloaded",
        timeout: 15_000,
      });
      await desktopPage.getByRole("tab", { name: "交付摘要与提交建议" }).click();
      await desktopPage.getByTestId("delivery-blockers").waitFor({ state: "visible", timeout: 10_000 });
      const blockerText = await desktopPage.getByTestId("delivery-blockers").innerText();
      assert.match(blockerText, /offline_drill_delivery_forbidden/);
      assert.equal(await desktopPage.getByTestId("delivery-confirm-checkbox").isDisabled(), true);
      assert.equal(await desktopPage.getByTestId("delivery-execute-btn").isDisabled(), true);

      // 6. Narrow-screen 390px layout check on both supervised (pushed) and offline tasks.
      mobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
      mobilePage = await mobileCtx.newPage();
      mobilePage.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });
      mobilePage.on("pageerror", (err) => pageErrors.push(err.message));

      await mobilePage.goto(`${server.url}/?task=${encodeURIComponent(supervised.taskId)}`, {
        waitUntil: "domcontentloaded",
        timeout: 15_000,
      });
      await mobilePage.getByRole("tab", { name: "交付摘要与提交建议" }).click();
      await mobilePage.getByTestId("delivery-pushed-banner").waitFor({ state: "visible", timeout: 10_000 });
      await assertNoHorizontalOverflow(mobilePage, "窄屏 390px 已交付面板");

      await mobilePage.goto(`${server.url}/?task=${encodeURIComponent(offlineId)}`, {
        waitUntil: "domcontentloaded",
        timeout: 15_000,
      });
      await mobilePage.getByRole("tab", { name: "交付摘要与提交建议" }).click();
      await mobilePage.getByTestId("delivery-blockers").waitFor({ state: "visible", timeout: 10_000 });
      await assertNoHorizontalOverflow(mobilePage, "窄屏 390px 离线演练禁推面板");

      assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join(" | ")}`);
      assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join(" | ")}`);
    } finally {
      await mobilePage?.close().catch(() => undefined);
      await mobileCtx?.close().catch(() => undefined);
      await desktopPage?.close().catch(() => undefined);
      await desktopCtx?.close().catch(() => undefined);
      await browser.close().catch(() => undefined);
      await server.close();
      await ws.cleanup();
    }
  });
});
