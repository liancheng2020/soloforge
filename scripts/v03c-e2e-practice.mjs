#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const DEFAULT_SOURCE_REPO = "/Users/lianchengwuyou/Downloads/codex-project/feedrelay";
const DEFAULT_BASELINE_SHA = "64d2156700426fdfa6e247e1d60c30c99dd8969b";
const TARGET_REQUIREMENT =
  "在 FeedRelay 的投递记录里，增加“只看结果不确定”的筛选，刷新后保留选择。不要改变消息发送行为。";

function getArg(flag, fallback) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

function git(cwd, ...args) {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
  }).trim();
}

function resolveBrowserExecutable() {
  const configured = process.env.SOLOFORGE_BROWSER_PATH || process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (configured) {
    if (!existsSync(configured)) throw new Error(`配置的浏览器路径不存在：${configured}`);
    return configured;
  }
  const candidates = [
    (() => { try { return chromium.executablePath(); } catch { return undefined; } })(),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);
  const found = candidates.find((p) => existsSync(p));
  if (!found) throw new Error("未找到可执行 Chrome/Chromium；请设置 SOLOFORGE_BROWSER_PATH。");
  return found;
}

function requireDistModule(relPath) {
  const abs = path.join(REPO_ROOT, relPath);
  if (!existsSync(abs)) {
    throw new Error(`缺少构建产物 ${relPath}，请先运行 npm run build。`);
  }
  return import(pathToFileURL(abs).href);
}

function createRemoteFreeClone(sourceRepo, baselineSha, destDir, branchName = null) {
  git(path.dirname(destDir), "clone", "--no-hardlinks", "--no-checkout", "--", sourceRepo, destDir);
  git(destDir, "remote", "remove", "origin");
  if (branchName) {
    git(destDir, "checkout", "-B", branchName, baselineSha);
  } else {
    git(destDir, "checkout", "--detach", baselineSha);
  }
  assert.equal(git(destDir, "rev-parse", "HEAD"), baselineSha, "隔离副本 HEAD 与冻结基线不一致");
  assert.equal(git(destDir, "remote"), "", "隔离副本必须无任何 Git remote");
}

