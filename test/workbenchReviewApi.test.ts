import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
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
import { ProjectService, WorkbenchStore, startWorkbenchServer, type WorkbenchServerHandle } from "../src/workbench.js";
import { V03B1_EXECUTION_MODE, V03B1_TASK_SCHEMA } from "../src/workbenchTaskService.js";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..");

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

async function createRepo(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "review-api@example.invalid");
  git(dir, "config", "user.name", "Review API Test");
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "review-api-project", scripts: { test: "node --test" } }));
  git(dir, "add", ".");
  git(dir, "commit", "-m", "initial");
  return dir;
}

function record(value: unknown): Record<string, unknown> {
  assert.equal(typeof value, "object");
  assert.notEqual(value, null);
  assert.equal(Array.isArray(value), false);
  return value as Record<string, unknown>;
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
      baseUrlEnvVar: "SOLOFORGE_REVIEW_API_GEMINI_URL",
      authType: "auth_token_env",
      credentialEnvVar: "SOLOFORGE_REVIEW_API_GEMINI_TOKEN",
      billingMode: "gateway_billed",
      viaGateway: true,
      gatewayName: "Review API Gateway",
      declaredUpstream: "gemini-api",
    };
  }
  return {
    name,
    provider: "deepseek_official",
    protocol: "openai_responses_compatible",
    baseUrlEnvVar: "SOLOFORGE_REVIEW_API_DEEPSEEK_URL",
    authType: "api_key_env",
    credentialEnvVar: "SOLOFORGE_REVIEW_API_DEEPSEEK_KEY",
    billingMode: "api_pay_as_you_go",
    viaGateway: false,
    declaredUpstream: "DeepSeek Official",
  };
}

async function sessionCookie(server: WorkbenchServerHandle): Promise<string> {
  const response = await fetch(`${server.url}/`);
  const setCookie = response.headers.getSetCookie()[0];
  assert.ok(setCookie !== undefined);
  await response.text();
  return setCookie.split(";", 1)[0] ?? "";
}

async function jsonRequest(url: string, init: RequestInit = {}): Promise<{ status: number; json: unknown }> {
  const response = await fetch(url, init);
  return { status: response.status, json: await response.json() };
}

async function seedTaskInDb(params: {
  readonly db: string;
  readonly evidenceDir: string;
  readonly projectId: string;
  readonly key: string;
  readonly title: string;
  readonly scenario: V02CScenario;
  readonly maxStagesToExecute?: number;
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
  const limits: V02CLimits = { ...V02C_LIMIT_DEFAULTS };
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
    const requirement = "离线审阅 API 验证任务需求。";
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
        roleMaxLaunches,
        tempWorkspaceParent: workspaceParent,
        tempWorkspaceRoot: os.tmpdir(),
        faults: {},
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
        budgets: { limits, roleMaxLaunches },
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
      });
    });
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
      faults: {},
      maxStagesToExecute: params.maxStagesToExecute ?? 30,
    });
    return taskId;
  } finally {
    await rm(workspaceParent, { recursive: true, force: true }).catch(() => {});
    stateStore.close();
    roleStore.close();
    projectStore.close();
  }
}

