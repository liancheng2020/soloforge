import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { BrowserContext, Page } from "playwright";
import { launchBrowser } from "./helpers/browser.js";
import { jsonRequest, record, sessionCookie } from "./helpers/http.js";
import { seedTaskInDb as seedBaseTask } from "./helpers/seedTask.js";
import { connectionFactory, git } from "./helpers/workbenchFixture.js";
import { RoleConfigService, type ProjectConfigurationContext } from "../src/roleConfigService.js";
import { RoleConfigStore } from "../src/roleConfigStore.js";
import type { ConnectionView, RoleConfig } from "../src/roleConfigTypes.js";
import { SqliteStateStore } from "../src/stateStore.js";
import { isTaskStatus, RECOVERY_VERDICTS } from "../src/stateTypes.js";
import { V02COrchestrator } from "../src/v02cOrchestrator.js";
import { V02C_LIMIT_DEFAULTS } from "../src/v02cTypes.js";
import { ProjectService, WorkbenchStore, startWorkbenchServer } from "../src/workbench.js";
import {
  V03B1_EXECUTION_MODE,
  V03C_EXECUTION_MODE,
  WorkbenchTaskError,
  WorkbenchTaskService,
  type StartupReconciliationReport,
} from "../src/workbenchTaskService.js";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..");
const WEB_DIST_DIR = path.join(REPO_ROOT, "web", "dist");
const WORKER_SCRIPT = path.join(TEST_DIR, "v04aServerWorker.js");
const SHOTS_DIR = path.join(REPO_ROOT, "docs", "screenshots", "v04a");
const UPDATE_SCREENSHOTS = process.env["UPDATE_SOLOFORGE_SCREENSHOTS"] === "1";

const connectionPayload = connectionFactory("V04A_BG", "V04-A Recovery Gateway");
const seedTaskInDb = seedBaseTask.bind(null, "V04-A 后台续跑与服务重启恢复验证任务。");

const FEEDRELAY_REQUIREMENT =
  "在 FeedRelay 的投递记录里，增加“只看结果不确定”的筛选，刷新后保留选择。不要改变消息发送行为。";

const MINIMAL_FEEDRELAY_APP_VUE = `<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';

interface Item {
  id: string;
  title: string;
  status: string;
  pushStatus: string;
}
interface Detail {
  id: string;
}

const deliveryLabels: Record<string, string> = {
  waiting: '等待推送',
  sending: '推送中',
  sent: '已推送',
  attention: '需要关注',
};

const busy = ref(false),
  items = ref<Item[]>([]),
  total = ref(0),
  page = ref(1),
  pageSize = ref(20),
  sourceFilter = ref(''),
  statusFilter = ref(''),
  detail = ref<Detail | null>(null);

async function api<T>(endpoint: string): Promise<T> {
  const res = await fetch('/api' + endpoint, { method: 'GET' });
  if (!res.ok) throw new Error('HTTP ' + String(res.status));
  return (await res.json()) as T;
}

async function act(fn: () => Promise<void>) {
  busy.value = true;
  try {
    await fn();
  } finally {
    busy.value = false;
  }
}

async function load() {
  const result = await api<{ items: Item[]; total: number; page: number }>(
    \`/items?page=\${page.value}&pageSize=\${pageSize.value}&source=\${encodeURIComponent(sourceFilter.value)}&status=\${statusFilter.value}\`,
  );
  items.value = result.items;
  total.value = result.total;
}

async function filter() {
  page.value = 1;
  await act(load);
}

const hasDetail = computed(() => detail.value !== null);

onMounted(() => {
  void act(load);
});
</script>

<template>
  <main class="updates-page" :data-has-detail="String(hasDetail)">
    <div class="filter-bar">
      <label
            >推送状态<select v-model="statusFilter" @change="filter">
              <option value="">全部状态</option>
              <option v-for="(name, key) in deliveryLabels" :key="key" :value="key">
                {{ name }}
              </option>
            </select></label
          >
    </div>
    <p class="count">共 {{ total }} 条</p>
    <table class="updates-table">
      <tbody>
        <tr v-for="item in items" :key="item.id">
          <td class="update-title-cell"><a :href="'#items/' + item.id">{{ item.title }}</a></td>
          <td>{{ item.status }}</td>
        </tr>
      </tbody>
    </table>
  </main>
</template>
`;

interface WorkerInfo {
  readonly child: ChildProcess;
  readonly pid: number;
  readonly url: string;
  readonly port: number;
  readonly startupReconciliation: StartupReconciliationReport;
  readonly exitPromise: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>;
}

async function spawnWorkbenchWorker(params: {
  readonly dbPath: string;
  readonly evidenceBaseDir: string;
  readonly crashMode?: "none" | "mid_stage" | "after_commit";
  readonly targetStage?: string;
}): Promise<WorkerInfo> {
  const args = [
    WORKER_SCRIPT,
    params.dbPath,
    params.evidenceBaseDir,
    WEB_DIST_DIR,
    params.crashMode ?? "none",
    params.targetStage ?? "",
  ];
  const child = spawn(process.execPath, args, {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderrBuf = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrBuf += chunk.toString("utf8");
  });
  const exitPromise = new Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  const readyPayload = await new Promise<{
    readonly ready: true;
    readonly pid: number;
    readonly url: string;
    readonly port: number;
    readonly startupReconciliation: StartupReconciliationReport;
  }>((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => { reject(new Error(`Worker timed out starting. stderr=${stderrBuf}`)); }, 15_000);
    timer.unref();
    const onData = (chunk: Buffer): void => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl !== -1) {
        clearTimeout(timer);
        child.stdout?.off("data", onData);
        try {
          resolve(JSON.parse(buf.slice(0, nl)) as typeof readyPayload);
        } catch (err) {
          reject(err);
        }
      }
    };
    child.stdout?.on("data", onData);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`Worker exited before ready (code=${String(code)}, signal=${String(signal)}): ${stderrBuf}`));
    });
  });
  return {
    child,
    pid: readyPayload.pid,
    url: readyPayload.url,
    port: readyPayload.port,
    startupReconciliation: readyPayload.startupReconciliation,
    exitPromise,
  };
}

async function stopWorkerGracefully(worker: WorkerInfo): Promise<void> {
  if (worker.child.exitCode !== null || worker.child.signalCode !== null) return;
  worker.child.kill("SIGTERM");
  await Promise.race([
    worker.exitPromise,
    new Promise<void>((resolve) => setTimeout(resolve, 4_000)),
  ]);
  if (worker.child.exitCode === null && worker.child.signalCode === null) {
    worker.child.kill("SIGKILL");
    await worker.exitPromise;
  }
}

async function fetchSessionCookieFromUrl(baseUrl: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/session/bootstrap`);
  assert.equal(res.status, 200);
  const cookie = res.headers.get("set-cookie")?.split(";", 1)[0];
  assert.ok(cookie, "missing session cookie");
  return cookie;
}

async function createSimpleRepo(dir: string, name: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "v04a-test@example.invalid");
  git(dir, "config", "user.name", "V04A Test");
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ name, scripts: { test: "node --test" } }) + "\n", "utf8");
  await writeFile(path.join(dir, "README.md"), `# ${name}\n`, "utf8");
  git(dir, "add", ".");
  git(dir, "commit", "-m", "initial");
  return dir;
}

async function createFeedRelayRepo(dir: string): Promise<string> {
  await mkdir(path.join(dir, "web"), { recursive: true });
  await mkdir(path.join(dir, "server"), { recursive: true });
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "v04a-iso@example.invalid");
  git(dir, "config", "user.name", "V04A Iso Test");
  await writeFile(
    path.join(dir, "package.json"),
    JSON.stringify({
      name: "v04a-feedrelay",
      private: true,
      type: "module",
      scripts: {
        typecheck: "echo FORBIDDEN && exit 99",
        test: "echo FORBIDDEN && exit 99",
        build: "echo FORBIDDEN && exit 99",
      },
    }) + "\n",
    "utf8",
  );
  await writeFile(
    path.join(dir, "web", "index.html"),
    "<!doctype html><html><body><div id=\"app\"></div><script type=\"module\" src=\"/main.ts\"></script></body></html>\n",
    "utf8",
  );
  await writeFile(
    path.join(dir, "web", "main.ts"),
    "import { createApp } from 'vue';\nimport App from './App.vue';\ncreateApp(App).mount('#app');\n",
    "utf8",
  );
  await writeFile(path.join(dir, "web", "App.vue"), MINIMAL_FEEDRELAY_APP_VUE, "utf8");
  await writeFile(path.join(dir, "server", "app.ts"), "export function sendDelivery(): never { throw new Error('FORBIDDEN'); }\n", "utf8");
  await writeFile(path.join(dir, "server", "pushState.ts"), "export const ATTENTION = ['failed', 'unknown'] as const;\n", "utf8");
  git(dir, "add", ".");
  git(dir, "commit", "-m", "initial feedrelay baseline");
  return dir;
}

