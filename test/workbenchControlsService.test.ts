import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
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
import { buildV02CConfigSnapshot, resumeV02CFourRoleTask, runV02CFourRoleTask } from "../src/v02cRunner.js";
import { V02C_LIMIT_DEFAULTS, type V02CFaults, type V02CLimits, type V02CScenario } from "../src/v02cTypes.js";
import { ProjectService, WorkbenchStore } from "../src/workbench.js";
import { WorkbenchReviewService } from "../src/workbenchReviewService.js";
import {
  V03B1_EXECUTION_MODE,
  V03B1_TASK_SCHEMA,
  WorkbenchTaskError,
  WorkbenchTaskService,
} from "../src/workbenchTaskService.js";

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

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

async function createGitRepo(dir: string, name: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "controls-service@example.invalid");
  git(dir, "config", "user.name", "Controls Service Test");
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ name, scripts: { test: "node --test" } }));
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
      baseUrlEnvVar: "SOLOFORGE_CTRL_TEST_GEMINI_URL",
      authType: "auth_token_env",
      credentialEnvVar: "SOLOFORGE_CTRL_TEST_GEMINI_TOKEN",
      billingMode: "gateway_billed",
      viaGateway: true,
      gatewayName: "Controls Test Gateway",
      declaredUpstream: "gemini-api",
    };
  }
  return {
    name,
    provider: "deepseek_official",
    protocol: "openai_responses_compatible",
    baseUrlEnvVar: "SOLOFORGE_CTRL_TEST_DEEPSEEK_URL",
    authType: "api_key_env",
    credentialEnvVar: "SOLOFORGE_CTRL_TEST_DEEPSEEK_KEY",
    billingMode: "api_pay_as_you_go",
    viaGateway: false,
    declaredUpstream: "DeepSeek Official",
  };
}

interface ControlsFixture {
  readonly tmp: string;
  readonly db: string;
  readonly evidenceDir: string;
  readonly repoDir: string;
  readonly projectId: string;
  readonly projectStore: WorkbenchStore;
  readonly projectService: ProjectService;
  readonly roleStore: RoleConfigStore;
  readonly roleConfigService: RoleConfigService;
  readonly stateStore: SqliteStateStore;
  readonly taskService: WorkbenchTaskService;
  readonly reviewService: WorkbenchReviewService;
  readonly seedScenarioTask: (options: {
    readonly key: string;
    readonly title: string;
    readonly scenario: V02CScenario;
    readonly limits?: Partial<V02CLimits>;
    readonly faults?: V02CFaults;
    readonly maxStagesToExecute?: number;
    readonly executeInitial?: boolean;
  }) => Promise<string>;
  readonly reopenServices: () => {
    readonly projectStore: WorkbenchStore;
    readonly roleStore: RoleConfigStore;
    readonly stateStore: SqliteStateStore;
    readonly taskService: WorkbenchTaskService;
    readonly reviewService: WorkbenchReviewService;
    readonly close: () => Promise<void>;
  };
  readonly cleanup: () => Promise<void>;
}

