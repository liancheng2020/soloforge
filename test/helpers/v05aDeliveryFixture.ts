import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { evaluateCrossModelIndependence, resolveParticipantCanonicalFamily } from "../../src/crossModelIndependence.js";
import { computeCandidateDigest, CURRENT_CANDIDATE_DIGEST_VERSION } from "../../src/reviewRunner.js";
import { persistedIndependenceFacts } from "../../src/orchestration/v02cAuthorization.js";
import { computeRequirementDigest } from "../../src/orchestration/taskPrimitives.js";
import { redactUnknown } from "../../src/redaction.js";
import { RoleConfigService, type ProjectConfigurationContext } from "../../src/roleConfigService.js";
import { RoleConfigStore, insertSnapshotRecord } from "../../src/roleConfigStore.js";
import type { ConnectionView, RoleConfig } from "../../src/roleConfigTypes.js";
import { SqliteStateStore } from "../../src/stateStore.js";
import type { AdapterName, AgentRole, NumberedAcceptanceCriterion, RoleParticipantSummary } from "../../src/types.js";
import { deriveV02BIndependenceOutcome } from "../../src/v02bContracts.js";
import type { V02BDesignReport, V02BDeveloperReport, V02BReviewReport } from "../../src/v02bRunner.js";
import type { V02BSealedTestPlan, V02BVerificationReport } from "../../src/v02bVerifier.js";
import { V02COrchestrator } from "../../src/v02cOrchestrator.js";
import { buildV02CConfigSnapshot } from "../../src/v02cRunner.js";
import { V02C_LIMIT_DEFAULTS, type V02CFourRoleReport, type V02CLimits } from "../../src/v02cTypes.js";
import { ProjectService, WorkbenchStore } from "../../src/workbench.js";
import { V03B1_TASK_SCHEMA, V05A_SUPERVISED_DELIVERY_MODE } from "../../src/workbenchTaskService.js";
import { canonicalJson, connectionFactory, git, sha256 } from "./workbenchFixture.js";

const v05aConnectionPayload = connectionFactory("V05A_DELIVERY", "V05A Supervised Gateway");

export interface RepoSnapshotState {
  readonly branch: string;
  readonly headSha: string;
  readonly statusPorcelain: string;
  readonly stagedDiff: string;
  readonly unstagedDiff: string;
  readonly refs: string;
}

export function captureRepoState(repoDir: string): RepoSnapshotState {
  return {
    branch: git(repoDir, "rev-parse", "--abbrev-ref", "HEAD"),
    headSha: git(repoDir, "rev-parse", "HEAD"),
    statusPorcelain: git(repoDir, "status", "--porcelain=v1"),
    stagedDiff: git(repoDir, "diff", "--cached"),
    unstagedDiff: git(repoDir, "diff"),
    refs: git(repoDir, "for-each-ref", "--format=%(refname) %(objectname)"),
  };
}

export function listBareRemoteBranches(bareDir: string): ReadonlyMap<string, string> {
  const out = git(bareDir, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads");
  const map = new Map<string, string>();
  for (const line of out.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const [ref, sha] = trimmed.split(/\s+/, 2);
    if (ref && sha) map.set(ref, sha);
  }
  return map;
}

export interface V05ADeliveryTestWorkspace {
  readonly rootDir: string;
  readonly dbPath: string;
  readonly evidenceBaseDir: string;
  readonly bareRemoteDir: string;
  readonly userRepoDir: string;
  readonly projectId: string;
  readonly baselineSha: string;
  cleanup(): Promise<void>;
}

export async function createV05ATestWorkspace(options?: {
  readonly withDirtyUserRepo?: boolean;
  readonly projectName?: string;
}): Promise<V05ADeliveryTestWorkspace> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "sf-v05a-"));
  const bareRemoteDir = path.join(rootDir, "remote.git");
  const userRepoDir = path.join(rootDir, "user-repo");
  const dbPath = path.join(rootDir, "workbench.sqlite");
  const evidenceBaseDir = path.join(rootDir, "tasks");
  await mkdir(bareRemoteDir, { recursive: true });
  await mkdir(path.join(userRepoDir, "src"), { recursive: true });
  await mkdir(evidenceBaseDir, { recursive: true });

  git(bareRemoteDir, "init", "--bare", "-b", "main");
  git(userRepoDir, "init", "-b", "main");
  git(userRepoDir, "config", "user.email", "user@example.invalid");
  git(userRepoDir, "config", "user.name", "SoloForge User");

  await writeFile(
    path.join(userRepoDir, "README.md"),
    "# Demo Repo\n\nInitial baseline README.\n",
    "utf8",
  );
  await writeFile(
    path.join(userRepoDir, "src", "greeting.ts"),
    "export function greet(name: string): string {\n  return `Hello, ${name}`;\n}\n",
    "utf8",
  );
  git(userRepoDir, "add", "README.md", "src/greeting.ts");
  git(userRepoDir, "commit", "-m", "init: baseline greeting module");
  git(userRepoDir, "remote", "add", "origin", bareRemoteDir);
  git(userRepoDir, "push", "-u", "origin", "main");
  const baselineSha = git(userRepoDir, "rev-parse", "HEAD");

  if (options?.withDirtyUserRepo) {
    await writeFile(path.join(userRepoDir, "README.md"), "# Demo Repo\n\nUser local unstaged note.\n", "utf8");
    await writeFile(path.join(userRepoDir, "local-draft.txt"), "untracked user draft\n", "utf8");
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
      name: options?.projectName ?? "V05A 临时测试项目",
      allowedPaths: ["src/"],
    });
    projectId = project.id;
    const designerConn = roleConfigService.createConnection(v05aConnectionPayload("V05A Designer", "openai"));
    const developerConn = roleConfigService.createConnection(v05aConnectionPayload("V05A Developer", "gateway"));
    const testerConn = roleConfigService.createConnection(v05aConnectionPayload("V05A Tester", "deepseek"));
    const reviewerConn = roleConfigService.createConnection(v05aConnectionPayload("V05A Reviewer", "openai"));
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
      name: "V05A 四角色独立模板",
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
    cleanup: () => rm(rootDir, { recursive: true, force: true }),
  };
}

