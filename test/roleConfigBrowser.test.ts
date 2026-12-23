import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "playwright";
import { ProjectService, WorkbenchStore, startWorkbenchServer, type WorkbenchServerHandle } from "../src/workbench.js";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..");
const SHOTS = path.join(REPO_ROOT, "docs", "screenshots", "v03a2");
const UPDATE_SCREENSHOTS = process.env["UPDATE_SOLOFORGE_SCREENSHOTS"] === "1";

function browserExecutable(): { readonly path: string | null; readonly reason: string } {
  const configured = process.env["SOLOFORGE_BROWSER_PATH"] ?? process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH"];
  if (configured !== undefined) return existsSync(configured) ? { path: configured, reason: "" } : { path: null, reason: `配置的浏览器路径不存在：${configured}` };
  const candidates = [
    (() => { try { return chromium.executablePath(); } catch { return undefined; } })(),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
  ].filter((item): item is string => typeof item === "string" && item.length > 0);
  for (const candidate of candidates) if (existsSync(candidate)) return { path: candidate, reason: "" };
  return { path: null, reason: "未找到可执行的 Chromium/Chrome；请设置 SOLOFORGE_BROWSER_PATH。V03-A2 浏览器验证存在环境缺口。" };
}

async function launchBrowser(t: { skip(message: string): void }): Promise<Browser | null> {
  const executable = browserExecutable();
  if (executable.path === null) { t.skip(executable.reason); return null; }
  return chromium.launch({ executablePath: executable.path, headless: true, args: ["--no-sandbox"] });
}

async function takeScreenshot(page: Page, tempDir: string, name: string): Promise<void> {
  const directory = UPDATE_SCREENSHOTS ? SHOTS : path.join(tempDir, "role-config-screenshots");
  await mkdir(directory, { recursive: true });
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: path.join(directory, name), fullPage: true });
}

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
}

async function createRepo(dir: string, name: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  git(dir, "init", "-b", "main"); git(dir, "config", "user.email", "browser-roles@example.invalid"); git(dir, "config", "user.name", "Role Browser Test");
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ name, scripts: { test: "node --test" } }));
  git(dir, "add", "."); git(dir, "commit", "-m", "initial");
  return dir;
}

interface ConnectionInput {
  name: string; provider: string; protocol: string; authType: string; baseUrlEnvVar?: string; credentialEnvVar?: string;
  sessionHomeEnvVar?: string; billingMode: string; viaGateway: boolean; gatewayName?: string; declaredUpstream?: string;
}

async function addConnectionThroughUi(page: Page, input: ConnectionInput): Promise<void> {
  await page.getByRole("button", { name: "＋ 新增连接", exact: true }).click();
  await page.locator("#connection-name").fill(input.name);
  await page.locator("#connection-provider").selectOption(input.provider);
  await page.locator("#connection-protocol").selectOption(input.protocol);
  await page.locator("#connection-auth").selectOption(input.authType);
  if (input.baseUrlEnvVar !== undefined) await page.locator("#connection-base-env").fill(input.baseUrlEnvVar);
  if (input.sessionHomeEnvVar !== undefined) await page.locator("#connection-session-home").fill(input.sessionHomeEnvVar);
  if (input.credentialEnvVar !== undefined) await page.locator("#connection-credential").fill(input.credentialEnvVar);
  await page.locator("#connection-billing").selectOption(input.billingMode);
  if (input.viaGateway) await page.locator(".gateway-check input").check();
  else await page.locator(".gateway-check input").uncheck();
  if (input.gatewayName !== undefined) await page.locator("#connection-gateway-name").fill(input.gatewayName);
  if (input.declaredUpstream !== undefined) await page.locator("#connection-upstream").fill(input.declaredUpstream);
  await page.getByRole("button", { name: "保存连接", exact: true }).click();
  await page.locator(".connection-card").filter({ hasText: input.name }).waitFor();
}

