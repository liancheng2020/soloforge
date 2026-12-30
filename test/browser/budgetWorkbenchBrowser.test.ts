import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { BrowserContext, Page } from "playwright";
import { LocalMockNotificationAdapter } from "../../src/notifications/index.js";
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
const WEB_DIST_DIR = path.join(REPO_ROOT, "web", "dist");

const connectionPayload = connectionFactory("V04C_BROWSER", "V04C Browser Gateway");
const seedTaskInDb = seedTask.bind(null, "V04-C 工作台成本与预算管理端到端回归任务。");

async function createGitRepo(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "v04c-browser@example.invalid");
  git(dir, "config", "user.name", "V04C Browser Test");
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "v04c-browser-repo", scripts: { test: "node --test" } }));
  git(dir, "add", ".");
  git(dir, "commit", "-m", "initial");
  return dir;
}

async function setupProjectAndRoles(dbPath: string, repoDir: string): Promise<string> {
  const projectStore = new WorkbenchStore(dbPath);
  let roleStore: RoleConfigStore | null = null;
  try {
    const projectService = new ProjectService(projectStore);
    const project = await projectService.create({ path: repoDir, name: "V04C Browser Repo" });
    roleStore = new RoleConfigStore(dbPath);
    const roleConfigService = new RoleConfigService(roleStore, {
      getProject: (id): ProjectConfigurationContext | null => {
        const item = projectStore.get(id);
        return item === null ? null : { id: item.id, name: item.name, hardLimits: item.hardLimits };
      },
      listProjects: () => projectStore.list().map((item) => ({ id: item.id, name: item.name })),
    });
    // Each role toolKind strictly matches its connection protocol.
    const designer = roleConfigService.createConnection(connectionPayload("V04C Browser Designer", "openai"));
    const developer = roleConfigService.createConnection(connectionPayload("V04C Browser Developer", "gateway"));
    const tester = roleConfigService.createConnection(connectionPayload("V04C Browser Tester", "deepseek"));
    const reviewer = roleConfigService.createConnection(connectionPayload("V04C Browser Reviewer", "openai"));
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
      name: "V04C Browser Template",
      independencePolicy: "independent_session",
      roles: {
        designer: role("codex_cli", designer, "gpt-5.4", "gpt", "plan", ["Read"]),
        developer: role("claude_code_cli", developer, "claude-sonnet-4-6", "claude", "acceptEdits", ["Read", "Edit"]),
        tester: role("codex_cli", tester, "deepseek-reasoner", "deepseek", "plan", ["Read"]),
        reviewer: role("codex_cli", reviewer, "gpt-5.4", "gpt", "plan", ["Read"]),
      },
    });
    roleConfigService.saveProjectBinding(project.id, { templateId: template.id, templateVersion: template.configVersion });
    return project.id;
  } finally {
    if (roleStore !== null) roleStore.close();
    projectStore.close();
  }
}

async function assertNoHorizontalOverflow(page: Page, contextLabel: string): Promise<void> {
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 1, `${contextLabel} 在 ${String(width)}px 出现横向溢出: ${String(overflow)}px`);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}

