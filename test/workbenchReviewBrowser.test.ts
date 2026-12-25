import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { redactUnknown } from "../src/redaction.js";
import { RoleConfigService, type ProjectConfigurationContext } from "../src/roleConfigService.js";
import { RoleConfigStore, insertSnapshotRecord } from "../src/roleConfigStore.js";
import type { ConnectionView, RoleConfig } from "../src/roleConfigTypes.js";
import { SqliteStateStore } from "../src/stateStore.js";
import { isRecord, type AgentRole } from "../src/types.js";
import {
  computeDeliveryRecordsBaselineRef,
  V02B_DEFAULT_RAW_REQUIREMENT,
  V02B_FROZEN_ACCEPTANCE_CRITERIA,
} from "../src/v02bFixture.js";
import { V02COrchestrator } from "../src/v02cOrchestrator.js";
import { buildV02CConfigSnapshot, runV02CFourRoleTask } from "../src/v02cRunner.js";
import { V02C_LIMIT_DEFAULTS, type V02CLimits, type V02CScenario } from "../src/v02cTypes.js";
import { ProjectService, WorkbenchStore, startWorkbenchServer, type WorkbenchServerHandle } from "../src/workbench.js";
import { V03B1_EXECUTION_MODE, V03B1_TASK_SCHEMA } from "../src/workbenchTaskService.js";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..");
const SHOTS = path.join(REPO_ROOT, "docs", "screenshots", "v03b2");
const UPDATE_SCREENSHOTS = process.env["UPDATE_SOLOFORGE_SCREENSHOTS"] === "1";

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (!isRecord(value)) return "null";
  const entries = Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => left.localeCompare(right));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
}

function browserExecutable(): { readonly path: string | null; readonly reason: string } {
  const configured = process.env["SOLOFORGE_BROWSER_PATH"] ?? process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH"];
  if (configured !== undefined) {
    return existsSync(configured)
      ? { path: configured, reason: "" }
      : { path: null, reason: `配置的浏览器路径不存在：${configured}` };
  }
  const candidates = [
    (() => { try { return chromium.executablePath(); } catch { return undefined; } })(),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter((item): item is string => typeof item === "string" && item.length > 0);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return { path: candidate, reason: "" };
  }
  return { path: null, reason: "未找到可执行 Chrome/Chromium；请设置 SOLOFORGE_BROWSER_PATH。" };
}

async function launchBrowser(t: { skip(message: string): void }): Promise<Browser | null> {
  const executable = browserExecutable();
  if (executable.path === null) { t.skip(executable.reason); return null; }
  return chromium.launch({ executablePath: executable.path, headless: true, args: ["--no-sandbox"] });
}

async function takeScreenshot(page: Page, tempDir: string, name: string): Promise<void> {
  const directory = UPDATE_SCREENSHOTS ? SHOTS : path.join(tempDir, "review-screenshots");
  await mkdir(directory, { recursive: true });
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: path.join(directory, name), fullPage: true });
}

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
}

async function createRepo(dir: string, name: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "review-browser@example.invalid");
  git(dir, "config", "user.name", "Review Browser Test");
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ name, scripts: { typecheck: "tsc --noEmit", test: "node --test" } }));
  await writeFile(path.join(dir, "README.md"), `# ${name}\n`);
  git(dir, "add", ".");
  git(dir, "commit", "-m", "initial");
  return dir;
}

function connectionPayload(name: string, kind: "openai" | "gateway" | "deepseek"): Record<string, unknown> {
  if (kind === "openai") {
    return {
      name,
      provider: "openai_direct",
      protocol: "openai_responses_compatible",
      authType: "account_session_home_env",
      sessionHomeEnvVar: `SOLOFORGE_${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_HOME`,
      billingMode: "subscription_quota",
      viaGateway: false,
      declaredUpstream: "OpenAI (ChatGPT Subscription)",
    };
  }
  if (kind === "gateway") {
    return {
      name,
      provider: "gemini_via_compatible_gateway",
      protocol: "anthropic_messages_compatible",
      baseUrlEnvVar: "SOLOFORGE_REV_BROWSER_GEMINI_URL",
      authType: "auth_token_env",
      credentialEnvVar: "SOLOFORGE_REV_BROWSER_GEMINI_TOKEN",
      billingMode: "gateway_billed",
      viaGateway: true,
      gatewayName: "Review Browser Gateway",
      declaredUpstream: "gemini-api",
    };
  }
  return {
    name,
    provider: "deepseek_official",
    protocol: "openai_responses_compatible",
    baseUrlEnvVar: "SOLOFORGE_REV_BROWSER_DEEPSEEK_URL",
    authType: "api_key_env",
    credentialEnvVar: "SOLOFORGE_REV_BROWSER_DEEPSEEK_KEY",
    billingMode: "api_pay_as_you_go",
    viaGateway: false,
    declaredUpstream: "DeepSeek Official",
  };
}

