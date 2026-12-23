import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { ProjectService, WorkbenchStore, startWorkbenchServer, type WorkbenchServerHandle } from "../src/workbench.js";
import { fileURLToPath } from "node:url";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..");

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
}

async function createRepo(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  git(dir, "init", "-b", "main"); git(dir, "config", "user.email", "api@example.invalid"); git(dir, "config", "user.name", "API Test");
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "api-role-project", scripts: { test: "node --test" } }));
  git(dir, "add", "."); git(dir, "commit", "-m", "initial");
  return dir;
}

interface JsonResult { status: number; json: unknown; headers: Headers }

async function jsonRequest(url: string, init: RequestInit = {}): Promise<JsonResult> {
  const response = await fetch(url, init);
  return { status: response.status, json: await response.json(), headers: response.headers };
}

function record(value: unknown): Record<string, unknown> {
  assert.equal(typeof value, "object");
  assert.notEqual(value, null);
  assert.equal(Array.isArray(value), false);
  return value as Record<string, unknown>;
}

function array(value: unknown): unknown[] {
  assert.ok(Array.isArray(value));
  return value;
}

function connectionPayload(name: string, kind: "openai" | "gateway" | "deepseek"): Record<string, unknown> {
  if (kind === "openai") return {
    name, provider: "openai_direct", protocol: "openai_responses_compatible", authType: "account_session_home_env",
    sessionHomeEnvVar: `SOLOFORGE_${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_HOME`,
    billingMode: "subscription_quota", viaGateway: false, declaredUpstream: "OpenAI (ChatGPT Subscription)",
  };
  if (kind === "gateway") return {
    name, provider: "gemini_via_compatible_gateway", protocol: "anthropic_messages_compatible",
    baseUrlEnvVar: "SOLOFORGE_GEMINI_BASE_URL", authType: "auth_token_env", credentialEnvVar: "SOLOFORGE_GEMINI_AUTH_TOKEN",
    billingMode: "gateway_billed", viaGateway: true, gatewayName: "API Test Gateway", declaredUpstream: "gemini-api",
  };
  return {
    name, provider: "deepseek_official", protocol: "openai_responses_compatible", baseUrlEnvVar: "DEEPSEEK_BASE_URL",
    authType: "api_key_env", credentialEnvVar: "DEEPSEEK_API_KEY", billingMode: "api_pay_as_you_go", viaGateway: false,
  };
}

async function createSession(server: WorkbenchServerHandle): Promise<string> {
  const page = await fetch(`${server.url}/`);
  const header = page.headers.getSetCookie()[0];
  assert.ok(header !== undefined);
  await page.text();
  return header.split(";", 1)[0] ?? "";
}

