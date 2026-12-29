import { record, sessionCookie, jsonRequest } from "../helpers/http.js";
import { connectionFactory, git } from "../helpers/workbenchFixture.js";
import { seedTaskInDb as seedTask } from "../helpers/seedTask.js";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { RoleConfigService, type ProjectConfigurationContext } from "../../src/config/roleConfigService.js";
import { RoleConfigStore } from "../../src/config/roleConfigStore.js";
import type { ConnectionView, RoleConfig } from "../../src/config/roleConfigTypes.js";
import {
  ProjectService, WorkbenchStore, startWorkbenchServer, type WorkbenchServerHandle,
} from "../../src/workbench/server.js";

const TEST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..");

async function createRepo(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "controls-api@example.invalid");
  git(dir, "config", "user.name", "Controls API Test");
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "controls-api-project", scripts: { test: "node --test" } }));
  git(dir, "add", ".");
  git(dir, "commit", "-m", "initial");
  return dir;
}

const connectionPayload = connectionFactory("CTRL_API", "Controls API Gateway");

async function waitForStatus(
  server: WorkbenchServerHandle,
  cookie: string,
  taskId: string,
  expected: readonly string[],
  timeoutMs = 15_000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await jsonRequest(`${server.url}/api/tasks/${encodeURIComponent(taskId)}`, {
      headers: { Cookie: cookie },
    });
    assert.equal(res.status, 200);
    const task = record(record(res.json)["task"]);
    // ready_for_delivery precedes final report sealing. Wait for the runner
    // to finish, then assert delivery eligibility separately without retrying it.
    const settled = record(task["recovery"])["inFlight"] === false;
    if (settled && typeof task["status"] === "string" && expected.includes(task["status"])) {
      return task;
    }
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  throw new Error(`Timed out waiting for task ${taskId} to enter [${expected.join(", ")}]`);
}

const seedTaskInDb = seedTask.bind(null, "离线控制 HTTP API 验证任务。");

