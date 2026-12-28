import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { RoleConfigService, type ProjectConfigurationContext } from "../src/roleConfigService.js";
import { RoleConfigStore } from "../src/roleConfigStore.js";
import type { ConnectionView, RoleConfig, RoleTemplateRecord } from "../src/roleConfigTypes.js";
import { SqliteStateStore } from "../src/stateStore.js";
import { budgetPolicyFromTaskPolicy } from "../src/v02cPolicies.js";
import { V02COrchestrator } from "../src/v02cOrchestrator.js";
import { computeDeliveryRecordsBaselineRef, V02B_DEFAULT_RAW_REQUIREMENT } from "../src/v02bFixture.js";
import { buildV02CConfigSnapshot, runV02CFourRoleTask } from "../src/v02cRunner.js";
import { ProjectService, WorkbenchStore } from "../src/workbench.js";
import { WorkbenchTaskError, WorkbenchTaskService } from "../src/workbenchTaskService.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

async function createRepo(dir: string, name: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "tasks@example.invalid");
  git(dir, "config", "user.name", "Task Service Test");
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ name, scripts: { test: "node --test" } }));
  await writeFile(path.join(dir, "README.md"), `# ${name}\n`);
  git(dir, "add", ".");
  git(dir, "commit", "-m", "initial");
  return dir;
}

function connectionPayload(name: string, kind: "openai" | "gateway" | "deepseek"): Record<string, unknown> {
  if (kind === "openai") return {
    name, provider: "openai_direct", protocol: "openai_responses_compatible", authType: "account_session_home_env",
    sessionHomeEnvVar: `SOLOFORGE_${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_HOME`,
    billingMode: "subscription_quota", viaGateway: false, declaredUpstream: "OpenAI (ChatGPT Subscription)",
  };
  if (kind === "gateway") return {
    name, provider: "gemini_via_compatible_gateway", protocol: "anthropic_messages_compatible",
    baseUrlEnvVar: "SOLOFORGE_TASK_TEST_GEMINI_BASE_URL", authType: "auth_token_env", credentialEnvVar: "SOLOFORGE_TASK_TEST_GEMINI_TOKEN",
    billingMode: "gateway_billed", viaGateway: true, gatewayName: "Task Test Compatible Gateway", declaredUpstream: "gemini-api",
  };
  return {
    name, provider: "deepseek_official", protocol: "openai_responses_compatible", baseUrlEnvVar: "SOLOFORGE_TASK_TEST_DEEPSEEK_BASE_URL",
    authType: "api_key_env", credentialEnvVar: "SOLOFORGE_TASK_TEST_DEEPSEEK_KEY", billingMode: "api_pay_as_you_go",
    viaGateway: false, declaredUpstream: "DeepSeek Official",
  };
}

function createConnections(service: RoleConfigService): { designer: ConnectionView; developer: ConnectionView; tester: ConnectionView; reviewer: ConnectionView } {
  return {
    designer: service.createConnection(connectionPayload("Task OpenAI Designer", "openai")),
    developer: service.createConnection(connectionPayload("Task Gemini Developer", "gateway")),
    tester: service.createConnection(connectionPayload("Task DeepSeek Tester", "deepseek")),
    reviewer: service.createConnection(connectionPayload("Task OpenAI Reviewer", "openai")),
  };
}

function roleConfigs(connections: ReturnType<typeof createConnections>): Record<"designer" | "developer" | "tester" | "reviewer", RoleConfig> {
  return {
    designer: {
      toolKind: "codex_cli", connectionId: connections.designer.id, connectionVersion: connections.designer.configVersion,
      requestedModel: "gpt-task-designer", expectedModelFamily: "openai", strictModelVerification: true,
      timeoutMs: 60_000, maxLaunches: 1, permissionMode: "plan", allowedTools: ["Read"],
    },
    developer: {
      toolKind: "claude_code_cli", connectionId: connections.developer.id, connectionVersion: connections.developer.configVersion,
      requestedModel: "gemini-task-developer", expectedModelFamily: "gemini", strictModelVerification: true,
      timeoutMs: 60_000, maxLaunches: 2, permissionMode: "acceptEdits", allowedTools: ["Read", "Edit"],
    },
    tester: {
      toolKind: "codex_cli", connectionId: connections.tester.id, connectionVersion: connections.tester.configVersion,
      requestedModel: "deepseek-task-tester", expectedModelFamily: "deepseek", strictModelVerification: true,
      timeoutMs: 60_000, maxLaunches: 1, permissionMode: "plan", allowedTools: ["Read"],
    },
    reviewer: {
      toolKind: "codex_cli", connectionId: connections.reviewer.id, connectionVersion: connections.reviewer.configVersion,
      requestedModel: "gpt-task-reviewer", expectedModelFamily: "openai", strictModelVerification: true,
      timeoutMs: 60_000, maxLaunches: 1, permissionMode: "plan", allowedTools: ["Read"],
    },
  };
}

interface Fixture {
  readonly dir: string;
  readonly db: string;
  readonly evidenceDir: string;
  readonly repoA: string;
  readonly repoB: string;
  readonly projectAId: string;
  readonly projectBId: string;
  readonly template: RoleTemplateRecord;
  readonly connections: ReturnType<typeof createConnections>;
  readonly service: WorkbenchTaskService;
  readonly stateStore: SqliteStateStore;
  readonly roleConfigService: RoleConfigService;
  readonly projectService: ProjectService;
  readonly roleStore: RoleConfigStore;
  readonly projectStore: WorkbenchStore;
  readonly close: () => Promise<void>;
  readonly reopenService: () => Promise<{ service: WorkbenchTaskService; stateStore: SqliteStateStore; roleConfigService: RoleConfigService; projectService: ProjectService; roleStore: RoleConfigStore; projectStore: WorkbenchStore }>;
}

