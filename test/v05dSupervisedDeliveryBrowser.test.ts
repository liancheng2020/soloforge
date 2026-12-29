import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { BrowserContext, Page } from "playwright";
import { LocalMockNotificationAdapter } from "../src/notifications/index.js";
import type { ProjectProfileOfflineRoleProvider } from "../src/projectProfileVerifier.js";
import { RoleConfigService, type ProjectConfigurationContext } from "../src/roleConfigService.js";
import { RoleConfigStore } from "../src/roleConfigStore.js";
import type { ConnectionView, RoleConfig } from "../src/roleConfigTypes.js";
import { ProjectService, startWorkbenchServer, WorkbenchStore } from "../src/workbench.js";
import { launchBrowser } from "./helpers/browser.js";
import { captureRepoState, listBareRemoteBranches } from "./helpers/v05aDeliveryFixture.js";
import { connectionFactory, git } from "./helpers/workbenchFixture.js";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..");
const WEB_DIST_DIR = path.join(REPO_ROOT, "web", "dist");
const connPayload = connectionFactory("V05D_BROWSER", "V05D Browser Gateway");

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

interface BrowserWorkspace {
  readonly rootDir: string;
  readonly dbPath: string;
  readonly evidenceBaseDir: string;
  readonly bareRemoteDir: string;
  readonly userRepoDir: string;
  readonly projectId: string;
  cleanup(): Promise<void>;
}

async function createBrowserWorkspace(projectName: string): Promise<BrowserWorkspace> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "sf-v05d-browser-"));
  const bareRemoteDir = path.join(rootDir, "remote.git");
  const userRepoDir = path.join(rootDir, "user-repo");
  const dbPath = path.join(rootDir, "workbench.sqlite");
  const evidenceBaseDir = path.join(rootDir, "tasks");
  await mkdir(bareRemoteDir, { recursive: true });
  await mkdir(path.join(userRepoDir, "src"), { recursive: true });
  await mkdir(path.join(userRepoDir, "test"), { recursive: true });
  await mkdir(evidenceBaseDir, { recursive: true });

  git(bareRemoteDir, "init", "--bare", "-b", "main");
  git(userRepoDir, "init", "-b", "main");
  git(userRepoDir, "config", "user.email", "v05d-browser@example.invalid");
  git(userRepoDir, "config", "user.name", "SoloForge Browser");
  await writeFile(path.join(userRepoDir, "README.md"), "# V05D Browser Demo\n", "utf8");
  await writeFile(
    path.join(userRepoDir, "src", "greeting.mjs"),
    "export function greet(name) {\n  return `Hello, ${name}`;\n}\n",
    "utf8",
  );
  await writeFile(
    path.join(userRepoDir, "test", "greeting.test.mjs"),
    [
      "import assert from 'node:assert/strict';",
      "import { test } from 'node:test';",
      "import { greet } from '../src/greeting.mjs';",
      "test('greets name', () => { assert.equal(greet('SoloForge'), 'Hello, SoloForge'); });",
      "",
    ].join("\n"),
    "utf8",
  );
  git(userRepoDir, "add", "README.md", "src/greeting.mjs", "test/greeting.test.mjs");
  git(userRepoDir, "commit", "-m", "init: baseline greeting module");
  git(userRepoDir, "remote", "add", "origin", bareRemoteDir);
  git(userRepoDir, "push", "-u", "origin", "main");

  // Keep user repo dirty to verify the user's working tree is never touched.
  await writeFile(path.join(userRepoDir, "local-note.txt"), "untracked browser note\n", "utf8");

  const workbenchStore = new WorkbenchStore(dbPath);
  const projectService = new ProjectService(workbenchStore);
  const roleStore = new RoleConfigStore(dbPath);
  const roleConfigService = new RoleConfigService(roleStore, {
    getProject: (id): ProjectConfigurationContext | null => {
      const proj = workbenchStore.get(id);
      return proj === null ? null : { id: proj.id, name: proj.name, hardLimits: proj.hardLimits };
    },
    listProjects: () => workbenchStore.list().map((p) => ({ id: p.id, name: p.name })),
  });
  let projectId: string;
  try {
    const project = await projectService.create({
      path: userRepoDir,
      name: projectName,
      allowedPaths: ["src/"],
      commands: { typecheck: null, test: "node --test test/greeting.test.mjs", build: null },
    });
    projectId = project.id;
    const dConn = roleConfigService.createConnection(connPayload("Browser Designer", "openai"));
    const devConn = roleConfigService.createConnection(connPayload("Browser Developer", "gateway"));
    const tConn = roleConfigService.createConnection(connPayload("Browser Tester", "deepseek"));
    const rConn = roleConfigService.createConnection(connPayload("Browser Reviewer", "openai"));
    const roleOf = (
      toolKind: RoleConfig["toolKind"],
      conn: ConnectionView,
      requestedModel: string,
      expectedModelFamily: string,
      permissionMode: RoleConfig["permissionMode"],
      allowedTools: readonly string[],
    ): RoleConfig => ({
      toolKind,
      connectionId: conn.id,
      connectionVersion: conn.configVersion,
      requestedModel,
      expectedModelFamily,
      strictModelVerification: true,
      timeoutMs: 120_000,
      maxLaunches: 2,
      permissionMode,
      allowedTools,
    });
    const template = roleConfigService.createTemplate({
      name: "V05D 浏览器测试模板",
      independencePolicy: "independent_session",
      roles: {
        designer: roleOf("codex_cli", dConn, "gpt-5.4", "gpt", "plan", ["Read"]),
        developer: roleOf("claude_code_cli", devConn, "claude-sonnet-4-6", "claude", "acceptEdits", ["Read", "Edit"]),
        tester: roleOf("codex_cli", tConn, "deepseek-reasoner", "deepseek", "plan", ["Read"]),
        reviewer: roleOf("codex_cli", rConn, "gpt-5.4", "gpt", "plan", ["Read"]),
      },
    });
    roleConfigService.saveProjectBinding(project.id, {
      templateId: template.id,
      templateVersion: template.configVersion,
    });
  } finally {
    roleStore.close();
    workbenchStore.close();
  }
  return {
    rootDir,
    dbPath,
    evidenceBaseDir,
    bareRemoteDir,
    userRepoDir,
    projectId,
    cleanup: async () => {
      await rm(rootDir, { recursive: true, force: true });
    },
  };
}