async function main() {
  const sourceRepo = path.resolve(getArg("--source", DEFAULT_SOURCE_REPO));
  const baselineSha = getArg("--baseline", DEFAULT_BASELINE_SHA).toLowerCase();
  const keepTemp = process.argv.includes("--keep-temp");
  const outputArg = getArg("--output", null);

  if (!existsSync(sourceRepo)) {
    throw new Error(`参考仓库不存在：${sourceRepo}（可通过 --source 指定）`);
  }
  const webDistDir = path.join(REPO_ROOT, "web", "dist");
  if (!existsSync(path.join(webDistDir, "index.html"))) {
    throw new Error("缺少 web/dist/index.html，请先运行 npm run build。");
  }

  const sourceHeadBefore = git(sourceRepo, "rev-parse", "HEAD");
  const sourceStatusBefore = git(sourceRepo, "status", "--porcelain");
  git(sourceRepo, "rev-parse", "--verify", `${baselineSha}^{commit}`);

  const [{ ProjectService, WorkbenchStore, startWorkbenchServer }, { RoleConfigService }, { RoleConfigStore }, { SqliteStateStore }, { WorkbenchTaskService, V03C_EXECUTION_MODE }, { WorkbenchReviewService }, { resolveEvidencePath }] = await Promise.all([
    requireDistModule("dist/src/workbench/server.js"),
    requireDistModule("dist/src/config/roleConfigService.js"),
    requireDistModule("dist/src/config/roleConfigStore.js"),
    requireDistModule("dist/src/storage/stateStore.js"),
    requireDistModule("dist/src/workbench/taskService.js"),
    requireDistModule("dist/src/workbench/reviewService.js"),
    requireDistModule("dist/src/security/redaction.js"),
  ]);

  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "soloforge-v03c-e2e-"));
  const outDir = outputArg ? path.resolve(outputArg) : path.join(tmpRoot, "outputs");
  await mkdir(outDir, { recursive: true });
  const shotsDir = path.join(outDir, "screenshots");
  await mkdir(shotsDir, { recursive: true });

  const isoRepoDir = path.join(tmpRoot, "feedrelay-isolated");
  createRemoteFreeClone(sourceRepo, baselineSha, isoRepoDir, "main");
  const dbPath = path.join(tmpRoot, "workbench.sqlite");
  const evidenceDir = path.join(tmpRoot, "evidence");

  // Pre-register isolated copy and 4-role template with SEPARATE Designer and Reviewer connections/session homes
  const projectStore = new WorkbenchStore(dbPath);
  const projectService = new ProjectService(projectStore);
  const project = await projectService.create({
    path: isoRepoDir,
    name: "FeedRelay 隔离副本",
    allowedPaths: ["web/**", "test/**"],
    forbiddenPaths: ["server/**"],
  });
  const roleStore = new RoleConfigStore(dbPath);
  const roleConfigService = new RoleConfigService(roleStore, {
    getProject: (id) => {
      const item = projectStore.get(id);
      return item === null ? null : { id: item.id, name: item.name, hardLimits: item.hardLimits };
    },
    listProjects: () => projectStore.list().map((item) => ({ id: item.id, name: item.name })),
  });
  const designerConn = roleConfigService.createConnection({
    name: "V03C E2E OpenAI Designer",
    provider: "openai_direct",
    protocol: "openai_responses_compatible",
    authType: "account_session_home_env",
    sessionHomeEnvVar: "SOLOFORGE_V03C_E2E_DESIGNER_HOME",
    billingMode: "subscription_quota",
    viaGateway: false,
    declaredUpstream: "OpenAI (ChatGPT Subscription)",
  });
  const developerConn = roleConfigService.createConnection({
    name: "V03C E2E Gemini Developer",
    provider: "gemini_via_compatible_gateway",
    protocol: "anthropic_messages_compatible",
    baseUrlEnvVar: "SOLOFORGE_V03C_E2E_GEMINI_URL",
    authType: "auth_token_env",
    credentialEnvVar: "SOLOFORGE_V03C_E2E_GEMINI_TOKEN",
    billingMode: "gateway_billed",
    viaGateway: true,
    gatewayName: "V03C E2E Gateway",
    declaredUpstream: "gemini-api",
  });
  const testerConn = roleConfigService.createConnection({
    name: "V03C E2E DeepSeek Tester",
    provider: "deepseek_official",
    protocol: "openai_responses_compatible",
    baseUrlEnvVar: "SOLOFORGE_V03C_E2E_DEEPSEEK_URL",
    authType: "api_key_env",
    credentialEnvVar: "SOLOFORGE_V03C_E2E_DEEPSEEK_KEY",
    billingMode: "api_pay_as_you_go",
    viaGateway: false,
    declaredUpstream: "DeepSeek Official",
  });
  const reviewerConn = roleConfigService.createConnection({
    name: "V03C E2E OpenAI Reviewer",
    provider: "openai_direct",
    protocol: "openai_responses_compatible",
    authType: "account_session_home_env",
    sessionHomeEnvVar: "SOLOFORGE_V03C_E2E_REVIEWER_HOME",
    billingMode: "subscription_quota",
    viaGateway: false,
    declaredUpstream: "OpenAI (ChatGPT Subscription)",
  });
  assert.notEqual(designerConn.id, reviewerConn.id, "Designer 与 Reviewer 必须使用独立连接");
  assert.notEqual(designerConn.sessionHomeEnvVar, reviewerConn.sessionHomeEnvVar, "Designer 与 Reviewer 必须使用独立会话目录变量");

  const template = roleConfigService.createTemplate({
    name: "V03-C 隔离演练默认模板",
    description: "FeedRelay 隔离副本四角色演练模板",
    independencePolicy: "independent_session",
    roles: {
      designer: {
        toolKind: "codex_cli", connectionId: designerConn.id, connectionVersion: designerConn.configVersion,
        requestedModel: "gpt-e2e-designer", expectedModelFamily: "openai", strictModelVerification: true,
        timeoutMs: 90_000, maxLaunches: 3, permissionMode: "plan", allowedTools: ["Read"],
      },
      developer: {
        toolKind: "claude_code_cli", connectionId: developerConn.id, connectionVersion: developerConn.configVersion,
        requestedModel: "gemini-e2e-developer", expectedModelFamily: "gemini", strictModelVerification: true,
        timeoutMs: 90_000, maxLaunches: 4, permissionMode: "acceptEdits", allowedTools: ["Read", "Edit"],
      },
      tester: {
        toolKind: "codex_cli", connectionId: testerConn.id, connectionVersion: testerConn.configVersion,
        requestedModel: "deepseek-e2e-tester", expectedModelFamily: "deepseek", strictModelVerification: true,
        timeoutMs: 90_000, maxLaunches: 3, permissionMode: "plan", allowedTools: ["Read"],
      },
      reviewer: {
        toolKind: "codex_cli", connectionId: reviewerConn.id, connectionVersion: reviewerConn.configVersion,
        requestedModel: "gpt-e2e-reviewer", expectedModelFamily: "openai", strictModelVerification: true,
        timeoutMs: 90_000, maxLaunches: 3, permissionMode: "plan", allowedTools: ["Read"],
      },
    },
  });
  roleConfigService.saveProjectBinding(project.id, {
    templateId: template.id,
    templateVersion: template.configVersion,
  });
  roleStore.close();
  projectStore.close();

  // Keep Chrome sandbox enabled (Playwright defaults chromiumSandbox to false; explicitly pass true)
  const browser = await chromium.launch({
    executablePath: resolveBrowserExecutable(),
    headless: true,
    chromiumSandbox: true,
    args: ["--enable-automation"],
  });
  const runtimeErrors = [];
  const httpErrors = [];
  const requestFailures = [];
  let taskId = null;

  const server = await startWorkbenchServer({
    port: 0,
    dbPath,
    evidenceBaseDir: evidenceDir,
    webDistDir,
    quiet: true,
  });
  try {
    const cdp = await browser.newBrowserCDPSession();
    const command = await cdp.send("Browser.getBrowserCommandLine");
    await cdp.detach();
    assert.ok(!command.arguments.some((arg) => arg.split("=")[0] === "--no-sandbox"), "Chrome sandbox disabled");
    const faviconResp = await fetch(`${server.url}/favicon.ico`);
    assert.ok(faviconResp.status < 400, `/favicon.ico must not return error status (got ${faviconResp.status})`);

    const context = await browser.newContext({ viewport: { width: 1440, height: 980 }, locale: "zh-CN" });
    const page = await context.newPage();
    page.on("pageerror", (err) => runtimeErrors.push(`pageerror: ${err.message}`));
    page.on("console", (msg) => {
      if (msg.type() === "error") runtimeErrors.push(`console: ${msg.text()}`);
    });
    page.on("response", (resp) => {
      if (resp.status() >= 400) httpErrors.push(`${resp.status()} ${resp.url()}`);
    });
    page.on("requestfailed", (req) => {
      const failureText = req.failure()?.errorText ?? "unknown";
      if (!failureText.includes("ERR_ABORTED")) {
        requestFailures.push(`${req.method()} ${req.url()} (${failureText})`);
      }
    });

    await page.goto(server.url, { waitUntil: "domcontentloaded", timeout: 20_000 });
    await page.locator(".summary-grid").waitFor({ timeout: 20_000 });

    // P3 layout assertion: desktop 3 columns vs 390px 1 column
    const desktopCols = await page.locator(".summary-grid").evaluate((el) =>
      getComputedStyle(el).gridTemplateColumns.trim().split(/\s+/).filter(Boolean).length,
    );
    assert.equal(desktopCols, 3, "Desktop 1440px .summary-grid must render 3 columns");
    const desktopOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(desktopOverflow <= 1, `Desktop overflow: ${desktopOverflow}px`);
    await page.screenshot({ path: path.join(shotsDir, "desktop-1440-overview.png"), fullPage: true });

    await page.setViewportSize({ width: 390, height: 844 });
    const narrowCols = await page.locator(".summary-grid").evaluate((el) =>
      getComputedStyle(el).gridTemplateColumns.trim().split(/\s+/).filter(Boolean).length,
    );
    assert.equal(narrowCols, 1, "Narrow 390px .summary-grid must render 1 column");
    const narrowOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(narrowOverflow <= 1, `390px overview overflow: ${narrowOverflow}px`);
    await page.screenshot({ path: path.join(shotsDir, "mobile-390-overview.png"), fullPage: true });

    await page.setViewportSize({ width: 1440, height: 980 });
    await page.getByRole("button", { name: "＋ 新建离线任务" }).click();
    await page.locator("#task-execution-mode").selectOption(V03C_EXECUTION_MODE);
    await page.locator("#task-title").fill("FeedRelay 投递记录增加只看结果不确定筛选");
    await page.locator("#task-requirement").fill(TARGET_REQUIREMENT);
    await page.locator("#task-constraints").fill("仅修改 web/** 与 test/**，不改动 server/**，不执行目标仓库脚本。");
    const { previewIsolatedPractice } = await requireDistModule("dist/test/helpers/browser.js");
    await previewIsolatedPractice(page);
    const previewText = await page.locator(".preview-panel").innerText();
    assert.match(previewText, /隔离项目演练/);
    assert.match(previewText, new RegExp(baselineSha.slice(0, 10)));
    assert.match(previewText, /未核验项/);
    await page.screenshot({ path: path.join(shotsDir, "desktop-1440-preview.png"), fullPage: true });

    await page.locator(".confirm-check input[type='checkbox']").check();
    const createRespPromise = page.waitForResponse((r) => r.url().includes("/api/tasks") && r.request().method() === "POST");
    await page.getByRole("button", { name: "确认并启动隔离项目演练" }).click();
    const createResp = await createRespPromise;
    assert.equal(createResp.status(), 201);
    const createdBody = await createResp.json();
    taskId = createdBody.task.taskId;
    assert.ok(taskId, "Missing created taskId");

    // Local decision -> choose url_only -> safe resume
    await page.locator('[data-testid="pending-decision-card"]').waitFor({ timeout: 30_000 });
    await page.screenshot({ path: path.join(shotsDir, "desktop-1440-decision.png"), fullPage: true });
    await page.locator('[data-testid="submit-decision-btn"]').click();
    await page.waitForFunction(() => {
      const btn = document.querySelector('[data-testid="resume-task-btn"]');
      return btn !== null && !btn.disabled;
    }, undefined, { timeout: 20_000 });
    await page.locator('[data-testid="resume-task-btn"]').click();

    // The page may briefly report missing evidence while the runner seals
    // the report. Only a settled task can decide the outcome of this rehearsal.
    const deadline = Date.now() + 120_000;
    while (true) {
      const task = await page.evaluate(async (id) => {
        const response = await fetch("/api/tasks/" + encodeURIComponent(id), { signal: AbortSignal.timeout(10_000) });
        if (!response.ok) throw new Error("读取演练状态失败 HTTP " + response.status);
        return (await response.json()).task;
      }, taskId);
      if (!task.recovery.inFlight && !["queued", "running", "cancelling"].includes(task.status)) {
        if (task.status !== "ready_for_delivery" || !task.result.fixtureDeliveryEligible) {
          throw new Error(["隔离项目演练提前终止", task.status, task.failureCode, task.result.diagnostic?.message ?? task.statusReason].join(" "));
        }
        break;
      }
      if (Date.now() >= deadline) throw new Error("等待演练结束超时 " + task.status);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    const result = page.locator(".task-detail .result-box");
    await result.getByText("隔离项目本地待推送预览就绪", { exact: true }).waitFor({ timeout: 20_000 });
    const resultMessage = await result.locator("p").innerText();
    assert.match(resultMessage, /隔离项目演练.*离线角色.*受控副本/);
    assert.doesNotMatch(resultMessage, /固定样例/);
    await page.getByRole("tab", { name: "交付摘要与提交建议" }).click();
    await page.locator('[data-testid="review-delivery-summary"]').waitFor({ timeout: 20_000 });
    const deliveryText = await page.locator('[data-testid="review-delivery-summary"]').innerText();
    assert.match(deliveryText, /feat: 支持筛选结果不确定的投递记录/);
    assert.match(deliveryText, /soloforge\//);
    assert.match(deliveryText, /AC-3/);
    assert.match(deliveryText, /realDeliveryAuthorized/);
    await page.screenshot({ path: path.join(shotsDir, "desktop-1440-delivery.png"), fullPage: true });

    await page.setViewportSize({ width: 390, height: 844 });
    const deliveryNarrowOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(deliveryNarrowOverflow <= 1, `390px delivery overflow: ${deliveryNarrowOverflow}px`);
    await page.screenshot({ path: path.join(shotsDir, "mobile-390-delivery.png"), fullPage: true });

    await context.close();
  } finally {
    await server.close();
    await browser.close();
  }

  assert.deepEqual(runtimeErrors, [], `Browser console/page errors: ${runtimeErrors.join(" | ")}`);
  assert.deepEqual(httpErrors, [], `HTTP >=400 errors: ${httpErrors.join(" | ")}`);
  assert.deepEqual(requestFailures, [], `Failed requests: ${requestFailures.join(" | ")}`);

  // Strict evidence & patch replay audit
  const auditProjectStore = new WorkbenchStore(dbPath);
  const auditProjectService = new ProjectService(auditProjectStore);
  const auditRoleStore = new RoleConfigStore(dbPath);
  const auditRoleService = new RoleConfigService(auditRoleStore, {
    getProject: (id) => {
      const item = auditProjectStore.get(id);
      return item === null ? null : { id: item.id, name: item.name, hardLimits: item.hardLimits };
    },
    listProjects: () => auditProjectStore.list().map((item) => ({ id: item.id, name: item.name })),
  });
  const auditStateStore = new SqliteStateStore({ dbPath });
  const auditTaskService = new WorkbenchTaskService({
    store: auditProjectStore,
    roleConfigService: auditRoleService,
    stateStore: auditStateStore,
    stateDbPath: dbPath,
    evidenceBaseDir: evidenceDir,
    inspectProject: (targetPath) => auditProjectService.inspect(targetPath),
  });
  const auditReviewService = new WorkbenchReviewService({ stateStore: auditStateStore, taskService: auditTaskService });

  let summary;
  try {
    const review = auditReviewService.getReview(taskId);
    assert.equal(review.deliverySummary.fixtureDeliveryEligible, true);
    assert.equal(review.deliverySummary.realDeliveryAuthorized, false);
    assert.equal(review.deliverySummary.commitSuggestion.message, "feat: 支持筛选结果不确定的投递记录");
    assert.equal(review.candidates.length, 2, "Expected Candidate A and Candidate B");

    const candA = review.candidates.find((c) => c.round === 1);
    const candB = review.candidates.find((c) => c.round === 2);
    assert.ok(candA && candB);
    const verA = candA.verifications.at(-1);
    const verB = candB.verifications.at(-1);
    const revB = candB.reviews.at(-1);
    assert.ok(verA && verB && revB);
    assert.equal(verA.passed, false);
    assert.deepEqual(verA.cases.filter((c) => !c.passed).map((c) => c.criterionId), ["AC-3"]);
    assert.equal(verB.passed, true);
    assert.deepEqual(verB.cases.map((c) => c.criterionId), ["AC-1", "AC-2", "AC-3", "AC-4"]);
    assert.equal(revB.verdict, "approve");
    assert.equal(revB.freshSessionVerified, true);

    const taskRecord = auditTaskService.getTaskRecord(taskId);
    const candRecs = auditStateStore.listCandidates(taskId);
    const recA = candRecs.find((c) => c.candidateId === candA.candidateId);
    const recB = candRecs.find((c) => c.candidateId === candB.candidateId);
    assert.ok(recA && recB);

    const patchAAbs = resolveEvidencePath(taskRecord.evidenceDir, recA.diffPath);
    const patchBAbs = resolveEvidencePath(taskRecord.evidenceDir, recB.diffPath);
    await copyFile(patchAAbs, path.join(outDir, "candidate-a.diff"));
    await copyFile(patchBAbs, path.join(outDir, "candidate-b.diff"));

    let replayBDir = null;
    for (const [label, patchPath] of [["candidate-a", patchAAbs], ["candidate-b", patchBAbs]]) {
      const replayDir = path.join(tmpRoot, `replay-${label}`);
      createRemoteFreeClone(isoRepoDir, baselineSha, replayDir);
      git(replayDir, "apply", "--check", "--", patchPath);
      git(replayDir, "apply", "--", patchPath);
      if (label === "candidate-b") replayBDir = replayDir;
    }
    assert.ok(replayBDir !== null);
    const testFileContent = await readFile(path.join(replayBDir, "test", "uncertain-filter.test.ts"), "utf8");
    assert.match(testFileContent, /from '\.\.[\/]web[\/]uncertain-filter\.js'/);
    const { verifyGeneratedCompanion } = await requireDistModule("dist/test/isolatedPracticeCompanion.js");
    const companionTestsPassed = await verifyGeneratedCompanion(replayBDir);

    const isoHeadAfter = git(isoRepoDir, "rev-parse", "HEAD");
    const isoStatusAfter = git(isoRepoDir, "status", "--porcelain");
    assert.equal(isoHeadAfter, baselineSha, "Registered isolated copy HEAD changed");
    assert.equal(isoStatusAfter, "", "Registered isolated copy worktree dirtied");

    const sourceHeadAfter = git(sourceRepo, "rev-parse", "HEAD");
    const sourceStatusAfter = git(sourceRepo, "status", "--porcelain");
    assert.equal(sourceHeadAfter, sourceHeadBefore, "Original source repository HEAD changed");
    assert.equal(sourceStatusAfter, sourceStatusBefore, "Original source repository status changed");

    summary = {
      schemaVersion: "v03c.e2e-practice-summary.1",
      passed: true,
      taskId,
      baselineSha,
      executionMode: V03C_EXECUTION_MODE,
      roleConnectionsSeparated: {
        designerConnectionId: designerConn.id,
        reviewerConnectionId: reviewerConn.id,
        designerSessionHomeEnvVar: designerConn.sessionHomeEnvVar,
        reviewerSessionHomeEnvVar: reviewerConn.sessionHomeEnvVar,
      },
      candidateA: {
        candidateId: candA.candidateId,
        failedCriteria: verA.cases.filter((c) => !c.passed).map((c) => c.criterionId),
        gitApplyCheck: "passed",
      },
      candidateB: {
        candidateId: candB.candidateId,
        passedCases: verB.passedTests,
        totalCases: verB.totalTests,
        freshSessionVerified: revB.freshSessionVerified,
        gitApplyCheck: "passed",
        companionTestDirectImportVerified: true,
        companionTestsPassed,
        ac4: verB.cases.find((item) => item.criterionId === "AC-4").actual,
      },
      deliveryPreview: {
        fixtureDeliveryEligible: review.deliverySummary.fixtureDeliveryEligible,
        realDeliveryAuthorized: review.deliverySummary.realDeliveryAuthorized,
        targetBranch: review.deliverySummary.targetBranch,
        commitSuggestion: review.deliverySummary.commitSuggestion.message,
        changedFiles: review.deliverySummary.changedFiles,
        unverifiedItems: review.deliverySummary.unverifiedItems,
      },
      p3Layout: { desktopColumns: 3, narrow390Columns: 1, horizontalOverflow: "<=1px" },
      consoleErrors: runtimeErrors,
      httpErrors,
      requestFailures,
      sourceRepositoryUntouched: true,
      outputsDir: outDir,
    };
    await writeFile(path.join(outDir, "v03c-e2e-summary.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  } finally {
    auditStateStore.close();
    auditRoleStore.close();
    auditProjectStore.close();
    if (!keepTemp && outputArg) {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  }

  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}

main().catch((error) => {
  process.stderr.write(`V03-C E2E practice failed: ${error instanceof Error ? error.stack || error.message : String(error)}\n`);
  process.exit(1);
});