async function bootstrapProjectAndTemplate(params: {
  readonly db: string;
  readonly repoDir: string;
  readonly name: string;
  readonly allowedPaths?: readonly string[];
  readonly protectedPaths?: readonly string[];
}): Promise<{ readonly projectId: string; readonly templateId: string }> {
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
  try {
    const project = await projectService.create({
      name: params.name,
      path: params.repoDir,
      allowedPaths: params.allowedPaths ?? ["src/**", "web/**", "test/**"],
      forbiddenPaths: [".git/**"],
      protectedPaths: params.protectedPaths ?? ["server/**", "package.json"],
    });
    const designer = roleConfigService.createConnection(connectionPayload("designer", "openai"));
    const developer = roleConfigService.createConnection(connectionPayload("developer", "gateway"));
    const tester = roleConfigService.createConnection(connectionPayload("tester", "deepseek"));
    const reviewer = roleConfigService.createConnection(connectionPayload("reviewer", "openai"));
    const role = (
      toolKind: RoleConfig["toolKind"],
      conn: ConnectionView,
      model: string,
      family: string,
      permissionMode: RoleConfig["permissionMode"],
      allowedTools: readonly string[],
      maxLaunches: number,
    ): RoleConfig => ({
      toolKind,
      connectionVersion: conn.configVersion,
      strictModelVerification: true,
      connectionId: conn.id,
      requestedModel: model,
      expectedModelFamily: family,
      permissionMode,
      allowedTools: [...allowedTools],
      timeoutMs: 120_000,
      maxLaunches,
    });
    const template = roleConfigService.createTemplate({
      name: `${params.name} Template`,
      description: "V04-A recovery fixture template",
      independencePolicy: "independent_session",
      roles: {
        designer: role("codex_cli", designer, "gpt-v04a-designer", "openai", "plan", ["Read"], 4),
        developer: role("claude_code_cli", developer, "gemini-v04a-developer", "gemini", "acceptEdits", ["Read", "Edit"], 4),
        tester: role("codex_cli", tester, "deepseek-v04a-tester", "deepseek", "plan", ["Read"], 4),
        reviewer: role("codex_cli", reviewer, "gpt-v04a-reviewer", "openai", "plan", ["Read"], 4),
      },
    });
    roleConfigService.saveProjectBinding(project.id, { templateId: template.id, templateVersion: template.configVersion });
    return { projectId: project.id, templateId: template.id };
  } finally {
    roleStore.close();
    projectStore.close();
  }
}

async function waitForHttpTaskSettled(
  baseUrl: string,
  cookie: string,
  taskId: string,
  expectedStatuses: readonly string[],
  timeoutMs = 25_000,
  pollMs = 80,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  let lastState = "no response";
  while (Date.now() < deadline) {
    const res = await jsonRequest(`${baseUrl}/api/tasks/${encodeURIComponent(taskId)}`, {
      headers: { Cookie: cookie },
    });
    assert.equal(res.status, 200);
    const task = record(record(res.json)["task"]);
    const recovery = record(task["recovery"]);
    if (!recovery["inFlight"] && recovery["verdict"] !== "blocked_active_writer" &&
        typeof task["status"] === "string" && expectedStatuses.includes(task["status"])) {
      return task;
    }
    const verdict = RECOVERY_VERDICTS.find(value => value === recovery["verdict"]);
    lastState = JSON.stringify({
      status: isTaskStatus(task["status"]) ? task["status"] : null,
      inFlight: typeof recovery["inFlight"] === "boolean" ? recovery["inFlight"] : null,
      verdict: verdict ?? null,
    });
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, Math.max(0, deadline - Date.now()))));
  }
  throw new Error(`Timed out waiting for task ${taskId} in [${expectedStatuses.join(", ")}], last state ${lastState}`);
}

async function previewAndCreateViaHttp(params: {
  readonly baseUrl: string;
  readonly cookie: string;
  readonly projectId: string;
  readonly title: string;
  readonly requirement: string;
  readonly executionMode: typeof V03B1_EXECUTION_MODE | typeof V03C_EXECUTION_MODE;
  readonly idempotencyKey: string;
}): Promise<string> {
  const headers = {
    Cookie: params.cookie,
    Origin: params.baseUrl,
    "Content-Type": "application/json",
  };
  const previewReq = {
    projectId: params.projectId,
    title: params.title,
    requirement: params.requirement,
    executionMode: params.executionMode,
    budgets: { ...V02C_LIMIT_DEFAULTS, acceptCountAndTimeLimits: true },
  };
  const previewRes = await jsonRequest(`${params.baseUrl}/api/tasks/preview`, {
    method: "POST",
    headers,
    body: JSON.stringify(previewReq),
  });
  assert.equal(previewRes.status, 200);
  const preview = record(record(previewRes.json)["preview"]);
  const project = record(preview["project"]);
  const createRes = await jsonRequest(`${params.baseUrl}/api/tasks`, {
    method: "POST",
    headers: { ...headers, "Idempotency-Key": params.idempotencyKey },
    body: JSON.stringify({
      ...previewReq,
      expectedPreviewDigest: preview["previewDigest"],
      projectConfigVersion: project["configVersion"],
      projectHeadSha: project["headSha"],
      repositoryIdentity: project["repositoryIdentity"],
    }),
  });
  assert.equal(createRes.status, 201);
  return String(record(record(createRes.json)["task"])["taskId"]);
}

async function takeShot(page: Page, tmp: string, name: string): Promise<void> {
  const dir = UPDATE_SCREENSHOTS ? SHOTS_DIR : path.join(tmp, "v04a-shots");
  await mkdir(dir, { recursive: true });
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: path.join(dir, name), fullPage: true });
}