describe("V03-B3 Workbench Controls HTTP API", () => {
  it("enforces session auth, Origin/CSRF, HTTP method, query param, and body validation on control routes", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v03b3-ctrl-api-"));
    const db = path.join(tmp, "workbench.sqlite");
    const evidenceDir = path.join(tmp, "evidence");
    const repoDir = await createRepo(path.join(tmp, "repo"));
    try {
      const projectStore = new WorkbenchStore(db);
      const projectService = new ProjectService(projectStore);
      const project = await projectService.create({ path: repoDir, name: "Controls API Repo" });
      const roleStore = new RoleConfigStore(db);
      const roleConfigService = new RoleConfigService(roleStore, {
        getProject: (id): ProjectConfigurationContext | null => {
          const item = projectStore.get(id);
          return item === null ? null : { id: item.id, name: item.name, hardLimits: item.hardLimits };
        },
        listProjects: () => projectStore.list().map((item) => ({ id: item.id, name: item.name })),
      });
      const designer = roleConfigService.createConnection(connectionPayload("Ctrl API Designer", "openai"));
      const developer = roleConfigService.createConnection(connectionPayload("Ctrl API Developer", "gateway"));
      const tester = roleConfigService.createConnection(connectionPayload("Ctrl API Tester", "deepseek"));
      const reviewer = roleConfigService.createConnection(connectionPayload("Ctrl API Reviewer", "openai"));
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
        name: "Controls API Four Roles",
        description: "V03-B3 API fixture",
        independencePolicy: "independent_session",
        roles: {
          designer: role("codex_cli", designer, "gpt-ctrl-designer", "openai", "plan", ["Read"], 3),
          developer: role("claude_code_cli", developer, "gemini-ctrl-developer", "gemini", "acceptEdits", ["Read", "Edit"], 4),
          tester: role("codex_cli", tester, "deepseek-ctrl-tester", "deepseek", "plan", ["Read"], 3),
          reviewer: role("codex_cli", reviewer, "gpt-ctrl-reviewer", "openai", "plan", ["Read"], 3),
        },
      });
      roleConfigService.saveProjectBinding(project.id, { templateId: template.id, templateVersion: template.configVersion });
      roleStore.close();
      projectStore.close();

      const ambiguityTaskId = await seedTaskInDb({
        db,
        evidenceDir,
        projectId: project.id,
        key: "ctrl-api-ambiguity-0001",
        title: "API 歧义裁决与恢复",
        scenario: "human_ambiguity_review",
      });
      const cancelTaskId = await seedTaskInDb({
        db,
        evidenceDir,
        projectId: project.id,
        key: "ctrl-api-cancel-0002",
        title: "API 取消任务",
        scenario: "human_ambiguity",
      });
      const restartTaskId = await seedTaskInDb({
        db,
        evidenceDir,
        projectId: project.id,
        key: "ctrl-api-restart-0003",
        title: "API 服务重启安全恢复",
        scenario: "normal",
        maxStagesToExecute: 2,
      });

      const server = await startWorkbenchServer({
        port: 0,
        dbPath: db,
        evidenceBaseDir: evidenceDir,
        webDistDir: path.join(REPO_ROOT, "web", "dist"),
        quiet: true,
      });
      try {
        const cookie = await sessionCookie(server);
        const postHeaders = {
          Cookie: cookie,
          Origin: server.url,
          "Content-Type": "application/json",
        };

        // 1. Unauthenticated requests rejected with 401
        assert.equal((await jsonRequest(`${server.url}/api/tasks/${ambiguityTaskId}/recovery`)).status, 401);
        assert.equal(
          (await jsonRequest(`${server.url}/api/tasks/${ambiguityTaskId}/resume`, {
            method: "POST",
            headers: { Origin: server.url, "Content-Type": "application/json" },
            body: "{}",
          })).status,
          401,
        );

        // 2. Cross-origin POST rejected with 403
        assert.equal(
          (await jsonRequest(`${server.url}/api/tasks/${cancelTaskId}/cancel`, {
            method: "POST",
            headers: { Cookie: cookie, Origin: "https://evil.example", "Content-Type": "application/json" },
            body: "{}",
          })).status,
          403,
        );

        // 3. Wrong HTTP methods rejected with 405
        assert.equal(
          (await jsonRequest(`${server.url}/api/tasks/${ambiguityTaskId}/recovery`, {
            method: "POST",
            headers: postHeaders,
            body: "{}",
          })).status,
          405,
        );
        assert.equal(
          (await jsonRequest(`${server.url}/api/tasks/${ambiguityTaskId}/cancel`, {
            headers: { Cookie: cookie },
          })).status,
          405,
        );
        assert.equal(
          (await jsonRequest(`${server.url}/api/tasks/${ambiguityTaskId}/resume`, {
            headers: { Cookie: cookie },
          })).status,
          405,
        );

        // 4. Disallowed query params & body fields rejected with 400
        assert.equal(
          (await jsonRequest(`${server.url}/api/tasks/${ambiguityTaskId}/recovery?path=/etc/passwd`, {
            headers: { Cookie: cookie },
          })).status,
          400,
        );
        assert.equal(
          (await jsonRequest(`${server.url}/api/tasks/${ambiguityTaskId}/resume`, {
            method: "POST",
            headers: postHeaders,
            body: JSON.stringify({ unknownField: true }),
          })).status,
          400,
        );

        // 5. Inspect recovery -> submit decision -> duplicate replay -> cross-task reject -> safe resume -> ready_for_delivery
        const recBefore = await jsonRequest(`${server.url}/api/tasks/${ambiguityTaskId}/recovery`, {
          headers: { Cookie: cookie },
        });
        assert.equal(recBefore.status, 200);
        const recBeforeObj = record(record(recBefore.json)["recovery"]);
        assert.equal(recBeforeObj["verdict"], "waiting_decision");
        assert.equal(recBeforeObj["canResume"], false);

        const revRes = await jsonRequest(`${server.url}/api/tasks/${ambiguityTaskId}/review`, {
          headers: { Cookie: cookie },
        });
        assert.equal(revRes.status, 200);
        const revBody = record(record(revRes.json)["review"]);
        const timeline = record(revBody["timeline"]);
        const decisions = timeline["decisions"] as Array<Record<string, unknown>>;
        const pendingDec = decisions.find((d) => d["status"] === "pending");
        assert.ok(pendingDec !== undefined);
        const decisionId = String(pendingDec["decisionId"]);
        const taskSnap = record(revBody["task"]);
        const stateVersion = Number(taskSnap["stateVersion"]);

        // Cross-task decision rejected with 403
        const crossTask = await jsonRequest(
          `${server.url}/api/tasks/${cancelTaskId}/decisions/${encodeURIComponent(decisionId)}`,
          {
            method: "POST",
            headers: postHeaders,
            body: JSON.stringify({ option: "url_only" }),
          },
        );
        assert.equal(crossTask.status, 403);

        // Submit valid decision
        const decideRes = await jsonRequest(
          `${server.url}/api/tasks/${ambiguityTaskId}/decisions/${encodeURIComponent(decisionId)}`,
          {
            method: "POST",
            headers: postHeaders,
            body: JSON.stringify({
              option: "url_only",
              expectedStateVersion: stateVersion,
              expectedRequirementVersion: 1,
              autoResume: false,
            }),
          },
        );
        assert.equal(decideRes.status, 200);
        const decisionOutcome = record(record(decideRes.json)["decision"]);
        assert.equal(decisionOutcome["accepted"], true);
        assert.equal(decisionOutcome["requirementUpgraded"], true);
        assert.equal(decisionOutcome["resultingRequirementVersion"], 2);

        // Duplicate submit with same option is idempotent
        const replayRes = await jsonRequest(
          `${server.url}/api/tasks/${ambiguityTaskId}/decisions/${encodeURIComponent(decisionId)}`,
          {
            method: "POST",
            headers: postHeaders,
            body: JSON.stringify({
              option: "url_only",
              expectedStateVersion: stateVersion,
              expectedRequirementVersion: 1,
              autoResume: false,
            }),
          },
        );
        assert.equal(replayRes.status, 200);
        assert.equal(record(record(replayRes.json)["decision"])["idempotent"], true);

        // Safe resume completes R2 to ready_for_delivery
        const decidedTask = record(record(decideRes.json)["task"]);
        const resumeRes = await jsonRequest(`${server.url}/api/tasks/${ambiguityTaskId}/resume`, {
          method: "POST",
          headers: postHeaders,
          body: JSON.stringify({ expectedStateVersion: decidedTask["stateVersion"] }),
        });
        assert.equal(resumeRes.status, 200);
        assert.equal(record(record(resumeRes.json)["recovery"])["started"], true);

        const completedTask = await waitForStatus(server, cookie, ambiguityTaskId, ["ready_for_delivery"]);
        assert.equal(completedTask["currentRequirementVersion"], 2);
        assert.equal(record(completedTask["result"])["fixtureDeliveryEligible"], true);
        assert.equal(record(completedTask["result"])["realDeliveryAuthorized"], false);

        // 6. Cancel waiting_decision task over HTTP
        const cancelRes = await jsonRequest(`${server.url}/api/tasks/${cancelTaskId}/cancel`, {
          method: "POST",
          headers: postHeaders,
          body: JSON.stringify({ reason: "API 取消测试" }),
        });
        assert.equal(cancelRes.status, 200);
        const cancelOutcome = record(record(cancelRes.json)["cancellation"]);
        assert.equal(cancelOutcome["cancelled"], true);
        assert.equal(cancelOutcome["cancellationState"], "cancelled");
        assert.equal(record(record(cancelRes.json)["task"])["status"], "cancelled");

        // Resume cancelled task rejected with 409
        const resumeCancelled = await jsonRequest(`${server.url}/api/tasks/${cancelTaskId}/resume`, {
          method: "POST",
          headers: postHeaders,
          body: "{}",
        });
        assert.equal(resumeCancelled.status, 409);
      } finally {
        await server.close();
      }

      // 7. Simulated server restart: start fresh server #2 and verify GET does not auto-resume, POST /resume completes
      const server2 = await startWorkbenchServer({
        port: 0,
        dbPath: db,
        evidenceBaseDir: evidenceDir,
        webDistDir: path.join(REPO_ROOT, "web", "dist"),
        quiet: true,
      });
      try {
        const cookie2 = await sessionCookie(server2);
        const getAfterRestart = await jsonRequest(`${server2.url}/api/tasks/${restartTaskId}/recovery`, {
          headers: { Cookie: cookie2 },
        });
        assert.equal(getAfterRestart.status, 200);
        const rec2 = record(record(getAfterRestart.json)["recovery"]);
        const task2 = record(record(getAfterRestart.json)["task"]);
        assert.equal(rec2["viewOnlyAfterRestart"], true);
        assert.equal(rec2["canResume"], true);
        assert.equal(record(task2["progress"])["completedNodes"], 2);

        const resume2 = await jsonRequest(`${server2.url}/api/tasks/${restartTaskId}/resume`, {
          method: "POST",
          headers: { Cookie: cookie2, Origin: server2.url, "Content-Type": "application/json" },
          body: JSON.stringify({ expectedStateVersion: task2["stateVersion"] }),
        });
        assert.equal(resume2.status, 200);
        const done2 = await waitForStatus(server2, cookie2, restartTaskId, ["ready_for_delivery"]);
        assert.equal(record(done2["result"])["fixtureDeliveryEligible"], true);
        assert.equal(record(done2["result"])["realDeliveryAuthorized"], false);
      } finally {
        await server2.close();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
