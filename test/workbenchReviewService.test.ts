import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { parseUnifiedDiff } from "../src/diffParser.js";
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
import { buildV02CConfigSnapshot, runV02CFourRoleTask } from "../src/v02cRunner.js";
import { V02C_LIMIT_DEFAULTS, type V02CLimits, type V02CScenario } from "../src/v02cTypes.js";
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

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
}

async function createGitRepo(dir: string, name: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "review-service@example.invalid");
  git(dir, "config", "user.name", "Review Service Test");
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
      baseUrlEnvVar: "SOLOFORGE_REVIEW_TEST_GEMINI_URL",
      authType: "auth_token_env",
      credentialEnvVar: "SOLOFORGE_REVIEW_TEST_GEMINI_TOKEN",
      billingMode: "gateway_billed",
      viaGateway: true,
      gatewayName: "Review Test Gateway",
      declaredUpstream: "gemini-api",
    };
  }
  return {
    name,
    provider: "deepseek_official",
    protocol: "openai_responses_compatible",
    baseUrlEnvVar: "SOLOFORGE_REVIEW_TEST_DEEPSEEK_URL",
    authType: "api_key_env",
    credentialEnvVar: "SOLOFORGE_REVIEW_TEST_DEEPSEEK_KEY",
    billingMode: "api_pay_as_you_go",
    viaGateway: false,
    declaredUpstream: "DeepSeek Official",
  };
}

interface ReviewFixture {
  readonly tmp: string;
  readonly db: string;
  readonly evidenceDir: string;
  readonly repoDir: string;
  readonly projectId: string;
  readonly templateId: string;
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
    readonly requirement?: string;
    readonly scenario: V02CScenario;
    readonly limits?: Partial<V02CLimits>;
    readonly run?: boolean;
    readonly maxStagesToExecute?: number;
    readonly cancelAfterCreate?: boolean;
  }) => Promise<string>;
  readonly close: () => Promise<void>;
}