describe("V04-A Background continuation and server restart recovery", () => {
  it("proves real SIGKILL crash & restart at mid-execution, post-commit-pre-successor, and waiting-decision points", { timeout: 60_000 }, async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04a-sigkill-"));
    const db = path.join(tmp, "workbench.sqlite");
    const evidenceDir = path.join(tmp, "evidence");
    const repoDir = await createSimpleRepo(path.join(tmp, "repo"), "v04a-sigkill-repo");
    const headBefore = git(repoDir, "rev-parse", "HEAD");
    const workers: WorkerInfo[] = [];
    try {
      const { projectId } = await bootstrapProjectAndTemplate({ db, repoDir, name: "V04-A SIGKILL Project" });

      // -----------------------------------------------------------------------
      // 1. Mid-stage SIGKILL (during develop) -> restart reconciles to needs_inspection
      // -----------------------------------------------------------------------
      const workerMid = await spawnWorkbenchWorker({
        dbPath: db,
        evidenceBaseDir: evidenceDir,
        crashMode: "mid_stage",
        targetStage: "develop",
      });
      workers.push(workerMid);
      const cookieMid = await fetchSessionCookieFromUrl(workerMid.url);
      const midTaskId = await previewAndCreateViaHttp({
        baseUrl: workerMid.url,
        cookie: cookieMid,
        projectId,
        title: "执行中强杀任务",
        requirement: "验证执行中强制中断后重启标记 needs_inspection",
        executionMode: V03B1_EXECUTION_MODE,
        idempotencyKey: "v04a-sigkill-mid-stage-0001",
      });
      const midExit = await workerMid.exitPromise;
      assert.equal(midExit.signal, "SIGKILL", "mid_stage worker must terminate via real SIGKILL");

      // Verify raw persisted state right after SIGKILL before restart
      const preRestartStore = new SqliteStateStore({ dbPath: db });
      let midDesignEvidenceCount = 0;
      try {
        const rawTask = preRestartStore.getTask(midTaskId);
        assert.equal(rawTask?.status, "running");
        const rawLease = preRestartStore.getWorkspaceLease(rawTask!.workspaceKey);
        assert.equal(rawLease?.status, "active");
        assert.equal(rawLease?.holderPid, workerMid.pid);
        const rawAttempts = preRestartStore.listAttempts(midTaskId);
        assert.ok(rawAttempts.some((a) => a.status === "running" && a.role === "developer" && a.holderPid === workerMid.pid));
        midDesignEvidenceCount = preRestartStore.listEvidences(midTaskId).length;
        assert.ok(midDesignEvidenceCount >= 3, "design_report, test_plan, independent_cases must be persisted");
      } finally {
        preRestartStore.close();
      }

      // Restart fresh server on the SAME SQLite DB & evidence dir
      const workerAfterMid = await spawnWorkbenchWorker({ dbPath: db, evidenceBaseDir: evidenceDir, crashMode: "none" });
      workers.push(workerAfterMid);
      try {
        assert.equal(workerAfterMid.startupReconciliation.markedNeedsInspectionCount, 1);
        const midEntry = workerAfterMid.startupReconciliation.entries.find((e) => e.taskId === midTaskId);
        assert.equal(midEntry?.outcome, "marked_needs_inspection");
        assert.equal(midEntry?.status, "needs_inspection");
        assert.ok(midEntry !== undefined && midEntry.blockers.length > 0);

        const verifyMidStore = new SqliteStateStore({ dbPath: db });
        try {
          const taskAfter = verifyMidStore.getTask(midTaskId)!;
          assert.equal(taskAfter.status, "needs_inspection");
          const leaseAfter = verifyMidStore.getWorkspaceLease(taskAfter.workspaceKey);
          assert.equal(leaseAfter?.status, "blocked_unconfirmed_exit");
          const attemptsAfter = verifyMidStore.listAttempts(midTaskId);
          const devAttempt = attemptsAfter.find((a) => a.role === "developer");
          assert.equal(devAttempt?.status, "unknown_outcome");
          assert.equal(devAttempt?.exitConfirmed, false);
          assert.equal(verifyMidStore.listEvidences(midTaskId).length, midDesignEvidenceCount, "scene evidences must be preserved");
          const eventTypes = verifyMidStore.listEvents(midTaskId).map((e) => e.eventType);
          assert.ok(eventTypes.includes("lease_blocked"));
          assert.ok(eventTypes.includes("recovery_blocked"));
          assert.ok(eventTypes.includes("task_status_changed"));
        } finally {
          verifyMidStore.close();
        }

        const cookieAfterMid = await fetchSessionCookieFromUrl(workerAfterMid.url);
        const recRes = await jsonRequest(`${workerAfterMid.url}/api/tasks/${midTaskId}/recovery`, {
          headers: { Cookie: cookieAfterMid },
        });
        assert.equal(recRes.status, 200);
        assert.equal(record(record(recRes.json)["recovery"])["verdict"], "needs_inspection");
        assert.equal(record(record(recRes.json)["controls"])["canResume"], false);
        const resumeDenied = await jsonRequest(`${workerAfterMid.url}/api/tasks/${midTaskId}/resume`, {
          method: "POST",
          headers: { Cookie: cookieAfterMid, Origin: workerAfterMid.url, "Content-Type": "application/json" },
          body: "{}",
        });
        assert.equal(resumeDenied.status, 409);
        assert.equal(record(record(resumeDenied.json)["error"])["code"], "recovery_needs_inspection");
      } finally {
        await stopWorkerGracefully(workerAfterMid);
      }

      // -----------------------------------------------------------------------
      // 2. Post-commit, pre-successor SIGKILL (after test_plan commits, before develop starts)
      // -----------------------------------------------------------------------
      const workerCommit = await spawnWorkbenchWorker({
        dbPath: db,
        evidenceBaseDir: evidenceDir,
        crashMode: "after_commit",
        targetStage: "test_plan",
      });
      workers.push(workerCommit);
      const cookieCommit = await fetchSessionCookieFromUrl(workerCommit.url);
      const commitTaskId = await previewAndCreateViaHttp({
        baseUrl: workerCommit.url,
        cookie: cookieCommit,
        projectId,
        title: "提交后后继前强杀任务",
        requirement: "验证完成事务提交后、后继启动前强杀重启只续未完成步骤",
        executionMode: V03B1_EXECUTION_MODE,
        idempotencyKey: "v04a-sigkill-after-commit-0002",
      });
      const commitExit = await workerCommit.exitPromise;
      assert.equal(commitExit.signal, "SIGKILL", "after_commit worker must terminate via real SIGKILL");

      const workerAfterCommit = await spawnWorkbenchWorker({ dbPath: db, evidenceBaseDir: evidenceDir, crashMode: "none" });
      workers.push(workerAfterCommit);
      try {
        const commitEntry = workerAfterCommit.startupReconciliation.entries.find((e) => e.taskId === commitTaskId);
        assert.equal(commitEntry?.outcome, "clean_resumable");
        assert.equal(commitEntry?.status, "running");
        assert.deepEqual(commitEntry?.remainingBudget?.roleStarts, V02C_LIMIT_DEFAULTS.maxRoleStarts - 2);

        const checkStore = new SqliteStateStore({ dbPath: db });
        let eventsBeforeReads = 0;
        let attemptsBeforeReads = 0;
        try {
          const taskRec = checkStore.getTask(commitTaskId)!;
          assert.equal(checkStore.getWorkspaceLease(taskRec.workspaceKey), null, "startup must release a confirmed dead writer at a sealed checkpoint");
          const attempts = checkStore.listAttempts(commitTaskId);
          assert.equal(attempts.length, 2);
          assert.ok(attempts.every((a) => a.status === "completed" && a.exitConfirmed === true && a.artifactSealed === true));
          const readyNodes = checkStore.listNodes(commitTaskId).filter((n) => n.status === "ready");
          assert.deepEqual(readyNodes.map((n) => n.nodeType), ["develop"]);
          assert.ok(checkStore.listEvents(commitTaskId).some((e) => e.eventType === "lease_released"));
          eventsBeforeReads = checkStore.listEvents(commitTaskId).length;
          attemptsBeforeReads = attempts.length;
        } finally {
          checkStore.close();
        }

        // Read-only GETs must NEVER trigger execution or mutate DB
        const cookieAfterCommit = await fetchSessionCookieFromUrl(workerAfterCommit.url);
        for (const p of [`/api/tasks`, `/api/tasks/${commitTaskId}`, `/api/tasks/${commitTaskId}/recovery`, `/api/tasks/${commitTaskId}/review`]) {
          const r = await jsonRequest(`${workerAfterCommit.url}${p}`, { headers: { Cookie: cookieAfterCommit } });
          assert.equal(r.status, 200);
        }
        const verifyReadOnlyStore = new SqliteStateStore({ dbPath: db });
        try {
          assert.equal(verifyReadOnlyStore.listEvents(commitTaskId).length, eventsBeforeReads);
          assert.equal(verifyReadOnlyStore.listAttempts(commitTaskId).length, attemptsBeforeReads);
        } finally {
          verifyReadOnlyStore.close();
        }

        // Explicit resume runs ONLY unfinished successors (develop -> verify -> review)
        const resumeOk = await jsonRequest(`${workerAfterCommit.url}/api/tasks/${commitTaskId}/resume`, {
          method: "POST",
          headers: { Cookie: cookieAfterCommit, Origin: workerAfterCommit.url, "Content-Type": "application/json" },
          body: "{}",
        });
        assert.equal(resumeOk.status, 200);
        assert.equal(record(record(resumeOk.json)["recovery"])["started"], true);
        const finishedTask = await waitForHttpTaskSettled(workerAfterCommit.url, cookieAfterCommit, commitTaskId, ["ready_for_delivery"]);
        assert.equal(record(finishedTask["result"])["fixtureDeliveryEligible"], true);
        assert.equal(record(finishedTask["result"])["realDeliveryAuthorized"], false);
        const usage = record(finishedTask["usage"]);
        assert.equal(usage["roleStarts"], 5);
        assert.deepEqual(usage["roleStartsByRole"], { designer: 1, tester: 1, developer: 2, reviewer: 1, verifier: 0 });
        const finalStore = new SqliteStateStore({ dbPath: db });
        try {
          assert.equal(finalStore.listCandidates(commitTaskId).length, 2);
          assert.equal(finalStore.listAttempts(commitTaskId).filter((a) => a.role === "designer").length, 1);
          assert.equal(finalStore.listAttempts(commitTaskId).filter((a) => a.role === "tester").length, 1);
        } finally {
          finalStore.close();
        }
      } finally {
        await stopWorkerGracefully(workerAfterCommit);
      }

      // -----------------------------------------------------------------------
      // 3. Waiting-decision SIGKILL & restart -> preserves todo, version, deadline, repo reservation, releases compute slot
      // -----------------------------------------------------------------------
      const waitingTaskId = await seedTaskInDb({
        db,
        evidenceDir,
        projectId,
        key: "v04a-sigkill-waiting-0003",
        title: "等待裁决强杀任务",
        scenario: "human_ambiguity",
      });
      const expiredTaskId = await seedTaskInDb({
        db,
        evidenceDir,
        projectId,
        key: "v04a-sigkill-expired-0004",
        title: "重启后过期裁决任务",
        scenario: "human_ambiguity",
      });
      let origDecisionId = "";
      let origExpiresAt = "";
      let origReqVer = 0;
      let waitingWorkspaceKey = "";
      let waitingAttemptsBefore = 0;
      let expiredDecisionId = "";
      const preWaitStore = new SqliteStateStore({ dbPath: db });
      try {
        const waitTask = preWaitStore.getTask(waitingTaskId)!;
        waitingWorkspaceKey = waitTask.workspaceKey;
        waitingAttemptsBefore = preWaitStore.listAttempts(waitingTaskId).length;
        const pending = preWaitStore.listV02CDecisions(waitingTaskId).find((d) => d.status === "pending")!;
        origDecisionId = pending.decisionId;
        origExpiresAt = pending.expiresAt;
        origReqVer = pending.requirementVersion;
        assert.equal(preWaitStore.getWorkspaceLease(waitingWorkspaceKey)?.status, "waiting_decision");

        // Backdate expiredTaskId decision so it is expired upon restart
        const expPending = preWaitStore.listV02CDecisions(expiredTaskId).find((d) => d.status === "pending")!;
        expiredDecisionId = expPending.decisionId;
        preWaitStore.runInTransactionWithConnection((raw) => {
          raw.prepare("UPDATE v02c_decisions SET expires_at = ? WHERE decision_id = ?")
            .run("2020-01-01T00:00:00.000Z", expiredDecisionId);
        });
      } finally {
        preWaitStore.close();
      }

      const workerWait1 = await spawnWorkbenchWorker({ dbPath: db, evidenceBaseDir: evidenceDir, crashMode: "none" });
      workers.push(workerWait1);
      // Force-kill while waiting_decision
      workerWait1.child.kill("SIGKILL");
      const waitKill = await workerWait1.exitPromise;
      assert.equal(waitKill.signal, "SIGKILL");

      const workerWait2 = await spawnWorkbenchWorker({ dbPath: db, evidenceBaseDir: evidenceDir, crashMode: "none" });
      workers.push(workerWait2);
      try {
        const waitEntry = workerWait2.startupReconciliation.entries.find((e) => e.taskId === waitingTaskId);
        assert.equal(waitEntry?.outcome, "waiting_decision");
        const expEntry = workerWait2.startupReconciliation.entries.find((e) => e.taskId === expiredTaskId);
        assert.equal(expEntry?.outcome, "waiting_decision_expired");

        const postWaitStore = new SqliteStateStore({ dbPath: db });
        try {
          const decisionAfter = postWaitStore.getV02CDecision(origDecisionId)!;
          assert.equal(decisionAfter.status, "pending");
          assert.equal(decisionAfter.requirementVersion, origReqVer);
          assert.equal(decisionAfter.expiresAt, origExpiresAt);
          assert.equal(postWaitStore.listAttempts(waitingTaskId).length, waitingAttemptsBefore, "no model polling while waiting");
          // Repository occupancy remains reserved under waiting_decision
          const leaseAfter = postWaitStore.getWorkspaceLease(waitingWorkspaceKey);
          assert.equal(leaseAfter?.status, "waiting_decision");
          const blockedOther = postWaitStore.acquireWorkspaceLease({
            workspaceKey: waitingWorkspaceKey,
            taskId: "task-other-conflict",
            reason: "must be blocked by waiting reservation",
          });
          assert.equal(blockedOther.acquired, false);
          assert.equal(blockedOther.failureCode, "writer_lease_busy");
          // Expired decision must never auto-approve
          assert.equal(postWaitStore.getV02CDecision(expiredDecisionId)?.status, "expired");
        } finally {
          postWaitStore.close();
        }

        const cookieWait2 = await fetchSessionCookieFromUrl(workerWait2.url);
        // Compute slot is released: another task runs cleanly while waitingTaskId stays waiting_decision
        const otherTaskId = await previewAndCreateViaHttp({
          baseUrl: workerWait2.url,
          cookie: cookieWait2,
          projectId,
          title: "等待裁决期间并发运行的其他任务",
          requirement: "验证等待裁决时已释放执行槽",
          executionMode: V03B1_EXECUTION_MODE,
          idempotencyKey: "v04a-other-slot-0005",
        });
        const otherDone = await waitForHttpTaskSettled(workerWait2.url, cookieWait2, otherTaskId, ["ready_for_delivery"]);
        assert.equal(record(otherDone["result"])["fixtureDeliveryEligible"], true);

        // Submitting expired decision over HTTP is rejected with 409 decision_expired
        const expSubmit = await jsonRequest(`${workerWait2.url}/api/tasks/${expiredTaskId}/decisions/${expiredDecisionId}`, {
          method: "POST",
          headers: { Cookie: cookieWait2, Origin: workerWait2.url, "Content-Type": "application/json" },
          body: JSON.stringify({ option: "url_only" }),
        });
        assert.equal(expSubmit.status, 409);
        assert.equal(record(record(expSubmit.json)["error"])["code"], "decision_expired");

        // Valid decision + explicit resume completes R2 cleanly
        const decideOk = await jsonRequest(`${workerWait2.url}/api/tasks/${waitingTaskId}/decisions/${origDecisionId}`, {
          method: "POST",
          headers: { Cookie: cookieWait2, Origin: workerWait2.url, "Content-Type": "application/json" },
          body: JSON.stringify({ option: "url_only", autoResume: true }),
        });
        assert.equal(decideOk.status, 200);
        const waitingDone = await waitForHttpTaskSettled(workerWait2.url, cookieWait2, waitingTaskId, ["ready_for_delivery"]);
        assert.equal(waitingDone["currentRequirementVersion"], 2);
        assert.equal(record(waitingDone["result"])["fixtureDeliveryEligible"], true);
      } finally {
        await stopWorkerGracefully(workerWait2);
      }

      assert.equal(git(repoDir, "rev-parse", "HEAD"), headBefore, "registered repo must remain untouched");
    } finally {
      for (const w of workers) await stopWorkerGracefully(w);
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("repairs only the missing summary after SIGKILL at final approval, exactly once", { timeout: 30_000 }, async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04a-final-"));
    const db = path.join(tmp, "workbench.sqlite");
    const evidenceBaseDir = path.join(tmp, "evidence");
    const repoDir = await createSimpleRepo(path.join(tmp, "repo"), "v04a-final");
    const workers: WorkerInfo[] = [];
    try {
      const { projectId } = await bootstrapProjectAndTemplate({ db, repoDir, name: "V04-A final" });
      const crash = await spawnWorkbenchWorker({ dbPath: db, evidenceBaseDir, crashMode: "after_commit", targetStage: "review" });
      workers.push(crash);
      const id = await previewAndCreateViaHttp({
        baseUrl: crash.url, cookie: await fetchSessionCookieFromUrl(crash.url), projectId,
        title: "终审提交后强杀", requirement: "仅补齐汇总报告", executionMode: V03B1_EXECUTION_MODE,
        idempotencyKey: "v04a-sigkill-final-review",
      });
      assert.equal((await crash.exitPromise).signal, "SIGKILL");
      const store = new SqliteStateStore({ dbPath: db });
      try {
        const attempts = store.listAttempts(id);
        const charges = store.listV02CUsage(id);
        const reports = () => store.listEvidences(id).filter(e => e.evidenceType === "collab_report");
        assert.equal(store.getTask(id)?.status, "ready_for_delivery");
        assert.equal(reports().length, 0);
        const peer = await spawnWorkbenchWorker({ dbPath: db, evidenceBaseDir });
        workers.push(peer);
        const cookie = await fetchSessionCookieFromUrl(peer.url);
        const resume = () => jsonRequest(`${peer.url}/api/tasks/${id}/resume`, {
          method: "POST", headers: { Cookie: cookie, Origin: peer.url, "Content-Type": "application/json" }, body: "{}",
        });
        const before = await waitForHttpTaskSettled(peer.url, cookie, id, ["ready_for_delivery"]);
        assert.equal(record(before["result"])["fixtureDeliveryEligible"], false);
        assert.equal(record(before["controls"])["canResume"], true);
        assert.equal((await resume()).status, 200);
        const after = await waitForHttpTaskSettled(peer.url, cookie, id, ["ready_for_delivery"]);
        assert.equal(record(after["result"])["fixtureDeliveryEligible"], true);
        assert.equal((await resume()).status, 409);
        assert.equal(reports().length, 1);
        assert.deepEqual(store.listAttempts(id), attempts);
        assert.deepEqual(store.listV02CUsage(id), charges);
        store.runInTransactionWithConnection(raw => raw.prepare("DELETE FROM evidences WHERE evidence_type='collab_report' AND task_id=?").run(id));
        assert.equal((await resume()).status, 409);
        assert.equal(store.getTask(id)?.status, "needs_inspection");
      } finally { store.close(); }
    } finally {
      for (const w of workers) await stopWorkerGracefully(w);
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("fails closed on missing evidence, inconsistent usage and broken decision state before charging or advancing", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04a-audit-"));
    const db = path.join(tmp, "workbench.sqlite");
    const evidenceDir = path.join(tmp, "evidence");
    const repoDir = await createSimpleRepo(path.join(tmp, "repo"), "v04a-audit");
    const store = new SqliteStateStore({ dbPath: db });
    try {
      const { projectId } = await bootstrapProjectAndTemplate({ db, repoDir, name: "V04-A audit" });
      const cases = [
        ["ready-again", "UPDATE execution_nodes SET status='ready' WHERE task_id=? AND node_type='design'", "execution_history_mismatch"],
        ["attempt-cancelled", "UPDATE execution_attempts SET status='cancelled' WHERE task_id=?", "execution_history_mismatch"],
        ["attempt-token", "UPDATE execution_attempts SET lease_token='changed' WHERE task_id=?", "execution_history_mismatch"],
        ["event-version", "UPDATE events SET requirement_version=9 WHERE task_id=? AND event_type='attempt_completed'", "execution_history_mismatch"],
        ["raw-requirement", "UPDATE requirement_versions SET raw_requirement='changed' WHERE task_id=?", "requirement_snapshot_mismatch"],
        ["failed-verify", "UPDATE execution_attempts SET artifact_sealed=0 WHERE task_id=? AND role='verifier'", "execution_history_mismatch"],
        ["option", "UPDATE v02c_decisions SET options_json=json_set(options_json,'$[0].requirementChange.rawRequirementSuffix','changed') WHERE task_id=?", "decision_state_invalid"],
        ["shift", "UPDATE v02c_decisions SET created_at=strftime('%Y-%m-%dT%H:%M:%fZ',created_at,'+1 day'), expires_at=strftime('%Y-%m-%dT%H:%M:%fZ',expires_at,'+1 day') WHERE task_id=?", "decision_state_invalid"],
        ["rejected", "UPDATE events SET processing_result='rejected_stale' WHERE task_id=? AND event_type='decision_requested'", "decision_state_invalid"],
        ["legacy-decision", "UPDATE events SET payload_json=json_remove(payload_json,'$.requestDigest') WHERE task_id=? AND event_type='decision_requested'", "decision_state_invalid"],
        ["design-missing", "DELETE FROM evidences WHERE task_id=? AND evidence_type='design_report'", "evidence_missing"],
        ["design-invalid", "UPDATE evidences SET valid=0 WHERE task_id=? AND evidence_type='design_report'", "evidence_missing"],
        ["quota-missing", "DELETE FROM v02c_usage_ledger WHERE task_id=?", "budget_ledger_mismatch"],
        ["quota-units", "UPDATE v02c_usage_ledger SET units=2 WHERE task_id=?", "budget_ledger_mismatch"],
        ["bad-date", "UPDATE v02c_decisions SET expires_at='not-a-date' WHERE task_id=?", "decision_state_invalid"],
        ["no-todo", "DELETE FROM v02c_decisions WHERE task_id=?", "decision_state_invalid"],
        ["no-lease", "DELETE FROM workspace_leases WHERE task_id=?", "decision_state_invalid"],
      ] as const;
      const fixtures = [];
      for (const [key, sql, code] of cases) {
        const waiting = code === "decision_state_invalid";
        const id = await seedTaskInDb({
          db, evidenceDir, projectId, key: "v04a-audit-" + key, title: key,
          scenario: waiting ? "human_ambiguity" : "normal",
          ...(key === "failed-verify" ? { maxStagesToExecute: 4 } : { maxStagesToExecute: 1, maxRoleStarts: 2 }),
        });
        const decisionId = store.listV02CDecisions(id)[0]?.decisionId;
        store.runInTransactionWithConnection(raw => assert.equal(raw.prepare(sql).run(id).changes, 1));
        fixtures.push({ id, key, decisionId, code, charges: store.listV02CUsage(id), attempts: store.listAttempts(id) });
      }
      const server = await startWorkbenchServer({ port: 0, dbPath: db, evidenceBaseDir: evidenceDir, webDistDir: WEB_DIST_DIR, quiet: true });
      try {
        const headers = { Cookie: await sessionCookie(server), Origin: server.url, "Content-Type": "application/json" };
        for (const { id, key, code, decisionId, charges, attempts } of fixtures) {
          const entry = server.startupReconciliation.entries.find(e => e.taskId === id);
          assert.equal(entry?.outcome, "marked_needs_inspection", key);
          assert.ok(entry.failureCodes.includes(code), key);
          if (code === "budget_ledger_mismatch") assert.equal(entry.remainingBudget, null);
          const url = `${server.url}/api/tasks/${id}`;
          const resume = await jsonRequest(url + "/resume", { method: "POST", headers, body: "{}" });
          assert.equal(resume.status, 409, key);
          if (decisionId) {
            const decide = await jsonRequest(url + "/decisions/" + decisionId, {
              method: "POST", headers, body: JSON.stringify({ option: "url_only" }),
            });
            assert.equal(decide.status, key === "no-todo" ? 403 : 409, key);
            if (key === "no-todo") assert.equal(record(record(decide.json)["error"])["code"], "decision_cross_task");
          }
          assert.equal(store.getTask(id)?.currentRequirementVersion, 1);
          assert.equal(attempts.length, key === "failed-verify" ? 4 : 1);
          assert.deepEqual(store.listAttempts(id), attempts);
          assert.deepEqual(store.listV02CUsage(id), charges);
        }
      } finally { await server.close(); }
    } finally {
      store.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("isolates corrupt rows/evidence/unsealed attempts/budget drift on startup while protecting active writers, terminal/cancelled tasks, legacy tasks, and isolated_project_practice", { timeout: 120_000 }, async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04a-startup-"));
    const db = path.join(tmp, "workbench.sqlite");
    const evidenceDir = path.join(tmp, "evidence");
    const repoDir = await createFeedRelayRepo(path.join(tmp, "feedrelay"));
    const headBefore = git(repoDir, "rev-parse", "HEAD");
    const workers: WorkerInfo[] = [];
    try {
      const { projectId } = await bootstrapProjectAndTemplate({
        db,
        repoDir,
        name: "V04-A Isolation & Modes",
        allowedPaths: ["web/**", "test/**"],
        protectedPaths: ["server/**", "package.json"],
      });

      // 1. Seed diverse tasks: healthy resumable, legacy (no executionProfileDigest), symlink-corrupted evidence, unsealed completed attempt, tampered budget policy, active writer, cancelled, terminal
      const healthyTaskId = await seedTaskInDb({ db, evidenceDir, projectId, key: "v04a-iso-healthy-01", title: "健康可恢复任务", scenario: "normal", maxStagesToExecute: 2 });
      const legacyTaskId = await seedTaskInDb({ db, evidenceDir, projectId, key: "v04a-iso-legacy-02", title: "历史无摘要任务", scenario: "normal", maxStagesToExecute: 1 });
      const symlinkEvTaskId = await seedTaskInDb({ db, evidenceDir, projectId, key: "v04a-iso-symlink-03", title: "符号链接证据异常任务", scenario: "normal", maxStagesToExecute: 2 });
      const unsealedTaskId = await seedTaskInDb({ db, evidenceDir, projectId, key: "v04a-iso-unsealed-04", title: "未封存产物尝试任务", scenario: "normal", maxStagesToExecute: 2 });
      const budgetDriftTaskId = await seedTaskInDb({ db, evidenceDir, projectId, key: "v04a-iso-budget-05", title: "预算策略漂移任务", scenario: "normal", maxStagesToExecute: 1 });
      const activeWriterTaskId = await seedTaskInDb({ db, evidenceDir, projectId, key: "v04a-iso-active-06", title: "活跃写入者任务", scenario: "normal", maxStagesToExecute: 1 });
      const cancelledTaskId = await seedTaskInDb({ db, evidenceDir, projectId, key: "v04a-iso-cancelled-07", title: "已取消不可复活任务", scenario: "human_ambiguity" });
      const terminalTaskId = await seedTaskInDb({ db, evidenceDir, projectId, key: "v04a-iso-terminal-08", title: "已完成终态任务", scenario: "normal" });

      const stateStore = new SqliteStateStore({ dbPath: db });
      let activeLeaseToken = "";
      try {
        // Legacy task: remove executionProfileDigest from task_created
        stateStore.runInTransactionWithConnection((raw) => {
          raw.prepare("UPDATE events SET payload_json = json_remove(payload_json, '$.executionProfileDigest') WHERE task_id = ? AND event_type = 'task_created'")
            .run(legacyTaskId);
        });

        // Replace valid evidence with symlink on symlinkEvTaskId
        const symlinkEv = stateStore.listEvidences(symlinkEvTaskId).find((ev) => ev.valid)!;
        const symlinkTarget = path.join(tmp, "outside-target.json");
        await writeFile(symlinkTarget, "{\"evil\":true}\n", "utf8");
        const evAbs = path.join(evidenceDir, symlinkEvTaskId, symlinkEv.filePath);
        await rm(evAbs, { force: true });
        await symlink(symlinkTarget, evAbs);

        // Mark a completed attempt artifact_sealed = 0 on unsealedTaskId
        const completedAtt = stateStore.listAttempts(unsealedTaskId).find((a) => a.status === "completed")!;
        stateStore.runInTransactionWithConnection((raw) => {
          raw.prepare("UPDATE execution_attempts SET artifact_sealed = 0 WHERE attempt_id = ?").run(completedAtt.attemptId);
        });

        // Tamper v02c_task_policies on budgetDriftTaskId
        stateStore.runInTransactionWithConnection((raw) => {
          raw.prepare("UPDATE v02c_task_policies SET max_role_starts = 1 WHERE task_id = ?").run(budgetDriftTaskId);
        });

        // Live active lease held by THIS process PID on activeWriterTaskId
        const activeLease = stateStore.acquireWorkspaceLease({
          workspaceKey: `v03b1-offline-${activeWriterTaskId}`,
          taskId: activeWriterTaskId,
          holderPid: process.pid,
          reason: "Simulated live external writer",
        });
        assert.equal(activeLease.acquired, true);
        if (activeLease.acquired) activeLeaseToken = activeLease.lease.leaseToken;

        // Cancel cancelledTaskId
        const cancelOrch = new V02COrchestrator(stateStore, path.join(evidenceDir, cancelledTaskId));
        assert.equal(cancelOrch.cancelTask(cancelledTaskId, "V04-A cancel immutability").cancelled, true);

        // Insert a completely corrupt SQLite task row
        stateStore.runInTransactionWithConnection((raw) => {
          raw.prepare(
            `INSERT INTO tasks (task_id, workflow_mode, workspace_key, baseline_ref, status, config_snapshot_json, evidence_dir, created_at, updated_at)
             VALUES ('task-v03b1-deadbeef0000000000000001', 'four_role_v02c', 'fixture', 'base', 'running', '{corrupt-json', 'invalid', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z')`,
          ).run();
        });
      } finally {
        stateStore.close();
      }

      const server = await startWorkbenchServer({
        port: 0,
        dbPath: db,
        evidenceBaseDir: evidenceDir,
        webDistDir: WEB_DIST_DIR,
        quiet: true,
      });
      try {
        const report = server.startupReconciliation;
        assert.equal(report.corruptRowCount, 1);
        assert.equal(report.activeWriterCount, 1);
        assert.equal(report.entries.find((e) => e.taskId === healthyTaskId)?.outcome, "clean_resumable");
        assert.equal(report.entries.find((e) => e.taskId === legacyTaskId)?.outcome, "clean_resumable");
        assert.equal(report.entries.find((e) => e.taskId === symlinkEvTaskId)?.outcome, "marked_needs_inspection");
        assert.equal(report.entries.find((e) => e.taskId === unsealedTaskId)?.outcome, "marked_needs_inspection");
        assert.equal(report.entries.find((e) => e.taskId === budgetDriftTaskId)?.outcome, "marked_needs_inspection");
        assert.equal(report.entries.find((e) => e.taskId === activeWriterTaskId)?.outcome, "blocked_active_writer");
        assert.equal(report.entries.find((e) => e.taskId === cancelledTaskId)?.outcome, "cancelled");
        assert.equal(report.entries.find((e) => e.taskId === terminalTaskId)?.outcome, "terminal");

        // Active writer lease was NOT mutated or stolen
        const checkStore = new SqliteStateStore({ dbPath: db });
        try {
          const leaseNow = checkStore.getWorkspaceLease(`v03b1-offline-${activeWriterTaskId}`);
          assert.equal(leaseNow?.status, "active");
          assert.equal(leaseNow?.leaseToken, activeLeaseToken);
          assert.equal(checkStore.getTask(activeWriterTaskId)?.status, "running");
          assert.equal(checkStore.getTask(cancelledTaskId)?.status, "cancelled");
          assert.equal(checkStore.getTask(terminalTaskId)?.status, "ready_for_delivery");
        } finally {
          checkStore.close();
        }

        const cookie = await sessionCookie(server);
        const postHeaders = { Cookie: cookie, Origin: server.url, "Content-Type": "application/json" };

        // Healthy & legacy tasks both resume cleanly despite sibling corruptions
        for (const id of [healthyTaskId, legacyTaskId]) {
          const res = await jsonRequest(`${server.url}/api/tasks/${id}/resume`, { method: "POST", headers: postHeaders, body: "{}" });
          assert.equal(res.status, 200);
          const done = await waitForHttpTaskSettled(server.url, cookie, id, ["ready_for_delivery"]);
          assert.equal(record(done["result"])["fixtureDeliveryEligible"], true);
        }

        // Cancelled & terminal tasks cannot be revived
        const revCancelled = await jsonRequest(`${server.url}/api/tasks/${cancelledTaskId}/resume`, { method: "POST", headers: postHeaders, body: "{}" });
        assert.equal(revCancelled.status, 409);
        assert.equal(record(record(revCancelled.json)["error"])["code"], "recovery_cancelled");
        const revTerminal = await jsonRequest(`${server.url}/api/tasks/${terminalTaskId}/resume`, { method: "POST", headers: postHeaders, body: "{}" });
        assert.equal(revTerminal.status, 409);
        assert.equal(record(record(revTerminal.json)["error"])["code"], "recovery_already_terminal");

        // Active writer task rejects takeover
        const takeOver = await jsonRequest(`${server.url}/api/tasks/${activeWriterTaskId}/resume`, { method: "POST", headers: postHeaders, body: "{}" });
        assert.equal(takeOver.status, 409);
        assert.equal(record(record(takeOver.json)["error"])["code"], "recovery_active_writer");
      } finally {
        await server.close();
      }

      // 2. isolated_project_practice mode: waiting_decision SIGKILL + restart -> decide -> after_commit SIGKILL + restart -> explicit resume
      const isoWorker1 = await spawnWorkbenchWorker({ dbPath: db, evidenceBaseDir: evidenceDir, crashMode: "none" });
      workers.push(isoWorker1);
      const isoCookie1 = await fetchSessionCookieFromUrl(isoWorker1.url);
      const isoTaskId = await previewAndCreateViaHttp({
        baseUrl: isoWorker1.url,
        cookie: isoCookie1,
        projectId,
        title: "隔离项目演练重启恢复",
        requirement: FEEDRELAY_REQUIREMENT,
        executionMode: V03C_EXECUTION_MODE,
        idempotencyKey: "v04a-iso-practice-0009",
      });
      await waitForHttpTaskSettled(isoWorker1.url, isoCookie1, isoTaskId, ["waiting_decision"]);
      // SIGKILL during waiting_decision
      isoWorker1.child.kill("SIGKILL");
      assert.equal((await isoWorker1.exitPromise).signal, "SIGKILL");

      // Restart with after_commit design crash -> decide url_only -> resume -> commits R2 design -> SIGKILL before R2 test_plan
      const isoWorker2 = await spawnWorkbenchWorker({
        dbPath: db,
        evidenceBaseDir: evidenceDir,
        crashMode: "after_commit",
        targetStage: "design",
      });
      workers.push(isoWorker2);
      assert.equal(isoWorker2.startupReconciliation.entries.find((e) => e.taskId === isoTaskId)?.outcome, "waiting_decision");
      const isoCookie2 = await fetchSessionCookieFromUrl(isoWorker2.url);
      // A second task can collect a read-only decision, but cannot become a writer.
      const second = await previewAndCreateViaHttp({
        baseUrl: isoWorker2.url, cookie: isoCookie2, projectId, title: "同仓第二个任务",
        requirement: FEEDRELAY_REQUIREMENT, executionMode: V03C_EXECUTION_MODE, idempotencyKey: "v04a-iso-second",
      });
      await waitForHttpTaskSettled(isoWorker2.url, isoCookie2, second, ["waiting_decision"]);
      const secondStore = new SqliteStateStore({ dbPath: db });
      try {
        const todo = secondStore.listV02CDecisions(second)[0]!;
        const headers = { Cookie: isoCookie2, Origin: isoWorker2.url, "Content-Type": "application/json" };
        const accepted = await jsonRequest(`${isoWorker2.url}/api/tasks/${second}/decisions/${todo.decisionId}`, {
          method: "POST", headers, body: JSON.stringify({ option: "url_only", autoResume: false }),
        });
        assert.equal(accepted.status, 200);
        const blocked = await jsonRequest(`${isoWorker2.url}/api/tasks/${second}/resume`, { method: "POST", headers, body: "{}" });
        assert.equal(blocked.status, 409);
        assert.equal(record(record(blocked.json)["error"])["code"], "recovery_active_writer");
        assert.equal(secondStore.listAttempts(second).length, 1);
      } finally { secondStore.close(); }
      const isoReview = await jsonRequest(`${isoWorker2.url}/api/tasks/${isoTaskId}/review`, { headers: { Cookie: isoCookie2 } });
      assert.equal(isoReview.status, 200);
      const decisions = record(record(record(isoReview.json)["review"])["timeline"])["decisions"] as readonly Record<string, unknown>[];
      const pendingIsoDec = decisions.find((d) => d["status"] === "pending")!;
      const isoDecide = await jsonRequest(`${isoWorker2.url}/api/tasks/${isoTaskId}/decisions/${String(pendingIsoDec["decisionId"])}`, {
        method: "POST",
        headers: { Cookie: isoCookie2, Origin: isoWorker2.url, "Content-Type": "application/json" },
        body: JSON.stringify({ option: "url_only", autoResume: true }),
      });
      assert.equal(isoDecide.status, 200);
      assert.equal((await isoWorker2.exitPromise).signal, "SIGKILL");

      // Restart clean server -> isoTaskId is clean_resumable at R2 test_plan -> explicit resume completes
      const isoWorker3 = await spawnWorkbenchWorker({ dbPath: db, evidenceBaseDir: evidenceDir, crashMode: "none" });
      workers.push(isoWorker3);
      try {
        const isoEntry = isoWorker3.startupReconciliation.entries.find((e) => e.taskId === isoTaskId);
        assert.equal(isoEntry?.outcome, "clean_resumable");
        const isoCookie3 = await fetchSessionCookieFromUrl(isoWorker3.url);
        const isoRec = await jsonRequest(`${isoWorker3.url}/api/tasks/${isoTaskId}/recovery`, { headers: { Cookie: isoCookie3 } });
        assert.equal(record(record(isoRec.json)["controls"])["canResume"], true);
        const isoResume = await jsonRequest(`${isoWorker3.url}/api/tasks/${isoTaskId}/resume`, {
          method: "POST",
          headers: { Cookie: isoCookie3, Origin: isoWorker3.url, "Content-Type": "application/json" },
          body: "{}",
        });
        assert.equal(isoResume.status, 200);
        // Each isolated detail read synchronously rechecks Git. Leave time for the resumed task to run.
        const isoDone = await waitForHttpTaskSettled(isoWorker3.url, isoCookie3, isoTaskId, ["ready_for_delivery"], 45_000, 800);
        assert.equal(isoDone["currentRequirementVersion"], 2);
        assert.equal(record(isoDone["result"])["fixtureDeliveryEligible"], true);
        assert.equal(record(isoDone["result"])["realDeliveryAuthorized"], false);
        const released = await jsonRequest(`${isoWorker3.url}/api/tasks/${second}/recovery`, { headers: { Cookie: isoCookie3 } });
        assert.equal(record(record(released.json)["controls"])["canResume"], true);
      } finally {
        await stopWorkerGracefully(isoWorker3);
      }

      assert.equal(git(repoDir, "rev-parse", "HEAD"), headBefore);
    } finally {
      for (const w of workers) await stopWorkerGracefully(w);
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("fences a developer that loses ownership before success, failure or cancellation", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04a-fence-"));
    const db = path.join(tmp, "workbench.sqlite");
    const evidenceDir = path.join(tmp, "evidence");
    const store = new SqliteStateStore({ dbPath: db });
    try {
      const repoDir = await createSimpleRepo(path.join(tmp, "repo"), "v04a-fence");
      const { projectId } = await bootstrapProjectAndTemplate({ db, repoDir, name: "V04-A fence" });
      for (const mode of ["token", "replace", "invalid", "expired", "holder", "cancel", "failure"]) {
        const id = await seedTaskInDb({ db, evidenceDir, projectId, key: "v04a-fence-" + mode,
          title: mode, scenario: "normal", maxStagesToExecute: 2 });
        const key = store.getTask(id)!.workspaceKey;
        const snapshot = () => ({
          task: store.getTask(id), lease: store.getWorkspaceLease(key), attempts: store.listAttempts(id),
          events: store.listEvents(id), charges: store.listV02CUsage(id), nodes: store.listNodes(id),
        });
        let before: ReturnType<typeof snapshot> | undefined;
        const server = await startWorkbenchServer({
          port: 0, dbPath: db, evidenceBaseDir: evidenceDir, webDistDir: WEB_DIST_DIR, quiet: true,
          taskTestHooks: { onStageStarted: info => {
            if (info.taskId !== id || info.nodeType !== "develop") return;
            const lease = store.getWorkspaceLease(key)!;
            if (mode === "replace") {
              assert.ok(store.releaseWorkspaceLease(key, lease.leaseToken));
              assert.ok(store.acquireWorkspaceLease({ taskId: id, workspaceKey: key }).acquired);
            } else {
              store.runInTransactionWithConnection(raw => {
                const sql = mode === "holder" ? "holder_pid=1" : mode === "invalid" ? "expires_at='invalid'" :
                  mode === "expired" ? "expires_at='2020-01-01T00:00:00.000Z'" : "lease_token=?";
                const query = raw.prepare("UPDATE workspace_leases SET " + sql + " WHERE task_id=?");
                assert.equal((sql === "lease_token=?" ? query.run("replacement-" + mode, id) : query.run(id)).changes, 1);
              });
            }
            if (mode === "cancel") new V02COrchestrator(store, path.join(evidenceDir, id)).cancelTask(id, "peer cancellation");
            before = snapshot();
            if (mode === "failure") throw new Error("injected failure after ownership change");
          } },
        });
        try {
          assert.equal((await server.tasks.resume(id, {})).started, true);
          await server.tasks.waitForIdle();
          assert.ok(before, mode);
          assert.deepEqual(snapshot(), before, mode);
          assert.equal(store.listCandidates(id).length, 0, mode);
          assert.equal(store.listEvidences(id).some(e => e.evidenceType === "collab_report"), false, mode);
        } finally { await server.close(); }
      }
    } finally { store.close(); await rm(tmp, { recursive: true, force: true }); }
  });

  it("prevents duplicate dispatch/quota/candidates under concurrent resume and rejects stale/duplicate/late events", { timeout: 45_000 }, async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04a-conc-"));
    const db = path.join(tmp, "workbench.sqlite");
    const evidenceDir = path.join(tmp, "evidence");
    const repoDir = await createSimpleRepo(path.join(tmp, "repo"), "v04a-conc-repo");
    try {
      const { projectId } = await bootstrapProjectAndTemplate({ db, repoDir, name: "V04-A Concurrency Project" });
      const concTaskId = await seedTaskInDb({
        db,
        evidenceDir,
        projectId,
        key: "v04a-concurrent-resume-01",
        title: "并发恢复幂等验证",
        scenario: "normal",
        faults: { roleDelaysMs: { develop: 200 } },
        maxStagesToExecute: 2,
      });

      const server = await startWorkbenchServer({
        port: 0,
        dbPath: db,
        evidenceBaseDir: evidenceDir,
        webDistDir: WEB_DIST_DIR,
        quiet: true,
      });
      // Second peer service instance against the same SQLite DB
      const peerProjectStore = new WorkbenchStore(db);
      const peerProjectService = new ProjectService(peerProjectStore);
      const peerRoleStore = new RoleConfigStore(db);
      const peerRoleService = new RoleConfigService(peerRoleStore, {
        getProject: (id): ProjectConfigurationContext | null => {
          const p = peerProjectStore.get(id);
          return p === null ? null : { id: p.id, name: p.name, hardLimits: p.hardLimits };
        },
        listProjects: () => peerProjectStore.list().map((p) => ({ id: p.id, name: p.name })),
      });
      const peerStateStore = new SqliteStateStore({ dbPath: db });
      const peerTaskService = new WorkbenchTaskService({
        store: peerProjectStore,
        roleConfigService: peerRoleService,
        stateStore: peerStateStore,
        stateDbPath: db,
        evidenceBaseDir: evidenceDir,
        inspectProject: (p) => peerProjectService.inspect(p),
      });
      try {
        const cookie = await sessionCookie(server);
        const headers = { Cookie: cookie, Origin: server.url, "Content-Type": "application/json" };
        // Fire 5 concurrent HTTP resumes + 1 peer service resume simultaneously
        const httpPromises = Array.from({ length: 5 }, () =>
          jsonRequest(`${server.url}/api/tasks/${concTaskId}/resume`, { method: "POST", headers, body: "{}" }),
        );
        const peerPromise = peerTaskService.resume(concTaskId, {}).then(
          (ok) => ({ ok: true as const, res: ok }),
          (err: unknown) => ({ ok: false as const, err }),
        );
        const [httpResults, peerOutcome] = await Promise.all([Promise.all(httpPromises), peerPromise]);

        const startedHttp = httpResults.filter((r) => r.status === 200 && record(record(r.json)["recovery"])["started"] === true);
        const totalStarted = startedHttp.length + (peerOutcome.ok && peerOutcome.res.started ? 1 : 0);
        assert.equal(totalStarted, 1, "exactly one concurrent resume caller may start execution");
        for (const r of httpResults) {
          assert.ok(r.status === 200 || r.status === 409);
          if (r.status === 200) {
            const rec = record(record(r.json)["recovery"]);
            assert.ok(rec["started"] === true || rec["alreadyRunning"] === true);
          }
        }
        if (!peerOutcome.ok) {
          assert.ok(peerOutcome.err instanceof WorkbenchTaskError && peerOutcome.err.code === "recovery_active_writer");
        }

        await Promise.all([peerTaskService.waitForIdle(), server.tasks.waitForIdle()]);
        const done = await waitForHttpTaskSettled(server.url, cookie, concTaskId, ["ready_for_delivery"]);
        assert.equal(record(done["recovery"])["verdict"], "already_terminal");
        assert.equal(record(done["recovery"])["workspaceLease"], null);
        assert.equal(peerStateStore.listEvidences(concTaskId).filter(e => e.evidenceType === "collab_report" && e.valid).length, 1);
        assert.equal(record(done["result"])["fixtureDeliveryEligible"], true);
        assert.equal(record(done["usage"])["roleStarts"], 5);
        assert.deepEqual(record(done["usage"])["roleStartsByRole"], { designer: 1, tester: 1, developer: 2, reviewer: 1, verifier: 0 });

        const raceId = await seedTaskInDb({
          db, evidenceDir, projectId, key: "v04a-live-peer-checkpoint", title: "活跃进程阶段交接",
          scenario: "normal", maxStagesToExecute: 1,
        });
        let checkedPeer = false;
        const owner = new WorkbenchTaskService({
          store: peerProjectStore, roleConfigService: peerRoleService, stateStore: peerStateStore,
          stateDbPath: db, evidenceBaseDir: evidenceDir, inspectProject: p => peerProjectService.inspect(p),
          testHooks: {
            afterStageCommitted: async info => {
              if (info.nodeType !== "test_plan") return;
              const blocked = await jsonRequest(`${server.url}/api/tasks/${raceId}/resume`, { method: "POST", headers, body: "{}" });
              assert.equal(blocked.status, 409);
              assert.equal(record(record(blocked.json)["error"])["code"], "recovery_active_writer");
              assert.equal(peerStateStore.listAttempts(raceId).length, 2);
              checkedPeer = true;
            },
          },
        });
        try {
          assert.equal((await owner.resume(raceId, {})).started, true);
          await owner.waitForIdle();
          assert.equal(checkedPeer, true);
          assert.equal(owner.get(raceId).result.fixtureDeliveryEligible, true);
          assert.deepEqual(peerStateStore.listEvidences(raceId).filter(e => e.evidenceType === "collab_report").map(e => e.summary["status"]), ["passed"]);
        } finally { await owner.close(); }

        // Late / stale / duplicate event regression on completed & paused tasks
        const lateTaskId = await seedTaskInDb({
          db,
          evidenceDir,
          projectId,
          key: "v04a-late-event-02",
          title: "迟到与重复事件验证",
          scenario: "normal",
          maxStagesToExecute: 1,
        });
        const orch = new V02COrchestrator(peerStateStore, path.join(evidenceDir, lateTaskId));
        const base = orch.getBaseOrchestrator();
        const readyNode = peerStateStore.listNodes(lateTaskId).find((n) => n.status === "ready")!;
        const lease = orch.acquireWorkspaceLease({ workspaceKey: `v03b1-offline-${lateTaskId}`, taskId: lateTaskId });
        assert.equal(lease.acquired, true);
        if (!lease.acquired) return;
        const started = orch.startAttempt({
          taskId: lateTaskId,
          nodeId: readyNode.nodeId,
          executorKind: "mock",
          executionMode: "mock",
          workspaceLeaseToken: lease.lease.leaseToken,
        });
        assert.equal(started.started, true);
        if (!started.started) return;

        // Stale lease token, stale requirement version, duplicate eventId
        const staleLeaseRes = base.submitAttemptCompletion({
          eventId: "ev-v04a-stale-lease-1",
          taskId: lateTaskId,
          nodeId: started.node.nodeId,
          attemptId: started.attempt.attemptId,
          attemptNo: started.attempt.attemptNo,
          requirementVersion: started.node.requirementVersion,
          round: started.node.round,
          leaseToken: "lease-forged-stale-token",
          outcome: "completed",
          telemetry: { exitConfirmed: true },
          artifactSealed: true,
        });
        assert.equal(staleLeaseRes.accepted, false);
        assert.equal(staleLeaseRes.processingResult, "rejected_lease_invalid");

        const dupRes = base.submitAttemptCompletion({
          eventId: "ev-v04a-stale-lease-1",
          taskId: lateTaskId,
          nodeId: started.node.nodeId,
          attemptId: started.attempt.attemptId,
          attemptNo: started.attempt.attemptNo,
          requirementVersion: started.node.requirementVersion,
          round: started.node.round,
          leaseToken: "lease-forged-stale-token",
          outcome: "completed",
          telemetry: { exitConfirmed: true },
          artifactSealed: true,
        });
        assert.equal(dupRes.accepted, false);
        assert.equal(dupRes.processingResult, "deduplicated");

        const staleVerRes = base.submitAttemptCompletion({
          eventId: "ev-v04a-stale-ver-2",
          taskId: lateTaskId,
          nodeId: started.node.nodeId,
          attemptId: started.attempt.attemptId,
          attemptNo: started.attempt.attemptNo,
          requirementVersion: started.node.requirementVersion + 99,
          round: started.node.round,
          leaseToken: started.attempt.leaseToken,
          outcome: "completed",
          telemetry: { exitConfirmed: true },
          artifactSealed: true,
        });
        assert.equal(staleVerRes.accepted, false);
        assert.equal(staleVerRes.processingResult, "rejected_stale");

        // Abort attempt, cancel task, and prove late completion cannot revive cancelled task
        orch.abortAttempt({
          taskId: lateTaskId,
          nodeId: started.node.nodeId,
          attemptId: started.attempt.attemptId,
          leaseToken: started.attempt.leaseToken,
          outcome: "cancelled",
          failureCode: "cancelled",
          exitConfirmed: true,
          artifactSealed: false,
          elapsedMs: 1,
        });
        orch.releaseWorkspaceLease(`v03b1-offline-${lateTaskId}`, lease.lease.leaseToken, lateTaskId);
        assert.equal(orch.cancelTask(lateTaskId, "cancel before late event").cancelled, true);
        const lateAfterCancel = base.submitAttemptCompletion({
          eventId: "ev-v04a-late-after-cancel-3",
          taskId: lateTaskId,
          nodeId: started.node.nodeId,
          attemptId: started.attempt.attemptId,
          attemptNo: started.attempt.attemptNo,
          requirementVersion: started.node.requirementVersion,
          round: started.node.round,
          leaseToken: started.attempt.leaseToken,
          outcome: "completed",
          telemetry: { exitConfirmed: true },
          artifactSealed: true,
        });
        assert.equal(lateAfterCancel.accepted, false);
        assert.equal(peerStateStore.getTask(lateTaskId)?.status, "cancelled");
        assert.equal(peerStateStore.listCandidates(lateTaskId).length, 0);
      } finally {
        await peerTaskService.close();
        peerStateStore.close();
        peerRoleStore.close();
        peerProjectStore.close();
        await server.close();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("continues running when browser closes or HTTP client disconnects and renders recovery states cleanly on 1440px and 390px", { timeout: 90_000 }, async (t) => {
    const browser = await launchBrowser(t);
    if (browser === null) return;
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04a-browser-"));
    const db = path.join(tmp, "workbench.sqlite");
    const evidenceDir = path.join(tmp, "evidence");
    const repoDir = await createSimpleRepo(path.join(tmp, "repo"), "v04a-browser-repo");
    let context: BrowserContext | null = null;
    const workers: WorkerInfo[] = [];
    try {
      const { projectId } = await bootstrapProjectAndTemplate({ db, repoDir, name: "V04-A Browser Project" });

      // 1. Seed a slow running task to test close-page continuation
      const slowTaskId = await seedTaskInDb({
        db,
        evidenceDir,
        projectId,
        key: "v04a-browser-close-tab-01",
        title: "关页后台续跑验证任务",
        scenario: "normal",
        faults: { roleDelaysMs: { test_plan: 350, develop: 350, review: 250 } },
        maxStagesToExecute: 1,
      });
      // Seed an expired waiting_decision task to verify expired UI after restart
      const expiredUiTaskId = await seedTaskInDb({
        db,
        evidenceDir,
        projectId,
        key: "v04a-browser-expired-02",
        title: "重启后裁决已过期展示",
        scenario: "human_ambiguity",
      });
      const seedStore = new SqliteStateStore({ dbPath: db });
      try {
        const dec = seedStore.listV02CDecisions(expiredUiTaskId).find((d) => d.status === "pending")!;
        seedStore.runInTransactionWithConnection((raw) => {
          raw.prepare("UPDATE v02c_decisions SET expires_at = ? WHERE decision_id = ?")
            .run("2020-01-01T00:00:00.000Z", dec.decisionId);
        });
      } finally {
        seedStore.close();
      }

      // Also create a real mid-stage SIGKILL crashed task for needs_inspection UI verification
      const crashWorker = await spawnWorkbenchWorker({
        dbPath: db,
        evidenceBaseDir: evidenceDir,
        crashMode: "mid_stage",
        targetStage: "develop",
      });
      workers.push(crashWorker);
      const crashCookie = await fetchSessionCookieFromUrl(crashWorker.url);
      const crashedTaskId = await previewAndCreateViaHttp({
        baseUrl: crashWorker.url,
        cookie: crashCookie,
        projectId,
        title: "强杀后待核查展示任务",
        requirement: "验证重启后 needs_inspection 工作台展示",
        executionMode: V03B1_EXECUTION_MODE,
        idempotencyKey: "v04a-browser-crash-03",
      });
      assert.equal((await crashWorker.exitPromise).signal, "SIGKILL");

      let releaseStage!: () => void;
      const stageGate = new Promise<void>(resolve => { releaseStage = resolve; });
      const server = await startWorkbenchServer({
        port: 0, dbPath: db, evidenceBaseDir: evidenceDir, webDistDir: WEB_DIST_DIR, quiet: true,
        taskTestHooks: { onStageStarted: info => info.taskId === slowTaskId ? stageGate : undefined },
      });
      try {
        const cookie = await sessionCookie(server);
        // Flush a complete POST, then disconnect before receiving a response.
        await new Promise<void>((resolve, reject) => {
          const req = http.request(`${server.url}/api/tasks/${slowTaskId}/resume`, {
            method: "POST", headers: { Cookie: cookie, Origin: server.url, "Content-Type": "application/json" },
          });
          req.once("response", res => { res.resume(); reject(new Error("Response arrived before disconnect")); });
          req.once("finish", () => req.destroy());
          req.once("error", err => {
            if (!req.writableFinished || !("code" in err) || err.code !== "ECONNRESET") reject(err);
          });
          req.once("close", () => req.writableFinished && req.destroyed ? resolve() : reject(new Error("POST not flushed")));
          req.end("{}");
        });

        const runtimeErrors: string[] = [];
        const attachListeners = (page: Page): void => {
          page.on("pageerror", (err) => runtimeErrors.push(err.message));
          page.on("console", (msg) => {
            if (msg.type() === "error" && !msg.text().includes("Failed to load resource")) {
              runtimeErrors.push(msg.text());
            }
          });
        };

        // Open tab while task is running, then CLOSE browser context completely
        context = await browser.newContext({ viewport: { width: 1440, height: 980 }, locale: "zh-CN" });
        const firstPage = await context.newPage();
        attachListeners(firstPage);
        await firstPage.goto(`${server.url}/?task=${encodeURIComponent(slowTaskId)}`, { waitUntil: "domcontentloaded", timeout: 15_000 });
        await firstPage.locator(".task-detail").waitFor({ timeout: 15_000 });
        const live = await jsonRequest(`${server.url}/api/tasks/${slowTaskId}`, { headers: { Cookie: cookie } });
        assert.equal(record(record(record(live.json)["task"])["recovery"])["inFlight"], true);
        await context.close();
        context = null;
        releaseStage();

        // Reopen in brand-new browser context -> original task completes without cancellation
        context = await browser.newContext({ viewport: { width: 1440, height: 980 }, locale: "zh-CN" });
        const page = await context.newPage();
        attachListeners(page);
        await page.goto(`${server.url}/?task=${encodeURIComponent(slowTaskId)}`, { waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.waitForFunction(
          () => document.querySelector(".task-detail")?.textContent?.includes("✓ 离线可交付") ?? false,
          undefined,
          { timeout: 20_000 },
        );
        assert.match(await page.locator(".task-detail").innerText(), /真实交付: false/);
        await takeShot(page, tmp, "desktop-reopened-completed.png");

        // Another service owns the task. Hold it between approval and report registration.
        const peerId = await seedTaskInDb({ db, evidenceDir, projectId, key: "v04a-peer-browser",
          title: "跨实例收尾", scenario: "normal", maxStagesToExecute: 2 });
        let releaseReport!: () => void;
        const gate = new Promise<void>(resolve => { releaseReport = resolve; });
        let notifyApproval!: () => void;
        const approval = new Promise<void>(resolve => { notifyApproval = resolve; });
        const owner = await startWorkbenchServer({
          port: 0, dbPath: db, evidenceBaseDir: evidenceDir, webDistDir: WEB_DIST_DIR, quiet: true,
          taskTestHooks: { afterStageCommitted: info => {
            if (info.taskId !== peerId || info.nodeType !== "review") return undefined;
            notifyApproval();
            return gate;
          } },
        });
        try {
          assert.equal((await owner.tasks.resume(peerId, {})).started, true);
          await Promise.race([approval, owner.tasks.waitForIdle().then(() => assert.fail("No approval checkpoint"))]);
          const intermediate = server.tasks.get(peerId);
          assert.equal(intermediate.status, "ready_for_delivery");
          assert.equal(intermediate.recovery.inFlight, true);
          assert.equal(intermediate.result.fixtureDeliveryEligible, false);
          assert.equal(server.tasks.list().find(item => item.taskId === peerId)?.recovery.inFlight, true);
          await page.goto(server.url + "/?task=" + peerId);
          await page.locator(".task-detail").waitFor();
          releaseReport();
          await page.locator(".task-detail").getByText("✓ 离线可交付", { exact: true }).first().waitFor({ timeout: 10_000 });
          assert.equal(server.tasks.get(peerId).recovery.inFlight, false);
          assert.equal(server.tasks.get(peerId).usage?.roleStarts, 5);
        } finally { releaseReport(); await owner.close(); }

        // Inspect SIGKILL crashed task -> needs_inspection & blockers & disabled resume on 1440px and 390px
        await page.goto(`${server.url}/?task=${encodeURIComponent(crashedTaskId)}`, { waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.locator('[data-testid="recovery-blockers"]').waitFor({ timeout: 15_000 });
        assert.equal(await page.locator('[data-testid="resume-task-btn"]').isDisabled(), true);
        assert.match(await page.locator('[data-testid="recovery-verdict-chip"]').innerText(), /待核查/);
        await takeShot(page, tmp, "desktop-needs-inspection.png");
        const deskOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        assert.ok(deskOverflow <= 1, `1440px overflow: ${String(deskOverflow)}`);

        // Narrow 390px check on needs_inspection and expired decision after restart
        await page.setViewportSize({ width: 390, height: 844 });
        await page.waitForTimeout(100);
        await takeShot(page, tmp, "mobile-390-needs-inspection.png");
        const mobileInspectionOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        assert.ok(mobileInspectionOverflow <= 1, `390px needs_inspection overflow: ${String(mobileInspectionOverflow)}`);

        await page.goto(`${server.url}/?task=${encodeURIComponent(expiredUiTaskId)}`, { waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.locator('[data-testid="expired-decision-alert"]').waitFor({ timeout: 15_000 });
        assert.equal(await page.locator('[data-testid="submit-decision-btn"]').count(), 0);
        await takeShot(page, tmp, "mobile-390-expired-decision.png");
        const mobileExpiredOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        assert.ok(mobileExpiredOverflow <= 1, `390px expired decision overflow: ${String(mobileExpiredOverflow)}`);

        assert.deepEqual(runtimeErrors, []);
      } finally {
        releaseStage();
        if (context !== null) { await context.close(); context = null; }
        await server.close();
      }
    } finally {
      for (const w of workers) await stopWorkerGracefully(w);
      await browser.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
