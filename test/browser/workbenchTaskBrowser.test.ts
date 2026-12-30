import { screenshotWriter, launchBrowser } from "../helpers/browser.js";
import { git } from "../helpers/workbenchFixture.js";
import { seedTaskInDb } from "../helpers/seedTask.js";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { type BrowserContext } from "playwright";
import { RoleConfigService, type ProjectConfigurationContext } from "../../src/config/roleConfigService.js";
import { RoleConfigStore } from "../../src/config/roleConfigStore.js";
import type { ConnectionView, RoleConfig } from "../../src/config/roleConfigTypes.js";
import {
  ProjectService, WorkbenchStore, startWorkbenchServer, type WorkbenchServerHandle,
} from "../../src/workbench/server.js";

const TEST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..");
const SHOTS = path.join(REPO_ROOT, "docs", "screenshots", "v03b1");
const UPDATE_SCREENSHOTS = process.env["UPDATE_SOLOFORGE_SCREENSHOTS"] === "1";

const takeScreenshot = screenshotWriter(UPDATE_SCREENSHOTS ? SHOTS : null, "task-screenshots", true);
async function createRepo(dir: string, name: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "task-browser@example.invalid");
  git(dir, "config", "user.name", "Task Browser Test");
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ name, scripts: { typecheck: "tsc --noEmit", test: "node --test" } }));
  await writeFile(path.join(dir, "README.md"), `# ${name}\n`);
  git(dir, "add", ".");
  git(dir, "commit", "-m", "initial");
  return dir;
}
function connectionPayload(name: string, kind: "openai" | "gateway" | "deepseek"): Record<string, unknown> {
  if (kind === "openai") return {
    name, provider: "openai_direct", protocol: "openai_responses_compatible", authType: "account_session_home_env",
    sessionHomeEnvVar: `SOLOFORGE_${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_HOME`,
    billingMode: "subscription_quota", viaGateway: false, declaredUpstream: "OpenAI (ChatGPT Subscription)",
  };
  if (kind === "gateway") return {
    name, provider: "gemini_via_compatible_gateway", protocol: "anthropic_messages_compatible",
    baseUrlEnvVar: "SOLOFORGE_TASK_BROWSER_GEMINI_URL", authType: "auth_token_env", credentialEnvVar: "SOLOFORGE_TASK_BROWSER_GEMINI_TOKEN",
    billingMode: "gateway_billed", viaGateway: true, gatewayName: "Task Browser Gateway", declaredUpstream: "gemini-api",
  };
  return {
    name, provider: "deepseek_official", protocol: "openai_responses_compatible", baseUrlEnvVar: "SOLOFORGE_TASK_BROWSER_DEEPSEEK_URL",
    authType: "api_key_env", credentialEnvVar: "SOLOFORGE_TASK_BROWSER_DEEPSEEK_KEY", billingMode: "api_pay_as_you_go",
    viaGateway: false, declaredUpstream: "DeepSeek Official",
  };
}
function seedConfiguration(service: RoleConfigService): void {
  const designer = service.createConnection(connectionPayload("Browser Task Designer", "openai"));
  const developer = service.createConnection(connectionPayload("Browser Task Developer", "gateway"));
  const tester = service.createConnection(connectionPayload("Browser Task Tester", "deepseek"));
  const reviewer = service.createConnection(connectionPayload("Browser Task Reviewer", "openai"));
  const role = (toolKind: RoleConfig["toolKind"], connection: ConnectionView, requestedModel: string, family: string, permissionMode: RoleConfig["permissionMode"], allowedTools: string[], maxLaunches = 1): RoleConfig => ({
    toolKind, connectionId: connection.id, connectionVersion: connection.configVersion, requestedModel, expectedModelFamily: family,
    strictModelVerification: true, timeoutMs: 60_000, maxLaunches, permissionMode, allowedTools,
  });
  service.createTemplate({
    name: "Browser Offline Task Template", description: "V03-B1 browser fixture", independencePolicy: "independent_session",
    roles: {
      designer: role("codex_cli", designer, "gpt-browser-designer", "openai", "plan", ["Read"]),
      developer: role("claude_code_cli", developer, "gemini-browser-developer", "gemini", "acceptEdits", ["Read", "Edit"], 2),
      tester: role("codex_cli", tester, "deepseek-browser-tester", "deepseek", "plan", ["Read"]),
      reviewer: role("codex_cli", reviewer, "gpt-browser-reviewer", "openai", "plan", ["Read"]),
    },
  });
}

async function createSingleProjectBrowserSetup(tmp: string, prefix: string): Promise<{
  readonly db: string;
  readonly evidenceDir: string;
  readonly projectId: string;
}> {
  const db = path.join(tmp, "workbench.sqlite");
  const evidenceDir = path.join(tmp, "task-evidence");
  const repo = await createRepo(path.join(tmp, `${prefix}-repo`), prefix);
  const projectStore = new WorkbenchStore(db);
  const projectService = new ProjectService(projectStore);
  const project = await projectService.create({ path: repo, name: `${prefix} 项目` });
  projectService.select(project.id);
  const roleStore = new RoleConfigStore(db);
  const roleConfig = new RoleConfigService(roleStore, {
    getProject: (id): ProjectConfigurationContext | null => {
      const current = projectStore.get(id);
      return current === null ? null : { id: current.id, name: current.name, hardLimits: current.hardLimits };
    },
    listProjects: () => projectStore.list().map((item) => ({ id: item.id, name: item.name })),
  });
  seedConfiguration(roleConfig);
  const template = roleConfig.listTemplates()[0];
  assert.ok(template !== undefined);
  roleConfig.saveProjectBinding(project.id, { templateId: template.id, templateVersion: template.configVersion });
  roleStore.close();
  projectStore.close();
  return { db, evidenceDir, projectId: project.id };
}

