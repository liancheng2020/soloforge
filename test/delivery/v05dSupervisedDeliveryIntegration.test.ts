import assert from "node:assert/strict";
import { appendFile, chmod, copyFile, mkdir, mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type {
  DeliveryExecuteRequest, DeliveryExecuteResponse, DeliveryPreviewView, DeliveryReconcileResponse,
} from "../../shared/contracts/delivery.js";
import type { TaskPreview, TaskView, WorkbenchCapabilitiesView } from "../../shared/contracts/task.js";
import type { TaskReviewBundle } from "../../shared/contracts/review.js";
import {
  computeNetworkRemoteFingerprint, hasPlaintextCredentialInRemoteUrl, inspectGitRemote,
  validateAllowedRemoteFingerprints, validateDeliveryCredentialRef, withGitCredentialEnv,
} from "../../src/delivery/index.js";
import { SqliteStateStore } from "../../src/storage/stateStore.js";
import { localBareFingerprint } from "../../src/delivery/localBareRemote.js";
import { loadV02RealRoleProfiles } from "../../src/orchestration/realExecution.js";
import type { ExternalOptions } from "../../src/roles/executor.js";
import { executeProcess } from "../../src/adapters/processExecutor.js";
import type { ProjectProfileOfflineRoleProvider } from "../../src/verification/projectProfileVerifier.js";
import { LocalMockNotificationAdapter } from "../../src/notifications/index.js";
import { RoleConfigService, type ProjectConfigurationContext } from "../../src/config/roleConfigService.js";
import { RoleConfigStore } from "../../src/config/roleConfigStore.js";
import type { ConnectionView, RoleConfig } from "../../src/config/roleConfigTypes.js";
import { parseWorkbenchCliArgs, ProjectService, startWorkbenchServer, WorkbenchStore } from "../../src/workbench/server.js";
import { validWorkbenchResponse } from "../../web/src/workbenchResponses.js";
import { captureRepoState, listBareRemoteBranches } from "../helpers/v05aDeliveryFixture.js";
import { connectionFactory, git } from "../helpers/workbenchFixture.js";

const TEST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..");
const WEB_DIST_DIR = path.join(REPO_ROOT, "web", "dist");
const connPayload = connectionFactory("V05D_SUPERVISED", "V05D Supervised Gateway");

interface V05DWorkspace {
  readonly rootDir: string;
  readonly dbPath: string;
  readonly evidenceBaseDir: string;
  readonly bareRemoteDir: string;
  readonly userRepoDir: string;
  readonly projectId: string;
  readonly baselineSha: string;
  cleanup(): Promise<void>;
}

const pythonChecks = [
  "import unittest",
  "from pathlib import Path",
  "class Greeting(unittest.TestCase):",
  "    def test_greet(self):",
  "        self.assertIn('export function greet', Path('src/greeting.mjs').read_text())",
  "",
].join("\n");

async function createV05DWorkspace(options?: {
  readonly withDirtyUserRepo?: boolean;
  readonly projectName?: string;
  readonly remoteUrlOverride?: string;
  readonly skipTestCommand?: boolean;
  readonly testChanges?: "node" | "node-glob" | "unittest";
}): Promise<V05DWorkspace> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "sf-v05d-"));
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
  git(userRepoDir, "config", "user.email", "v05d@example.invalid");
  git(userRepoDir, "config", "user.name", "SoloForge V05D");

  await writeFile(path.join(userRepoDir, "README.md"), "# V05D Demo Repo\n\nBaseline README.\n", "utf8");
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
      "test('greets non-empty name', () => {",
      "  assert.equal(greet('SoloForge'), 'Hello, SoloForge');",
      "});",
      "",
    ].join("\n"),
    "utf8",
  );
  if (options?.testChanges === "node-glob") {
    await mkdir(path.join(userRepoDir, "checks"));
    for (const file of ["greeting.mjs", "other.mjs"]) {
      await copyFile(path.join(userRepoDir, "test/greeting.test.mjs"), path.join(userRepoDir, "checks", file));
    }
    git(userRepoDir, "add", "checks");
  } else if (options?.testChanges === "unittest") {
    await mkdir(path.join(userRepoDir, "checks"));
    await writeFile(path.join(userRepoDir, "checks/testGreeting.py"), pythonChecks);
    await writeFile(path.join(userRepoDir, "checks/testOther.py"), pythonChecks);
    git(userRepoDir, "add", "checks");
  }
  git(userRepoDir, "add", "README.md", "src/greeting.mjs", "test/greeting.test.mjs");
  git(userRepoDir, "commit", "-m", "init: baseline greeting module and unit test");
  git(userRepoDir, "remote", "add", "origin", options?.remoteUrlOverride ?? bareRemoteDir);
  if (!options?.remoteUrlOverride) {
    git(userRepoDir, "push", "-u", "origin", "main");
  }
  const baselineSha = git(userRepoDir, "rev-parse", "HEAD");

  if (options?.withDirtyUserRepo) {
    await writeFile(path.join(userRepoDir, "README.md"), "# V05D Demo Repo\n\nUser local unstaged note.\n", "utf8");
    await writeFile(path.join(userRepoDir, "local-draft.txt"), "untracked draft\n", "utf8");
  }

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
      name: options?.projectName ?? "V05D 受控交付演练项目",
      allowedPaths: options?.testChanges ? ["src/", "test/", "checks/"] : ["src/"],
      commands: {
        typecheck: null,
        test: options?.skipTestCommand ? null : {
          node: "node --test test/greeting.test.mjs",
          "node-glob": "node --test --test-reporter=tap checks/./*.mjs",
          unittest: "python3 -B -m unittest discover -s checks",
        }[options?.testChanges ?? "node"],
        build: null,
      },
    });
    projectId = project.id;
    const designerConn = roleConfigService.createConnection(connPayload("V05D Designer", "openai"));
    const developerConn = roleConfigService.createConnection(connPayload("V05D Developer", "gateway"));
    const testerConn = roleConfigService.createConnection(connPayload("V05D Tester", "deepseek"));
    const reviewerConn = roleConfigService.createConnection(connPayload("V05D Reviewer", "openai"));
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
      name: "V05D 四角色独立模板",
      independencePolicy: "independent_session",
      roles: {
        designer: roleOf("codex_cli", designerConn, "gpt-5.4", "gpt", "plan", ["Read"]),
        developer: roleOf("claude_code_cli", developerConn, "claude-sonnet-4-6", "claude", "acceptEdits", ["Read", "Edit"]),
        tester: roleOf("codex_cli", testerConn, "deepseek-reasoner", "deepseek", "plan", ["Read"]),
        reviewer: roleOf("codex_cli", reviewerConn, "gpt-5.4", "gpt", "plan", ["Read"]),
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
    baselineSha,
    cleanup: async () => {
      await rm(rootDir, { recursive: true, force: true });
    },
  };
}

