import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { BrowserContext } from "playwright";
import { runCli } from "./helpers/cli.js";
import { launchBrowser } from "./helpers/browser.js";
import { jsonRequest, record, sessionCookie } from "./helpers/http.js";
import { seedTaskInDb as seedBaseTask } from "./helpers/seedTask.js";
import { connectionFactory, git } from "./helpers/workbenchFixture.js";
import type { ExecutionProfile } from "../src/executionConfig.js";
import { RoleConfigService, type ProjectConfigurationContext } from "../src/roleConfigService.js";
import { RoleConfigStore } from "../src/roleConfigStore.js";
import type { ConnectionView, RoleConfig } from "../src/roleConfigTypes.js";
import { decisionRequestDigest } from "../src/orchestration/v02cRecovery.js";
import { SqliteStateStore } from "../src/stateStore.js";
import { V02B_FROZEN_ACCEPTANCE_CRITERIA as criteria } from "../src/v02bFixture.js";
import { loadV02RealRoleProfiles } from "../src/v02RealExecution.js";
import { V02COrchestrator } from "../src/v02cOrchestrator.js";
import { createManualV02CClock, resumeV02CFourRoleTask, runV02CFourRoleTask } from "../src/v02cRunner.js";
import { V02C_LIMIT_DEFAULTS, type V02CScenario } from "../src/v02cTypes.js";
import { ProjectService, WorkbenchStore, startWorkbenchServer, type WorkbenchServerHandle } from "../src/workbench.js";
import {
  V03C_EXECUTION_MODE,
  WorkbenchTaskError,
  WorkbenchTaskService,
  type StartupReconciliationReport,
} from "../src/workbenchTaskService.js";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..");
const WEB_DIST_DIR = path.join(REPO_ROOT, "web", "dist");
const WORKER_SCRIPT = path.join(TEST_DIR, "v04aServerWorker.js");

