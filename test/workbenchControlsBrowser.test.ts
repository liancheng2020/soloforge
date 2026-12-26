import { launchBrowser } from "./helpers/browser.js";
import { connectionFactory, git } from "./helpers/workbenchFixture.js";
import { seedTaskInDb as seedTask } from "./helpers/seedTask.js";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { type BrowserContext, type Page } from "playwright";
import { RoleConfigService, type ProjectConfigurationContext } from "../src/roleConfigService.js";
import { RoleConfigStore } from "../src/roleConfigStore.js";
import type { ConnectionView, RoleConfig } from "../src/roleConfigTypes.js";
import { SqliteStateStore } from "../src/stateStore.js";
import { ProjectService, WorkbenchStore, startWorkbenchServer } from "../src/workbench.js";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..");
const SHOTS = path.join(REPO_ROOT, "docs", "screenshots", "v03b3");
const UPDATE_SCREENSHOTS = process.env["UPDATE_SOLOFORGE_SCREENSHOTS"] === "1";


async function takeScreenshot(page: Page, tempDir: string, name: string): Promise<void> {
  const directory = UPDATE_SCREENSHOTS ? SHOTS : path.join(tempDir, "controls-screenshots");
  await mkdir(directory, { recursive: true });
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: path.join(directory, name), fullPage: true });
}

async function createRepo(dir: string, name: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "controls-browser@example.invalid");
  git(dir, "config", "user.name", "Controls Browser Test");
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ name, scripts: { typecheck: "tsc --noEmit", test: "node --test" } }));
  await writeFile(path.join(dir, "README.md"), `# ${name}\n`);
  git(dir, "add", ".");
  git(dir, "commit", "-m", "initial");
  return dir;
}

const connectionPayload = connectionFactory("CTRL_BROWSER", "Controls Browser Gateway");

const seedTaskInDb = seedTask.bind(null, "离线控制浏览器端到端验证任务。");