async function withFixture(run: (fixture: Fixture) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v03b1-service-"));
  const db = path.join(dir, "workbench.sqlite");
  const evidenceDir = path.join(dir, "task-evidence");
  const repoA = await createRepo(path.join(dir, "repo-a"), "task-repo-a");
  const repoB = await createRepo(path.join(dir, "repo-b"), "task-repo-b");
  const projectStore = new WorkbenchStore(db);
  const projectService = new ProjectService(projectStore);
  const projectA = await projectService.create({ path: repoA, name: "Task Project A" });
  const projectB = await projectService.create({ path: repoB, name: "Task Project B" });
  const roleStore = new RoleConfigStore(db);
  const makeRoleService = (store: RoleConfigStore): RoleConfigService => new RoleConfigService(store, {
    getProject: (id): ProjectConfigurationContext | null => {
      const project = projectStore.get(id);
      return project === null ? null : { id: project.id, name: project.name, hardLimits: project.hardLimits };
    },
    listProjects: () => projectStore.list().map((project) => ({ id: project.id, name: project.name })),
  });
  const roleConfigService = makeRoleService(roleStore);
  const connections = createConnections(roleConfigService);
  const template = roleConfigService.createTemplate({
    name: "Task Offline Four Roles", description: "offline task service fixture", independencePolicy: "independent_session",
    roles: roleConfigs(connections),
  });
  roleConfigService.saveProjectBinding(projectA.id, { templateId: template.id, templateVersion: template.configVersion });
  roleConfigService.saveProjectBinding(projectB.id, { templateId: template.id, templateVersion: template.configVersion });
  const stateStore = new SqliteStateStore({ dbPath: db });
  const service = new WorkbenchTaskService({
    store: projectStore,
    roleConfigService,
    stateStore,
    stateDbPath: db,
    evidenceBaseDir: evidenceDir,
    inspectProject: (projectPath) => projectService.inspect(projectPath),
  });
  const close = async (): Promise<void> => {
    await service.close();
    stateStore.close();
    roleStore.close();
    projectStore.close();
  };
  const reopenService = async () => {
    await close();
    const reopenedProjectStore = new WorkbenchStore(db);
    const reopenedProjectService = new ProjectService(reopenedProjectStore);
    const reopenedRoleStore = new RoleConfigStore(db);
    const reopenedRoleService = new RoleConfigService(reopenedRoleStore, {
      getProject: (id): ProjectConfigurationContext | null => {
        const project = reopenedProjectStore.get(id);
        return project === null ? null : { id: project.id, name: project.name, hardLimits: project.hardLimits };
      },
      listProjects: () => reopenedProjectStore.list().map((project) => ({ id: project.id, name: project.name })),
    });
    const reopenedStateStore = new SqliteStateStore({ dbPath: db });
    const reopenedService = new WorkbenchTaskService({
      store: reopenedProjectStore,
      roleConfigService: reopenedRoleService,
      stateStore: reopenedStateStore,
      stateDbPath: db,
      evidenceBaseDir: evidenceDir,
      inspectProject: (projectPath) => reopenedProjectService.inspect(projectPath),
    });
    return {
      service: reopenedService, stateStore: reopenedStateStore, roleConfigService: reopenedRoleService,
      projectService: reopenedProjectService, roleStore: reopenedRoleStore, projectStore: reopenedProjectStore,
    };
  };
  const fixture: Fixture = {
    dir, db, evidenceDir, repoA, repoB, projectAId: projectA.id, projectBId: projectB.id, template, connections,
    service, stateStore, roleConfigService, projectService, roleStore, projectStore, close, reopenService,
  };
  try { await run(fixture); } finally {
    try { await service.close(); } catch { /* An explicit test reopen may already have closed the original stores. */ }
    for (const store of [stateStore, roleStore, projectStore]) {
      try { store.close(); } catch { /* Already closed by reopen. */ }
    }
    await rm(dir, { recursive: true, force: true });
  }
}

function baseRequest(projectId: string) {
  return {
    projectId,
    title: "补全投递记录筛选",
    requirement: "在虚构投递记录列表增加只看结果不确定的筛选，刷新后保留筛选并保证清除后显示全部。",
    constraints: "只操作临时虚构副本，不修改登记仓库，不调用真实模型。",
    executionMode: "offline_mock_fixture",
    budgets: { maxStageMs: 120_000, maxTaskMs: 300_000, maxReworkRounds: 1, maxRoleStarts: 8, maxSafeRetries: 1, acceptCountAndTimeLimits: true },
  };
}

function createBody(preview: Awaited<ReturnType<WorkbenchTaskService["preview"]>>, request: Record<string, unknown>): Record<string, unknown> {
  return {
    ...request,
    projectConfigVersion: preview.project.configVersion,
    projectHeadSha: preview.project.headSha,
    repositoryIdentity: preview.project.repositoryIdentity,
    expectedPreviewDigest: preview.previewDigest,
  };
}