async function buildRealPatchText(
  repoDir: string,
  baselineSha: string,
  nextGreetingSource: string,
  extraFiles?: Readonly<Record<string, string>>,
): Promise<string> {
  const scratchDir = await mkdtemp(path.join(os.tmpdir(), "sf-v05a-patch-"));
  try {
    git(os.tmpdir(), "clone", "--no-hardlinks", "--no-checkout", "--", repoDir, scratchDir);
    git(scratchDir, "checkout", "--detach", baselineSha);
    const touchedPaths = ["src/greeting.ts"];
    await writeFile(path.join(scratchDir, "src", "greeting.ts"), nextGreetingSource, "utf8");
    if (extraFiles !== undefined) {
      for (const [relPath, content] of Object.entries(extraFiles)) {
        const absPath = path.join(scratchDir, ...relPath.split("/"));
        await mkdir(path.dirname(absPath), { recursive: true });
        await writeFile(absPath, content, "utf8");
        touchedPaths.push(relPath);
      }
    }
    touchedPaths.sort();
    git(scratchDir, "add", "-f", "--", ...touchedPaths);
    return `${git(scratchDir, "diff", "--cached", "--", ...touchedPaths)}\n`;
  } finally {
    await rm(scratchDir, { recursive: true, force: true });
  }
}

export interface SeededSupervisedTaskResult {
  readonly taskId: string;
  readonly candidateId: string;
  readonly candidateDigest: string;
  readonly taskEvidenceDir: string;
  readonly reviewReportAbsPath: string;
  readonly verificationReportAbsPath: string;
  readonly diffAbsPath: string;
}