describe("V03-B3 Workbench Controls Browser E2E", () => {
  it("completes decision -> R2 safe resume, double-confirm cancel, restart recovery, blocked lease, and 390px layout", async (t) => {
    const browser = await launchBrowser(t);
    if (browser === null) return;
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v03b3-browser-"));
    const db = path.join(tmp, "workbench.sqlite");
    const evidenceDir = path.join(tmp, "evidence");
    const repoDir = await createRepo(path.join(tmp, "repo"), "controls-browser-repo");
    let context: BrowserContext | null = null;
    try {
      const projectStore = new WorkbenchStore(db);
      const projectService = new ProjectService(projectStore);
      const project = await projectService.create({ path: repoDir, name: "Controls Browser Repo" });
      const roleStore = new RoleConfigStore(db);
      const roleConfigService = new RoleConfigService(roleStore, {
        getProject: (id): ProjectConfigurationContext | null => {
          const item = projectStore.get(id);
          return item === null ? null : { id: item.id, name: item.name, hardLimits: item.hardLimits };
        },
        listProjects: () => projectStore.list().map((item) => ({ id: item.id, name: item.name })),
      });
      const designer = roleConfigService.createConnection(connectionPayload("Browser Ctrl Designer", "openai"));
      const developer = roleConfigService.createConnection(connectionPayload("Browser Ctrl Developer", "gateway"));
      const tester = roleConfigService.createConnection(connectionPayload("Browser Ctrl Tester", "deepseek"));
      const reviewer = roleConfigService.createConnection(connectionPayload("Browser Ctrl Reviewer", "openai"));
      const role = (
        toolKind: RoleConfig["toolKind"],
        connection: ConnectionView,
        requestedModel: string,
        family: string,
        permissionMode: RoleConfig["permissionMode"],
        allowedTools: string[],
        maxLaunches = 3,
      ): RoleConfig => ({
        toolKind,
        connectionId: connection.id,
        connectionVersion: connection.configVersion,
        requestedModel,
        expectedModelFamily: family,
        strictModelVerification: true,
        timeoutMs: 60_000,
        maxLaunches,
        permissionMode,
        allowedTools,
      });
      const template = roleConfigService.createTemplate({
        name: "Browser Controls Template",
        description: "V03-B3 browser fixture",
        independencePolicy: "independent_session",
        roles: {
          designer: role("codex_cli", designer, "gpt-b3-designer", "openai", "plan", ["Read"], 3),
          developer: role("claude_code_cli", developer, "gemini-b3-developer", "gemini", "acceptEdits", ["Read", "Edit"], 4),
          tester: role("codex_cli", tester, "deepseek-b3-tester", "deepseek", "plan", ["Read"], 3),
          reviewer: role("codex_cli", reviewer, "gpt-b3-reviewer", "openai", "plan", ["Read"], 3),
        },
      });
      roleConfigService.saveProjectBinding(project.id, { templateId: template.id, templateVersion: template.configVersion });
      roleStore.close();
      projectStore.close();

      const ambiguityTaskId = await seedTaskInDb({
        db,
        evidenceDir,
        projectId: project.id,
        key: "ctrl-browser-ambiguity-01",
        title: "浏览器歧义裁决与 R2 安全恢复",
        scenario: "human_ambiguity_review",
      });
      const cancelTaskId = await seedTaskInDb({
        db,
        evidenceDir,
        projectId: project.id,
        key: "ctrl-browser-cancel-02",
        title: "浏览器二次确认取消任务",
        scenario: "human_ambiguity",
      });
      const blockedLeaseTaskId = await seedTaskInDb({
        db,
        evidenceDir,
        projectId: project.id,
        key: "ctrl-browser-blocked-03",
        title: "租约异常阻断恢复",
        scenario: "normal",
        maxStagesToExecute: 1,
      });
      const restartTaskId = await seedTaskInDb({
        db,
        evidenceDir,
        projectId: project.id,
        key: "ctrl-browser-restart-04",
        title: "服务重启后手动安全恢复",
        scenario: "normal",
        maxStagesToExecute: 2,
      });

      // Simulate stale dead active lease on blockedLeaseTaskId
      const leaseStore = new SqliteStateStore({ dbPath: db });
      let decisionDeadline: number;
      try {
        const pending = leaseStore.listV02CDecisions(cancelTaskId).find((item) => item.status === "pending");
        assert.ok(pending);
        decisionDeadline = Date.parse(pending.expiresAt);
        const acquired = leaseStore.acquireWorkspaceLease({
          workspaceKey: `v03b1-offline-${blockedLeaseTaskId}`,
          taskId: blockedLeaseTaskId,
          holderPid: 999_999_993,
          reason: "Simulated dead writer process",
        });
        assert.equal(acquired.acquired, true);
      } finally {
        leaseStore.close();
      }

      const runtimeErrors: string[] = [];
      const server = await startWorkbenchServer({
        port: 0,
        dbPath: db,
        evidenceBaseDir: evidenceDir,
        webDistDir: path.join(REPO_ROOT, "web", "dist"),
        quiet: true,
      });
      try {
        context = await browser.newContext({ viewport: { width: 1440, height: 980 } });
        const page = await context.newPage();
        page.on("pageerror", (error) => runtimeErrors.push(error.message));
        page.on("console", (message) => {
          if (message.type() === "error" && !message.text().includes("Failed to load resource")) {
            runtimeErrors.push(message.text());
          }
        });

        // 1. Ambiguity task: inspect pending decision -> submit url_only -> safe resume -> R2 ready_for_delivery
        await page.goto(`${server.url}/?task=${encodeURIComponent(ambiguityTaskId)}`, { waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.locator('[data-testid="pending-decision-card"]').waitFor({ timeout: 15_000 });
        const pendingText = await page.locator('[data-testid="pending-decision-card"]').innerText();
        assert.match(pendingText, /推荐/);
        assert.match(pendingText, /变更需求版本/);
        assert.equal(await page.locator('[data-testid="resume-task-btn"]').isDisabled(), true);
        await takeScreenshot(page, tmp, "desktop-pending-decision.png");

        const choices = page.getByRole("radio");
        await choices.first().focus();
        await page.keyboard.press("ArrowDown");
        assert.equal(await choices.nth(1).isChecked(), true);
        await page.keyboard.press("ArrowUp");
        assert.equal(await choices.first().isChecked(), true);
        for (const width of [1440, 390]) {
          await page.setViewportSize({ width, height: width === 390 ? 844 : 980 });
          const overflow = await page.locator(".pending-decision .option-card").evaluateAll((cards) =>
            cards.map((card) => card.scrollWidth - card.clientWidth),
          );
          assert.ok(overflow.length >= 2 && overflow.every((px) => px <= 1), `裁决选项溢出 (${width}px): ${overflow}`);
        }
        await takeScreenshot(page, tmp, "mobile-390-pending-decision.png");
        await page.setViewportSize({ width: 1440, height: 980 });

        await page.locator('[data-testid="submit-decision-btn"]').click();
        await page.locator('[data-testid="control-action-feedback"]').waitFor({ timeout: 15_000 });
        await page.waitForFunction(() => {
          const btn = document.querySelector('[data-testid="resume-task-btn"]') as HTMLButtonElement | null;
          return btn !== null && !btn.disabled;
        }, undefined, { timeout: 15_000 });

        await page.locator('[data-testid="resume-task-btn"]').click();
        await page.waitForFunction(
          () => document.querySelector(".task-detail")?.textContent?.includes("✓ 离线可交付") ?? false,
          undefined,
          { timeout: 20_000 },
        );
        const detailAfterResume = await page.locator(".task-detail").innerText();
        assert.match(detailAfterResume, /R2/);
        assert.match(detailAfterResume, /真实交付: false/);
        assert.match(await page.locator('[data-testid="decision-history-list"]').innerText(), /已裁决/);

        // 2. Let the decision expire in the open tab, then cancel via double confirmation.
        await page.clock.install({ time: decisionDeadline - 60_000 });
        await page.clock.pauseAt(decisionDeadline - 1_000);
        await page.goto(`${server.url}/?task=${encodeURIComponent(cancelTaskId)}`, { waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.locator('[data-testid="pending-decision-card"]').waitFor({ timeout: 15_000 });
        await page.clock.runFor(1_000);
        await page.locator('[data-testid="expired-decision-alert"]').waitFor({ timeout: 3_000 });
        assert.equal(await page.locator('[data-testid="submit-decision-btn"]').count(), 0);
        await page.clock.resume();
        await takeScreenshot(page, tmp, "desktop-expired-decision.png");
        await page.locator('[data-testid="open-cancel-confirm-btn"]').click();
        await page.locator('[data-testid="cancel-confirm-panel"]').waitFor({ timeout: 10_000 });
        await page.locator('[data-testid="cancel-reason-input"]').fill("浏览器双确认取消演练");
        await page.locator('[data-testid="confirm-cancel-btn"]').click();
        // The help text also contains “已取消” before the request completes.
        await page.getByTestId("control-action-feedback").filter({ hasText: "任务取消已确认" }).waitFor({ timeout: 15_000 });
        await page.getByTestId("cancel-control-section").getByText("已取消", { exact: true }).waitFor({ timeout: 15_000 });
        assert.equal(await page.locator('[data-testid="resume-task-btn"]').isDisabled(), true);
        assert.equal(await page.locator('[data-testid="open-cancel-confirm-btn"]').isDisabled(), true);

        // 3. Lease anomaly displays blockers and disables resume
        await page.goto(`${server.url}/?task=${encodeURIComponent(blockedLeaseTaskId)}`, { waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.locator('[data-testid="recovery-blockers"]').waitFor({ timeout: 15_000 });
        assert.equal(await page.locator('[data-testid="resume-task-btn"]').isDisabled(), true);
        assert.match(await page.locator('[data-testid="recovery-verdict-chip"]').innerText(), /待核查/);

        // 4. Narrow 390px viewport layout check with control panel visible
        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto(`${server.url}/?task=${encodeURIComponent(restartTaskId)}`, { waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.locator('[data-testid="task-control-panel"]').waitFor({ timeout: 15_000 });
        await page.locator('[data-testid="open-cancel-confirm-btn"]').click();
        await page.locator('[data-testid="cancel-confirm-panel"]').waitFor({ timeout: 10_000 });
        await takeScreenshot(page, tmp, "mobile-390-controls.png");
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        assert.ok(overflow <= 1, `390px 窄屏出现横向溢出：${String(overflow)}px`);
        await page.locator('[data-testid="abort-cancel-btn"]').click();

        await context.close();
        context = null;
      } finally {
        await server.close();
      }

      // 5. Simulated service restart: reload does not auto-resume; explicit button completes task
      const server2 = await startWorkbenchServer({
        port: 0,
        dbPath: db,
        evidenceBaseDir: evidenceDir,
        webDistDir: path.join(REPO_ROOT, "web", "dist"),
        quiet: true,
      });
      try {
        context = await browser.newContext({ viewport: { width: 1440, height: 980 } });
        const page = await context.newPage();
        page.on("pageerror", (error) => runtimeErrors.push(error.message));
        page.on("console", (message) => {
          if (message.type() === "error" && !message.text().includes("Failed to load resource")) {
            runtimeErrors.push(message.text());
          }
        });
        await page.goto(`${server2.url}/?task=${encodeURIComponent(restartTaskId)}`, { waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.locator('[data-testid="task-control-panel"]').waitFor({ timeout: 15_000 });
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.locator('[data-testid="task-control-panel"]').waitFor({ timeout: 15_000 });
        const textAfterReload = await page.locator(".task-detail").innerText();
        assert.match(textAfterReload, /重启恢复提示/);
        assert.match(textAfterReload, /节点 2\//);
        assert.equal(await page.locator('[data-testid="resume-task-btn"]').isDisabled(), false);

        await page.locator('[data-testid="resume-task-btn"]').click();
        await page.waitForFunction(
          () => document.querySelector(".task-detail")?.textContent?.includes("✓ 离线可交付") ?? false,
          undefined,
          { timeout: 20_000 },
        );
        await takeScreenshot(page, tmp, "desktop-restart-resumed.png");
        assert.deepEqual(runtimeErrors, []);
      } finally {
        if (context !== null) { await context.close(); context = null; }
        await server2.close();
      }
    } finally {
      if (context !== null) await context.close();
      await browser.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
