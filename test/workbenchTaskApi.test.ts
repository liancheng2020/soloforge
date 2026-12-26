import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { RoleConfigService, type ProjectConfigurationContext } from "../src/roleConfigService.js";
import { RoleConfigStore } from "../src/roleConfigStore.js";
import type { ConnectionView, RoleConfig, RoleTemplateRecord } from "../src/roleConfigTypes.js";
import { ProjectService, WorkbenchStore, startWorkbenchServer, type WorkbenchServerHandle } from "../src/workbench.js";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..");

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();
}
async function createRepo(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "task-api@example.invalid");
  git(dir, "config", "user.name", "Task API Test");
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "task-api-project", scripts: { test: "node --test" } }));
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
  if (kind === "openai") return {
    name, provider: "openai_direct", protocol: "openai_responses_compatible", authType: "account_session_home_env",
    sessionHomeEnvVar: `SOLOFORGE_${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_HOME`,
    billingMode: "subscription_quota", viaGateway: false, declaredUpstream: "OpenAI (ChatGPT Subscription)",
  };
  if (kind === "gateway") return {
    name, provider: "gemini_via_compatible_gateway", protocol: "anthropic_messages_compatible",
    baseUrlEnvVar: "SOLOFORGE_TASK_API_GEMINI_URL", authType: "auth_token_env", credentialEnvVar: "SOLOFORGE_TASK_API_GEMINI_TOKEN",
    billingMode: "gateway_billed", viaGateway: true, gatewayName: "Task API Gateway", declaredUpstream: "gemini-api",
  };
  return {
    name, provider: "deepseek_official", protocol: "openai_responses_compatible", baseUrlEnvVar: "SOLOFORGE_TASK_API_DEEPSEEK_URL",
    authType: "api_key_env", credentialEnvVar: "SOLOFORGE_TASK_API_DEEPSEEK_KEY", billingMode: "api_pay_as_you_go",
    viaGateway: false, declaredUpstream: "DeepSeek Official",
  };
}
function createTemplate(service: RoleConfigService): RoleTemplateRecord {
  const designer = service.createConnection(connectionPayload("API Task Designer", "openai"));
  const developer = service.createConnection(connectionPayload("API Task Developer", "gateway"));
  const tester = service.createConnection(connectionPayload("API Task Tester", "deepseek"));
  const reviewer = service.createConnection(connectionPayload("API Task Reviewer", "openai"));
  const role = (toolKind: RoleConfig["toolKind"], connection: ConnectionView, requestedModel: string, family: string, permissionMode: RoleConfig["permissionMode"], allowedTools: string[], maxLaunches = 1): RoleConfig => ({
    toolKind, connectionId: connection.id, connectionVersion: connection.configVersion, requestedModel, expectedModelFamily: family,
    strictModelVerification: true, timeoutMs: 60_000, maxLaunches, permissionMode, allowedTools,
  });
  return service.createTemplate({
    name: "Task API Four Roles", description: "V03-B1 HTTP fixture", independencePolicy: "independent_session",
    roles: {
      designer: role("codex_cli", designer, "gpt-api-designer", "openai", "plan", ["Read"]),
      developer: role("claude_code_cli", developer, "gemini-api-developer", "gemini", "acceptEdits", ["Read", "Edit"], 2),
      tester: role("codex_cli", tester, "deepseek-api-tester", "deepseek", "plan", ["Read"]),
      reviewer: role("codex_cli", reviewer, "gpt-api-reviewer", "openai", "plan", ["Read"]),
    },
  });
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

describe("V03-B1 task HTTP API, concurrency idempotency and restart recovery", () => {
  it("previews and starts once under concurrent POSTs, recovers by idempotency key, exposes frozen evidence and survives server restart", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v03b1-api-"));
    const originalTmp = process.env["TMPDIR"];
    let changedTmp: string | null = null;
    const db = path.join(tmp, "workbench.sqlite");
    const evidenceDir = path.join(tmp, "task-evidence");
    const repo = await createRepo(path.join(tmp, "task-api-repo"));
    const packageBefore = await readFile(path.join(repo, "package.json"), "utf8");
    const headBefore = git(repo, "rev-parse", "HEAD");
    const projectStore = new WorkbenchStore(db);
    const projectService = new ProjectService(projectStore);
    const project = await projectService.create({ path: repo, name: "Task API Project" });
    const roleStore = new RoleConfigStore(db);
    const roleConfigService = new RoleConfigService(roleStore, {
      getProject: (id): ProjectConfigurationContext | null => {
        const item = projectStore.get(id);
        return item === null ? null : { id: item.id, name: item.name, hardLimits: item.hardLimits };
      },
      listProjects: () => projectStore.list().map((item) => ({ id: item.id, name: item.name })),
    });
    const template = createTemplate(roleConfigService);
    roleConfigService.saveProjectBinding(project.id, { templateId: template.id, templateVersion: template.configVersion });
    roleStore.close();
    projectStore.close();

    let server = await startWorkbenchServer({ port: 0, dbPath: db, evidenceBaseDir: evidenceDir, webDistDir: path.join(REPO_ROOT, "web", "dist"), quiet: true });
    try {
      let cookie = await sessionCookie(server);
      const headers = (extra: Record<string, string> = {}): Record<string, string> => ({ Cookie: cookie, Origin: server.url, "Content-Type": "application/json", ...extra });
      const request = {
        projectId: project.id,
        title: "API 离线任务",
        requirement: "实现不确定筛选并保留 URL 状态，清除后显示全部且不触发发送。",
        constraints: "不修改登记仓库。",
        executionMode: "offline_mock_fixture",
        budgets: { maxStageMs: 120_000, maxTaskMs: 300_000, maxReworkRounds: 1, maxRoleStarts: 8, maxSafeRetries: 1 },
      };

      const missingKey = await jsonRequest(`${server.url}/api/tasks`, { method: "POST", headers: headers(), body: JSON.stringify(request) });
      assert.equal(missingKey.status, 400);
      assert.equal(record(record(missingKey.json)["error"])["code"], "idempotency_key_required");

      const previewResponse = await jsonRequest(`${server.url}/api/tasks/preview`, { method: "POST", headers: headers(), body: JSON.stringify(request) });
      assert.equal(previewResponse.status, 200);
      const preview = record(record(previewResponse.json)["preview"]);
      const projectBinding = record(preview["project"]);
      assert.equal(record(record(preview["checks"]))["canCreate"], true);
      assert.equal(record(record(preview["execution"]))["mode"], "offline_mock_fixture");
      assert.equal(record(record(preview["execution"]))["realDeliveryAuthorized"], false);
      assert.equal(record(preview["budgets"])["limits"] !== undefined, true);

      const isolatedMode = "isolated_project_practice";
      const isolatedResponse = await jsonRequest(`${server.url}/api/tasks/preview`, {
        method: "POST", headers: headers(), body: JSON.stringify({ ...request, executionMode: isolatedMode }),
      });
      assert.equal(isolatedResponse.status, 200);
      const isolated = record(record(isolatedResponse.json)["preview"]);
      assert.equal(record(isolated["execution"])["mode"], isolatedMode);
      for (const [mode, result] of [[request.executionMode, preview], [isolatedMode, isolated]] as const) {
        const accounting = record(record(result["budgets"])["accounting"]);
        for (const key of ["cliLaunches", "modelApiRequests"]) {
          const counter = record(accounting[key]);
          assert.equal(counter["source"], mode);
          assert.equal(counter["value"], 0);
          assert.match(String(counter["note"]), mode === isolatedMode ? /隔离项目/ : /离线 Mock/);
        }
        assert.equal(record(accounting["tokenUsage"])["source"], "unknown");
        assert.equal(record(accounting["cost"])["source"], "unknown");
      }

      const fullBody = {
        ...request,
        projectConfigVersion: projectBinding["configVersion"],
        projectHeadSha: projectBinding["headSha"],
        repositoryIdentity: projectBinding["repositoryIdentity"],
        expectedPreviewDigest: preview["previewDigest"],
      };
      const key = "api-concurrent-idempotency-0001";
      const concurrent = await Promise.all([
        jsonRequest(`${server.url}/api/tasks`, { method: "POST", headers: headers({ "Idempotency-Key": key }), body: JSON.stringify(fullBody) }),
        jsonRequest(`${server.url}/api/tasks`, { method: "POST", headers: headers({ "Idempotency-Key": key }), body: JSON.stringify(fullBody) }),
      ]);
      assert.deepEqual(concurrent.map((item) => item.status).sort(), [200, 201]);
      const createdA = record(concurrent[0]!.json);
      const createdB = record(concurrent[1]!.json);
      assert.equal(record(createdA["task"])["taskId"], record(createdB["task"])["taskId"]);
      assert.equal(concurrent.filter((item) => record(item.json)["created"] === true).length, 1);
      const taskId = String(record(createdA["task"])["taskId"]);

      await server.tasks.waitForTask(taskId);
      const detailResponse = await jsonRequest(`${server.url}/api/tasks/${taskId}`, { headers: { Cookie: cookie } });
      assert.equal(detailResponse.status, 200);
      const completed = record(record(detailResponse.json)["task"]);
      assert.equal(completed["status"], "ready_for_delivery");
      assert.equal(record(completed["result"])["fixtureStatus"], "passed");
      assert.equal(record(completed["result"])["fixtureDeliveryEligible"], true);
      assert.equal(record(completed["result"])["realDeliveryAuthorized"], false);
      assert.equal(record(completed["configuration"])["valid"], true);
      const snapshotId = String(record(completed["configuration"])["snapshotId"]);
      const snapshotResponse = await jsonRequest(`${server.url}/api/configuration/snapshots/${snapshotId}`, { headers: { Cookie: cookie } });
      assert.equal(snapshotResponse.status, 200);
      const snapshot = record(record(snapshotResponse.json)["snapshot"]);
      assert.equal(record(record(completed["binding"])["configuration"])["snapshotHash"], snapshot["snapshotHash"]);

      const lookup = await jsonRequest(`${server.url}/api/tasks?idempotencyKey=${encodeURIComponent(key)}`, { headers: { Cookie: cookie } });
      assert.equal(lookup.status, 200);
      assert.equal(record(record(lookup.json)["task"])["taskId"], taskId);
      const replay = await jsonRequest(`${server.url}/api/tasks`, { method: "POST", headers: headers({ "Idempotency-Key": key }), body: JSON.stringify(fullBody) });
      assert.equal(replay.status, 200);
      assert.equal(record(replay.json)["created"], false);
      const conflict = await jsonRequest(`${server.url}/api/tasks`, { method: "POST", headers: headers({ "Idempotency-Key": key }), body: JSON.stringify({ ...fullBody, title: "不同标题" }) });
      assert.equal(conflict.status, 409);
      assert.equal(record(record(conflict.json)["error"])["code"], "idempotency_conflict");

      const list = await jsonRequest(`${server.url}/api/tasks`, { headers: { Cookie: cookie } });
      assert.equal(list.status, 200);
      const listed = record(list.json)["tasks"];
      assert.ok(Array.isArray(listed));
      assert.equal(listed.length, 1);
      const eventsBeforeRestart = server.tasks.get(taskId).usage?.roleStarts;
      const evidenceBeforeRestart = server.tasks.get(taskId).evidence.total;

      await server.close();
      changedTmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v03b1-api-alt-tmp-"));
      process.env["TMPDIR"] = changedTmp;
      server = await startWorkbenchServer({ port: 0, dbPath: db, evidenceBaseDir: evidenceDir, webDistDir: path.join(REPO_ROOT, "web", "dist"), quiet: true });
      cookie = await sessionCookie(server);
      const afterRestart = await jsonRequest(`${server.url}/api/tasks/${taskId}`, { headers: { Cookie: cookie } });
      assert.equal(afterRestart.status, 200);
      const restored = record(record(afterRestart.json)["task"]);
      assert.equal(restored["status"], "ready_for_delivery");
      assert.equal(record(restored["result"])["fixtureStatus"], "passed");
      assert.equal(record(restored["result"])["fixtureDeliveryEligible"], true);
      assert.equal(record(restored["result"])["realDeliveryAuthorized"], false);
      assert.equal(record(restored["configuration"])["valid"], true);
      assert.equal(restored["bindingIntegrity"], "valid", "TMPDIR change must not invalidate historical binding integrity");
      assert.equal(record(restored["usage"])["roleStarts"], eventsBeforeRestart);
      assert.equal(record(restored["evidence"])["total"], evidenceBeforeRestart);
      const lookupAfterRestart = await jsonRequest(`${server.url}/api/tasks?idempotencyKey=${encodeURIComponent(key)}`, { headers: { Cookie: cookie } });
      assert.equal(lookupAfterRestart.status, 200);
      assert.equal(record(record(lookupAfterRestart.json)["task"])["taskId"], taskId);
      assert.equal(record(record(lookupAfterRestart.json)["task"])["bindingIntegrity"], "valid");
      const listAfterRestart = await jsonRequest(`${server.url}/api/tasks`, { headers: { Cookie: cookie } });
      assert.equal(record(listAfterRestart.json)["tasks"] !== undefined, true);
      assert.equal((record(listAfterRestart.json)["tasks"] as unknown[]).length, 1);

      const raw = new DatabaseSync(db);
      const finalCandidate = raw.prepare("SELECT candidate_id FROM candidates WHERE task_id=? ORDER BY round DESC, created_at DESC LIMIT 1").get(taskId) as { candidate_id: string };
      const finalVerification = raw.prepare("SELECT file_path FROM evidences WHERE task_id=? AND candidate_id=? AND evidence_type='verification_report' ORDER BY created_at DESC LIMIT 1")
        .get(taskId, finalCandidate.candidate_id) as { file_path: string };
      raw.close();
      const evidenceAbs = path.join(evidenceDir, taskId, finalVerification.file_path);
      await writeFile(evidenceAbs, `${await readFile(evidenceAbs, "utf8")}\n`, "utf8");
      const invalidDetail = await jsonRequest(`${server.url}/api/tasks/${taskId}`, { headers: { Cookie: cookie } });
      assert.equal(invalidDetail.status, 200);
      const invalidTask = record(record(invalidDetail.json)["task"]);
      assert.equal(record(invalidTask["result"])["fixtureDeliveryEligible"], false);
      assert.equal(record(invalidTask["result"])["fixtureStatus"], null);
      assert.ok(record(invalidTask["result"])["diagnostic"] !== null);
      const invalidList = await jsonRequest(`${server.url}/api/tasks`, { headers: { Cookie: cookie } });
      const invalidListed = (record(invalidList.json)["tasks"] as Record<string, unknown>[]).find((item) => item["taskId"] === taskId);
      assert.ok(invalidListed !== undefined);
      assert.equal(record(invalidListed["result"])["fixtureDeliveryEligible"], false);
      assert.deepEqual(record(invalidListed["result"])["diagnostic"], record(invalidTask["result"])["diagnostic"]);
      assert.equal(git(repo, "rev-parse", "HEAD"), headBefore);
      assert.equal(await readFile(path.join(repo, "package.json"), "utf8"), packageBefore);
      assert.equal(git(repo, "status", "--porcelain"), "");
    } finally {
      await server.close();
      if (originalTmp === undefined) delete process.env["TMPDIR"];
      else process.env["TMPDIR"] = originalTmp;
      if (changedTmp !== null) await rm(changedTmp, { recursive: true, force: true });
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