describe("V04-C Cost & Budget Workbench API + Browser E2E", () => {
  it("verifies budget guardrail & explicit acceptance in TaskCreatePanel, partial-cost subtotal & unknown balance display in TaskDetailPanel, controllable-clock 24h expiry, 1440/390 layouts, and clean resource shutdown", { timeout: 120_000 }, async (t) => {
    const browser = await launchBrowser(t);
    if (browser === null) return;
    t.after(() => browser.close());

    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04c-browser-"));
    const dbPath = path.join(tmp, "workbench.sqlite");
    const evidenceDir = path.join(tmp, "evidence");
    const repoDir = await createGitRepo(path.join(tmp, "repo"));
    let context: BrowserContext | null = null;
    let virtualNowMs = Date.now();

    try {
      const projectId = await setupProjectAndRoles(dbPath, repoDir);

      // Seed Task 1: role_limit scenario (4 role starts, 1 verify, 0 rework) -> partial-known subtotal $0.4 USD, CLI 4 vs API 11
      const ledgerTaskId = await seedTaskInDb({
        db: dbPath,
        evidenceDir,
        projectId,
        key: "v04c-browser-partial-ledger",
        title: "部分已知费用小计与角色明细展示",
        scenario: "role_limit",
        faults: {
          stageDurationsMs: { design: 1_500, test_plan: 900, develop: 2_200, verify: 400, review: 1_000 },
          stageTelemetry: {
            design: {
              requestedModel: "gpt-5.4",
              returnedModel: "gpt-5.4-2026-03",
              modelVerificationStatus: "simulated_unverified",
              cliLaunches: 1,
              modelApiRequests: 3,
              inputTokens: 1_100,
              outputTokens: 700,
              totalTokens: 1_800,
              usageSource: "cli_reported",
              billingMode: "api_pay_as_you_go",
              costSource: "cli_reported",
              settledCostUsd: 0.12,
            },
            test_plan: {
              requestedModel: "deepseek-reasoner",
              modelVerificationStatus: "unverified_gateway_echo",
              cliLaunches: 1,
              modelApiRequests: 2,
              totalTokens: null,
              usageSource: "subscription_quota",
              billingMode: "subscription_quota",
              costSource: "unknown",
              settledCostUsd: null,
            },
            develop: {
              requestedModel: "claude-sonnet-4-6",
              modelVerificationStatus: "simulated_unverified",
              cliLaunches: 1,
              modelApiRequests: 4,
              inputTokens: 2_000,
              outputTokens: 1_200,
              totalTokens: 3_200,
              usageSource: "cli_reported",
              billingMode: "api_pay_as_you_go",
              costSource: "verified_actual",
              settledCostUsd: 0.28,
            },
            review: {
              requestedModel: "gpt-5.4",
              modelVerificationStatus: "simulated_unverified",
              cliLaunches: 1,
              modelApiRequests: 2,
              totalTokens: null,
              usageSource: "unknown",
              billingMode: "unknown",
              costSource: "unknown",
              settledCostUsd: null,
            },
          },
        },
      });

      // Seed Task 2: waiting_decision for controllable-clock 24h expiry verification
      const waitTaskId = await seedTaskInDb({
        db: dbPath,
        evidenceDir,
        projectId,
        key: "v04c-browser-wait24h",
        title: "等待裁决 24 小时到期本地提示验证",
        scenario: "human_ambiguity",
        faults: { stageDurationsMs: { design: 600 } },
      });
      let waitDecisionId = "";
      let decisionCreatedMs = Date.now();
      const ro = new SqliteStateStore({ dbPath, readOnly: true });
      try {
        const waitDecision = ro.listV02CDecisions(waitTaskId).find((d) => d.status === "pending");
        assert.ok(waitDecision, "waitTaskId must have a pending decision");
        waitDecisionId = waitDecision.decisionId;
        decisionCreatedMs = Date.parse(waitDecision.createdAt);
        virtualNowMs = decisionCreatedMs + 1_000;
      } finally {
        ro.close();
      }

      // Seed Task 3: money-capped workbench task with untrusted cost source -> remaining balance MUST display as 未知 and block next dispatch
      const unverifiableTaskId = await seedTaskInDb({
        db: dbPath,
        evidenceDir,
        projectId,
        key: "v04c-browser-unverifiable",
        title: "不可核验费用未知余额展示",
        scenario: "role_limit",
        budgetPolicy: {
          enforcementMode: "count_and_time",
          maxBudgetUsd: 1.0,
          estimatedAttemptCostUsd: 0.3,
          hardCapEnforced: false,
          countAndTimeLimitsAccepted: true,
        },
        faults: {
          stageTelemetry: {
            design: {
              cliLaunches: 1,
              modelApiRequests: 2,
              totalTokens: 500,
              costSource: "legacy_unverified",
              settledCostUsd: 0.1,
            },
          },
        },
      });
      const roUnverifiable = new SqliteStateStore({ dbPath, readOnly: true });
      try {
        assert.equal(roUnverifiable.getTask(unverifiableTaskId)?.failureCode, "monetary_cost_unverifiable");
      } finally {
        roUnverifiable.close();
      }

      const runtimeErrors: string[] = [];
      const server = await startWorkbenchServer({
        port: 0,
        dbPath,
        evidenceBaseDir: evidenceDir,
        webDistDir: WEB_DIST_DIR,
        quiet: true,
        now: () => virtualNowMs,
        notifications: {
          adapter: new LocalMockNotificationAdapter({ supportedChannels: ["local_outbox", "feishu"] }),
          channels: ["local_outbox", "feishu"],
          pollIntervalMs: 60_000,
          now: () => virtualNowMs,
        },
      });

      try {
        await server.notifications.worker.stop({ timeoutMs: 2_000, abortInFlight: true });
        context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const page = await context.newPage();
        page.on("pageerror", (error) => runtimeErrors.push(`pageerror: ${error.message}`));
        page.on("console", (message) => {
          if (message.type() === "error" && !message.text().includes("Failed to load resource")) {
            runtimeErrors.push(`console.error: ${message.text()}`);
          }
        });

        // 1A. TaskCreatePanel blocks count_and_time when explicit acceptance checkbox is NOT checked!
        await page.goto(server.url, { waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.getByRole("button", { name: "＋ 新建离线任务", exact: true }).click();
        await page.locator("#task-title").fill("预算护栏校验任务");
        await page.locator("#task-requirement").fill("验证缺失次数时间限额接受及严格金额预算阻断。");
        await page.getByRole("button", { name: "检查项目、配置与预算" }).click();
        const blockers = page.locator(".preview-panel .blockers");
        await blockers.waitFor({ timeout: 10_000 });
        assert.match(await blockers.innerText(), /count_and_time_acceptance_required/);
        assert.equal(await page.locator(".confirm-box button.primary").isDisabled(), true, "start button must be disabled when count/time limits are not explicitly accepted");
        await assertNoHorizontalOverflow(page, "任务创建未接受次数时间限额阻断预览");

        // 1B. TaskCreatePanel blocks strict_monetary when hard cap is not enforced
        await page.locator(".advanced-box").evaluate((element) => {
          (element as HTMLDetailsElement).open = true;
        });
        await page.locator('[data-testid="budget-enforcement-mode"]').selectOption("strict_monetary");
        await page.getByRole("button", { name: "检查项目、配置与预算" }).click();
        await blockers.waitFor({ timeout: 10_000 });
        const blockerText = await blockers.innerText();
        assert.match(blockerText, /strict_monetary_budget_unsupported/);
        assert.match(blockerText, /严格金额预算/);
        assert.equal(await page.locator(".confirm-box button.primary").isDisabled(), true, "start button must be disabled when strict_monetary is blocked");
        await assertNoHorizontalOverflow(page, "任务创建严格金额预算阻断预览");

        // 1C. Switch back to count_and_time, explicitly check acceptance checkbox -> preview passes
        await page.locator('[data-testid="budget-enforcement-mode"]').selectOption("count_and_time");
        await page.locator('[data-testid="budget-accept-count-time"]').check();
        await page.getByRole("button", { name: "检查项目、配置与预算" }).click();
        const guardrailEl = page.locator('[data-testid="preview-budget-guardrail"]');
        await guardrailEl.waitFor({ timeout: 10_000 });
        assert.match(await guardrailEl.innerText(), /次数与时间限额/);
        assert.match(await guardrailEl.innerText(), /禁止严格金额预算无人值守/);
        assert.equal(await page.locator(".preview-panel .blockers").count(), 0);
        await assertNoHorizontalOverflow(page, "任务创建已接受次数时间限额通过预览");

        // 2. TaskDetailPanel partial-cost subtotal, CLI vs API separation, per-role breakdown & per-attempt ledger
        await page.goto(`${server.url}/?task=${encodeURIComponent(ledgerTaskId)}`, { waitUntil: "domcontentloaded", timeout: 15_000 });
        const summaryUsage = page.locator('[data-testid="summary-usage-card"]');
        await summaryUsage.waitFor({ timeout: 10_000 });
        const summaryStripText = await summaryUsage.innerText();
        assert.match(summaryStripText, /CLI 4 次/);
        assert.match(summaryStripText, /API 11 次/);
        assert.match(summaryStripText, /小计 \$0\.4 USD（部分）/, `Expected partial subtotal in summary strip, got: ${summaryStripText}`);

        await page.getByRole("tab", { name: /配置、额度与诊断/ }).click();
        const ledgerSection = page.locator('[data-testid="usage-ledger-section"]');
        await ledgerSection.waitFor({ timeout: 10_000 });
        const cliApiText = await page.locator('[data-testid="usage-cli-api-summary"]').innerText();
        assert.match(cliApiText, /CLI 启动：4 次/);
        assert.match(cliApiText, /模型 API 请求：11 次/);
        const tokensText = await page.locator('[data-testid="usage-tokens-summary"]').innerText();
        assert.match(tokensText, /部分已知小计 5000 tokens/);
        const costText = await page.locator('[data-testid="usage-cost-summary"]').innerText();
        assert.match(costText, /部分已知小计 \$0\.4 USD/);
        assert.match(costText, /不代表完整总费用/);
        await page.locator('[data-testid="usage-partial-subtotal-badge"]').waitFor({ timeout: 5_000 });

        const roleBreakdownText = await page.locator('[data-testid="usage-role-breakdown"]').innerText();
        assert.match(roleBreakdownText, /Designer/);
        assert.match(roleBreakdownText, /gpt-5\.4/);
        assert.match(roleBreakdownText, /Tester/);
        assert.match(roleBreakdownText, /未知/);
        assert.match(roleBreakdownText, /Developer/);
        assert.match(roleBreakdownText, /\$0\.28 USD/);

        const attemptLedgerText = await page.locator('[data-testid="usage-attempt-ledger"]').innerText();
        assert.match(attemptLedgerText, /5 条/);
        assert.match(attemptLedgerText, /已结算/);
        await assertNoHorizontalOverflow(page, "任务详情成本与预算台账");

        // 3. TaskDetailPanel for money-capped task with untrusted cost source -> MUST display unknown remaining balance!
        await page.goto(`${server.url}/?task=${encodeURIComponent(unverifiableTaskId)}`, { waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.locator('[data-testid="summary-usage-card"]').waitFor({ timeout: 10_000 });
        await page.getByRole("tab", { name: /配置、额度与诊断/ }).click();
        const monetaryGuardrailText = await page.locator('[data-testid="usage-monetary-guardrail"]').innerText();
        assert.match(monetaryGuardrailText, /已预留 \$0\.3 USD/);
        assert.match(monetaryGuardrailText, /剩余 未知（存在不可核验费用，禁止继续派发）/, `Expected unknown remaining balance text, got: ${monetaryGuardrailText}`);
        await assertNoHorizontalOverflow(page, "不可核验费用未知余额展示");

        // 4. Controllable-clock 24h waiting_decision expiry in Browser UI + API invalidation
        virtualNowMs = decisionCreatedMs + 23 * 60 * 60 * 1000;
        await page.goto(`${server.url}/?task=${encodeURIComponent(waitTaskId)}`, { waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.locator('[data-testid="summary-usage-card"]').waitFor({ timeout: 10_000 });
        assert.equal(await page.locator('[data-testid="expired-decision-alert"]').count(), 0, "23h wait must still be active");
        const detailUrl = `${server.url}/api/tasks/${encodeURIComponent(waitTaskId)}`;
        assert.equal((await fetch(detailUrl)).status, 401);
        const beforeExpiryRes = await context.request.get(detailUrl);
        assert.equal(beforeExpiryRes.status(), 200);
        const beforeExpiryBody = (await beforeExpiryRes.json()) as { task: { usage: { elapsedExecutionMs: number } } };
        assert.equal(beforeExpiryBody.task.usage.elapsedExecutionMs, 600, "23h wait must not add execution duration");

        virtualNowMs = decisionCreatedMs + 24 * 60 * 60 * 1000 + 60_000;
        await page.goto(`${server.url}/?task=${encodeURIComponent(waitTaskId)}`, { waitUntil: "domcontentloaded", timeout: 15_000 });
        const expiredAlert = page.locator('[data-testid="expired-decision-alert"]');
        await expiredAlert.waitFor({ timeout: 10_000 });
        assert.match(await expiredAlert.innerText(), /待裁决项已过期（不会自动批准）/);
        await assertNoHorizontalOverflow(page, "24小时裁决到期本地提示");

        const lateSubmit = await page.evaluate(
          async ({ taskId, decisionId }) => {
            const response = await fetch(
              `/api/tasks/${encodeURIComponent(taskId)}/decisions/${encodeURIComponent(decisionId)}`,
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ option: "url_only" }),
              },
            );
            const body = (await response.json()) as { error?: { code?: string } };
            return { status: response.status, code: body.error?.code ?? null };
          },
          { taskId: waitTaskId, decisionId: waitDecisionId },
        );
        assert.equal(lateSubmit.status, 409);
        assert.equal(lateSubmit.code, "decision_expired");

        assert.deepEqual(runtimeErrors, [], `Unexpected browser runtime errors: ${runtimeErrors.join(" | ")}`);
      } finally {
        if (context !== null) await context.close().catch(() => undefined);
        await server.close().catch(() => undefined);
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
