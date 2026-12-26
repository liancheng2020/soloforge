import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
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
import { V02C_LIMIT_DEFAULTS, type V02CFaults, type V02CLimits, type V02CScenario } from "../src/v02cTypes.js";
import { ProjectService, WorkbenchStore, startWorkbenchServer } from "../src/workbench.js";
import { V03B1_EXECUTION_MODE, V03B1_TASK_SCHEMA } from "../src/workbenchTaskService.js";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..");
const SHOTS = path.join(REPO_ROOT, "docs", "screenshots", "v03b3");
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
  const directory = UPDATE_SCREENSHOTS ? SHOTS : path.join(tempDir, "controls-screenshots");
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
  git(dir, "config", "user.email", "controls-browser@example.invalid");
  git(dir, "config", "user.name", "Controls Browser Test");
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
      baseUrlEnvVar: "SOLOFORGE_CTRL_BROWSER_GEMINI_URL",
      authType: "auth_token_env",
      credentialEnvVar: "SOLOFORGE_CTRL_BROWSER_GEMINI_TOKEN",
      billingMode: "gateway_billed",
      viaGateway: true,
      gatewayName: "Controls Browser Gateway",
      declaredUpstream: "gemini-api",
    };
  }
  return {
    name,
    provider: "deepseek_official",
    protocol: "openai_responses_compatible",
    baseUrlEnvVar: "SOLOFORGE_CTRL_BROWSER_DEEPSEEK_URL",
    authType: "api_key_env",
    credentialEnvVar: "SOLOFORGE_CTRL_BROWSER_DEEPSEEK_KEY",
    billingMode: "api_pay_as_you_go",
    viaGateway: false,
    declaredUpstream: "DeepSeek Official",
  };
}

async function seedTaskInDb(params: {
  readonly db: string;
  readonly evidenceDir: string;
  readonly projectId: string;
  readonly key: string;
  readonly title: string;
  readonly scenario: V02CScenario;
  readonly faults?: V02CFaults;
  readonly maxStagesToExecute?: number;
  readonly executeInitial?: boolean;
}): Promise<string> {
  const projectStore = new WorkbenchStore(params.db);
  const projectService = new ProjectService(projectStore);
  const roleStore = new RoleConfigStore(params.db);
  const roleConfigService = new RoleConfigService(roleStore, {
    getProject: (id): ProjectConfigurationContext | null => {
      const item = projectStore.get(id);
      return item === null ? null : { id: item.id, name: item.name, hardLimits: item.hardLimits };
    },
    listProjects: () => projectStore.list().map((item) => ({ id: item.id, name: item.name })),
  });
  const stateStore = new SqliteStateStore({ dbPath: params.db });
  const keyHash = sha256(params.key);
  const taskId = `task-v03b1-${keyHash.slice(0, 24)}`;
  const taskEvidenceDir = path.join(params.evidenceDir, taskId);
  const workspaceKey = `v03b1-offline-${taskId}`;
  const workspaceParent = path.join(os.tmpdir(), "soloforge-v03b1-workspaces", taskId);
  const limits: V02CLimits = { ...V02C_LIMIT_DEFAULTS };
  const faults: V02CFaults = params.faults ?? {};
  try {
    const project = projectStore.get(params.projectId)!;
    const inspected = await projectService.inspect(project.path);
    const resolution = roleConfigService.resolve({ projectId: project.id });
    const roleMaxLaunches: Readonly<Record<AgentRole, number>> = {
      designer: resolution.roles.designer.config.maxLaunches,
      developer: resolution.roles.developer.config.maxLaunches,
      tester: resolution.roles.tester.config.maxLaunches,
      reviewer: resolution.roles.reviewer.config.maxLaunches,
    };
    const fixtureBaseline = computeDeliveryRecordsBaselineRef();
    const requirement = "离线控制浏览器端到端验证任务。";
    stateStore.runInTransactionWithConnection((connection) => {
      const snapshot = roleConfigService.freezeSnapshotInTransaction(
        { projectId: project.id, expectedPreviewDigest: resolution.previewDigest },
        (rec) => { insertSnapshotRecord(connection, rec); },
      );
      const base = buildV02CConfigSnapshot({
        workspaceKey,
        evidenceDir: taskEvidenceDir,
        independencePolicy: "independent_session",
        timeoutMs: limits.maxStageMs,
        baselineRef: fixtureBaseline,
        scenario: params.scenario,
        limits,
        roleMaxLaunches,
        tempWorkspaceParent: workspaceParent,
        tempWorkspaceRoot: os.tmpdir(),
        faults,
      });
      const binding = {
        schemaVersion: V03B1_TASK_SCHEMA,
        taskId,
        title: params.title,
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
          id: project.id,
          name: project.name,
          path: project.path,
          rootPath: inspected.git.rootPath,
          configVersion: project.configVersion,
          branch: inspected.git.branch,
          headSha: inspected.git.headSha!,
          detachedHead: inspected.git.detachedHead,
          dirty: inspected.git.dirty,
          changedFileCount: inspected.git.changedFileCount,
          stagedCount: inspected.git.stagedCount,
          unstagedCount: inspected.git.unstagedCount,
          untrackedCount: inspected.git.untrackedCount,
          changedFiles: [...inspected.git.changedFiles],
          commands: { ...project.commands },
          allowedPaths: [...project.allowedPaths],
          forbiddenPaths: [...project.forbiddenPaths],
          hardLimits: { ...project.hardLimits, protectedPaths: [...project.hardLimits.protectedPaths] },
          repositoryIdentity: project.repositoryIdentity!,
        },
        configuration: {
          snapshotId: snapshot.id,
          snapshotHash: snapshot.snapshotHash,
          previewDigest: snapshot.resolution.previewDigest,
          independencePolicy: "independent_session" as const,
        },
        budgets: { limits, roleMaxLaunches },
        idempotency: { keyHash, requestDigest: sha256(canonicalJson({ taskId, title: params.title })) },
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
      new V02COrchestrator(stateStore, taskEvidenceDir).createTask({
        taskId,
        workspaceKey,
        baselineRef: fixtureBaseline,
        rawRequirement: V02B_DEFAULT_RAW_REQUIREMENT,
        configSnapshot,
        evidenceDir: taskEvidenceDir,
        limits,
      });
    });
    if (params.executeInitial !== false) {
      await runV02CFourRoleTask({
        taskId,
        stateDbPath: params.db,
        evidenceBaseDir: taskEvidenceDir,
        workspaceKey,
        requirement: V02B_DEFAULT_RAW_REQUIREMENT,
        timeoutMs: limits.maxStageMs,
        independencePolicy: "independent_session",
        scenario: params.scenario,
        limits,
        faults,
        maxStagesToExecute: params.maxStagesToExecute ?? 30,
      });
    }
    return taskId;
  } finally {
    await rm(workspaceParent, { recursive: true, force: true }).catch(() => undefined);
    stateStore.close();
    roleStore.close();
    projectStore.close();
  }
}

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
