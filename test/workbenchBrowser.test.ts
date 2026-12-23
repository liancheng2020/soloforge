import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "playwright";
import { startWorkbenchServer, type WorkbenchServerHandle } from "../src/workbench.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(CURRENT_DIR, "..", "..");
const SHOTS = path.join(REPO_ROOT, "docs", "screenshots", "v03a1");
const UPDATE_SCREENSHOTS = process.env["UPDATE_SOLOFORGE_SCREENSHOTS"] === "1";

function browserExecutable(): { readonly path: string | null; readonly reason: string } {
  const configured = process.env["SOLOFORGE_BROWSER_PATH"] ?? process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH"];
  if (configured !== undefined) {
    return existsSync(configured)
      ? { path: configured, reason: "" }
      : { path: null, reason: `配置的浏览器路径不存在：${configured}。请修正 SOLOFORGE_BROWSER_PATH 或 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH。` };
  }
  const candidates = [
    (() => { try { return chromium.executablePath(); } catch { return undefined; } })(),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter((item): item is string => typeof item === "string" && item.length > 0);
  for (const candidate of candidates) if (existsSync(candidate)) return { path: candidate, reason: "" };
  return { path: null, reason: "未找到可执行的 Chromium/Chrome；请设置 SOLOFORGE_BROWSER_PATH。浏览器交互验证存在环境缺口，未以静态断言替代。" };
}

async function takeScreenshot(page: Page, tempDir: string, name: string): Promise<void> {
  const directory = UPDATE_SCREENSHOTS ? SHOTS : path.join(tempDir, "browser-screenshots");
  await mkdir(directory, { recursive: true });
  await page.screenshot({ path: path.join(directory, name), fullPage: true });
}

function git(repo: string, ...args: string[]): void {
  execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
}

async function createBrowserRepo(repo: string, packageName: string): Promise<void> {
  await mkdir(repo, { recursive: true });
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.email", "browser@example.invalid");
  git(repo, "config", "user.name", "Browser Test");
  await writeFile(path.join(repo, "package.json"), JSON.stringify({
    name: packageName,
    scripts: { typecheck: "tsc --noEmit", test: "node --test", build: "tsc" },
    devDependencies: { typescript: "^5.8.0" },
  }, null, 2));
  await writeFile(path.join(repo, "tsconfig.json"), "{}\n");
  await writeFile(path.join(repo, "package-lock.json"), "{}\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "initial");
}

async function launchBrowser(t: { skip(message: string): void }): Promise<Browser | null> {
  const executable = browserExecutable();
  if (executable.path === null) {
    t.skip(executable.reason);
    return null;
  }
  return chromium.launch({ executablePath: executable.path, headless: true, args: ["--no-sandbox"] });
}

async function registerThroughUi(page: Page, repo: string, name: string, commands: readonly ("typecheck" | "test" | "build")[]): Promise<void> {
  await page.getByLabel("本地仓库路径").fill(repo);
  await page.getByRole("button", { name: "只读检查", exact: true }).click();
  await page.getByText("识别完成").waitFor();
  assert.match(await page.locator(".inspection").innerText(), /npm run typecheck/);
  await page.locator("#project-name").fill(name);
  for (const command of commands) await page.getByLabel(command).check();
  await page.getByLabel("允许修改范围").fill("src/**\ntests/**");
  await page.getByRole("button", { name: "保存档案并切换" }).click();
  await page.getByText("项目档案已保存并设为当前项目。").waitFor();
}

describe("V03-A1 real browser workbench interaction", () => {
  it("registers, edits and reloads a real temp Git repo on desktop and narrow screens with temporary-by-default screenshots", async (t) => {
    const browser = await launchBrowser(t);
    if (browser === null) return;
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-workbench-browser-"));
    let server: WorkbenchServerHandle | undefined;
    try {
      const repo = path.join(tmp, "browser-repo");
      await createBrowserRepo(repo, "browser-project");
      server = await startWorkbenchServer({ port: 0, dbPath: path.join(tmp, "workbench.sqlite"), webDistDir: path.join(REPO_ROOT, "web", "dist"), quiet: true });
      const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, locale: "zh-CN" });
      const page = await context.newPage();
      const runtimeErrors: string[] = [];
      page.on("pageerror", (error) => runtimeErrors.push(error.message));
      page.on("console", (message) => { if (message.type() === "error" && !message.text().includes("Failed to load resource")) runtimeErrors.push(message.text()); });
      await page.goto(server.url, { waitUntil: "domcontentloaded", timeout: 15_000 });
      await page.getByRole("heading", { name: "还没有登记本地项目" }).waitFor();
      await takeScreenshot(page, tmp, "01-home-empty-desktop.png");
      await page.getByRole("button", { name: "登记第一个项目" }).click();
      await page.getByLabel("本地仓库路径").fill(repo);
      await page.getByRole("button", { name: "只读检查", exact: true }).click();
      await page.getByText("识别完成").waitFor();
      assert.match(await page.locator(".inspection").innerText(), /npm run typecheck/);
      await page.locator("#project-name").fill("浏览器验证项目");
      await page.getByLabel("typecheck").check();
      await page.getByLabel("test").check();
      await page.getByLabel("允许修改范围").fill("src/**\ntests/**");
      await takeScreenshot(page, tmp, "02-project-registration-desktop.png");
      await page.getByRole("button", { name: "保存档案并切换" }).click();
      await page.getByText("项目档案已保存并设为当前项目。").waitFor();
      await page.getByRole("heading", { name: "浏览器验证项目", exact: true }).waitFor();
      await page.getByRole("button", { name: "项目", exact: true }).click();
      await page.getByRole("heading", { name: "浏览器验证项目", exact: true }).waitFor();
      await page.getByRole("button", { name: "任务", exact: true }).click();
      await page.getByRole("heading", { name: "Web 任务创建与追踪", exact: true }).waitFor();
      const createTask = page.getByRole("button", { name: "＋ 新建离线任务", exact: true });
      await createTask.waitFor();
      assert.equal(await createTask.isDisabled(), false);
      await page.getByRole("button", { name: "项目", exact: true }).click();
      assert.match(await page.locator(".detail").innerText(), /npm run typecheck/);
      await page.getByRole("button", { name: "编辑", exact: true }).click();
      await page.getByLabel("档案名称").fill("浏览器验证项目 · 已更新");
      await page.getByLabel("备注").fill("重启后应保留");
      await page.getByRole("button", { name: "保存修改" }).click();
      await page.getByText("项目设置已保存。").waitFor();
      await page.getByRole("heading", { name: "浏览器验证项目 · 已更新" }).waitFor();
      await takeScreenshot(page, tmp, "03-project-detail-desktop.png");
      await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
      await page.getByRole("button", { name: "项目", exact: true }).click();
      await page.getByRole("heading", { name: "浏览器验证项目 · 已更新" }).waitFor();
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(100);
      const overflow = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
      assert.ok(overflow.scroll <= overflow.client + 1, `Narrow layout overflow ${JSON.stringify(overflow)}`);
      await takeScreenshot(page, tmp, "04-project-detail-mobile.png");
      await page.getByRole("button", { name: "＋ 登记项目" }).click();
      await page.getByLabel("本地仓库路径").fill(path.join(tmp, "does-not-exist"));
      await page.getByRole("button", { name: "只读检查", exact: true }).click();
      await page.getByRole("alert").waitFor();
      assert.match(await page.getByRole("alert").innerText(), /不存在|无法访问/);
      await takeScreenshot(page, tmp, "05-error-recovery-mobile.png");
      assert.deepEqual(runtimeErrors, []);
      await context.close();
    } finally {
      await browser.close().catch(() => {});
      if (server !== undefined) await server.close().catch(() => {});
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("isolates two-project drafts, invalidates stale inspection, resolves refresh conflicts and survives service restart on desktop and narrow screens", async (t) => {
    const browser = await launchBrowser(t);
    if (browser === null) return;
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-workbench-multiproject-"));
    let server: WorkbenchServerHandle | undefined;
    try {
      const repoA = path.join(tmp, "repo-a");
      const repoB = path.join(tmp, "repo-b");
      const db = path.join(tmp, "workbench.sqlite");
      await createBrowserRepo(repoA, "browser-project-a");
      await createBrowserRepo(repoB, "browser-project-b");
      server = await startWorkbenchServer({ port: 0, dbPath: db, webDistDir: path.join(REPO_ROOT, "web", "dist"), quiet: true });
      const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, locale: "zh-CN" });
      const page = await context.newPage();
      const runtimeErrors: string[] = [];
      page.on("pageerror", (error) => runtimeErrors.push(error.message));
      page.on("console", (message) => { if (message.type() === "error" && !message.text().includes("Failed to load resource")) runtimeErrors.push(message.text()); });

      let releaseOldInspection!: () => void;
      const oldInspectionGate = new Promise<void>((resolve) => { releaseOldInspection = resolve; });
      let oldInspectionStarted!: () => void;
      const oldInspectionStartedPromise = new Promise<void>((resolve) => { oldInspectionStarted = resolve; });
      let delayFirstInspection = true;
      await page.route("**/api/projects/inspect", async (route) => {
        if (delayFirstInspection) {
          delayFirstInspection = false;
          oldInspectionStarted();
          await oldInspectionGate;
        }
        await route.continue();
      });

      await page.goto(server.url, { waitUntil: "domcontentloaded", timeout: 15_000 });
      await page.getByRole("button", { name: "登记第一个项目" }).click();
      await page.locator("#repo-path").fill(repoA);
      await page.getByRole("button", { name: "只读检查", exact: true }).click();
      await oldInspectionStartedPromise;
      await page.locator("#repo-path").fill(repoB);
      assert.equal(await page.locator(".inspection").count(), 0, "changing the path must immediately invalidate the old inspection");
      assert.equal(await page.getByRole("button", { name: "保存档案并切换" }).count(), 0);
      releaseOldInspection();
      await page.waitForTimeout(200);
      assert.equal(await page.locator(".inspection").count(), 0, "a late old inspection response must not revalidate the new path");

      await page.locator("#repo-path").fill(repoA);
      await page.getByRole("button", { name: "只读检查", exact: true }).click();
      await page.getByText("识别完成").waitFor();
      await page.locator("#project-name").fill("A 专属登记草稿");
      await page.locator("#allowed").fill("a-only/**");
      await page.locator("#forbidden").fill("a-secrets/**");
      await page.locator("#notes").fill("A-only note");
      await page.getByLabel("typecheck").check();
      await page.locator("#repo-path").fill(repoB);
      assert.equal(await page.locator(".inspection").count(), 0, "editing a checked path must discard the old inspection");
      assert.equal(await page.getByRole("button", { name: "保存档案并切换" }).count(), 0);
      await page.getByRole("button", { name: "只读检查", exact: true }).click();
      await page.getByText("识别完成").waitFor();
      assert.equal(await page.locator("#project-name").inputValue(), "repo-b", "repository A's custom name must not leak into repository B");
      assert.equal(await page.locator("#allowed").inputValue(), "", "repository A's allowed paths must not leak into repository B");
      assert.equal(await page.locator("#forbidden").inputValue(), "", "repository A's forbidden paths must not leak into repository B");
      assert.equal(await page.locator("#notes").inputValue(), "", "repository A's notes must not leak into repository B");
      assert.equal(await page.getByLabel("typecheck").isChecked(), false, "repository A's command confirmation must not leak into repository B");

      let releaseSave!: () => void;
      const saveGate = new Promise<void>((resolve) => { releaseSave = resolve; });
      let saveStarted!: () => void;
      const saveStartedPromise = new Promise<void>((resolve) => { saveStarted = resolve; });
      await page.route(`${server.url}/api/projects`, async (route) => {
        if (route.request().method() === "POST") {
          saveStarted();
          await saveGate;
        }
        await route.continue();
      });
      await page.locator("#project-name").fill("项目 B");
      await page.getByLabel("typecheck").check();
      await page.getByLabel("test").check();
      await page.getByLabel("允许修改范围").fill("src/**\ntests/**");
      await page.getByRole("button", { name: "保存档案并切换" }).click();
      await saveStartedPromise;
      await page.getByRole("button", { name: "关闭登记" }).click();
      assert.equal(await page.locator(".create-panel").count(), 0, "closing during save must close the registration form");
      releaseSave();
      await page.getByText("项目档案已保存，当前项目已同步为服务端状态。").waitFor({ timeout: 10_000 });
      await page.unroute(`${server.url}/api/projects`);

      const authority = await page.evaluate(async () => {
        const response = await fetch("/api/projects");
        return await response.json() as { projects: { id: string; name: string }[]; currentProjectId: string | null };
      });
      assert.equal(authority.projects.length, 1);
      const savedB = authority.projects[0];
      assert.ok(savedB !== undefined);
      assert.equal(savedB.name, "项目 B");
      assert.equal(authority.currentProjectId, savedB.id);
      assert.equal(server.store.getCurrentId(), savedB.id, "SQLite current project must match the delayed save result");
      assert.match(await page.locator(".project-switch").innerText(), /项目 B/);

      await server.close();
      server = await startWorkbenchServer({ port: 0, dbPath: db, webDistDir: path.join(REPO_ROOT, "web", "dist"), quiet: true });
      await page.goto(server.url, { waitUntil: "domcontentloaded", timeout: 15_000 });
      await page.getByRole("heading", { name: "项目 B", exact: true }).waitFor();
      const reopenedAuthority = await page.evaluate(async () => {
        const response = await fetch("/api/projects");
        return await response.json() as { currentProjectId: string | null };
      });
      assert.equal(reopenedAuthority.currentProjectId, savedB.id, "current project must remain consistent after SQLite/service restart");
      await page.getByRole("button", { name: "项目", exact: true }).click();
      await page.getByRole("button", { name: "＋ 登记项目" }).click();
      await registerThroughUi(page, repoA, "项目 A", ["typecheck", "build"]);
      await page.unroute("**/api/projects/inspect");
      await page.locator(".project-item").filter({ hasText: "项目 A" }).click();
      await page.getByRole("heading", { name: "项目 A", exact: true }).waitFor();

      await page.locator(".project-item").filter({ hasText: "项目 B" }).click();
      await page.getByRole("button", { name: "编辑", exact: true }).click();
      await page.locator("#edit-name").fill("项目 B · 已更新");
      await page.locator("#edit-notes").fill("重启后仍应保留");
      await takeScreenshot(page, tmp, "06-project-b-edit-desktop.png");
      await page.locator(".project-item").filter({ hasText: "项目 A" }).click();
      await page.getByRole("heading", { name: "项目 A", exact: true }).waitFor();
      assert.equal(await page.locator("#edit-name").count(), 0, "switching projects must clear the other project's edit draft");
      await page.getByRole("button", { name: "编辑", exact: true }).click();
      assert.equal(await page.locator("#edit-name").inputValue(), "项目 A", "A must never display or save B's draft");
      await page.locator("#edit-name").fill("项目 A 未保存草稿");
      await page.getByRole("button", { name: "重新只读检查" }).click();
      await page.getByText("配置版本已变化").waitFor();
      assert.equal(await page.getByRole("button", { name: "保存修改" }).isDisabled(), true);
      await takeScreenshot(page, tmp, "07-refresh-conflict-desktop.png");
      await page.getByRole("button", { name: /重新载入最新配置/ }).click();
      await page.getByText("已载入最新配置并重置编辑草稿。").waitFor();
      assert.equal(await page.locator("#edit-name").inputValue(), "项目 A");
      await page.getByRole("button", { name: "取消", exact: true }).click();

      await page.locator(".project-item").filter({ hasText: "项目 B" }).click();
      await page.getByRole("button", { name: "移除", exact: true }).click();
      await page.getByRole("alertdialog").waitFor();
      assert.match(await page.getByRole("alertdialog").innerText(), /项目 B/);
      await page.locator(".project-item").filter({ hasText: "项目 A" }).click();
      assert.equal(await page.getByRole("alertdialog").count(), 0, "remove confirmation must be bound to the selected project");

      await page.getByRole("button", { name: "编辑", exact: true }).click();
      await page.locator("#edit-name").fill("项目 A · 已保存");
      await page.getByRole("button", { name: "保存修改" }).click();
      await page.getByText("项目设置已保存。").waitFor();
      await page.getByRole("heading", { name: "项目 A · 已保存", exact: true }).waitFor();

      await page.locator(".project-item").filter({ hasText: "项目 B" }).click();
      await page.getByRole("button", { name: "编辑", exact: true }).click();
      assert.equal(await page.locator("#edit-name").inputValue(), "项目 B", "switching away discarded B's unsaved draft");
      await page.locator("#edit-name").fill("项目 B · 已更新");
      await page.locator("#edit-notes").fill("重启后仍应保留");
      await page.getByRole("button", { name: "保存修改" }).click();
      await page.getByText("项目设置已保存。").waitFor();
      await page.getByRole("heading", { name: "项目 B · 已更新", exact: true }).waitFor();
      assert.match(await page.locator(".detail").innerText(), /typecheck|npm run/);

      await server.close();
      server = await startWorkbenchServer({ port: 0, dbPath: db, webDistDir: path.join(REPO_ROOT, "web", "dist"), quiet: true });
      await page.goto(server.url, { waitUntil: "domcontentloaded", timeout: 15_000 });
      await page.getByRole("button", { name: "项目", exact: true }).click();
      await page.locator(".project-item").filter({ hasText: "项目 A · 已保存" }).waitFor();
      await page.locator(".project-item").filter({ hasText: "项目 B · 已更新" }).click();
      await page.getByRole("heading", { name: "项目 B · 已更新", exact: true }).waitFor();
      assert.match(await page.locator(".detail").innerText(), /重启后仍应保留/);

      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(100);
      const overflow = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
      assert.ok(overflow.scroll <= overflow.client + 1, `Multi-project narrow layout overflow ${JSON.stringify(overflow)}`);
      await takeScreenshot(page, tmp, "08-multi-project-mobile.png");

      await page.locator(".project-item").filter({ hasText: "项目 A · 已保存" }).click();
      await page.getByRole("button", { name: "移除", exact: true }).click();
      await page.getByRole("button", { name: "确认移除登记" }).click();
      await page.getByText("已移除 SoloForge 中的登记信息，真实仓库未被修改。").waitFor();
      assert.equal(await page.locator(".project-item").filter({ hasText: "项目 A · 已保存" }).count(), 0);
      assert.equal(existsSync(path.join(repoA, "package.json")), true, "removing a registry row must not touch the real repo");
      await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
      await page.getByRole("button", { name: "项目", exact: true }).click();
      await page.locator(".project-item").filter({ hasText: "项目 B · 已更新" }).waitFor();
      assert.equal(await page.locator(".project-item").filter({ hasText: "项目 A · 已保存" }).count(), 0);
      assert.deepEqual(runtimeErrors, []);
      await context.close();
    } finally {
      await browser.close().catch(() => {});
      if (server !== undefined) await server.close().catch(() => {});
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("binds registration drafts to repository identity and preserves comma-bearing path rules across reloads", async (t) => {
    const browser = await launchBrowser(t);
    if (browser === null) return;
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-workbench-identity-draft-"));
    let server: WorkbenchServerHandle | undefined;
    try {
      const repoPath = path.join(tmp, "repo-a");
      const replacement = path.join(tmp, "replacement-b");
      const stalePath = path.join(tmp, "stale-repo");
      const staleReplacement = path.join(tmp, "stale-replacement");
      const db = path.join(tmp, "workbench.sqlite");
      await createBrowserRepo(repoPath, "identity-a");
      await createBrowserRepo(replacement, "identity-b");
      await createBrowserRepo(stalePath, "stale-a");
      await createBrowserRepo(staleReplacement, "stale-b");
      server = await startWorkbenchServer({ port: 0, dbPath: db, webDistDir: path.join(REPO_ROOT, "web", "dist"), quiet: true });
      const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, locale: "zh-CN" });
      const page = await context.newPage();
      const runtimeErrors: string[] = [];
      page.on("pageerror", (error) => runtimeErrors.push(error.message));
      page.on("console", (message) => { if (message.type() === "error" && !message.text().includes("Failed to load resource")) runtimeErrors.push(message.text()); });
      const waitInspection = (expectedStatus = 200): Promise<{ status(): number }> => page.waitForResponse((response) => response.url().endsWith("/api/projects/inspect") && response.request().method() === "POST").then(async (response) => {
        assert.equal(response.status(), expectedStatus);
        return response;
      });

      const allowedRules = ["src/**/*.{ts,vue}", "docs/a,b.md", "src/my file.ts"];
      const forbiddenRules = ["vendor/**/*.{js,ts}", "secrets/a,b.env", "docs/private file.md"];
      const normalizeLines = (value: string): string => value.replace(/\r\n/g, "\n");

      await page.goto(server.url, { waitUntil: "domcontentloaded", timeout: 15_000 });
      await page.getByRole("button", { name: "登记第一个项目" }).click();
      await page.locator("#repo-path").fill(repoPath);
      let responsePromise = waitInspection();
      await page.getByRole("button", { name: "只读检查", exact: true }).click();
      await responsePromise;
      await page.getByText("识别完成").waitFor();
      await page.locator("#project-name").fill("A 专属配置");
      await page.locator("#allowed").fill(allowedRules.join("\n"));
      await page.locator("#forbidden").fill(forbiddenRules.join("\r\n"));
      await page.locator("#notes").fill("A 专属备注");
      await page.getByLabel("typecheck").check();

      // Rechecking the same repository keeps reasonable manual fields while requiring command reconfirmation.
      responsePromise = waitInspection();
      await page.getByRole("button", { name: "只读检查", exact: true }).click();
      await responsePromise;
      await page.waitForFunction(() => document.querySelector(".inspection") !== null);
      assert.equal(await page.locator("#project-name").inputValue(), "A 专属配置");
      assert.equal(await page.locator("#allowed").inputValue(), allowedRules.join("\n"));
      assert.equal(normalizeLines(await page.locator("#forbidden").inputValue()), forbiddenRules.join("\n"));
      assert.equal(await page.locator("#notes").inputValue(), "A 专属备注");

      // Replace the directory contents/inode at the exact same path, then directly re-inspect.
      await rm(repoPath, { recursive: true, force: true });
      await rename(replacement, repoPath);
      responsePromise = waitInspection();
      await page.getByRole("button", { name: "只读检查", exact: true }).click();
      await responsePromise;
      await page.waitForFunction(() => document.querySelector<HTMLInputElement>("#project-name")?.value === "repo-a", undefined, { timeout: 10_000 });
      assert.equal(await page.locator("#allowed").inputValue(), "", "identity change must clear repository A's allowed rules");
      assert.equal(await page.locator("#forbidden").inputValue(), "", "identity change must clear repository A's forbidden rules");
      assert.equal(await page.locator("#notes").inputValue(), "", "identity change must clear repository A's notes");
      assert.equal(await page.getByLabel("typecheck").isChecked(), false, "identity change must clear command confirmation");

      // Comma-bearing globs and filenames, internal spaces, and CRLF input must survive register/edit/restart.
      await page.locator("#project-name").fill("身份绑定与规则项目");
      await page.locator("#allowed").fill(allowedRules.join("\n"));
      await page.locator("#forbidden").fill(forbiddenRules.join("\r\n"));
      await page.locator("#notes").fill("规则持久化");
      await page.getByLabel("typecheck").check();
      await page.getByRole("button", { name: "保存档案并切换" }).click();
      await page.getByText("项目档案已保存并设为当前项目。").waitFor();
      await page.getByRole("heading", { name: "身份绑定与规则项目", exact: true }).waitFor();

      const storedCreated = server.store.list().find((project) => project.name === "身份绑定与规则项目");
      assert.ok(storedCreated !== undefined);
      assert.deepEqual(storedCreated.allowedPaths, allowedRules);
      assert.deepEqual(storedCreated.forbiddenPaths, forbiddenRules);

      await page.getByRole("button", { name: "编辑", exact: true }).click();
      assert.equal(normalizeLines(await page.locator("#edit-allowed").inputValue()), allowedRules.join("\n"));
      assert.equal(normalizeLines(await page.locator("#edit-forbidden").inputValue()), forbiddenRules.join("\n"));
      const editedAllowed = [...allowedRules, "docs/edited,file name.md"];
      const editedForbidden = [...forbiddenRules, "vendor/edited,file name.ts"];
      await page.locator("#edit-allowed").fill(editedAllowed.join("\n"));
      await page.locator("#edit-forbidden").fill(editedForbidden.join("\r\n"));
      await page.getByRole("button", { name: "保存修改" }).click();
      await page.getByText("项目设置已保存。").waitFor();
      const storedEdited = server.store.list().find((project) => project.id === storedCreated.id);
      assert.ok(storedEdited !== undefined);
      assert.deepEqual(storedEdited.allowedPaths, editedAllowed);
      assert.deepEqual(storedEdited.forbiddenPaths, editedForbidden);

      await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
      await page.getByRole("button", { name: "项目", exact: true }).click();
      await page.getByRole("button", { name: "编辑", exact: true }).click();
      assert.equal(normalizeLines(await page.locator("#edit-allowed").inputValue()), editedAllowed.join("\n"));
      assert.equal(normalizeLines(await page.locator("#edit-forbidden").inputValue()), editedForbidden.join("\n"));
      await page.getByRole("button", { name: "取消", exact: true }).click();

      await server.close();
      server = await startWorkbenchServer({ port: 0, dbPath: db, webDistDir: path.join(REPO_ROOT, "web", "dist"), quiet: true });
      await page.goto(server.url, { waitUntil: "domcontentloaded", timeout: 15_000 });
      await page.getByRole("heading", { name: "身份绑定与规则项目", exact: true }).waitFor();
      await page.getByRole("button", { name: "项目", exact: true }).click();
      await page.getByRole("button", { name: "编辑", exact: true }).click();
      assert.equal(normalizeLines(await page.locator("#edit-allowed").inputValue()), editedAllowed.join("\n"));
      assert.equal(normalizeLines(await page.locator("#edit-forbidden").inputValue()), editedForbidden.join("\n"));
      await page.getByRole("button", { name: "取消", exact: true }).click();

      // A rejected save due to same-path identity replacement must invalidate every draft field before re-inspection.
      await page.getByRole("button", { name: "＋ 登记项目" }).click();
      await page.locator("#repo-path").fill(stalePath);
      responsePromise = waitInspection();
      await page.getByRole("button", { name: "只读检查", exact: true }).click();
      await responsePromise;
      await page.getByText("识别完成").waitFor();
      await page.locator("#project-name").fill("旧仓库残留名称");
      await page.locator("#allowed").fill("old-only/**");
      await page.locator("#forbidden").fill("old-secret/**");
      await page.locator("#notes").fill("旧仓库备注");
      await page.getByLabel("typecheck").check();
      await rm(stalePath, { recursive: true, force: true });
      await rename(staleReplacement, stalePath);
      const rejectedSave = page.waitForResponse((response) => response.url().endsWith("/api/projects") && response.request().method() === "POST");
      await page.getByRole("button", { name: "保存档案并切换" }).click();
      const rejectedResponse = await rejectedSave;
      assert.equal(rejectedResponse.status(), 409);
      await page.getByRole("alert").waitFor();
      assert.match(await page.getByRole("alert").innerText(), /仓库检查结果已失效/);
      await page.waitForFunction(() => document.querySelector(".inspection") === null, undefined, { timeout: 10_000 });
      assert.equal(await page.getByRole("button", { name: "保存档案并切换" }).count(), 0);

      responsePromise = waitInspection();
      await page.getByRole("button", { name: "只读检查", exact: true }).click();
      await responsePromise;
      await page.waitForFunction(() => document.querySelector<HTMLInputElement>("#project-name")?.value === "stale-repo", undefined, { timeout: 10_000 });
      assert.equal(await page.locator("#allowed").inputValue(), "", "inspection_stale must clear old allowed rules");
      assert.equal(await page.locator("#forbidden").inputValue(), "", "inspection_stale must clear old forbidden rules");
      assert.equal(await page.locator("#notes").inputValue(), "", "inspection_stale must clear old notes");
      assert.equal(await page.getByLabel("typecheck").isChecked(), false, "inspection_stale must clear command confirmation");
      assert.deepEqual(runtimeErrors, []);
      await context.close();
    } finally {
      await browser.close().catch(() => {});
      if (server !== undefined) await server.close().catch(() => {});
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