describe("V03-B2 review HTTP API security, isolation and compatibility", () => {
  it("enforces session auth, read-only methods, parameter allowlists, cross-task/cross-candidate isolation and lean task list polling", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v03b2-api-"));
    const db = path.join(tmp, "workbench.sqlite");
    const evidenceDir = path.join(tmp, "task-evidence");
    const repo = await createRepo(path.join(tmp, "review-api-repo"));
    const headBefore = git(repo, "rev-parse", "HEAD");

    const projectStore = new WorkbenchStore(db);
    const projectService = new ProjectService(projectStore);
    const project = await projectService.create({ path: repo, name: "Review API Project" });
    const roleStore = new RoleConfigStore(db);
    const roleConfigService = new RoleConfigService(roleStore, {
      getProject: (id): ProjectConfigurationContext | null => {
        const item = projectStore.get(id);
        return item === null ? null : { id: item.id, name: item.name, hardLimits: item.hardLimits };
      },
      listProjects: () => projectStore.list().map((item) => ({ id: item.id, name: item.name })),
    });
    const designer = roleConfigService.createConnection(connectionPayload("Review API Designer", "openai"));
    const developer = roleConfigService.createConnection(connectionPayload("Review API Developer", "gateway"));
    const tester = roleConfigService.createConnection(connectionPayload("Review API Tester", "deepseek"));
    const reviewer = roleConfigService.createConnection(connectionPayload("Review API Reviewer", "openai"));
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
    const template = roleConfigService.createTemplate({
      name: "Review API Four Roles",
      description: "V03-B2 HTTP fixture",
      independencePolicy: "independent_session",
      roles: {
        designer: role("codex_cli", designer, "gpt-api-designer", "openai", "plan", ["Read"], 2),
        developer: role("claude_code_cli", developer, "gemini-api-developer", "gemini", "acceptEdits", ["Read", "Edit"], 3),
        tester: role("codex_cli", tester, "deepseek-api-tester", "deepseek", "plan", ["Read"], 3),
        reviewer: role("codex_cli", reviewer, "gpt-api-reviewer", "openai", "plan", ["Read"], 3),
      },
    });
    roleConfigService.saveProjectBinding(project.id, { templateId: template.id, templateVersion: template.configVersion });
    roleStore.close();
    projectStore.close();

    const taskNormalId = await seedTaskInDb({ db, evidenceDir, projectId: project.id, key: "api-review-normal-0001", title: "正常返工审阅任务", scenario: "normal" });
    const taskHardFailId = await seedTaskInDb({ db, evidenceDir, projectId: project.id, key: "api-review-hardfail-0002", title: "硬性检查失败审阅任务", scenario: "authority_violation" });

    const server = await startWorkbenchServer({ port: 0, dbPath: db, evidenceBaseDir: evidenceDir, webDistDir: path.join(REPO_ROOT, "web", "dist"), quiet: true });
    try {
      // 1. Session auth required
      const unauth = await jsonRequest(`${server.url}/api/tasks/${taskNormalId}/review`);
      assert.equal(unauth.status, 401);

      const cookie = await sessionCookie(server);
      const getHeaders = { Cookie: cookie };
      const postHeaders = { Cookie: cookie, Origin: server.url, "Content-Type": "application/json" };

      // 2. V03-B1 list endpoint stays lean (no diff hunks or full review bundle embedded)
      const listRes = await jsonRequest(`${server.url}/api/tasks`, { headers: getHeaders });
      assert.equal(listRes.status, 200);
      const tasks = record(listRes.json)["tasks"] as Record<string, unknown>[];
      assert.equal(tasks.length, 2);
      assert.equal(tasks[0]!["candidates"], undefined);
      assert.equal(tasks[0]!["timeline"], undefined);
      assert.equal(tasks[0]!["deliverySummary"], undefined);

      // 3. Read-only enforcement (POST rejected with 405)
      const postReview = await jsonRequest(`${server.url}/api/tasks/${taskNormalId}/review`, { method: "POST", headers: postHeaders, body: "{}" });
      assert.equal(postReview.status, 405);

      // 4. Disallowed arbitrary path query parameter rejected
      const badQuery = await jsonRequest(`${server.url}/api/tasks/${taskNormalId}/review?path=/etc/passwd`, { headers: getHeaders });
      assert.equal(badQuery.status, 400);

      // 5. Normal task review returns full timeline, 2 candidates, per-AC matrix, deliverySummary
      const reviewRes = await jsonRequest(`${server.url}/api/tasks/${taskNormalId}/review`, { headers: getHeaders });
      assert.equal(reviewRes.status, 200);
      const review = record(record(reviewRes.json)["review"]);
      assert.equal(review["schemaVersion"], "v03b2.task-review.1");
      const candidates = review["candidates"] as Record<string, unknown>[];
      assert.equal(candidates.length, 2);
      const candAId = String(candidates[0]!["candidateId"]);
      const candBId = String(candidates[1]!["candidateId"]);
      const deliverySummary = record(review["deliverySummary"]);
      assert.equal(deliverySummary["fixtureDeliveryEligible"], true);
      assert.equal(deliverySummary["realDeliveryAuthorized"], false);

      // 6. Hard-check fail task is never delivery eligible
      const hardRes = await jsonRequest(`${server.url}/api/tasks/${taskHardFailId}/review`, { headers: getHeaders });
      assert.equal(hardRes.status, 200);
      const hardReview = record(record(hardRes.json)["review"]);
      assert.equal(record(hardReview["deliverySummary"])["fixtureDeliveryEligible"], false);
      assert.equal(record(hardReview["deliverySummary"])["realDeliveryAuthorized"], false);
      const hardCandId = String((hardReview["candidates"] as Record<string, unknown>[])[0]!["candidateId"]);

      // 7. Candidate diff endpoint works with optional safe file filter, rejects traversal & cross-task
      const diffRes = await jsonRequest(`${server.url}/api/tasks/${taskNormalId}/candidates/${candBId}/diff`, { headers: getHeaders });
      assert.equal(diffRes.status, 200);
      const diffObj = record(record(diffRes.json)["diff"]);
      assert.equal(diffObj["integrityValid"], true);
      const parsedDiff = record(diffObj["diff"]);
      const files = parsedDiff["fileSummaries"] as Record<string, unknown>[];
      assert.ok(files.length >= 1);
      const firstFile = String(files[0]!["path"]);
      const singleFileRes = await jsonRequest(
        `${server.url}/api/tasks/${taskNormalId}/candidates/${candBId}/diff?file=${encodeURIComponent(firstFile)}`,
        { headers: getHeaders },
      );
      assert.equal(singleFileRes.status, 200);
      assert.equal(record(record(record(singleFileRes.json)["diff"])["diff"])["selectedFile"], firstFile);

      const traversalRes = await jsonRequest(
        `${server.url}/api/tasks/${taskNormalId}/candidates/${candBId}/diff?file=${encodeURIComponent("../../etc/passwd")}`,
        { headers: getHeaders },
      );
      assert.equal(traversalRes.status, 400);

      const crossTaskDiff = await jsonRequest(
        `${server.url}/api/tasks/${taskNormalId}/candidates/${hardCandId}/diff`,
        { headers: getHeaders },
      );
      assert.equal(crossTaskDiff.status, 403);
      assert.equal(record(record(crossTaskDiff.json)["error"])["code"], "candidate_cross_task");

      // 8. Controlled evidence endpoint rejects cross-task, cross-candidate, wrong version, arbitrary path query
      const candBVerifications = candidates[1]!["verifications"] as Record<string, unknown>[];
      const candBVerEvId = String(candBVerifications[0]!["evidenceId"]);
      const okEvRes = await jsonRequest(
        `${server.url}/api/tasks/${taskNormalId}/evidences/${candBVerEvId}?candidateId=${encodeURIComponent(candBId)}&requirementVersion=1`,
        { headers: getHeaders },
      );
      assert.equal(okEvRes.status, 200);
      assert.equal(record(record(record(okEvRes.json)["evidence"])["integrity"])["valid"], true);

      const crossCandEv = await jsonRequest(
        `${server.url}/api/tasks/${taskNormalId}/evidences/${candBVerEvId}?candidateId=${encodeURIComponent(candAId)}`,
        { headers: getHeaders },
      );
      assert.equal(crossCandEv.status, 403);
      assert.equal(record(record(crossCandEv.json)["error"])["code"], "evidence_cross_candidate");

      const crossTaskEv = await jsonRequest(
        `${server.url}/api/tasks/${taskHardFailId}/evidences/${candBVerEvId}`,
        { headers: getHeaders },
      );
      assert.equal(crossTaskEv.status, 403);
      assert.equal(record(record(crossTaskEv.json)["error"])["code"], "evidence_cross_task");

      const badEvParam = await jsonRequest(
        `${server.url}/api/tasks/${taskNormalId}/evidences/${candBVerEvId}?filePath=/etc/passwd`,
        { headers: getHeaders },
      );
      assert.equal(badEvParam.status, 400);

      // 9. Corrupting final candidate's review report revokes eligibility via HTTP
      const candBReviews = candidates[1]!["reviews"] as Record<string, unknown>[];
      const candBRevEvId = String(candBReviews[0]!["evidenceId"]);
      const evDetail = await jsonRequest(`${server.url}/api/tasks/${taskNormalId}/evidences/${candBRevEvId}`, { headers: getHeaders });
      const revRelPath = String(record(record(evDetail.json)["evidence"])["filePath"]);
      const revAbs = path.join(evidenceDir, taskNormalId, revRelPath);
      const originalRev = await readFile(revAbs, "utf8");
      await writeFile(revAbs, `${originalRev}\n`, "utf8");
      const corruptedRes = await jsonRequest(`${server.url}/api/tasks/${taskNormalId}/review`, { headers: getHeaders });
      assert.equal(corruptedRes.status, 200);
      assert.equal(record(record(record(corruptedRes.json)["review"])["deliverySummary"])["fixtureDeliveryEligible"], false);
      assert.ok(Number(record(record(record(corruptedRes.json)["review"])["evidenceIntegrity"])["criticalInvalidCount"]) >= 1);

      // Registered repository untouched
      assert.equal(git(repo, "rev-parse", "HEAD"), headBefore);
      assert.equal(git(repo, "status", "--short"), "");
    } finally {
      await server.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("enforces P1-2 candidate_diff registration, P1-3 evidence body identity without query params, and P1-4 stale-plan non-fallback over HTTP", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v03b2-api-rework-"));
    const db = path.join(tmp, "workbench.sqlite");
    const evidenceDir = path.join(tmp, "task-evidence");
    const repo = await createRepo(path.join(tmp, "review-api-rework-repo"));

    const projectStore = new WorkbenchStore(db);
    const projectService = new ProjectService(projectStore);
    const project = await projectService.create({ path: repo, name: "Review API Rework Project" });
    const roleStore = new RoleConfigStore(db);
    const roleConfigService = new RoleConfigService(roleStore, {
      getProject: (id): ProjectConfigurationContext | null => {
        const item = projectStore.get(id);
        return item === null ? null : { id: item.id, name: item.name, hardLimits: item.hardLimits };
      },
      listProjects: () => projectStore.list().map((item) => ({ id: item.id, name: item.name })),
    });
    const designer = roleConfigService.createConnection(connectionPayload("Rework API Designer", "openai"));
    const developer = roleConfigService.createConnection(connectionPayload("Rework API Developer", "gateway"));
    const tester = roleConfigService.createConnection(connectionPayload("Rework API Tester", "deepseek"));
    const reviewer = roleConfigService.createConnection(connectionPayload("Rework API Reviewer", "openai"));
    const makeRole = (
      toolKind: RoleConfig["toolKind"],
      connection: ConnectionView,
      requestedModel: string,
      family: string,
      permissionMode: RoleConfig["permissionMode"],
      allowedTools: string[],
    ): RoleConfig => ({
      toolKind,
      connectionId: connection.id,
      connectionVersion: connection.configVersion,
      requestedModel,
      expectedModelFamily: family,
      strictModelVerification: true,
      timeoutMs: 60_000,
      maxLaunches: 3,
      permissionMode,
      allowedTools,
    });
    const template = roleConfigService.createTemplate({
      name: "Rework API Four Roles",
      description: "V03-B2 rework HTTP assertions",
      independencePolicy: "independent_session",
      roles: {
        designer: makeRole("codex_cli", designer, "gpt-rw-designer", "openai", "plan", ["Read"]),
        developer: makeRole("claude_code_cli", developer, "gemini-rw-developer", "gemini", "acceptEdits", ["Read", "Edit"]),
        tester: makeRole("codex_cli", tester, "deepseek-rw-tester", "deepseek", "plan", ["Read"]),
        reviewer: makeRole("codex_cli", reviewer, "gpt-rw-reviewer", "openai", "plan", ["Read"]),
      },
    });
    roleConfigService.saveProjectBinding(project.id, { templateId: template.id, templateVersion: template.configVersion });
    roleStore.close();
    projectStore.close();

    const taskDiffId = await seedTaskInDb({ db, evidenceDir, projectId: project.id, key: "api-rw-p12-0001", title: "HTTP P1-2 任务", scenario: "normal" });
    const taskBodyId = await seedTaskInDb({ db, evidenceDir, projectId: project.id, key: "api-rw-p13-0002", title: "HTTP P1-3 任务", scenario: "normal" });
    const taskStaleId = await seedTaskInDb({ db, evidenceDir, projectId: project.id, key: "api-rw-p14-0003", title: "HTTP P1-4 补测任务", scenario: "supplement_correct", maxStagesToExecute: 6 });

    const server = await startWorkbenchServer({ port: 0, dbPath: db, evidenceBaseDir: evidenceDir, webDistDir: path.join(REPO_ROOT, "web", "dist"), quiet: true });
    try {
      const cookie = await sessionCookie(server);
      const getHeaders = { Cookie: cookie };

      // P1-4 over HTTP: stale plan must never report current passed verification or hardChecks
      const staleRes = await jsonRequest(`${server.url}/api/tasks/${taskStaleId}/review`, { headers: getHeaders });
      assert.equal(staleRes.status, 200);
      const staleSummary = record(record(record(staleRes.json)["review"])["deliverySummary"]);
      const staleVer = record(staleSummary["verificationSummary"]);
      const staleRev = record(staleSummary["reviewSummary"]);
      assert.equal(staleVer["status"], "stale");
      assert.equal(staleVer["executed"], false);
      assert.equal(staleVer["passed"], null);
      assert.equal(staleVer["totalCases"], 0);
      assert.equal(staleVer["hardChecksStatus"], "stale");
      assert.equal(staleVer["hardChecksPassed"], 0);
      assert.notEqual(staleVer["historicalFallback"], null);
      assert.equal(staleRev["status"], "stale");
      assert.equal(staleRev["executed"], false);

      // P1-2 over HTTP: delete final candidate_diff row -> B1 list, B1 detail, B2 review, and Diff API all revoke
      const diffRevBefore = await jsonRequest(`${server.url}/api/tasks/${taskDiffId}/review`, { headers: getHeaders });
      const diffCands = record(record(diffRevBefore.json)["review"])["candidates"] as Record<string, unknown>[];
      const diffCandBId = String(diffCands[1]!["candidateId"]);
      const diffEvId = String(record(diffCands[1]!["diffSummary"])["evidenceId"]);
      const sql1 = new DatabaseSync(db);
      try {
        sql1.prepare("DELETE FROM evidences WHERE evidence_id = ?").run(diffEvId);
      } finally {
        sql1.close();
      }
      const b1List = await jsonRequest(`${server.url}/api/tasks`, { headers: getHeaders });
      const b1TaskInList = (record(b1List.json)["tasks"] as Record<string, unknown>[]).find((t) => t["taskId"] === taskDiffId)!;
      assert.equal(record(b1TaskInList["result"])["fixtureDeliveryEligible"], false);
      const b1Detail = await jsonRequest(`${server.url}/api/tasks/${taskDiffId}`, { headers: getHeaders });
      assert.equal(record(record(record(b1Detail.json)["task"])["result"])["fixtureDeliveryEligible"], false);
      const b2AfterDel = await jsonRequest(`${server.url}/api/tasks/${taskDiffId}/review`, { headers: getHeaders });
      assert.equal(record(record(record(b2AfterDel.json)["review"])["deliverySummary"])["fixtureDeliveryEligible"], false);
      const diffApiAfterDel = await jsonRequest(`${server.url}/api/tasks/${taskDiffId}/candidates/${diffCandBId}/diff`, { headers: getHeaders });
      assert.equal(diffApiAfterDel.status, 200);
      assert.equal(record(record(diffApiAfterDel.json)["diff"])["integrityValid"], false);

      // P1-3 over HTTP: swap B's verification_report file_path & content_sha256 with A's report -> GET /evidences/:eid WITHOUT query params rejects
      const bodyRevBefore = await jsonRequest(`${server.url}/api/tasks/${taskBodyId}/review`, { headers: getHeaders });
      const bodyCands = record(record(bodyRevBefore.json)["review"])["candidates"] as Record<string, unknown>[];
      const verEvAId = String((bodyCands[0]!["verifications"] as Record<string, unknown>[])[0]!["evidenceId"]);
      const verEvBId = String((bodyCands[1]!["verifications"] as Record<string, unknown>[])[0]!["evidenceId"]);
      const sql2 = new DatabaseSync(db);
      try {
        const rowA = sql2.prepare("SELECT file_path, content_sha256 FROM evidences WHERE evidence_id = ?").get(verEvAId) as { file_path: string; content_sha256: string };
        sql2.prepare("UPDATE evidences SET file_path = ?, content_sha256 = ? WHERE evidence_id = ?").run(rowA.file_path, rowA.content_sha256, verEvBId);
      } finally {
        sql2.close();
      }
      const evNoQueryRes = await jsonRequest(`${server.url}/api/tasks/${taskBodyId}/evidences/${verEvBId}`, { headers: getHeaders });
      assert.equal(evNoQueryRes.status, 200);
      const evPayload = record(record(evNoQueryRes.json)["evidence"]);
      assert.equal(record(evPayload["integrity"])["valid"], false);
      assert.equal(evPayload["contentFormat"], "unavailable");
      assert.equal(evPayload["content"], null);
      const b2BodyAfter = await jsonRequest(`${server.url}/api/tasks/${taskBodyId}/review`, { headers: getHeaders });
      assert.equal(record(record(record(b2BodyAfter.json)["review"])["deliverySummary"])["fixtureDeliveryEligible"], false);
      const b1BodyAfter = await jsonRequest(`${server.url}/api/tasks/${taskBodyId}`, { headers: getHeaders });
      assert.equal(record(record(record(b1BodyAfter.json)["task"])["result"])["fixtureDeliveryEligible"], false);
    } finally {
      await server.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("enforces R2 P1-1 Tester identity/revision validation and R2 P2-1 missing required evidence diagnostics over HTTP", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v03b2-api-r2-"));
    const db = path.join(tmp, "workbench.sqlite");
    const evidenceDir = path.join(tmp, "task-evidence");
    const repo = await createRepo(path.join(tmp, "review-api-r2-repo"));

    const projectStore = new WorkbenchStore(db);
    const projectService = new ProjectService(projectStore);
    const project = await projectService.create({ path: repo, name: "Review API R2 Project" });
    const roleStore = new RoleConfigStore(db);
    const roleConfigService = new RoleConfigService(roleStore, {
      getProject: (id): ProjectConfigurationContext | null => {
        const item = projectStore.get(id);
        return item === null ? null : { id: item.id, name: item.name, hardLimits: item.hardLimits };
      },
      listProjects: () => projectStore.list().map((item) => ({ id: item.id, name: item.name })),
    });
    const designer = roleConfigService.createConnection(connectionPayload("R2 API Designer", "openai"));
    const developer = roleConfigService.createConnection(connectionPayload("R2 API Developer", "gateway"));
    const tester = roleConfigService.createConnection(connectionPayload("R2 API Tester", "deepseek"));
    const reviewer = roleConfigService.createConnection(connectionPayload("R2 API Reviewer", "openai"));
    const makeRole = (
      toolKind: RoleConfig["toolKind"],
      connection: ConnectionView,
      requestedModel: string,
      family: string,
      permissionMode: RoleConfig["permissionMode"],
      allowedTools: string[],
    ): RoleConfig => ({
      toolKind,
      connectionId: connection.id,
      connectionVersion: connection.configVersion,
      requestedModel,
      expectedModelFamily: family,
      strictModelVerification: true,
      timeoutMs: 60_000,
      maxLaunches: 3,
      permissionMode,
      allowedTools,
    });
    const template = roleConfigService.createTemplate({
      name: "R2 API Four Roles",
      description: "V03-B2 round-2 HTTP assertions",
      independencePolicy: "independent_session",
      roles: {
        designer: makeRole("codex_cli", designer, "gpt-r2-designer", "openai", "plan", ["Read"]),
        developer: makeRole("claude_code_cli", developer, "gemini-r2-developer", "gemini", "acceptEdits", ["Read", "Edit"]),
        tester: makeRole("codex_cli", tester, "deepseek-r2-tester", "deepseek", "plan", ["Read"]),
        reviewer: makeRole("codex_cli", reviewer, "gpt-r2-reviewer", "openai", "plan", ["Read"]),
      },
    });
    roleConfigService.saveProjectBinding(project.id, { templateId: template.id, templateVersion: template.configVersion });
    roleStore.close();
    projectStore.close();

    const taskP11Id = await seedTaskInDb({ db, evidenceDir, projectId: project.id, key: "api-r2-p11-0001", title: "HTTP R2 P1-1 任务", scenario: "normal" });
    const taskP21Id = await seedTaskInDb({ db, evidenceDir, projectId: project.id, key: "api-r2-p21-0002", title: "HTTP R2 P2-1 任务", scenario: "normal" });

    const server = await startWorkbenchServer({ port: 0, dbPath: db, evidenceBaseDir: evidenceDir, webDistDir: path.join(REPO_ROOT, "web", "dist"), quiet: true });
    try {
      const cookie = await sessionCookie(server);
      const getHeaders = { Cookie: cookie };

      // R2 P1-1: clear node_id & attempt_id on test_plan & independent_cases -> B1/B2/controlled evidence all reject
      const sql1 = new DatabaseSync(db);
      let planEvId = "";
      let casesEvId = "";
      try {
        planEvId = String((sql1.prepare("SELECT evidence_id FROM evidences WHERE task_id = ? AND evidence_type = 'test_plan' LIMIT 1").get(taskP11Id) as { evidence_id: string }).evidence_id);
        casesEvId = String((sql1.prepare("SELECT evidence_id FROM evidences WHERE task_id = ? AND evidence_type = 'independent_cases' LIMIT 1").get(taskP11Id) as { evidence_id: string }).evidence_id);
        sql1.prepare("UPDATE evidences SET node_id = NULL, attempt_id = NULL WHERE evidence_id IN (?, ?)").run(planEvId, casesEvId);
      } finally {
        sql1.close();
      }
      const p11List = await jsonRequest(`${server.url}/api/tasks`, { headers: getHeaders });
      const p11ListTask = (record(p11List.json)["tasks"] as Record<string, unknown>[]).find((t) => t["taskId"] === taskP11Id)!;
      assert.equal(record(p11ListTask["result"])["fixtureDeliveryEligible"], false);
      const p11Review = await jsonRequest(`${server.url}/api/tasks/${taskP11Id}/review`, { headers: getHeaders });
      assert.equal(record(record(record(p11Review.json)["review"])["deliverySummary"])["fixtureDeliveryEligible"], false);
      assert.ok(Number(record(record(record(p11Review.json)["review"])["evidenceIntegrity"])["criticalInvalidCount"]) >= 1);
      const p11PlanEv = await jsonRequest(`${server.url}/api/tasks/${taskP11Id}/evidences/${planEvId}`, { headers: getHeaders });
      assert.equal(record(record(record(p11PlanEv.json)["evidence"])["integrity"])["valid"], false);
      assert.equal(record(record(p11PlanEv.json)["evidence"])["contentFormat"], "unavailable");
      const p11CasesEv = await jsonRequest(`${server.url}/api/tasks/${taskP11Id}/evidences/${casesEvId}`, { headers: getHeaders });
      assert.equal(record(record(record(p11CasesEv.json)["evidence"])["integrity"])["valid"], false);
      assert.equal(record(record(p11CasesEv.json)["evidence"])["contentFormat"], "unavailable");

      // R2 P2-1: delete design_report over SQL -> HTTP review & B1 detail report missingCount >= 1 & issueKind === "missing"
      const sql2 = new DatabaseSync(db);
      try {
        sql2.prepare("DELETE FROM evidences WHERE task_id = ? AND evidence_type = 'design_report'").run(taskP21Id);
      } finally {
        sql2.close();
      }
      const p21B1 = await jsonRequest(`${server.url}/api/tasks/${taskP21Id}`, { headers: getHeaders });
      assert.equal(record(record(record(p21B1.json)["task"])["result"])["fixtureDeliveryEligible"], false);
      assert.ok(Number(record(record(record(p21B1.json)["task"])["evidence"])["invalid"]) >= 1);
      const p21Review = await jsonRequest(`${server.url}/api/tasks/${taskP21Id}/review`, { headers: getHeaders });
      const p21Integrity = record(record(record(p21Review.json)["review"])["evidenceIntegrity"]);
      assert.equal(record(record(record(p21Review.json)["review"])["deliverySummary"])["fixtureDeliveryEligible"], false);
      assert.equal(p21Integrity["missingCount"], 1);
      assert.equal(p21Integrity["criticalInvalidCount"], 1);
      const p21Diags = p21Integrity["diagnostics"] as Record<string, unknown>[];
      assert.equal(p21Diags.some((d) => d["evidenceType"] === "design_report" && d["issueKind"] === "missing"), true);
    } finally {
      await server.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