async function setupBrowserDb(tmp: string): Promise<{
  readonly db: string;
  readonly evidenceDir: string;
  readonly projectId: string;
  readonly seedTask: (options: {
    readonly key: string;
    readonly title: string;
    readonly requirement?: string;
    readonly scenario: V02CScenario;
    readonly run?: boolean;
  }) => Promise<string>;
}> {
  const db = path.join(tmp, "workbench.sqlite");
  const evidenceDir = path.join(tmp, "task-evidence");
  const repo = await createRepo(path.join(tmp, "review-browser-repo"), "review-browser-repo");
  const projectStore = new WorkbenchStore(db);
  const projectService = new ProjectService(projectStore);
  const project = await projectService.create({ path: repo, name: "审阅演练项目" });
  projectService.select(project.id);
  const roleStore = new RoleConfigStore(db);
  const roleConfig = new RoleConfigService(roleStore, {
    getProject: (id): ProjectConfigurationContext | null => {
      const item = projectStore.get(id);
      return item === null ? null : { id: item.id, name: item.name, hardLimits: item.hardLimits };
    },
    listProjects: () => projectStore.list().map((item) => ({ id: item.id, name: item.name })),
  });
  const designer = roleConfig.createConnection(connectionPayload("Rev Browser Designer", "openai"));
  const developer = roleConfig.createConnection(connectionPayload("Rev Browser Developer", "gateway"));
  const tester = roleConfig.createConnection(connectionPayload("Rev Browser Tester", "deepseek"));
  const reviewer = roleConfig.createConnection(connectionPayload("Rev Browser Reviewer", "openai"));
  const makeRole = (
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
  const template = roleConfig.createTemplate({
    name: "Review Browser Template",
    description: "V03-B2 real Chrome fixture",
    independencePolicy: "independent_session",
    roles: {
      designer: makeRole("codex_cli", designer, "gpt-rev-designer", "openai", "plan", ["Read"], 2),
      developer: makeRole("claude_code_cli", developer, "gemini-rev-developer", "gemini", "acceptEdits", ["Read", "Edit"], 3),
      tester: makeRole("codex_cli", tester, "deepseek-rev-tester", "deepseek", "plan", ["Read"], 3),
      reviewer: makeRole("codex_cli", reviewer, "gpt-rev-reviewer", "openai", "plan", ["Read"], 3),
    },
  });
  roleConfig.saveProjectBinding(project.id, { templateId: template.id, templateVersion: template.configVersion });
  roleStore.close();
  projectStore.close();

  const seedTask = async (options: {
    readonly key: string;
    readonly title: string;
    readonly requirement?: string;
    readonly scenario: V02CScenario;
    readonly run?: boolean;
  }): Promise<string> => {
    const pStore = new WorkbenchStore(db);
    const pService = new ProjectService(pStore);
    const rStore = new RoleConfigStore(db);
    const rService = new RoleConfigService(rStore, {
      getProject: (id): ProjectConfigurationContext | null => {
        const item = pStore.get(id);
        return item === null ? null : { id: item.id, name: item.name, hardLimits: item.hardLimits };
      },
      listProjects: () => pStore.list().map((item) => ({ id: item.id, name: item.name })),
    });
    const sStore = new SqliteStateStore({ dbPath: db });
    const keyHash = sha256(options.key);
    const taskId = `task-v03b1-${keyHash.slice(0, 24)}`;
    const taskEvidenceDir = path.join(evidenceDir, taskId);
    const workspaceKey = `v03b1-offline-${taskId}`;
    const workspaceParent = path.join(os.tmpdir(), "soloforge-v03b1-workspaces", taskId);
    const limits: V02CLimits = { ...V02C_LIMIT_DEFAULTS };
    try {
      const proj = pStore.get(project.id)!;
      const inspected = await pService.inspect(proj.path);
      const resolution = rService.resolve({ projectId: proj.id });
      const roleMaxLaunches: Readonly<Record<AgentRole, number>> = {
        designer: resolution.roles.designer.config.maxLaunches,
        developer: resolution.roles.developer.config.maxLaunches,
        tester: resolution.roles.tester.config.maxLaunches,
        reviewer: resolution.roles.reviewer.config.maxLaunches,
      };
      const fixtureBaseline = computeDeliveryRecordsBaselineRef();
      const requirement = options.requirement ?? "在投递记录中增加只看结果不确定的筛选，刷新保留并清除后恢复全部。";
      sStore.runInTransactionWithConnection((connection) => {
        const snapshot = rService.freezeSnapshotInTransaction(
          { projectId: proj.id, expectedPreviewDigest: resolution.previewDigest },
          (rec) => { insertSnapshotRecord(connection, rec); },
        );
        const base = buildV02CConfigSnapshot({
          workspaceKey,
          evidenceDir: taskEvidenceDir,
          independencePolicy: "independent_session",
          timeoutMs: limits.maxStageMs,
          baselineRef: fixtureBaseline,
          scenario: options.scenario,
          limits,
          roleMaxLaunches,
          tempWorkspaceParent: workspaceParent,
          tempWorkspaceRoot: os.tmpdir(),
          faults: {},
        });
        const binding = {
          schemaVersion: V03B1_TASK_SCHEMA,
          taskId,
          title: options.title,
          requirement,
          requirementDigest: sha256(requirement),
          constraints: null,
          executionMode: V03B1_EXECUTION_MODE,
          fixture: {
            kind: "fictional_delivery_records" as const,
            rawRequirement: V02B_DEFAULT_RAW_REQUIREMENT,
            baselineRef: fixtureBaseline,
            acceptanceCriteria: [...V02B_FROZEN_ACCEPTANCE_CRITERIA],
          },
          project: {
            id: proj.id,
            name: proj.name,
            path: proj.path,
            rootPath: inspected.git.rootPath,
            configVersion: proj.configVersion,
            branch: inspected.git.branch,
            headSha: inspected.git.headSha!,
            detachedHead: inspected.git.detachedHead,
            dirty: inspected.git.dirty,
            changedFileCount: inspected.git.changedFileCount,
            stagedCount: inspected.git.stagedCount,
            unstagedCount: inspected.git.unstagedCount,
            untrackedCount: inspected.git.untrackedCount,
            changedFiles: [...inspected.git.changedFiles],
            commands: { ...proj.commands },
            allowedPaths: [...proj.allowedPaths],
            forbiddenPaths: [...proj.forbiddenPaths],
            hardLimits: { ...proj.hardLimits, protectedPaths: [...proj.hardLimits.protectedPaths] },
            repositoryIdentity: proj.repositoryIdentity!,
          },
          configuration: {
            snapshotId: snapshot.id,
            snapshotHash: snapshot.snapshotHash,
            previewDigest: snapshot.resolution.previewDigest,
            independencePolicy: "independent_session" as const,
          },
          budgets: { limits, roleMaxLaunches },
          idempotency: { keyHash, requestDigest: sha256(canonicalJson({ taskId, title: options.title })) },
          authorization: {
            offlineFixtureExecution: true as const,
            realExecution: false as const,
            registeredRepositoryModification: false as const,
            realDelivery: false as const,
          },
        };
        const bindingDigest = sha256(canonicalJson({ schemaVersion: "v03b1.task-binding-digest.1", binding: redactUnknown(binding) }));
        const configSnapshot = {
          ...base,
          sourceMode: "mock",
          simulated: true,
          v03b1BindingDigest: bindingDigest,
          v03b1: binding,
        };
        new V02COrchestrator(sStore, taskEvidenceDir).createTask({
          taskId,
          workspaceKey,
          baselineRef: fixtureBaseline,
          rawRequirement: V02B_DEFAULT_RAW_REQUIREMENT,
          configSnapshot,
          evidenceDir: taskEvidenceDir,
          limits,
        });
      });
      if (options.run !== false) {
        await runV02CFourRoleTask({
          taskId,
          stateDbPath: db,
          evidenceBaseDir: taskEvidenceDir,
          workspaceKey,
          requirement: V02B_DEFAULT_RAW_REQUIREMENT,
          timeoutMs: limits.maxStageMs,
          independencePolicy: "independent_session",
          scenario: options.scenario,
          limits,
          faults: {},
          maxStagesToExecute: 30,
        });
      }
      return taskId;
    } finally {
      await rm(workspaceParent, { recursive: true, force: true }).catch(() => {});
      sStore.close();
      rStore.close();
      pStore.close();
    }
  };

  return { db, evidenceDir, projectId: project.id, seedTask };
}

function dbEventAndAttemptCounts(dbPath: string): { readonly events: number; readonly attempts: number } {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const events = Number((db.prepare("SELECT COUNT(*) AS count FROM events").get() as { count: number }).count);
    const attempts = Number((db.prepare("SELECT COUNT(*) AS count FROM execution_attempts").get() as { count: number }).count);
    return { events, attempts };
  } finally {
    db.close();
  }
}