function createGreetingRoleProvider() {
  return {
    design: () => ({
      requirementSummary: "为 greet() 补齐空输入回退默认值 'world' 并保留非空输入行为。",
      acceptanceCriteria: [
        {
          id: "AC-1",
          description: "greet('SoloForge') 返回 'Hello, SoloForge'",
          verificationMethod: "独立程序化验证用例 + 项目内置 test 命令",
        },
        {
          id: "AC-2",
          description: "greet('') 或空白字符串安全回退为 'Hello, world'",
          verificationMethod: "独立程序化验证用例验证空字符串与纯空格输入",
        },
      ],
    }),
    plan: () => ({
      scenarios: ["non-empty-name", "blank-input-fallback"],
      expectedCases: [
        {
          caseId: "CASE-AC1",
          criterionId: "AC-1",
          title: "非空名称保持问候输出",
          expectedBehavior: "greet('SoloForge') === 'Hello, SoloForge'",
        },
        {
          caseId: "CASE-AC2",
          criterionId: "AC-2",
          title: "空白输入安全回退 world",
          expectedBehavior: "greet('') === 'Hello, world' && greet('   ') === 'Hello, world'",
        },
      ],
      casesScriptSource: [
        "import path from 'node:path';",
        "import { pathToFileURL } from 'node:url';",
        "const ws = process.env.SOLOFORGE_CLEAN_REPO_DIR;",
        "const mod = await import(pathToFileURL(path.join(ws, 'src', 'greeting.mjs')).href);",
        "const r1 = mod.greet('SoloForge');",
        "const r2a = mod.greet('');",
        "const r2b = mod.greet('   ');",
        "const cases = [",
        "  { caseId: 'CASE-AC1', criterionId: 'AC-1', name: '非空名称保持问候输出', passed: r1 === 'Hello, SoloForge', minimalRepro: 'greet(\"SoloForge\")', expected: 'Hello, SoloForge', actual: String(r1), message: null },",
        "  { caseId: 'CASE-AC2', criterionId: 'AC-2', name: '空白输入安全回退 world', passed: r2a === 'Hello, world' && r2b === 'Hello, world', minimalRepro: 'greet(\"   \")', expected: { fallback: 'Hello, world' }, actual: { empty: r2a, whitespace: r2b }, message: null },",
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
    review: ({ verificationReport, profileEvidence }) => ({
      disposition: "approve",
      criteriaResults: [
        { id: "AC-1", status: "pass", evidence: "已核对非空输入保留原问候语。" },
        { id: "AC-2", status: "pass", evidence: "已核对空白输入回退为 world。" },
      ],
      summary: `独立审查通过：程序验证 ${String(verificationReport.cases.length)} 项用例与项目命令均通过，候选树 ${profileEvidence.verifiedCandidateTreeSha ?? "unknown"} 完整一致。`,
      suggestedCommitMessage: "feat(v05d): 为问候函数补齐空白输入回退逻辑",
    }),
  } satisfies ProjectProfileOfflineRoleProvider;
}

async function cliProfiles(root: string) {
  const profiles = await loadV02RealRoleProfiles({
    designer: "docs/examples/v02-real-designer-codex-openai.example.json",
    tester: "docs/examples/v02-real-tester-codex-deepseek.example.json",
    developer: "docs/examples/v02-real-developer-claude-gateway.example.json",
    reviewer: "docs/examples/v02-real-reviewer-codex-openai.example.json",
  });
  const models = { designer: "gpt-5.4", tester: "deepseek-reasoner", developer: "claude-sonnet-4-6", reviewer: "gpt-5.4" };
  const args = ["--allow-real-execution"];
  for (const role of ["designer", "tester", "developer", "reviewer"] as const) {
    const profile = profiles[role];
    const file = path.join(root, role + ".json");
    await writeFile(file, JSON.stringify({
      ...profile, policy: { ...profile.policy, allowRealExecution: true, allowSendRepoContent: true },
      model: { ...profile.model, requestedModel: models[role], strictModelVerification: false,
        expectedModelFamily: role === "developer" ? "claude" : profile.model.expectedModelFamily },
    }));
    args.push("--" + role + "-config", file);
  }
  return args;
}

async function fakeExternal(ws: V05DWorkspace, profiles: ExternalOptions["profiles"]): Promise<ExternalOptions> {
  const home = async (role: string) => {
    const dir = path.join(ws.rootDir, role);
    await mkdir(dir, { mode: 0o700 });
    await writeFile(path.join(dir, ".fake-logged-in"), "ok");
    return dir;
  };
  const fake = createGreetingRoleProvider();
  const design = fake.design();
  const codex = (data: unknown) => ({ fakeCliInvocation: {
    executable: process.execPath, prefixArgs: [path.resolve("dist/test/fakeCodexCli.js")],
    extraEnv: { FAKE_V02_JSON: JSON.stringify(data) },
  } });
  return {
    authorized: true, profiles,
    envSources: {
      designer: { SOLOFORGE_V02_DESIGNER_CODEX_HOME: await home("d") },
      reviewer: { SOLOFORGE_V02_REVIEWER_CODEX_HOME: await home("r") },
      tester: { DEEPSEEK_API_KEY: "synthetic-test-key-for-sf" },
      developer: { SOLOFORGE_V02_DEVELOPER_AUTH_TOKEN: "synthetic-only-token",
        SOLOFORGE_V02_DEVELOPER_BASE_URL: "https://gateway.invalid/anthropic" },
    },
    testHooks: {
      designer: codex({ summary: design.requirementSummary, criteria: design.acceptanceCriteria }),
      tester: codex(fake.plan()),
      developer: { fakeCliInvocation: { executable: process.execPath,
        prefixArgs: [path.resolve("dist/test/fakeClaudeCli.js")], extraEnv: { FAKE_CLAUDE_MODE: "v05d-greeting" } } },
      reviewer: codex({ summary: "独立审查通过", verdict: "approve", criteria: [
        { id: "AC-1", status: "pass", evidence: "checked nonempty name" },
        { id: "AC-2", status: "pass", evidence: "checked blank fallback" },
      ] }),
    },
  };
}

async function bootstrapSession(baseUrl: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/session/bootstrap`);
  assert.equal(res.status, 200);
  const cookie = res.headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie, "Expected session cookie from /api/session/bootstrap");
  return cookie;
}

async function apiJson(
  baseUrl: string,
  pathname: string,
  options?: {
    readonly method?: string;
    readonly cookie?: string;
    readonly idempotencyKey?: string;
    readonly body?: unknown;
  },
): Promise<{ readonly status: number; readonly json: Record<string, unknown>; readonly errorCode: string | undefined }> {
  const method = options?.method ?? "GET";
  const headers: Record<string, string> = {};
  if (options?.cookie) headers["Cookie"] = options.cookie;
  if (method !== "GET" && method !== "HEAD") {
    headers["Origin"] = baseUrl;
    headers["Content-Type"] = "application/json";
  }
  if (options?.idempotencyKey) headers["Idempotency-Key"] = options.idempotencyKey;
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    ...(options?.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const json = (await res.json()) as Record<string, unknown>;
  const errObj = json["error"];
  const errorCode =
    typeof errObj === "object" && errObj !== null && typeof (errObj as Record<string, unknown>)["code"] === "string"
      ? ((errObj as Record<string, unknown>)["code"] as string)
      : typeof json["code"] === "string"
        ? (json["code"] as string)
        : undefined;
  return { status: res.status, json, errorCode };
}

async function waitForTaskStatus(
  baseUrl: string,
  cookie: string,
  taskId: string,
  targetStatuses: readonly string[],
  timeoutMs = 30_000,
): Promise<TaskView> {
  const deadline = Date.now() + timeoutMs;
  let latest: TaskView | null = null;
  while (Date.now() < deadline) {
    const res = await apiJson(baseUrl, `/api/tasks/${encodeURIComponent(taskId)}`, { cookie });
    assert.equal(res.status, 200);
    assert.equal(validWorkbenchResponse(`/api/tasks/${taskId}`, "GET", res.json), true);
    latest = res.json["task"] as TaskView;
    if (targetStatuses.includes(latest.status) && !latest.recovery.inFlight) {
      return latest;
    }
    if (
      !latest.recovery.inFlight &&
      (latest.status === "failed" || latest.status === "blocked" || latest.status === "needs_inspection") &&
      !targetStatuses.includes(latest.status)
    ) {
      throw new Error(
        `Task ${taskId} ended in unexpected status=${latest.status} failureCode=${String(latest.failureCode)} reason=${String(latest.statusReason)}`,
      );
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for task ${taskId} to reach ${targetStatuses.join("/")}; last=${latest?.status}`);
}

async function previewAndCreateTask(
  baseUrl: string,
  cookie: string,
  input: {
    readonly projectId: string;
    readonly title: string;
    readonly requirement: string;
    readonly executionMode: "offline_mock_fixture" | "supervised_delivery";
    readonly idempotencyKey: string;
  },
): Promise<{ readonly preview: TaskPreview; readonly task: TaskView }> {
  const previewReq = {
    projectId: input.projectId,
    title: input.title,
    requirement: input.requirement,
    constraints: null,
    executionMode: input.executionMode,
    budgets: { acceptCountAndTimeLimits: true },
  };
  const previewRes = await apiJson(baseUrl, "/api/tasks/preview", {
    method: "POST",
    cookie,
    body: previewReq,
  });
  assert.equal(previewRes.status, 200);
  assert.equal(validWorkbenchResponse("/api/tasks/preview", "POST", previewRes.json), true);
  const preview = previewRes.json["preview"] as TaskPreview;
  assert.equal(preview.checks.canCreate, true, `Expected canCreate=true, blockers=${preview.checks.blockers.join("; ")}`);

  const createRes = await apiJson(baseUrl, "/api/tasks", {
    method: "POST",
    cookie,
    idempotencyKey: input.idempotencyKey,
    body: {
      ...previewReq,
      projectConfigVersion: preview.project.configVersion,
      projectHeadSha: preview.project.headSha,
      repositoryIdentity: preview.project.repositoryIdentity,
      expectedPreviewDigest: preview.previewDigest,
    },
  });
  assert.equal(createRes.status, 201);
  assert.equal(validWorkbenchResponse("/api/tasks", "POST", createRes.json), true);
  return { preview, task: createRes.json["task"] as TaskView };
}

function buildExecuteBody(
  preview: DeliveryPreviewView,
  targetBranch: string,
  commitMessage: string,
): DeliveryExecuteRequest {
  return {
    humanConfirmed: true,
    expectedSnapshotDigest: preview.snapshotDigest,
    expectedRequirementVersion: preview.candidate.requirementVersion,
    expectedCandidateId: preview.candidate.candidateId ?? "cand-missing",
    expectedCandidateDigest: preview.candidate.candidateDigest ?? "0".repeat(64),
    expectedCandidateTreeSha: preview.candidate.candidateTreeSha ?? "0".repeat(40),
    expectedEvidenceFingerprint: preview.candidate.evidenceFingerprint ?? "0".repeat(64),
    expectedBaselineSha: preview.repository.baselineSha ?? "0".repeat(40),
    expectedRemoteName: preview.repository.remoteName,
    expectedRemoteFingerprint: preview.repository.remoteFingerprint ?? "0".repeat(64),
    targetBranch,
    commitMessage,
  };
}

describe("V05-D Workbench Supervised Delivery Closed Loop Integration", () => {
  it("T1: keeps supervised_delivery OFF by default and forbids frontend/API self-authorization", async () => {
    const ws = await createV05DWorkspace();
    const server = await startWorkbenchServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ws.dbPath,
      evidenceBaseDir: ws.evidenceBaseDir,
      webDistDir: WEB_DIST_DIR,
      quiet: true,
      notifications: { adapter: new LocalMockNotificationAdapter({ recordHistory: false }) },
    });
    try {
      const cookie = await bootstrapSession(server.url);
      const capRes = await apiJson(server.url, "/api/workbench/capabilities", { cookie });
      assert.equal(capRes.status, 200);
      assert.equal(validWorkbenchResponse("/api/workbench/capabilities", "GET", capRes.json), true);
      const cap = capRes.json["capabilities"] as WorkbenchCapabilitiesView;
      assert.equal(cap.supervisedDelivery.enabled, false);
      assert.equal(cap.supervisedDelivery.deliveryPolicyMode, "disabled");
      assert.deepEqual(cap.supervisedDelivery.allowedProjectIds, []);

      const previewRes = await apiJson(server.url, "/api/tasks/preview", {
        method: "POST",
        cookie,
        body: {
          projectId: ws.projectId,
          title: "未授权受控任务",
          requirement: "尝试未授权开启受控交付",
          constraints: null,
          executionMode: "supervised_delivery",
          budgets: { acceptCountAndTimeLimits: true },
        },
      });
      assert.equal(previewRes.status, 200);
      assert.equal(validWorkbenchResponse("/api/tasks/preview", "POST", previewRes.json), true);
      const preview = previewRes.json["preview"] as TaskPreview;
      assert.equal(preview.checks.canCreate, false);
      assert.equal(preview.execution.realDeliveryAuthorized, false);
      assert.ok(preview.checks.blockers.some((b) => b.includes("supervised_delivery_not_authorized")));
      assert.ok(preview.checks.blockers.some((b) => b.includes("delivery_policy_disabled")));

      const createRes = await apiJson(server.url, "/api/tasks", {
        method: "POST",
        cookie,
        idempotencyKey: "v05d-t1-unauth-create",
        body: {
          projectId: ws.projectId,
          title: "未授权受控任务",
          requirement: "尝试未授权开启受控交付",
          constraints: null,
          executionMode: "supervised_delivery",
          budgets: { acceptCountAndTimeLimits: true },
          projectConfigVersion: preview.project.configVersion,
          projectHeadSha: preview.project.headSha,
          repositoryIdentity: preview.project.repositoryIdentity,
          expectedPreviewDigest: preview.previewDigest,
        },
      });
      assert.equal(createRes.status, 403);
      assert.equal(createRes.errorCode, "supervised_delivery_not_authorized");

      // Forged self-authorization or credential fields in request body MUST be rejected.
      const forgedRes = await apiJson(server.url, "/api/tasks/preview", {
        method: "POST",
        cookie,
        body: {
          projectId: ws.projectId,
          title: "伪造授权字段",
          requirement: "尝试客户端自授权限",
          executionMode: "supervised_delivery",
          authorizeRealDelivery: true,
        },
      });
      assert.equal(forgedRes.status, 400);
      assert.equal(forgedRes.errorCode, "validation_error");

      const forgedTokenRes = await apiJson(server.url, "/api/tasks/preview", {
        method: "POST",
        cookie,
        body: {
          projectId: ws.projectId,
          title: "伪造凭据字段",
          requirement: "尝试传入明文 token",
          executionMode: "supervised_delivery",
          token: "ghp_forged_secret_123456",
        },
      });
      assert.equal(forgedTokenRes.status, 400);
      assert.equal(forgedTokenRes.errorCode, "validation_error");
    } finally {
      await server.close();
      await ws.cleanup();
    }
  });

  it("T2: validates CLI flags, remote fingerprint allowlist, plaintext credential blocking, safe GIT_ASKPASS/SSH env, and fake_cli network block", async () => {
    const validFp = "a".repeat(64);
    const defaultParsed = parseWorkbenchCliArgs([]);
    assert.equal(defaultParsed.help, false);
    if (!defaultParsed.help) {
      assert.equal(defaultParsed.serverOptions.delivery, undefined);
      assert.equal(defaultParsed.serverOptions.supervisedDelivery, undefined);
    }

    assert.throws(() => parseWorkbenchCliArgs(["--delivery-mode", "authorized_remote"]), /remoteFingerprint/);
    assert.throws(
      () => parseWorkbenchCliArgs(["--delivery-mode", "authorized_remote", "--delivery-remote-fingerprint", "*"]),
      /通配符|无效/,
    );
    assert.throws(
      () => parseWorkbenchCliArgs(["--authorize-supervised-delivery", "--supervised-project", "proj-1"]),
      /delivery-mode/,
    );
    assert.throws(
      () =>
        parseWorkbenchCliArgs([
          "--delivery-mode",
          "local_bare_test_remote",
          "--authorize-supervised-delivery",
          "--supervised-project",
          "*",
        ]),
      /通配符|无效|白名单/,
    );
    assert.throws(
      () =>
        parseWorkbenchCliArgs([
          "--delivery-mode",
          "authorized_remote",
          "--delivery-remote-fingerprint",
          validFp,
          "--delivery-https-token-env",
          "ghp_plaintextSecretToken12345",
        ]),
      /明文|格式/,
    );

    const profilesRoot = await mkdtemp(path.join(os.tmpdir(), "sf-v05d-profiles-"));
    const profileArgs = await cliProfiles(profilesRoot);
    const parsedOk = parseWorkbenchCliArgs([
      ...profileArgs,
      "--delivery-mode",
      "authorized_remote",
      "--delivery-remote-fingerprint",
      validFp,
      "--delivery-https-token-env",
      "SOLOFORGE_GIT_TEST_TOKEN",
      "--authorize-supervised-delivery",
      "--supervised-project",
      "proj-allowed",
      "--allow-project-scripts", "proj-allowed",
      "--allow-project-outbound", "proj-allowed",
      "--supervised-auth-by",
      "local-op",
    ]);
    await rm(profilesRoot, { recursive: true, force: true });
    assert.equal(parsedOk.help, false);
    if (!parsedOk.help) {
      assert.equal(parsedOk.serverOptions.delivery?.mode, "authorized_remote");
      assert.deepEqual(parsedOk.serverOptions.delivery?.allowedRemoteFingerprints, [validFp]);
      assert.equal(parsedOk.serverOptions.delivery?.credential?.envVarName, "SOLOFORGE_GIT_TEST_TOKEN");
      assert.equal(parsedOk.serverOptions.supervisedDelivery?.enabled, true);
      assert.equal(parsedOk.serverOptions.supervisedDelivery?.execution?.kind, "real_cli");
      assert.deepEqual(parsedOk.serverOptions.supervisedDelivery?.allowedProjectIds, ["proj-allowed"]);
    }

    // Plaintext URL credentials & allowlist checks
    assert.equal(hasPlaintextCredentialInRemoteUrl("https://x-access-token:ghp_secret123@github.com/org/repo.git"), true);
    assert.equal(hasPlaintextCredentialInRemoteUrl("https://github.com/org/repo.git?token=secret"), true);
    assert.equal(hasPlaintextCredentialInRemoteUrl("https://github.com/org/repo.git"), false);
    assert.equal(hasPlaintextCredentialInRemoteUrl("ssh://git@github.com/org/repo.git"), false);
    assert.equal(validateAllowedRemoteFingerprints(["*"]).ok, false);
    assert.equal(validateAllowedRemoteFingerprints([validFp]).ok, true);

    const scratch = await mkdtemp(path.join(os.tmpdir(), "sf-v05d-cred-"));
    try {
      git(scratch, "init", "-b", "main");
      git(scratch, "remote", "add", "leaky", "https://user:TOP_SECRET_PASS@github.com/org/repo.git");
      git(scratch, "remote", "add", "clean", "https://github.com/org/repo.git");
      const cleanFp = computeNetworkRemoteFingerprint("https://github.com/org/repo.git");
      assert.ok(cleanFp);

      const leakyCheck = await inspectGitRemote(scratch, "leaky", {
        mode: "authorized_remote",
        allowedRemoteFingerprints: [cleanFp!],
      });
      assert.equal(leakyCheck.plaintextCredentialDetected, true);
      assert.equal(leakyCheck.remoteAllowedByPolicy, false);
      assert.ok(!JSON.stringify(leakyCheck).includes("TOP_SECRET_PASS"));

      const wrongFpCheck = await inspectGitRemote(scratch, "clean", {
        mode: "authorized_remote",
        allowedRemoteFingerprints: ["b".repeat(64)],
      });
      assert.equal(wrongFpCheck.remoteAllowedByPolicy, false);

      const okCheck = await inspectGitRemote(scratch, "clean", {
        mode: "authorized_remote",
        allowedRemoteFingerprints: [cleanFp!],
        credential: { mode: "https_token_env", envVarName: "SOLOFORGE_GIT_TOKEN" },
        env: { SOLOFORGE_GIT_TOKEN: "dummy-ephemeral-token-value" },
      });
      assert.equal(okCheck.remoteAllowedByPolicy, true);
      assert.equal(okCheck.credentialStatus?.configured, true);
      assert.equal(okCheck.credentialStatus?.diagnostic, null);

      // Ephemeral GIT_ASKPASS script works without writing token to disk and cleans up on exit.
      let askpassPath = "";
      await withGitCredentialEnv(
        { mode: "https_token_env", envVarName: "SOLOFORGE_GIT_TOKEN", username: "sf-bot" },
        { SOLOFORGE_GIT_TOKEN: "ephemeral_token_999" },
        async (cred) => {
          askpassPath = cred.env["GIT_ASKPASS"] ?? "";
          assert.ok(askpassPath.length > 0);
          assert.equal(cred.env["GIT_TERMINAL_PROMPT"], "0");
          const outUser = await executeProcess({
            executable: askpassPath,
            args: ["Username for 'https://github.com':"],
            cwd: scratch,
            env: cred.env,
            timeoutMs: 5_000,
          });
          assert.equal(outUser.stdout.trim(), "sf-bot");
          const outPass = await executeProcess({
            executable: askpassPath,
            args: ["Password for 'https://sf-bot@github.com':"],
            cwd: scratch,
            env: cred.env,
            timeoutMs: 5_000,
          });
          assert.equal(outPass.stdout.trim(), "ephemeral_token_999");
          const wrongHost = await executeProcess({
            executable: askpassPath, args: ["Password for 'https://sf-bot@other.invalid': "],
            cwd: scratch, env: cred.env, timeoutMs: 5000,
          });
          assert.equal(wrongHost.stdout, "");
          assert.notEqual(wrongHost.summary.exitCode, 0);
        },
        "https://github.com/org/repo.git",
      );
      await assert.rejects(() => stat(askpassPath), "Ephemeral askpass script must be removed after scope");

      // SSH key path validation: rejects inline PEM, accepts real key file path.
      assert.equal(
        validateDeliveryCredentialRef(
          { mode: "ssh_key_env", envVarName: "SOLOFORGE_GIT_SSH_KEY" },
          { SOLOFORGE_GIT_SSH_KEY: "-----BEGIN OPENSSH PRIVATE KEY-----\nfake" },
        ).ok,
        false,
      );
      const fakeKeyPath = path.join(scratch, "id_ed25519_test");
      await writeFile(fakeKeyPath, "test-key-placeholder\n", "utf8");
      await chmod(fakeKeyPath, 0o600);
      const sshValid = validateDeliveryCredentialRef(
        { mode: "ssh_key_env", envVarName: "SOLOFORGE_GIT_SSH_KEY" },
        { SOLOFORGE_GIT_SSH_KEY: fakeKeyPath },
      );
      assert.equal(sshValid.ok, true);
      const key = path.join(scratch, "key with spaces");
      const known = path.join(scratch, "known hosts");
      await writeFile(key, "test-key-placeholder", { mode: 0o600 });
      await writeFile(known, "test-known-hosts", { mode: 0o600 });
      await withGitCredentialEnv(
        { mode: "ssh_key_env", envVarName: "GIT_SSH_KEY", sshKnownHostsEnvVar: "GIT_SSH_HOSTS" },
        { GIT_SSH_KEY: key, GIT_SSH_HOSTS: known },
        async ({ env }) => {
          const result = await executeProcess({
            executable: "/bin/sh", cwd: scratch,
            args: ["-c", "set -- " + env["GIT_SSH_COMMAND"] + '; printf "%s\\n" "$@"'],
            timeoutMs: 5000,
          });
          const args = result.stdout.trim().split("\n");
          assert.equal(args[2], key);
          assert.ok(args.includes('UserKnownHostsFile="' + known + '"'));
        }, "git@example.invalid:org/project.git",
      );
      const insecure = "http://example.invalid/org/demo.git";
      git(scratch, "remote", "add", "insecure", insecure);
      const blocked = await inspectGitRemote(scratch, "insecure", {
        mode: "authorized_remote", allowedRemoteFingerprints: [computeNetworkRemoteFingerprint(insecure)],
        credential: { mode: "https_token_env", envVarName: "SOLOFORGE_GIT_TOKEN" },
        env: { SOLOFORGE_GIT_TOKEN: "dummy-ephemeral-token-value" },
      });
      assert.equal(blocked.remoteAllowedByPolicy, false);
      assert.equal(blocked.credentialProtocolMismatch, true);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }

    // fake_cli supervised task MUST be blocked from pointing to a network remote.
    const netUrl = "https://github.com/example-org/v05d-network-test.git";
    const netFp = computeNetworkRemoteFingerprint(netUrl)!;
    const netWs = await createV05DWorkspace({ remoteUrlOverride: netUrl });
    const netServer = await startWorkbenchServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: netWs.dbPath,
      evidenceBaseDir: netWs.evidenceBaseDir,
      webDistDir: WEB_DIST_DIR,
      quiet: true,
      notifications: { adapter: new LocalMockNotificationAdapter({ recordHistory: false }) },
      delivery: {
        mode: "authorized_remote",
        allowedRemoteFingerprints: [netFp],
      },
      supervisedDelivery: {
        enabled: true,
        allowedProjectIds: [netWs.projectId], scriptProjectIds: [netWs.projectId],
        authorizedBy: "v05d-operator",
        execution: { kind: "fake_cli", roleProvider: createGreetingRoleProvider() },
      },
    });
    try {
      const cookie = await bootstrapSession(netServer.url);
      const netPreview = await apiJson(netServer.url, "/api/tasks/preview", {
        method: "POST",
        cookie,
        body: {
          projectId: netWs.projectId,
          title: "禁止 fake_cli 指向网络远端",
          requirement: "验证 fake_cli 不能向网络远端交付",
          constraints: null,
          executionMode: "supervised_delivery",
          budgets: { acceptCountAndTimeLimits: true },
        },
      });
      assert.equal(netPreview.status, 200);
      const p = netPreview.json["preview"] as TaskPreview;
      assert.equal(p.checks.canCreate, false);
      assert.equal(p.execution.realDeliveryAuthorized, false);
      assert.ok(p.checks.blockers.some((b) => b.includes("fake_cli_network_delivery_forbidden")));
    } finally {
      await netServer.close();
      await netWs.cleanup();
    }
  });

  it("T7: freezes the actual CLI preflight, runs all four adapter subprocesses and delivers to a scoped bare repo", async t => {
    const ws = await createV05DWorkspace();
    t.after(() => ws.cleanup());
    const args = ["--delivery-mode", "local_bare_test_remote", "--delivery-bare-root", ws.rootDir,
      "--authorize-supervised-delivery", "--supervised-project", ws.projectId,
      "--allow-project-scripts", ws.projectId, "--allow-project-outbound", ws.projectId];
    assert.throws(() => parseWorkbenchCliArgs(args), /allow-real-execution/);
    const parsed = parseWorkbenchCliArgs([...args, ...await cliProfiles(ws.rootDir)]);
    assert.ok(!parsed.help);
    const auth = parsed.serverOptions.supervisedDelivery;
    assert.ok(auth?.execution?.external);
    const external = await fakeExternal(ws, auth.execution.external.profiles);
    const server = await startWorkbenchServer({
      ...parsed.serverOptions, port: 0, quiet: true, dbPath: ws.dbPath, evidenceBaseDir: ws.evidenceBaseDir,
      webDistDir: WEB_DIST_DIR, notifications: { adapter: new LocalMockNotificationAdapter() },
      supervisedDelivery: { ...auth, execution: { kind: "fake_cli", external } },
    });
    try {
      const cookie = await bootstrapSession(server.url);
      const { task } = await previewAndCreateTask(server.url, cookie, {
        projectId: ws.projectId, title: "外部适配器", requirement: "修复空白输入的问候",
        executionMode: "supervised_delivery", idempotencyKey: "v05d-external",
      });
      const ready = await waitForTaskStatus(server.url, cookie, task.taskId, ["ready_for_delivery"]);
      assert.equal(ready.result.simulated, true);
      const url = "/api/tasks/" + task.taskId + "/delivery";
      const p = (await apiJson(server.url, url, { cookie })).json["delivery"] as DeliveryPreviewView;
      assert.ok(p.canDeliver, JSON.stringify(p.blockers));
      const r = await apiJson(server.url, url + "/execute", {
        method: "POST", cookie, idempotencyKey: "external-delivery",
        body: buildExecuteBody(p, p.target.targetBranch, p.commit.commitMessage),
      });
      assert.equal(r.status, 200, r.errorCode);
      assert.equal(listBareRemoteBranches(ws.bareRemoteDir).size, 2);
    } finally {
      await server.close();
    }
  });

  it("T8: refuses unauthorized execution and persists preflight rejection after the freeze", async t => {
    const ws = await createV05DWorkspace();
    t.after(() => ws.cleanup());
    const parsed = parseWorkbenchCliArgs(["--delivery-mode", "local_bare_test_remote",
      "--delivery-bare-root", ws.rootDir, "--authorize-supervised-delivery", "--supervised-project", ws.projectId,
      "--allow-project-scripts", ws.projectId, "--allow-project-outbound", ws.projectId,
      ...await cliProfiles(ws.rootDir)]);
    assert.ok(!parsed.help);
    const host = parsed.serverOptions.supervisedDelivery;
    assert.ok(host?.execution?.external);
    const external = { ...await fakeExternal(ws, host.execution.external.profiles), authorized: false };
    const server = await startWorkbenchServer({
      ...parsed.serverOptions, port: 0, quiet: true, dbPath: ws.dbPath, evidenceBaseDir: ws.evidenceBaseDir,
      webDistDir: WEB_DIST_DIR, notifications: { adapter: new LocalMockNotificationAdapter() },
      supervisedDelivery: { ...host, execution: { kind: "fake_cli", external } },
      taskTestHooks: { afterSnapshotInserted: () => {
        // The adapter must repeat preflight before any launch.
        delete external.envSources?.tester?.["DEEPSEEK_API_KEY"];
      } },
    });
    try {
      const cookie = await bootstrapSession(server.url);
      const input = { projectId: ws.projectId, title: "授权", requirement: "修复空白输入",
        executionMode: "supervised_delivery" as const, idempotencyKey: "v05d-drift" };
      const preview = await apiJson(server.url, "/api/tasks/preview", { method: "POST", cookie,
        body: { ...input, idempotencyKey: undefined, budgets: { acceptCountAndTimeLimits: true } } });
      const denied = preview.json["preview"] as TaskPreview;
      assert.equal(denied.checks.canCreate, false);
      assert.ok(denied.checks.blockers.some(b => b.includes("supervised_execution_not_authorized")));
      assert.equal(denied.execution.realDeliveryAuthorized, false);
      external.authorized = true;
      const { task } = await previewAndCreateTask(server.url, cookie, input);
      const stopped = await waitForTaskStatus(server.url, cookie, task.taskId, ["blocked"]);
      assert.equal(stopped.failureCode, "preflight_failed");
      const store = new SqliteStateStore({ dbPath: ws.dbPath });
      try {
        assert.equal(store.listAttempts(task.taskId).length, 0);
        assert.equal(store.getWorkspaceLease("v05a-supervised-" + task.taskId), null);
      } finally { store.close(); }
    } finally { await server.close(); }
  });

  it("T9: binds preview to host scope and remote, blocks fake tasks in authorized_remote mode", async t => {
    const ws = await createV05DWorkspace();
    t.after(() => ws.cleanup());
    const delivery = { mode: "local_bare_test_remote" as const, allowedBareRemoteRoot: ws.rootDir };
    const host = { enabled: true, allowedProjectIds: [ws.projectId], scriptProjectIds: [ws.projectId], authorizedBy: "first",
      execution: { kind: "fake_cli" as const, roleProvider: createGreetingRoleProvider() } };
    const options = { quiet: true, port: 0, dbPath: ws.dbPath, evidenceBaseDir: ws.evidenceBaseDir,
      webDistDir: WEB_DIST_DIR, delivery, supervisedDelivery: host };
    const server = await startWorkbenchServer(options);
    const input = { projectId: ws.projectId, title: "授权变化", requirement: "修复空白输入",
      executionMode: "supervised_delivery", budgets: { acceptCountAndTimeLimits: true } };
    const other = path.join(ws.rootDir, "other.git");
    git(ws.rootDir, "clone", "--bare", ws.bareRemoteDir, other);
    try {
      const cookie = await bootstrapSession(server.url);
      const preview = async () => (await apiJson(server.url, "/api/tasks/preview",
        { method: "POST", cookie, body: input })).json["preview"] as TaskPreview;
      const original = await preview();
      assert.ok(original.checks.canCreate);
      host.authorizedBy = "second";
      assert.notEqual((await preview()).previewDigest, original.previewDigest);
      host.authorizedBy = "first";
      git(ws.userRepoDir, "remote", "set-url", "origin", other);
      assert.notEqual((await preview()).previewDigest, original.previewDigest);
      const stale = await apiJson(server.url, "/api/tasks", { method: "POST", cookie, idempotencyKey: "remote-drift",
        body: { ...input, projectConfigVersion: original.project.configVersion, projectHeadSha: original.project.headSha,
          repositoryIdentity: original.project.repositoryIdentity, expectedPreviewDigest: original.previewDigest } });
      assert.equal(stale.errorCode, "task_preview_stale");
    } finally { await server.close(); }
    const fp = localBareFingerprint(other);
    assert.ok(fp);
    const remoteServer = await startWorkbenchServer({ ...options, delivery: {
      mode: "authorized_remote", allowedRemoteFingerprints: [fp],
    } });
    try {
      const cookie = await bootstrapSession(remoteServer.url);
      const r = await apiJson(remoteServer.url, "/api/tasks/preview", { method: "POST", cookie, body: input });
      const denied = r.json["preview"] as TaskPreview;
      assert.equal(denied.checks.canCreate, false);
      assert.equal(denied.execution.realDeliveryAuthorized, false);
      assert.ok(denied.checks.blockers.some(b => b.includes("fake_cli_local_bare_policy_required")));
    } finally { await remoteServer.close(); }
  });

  for (const runner of ["node", "node-glob", "unittest"] as const) {
    it("V10-A rechecks " + runner + " test evidence and coverage approval after restart", async t => {
      const ws = await createV05DWorkspace({ testChanges: runner });
      t.after(() => ws.cleanup());
      const base = createGreetingRoleProvider();
      const bodies = {
        empty: "// no tests",
        skipped: "import {test} from 'node:test'; test.skip('greets non-empty name', () => {});",
        weakened: "import {test} from 'node:test'; test('greets non-empty name', () => {});",
      };
      const cases = runner === "node" ? Object.keys(bodies) : ["weakened", "removed", "renamed", "stale", "approved"];
      if (runner === "node-glob") cases.push("unchanged");
      const sourcePath = runner === "node-glob" ? "checks/greeting.mjs" : "checks/testGreeting.py";
      const reviewed = new Map<string, readonly string[]>();
      let mode = "";
      const roleProvider: ProjectProfileOfflineRoleProvider = {
        ...base,
        develop: async ctx => {
          await base.develop(ctx);
          if (runner === "node") {
            const source = Object.entries(bodies).find(([key]) => key === mode)?.[1];
            assert.ok(source);
            return writeFile(path.join(ctx.workspaceDir, "test/greeting.test.mjs"), source);
          }
          if (mode === "unchanged") return;
          const file = path.join(ctx.workspaceDir, sourcePath);
          if (mode === "removed") return rm(file);
          if (mode === "renamed") return rename(file, path.join(ctx.workspaceDir, "checks/ignored.py"));
          if (mode === "weakened") {
            return writeFile(file, runner === "node-glob" ? bodies.weakened : pythonChecks.replace(/self\.assertIn.+/, "pass"));
          }
          return appendFile(file, (runner === "node-glob" ? "//" : "#") + " kept existing assertion\n");
        },
        review: ctx => {
          const review = base.review(ctx);
          if (ctx.testScope) reviewed.set(mode, ctx.testScope.files);
          if (!ctx.testScope || (mode !== "stale" && mode !== "approved")) return review;
          return { ...review, testScopeReview: {
            ...ctx.testScope, verdict: "coverage_preserved", evidence: "Only a comment was added.",
            candidateDigest: mode === "stale" ? "0".repeat(64) : ctx.testScope.candidateDigest,
          } };
        },
      };
      const start = () => startWorkbenchServer({
        port: 0, quiet: true, dbPath: ws.dbPath, evidenceBaseDir: ws.evidenceBaseDir, webDistDir: WEB_DIST_DIR,
        delivery: { mode: "local_bare_test_remote", allowedBareRemoteRoot: ws.rootDir },
        supervisedDelivery: { enabled: true, allowedProjectIds: [ws.projectId], scriptProjectIds: [ws.projectId],
          execution: { kind: "fake_cli", roleProvider } },
      });
      let server = await start();
      const ids = new Map<string, string>();
      try {
        const cookie = await bootstrapSession(server.url);
        for (const key of cases) {
          mode = key;
          const { task } = await previewAndCreateTask(server.url, cookie, {
            projectId: ws.projectId, title: "测试范围", requirement: "修复空白输入并保留已有断言",
            executionMode: "supervised_delivery", idempotencyKey: "test-scope-" + key,
          });
          await waitForTaskStatus(server.url, cookie, task.taskId, ["ready_for_delivery", "blocked", "failed", "needs_inspection"]);
          ids.set(key, task.taskId);
        }
      } finally { await server.close(); }
      server = await start();
      try {
        const cookie = await bootstrapSession(server.url);
        for (const [key, id] of ids) {
          const task = await waitForTaskStatus(server.url, cookie, id, ["ready_for_delivery", "blocked", "failed", "needs_inspection"]);
          const res = await apiJson(server.url, "/api/tasks/" + id + "/delivery/preview", {
            method: "POST", cookie, body: { targetBranch: "soloforge/v05d-greeting-loop", commitMessage: "feat(v05d): 为问候函数补齐空白输入回退逻辑" },
          });
          assert.equal(res.status, 200);
          const preview = res.json["delivery"] as DeliveryPreviewView;
          if (runner !== "node") assert.deepEqual(reviewed.get(key), key === "unchanged" ? undefined : [sourcePath], key);
          const allowed = key === "approved" || key === "unchanged";
          assert.equal(task.status === "ready_for_delivery", allowed, key);
          assert.equal(task.result.realDeliveryAuthorized, allowed, key);
          assert.equal(preview.canDeliver, allowed, key);
        }
        assert.equal(listBareRemoteBranches(ws.bareRemoteDir).size, 1);
      } finally { await server.close(); }
    });
  }

  it("T10: revocation after design stops dispatch, verdict-only approval never authorizes delivery", async t => {
    const ws = await createV05DWorkspace();
    t.after(() => ws.cleanup());
    let revoked = false;
    let revokeAfterDesign = true;
    let duplicate = false;
    const called: string[] = [];
    const base = createGreetingRoleProvider();
    const roleProvider: ProjectProfileOfflineRoleProvider = {
      design: () => { called.push("design"); revoked = revokeAfterDesign; return base.design(); },
      plan: () => { called.push("plan"); return base.plan(); },
      develop: async ctx => { called.push("develop"); await base.develop(ctx); },
      review: () => {
        called.push("review");
        return duplicate ? { disposition: "approve", criteriaResults: [
          { id: "AC-1", status: "pass", evidence: "first" },
          { id: "AC-1", status: "pass", evidence: "duplicate" },
        ] } : { disposition: "approve" };
      },
    };
    const server = await startWorkbenchServer({
      port: 0, quiet: true, dbPath: ws.dbPath, evidenceBaseDir: ws.evidenceBaseDir, webDistDir: WEB_DIST_DIR,
      delivery: { mode: "local_bare_test_remote", allowedBareRemoteRoot: ws.rootDir },
      supervisedDelivery: { enabled: true, allowedProjectIds: [ws.projectId], scriptProjectIds: [ws.projectId], isRevoked: () => revoked,
        execution: { kind: "fake_cli", roleProvider } },
    });
    try {
      const cookie = await bootstrapSession(server.url);
      const create = async (idempotencyKey: string) => (await previewAndCreateTask(server.url, cookie, {
        projectId: ws.projectId, title: "阻断", requirement: "修复空白输入", executionMode: "supervised_delivery", idempotencyKey,
      })).task.taskId;
      const revokedId = await create("revoked-during-design");
      const stopped = await waitForTaskStatus(server.url, cookie, revokedId, ["blocked"]);
      assert.equal(stopped.failureCode, "supervised_delivery_authorization_revoked");
      assert.deepEqual(called, ["design"]);
      revokeAfterDesign = revoked = false;
      const deniedId = await create("missing-criteria");
      const denied = await waitForTaskStatus(server.url, cookie, deniedId, ["failed"]);
      assert.equal(denied.failureCode, "corrupted_output");
      assert.equal(denied.result.realDeliveryAuthorized, false);
      assert.equal(called.at(-1), "review");
      duplicate = true;
      const invalid = await waitForTaskStatus(server.url, cookie, await create("duplicate-criteria"), ["failed"]);
      assert.equal(invalid.failureCode, "corrupted_output");
      assert.equal(invalid.result.realDeliveryAuthorized, false);
      assert.equal(listBareRemoteBranches(ws.bareRemoteDir).size, 1);
    } finally { await server.close(); }
  });

  it("T11: requires project grants and rejects incompatible behavioural constraints before launch", async t => {
    const ws = await createV05DWorkspace();
    t.after(() => ws.cleanup());
    const scripts: string[] = [];
    const args = ["--delivery-mode", "local_bare_test_remote", "--delivery-bare-root", ws.rootDir,
      "--authorize-supervised-delivery", "--supervised-project", ws.projectId, ...await cliProfiles(ws.rootDir)];
    assert.throws(() => parseWorkbenchCliArgs(args), /allow-project-scripts/);
    const parsed = parseWorkbenchCliArgs([...args, "--allow-project-scripts", ws.projectId,
      "--allow-project-outbound", ws.projectId]);
    assert.ok(!parsed.help && parsed.serverOptions.supervisedDelivery?.execution?.external);
    const options = { port: 0, quiet: true, dbPath: ws.dbPath, evidenceBaseDir: ws.evidenceBaseDir,
      webDistDir: WEB_DIST_DIR, delivery: { mode: "local_bare_test_remote" as const, allowedBareRemoteRoot: ws.rootDir } };
    const project = { enabled: true, allowedProjectIds: [ws.projectId], scriptProjectIds: scripts };
    const host = { ...project, execution: { kind: "fake_cli" as const, roleProvider: createGreetingRoleProvider() } };
    let server = await startWorkbenchServer({ ...options, supervisedDelivery: host });
    try {
      let cookie = await bootstrapSession(server.url);
      let requestId = 0;
      const blocked = async (constraints: string | null, reason: string) => {
        const input = { projectId: ws.projectId, title: "项目硬限制", requirement: "回退问候", constraints,
          executionMode: "supervised_delivery", budgets: { acceptCountAndTimeLimits: true } };
        const p = (await apiJson(server.url, "/api/tasks/preview", { method: "POST", cookie, body: input })).json["preview"] as TaskPreview;
        assert.equal(p.checks.canCreate, false);
        assert.equal(p.execution.repositoryScriptExecutionAuthorized, false);
        assert.equal(p.execution.realDeliveryAuthorized, false);
        assert.ok(p.checks.blockers.some(b => b.includes(reason)), p.checks.blockers.join(","));
        const r = await apiJson(server.url, "/api/tasks", { method: "POST", cookie,
          idempotencyKey: "denied-" + ++requestId,
          body: { ...input, expectedPreviewDigest: p.previewDigest, projectConfigVersion: p.project.configVersion,
            repositoryIdentity: p.project.repositoryIdentity, projectHeadSha: p.project.headSha } });
        assert.equal(r.status, 409);
      };
      await blocked(null, "project_scripts_forbidden");
      scripts.push(ws.projectId);
      await blocked(null, "project_scripts_forbidden");
      await server.close();
      server = await startWorkbenchServer({ ...options, supervisedDelivery: host });
      cookie = await bootstrapSession(server.url);
      for (const clause of ["禁止执行项目脚本", "禁止远端写入", "禁止执行项目脚本，禁止远端写入", "不允许 git push",
        "禁止执行 node --test test/greeting.test.mjs", "禁止运行测试文件", "禁止运行 test/greeting.test.mjs",
        "禁止推送 src/greeting.mjs 到远端", "禁止修改 src/greeting.mjs 和外发测试文件",
        "do not run node --test test/greeting.test.mjs", "禁止修改 server/** 并且上传项目代码"]) {
        await blocked(clause, "supervised_behavior_forbidden");
      }
      const projects = new WorkbenchStore(ws.dbPath);
      try {
        new ProjectService(projects).update(ws.projectId, { commands: { test: "node --test test/other.test.mjs" } });
      } finally { projects.close(); }
      await blocked(null, "project_scripts_forbidden");
      await server.close();
      // A missing outbound grant must stop even preflight. No real CLI can run here.
      server = await startWorkbenchServer({ ...options, supervisedDelivery: {
        ...project, execution: { kind: "real_cli", external: { ...parsed.serverOptions.supervisedDelivery.execution.external,
          authorized: false } },
      } });
      cookie = await bootstrapSession(server.url);
      await blocked(null, "project_outbound_forbidden");
      await blocked("不调用付费模型", "supervised_behavior_forbidden");
      assert.equal(listBareRemoteBranches(ws.bareRemoteDir).size, 1);
    } finally { await server.close(); }
  });

  it("T12: invalidates old confirmations on regrant and checks live authority at Git launch", async t => {
    const ws = await createV05DWorkspace();
    t.after(() => ws.cleanup());
    let revoked = false;
    let arm = false;
    const options = {
      port: 0, quiet: true, dbPath: ws.dbPath, evidenceBaseDir: ws.evidenceBaseDir, webDistDir: WEB_DIST_DIR,
      delivery: { mode: "local_bare_test_remote" as const, allowedBareRemoteRoot: ws.rootDir,
        testHooks: { afterPushPreCheck: () => { arm = true; } } },
      supervisedDelivery: { enabled: true, allowedProjectIds: [ws.projectId], scriptProjectIds: [ws.projectId],
        outboundProjectIds: [ws.projectId], authorizedBy: "same-operator", isRevoked: () => {
          if (arm) {
            arm = false;
            setImmediate(() => { revoked = true; });
          }
          return revoked;
        }, execution: { kind: "fake_cli" as const, roleProvider: createGreetingRoleProvider() } },
    };
    let server = await startWorkbenchServer(options);
    try {
      let cookie = await bootstrapSession(server.url);
      const { task } = await previewAndCreateTask(server.url, cookie, { projectId: ws.projectId, title: "授权窗口",
        requirement: "修复问候语", executionMode: "supervised_delivery", idempotencyKey: "grant-window" });
      await waitForTaskStatus(server.url, cookie, task.taskId, ["ready_for_delivery"]);
      const url = "/api/tasks/" + task.taskId + "/delivery";
      const view = async () => (await apiJson(server.url, url, { cookie })).json["delivery"] as DeliveryPreviewView;
      const execute = (p: DeliveryPreviewView, idempotencyKey: string) => apiJson(server.url, url + "/execute",
        { cookie, method: "POST", idempotencyKey, body: buildExecuteBody(p, p.target.targetBranch, p.commit.commitMessage) });
      const { allowedProjectIds, scriptProjectIds, outboundProjectIds } = options.supervisedDelivery;
      for (const [index, scope] of [allowedProjectIds, scriptProjectIds, outboundProjectIds].entries()) {
        const issued = await view();
        assert.ok(issued.canDeliver);
        scope.pop();
        const cap = await apiJson(server.url, "/api/workbench/capabilities", { cookie });
        assert.equal(cap.status, 200);
        // The fake backend does not require outbound permission, but scope changes still invalidate approvals.
        assert.equal((cap.json["capabilities"] as WorkbenchCapabilitiesView).supervisedDelivery.enabled, index === 2);
        scope.push(ws.projectId);
        const restored = await view();
        assert.ok(restored.canDeliver);
        assert.notEqual(restored.snapshotDigest, issued.snapshotDigest);
        assert.equal((await execute(issued, "old-scope-" + index)).errorCode, "delivery_snapshot_changed");
        assert.equal(listBareRemoteBranches(ws.bareRemoteDir).size, 1);
      }
      const old = await view();
      assert.ok(old.canDeliver);
      revoked = true;
      assert.equal((await view()).canDeliver, false);
      revoked = false;
      assert.equal((await execute(old, "old-grant")).errorCode, "delivery_snapshot_changed");
      const fresh = await view();
      await server.close();
      server = await startWorkbenchServer(options);
      cookie = await bootstrapSession(server.url);
      assert.equal((await execute(fresh, "restart-grant")).errorCode, "delivery_snapshot_changed");
      const result = await execute(await view(), "late-revocation");
      assert.equal(revoked, true);
      assert.equal(result.status, 403);
      assert.equal(result.errorCode, "supervised_delivery_authorization_revoked");
      assert.equal(listBareRemoteBranches(ws.bareRemoteDir).size, 1);
    } finally { await server.close(); }
  });

  it("T3 & T4: completes full supervised_delivery loop via HTTP API with duplicate-click protection, status writeback, and preserves offline task isolation", async () => {
    const ws = await createV05DWorkspace({ withDirtyUserRepo: true });
    const server = await startWorkbenchServer({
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
      },
      supervisedDelivery: {
        enabled: true,
        allowedProjectIds: [ws.projectId], scriptProjectIds: [ws.projectId],
        authorizedBy: "v05d-operator",
        execution: {
          kind: "fake_cli",
          roleProvider: createGreetingRoleProvider(),
        },
      },
    });
    try {
      const repoBefore = captureRepoState(ws.userRepoDir);
      const cookie = await bootstrapSession(server.url);

      const capRes = await apiJson(server.url, "/api/workbench/capabilities", { cookie });
      assert.equal(capRes.status, 200);
      const cap = capRes.json["capabilities"] as WorkbenchCapabilitiesView;
      assert.equal(cap.supervisedDelivery.enabled, true);
      assert.equal(cap.supervisedDelivery.revoked, false);
      assert.deepEqual(cap.supervisedDelivery.allowedProjectIds, [ws.projectId]);

      const { task: createdTask } = await previewAndCreateTask(server.url, cookie, {
        projectId: ws.projectId,
        title: "V05D 完整闭环受控交付",
        requirement: "为 src/greeting.mjs 补齐空白输入回退 world 的安全逻辑并保持非空输入行为",
        executionMode: "supervised_delivery",
        idempotencyKey: "v05d-t3-full-loop-task",
      });
      const readyTask = await waitForTaskStatus(server.url, cookie, createdTask.taskId, ["ready_for_delivery"]);
      assert.equal(readyTask.executionMode, "supervised_delivery");
      assert.equal(readyTask.result.realDeliveryAuthorized, true);
      assert.equal(readyTask.result.simulated, true); // honest fake_cli

      // Review bundle must validate cleanly with 3 matched evidences (verification + review + profile_verification_evidence)
      const reviewRes = await apiJson(server.url, `/api/tasks/${createdTask.taskId}/review`, { cookie });
      assert.equal(reviewRes.status, 200);
      assert.equal(validWorkbenchResponse(`/api/tasks/${createdTask.taskId}/review`, "GET", reviewRes.json), true);
      const reviewBundle = reviewRes.json["review"] as TaskReviewBundle;
      assert.equal(reviewBundle.header.executionProvenance.simulated, true);
      assert.equal(reviewBundle.deliverySummary.realDeliveryAuthorized, true);
      assert.equal(reviewBundle.deliverySummary.unmetConditions.length, 0);

      // User repo untouched & bare remote has NO new branch before human confirmation.
      assert.deepEqual(captureRepoState(ws.userRepoDir), repoBefore);
      assert.equal(listBareRemoteBranches(ws.bareRemoteDir).size, 1);

      // Delivery preview: protected branch 'main' rejected, custom task branch allowed.
      const mainPreviewRes = await apiJson(server.url, `/api/tasks/${createdTask.taskId}/delivery/preview`, {
        method: "POST",
        cookie,
        body: { targetBranch: "main" },
      });
      assert.equal(mainPreviewRes.status, 200);
      const mainPreview = mainPreviewRes.json["delivery"] as DeliveryPreviewView;
      assert.equal(mainPreview.canDeliver, false);
      assert.equal(mainPreview.target.branchValid, false);

      const targetBranch = "soloforge/v05d-greeting-loop";
      const commitMessage = "feat(v05d): 为问候函数补齐空白输入回退逻辑";
      const dPreviewRes = await apiJson(server.url, `/api/tasks/${createdTask.taskId}/delivery/preview`, {
        method: "POST",
        cookie,
        body: { targetBranch, commitMessage },
      });
      assert.equal(dPreviewRes.status, 200);
      assert.equal(validWorkbenchResponse(`/api/tasks/${createdTask.taskId}/delivery/preview`, "POST", dPreviewRes.json), true);
      const dPreview = dPreviewRes.json["delivery"] as DeliveryPreviewView;
      assert.equal(dPreview.canDeliver, true);
      assert.equal(dPreview.sideEffectsPerformed, false);
      assert.equal(dPreview.realDeliveryAuthorized, true);
      assert.equal(dPreview.hostAuthorization?.authorized, true);
      assert.equal(dPreview.candidate.candidateTreeVerified, true);
      assert.equal(dPreview.candidate.matchedEvidenceIds.length, 3);
      assert.equal(listBareRemoteBranches(ws.bareRemoteDir).size, 1);

      // Duplicate click: two concurrent execute requests with different idempotency keys.
      const execBody = buildExecuteBody(dPreview, targetBranch, commitMessage);
      const [exec1, exec2] = await Promise.all([
        apiJson(server.url, `/api/tasks/${createdTask.taskId}/delivery/execute`, {
          method: "POST",
          cookie,
          idempotencyKey: "v05d-t3-exec-click-1",
          body: execBody,
        }),
        apiJson(server.url, `/api/tasks/${createdTask.taskId}/delivery/execute`, {
          method: "POST",
          cookie,
          idempotencyKey: "v05d-t3-exec-click-2",
          body: execBody,
        }),
      ]);
      const statuses = [exec1.status, exec2.status].sort((a, b) => a - b);
      assert.deepEqual(statuses, [200, 409]);
      const winner = exec1.status === 200 ? exec1 : exec2;
      assert.equal(validWorkbenchResponse(`/api/tasks/${createdTask.taskId}/delivery/execute`, "POST", winner.json), true);
      const winnerResp = winner.json as unknown as DeliveryExecuteResponse;
      assert.equal(winnerResp.delivery.status, "pushed");
      assert.ok(winnerResp.delivery.commitSha);

      // Bare remote has exact branch + exact commitSha + exact candidateTreeSha; user repo still untouched.
      const branches = listBareRemoteBranches(ws.bareRemoteDir);
      assert.equal(branches.get(`refs/heads/${targetBranch}`), winnerResp.delivery.commitSha);
      const pushedTreeSha = git(ws.bareRemoteDir, "rev-parse", `${winnerResp.delivery.commitSha}^{tree}`);
      assert.equal(pushedTreeSha, dPreview.candidate.candidateTreeSha);
      assert.deepEqual(captureRepoState(ws.userRepoDir), repoBefore);

      // Task status written back to completed.
      const completedRes = await apiJson(server.url, `/api/tasks/${createdTask.taskId}`, { cookie });
      assert.equal(completedRes.status, 200);
      const completedTask = completedRes.json["task"] as TaskView;
      assert.equal(completedTask.status, "completed");
      assert.equal(completedTask.result.realDeliveryAuthorized, true);
      assert.equal(completedTask.result.integrityValid, true);
      assert.equal(completedTask.result.fixtureDeliveryEligible, false);
      assert.equal(completedTask.controls.canResume, false);
      assert.equal(completedTask.recovery.notice, null);
      assert.equal(completedTask.result.diagnostic, null);

      // Repeat execute after completion is rejected.
      const repeatExec = await apiJson(server.url, `/api/tasks/${createdTask.taskId}/delivery/execute`, {
        method: "POST",
        cookie,
        idempotencyKey: "v05d-t3-exec-after-done",
        body: execBody,
      });
      assert.equal(repeatExec.status, 409);

      // T4: Offline task isolation on the SAME host-authorized server.
      const { task: offlineTask } = await previewAndCreateTask(server.url, cookie, {
        projectId: ws.projectId,
        title: "V05D 同服离线任务隔离验证",
        requirement: "离线 Mock 固定样例任务严禁获得交付权限",
        executionMode: "offline_mock_fixture",
        idempotencyKey: "v05d-t4-offline-isolation",
      });
      const offlineReady = await waitForTaskStatus(server.url, cookie, offlineTask.taskId, ["ready_for_delivery"]);
      assert.equal(offlineReady.result.realDeliveryAuthorized, false);
      const offPreviewRes = await apiJson(server.url, `/api/tasks/${offlineTask.taskId}/delivery/preview`, {
        method: "POST",
        cookie,
        body: {},
      });
      assert.equal(offPreviewRes.status, 200);
      const offPreview = offPreviewRes.json["delivery"] as DeliveryPreviewView;
      assert.equal(offPreview.canDeliver, false);
      assert.equal(offPreview.realDeliveryAuthorized, false);
      const offExec = await apiJson(server.url, `/api/tasks/${offlineTask.taskId}/delivery/execute`, {
        method: "POST",
        cookie,
        idempotencyKey: "v05d-t4-offline-exec-blocked",
        body: buildExecuteBody(offPreview, "soloforge/offline-forbidden", "chore: should be forbidden"),
      });
      assert.equal(offExec.status, 403);
      assert.equal(offExec.errorCode, "offline_drill_delivery_forbidden");
      assert.equal(listBareRemoteBranches(ws.bareRemoteDir).has("refs/heads/soloforge/offline-forbidden"), false);
    } finally {
      await server.close();
      await ws.cleanup();
    }
  });

  it("T5: enforces live authorization revocation, restart revocation, and baseline drift blocking", async () => {
    const ws = await createV05DWorkspace();
    let revoked = false;
    const policy = { mode: "local_bare_test_remote" as const, allowedBareRemoteRoot: ws.rootDir };
    const server1 = await startWorkbenchServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ws.dbPath,
      evidenceBaseDir: ws.evidenceBaseDir,
      webDistDir: WEB_DIST_DIR,
      quiet: true,
      notifications: { adapter: new LocalMockNotificationAdapter({ recordHistory: false }) },
      delivery: policy,
      supervisedDelivery: {
        enabled: true,
        allowedProjectIds: [ws.projectId], scriptProjectIds: [ws.projectId],
        authorizedBy: "v05d-operator",
        isRevoked: () => revoked,
        revocationReason: () => (revoked ? "运维已紧急撤销受控交付授权" : null),
        execution: { kind: "fake_cli", roleProvider: createGreetingRoleProvider() },
      },
    });
    let taskId = "";
    try {
      const cookie = await bootstrapSession(server1.url);
      const { task } = await previewAndCreateTask(server1.url, cookie, {
        projectId: ws.projectId,
        title: "V05D 撤销授权与基线漂移演练",
        requirement: "验证授权撤销后立即阻断交付与新建",
        executionMode: "supervised_delivery",
        idempotencyKey: "v05d-t5-revoke-task",
      });
      taskId = task.taskId;
      await waitForTaskStatus(server1.url, cookie, taskId, ["ready_for_delivery"]);

      const prevOk = await apiJson(server1.url, `/api/tasks/${taskId}/delivery/preview`, {
        method: "POST",
        cookie,
        body: { targetBranch: "soloforge/v05d-revoke-branch", commitMessage: "feat(v05d): 测试撤销前快照" },
      });
      assert.equal(prevOk.status, 200);
      const prevOkView = prevOk.json["delivery"] as DeliveryPreviewView;
      assert.equal(prevOkView.canDeliver, true);

      policy.allowedBareRemoteRoot = ws.userRepoDir;
      const drifted = await apiJson(server1.url, "/api/tasks/" + taskId, { cookie });
      assert.equal((drifted.json["task"] as TaskView).result.realDeliveryAuthorized, false);
      policy.allowedBareRemoteRoot = ws.rootDir;
      // Live revocation!
      revoked = true;
      const capRev = await apiJson(server1.url, "/api/workbench/capabilities", { cookie });
      const cap = capRev.json["capabilities"] as WorkbenchCapabilitiesView;
      assert.equal(cap.supervisedDelivery.revoked, true);
      assert.equal(cap.supervisedDelivery.revocationReason, "运维已紧急撤销受控交付授权");

      const taskViewRev = await apiJson(server1.url, `/api/tasks/${taskId}`, { cookie });
      assert.equal((taskViewRev.json["task"] as TaskView).result.realDeliveryAuthorized, false);

      const prevRev = await apiJson(server1.url, `/api/tasks/${taskId}/delivery/preview`, {
        method: "POST",
        cookie,
        body: { targetBranch: "soloforge/v05d-revoke-branch", commitMessage: "feat(v05d): 测试撤销前快照" },
      });
      const prevRevView = prevRev.json["delivery"] as DeliveryPreviewView;
      assert.equal(prevRevView.canDeliver, false);
      assert.equal(prevRevView.realDeliveryAuthorized, false);
      assert.equal(prevRevView.hostAuthorization?.revoked, true);

      const execRev = await apiJson(server1.url, `/api/tasks/${taskId}/delivery/execute`, {
        method: "POST",
        cookie,
        idempotencyKey: "v05d-t5-exec-after-revoke",
        body: buildExecuteBody(prevOkView, "soloforge/v05d-revoke-branch", "feat(v05d): 测试撤销前快照"),
      });
      assert.equal(execRev.status, 403);
      assert.equal(execRev.errorCode, "supervised_delivery_authorization_revoked");
      assert.equal(listBareRemoteBranches(ws.bareRemoteDir).size, 1);
    } finally {
      await server1.close();
    }

    // Restart server WITHOUT supervisedDelivery host auth: existing task MUST stay blocked.
    const server2 = await startWorkbenchServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ws.dbPath,
      evidenceBaseDir: ws.evidenceBaseDir,
      webDistDir: WEB_DIST_DIR,
      quiet: true,
      notifications: { adapter: new LocalMockNotificationAdapter({ recordHistory: false }) },
      delivery: { mode: "local_bare_test_remote", allowedBareRemoteRoot: ws.rootDir },
    });
    try {
      const cookie2 = await bootstrapSession(server2.url);
      const prevRestart = await apiJson(server2.url, `/api/tasks/${taskId}/delivery/preview`, {
        method: "POST",
        cookie: cookie2,
        body: { targetBranch: "soloforge/v05d-revoke-branch", commitMessage: "feat(v05d): 测试重启后撤销" },
      });
      const prevRestartView = prevRestart.json["delivery"] as DeliveryPreviewView;
      assert.equal(prevRestartView.canDeliver, false);
      assert.equal(prevRestartView.hostAuthorization?.revoked, true);
      const execRestart = await apiJson(server2.url, `/api/tasks/${taskId}/delivery/execute`, {
        method: "POST",
        cookie: cookie2,
        idempotencyKey: "v05d-t5-exec-restart-no-auth",
        body: buildExecuteBody(prevRestartView, "soloforge/v05d-revoke-branch", "feat(v05d): 测试重启后撤销"),
      });
      assert.equal(execRestart.status, 403);
      assert.equal(execRestart.errorCode, "supervised_delivery_authorization_revoked");
    } finally {
      await server2.close();
    }

    // Baseline drift check on re-authorized server.
    await writeFile(path.join(ws.userRepoDir, "README.md"), "# V05D Demo Repo\n\nDrifted baseline commit.\n", "utf8");
    git(ws.userRepoDir, "add", "README.md");
    git(ws.userRepoDir, "commit", "-m", "chore: advance user repo HEAD to simulate drift");

    const server3 = await startWorkbenchServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ws.dbPath,
      evidenceBaseDir: ws.evidenceBaseDir,
      webDistDir: WEB_DIST_DIR,
      quiet: true,
      notifications: { adapter: new LocalMockNotificationAdapter({ recordHistory: false }) },
      delivery: { mode: "local_bare_test_remote", allowedBareRemoteRoot: ws.rootDir },
      supervisedDelivery: {
        enabled: true,
        allowedProjectIds: [ws.projectId], scriptProjectIds: [ws.projectId],
        authorizedBy: "v05d-operator",
        execution: { kind: "fake_cli", roleProvider: createGreetingRoleProvider() },
      },
    });
    try {
      const cookie3 = await bootstrapSession(server3.url);
      const driftPrev = await apiJson(server3.url, `/api/tasks/${taskId}/delivery/preview`, {
        method: "POST",
        cookie: cookie3,
        body: { targetBranch: "soloforge/v05d-drift-branch", commitMessage: "feat(v05d): 基线漂移测试" },
      });
      const driftView = driftPrev.json["delivery"] as DeliveryPreviewView;
      assert.equal(driftView.canDeliver, false);
      assert.ok(driftView.blockers.some((b) => b.code === "delivery_head_drifted"));
      assert.equal(listBareRemoteBranches(ws.bareRemoteDir).size, 1);
    } finally {
      await server3.close();
      await ws.cleanup();
    }
  });

  it("T6: recovers interrupted push across server restart via reconcile (both pushed and absent -> original-commit retry-push)", async () => {
    // Case A: Push reached remote before local network disconnect -> reconcile writes back completed.
    const wsA = await createV05DWorkspace();
    let taskIdA = "";
    let targetBranchA = "soloforge/v05d-interrupt-pushed";
    let commitShaA = "";
    const serverA1 = await startWorkbenchServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: wsA.dbPath,
      evidenceBaseDir: wsA.evidenceBaseDir,
      webDistDir: WEB_DIST_DIR,
      quiet: true,
      notifications: { adapter: new LocalMockNotificationAdapter({ recordHistory: false }) },
      delivery: {
        mode: "local_bare_test_remote",
        allowedBareRemoteRoot: wsA.rootDir,
        testHooks: {
          afterPushSucceededBeforePersist: (rec) => {
            commitShaA = rec.commitSha ?? "";
            throw new Error("simulated disconnect right after remote accepted push");
          },
        },
      },
      supervisedDelivery: {
        enabled: true,
        allowedProjectIds: [wsA.projectId], scriptProjectIds: [wsA.projectId],
        authorizedBy: "v05d-operator",
        execution: { kind: "fake_cli", roleProvider: createGreetingRoleProvider() },
      },
    });
    try {
      const cookie = await bootstrapSession(serverA1.url);
      const { task } = await previewAndCreateTask(serverA1.url, cookie, {
        projectId: wsA.projectId,
        title: "V05D 断网核对已推送分支",
        requirement: "验证推送已落地但本机断网后的重启核对",
        executionMode: "supervised_delivery",
        idempotencyKey: "v05d-t6-case-a-task",
      });
      taskIdA = task.taskId;
      await waitForTaskStatus(serverA1.url, cookie, taskIdA, ["ready_for_delivery"]);
      const prev = (await apiJson(serverA1.url, `/api/tasks/${taskIdA}/delivery/preview`, {
        method: "POST",
        cookie,
        body: { targetBranch: targetBranchA, commitMessage: "feat(v05d): 断网已推送场景" },
      })).json["delivery"] as DeliveryPreviewView;
      const execRes = await apiJson(serverA1.url, `/api/tasks/${taskIdA}/delivery/execute`, {
        method: "POST",
        cookie,
        idempotencyKey: "v05d-t6-case-a-exec",
        body: buildExecuteBody(prev, targetBranchA, "feat(v05d): 断网已推送场景"),
      });
      assert.ok(execRes.status >= 400 || execRes.status === 202);
      assert.match(commitShaA, /^[0-9a-f]{40}$/);
    } finally {
      await serverA1.close();
    }

    const serverA2 = await startWorkbenchServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: wsA.dbPath,
      evidenceBaseDir: wsA.evidenceBaseDir,
      webDistDir: WEB_DIST_DIR,
      quiet: true,
      notifications: { adapter: new LocalMockNotificationAdapter({ recordHistory: false }) },
      delivery: { mode: "local_bare_test_remote", allowedBareRemoteRoot: wsA.rootDir },
      supervisedDelivery: {
        enabled: true,
        allowedProjectIds: [wsA.projectId], scriptProjectIds: [wsA.projectId],
        authorizedBy: "v05d-operator",
        execution: { kind: "fake_cli", roleProvider: createGreetingRoleProvider() },
      },
    });
    try {
      const cookie = await bootstrapSession(serverA2.url);
      const recRes = await apiJson(serverA2.url, `/api/tasks/${taskIdA}/delivery/reconcile`, {
        method: "POST",
        cookie,
        body: {},
      });
      assert.equal(recRes.status, 200);
      assert.equal(validWorkbenchResponse(`/api/tasks/${taskIdA}/delivery/reconcile`, "POST", recRes.json), true);
      const rec = recRes.json as unknown as DeliveryReconcileResponse;
      assert.equal(rec.outcome, "reconciled_pushed");
      assert.ok(rec.delivery);
      assert.equal(rec.delivery.commitSha, commitShaA);
      const taskDone = (await apiJson(serverA2.url, `/api/tasks/${taskIdA}`, { cookie })).json["task"] as TaskView;
      assert.equal(taskDone.status, "completed");
    } finally {
      await serverA2.close();
      await wsA.cleanup();
    }

    // Case B: Push interrupted BEFORE reaching remote -> restart -> reconcile absent -> retry-push EXACT original commit.
    const wsB = await createV05DWorkspace();
    let taskIdB = "";
    let targetBranchB = "soloforge/v05d-interrupt-retry";
    let originalCommitShaB = "";
    let remoteFingerprintB = "";
    const serverB1 = await startWorkbenchServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: wsB.dbPath,
      evidenceBaseDir: wsB.evidenceBaseDir,
      webDistDir: WEB_DIST_DIR,
      quiet: true,
      notifications: { adapter: new LocalMockNotificationAdapter({ recordHistory: false }) },
      delivery: {
        mode: "local_bare_test_remote",
        allowedBareRemoteRoot: wsB.rootDir,
        testHooks: {
          afterCommitPersisted: (rec) => {
            originalCommitShaB = rec.commitSha ?? "";
            remoteFingerprintB = rec.remoteFingerprint;
            throw new Error("simulated interruption after commit persisted before push");
          },
        },
      },
      supervisedDelivery: {
        enabled: true,
        allowedProjectIds: [wsB.projectId], scriptProjectIds: [wsB.projectId],
        authorizedBy: "v05d-operator",
        execution: { kind: "fake_cli", roleProvider: createGreetingRoleProvider() },
      },
    });
    try {
      const cookie = await bootstrapSession(serverB1.url);
      const { task } = await previewAndCreateTask(serverB1.url, cookie, {
        projectId: wsB.projectId,
        title: "V05D 断网核对后原提交重推",
        requirement: "验证推送未落地后的重启核对与原提交重推",
        executionMode: "supervised_delivery",
        idempotencyKey: "v05d-t6-case-b-task",
      });
      taskIdB = task.taskId;
      await waitForTaskStatus(serverB1.url, cookie, taskIdB, ["ready_for_delivery"]);
      const prev = (await apiJson(serverB1.url, `/api/tasks/${taskIdB}/delivery/preview`, {
        method: "POST",
        cookie,
        body: { targetBranch: targetBranchB, commitMessage: "feat(v05d): 断网原提交重推场景" },
      })).json["delivery"] as DeliveryPreviewView;
      const execRes = await apiJson(serverB1.url, `/api/tasks/${taskIdB}/delivery/execute`, {
        method: "POST",
        cookie,
        idempotencyKey: "v05d-t6-case-b-exec",
        body: buildExecuteBody(prev, targetBranchB, "feat(v05d): 断网原提交重推场景"),
      });
      assert.ok(execRes.status >= 400 || execRes.status === 202);
      assert.match(originalCommitShaB, /^[0-9a-f]{40}$/);
      assert.equal(listBareRemoteBranches(wsB.bareRemoteDir).has(`refs/heads/${targetBranchB}`), false);
    } finally {
      await serverB1.close();
    }

    let armRetry = false;
    let revokeRetry = false;
    let retryRevoked = false;
    const retryScripts = [wsB.projectId];
    const restart = (authorizedBy: string) => startWorkbenchServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: wsB.dbPath,
      evidenceBaseDir: wsB.evidenceBaseDir,
      webDistDir: WEB_DIST_DIR,
      quiet: true,
      notifications: { adapter: new LocalMockNotificationAdapter({ recordHistory: false }) },
      delivery: { mode: "local_bare_test_remote", allowedBareRemoteRoot: wsB.rootDir,
        testHooks: { afterPushPreCheck: () => { armRetry = revokeRetry; } } },
      supervisedDelivery: {
        enabled: true,
        allowedProjectIds: [wsB.projectId], scriptProjectIds: retryScripts,
        isRevoked: () => {
          if (armRetry) {
            armRetry = false;
            setImmediate(() => { retryRevoked = true; });
          }
          return retryRevoked;
        },
        authorizedBy,
        execution: { kind: "fake_cli", roleProvider: createGreetingRoleProvider() },
      },
    });
    let serverB2 = await restart("v05d-operator");
    try {
      let cookie = await bootstrapSession(serverB2.url);
      const recRes = await apiJson(serverB2.url, `/api/tasks/${taskIdB}/delivery/reconcile`, {
        method: "POST",
        cookie,
        body: {},
      });
      assert.equal(recRes.status, 200);
      const rec = recRes.json as unknown as DeliveryReconcileResponse;
      assert.equal(rec.outcome, "remote_absent_retryable");
      assert.ok(rec.delivery);
      assert.equal(rec.delivery.canRetrySameCommit, true);
      assert.ok(rec.delivery.retryToken);

      await serverB2.close();
      serverB2 = await restart("second-operator");
      cookie = await bootstrapSession(serverB2.url);
      const stale = await apiJson(serverB2.url, "/api/tasks/" + taskIdB + "/delivery/retry-push", {
        method: "POST", cookie, idempotencyKey: "stale-grant-retry", body: {
          deliveryId: rec.delivery.deliveryId, expectedCommitSha: originalCommitShaB,
          expectedRemoteFingerprint: remoteFingerprintB, expectedTargetBranch: targetBranchB,
          expectedRetryToken: rec.delivery.retryToken, humanConfirmed: true,
        },
      });
      assert.equal(stale.status, 409);
      assert.equal(stale.errorCode, "delivery_retry_token_mismatch");
      assert.equal(listBareRemoteBranches(wsB.bareRemoteDir).size, 1);
      const fresh = await apiJson(serverB2.url, "/api/tasks/" + taskIdB + "/delivery/reconcile",
        { method: "POST", cookie, body: {} });
      const replacement = (fresh.json as unknown as DeliveryReconcileResponse).delivery?.retryToken;
      assert.ok(replacement && replacement !== rec.delivery.retryToken);
      const deliveryId = rec.delivery.deliveryId;
      const push = (token: string, idempotencyKey: string) => apiJson(serverB2.url, `/api/tasks/${taskIdB}/delivery/retry-push`, {
        method: "POST",
        cookie,
        idempotencyKey,
        body: {
          deliveryId,
          expectedCommitSha: originalCommitShaB,
          expectedRemoteFingerprint: remoteFingerprintB,
          expectedTargetBranch: targetBranchB,
          expectedRetryToken: token,
          humanConfirmed: true,
        },
      });
      retryScripts.pop();
      const disabled = await apiJson(serverB2.url, "/api/workbench/capabilities", { cookie });
      assert.equal((disabled.json["capabilities"] as WorkbenchCapabilitiesView).supervisedDelivery.enabled, false);
      retryScripts.push(wsB.projectId);
      assert.equal((await push(replacement, "old-scope-retry")).errorCode, "delivery_retry_token_mismatch");
      assert.equal(listBareRemoteBranches(wsB.bareRemoteDir).size, 1);
      const renewed = await apiJson(serverB2.url, "/api/tasks/" + taskIdB + "/delivery/reconcile",
        { method: "POST", cookie, body: {} });
      const renewedToken = (renewed.json as unknown as DeliveryReconcileResponse).delivery?.retryToken;
      assert.ok(renewedToken && renewedToken !== replacement);
      revokeRetry = true;
      const late = await push(renewedToken, "late-retry-revocation");
      assert.equal(late.status, 403);
      assert.equal(late.errorCode, "supervised_delivery_authorization_revoked");
      assert.equal(listBareRemoteBranches(wsB.bareRemoteDir).size, 1);
      retryRevoked = revokeRetry = false;
      const checked = await apiJson(serverB2.url, "/api/tasks/" + taskIdB + "/delivery/reconcile",
        { method: "POST", cookie, body: {} });
      const finalToken = (checked.json as unknown as DeliveryReconcileResponse).delivery?.retryToken;
      assert.ok(finalToken && finalToken !== renewedToken);
      const retryRes = await push(finalToken, "v05d-t6-case-b-retry");
      assert.equal(retryRes.status, 200);
      assert.equal(validWorkbenchResponse(`/api/tasks/${taskIdB}/delivery/retry-push`, "POST", retryRes.json), true);
      const retryBody = retryRes.json as unknown as DeliveryExecuteResponse;
      assert.equal(retryBody.delivery.status, "pushed");
      assert.equal(retryBody.delivery.commitSha, originalCommitShaB);
      assert.equal(listBareRemoteBranches(wsB.bareRemoteDir).get(`refs/heads/${targetBranchB}`), originalCommitShaB);
      const taskDone = (await apiJson(serverB2.url, `/api/tasks/${taskIdB}`, { cookie })).json["task"] as TaskView;
      assert.equal(taskDone.status, "completed");
    } finally {
      await serverB2.close();
      await wsB.cleanup();
    }
  });
});