function createBrowserRoleProvider(): ProjectProfileOfflineRoleProvider {
  return {
    design: () => ({
      requirementSummary: "补齐 greet() 空白输入安全回退，保持原有非空问候行为。",
      acceptanceCriteria: [
        { id: "AC-1", description: "非空名称正常返回问候语", verificationMethod: "独立用例验证" },
        { id: "AC-2", description: "空字符串回退为 Hello, world", verificationMethod: "独立用例验证" },
      ],
    }),
    plan: () => ({
      scenarios: ["non-empty-name", "blank-input-fallback"],
      expectedCases: [
        { caseId: "CASE-1", criterionId: "AC-1", title: "非空名称问候", expectedBehavior: "Hello, SoloForge" },
        { caseId: "CASE-2", criterionId: "AC-2", title: "空输入回退", expectedBehavior: "Hello, world" },
      ],
      casesScriptSource: [
        "import path from 'node:path';",
        "import { pathToFileURL } from 'node:url';",
        "const ws = process.env.SOLOFORGE_CLEAN_REPO_DIR;",
        "const mod = await import(pathToFileURL(path.join(ws, 'src', 'greeting.mjs')).href);",
        "const r1 = mod.greet('SoloForge');",
        "const r2 = mod.greet('   ');",
        "const cases = [",
        "  { caseId: 'CASE-1', criterionId: 'AC-1', name: '非空名称问候', passed: r1 === 'Hello, SoloForge', minimalRepro: 'greet(\"SoloForge\")', expected: 'Hello, SoloForge', actual: String(r1), message: null },",
        "  { caseId: 'CASE-2', criterionId: 'AC-2', name: '空输入回退', passed: r2 === 'Hello, world', minimalRepro: 'greet(\"   \")', expected: 'Hello, world', actual: String(r2), message: null },",
        "];",
        "process.stdout.write(JSON.stringify({ cases }) + '\\n');",
        "process.exit(cases.every((c) => c.passed) ? 0 : 1);",
        "",
      ].join("\n"),
    }),
    develop: async ({ workspaceDir }) => {
      await writeFile(
        path.join(workspaceDir, "src", "greeting.mjs"),
        [
          "export function greet(name) {",
          "  const safe = typeof name === 'string' && name.trim().length > 0 ? name.trim() : 'world';",
          "  return `Hello, ${safe}`;",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );
    },
    review: ({ profileEvidence }) => ({
      disposition: "approve",
      criteriaResults: [
        { id: "AC-1", status: "pass", evidence: "已核对非空输入保留原问候语。" },
        { id: "AC-2", status: "pass", evidence: "已核对空白输入回退为 world。" },
      ],
      summary: `浏览器闭环独立审查通过（tree=${profileEvidence.verifiedCandidateTreeSha ?? "unknown"}）。`,
      suggestedCommitMessage: "feat(v05d): 浏览器端到端补齐问候回退逻辑",
    }),
  };
}

describe("V05-D Workbench Supervised Delivery Browser E2E (desktop 1440px & mobile 390px)", () => {
  it("B1: disables supervised_delivery by default when trusted host authorization is OFF", async (t) => {
    const browser = await launchBrowser(t);
    if (browser === null) return;
    t.after(async () => {
      await browser.close();
    });
    const ws = await createBrowserWorkspace("V05D 默认关闭验证项目");
    const server = await startWorkbenchServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ws.dbPath,
      evidenceBaseDir: ws.evidenceBaseDir,
      webDistDir: WEB_DIST_DIR,
      quiet: true,
      notifications: { adapter: new LocalMockNotificationAdapter({ recordHistory: false }) },
    });
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    let ctx: BrowserContext | null = null;
    try {
      ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      page.on("console", (msg) => { if (msg.type() === "error") consoleErrors.push(msg.text()); });
      page.on("pageerror", (err) => pageErrors.push(err.message));

      await page.goto(`${server.url}/?tab=tasks`, { waitUntil: "networkidle" });
      await page.getByRole("button", { name: /新建.*任务/ }).first().click();
      await page.locator("#task-execution-mode").waitFor({ state: "visible" });

      const statusText = await page.getByTestId("supervised-host-auth-status").textContent();
      assert.ok(statusText?.includes("默认关闭"), `Expected default-OFF status text, got: ${String(statusText)}`);
      const supervisedOptionDisabled = await page
        .locator('#task-execution-mode option[value="supervised_delivery"]')
        .isDisabled();
      assert.equal(supervisedOptionDisabled, true, "supervised_delivery option must be disabled by default");
      await assertNoHorizontalOverflow(page, "B1 desktop 1440px");
      assert.deepEqual(consoleErrors, []);
      assert.deepEqual(pageErrors, []);
    } finally {
      if (ctx !== null) await ctx.close();
      await browser.close();
      await server.close();
      await ws.cleanup();
    }
  });

  it("B2 & B3: executes full supervised delivery loop in browser (desktop 1440px & mobile 390px), plus interrupted push restart reconcile & live revocation", async (t) => {
    const browser = await launchBrowser(t);
    if (browser === null) return;
    t.after(async () => {
      await browser.close();
    });
    const ws = await createBrowserWorkspace("V05D 浏览器完整闭环项目");
    let pushTimeoutMs: number | undefined;
    let revoked = false;
    const makeServer = () =>
      startWorkbenchServer({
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
          ...(pushTimeoutMs !== undefined ? { pushTimeoutMs } : {}),
        },
        supervisedDelivery: {
          enabled: true,
          allowedProjectIds: [ws.projectId], scriptProjectIds: [ws.projectId],
          authorizedBy: "v05d-browser-op",
          isRevoked: () => revoked,
          revocationReason: () => (revoked ? "浏览器验收期间已撤销授权" : null),
          execution: { kind: "fake_cli", roleProvider: createBrowserRoleProvider() },
        },
      });

    let server = await makeServer();
    let desktopCtx: BrowserContext | null = null;
    let mobileCtx: BrowserContext | null = null;
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];

    try {
      const repoBefore = captureRepoState(ws.userRepoDir);
      desktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await desktopCtx.newPage();
      page.on("console", (msg) => { if (msg.type() === "error") consoleErrors.push(msg.text()); });
      page.on("pageerror", (err) => pageErrors.push(err.message));

      await page.goto(`${server.url}/?tab=tasks`, { waitUntil: "networkidle" });
      await page.getByRole("button", { name: /新建.*任务/ }).first().click();
      await page.locator("#task-execution-mode").waitFor({ state: "visible" });

      const authStatus = await page.getByTestId("supervised-host-auth-status").textContent();
      assert.ok(authStatus?.includes("可信宿主已授权"), `Expected host-authorized banner, got: ${String(authStatus)}`);

      await page.locator("#task-execution-mode").selectOption("supervised_delivery");
      await page.locator("#task-title").fill("V05D 浏览器受控闭环任务");
      await page.locator("#task-requirement").fill("为 src/greeting.mjs 补齐空白输入安全回退逻辑并经独立审查后交付到临时裸库");
      await page.getByTestId("budget-accept-count-time").check();
      await page.getByRole("button", { name: /检查项目、配置与预算/ }).click();

      await page.getByTestId("preview-execution-disclosure").waitFor({ state: "visible" });
      const disclosureText = await page.getByTestId("preview-execution-disclosure").textContent();
      assert.ok(disclosureText?.includes("可信宿主已授权交付"));
      const previewText = await page.locator("body").innerText();
      assert.match(previewText, /允许在隔离副本执行项目验证脚本/);
      assert.doesNotMatch(previewText, /禁止执行仓库脚本|不驱动真实项目代码|任务意图与固定演练样例/);
      await assertNoHorizontalOverflow(page, "B2 create preview 1440px");

      await page.locator(".confirm-check input[type='checkbox']").check();
      await page.getByRole("button", { name: "确认并启动受控交付任务" }).click();

      // Wait for the task detail tab, open Git Delivery panel, and wait until the 4-role pipeline reaches ready_for_delivery.
      await page.getByRole("tab", { name: "交付摘要与提交建议" }).waitFor({ state: "visible", timeout: 20_000 });
      await page.getByRole("tab", { name: "交付摘要与提交建议" }).click();
      await page.getByTestId("git-delivery-panel").waitFor({ state: "visible", timeout: 15_000 });
      await page.locator('[data-testid="delivery-confirm-checkbox"]:not([disabled])').waitFor({ state: "visible", timeout: 30_000 });
      await page.getByTestId("delivery-host-auth-chip").waitFor({ state: "visible" });
      const hostChipText = await page.getByTestId("delivery-host-auth-chip").textContent();
      assert.ok(hostChipText?.includes("宿主授权：有效"));
      assert.equal(await page.getByTestId("supervised-grant").innerText(), "有效");
      const readyText = await page.locator("body").innerText();
      assert.match(readyText, /模拟 CLI · 仅限临时裸库/);
      assert.doesNotMatch(readyText, /离线模式固定为 false|离线 Mock 演练通过|固定 deliveryFilter 样例/);
      assert.equal(listBareRemoteBranches(ws.bareRemoteDir).size, 1, "No branch before human confirmation");

      // Customize branch, recheck, confirm, and push to temp bare remote.
      const targetBranch = "soloforge/v05d-browser-loop";
      await page.getByTestId("delivery-branch-input").fill(targetBranch);
      await page.getByTestId("delivery-recheck-btn").click();
      await page.getByTestId("delivery-dirty-warning").waitFor({ state: "hidden" });
      await page.getByTestId("delivery-confirm-checkbox").check();
      await page.getByTestId("delivery-execute-btn").click();

      await page.getByTestId("delivery-pushed-banner").waitFor({ state: "visible", timeout: 20_000 });
      const pushedBanner = await page.getByTestId("delivery-pushed-banner").textContent();
      assert.ok(pushedBanner?.includes(targetBranch));
      assert.ok(listBareRemoteBranches(ws.bareRemoteDir).has(`refs/heads/${targetBranch}`));
      assert.deepEqual(captureRepoState(ws.userRepoDir), repoBefore, "User repo must stay untouched");
      await page.getByTestId("supervised-grant").filter({ hasText: "不可重复推送" }).waitFor();
      const invalidReceipt = /当前结论无效|交付授权未就绪|恢复前安全检查未通过|review_authorization_revoked|Task is completed|当前授权有效|拟建目标新分支|候选尚未满足/;
      await page.getByText("历史交付回执", { exact: true }).waitFor();
      assert.doesNotMatch(await page.locator("body").innerText(), invalidReceipt);
      await assertNoHorizontalOverflow(page, "B2 completed delivery 1440px");

      // Mobile 390px layout check on completed task & delivery panel.
      const completedTaskUrl = page.url();
      mobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const mobilePage = await mobileCtx.newPage();
      mobilePage.on("console", (msg) => { if (msg.type() === "error") consoleErrors.push(msg.text()); });
      mobilePage.on("pageerror", (err) => pageErrors.push(err.message));
      await mobilePage.goto(completedTaskUrl, { waitUntil: "networkidle" });
      await mobilePage.getByRole("tab", { name: "交付摘要与提交建议" }).click();
      await mobilePage.getByTestId("delivery-pushed-banner").waitFor({ state: "visible", timeout: 15_000 });
      const mobileText = await mobilePage.locator("body").innerText();
      assert.match(mobileText, /模拟 CLI · 仅限临时裸库/);
      assert.match(mobileText, /历史交付回执/);
      assert.doesNotMatch(mobileText, invalidReceipt);
      assert.doesNotMatch(mobileText, /离线模式固定为 false|离线 Mock 演练通过|固定 deliveryFilter 样例/);
      await assertNoHorizontalOverflow(mobilePage, "B2 completed delivery 390px");
      await mobileCtx.close();
      mobileCtx = null;

      assert.equal(consoleErrors.length, 0, `Unexpected console errors in B2: ${consoleErrors.join(" | ")}`);
      assert.equal(pageErrors.length, 0, `Unexpected page errors in B2: ${pageErrors.join(" | ")}`);

      // B3: Second task with push timeout/disconnect -> server restart -> reconcile -> original-commit retry-push.
      const preReceiveHookPath = path.join(ws.bareRemoteDir, "hooks", "pre-receive");
      await page.goto("about:blank");
      await server.close();
      pushTimeoutMs = 500;
      await writeFile(preReceiveHookPath, "#!/bin/sh\nsleep 3\nexit 1\n", "utf8");
      await chmod(preReceiveHookPath, 0o755);
      server = await makeServer();
      await page.goto(`${server.url}/?tab=tasks`, { waitUntil: "networkidle" });

      await page.getByRole("button", { name: /新建.*任务/ }).first().click();
      await page.locator("#task-execution-mode").selectOption("supervised_delivery");
      await page.locator("#task-title").fill("V05D 浏览器断网重启恢复任务");
      await page.locator("#task-requirement").fill("验证浏览器中断网后重启服务并核对重推原提交");
      await page.getByTestId("budget-accept-count-time").check();
      await page.getByRole("button", { name: /检查项目、配置与预算/ }).click();
      await page.locator(".confirm-check input[type='checkbox']").check();
      await page.getByRole("button", { name: "确认并启动受控交付任务" }).click();

      await page.getByRole("tab", { name: "交付摘要与提交建议" }).waitFor({ state: "visible", timeout: 20_000 });
      await page.getByRole("tab", { name: "交付摘要与提交建议" }).click();
      await page.locator('[data-testid="delivery-confirm-checkbox"]:not([disabled])').waitFor({ state: "visible", timeout: 30_000 });
      const retryBranch = "soloforge/v05d-browser-retry";
      await page.getByTestId("delivery-branch-input").fill(retryBranch);
      await page.getByTestId("delivery-recheck-btn").click();
      await page.getByTestId("delivery-dirty-warning").waitFor({ state: "hidden" });
      await page.getByTestId("delivery-confirm-checkbox").check();
      await page.getByTestId("delivery-execute-btn").click();

      await page.getByTestId("delivery-inspection-box").waitFor({ state: "visible", timeout: 20_000 });
      const retryTaskParam = new URL(page.url()).searchParams.get("task");
      assert.ok(retryTaskParam);
      assert.equal(listBareRemoteBranches(ws.bareRemoteDir).has(`refs/heads/${retryBranch}`), false);

      // Restart server cleanly with slow hook removed and timeout restored.
      await page.goto("about:blank");
      await server.close();
      await rm(preReceiveHookPath, { force: true });
      pushTimeoutMs = undefined;
      server = await makeServer();

      await page.goto(`${server.url}/?tab=tasks&task=${encodeURIComponent(retryTaskParam!)}`, { waitUntil: "networkidle" });
      await page.getByRole("tab", { name: "交付摘要与提交建议" }).click();
      await page.getByTestId("delivery-reconcile-btn").waitFor({ state: "visible", timeout: 15_000 });
      await page.getByTestId("delivery-reconcile-btn").click();
      await page.getByTestId("delivery-retry-checkbox").waitFor({ state: "visible", timeout: 15_000 });
      await page.getByTestId("delivery-retry-checkbox").check();
      await page.getByTestId("delivery-retry-push-btn").click();
      await page.getByTestId("delivery-pushed-banner").waitFor({ state: "visible", timeout: 20_000 });
      assert.ok(listBareRemoteBranches(ws.bareRemoteDir).has(`refs/heads/${retryBranch}`));

      // Live revocation immediately disables supervised_delivery in create panel once capabilities refresh.
      revoked = true;
      await page.getByRole("button", { name: /新建.*任务/ }).first().click();
      await page.locator("#task-execution-mode").waitFor({ state: "visible" });
      await page.getByTestId("supervised-host-auth-status").filter({ hasText: "已撤销" }).waitFor({ state: "visible", timeout: 10_000 });
      const revokedStatus = await page.getByTestId("supervised-host-auth-status").textContent();
      assert.ok(revokedStatus?.includes("已撤销"), `Expected revoked status text, got: ${String(revokedStatus)}`);
      const optionDisabledAfterRevoke = await page
        .locator('#task-execution-mode option[value="supervised_delivery"]')
        .isDisabled();
      assert.equal(optionDisabledAfterRevoke, true);
      await page.getByTestId("delivery-host-auth-chip").filter({ hasText: "已撤销" }).waitFor({ timeout: 10_000 });
      await page.getByText("历史交付回执", { exact: true }).waitFor();
      assert.doesNotMatch(await page.locator("body").innerText(), /当前授权有效|宿主授权：有效|交付授权有效|已具备程序交付授权|当前结论无效/);

      const unexpectedConsoleErrors = consoleErrors.filter(
        (msg) => !msg.includes("status of 503 (Service Unavailable)"),
      );
      assert.deepEqual(unexpectedConsoleErrors, [], `Unexpected console errors: ${unexpectedConsoleErrors.join(" | ")}`);
      assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join(" | ")}`);
    } finally {
      if (mobileCtx !== null) await mobileCtx.close();
      if (desktopCtx !== null) await desktopCtx.close();
      await browser.close();
      await server.close();
      await ws.cleanup();
    }
  });
});