function readDatabaseTaskCounts(dbPath: string): { readonly tasks: number; readonly orchestrations: number; readonly attemptedTasks: number } {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const count = (sql: string): number => Number((db.prepare(sql).get() as { count: number }).count);
    return {
      tasks: count("SELECT COUNT(*) AS count FROM tasks"),
      orchestrations: count("SELECT COUNT(DISTINCT task_id) AS count FROM events WHERE event_type='task_created'"),
      attemptedTasks: count("SELECT COUNT(DISTINCT task_id) AS count FROM execution_attempts"),
    };
  } finally {
    db.close();
  }
}

describe("V03-B1 task creation and tracking in real Chrome", () => {
  it("isolates A/B drafts and single overrides, rejects a stale preview, starts the real V02-C mock pipeline, reloads by task ID and fits desktop and 390px screens", { timeout: 120_000 }, async (t) => {
    const browser = await launchBrowser(t);
    if (browser === null) return;
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v03b1-browser-"));
    let server: WorkbenchServerHandle | undefined;
    let context: BrowserContext | undefined;
    try {
      const db = path.join(tmp, "workbench.sqlite");
      const evidenceDir = path.join(tmp, "task-evidence");
      const repoA = await createRepo(path.join(tmp, "task-repo-a"), "task-repo-a");
      const repoB = await createRepo(path.join(tmp, "task-repo-b"), "task-repo-b");
      const projectStore = new WorkbenchStore(db);
      const projectService = new ProjectService(projectStore);
      const projectA = await projectService.create({ path: repoA, name: "任务仓库 A" });
      const projectB = await projectService.create({ path: repoB, name: "任务仓库 B" });
      projectService.select(projectA.id);
      const roleStore = new RoleConfigStore(db);
      const roleConfig = new RoleConfigService(roleStore, {
        getProject: (id): ProjectConfigurationContext | null => {
          const project = projectStore.get(id);
          return project === null ? null : { id: project.id, name: project.name, hardLimits: project.hardLimits };
        },
        listProjects: () => projectStore.list().map((project) => ({ id: project.id, name: project.name })),
      });
      seedConfiguration(roleConfig);
      const template = roleConfig.listTemplates()[0];
      assert.ok(template !== undefined);
      roleConfig.saveProjectBinding(projectA.id, { templateId: template.id, templateVersion: template.configVersion });
      roleConfig.saveProjectBinding(projectB.id, { templateId: template.id, templateVersion: template.configVersion });
      roleStore.close();
      projectStore.close();

      server = await startWorkbenchServer({ port: 0, dbPath: db, evidenceBaseDir: evidenceDir, webDistDir: path.join(REPO_ROOT, "web", "dist"), quiet: true });
      context = await browser.newContext({ viewport: { width: 1440, height: 980 }, locale: "zh-CN" });
      const page = await context.newPage();
      page.setDefaultTimeout(8_000);
      const runtimeErrors: string[] = [];
      page.on("pageerror", (error) => runtimeErrors.push(error.message));
      page.on("console", (message) => {
        if (message.type() === "error" && !message.text().includes("Failed to load resource")) runtimeErrors.push(message.text());
      });

      await page.goto(server.url, { waitUntil: "domcontentloaded", timeout: 15_000 });
      await page.getByRole("heading", { name: "Web 任务创建与追踪", exact: true }).waitFor();
      await page.getByRole("button", { name: "＋ 新建离线任务", exact: true }).click();
      await page.getByRole("heading", { name: "创建离线 Mock 演练", exact: true }).waitFor();
      await page.locator("#task-title").fill("任务 A：虚构投递筛选");
      await page.locator("#task-requirement").fill("在虚构投递记录里增加只看结果不确定的筛选，刷新后保留 URL 条件，清除后刷新显示全部。");
      await page.locator("#task-constraints").fill("只运行离线 Mock；不修改登记仓库，不调用真实模型。");
      await page.locator(".advanced-box").evaluate((element) => { (element as HTMLDetailsElement).open = true; });
      await page.locator("#budget-stage").fill("120");
      await page.locator("#budget-task").fill("300");
      await page.locator("#budget-rework").fill("1");
      await page.locator("#budget-roles").fill("8");
      await page.locator("#budget-retries").fill("1");
      await page.locator("#budget-accept-count-time").check();

      await page.locator("#task-override-role").selectOption("developer");
      await page.locator("#task-override-model").fill("gemini-task-a-only");
      await page.locator(".override-chip").filter({ hasText: "开发 Developer" }).waitFor();
      assert.equal(await page.locator("#task-project").inputValue(), projectA.id);

      // A delayed preview response must be ignored after switching to project B, and B must not inherit A's draft override.
      let delayNextPreview = true;
      await page.route("**/api/tasks/preview", async (route) => {
        if (delayNextPreview) {
          delayNextPreview = false;
          await new Promise((resolve) => setTimeout(resolve, 350));
        }
        await route.continue();
      });
      await page.getByRole("button", { name: "检查项目、配置与预算", exact: true }).click();
      await page.locator("#task-project").selectOption(projectB.id);
      await page.waitForTimeout(500);
      assert.equal(await page.locator(".preview-panel").count(), 0, "old project preview must not appear after project switch");
      assert.equal(await page.locator(".override-chip").count(), 0, "project B must not inherit project A single overrides");
      await page.unroute("**/api/tasks/preview");

      await page.locator("#task-project").selectOption(projectA.id);
      await page.locator(".advanced-box").evaluate((element) => { (element as HTMLDetailsElement).open = true; });
      await page.locator("#task-override-role").selectOption("developer");
      await page.locator("#task-override-model").fill("gemini-task-a-only");
      await page.locator("#task-override-role").selectOption("tester");
      await page.locator("#task-override-model").fill("deepseek-task-a-only");
      assert.equal(await page.locator(".override-chip").count(), 2, "switching role editor must preserve other roles' overrides");
      await page.locator("#task-override-role").selectOption("developer");
      assert.equal(await page.locator("#task-override-model").inputValue(), "gemini-task-a-only");
      await page.getByRole("button", { name: "清除当前角色覆盖", exact: true }).click();
      assert.equal(await page.locator(".override-chip").count(), 1, "clearing Developer must not drop Tester's explicit override");
      assert.equal(await page.locator(".override-chip").filter({ hasText: "测试 Tester" }).count(), 1);
      await page.locator("#task-override-model").fill("gemini-task-a-only");
      await page.getByRole("button", { name: "清除全部单次覆盖", exact: true }).click();
      assert.equal(await page.locator(".override-chip").count(), 0);
      await page.locator("#task-override-role").selectOption("developer");
      await page.locator("#task-override-model").fill("gemini-task-a-only");

      await page.getByRole("button", { name: "检查项目、配置与预算", exact: true }).click();
      const preview = page.locator(".preview-panel");
      await preview.waitFor({ timeout: 15_000 });
      assert.match(await preview.innerText(), /离线 Mock 固定样例演练/);
      assert.match(await preview.innerText(), /gemini-task-a-only/);
      assert.match(await preview.innerText(), /单次覆盖/);
      assert.match(await preview.innerText(), /unknown/);
      assert.match(await preview.innerText(), /正式交付授权/);
      await takeScreenshot(page, tmp, "01-task-preview-desktop.png");

      // Another client refreshes the project after preview. Start must be rejected as stale and require a fresh preview.
      const refreshStatus = await page.evaluate(async (id) => {
        const response = await fetch(`/api/projects/${id}/refresh`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
        return response.status;
      }, projectA.id);
      assert.equal(refreshStatus, 200);
      await preview.locator(".confirm-check input").check();
      await preview.getByRole("button", { name: "确认并启动离线 Mock 演练", exact: true }).click();
      await page.getByText(/预览已过期/).waitFor({ timeout: 10_000 });
      assert.equal(await page.locator(".preview-panel").count(), 0);
      const tasksBeforeFreshPreview = await page.evaluate(async () => {
        const response = await fetch("/api/tasks");
        const body = await response.json() as { tasks: unknown[] };
        return body.tasks.length;
      });
      assert.equal(tasksBeforeFreshPreview, 0);

      await page.getByRole("button", { name: "检查项目、配置与预算", exact: true }).click();
      await preview.waitFor({ timeout: 15_000 });
      await preview.locator(".confirm-check input").check();
      await preview.getByRole("button", { name: "确认并启动离线 Mock 演练", exact: true }).click();
      await page.locator(".task-detail").waitFor({ timeout: 15_000 });
      await page.locator(".task-detail").getByText("离线 Mock 演练通过", { exact: true }).waitFor({ timeout: 20_000 });
      const detail = page.locator(".task-detail");
      const detailText = await detail.innerText();
      assert.match(detailText, /离线 Mock 固定样例 · fictional_delivery_records/);
      assert.match(detailText, /真实交付授权/);
      assert.match(detailText, /否（离线模式固定为 false）/);
      assert.match(detailText, /gemini-task-a-only/);
      assert.match(detailText, /单次覆盖/);
      const taskId = (await detail.locator(".task-id").innerText()).trim();
      assert.match(taskId, /^task-v03b1-/);
      const checkFixtureResult = async (): Promise<void> => {
        const result = detail.locator(".result-box");
        await result.getByText("离线 Mock 演练通过", { exact: true }).waitFor();
        assert.match(await result.locator("p").innerText(), /离线 Mock 固定样例/);
        assert.doesNotMatch(await result.innerText(), /隔离项目演练/);
        const timeline = detail.getByTestId("review-timeline");
        await timeline.locator(".attempt-row").first().waitFor();
        const successful = timeline.locator(".attempt-row").filter({ hasText: "已完成" });
        assert.ok(await successful.count() >= 5);
        assert.equal(await successful.locator(".node-error").count(), 0);
        const failed = timeline.locator(".attempt-row").filter({ hasText: "失败" });
        assert.match(await failed.locator(".node-error").first().innerText(), /异常原因/);
      };
      await checkFixtureResult();
      await takeScreenshot(page, tmp, "02-task-detail-desktop.png");

      const serverState = await page.evaluate(async ({ taskId: id, projectId }) => {
        const tasks = await (await fetch(`/api/tasks/${id}`)).json() as { task: { status: string; result: { realDeliveryAuthorized: boolean }; evidence: { invalid: number } } };
        const config = await (await fetch("/api/configuration")).json() as { templates: { id: string; roles: { developer: { requestedModel: string } } }[]; projectBindings: { projectId: string; roleOverrides: Record<string, unknown> }[] };
        return {
          status: tasks.task.status,
          realDeliveryAuthorized: tasks.task.result.realDeliveryAuthorized,
          invalidEvidence: tasks.task.evidence.invalid,
          templateModel: config.templates[0]?.roles.developer.requestedModel,
          bindingOverrides: config.projectBindings.find((item) => item.projectId === projectId)?.roleOverrides,
        };
      }, { taskId, projectId: projectA.id });
      assert.equal(serverState.status, "ready_for_delivery");
      assert.equal(serverState.realDeliveryAuthorized, false);
      assert.equal(serverState.invalidEvidence, 0);
      assert.equal(serverState.templateModel, "gemini-browser-developer");
      assert.deepEqual(serverState.bindingOverrides, {});

      await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
      await page.locator(".task-detail .task-id").waitFor();
      assert.equal((await page.locator(".task-detail .task-id").innerText()).trim(), taskId);
      assert.equal(new URL(page.url()).searchParams.get("task"), taskId);

      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(150);
      const narrowDetail = await page.evaluate(() => ({ width: window.innerWidth, scrollWidth: document.documentElement.scrollWidth }));
      assert.equal(narrowDetail.scrollWidth <= narrowDetail.width + 1, true, `task detail overflows at 390px: ${JSON.stringify(narrowDetail)}`);
      await checkFixtureResult();
      await takeScreenshot(page, tmp, "03-task-detail-narrow.png");

      await page.getByRole("button", { name: "＋ 新建离线任务", exact: true }).click();
      await page.getByRole("heading", { name: "创建离线 Mock 演练", exact: true }).waitFor();
      await page.locator(".advanced-box").evaluate((element) => { (element as HTMLDetailsElement).open = true; });
      await page.waitForTimeout(100);
      const narrowCreate = await page.evaluate(() => ({ width: window.innerWidth, scrollWidth: document.documentElement.scrollWidth }));
      assert.equal(narrowCreate.scrollWidth <= narrowCreate.width + 1, true, `task creation overflows at 390px: ${JSON.stringify(narrowCreate)}`);
      await takeScreenshot(page, tmp, "04-task-create-narrow.png");
      await page.getByRole("button", { name: "关闭新建任务", exact: true }).click();

      assert.deepEqual(runtimeErrors, []);
    } finally {
      if (context !== undefined) await context.close().catch(() => {});
      await browser.close().catch(() => {});
      if (server !== undefined) await server.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("V031-B pages through equal timestamps and presents malformed tasks read-only without losing selection", async t => {
    const browser = await launchBrowser(t);
    if (!browser) return;
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-page-"));
    let server: WorkbenchServerHandle | undefined;
    try {
      const setup = await createSingleProjectBrowserSetup(tmp, "paging");
      const taskId = await seedTaskInDb("分页回归", {
        ...setup, key: "v031-page-valid", title: "正常任务", scenario: "normal", executeInitial: false,
      });
      const db = new DatabaseSync(setup.db);
      try {
        const insert = db.prepare(`INSERT INTO tasks (task_id, workflow_mode, workspace_key, baseline_ref,
          status, config_snapshot_json, evidence_dir, created_at, updated_at)
          VALUES (?, 'four_role_v02c', 'fixture', 'base', 'queued', ?, 'invalid', ?, ?)`);
        for (let i = 1; i <= 21; i++) {
          const at = "2022-01-01T00:00:00.000Z";
          insert.run("task-v03b1-" + String(i).padStart(24, "0"), "{sensitive-marker", at, at);
        }
      } finally { db.close(); }
      server = await startWorkbenchServer({ port: 0, dbPath: setup.db, evidenceBaseDir: setup.evidenceDir,
        webDistDir: path.join(REPO_ROOT, "web", "dist"), quiet: true });
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      page.setDefaultTimeout(12_000);
      const errors: string[] = [];
      page.on("pageerror", e => errors.push(e.message));
      await page.goto(server.url);
      const detailId = page.locator(".task-detail .task-id");
      assert.equal((await detailId.innerText()).trim(), taskId);
      const rows = page.locator(".task-item");
      const firstIds = await rows.locator("code").allTextContents();
      assert.equal(firstIds.length, 20);
      assert.equal(await page.locator(".task-item:disabled").count(), 19);
      assert.doesNotMatch(await page.locator(".task-list").innerText(), /sensitive-marker|离线通过/);
      await page.getByRole("button", { name: "下一页" }).click();
      await page.getByText(/第 2 页 · 2 条/).waitFor();
      assert.equal(new Set([...firstIds, ...await rows.locator("code").allTextContents()]).size, 22);
      assert.equal((await detailId.innerText()).trim(), taskId);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      await page.getByRole("button", { name: "上一页" }).click();
      await page.getByText(/第 1 页 · 20 条/).waitFor();
      assert.deepEqual(await rows.locator("code").allTextContents(), firstIds);
      await page.route("**/api/tasks", route => route.fulfill({ json: { tasks: [{}] } }));
      await page.getByRole("button", { name: "刷新任务" }).click();
      await page.getByRole("alert").filter({ hasText: "任务响应不完整" }).waitFor();
      assert.equal(await detailId.count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
      await server?.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("V031-B rejects contradictory cancellation, incomplete budgets and unbound creation responses", async t => {
    const browser = await launchBrowser(t);
    if (!browser) return;
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-response-"));
    let server: WorkbenchServerHandle | undefined;
    try {
      const setup = await createSingleProjectBrowserSetup(tmp, "response");
      const taskId = await seedTaskInDb("取消响应", {
        ...setup, key: "v031-cancel-response", title: "未取消", scenario: "normal", executeInitial: false,
      });
      server = await startWorkbenchServer({ port: 0, dbPath: setup.db, evidenceBaseDir: setup.evidenceDir,
        webDistDir: path.join(REPO_ROOT, "web", "dist"), quiet: true });
      const page = await browser.newPage();
      page.setDefaultTimeout(10_000);
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      page.on("console", msg => {
        if (msg.type() === "error" && !msg.text().includes("Failed to load resource")) errors.push(msg.text());
      });
      await page.goto(server.url + "/?task=" + taskId);
      const { task } = await (await page.request.get(server.url + "/api/tasks/" + taskId)).json();
      await page.route("**/api/tasks/*/cancel", route => route.fulfill({ json: {
        task, cancellation: { task, reason: "尚未退出", cancelled: false, alreadyCancelled: false,
          cancellationRequested: true, cancellationState: "cancelled", activeHolderPid: 123, preservedEvidenceCount: 0 },
      } }));
      await page.getByTestId("open-cancel-confirm-btn").click();
      await page.getByTestId("confirm-cancel-btn").click();
      const feedback = await page.getByTestId("control-action-feedback").innerText();
      assert.match(feedback, /任务响应不完整/);
      assert.doesNotMatch(feedback, /任务取消已确认/);

      await page.getByRole("button", { name: "＋ 新建离线任务" }).click();
      await page.locator("#task-title").fill("残缺响应");
      await page.locator("#task-requirement").fill("只能恢复原任务");
      await page.locator("#budget-accept-count-time").check();
      const check = page.getByRole("button", { name: "检查项目、配置与预算" });
      await page.route("**/api/tasks/preview", async route => {
        const response = await route.fetch();
        const data = await response.json();
        delete data.preview.budgets.accounting;
        await route.fulfill({ response, json: data });
      }, { times: 1 });
      await check.click();
      await page.locator(".task-create-panel").getByRole("alert").filter({ hasText: /任务响应不完整/ }).waitFor();
      assert.equal(await page.locator(".preview-panel").count(), 0);
      await check.click();
      await page.locator(".confirm-check input").check();

      let posts = 0;
      let original = "";
      await page.route("**/api/tasks", async route => {
        if (route.request().method() !== "POST") return route.continue();
        posts++;
        const response = await route.fetch();
        const data = await response.json();
        original = data.task.taskId;
        delete data.task.binding.configuration.snapshotHash;
        await route.fulfill({ response, json: data });
      });
      const lookup = "**/api/tasks?idempotencyKey=*";
      const missing = ["requirement", "snapshotId", "idempotency"];
      await page.route(lookup, async route => {
        const response = await route.fetch();
        const data = await response.json();
        const key = missing.shift();
        if (key === "snapshotId") delete data.task.binding.configuration.snapshotId;
        else if (key) delete data.task.binding[key];
        await route.fulfill({ response, json: data });
      });
      const start = page.getByRole("button", { name: "确认并启动离线 Mock 演练" });
      const pending = () => page.evaluate(() => localStorage.getItem("soloforge:v03b1:pending-submissions:v1"));
      for (let i = 0; i < 3; i++) {
        const resolved = page.waitForResponse(lookup);
        await start.click();
        await resolved;
        await page.locator(".task-create-panel").getByRole("alert").filter({ hasText: /任务响应不完整/ }).waitFor();
        assert.match(await pending() ?? "", /"phase":"unknown"/);
      }
      await start.click();
      await page.waitForFunction(id => document.querySelector(".task-detail .task-id")?.textContent?.trim() === id, original);
      assert.equal(posts, 1);
      assert.equal(await pending(), "[]");
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
      await server?.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("V031 retains the original key when another tab recovers a lost create response", async (t) => {
    const browser = await launchBrowser(t);
    if (!browser) return;
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-tabs-"));
    let server: WorkbenchServerHandle | undefined;
    try {
      const setup = await createSingleProjectBrowserSetup(tmp, "tabs");
      server = await startWorkbenchServer({
        port: 0, dbPath: setup.db, evidenceBaseDir: setup.evidenceDir,
        webDistDir: path.join(REPO_ROOT, "web", "dist"), quiet: true,
      });
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.goto(server.url);
      await page.getByRole("button", { name: "＋ 新建离线任务" }).click();
      await page.locator("#task-title").fill("多标签恢复");
      await page.locator("#task-requirement").fill("第一次提交丢失响应");
      await page.locator("#budget-accept-count-time").check();
      await page.getByRole("button", { name: "检查项目、配置与预算" }).click();
      await page.locator(".confirm-check input").check();
      let posts = 0;
      await page.route("**/api/tasks", async (route) => {
        if (route.request().method() !== "POST" || ++posts > 1) return route.continue();
        const response = await route.fetch();
        assert.equal(response.status(), 201);
        await route.abort("failed");
      });
      const lookup = "**/api/tasks?idempotencyKey=*";
      await page.route(lookup, (route) => route.abort("failed"));
      const start = page.getByRole("button", { name: "确认并启动离线 Mock 演练" });
      await start.click();
      await page.getByRole("alert").filter({ hasText: /结果未知/ }).waitFor();
      const other = await context.newPage();
      await other.goto(server.url);
      const original = await other.locator(".task-detail .task-id").innerText();
      await other.waitForFunction(() => localStorage.getItem("soloforge:v03b1:pending-submissions:v1") === "[]");
      await page.unroute(lookup);
      await page.route(lookup, async route => {
        const response = await route.fetch();
        const data = await response.json();
        data.task.taskId = "task-v03b1-000000000000000000000000";
        data.task.binding.taskId = data.task.taskId;
        await route.fulfill({ response, json: data });
      });
      await start.click();
      await page.getByRole("alert").filter({ hasText: /任务响应不完整/ }).waitFor();
      assert.equal(posts, 1);
      await page.unroute(lookup);
      await page.route(lookup, (route) => route.fulfill({ status: 200, json: { task: {} } }));
      await start.click();
      await page.getByRole("alert").filter({ hasText: /任务响应不完整/ }).waitFor();
      assert.equal(posts, 1);
      await page.unroute(lookup);
      await start.click();
      const restored = await page.locator(".task-detail .task-id").innerText();
      assert.equal(posts, 1);
      assert.equal(restored, original);
      assert.deepEqual(readDatabaseTaskCounts(setup.db), { tasks: 1, orchestrations: 1, attemptedTasks: 1 });
    } finally {
      await browser.close();
      await server?.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("reuses one normalized pending key after lost responses and still allows a deliberate new task after completion", { timeout: 120_000 }, async (t) => {
    const browser = await launchBrowser(t);
    if (browser === null) return;
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v03b1-idempotency-browser-"));
    let server: WorkbenchServerHandle | undefined;
    let context: BrowserContext | undefined;
    try {
      const setup = await createSingleProjectBrowserSetup(tmp, "idempotency");
      server = await startWorkbenchServer({
        port: 0, dbPath: setup.db, evidenceBaseDir: setup.evidenceDir,
        webDistDir: path.join(REPO_ROOT, "web", "dist"), quiet: true,
      });
      context = await browser.newContext({ viewport: { width: 1360, height: 900 }, locale: "zh-CN" });
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      const runtimeErrors: string[] = [];
      page.on("pageerror", (error) => runtimeErrors.push(error.message));

      const normalizedTitle = "响应丢失也只能创建一个任务";
      const normalizedRequirement = "第一行\n第二行：验证等价输入不会重复编排。";
      await page.goto(server.url, { waitUntil: "domcontentloaded" });
      await page.getByRole("button", { name: "＋ 新建离线任务", exact: true }).click();
      await page.locator("#task-title").fill(`  ${normalizedTitle}  `);
      await page.locator("#task-requirement").fill(`  ${normalizedRequirement}  `);
      await page.locator("#task-constraints").fill("   ");
      await page.locator("#budget-accept-count-time").check();
      await page.getByRole("button", { name: "检查项目、配置与预算", exact: true }).click();
      const preview = page.locator(".preview-panel");
      await preview.waitFor({ timeout: 15_000 });
      assert.equal(await preview.locator("h2").innerText(), normalizedTitle, "the preview shows backend-normalized intent");
      await preview.locator(".confirm-check input").check();

      let failLookup = true;
      let createPosts = 0;
      await page.route("**/api/tasks?idempotencyKey=*", async (route) => {
        if (failLookup) await route.abort("failed");
        else await route.continue();
      });
      await page.route("**/api/tasks", async (route) => {
        if (route.request().method() !== "POST") {
          await route.continue();
          return;
        }
        createPosts += 1;
        if (createPosts !== 1) {
          await route.continue();
          return;
        }
        const response = await route.fetch();
        assert.equal(response.status(), 201, "the server must commit the first task before its response is lost");
        await route.abort("failed");
      });

      await preview.getByRole("button", { name: "确认并启动离线 Mock 演练", exact: true }).click();
      const firstOutcome = await Promise.race([
        page.getByRole("alert").filter({ hasText: /结果未知|无法确认/ }).waitFor({ timeout: 15_000 }).then(() => "unknown" as const),
        page.locator(".task-detail").waitFor({ timeout: 15_000 }).then(() => "created" as const),
      ]);
      assert.equal(firstOutcome, "unknown");
      const firstPending = await page.evaluate(() => localStorage.getItem("soloforge:v03b1:pending-submissions:v1"));
      assert.ok(firstPending !== null && firstPending.includes("ui-"), "unconfirmed key must survive reload in browser storage");
      const taskCountAfterLostResponse = await page.evaluate(async () => {
        const body = await (await fetch("/api/tasks")).json() as { tasks: unknown[] };
        return body.tasks.length;
      });
      assert.equal(taskCountAfterLostResponse, 1);
      assert.equal(createPosts, 1);

      // Equivalent normalized input must hit the same desktop-storage fingerprint,
      // keeping the original key instead of creating a fresh one.
      await page.locator("#task-title").fill(normalizedTitle);
      await page.locator("#task-requirement").fill(normalizedRequirement);
      await page.locator("#task-constraints").fill("");
      const recheckResponsePromise = page.waitForResponse((response) =>
        new URL(response.url()).pathname === "/api/tasks/preview" && response.request().method() === "POST" && response.status() === 200,
      );
      await page.getByRole("button", { name: "检查项目、配置与预算", exact: true }).click();
      assert.equal((await recheckResponsePromise).status(), 200);
      await page.locator(".preview-panel").waitFor({ timeout: 15_000 });
      await page.waitForFunction((title) =>
        document.querySelector(".preview-panel h2")?.textContent?.trim() === title &&
        document.querySelector<HTMLInputElement>(".confirm-check input")?.checked === false,
      normalizedTitle);
      await preview.locator(".confirm-check input").check();
      await preview.getByRole("button", { name: "确认并启动离线 Mock 演练", exact: true }).click();
      const secondOutcome = await Promise.race([
        page.getByRole("alert").filter({ hasText: /结果未知|无法确认/ }).waitFor({ timeout: 15_000 }).then(() => "unknown" as const),
        page.locator(".task-detail").waitFor({ timeout: 15_000 }).then(() => "created" as const),
      ]);
      assert.equal(secondOutcome, "unknown", "an equivalent re-preview must recover by the original key and never submit a second POST");
      assert.equal(createPosts, 1, "re-preview must recover by the persisted key before attempting another POST");
      assert.equal(await page.evaluate(async () => ((await (await fetch("/api/tasks")).json()) as { tasks: unknown[] }).tasks.length), 1);

      failLookup = false;
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.locator(".task-detail .task-id").waitFor({ timeout: 20_000 });
      assert.equal(new URL(page.url()).searchParams.get("task")?.startsWith("task-v03b1-"), true);
      const recoveredTaskId = (await page.locator(".task-detail .task-id").innerText()).trim();
      await page.locator(".task-detail").getByText("离线 Mock 演练通过", { exact: true }).waitFor({ timeout: 30_000 });
      assert.equal(await page.evaluate(async () => ((await (await fetch("/api/tasks")).json()) as { tasks: unknown[] }).tasks.length), 1);
      await page.waitForFunction(() => localStorage.getItem("soloforge:v03b1:pending-submissions:v1") === "[]");
      assert.equal(createPosts, 1);
      assert.deepEqual(readDatabaseTaskCounts(setup.db), { tasks: 1, orchestrations: 1, attemptedTasks: 1 });

      // Once the first task is confirmed complete, the same user intent is a
      // deliberate new task and must receive a new key and a new orchestration.
      await page.getByRole("button", { name: "＋ 新建离线任务", exact: true }).click();
      await page.locator("#task-title").fill(`  ${normalizedTitle}  `);
      await page.locator("#task-requirement").fill(`  ${normalizedRequirement}  `);
      await page.locator("#task-constraints").fill("   ");
      await page.locator("#budget-accept-count-time").check();
      await page.getByRole("button", { name: "检查项目、配置与预算", exact: true }).click();
      await preview.waitFor({ timeout: 15_000 });
      await preview.locator(".confirm-check input").check();
      await preview.getByRole("button", { name: "确认并启动离线 Mock 演练", exact: true }).click();
      await page.waitForFunction((previousId) => {
        const current = document.querySelector(".task-detail .task-id")?.textContent?.trim();
        return current !== undefined && current.length > 0 && current !== previousId;
      }, recoveredTaskId, { timeout: 20_000 });
      await page.locator(".task-detail").getByText("离线 Mock 演练通过", { exact: true }).waitFor({ timeout: 30_000 });
      assert.equal(createPosts, 2, "a deliberate new task after completion must send a new POST");
      assert.equal(await page.locator(".task-list .task-item").count(), 2);
      assert.deepEqual(readDatabaseTaskCounts(setup.db), { tasks: 2, orchestrations: 2, attemptedTasks: 2 });
      assert.deepEqual(runtimeErrors, []);
    } finally {
      if (context !== undefined) await context.close().catch(() => {});
      await browser.close().catch(() => {});
      if (server !== undefined) await server.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("clears the old confirmation immediately and only renders a re-preview after its delayed response arrives", { timeout: 120_000 }, async (t) => {
    const browser = await launchBrowser(t);
    if (browser === null) return;
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v03b1-preview-race-browser-"));
    let server: WorkbenchServerHandle | undefined;
    let context: BrowserContext | undefined;
    try {
      const setup = await createSingleProjectBrowserSetup(tmp, "preview-race");
      server = await startWorkbenchServer({
        port: 0, dbPath: setup.db, evidenceBaseDir: setup.evidenceDir,
        webDistDir: path.join(REPO_ROOT, "web", "dist"), quiet: true,
      });
      context = await browser.newContext({ viewport: { width: 1360, height: 900 }, locale: "zh-CN" });
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      const runtimeErrors: string[] = [];
      page.on("pageerror", (error) => runtimeErrors.push(error.message));

      await page.goto(server.url, { waitUntil: "domcontentloaded" });
      await page.getByRole("button", { name: "＋ 新建离线任务", exact: true }).click();
      await page.locator("#task-title").fill("  重新预览竞态任务  ");
      await page.locator("#task-requirement").fill("旧确认状态和新预览响应不能交叉使用。");
      await page.locator("#budget-accept-count-time").check();
      const initialPreview = page.waitForResponse((response) =>
        new URL(response.url()).pathname === "/api/tasks/preview" && response.request().method() === "POST" && response.status() === 200,
      );
      await page.getByRole("button", { name: "检查项目、配置与预算", exact: true }).click();
      await initialPreview;
      const preview = page.locator(".preview-panel");
      await preview.waitFor();
      await page.waitForFunction(() => document.querySelector(".preview-panel h2")?.textContent?.trim() === "重新预览竞态任务");
      const confirm = preview.locator(".confirm-check input");
      await confirm.check();
      assert.equal(await confirm.isChecked(), true);

      let delayNextPreview = true;
      let markDelayedRequest!: () => void;
      const delayedRequestStarted = new Promise<void>((resolve) => { markDelayedRequest = resolve; });
      await page.route("**/api/tasks/preview", async (route) => {
        if (!delayNextPreview) {
          await route.continue();
          return;
        }
        delayNextPreview = false;
        const response = await route.fetch();
        markDelayedRequest();
        await new Promise((resolve) => setTimeout(resolve, 400));
        await route.fulfill({ response });
      });
      const recheckResponse = page.waitForResponse((response) =>
        new URL(response.url()).pathname === "/api/tasks/preview" && response.request().method() === "POST" && response.status() === 200,
      );
      await preview.getByRole("button", { name: "重新检查", exact: true }).click();
      await delayedRequestStarted;
      await preview.waitFor({ state: "hidden", timeout: 5_000 });
      assert.equal(await page.locator(".confirm-check input").count(), 0, "the checked confirmation must not survive while the new preview is pending");
      assert.equal((await recheckResponse).status(), 200);
      await preview.waitFor();
      await page.waitForFunction(() =>
        document.querySelector(".preview-panel h2")?.textContent?.trim() === "重新预览竞态任务" &&
        document.querySelector<HTMLInputElement>(".confirm-check input")?.checked === false,
      );
      assert.equal(await preview.locator(".confirm-check input").isChecked(), false);
      assert.equal(await preview.getByRole("button", { name: "确认并启动离线 Mock 演练", exact: true }).isDisabled(), true);
      assert.deepEqual(runtimeErrors, []);
    } finally {
      if (context !== undefined) await context.close().catch(() => {});
      await browser.close().catch(() => {});
      if (server !== undefined) await server.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("uses one serial list poll for slow responses and stops after the task reaches a terminal state", { timeout: 120_000 }, async (t) => {
    const browser = await launchBrowser(t);
    if (browser === null) return;
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v03b1-slow-poll-browser-"));
    let server: WorkbenchServerHandle | undefined;
    let context: BrowserContext | undefined;
    try {
      const setup = await createSingleProjectBrowserSetup(tmp, "slow-poll");
      server = await startWorkbenchServer({
        port: 0, dbPath: setup.db, evidenceBaseDir: setup.evidenceDir,
        webDistDir: path.join(REPO_ROOT, "web", "dist"), quiet: true,
      });
      context = await browser.newContext({ viewport: { width: 1360, height: 900 }, locale: "zh-CN" });
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      const runtimeErrors: string[] = [];
      page.on("pageerror", (error) => runtimeErrors.push(error.message));

      await page.goto(server.url, { waitUntil: "domcontentloaded" });
      await page.getByRole("button", { name: "＋ 新建离线任务", exact: true }).click();
      await page.locator("#task-title").fill("慢轮询也必须更新终态");
      await page.locator("#task-requirement").fill("接口响应比轮询间隔慢时，串行请求仍须持续刷新到终态。");
      await page.locator("#budget-accept-count-time").check();
      await page.getByRole("button", { name: "检查项目、配置与预算", exact: true }).click();
      const preview = page.locator(".preview-panel");
      await preview.waitFor({ timeout: 15_000 });
      await preview.locator(".confirm-check input").check();

      let active = 0;
      let maxActive = 0;
      let listRequests = 0;
      let failRemaining = 0;
      const listRequestTimes: number[] = [];
      await page.route("**/api/tasks", async (route) => {
        if (route.request().method() !== "GET") {
          await route.continue();
          return;
        }
        listRequests += 1;
        listRequestTimes.push(Date.now());
        if (failRemaining > 0) {
          failRemaining -= 1;
          await route.abort("failed");
          return;
        }
        active += 1;
        maxActive = Math.max(maxActive, active);
        try {
          const response = await route.fetch();
          await new Promise((resolve) => setTimeout(resolve, 1_100));
          await route.fulfill({ response });
        } finally {
          active -= 1;
        }
      });

      await preview.getByRole("button", { name: "确认并启动离线 Mock 演练", exact: true }).click();
      await page.locator(".task-detail").getByText("离线 Mock 演练通过", { exact: true }).waitFor({ timeout: 30_000 });
      assert.equal(maxActive, 1, "task polling must never overlap a previous request");
      assert.equal(listRequests >= 1, true, "the slow response must be applied so the terminal task state is visible");

      await page.waitForTimeout(150);
      const terminalCount = listRequests;
      await page.waitForTimeout(2_200);
      assert.equal(listRequests, terminalCount, "polling must stop after the terminal task state is applied");

      failRemaining = 2;
      const retryStartIndex = listRequests;
      await page.getByRole("button", { name: "＋ 新建离线任务", exact: true }).click();
      await page.locator("#task-title").fill("失败退避后继续刷新终态");
      await page.locator("#task-requirement").fill("连续两次状态查询失败后按退避间隔重试，并最终显示离线演练终态。");
      await page.locator("#budget-accept-count-time").check();
      await page.getByRole("button", { name: "检查项目、配置与预算", exact: true }).click();
      await preview.waitFor({ timeout: 15_000 });
      await preview.locator(".confirm-check input").check();
      await preview.getByRole("button", { name: "确认并启动离线 Mock 演练", exact: true }).click();
      await page.locator(".task-detail h2").filter({ hasText: "失败退避后继续刷新终态" }).waitFor();
      await page.locator(".task-detail").getByText("离线 Mock 演练通过", { exact: true }).waitFor({ timeout: 30_000 });
      const retryTimes = listRequestTimes.slice(retryStartIndex);
      assert.equal(retryTimes.length >= 3, true, "two failed polls must be followed by a successful retry");
      assert.equal((retryTimes[1]! - retryTimes[0]!) >= 1_000, true, "first poll failure must schedule a backed-off retry");
      assert.equal((retryTimes[2]! - retryTimes[1]!) >= 1_800, true, "consecutive failures must increase the retry delay");

      failRemaining = 0;
      await page.getByRole("button", { name: "＋ 新建离线任务", exact: true }).click();
      await page.locator("#task-title").fill("卸载后停止轮询的活跃任务");
      await page.locator("#task-requirement").fill("启动后切换页面，组件卸载时必须清理尚未触发的轮询定时器。");
      await page.locator("#budget-accept-count-time").check();
      await page.getByRole("button", { name: "检查项目、配置与预算", exact: true }).click();
      await preview.waitFor({ timeout: 15_000 });
      await preview.locator(".confirm-check input").check();
      await preview.getByRole("button", { name: "确认并启动离线 Mock 演练", exact: true }).click();
      await page.locator(".task-detail h2").filter({ hasText: "卸载后停止轮询的活跃任务" }).waitFor();
      await page.getByRole("button", { name: "项目", exact: true }).click();
      await page.waitForTimeout(150);
      const requestsAfterUnmount = listRequests;
      await page.waitForTimeout(1_600);
      assert.equal(listRequests, requestsAfterUnmount, "unmounting an active task workbench must clear pending poll timers");
      assert.deepEqual(runtimeErrors, []);
    } finally {
      if (context !== undefined) await context.close().catch(() => {});
      await browser.close().catch(() => {});
      if (server !== undefined) await server.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