async function runCrashWorker(
  args: { readonly db: string; readonly evidenceDir: string; readonly body: Record<string, unknown>; readonly key: string; readonly mode?: "crash" },
): Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null; readonly stdout: string; readonly stderr: string }> {
  const worker = path.resolve(process.cwd(), "dist", "test", "v03b1CrashWorker.js");
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      worker,
      args.db,
      args.evidenceDir,
      JSON.stringify(args.body),
      args.key,
      ...(args.mode === undefined ? [] : [args.mode]),
    ], { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

describe("V03-B1 Workbench task service, SQLite and real V02-C orchestration", () => {
  it("creates, freezes, runs through V02-C, persists events/evidence and reopens without touching the registered repository", async () => {
    await withFixture(async (fixture) => {
      const originalPackage = await readFile(path.join(fixture.repoA, "package.json"), "utf8");
      const headBefore = git(fixture.repoA, "rev-parse", "HEAD");
      const request = baseRequest(fixture.projectAId);
      const preview = await fixture.service.preview(request);
      assert.equal(preview.checks.canCreate, true);
      assert.equal(preview.checks.blockers.length, 0);
      assert.equal(preview.execution.mode, "offline_mock_fixture");
      assert.equal(preview.execution.touchesRegisteredRepository, false);
      assert.equal(preview.execution.realDeliveryAuthorized, false);
      assert.equal(preview.configuration.roles.developer.display.modelVerified, false);
      assert.notEqual(preview.configuration.roles.developer.display.verificationStatus, "verified");
      assert.equal(preview.budgets.limits.maxStageMs, 120_000);
      assert.equal(preview.budgets.accounting.tokenUsage.value, null);
      assert.equal(preview.budgets.accounting.cost.totalUsd, null);
      assert.equal(preview.project.headSha, headBefore);

      const created = await fixture.service.create(createBody(preview, request), "service-create-key-0001");
      assert.equal(created.created, true);
      assert.equal(created.task.bindingIntegrity, "valid");
      assert.equal(created.task.binding?.project.headSha, headBefore);
      assert.equal(created.task.binding?.project.path, await realpath(fixture.repoA));
      assert.equal(created.task.binding?.configuration.snapshotId, created.task.configuration.snapshotId);
      assert.equal(created.task.binding?.authorization.realExecution, false);
      assert.equal(created.task.binding?.fixture.rawRequirement, V02B_DEFAULT_RAW_REQUIREMENT);
      assert.equal(created.task.binding?.fixture.acceptanceCriteria.length, 4);
      assert.equal(created.task.binding?.budgets.roleMaxLaunches.developer, 2);

      await fixture.service.waitForTask(created.task.taskId);
      const completed = fixture.service.get(created.task.taskId);
      assert.equal(completed.status, "ready_for_delivery");
      assert.equal(completed.result.fixtureStatus, "passed");
      assert.equal(completed.result.fixtureDeliveryEligible, true);
      assert.equal(completed.result.realDeliveryAuthorized, false);
      assert.equal(completed.result.integrityValid, true);
      assert.equal(completed.evidence.invalid, 0);
      assert.equal(completed.evidence.total >= 5, true);
      assert.equal(completed.progress.nodes.every((node) => node.status === "completed"), true);
      assert.equal(completed.progress.currentNode?.nodeType, "review");
      assert.equal(completed.usage?.modelApiRequests, 0);
      assert.equal(completed.usage?.costUsd, null);
      assert.equal(completed.usage?.costBasis, "unknown");
      assert.equal(completed.configuration.valid, true);
      assert.equal(completed.configuration.resolution?.independencePolicy, "independent_session");

      assert.equal(git(fixture.repoA, "rev-parse", "HEAD"), headBefore);
      assert.equal(await readFile(path.join(fixture.repoA, "package.json"), "utf8"), originalPackage);
      assert.equal(git(fixture.repoA, "status", "--porcelain"), "");
      const persisted = fixture.stateStore.getTask(created.task.taskId);
      assert.ok(persisted !== null);
      assert.equal(persisted.status, "ready_for_delivery");
      assert.equal(fixture.stateStore.listTasks().length, 1);
      assert.equal(fixture.stateStore.listEvents(created.task.taskId).some((event) => event.eventType === "task_created"), true);

      const reopened = await fixture.reopenService();
      try {
        const afterRestart = reopened.service.get(created.task.taskId);
        assert.equal(afterRestart.status, "ready_for_delivery");
        assert.equal(afterRestart.result.fixtureStatus, "passed");
        assert.equal(afterRestart.binding?.configuration.snapshotHash, completed.binding?.configuration.snapshotHash);
        assert.equal(reopened.roleConfigService.getSnapshot(completed.binding!.configuration.snapshotId).snapshotHash, completed.binding?.configuration.snapshotHash);
      } finally {
        await reopened.service.close();
        reopened.stateStore.close();
        reopened.roleStore.close();
        reopened.projectStore.close();
      }
    });
  });

  it("isolates single overrides per task and keeps frozen snapshots stable after later template edits", async () => {
    await withFixture(async (fixture) => {
      const base = baseRequest(fixture.projectAId);
      const overrides = { developer: { requestedModel: "gemini-task-single-override" } };
      const previewA = await fixture.service.preview({ ...base, overrides });
      assert.equal(previewA.configuration.roles.developer.config.requestedModel, "gemini-task-single-override");
      assert.equal(previewA.configuration.roles.developer.sources.requestedModel, "single_override");
      assert.equal(previewA.configuration.roles.reviewer.sources.requestedModel, "template");
      const previewB = await fixture.service.preview(baseRequest(fixture.projectBId));
      assert.equal(previewB.configuration.roles.developer.config.requestedModel, "gemini-task-developer");
      assert.equal(previewB.checks.canCreate, true);

      const created = await fixture.service.create(
        createBody(previewA, { ...base, overrides } as ReturnType<typeof baseRequest>),
        "service-override-key-0002",
      );
      await fixture.service.waitForTask(created.task.taskId);
      assert.equal(fixture.roleConfigService.getTemplate(fixture.template.id).roles.developer.requestedModel, "gemini-task-developer");
      assert.equal(fixture.roleConfigService.getProjectBinding(fixture.projectAId)?.roleOverrides.developer, undefined);
      const beforeEdit = fixture.service.get(created.task.taskId);
      assert.equal(beforeEdit.configuration.resolution?.roles.developer.display.requestedModel, "gemini-task-single-override");
      assert.equal(beforeEdit.configuration.resolution?.roles.developer.sources.requestedModel, "single_override");

      const changedTemplate = fixture.roleConfigService.updateTemplateRole(fixture.template.id, "designer", {
        expectedConfigVersion: fixture.template.configVersion,
        requestedModel: "gpt-task-designer-updated",
      });
      assert.equal(changedTemplate.configVersion, 2);
      const afterEdit = fixture.service.get(created.task.taskId);
      assert.equal(afterEdit.configuration.valid, true);
      assert.equal(afterEdit.configuration.resolution?.template.configVersion, 1);
      assert.equal(afterEdit.configuration.resolution?.roles.designer.display.requestedModel, "gpt-task-designer");
      assert.equal(afterEdit.configuration.resolution?.roles.developer.display.requestedModel, "gemini-task-single-override");
      assert.equal(afterEdit.binding?.configuration.snapshotId, beforeEdit.binding?.configuration.snapshotId);
    });
  });

  it("rejects stale previews, repository swaps, strict policy in mock mode, oversized budgets and unsafe modes before creating a task", async () => {
    await withFixture(async (fixture) => {
      const request = baseRequest(fixture.projectAId);
      const preview = await fixture.service.preview(request);
      await fixture.projectService.refresh(fixture.projectAId);
      await assert.rejects(
        () => fixture.service.create(createBody(preview, request), "service-stale-preview-0003"),
        (error: unknown) => error instanceof WorkbenchTaskError && error.statusCode === 409 && ["project_stale", "task_preview_stale"].includes(error.code),
      );
      assert.equal(fixture.stateStore.listTasks().length, 0);

      const beforeSwapSnapshots = fixture.roleConfigService.listSnapshots().length;
      const moved = `${fixture.repoA}-moved`;
      await rename(fixture.repoA, moved);
      await createRepo(fixture.repoA, "replacement-repository");
      await assert.rejects(
        () => fixture.service.preview(baseRequest(fixture.projectAId)),
        (error: unknown) => error instanceof WorkbenchTaskError && error.code === "repository_identity_mismatch",
      );
      assert.equal(fixture.roleConfigService.listSnapshots().length, beforeSwapSnapshots);
      assert.notEqual(fixture.projectService.get(fixture.projectAId).repositoryIdentity, null);

      await assert.rejects(
        () => fixture.service.preview({ ...request, budgets: { ...request.budgets, maxStageMs: 900_001 } }),
        (error: unknown) => error instanceof WorkbenchTaskError && error.code === "budget_exceeds_default",
      );
      await assert.rejects(
        () => fixture.service.preview({ ...request, executionMode: "real_repository_execution" }),
        (error: unknown) => error instanceof WorkbenchTaskError && error.code === "execution_mode_forbidden",
      );
      await assert.rejects(
        () => fixture.service.preview({ ...request, projectId: "/tmp/not-a-registered-project" }),
        (error: unknown) => error instanceof WorkbenchTaskError && error.statusCode === 404,
      );

      const strictTemplate = fixture.roleConfigService.createTemplate({
        name: "Strict Offline Blocked Template", description: "strict fixture", independencePolicy: "strict_cross_model",
        roles: roleConfigs(fixture.connections),
      });
      fixture.roleConfigService.saveProjectBinding(fixture.projectBId, { templateId: strictTemplate.id, templateVersion: strictTemplate.configVersion });
      const strictPreview = await fixture.service.preview(baseRequest(fixture.projectBId));
      assert.equal(strictPreview.configuration.independencePolicy, "strict_cross_model");
      assert.equal(strictPreview.checks.canCreate, false);
      assert.match(strictPreview.checks.blockers.join("\n"), /strict_cross_model/);
      await assert.rejects(
        () => fixture.service.create(createBody(strictPreview, baseRequest(fixture.projectBId)), "service-strict-blocked-0004"),
        (error: unknown) => error instanceof WorkbenchTaskError && error.code === "task_creation_blocked",
      );
      assert.equal(fixture.stateStore.listTasks().length, 0);
    });
  });

  it("makes idempotent concurrent creates single-writer, rejects changed payloads, recovers by key and never auto-resumes queued work after restart", async () => {
    await withFixture(async (fixture) => {
      const request = baseRequest(fixture.projectAId);
      const preview = await fixture.service.preview(request);
      const body = createBody(preview, request);
      const key = "service-idempotency-key-0005";
      const results = await Promise.all([
        fixture.service.create(body, key),
        fixture.service.create(body, key),
      ]);
      assert.equal(new Set(results.map((item) => item.task.taskId)).size, 1);
      assert.equal(results.filter((item) => item.created).length, 1);
      const taskId = results[0]!.task.taskId;
      await fixture.service.waitForTask(taskId);
      assert.equal(fixture.stateStore.listTasks().filter((task) => task.configSnapshot["v03b1"] !== undefined).length, 1);

      const replay = await fixture.service.create(body, key);
      assert.equal(replay.created, false);
      assert.equal(replay.task.taskId, taskId);
      assert.equal(fixture.service.findByIdempotencyKey(key)?.taskId, taskId);
      assert.equal(fixture.roleConfigService.listSnapshots().length, 1, "idempotent replay must not leave an extra snapshot");
      await assert.rejects(
        () => fixture.service.create({ ...body, title: "相同幂等键但内容不同" }, key),
        (error: unknown) => error instanceof WorkbenchTaskError && error.code === "idempotency_conflict",
      );

      const completedRecord = fixture.stateStore.getTask(taskId);
      assert.ok(completedRecord !== null);
      const clone = structuredClone(completedRecord.configSnapshot) as Record<string, unknown>;
      const rawBinding = structuredClone(clone["v03b1"]) as Record<string, unknown>;
      const pendingId = "task-v03b1-restart-pending-0005";
      rawBinding["taskId"] = pendingId;
      clone["v03b1"] = rawBinding;
      const evidenceDir = path.join(fixture.evidenceDir, pendingId);
      const orchestrator = new V02COrchestrator(fixture.stateStore, evidenceDir);
      orchestrator.createTask({
        taskId: pendingId,
        workspaceKey: `v03b1-offline-${pendingId}`,
        baselineRef: completedRecord.baselineRef,
        rawRequirement: V02B_DEFAULT_RAW_REQUIREMENT,
        configSnapshot: clone,
        budgetPolicy: budgetPolicyFromTaskPolicy(orchestrator.getPolicy(taskId)),
        evidenceDir,
        limits: { maxStageMs: 120_000, maxTaskMs: 300_000, maxReworkRounds: 1, maxRoleStarts: 8, maxSafeRetries: 1, decisionTtlMs: 86_400_000 },
      });

      const reopened = await fixture.reopenService();
      try {
        await new Promise((resolve) => setTimeout(resolve, 120));
        const pending = reopened.service.get(pendingId);
        assert.equal(pending.status, "queued");
        assert.equal(pending.recovery.inFlight, false);
        assert.equal(pending.recovery.viewOnlyAfterRestart, true);
        assert.notEqual(pending.recovery.notice, null);
        assert.equal(reopened.stateStore.listNodes(pendingId).every((node) => node.status === "ready"), true);
        assert.equal(reopened.stateStore.listAttempts(pendingId).length, 0);
        assert.equal(reopened.service.get(taskId).status, "ready_for_delivery");
      } finally {
        await reopened.service.close();
        reopened.stateStore.close();
        reopened.roleStore.close();
        reopened.projectStore.close();
      }
    });
  });

  it("treats whitespace and line-ending equivalents as the same idempotent intent but permits a new key after completion", async () => {
    await withFixture(async (fixture) => {
      const rawRequest: Record<string, unknown> = {
        ...baseRequest(fixture.projectAId),
        title: "  规范化等价幂等任务  ",
        requirement: "第一行\r\n第二行  ",
        constraints: " \r\n  ",
      };
      const normalizedRequest: Record<string, unknown> = {
        ...baseRequest(fixture.projectAId),
        title: "规范化等价幂等任务",
        requirement: "第一行\n第二行",
        constraints: null,
      };
      const rawPreview = await fixture.service.preview(rawRequest);
      const normalizedPreview = await fixture.service.preview(normalizedRequest);
      assert.equal(normalizedPreview.previewDigest, rawPreview.previewDigest);
      assert.equal(normalizedPreview.request.title, "规范化等价幂等任务");
      assert.equal(normalizedPreview.request.requirement, "第一行\n第二行");
      assert.equal(normalizedPreview.request.constraints, null);

      const key = "service-normalized-equivalent-0001";
      const first = await fixture.service.create(createBody(rawPreview, rawRequest), key);
      await fixture.service.waitForTask(first.task.taskId);
      const replay = await fixture.service.create(createBody(normalizedPreview, normalizedRequest), key);
      assert.equal(replay.created, false);
      assert.equal(replay.task.taskId, first.task.taskId);
      assert.equal(replay.task.binding?.constraints, null);

      const deliberateNew = await fixture.service.create(createBody(normalizedPreview, normalizedRequest), "service-normalized-new-task-0002");
      assert.equal(deliberateNew.created, true);
      assert.notEqual(deliberateNew.task.taskId, first.task.taskId);
      await fixture.service.waitForTask(deliberateNew.task.taskId);
      assert.equal(fixture.stateStore.listTasks().filter((task) => task.configSnapshot["v03b1"] !== undefined).length, 2);
    });
  });

  it("keeps a finished report readable as a blocked diagnostic when its evidence file is damaged", async () => {
    await withFixture(async (fixture) => {
      const request = baseRequest(fixture.projectAId);
      const preview = await fixture.service.preview(request);
      const created = await fixture.service.create(createBody(preview, request), "service-corrupt-evidence-0006");
      await fixture.service.waitForTask(created.task.taskId);
      const complete = fixture.service.get(created.task.taskId);
      assert.equal(complete.result.integrityValid, true);
      assert.ok(complete.binding !== null);
      assert.ok(complete.result.reportPath !== null);
      const reportAbs = path.join(fixture.evidenceDir, created.task.taskId, complete.result.reportPath);
      await writeFile(reportAbs, "{\"damaged\":true}\n", "utf8");

      const damaged = fixture.service.get(created.task.taskId);
      assert.equal(damaged.taskId, created.task.taskId);
      assert.equal(damaged.result.integrityValid, false);
      assert.equal(damaged.result.fixtureDeliveryEligible, false);
      assert.equal(damaged.result.realDeliveryAuthorized, false);
      assert.equal(damaged.evidence.invalid >= 1, true);
      assert.equal(damaged.evidence.diagnostics.some((item) => item.filePath === complete.result.reportPath), true);
      assert.equal(damaged.configuration.valid, true);
    });
  });

  it("blocks every runtime path that overlaps the registered repository through direct paths or symlinks", async () => {
    await withFixture(async (fixture) => {
      const request = baseRequest(fixture.projectAId);
      const directEvidence = path.join(fixture.repoA, ".soloforge", "task-evidence");
      const repoAlias = path.join(fixture.dir, "registered-repo-alias");
      await symlink(fixture.repoA, repoAlias, "dir");
      const symlinkedEvidence = path.join(repoAlias, ".soloforge", "task-evidence");
      const unsafeStateDb = path.join(fixture.repoA, ".soloforge", "runner-state.sqlite");
      const attempts: Array<{ readonly label: string; readonly evidenceDir: string; readonly stateDbPath: string }> = [
        { label: "evidence", evidenceDir: directEvidence, stateDbPath: fixture.db },
        { label: "symlinked evidence", evidenceDir: symlinkedEvidence, stateDbPath: fixture.db },
        { label: "database", evidenceDir: fixture.evidenceDir, stateDbPath: unsafeStateDb },
      ];

      for (const [index, attempt] of attempts.entries()) {
        const unsafeService = new WorkbenchTaskService({
          store: fixture.projectStore,
          roleConfigService: fixture.roleConfigService,
          stateStore: fixture.stateStore,
          stateDbPath: attempt.stateDbPath,
          evidenceBaseDir: attempt.evidenceDir,
          inspectProject: (projectPath) => fixture.projectService.inspect(projectPath),
        });
        const preview = await unsafeService.preview(request);
        assert.equal(preview.checks.canCreate, false, `${attempt.label} must be blocked during preview`);
        assert.match(preview.checks.blockers.join("\n"), /路径.*重叠|重叠.*路径/, `${attempt.label} must expose a path-overlap blocker`);
        await assert.rejects(
          () => unsafeService.create(createBody(preview, request), `unsafe-path-isolation-${String(index)}`),
          (error: unknown) => error instanceof WorkbenchTaskError && error.code === "runtime_path_overlap",
        );
      }

      assert.equal(existsSync(path.join(fixture.repoA, ".soloforge")), false, "blocked tasks must not create .soloforge in the registered repository");
      assert.equal(git(fixture.repoA, "status", "--porcelain"), "");
      assert.equal(fixture.stateStore.listTasks().length, 0);
    });
  });

  it("enforces persisted per-role launch limits before dispatching a second Developer start", async () => {
    await withFixture(async (fixture) => {
      const roles = roleConfigs(fixture.connections);
      const limited = fixture.roleConfigService.createTemplate({
        name: "Task Developer One Launch",
        description: "per-role launch quota counterexample",
        independencePolicy: "independent_session",
        roles: { ...roles, developer: { ...roles.developer, maxLaunches: 1 } },
      });
      fixture.roleConfigService.saveProjectBinding(fixture.projectBId, {
        templateId: limited.id,
        templateVersion: limited.configVersion,
      });
      const request = baseRequest(fixture.projectBId);
      const preview = await fixture.service.preview(request);
      assert.equal(preview.budgets.roleMaxLaunches.developer, 1);
      const created = await fixture.service.create(createBody(preview, request), "service-role-limit-developer-1");
      await fixture.service.waitForTask(created.task.taskId);

      const blocked = fixture.service.get(created.task.taskId);
      assert.equal(blocked.status, "blocked");
      assert.equal(blocked.failureCode, "execution_limit_exceeded");
      assert.equal(blocked.result.fixtureDeliveryEligible, false);
      assert.notEqual(blocked.result.fixtureStatus, "passed");
      assert.equal(blocked.binding?.budgets.roleMaxLaunches.developer, 1);
      assert.equal(blocked.usage?.roleStartsByRole.developer, 1);
      assert.equal(blocked.usage?.roleStarts, 3);
      assert.equal(blocked.usage?.roleLaunchLimits.developer, 1);
      const storedRoleLimits = fixture.stateStore.getTask(created.task.taskId)?.configSnapshot["v02c"];
      if (storedRoleLimits === null || typeof storedRoleLimits !== "object" || Array.isArray(storedRoleLimits)) {
        throw new Error("persisted V02-C config snapshot must be an object");
      }
      const storedRoleLimitsRecord = storedRoleLimits as Record<string, unknown>;
      assert.equal((storedRoleLimitsRecord["roleMaxLaunches"] as Record<string, unknown>)["developer"], 1);
      const denial = fixture.stateStore.listEvents(created.task.taskId).find(
        (event) => event.eventType === "execution_limit_reached" && event.payload["stage"] === "pre_dispatch",
      );
      assert.ok(denial !== undefined, "quota denial must be persisted before dispatch");
      assert.match(String(denial.payload["reason"]), /Developer|developer/);
      const denialUsage = denial.payload["usage"] as Record<string, unknown>;
      assert.equal((denialUsage["roleStartsByRole"] as Record<string, unknown>)["developer"], 1);
      assert.equal((denialUsage["roleLaunchLimits"] as Record<string, unknown>)["developer"], 1);
      assert.equal(fixture.stateStore.listAttempts(created.task.taskId).filter((attempt) => attempt.role === "developer").length, 1);
    });
  });

  it("withdraws the current conclusion when the final candidate's required verification evidence is damaged", async () => {
    await withFixture(async (fixture) => {
      const request = baseRequest(fixture.projectAId);
      const preview = await fixture.service.preview(request);
      const created = await fixture.service.create(createBody(preview, request), "service-final-evidence-chain-1");
      await fixture.service.waitForTask(created.task.taskId);
      const complete = fixture.service.get(created.task.taskId);
      assert.equal(complete.result.fixtureDeliveryEligible, true);
      const finalCandidate = [...fixture.stateStore.listCandidates(created.task.taskId)].sort((a, b) => b.round - a.round)[0];
      assert.ok(finalCandidate !== undefined);
      const required = fixture.stateStore.listEvidences(created.task.taskId).find(
        (evidence) => evidence.evidenceType === "verification_report" && evidence.candidateId === finalCandidate.candidateId,
      );
      assert.ok(required !== undefined);
      const requiredAbs = path.join(fixture.evidenceDir, created.task.taskId, required.filePath);
      await writeFile(requiredAbs, `${await readFile(requiredAbs, "utf8")}\n`, "utf8");

      const damaged = fixture.service.get(created.task.taskId);
      assert.equal(damaged.status, "ready_for_delivery", "the historical task status remains readable");
      assert.equal(damaged.result.fixtureStatus, null, "current conclusion must not reuse the historical pass");
      assert.equal(damaged.result.fixtureDeliveryEligible, false);
      assert.equal(damaged.evidence.invalid >= 1, true);
      assert.notEqual(damaged.result.diagnostic, null);
      assert.match(String(damaged.result.diagnostic?.message), /verification|验证|证据/);
      const listed = fixture.service.list().find((item) => item.taskId === created.task.taskId);
      assert.equal(listed?.result.fixtureDeliveryEligible, false);
      assert.equal(listed?.result.verification, "unchecked");
      assert.deepEqual(fixture.service.get(created.task.taskId).result.diagnostic, damaged.result.diagnostic);
    });
  });

  it("does not revoke the final conclusion for damaged evidence that is not required by the current candidate", async () => {
    await withFixture(async (fixture) => {
      const request = baseRequest(fixture.projectAId);
      const preview = await fixture.service.preview(request);
      const created = await fixture.service.create(createBody(preview, request), "service-obsolete-candidate-evidence-1");
      await fixture.service.waitForTask(created.task.taskId);
      const candidates = [...fixture.stateStore.listCandidates(created.task.taskId)].sort((a, b) => a.round - b.round);
      const obsolete = candidates[0];
      assert.ok(obsolete !== undefined);
      const obsoleteDiff = fixture.stateStore.listEvidences(created.task.taskId).find(
        (evidence) => evidence.evidenceType === "candidate_diff" && evidence.candidateId === obsolete.candidateId,
      );
      assert.ok(obsoleteDiff !== undefined);
      await writeFile(path.join(fixture.evidenceDir, created.task.taskId, obsoleteDiff.filePath), "damaged old candidate diff\n", "utf8");

      const current = fixture.service.get(created.task.taskId);
      assert.equal(current.evidence.invalid >= 1, true, "the obsolete diagnostic stays visible");
      assert.equal(current.result.fixtureDeliveryEligible, true, "unused old-candidate evidence must not revoke the current result");
      assert.equal(current.result.fixtureStatus, "passed");
    });
  });

  it("blocks a passing task when its bound configuration snapshot is corrupted", async () => {
    await withFixture(async (fixture) => {
      const request = baseRequest(fixture.projectAId);
      const preview = await fixture.service.preview(request);
      const created = await fixture.service.create(createBody(preview, request), "service-corrupt-config-snapshot-1");
      await fixture.service.waitForTask(created.task.taskId);
      const complete = fixture.service.get(created.task.taskId);
      assert.equal(complete.result.fixtureDeliveryEligible, true);
      const snapshotId = complete.configuration.snapshotId;
      assert.ok(snapshotId !== null);
      const rawDb = new DatabaseSync(fixture.db);
      const row = rawDb.prepare("SELECT payload_json FROM workbench_config_snapshots WHERE id=?").get(snapshotId) as { payload_json: string };
      const payload = JSON.parse(row.payload_json) as { resolution: { independencePolicy: string } };
      payload.resolution.independencePolicy = "strict_cross_model";
      rawDb.prepare("UPDATE workbench_config_snapshots SET payload_json=? WHERE id=?").run(JSON.stringify(payload), snapshotId);
      rawDb.close();

      const damaged = fixture.service.get(created.task.taskId);
      assert.equal(damaged.configuration.valid, false);
      assert.equal(damaged.result.fixtureDeliveryEligible, false);
      assert.equal(damaged.result.fixtureStatus, null);
      assert.equal(damaged.result.realDeliveryAuthorized, false);
      assert.match(String(damaged.result.diagnostic?.message), /快照|snapshot/i);
      assert.equal(fixture.service.list().find((item) => item.taskId === created.task.taskId)?.result.fixtureDeliveryEligible, false);
    });
  });

  it("rejects tampered task bindings for valid reads, idempotent recovery and task replay", async () => {
    await withFixture(async (fixture) => {
      const request = baseRequest(fixture.projectAId);
      const preview = await fixture.service.preview(request);
      const body = createBody(preview, request);
      const key = "service-binding-integrity-0001";
      const created = await fixture.service.create(body, key);
      await fixture.service.waitForTask(created.task.taskId);
      const rawDb = new DatabaseSync(fixture.db);
      const row = rawDb.prepare("SELECT config_snapshot_json FROM tasks WHERE task_id=?").get(created.task.taskId) as { config_snapshot_json: string };
      const original = row.config_snapshot_json;
      const tampered = JSON.parse(original) as { v03b1: { requirement: string; budgets: { roleMaxLaunches: { developer: number } }; executionMode: string } };
      tampered.v03b1.requirement = `${tampered.v03b1.requirement}（被篡改）`;
      rawDb.prepare("UPDATE tasks SET config_snapshot_json=? WHERE task_id=?").run(JSON.stringify(tampered), created.task.taskId);

      const invalid = fixture.service.get(created.task.taskId);
      assert.equal(invalid.bindingIntegrity, "invalid");
      assert.equal(invalid.result.fixtureDeliveryEligible, false);
      assert.notEqual(invalid.result.diagnostic, null);
      assert.throws(
        () => fixture.service.findByIdempotencyKey(key),
        (error: unknown) => error instanceof WorkbenchTaskError && error.code === "idempotency_state_conflict",
      );
      await assert.rejects(
        () => fixture.service.create(body, key),
        (error: unknown) => error instanceof WorkbenchTaskError &&
          (error.code === "idempotency_state_conflict" || error.code === "idempotency_conflict"),
      );

      const restore = JSON.parse(original) as { v03b1: { budgets: { roleMaxLaunches: { developer: number } }; executionMode: string } };
      restore.v03b1.budgets.roleMaxLaunches.developer = 4;
      rawDb.prepare("UPDATE tasks SET config_snapshot_json=? WHERE task_id=?").run(JSON.stringify(restore), created.task.taskId);
      assert.equal(fixture.service.get(created.task.taskId).bindingIntegrity, "invalid");

      const wrongMode = JSON.parse(original) as { v03b1: { executionMode: string } };
      wrongMode.v03b1.executionMode = "real_cli";
      rawDb.prepare("UPDATE tasks SET config_snapshot_json=? WHERE task_id=?").run(JSON.stringify(wrongMode), created.task.taskId);
      rawDb.close();
      assert.equal(fixture.service.get(created.task.taskId).bindingIntegrity, "invalid");
      assert.equal(fixture.stateStore.listTasks().length, 1);
    });
  });

  it("withholds delivery eligibility from failed, blocked and cancelled tasks while preserving historical evidence", async () => {
    await withFixture(async (fixture) => {
      const request = baseRequest(fixture.projectAId);
      const preview = await fixture.service.preview(request);
      const key = "service-terminal-status-gate-0001";
      const created = await fixture.service.create(createBody(preview, request), key);
      await fixture.service.waitForTask(created.task.taskId);
      const completed = fixture.service.get(created.task.taskId);
      assert.equal(completed.result.fixtureDeliveryEligible, true);
      assert.equal(completed.result.fixtureStatus, "passed");
      const reportPath = completed.result.reportPath;
      const evidenceTotal = completed.evidence.total;
      const rawDb = new DatabaseSync(fixture.db);
      try {
        for (const [status, failureCode] of [["failed", "historical_failure"], ["blocked", "historical_block"], ["cancelled", "historical_cancel"]] as const) {
          rawDb.prepare("UPDATE tasks SET status=?, failure_code=?, status_reason=? WHERE task_id=?")
            .run(status, failureCode, "historical report retained for diagnostics", created.task.taskId);
          const current = fixture.service.get(created.task.taskId);
          assert.equal(current.status, status);
          assert.equal(current.result.fixtureDeliveryEligible, false, `${status} must not inherit a historical pass`);
          assert.equal(current.result.fixtureStatus, null, `${status} must not expose a current passed conclusion`);
          assert.equal(current.result.diagnostic?.code, "task_status_not_eligible");
          assert.equal(current.result.reportPath, reportPath, "historical report reference must remain readable");
          assert.equal(current.evidence.total, evidenceTotal, "historical evidence must not be deleted");
          const listed = fixture.service.list().find((item) => item.taskId === created.task.taskId);
          assert.equal(listed?.result.fixtureDeliveryEligible, false);
          const recovered = fixture.service.findByIdempotencyKey(key);
          assert.equal(recovered?.taskId, created.task.taskId);
          assert.equal(recovered?.result.fixtureDeliveryEligible, false);
        }
      } finally {
        rawDb.close();
      }
    });
  });

  it("blocks project A task runtime paths that overlap any other registered project, including git metadata and aliases", async () => {
    await withFixture(async (fixture) => {
      const request = baseRequest(fixture.projectAId);
      const repoBAlias = path.join(fixture.dir, "registered-project-b-alias");
      await symlink(fixture.repoB, repoBAlias, "dir");
      const attempts = [
        { label: "project B worktree", evidenceDir: path.join(fixture.repoB, ".soloforge", "task-evidence"), stateDbPath: fixture.db },
        { label: "project B gitDir/commonDir", evidenceDir: path.join(fixture.repoB, ".git", "soloforge-evidence"), stateDbPath: fixture.db },
        { label: "project B symlink alias", evidenceDir: path.join(repoBAlias, ".git", "soloforge-evidence"), stateDbPath: fixture.db },
        { label: "state database in project B", evidenceDir: fixture.evidenceDir, stateDbPath: path.join(fixture.repoB, ".git", "v03b1-state.sqlite") },
      ];
      for (const [index, attempt] of attempts.entries()) {
        const unsafeService = new WorkbenchTaskService({
          store: fixture.projectStore,
          roleConfigService: fixture.roleConfigService,
          stateStore: fixture.stateStore,
          stateDbPath: attempt.stateDbPath,
          evidenceBaseDir: attempt.evidenceDir,
          inspectProject: (projectPath) => fixture.projectService.inspect(projectPath),
        });
        const preview = await unsafeService.preview(request);
        assert.equal(preview.checks.canCreate, false, `${attempt.label} must be blocked even though the task targets project A`);
        assert.match(preview.checks.blockers.join("\n"), /runtime_path_overlap/);
        await assert.rejects(
          () => unsafeService.create(createBody(preview, request), `service-cross-project-path-${String(index)}`),
          (error: unknown) => error instanceof WorkbenchTaskError && error.code === "runtime_path_overlap",
        );
        await unsafeService.close();
      }

      const originalTmp = process.env["TMPDIR"];
      process.env["TMPDIR"] = fixture.repoB;
      try {
        const workspaceInsideB = new WorkbenchTaskService({
          store: fixture.projectStore,
          roleConfigService: fixture.roleConfigService,
          stateStore: fixture.stateStore,
          stateDbPath: fixture.db,
          evidenceBaseDir: fixture.evidenceDir,
          inspectProject: (projectPath) => fixture.projectService.inspect(projectPath),
        });
        const preview = await workspaceInsideB.preview(request);
        assert.equal(preview.checks.canCreate, false, "temporary workspace under project B worktreeRoot must be blocked for a project A task");
        await assert.rejects(
          () => workspaceInsideB.create(createBody(preview, request), "service-cross-project-workspace"),
          (error: unknown) => error instanceof WorkbenchTaskError && error.code === "runtime_path_overlap",
        );
        await workspaceInsideB.close();
      } finally {
        if (originalTmp === undefined) delete process.env["TMPDIR"];
        else process.env["TMPDIR"] = originalTmp;
      }

      assert.equal(existsSync(path.join(fixture.repoB, ".soloforge")), false);
      assert.equal(existsSync(path.join(fixture.repoB, ".git", "soloforge-evidence")), false);
      assert.equal(existsSync(path.join(fixture.repoB, ".git", "v03b1-state.sqlite")), false);
      assert.equal(git(fixture.repoB, "status", "--porcelain"), "");
      assert.equal(fixture.stateStore.listTasks().length, 0);
    });
  });

  it("validates a complete independent digest over every frozen binding field without consulting live project metadata", async () => {
    await withFixture(async (fixture) => {
      const request = baseRequest(fixture.projectAId);
      const preview = await fixture.service.preview(request);
      const body = createBody(preview, request);
      const key = "service-complete-binding-digest-0001";
      const created = await fixture.service.create(body, key);
      await fixture.service.waitForTask(created.task.taskId);
      const rawDb = new DatabaseSync(fixture.db);
      const row = rawDb.prepare("SELECT config_snapshot_json FROM tasks WHERE task_id=?").get(created.task.taskId) as { config_snapshot_json: string };
      const original = row.config_snapshot_json;
      type TamperTarget = {
        v03b1: {
          title: string;
          constraints: string | null;
          project: { path: string; rootPath: string; headSha: string; configVersion: number; repositoryIdentity: { worktreeRoot: { inode: string } } };
          idempotency: { keyHash: string };
        };
        v03b1BindingDigest?: string;
      };
      const mutations: ReadonlyArray<{ readonly label: string; readonly mutate: (value: TamperTarget) => void }> = [
        { label: "title", mutate: (value) => { value.v03b1.title = `${value.v03b1.title}（篡改）`; } },
        { label: "constraints", mutate: (value) => { value.v03b1.constraints = value.v03b1.constraints === null ? "篡改约束" : `${value.v03b1.constraints}（篡改）`; } },
        { label: "project identity", mutate: (value) => { value.v03b1.project.repositoryIdentity.worktreeRoot.inode = "999999999"; } },
        { label: "HEAD", mutate: (value) => { value.v03b1.project.headSha = `${value.v03b1.project.headSha.startsWith("0") ? "1" : "0"}${value.v03b1.project.headSha.slice(1)}`; } },
        { label: "configVersion", mutate: (value) => { value.v03b1.project.configVersion += 1; } },
        { label: "path", mutate: (value) => { value.v03b1.project.path = `${value.v03b1.project.path}-alias`; value.v03b1.project.rootPath = `${value.v03b1.project.rootPath}-alias`; } },
        { label: "idempotency association", mutate: (value) => { value.v03b1.idempotency.keyHash = "0".repeat(64); } },
      ];
      try {
        for (const mutation of mutations) {
          const tampered = JSON.parse(original) as TamperTarget;
          mutation.mutate(tampered);
          rawDb.prepare("UPDATE tasks SET config_snapshot_json=? WHERE task_id=?").run(JSON.stringify(tampered), created.task.taskId);
          const view = fixture.service.get(created.task.taskId);
          assert.equal(view.bindingIntegrity, "invalid", `${mutation.label} tampering must invalidate the frozen binding`);
          assert.equal(view.result.fixtureDeliveryEligible, false);
          const listed = fixture.service.list().find((item) => item.taskId === created.task.taskId);
          assert.equal(listed?.bindingIntegrity, "invalid", `${mutation.label} tampering must fail closed in the task list`);
          assert.equal(listed?.result.fixtureDeliveryEligible, false);
          assert.throws(
            () => fixture.service.findByIdempotencyKey(key),
            (error: unknown) => error instanceof WorkbenchTaskError && (error.code === "idempotency_state_conflict" || error.code === "idempotency_conflict"),
          );
          await assert.rejects(
            () => fixture.service.create(body, key),
            (error: unknown) => error instanceof WorkbenchTaskError && (error.code === "idempotency_state_conflict" || error.code === "idempotency_conflict"),
          );
          rawDb.prepare("UPDATE tasks SET config_snapshot_json=? WHERE task_id=?").run(original, created.task.taskId);
        }
      } finally {
        rawDb.close();
      }
      const restored = fixture.service.get(created.task.taskId);
      assert.equal(restored.bindingIntegrity, "valid");
      assert.equal(restored.result.fixtureDeliveryEligible, true);
      const verifiedSnapshot = fixture.stateStore.getTask(created.task.taskId)?.configSnapshot;
      assert.match(String(verifiedSnapshot?.["v03b1BindingDigest"]), /^[0-9a-f]{64}$/);

      const movedRepository = `${fixture.repoA}-moved`;
      await rename(fixture.repoA, movedRepository);
      await symlink(movedRepository, fixture.repoA, "dir");
      assert.equal(fixture.service.get(created.task.taskId).bindingIntegrity, "valid", "a live path alias change must not reinterpret frozen binding paths");
      assert.equal(fixture.service.findByIdempotencyKey(key)?.bindingIntegrity, "valid");

      const liveProject = fixture.projectService.update(fixture.projectAId, {
        expectedConfigVersion: preview.project.configVersion,
        name: "项目 A 登记名称已更新",
        notes: "历史任务不应读取当前登记名称来重算完整性",
      });
      assert.equal(fixture.service.get(created.task.taskId).bindingIntegrity, "valid");
      assert.equal(fixture.service.findByIdempotencyKey(key)?.taskId, created.task.taskId);
      fixture.projectService.remove(fixture.projectAId, liveProject.configVersion);
      const afterRemoval = fixture.service.get(created.task.taskId);
      assert.equal(afterRemoval.bindingIntegrity, "valid", "deleting a live project must not reinterpret its frozen task binding");
      assert.equal(afterRemoval.result.fixtureDeliveryEligible, true);
      assert.equal(fixture.service.findByIdempotencyKey(key)?.taskId, created.task.taskId);
    });
  });

  it("keeps historical task integrity valid across TMPDIR changes while actual resume safety is evaluated separately", async () => {
    await withFixture(async (fixture) => {
      const originalTmp = process.env["TMPDIR"];
      const oldTmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v03b1-old-tmp-"));
      const newTmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v03b1-new-tmp-"));
      let reopened: Awaited<ReturnType<Fixture["reopenService"]>> | null = null;
      try {
        process.env["TMPDIR"] = oldTmp;
        const request = baseRequest(fixture.projectAId);
        const preview = await fixture.service.preview(request);
        const key = "service-tmpdir-history-0001";
        const created = await fixture.service.create(createBody(preview, request), key);
        await fixture.service.waitForTask(created.task.taskId);
        const beforeRestart = fixture.service.get(created.task.taskId);
        assert.equal(beforeRestart.bindingIntegrity, "valid");
        assert.equal(beforeRestart.result.fixtureDeliveryEligible, true);
        const frozenWorkspace = beforeRestart.binding?.configuration.snapshotId;
        assert.ok(frozenWorkspace !== undefined);

        process.env["TMPDIR"] = newTmp;
        reopened = await fixture.reopenService();
        const restored = reopened.service.get(created.task.taskId);
        assert.equal(restored.bindingIntegrity, "valid", "historical binding integrity must not depend on the current TMPDIR");
        assert.equal(restored.configuration.valid, true);
        assert.equal(restored.result.fixtureDeliveryEligible, true);
        assert.equal(reopened.service.findByIdempotencyKey(key)?.taskId, created.task.taskId);
        assert.equal(reopened.service.list().some((item) => item.taskId === created.task.taskId && item.bindingIntegrity === "valid"), true);
      } finally {
        if (reopened !== null) {
          await reopened.service.close();
          for (const store of [reopened.stateStore, reopened.roleStore, reopened.projectStore]) {
            try { store.close(); } catch { /* Already closed. */ }
          }
        }
        if (originalTmp === undefined) delete process.env["TMPDIR"];
        else process.env["TMPDIR"] = originalTmp;
        await rm(oldTmp, { recursive: true, force: true });
        await rm(newTmp, { recursive: true, force: true });
      }
    });
  });

  it("blocks actual resume when the persisted temporary workspace is outside the current TMPDIR", async () => {
    await withFixture(async (fixture) => {
      const originalTmp = process.env["TMPDIR"];
      const oldTmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v03b1-resume-old-tmp-"));
      const newTmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v03b1-resume-new-tmp-"));
      try {
        process.env["TMPDIR"] = oldTmp;
        const taskId = "task-v03b1-resume-env-0001";
        const workspaceKey = `v03b1-offline-${taskId}`;
        const taskEvidenceDir = path.join(fixture.evidenceDir, taskId);
        const workspaceParent = path.join(oldTmp, "soloforge-v03b1-workspaces", taskId);
        const limits = {
          maxStageMs: 120_000, maxTaskMs: 300_000, maxReworkRounds: 1,
          maxRoleStarts: 8, maxSafeRetries: 1, decisionTtlMs: 86_400_000,
        } as const;
        const configSnapshot = buildV02CConfigSnapshot({
          workspaceKey, evidenceDir: taskEvidenceDir, independencePolicy: "independent_session",
          timeoutMs: limits.maxStageMs, baselineRef: computeDeliveryRecordsBaselineRef(), scenario: "normal",
          limits, faults: {}, tempWorkspaceParent: workspaceParent,
        });
        new V02COrchestrator(fixture.stateStore, taskEvidenceDir).createTask({
          taskId, workspaceKey, baselineRef: computeDeliveryRecordsBaselineRef(),
          rawRequirement: V02B_DEFAULT_RAW_REQUIREMENT, configSnapshot, evidenceDir: taskEvidenceDir, limits,
        });

        process.env["TMPDIR"] = newTmp;
        const result = await runV02CFourRoleTask({
          taskId, stateDbPath: fixture.db, evidenceBaseDir: taskEvidenceDir, workspaceKey,
        });
        assert.equal(result.report?.status, "blocked");
        assert.equal(result.report?.failureCode, "temp_workspace_environment_changed");
        assert.equal(fixture.stateStore.getTask(taskId)?.status, "blocked");
        assert.equal(fixture.stateStore.listAttempts(taskId).length, 0, "environment rejection must happen before any role or verifier dispatch");
        assert.match(String(result.report?.stopReason), /TMPDIR|temporary workspace|临时工作区/i);
      } finally {
        if (originalTmp === undefined) delete process.env["TMPDIR"];
        else process.env["TMPDIR"] = originalTmp;
        await rm(oldTmp, { recursive: true, force: true });
        await rm(newTmp, { recursive: true, force: true });
      }
    });
  });

  it("commits the config snapshot and task atomically across a real SIGKILL and concurrent process retries", async () => {
    await withFixture(async (fixture) => {
      const request = baseRequest(fixture.projectAId);
      const preview = await fixture.service.preview(request);
      const body = createBody(preview, request);
      const key = "service-atomic-sigkill-retry-0001";
      await fixture.close();

      const crashed = await runCrashWorker({
        db: fixture.db, evidenceDir: fixture.evidenceDir, body, key, mode: "crash",
      });
      assert.equal(crashed.signal, "SIGKILL", `worker should be killed between snapshot and task insert: ${crashed.stderr}`);
      const afterCrash = new DatabaseSync(fixture.db);
      const crashTasks = Number((afterCrash.prepare("SELECT COUNT(*) AS count FROM tasks").get() as { count: number }).count);
      const crashSnapshots = Number((afterCrash.prepare("SELECT COUNT(*) AS count FROM workbench_config_snapshots").get() as { count: number }).count);
      afterCrash.close();
      assert.equal(crashTasks, 0, "the interrupted task transaction must roll back");
      assert.equal(crashSnapshots, 0, "the snapshot insert in the same transaction must roll back");

      const retries = await Promise.all([
        runCrashWorker({ db: fixture.db, evidenceDir: fixture.evidenceDir, body, key }),
        runCrashWorker({ db: fixture.db, evidenceDir: fixture.evidenceDir, body, key }),
      ]);
      for (const retry of retries) {
        assert.equal(retry.signal, null, retry.stderr);
        assert.equal(retry.code, 0, retry.stderr);
      }

      const reopenedProjectStore = new WorkbenchStore(fixture.db);
      const reopenedProjectService = new ProjectService(reopenedProjectStore);
      const reopenedRoleStore = new RoleConfigStore(fixture.db);
      const reopenedRoleService = new RoleConfigService(reopenedRoleStore, {
        getProject: (id): ProjectConfigurationContext | null => {
          const project = reopenedProjectStore.get(id);
          return project === null ? null : { id: project.id, name: project.name, hardLimits: project.hardLimits };
        },
        listProjects: () => reopenedProjectStore.list().map((project) => ({ id: project.id, name: project.name })),
      });
      const reopenedStateStore = new SqliteStateStore({ dbPath: fixture.db });
      const reopenedService = new WorkbenchTaskService({
        store: reopenedProjectStore,
        roleConfigService: reopenedRoleService,
        stateStore: reopenedStateStore,
        stateDbPath: fixture.db,
        evidenceBaseDir: fixture.evidenceDir,
        inspectProject: (projectPath) => reopenedProjectService.inspect(projectPath),
      });
      try {
        const tasks = reopenedStateStore.listTasks().filter((task) => task.configSnapshot["v03b1"] !== undefined);
        assert.equal(tasks.length, 1, "concurrent retries must converge on one task");
        assert.equal(reopenedRoleStore.listSnapshots().length, 1, "concurrent retries must converge on one snapshot");
        const restored = reopenedService.get(tasks[0]!.taskId);
        assert.equal(restored.bindingIntegrity, "valid");
        assert.equal(restored.result.fixtureDeliveryEligible, true);
        assert.equal(reopenedService.findByIdempotencyKey(key)?.taskId, tasks[0]!.taskId);
      } finally {
        await reopenedService.close();
        reopenedStateStore.close();
        reopenedRoleStore.close();
        reopenedProjectStore.close();
      }
    });
  });
});