async function withReviewFixture(fn: (fixture: ReviewFixture) => Promise<void>): Promise<void> {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v03b2-review-svc-"));
  const db = path.join(tmp, "workbench.sqlite");
  const evidenceDir = path.join(tmp, "evidence");
  const repoDir = await createGitRepo(path.join(tmp, "repo-a"), "repo-a");
  const projectStore = new WorkbenchStore(db);
  const projectService = new ProjectService(projectStore);
  const project = await projectService.create({ path: repoDir, name: "审阅测试项目 A" });
  projectService.select(project.id);
  const roleStore = new RoleConfigStore(db);
  const roleConfigService = new RoleConfigService(roleStore, {
    getProject: (id): ProjectConfigurationContext | null => {
      const item = projectStore.get(id);
      return item === null ? null : { id: item.id, name: item.name, hardLimits: item.hardLimits };
    },
    listProjects: () => projectStore.list().map((item) => ({ id: item.id, name: item.name })),
  });
  const designer = roleConfigService.createConnection(connectionPayload("Review Designer", "openai"));
  const developer = roleConfigService.createConnection(connectionPayload("Review Developer", "gateway"));
  const tester = roleConfigService.createConnection(connectionPayload("Review Tester", "deepseek"));
  const reviewer = roleConfigService.createConnection(connectionPayload("Review Reviewer", "openai"));
  const makeRole = (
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
  const template = roleConfigService.createTemplate({
    name: "Review Offline Template",
    description: "V03-B2 offline review fixture",
    independencePolicy: "independent_session",
    roles: {
      designer: makeRole("codex_cli", designer, "gpt-review-designer", "openai", "plan", ["Read"], 2),
      developer: makeRole("claude_code_cli", developer, "gemini-review-developer", "gemini", "acceptEdits", ["Read", "Edit"], 3),
      tester: makeRole("codex_cli", tester, "deepseek-review-tester", "deepseek", "plan", ["Read"], 3),
      reviewer: makeRole("codex_cli", reviewer, "gpt-review-reviewer", "openai", "plan", ["Read"], 3),
    },
  });
  roleConfigService.saveProjectBinding(project.id, { templateId: template.id, templateVersion: template.configVersion });
  const stateStore = new SqliteStateStore({ dbPath: db });
  const taskService = new WorkbenchTaskService({
    store: projectStore,
    roleConfigService,
    stateStore,
    stateDbPath: db,
    evidenceBaseDir: evidenceDir,
    inspectProject: (projectPath) => projectService.inspect(projectPath),
  });
  const reviewService = new WorkbenchReviewService({ stateStore, taskService });

  const seedScenarioTask: ReviewFixture["seedScenarioTask"] = async (options) => {
    const keyHash = sha256(options.key);
    const taskId = `task-v03b1-${keyHash.slice(0, 24)}`;
    const taskEvidenceDir = path.join(evidenceDir, taskId);
    const workspaceKey = `v03b1-offline-${taskId}`;
    const workspaceParent = path.join(os.tmpdir(), "soloforge-v03b1-workspaces", taskId);
    const limits: V02CLimits = {
      maxStageMs: options.limits?.maxStageMs ?? V02C_LIMIT_DEFAULTS.maxStageMs,
      maxTaskMs: options.limits?.maxTaskMs ?? V02C_LIMIT_DEFAULTS.maxTaskMs,
      maxReworkRounds: options.limits?.maxReworkRounds ?? V02C_LIMIT_DEFAULTS.maxReworkRounds,
      maxRoleStarts: options.limits?.maxRoleStarts ?? V02C_LIMIT_DEFAULTS.maxRoleStarts,
      maxSafeRetries: options.limits?.maxSafeRetries ?? V02C_LIMIT_DEFAULTS.maxSafeRetries,
      decisionTtlMs: options.limits?.decisionTtlMs ?? V02C_LIMIT_DEFAULTS.decisionTtlMs,
    };
    const requirement = options.requirement ?? "在投递记录中增加只看结果不确定的筛选，刷新保留并清除后恢复全部。";
    const inspected = await projectService.inspect(project.path);
    const currentProject = projectStore.get(project.id)!;
    const resolution = roleConfigService.resolve({ projectId: project.id });
    const roleMaxLaunches: Readonly<Record<AgentRole, number>> = {
      designer: resolution.roles.designer.config.maxLaunches,
      developer: resolution.roles.developer.config.maxLaunches,
      tester: resolution.roles.tester.config.maxLaunches,
      reviewer: resolution.roles.reviewer.config.maxLaunches,
    };
    const fixtureBaseline = computeDeliveryRecordsBaselineRef();
    const projectBinding = {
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
    };
    stateStore.runInTransactionWithConnection((connection) => {
      const snapshot = roleConfigService.freezeSnapshotInTransaction(
        { projectId: project.id, expectedPreviewDigest: resolution.previewDigest },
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
        faults: {},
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
        project: projectBinding,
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
    if (options.cancelAfterCreate) {
      new V02COrchestrator(stateStore, taskEvidenceDir).cancelTask(taskId, "测试主动取消任务");
      return taskId;
    }
    if (options.run !== false) {
      try {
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
          faults: {},
          maxStagesToExecute: options.maxStagesToExecute ?? 30,
        });
      } finally {
        await rm(workspaceParent, { recursive: true, force: true }).catch(() => {});
      }
    }
    return taskId;
  };

  const close = async (): Promise<void> => {
    await taskService.close();
    stateStore.close();
    roleStore.close();
    projectStore.close();
  };

  try {
    await fn({
      tmp,
      db,
      evidenceDir,
      repoDir,
      projectId: project.id,
      templateId: template.id,
      projectStore,
      projectService,
      roleStore,
      roleConfigService,
      stateStore,
      taskService,
      reviewService,
      seedScenarioTask,
      close,
    });
  } finally {
    await close().catch(() => {});
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

describe("V03-B2 WorkbenchReviewService", () => {
  it("AC01 & AC02: renders full timeline, A->B rework isolation, sealed diffs, per-AC evidence and deterministic Chinese commit suggestion", async () => {
    await withReviewFixture(async (fixture) => {
      const taskId = await fixture.seedScenarioTask({
        key: "review-normal-rework-0001",
        title: "筛选不确定投递记录",
        scenario: "normal",
      });

      const review = fixture.reviewService.getReview(taskId);
      assert.equal(review.schemaVersion, "v03b2.task-review.1");
      assert.equal(review.task.status, "ready_for_delivery");
      assert.equal(review.deliverySummary.fixtureDeliveryEligible, true);
      assert.equal(review.deliverySummary.realDeliveryAuthorized, false);
      assert.equal(review.header.executionProvenance.simulated, true);
      assert.equal(review.header.executionProvenance.verifierIsAgent, false);

      // Timeline has design, test_plan, develop(r1), verify(r1), develop(r2 rework), verify(r2), review(r2)
      const roles = new Set(review.timeline.nodes.map((n) => n.role));
      assert.deepEqual([...roles].sort(), ["designer", "developer", "reviewer", "tester", "verifier"]);
      const reworkNode = review.timeline.nodes.find((n) => n.nodeType === "develop" && n.round === 2);
      assert.ok(reworkNode !== undefined && reworkNode.isRework === true);
      assert.ok(reworkNode.dependencies.length > 0);
      assert.ok(reworkNode.attempts.length >= 1);

      // Two candidates strictly isolated: Candidate A (round 1) failed AC-3, Candidate B (round 2) passed and authorized
      assert.equal(review.candidates.length, 2);
      const candA = review.candidates[0]!;
      const candB = review.candidates[1]!;
      assert.equal(candA.round, 1);
      assert.equal(candA.isCurrentFinal, false);
      assert.equal(candA.threeWayGate.programmaticVerification.status, "failed");
      assert.equal(candA.threeWayGate.reviewerJudgment.status, "not_run");
      assert.equal(candA.threeWayGate.orchestratorAuthorization.authorized, false);
      assert.equal(candA.criteriaEvidence.find((c) => c.id === "AC-3")?.status, "failed");
      // Historical passing ACs on Candidate A must NOT be treated as current valid pass
      assert.equal(candA.criteriaEvidence.find((c) => c.id === "AC-1")?.status, "invalidated");

      assert.equal(candB.round, 2);
      assert.equal(candB.isCurrentFinal, true);
      assert.equal(candB.lifecycleRole, "current_final");
      assert.equal(candB.threeWayGate.programmaticVerification.status, "passed");
      assert.equal(candB.threeWayGate.hardChecks.status, "passed");
      assert.equal(candB.threeWayGate.reviewerJudgment.status, "approved");
      assert.equal(candB.threeWayGate.orchestratorAuthorization.authorized, true);
      assert.ok(candB.reworkTransition !== null);
      assert.equal(candB.reworkTransition.previousCandidateId, candA.candidateId);
      assert.deepEqual(candB.reworkTransition.failedCriteria, ["AC-3"]);
      assert.equal(candB.reworkTransition.includesTestSourceCode, false);
      assert.equal(candB.reworkTransition.reworkResolved, true);
      for (const ac of candB.criteriaEvidence) {
        assert.equal(ac.status, "passed", `${ac.id} should pass on final candidate B`);
        assert.ok(ac.testerCases.length >= 1);
        assert.ok(ac.currentProgrammaticResults.length >= 1);
        assert.ok(ac.reviewerCurrent !== null && ac.reviewerCurrent.status === "pass");
        assert.equal(ac.verificationLayers.cleanCopyReplay.passed, true);
        assert.equal(ac.verificationLayers.hardChecks.passed, true);
        assert.equal(ac.verificationLayers.baselineVerification.recorded, false);
      }

      // Diffs are real sealed diffs against frozen baseline and differ between A and B
      const diffA = fixture.reviewService.getCandidateDiff(taskId, candA.candidateId);
      const diffB = fixture.reviewService.getCandidateDiff(taskId, candB.candidateId);
      assert.equal(diffA.integrityValid, true);
      assert.equal(diffB.integrityValid, true);
      assert.notEqual(diffA.diffSha256, diffB.diffSha256);
      assert.ok((diffB.diff?.files.length ?? 0) >= 1);
      assert.ok((diffB.diff?.additions ?? 0) > 0);

      // Deterministic local Chinese commit suggestion explicitly labeled as non-Reviewer output
      assert.equal(review.deliverySummary.commitSuggestion.source, "deterministic_local_fallback");
      assert.match(review.deliverySummary.commitSuggestion.sourceLabel, /非 Reviewer 原始输出/);
      assert.match(review.deliverySummary.commitSuggestion.message, /^feat: 筛选不确定投递记录/);
      assert.equal(review.deliverySummary.commitSuggestion.eligibleForUse, true);
    });
  });

  it("AC03: isolates supplemental test plan revisions so old-plan evidence cannot masquerade as current", async () => {
    await withReviewFixture(async (fixture) => {
      // Pause right after supplemental test_plan (v2) before verify(v2)
      const pausedTaskId = await fixture.seedScenarioTask({
        key: "review-supplement-paused-0001",
        title: "补测修订进行中",
        scenario: "supplement_correct",
        maxStagesToExecute: 6,
      });
      const pausedReview = fixture.reviewService.getReview(pausedTaskId);
      assert.ok(pausedReview.timeline.planRevisions.length >= 2, "should have at least two plan revisions");
      const pausedCand = pausedReview.candidates.at(-1)!;
      assert.equal(pausedCand.threeWayGate.programmaticVerification.status, "stale");
      assert.equal(pausedCand.threeWayGate.reviewerJudgment.status, "stale");
      assert.equal(pausedCand.threeWayGate.orchestratorAuthorization.authorized, false);
      assert.equal(pausedReview.deliverySummary.fixtureDeliveryEligible, false);
      for (const ac of pausedCand.criteriaEvidence) {
        assert.equal(ac.status, "invalidated", "old plan results must be marked invalidated once plan v2 exists");
        assert.equal(ac.currentProgrammaticResults.length, 0);
        assert.ok(ac.historicalProgrammaticResults.length >= 1);
      }

      // Run full supplement_correct to completion and verify both historical and current plan records are separated
      const completeTaskId = await fixture.seedScenarioTask({
        key: "review-supplement-done-0002",
        title: "补测修订全量闭环",
        scenario: "supplement_correct",
      });
      const doneReview = fixture.reviewService.getReview(completeTaskId);
      assert.equal(doneReview.deliverySummary.fixtureDeliveryEligible, true);
      assert.equal(doneReview.timeline.planRevisions.length, 2);
      const finalCand = doneReview.candidates.at(-1)!;
      const ac3 = finalCand.criteriaEvidence.find((c) => c.id === "AC-3")!;
      assert.equal(ac3.status, "passed");
      assert.ok(ac3.currentProgrammaticResults.length >= 2, "AC-3 current plan v2 must include supplemental case");
      assert.ok(ac3.historicalProgrammaticResults.length >= 1, "AC-3 must retain historical plan v1 records separately");
      assert.ok(ac3.reviewerCurrent !== null && ac3.reviewerCurrent.status === "pass");
      assert.ok(ac3.reviewerHistorical.some((r) => r.status === "insufficient_evidence"));
      assert.ok(ac3.testerCases.some((tc) => tc.isAddedInRevision === true));
    });
  });

  it("AC04 & AC05: blocks delivery when programmatic tests pass but hard checks fail, and reports Reviewer not_run / insufficient_evidence / ambiguity", async () => {
    await withReviewFixture(async (fixture) => {
      const hardFailId = await fixture.seedScenarioTask({
        key: "review-hard-check-fail-0001",
        title: "硬性检查违背场景",
        scenario: "authority_violation",
      });
      const hardReview = fixture.reviewService.getReview(hardFailId);
      assert.equal(hardReview.deliverySummary.fixtureDeliveryEligible, false);
      assert.equal(hardReview.deliverySummary.realDeliveryAuthorized, false);
      const cand = hardReview.candidates.at(-1)!;
      assert.equal(cand.threeWayGate.programmaticVerification.status, "passed");
      assert.equal(cand.threeWayGate.hardChecks.status, "failed");
      assert.ok(cand.threeWayGate.hardChecks.failedIds.includes("forbidden_behavior_static"));
      assert.equal(cand.threeWayGate.reviewerJudgment.status, "not_run");
      assert.equal(cand.threeWayGate.orchestratorAuthorization.authorized, false);
      assert.equal(cand.criteriaEvidence.some((c) => c.status === "passed"), false);
      assert.equal(cand.criteriaEvidence.find((c) => c.id === "AC-4")?.status, "failed");

      const ambigId = await fixture.seedScenarioTask({
        key: "review-reviewer-ambig-0002",
        title: "Reviewer 审阅分歧等待裁决",
        scenario: "human_ambiguity_review",
      });
      const ambigReview = fixture.reviewService.getReview(ambigId);
      assert.equal(ambigReview.task.status, "waiting_decision");
      assert.equal(ambigReview.deliverySummary.fixtureDeliveryEligible, false);
      assert.ok(ambigReview.timeline.decisions.some((d) => d.status === "pending"));
      const ambigCand = ambigReview.candidates.at(-1)!;
      assert.equal(ambigCand.threeWayGate.reviewerJudgment.status, "insufficient_evidence");
      assert.equal(ambigCand.criteriaEvidence.find((c) => c.id === "AC-3")?.status, "insufficient_evidence");
    });
  });

  it("AC06: revokes authorization on final-candidate critical corruption or symlink escape, while preserving authorization when historical non-critical evidence is corrupted", async () => {
    await withReviewFixture(async (fixture) => {
      const taskId = await fixture.seedScenarioTask({
        key: "review-evidence-corrupt-0001",
        title: "证据损坏边界验证",
        scenario: "normal",
      });
      const before = fixture.reviewService.getReview(taskId);
      assert.equal(before.deliverySummary.fixtureDeliveryEligible, true);
      const candA = before.candidates[0]!;
      const candB = before.candidates[1]!;
      const task = fixture.stateStore.getTask(taskId)!;
      const evidences = fixture.stateStore.listEvidences(taskId);

      // 1. Corrupt historical non-critical evidence: Candidate A's candidate_diff
      const histDiffEv = evidences.find((e) => e.evidenceType === "candidate_diff" && e.candidateId === candA.candidateId)!;
      const histDiffAbs = path.join(task.evidenceDir, histDiffEv.filePath);
      const originalHistDiff = await readFile(histDiffAbs, "utf8");
      await writeFile(histDiffAbs, `${originalHistDiff}\n// tampered historical diff\n`, "utf8");

      const afterHistCorrupt = fixture.reviewService.getReview(taskId);
      assert.equal(afterHistCorrupt.deliverySummary.fixtureDeliveryEligible, true, "historical non-critical corruption must not revoke final candidate");
      assert.equal(afterHistCorrupt.evidenceIntegrity.criticalInvalidCount, 0);
      assert.equal(afterHistCorrupt.evidenceIntegrity.historicalInvalidCount, 1);
      assert.equal(afterHistCorrupt.evidenceIntegrity.diagnostics[0]?.scope, "historical_non_critical");
      assert.equal(fixture.reviewService.getCandidateDiff(taskId, candA.candidateId).integrityValid, false);
      assert.equal(fixture.reviewService.getCandidateDiff(taskId, candB.candidateId).integrityValid, true);

      // Restore historical diff, then corrupt final candidate's review_report
      await writeFile(histDiffAbs, originalHistDiff, "utf8");
      const finalReviewEv = evidences.find((e) => e.evidenceType === "review_report" && e.candidateId === candB.candidateId)!;
      const finalReviewAbs = path.join(task.evidenceDir, finalReviewEv.filePath);
      const originalFinalReview = await readFile(finalReviewAbs, "utf8");
      await writeFile(finalReviewAbs, `${originalFinalReview}\n`, "utf8");

      const afterCritCorrupt = fixture.reviewService.getReview(taskId);
      assert.equal(afterCritCorrupt.deliverySummary.fixtureDeliveryEligible, false, "final critical corruption must revoke delivery eligibility");
      assert.equal(afterCritCorrupt.task.result.fixtureDeliveryEligible, false);
      assert.ok(afterCritCorrupt.evidenceIntegrity.criticalInvalidCount >= 1);
      assert.ok(afterCritCorrupt.evidenceIntegrity.diagnostics.some((d) => d.scope === "final_candidate_critical"));
      assert.equal(afterCritCorrupt.candidates[1]!.threeWayGate.orchestratorAuthorization.authorized, false);
      assert.equal(afterCritCorrupt.candidates[1]!.criteriaEvidence.every((c) => c.status === "invalidated"), true);

      // Replace final candidate diff with a symlink pointing outside evidenceDir (even with identical bytes!)
      await writeFile(finalReviewAbs, originalFinalReview, "utf8");
      const finalDiffEv = evidences.find((e) => e.evidenceType === "candidate_diff" && e.candidateId === candB.candidateId)!;
      const finalDiffAbs = path.join(task.evidenceDir, finalDiffEv.filePath);
      const originalFinalDiff = await readFile(finalDiffAbs, "utf8");
      const outsideFile = path.join(fixture.tmp, "outside-diff.txt");
      await writeFile(outsideFile, originalFinalDiff, "utf8");
      await rm(finalDiffAbs);
      await symlink(outsideFile, finalDiffAbs);

      const afterSymlink = fixture.reviewService.getReview(taskId);
      assert.equal(afterSymlink.deliverySummary.fixtureDeliveryEligible, false, "symlinked critical evidence must be rejected");
      const symlinkDiff = fixture.reviewService.getCandidateDiff(taskId, candB.candidateId);
      assert.equal(symlinkDiff.integrityValid, false);
      assert.match(String(symlinkDiff.diagnostic), /符号链接/);
    });
  });

  it("AC07: rejects cross-task, cross-candidate and mismatched-version evidence and diff references", async () => {
    await withReviewFixture(async (fixture) => {
      const task1 = await fixture.seedScenarioTask({ key: "review-iso-task-0001", title: "隔离任务 1", scenario: "normal" });
      const task2 = await fixture.seedScenarioTask({ key: "review-iso-task-0002", title: "隔离任务 2", scenario: "normal" });
      const rev1 = fixture.reviewService.getReview(task1);
      const rev2 = fixture.reviewService.getReview(task2);
      const cand1A = rev1.candidates[0]!;
      const cand1B = rev1.candidates[1]!;
      const cand2B = rev2.candidates[1]!;
      const ev2 = fixture.stateStore.listEvidences(task2).find((e) => e.candidateId === cand2B.candidateId)!;
      const ev1B = fixture.stateStore.listEvidences(task1).find((e) => e.evidenceType === "verification_report" && e.candidateId === cand1B.candidateId)!;

      // Cross-task candidate diff
      assert.throws(
        () => fixture.reviewService.getCandidateDiff(task1, cand2B.candidateId),
        (err: unknown) => err instanceof WorkbenchTaskError && err.statusCode === 403 && err.code === "candidate_cross_task",
      );
      // Wrong requirementVersion on candidate diff
      assert.throws(
        () => fixture.reviewService.getCandidateDiff(task1, cand1B.candidateId, { requirementVersion: 99 }),
        (err: unknown) => err instanceof WorkbenchTaskError && err.statusCode === 403 && err.code === "requirement_version_mismatch",
      );
      // Unsafe file traversal filter
      assert.throws(
        () => fixture.reviewService.getCandidateDiff(task1, cand1B.candidateId, { file: "../etc/passwd" }),
        (err: unknown) => err instanceof WorkbenchTaskError && err.statusCode === 400 && err.code === "invalid_file_path",
      );
      // Cross-task evidence
      assert.throws(
        () => fixture.reviewService.getEvidence(task1, ev2.evidenceId),
        (err: unknown) => err instanceof WorkbenchTaskError && err.statusCode === 403 && err.code === "evidence_cross_task",
      );
      // Cross-candidate evidence (cand1B evidence requested with cand1A)
      assert.throws(
        () => fixture.reviewService.getEvidence(task1, ev1B.evidenceId, { candidateId: cand1A.candidateId }),
        (err: unknown) => err instanceof WorkbenchTaskError && err.statusCode === 403 && err.code === "evidence_cross_candidate",
      );
      // Wrong requirementVersion on evidence
      assert.throws(
        () => fixture.reviewService.getEvidence(task1, ev1B.evidenceId, { requirementVersion: 2 }),
        (err: unknown) => err instanceof WorkbenchTaskError && err.statusCode === 403 && err.code === "evidence_version_mismatch",
      );
      // Wrong plan version on evidence
      assert.throws(
        () => fixture.reviewService.getEvidence(task1, ev1B.evidenceId, { verificationPlanVersion: "plan-wrong" }),
        (err: unknown) => err instanceof WorkbenchTaskError && err.statusCode === 403 && err.code === "evidence_plan_version_mismatch",
      );
      // Valid scoped evidence succeeds
      const okEv = fixture.reviewService.getEvidence(task1, ev1B.evidenceId, {
        candidateId: cand1B.candidateId,
        requirementVersion: ev1B.requirementVersion,
        verificationPlanVersion: ev1B.verificationPlanVersion,
      });
      assert.equal(okEv.integrity.valid, true);
      assert.equal(okEv.contentFormat, "json");
    });
  });

  it("AC08 & AC09 & AC12: handles queued/cancelled/waiting_decision/no_progress states, preserves frozen data across config mutations & restart, and has zero side effects on repeated reads", async () => {
    await withReviewFixture(async (fixture) => {
      const queuedId = await fixture.seedScenarioTask({ key: "review-queued-0001", title: "排队无候选任务", scenario: "normal", run: false });
      const cancelledId = await fixture.seedScenarioTask({ key: "review-cancelled-0001", title: "已取消任务", scenario: "normal", run: false, cancelAfterCreate: true });
      const noProgId = await fixture.seedScenarioTask({ key: "review-noprog-0001", title: "返工无进展阻断", scenario: "no_progress" });
      const doneId = await fixture.seedScenarioTask({ key: "review-frozen-0001", title: "历史冻结不变验证", scenario: "normal" });

      const queuedReview = fixture.reviewService.getReview(queuedId);
      assert.equal(queuedReview.candidates.length, 0);
      assert.equal(queuedReview.fallbackCriteriaEvidence.every((c) => c.status === "not_executed"), true);
      assert.equal(queuedReview.deliverySummary.fixtureDeliveryEligible, false);

      const cancelReview = fixture.reviewService.getReview(cancelledId);
      assert.equal(cancelReview.task.status, "cancelled");
      assert.equal(cancelReview.deliverySummary.fixtureDeliveryEligible, false);

      const noProgReview = fixture.reviewService.getReview(noProgId);
      assert.equal(noProgReview.task.status, "blocked");
      assert.equal(noProgReview.deliverySummary.fixtureDeliveryEligible, false);
      assert.ok(noProgReview.header.activeBlockers.length >= 1);

      // AC09: Mutate live template & project after task completion, reopen all stores, verify frozen snapshot unchanged
      const beforeDone = fixture.reviewService.getReview(doneId);
      const beforeEventsCount = fixture.stateStore.listEvents(doneId).length;
      const beforeAttemptsCount = fixture.stateStore.listAttempts(doneId).length;

      const template = fixture.roleConfigService.getTemplate(fixture.templateId);
      fixture.roleConfigService.updateTemplateRole(template.id, "developer", {
        expectedConfigVersion: template.configVersion,
        requestedModel: "mutated-after-task-model",
      });
      const project = fixture.projectService.get(fixture.projectId);
      fixture.projectService.update(project.id, {
        expectedConfigVersion: project.configVersion,
        name: "已被修改的新项目名",
      });
      await fixture.close();

      const reopenedProjectStore = new WorkbenchStore(fixture.db);
      const reopenedProjectService = new ProjectService(reopenedProjectStore);
      const reopenedRoleStore = new RoleConfigStore(fixture.db);
      const reopenedRoleService = new RoleConfigService(reopenedRoleStore, {
        getProject: (id): ProjectConfigurationContext | null => {
          const item = reopenedProjectStore.get(id);
          return item === null ? null : { id: item.id, name: item.name, hardLimits: item.hardLimits };
        },
        listProjects: () => reopenedProjectStore.list().map((item) => ({ id: item.id, name: item.name })),
      });
      const reopenedStateStore = new SqliteStateStore({ dbPath: fixture.db });
      const reopenedTaskService = new WorkbenchTaskService({
        store: reopenedProjectStore,
        roleConfigService: reopenedRoleService,
        stateStore: reopenedStateStore,
        stateDbPath: fixture.db,
        evidenceBaseDir: fixture.evidenceDir,
        inspectProject: (projectPath) => reopenedProjectService.inspect(projectPath),
      });
      const reopenedReviewService = new WorkbenchReviewService({ stateStore: reopenedStateStore, taskService: reopenedTaskService });
      try {
        const afterRestart = reopenedReviewService.getReview(doneId);
        const afterRestart2 = reopenedReviewService.getReview(doneId);
        assert.equal(afterRestart.task.binding?.project.name, "审阅测试项目 A");
        assert.equal(afterRestart.task.configuration.resolution?.roles.developer.display.requestedModel, "gemini-review-developer");
        assert.equal(afterRestart.deliverySummary.fixtureDeliveryEligible, true);
        assert.equal(afterRestart.deliverySummary.commitSuggestion.message, beforeDone.deliverySummary.commitSuggestion.message);
        assert.equal(afterRestart2.deliverySummary.commitSuggestion.message, afterRestart.deliverySummary.commitSuggestion.message);
        // AC12: Zero side effects on repeated reads
        assert.equal(reopenedStateStore.listEvents(doneId).length, beforeEventsCount);
        assert.equal(reopenedStateStore.listAttempts(doneId).length, beforeAttemptsCount);
        const dbCheck = new DatabaseSync(fixture.db, { readOnly: true });
        try {
          const taskCount = Number((dbCheck.prepare("SELECT COUNT(*) AS count FROM tasks").get() as { count: number }).count);
          assert.equal(taskCount, 4);
        } finally {
          dbCheck.close();
        }
      } finally {
        await reopenedTaskService.close();
        reopenedStateStore.close();
        reopenedRoleStore.close();
        reopenedProjectStore.close();
      }
    });
  });

  it("AC11: safely parses, redacts, and truncates large diffs and special characters without crashing", () => {
    const lines: string[] = [
      "diff --git a/src/special.ts b/src/special.ts",
      "--- a/src/special.ts",
      "+++ b/src/special.ts",
      "@@ -1,2 +1,50 @@",
      " const a = '<script>alert(1)</script><img src=x onerror=alert(2)>';",
      "-const secret = 'sk-1234567890abcdef1234567890abcdef';",
      "+const safe = 'x'.repeat(3000) + '<script>evil()</script>';",
    ];
    for (let i = 0; i < 45; i += 1) {
      lines.push(`+const line_${String(i)} = "${"A".repeat(120)}";`);
    }
    const parsed = parseUnifiedDiff(lines.join("\n"), { maxTotalLines: 10, maxLinesPerFile: 10, maxLineChars: 120 });
    assert.equal(parsed.files.length, 1);
    assert.equal(parsed.truncated, true);
    assert.ok(parsed.omittedLines > 0);
    assert.equal(parsed.additions, 46);
    assert.equal(parsed.deletions, 1);
    const firstLines = parsed.files[0]!.hunks[0]!.lines;
    assert.equal(firstLines[0]!.content.includes("<script>"), true, "raw text preserved for safe Vue text interpolation");
    assert.equal(firstLines[1]!.content.includes("sk-1234567890abcdef1234567890abcdef"), false, "secrets must be redacted");
    assert.equal(firstLines[2]!.lineTruncated, true);
  });
});