const connectionPayload = connectionFactory("V04B1_DEC", "V04-B1 Decision Gateway");
const seedTaskInDb = seedBaseTask.bind(null, "V04-B1 四角色本地裁决离线验收任务。");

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
  readonly crashMode?: "none" | "mid_stage" | "after_commit" | "before_decision_commit";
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
    const timer = setTimeout(() => {
      reject(new Error(`Worker timed out starting. stderr=${stderrBuf}`));
    }, 15_000);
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
  git(dir, "config", "user.email", "v04b1-test@example.invalid");
  git(dir, "config", "user.name", "V04B1 Test");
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
  git(dir, "config", "user.email", "v04b1-iso@example.invalid");
  git(dir, "config", "user.name", "V04B1 Iso Test");
  await writeFile(
    path.join(dir, "package.json"),
    JSON.stringify({
      name: "v04b1-feedrelay",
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
      description: "V04-B1 four-role decision test template",
      independencePolicy: "independent_session",
      roles: {
        designer: role("codex_cli", designer, "gpt-v04b1-designer", "openai", "plan", ["Read"], 4),
        developer: role("claude_code_cli", developer, "gemini-v04b1-developer", "gemini", "acceptEdits", ["Read", "Edit"], 4),
        tester: role("codex_cli", tester, "deepseek-v04b1-tester", "deepseek", "plan", ["Read"], 4),
        reviewer: role("codex_cli", reviewer, "gpt-v04b1-reviewer", "openai", "plan", ["Read"], 4),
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
  timeoutMs = 30_000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  let lastStatus = "unknown";
  let lastInFlight = true;
  let lastReportAvailable = false;
  while (Date.now() < deadline) {
    const res = await jsonRequest(`${baseUrl}/api/tasks/${encodeURIComponent(taskId)}`, {
      headers: { Cookie: cookie },
    });
    assert.equal(res.status, 200);
    const task = record(record(res.json)["task"]);
    const recovery = record(task["recovery"]);
    const result = record(task["result"]);
    lastStatus = String(task["status"]);
    lastInFlight = recovery["inFlight"] === true;
    lastReportAvailable = result["available"] === true;
    const reportReady = lastStatus !== "ready_for_delivery" || lastReportAvailable;
    if (!lastInFlight && recovery["verdict"] !== "blocked_active_writer" && expectedStatuses.includes(lastStatus) && reportReady) {
      return task;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 80));
  }
  throw new Error(
    `Timed out waiting for task ${taskId} in [${expectedStatuses.join(", ")}]; last status=${lastStatus}, inFlight=${String(lastInFlight)}, reportAvailable=${String(lastReportAvailable)}`,
  );
}

async function previewAndCreateViaHttp(params: {
  readonly baseUrl: string;
  readonly cookie: string;
  readonly projectId: string;
  readonly title: string;
  readonly requirement: string;
  readonly executionMode: typeof V03C_EXECUTION_MODE;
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

async function createFakeCliFixture(t: TestContext, params?: {
  readonly reviewerCaptureFile?: string;
  readonly maxRoleStarts?: number;
}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04b1-fakecli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const designerHome = path.join(dir, "d");
  const reviewerHome = path.join(dir, "r");
  await mkdir(designerHome, { mode: 0o700 });
  await mkdir(reviewerHome, { mode: 0o700 });
  for (const home of [designerHome, reviewerHome]) {
    await writeFile(path.join(home, ".fake-logged-in"), "ok", "utf8");
  }
  const profiles = await loadV02RealRoleProfiles({
    designer: path.join(REPO_ROOT, "docs", "examples", "v02-real-designer-codex-openai.example.json"),
    tester: path.join(REPO_ROOT, "docs", "examples", "v02-real-tester-codex-deepseek.example.json"),
    developer: path.join(REPO_ROOT, "docs", "examples", "v02-real-developer-claude-gateway.example.json"),
    reviewer: path.join(REPO_ROOT, "docs", "examples", "v02-real-reviewer-codex-openai.example.json"),
  });
  const enable = (p: ExecutionProfile): ExecutionProfile => ({
    ...p,
    policy: { ...p.policy, allowRealExecution: true, allowSendRepoContent: true },
    model: { ...p.model, strictModelVerification: false },
  });
  const reviewerEnv: Record<string, string> = {
    FAKE_V02_JSON: JSON.stringify({
      verdict: "requirement_ambiguous",
      summary: "AC-3 ambiguity still unresolved in reviewer continuation.",
      criteria: criteria.map(({ id }) => ({
        id,
        status: id === "AC-3" ? "insufficient_evidence" : "pass",
        evidence: id === "AC-3" ? "AC-3 still ambiguous" : "checked " + id,
      })),
    }),
    ...(params?.reviewerCaptureFile !== undefined ? { FAKE_CODEX_CAPTURE_FILE: params.reviewerCaptureFile } : {}),
  };
  const codex = (extraEnv: Record<string, string>) => ({
    fakeCliInvocation: {
      executable: process.execPath,
      prefixArgs: [path.resolve(TEST_DIR, "fakeCodexCli.js")],
      extraEnv,
    },
  });
  return {
    dir,
    evidenceBaseDir: path.join(dir, "runs"),
    stateDbPath: path.join(dir, "state.sqlite"),
    independencePolicy: "independent_session" as const,
    ...(params?.maxRoleStarts !== undefined ? { limits: { maxRoleStarts: params.maxRoleStarts } } : {}),
    reviewerEnv,
    budgetPolicy: { countAndTimeLimitsAccepted: true },
    external: {
      profiles: {
        designer: enable(profiles.designer),
        tester: enable(profiles.tester),
        developer: enable(profiles.developer),
        reviewer: enable(profiles.reviewer),
      },
      authorized: true,
      envSources: {
        designer: { SOLOFORGE_V02_DESIGNER_CODEX_HOME: designerHome },
        reviewer: { SOLOFORGE_V02_REVIEWER_CODEX_HOME: reviewerHome },
        tester: { DEEPSEEK_API_KEY: "synthetic-test-key-for-sf" },
        developer: {
          SOLOFORGE_V02_DEVELOPER_AUTH_TOKEN: "synthetic-only-token",
          SOLOFORGE_V02_DEVELOPER_BASE_URL: "https://gateway.invalid/anthropic",
        },
      },
      testHooks: {
        designer: codex({ FAKE_V02_JSON: JSON.stringify({ summary: "Use URL-only uncertain filter.", criteria }) }),
        tester: codex({
          FAKE_V02_JSON: JSON.stringify({
            cases: criteria.map(({ id }) => ({ criterionId: id, statuses: ["failed", "uncertain", "succeeded"] })),
          }),
        }),
        developer: {
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [path.resolve(TEST_DIR, "fakeClaudeCli.js")],
            extraEnv: { FAKE_CLAUDE_MODE: "v02-success" },
          },
        },
        reviewer: codex(reviewerEnv),
      },
    },
  };
}

describe("V04-B1 four-role local adjudication", () => {
  it("supports local human decisions across all four roles without double-charging quota on same-version mock continuation", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04b1-four-roles-"));
    const db = path.join(tmp, "workbench.sqlite");
    const evidenceDir = path.join(tmp, "tasks");
    let server: WorkbenchServerHandle | undefined;
    try {
      const repoDir = await createSimpleRepo(path.join(tmp, "repo"), "v04b1-four-roles");
      const { projectId } = await bootstrapProjectAndTemplate({ db, repoDir, name: "V04B1-FourRoles" });
      const cases: readonly {
        readonly key: string;
        readonly scenario: V02CScenario;
        readonly expectedRole: "designer" | "tester" | "developer" | "reviewer";
        readonly expectedStage: "design" | "test_plan" | "develop" | "review";
        readonly keepOption: string;
      }[] = [
        { key: "v04b1-designer-keep", scenario: "human_ambiguity", expectedRole: "designer", expectedStage: "design", keepOption: "keep_current_requirement" },
        { key: "v04b1-tester-keep", scenario: "human_ambiguity_test_plan", expectedRole: "tester", expectedStage: "test_plan", keepOption: "keep_url_and_memory_scope" },
        { key: "v04b1-developer-keep", scenario: "human_ambiguity_develop", expectedRole: "developer", expectedStage: "develop", keepOption: "reuse_existing_filter_module" },
        { key: "v04b1-reviewer-keep", scenario: "human_ambiguity_review", expectedRole: "reviewer", expectedStage: "review", keepOption: "keep_current_requirement" },
      ];
      const seededIds: string[] = [];
      for (const c of cases) {
        const taskId = await seedTaskInDb({
          db,
          evidenceDir,
          projectId,
          key: c.key,
          title: `V04-B1 ${c.expectedRole} keep`,
          scenario: c.scenario,
          executeInitial: true,
        });
        seededIds.push(taskId);
      }

      server = await startWorkbenchServer({
        port: 0,
        dbPath: db,
        evidenceBaseDir: evidenceDir,
        webDistDir: WEB_DIST_DIR,
        quiet: true,
      });
      const cookie = await sessionCookie(server);
      const writeHeaders = {
        "Content-Type": "application/json",
        Cookie: cookie,
        Origin: server.url,
      };

      for (let i = 0; i < cases.length; i += 1) {
        const c = cases[i]!;
        const taskId = seededIds[i]!;
        const reviewBeforeRes = await jsonRequest(`${server.url}/api/tasks/${encodeURIComponent(taskId)}/review`, {
          headers: { Cookie: cookie },
        });
        assert.equal(reviewBeforeRes.status, 200);
        const reviewBefore = record(record(reviewBeforeRes.json)["review"]);
        const taskBefore = record(reviewBefore["task"]);
        assert.equal(taskBefore["status"], "waiting_decision");
        assert.equal(record(taskBefore["controls"])["canDecide"], true);
        assert.equal(record(taskBefore["controls"])["canResume"], false);

        const decisions = record(reviewBefore["timeline"])["decisions"] as readonly Record<string, unknown>[];
        assert.equal(decisions.length, 1);
        const pending = decisions[0]!;
        assert.equal(pending["status"], "pending");
        assert.equal(pending["sourceRole"], c.expectedRole);
        assert.equal(pending["stageType"], c.expectedStage);
        assert.equal(pending["round"], 1);
        const evidenceRefs = pending["evidenceRefs"] as readonly string[];
        assert.ok(evidenceRefs.length > 0);
        if (c.expectedRole === "developer") {
          for (const ref of evidenceRefs) {
            assert.doesNotMatch(ref, /test-plan|independent-cases/i);
          }
        }
        const decisionId = String(pending["decisionId"]);
        const rawSecretNote = `人工确认按当前边界继续，禁止读取 Bearer sk-v04b1-fake-secret-1234567890abcdef (${c.expectedRole})`;

        const decideRes = await jsonRequest(
          `${server.url}/api/tasks/${encodeURIComponent(taskId)}/decisions/${encodeURIComponent(decisionId)}`,
          {
            method: "POST",
            headers: writeHeaders,
            body: JSON.stringify({
              option: c.keepOption,
              note: rawSecretNote,
              expectedStateVersion: taskBefore["stateVersion"],
              expectedRequirementVersion: 1,
              autoResume: false,
            }),
          },
        );
        assert.equal(decideRes.status, 200);
        const decideBody = record(decideRes.json);
        const decisionAction = record(decideBody["decision"]);
        assert.equal(decisionAction["accepted"], true);
        assert.equal(decisionAction["idempotent"], false);
        assert.equal(decisionAction["requirementUpgraded"], false);
        assert.equal(decisionAction["resultingRequirementVersion"], 1);
        const returnedNote = String(decisionAction["userNote"]);
        assert.ok(returnedNote.includes("[REDACTED]"), `expected redacted note, got: ${returnedNote}`);
        assert.ok(!returnedNote.includes("sk-v04b1-fake-secret"));

        // Idempotent replay with identical option + identical note succeeds.
        const replayRes = await jsonRequest(
          `${server.url}/api/tasks/${encodeURIComponent(taskId)}/decisions/${encodeURIComponent(decisionId)}`,
          {
            method: "POST",
            headers: writeHeaders,
            body: JSON.stringify({
              option: c.keepOption,
              note: rawSecretNote,
              autoResume: false,
            }),
          },
        );
        assert.equal(replayRes.status, 200);
        assert.equal(record(record(replayRes.json)["decision"])["idempotent"], true);

        // Conflicting note on already-resolved decision must be rejected.
        const conflictNoteRes = await jsonRequest(
          `${server.url}/api/tasks/${encodeURIComponent(taskId)}/decisions/${encodeURIComponent(decisionId)}`,
          {
            method: "POST",
            headers: writeHeaders,
            body: JSON.stringify({
              option: c.keepOption,
              note: "不同补充说明冲突测试",
              autoResume: false,
            }),
          },
        );
        assert.equal(conflictNoteRes.status, 409);
        assert.equal(record(record(conflictNoteRes.json)["error"])["code"], "decision_conflict");

        // Resume safely and wait for settled completion including finalized report.
        const taskAfterDecide = record(decideBody["task"]);
        const resumeRes = await jsonRequest(`${server.url}/api/tasks/${encodeURIComponent(taskId)}/resume`, {
          method: "POST",
          headers: writeHeaders,
          body: JSON.stringify({ expectedStateVersion: taskAfterDecide["stateVersion"] }),
        });
        assert.equal(resumeRes.status, 200);
        const finalTask = await waitForHttpTaskSettled(server.url, cookie, taskId, ["ready_for_delivery", "blocked", "failed", "needs_inspection"]);
        assert.equal(finalTask["status"], "ready_for_delivery", `role=${c.expectedRole} failed to complete`);
        assert.equal(record(finalTask["result"])["available"], true);
        assert.equal(record(finalTask["result"])["fixtureDeliveryEligible"], true);
        assert.equal(record(finalTask["result"])["realDeliveryAuthorized"], false);

        const store = new SqliteStateStore({ dbPath: db, readOnly: true });
        try {
          const orchestrator = new V02COrchestrator(store, path.join(evidenceDir, taskId));
          const usage = orchestrator.getUsage(taskId);
          const ledger = store.listV02CUsage(taskId);
          const zeroUnitCharges = ledger.filter((row) => row.role === c.expectedRole && row.units === 0);
          assert.equal(zeroUnitCharges.length, 1, `expected 1 zero-unit mock continuation charge for ${c.expectedRole}`);
          assert.equal(usage.roleStartsByRole[c.expectedRole], 1, `${c.expectedRole} should not be double-charged in mock mode`);
          const inspection = orchestrator.inspectRecovery(taskId, { readOnly: true });
          assert.equal(inspection.verdict, "already_terminal");
        } finally {
          store.close();
        }

        const reviewAfterRes = await jsonRequest(`${server.url}/api/tasks/${encodeURIComponent(taskId)}/review`, {
          headers: { Cookie: cookie },
        });
        assert.equal(reviewAfterRes.status, 200);
        const reviewAfterJson = JSON.stringify(reviewAfterRes.json);
        assert.ok(!reviewAfterJson.includes("sk-v04b1-fake-secret"));
        const resolvedDecision = (record(record(record(reviewAfterRes.json)["review"])["timeline"])["decisions"] as readonly Record<string, unknown>[])[0]!;
        assert.equal(resolvedDecision["status"], "resolved");
        assert.equal(resolvedDecision["sourceRole"], c.expectedRole);
        assert.equal(resolvedDecision["stageType"], c.expectedStage);
        assert.equal(resolvedDecision["chosenOption"], c.keepOption);
        assert.ok(String(resolvedDecision["userNote"]).includes("[REDACTED]"));
      }
    } finally {
      await server?.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("upgrades requirement version and marks prior evidence invalid and candidates superseded across all four roles", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04b1-upgrade-"));
    const db = path.join(tmp, "workbench.sqlite");
    const evidenceDir = path.join(tmp, "tasks");
    let server: WorkbenchServerHandle | undefined;
    try {
      const repoDir = await createSimpleRepo(path.join(tmp, "repo"), "v04b1-upgrade");
      const { projectId } = await bootstrapProjectAndTemplate({ db, repoDir, name: "V04B1-Upgrade" });
      const upgradeCases: readonly {
        readonly key: string;
        readonly scenario: V02CScenario;
        readonly upgradeOption: string;
        readonly expectR1Evidence: boolean;
        readonly expectR1Candidate: boolean;
      }[] = [
        { key: "v04b1-designer-upgrade", scenario: "human_ambiguity", upgradeOption: "url_only", expectR1Evidence: false, expectR1Candidate: false },
        { key: "v04b1-tester-upgrade", scenario: "human_ambiguity_test_plan", upgradeOption: "tighten_legacy_cache_rule", expectR1Evidence: true, expectR1Candidate: false },
        { key: "v04b1-developer-upgrade", scenario: "human_ambiguity_develop", upgradeOption: "upgrade_contract_for_cache_clearing", expectR1Evidence: true, expectR1Candidate: false },
        { key: "v04b1-reviewer-upgrade", scenario: "human_ambiguity_review", upgradeOption: "url_only", expectR1Evidence: true, expectR1Candidate: true },
      ];
      const ids: string[] = [];
      for (const c of upgradeCases) {
        ids.push(await seedTaskInDb({
          db,
          evidenceDir,
          projectId,
          key: c.key,
          title: `V04-B1 ${c.key}`,
          scenario: c.scenario,
          executeInitial: true,
        }));
      }
      server = await startWorkbenchServer({ port: 0, dbPath: db, evidenceBaseDir: evidenceDir, webDistDir: WEB_DIST_DIR, quiet: true });
      const cookie = await sessionCookie(server);
      const writeHeaders = { "Content-Type": "application/json", Cookie: cookie, Origin: server.url };

      for (let i = 0; i < upgradeCases.length; i += 1) {
        const c = upgradeCases[i]!;
        const taskId = ids[i]!;
        const reviewRes = await jsonRequest(`${server.url}/api/tasks/${encodeURIComponent(taskId)}/review`, { headers: { Cookie: cookie } });
        assert.equal(reviewRes.status, 200);
        const review = record(record(reviewRes.json)["review"]);
        const pending = (record(review["timeline"])["decisions"] as readonly Record<string, unknown>[])[0]!;
        const decisionId = String(pending["decisionId"]);

        const decideRes = await jsonRequest(
          `${server.url}/api/tasks/${encodeURIComponent(taskId)}/decisions/${encodeURIComponent(decisionId)}`,
          {
            method: "POST",
            headers: writeHeaders,
            body: JSON.stringify({
              option: c.upgradeOption,
              note: "升级至 R2 并作废旧版本证据",
              autoResume: true,
            }),
          },
        );
        assert.equal(decideRes.status, 200);
        const action = record(record(decideRes.json)["decision"]);
        assert.equal(action["requirementUpgraded"], true);
        assert.equal(action["resultingRequirementVersion"], 2);

        const finalTask = await waitForHttpTaskSettled(server.url, cookie, taskId, ["ready_for_delivery", "blocked", "failed", "needs_inspection"]);
        assert.equal(finalTask["status"], "ready_for_delivery");
        assert.equal(finalTask["currentRequirementVersion"], 2);
        assert.equal(record(finalTask["result"])["available"], true);
        assert.equal(record(finalTask["result"])["fixtureDeliveryEligible"], true);
        assert.equal(record(finalTask["result"])["realDeliveryAuthorized"], false);

        const store = new SqliteStateStore({ dbPath: db, readOnly: true });
        try {
          const r1Evidences = store.listEvidences(taskId).filter((ev) => ev.requirementVersion === 1);
          if (c.expectR1Evidence) assert.ok(r1Evidences.length > 0);
          assert.ok(r1Evidences.every((ev) => !ev.valid), "all R1 evidences must be invalidated after R2 upgrade");
          const r1Candidates = store.listCandidates(taskId).filter((cand) => cand.requirementVersion === 1);
          if (c.expectR1Candidate) assert.ok(r1Candidates.length > 0);
          for (const cand of r1Candidates) {
            assert.equal(cand.status, "superseded");
          }
        } finally {
          store.close();
        }
      }
    } finally {
      await server?.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("covers isolated_project_practice design needs_decision and version-upgrade completion without modifying source repo", { timeout: 90_000 }, async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04b1-isolated-"));
    const db = path.join(tmp, "workbench.sqlite");
    const evidenceDir = path.join(tmp, "tasks");
    const repoDir = await createFeedRelayRepo(path.join(tmp, "feedrelay"));
    const headBefore = git(repoDir, "rev-parse", "HEAD");
    let server: WorkbenchServerHandle | undefined;
    try {
      const { projectId } = await bootstrapProjectAndTemplate({
        db,
        repoDir,
        name: "V04B1-IsolatedFeedRelay",
        allowedPaths: ["web/**", "test/**"],
        protectedPaths: ["server/**", "package.json"],
      });
      server = await startWorkbenchServer({ port: 0, dbPath: db, evidenceBaseDir: evidenceDir, webDistDir: WEB_DIST_DIR, quiet: true });
      const cookie = await sessionCookie(server);
      const writeHeaders = { "Content-Type": "application/json", Cookie: cookie, Origin: server.url };

      const isoTaskId = await previewAndCreateViaHttp({
        baseUrl: server.url,
        cookie,
        projectId,
        title: "V04-B1 隔离项目演练裁决",
        requirement: FEEDRELAY_REQUIREMENT,
        executionMode: V03C_EXECUTION_MODE,
        idempotencyKey: "v04b1-iso-design-decision-01",
      });
      const waiting = await waitForHttpTaskSettled(server.url, cookie, isoTaskId, ["waiting_decision"], 30_000);
      assert.equal(waiting["status"], "waiting_decision");

      // Ensure isolated design did NOT fall through into committing a design_report before adjudication.
      const inspectStore = new SqliteStateStore({ dbPath: db, readOnly: true });
      try {
        assert.equal(inspectStore.listEvidences(isoTaskId).filter((e) => e.evidenceType === "design_report").length, 0);
        const pending = inspectStore.listV02CDecisions(isoTaskId).find((d) => d.status === "pending");
        assert.ok(pending);
        assert.equal(pending.sourceRole, "designer");
        assert.equal(pending.stageType, "design");
      } finally {
        inspectStore.close();
      }

      const reviewRes = await jsonRequest(`${server.url}/api/tasks/${encodeURIComponent(isoTaskId)}/review`, { headers: { Cookie: cookie } });
      assert.equal(reviewRes.status, 200);
      const decisions = record(record(record(reviewRes.json)["review"])["timeline"])["decisions"] as readonly Record<string, unknown>[];
      const pendingId = String(decisions[0]!["decisionId"]);

      const decideRes = await jsonRequest(
        `${server.url}/api/tasks/${encodeURIComponent(isoTaskId)}/decisions/${encodeURIComponent(pendingId)}`,
        {
          method: "POST",
          headers: writeHeaders,
          body: JSON.stringify({ option: "url_only", note: "隔离演练选择 URL 持久化", autoResume: true }),
        },
      );
      assert.equal(decideRes.status, 200);
      const finalTask = await waitForHttpTaskSettled(server.url, cookie, isoTaskId, ["ready_for_delivery", "blocked", "failed", "needs_inspection"], 60_000);
      assert.equal(finalTask["status"], "ready_for_delivery");
      assert.equal(finalTask["currentRequirementVersion"], 2);
      assert.equal(record(finalTask["result"])["available"], true);
      assert.equal(record(finalTask["result"])["fixtureDeliveryEligible"], true);
      assert.equal(record(finalTask["result"])["realDeliveryAuthorized"], false);
      assert.equal(git(repoDir, "rev-parse", "HEAD"), headBefore);
      assert.equal(git(repoDir, "status", "--porcelain"), "");
    } finally {
      await server?.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("cross-verifies candidate digest/status, verification plan, node, dependencies, and sealed evidence before adjudication", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04b1-precheck-"));
    try {
      const tamperModes = [
        "candidate_snapshot",
        "candidate_round",
        "candidate_status",
        "candidate_digest",
        "plan_version",
        "node_status",
        "missing_verify_dep",
        "tampered_verification_evidence",
        "tampered_review_evidence",
      ] as const;

      for (const mode of tamperModes) {
        const subDir = await mkdtemp(path.join(tmp, `pre-${mode}-`));
        const dbPath = path.join(subDir, "state.sqlite");
        const evDir = path.join(subDir, "evidence");
        const paused = await runV02CFourRoleTask({
          evidenceBaseDir: evDir,
          evidenceBaseDirExplicit: true,
          stateDbPath: dbPath,
          scenario: "human_ambiguity_review",
        });
        assert.equal(paused.waitingForDecision, true, mode);
        const store = new SqliteStateStore({ dbPath });
        try {
          const decision = store.listV02CDecisions(paused.taskId)[0]!;
          const reviewNode = store.getNode(decision.nodeId!)!;
          const candidate = store.getCandidate(decision.candidateId!)!;
          const evidences = store.listEvidences(paused.taskId);
          const verEv = evidences.find((e) => e.evidenceType === "verification_report" && e.valid)!;
          const revEv = evidences.find((e) => e.evidenceType === "review_report" && e.valid)!;

          if (mode === "candidate_snapshot" || mode === "candidate_round") {
            store.runInTransactionWithConnection((raw) => {
              if (mode === "candidate_snapshot") raw.prepare("UPDATE candidates SET snapshot_sha256 = ?").run("a".repeat(64));
              else raw.exec("UPDATE candidates SET round = round + 1");
            });
          } else if (mode === "candidate_status") {
            store.runInTransactionWithConnection((raw) => {
              raw.prepare("UPDATE candidates SET status = 'rejected' WHERE candidate_id = ?").run(candidate.candidateId);
            });
          } else if (mode === "candidate_digest") {
            store.runInTransactionWithConnection((raw) => {
              raw.prepare("UPDATE execution_nodes SET candidate_digest = 'tampered-digest' WHERE node_id = ?").run(reviewNode.nodeId);
            });
          } else if (mode === "plan_version") {
            store.runInTransactionWithConnection((raw) => {
              raw.prepare("UPDATE execution_nodes SET verification_plan_version = 'plan-tampered' WHERE node_id = ?").run(reviewNode.nodeId);
            });
          } else if (mode === "node_status") {
            store.runInTransactionWithConnection((raw) => {
              raw.prepare("UPDATE execution_nodes SET status = 'failed' WHERE node_id = ?").run(reviewNode.nodeId);
            });
          } else if (mode === "missing_verify_dep") {
            store.runInTransactionWithConnection((raw) => {
              raw.prepare("DELETE FROM node_dependencies WHERE node_id = ? AND dependency_type = 'verification'").run(reviewNode.nodeId);
            });
          } else if (mode === "tampered_verification_evidence") {
            await writeFile(path.join(evDir, verEv.filePath), "{\"passed\":false,\"tampered\":true}\n", "utf8");
          } else if (mode === "tampered_review_evidence") {
            await writeFile(path.join(evDir, revEv.filePath), "{\"verdict\":\"approve\",\"tampered\":true}\n", "utf8");
          }

          const orch = new V02COrchestrator(store, evDir);
          const nodesBefore = store.listNodes(paused.taskId).length;
          const decideRes = orch.decide({
            taskId: paused.taskId,
            decisionId: decision.decisionId,
            option: "keep_current_requirement",
          });
          assert.equal(decideRes.accepted, false, `${mode}: tampered pre-decision state must be rejected`);
          assert.equal(decideRes.failureCode, "recovery_needs_inspection", mode);
          assert.equal(store.getTask(paused.taskId)?.status, "needs_inspection", `${mode}: task must move to needs_inspection`);
          assert.equal(store.listNodes(paused.taskId).length, nodesBefore, `${mode}: must not create verification-less review node`);
        } finally {
          store.close();
        }
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("stops on tampered post-decision request digest, option, note, version, continuation event, or ledger without duplicate dispatch", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04b1-postcheck-"));
    try {
      const tamperCases = [
        "tamper_options_digest",
        "tamper_chosen_option",
        "tamper_user_note",
        "tamper_resulting_version",
        "delete_resolved_event",
        "tamper_continuation_node",
        "tamper_ledger_units",
        "forged_extra_review_node",
      ] as const;

      for (const mode of tamperCases) {
        const subDir = await mkdtemp(path.join(tmp, `post-${mode}-`));
        const dbPath = path.join(subDir, "state.sqlite");
        const evDir = path.join(subDir, "evidence");
        const paused = await runV02CFourRoleTask({
          evidenceBaseDir: evDir,
          evidenceBaseDirExplicit: true,
          stateDbPath: dbPath,
          scenario: mode === "forged_extra_review_node" ? "human_ambiguity_review" : "human_ambiguity_develop",
        });
        assert.equal(paused.waitingForDecision, true, mode);

        const store = new SqliteStateStore({ dbPath });
        try {
          const orch = new V02COrchestrator(store, evDir);
          const decision = store.listV02CDecisions(paused.taskId)[0]!;
          const opt = mode === "forged_extra_review_node" ? "keep_current_requirement" : "reuse_existing_filter_module";
          const decided = orch.decide({
            taskId: paused.taskId,
            decisionId: decision.decisionId,
            option: opt,
            note: "确认当前版本继续",
          });
          assert.equal(decided.accepted, true, mode);
          const attemptsBefore = store.listAttempts(paused.taskId).length;
          const chargesBefore = store.listV02CUsage(paused.taskId).length;

          if (mode === "tamper_options_digest") {
            store.runInTransactionWithConnection((raw) => {
              raw.prepare("UPDATE v02c_decisions SET question = 'tampered question' WHERE decision_id = ?").run(decision.decisionId);
            });
          } else if (mode === "tamper_chosen_option") {
            store.runInTransactionWithConnection((raw) => {
              raw.prepare("UPDATE v02c_decisions SET chosen_option = 'upgrade_contract_for_cache_clearing' WHERE decision_id = ?").run(decision.decisionId);
            });
          } else if (mode === "tamper_user_note") {
            store.runInTransactionWithConnection((raw) => {
              raw.prepare("UPDATE v02c_decisions SET user_note = 'tampered note' WHERE decision_id = ?").run(decision.decisionId);
            });
          } else if (mode === "tamper_resulting_version") {
            store.runInTransactionWithConnection((raw) => {
              raw.prepare("UPDATE v02c_decisions SET resulting_requirement_version = 9 WHERE decision_id = ?").run(decision.decisionId);
            });
          } else if (mode === "delete_resolved_event") {
            store.runInTransactionWithConnection((raw) => {
              raw.prepare("DELETE FROM events WHERE task_id = ? AND event_type = 'decision_resolved'").run(paused.taskId);
            });
          } else if (mode === "tamper_continuation_node") {
            store.runInTransactionWithConnection((raw) => {
              raw.prepare(
                "UPDATE events SET payload_json = json_set(payload_json, '$.continuationNodeId', 'node-forged') WHERE task_id = ? AND event_type = 'decision_resolved'",
              ).run(paused.taskId);
            });
          } else if (mode === "tamper_ledger_units") {
            store.runInTransactionWithConnection((raw) => {
              raw.prepare("UPDATE v02c_usage_ledger SET units = 0 WHERE task_id = ?").run(paused.taskId);
            });
          } else if (mode === "forged_extra_review_node") {
            const existingRev = store.listNodes(paused.taskId).find((n) => n.nodeType === "review" && n.status === "ready")!;
            store.insertNode({
              nodeId: "node-forged-review-3",
              taskId: paused.taskId,
              nodeKey: `${existingRev.nodeKey}:forged`,
              nodeType: "review",
              role: "reviewer",
              requirementVersion: existingRev.requirementVersion,
              round: existingRev.round,
              status: "ready",
              inputVersion: existingRev.inputVersion,
              candidateId: existingRev.candidateId,
              candidateDigest: existingRev.candidateDigest,
              verificationPlanVersion: existingRev.verificationPlanVersion,
              dispatchDedupKey: `${existingRev.nodeKey}:forged`,
              createdAt: new Date().toISOString(),
            });
          }

          const inspection = orch.inspectRecovery(paused.taskId);
          assert.equal(inspection.verdict, "needs_inspection", mode);
          assert.equal(inspection.canResume, false, mode);
          assert.equal(store.getTask(paused.taskId)?.status, "needs_inspection", mode);
          assert.equal(store.listAttempts(paused.taskId).length, attemptsBefore, `${mode}: no duplicate attempt`);
          assert.equal(store.listV02CUsage(paused.taskId).length, chargesBefore, `${mode}: no extra charge`);
        } finally {
          store.close();
        }
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("rejects notes that expand during storage before CLI settlement and replays stable notes after restart", async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "soloforge-notes-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    for (const option of ["url_only", "keep_current_requirement"]) {
      const opts = { stateDbPath: path.join(root, option + ".sqlite"), evidenceBaseDir: path.join(root, option) };
      const { taskId, report } = await runV02CFourRoleTask({ ...opts, scenario: "human_ambiguity_review" });
      const decisionId = report?.pendingDecisionId;
      assert.ok(decisionId);
      const submit = (note: string) => runCli(["task", "decide", taskId, "--decision-id", decisionId,
        "--option", option, "--state-db", opts.stateDbPath, "--note", note, "--json"]);
      const store = new SqliteStateStore({ dbPath: opts.stateDbPath });
      try {
        const before = store.listEvidences(taskId);
        for (const note of ["a".repeat(492) + " token=x", "[\n" + Array(120).fill("1").join(",") + "]"]) {
          const result = await submit(note);
          assert.equal(result.exitCode, 1, result.stderr);
          assert.equal(record(JSON.parse(result.stdout))["failureCode"], "decision_invalid_note");
          assert.equal(store.getV02CDecision(decisionId)?.status, "pending");
          assert.equal(store.getTask(taskId)?.currentRequirementVersion, 1);
          assert.deepEqual(store.listEvidences(taskId), before);
        }
        const note = "a".repeat(483) + " token=x";
        for (const replay of [false, true]) {
          const result = await submit(note);
          assert.equal(result.exitCode, 0, result.stderr);
          assert.equal(record(JSON.parse(result.stdout))["idempotent"], replay);
        }
        assert.equal(store.getV02CDecision(decisionId)?.userNote, "a".repeat(483) + " token=[REDACTED]");
        assert.equal(store.listEvents(taskId).filter(e => e.eventType === "decision_resolved").length, 1);
      } finally {
        store.close();
      }
      assert.equal((await resumeV02CFourRoleTask({ ...opts, taskId })).report?.status, "passed");
    }
  });

  it("checks the unique pending request event before invalidating evidence or creating R2", async (t) => {
    const cases = [
      `INSERT INTO events(event_id,task_id,requirement_version,node_id,attempt_id,candidate_id,event_type,
        processing_result,payload_json,created_at) SELECT 'duplicate',task_id,requirement_version,node_id,
        attempt_id,candidate_id,event_type,processing_result,payload_json,created_at FROM events WHERE event_type='decision_requested'`,
      "UPDATE events SET payload_json=json_set(payload_json,'$.status','cancelled') WHERE event_type='decision_requested'",
      "UPDATE events SET created_at='2099-01-01T00:00:00.000Z' WHERE event_type='decision_requested'",
    ];
    for (const sql of cases) {
      const root = await mkdtemp(path.join(os.tmpdir(), "soloforge-request-"));
      t.after(() => rm(root, { recursive: true, force: true }));
      const opts = { stateDbPath: path.join(root, "state.sqlite"), evidenceBaseDir: path.join(root, "runs") };
      const { taskId } = await runV02CFourRoleTask({ ...opts, scenario: "human_ambiguity_review" });
      const store = new SqliteStateStore({ dbPath: opts.stateDbPath });
      try {
        const orch = new V02COrchestrator(store, opts.evidenceBaseDir);
        const decision = store.listV02CDecisions(taskId)[0]!;
        const before = store.listEvidences(taskId);
        store.runInTransactionWithConnection(db => db.exec(sql));
        assert.equal(orch.inspectRecovery(taskId, { readOnly: true }).verdict, "needs_inspection", sql);
        assert.equal(orch.decide({ taskId, decisionId: decision.decisionId, option: "url_only" }).accepted, false);
        assert.deepEqual(store.listV02CDecisions(taskId), [decision]);
        assert.equal(store.getRequirementVersion(taskId, 2), null);
        assert.deepEqual(store.listEvidences(taskId), before);
        assert.equal(store.listEvents(taskId).some(e => e.eventType === "decision_resolved"), false);
      } finally {
        store.close();
      }
    }
  });

  it("keeps an existing pending issue and a delivery-ready task intact on unrelated manual requests", async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "soloforge-request-state-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const opts = { stateDbPath: path.join(root, "state.sqlite"), evidenceBaseDir: path.join(root, "runs") };
    const { taskId } = await runV02CFourRoleTask({ ...opts, scenario: "human_ambiguity_develop" });
    const store = new SqliteStateStore({ dbPath: opts.stateDbPath });
    try {
      const orch = new V02COrchestrator(store, opts.evidenceBaseDir);
      const d = store.listV02CDecisions(taskId)[0]!;
      for (const status of ["waiting_decision", "ready_for_delivery"]) {
        const task = store.getTask(taskId)!;
        assert.equal(task.status, status);
        const lease = store.getWorkspaceLease(task.workspaceKey);
        const events = store.listEvents(taskId);
        const request = { taskId, question: d.question, description: d.description, options: d.options,
          recommendedOption: d.recommendedOption, evidenceRefs: [] };
        assert.equal(orch.requestDecision({ ...request, issueKey: "other" }).ok, false);
        assert.deepEqual(store.getTask(taskId), task);
        assert.deepEqual(store.getWorkspaceLease(task.workspaceKey), lease);
        assert.deepEqual(store.listEvents(taskId), events);
        assert.equal(store.listV02CDecisions(taskId).length, 1);
        if (status === "waiting_decision") {
          assert.equal(orch.requestDecision({ ...request, issueKey: d.issueKey }).deduplicated, true);
          const expired = new V02COrchestrator(store, opts.evidenceBaseDir, { now: () => Date.parse(d.expiresAt) + 1 });
          assert.equal(expired.requestDecision({ ...request, issueKey: d.issueKey }).ok, false);
          assert.deepEqual(store.listV02CDecisions(taskId), [d]);
          assert.deepEqual(store.listEvents(taskId), events);
          assert.deepEqual(store.getWorkspaceLease(task.workspaceKey), lease);
          assert.equal(orch.decide({ taskId, decisionId: d.decisionId, option: "reuse_existing_filter_module" }).accepted, true);
          assert.equal((await resumeV02CFourRoleTask({ ...opts, taskId })).report?.status, "passed");
        }
      }
    } finally {
      store.close();
    }
  });

  it("rechecks the current candidate and both directions of upgrade history before spending another unit", async (t) => {
    const cases = [
      ["keep_current_requirement", "UPDATE execution_nodes SET role='tester' WHERE status='ready'"],
      ["keep_current_requirement", "UPDATE events SET payload_json=json_set(payload_json,'$.role','developer') WHERE node_id IN (SELECT node_id FROM execution_nodes WHERE status='ready') AND event_type='node_dispatched'"],
      ["keep_current_requirement", "DELETE FROM events WHERE event_type='node_dispatched' AND node_id IN (SELECT node_id FROM v02c_decisions)"],
      ["keep_current_requirement", "DELETE FROM node_dependencies WHERE dependency_type='requirement'"],
      ["keep_current_requirement", "UPDATE v02c_decisions SET resolved_at=expires_at"],
      ["keep_current_requirement", "UPDATE events SET created_at='2099-12-31T00:00:00.000Z' WHERE event_type='decision_resolved'"],
      ["url_only", "DELETE FROM v02c_decisions; DELETE FROM events WHERE event_type='decision_resolved' OR (event_type='requirement_superseded' AND business_dedup_key IS NOT NULL)"],
      ["url_only", "DELETE FROM v02c_decisions; DELETE FROM events WHERE event_type IN ('decision_requested','decision_resolved') OR (event_type='requirement_superseded' AND business_dedup_key IS NOT NULL)"],
      ["keep_current_requirement", "UPDATE events SET created_at='2099-01-01T00:00:00.000Z' WHERE event_type='decision_requested'"],
      ["keep_current_requirement", "UPDATE v02c_task_policies SET profile_binding=NULL"],
      ["keep_current_requirement", "UPDATE v02c_task_policies SET profile_binding='v1:bad'"],
      ["keep_current_requirement", "UPDATE tasks SET config_snapshot_json=json_remove(config_snapshot_json,'$.v02c.roleMaxLaunches')"],
      ["keep_current_requirement", "UPDATE tasks SET config_snapshot_json=json_set(config_snapshot_json,'$.v02c.roleMaxLaunches.reviewer',2)"],
      ["keep_current_requirement", "UPDATE candidates SET status='superseded'"],
      ["keep_current_requirement", "UPDATE candidates SET round=round+1"],
      ["keep_current_requirement", "UPDATE candidates SET snapshot_sha256=hex(randomblob(32))"],
      ["keep_current_requirement", "UPDATE candidates SET candidate_digest=hex(randomblob(32))"],
      ["keep_current_requirement", "UPDATE v02c_decisions SET final_decision_summary='untrusted'"],
      ["keep_current_requirement", "UPDATE tasks SET config_snapshot_json=json_set(config_snapshot_json,'$.v02c.roleMaxLaunches.reviewer',0)"],
      ["url_only", "DELETE FROM v02c_decisions"],
      ["url_only", "UPDATE v02c_decisions SET status='cancelled'"],
      ["url_only", "UPDATE events SET node_id=NULL WHERE event_type='decision_resolved'"],
      ["url_only", "UPDATE events SET attempt_id=NULL WHERE event_type='decision_resolved'"],
      ["url_only", "UPDATE events SET candidate_id=NULL WHERE event_type='requirement_superseded'"],
      ["url_only", "UPDATE events SET payload_json=json_remove(payload_json,'$.requestDigest') WHERE event_type='decision_resolved'"],
      ["url_only", "UPDATE events SET payload_json=json_set(payload_json,'$.requirementDigest','bad') WHERE event_type='requirement_superseded'"],
    ] as const;
    for (const [option, sql] of cases) {
      const dir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04b1-history-"));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const opts = { stateDbPath: path.join(dir, "state.sqlite"), evidenceBaseDir: path.join(dir, "runs") };
      const { taskId } = await runV02CFourRoleTask({ ...opts, scenario: "human_ambiguity_review", roleMaxLaunches: { reviewer: 1 } });
      const store = new SqliteStateStore({ dbPath: opts.stateDbPath });
      try {
        const orch = new V02COrchestrator(store, opts.evidenceBaseDir);
        const { decisionId } = store.listV02CDecisions(taskId)[0]!;
        assert.equal(orch.decide({ taskId, decisionId, option }).accepted, true, sql);
        assert.equal(orch.inspectRecovery(taskId, { readOnly: true }).canResume, true, sql);
        const attempts = store.listAttempts(taskId);
        const usage = store.listV02CUsage(taskId);
        store.runInTransactionWithConnection(raw => raw.exec(sql));
        assert.equal(orch.inspectRecovery(taskId, { readOnly: true }).verdict, "needs_inspection", sql);
        const resumed = await resumeV02CFourRoleTask({ ...opts, taskId });
        assert.equal(resumed.report?.status, "blocked", sql);
        assert.deepEqual(store.listAttempts(taskId), attempts, sql);
        assert.deepEqual(store.listV02CUsage(taskId), usage, sql);
      } finally {
        store.close();
      }
    }
  });

  it("uses dispatch order when both reviews share a timestamp and preserves the original decision window", async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04b1-clock-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    for (let i = 0; i < 12; i++) {
      const clock = createManualV02CClock();
      const opts = { clock, stateDbPath: path.join(root, i + ".sqlite"), evidenceBaseDir: path.join(root, "runs-" + i) };
      const { taskId } = await runV02CFourRoleTask({ ...opts, scenario: "human_ambiguity_review" });
      const store = new SqliteStateStore({ dbPath: opts.stateDbPath });
      try {
        const orch = new V02COrchestrator(store, opts.evidenceBaseDir, { now: clock.now });
        const decision = store.listV02CDecisions(taskId)[0]!;
        const submit = () => orch.decide({ taskId, decisionId: decision.decisionId, option: "keep_current_requirement" });
        clock.set(Date.parse(decision.createdAt) - 60_000);
        assert.equal(submit().accepted, false);
        assert.equal(store.getV02CDecision(decision.decisionId)?.status, "pending");
        clock.set(i === 0 ? Date.parse(decision.expiresAt) - 1 : Date.parse(decision.createdAt));
        assert.equal(submit().accepted, true);
        const reviews = store.listNodes(taskId).filter(node => node.nodeType === "review");
        assert.equal(reviews.length, 2);
        if (i > 0) assert.equal(reviews[0]!.createdAt, reviews[1]!.createdAt);
        clock.set(Date.parse(decision.expiresAt) + 1);
        assert.equal(orch.inspectRecovery(taskId, { readOnly: true }).verdict, "resumable");
      } finally {
        store.close();
      }
      const resumed = await resumeV02CFourRoleTask({ ...opts, taskId });
      assert.equal(resumed.report?.status, "passed", resumed.report?.stopReason);
      assert.equal(resumed.report?.usage.roleStartsByRole.reviewer, 1);
    }
  });

  it("keeps digest-bound V04-A pauses and upgrades usable while rejecting missing bindings", async (t) => {
    for (const scenario of ["human_ambiguity", "human_ambiguity_review"] as const) {
      const dir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04a-history-"));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const opts = { stateDbPath: path.join(dir, "state.sqlite"), evidenceBaseDir: path.join(dir, "runs") };
      const { taskId } = await runV02CFourRoleTask({ ...opts, scenario });
      const store = new SqliteStateStore({ dbPath: opts.stateDbPath });
      try {
        const orch = new V02COrchestrator(store, opts.evidenceBaseDir);
        const d = store.listV02CDecisions(taskId)[0]!;
        const options = d.options.filter(o => o.requirementChange !== undefined);
        const digest = decisionRequestDigest({ ...d, options, sourceRole: null, stageType: null, round: null });
        store.runInTransactionWithConnection(raw => {
          raw.prepare("UPDATE v02c_decisions SET source_role=NULL, stage_type=NULL, round=NULL, options_json=?")
            .run(JSON.stringify(options));
          raw.exec(`UPDATE events SET payload_json=json_remove(payload_json,'$.sourceRole','$.stageType','$.round','$.userNote','$.requestDigest')
            WHERE event_type='decision_requested'`);
          if (scenario === "human_ambiguity") {
            raw.exec("UPDATE execution_attempts SET artifact_sealed=0 WHERE role='designer'");
            raw.exec("UPDATE events SET payload_json=json_set(payload_json,'$.artifactSealed',json('false')) WHERE event_type='attempt_failed'");
          }
        });
        const inspect = () => orch.inspectRecovery(taskId, { readOnly: true }).verdict;
        assert.equal(inspect(), "needs_inspection");
        store.runInTransactionWithConnection(raw => {
          raw.prepare("UPDATE events SET payload_json=json_set(payload_json,'$.requestDigest',?) WHERE event_type='decision_requested'").run(digest);
        });
        assert.equal(inspect(), "waiting_decision");
        assert.equal(orch.decide({ taskId, decisionId: d.decisionId, option: "url_only" }).accepted, true);
        assert.equal(inspect(), "resumable");
        store.runInTransactionWithConnection(raw => {
          raw.exec(`UPDATE events SET payload_json=json_remove(payload_json,'$.sourceRole','$.stageType','$.round','$.userNote',
            '$.requestDigest','$.requirementVersion','$.requirementUpgraded','$.continuationNodeId','$.continuationAttemptNo')
            WHERE event_type='decision_resolved'`);
        });
        assert.equal(inspect(), "resumable");
        const resumed = await resumeV02CFourRoleTask({ ...opts, taskId });
        assert.equal(resumed.report?.status, "passed");
        assert.equal(inspect(), "already_terminal");
      } finally {
        store.close();
      }
    }
  });

  it("never treats a lost creation digest and lost role budget as an unlimited legacy CLI task", async (t) => {
    const fx = await createFakeCliFixture(t, { maxRoleStarts: 6 });
    const { taskId } = await runV02CFourRoleTask({ ...fx, roleMaxLaunches: { reviewer: 1 } });
    const store = new SqliteStateStore({ dbPath: fx.stateDbPath });
    try {
      const orch = new V02COrchestrator(store, fx.evidenceBaseDir);
      const { decisionId } = store.listV02CDecisions(taskId)[0]!;
      assert.equal(orch.decide({ taskId, decisionId, option: "keep_current_requirement" }).accepted, true);
      const attempts = store.listAttempts(taskId);
      const ledger = store.listV02CUsage(taskId);
      assert.equal(attempts.filter(a => a.role === "reviewer").length, 1);
      store.runInTransactionWithConnection(db => db.exec(`
        UPDATE tasks SET config_snapshot_json=json_remove(config_snapshot_json,'$.v02c.roleMaxLaunches');
        UPDATE events SET payload_json=json_remove(payload_json,'$.executionProfileDigest') WHERE event_type='task_created';
      `));
      assert.equal(orch.inspectRecovery(taskId, { readOnly: true }).verdict, "needs_inspection");
      const resumed = await resumeV02CFourRoleTask({ ...fx, taskId });
      assert.equal(resumed.report?.failureCode, "config_snapshot_mismatch");
      assert.equal(resumed.report?.deliveryEligible, false);
      assert.deepEqual(store.listAttempts(taskId), attempts);
      assert.deepEqual(store.listV02CUsage(taskId), ledger);
    } finally {
      store.close();
    }
  });

  it("enforces maxRoleStarts=4 for fake_cli external launches, passes structured resolvedDecisions to Reviewer, and stops safely on recurring issue", { timeout: 60_000 }, async (t) => {
    // Part A: fake_cli with maxRoleStarts=4 MUST refuse 5th CLI process launch on same-version review continuation.
    const limitFx = await createFakeCliFixture(t, { maxRoleStarts: 4 });
    const pausedLimit = await runV02CFourRoleTask({
      ...limitFx,
    });
    assert.equal(pausedLimit.waitingForDecision, true);
    assert.equal(pausedLimit.report?.usage.roleStarts, 4);
    const limitStore = new SqliteStateStore({ dbPath: limitFx.stateDbPath });
    try {
      const orch = new V02COrchestrator(limitStore, limitFx.evidenceBaseDir);
      const pending = limitStore.listV02CDecisions(pausedLimit.taskId)[0]!;
      const decided = orch.decide({
        taskId: pausedLimit.taskId,
        decisionId: pending.decisionId,
        option: "keep_current_requirement",
        note: "继续复核但受 maxRoleStarts=4 约束",
      });
      assert.equal(decided.accepted, true);
    } finally {
      limitStore.close();
    }
    const deniedResume = await resumeV02CFourRoleTask({
      ...limitFx,
      taskId: pausedLimit.taskId,
    });
    assert.equal(deniedResume.report?.status, "blocked");
    assert.equal(deniedResume.report?.failureCode, "execution_limit_exceeded");
    assert.equal(deniedResume.report?.deliveryEligible, false);
    assert.equal(deniedResume.report?.usage.roleStarts, 4);
    assert.equal(deniedResume.report?.usage.roleStartsByRole.reviewer, 1, "5th CLI process must not launch");

    // Part A2: fake_cli with per-role limit reviewer=1 MUST also refuse a 2nd reviewer CLI launch even when maxRoleStarts=6.
    const roleLimitFx = await createFakeCliFixture(t, { maxRoleStarts: 6 });
    const pausedRoleLimit = await runV02CFourRoleTask({
      ...roleLimitFx,
      roleMaxLaunches: { reviewer: 1 },
    });
    assert.equal(pausedRoleLimit.waitingForDecision, true);
    const roleLimitStore = new SqliteStateStore({ dbPath: roleLimitFx.stateDbPath });
    try {
      const orch = new V02COrchestrator(roleLimitStore, roleLimitFx.evidenceBaseDir);
      const pending = roleLimitStore.listV02CDecisions(pausedRoleLimit.taskId)[0]!;
      const decided = orch.decide({
        taskId: pausedRoleLimit.taskId,
        decisionId: pending.decisionId,
        option: "keep_current_requirement",
      });
      assert.equal(decided.accepted, true);
    } finally {
      roleLimitStore.close();
    }
    const deniedRoleLimit = await resumeV02CFourRoleTask({
      ...roleLimitFx,
      taskId: pausedRoleLimit.taskId,
      roleMaxLaunches: { reviewer: 1 },
    });
    assert.equal(deniedRoleLimit.report?.status, "blocked");
    assert.equal(deniedRoleLimit.report?.failureCode, "execution_limit_exceeded");
    assert.equal(deniedRoleLimit.report?.deliveryEligible, false);
    assert.equal(deniedRoleLimit.report?.usage.roleStartsByRole.reviewer, 1, "per-role limit must block 2nd reviewer CLI launch");

    // Part B: fake_cli with maxRoleStarts=6 passes structured resolvedDecisions into Reviewer continuation & charges units=1.
    const captureFile = path.join(limitFx.dir, "reviewer-continuation-capture.json");
    const passFx = await createFakeCliFixture(t, { maxRoleStarts: 6, reviewerCaptureFile: captureFile });
    const pausedPass = await runV02CFourRoleTask({
      ...passFx,
    });
    assert.equal(pausedPass.waitingForDecision, true);
    let passDecisionId = "";
    const passStore = new SqliteStateStore({ dbPath: passFx.stateDbPath });
    try {
      const orch = new V02COrchestrator(passStore, passFx.evidenceBaseDir);
      const pending = passStore.listV02CDecisions(pausedPass.taskId)[0]!;
      passDecisionId = pending.decisionId;
      const decided = orch.decide({
        taskId: pausedPass.taskId,
        decisionId: pending.decisionId,
        option: "keep_current_requirement",
        note: "Reviewer 复核请遵循当前冻结范围，禁止泄露 Bearer sk-v04b1-reviewer-secret-112233445566",
      });
      assert.equal(decided.accepted, true);
    } finally {
      passStore.close();
    }
    passFx.reviewerEnv["FAKE_V02_JSON"] = JSON.stringify({
      summary: "measured checks passed after human adjudication",
      verdict: "approve",
      criteria: criteria.map(({ id }) => ({ id, status: "pass", evidence: "checked " + id })),
    });
    // The first run had no Reviewer cap. Adding one during resume is a conflict, not permission to launch.
    const conflict = await resumeV02CFourRoleTask({
      ...passFx, taskId: pausedPass.taskId, roleMaxLaunches: { reviewer: 1 },
    });
    assert.equal(conflict.report?.failureCode, "config_snapshot_mismatch");
    assert.equal(conflict.report?.usage.roleStartsByRole.reviewer, 1);
    const resumedPass = await resumeV02CFourRoleTask({
      ...passFx,
      taskId: pausedPass.taskId,
    });
    assert.equal(resumedPass.report?.status, "passed", resumedPass.report?.orchestratorDecision);
    assert.equal(resumedPass.report?.deliveryEligible, true);
    assert.equal(resumedPass.report?.usage.roleStarts, 5, "fake_cli continuation must consume 1 unit (total 5)");
    assert.equal(resumedPass.report?.usage.roleStartsByRole.reviewer, 2);
    const capturedRaw = JSON.parse(await readFile(captureFile, "utf8")) as Record<string, unknown>;
    const capturedPrompt = String(capturedRaw["stdinPrompt"] ?? "");
    assert.ok(capturedPrompt.includes("resolvedDecisions"), "Reviewer prompt must contain structured resolvedDecisions");
    assert.ok(capturedPrompt.includes(passDecisionId), "Reviewer prompt must carry resolved decisionId");
    assert.ok(capturedPrompt.includes("keep_current_requirement"), "Reviewer prompt must carry chosenOption");
    assert.doesNotMatch(capturedPrompt, /userNote|finalDecisionSummary|复核请遵循当前冻结范围/);
    assert.ok(!capturedPrompt.includes("sk-v04b1-reviewer-secret"), "Raw secret must never enter Reviewer prompt");

    // Verify ledger audit rejects tampering units=0 on a fake_cli continuation attempt.
    const ledgerCheckStore = new SqliteStateStore({ dbPath: passFx.stateDbPath });
    try {
      const orch = new V02COrchestrator(ledgerCheckStore, passFx.evidenceBaseDir);
      assert.equal(orch.inspectRecovery(pausedPass.taskId, { readOnly: true }).verdict, "already_terminal");
      const secondReviewAttempt = ledgerCheckStore.listAttempts(pausedPass.taskId).filter((a) => a.role === "reviewer")[1]!;
      ledgerCheckStore.runInTransactionWithConnection((raw) => {
        raw.prepare("UPDATE v02c_usage_ledger SET units = 0 WHERE attempt_id = ?").run(secondReviewAttempt.attemptId);
      });
      const tamperedAudit = orch.inspectRecovery(pausedPass.taskId, { readOnly: true });
      assert.equal(tamperedAudit.verdict, "needs_inspection");
      assert.ok(tamperedAudit.failureCodes.includes("budget_ledger_mismatch"));
    } finally {
      ledgerCheckStore.close();
    }

    // Part C: Same issue recurring in Reviewer continuation stops safely (no duplicate todo, no infinite loop, no auto-approve).
    const repeatFx = await createFakeCliFixture(t, { maxRoleStarts: 6 });
    const pausedRepeat = await runV02CFourRoleTask({
      ...repeatFx,
    });
    assert.equal(pausedRepeat.waitingForDecision, true);
    const repeatStore = new SqliteStateStore({ dbPath: repeatFx.stateDbPath });
    try {
      const orch = new V02COrchestrator(repeatStore, repeatFx.evidenceBaseDir);
      const pending = repeatStore.listV02CDecisions(pausedRepeat.taskId)[0]!;
      const decided = orch.decide({
        taskId: pausedRepeat.taskId,
        decisionId: pending.decisionId,
        option: "keep_current_requirement",
        note: "尝试保持当前需求复核",
      });
      assert.equal(decided.accepted, true);
    } finally {
      repeatStore.close();
    }
    const repeatRes = await resumeV02CFourRoleTask({
      ...repeatFx,
      taskId: pausedRepeat.taskId,
    });
    assert.equal(repeatRes.report?.status, "blocked");
    assert.equal(repeatRes.report?.failureCode, "decision_issue_repeated");
    assert.equal(repeatRes.report?.deliveryEligible, false);
    const repeatVerifyStore = new SqliteStateStore({ dbPath: repeatFx.stateDbPath, readOnly: true });
    try {
      assert.equal(repeatVerifyStore.listV02CDecisions(pausedRepeat.taskId).length, 1, "no duplicate todo may be created");
      const reviewNodes = repeatVerifyStore.listNodes(pausedRepeat.taskId).filter((n) => n.nodeType === "review");
      assert.equal(reviewNodes.length, 2, "no infinite review continuation loop");
      assert.equal(repeatVerifyStore.getTask(pausedRepeat.taskId)?.status, "blocked");
      assert.notEqual(repeatVerifyStore.listCandidates(pausedRepeat.taskId)[0]?.status, "verified");
    } finally {
      repeatVerifyStore.close();
    }
  });

  it("enforces dual-instance contention, HTTP/note validation, orchestrator guards, crash recovery, and additive DB migration", { timeout: 60_000 }, async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04b1-security-"));
    const db = path.join(tmp, "workbench.sqlite");
    const evidenceDir = path.join(tmp, "tasks");
    let server: WorkbenchServerHandle | undefined;
    let w1: WorkerInfo | undefined;
    let w2: WorkerInfo | undefined;
    let w3: WorkerInfo | undefined;
    try {
      const repoDir = await createSimpleRepo(path.join(tmp, "repo"), "v04b1-security");
      const { projectId } = await bootstrapProjectAndTemplate({ db, repoDir, name: "V04B1-Security" });

      const taskA = await seedTaskInDb({ db, evidenceDir, projectId, key: "v04b1-sec-a", title: "Task A", scenario: "human_ambiguity_develop", executeInitial: true });
      const taskB = await seedTaskInDb({ db, evidenceDir, projectId, key: "v04b1-sec-b", title: "Task B", scenario: "human_ambiguity_test_plan", executeInitial: true });
      const taskExpired = await seedTaskInDb({ db, evidenceDir, projectId, key: "v04b1-sec-exp", title: "Task Expired", scenario: "human_ambiguity", executeInitial: true });
      const taskCancelled = await seedTaskInDb({ db, evidenceDir, projectId, key: "v04b1-sec-cancel", title: "Task Cancelled", scenario: "human_ambiguity", executeInitial: true });
      const taskRace = await seedTaskInDb({ db, evidenceDir, projectId, key: "v04b1-sec-race", title: "Task Dual Race", scenario: "human_ambiguity_develop", executeInitial: true });

      const rawDb = new DatabaseSync(db);
      try {
        rawDb.prepare("UPDATE v02c_decisions SET expires_at = ? WHERE task_id = ?").run("2020-01-01T00:00:00.000Z", taskExpired);
      } finally {
        rawDb.close();
      }

      server = await startWorkbenchServer({ port: 0, dbPath: db, evidenceBaseDir: evidenceDir, webDistDir: WEB_DIST_DIR, quiet: true });
      const cookie = await sessionCookie(server);
      const writeHeaders = { "Content-Type": "application/json", Cookie: cookie, Origin: server.url };

      const getPending = async (taskId: string) => {
        const res = await jsonRequest(`${server!.url}/api/tasks/${encodeURIComponent(taskId)}/review`, { headers: { Cookie: cookie } });
        assert.equal(res.status, 200);
        const review = record(record(res.json)["review"]);
        return {
          task: record(review["task"]),
          decision: (record(review["timeline"])["decisions"] as readonly Record<string, unknown>[])[0]!,
        };
      };

      const a = await getPending(taskA);
      const b = await getPending(taskB);
      const exp = await getPending(taskExpired);
      const can = await getPending(taskCancelled);
      const race = await getPending(taskRace);

      // 1. Control character note rejected with HTTP 400 validation_error.
      const badCtrlRes = await jsonRequest(
        `${server.url}/api/tasks/${encodeURIComponent(taskA)}/decisions/${encodeURIComponent(String(a.decision["decisionId"]))}`,
        { method: "POST", headers: writeHeaders, body: JSON.stringify({ option: "reuse_existing_filter_module", note: "bad\u0007control" }) },
      );
      assert.equal(badCtrlRes.status, 400);
      assert.equal(record(record(badCtrlRes.json)["error"])["code"], "validation_error");

      // 2. Overlong note (>500 chars) rejected with HTTP 400 validation_error.
      const badLenRes = await jsonRequest(
        `${server.url}/api/tasks/${encodeURIComponent(taskA)}/decisions/${encodeURIComponent(String(a.decision["decisionId"]))}`,
        { method: "POST", headers: writeHeaders, body: JSON.stringify({ option: "reuse_existing_filter_module", note: "x".repeat(501) }) },
      );
      assert.equal(badLenRes.status, 400);
      assert.equal(record(record(badLenRes.json)["error"])["code"], "validation_error");

      const expandedNote = await jsonRequest(
        `${server.url}/api/tasks/${taskA}/decisions/${String(a.decision["decisionId"])}`,
        { method: "POST", headers: writeHeaders, body: JSON.stringify({
          option: "upgrade_contract_for_cache_clearing", note: "a".repeat(492) + " token=x",
        }) },
      );
      assert.equal(expandedNote.status, 400);
      assert.equal(record(record(expandedNote.json)["error"])["code"], "validation_error");
      assert.deepEqual((await getPending(taskA)).decision, a.decision);

      // Direct orchestrator call returns decision_invalid_note.
      const noteStore = new SqliteStateStore({ dbPath: db });
      try {
        const noteOrch = new V02COrchestrator(noteStore, path.join(evidenceDir, taskA));
        const invalidNoteRes = noteOrch.decide({
          taskId: taskA,
          decisionId: String(a.decision["decisionId"]),
          option: "reuse_existing_filter_module",
          note: "bad\u0007note",
        });
        assert.equal(invalidNoteRes.accepted, false);
        assert.equal(invalidNoteRes.failureCode, "decision_invalid_note");
      } finally {
        noteStore.close();
      }

      // 3. Cross-task decision submission rejected with HTTP 403 decision_cross_task.
      const crossRes = await jsonRequest(
        `${server.url}/api/tasks/${encodeURIComponent(taskA)}/decisions/${encodeURIComponent(String(b.decision["decisionId"]))}`,
        { method: "POST", headers: writeHeaders, body: JSON.stringify({ option: "keep_url_and_memory_scope" }) },
      );
      assert.equal(crossRes.status, 403);
      assert.equal(record(record(crossRes.json)["error"])["code"], "decision_cross_task");

      // 4. Stale expectedStateVersion and expectedRequirementVersion rejected with 409.
      const staleStateRes = await jsonRequest(
        `${server.url}/api/tasks/${encodeURIComponent(taskA)}/decisions/${encodeURIComponent(String(a.decision["decisionId"]))}`,
        { method: "POST", headers: writeHeaders, body: JSON.stringify({ option: "reuse_existing_filter_module", expectedStateVersion: 999 }) },
      );
      assert.equal(staleStateRes.status, 409);
      assert.equal(record(record(staleStateRes.json)["error"])["code"], "state_version_conflict");

      const staleReqRes = await jsonRequest(
        `${server.url}/api/tasks/${encodeURIComponent(taskA)}/decisions/${encodeURIComponent(String(a.decision["decisionId"]))}`,
        { method: "POST", headers: writeHeaders, body: JSON.stringify({ option: "reuse_existing_filter_module", expectedRequirementVersion: 99 }) },
      );
      assert.equal(staleReqRes.status, 409);
      assert.equal(record(record(staleReqRes.json)["error"])["code"], "requirement_version_conflict");

      // 5. Expired decision cannot be decided and never auto-approves.
      assert.equal(record(exp.task["controls"])["canDecide"], false);
      const expRes = await jsonRequest(
        `${server.url}/api/tasks/${encodeURIComponent(taskExpired)}/decisions/${encodeURIComponent(String(exp.decision["decisionId"]))}`,
        { method: "POST", headers: writeHeaders, body: JSON.stringify({ option: "url_only" }) },
      );
      assert.equal(expRes.status, 409);
      assert.equal(record(record(expRes.json)["error"])["code"], "decision_expired");

      // 6. Cancelled task cancels pending decision and rejects late submission.
      const cancelRes = await jsonRequest(`${server.url}/api/tasks/${encodeURIComponent(taskCancelled)}/cancel`, {
        method: "POST",
        headers: writeHeaders,
        body: JSON.stringify({ expectedStateVersion: can.task["stateVersion"], reason: "取消待裁决任务" }),
      });
      assert.equal(cancelRes.status, 200);
      const postCancelDecide = await jsonRequest(
        `${server.url}/api/tasks/${encodeURIComponent(taskCancelled)}/decisions/${encodeURIComponent(String(can.decision["decisionId"]))}`,
        { method: "POST", headers: writeHeaders, body: JSON.stringify({ option: "url_only" }) },
      );
      assert.equal(postCancelDecide.status, 409);
      assert.equal(record(record(postCancelDecide.json)["error"])["code"], "decision_cancelled");

      // 7. Whitespace-only note normalizes to null.
      const wsRes = await jsonRequest(
        `${server.url}/api/tasks/${encodeURIComponent(taskA)}/decisions/${encodeURIComponent(String(a.decision["decisionId"]))}`,
        { method: "POST", headers: writeHeaders, body: JSON.stringify({ option: "reuse_existing_filter_module", note: "   \n\t  ", autoResume: false }) },
      );
      assert.equal(wsRes.status, 200);
      assert.equal(record(record(wsRes.json)["decision"])["userNote"], null);

      // 8. Dual-instance contention: two service instances race concurrent decide + resume.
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
        const raceDecisionId = String(race.decision["decisionId"]);
        const [httpRace, peerConflict, peerSame] = await Promise.all([
          jsonRequest(`${server.url}/api/tasks/${encodeURIComponent(taskRace)}/decisions/${encodeURIComponent(raceDecisionId)}`, {
            method: "POST",
            headers: writeHeaders,
            body: JSON.stringify({ option: "reuse_existing_filter_module", note: "双实例并发裁决", autoResume: true }),
          }),
          peerTaskService
            .decide(taskRace, raceDecisionId, { option: "upgrade_contract_for_cache_clearing", note: "冲突选项", autoResume: true })
            .then((ok) => ({ ok: true as const, res: ok }), (err: unknown) => ({ ok: false as const, err })),
          peerTaskService
            .decide(taskRace, raceDecisionId, { option: "reuse_existing_filter_module", note: "双实例并发裁决", autoResume: false })
            .then((ok) => ({ ok: true as const, res: ok }), (err: unknown) => ({ ok: false as const, err })),
        ]);
        const acceptedNonIdempotent =
          (httpRace.status === 200 && record(record(httpRace.json)["decision"])["idempotent"] === false ? 1 : 0) +
          (peerConflict.ok && !peerConflict.res.idempotent ? 1 : 0) +
          (peerSame.ok && !peerSame.res.idempotent ? 1 : 0);
        assert.equal(acceptedNonIdempotent, 1, "exactly one dual-instance caller may apply the decision");
        if (!peerConflict.ok) {
          assert.ok(peerConflict.err instanceof WorkbenchTaskError);
          assert.equal(peerConflict.err.statusCode, 409);
        }
        await Promise.all([peerTaskService.waitForIdle(), server.tasks.waitForIdle()]);
        const settledRace = await waitForHttpTaskSettled(server.url, cookie, taskRace, ["ready_for_delivery"]);
        assert.equal(settledRace["status"], "ready_for_delivery");
        assert.equal(record(settledRace["result"])["fixtureDeliveryEligible"], true);
        assert.equal(peerStateStore.listV02CDecisions(taskRace).length, 1);
      } finally {
        await peerTaskService.close();
        peerStateStore.close();
        peerRoleStore.close();
        peerProjectStore.close();
      }

      await server.close();
      server = undefined;

      // 9. Orchestrator-level isolation, unconfirmed exit, and tampered evidence guards on pauseAttemptForDecision.
      const runIsolatedGuardTest = async (mode: "isolation" | "unconfirmed_exit" | "tampered_design") => {
        const subTmp = await mkdtemp(path.join(tmp, `guard-${mode}-`));
        const subDb = path.join(subTmp, "state.sqlite");
        const subEvDir = path.join(subTmp, "evidence");
        const initRes = await runV02CFourRoleTask({
          evidenceBaseDir: subEvDir,
          evidenceBaseDirExplicit: true,
          stateDbPath: subDb,
          scenario: "normal",
          maxStagesToExecute: 2,
        });
        assert.equal(initRes.paused, true);
        const store = new SqliteStateStore({ dbPath: subDb });
        try {
          const orch = new V02COrchestrator(store, subEvDir);
          const taskRec = store.getTask(initRes.taskId)!;
          const lease = orch.acquireWorkspaceLease({ workspaceKey: taskRec.workspaceKey, taskId: initRes.taskId });
          assert.equal(lease.acquired, true);
          if (!lease.acquired) return;
          const devNode = store.listNodes(initRes.taskId).find((n) => n.nodeType === "develop" && n.status === "ready");
          assert.ok(devNode);
          const started = orch.startAttempt({
            taskId: initRes.taskId,
            nodeId: devNode.nodeId,
            executorKind: "mock",
            executionMode: "mock",
            workspaceLeaseToken: lease.lease.leaseToken,
          });
          assert.equal(started.started, true);
          if (!started.started) return;
          const evidences = store.listEvidences(initRes.taskId);
          const testPlanEv = evidences.find((ev) => ev.evidenceType === "test_plan")!;
          const designEv = evidences.find((ev) => ev.evidenceType === "design_report")!;
          if (mode === "tampered_design") {
            await writeFile(path.join(subEvDir, designEv.filePath), "{\"tampered\":true}\n", "utf8");
          }
          const action = orch.pauseAttemptForDecision({
            node: started.node,
            attempt: started.attempt,
            elapsedMs: 10,
            exitConfirmed: mode !== "unconfirmed_exit",
            issueKey: `guard:${mode}`,
            question: "测试阻断问题",
            description: "测试阻断描述",
            options: [{ option: "keep", label: "保持", impact: "无", recommended: true }],
            recommendedOption: "keep",
            evidenceRefs: mode === "isolation" ? [testPlanEv.evidenceId] : [designEv.evidenceId],
          });
          assert.equal(action.kind, "stopped");
          if (mode === "isolation") assert.equal(action.failureCode, "developer_isolation_violation");
          if (mode === "unconfirmed_exit") assert.equal(action.failureCode, "exit_unconfirmed");
          if (mode === "tampered_design") assert.equal(action.failureCode, "evidence_digest_mismatch");
          const taskAfter = store.getTask(initRes.taskId)!;
          assert.equal(taskAfter.status, "needs_inspection");
          assert.equal(store.listV02CDecisions(initRes.taskId).length, 0);
        } finally {
          store.close();
        }
      };
      await runIsolatedGuardTest("isolation");
      await runIsolatedGuardTest("unconfirmed_exit");
      await runIsolatedGuardTest("tampered_design");

      // 10. Crash right before decision pause commit -> rolls back -> needs_inspection on restart; clean restart preserves waiting_decision.
      const crashTaskId = await seedTaskInDb({
        db,
        evidenceDir,
        projectId,
        key: "v04b1-crash-before-decision",
        title: "V04-B1 crash before decision commit",
        scenario: "human_ambiguity_test_plan",
        executeInitial: false,
      });
      w1 = await spawnWorkbenchWorker({
        dbPath: db,
        evidenceBaseDir: evidenceDir,
        crashMode: "before_decision_commit",
        targetStage: "test_plan",
      });
      const cookie1 = await fetchSessionCookieFromUrl(w1.url);
      const task1Res = await jsonRequest(`${w1.url}/api/tasks/${encodeURIComponent(crashTaskId)}`, { headers: { Cookie: cookie1 } });
      const stateVer1 = record(record(task1Res.json)["task"])["stateVersion"];
      await jsonRequest(`${w1.url}/api/tasks/${encodeURIComponent(crashTaskId)}/resume`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie1, Origin: w1.url },
        body: JSON.stringify({ expectedStateVersion: stateVer1 }),
      });
      assert.equal((await w1.exitPromise).signal, "SIGKILL");
      w1 = undefined;

      w2 = await spawnWorkbenchWorker({ dbPath: db, evidenceBaseDir: evidenceDir, crashMode: "none" });
      const crashedEntry = w2.startupReconciliation.entries.find((e) => e.taskId === crashTaskId);
      assert.equal(crashedEntry?.status, "needs_inspection");
      const cookie2 = await fetchSessionCookieFromUrl(w2.url);
      const crashedReviewRes = await jsonRequest(`${w2.url}/api/tasks/${encodeURIComponent(crashTaskId)}/review`, { headers: { Cookie: cookie2 } });
      assert.equal(crashedReviewRes.status, 200);
      const crashedReview = record(record(crashedReviewRes.json)["review"]);
      assert.equal(record(crashedReview["task"])["status"], "needs_inspection");
      assert.equal(record(record(crashedReview["task"])["controls"])["canResume"], false);
      assert.equal(record(record(crashedReview["task"])["controls"])["canDecide"], false);
      assert.equal((record(crashedReview["timeline"])["decisions"] as readonly unknown[]).length, 0);

      const waitTaskId = await seedTaskInDb({
        db,
        evidenceDir,
        projectId,
        key: "v04b1-wait-restart",
        title: "V04-B1 restart while waiting_decision",
        scenario: "human_ambiguity_develop",
        executeInitial: true,
      });
      await stopWorkerGracefully(w2);
      w2 = undefined;

      w3 = await spawnWorkbenchWorker({ dbPath: db, evidenceBaseDir: evidenceDir, crashMode: "none" });
      const waitEntry = w3.startupReconciliation.entries.find((e) => e.taskId === waitTaskId);
      assert.equal(waitEntry?.outcome, "waiting_decision");
      const cookie3 = await fetchSessionCookieFromUrl(w3.url);
      const waitReviewRes = await jsonRequest(`${w3.url}/api/tasks/${encodeURIComponent(waitTaskId)}/review`, { headers: { Cookie: cookie3 } });
      const waitPending = (record(record(record(waitReviewRes.json)["review"])["timeline"])["decisions"] as readonly Record<string, unknown>[])[0]!;
      assert.equal(waitPending["sourceRole"], "developer");
      assert.equal(waitPending["stageType"], "develop");
      const decideAndResume = await jsonRequest(
        `${w3.url}/api/tasks/${encodeURIComponent(waitTaskId)}/decisions/${encodeURIComponent(String(waitPending["decisionId"]))}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: cookie3, Origin: w3.url },
          body: JSON.stringify({ option: "reuse_existing_filter_module", note: "重启后人工确认继续开发", autoResume: true }),
        },
      );
      assert.equal(decideAndResume.status, 200);
      const completed = await waitForHttpTaskSettled(w3.url, cookie3, waitTaskId, ["ready_for_delivery", "blocked", "failed", "needs_inspection"]);
      assert.equal(completed["status"], "ready_for_delivery");
      assert.equal(record(completed["result"])["fixtureDeliveryEligible"], true);

      // 11. Additive pre-V04-B1 SQLite migration + readOnly inspection.
      const legacyDb = path.join(tmp, "legacy.sqlite");
      const initStore = new SqliteStateStore({ dbPath: legacyDb });
      const legacyOrch = new V02COrchestrator(initStore, path.join(tmp, "legacy-ev"));
      const legacyCreated = legacyOrch.createTask({
        taskId: "task-legacy-dec",
        workspaceKey: "legacy-ws",
        baselineRef: "base-sha",
        rawRequirement: "legacy req",
        configSnapshot: {},
        evidenceDir: path.join(tmp, "legacy-ev"),
        limits: V02C_LIMIT_DEFAULTS,
      });
      initStore.close();
      const rawLegacy = new DatabaseSync(legacyDb);
      try {
        rawLegacy.exec(`
          DROP TABLE v02c_decisions;
          CREATE TABLE v02c_decisions (
            decision_id TEXT PRIMARY KEY,
            task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE RESTRICT,
            issue_key TEXT NOT NULL,
            node_id TEXT,
            attempt_id TEXT,
            requirement_version INTEGER NOT NULL,
            candidate_id TEXT,
            status TEXT NOT NULL,
            question TEXT NOT NULL,
            description TEXT NOT NULL,
            options_json TEXT NOT NULL,
            recommended_option TEXT NOT NULL,
            evidence_refs_json TEXT NOT NULL DEFAULT '[]',
            created_at TEXT NOT NULL,
            expires_at TEXT NOT NULL,
            resolved_at TEXT,
            chosen_option TEXT,
            final_decision_summary TEXT,
            resulting_requirement_version INTEGER,
            status_reason TEXT
          );
        `);
        rawLegacy.prepare(`
          INSERT INTO v02c_decisions (
            decision_id, task_id, issue_key, requirement_version, status,
            question, description, options_json, recommended_option, evidence_refs_json,
            created_at, expires_at
          ) VALUES (?, ?, ?, 1, 'pending', ?, ?, ?, 'opt1', '[]', ?, ?)
        `).run(
          "dec-legacy-1",
          legacyCreated.task.taskId,
          "legacy:issue",
          "legacy question",
          "legacy desc",
          JSON.stringify([{ option: "opt1", label: "Opt 1", impact: "none", recommended: true }]),
          "2026-01-01T00:00:00.000Z",
          "2099-01-01T00:00:00.000Z",
        );
      } finally {
        rawLegacy.close();
      }
      const ro = new SqliteStateStore({ dbPath: legacyDb, readOnly: true });
      try {
        const legacy = ro.getV02CDecision("dec-legacy-1");
        assert.ok(legacy);
        assert.equal(legacy.sourceRole, null);
        assert.equal(legacy.stageType, null);
        assert.equal(legacy.round, null);
        assert.equal(legacy.userNote, null);
      } finally {
        ro.close();
      }
      const rw = new SqliteStateStore({ dbPath: legacyDb });
      try {
        assert.equal(rw.getV02CDecision("dec-legacy-1")?.sourceRole, null);
        const inserted = rw.insertV02CDecision({
          decisionId: "dec-new-2",
          taskId: legacyCreated.task.taskId,
          issueKey: "new:issue",
          sourceRole: "tester",
          stageType: "test_plan",
          round: 1,
          requirementVersion: 1,
          question: "new q",
          description: "new d",
          options: [{ option: "keep", label: "Keep", impact: "same", recommended: true }],
          recommendedOption: "keep",
          evidenceRefs: [],
          createdAt: "2026-01-02T00:00:00.000Z",
          expiresAt: "2099-01-02T00:00:00.000Z",
        });
        assert.equal(inserted.sourceRole, "tester");
        assert.equal(inserted.stageType, "test_plan");
        assert.equal(inserted.round, 1);
      } finally {
        rw.close();
      }
    } finally {
      if (w1 !== undefined) await stopWorkerGracefully(w1);
      if (w2 !== undefined) await stopWorkerGracefully(w2);
      if (w3 !== undefined) await stopWorkerGracefully(w3);
      await server?.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("renders four-role decision UI at 1440px and 390px with keyboard accessibility, note redaction, expired disabled state, and zero console errors", { timeout: 60_000 }, async (t) => {
    const browser = await launchBrowser(t);
    if (browser === null) return;
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04b1-ui-"));
    const db = path.join(tmp, "workbench.sqlite");
    const evidenceDir = path.join(tmp, "tasks");
    let server: WorkbenchServerHandle | undefined;
    let context: BrowserContext | null = null;
    try {
      const repoDir = await createSimpleRepo(path.join(tmp, "repo"), "v04b1-ui");
      const { projectId } = await bootstrapProjectAndTemplate({ db, repoDir, name: "V04B1-UI" });
      const devTaskId = await seedTaskInDb({
        db,
        evidenceDir,
        projectId,
        key: "v04b1-ui-dev",
        title: "V04-B1 开发裁决 UI 验证",
        scenario: "human_ambiguity_develop",
        executeInitial: true,
      });
      const expiredTaskId = await seedTaskInDb({
        db,
        evidenceDir,
        projectId,
        key: "v04b1-ui-expired",
        title: "V04-B1 过期裁决禁用验证",
        scenario: "human_ambiguity_test_plan",
        executeInitial: true,
      });
      const rawDb = new DatabaseSync(db);
      try {
        rawDb.prepare("UPDATE v02c_decisions SET expires_at = ? WHERE task_id = ?").run("2020-01-01T00:00:00.000Z", expiredTaskId);
      } finally {
        rawDb.close();
      }

      server = await startWorkbenchServer({ port: 0, dbPath: db, evidenceBaseDir: evidenceDir, webDistDir: WEB_DIST_DIR, quiet: true });
      context = await browser.newContext({ viewport: { width: 1440, height: 980 }, locale: "zh-CN" });
      const page = await context.newPage();
      page.setDefaultTimeout(15_000);
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });
      page.on("pageerror", (err) => pageErrors.push(err.message));

      await page.goto(`${server.url}/?task=${encodeURIComponent(devTaskId)}`, { waitUntil: "domcontentloaded" });
      await page.getByTestId("pending-decision-card").waitFor();
      const noDesktopOverflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
      assert.equal(noDesktopOverflow, true, "1440px desktop viewport must not horizontally overflow");
      assert.match(await page.getByTestId("decision-source-role").innerText(), /开发角色（Developer）|Developer/);
      assert.match(await page.getByTestId("decision-source-stage").innerText(), /开发实现/);
      assert.match(await page.getByTestId("decision-option-reuse_existing_filter_module").innerText(), /需求不变/);
      assert.match(await page.getByTestId("decision-option-upgrade_contract_for_cache_clearing").innerText(), /变更需求版本/);

      // Keyboard accessibility: focus option radio, type into note textarea, and submit via Enter on focused button.
      const keepRadio = page.getByTestId("decision-option-reuse_existing_filter_module").locator("input[type='radio']");
      await keepRadio.focus();
      await page.keyboard.press("Space");
      assert.equal(await keepRadio.isChecked(), true);

      const noteInput = page.getByTestId("decision-note-input");
      await noteInput.focus();
      await page.keyboard.type("UI 键盘确认最小改动，不读取 Bearer sk-v04b1-ui-secret-9999888877776666");
      const submitResumeBtn = page.getByTestId("submit-and-resume-decision-btn");
      await submitResumeBtn.focus();
      await page.keyboard.press("Enter");
      await page.getByTestId("control-action-feedback").waitFor();

      await page.getByTestId("decision-history-note").first().waitFor({ timeout: 20_000 });
      await page.waitForFunction(
        () => document.body.innerText.includes("已裁决") && document.body.innerText.includes("✓ 离线可交付"),
        undefined,
        { timeout: 20_000 },
      );
      const historyNote = await page.getByTestId("decision-history-note").first().innerText();
      assert.ok(historyNote.includes("[REDACTED]"), `expected redacted history note, got: ${historyNote}`);
      assert.ok(!historyNote.includes("sk-v04b1-ui-secret"));

      // Check expired decision task disables submission and shows expired alert.
      await page.goto(`${server.url}/?task=${encodeURIComponent(expiredTaskId)}`, { waitUntil: "domcontentloaded" });
      await page.getByTestId("expired-decision-alert").waitFor();
      assert.equal(await page.getByTestId("submit-decision-btn").count(), 0);

      // Narrow 390x844 mobile viewport check on both expired and completed decision views.
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(200);
      const noMobileOverflowExpired = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
      assert.equal(noMobileOverflowExpired, true, "390px viewport on expired decision must not horizontally overflow");

      await page.goto(`${server.url}/?task=${encodeURIComponent(devTaskId)}`, { waitUntil: "domcontentloaded" });
      await page.getByTestId("decision-history-note").first().waitFor({ timeout: 15_000 });
      await page.waitForTimeout(200);
      const noMobileOverflowHistory = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
      assert.equal(noMobileOverflowHistory, true, "390px viewport on decision history must not horizontally overflow");

      assert.deepEqual(consoleErrors, []);
      assert.deepEqual(pageErrors, []);
    } finally {
      await context?.close();
      await browser.close();
      await server?.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