describe("V03-A2 real browser role configuration", () => {
  it("configures connections and four roles, recovers conflicts, isolates project overrides, freezes snapshots and fits narrow screens", async (t) => {
    const browser = await launchBrowser(t);
    if (browser === null) return;
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-role-browser-"));
    let server: WorkbenchServerHandle | undefined;
    try {
      const db = path.join(tmp, "workbench.sqlite");
      const repoA = await createRepo(path.join(tmp, "role-repo-a"), "role-repo-a");
      const repoB = await createRepo(path.join(tmp, "role-repo-b"), "role-repo-b");
      const projectStore = new WorkbenchStore(db);
      const projectService = new ProjectService(projectStore);
      await projectService.create({ path: repoA, name: "Role Project A" });
      await projectService.create({ path: repoB, name: "Role Project B" });
      projectStore.close();
      server = await startWorkbenchServer({ port: 0, dbPath: db, webDistDir: path.join(REPO_ROOT, "web", "dist"), quiet: true });
      const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, locale: "zh-CN" });
      const page = await context.newPage();
      const runtimeErrors: string[] = [];
      page.on("pageerror", (error) => runtimeErrors.push(error.message));
      page.on("console", (message) => { if (message.type() === "error" && !message.text().includes("Failed to load resource")) runtimeErrors.push(message.text()); });

      await page.goto(server.url, { waitUntil: "domcontentloaded", timeout: 15_000 });
      await page.getByRole("button", { name: "角色设置", exact: true }).click();
      await page.getByRole("heading", { name: "工具、连接与四角色配置", exact: true }).waitFor();
      await page.getByRole("button", { name: /连接管理/, exact: false }).click();
      const connectionInputs: ConnectionInput[] = [
        { name: "OpenAI Designer", provider: "openai_direct", protocol: "openai_responses_compatible", authType: "account_session_home_env", sessionHomeEnvVar: "SOLOFORGE_BROWSER_DESIGNER_HOME", billingMode: "subscription_quota", viaGateway: false, declaredUpstream: "OpenAI (ChatGPT Subscription)" },
        { name: "Gemini Compatible Gateway", provider: "gemini_via_compatible_gateway", protocol: "anthropic_messages_compatible", authType: "auth_token_env", baseUrlEnvVar: "SOLOFORGE_BROWSER_GEMINI_BASE_URL", credentialEnvVar: "SOLOFORGE_BROWSER_GEMINI_TOKEN", billingMode: "gateway_billed", viaGateway: true, gatewayName: "Browser Test Gateway", declaredUpstream: "gemini-api" },
        { name: "DeepSeek Official Tester", provider: "deepseek_official", protocol: "openai_responses_compatible", authType: "api_key_env", baseUrlEnvVar: "SOLOFORGE_BROWSER_DEEPSEEK_BASE_URL", credentialEnvVar: "SOLOFORGE_BROWSER_DEEPSEEK_API_KEY", billingMode: "api_pay_as_you_go", viaGateway: false, declaredUpstream: "DeepSeek Official" },
        { name: "OpenAI Reviewer", provider: "openai_direct", protocol: "openai_responses_compatible", authType: "account_session_home_env", sessionHomeEnvVar: "SOLOFORGE_BROWSER_REVIEWER_HOME", billingMode: "subscription_quota", viaGateway: false, declaredUpstream: "OpenAI (ChatGPT Subscription)" },
      ];
      for (const input of connectionInputs) await addConnectionThroughUi(page, input);
      await takeScreenshot(page, tmp, "01-connections-desktop.png");

      const loadsBundle = async () => page.evaluate(async () => await (await fetch("/api/configuration")).json() as {
        connections: { id: string; name: string; configVersion: number }[]; templates: { id: string; name: string; configVersion: number; roles: Record<string, { connectionId: string; connectionVersion: number; timeoutMs: number; requestedModel: string }> }[];
        projectBindings: { projectId: string; configVersion: number; roleOverrides: Record<string, unknown> }[]; snapshots: { id: string }[]; invalidSnapshots: { snapshotId: string }[];
      });
      let bundle = await loadsBundle();
      assert.equal(bundle.connections.length, 4);
      const connectionId = (name: string): string => {
        const found = bundle.connections.find((item) => item.name === name);
        assert.ok(found !== undefined, `missing connection ${name}`);
        return found.id;
      };
      const reviewerConnectionId = connectionId("OpenAI Reviewer");
      const designerConnectionId = connectionId("OpenAI Designer");

      await page.getByRole("button", { name: /个人模板/ }).click();
      await page.getByRole("button", { name: "新建第一个模板", exact: true }).click();
      await page.locator("#template-name").fill("Browser Daily Four Roles");
      await page.locator("#template-description").fill("真实 Chrome 配置的四角色模板");
      const fillRole = async (role: string, tool: string, connectionName: string, model: string, family: string): Promise<void> => {
        await page.locator(`#create-${role}-tool`).selectOption(tool);
        await page.locator(`#create-${role}-connection`).selectOption(connectionId(connectionName));
        await page.locator(`#create-${role}-model`).fill(model);
        await page.locator(`#create-${role}-family`).fill(family);
      };
      await fillRole("designer", "codex_cli", "OpenAI Designer", "gpt-6.3-astra", "openai");
      await fillRole("developer", "claude_code_cli", "Gemini Compatible Gateway", "gemini-2.5-pro", "gemini");
      await fillRole("tester", "codex_cli", "DeepSeek Official Tester", "deepseek-chat", "deepseek");
      await fillRole("reviewer", "codex_cli", "OpenAI Reviewer", "gpt-6.3-astra", "openai");
      await page.getByRole("button", { name: "保存四角色模板", exact: true }).click();
      await page.getByText("四角色模板已保存；实际模型与连接仍未核验。").waitFor();
      await page.locator(".role-overview").first().waitFor();
      assert.equal(await page.locator(".role-overview").count(), 4);
      await takeScreenshot(page, tmp, "02-four-role-template-desktop.png");

      const developerCard = page.locator(".role-overview").filter({ hasText: "开发 Developer" });
      await developerCard.getByRole("button", { name: "编辑此角色", exact: true }).click();
      await developerCard.locator("#edit-developer-model").fill("gemini-2.5-flash");
      await developerCard.locator("#edit-developer-timeout").fill("90000");
      await developerCard.getByRole("button", { name: "保存此角色", exact: true }).click();
      await page.getByText("开发 Developer 配置已保存；其他三个角色未改变。").waitFor();
      bundle = await loadsBundle();
      const template = bundle.templates[0];
      assert.ok(template !== undefined);
      assert.equal(template.roles["developer"]?.timeoutMs, 90_000);
      assert.equal(template.roles["developer"]?.requestedModel, "gemini-2.5-flash");
      assert.equal(template.roles["designer"]?.timeoutMs, 60_000);
      assert.equal(template.roles["tester"]?.timeoutMs, 60_000);
      assert.equal(template.roles["reviewer"]?.timeoutMs, 60_000);
      assert.equal(template.roles["designer"]?.connectionId, connectionId("OpenAI Designer"));
      assert.equal(template.roles["reviewer"]?.connectionId, reviewerConnectionId);
      assert.notEqual(template.roles["designer"]?.connectionId, template.roles["reviewer"]?.connectionId);

      // Switching roles or templates clears the previous draft instead of carrying it into the new target.
      await developerCard.getByRole("button", { name: "编辑此角色", exact: true }).click();
      await developerCard.locator("#edit-developer-model").fill("draft-must-not-leak");
      const designerCard = page.locator(".role-overview").filter({ hasText: "设计 Designer" });
      await designerCard.getByRole("button", { name: "编辑此角色", exact: true }).click();
      assert.equal(await developerCard.locator("#edit-developer-model").count(), 0);
      assert.equal(await designerCard.locator("#edit-designer-model").inputValue(), "gpt-6.3-astra");
      await designerCard.getByRole("button", { name: "取消", exact: true }).click();
      await page.evaluate(async ({ sourceTemplateId }) => {
        const current = await (await fetch("/api/configuration")).json() as { templates: { id: string; description: string | null; roles: unknown }[] };
        const source = current.templates.find((item) => item.id === sourceTemplateId);
        if (source === undefined) throw new Error("source template missing");
        const response = await fetch("/api/configuration/templates", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "Temporary Second Template", description: "draft isolation fixture", independencePolicy: "strict_cross_model", roles: source.roles }) });
        if (!response.ok) throw new Error(`second template create failed: ${String(response.status)}`);
      }, { sourceTemplateId: template.id });
      await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
      await page.getByRole("button", { name: "角色设置", exact: true }).click();
      await page.getByRole("heading", { name: "工具、连接与四角色配置", exact: true }).waitFor();
      await page.getByRole("button", { name: /个人模板/ }).click();
      await page.locator(".template-item").filter({ hasText: "Browser Daily Four Roles" }).click();
      const reloadedDeveloper = page.locator(".role-overview").filter({ hasText: "开发 Developer" });
      await reloadedDeveloper.getByRole("button", { name: "编辑此角色", exact: true }).click();
      await reloadedDeveloper.locator("#edit-developer-model").fill("template-switch-draft");
      await page.locator(".template-item").filter({ hasText: "Temporary Second Template" }).click();
      assert.equal(await page.locator(".inline-role-editor").count(), 0, "switching templates must close and discard the previous role draft");
      await page.locator(".template-item").filter({ hasText: "Browser Daily Four Roles" }).click();
      await page.locator(".role-overview").filter({ hasText: "开发 Developer" }).getByRole("button", { name: "编辑此角色", exact: true }).click();
      assert.equal(await page.locator("#edit-developer-model").inputValue(), "gemini-2.5-flash");
      await page.locator(".role-overview").filter({ hasText: "开发 Developer" }).getByRole("button", { name: "取消", exact: true }).click();
      await page.locator(".template-item").filter({ hasText: "Temporary Second Template" }).click();
      await page.getByRole("button", { name: "删除", exact: true }).click();
      await page.getByRole("button", { name: "确认删除模板", exact: true }).click();
      await page.getByText("模板已删除。").waitFor();
      await page.waitForFunction(() => document.querySelectorAll(".template-item").length === 1);
      await page.locator(".template-item").filter({ hasText: "Browser Daily Four Roles" }).click();

      // Edit a shared connection while another actor updates it first; recover through the explicit conflict reload.
      await page.getByRole("button", { name: /连接管理/ }).click();
      const reviewerConnectionCard = page.locator(".connection-card").filter({ hasText: "OpenAI Reviewer" });
      await reviewerConnectionCard.getByRole("button", { name: "编辑", exact: true }).click();
      await page.locator("#connection-name").fill("Reviewer Stale UI Draft");
      const designerUpdateStatus = await page.evaluate(async (id) => {
        const response = await fetch(`/api/configuration/connections/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ expectedConfigVersion: 1, name: "OpenAI Designer Server Updated" }) });
        return response.status;
      }, designerConnectionId);
      assert.equal(designerUpdateStatus, 200);
      const serverUpdate = await page.evaluate(async (id) => {
        const response = await fetch(`/api/configuration/connections/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ expectedConfigVersion: 1, name: "OpenAI Reviewer Server Updated" }) });
        return response.status;
      }, reviewerConnectionId);
      assert.equal(serverUpdate, 200);
      await page.getByRole("button", { name: "保存连接", exact: true }).click();
      await page.getByRole("alert").filter({ hasText: "连接配置已被其他操作更新" }).waitFor();
      await page.getByRole("button", { name: "重新载入连接列表", exact: true }).click();
      await page.locator(".connection-card").filter({ hasText: "OpenAI Reviewer Server Updated" }).waitFor();
      await page.locator(".connection-card").filter({ hasText: "OpenAI Designer Server Updated" }).waitFor();

      // Both Designer and Reviewer references become stale. Repairing one must not be deadlocked by the other.
      await page.getByRole("button", { name: /个人模板/ }).click();
      const reviewerCard = page.locator(".role-overview").filter({ hasText: "验收 Reviewer" });
      const designerStaleCard = page.locator(".role-overview").filter({ hasText: "设计 Designer" });
      await reviewerCard.getByText(/引用 v1 已过期/).waitFor();
      await designerStaleCard.getByText(/引用 v1 已过期/).waitFor();
      await reviewerCard.getByRole("button", { name: "编辑此角色", exact: true }).click();
      await reviewerCard.getByRole("button", { name: "保存此角色", exact: true }).click();
      await page.getByText("验收 Reviewer 配置已保存；其他三个角色未改变。").waitFor();
      bundle = await loadsBundle();
      assert.equal(bundle.templates[0]?.roles["reviewer"]?.connectionVersion, 2);
      assert.equal(bundle.templates[0]?.roles["designer"]?.connectionVersion, 1, "repairing Reviewer must not silently upgrade Designer");
      await designerStaleCard.getByText(/引用 v1 已过期/).waitFor();
      await designerStaleCard.getByRole("button", { name: "编辑此角色", exact: true }).click();
      await designerStaleCard.getByRole("button", { name: "保存此角色", exact: true }).click();
      await page.getByText("设计 Designer 配置已保存；其他三个角色未改变。").waitFor();
      bundle = await loadsBundle();
      assert.equal(bundle.templates[0]?.roles["designer"]?.connectionVersion, 2);
      assert.equal(bundle.templates[0]?.roles["reviewer"]?.connectionVersion, 2);
      assert.equal(bundle.templates[0]?.roles["reviewer"]?.connectionId, reviewerConnectionId);

      // Project binding and override stay local to Project A; switching projects discards any open override draft.
      await page.getByRole("button", { name: "项目", exact: true }).click();
      await page.locator(".project-item").filter({ hasText: "Role Project A" }).click();
      await page.getByRole("heading", { name: "默认模板、项目覆盖与硬性边界", exact: true }).waitFor();
      await page.locator("select[id^='project-template-']").selectOption(template.id);
      await page.getByRole("button", { name: "绑定模板", exact: true }).click();
      await page.getByText("项目默认模板已绑定；只影响当前项目。").waitFor();
      const projectDeveloper = page.locator(".role-row").filter({ hasText: "开发 Developer" });
      await projectDeveloper.getByRole("button", { name: "设置覆盖", exact: true }).click();
      await projectDeveloper.getByLabel("单阶段超时（毫秒）").fill("123456");
      await page.locator(".project-item").filter({ hasText: "Role Project B" }).click();
      await page.getByText(/当前项目：Role Project B/).waitFor();
      await page.locator(".project-item").filter({ hasText: "Role Project A" }).click();
      await page.getByText(/当前项目：Role Project A/).waitFor();
      assert.equal(await page.locator(".override-editor").count(), 0, "switching projects must discard the open override draft");
      await page.locator(".role-row").filter({ hasText: "开发 Developer" }).getByRole("button", { name: "设置覆盖", exact: true }).click();
      await page.locator(".role-row").filter({ hasText: "开发 Developer" }).getByLabel("单阶段超时（毫秒）").fill("120000");
      await page.locator(".role-row").filter({ hasText: "开发 Developer" }).getByRole("button", { name: "保存项目覆盖", exact: true }).click();
      await page.getByText("开发 Developer 项目覆盖已保存；个人模板与其他项目未改变。").waitFor();
      await page.getByText("项目覆盖：超时").waitFor();
      await page.getByRole("button", { name: "检查当前项目生效配置", exact: true }).click();
      await page.locator(".project-resolution").waitFor();
      assert.match(await page.locator(".project-resolution").innerText(), /配置结构有效/);
      assert.match(await page.locator(".project-resolution").innerText(), /实际模型未核验/);
      assert.match(await page.locator(".project-resolution").innerText(), /执行未授权/);
      await takeScreenshot(page, tmp, "03-project-role-overrides-desktop.png");
      await page.locator(".project-item").filter({ hasText: "Role Project B" }).click();
      await page.getByText(/当前项目：Role Project B/).waitFor();
      await page.getByText("当前项目尚未绑定模板").waitFor();
      assert.equal(await page.locator(".role-row").count(), 0);
      await page.locator(".project-item").filter({ hasText: "Role Project A" }).click();
      await page.getByText("项目覆盖：超时").waitFor();
      await page.locator(".role-row").filter({ hasText: "开发 Developer" }).getByRole("button", { name: "清除覆盖，恢复继承", exact: true }).click();
      await page.getByText("开发 Developer 已清除项目覆盖，恢复继承模板。").waitFor();

      // Switch the template policy so the preview can exercise explicit policy changes.
      bundle = await loadsBundle();
      const currentTemplate = bundle.templates[0];
      assert.ok(currentTemplate !== undefined);
      const policyChangeStatus = await page.evaluate(async ({ id, configVersion }) => {
        const response = await fetch(`/api/configuration/templates/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ expectedConfigVersion: configVersion, independencePolicy: "independent_session" }) });
        return response.status;
      }, { id: currentTemplate.id, configVersion: currentTemplate.configVersion });
      assert.equal(policyChangeStatus, 200);

      // Effective preview, override cancellation/visibility, policy invalidation, stale freeze, and narrow layout.
      await page.getByRole("button", { name: "角色设置", exact: true }).click();
      await page.getByRole("heading", { name: "工具、连接与四角色配置", exact: true }).waitFor();
      await page.getByRole("button", { name: "生效预览", exact: true }).click();
      await page.locator("#preview-template").selectOption(template.id);
      await page.getByRole("button", { name: "检查配置", exact: true }).click();
      await page.locator(".status-grid").waitFor();
      assert.match(await page.locator(".independence-card").first().innerText(), /真实会话未核验/);
      assert.doesNotMatch(await page.locator(".warnings").innerText(), /当前仅满足独立会话策略/);
      assert.match(await page.locator(".warnings").innerText(), /独立会话策略尚未通过/);

      // Switching policy invalidates the checked preview immediately.
      await page.locator("#preview-policy").selectOption("strict_cross_model");
      assert.equal(await page.locator(".status-grid").count(), 0);
      assert.equal(await page.getByRole("button", { name: "冻结不可变快照", exact: true }).isDisabled(), true);
      await page.getByRole("button", { name: "检查配置", exact: true }).click();
      await page.locator(".status-grid").waitFor();
      assert.match(await page.locator(".status-grid").innerText(), /连接可用[\s\S]*未核验/);
      assert.match(await page.locator(".status-grid").innerText(), /实际模型[\s\S]*未核验/);
      assert.match(await page.locator(".independence-card").first().innerText(), /真实会话未核验/);
      assert.match(await page.locator(".independence-card").first().innerText(), /配置预检[\s\S]*无冲突（配置层）/);
      assert.match(await page.locator(".independence-card").first().innerText(), /尚未执行 \/ 无证据/);
      assert.match(await page.locator(".tester-card").innerText(), /Tester 独立性/);
      assert.equal(await page.getByRole("button", { name: /核验通过/ }).count(), 0);

      // Selecting "no override" clears only the previously edited role; explicit cancel controls remain visible.
      await page.locator("#preview-override-role").selectOption("developer");
      await page.locator("#single-override-model").fill("gemini-2.5-pro-preview");
      assert.match(await page.locator(".active-overrides").innerText(), /开发 Developer/);
      await page.locator("#preview-override-role").selectOption("");
      assert.equal(await page.locator(".active-overrides").count(), 0, "choosing no override must clear the previous role override");
      await page.getByRole("button", { name: "检查配置", exact: true }).click();
      await page.locator(".status-grid").waitFor();
      assert.match(await page.locator(".role-result").filter({ hasText: "开发 Developer" }).innerText(), /gemini-2\.5-flash/);

      await page.locator("#preview-override-role").selectOption("developer");
      await page.locator("#single-override-model").fill("gemini-2.5-pro-preview");
      await page.locator("#preview-override-role").selectOption("reviewer");
      await page.locator("#single-override-model").fill("gpt-6.3-astra-preview");
      assert.equal(await page.locator(".override-chip").count(), 2);
      assert.match(await page.locator(".active-overrides").innerText(), /验收 Reviewer/);
      await page.locator("#preview-override-role").selectOption("");
      assert.equal(await page.locator(".override-chip").count(), 1, "cancelling Reviewer must preserve Developer override");
      assert.match(await page.locator(".active-overrides").innerText(), /开发 Developer/);
      assert.doesNotMatch(await page.locator(".active-overrides").innerText(), /验收 Reviewer/);
      await page.getByRole("button", { name: "检查配置", exact: true }).click();
      await page.locator(".role-result").filter({ hasText: "开发 Developer" }).getByText("gemini-2.5-pro-preview").waitFor();
      await page.locator("#preview-override-role").selectOption("developer");
      await page.getByRole("button", { name: "清除当前角色单次覆盖", exact: true }).click();
      assert.equal(await page.locator(".active-overrides").count(), 0);
      assert.equal(await page.locator(".status-grid").count(), 0);
      await page.getByRole("button", { name: "检查配置", exact: true }).click();
      await page.locator(".status-grid").waitFor();
      assert.match(await page.locator(".role-result").filter({ hasText: "开发 Developer" }).innerText(), /gemini-2\.5-flash/);

      await page.locator("#preview-override-role").selectOption("reviewer");
      await page.locator("#single-override-model").fill("gpt-6.3-astra-preview");
      await page.locator("#preview-override-role").selectOption("developer");
      await page.locator("#single-override-model").fill("gemini-2.5-pro-preview");
      await page.getByRole("button", { name: "清除全部单次覆盖", exact: true }).click();
      assert.equal(await page.locator(".active-overrides").count(), 0);
      assert.equal(await page.locator(".status-grid").count(), 0);

      await page.locator("#preview-override-role").selectOption("developer");
      await page.locator("#single-override-model").fill("gemini-2.5-pro-preview");
      await page.getByRole("button", { name: "检查配置", exact: true }).click();
      await page.locator(".role-result").filter({ hasText: "开发 Developer" }).getByText("gemini-2.5-pro-preview").waitFor();
      bundle = await loadsBundle();
      assert.equal(bundle.templates[0]?.roles["developer"]?.requestedModel, "gemini-2.5-flash");

      // Another client changes the template after preview; the old preview must not freeze the new model/timeout.
      const previewVersion = bundle.templates[0]?.configVersion;
      assert.equal(typeof previewVersion, "number");
      const serverTemplateChange = await page.evaluate(async ({ id, configVersion }) => {
        const response = await fetch(`/api/configuration/templates/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ expectedConfigVersion: configVersion, description: "changed by another client after preview" }) });
        return response.status;
      }, { id: template.id, configVersion: previewVersion });
      assert.equal(serverTemplateChange, 200);
      await page.getByRole("button", { name: "冻结不可变快照", exact: true }).click();
      await page.locator(".inline-banner.error").filter({ hasText: "配置在预览后已发生变化" }).waitFor();
      bundle = await loadsBundle();
      assert.equal(bundle.snapshots.length, 0);
      await page.getByRole("button", { name: "检查配置", exact: true }).click();
      await page.locator(".status-grid").waitFor();
      await page.getByRole("button", { name: "冻结不可变快照", exact: true }).click();
      await page.getByText(/已冻结不可变快照 cfg-/).waitFor();
      await page.locator(".snapshot-row").first().waitFor();
      await page.getByRole("button", { name: "检查配置", exact: true }).click();
      await page.locator(".status-grid").waitFor();
      await takeScreenshot(page, tmp, "04-effective-config-preview-desktop.png");

      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(100);
      const overflow = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
      assert.ok(overflow.scroll <= overflow.client + 1, `V03-A2 narrow overflow ${JSON.stringify(overflow)}`);
      await takeScreenshot(page, tmp, "05-effective-config-preview-mobile.png");

      await server.close();
      server = await startWorkbenchServer({ port: 0, dbPath: db, webDistDir: path.join(REPO_ROOT, "web", "dist"), quiet: true });
      await page.goto(server.url, { waitUntil: "domcontentloaded", timeout: 15_000 });
      await page.getByRole("button", { name: "角色设置", exact: true }).click();
      await page.getByRole("heading", { name: "工具、连接与四角色配置", exact: true }).waitFor();
      bundle = await loadsBundle();
      assert.equal(bundle.connections.length, 4);
      assert.equal(bundle.templates.length, 1);
      assert.equal(bundle.snapshots.length, 1);
      assert.equal(bundle.invalidSnapshots.length, 0);
      await page.getByRole("button", { name: "生效预览", exact: true }).click();
      await page.locator(".snapshot-row").first().waitFor();
      assert.deepEqual(runtimeErrors, []);
      await context.close();
    } finally {
      await browser.close().catch(() => {});
      if (server !== undefined) await server.close().catch(() => {});
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