describe("V03-A2 configuration HTTP API and SQLite persistence", () => {
  it("persists connections/templates/bindings/snapshots, rejects stale writes and referenced deletes, and restores after restart", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-role-api-"));
    const db = path.join(tmp, "workbench.sqlite");
    const repo = await createRepo(path.join(tmp, "repo"));
    const projectStore = new WorkbenchStore(db);
    const project = await new ProjectService(projectStore).create({ path: repo, name: "API Role Project" });
    projectStore.close();
    let server = await startWorkbenchServer({ port: 0, dbPath: db, webDistDir: path.join(REPO_ROOT, "web", "dist"), quiet: true });
    try {
      let cookie = await createSession(server);
      const headers = (): Record<string, string> => ({ Cookie: cookie, Origin: server.url, "Content-Type": "application/json" });
      const initial = await jsonRequest(`${server.url}/api/configuration`, { headers: { Cookie: cookie } });
      assert.equal(initial.status, 200);
      const initialBody = record(initial.json);
      assert.equal(array(initialBody["connections"]).length, 0);
      assert.equal(array(initialBody["templates"]).length, 0);
      assert.equal(array(initialBody["projects"]).length, 1);

      const secretAttempt = await jsonRequest(`${server.url}/api/configuration/connections`, {
        method: "POST", headers: headers(),
        body: JSON.stringify({ ...connectionPayload("Secret Attempt", "gateway"), apiKey: "sk-api-secret-never-store" }),
      });
      assert.equal(secretAttempt.status, 400);
      assert.equal(record(record(secretAttempt.json)["error"])["code"], "credentials_not_accepted");
      assert.equal(JSON.stringify(secretAttempt.json).includes("sk-api-secret"), false);

      const createConnection = async (name: string, kind: "openai" | "gateway" | "deepseek") => {
        const response = await jsonRequest(`${server.url}/api/configuration/connections`, { method: "POST", headers: headers(), body: JSON.stringify(connectionPayload(name, kind)) });
        assert.equal(response.status, 201);
        return record(record(response.json)["connection"]);
      };
      const designerConnection = await createConnection("API OpenAI Designer", "openai");
      const developerConnection = await createConnection("API Gemini Developer", "gateway");
      const testerConnection = await createConnection("API DeepSeek Tester", "deepseek");
      const reviewerConnection = await createConnection("API OpenAI Reviewer", "openai");
      const role = (toolKind: string, connection: Record<string, unknown>, requestedModel: string, family: string, permissionMode: string, allowedTools: string[]) => ({
        toolKind, connectionId: connection["id"], connectionVersion: connection["configVersion"], requestedModel, expectedModelFamily: family,
        strictModelVerification: true, timeoutMs: 60_000, maxLaunches: 1, permissionMode, allowedTools,
      });
      const templateResponse = await jsonRequest(`${server.url}/api/configuration/templates`, {
        method: "POST", headers: headers(),
        body: JSON.stringify({
          name: "API Four Role Template", description: "HTTP persistence fixture", independencePolicy: "strict_cross_model",
          roles: {
            designer: role("codex_cli", designerConnection, "gpt-6.3-astra", "openai", "plan", ["Read"]),
            developer: role("claude_code_cli", developerConnection, "gemini-2.5-pro", "gemini", "acceptEdits", ["Read", "Edit"]),
            tester: role("codex_cli", testerConnection, "deepseek-chat", "deepseek", "plan", ["Read"]),
            reviewer: role("codex_cli", reviewerConnection, "gpt-6.3-astra", "openai", "plan", ["Read"]),
          },
        }),
      });
      assert.equal(templateResponse.status, 201);
      const template = record(record(templateResponse.json)["template"]);
      const templateId = String(template["id"]);

      const rolePatch = await jsonRequest(`${server.url}/api/configuration/templates/${templateId}/roles/developer`, {
        method: "PATCH", headers: headers(), body: JSON.stringify({ expectedConfigVersion: 1, timeoutMs: 90_000 }),
      });
      assert.equal(rolePatch.status, 200);
      const patchedTemplate = record(record(rolePatch.json)["template"]);
      assert.equal(patchedTemplate["configVersion"], 2);
      assert.equal(record(record(patchedTemplate["roles"])["developer"])["timeoutMs"], 90_000);
      const staleRolePatch = await jsonRequest(`${server.url}/api/configuration/templates/${templateId}/roles/designer`, {
        method: "PATCH", headers: headers(), body: JSON.stringify({ expectedConfigVersion: 1, timeoutMs: 70_000 }),
      });
      assert.equal(staleRolePatch.status, 409);
      assert.equal(record(record(staleRolePatch.json)["error"])["code"], "config_version_conflict");

      const bindingResponse = await jsonRequest(`${server.url}/api/projects/${project.id}/role-config`, {
        method: "PUT", headers: headers(),
        body: JSON.stringify({ expectedConfigVersion: 0, templateId, templateVersion: 2, roleOverrides: { developer: { timeoutMs: 120_000 } } }),
      });
      assert.equal(bindingResponse.status, 200);
      const binding = record(record(bindingResponse.json)["binding"]);
      assert.equal(binding["configVersion"], 1);
      assert.equal(binding["templateVersion"], 2);

      const resolvedResponse = await jsonRequest(`${server.url}/api/configuration/resolve`, {
        method: "POST", headers: headers(), body: JSON.stringify({ projectId: project.id }),
      });
      assert.equal(resolvedResponse.status, 200);
      const resolved = record(record(resolvedResponse.json)["resolution"]);
      assert.equal(record(record(record(resolved["roles"])["developer"])["config"])["timeoutMs"], 120_000);
      assert.equal(record(record(resolved["checks"]))["configurationValid"], true);
      assert.equal(record(record(resolved["checks"]))["connectionProbePerformed"], false);
      assert.equal(record(record(resolved["checks"]))["executable"], false);

      const snapshotRequest = { projectId: project.id, overrides: { developer: { requestedModel: "gemini-2.5-pro-preview" } } };
      const snapshotPreviewResponse = await jsonRequest(`${server.url}/api/configuration/resolve`, {
        method: "POST", headers: headers(), body: JSON.stringify(snapshotRequest),
      });
      assert.equal(snapshotPreviewResponse.status, 200);
      const snapshotPreview = record(record(snapshotPreviewResponse.json)["resolution"]);
      const previewDigest = snapshotPreview["previewDigest"];
      assert.equal(typeof previewDigest, "string");
      const snapshotResponse = await jsonRequest(`${server.url}/api/configuration/snapshots`, {
        method: "POST", headers: headers(),
        body: JSON.stringify({ ...snapshotRequest, expectedPreviewDigest: previewDigest }),
      });
      assert.equal(snapshotResponse.status, 201);
      const snapshot = record(record(snapshotResponse.json)["snapshot"]);
      const snapshotId = String(snapshot["id"]);
      assert.equal(snapshot["immutable"], true);
      assert.equal(snapshot["containsCredentials"], false);
      assert.equal(snapshot["executionAuthorized"], false);
      assert.equal(JSON.stringify(snapshotResponse.json).includes("sk-api-secret"), false);
      const missingDigest = await jsonRequest(`${server.url}/api/configuration/snapshots`, {
        method: "POST", headers: headers(), body: JSON.stringify(snapshotRequest),
      });
      assert.equal(missingDigest.status, 400);
      assert.equal(record(record(missingDigest.json)["error"])["code"], "preview_digest_required");

      const connectionUpdate = await jsonRequest(`${server.url}/api/configuration/connections/${String(reviewerConnection["id"])}`, {
        method: "PATCH", headers: headers(), body: JSON.stringify({ expectedConfigVersion: 1, name: "API OpenAI Reviewer Updated" }),
      });
      assert.equal(connectionUpdate.status, 200);
      assert.equal(array(record(connectionUpdate.json)["affectedReferences"]).length >= 1, true);
      const referencedDelete = await jsonRequest(`${server.url}/api/configuration/connections/${String(reviewerConnection["id"])}?expectedConfigVersion=2`, {
        method: "DELETE", headers: headers(),
      });
      assert.equal(referencedDelete.status, 409);
      assert.equal(record(record(referencedDelete.json)["error"])["code"], "connection_referenced");
      const referencedTemplateDelete = await jsonRequest(`${server.url}/api/configuration/templates/${templateId}?expectedConfigVersion=2`, {
        method: "DELETE", headers: headers(),
      });
      assert.equal(referencedTemplateDelete.status, 409);
      assert.equal(record(record(referencedTemplateDelete.json)["error"])["code"], "template_referenced");

      await server.close();
      server = await startWorkbenchServer({ port: 0, dbPath: db, webDistDir: path.join(REPO_ROOT, "web", "dist"), quiet: true });
      cookie = await createSession(server);
      const bundleAfterRestart = await jsonRequest(`${server.url}/api/configuration`, { headers: { Cookie: cookie } });
      assert.equal(bundleAfterRestart.status, 200);
      const restored = record(bundleAfterRestart.json);
      assert.equal(array(restored["connections"]).length, 4);
      assert.equal(array(restored["templates"]).length, 1);
      assert.equal(array(restored["projectBindings"]).length, 1);
      assert.equal(array(restored["snapshots"]).length, 1);
      assert.equal(array(restored["invalidSnapshots"]).length, 0);
      const frozen = await jsonRequest(`${server.url}/api/configuration/snapshots/${snapshotId}`, { headers: { Cookie: cookie } });
      assert.equal(frozen.status, 200);
      assert.deepEqual(record(frozen.json)["snapshot"], snapshot);
      assert.equal(JSON.stringify(restored).includes("sk-api-secret"), false);

      const tamperedDb = new DatabaseSync(db);
      const snapshotRow = tamperedDb.prepare("SELECT payload_json FROM workbench_config_snapshots WHERE id=?").get(snapshotId) as { payload_json: string };
      const tamperedSnapshot: Record<string, unknown> = JSON.parse(snapshotRow.payload_json);
      const tampResolution = tamperedSnapshot["resolution"] as Record<string, unknown>;
      const tampRoles = tampResolution["roles"] as Record<string, Record<string, unknown>>;
      const tampDeveloper = tampRoles["developer"]?.["config"] as Record<string, unknown>;
      tampDeveloper["requestedModel"] = "api-tampered-model-never-trusted";
      tamperedDb.prepare("UPDATE workbench_config_snapshots SET payload_json=? WHERE id=?").run(JSON.stringify(tamperedSnapshot), snapshotId);
      tamperedDb.close();
      const corruptedSnapshot = await jsonRequest(`${server.url}/api/configuration/snapshots/${snapshotId}`, { headers: { Cookie: cookie } });
      assert.equal(corruptedSnapshot.status, 409);
      assert.equal(record(record(corruptedSnapshot.json)["error"])["code"], "snapshot_integrity_failed");
      assert.equal(JSON.stringify(corruptedSnapshot.json).includes("api-tampered-model"), false);
      const snapshotList = await jsonRequest(`${server.url}/api/configuration/snapshots`, { headers: { Cookie: cookie } });
      assert.equal(snapshotList.status, 200);
      const snapshotListBody = record(snapshotList.json);
      assert.equal(array(snapshotListBody["snapshots"]).length, 0);
      assert.equal(array(snapshotListBody["invalidSnapshots"]).length, 1);

      const marker = "API_URL_SECRET_MARKER_4d19";
      const legacyDb = new DatabaseSync(db);
      const connectionRow = legacyDb.prepare("SELECT payload_json FROM workbench_connections WHERE id=?").get(String(developerConnection["id"])) as { payload_json: string };
      const legacyConnection: Record<string, unknown> = JSON.parse(connectionRow.payload_json);
      legacyConnection["baseUrlEnvVar"] = null;
      legacyConnection["baseUrl"] = `https://legacy-gateway.example/v1?token=${marker}`;
      legacyDb.prepare("UPDATE workbench_connections SET payload_json=? WHERE id=?").run(JSON.stringify(legacyConnection), String(developerConnection["id"]));
      legacyDb.close();
      const legacyView = await jsonRequest(`${server.url}/api/configuration/connections/${String(developerConnection["id"])}`, { headers: { Cookie: cookie } });
      assert.equal(legacyView.status, 200);
      assert.equal(record(record(legacyView.json)["connection"])["configurationValid"], false);
      assert.equal(JSON.stringify(legacyView.json).includes(marker), false);
      const legacyResolve = await jsonRequest(`${server.url}/api/configuration/resolve`, {
        method: "POST", headers: headers(), body: JSON.stringify({ templateId }),
      });
      assert.equal(legacyResolve.status, 200);
      assert.equal(JSON.stringify(legacyResolve.json).includes(marker), false);
      const legacyPreview = record(record(legacyResolve.json)["resolution"]);
      assert.equal(record(legacyPreview["checks"])["configurationValid"], false);
      const rejectedFreeze = await jsonRequest(`${server.url}/api/configuration/snapshots`, {
        method: "POST", headers: headers(),
        body: JSON.stringify({ templateId, expectedPreviewDigest: legacyPreview["previewDigest"] }),
      });
      assert.equal(rejectedFreeze.status, 409);
      assert.equal(JSON.stringify(rejectedFreeze.json).includes(marker), false);
      const finalBundle = await jsonRequest(`${server.url}/api/configuration`, { headers: { Cookie: cookie } });
      assert.equal(finalBundle.status, 200);
      assert.equal(JSON.stringify(finalBundle.json).includes(marker), false);
    } finally {
      await server.close().catch(() => {});
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
