import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { FeishuNotificationDispatchPolicy } from "../../src/notifications/index.js";
import { redactUnknown } from "../../src/security/redaction.js";
import { RoleConfigService, type ProjectConfigurationContext } from "../../src/config/roleConfigService.js";
import { RoleConfigStore, insertSnapshotRecord } from "../../src/config/roleConfigStore.js";
import { SqliteStateStore } from "../../src/storage/stateStore.js";
import type { AgentRole } from "../../src/types.js";
import {
  computeDeliveryRecordsBaselineRef, V02B_DEFAULT_RAW_REQUIREMENT, V02B_FROZEN_ACCEPTANCE_CRITERIA,
} from "../../src/orchestration/sealedPlan/fixture.js";
import { V02COrchestrator } from "../../src/orchestration/fourRole/orchestrator.js";
import { buildV02CConfigSnapshot, runV02CFourRoleTask } from "../../src/orchestration/fourRole/runner.js";
import {
  V02C_LIMIT_DEFAULTS, type BudgetPolicyConfig, type V02CFaults, type V02CLimits, type V02CScenario,
} from "../../src/orchestration/fourRole/types.js";
import { ProjectService, WorkbenchStore } from "../../src/workbench/server.js";
import { V03B1_EXECUTION_MODE, V03B1_TASK_SCHEMA } from "../../src/workbench/taskService.js";
import { sha256, canonicalJson } from "./workbenchFixture.js";

export async function seedTaskInDb(requirement: string, params: {
  readonly db: string;
  readonly evidenceDir: string;
  readonly projectId: string;
  readonly key: string;
  readonly title: string;
  readonly scenario: V02CScenario;
  readonly faults?: V02CFaults;
  readonly maxStagesToExecute?: number;
  readonly executeInitial?: boolean;
  readonly maxRoleStarts?: number;
  readonly budgetPolicy?: BudgetPolicyConfig;
  readonly feishuDispatchPolicy?: FeishuNotificationDispatchPolicy;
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
  const limits: V02CLimits = { ...V02C_LIMIT_DEFAULTS, maxRoleStarts: params.maxRoleStarts ?? V02C_LIMIT_DEFAULTS.maxRoleStarts };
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
        ...(params.budgetPolicy !== undefined ? { budgetPolicy: params.budgetPolicy } : {}),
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
        budgets: {
          limits,
          roleMaxLaunches,
          ...(params.budgetPolicy !== undefined ? { policy: params.budgetPolicy } : {}),
        },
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
        ...(params.budgetPolicy !== undefined ? { budgetPolicy: params.budgetPolicy } : {}),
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
        ...(params.feishuDispatchPolicy !== undefined ? { feishuDispatchPolicy: params.feishuDispatchPolicy } : {}),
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