export async function seedSupervisedDeliveryTask(
  ws: V05ADeliveryTestWorkspace,
  options?: {
    readonly key?: string;
    readonly title?: string;
    readonly requirement?: string;
    readonly baselineRef?: string;
    readonly nextGreetingSource?: string;
    readonly extraFiles?: Readonly<Record<string, string>>;
    readonly approveReview?: boolean;
    readonly skipReview?: boolean;
    readonly risks?: readonly string[];
    readonly commitSuggestionMessage?: string;
  },
): Promise<SeededSupervisedTaskResult> {
  const key = options?.key ?? `v05a-key-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const keyHash = sha256(key);
  const taskId = `task-v05a-${keyHash.slice(0, 24)}`;
  const title = options?.title ?? "为 greet 函数增加中文空值兜底";
  const requirement = options?.requirement ?? "优化 src/greeting.ts 中的 greet 函数：对空白名称返回默认中文问候语，保持非空输入兼容。";
  const baselineRef = options?.baselineRef ?? ws.baselineSha;
  const nextGreetingSource =
    options?.nextGreetingSource ??
    "export function greet(name: string): string {\n  const trimmed = name.trim();\n  return trimmed.length === 0 ? `你好，朋友` : `Hello, ${trimmed}`;\n}\n";
  const approveReview = options?.approveReview !== false;
  const skipReview = options?.skipReview === true;
  const taskEvidenceDir = path.join(ws.evidenceBaseDir, taskId);
  await mkdir(taskEvidenceDir, { recursive: true });

  const workspaceKey = `v05a-supervised-${taskId}`;
  const limits: V02CLimits = { ...V02C_LIMIT_DEFAULTS };
  const acceptanceCriteria: NumberedAcceptanceCriterion[] = [
    { id: "AC-1", description: "空白输入返回默认中文问候语" },
    { id: "AC-2", description: "非空输入保持既有问候格式并去除首尾空白" },
  ];
  const frozenSummary = "为 greet 增加空白兜底并去除首尾空白。";
  const requirementDigest = computeRequirementDigest(frozenSummary, acceptanceCriteria);
  const resolvedBaselineSha = git(ws.userRepoDir, "rev-parse", "--verify", `${baselineRef}^{commit}`);
  const patchText = await buildRealPatchText(ws.userRepoDir, resolvedBaselineSha, nextGreetingSource, options?.extraFiles);

  const workbenchStore = new WorkbenchStore(ws.dbPath);
  const projectService = new ProjectService(workbenchStore);
  const roleStore = new RoleConfigStore(ws.dbPath);
  const roleConfigService = new RoleConfigService(roleStore, {
    getProject: (id): ProjectConfigurationContext | null => {
      const item = workbenchStore.get(id);
      return item === null ? null : { id: item.id, name: item.name, hardLimits: item.hardLimits };
    },
    listProjects: () => workbenchStore.list().map((item) => ({ id: item.id, name: item.name })),
  });
  const stateStore = new SqliteStateStore({ dbPath: ws.dbPath });
  const orchestrator = new V02COrchestrator(stateStore, taskEvidenceDir);

  try {
    const project = workbenchStore.get(ws.projectId)!;
    const inspected = await projectService.inspect(project.path);
    const resolution = roleConfigService.resolve({ projectId: project.id });
    const roleMaxLaunches: Readonly<Record<AgentRole, number>> = {
      designer: resolution.roles.designer.config.maxLaunches,
      developer: resolution.roles.developer.config.maxLaunches,
      tester: resolution.roles.tester.config.maxLaunches,
      reviewer: resolution.roles.reviewer.config.maxLaunches,
    };

    stateStore.runInTransactionWithConnection((connection) => {
      const snapshot = roleConfigService.freezeSnapshotInTransaction(
        { projectId: project.id, expectedPreviewDigest: resolution.previewDigest },
        (rec) => {
          insertSnapshotRecord(connection, rec);
        },
      );
      const base = buildV02CConfigSnapshot({
        workspaceKey,
        evidenceDir: taskEvidenceDir,
        independencePolicy: "independent_session",
        timeoutMs: limits.maxStageMs,
        baselineRef,
        scenario: "normal",
        limits,
        roleMaxLaunches,
        faults: {},
      });
      const binding = {
        schemaVersion: V03B1_TASK_SCHEMA,
        taskId,
        title,
        requirement,
        requirementDigest: sha256(requirement),
        constraints: null,
        executionMode: V05A_SUPERVISED_DELIVERY_MODE,
        fixture: {
          kind: "supervised_repository_workspace" as const,
          rawRequirement: requirement,
          baselineRef,
          acceptanceCriteria,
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
        idempotency: { keyHash, requestDigest: sha256(canonicalJson({ taskId, title })) },
        authorization: {
          offlineFixtureExecution: false as const,
          realExecution: true as const,
          registeredRepositoryModification: false as const,
          realDelivery: true as const,
        },
      };
      const bindingDigest = sha256(
        canonicalJson({ schemaVersion: "v03b1.task-binding-digest.1", binding: redactUnknown(binding) }),
      );
      const configSnapshot: Record<string, unknown> = {
        ...base,
        sourceMode: "real_cli",
        simulated: false,
        roles: {
          designer: { toolKind: "codex_cli", executionMode: "real_cli" },
          developer: { toolKind: "claude_code_cli", executionMode: "real_cli" },
          tester: { toolKind: "codex_cli", executionMode: "real_cli" },
          reviewer: { toolKind: "codex_cli", executionMode: "real_cli" },
        },
        allowedPaths: [...project.allowedPaths],
        forbiddenPaths: [...project.forbiddenPaths],
        protectedPaths: [...project.hardLimits.protectedPaths],
        v03b1: binding,
        v03b1BindingDigest: bindingDigest,
      };
      orchestrator.createTask({
        taskId,
        workspaceKey,
        baselineRef,
        rawRequirement: requirement,
        configSnapshot,
        evidenceDir: taskEvidenceDir,
        limits,
        budgetPolicy: {
          enforcementMode: "count_and_time",
          countAndTimeLimitsAccepted: true,
        },
      });
    });

    const lease = orchestrator.acquireWorkspaceLease({
      workspaceKey,
      taskId,
    });
    if (!lease.acquired) throw new Error(`Failed to acquire lease for ${taskId}`);
    const leaseToken = lease.lease.leaseToken;
    const now = new Date().toISOString();
    const allowedPaths = [...project.allowedPaths];
    const protectedPaths = [...project.hardLimits.protectedPaths];

    const writeEvidenceJson = async (relPath: string, data: unknown): Promise<{ relPath: string; absPath: string; sha256: string }> => {
      const normalizedRel = relPath.replace(/\\/g, "/");
      const absPath = path.join(taskEvidenceDir, normalizedRel);
      await mkdir(path.dirname(absPath), { recursive: true });
      const raw = `${JSON.stringify(data, null, 2)}\n`;
      await writeFile(absPath, raw, "utf8");
      const digest = createHash("sha256").update(raw, "utf8").digest("hex");
      return { relPath: normalizedRel, absPath, sha256: digest };
    };
    const writeEvidenceText = async (relPath: string, text: string): Promise<{ relPath: string; absPath: string; sha256: string }> => {
      const normalizedRel = relPath.replace(/\\/g, "/");
      const absPath = path.join(taskEvidenceDir, normalizedRel);
      await mkdir(path.dirname(absPath), { recursive: true });
      await writeFile(absPath, text, "utf8");
      const digest = createHash("sha256").update(text, "utf8").digest("hex");
      return { relPath: normalizedRel, absPath, sha256: digest };
    };

    const participants: RoleParticipantSummary[] = [];
    const recordRealRoleAttempt = (
      role: AgentRole,
      attemptId: string,
      adapterName: AdapterName,
      requestedModel: string,
      expectedModelFamily: string,
      durationMs: number,
    ) => {
      const model = {
        requestedModel,
        returnedModel: requestedModel,
        verifiedUpstreamModel: requestedModel,
        expectedModelFamily,
        verificationStatus: "verified" as const,
        verificationReason: "V05 test fixture verified direct model",
      };
      const participant: RoleParticipantSummary = {
        role,
        runId: attemptId,
        adapterName,
        cliVersion: "1.0.0-test",
        executionMode: "real_cli",
        isAi: true,
        connectionName: `V05A ${role}`,
        connectionProvider: adapterName === "claude_code_cli" ? "gateway" : "openai",
        authType: "api_key",
        billingMode: "subscription_quota",
        model,
        canonicalModelFamily: resolveParticipantCanonicalFamily(model),
        usage: {
          cliLaunchCount: 1,
          conversationTurns: 1,
          apiRequestCount: 1,
          inputTokens: 100,
          outputTokens: 50,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          totalTokens: 150,
          source: "cli_reported",
        },
        cost: {
          totalUsd: null,
          currency: "USD",
          source: "cli_reported",
          billingMode: "subscription_quota",
          cliReportedUsd: null,
          budgetCapUsd: null,
          hardCapEnforced: false,
        },
        durationMs,
      };
      participants.push(participant);
      stateStore.updateAttempt({
        attemptId,
        cliVersion: participant.cliVersion,
        requestedModel: model.requestedModel,
        returnedModel: model.returnedModel,
        verifiedUpstreamModel: model.verifiedUpstreamModel,
        modelVerificationStatus: model.verificationStatus,
        usageSource: participant.usage.source,
        billingMode: "subscription_quota",
        cliLaunchCount: participant.usage.cliLaunchCount,
        totalTokens: participant.usage.totalTokens,
        costUsd: null,
        artifactRefs: { participant: JSON.stringify(participant) },
      });
      return {
        cliVersion: participant.cliVersion,
        requestedModel: model.requestedModel,
        returnedModel: model.returnedModel,
        verifiedUpstreamModel: model.verifiedUpstreamModel,
        modelVerificationStatus: model.verificationStatus,
        cliLaunchCount: 1,
        modelApiRequests: 1,
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        totalTokens: 150,
        costUsd: null,
        usageSource: "cli_reported" as const,
        billingMode: "subscription_quota" as const,
      };
    };

    // 1. Design stage
    const designNode = stateStore.listNodes(taskId).find((n) => n.nodeType === "design")!;
    const designStart = orchestrator.startAttempt({
      taskId,
      nodeId: designNode.nodeId,
      executorKind: "codex_cli",
      executionMode: "real_cli",
      workspaceLeaseToken: leaseToken,
      requestedModel: "gpt-5.4",
    });
    if (!designStart.started) throw new Error(`design start failed: ${designStart.reason}`);
    const designTelemetry = recordRealRoleAttempt("designer", designStart.attempt.attemptId, "codex_cli", "gpt-5.4", "gpt", 120);
    const designId = `design-${taskId.slice(-8)}`;
    const designReport: V02BDesignReport = {
      schemaVersion: "v02b-design-report.1",
      executionMode: "real_cli",
      simulated: false,
      role: "designer",
      designerSessionId: `sess-designer-${taskId.slice(-8)}`,
      designId,
      taskId,
      requirementVersion: 1,
      createdAt: now,
      status: "passed",
      designReadiness: "ready",
      baselineRef,
      rawRequirement: requirement,
      requirementSummary: frozenSummary,
      acceptanceCriteria,
      allowedPaths,
      protectedPaths,
      isolationProof: {
        readOnly: true,
        modifiedBusinessCode: false,
      },
    };
    const designFile = await writeEvidenceJson("design/design-report.json", designReport);
    orchestrator.commitDesign({
      node: designStart.node,
      attempt: designStart.attempt,
      elapsedMs: 120,
      frozenRequirementSummary: frozenSummary,
      acceptanceCriteria,
      sourceDesignId: designId,
      evidence: {
        evidenceType: "design_report",
        filePath: designFile.relPath,
        contentSha256: designFile.sha256,
        summary: { designId, status: "passed" },
      },
      resultSummary: "需求冻结完成",
      telemetry: designTelemetry,
    });

    // 2. Test plan stage
    const testPlanNode = stateStore.listNodes(taskId).find((n) => n.nodeType === "test_plan")!;
    const planStart = orchestrator.startAttempt({
      taskId,
      nodeId: testPlanNode.nodeId,
      executorKind: "codex_cli",
      executionMode: "real_cli",
      workspaceLeaseToken: leaseToken,
      requestedModel: "deepseek-reasoner",
    });
    if (!planStart.started) throw new Error(`test_plan start failed: ${planStart.reason}`);
    const planTelemetry = recordRealRoleAttempt("tester", planStart.attempt.attemptId, "codex_cli", "deepseek-reasoner", "deepseek", 140);
    const planVersion = "plan-r1-v1";
    const casesFile = await writeEvidenceText("test-plan/independent-cases.mjs", "export const cases = ['TC-1', 'TC-2'];\n");
    const testerSessionId = `sess-tester-${taskId.slice(-8)}`;
    const sealedPlan: V02BSealedTestPlan = {
      schemaVersion: "v02b-test-plan.1",
      executionMode: "real_cli",
      simulated: false,
      role: "tester",
      testerSessionId,
      createdAt: now,
      taskId,
      requirementVersion: 1,
      requirementDigest,
      baselineRef,
      verificationPlanVersion: planVersion,
      allowedPaths,
      protectedPaths,
      casesScriptPath: casesFile.relPath,
      casesSha256: casesFile.sha256,
      expectedCases: [
        { caseId: "TC-1", criterionId: "AC-1", title: "空白输入兜底", expectedBehavior: "返回 你好，朋友" },
        { caseId: "TC-2", criterionId: "AC-2", title: "常规输入去空白", expectedBehavior: "返回 Hello, SoloForge" },
      ],
      isolationProof: {
        readBusinessImplementation: false,
        modifiedBusinessCode: false,
        sharedDeveloperSession: false,
        inputSource: "frozen_requirement_and_baseline_only",
      },
    };
    const planFile = await writeEvidenceJson("test-plan/test-plan.json", sealedPlan);
    orchestrator.commitTestPlan({
      node: planStart.node,
      attempt: planStart.attempt,
      elapsedMs: 140,
      plan: sealedPlan,
      planRelPath: planFile.relPath,
      planSha256: planFile.sha256,
      casesRelPath: casesFile.relPath,
      casesSha256: casesFile.sha256,
      revision: 1,
      previousPlanVersion: null,
      changeReason: "初始封存独立测试方案",
      resultSummary: "独立测试方案已封存",
      telemetry: planTelemetry,
    });

    // 3. Develop stage
    const devNode = stateStore.listNodes(taskId).find((n) => n.nodeType === "develop")!;
    const devStart = orchestrator.startAttempt({
      taskId,
      nodeId: devNode.nodeId,
      executorKind: "claude_code_cli",
      executionMode: "real_cli",
      workspaceLeaseToken: leaseToken,
      requestedModel: "claude-sonnet-4-6",
    });
    if (!devStart.started) throw new Error(`develop start failed: ${devStart.reason}`);
    const devTelemetry = recordRealRoleAttempt("developer", devStart.attempt.attemptId, "claude_code_cli", "claude-sonnet-4-6", "claude", 180);
    const diffFile = await writeEvidenceText("candidates/r1/workspace.diff", patchText);
    const snapshotFiles: Record<string, string> = { "src/greeting.ts": sha256(nextGreetingSource) };
    if (options?.extraFiles !== undefined) {
      for (const [relPath, content] of Object.entries(options.extraFiles)) {
        snapshotFiles[relPath] = sha256(content);
      }
    }
    const snapshotSha256 = sha256(canonicalJson({ files: snapshotFiles }));
    const developerRunId = `run-dev-${taskId.slice(-8)}-r1`;
    const developerSessionId = `sess-dev-${taskId.slice(-8)}`;
    const changedFiles = Object.keys(snapshotFiles).sort();
    const candidateDigest = computeCandidateDigest({
      developerRunId,
      allowedPaths,
      diffText: patchText,
      requirementSummary: frozenSummary,
      acceptanceCriteria,
    });
    const candidateId = `cand-${taskId.slice(-8)}-r1`;
    const devReport: V02BDeveloperReport = {
      schemaVersion: "v02b-developer-report.1",
      executionMode: "real_cli",
      simulated: false,
      role: "developer",
      developerSessionId,
      runId: developerRunId,
      taskId,
      requirementVersion: 1,
      round: 1,
      frozenDesignId: designId,
      baselineRef,
      createdAt: now,
      status: "passed",
      exitConfirmed: true,
      diffPath: diffFile.relPath,
      diffSha256: diffFile.sha256,
      snapshotSha256,
      changedFiles,
      unauthorizedPaths: [],
      symlinkViolations: [],
      isolationProof: {
        readTestSourceCode: false,
        readTesterSession: false,
        modifiedTestPlanOrEvidence: false,
        modifiedProtectedPaths: false,
      },
      receivedReworkHandoff: null,
    };
    const devReportFile = await writeEvidenceJson("candidates/r1/developer-report.json", devReport);
    orchestrator.commitDevelop({
      node: devStart.node,
      attempt: devStart.attempt,
      elapsedMs: 180,
      candidate: {
        candidateId,
        sourceRunId: developerRunId,
        candidateDigest,
        candidateDigestVersion: CURRENT_CANDIDATE_DIGEST_VERSION,
        diffSha256: diffFile.sha256,
        snapshotSha256,
        changedFiles,
        diffPath: diffFile.relPath,
        reportPath: devReportFile.relPath,
      },
      developerReportPath: devReportFile.relPath,
      developerReportSha256: devReportFile.sha256,
      diffSha256: diffFile.sha256,
      changedFiles,
      resultSummary: "候选代码补丁已封存",
      telemetry: devTelemetry,
    });

    // 4. Programmatic verify stage
    const verifyNode = stateStore.listNodes(taskId).find((n) => n.nodeType === "verify")!;
    const verifyStart = orchestrator.startAttempt({
      taskId,
      nodeId: verifyNode.nodeId,
      executorKind: "programmatic_verifier",
      executionMode: "programmatic",
      workspaceLeaseToken: leaseToken,
    });
    if (!verifyStart.started) throw new Error(`verify start failed: ${verifyStart.reason}`);
    const verStdout = await writeEvidenceText("verify/r1/stdout.log", "PASS TC-1\nPASS TC-2\n");
    const verStderr = await writeEvidenceText("verify/r1/stderr.log", "");
    const verifyRelPath = "verify/r1/verification-report.json";
    const verifyReport: V02BVerificationReport = {
      schemaVersion: "v02b-verification-report.1",
      executionMode: "programmatic",
      verifierIsAgent: false,
      simulatedSubject: false,
      verifyId: `ver-${taskId.slice(-8)}-r1`,
      taskId,
      requirementVersion: 1,
      round: 1,
      nodeId: verifyStart.node.nodeId,
      attemptId: verifyStart.attempt.attemptId,
      candidateId,
      candidateDigest,
      diffSha256: diffFile.sha256,
      snapshotSha256,
      developerRunId,
      verificationPlanVersion: planVersion,
      testPlanPath: planFile.relPath,
      testPlanSha256: planFile.sha256,
      casesSha256: casesFile.sha256,
      startedAt: now,
      finishedAt: now,
      durationMs: 45,
      status: "passed",
      passed: true,
      failureCode: null,
      cleanReplayVerified: true,
      protectedPathsUntouched: true,
      totalTests: 2,
      passedTests: 2,
      failedTests: 0,
      cases: [
        { caseId: "TC-1", criterionId: "AC-1", name: "空白输入兜底", passed: true, minimalRepro: "greet('   ')", expected: "你好，朋友", actual: "你好，朋友", message: null },
        { caseId: "TC-2", criterionId: "AC-2", name: "常规输入去空白", passed: true, minimalRepro: "greet(' SoloForge ')", expected: "Hello, SoloForge", actual: "Hello, SoloForge", message: null },
      ],
      minimalFailureHandoff: null,
      exitConfirmed: true,
      exitCode: 0,
      signal: null,
      summary: "2/2 独立用例通过，干净副本重放一致。",
      sanitizedError: null,
      evidence: {
        reportPath: verifyRelPath,
        stdoutPath: verStdout.relPath,
        stderrPath: verStderr.relPath,
      },
    };
    const verifyFile = await writeEvidenceJson(verifyRelPath, verifyReport);
    const candidateRecord = stateStore.getCandidate(candidateId)!;
    orchestrator.commitVerification({
      node: verifyStart.node,
      attempt: verifyStart.attempt,
      elapsedMs: 45,
      candidate: candidateRecord,
      report: verifyReport,
      reportRelPath: verifyFile.relPath,
      reportSha256: verifyFile.sha256,
      diffText: patchText,
    });

    // 5. Independent review stage
    const reviewRelPath = "review/r1/review-report.json";
    let reviewAbsPath = path.join(taskEvidenceDir, reviewRelPath);
    const fallbackOutcome = deriveV02BIndependenceOutcome(
      "independent_session",
      {
        differentTools: true,
        differentModels: null,
        differentModelFamilies: null,
        developerModelVerified: false,
        reviewerModelVerified: false,
        developerCanonicalFamily: null,
        reviewerCanonicalFamily: null,
      },
      true,
    );
    let fullIndependence = {
      policy: "independent_session" as const,
      passed: fallbackOutcome.passed,
      effectiveLevel: fallbackOutcome.effectiveLevel,
      autoDowngraded: false as const,
      differentTools: true,
      differentSessions: true,
      differentModels: null as boolean | null,
      differentModelFamilies: null as boolean | null,
      developerModelVerified: false,
      reviewerModelVerified: false,
      developerCanonicalFamily: null as string | null,
      reviewerCanonicalFamily: null as string | null,
      failureCode: fallbackOutcome.failureCode,
      reason: fallbackOutcome.passed ? "independent_session verified" : (fallbackOutcome.failureCode ?? "independence_failed"),
    };

    if (!skipReview) {
      const reviewNode = stateStore.listNodes(taskId).find((n) => n.nodeType === "review")!;
      const reviewStart = orchestrator.startAttempt({
        taskId,
        nodeId: reviewNode.nodeId,
        executorKind: "codex_cli",
        executionMode: "real_cli",
        workspaceLeaseToken: leaseToken,
        requestedModel: "gpt-5.4",
      });
      if (!reviewStart.started) throw new Error(`review start failed: ${reviewStart.reason}`);
      const reviewTelemetry = recordRealRoleAttempt("reviewer", reviewStart.attempt.attemptId, "codex_cli", "gpt-5.4", "gpt", 110);
      const persistedDevAttempt = stateStore.listAttempts(taskId).find((a) => a.attemptId === devStart.attempt.attemptId)!;
      const persistedReviewAttempt = stateStore.listAttempts(taskId).find((a) => a.attemptId === reviewStart.attempt.attemptId)!;
      const persistedFactsRes = persistedIndependenceFacts(stateStore.getTask(taskId)!, persistedDevAttempt, persistedReviewAttempt);
      if (!persistedFactsRes.ok) {
        throw new Error(`persistedIndependenceFacts failed: ${persistedFactsRes.reason}`);
      }
      const derived = deriveV02BIndependenceOutcome(persistedFactsRes.policy, persistedFactsRes.facts, true);
      fullIndependence = {
        policy: "independent_session" as const,
        passed: derived.passed,
        effectiveLevel: derived.effectiveLevel,
        autoDowngraded: false as const,
        differentTools: persistedFactsRes.facts.differentTools,
        differentSessions: true,
        differentModels: persistedFactsRes.facts.differentModels,
        differentModelFamilies: persistedFactsRes.facts.differentModelFamilies,
        developerModelVerified: persistedFactsRes.facts.developerModelVerified,
        reviewerModelVerified: persistedFactsRes.facts.reviewerModelVerified,
        developerCanonicalFamily: persistedFactsRes.facts.developerCanonicalFamily,
        reviewerCanonicalFamily: persistedFactsRes.facts.reviewerCanonicalFamily,
        failureCode: derived.failureCode,
        reason: derived.passed ? "independent_session verified" : (derived.failureCode ?? "independence_failed"),
      };
      const reviewReport: V02BReviewReport & { readonly risks?: readonly string[] } = {
        schemaVersion: "v02b-review-report.1",
        executionMode: "real_cli",
        simulated: false,
        role: "reviewer",
        reviewId: `rev-${taskId.slice(-8)}-r1`,
        reviewerSessionId: `sess-reviewer-${taskId.slice(-8)}`,
        developerSessionId,
        testerSessionId,
        createdAt: now,
        taskId,
        requirementVersion: 1,
        round: 1,
        nodeId: reviewStart.node.nodeId,
        attemptId: reviewStart.attempt.attemptId,
        candidateId,
        candidateDigest,
        candidateDigestVersion: CURRENT_CANDIDATE_DIGEST_VERSION,
        diffSha256: diffFile.sha256,
        snapshotSha256,
        developerRunId,
        frozenDesignId: designId,
        frozenRequirementSummary: frozenSummary,
        verificationPlanVersion: planVersion,
        verificationReportPath: verifyFile.relPath,
        status: approveReview ? "passed" : "blocked",
        verdict: approveReview ? "approve" : "blocked",
        deliveryEligible: approveReview,
        failureCode: approveReview ? null : "review_changes_requested",
        protectedPathsVerifiedUntouched: true,
        independence: fullIndependence,
        criteriaResults: [
          { id: "AC-1", status: approveReview ? "pass" : "fail", evidence: "TC-1 验证空白输入返回默认中文问候语" },
          { id: "AC-2", status: "pass", evidence: "TC-2 验证非空输入修剪首尾空白" },
        ],
        risks: [...(options?.risks ?? ["仅覆盖 greet 单函数，请确认调用方对中文默认问候语的展示宽度"])],
        isolationProof: {
          freshSession: true,
          readOnly: true,
          modifiedBusinessCode: false,
          reliedOnlyOnVerifiedArtifacts: true,
        },
        summary: approveReview ? "独立验收通过，所有必测与验收项均满足。" : "独立验收未通过，存在待修复问题。",
        suggestedCommitMessage: options?.commitSuggestionMessage ?? "feat: 为 greet 函数补充空白名称中文兜底与去空格处理",
      };
      const reviewFile = await writeEvidenceJson(reviewRelPath, reviewReport);
      reviewAbsPath = reviewFile.absPath;
      orchestrator.commitReview({
        node: reviewStart.node,
        attempt: reviewStart.attempt,
        elapsedMs: 110,
        candidate: candidateRecord,
        report: reviewReport,
        reportRelPath: reviewFile.relPath,
        reportSha256: reviewFile.sha256,
        disposition: approveReview ? "approve" : "implementation_defect",
        telemetry: reviewTelemetry,
      });
    }

    // 6. Write and register collab_report bound to task.collabId
    const auth = orchestrator.verifyCandidateAuthorization(taskId, candidateId);
    const collabId = `v02c-${taskId.slice(-12)}`;
    const usage = orchestrator.getUsage(taskId);
    const traces = orchestrator.getCandidateTraces(taskId);
    const hardChecks = orchestrator.getHardChecksForCandidate(taskId, candidateId);
    const taskSnap = stateStore.getTask(taskId)!;
    const devParticipant = participants.find((p) => p.role === "developer");
    const revParticipant = participants.find((p) => p.role === "reviewer");
    const reportIndependence =
      devParticipant !== undefined && revParticipant !== undefined
        ? evaluateCrossModelIndependence(devParticipant, revParticipant, "independent_session")
        : null;
    const collabReport: V02CFourRoleReport = {
      schemaVersion: "v02c-four-role-report.1",
      workflowMode: "four_role_v02c",
      collabId,
      taskId,
      executionMode: "real_cli",
      simulated: false,
      verifierIsAgent: false,
      scenario: "normal",
      stateDbPath: ws.dbPath,
      evidenceDir: taskEvidenceDir,
      status: auth.authorized ? "passed" : "blocked",
      taskStatus: taskSnap.status,
      deliveryEligible: auth.authorized,
      failureCode: auth.authorized ? null : (auth.failureCode ?? "candidate_not_authorized"),
      stopReason: auth.authorized ? "local_delivery_authorized" : auth.reason,
      startedAt: now,
      finishedAt: now,
      durationMs: 600,
      requestedIndependencePolicy: "independent_session",
      independence: reportIndependence,
      participants,
      requirementVersion: 1,
      baselineRef,
      designReportPath: designFile.relPath,
      testPlanPath: planFile.relPath,
      verificationPlanVersion: planVersion,
      candidates: [...traces],
      reworkHandoff: null,
      finalCandidateId: candidateId,
      finalAuthorization: auth,
      criteriaResults: [
        { id: "AC-1", status: approveReview ? "pass" : "fail", evidence: "TC-1" },
        { id: "AC-2", status: "pass", evidence: "TC-2" },
      ],
      hardChecks: [...hardChecks],
      disagreements: [],
      decisions: [],
      pendingDecisionId: null,
      planRevisions: [...stateStore.listV02CPlanRevisions(taskId)],
      supplementRecords: [],
      failureObservations: [],
      developerReworkRounds: usage.developerReworkRounds,
      usage,
      progressQueryCount: 0,
      orchestratorDecision: auth.reason,
      sanitizedError: null,
      reportPath: `${collabId}/report.json`,
    };
    const collabFile = await writeEvidenceJson(`${collabId}/report.json`, collabReport);
    stateStore.insertEvidence({
      evidenceId: `ev-collab-${taskId.slice(-8)}`,
      taskId,
      requirementVersion: 1,
      candidateId,
      candidateDigest,
      verificationPlanVersion: planVersion,
      evidenceType: "collab_report",
      filePath: collabFile.relPath,
      contentSha256: collabFile.sha256,
      summary: {
        collabId,
        status: collabReport.status,
        deliveryEligible: collabReport.deliveryEligible,
        simulated: false,
      },
    });
    stateStore.updateTask({
      taskId,
      expectedStateVersion: stateStore.getTask(taskId)!.stateVersion,
      collabId,
    });
    orchestrator.releaseWorkspaceLease(workspaceKey, leaseToken, taskId);

    return {
      taskId,
      candidateId,
      candidateDigest,
      taskEvidenceDir,
      reviewReportAbsPath: reviewAbsPath,
      verificationReportAbsPath: verifyFile.absPath,
      diffAbsPath: diffFile.absPath,
    };
  } finally {
    stateStore.close();
    roleStore.close();
    workbenchStore.close();
  }
}