async function createFixture(): Promise<ControlsFixture> {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v03b3-ctrl-svc-"));
  const db = path.join(tmp, "workbench.sqlite");
  const evidenceDir = path.join(tmp, "evidence");
  const repoDir = await createGitRepo(path.join(tmp, "registered-repo"), "controls-sample");

  const projectStore = new WorkbenchStore(db);
  const projectService = new ProjectService(projectStore);
  const project = await projectService.create({ path: repoDir, name: "Controls Sample Repo" });

  const roleStore = new RoleConfigStore(db);
  const roleConfigService = new RoleConfigService(roleStore, {
    getProject: (id): ProjectConfigurationContext | null => {
      const item = projectStore.get(id);
      return item === null ? null : { id: item.id, name: item.name, hardLimits: item.hardLimits };
    },
    listProjects: () => projectStore.list().map((item) => ({ id: item.id, name: item.name })),
  });

  const openai: ConnectionView = roleConfigService.createConnection(connectionPayload("OpenAI Control", "openai"));
  const tester = roleConfigService.createConnection(connectionPayload("OpenAI Control Tester", "openai"));
  const gateway: ConnectionView = roleConfigService.createConnection(connectionPayload("Gemini Control", "gateway"));
  const deepseek: ConnectionView = roleConfigService.createConnection(connectionPayload("DeepSeek Control", "deepseek"));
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
  const roles: Record<AgentRole, RoleConfig> = {
    designer: role("codex_cli", openai, "gpt-5.4", "openai", "plan", ["Read"], 3),
    developer: role("claude_code_cli", gateway, "gemini-2.5-pro", "gemini", "acceptEdits", ["Read", "Edit"], 4),
    tester: role("codex_cli", tester, "gpt-5.4", "openai", "plan", ["Read"], 3),
    reviewer: role("codex_cli", deepseek, "deepseek-reasoner", "deepseek", "plan", ["Read"], 3),
  };
  const tpl = roleConfigService.createTemplate({
    name: "V03-B3 Controls Template",
    description: "V03-B3 local controls test template",
    independencePolicy: "independent_session",
    roles,
  });
  roleConfigService.saveProjectBinding(project.id, { templateId: tpl.id, templateVersion: tpl.configVersion });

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

  const workspaceParents: string[] = [];

  const seedScenarioTask: ControlsFixture["seedScenarioTask"] = async (options) => {
    const keyHash = sha256(options.key);
    const taskId = `task-v03b1-${keyHash.slice(0, 24)}`;
    const taskEvidenceDir = path.join(evidenceDir, taskId);
    const workspaceKey = `v03b1-offline-${taskId}`;
    const workspaceParent = path.join(os.tmpdir(), "soloforge-v03b1-workspaces", taskId);
    workspaceParents.push(workspaceParent);
    const limits: V02CLimits = { ...V02C_LIMIT_DEFAULTS, ...(options.limits ?? {}) };
    const faults: V02CFaults = options.faults ?? {};
    const currentProject = projectStore.get(project.id)!;
    const inspected = await projectService.inspect(currentProject.path);
    const resolution = roleConfigService.resolve({ projectId: currentProject.id });
    const roleMaxLaunches: Readonly<Record<AgentRole, number>> = {
      designer: resolution.roles.designer.config.maxLaunches,
      developer: resolution.roles.developer.config.maxLaunches,
      tester: resolution.roles.tester.config.maxLaunches,
      reviewer: resolution.roles.reviewer.config.maxLaunches,
    };
    const fixtureBaseline = computeDeliveryRecordsBaselineRef();
    const requirement = "验证 V03-B3 人工裁决、取消与安全恢复。";

    stateStore.runInTransactionWithConnection((connection) => {
      const snapshot = roleConfigService.freezeSnapshotInTransaction(
        { projectId: currentProject.id, expectedPreviewDigest: resolution.previewDigest },
        (record) => { insertSnapshotRecord(connection, record); },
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
        faults,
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
          id: currentProject.id,
          name: currentProject.name,
          path: currentProject.path,
          rootPath: inspected.git.rootPath,
          configVersion: currentProject.configVersion,
          branch: inspected.git.branch,
          headSha: inspected.git.headSha!,
          detachedHead: inspected.git.detachedHead,
          dirty: inspected.git.dirty,
          changedFileCount: inspected.git.changedFileCount,
          stagedCount: inspected.git.stagedCount,
          unstagedCount: inspected.git.unstagedCount,
          untrackedCount: inspected.git.untrackedCount,
          changedFiles: [...inspected.git.changedFiles],
          commands: { ...currentProject.commands },
          allowedPaths: [...currentProject.allowedPaths],
          forbiddenPaths: [...currentProject.forbiddenPaths],
          hardLimits: { ...currentProject.hardLimits, protectedPaths: [...currentProject.hardLimits.protectedPaths] },
          repositoryIdentity: currentProject.repositoryIdentity!,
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

    if (options.executeInitial !== false) {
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
        faults,
        maxStagesToExecute: options.maxStagesToExecute ?? 30,
      });
    }
    return taskId;
  };

  const reopenServices: ControlsFixture["reopenServices"] = () => {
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
    const tService = new WorkbenchTaskService({
      store: pStore,
      roleConfigService: rService,
      stateStore: sStore,
      stateDbPath: db,
      evidenceBaseDir: evidenceDir,
      inspectProject: (targetPath) => pService.inspect(targetPath),
    });
    const revService = new WorkbenchReviewService({ stateStore: sStore, taskService: tService });
    return {
      projectStore: pStore,
      roleStore: rStore,
      stateStore: sStore,
      taskService: tService,
      reviewService: revService,
      close: async () => {
        await tService.close();
        sStore.close();
        rStore.close();
        pStore.close();
      },
    };
  };

  return {
    tmp,
    db,
    evidenceDir,
    repoDir,
    projectId: project.id,
    projectStore,
    projectService,
    roleStore,
    roleConfigService,
    stateStore,
    taskService,
    reviewService,
    seedScenarioTask,
    reopenServices,
    cleanup: async () => {
      await taskService.close();
      stateStore.close();
      roleStore.close();
      projectStore.close();
      for (const ws of workspaceParents) {
        await rm(ws, { recursive: true, force: true }).catch(() => undefined);
      }
      await rm(tmp, { recursive: true, force: true });
    },
  };
}

describe("V03-B3 WorkbenchTaskService controls (decide, cancel, safe resume)", () => {
  for (const autoResume of [false, true]) {
    it(`blocks orphan attempts before decision upgrade (autoResume=${autoResume})`, async () => {
      const fx = await createFixture();
      const { stateStore: store, taskService: service } = fx;
      try {
        const id = await fx.seedScenarioTask({
          key: `ctrl-orphan-decision-${autoResume}`, title: "未退出的尝试禁止升级", scenario: "human_ambiguity",
        });
        const node = store.listNodes(id)[0];
        const decision = store.listV02CDecisions(id)[0];
        const task = store.getTask(id);
        assert.ok(task && node && decision);
        const orphan = store.insertAttempt({
          attemptId: `orphan-${id}`, taskId: id, nodeId: node.nodeId, attemptNo: node.latestAttemptNo + 1,
          requirementVersion: 1, round: node.round, role: node.role, executorKind: "mock_fixture",
          executionMode: "mock", leaseToken: `lease-${id}`, holderPid: process.pid, childPid: null,
          leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(), leaseStatus: "active",
          inputVersion: node.inputVersion, status: "running", startedAt: new Date().toISOString(),
        });
        const lease = store.getWorkspaceLease(task.workspaceKey);
        const usage = store.listV02CUsage(id);
        const attempts = store.listAttempts(id);
        const before = service.get(id);
        assert.equal(before.controls.canDecide, false);
        assert.equal(before.recovery.verdict, "needs_inspection");
        assert.ok(before.recovery.unsealedAttemptIds.includes(orphan.attemptId));
        assert.deepEqual(store.getTask(id), task);
        await assert.rejects(
          service.decide(id, decision.decisionId, { option: "url_only", autoResume }),
          (e: unknown) => e instanceof WorkbenchTaskError && e.statusCode === 409 && e.code === "recovery_needs_inspection",
        );
        const peer = fx.reopenServices();
        try {
          assert.equal(peer.taskService.get(id).status, "needs_inspection");
          await assert.rejects(peer.taskService.resume(id, {}), { code: "recovery_needs_inspection" });
          await assert.rejects(peer.taskService.cancel(id, {}), { code: "cancel_not_allowed" });
        } finally {
          await peer.close();
        }
        assert.equal(store.getTask(id)?.currentRequirementVersion, 1);
        assert.equal(store.getRequirementVersion(id, 2), null);
        assert.deepEqual(store.getV02CDecision(decision.decisionId), decision);
        assert.deepEqual(store.listAttempts(id), attempts);
        assert.deepEqual(store.listV02CUsage(id), usage);
        assert.deepEqual(store.getWorkspaceLease(task.workspaceKey), lease);
        assert.equal(service.get(id).result.realDeliveryAuthorized, false);
      } finally {
        await fx.cleanup();
      }
    });
  }

  it("keeps previously superseded attempts with unknown exit blocked after restart", async () => {
    const fx = await createFixture();
    try {
      const id = await fx.seedScenarioTask({
        key: "ctrl-legacy-orphan", title: "旧版本未确认退出", scenario: "human_ambiguity",
      });
      const decision = fx.stateStore.listV02CDecisions(id)[0];
      const oldAttempt = fx.stateStore.listAttempts(id)[0];
      assert.ok(decision && oldAttempt);
      await fx.taskService.decide(id, decision.decisionId, { option: "url_only" });
      // Reproduce a row persisted by the old requirement-upgrade path.
      fx.stateStore.runInTransactionWithConnection((db) => {
        db.prepare("UPDATE execution_attempts SET status='superseded', lease_status='revoked', exit_confirmed=NULL WHERE attempt_id=?")
          .run(oldAttempt.attemptId);
      });
      const peer = fx.reopenServices();
      try {
        const before = peer.taskService.get(id);
        assert.equal(before.controls.canResume, false);
        assert.ok(before.recovery.unsealedAttemptIds.includes(oldAttempt.attemptId));
        const cancellation = await peer.taskService.cancel(id, {});
        assert.equal(cancellation.cancellationState, "needs_inspection");
        await assert.rejects(peer.taskService.resume(id, {}), { code: "recovery_needs_inspection" });
        assert.equal(fx.stateStore.listAttempts(id).length, 1);
      } finally {
        await peer.close();
      }
    } finally {
      await fx.cleanup();
    }
  });

  for (const field of ["scenario", "faults"] as const) {
    it(`rejects frozen ${field} drift before acquiring a lease or spending quota`, async () => {
      const fx = await createFixture();
      try {
        const id = await fx.seedScenarioTask({
          key: `ctrl-drift-${field}`, title: "冻结配置漂移", scenario: "normal", maxStagesToExecute: 1,
        });
        const store = fx.stateStore;
        const task = store.getTask(id);
        assert.ok(task);
        const attempts = store.listAttempts(id);
        const usage = store.listV02CUsage(id);
        const config = structuredClone(task.configSnapshot);
        const profile = config["v02c"];
        assert.ok(isRecord(profile));
        profile[field] = field === "scenario" ? "human_ambiguity_review" : { ambiguityAt: "review" };
        store.runInTransactionWithConnection((db) => {
          db.prepare("UPDATE tasks SET config_snapshot_json=? WHERE task_id=?").run(JSON.stringify(config), id);
        });
        const peer = fx.reopenServices();
        try {
          const view = peer.taskService.get(id);
          assert.equal(view.controls.canResume, false);
          await assert.rejects(peer.taskService.resume(id, {}), { code: "binding_integrity_failed" });
          assert.equal(store.getWorkspaceLease(task.workspaceKey), null);
          const direct = await resumeV02CFourRoleTask({ taskId: id, stateDbPath: fx.db, evidenceBaseDir: task.evidenceDir });
          assert.equal(direct.report?.failureCode, "config_snapshot_mismatch");
          assert.deepEqual(store.listAttempts(id), attempts);
          assert.deepEqual(store.listV02CUsage(id), usage);
          assert.equal(store.getTask(id)?.stateVersion, task.stateVersion);
          assert.equal(store.getWorkspaceLease(task.workspaceKey), null);
        } finally {
          await peer.close();
        }
      } finally {
        await fx.cleanup();
      }
    });
  }

  it("keeps legacy default tasks resumable but rejects unproven non-default profiles", async () => {
    const fx = await createFixture();
    try {
      for (const scenario of ["normal", "human_ambiguity_review"] as const) {
        const id = await fx.seedScenarioTask({
          key: `ctrl-legacy-${scenario}`, title: "旧版快照", scenario, maxStagesToExecute: 1,
        });
        fx.stateStore.runInTransactionWithConnection((db) => {
          db.prepare("UPDATE events SET payload_json=json_remove(payload_json,'$.executionProfileDigest') WHERE task_id=? AND event_type='task_created'").run(id);
        });
        if (scenario === "normal") {
          assert.equal((await fx.taskService.resume(id, {})).started, true);
          await fx.taskService.waitForTask(id);
          assert.equal(fx.taskService.get(id).status, "ready_for_delivery");
        } else {
          assert.equal(fx.taskService.get(id).controls.canResume, false);
          await assert.rejects(fx.taskService.resume(id, {}), { code: "binding_integrity_failed" });
        }
      }
    } finally {
      await fx.cleanup();
    }
  });

  it("finalizes cancellation requested by another service immediately after resume", async () => {
    const fx = await createFixture();
    try {
      const id = await fx.seedScenarioTask({
        key: "ctrl-peer-early-cancel", title: "跨实例立即取消", scenario: "normal",
        maxStagesToExecute: 1, faults: { roleDelaysMs: { test_plan: 500 } },
      });
      const attempts = fx.stateStore.listAttempts(id);
      const peer = fx.reopenServices();
      try {
        assert.equal((await fx.taskService.resume(id, {})).started, true);
        await peer.taskService.cancel(id, { waitForExitMs: 3000 });
        await fx.taskService.waitForTask(id);
      } finally {
        await peer.close();
      }
      const reopened = fx.reopenServices();
      try {
        assert.equal(reopened.taskService.get(id).status, "cancelled");
        assert.equal(reopened.stateStore.getWorkspaceLease(`v03b1-offline-${id}`), null);
        assert.equal((await reopened.taskService.cancel(id, {})).alreadyCancelled, true);
        assert.deepEqual(reopened.stateStore.listAttempts(id), attempts);
      } finally {
        await reopened.close();
      }
    } finally {
      await fx.cleanup();
    }
  });

  it("returns the same idempotent decision locally and remotely during auto-resume", async () => {
    const fx = await createFixture();
    const peer = fx.reopenServices();
    try {
      const id = await fx.seedScenarioTask({
        key: "ctrl-peer-replay", title: "自动恢复时的重复请求", scenario: "human_ambiguity",
        faults: { roleDelaysMs: { test_plan: 500 } },
      });
      const decision = fx.stateStore.listV02CDecisions(id)[0];
      assert.ok(decision);
      const input = {
        option: "url_only", autoResume: true, expectedRequirementVersion: 1,
        expectedStateVersion: fx.taskService.get(id).stateVersion,
      };
      assert.equal((await fx.taskService.decide(id, decision.decisionId, input)).autoResumed, true);
      const usage = fx.stateStore.listV02CUsage(id);
      const attempts = fx.stateStore.listAttempts(id);
      for (const service of [fx.taskService, peer.taskService]) {
        const result = await service.decide(id, decision.decisionId, input);
        assert.equal(result.idempotent, true);
        assert.equal(result.autoResumed, false);
        assert.equal(result.resultingRequirementVersion, 2);
        assert.deepEqual(fx.stateStore.listV02CUsage(id), usage);
        assert.deepEqual(fx.stateStore.listAttempts(id), attempts);
      }
      await fx.taskService.waitForTask(id);
      await assert.rejects(fx.taskService.decide(id, decision.decisionId, input), { code: "decision_stale" });
    } finally {
      await peer.close();
      await fx.cleanup();
    }
  });

  it("expires only the requested task's decisions and audits each transition once", async () => {
    const fx = await createFixture();
    try {
      const a = await fx.seedScenarioTask({ key: "ctrl-scope-a", title: "任务 A", scenario: "human_ambiguity" });
      const b = await fx.seedScenarioTask({ key: "ctrl-scope-b", title: "任务 B", scenario: "human_ambiguity" });
      fx.stateStore.runInTransactionWithConnection((db) => {
        db.prepare("UPDATE v02c_decisions SET expires_at=? WHERE task_id=?").run("2020-01-01T00:00:00.000Z", b);
      });
      const pending = fx.stateStore.listV02CDecisions(b);
      const events = fx.stateStore.listEvents(b);
      fx.taskService.inspectRecovery(b);
      await assert.rejects(fx.taskService.resume(a, {}), { code: "recovery_waiting_decision" });
      assert.deepEqual(fx.stateStore.listV02CDecisions(b), pending);
      assert.deepEqual(fx.stateStore.listEvents(b), events);
      for (let i = 0; i < 2; i++) {
        await assert.rejects(fx.taskService.resume(b, {}), { code: "recovery_waiting_decision" });
        assert.equal(fx.stateStore.listV02CDecisions(b)[0]?.status, "expired");
        assert.equal(fx.stateStore.listEvents(b).filter((e) => e.eventType === "decision_expired").length, 1);
      }
    } finally {
      await fx.cleanup();
    }
  });

  it("runs ambiguity -> waiting_decision -> human choice -> R2 invalidation -> safe resume -> re-verify & re-review", async () => {
    const fx = await createFixture();
    try {
      const repoHeadBefore = git(fx.repoDir, "rev-parse", "HEAD");
      const repoStatusBefore = git(fx.repoDir, "status", "--short");

      const taskId = await fx.seedScenarioTask({
        key: "ctrl-ambiguity-review-flow",
        title: "需求歧义裁决后升级 R2 并重测重审",
        scenario: "human_ambiguity_review",
      });

      const waitingView = fx.taskService.get(taskId);
      assert.equal(waitingView.status, "waiting_decision");
      assert.equal(waitingView.currentRequirementVersion, 1);
      assert.equal(waitingView.pendingDecisionCount, 1);
      assert.equal(waitingView.controls.canDecide, true);
      assert.equal(waitingView.controls.canCancel, true);
      assert.equal(waitingView.controls.canResume, false);
      assert.equal(waitingView.recovery.verdict, "waiting_decision");

      const waitingReview = fx.reviewService.getReview(taskId);
      const pending = waitingReview.timeline.decisions.find((d) => d.status === "pending");
      assert.ok(pending !== undefined);
      assert.ok(pending.options.length >= 2);
      assert.equal(pending.recommendedOption, "url_only");
      assert.ok(pending.expiresAt.length > 0);

      // Submit decision without autoResume first so we can verify R2 invalidation and explicit resume
      const decided = await fx.taskService.decide(taskId, pending.decisionId, {
        option: "url_only",
        expectedStateVersion: waitingView.stateVersion,
        expectedRequirementVersion: 1,
        autoResume: false,
      });
      assert.equal(decided.accepted, true);
      assert.equal(decided.idempotent, false);
      assert.equal(decided.requirementUpgraded, true);
      assert.equal(decided.resultingRequirementVersion, 2);
      assert.equal(decided.autoResumed, false);
      assert.equal(decided.task.currentRequirementVersion, 2);
      assert.equal(decided.task.status, "running");
      assert.equal(decided.task.controls.canResume, true);
      assert.equal(decided.task.controls.canDecide, false);

      // R1 evidences/candidates must be invalidated/superseded
      const afterDecideEvidences = fx.stateStore.listEvidences(taskId).filter((ev) => ev.requirementVersion === 1);
      assert.ok(afterDecideEvidences.length > 0);
      assert.ok(afterDecideEvidences.every((ev) => ev.valid === false));

      // Idempotent duplicate submission (even replaying pre-decision expectedStateVersion) succeeds without creating R3
      const replayed = await fx.taskService.decide(taskId, pending.decisionId, {
        option: "url_only",
        expectedStateVersion: waitingView.stateVersion,
        expectedRequirementVersion: 1,
        autoResume: false,
      });
      assert.equal(replayed.accepted, true);
      assert.equal(replayed.idempotent, true);
      assert.equal(replayed.resultingRequirementVersion, 2);
      assert.equal(replayed.task.currentRequirementVersion, 2);

      const replayWithResume = await fx.taskService.decide(taskId, pending.decisionId, {
        option: "url_only",
        expectedStateVersion: waitingView.stateVersion,
        expectedRequirementVersion: 1,
        autoResume: true,
      });
      assert.equal(replayWithResume.idempotent, true);
      assert.equal(replayWithResume.autoResumed, false);
      assert.equal(replayWithResume.resumeError, null);
      assert.equal(replayWithResume.task.recovery.inFlight, false);

      // Conflicting option on resolved decision is rejected with 409
      await assert.rejects(
        () => fx.taskService.decide(taskId, pending.decisionId, { option: "preserve_legacy_cache" }),
        (err: unknown) => err instanceof WorkbenchTaskError && err.statusCode === 409 && err.code === "decision_conflict",
      );

      // Explicit safe resume runs R2 design -> test_plan -> develop -> verify -> review
      const resumed = await fx.taskService.resume(taskId, { expectedStateVersion: decided.task.stateVersion });
      assert.equal(resumed.started, true);
      assert.equal(resumed.idempotent, false);
      assert.equal(resumed.verdict, "resumable");

      // Duplicate resume while already running is idempotent and does not deduct extra quota
      const dupResume = await fx.taskService.resume(taskId, {});
      assert.equal(dupResume.alreadyRunning, true);
      assert.equal(dupResume.idempotent, true);
      assert.equal(dupResume.started, false);

      await fx.taskService.waitForTask(taskId);
      const finalView = fx.taskService.get(taskId);
      assert.equal(finalView.status, "ready_for_delivery");
      assert.equal(finalView.currentRequirementVersion, 2);
      assert.equal(finalView.result.fixtureDeliveryEligible, true);
      assert.equal(finalView.result.realDeliveryAuthorized, false);
      assert.equal(finalView.controls.canCancel, false);
      assert.equal(finalView.controls.canResume, false);

      const finalReview = fx.reviewService.getReview(taskId);
      assert.equal(finalReview.requirementVersions.length, 2);
      assert.equal(finalReview.deliverySummary.fixtureDeliveryEligible, true);
      assert.equal(finalReview.deliverySummary.realDeliveryAuthorized, false);
      const previousCandidates = finalReview.candidates.filter((candidate) => candidate.requirementVersion === 1);
      assert.ok(previousCandidates.length > 0);
      for (const candidate of previousCandidates) {
        assert.equal(candidate.status, "superseded");
        assert.equal(candidate.lifecycleRole, "invalidated");
        assert.equal(candidate.isCurrentFinal, false);
      }
      assert.ok(finalReview.candidates.some((c) => c.requirementVersion === 2 && c.isCurrentFinal));

      // Registered repo was never modified
      assert.equal(git(fx.repoDir, "rev-parse", "HEAD"), repoHeadBefore);
      assert.equal(git(fx.repoDir, "status", "--short"), repoStatusBefore);
    } finally {
      await fx.cleanup();
    }
  });

  for (const status of ["cancelled", "needs_inspection", "completed", "failed", "blocked", "cancelling", "ready_for_delivery"] as const) {
    it(`rejects resolved decision replay after restart when the task is ${status}`, async () => {
      const fx = await createFixture();
      try {
        const taskId = await fx.seedScenarioTask({
          key: `ctrl-replay-${status}`,
          title: "旧裁决重放不得恢复任务",
          scenario: "human_ambiguity",
        });
        const pending = fx.stateStore.listV02CDecisions(taskId).find((item) => item.status === "pending");
        assert.ok(pending);
        const input = {
          option: "url_only",
          expectedStateVersion: fx.taskService.get(taskId).stateVersion,
          expectedRequirementVersion: 1,
        };
        const autoResume = status === "ready_for_delivery" || status === "completed";
        const first = await fx.taskService.decide(taskId, pending.decisionId, { ...input, autoResume });
        assert.equal(first.resultingRequirementVersion, 2);
        assert.equal(first.autoResumed, autoResume);
        if (autoResume) {
          await fx.taskService.waitForTask(taskId);
          assert.equal(fx.taskService.get(taskId).status, "ready_for_delivery");
        }
        if (status === "cancelled") {
          await fx.taskService.cancel(taskId, {});
        } else if (status !== "ready_for_delivery") {
          const current = fx.stateStore.getTask(taskId);
          assert.ok(current);
          const orchestrator = new V02COrchestrator(fx.stateStore, current.evidenceDir);
          const transition = orchestrator.getBaseOrchestrator().transitionTaskStatus({
            taskId, targetStatus: status, reason: "Simulate state change before replay",
          });
          assert.equal(transition.transitioned, true);
        }
        const peer = fx.reopenServices();
        try {
          const { stateStore, taskService } = peer;
          const task = stateStore.getTask(taskId);
          assert.ok(task && task.status === status);
          const decision = stateStore.getV02CDecision(pending.decisionId);
          const lease = stateStore.getWorkspaceLease(task.workspaceKey);
          const usage = stateStore.listV02CUsage(taskId);
          const events = stateStore.listEvents(taskId);
          await assert.rejects(
            () => taskService.decide(taskId, pending.decisionId, { ...input, autoResume: true }),
            (err: unknown) => err instanceof WorkbenchTaskError && err.statusCode === 409 && err.code === "decision_stale",
          );
          assert.deepEqual(stateStore.getTask(taskId), task);
          assert.deepEqual(stateStore.getV02CDecision(pending.decisionId), decision);
          assert.deepEqual(stateStore.getWorkspaceLease(task.workspaceKey), lease);
          assert.deepEqual(stateStore.listV02CUsage(taskId), usage);
          assert.deepEqual(stateStore.listEvents(taskId).slice(events.length).map((event) => event.eventType), ["decision_rejected"]);
          assert.equal(taskService.get(taskId).recovery.inFlight, false);
        } finally {
          await peer.close();
        }
      } finally {
        await fx.cleanup();
      }
    });
  }

  it("rejects replay of an older resolution even when the new requirement is running", async () => {
    const fx = await createFixture();
    try {
      const taskId = await fx.seedScenarioTask({
        key: "ctrl-replay-old-requirement",
        title: "新需求禁止重放旧裁决",
        scenario: "human_ambiguity",
      });
      const pending = fx.stateStore.listV02CDecisions(taskId).find((item) => item.status === "pending");
      assert.ok(pending);
      const input = { option: "url_only", expectedRequirementVersion: 1 };
      await fx.taskService.decide(taskId, pending.decisionId, input);
      const current = fx.stateStore.getTask(taskId);
      assert.ok(current);
      const orchestrator = new V02COrchestrator(fx.stateStore, current.evidenceDir);
      const upgraded = orchestrator.getBaseOrchestrator().createNewRequirementVersion({
        taskId, rawRequirement: "第三版需求", reason: "Change requirement after resolution",
      });
      assert.equal(upgraded.task.status, "running");
      assert.equal(upgraded.task.currentRequirementVersion, 3);
      await assert.rejects(
        () => fx.taskService.decide(taskId, pending.decisionId, { ...input, autoResume: true }),
        (err: unknown) => err instanceof WorkbenchTaskError && err.statusCode === 409 && err.code === "decision_stale",
      );
      assert.deepEqual(fx.stateStore.getTask(taskId), upgraded.task);
    } finally {
      await fx.cleanup();
    }
  });

  it("enforces cross-task, invalid-option, expired-decision, stale-version, and hard-check guardrails", async () => {
    const fx = await createFixture();
    try {
      const taskA = await fx.seedScenarioTask({
        key: "ctrl-guard-task-a",
        title: "任务 A 裁决守卫",
        scenario: "human_ambiguity",
      });
      const taskB = await fx.seedScenarioTask({
        key: "ctrl-guard-task-b",
        title: "任务 B 跨任务隔离",
        scenario: "human_ambiguity",
      });
      const decA = fx.stateStore.listV02CDecisions(taskA).find((d) => d.status === "pending");
      const decB = fx.stateStore.listV02CDecisions(taskB).find((d) => d.status === "pending");
      assert.ok(decA !== undefined && decB !== undefined);

      // Cross-task decision rejected with 403
      await assert.rejects(
        () => fx.taskService.decide(taskA, decB.decisionId, { option: "url_only" }),
        (err: unknown) => err instanceof WorkbenchTaskError && err.statusCode === 403 && err.code === "decision_cross_task",
      );

      // Invalid option rejected with 400
      await assert.rejects(
        () => fx.taskService.decide(taskA, decA.decisionId, { option: "non_existent_option" }),
        (err: unknown) => err instanceof WorkbenchTaskError && err.statusCode === 400 && err.code === "decision_invalid_option",
      );

      // Stale stateVersion rejected with 409
      const viewA = fx.taskService.get(taskA);
      await assert.rejects(
        () => fx.taskService.decide(taskA, decA.decisionId, { option: "url_only", expectedStateVersion: viewA.stateVersion + 99 }),
        (err: unknown) => err instanceof WorkbenchTaskError && err.statusCode === 409 && err.code === "state_version_conflict",
      );

      // Expired decision rejected with 409 and never auto-approves
      const rawDb = new DatabaseSync(fx.db);
      try {
        rawDb
          .prepare("UPDATE v02c_decisions SET expires_at = ? WHERE decision_id = ?")
          .run("2020-01-01T00:00:00.000Z", decB.decisionId);
      } finally {
        rawDb.close();
      }
      const expiredViewB = fx.taskService.get(taskB);
      assert.equal(expiredViewB.pendingDecisionCount, 0);
      assert.equal(expiredViewB.controls.canDecide, false);
      assert.equal(expiredViewB.controls.canCancel, true);
      await assert.rejects(
        () => fx.taskService.decide(taskB, decB.decisionId, { option: "url_only" }),
        (err: unknown) => err instanceof WorkbenchTaskError && err.statusCode === 409 && err.code === "decision_expired",
      );
      assert.equal(fx.taskService.get(taskB).status, "waiting_decision");

      // Hard-check violation cannot be bypassed by a decision
      const authTask = await fx.seedScenarioTask({
        key: "ctrl-authority-violation",
        title: "硬性检查不可被裁决绕过",
        scenario: "authority_violation",
      });
      const authView = fx.taskService.get(authTask);
      assert.equal(authView.result.fixtureDeliveryEligible, false);
      assert.equal(authView.result.realDeliveryAuthorized, false);
      assert.equal(authView.controls.canResume, false);
    } finally {
      await fx.cleanup();
    }
  });

  it("cancels waiting_decision and running tasks honestly, blocks revival, and never fakes unconfirmed exit", async () => {
    const fx = await createFixture();
    try {
      // 1. Cancel waiting_decision task
      const waitingTask = await fx.seedScenarioTask({
        key: "ctrl-cancel-waiting",
        title: "取消等待裁决任务",
        scenario: "human_ambiguity_review",
      });
      const waitingBefore = fx.taskService.get(waitingTask);
      const pendingDec = fx.stateStore.listV02CDecisions(waitingTask).find((d) => d.status === "pending");
      assert.ok(pendingDec !== undefined);
      const cancelledWaiting = await fx.taskService.cancel(waitingTask, {
        reason: "需求取消，终止待裁决任务",
        expectedStateVersion: waitingBefore.stateVersion,
      });
      assert.equal(cancelledWaiting.cancelled, true);
      assert.equal(cancelledWaiting.cancellationState, "cancelled");
      assert.equal(cancelledWaiting.task.status, "cancelled");
      assert.ok(cancelledWaiting.preservedEvidenceCount > 0);
      assert.equal(fx.stateStore.getWorkspaceLease(`v03b1-offline-${waitingTask}`), null);
      assert.equal(fx.stateStore.getV02CDecision(pendingDec.decisionId)?.status, "cancelled");

      // Idempotent repeat cancel
      const repeatCancel = await fx.taskService.cancel(waitingTask, {});
      assert.equal(repeatCancel.cancelled, true);
      assert.equal(repeatCancel.alreadyCancelled, true);

      // Late decision or resume cannot revive cancelled task
      await assert.rejects(
        () => fx.taskService.decide(waitingTask, pendingDec.decisionId, { option: "url_only" }),
        (err: unknown) => err instanceof WorkbenchTaskError && err.statusCode === 409,
      );
      await assert.rejects(
        () => fx.taskService.resume(waitingTask, {}),
        (err: unknown) => err instanceof WorkbenchTaskError && err.statusCode === 409 && err.code === "recovery_cancelled",
      );

      // 2. Cancel actively running task (with role delay)
      const runningTask = await fx.seedScenarioTask({
        key: "ctrl-cancel-running",
        title: "取消运行中任务",
        scenario: "normal",
        faults: { roleDelaysMs: { design: 800, develop: 800 } },
        executeInitial: false,
      });
      const started = await fx.taskService.resume(runningTask, {});
      assert.equal(started.started, true);
      await new Promise((resolve) => setTimeout(resolve, 60));
      const cancelledRunning = await fx.taskService.cancel(runningTask, {
        reason: "运行中主动取消",
        waitForExitMs: 3000,
      });
      await fx.taskService.waitForTask(runningTask);
      assert.equal(cancelledRunning.cancelled, true);
      assert.equal(cancelledRunning.cancellationState, "cancelled");
      assert.equal(fx.taskService.get(runningTask).status, "cancelled");
      assert.equal(fx.stateStore.getWorkspaceLease(`v03b1-offline-${runningTask}`), null);

      // 3. Stale dead lease during cancel MUST NOT fabricate cancelled; transitions to needs_inspection
      const deadLeaseTask = await fx.seedScenarioTask({
        key: "ctrl-cancel-dead-lease",
        title: "失联进程租约不可伪造已取消",
        scenario: "normal",
        maxStagesToExecute: 1,
      });
      const leaseRes = fx.stateStore.acquireWorkspaceLease({
        workspaceKey: `v03b1-offline-${deadLeaseTask}`,
        taskId: deadLeaseTask,
        holderPid: 999_999_991,
        reason: "Simulated crashed writer",
      });
      assert.equal(leaseRes.acquired, true);
      const unconfirmedCancel = await fx.taskService.cancel(deadLeaseTask, { reason: "尝试取消失联任务" });
      assert.equal(unconfirmedCancel.cancelled, false);
      assert.equal(unconfirmedCancel.cancellationState, "needs_inspection");
      assert.equal(unconfirmedCancel.task.status, "needs_inspection");
      assert.equal(fx.stateStore.getWorkspaceLease(`v03b1-offline-${deadLeaseTask}`)?.status, "blocked_unconfirmed_exit");
    } finally {
      await fx.cleanup();
    }
  });

  it("safely recovers paused task after service restart and blocks tampered evidence or lease anomalies", async () => {
    const fx = await createFixture();
    try {
      // Seed a task that pauses cleanly after 2 stages
      const pausedTask = await fx.seedScenarioTask({
        key: "ctrl-restart-resume",
        title: "服务重启后安全恢复任务",
        scenario: "normal",
        maxStagesToExecute: 2,
      });
      const beforeRestart = fx.taskService.get(pausedTask);
      assert.equal(beforeRestart.status, "running");
      assert.equal(beforeRestart.progress.completedNodes, 2);
      const roleStartsBefore = beforeRestart.usage?.roleStarts ?? 0;
      assert.equal(roleStartsBefore, 2);

      // Simulate server restart by opening fresh service instances against the same SQLite DB
      const restarted = fx.reopenServices();
      try {
        // Reading task list/detail/recovery MUST NOT trigger automatic resume
        const viewedAfterRestart = restarted.taskService.get(pausedTask);
        assert.equal(viewedAfterRestart.recovery.viewOnlyAfterRestart, true);
        assert.equal(viewedAfterRestart.recovery.inFlight, false);
        assert.equal(viewedAfterRestart.recovery.verdict, "resumable");
        assert.equal(viewedAfterRestart.controls.canResume, true);
        assert.equal(viewedAfterRestart.progress.completedNodes, 2);
        assert.equal(viewedAfterRestart.usage?.roleStarts, 2);

        const inspected = restarted.taskService.inspectRecovery(pausedTask);
        assert.equal(inspected.recovery.canResume, true);
        assert.equal(restarted.taskService.get(pausedTask).progress.completedNodes, 2);

        // Explicit user-triggered resume completes remaining stages reusing original frozen config and quota
        const resumeRes = await restarted.taskService.resume(pausedTask, {
          expectedStateVersion: viewedAfterRestart.stateVersion,
        });
        assert.equal(resumeRes.started, true);
        await restarted.taskService.waitForTask(pausedTask);

        const completed = restarted.taskService.get(pausedTask);
        assert.equal(completed.status, "ready_for_delivery");
        assert.equal(completed.result.fixtureDeliveryEligible, true);
        assert.equal(completed.result.realDeliveryAuthorized, false);
        assert.equal(completed.configuration.snapshotId, beforeRestart.configuration.snapshotId);
        // The normal fixture rejects A and verifies the developer's second candidate B.
        assert.equal(completed.usage?.roleStarts, 5);
        assert.deepEqual(completed.usage?.roleStartsByRole, {
          designer: 1, tester: 1, developer: 2, reviewer: 1, verifier: 0,
        });
        assert.equal(completed.usage.developerReworkRounds, 1);
        assert.equal(completed.usage.programmaticVerifications, 2);
      } finally {
        await restarted.close();
      }

      // Tampered evidence blocks recovery and transitions to needs_inspection
      const tamperedTask = await fx.seedScenarioTask({
        key: "ctrl-tampered-recovery",
        title: "证据篡改阻断恢复",
        scenario: "normal",
        maxStagesToExecute: 2,
      });
      const validEv = fx.stateStore.listEvidences(tamperedTask).find((ev) => ev.valid);
      assert.ok(validEv !== undefined);
      await writeFile(path.join(fx.evidenceDir, tamperedTask, validEv.filePath), "{\"tampered\":true}\n", "utf8");
      const tamperedView = fx.taskService.get(tamperedTask);
      assert.equal(tamperedView.controls.canResume, false);
      assert.equal(tamperedView.recovery.verdict, "needs_inspection");
      assert.ok(tamperedView.recovery.evidenceFailureCount >= 1);
      await assert.rejects(
        () => fx.taskService.resume(tamperedTask, {}),
        (err: unknown) => err instanceof WorkbenchTaskError && err.statusCode === 409 && err.code === "recovery_needs_inspection",
      );
      assert.equal(fx.taskService.get(tamperedTask).status, "needs_inspection");

      // Active live lease held by another task/process blocks recovery with blocked_active_writer
      const busyTask = await fx.seedScenarioTask({
        key: "ctrl-busy-lease-recovery",
        title: "活跃写锁阻断恢复",
        scenario: "normal",
        maxStagesToExecute: 1,
      });
      const liveLease = fx.stateStore.acquireWorkspaceLease({
        workspaceKey: `v03b1-offline-${busyTask}`,
        taskId: busyTask,
        holderPid: process.pid,
        reason: "Simulated active external writer",
      });
      assert.equal(liveLease.acquired, true);
      const busyView = fx.taskService.get(busyTask);
      assert.equal(busyView.recovery.verdict, "blocked_active_writer");
      assert.equal(busyView.controls.canResume, false);
      await assert.rejects(
        () => fx.taskService.resume(busyTask, {}),
        (err: unknown) => err instanceof WorkbenchTaskError && err.statusCode === 409 && err.code === "recovery_active_writer",
      );
    } finally {
      await fx.cleanup();
    }
  });

  it("refuses to fabricate cancelled for orphan/unconfirmed attempts, rejects non-waiting decisions, and pre-acquires resume lease atomically", async () => {
    const fx = await createFixture();
    try {
      // 1. Orphan running attempt without a live workspace lease must move to needs_inspection on cancel
      const orphanTask = await fx.seedScenarioTask({
        key: "ctrl-cancel-orphan-attempt",
        title: "孤儿运行尝试不可伪造已取消",
        scenario: "normal",
        maxStagesToExecute: 1,
      });
      const orphanNode = fx.stateStore.listNodes(orphanTask)[0];
      assert.ok(orphanNode !== undefined);
      const orphanAttemptId = `att-orphan-${orphanTask}`;
      fx.stateStore.insertAttempt({
        attemptId: orphanAttemptId,
        taskId: orphanTask,
        nodeId: orphanNode.nodeId,
        attemptNo: orphanNode.latestAttemptNo + 1,
        requirementVersion: orphanNode.requirementVersion,
        round: orphanNode.round,
        role: orphanNode.role,
        executorKind: "mock_fixture",
        executionMode: "mock",
        leaseToken: `lease-orphan-${orphanTask}`,
        holderPid: process.pid,
        childPid: null,
        leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
        leaseStatus: "active",
        inputVersion: orphanNode.inputVersion,
        status: "running",
        startedAt: new Date().toISOString(),
      });
      const orphanCancel = await fx.taskService.cancel(orphanTask, { reason: "尝试取消含孤儿尝试的任务" });
      assert.equal(orphanCancel.cancelled, false);
      assert.equal(orphanCancel.cancellationState, "needs_inspection");
      assert.equal(orphanCancel.task.status, "needs_inspection");
      assert.equal(fx.stateStore.getAttempt(orphanAttemptId)?.status, "running");
      assert.ok(
        fx.stateStore
          .listEvents(orphanTask)
          .some((ev) => ev.eventType === "recovery_blocked" && ev.payload["action"] === "cancelTask"),
      );

      // 2. waiting_decision task with unconfirmed_exit attempt must NOT take fast-path cancelled
      const waitingAnomalyTask = await fx.seedScenarioTask({
        key: "ctrl-cancel-waiting-unconfirmed",
        title: "待裁决且存在未确认退出不可伪造已取消",
        scenario: "human_ambiguity",
      });
      const anomalyNode = fx.stateStore.listNodes(waitingAnomalyTask)[0];
      assert.ok(anomalyNode !== undefined);
      const unconfirmedAttemptId = `att-unconfirmed-${waitingAnomalyTask}`;
      fx.stateStore.insertAttempt({
        attemptId: unconfirmedAttemptId,
        taskId: waitingAnomalyTask,
        nodeId: anomalyNode.nodeId,
        attemptNo: anomalyNode.latestAttemptNo + 1,
        requirementVersion: anomalyNode.requirementVersion,
        round: anomalyNode.round,
        role: anomalyNode.role,
        executorKind: "mock_fixture",
        executionMode: "mock",
        leaseToken: `lease-unconfirmed-${waitingAnomalyTask}`,
        holderPid: process.pid,
        childPid: null,
        leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
        leaseStatus: "unconfirmed_exit",
        inputVersion: anomalyNode.inputVersion,
        status: "unconfirmed_exit",
        startedAt: new Date().toISOString(),
      });
      fx.stateStore.updateAttempt({
        attemptId: unconfirmedAttemptId,
        exitConfirmed: false,
        failureCode: "exit_unconfirmed",
        errorSummary: "Simulated unconfirmed exit",
      });
      const waitingAnomalyCancel = await fx.taskService.cancel(waitingAnomalyTask, { reason: "尝试取消异常待裁决任务" });
      assert.equal(waitingAnomalyCancel.cancelled, false);
      assert.equal(waitingAnomalyCancel.cancellationState, "needs_inspection");
      assert.equal(waitingAnomalyCancel.task.status, "needs_inspection");

      // 3. Cancelling after decide() (status=running while waiting_decision lease is reserved) releases lease cleanly
      const cancelAfterDecideTask = await fx.seedScenarioTask({
        key: "ctrl-cancel-after-decide",
        title: "裁决后未恢复直接取消应释放占位租约",
        scenario: "human_ambiguity",
      });
      const pendingAfterDecide = fx.stateStore.listV02CDecisions(cancelAfterDecideTask).find((d) => d.status === "pending");
      assert.ok(pendingAfterDecide !== undefined);
      const decidedOnly = await fx.taskService.decide(cancelAfterDecideTask, pendingAfterDecide.decisionId, {
        option: "url_only",
        autoResume: false,
      });
      assert.equal(decidedOnly.accepted, true);
      assert.equal(decidedOnly.task.status, "running");
      assert.equal(fx.stateStore.getWorkspaceLease(`v03b1-offline-${cancelAfterDecideTask}`)?.status, "waiting_decision");
      const cancelledAfterDecide = await fx.taskService.cancel(cancelAfterDecideTask, { reason: "裁决后取消" });
      assert.equal(cancelledAfterDecide.cancelled, true);
      assert.equal(cancelledAfterDecide.cancellationState, "cancelled");
      assert.equal(cancelledAfterDecide.task.status, "cancelled");
      assert.equal(fx.stateStore.getWorkspaceLease(`v03b1-offline-${cancelAfterDecideTask}`), null);

      // 4. decide() must reject when task is no longer in waiting_decision (e.g. needs_inspection)
      const nonWaitingTask = await fx.seedScenarioTask({
        key: "ctrl-decide-non-waiting",
        title: "非等待裁决状态拒绝提交裁决",
        scenario: "human_ambiguity",
      });
      const nonWaitingDec = fx.stateStore.listV02CDecisions(nonWaitingTask).find((d) => d.status === "pending");
      assert.ok(nonWaitingDec !== undefined);
      const nonWaitingRecord = fx.stateStore.getTask(nonWaitingTask)!;
      new V02COrchestrator(fx.stateStore, nonWaitingRecord.evidenceDir).markNeedsInspection(
        nonWaitingTask,
        "Simulated inspection hold",
        "unknown_process_state",
      );
      await assert.rejects(
        () => fx.taskService.decide(nonWaitingTask, nonWaitingDec.decisionId, { option: "url_only" }),
        (err: unknown) => err instanceof WorkbenchTaskError && err.statusCode === 409 && err.code === "decision_stale",
      );

      // 5. resume() pre-acquires workspace lease atomically before async execution and cleanly cancels on immediate cancel
      const atomicResumeTask = await fx.seedScenarioTask({
        key: "ctrl-atomic-resume-lease",
        title: "恢复前原子预占写锁且可立即安全取消",
        scenario: "normal",
        faults: { roleDelaysMs: { test_plan: 500, develop: 500 } },
        maxStagesToExecute: 1,
      });
      const resumed = await fx.taskService.resume(atomicResumeTask, {});
      assert.equal(resumed.started, true);
      const preLease = fx.stateStore.getWorkspaceLease(`v03b1-offline-${atomicResumeTask}`);
      assert.equal(preLease?.status, "active");
      assert.equal(preLease?.taskId, atomicResumeTask);
      const peer = fx.reopenServices();
      try {
        await assert.rejects(
          () => peer.taskService.resume(atomicResumeTask, {}),
          (err: unknown) => err instanceof WorkbenchTaskError && err.statusCode === 409 && err.code === "recovery_active_writer",
        );
      } finally {
        await peer.close();
      }
      const immediateCancel = await fx.taskService.cancel(atomicResumeTask, {
        reason: "恢复启动后立即取消",
        waitForExitMs: 3000,
      });
      await fx.taskService.waitForTask(atomicResumeTask);
      assert.equal(immediateCancel.cancelled, true);
      assert.equal(immediateCancel.cancellationState, "cancelled");
      assert.equal(fx.taskService.get(atomicResumeTask).status, "cancelled");
      assert.equal(fx.stateStore.getWorkspaceLease(`v03b1-offline-${atomicResumeTask}`), null);
    } finally {
      await fx.cleanup();
    }
  });
});