describe("V03-B2 candidate review & acceptance evidence visualization in real Chrome", () => {
  it("renders timeline, A->B candidate diff, per-AC evidence, delivery summary, special-char safety, rapid switching, reload restoration and 390px layout", { timeout: 120_000 }, async (t) => {
    const browser = await launchBrowser(t);
    if (browser === null) return;
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v03b2-browser-"));
    let server: WorkbenchServerHandle | undefined;
    let context: BrowserContext | undefined;
    try {
      const setup = await setupBrowserDb(tmp);
      const normalTaskId = await setup.seedTask({
        key: "browser-review-normal-0001",
        title: "筛选不确定投递记录 <script>window.__xss=1</script>",
        requirement: "增加不确定筛选 <img src=x onerror='window.__xss=2'>，刷新保留并在清除后恢复全部。",
        scenario: "normal",
      });
      const hardFailTaskId = await setup.seedTask({
        key: "browser-review-hardfail-0002",
        title: "硬性检查失败不交付演示",
        scenario: "authority_violation",
      });
      const ambigTaskId = await setup.seedTask({
        key: "browser-review-ambig-0003",
        title: "等待裁决只读查看演示",
        scenario: "human_ambiguity_review",
      });
      const queuedTaskId = await setup.seedTask({
        key: "browser-review-queued-0004",
        title: "无候选排队态演示",
        scenario: "normal",
        run: false,
      });
      const countsBefore = dbEventAndAttemptCounts(setup.db);

      server = await startWorkbenchServer({
        port: 0,
        dbPath: setup.db,
        evidenceBaseDir: setup.evidenceDir,
        webDistDir: path.join(REPO_ROOT, "web", "dist"),
        quiet: true,
      });
      context = await browser.newContext({ viewport: { width: 1440, height: 980 }, locale: "zh-CN" });
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      const runtimeErrors: string[] = [];
      page.on("pageerror", (error) => runtimeErrors.push(error.message));
      page.on("console", (message) => {
        if (message.type() === "error" && !message.text().includes("Failed to load resource")) {
          runtimeErrors.push(message.text());
        }
      });

      // 1. Open normal task review -> Timeline tab
      await page.goto(`${server.url}/?task=${encodeURIComponent(normalTaskId)}`, { waitUntil: "domcontentloaded", timeout: 15_000 });
      await page.locator('[data-testid="review-timeline"]').waitFor({ timeout: 15_000 });
      const timelineText = await page.locator('[data-testid="review-timeline"]').innerText();
      assert.match(timelineText, /Designer · 设计/);
      assert.match(timelineText, /Tester · 独立测试/);
      assert.match(timelineText, /Developer · 开发/);
      assert.match(timelineText, /程序验证器/);
      assert.match(timelineText, /Reviewer · 独立审阅/);
      assert.match(timelineText, /返工轮/);
      // AC11: XSS payload must render as text, never execute
      const xssTriggered = await page.evaluate(() => Reflect.get(window, "__xss") !== undefined);
      assert.equal(xssTriggered, false);
      await takeScreenshot(page, tmp, "01-review-timeline-desktop.png");

      // 2. Keyboard navigation to Candidate & Diff tab (ArrowRight)
      await page.locator("#review-tab-timeline").focus();
      await page.keyboard.press("ArrowRight");
      await page.locator('[data-testid="review-candidates-diff"]').waitFor({ timeout: 15_000 });
      await page.locator(".diff-table").waitFor({ timeout: 15_000 });
      const diffSectionText = await page.locator('[data-testid="review-candidates-diff"]').innerText();
      assert.match(diffSectionText, /当前最终候选/);
      assert.match(diffSectionText, /返工变化/);
      assert.match(diffSectionText, /AC-3/);
      await takeScreenshot(page, tmp, "02-review-diff-desktop.png");

      // Collapse & expand file in diff
      const collapseBtn = page.locator(".collapse-btn").first();
      await collapseBtn.click();
      assert.equal(await page.locator(".diff-table").count(), 0);
      await collapseBtn.click();
      await page.locator(".diff-table").waitFor();

      // AC10: Rapid candidate switch with delayed old diff response (Candidate A delayed, then click Candidate B)
      const candButtons = page.locator(".cand-card");
      assert.equal(await candButtons.count(), 2);
      let delayedOnce = false;
      await page.route("**/candidates/*/diff*", async (route) => {
        if (!delayedOnce && route.request().url().includes("cand-v02c-r1")) {
          delayedOnce = true;
          await new Promise((resolve) => setTimeout(resolve, 400));
        }
        await route.continue();
      });
      await candButtons.nth(0).click();
      await candButtons.nth(1).click();
      await page.waitForTimeout(550);
      await page.unroute("**/candidates/*/diff*");
      const finalDiffBasis = await page.locator(".diff-shell .basis-note").innerText();
      assert.match(finalDiffBasis, /第 2 轮/, "slow Candidate A diff must not overwrite Candidate B");

      // Switch to Candidate A and verify historical warning + AC-3 failure isolation
      await candButtons.nth(0).click();
      await page.locator(".cand-root .inline-banner.warn").waitFor();
      assert.match(await page.locator(".cand-root").innerText(), /历史\/非最终候选/);
      // Switch back to Candidate B
      await candButtons.nth(1).click();
      await page.waitForFunction(() => document.querySelector(".diff-shell .basis-note")?.textContent?.includes("第 2 轮"));

      // 3. Acceptance criteria tab (AC01-AC03)
      await page.locator("#review-tab-acceptance").click();
      await page.locator('[data-testid="review-acceptance"]').waitFor();
      const accText = await page.locator('[data-testid="review-acceptance"]').innerText();
      assert.match(accText, /AC-1/);
      assert.match(accText, /AC-2/);
      assert.match(accText, /AC-3/);
      assert.match(accText, /AC-4/);
      assert.match(accText, /干净副本重放/);
      assert.match(accText, /硬性检查/);
      assert.match(accText, /互不替代/);
      await takeScreenshot(page, tmp, "03-review-acceptance-desktop.png");

      // Open controlled evidence inspector drawer and wait for content to finish loading (P2-3)
      await page.locator('[data-testid="review-acceptance"] .ev-btn').first().click();
      const inspector = page.locator('[data-testid="evidence-inspector"]');
      await inspector.waitFor({ timeout: 15_000 });
      await inspector.locator(".ev-pre").waitFor({ timeout: 15_000 });
      assert.match(await inspector.innerText(), /完整可信/);
      assert.ok((await inspector.locator(".ev-pre").innerText()).trim().length > 10, "controlled evidence content must be loaded before asserting");
      await inspector.locator("button").click();
      await page.waitForFunction(() => document.querySelector('[data-testid="evidence-inspector"]') === null);

      // P2-2: Delay Candidate B's evidence request by 600ms, immediately switch to Candidate A, verify no crosstalk
      let delayedEvidenceOnce = false;
      await page.route("**/api/tasks/*/evidences/*", async (route) => {
        if (!delayedEvidenceOnce) {
          delayedEvidenceOnce = true;
          await new Promise((resolve) => setTimeout(resolve, 600));
        }
        await route.continue();
      });
      await page.locator('[data-testid="review-acceptance"] .ev-btn').first().click();
      await page.locator('[data-testid="review-acceptance"] .switch-pill').nth(0).click();
      await page.waitForTimeout(750);
      await page.unroute("**/api/tasks/*/evidences/*");
      assert.equal(await page.locator('[data-testid="evidence-inspector"]').count(), 0, "switching candidate must close inspector and ignore delayed previous-candidate evidence");
      assert.doesNotMatch(await page.locator(".task-detail").innerText(), /完整可信/);
      // Switch back to Candidate B before proceeding to Delivery tab
      await page.locator('[data-testid="review-acceptance"] .switch-pill').nth(1).click();

      // 4. Delivery summary tab & copy commit suggestion (AC12: no side effects)
      await page.locator("#review-tab-delivery").click();
      await page.locator('[data-testid="review-delivery-summary"]').waitFor();
      const delivText = await page.locator('[data-testid="review-delivery-summary"]').innerText();
      assert.match(delivText, /fixtureDeliveryEligible/);
      assert.match(delivText, /realDeliveryAuthorized/);
      assert.match(delivText, /非 Reviewer 原始输出/);
      assert.match(await page.locator('[data-testid="commit-suggestion-text"]').innerText(), /<script>window\.__xss=1<\/script>/);
      await page.locator('[data-testid="copy-commit-btn"]').click();
      await takeScreenshot(page, tmp, "04-review-delivery-desktop.png");

      // AC10: Reload page restores task + tab=delivery without re-running tasks
      await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
      await page.locator('[data-testid="review-delivery-summary"]').waitFor({ timeout: 15_000 });
      assert.equal(new URL(page.url()).searchParams.get("task"), normalTaskId);
      assert.equal(new URL(page.url()).searchParams.get("tab"), "delivery");

      // 5. Switch to hard-check fail, waiting_decision, and queued tasks (AC04, AC05, AC08)
      await page.locator(".task-list .task-item").filter({ hasText: "硬性检查失败不交付演示" }).click();
      await page.waitForFunction((id) => document.querySelector(".task-detail .task-id")?.textContent?.trim() === id, hardFailTaskId);
      await page.locator("#review-tab-acceptance").click();
      await page.locator('[data-testid="review-acceptance"]').waitFor();
      const hardText = await page.locator(".task-detail").innerText();
      assert.match(hardText, /离线不可交付/);
      assert.match(hardText, /硬性检查失败/);
      assert.match(hardText, /Reviewer 未执行/);

      await page.locator(".task-list .task-item").filter({ hasText: "等待裁决只读查看演示" }).click();
      await page.waitForFunction((id) => document.querySelector(".task-detail .task-id")?.textContent?.trim() === id, ambigTaskId);
      await page.locator("#review-tab-timeline").click();
      await page.locator('[data-testid="review-timeline"]').waitFor();
      assert.match(await page.locator('[data-testid="review-timeline"]').innerText(), /人工裁决记录（只读查看）/);

      await page.locator(".task-list .task-item").filter({ hasText: "无候选排队态演示" }).click();
      await page.waitForFunction((id) => document.querySelector(".task-detail .task-id")?.textContent?.trim() === id, queuedTaskId);
      await page.locator("#review-tab-diff").click();
      await page.locator('[data-testid="review-candidates-diff"]').waitFor();
      assert.match(await page.locator('[data-testid="review-candidates-diff"]').innerText(), /尚无封存候选版本/);

      // 6. AC13: 390px narrow screen layout check across tabs (no horizontal overflow)
      await page.locator(".task-list .task-item").filter({ hasText: "筛选不确定投递记录" }).click();
      await page.waitForFunction((id) => document.querySelector(".task-detail .task-id")?.textContent?.trim() === id, normalTaskId);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.locator("#review-tab-diff").click();
      await page.locator(".diff-table").waitFor();
      await page.waitForTimeout(150);
      const narrowDiff = await page.evaluate(() => ({ width: window.innerWidth, scrollWidth: document.documentElement.scrollWidth }));
      assert.equal(narrowDiff.scrollWidth <= narrowDiff.width + 1, true, `diff view overflows 390px: ${JSON.stringify(narrowDiff)}`);
      await takeScreenshot(page, tmp, "05-review-diff-narrow.png");

      await page.locator("#review-tab-acceptance").click();
      await page.locator('[data-testid="review-acceptance"]').waitFor();
      await page.waitForTimeout(150);
      const narrowAcc = await page.evaluate(() => ({ width: window.innerWidth, scrollWidth: document.documentElement.scrollWidth }));
      assert.equal(narrowAcc.scrollWidth <= narrowAcc.width + 1, true, `acceptance view overflows 390px: ${JSON.stringify(narrowAcc)}`);
      await takeScreenshot(page, tmp, "06-review-acceptance-narrow.png");

      await page.locator("#review-tab-delivery").click();
      await page.locator('[data-testid="review-delivery-summary"]').waitFor();
      await page.waitForTimeout(150);
      const narrowDeliv = await page.evaluate(() => ({ width: window.innerWidth, scrollWidth: document.documentElement.scrollWidth }));
      assert.equal(narrowDeliv.scrollWidth <= narrowDeliv.width + 1, true, `delivery view overflows 390px: ${JSON.stringify(narrowDeliv)}`);

      // 7. P1-5 & AC06: Corrupt final candidate critical review_report, block /review refresh, click refresh tasks ->
      // neither task list nor task detail may keep showing passing/deliverable, and explicit error + retry must appear
      const stateStore = new SqliteStateStore({ dbPath: setup.db });
      const finalRevEv = stateStore.listEvidences(normalTaskId).filter((e) => e.evidenceType === "review_report").at(-1)!;
      stateStore.close();
      const finalRevAbs = path.join(setup.evidenceDir, normalTaskId, finalRevEv.filePath);
      const origRev = await readFile(finalRevAbs, "utf8");
      await writeFile(finalRevAbs, `${origRev}\n`, "utf8");

      await page.route("**/api/tasks/*/review", async (route) => {
        await route.abort("failed");
      });
      await page.getByRole("button", { name: "刷新任务", exact: true }).click();
      await page.locator('[data-testid="review-refresh-error"]').waitFor({ timeout: 15_000 });
      const selectedTaskListText = await page.locator(".task-list .task-item.selected").innerText();
      assert.doesNotMatch(selectedTaskListText, /离线通过/, "task list must not keep showing passing after corruption");
      assert.match(selectedTaskListText, /当前结论无效/);
      const detailWhileReviewBlocked = await page.locator(".task-detail").innerText();
      assert.doesNotMatch(detailWhileReviewBlocked, /✓ 离线可交付/, "task detail must not keep showing old delivery eligibility when /review fails");
      assert.doesNotMatch(detailWhileReviewBlocked, /离线 Mock 演练通过/);
      assert.doesNotMatch(detailWhileReviewBlocked, /满足（仅限离线 Mock 样例）/, "stale delivery summary must not masquerade as current");
      assert.match(detailWhileReviewBlocked, /离线不可交付/);
      assert.match(detailWhileReviewBlocked, /重试加载审阅/);
      assert.equal(await page.locator('[data-testid="review-delivery-summary"]').count(), 0);

      // Unblock /review and click retry -> fresh review loads with critical evidence banner & revoked eligibility
      await page.unroute("**/api/tasks/*/review");
      await page.locator('[data-testid="review-refresh-error"] button').click();
      await page.locator('[data-testid="critical-evidence-banner"]').waitFor({ timeout: 15_000 });
      assert.equal(await page.locator('[data-testid="review-refresh-error"]').count(), 0);
      assert.match(await page.locator(".task-detail").innerText(), /离线不可交付/);

      // Full reload also keeps critical banner & revoked eligibility
      await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
      await page.locator('[data-testid="critical-evidence-banner"]').waitFor({ timeout: 15_000 });
      assert.match(await page.locator(".task-detail").innerText(), /离线不可交付/);

      // AC12: Zero orchestration or execution side effects throughout entire read-only review session
      assert.deepEqual(dbEventAndAttemptCounts(setup.db), countsBefore);
      assert.equal(await page.evaluate(() => Reflect.get(window, "__xss") !== undefined), false);
      assert.deepEqual(runtimeErrors, []);
    } finally {
      if (context !== undefined) await context.close().catch(() => {});
      await browser.close().catch(() => {});
      if (server !== undefined) await server.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("R2 P1-2: handles bidirectional list/review state conflicts, revokes affirmative authorization, and recovers via coordinated retry on desktop and 390px", { timeout: 120_000 }, async (t) => {
    const browser = await launchBrowser(t);
    if (browser === null) return;
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v03b2-p12-browser-"));
    let server: WorkbenchServerHandle | undefined;
    let context: BrowserContext | undefined;
    try {
      const setup = await setupBrowserDb(tmp);
      const taskId = await setup.seedTask({
        key: "browser-r2-p12-bidir-0001",
        title: "双向状态冲突与协调重试演示",
        scenario: "normal",
      });
      const countsBefore = dbEventAndAttemptCounts(setup.db);

      server = await startWorkbenchServer({
        port: 0,
        dbPath: setup.db,
        evidenceBaseDir: setup.evidenceDir,
        webDistDir: path.join(REPO_ROOT, "web", "dist"),
        quiet: true,
      });
      context = await browser.newContext({ viewport: { width: 1440, height: 980 }, locale: "zh-CN" });
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      const runtimeErrors: string[] = [];
      page.on("pageerror", (error) => runtimeErrors.push(error.message));
      page.on("console", (message) => {
        if (message.type() === "error" && !message.text().includes("Failed to load resource")) {
          runtimeErrors.push(message.text());
        }
      });

      // Capture healthy deliverable payloads deterministically from initial load
      const listResPromise = page.waitForResponse(
        (res) => new URL(res.url()).pathname === "/api/tasks" && res.status() === 200,
      );
      const reviewResPromise = page.waitForResponse(
        (res) => new URL(res.url()).pathname === `/api/tasks/${taskId}/review` && res.status() === 200,
      );
      await page.goto(`${server.url}/?task=${encodeURIComponent(taskId)}&tab=delivery`, { waitUntil: "domcontentloaded", timeout: 15_000 });
      const [initialListRes, initialReviewRes] = await Promise.all([listResPromise, reviewResPromise]);
      const staleDeliverableListBody = await initialListRes.text();
      const staleDeliverableReviewBody = await initialReviewRes.text();
      await page.locator('[data-testid="review-delivery-summary"]').waitFor({ timeout: 15_000 });
      await page.waitForFunction(() => document.querySelector(".task-detail")?.textContent?.includes("✓ 离线可交付"));
      assert.ok(staleDeliverableListBody.length > 0, "should capture initial deliverable /api/tasks payload");
      assert.ok(staleDeliverableReviewBody.length > 0, "should capture initial deliverable /review payload");

      // A failed refresh and a delayed retry must not revive cached positive conclusions.
      const reviewRoute = `**/api/tasks/${taskId}/review`;
      const retry = page.locator('[data-testid="review-refresh-error"] button');
      const assertNoApproval = async (): Promise<void> => {
        assert.equal(await page.locator('[data-testid="review-delivery-summary"]').count(), 0);
        assert.doesNotMatch(await page.locator(".task-detail").innerText(), /✓ 离线可交付|离线 Mock 演练通过|✓ 满足/);
        assert.doesNotMatch(await page.locator(".task-item.selected").innerText(), /离线通过/);
      };
      await page.route(reviewRoute, route => route.abort());
      await page.getByRole("button", { name: "刷新任务", exact: true }).click();
      await retry.waitFor();
      await assertNoApproval();
      await page.unroute(reviewRoute);
      let release!: () => void;
      const delayed = new Promise<void>(resolve => { release = resolve; });
      await page.route(reviewRoute, async route => {
        await delayed;
        await route.abort();
      });
      const requested = page.waitForRequest(reviewRoute);
      await retry.click();
      await requested;
      try {
        await assertNoApproval();
      } finally {
        release();
      }
      await page.locator('[data-testid="review-refresh-error"] button:enabled').waitFor();
      await assertNoApproval();
      await page.unroute(reviewRoute);
      await retry.click();
      await page.locator('[data-testid="review-delivery-summary"]').waitFor();
      assert.match(await page.locator(".task-detail").innerText(), /✓ 离线可交付/);

      // Corrupt final candidate review_report on disk so server now treats task as non-deliverable
      const stateStore = new SqliteStateStore({ dbPath: setup.db });
      const finalRevEv = stateStore.listEvidences(taskId).filter((e) => e.evidenceType === "review_report").at(-1)!;
      stateStore.close();
      const finalRevAbs = path.join(setup.evidenceDir, taskId, finalRevEv.filePath);
      const origRev = await readFile(finalRevAbs, "utf8");
      await writeFile(finalRevAbs, `${origRev}\n`, "utf8");

      // Direction 1 (Forward conflict): /api/tasks returns stale DELIVERABLE first, /review returns real NON-DELIVERABLE second
      let serveStaleListOnce = true;
      await page.route("**/api/tasks", async (route) => {
        if (serveStaleListOnce && new URL(route.request().url()).pathname === "/api/tasks") {
          serveStaleListOnce = false;
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: staleDeliverableListBody,
          });
          return;
        }
        await route.continue();
      });

      await page.getByRole("button", { name: "刷新任务", exact: true }).click();
      await page.locator('[data-testid="review-refresh-error"]').waitFor({ timeout: 15_000 });

      const detailForwardConflict = await page.locator(".task-detail").innerText();
      assert.doesNotMatch(detailForwardConflict, /✓ 离线可交付/, "forward conflict must immediately revoke top deliverable badge");
      assert.doesNotMatch(detailForwardConflict, /离线 Mock 演练通过/, "forward conflict must not keep showing passing summary");
      assert.match(detailForwardConflict, /✕ 离线不可交付/);
      assert.equal(await page.locator('[data-testid="review-delivery-summary"]').count(), 0, "conflicted review panels must not render");
      const listForwardConflict = await page.locator(".task-list .task-item.selected").innerText();
      assert.doesNotMatch(listForwardConflict, /离线通过/, "task list item must not keep showing passing during forward conflict");

      // Click retry -> coordinated refresh updates BOTH /api/tasks/:id and /review and recovers cleanly
      await page.unroute("**/api/tasks");
      let syncedTaskDetail = false;
      let syncedReview = false;
      const trackRetry = (res: { url(): string; status(): number }): void => {
        const pathname = new URL(res.url()).pathname;
        if (pathname === `/api/tasks/${taskId}` && res.status() === 200) syncedTaskDetail = true;
        if (pathname === `/api/tasks/${taskId}/review` && res.status() === 200) syncedReview = true;
      };
      page.on("response", trackRetry);
      await page.locator('[data-testid="review-refresh-error"] button').click();
      await page.locator('[data-testid="critical-evidence-banner"]').waitFor({ timeout: 15_000 });
      page.off("response", trackRetry);
      assert.equal(syncedTaskDetail, true, "retry must refresh /api/tasks/:taskId");
      assert.equal(syncedReview, true, "retry must refresh /api/tasks/:taskId/review");
      assert.equal(await page.locator('[data-testid="review-refresh-error"]').count(), 0);
      assert.match(await page.locator(".task-detail").innerText(), /✕ 离线不可交付/);
      assert.match(await page.locator(".task-list .task-item.selected").innerText(), /当前结论无效/);

      // Direction 2 (Reverse conflict): /api/tasks returns real NON-DELIVERABLE, /review returns stale DELIVERABLE
      let serveStaleReviewOnce = true;
      let refreshRequests = 0;
      await page.route(`**/api/tasks/${taskId}/review`, async (route) => {
        refreshRequests += 1;
        if (serveStaleReviewOnce) {
          serveStaleReviewOnce = false;
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: staleDeliverableReviewBody,
          });
          return;
        }
        await route.continue();
      });
      await page.getByRole("button", { name: "刷新任务", exact: true }).click();
      await page.locator('[data-testid="review-refresh-error"]').waitFor({ timeout: 15_000 });
      const detailReverseConflict = await page.locator(".task-detail").innerText();
      assert.equal(refreshRequests, 1, "manual refresh must dispatch only one review request");
      assert.doesNotMatch(detailReverseConflict, /✓ 离线可交付/);
      assert.doesNotMatch(detailReverseConflict, /离线 Mock 演练通过/);
      assert.match(detailReverseConflict, /✕ 离线不可交付/);
      assert.equal(await page.locator('[data-testid="review-delivery-summary"]').count(), 0);

      // Click retry again -> recovers cleanly to non-deliverable critical banner
      await page.unroute(`**/api/tasks/${taskId}/review`);
      await page.locator('[data-testid="review-refresh-error"] button').click();
      await page.locator('[data-testid="critical-evidence-banner"]').waitFor({ timeout: 15_000 });
      assert.equal(await page.locator('[data-testid="review-refresh-error"]').count(), 0);
      assert.match(await page.locator(".task-detail").innerText(), /✕ 离线不可交付/);

      // 390px narrow screen verification under recovered critical state
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(150);
      const narrowMetrics = await page.evaluate(() => ({ width: window.innerWidth, scrollWidth: document.documentElement.scrollWidth }));
      assert.equal(narrowMetrics.scrollWidth <= narrowMetrics.width + 1, true, `recovered critical state overflows 390px: ${JSON.stringify(narrowMetrics)}`);

      assert.deepEqual(dbEventAndAttemptCounts(setup.db), countsBefore);
      assert.deepEqual(runtimeErrors, []);
    } finally {
      if (context !== undefined) await context.close().catch(() => {});
      await browser.close().catch(() => {});
      if (server !== undefined) await server.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("keeps the user's task selection across a background poll and ignores late selections", async t => {
    const browser = await launchBrowser(t);
    if (browser === null) return;
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-selection-"));
    let server: WorkbenchServerHandle | undefined;
    try {
      const setup = await setupBrowserDb(tmp);
      const first = await setup.seedTask({ key: "selection-first-0001", title: "任务一", scenario: "normal" });
      const second = await setup.seedTask({ key: "selection-second-0002", title: "任务二", scenario: "normal" });
      server = await startWorkbenchServer({
        port: 0, dbPath: setup.db, evidenceBaseDir: setup.evidenceDir,
        webDistDir: path.join(REPO_ROOT, "web", "dist"), quiet: true,
      });
      const page = await browser.newPage();
      page.setDefaultTimeout(10_000);
      await page.route("**/api/tasks", async route => {
        const response = await route.fetch();
        const body: unknown = await response.json();
        assert.ok(isRecord(body) && Array.isArray(body["tasks"]));
        const sample: unknown = body["tasks"][0];
        assert.ok(isRecord(sample) && isRecord(sample["recovery"]));
        body["tasks"].push({ ...sample, taskId: "active", status: "running", recovery: { ...sample["recovery"], inFlight: true } });
        await route.fulfill({ response, json: body });
      });
      await page.goto(`${server.url}/?task=${first}`);
      await page.locator('[data-testid="review-timeline"]').waitFor();
      const select = (id: string) => page.locator(".task-item").filter({ hasText: id }).click();
      await page.route(`**/api/tasks/${second}`, async route => {
        const response = await route.fetch();
        await new Promise(resolve => setTimeout(resolve, 1150));
        await route.fulfill({ response });
      });
      await select(second);
      await page.waitForURL(url => url.searchParams.get("task") === second);
      assert.match(await page.locator(".task-item.selected").innerText(), /任务二/);
      await select(first);
      await page.waitForURL(url => url.searchParams.get("task") === first);
      const slow = page.waitForRequest(`**/api/tasks/${second}`);
      await select(second);
      await slow;
      const fast = page.waitForResponse(`**/api/tasks/${first}`);
      await select(first);
      await fast;
      await page.waitForTimeout(1250);
      assert.equal(new URL(page.url()).searchParams.get("task"), first);
      assert.match(await page.locator(".task-item.selected").innerText(), /任务一/);
    } finally {
      await browser.close();
      await server?.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
