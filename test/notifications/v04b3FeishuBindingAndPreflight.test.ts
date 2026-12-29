import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import {
  assertValidFeishuTransportMode, buildFeishuTargetBindingSnapshot, FeishuConfigError,
  FeishuNotificationAdapter, FeishuNotificationConfigService, getFeishuNotificationBinding,
  inspectFeishuNotificationBinding, revokeFeishuNotificationBinding, runFeishuNotificationPreflight,
  saveFeishuNotificationBinding, verifyFeishuBindingConsistency,
} from "../../src/notifications/index.js";
import { SqliteStateStore } from "../../src/storage/stateStore.js";
import {
  parseWorkbenchCliArgs, ProjectService, WorkbenchError, WorkbenchStore, startWorkbenchServer,
} from "../../src/workbench/server.js";
import { git } from "../helpers/workbenchFixture.js";

const SYNTHETIC_APP_ID = "cli_test_app_998877665544";
const SYNTHETIC_APP_SECRET = "FAKE_SECRET_FEISHU_B3_DO_NOT_LEAK_987654321";

async function createGitRepo(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "feishu-b3@example.invalid");
  git(dir, "config", "user.name", "Feishu B3 Test");
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "feishu-b3-repo", scripts: { test: "node --test" } }));
  git(dir, "add", ".");
  git(dir, "commit", "-m", "initial");
  return dir;
}

function snapshotDbTables(dbPath: string): string {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const bindings = db.prepare("SELECT * FROM feishu_notification_bindings ORDER BY project_id ASC").all();
    const outbox = db.prepare("SELECT * FROM decision_notifications ORDER BY notification_id ASC").all();
    return JSON.stringify({ bindings, outbox }, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  } finally {
    db.close();
  }
}

describe("V04-B3 Feishu recipient binding, credential safety, versioning, and read-only offline preflight", () => {
  it("persists project-level bindings disabled by default, survives restart, and enforces monotonic versions", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04b3-persist-"));
    const dbPath = path.join(tempDir, "workbench.sqlite");
    const baseMs = Date.parse("2026-12-28T09:00:00.000Z");
    let tick = 0;
    const now = () => baseMs + tick++ * 1_000;

    try {
      let store = new SqliteStateStore({ dbPath });
      try {
        // Default unconfigured
        assert.equal(getFeishuNotificationBinding(store, "proj-alpha"), null);

        // Save without enabled -> defaults to disabled (enabled: false, status: 'disabled')
        const v1 = saveFeishuNotificationBinding(store, {
          projectId: "proj-alpha",
          targetChatId: "oc_alpha_chat_0001",
          recipientIdType: "open_id",
          recipientId: "ou_alpha_owner_0001",
          recipientDisplayName: "张工",
          credentialRef: {
            kind: "env",
            appIdEnvVar: "SOLOFORGE_FEISHU_ALPHA_APP_ID",
            appSecretEnvVar: "SOLOFORGE_FEISHU_ALPHA_APP_SECRET",
          },
          now,
        });
        assert.equal(v1.bindingVersion, 1);
        assert.equal(v1.enabled, false);
        assert.equal(v1.status, "disabled");
        assert.equal(v1.revokedAt, null);

        // Enable with expectedBindingVersion=1 -> v2 active
        const v2 = saveFeishuNotificationBinding(store, {
          projectId: "proj-alpha",
          targetChatId: "oc_alpha_chat_0001",
          recipientIdType: "open_id",
          recipientId: "ou_alpha_owner_0001",
          recipientDisplayName: "张工",
          credentialRef: {
            kind: "env",
            appIdEnvVar: "SOLOFORGE_FEISHU_ALPHA_APP_ID",
            appSecretEnvVar: "SOLOFORGE_FEISHU_ALPHA_APP_SECRET",
          },
          enabled: true,
          expectedBindingVersion: 1,
          now,
        });
        assert.equal(v2.bindingVersion, 2);
        assert.equal(v2.bindingId, v1.bindingId);
        assert.equal(v2.enabled, true);
        assert.equal(v2.status, "active");
        assert.notEqual(v2.bindingDigest, v1.bindingDigest);

        // Stale version conflict -> 409
        assert.throws(
          () =>
            saveFeishuNotificationBinding(store, {
              projectId: "proj-alpha",
              targetChatId: "oc_alpha_chat_0001",
              recipientIdType: "open_id",
              recipientId: "ou_alpha_owner_0002",
              credentialRef: v2.credentialRef,
              expectedBindingVersion: 1,
              now,
            }),
          (err: unknown) => err instanceof FeishuConfigError && err.statusCode === 409 && err.code === "binding_version_conflict",
        );
      } finally {
        store.close();
      }

      // Simulate process restart: reopen SQLite DB and verify exact persisted state
      store = new SqliteStateStore({ dbPath });
      try {
        const reloaded = getFeishuNotificationBinding(store, "proj-alpha");
        assert.ok(reloaded !== null);
        assert.equal(reloaded.bindingVersion, 2);
        assert.equal(reloaded.status, "active");
        assert.equal(reloaded.enabled, true);
        assert.equal(reloaded.targetChatId, "oc_alpha_chat_0001");
        assert.equal(reloaded.recipientId, "ou_alpha_owner_0001");

        // Revoke -> v3 revoked & disabled
        const v3 = revokeFeishuNotificationBinding(store, "proj-alpha", { expectedBindingVersion: 2, now });
        assert.equal(v3.bindingVersion, 3);
        assert.equal(v3.status, "revoked");
        assert.equal(v3.enabled, false);
        assert.ok(v3.revokedAt !== null);

        // Re-binding after revocation gets a brand-new bindingId, monotonic v4, and defaults back to disabled
        const v4 = saveFeishuNotificationBinding(store, {
          projectId: "proj-alpha",
          targetChatId: "oc_alpha_chat_0001",
          recipientIdType: "open_id",
          recipientId: "ou_alpha_owner_0001",
          credentialRef: reloaded.credentialRef,
          expectedBindingVersion: 3,
          now,
        });
        assert.equal(v4.bindingVersion, 4);
        assert.notEqual(v4.bindingId, reloaded.bindingId);
        assert.equal(v4.enabled, false);
        assert.equal(v4.status, "disabled");
      } finally {
        store.close();
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects malformed inputs, @all, tag injection, plaintext secrets, and system env vars", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04b3-invalid-"));
    const dbPath = path.join(tempDir, "workbench.sqlite");
    const store = new SqliteStateStore({ dbPath });
    const baseValid = {
      projectId: "proj-sec",
      targetChatId: "oc_sec_chat_0001",
      recipientIdType: "open_id" as const,
      recipientId: "ou_sec_user_0001",
      recipientDisplayName: "安全负责人",
      credentialRef: {
        kind: "env" as const,
        appIdEnvVar: "FEISHU_SEC_APP_ID",
        appSecretEnvVar: "FEISHU_SEC_APP_SECRET",
      },
    };

    try {
      // Invalid chat ID (webhook URL / non-oc_ prefix)
      assert.throws(
        () => saveFeishuNotificationBinding(store, { ...baseValid, targetChatId: "https://open.feishu.cn/open-apis/bot/v2/hook/abc" }),
        (err: unknown) => err instanceof FeishuConfigError && err.code === "invalid_target_chat_id",
      );
      // Forbid @all
      assert.throws(
        () => saveFeishuNotificationBinding(store, { ...baseValid, recipientIdType: "user_id", recipientId: "all" }),
        (err: unknown) => err instanceof FeishuConfigError && err.code === "invalid_recipient_id",
      );
      // Invalid open_id prefix
      assert.throws(
        () => saveFeishuNotificationBinding(store, { ...baseValid, recipientIdType: "open_id", recipientId: "not_ou_123456" }),
        (err: unknown) => err instanceof FeishuConfigError && err.code === "invalid_recipient_id",
      );
      // Tag injection in display name
      assert.throws(
        () => saveFeishuNotificationBinding(store, { ...baseValid, recipientDisplayName: "<at user_id=all>x</at>" }),
        (err: unknown) => err instanceof FeishuConfigError && err.code === "invalid_recipient_display_name",
      );
      // Plaintext secret value passed as appSecretEnvVar
      assert.throws(
        () =>
          saveFeishuNotificationBinding(store, {
            ...baseValid,
            credentialRef: {
              kind: "env",
              appIdEnvVar: "FEISHU_SEC_APP_ID",
              appSecretEnvVar: SYNTHETIC_APP_SECRET,
            },
          }),
        (err: unknown) => err instanceof FeishuConfigError && err.code === "invalid_credential_ref",
      );
      // System / unrelated env var rejected (must be dedicated Feishu/Lark env ref)
      assert.throws(
        () =>
          saveFeishuNotificationBinding(store, {
            ...baseValid,
            credentialRef: {
              kind: "env",
              appIdEnvVar: "OPENAI_API_KEY",
              appSecretEnvVar: "PATH",
            },
          }),
        (err: unknown) => err instanceof FeishuConfigError && err.code === "invalid_credential_ref",
      );
      // Same env var for both appId and appSecret
      assert.throws(
        () =>
          saveFeishuNotificationBinding(store, {
            ...baseValid,
            credentialRef: {
              kind: "env",
              appIdEnvVar: "FEISHU_SEC_APP_ID",
              appSecretEnvVar: "FEISHU_SEC_APP_ID",
            },
          }),
        (err: unknown) => err instanceof FeishuConfigError && err.code === "invalid_credential_ref",
      );
      // Extra plaintext secret key inside credentialRef
      assert.throws(
        () =>
          saveFeishuNotificationBinding(store, {
            ...baseValid,
            credentialRef: {
              kind: "env",
              appIdEnvVar: "FEISHU_SEC_APP_ID",
              appSecretEnvVar: "FEISHU_SEC_APP_SECRET",
              appSecret: SYNTHETIC_APP_SECRET,
            } as unknown as typeof baseValid.credentialRef,
          }),
        (err: unknown) => err instanceof FeishuConfigError && err.code === "plaintext_secret_forbidden",
      );
      assert.equal(getFeishuNotificationBinding(store, "proj-sec"), null);
    } finally {
      store.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("distinguishes unconfigured, invalid_config, credential_missing, offline_preflight_passed, and realDeliveryVerified=false with zero network/DB side effects and zero secret leakage", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04b3-preflight-"));
    const dbPath = path.join(tempDir, "workbench.sqlite");
    const store = new SqliteStateStore({ dbPath });
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error("Offline preflight must never call fetch!");
    }) as typeof fetch;

    try {
      const emptyEnv: Record<string, string | undefined> = {};
      const readyEnv: Record<string, string | undefined> = {
        SOLOFORGE_FEISHU_PF_APP_ID: SYNTHETIC_APP_ID,
        SOLOFORGE_FEISHU_PF_APP_SECRET: SYNTHETIC_APP_SECRET,
      };

      const beforeEmpty = snapshotDbTables(dbPath);
      // 1. unconfigured
      const rUnconfigured = runFeishuNotificationPreflight(store, { projectId: "proj-pf", env: emptyEnv });
      assert.equal(rUnconfigured.status, "unconfigured");
      assert.equal(rUnconfigured.realDeliveryVerified, false);
      assert.equal(rUnconfigured.realDeliveryStatus, "unverified");
      assert.equal(rUnconfigured.networkContacted, false);
      assert.equal(rUnconfigured.outboxMutated, false);
      assert.equal(snapshotDbTables(dbPath), beforeEmpty, "preflight must be strictly read-only");

      // 2. invalid_config via draft (does not persist!)
      const rInvalidDraft = runFeishuNotificationPreflight(store, {
        projectId: "proj-pf",
        draft: {
          targetChatId: "bad_chat",
          recipientIdType: "open_id",
          recipientId: "ou_pf_user_0001",
          credentialRef: { kind: "env", appIdEnvVar: "SOLOFORGE_FEISHU_PF_APP_ID", appSecretEnvVar: "SOLOFORGE_FEISHU_PF_APP_SECRET" },
        },
        env: readyEnv,
      });
      assert.equal(rInvalidDraft.status, "invalid_config");
      assert.equal(rInvalidDraft.realDeliveryVerified, false);
      assert.equal(snapshotDbTables(dbPath), beforeEmpty, "draft preflight must not write DB");

      // Save valid binding (default disabled)
      saveFeishuNotificationBinding(store, {
        projectId: "proj-pf",
        targetChatId: "oc_pf_chat_0001",
        recipientIdType: "open_id",
        recipientId: "ou_pf_user_0001",
        recipientDisplayName: "预检负责人",
        credentialRef: {
          kind: "env",
          appIdEnvVar: "SOLOFORGE_FEISHU_PF_APP_ID",
          appSecretEnvVar: "SOLOFORGE_FEISHU_PF_APP_SECRET",
        },
      });
      const beforeSavedPreflight = snapshotDbTables(dbPath);

      // 3. credential_missing
      const rCredMissing = runFeishuNotificationPreflight(store, { projectId: "proj-pf", env: emptyEnv });
      assert.equal(rCredMissing.status, "credential_missing");
      assert.equal(rCredMissing.credentialCheck.appIdStatus, "missing");
      assert.equal(rCredMissing.credentialCheck.appSecretStatus, "missing");
      assert.equal(rCredMissing.realDeliveryVerified, false);
      assert.equal(rCredMissing.networkContacted, false);
      assert.equal(rCredMissing.outboxMutated, false);

      // 4. offline_preflight_passed (while binding is still disabled by default)
      const rPassed = runFeishuNotificationPreflight(store, { projectId: "proj-pf", env: readyEnv });
      assert.equal(rPassed.status, "offline_preflight_passed");
      assert.equal(rPassed.bindingEnabled, false);
      assert.equal(rPassed.realSendAuthorized, false);
      assert.equal(rPassed.realDeliveryVerified, false);
      assert.equal(rPassed.realDeliveryStatus, "unverified");
      assert.equal(rPassed.networkContacted, false);
      assert.equal(rPassed.outboxMutated, false);
      assert.equal(rPassed.credentialCheck.appIdEnvVar, "SOLOFORGE_FEISHU_PF_APP_ID");
      assert.equal(rPassed.credentialCheck.appIdStatus, "present");
      assert.equal(rPassed.credentialCheck.appSecretEnvVar, "SOLOFORGE_FEISHU_PF_APP_SECRET");
      assert.equal(rPassed.credentialCheck.appSecretStatus, "present");
      assert.equal(snapshotDbTables(dbPath), beforeSavedPreflight, "preflight must never mutate DB");

      // Zero secret leakage in preflight JSON AND raw SQLite file bytes
      const serializedPreflight = JSON.stringify([rUnconfigured, rInvalidDraft, rCredMissing, rPassed]);
      assert.equal(serializedPreflight.includes(SYNTHETIC_APP_ID), false, "appId value must never appear in preflight");
      assert.equal(serializedPreflight.includes(SYNTHETIC_APP_SECRET), false, "appSecret value must never appear in preflight");
      const dbBytes = await readFile(dbPath, "latin1");
      assert.equal(dbBytes.includes(SYNTHETIC_APP_ID), false, "appId value must never be stored in SQLite");
      assert.equal(dbBytes.includes(SYNTHETIC_APP_SECRET), false, "appSecret value must never be stored in SQLite");

      // 5. Revoked binding -> invalid_config
      revokeFeishuNotificationBinding(store, "proj-pf", { expectedBindingVersion: 1 });
      const rRevoked = runFeishuNotificationPreflight(store, { projectId: "proj-pf", env: readyEnv });
      assert.equal(rRevoked.status, "invalid_config");
      assert.ok(rRevoked.issues.some((i) => i.code === "feishu_binding_revoked"));
      assert.equal(rRevoked.realDeliveryVerified, false);

      // 6. Corrupted DB digest -> invalid_config (non-crashing read-only inspection)
      store.runInTransactionWithConnection((db) => {
        db.prepare("UPDATE feishu_notification_bindings SET target_chat_id = 'oc_tampered_chat_999' WHERE project_id = 'proj-pf'").run();
      });
      const inspected = inspectFeishuNotificationBinding(store, "proj-pf");
      assert.equal(inspected.binding, null);
      assert.equal(inspected.corrupted?.code, "feishu_binding_digest_mismatch");
      const rCorrupted = runFeishuNotificationPreflight(store, { projectId: "proj-pf", env: readyEnv });
      assert.equal(rCorrupted.status, "invalid_config");
      assert.equal(fetchCalls, 0, "zero outbound network calls allowed during preflight");
    } finally {
      globalThis.fetch = originalFetch;
      store.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("enforces cross-project isolation and rejects stale snapshots after binding change, disable, revocation, or re-binding", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04b3-consistency-"));
    const dbPath = path.join(tempDir, "workbench.sqlite");
    const store = new SqliteStateStore({ dbPath });
    try {
      const credA = { kind: "env" as const, appIdEnvVar: "FEISHU_A_APP_ID", appSecretEnvVar: "FEISHU_A_APP_SECRET" };
      const credB = { kind: "env" as const, appIdEnvVar: "FEISHU_B_APP_ID", appSecretEnvVar: "FEISHU_B_APP_SECRET" };
      const bindA = saveFeishuNotificationBinding(store, {
        projectId: "proj-a",
        targetChatId: "oc_chat_proj_a_001",
        recipientIdType: "open_id",
        recipientId: "ou_user_proj_a_001",
        credentialRef: credA,
        enabled: true,
      });
      saveFeishuNotificationBinding(store, {
        projectId: "proj-b",
        targetChatId: "oc_chat_proj_b_002",
        recipientIdType: "open_id",
        recipientId: "ou_user_proj_b_002",
        credentialRef: credB,
        enabled: true,
      });

      const pinnedA = buildFeishuTargetBindingSnapshot(bindA);
      // Same project & matching version -> passes
      assert.equal(
        verifyFeishuBindingConsistency(store, {
          expectedProjectId: "proj-a",
          snapshot: pinnedA.snapshot,
          snapshotJson: pinnedA.snapshotJson,
          snapshotSha256: pinnedA.snapshotSha256,
        }).ok,
        true,
      );
      // Cross-project misdelivery check -> rejected
      const crossRes = verifyFeishuBindingConsistency(store, {
        expectedProjectId: "proj-b",
        snapshot: pinnedA.snapshot,
        snapshotJson: pinnedA.snapshotJson,
        snapshotSha256: pinnedA.snapshotSha256,
      });
      assert.equal(crossRes.ok, false);
      if (!crossRes.ok) assert.equal(crossRes.code, "feishu_cross_project_mismatch");

      // Modify Project A recipient -> version becomes 2 -> old v1 snapshot rejected
      saveFeishuNotificationBinding(store, {
        projectId: "proj-a",
        targetChatId: "oc_chat_proj_a_001",
        recipientIdType: "open_id",
        recipientId: "ou_user_proj_a_NEW",
        credentialRef: credA,
        enabled: true,
        expectedBindingVersion: 1,
      });
      const changedRes = verifyFeishuBindingConsistency(store, {
        expectedProjectId: "proj-a",
        snapshot: pinnedA.snapshot,
      });
      assert.equal(changedRes.ok, false);
      if (!changedRes.ok) assert.equal(changedRes.code, "feishu_binding_version_mismatch");

      // Disable Project A -> rejected
      const bindA2 = getFeishuNotificationBinding(store, "proj-a")!;
      const pinnedA2 = buildFeishuTargetBindingSnapshot(bindA2);
      saveFeishuNotificationBinding(store, {
        projectId: "proj-a",
        targetChatId: bindA2.targetChatId,
        recipientIdType: bindA2.recipientIdType,
        recipientId: bindA2.recipientId,
        credentialRef: bindA2.credentialRef,
        enabled: false,
        expectedBindingVersion: 2,
      });
      const disabledRes = verifyFeishuBindingConsistency(store, {
        expectedProjectId: "proj-a",
        snapshot: pinnedA2.snapshot,
      });
      assert.equal(disabledRes.ok, false);
      if (!disabledRes.ok) assert.equal(disabledRes.code, "feishu_binding_disabled");

      // Revoke Project A -> rejected
      revokeFeishuNotificationBinding(store, "proj-a", { expectedBindingVersion: 3 });
      const revokedRes = verifyFeishuBindingConsistency(store, {
        expectedProjectId: "proj-a",
        snapshot: pinnedA2.snapshot,
      });
      assert.equal(revokedRes.ok, false);
      if (!revokedRes.ok) assert.equal(revokedRes.code, "feishu_binding_revoked");

      // Re-bind Project A with same target/recipient & enabled=true -> new bindingId & v5 -> old v2 snapshot STILL rejected!
      saveFeishuNotificationBinding(store, {
        projectId: "proj-a",
        targetChatId: bindA2.targetChatId,
        recipientIdType: bindA2.recipientIdType,
        recipientId: bindA2.recipientId,
        credentialRef: bindA2.credentialRef,
        enabled: true,
        expectedBindingVersion: 4,
      });
      const reboundRes = verifyFeishuBindingConsistency(store, {
        expectedProjectId: "proj-a",
        snapshot: pinnedA2.snapshot,
      });
      assert.equal(reboundRes.ok, false);
      if (!reboundRes.ok) assert.equal(reboundRes.code, "feishu_binding_replaced");
    } finally {
      store.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("exposes loopback-only HTTP endpoints for project Feishu config, offline preflight, and revoke with session/origin guards and redaction", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04b3-http-"));
    const dbPath = path.join(tempDir, "workbench.sqlite");
    const repoDir = await createGitRepo(path.join(tempDir, "repo"));
    const webDistDir = path.join(tempDir, "web-dist");
    await mkdir(webDistDir, { recursive: true });
    await writeFile(path.join(webDistDir, "index.html"), "<!doctype html><html><body>ok</body></html>");

    const projectStore = new WorkbenchStore(dbPath);
    const projectService = new ProjectService(projectStore);
    const project = await projectService.create({ path: repoDir, name: "Feishu HTTP Repo" });
    projectStore.close();

    const env = {
      SOLOFORGE_FEISHU_HTTP_APP_ID: SYNTHETIC_APP_ID,
      SOLOFORGE_FEISHU_HTTP_APP_SECRET: SYNTHETIC_APP_SECRET,
    };
    const handle = await startWorkbenchServer({
      port: 0,
      dbPath,
      evidenceBaseDir: path.join(tempDir, "tasks"),
      webDistDir,
      quiet: true,
      notifications: { feishu: { env } },
    });
    try {
      // Bootstrap session cookie
      const boot = await fetch(`${handle.url}/api/session/bootstrap`);
      assert.equal(boot.status, 200);
      const cookie = (boot.headers.get("set-cookie") ?? "").split(";")[0]!;
      const writeHeaders = {
        Cookie: cookie,
        Origin: handle.url,
        "Sec-Fetch-Site": "same-origin",
        "Content-Type": "application/json",
      };

      // Unauthenticated request rejected (401)
      const unauth = await fetch(`${handle.url}/api/projects/${project.id}/feishu-notification`);
      assert.equal(unauth.status, 401);

      // GET unconfigured
      const get1 = await fetch(`${handle.url}/api/projects/${project.id}/feishu-notification`, { headers: { Cookie: cookie } });
      assert.equal(get1.status, 200);
      const body1 = (await get1.json()) as Record<string, unknown>;
      assert.equal(body1["binding"], null);
      assert.equal((body1["preflight"] as Record<string, unknown>)["status"], "unconfigured");
      assert.equal((body1["policy"] as Record<string, unknown>)["realSendAuthorized"], false);
      assert.equal((body1["policy"] as Record<string, unknown>)["remoteApprovalEnabled"], false);

      // PUT valid binding (default disabled)
      const put1 = await fetch(`${handle.url}/api/projects/${project.id}/feishu-notification`, {
        method: "PUT",
        headers: writeHeaders,
        body: JSON.stringify({
          targetChatId: "oc_http_chat_0001",
          recipientIdType: "open_id",
          recipientId: "ou_http_user_0001",
          recipientDisplayName: "李工",
          credentialRef: {
            kind: "env",
            appIdEnvVar: "SOLOFORGE_FEISHU_HTTP_APP_ID",
            appSecretEnvVar: "SOLOFORGE_FEISHU_HTTP_APP_SECRET",
          },
          expectedBindingVersion: 0,
        }),
      });
      assert.equal(put1.status, 200);
      const putRaw = await put1.text();
      assert.equal(putRaw.includes(SYNTHETIC_APP_ID), false);
      assert.equal(putRaw.includes(SYNTHETIC_APP_SECRET), false);
      const putJson = JSON.parse(putRaw) as Record<string, unknown>;
      assert.equal((putJson["binding"] as Record<string, unknown>)["enabled"], false);
      assert.equal((putJson["binding"] as Record<string, unknown>)["bindingVersion"], 1);
      assert.equal((putJson["preflight"] as Record<string, unknown>)["status"], "offline_preflight_passed");
      assert.equal((putJson["preflight"] as Record<string, unknown>)["realDeliveryVerified"], false);

      // POST preflight read-only
      const pfRes = await fetch(`${handle.url}/api/projects/${project.id}/feishu-notification/preflight`, {
        method: "POST",
        headers: writeHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(pfRes.status, 200);
      const pfRaw = await pfRes.text();
      assert.equal(pfRaw.includes(SYNTHETIC_APP_SECRET), false);

      // POST revoke
      const revokeRes = await fetch(`${handle.url}/api/projects/${project.id}/feishu-notification/revoke`, {
        method: "POST",
        headers: writeHeaders,
        body: JSON.stringify({ expectedBindingVersion: 1 }),
      });
      assert.equal(revokeRes.status, 200);
      const revokeJson = (await revokeRes.json()) as Record<string, unknown>;
      assert.equal((revokeJson["binding"] as Record<string, unknown>)["status"], "revoked");
      assert.equal((revokeJson["binding"] as Record<string, unknown>)["bindingVersion"], 2);
      assert.equal((revokeJson["preflight"] as Record<string, unknown>)["status"], "invalid_config");
    } finally {
      await handle.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("strictly validates transportMode, scoped real authorization, and default-off CLI flags", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04b3-mode-cli-"));
    const dbPath = path.join(tempDir, "workbench.sqlite");
    const store = new SqliteStateStore({ dbPath });
    try {
      // Unknown transportMode rejected at helper, adapter, config service, and server entry
      assert.throws(
        () => assertValidFeishuTransportMode("production"),
        (err: unknown) => err instanceof FeishuConfigError && err.code === "invalid_transport_mode",
      );
      assert.throws(
        () =>
          new FeishuNotificationAdapter({
            transportMode: "unknown_mode" as never,
          }),
        (err: unknown) => err instanceof FeishuConfigError && err.code === "invalid_transport_mode",
      );
      assert.throws(
        () =>
          new FeishuNotificationConfigService({
            store,
            projectExists: () => true,
            transportMode: "bogus" as never,
          }),
        (err: unknown) => err instanceof FeishuConfigError && err.code === "invalid_transport_mode",
      );
      await assert.rejects(
        () =>
          startWorkbenchServer({
            port: 0,
            dbPath,
            quiet: true,
            notifications: { feishu: { transportMode: "typo_mode" as never } },
          }),
        (err: unknown) => err instanceof WorkbenchError && err.code === "invalid_notification_config",
      );
      // authorizeRealDelivery=true forbidden outside authorized_real
      await assert.rejects(
        () =>
          startWorkbenchServer({
            port: 0,
            dbPath,
            quiet: true,
            notifications: {
              feishu: {
                transportMode: "local_simulator",
                apiBaseUrl: "http://127.0.0.1:9999",
                authorizeRealDelivery: true,
              },
            },
          }),
        (err: unknown) => err instanceof WorkbenchError && err.code === "invalid_notification_config",
      );
      // authorized_real without authorizeRealDelivery rejected
      await assert.rejects(
        () =>
          startWorkbenchServer({
            port: 0,
            dbPath,
            quiet: true,
            notifications: {
              feishu: {
                transportMode: "authorized_real",
              },
            },
          }),
        (err: unknown) => err instanceof WorkbenchError && err.code === "notification_mock_adapter_required",
      );
      // authorized_real with authorizeRealDelivery=true but missing realDeliveryAuthorization rejected
      await assert.rejects(
        () =>
          startWorkbenchServer({
            port: 0,
            dbPath,
            quiet: true,
            notifications: {
              feishu: {
                transportMode: "authorized_real",
                authorizeRealDelivery: true,
              },
            },
          }),
        (err: unknown) => err instanceof WorkbenchError && err.code === "real_delivery_authorization_required",
      );

      // CLI parser: default off (disabled)
      const defaultCli = parseWorkbenchCliArgs(["--port", "4318"]);
      assert.equal(defaultCli.help, false);
      if (!defaultCli.help) {
        assert.equal(defaultCli.serverOptions.port, 4318);
        assert.equal(defaultCli.serverOptions.notifications, undefined);
      }
      // CLI parser: invalid transport mode rejected
      assert.throws(() => parseWorkbenchCliArgs(["--feishu-mode", "real"]));
      // CLI parser: authorized_real without --authorize-real-feishu rejected
      assert.throws(() => parseWorkbenchCliArgs(["--feishu-mode", "authorized_real"]));
      // CLI parser: authorized_real missing scope flags rejected
      assert.throws(() =>
        parseWorkbenchCliArgs(["--feishu-mode", "authorized_real", "--authorize-real-feishu", "--feishu-auth-project", "proj-1"]),
      );
      // CLI parser: --authorize-real-feishu rejected with local_simulator
      assert.throws(() =>
        parseWorkbenchCliArgs([
          "--feishu-mode",
          "local_simulator",
          "--feishu-api-base",
          "http://127.0.0.1:4320",
          "--authorize-real-feishu",
        ]),
      );
      // CLI parser: valid local_simulator
      const simCli = parseWorkbenchCliArgs([
        "--feishu-mode",
        "local_simulator",
        "--feishu-api-base",
        "http://127.0.0.1:4320",
      ]);
      assert.equal(simCli.help, false);
      if (!simCli.help) {
        assert.equal(simCli.serverOptions.notifications?.feishu?.transportMode, "local_simulator");
        assert.equal(simCli.serverOptions.notifications?.feishu?.apiBaseUrl, "http://127.0.0.1:4320");
      }
      // CLI parser: valid scoped authorized_real
      const fixedNow = () => Date.parse("2026-12-28T10:00:00.000Z");
      const authCli = parseWorkbenchCliArgs(
        [
          "--feishu-mode",
          "authorized_real",
          "--authorize-real-feishu",
          "--feishu-auth-project",
          "proj-real-1",
          "--feishu-auth-binding",
          "fb-1234567890ab",
          "--feishu-auth-version",
          "2",
          "--feishu-auth-chat",
          "oc_real_chat_0001",
          "--feishu-auth-recipient-type",
          "open_id",
          "--feishu-auth-recipient",
          "ou_real_user_0001",
          "--feishu-auth-by",
          "ops_owner",
        ],
        fixedNow,
      );
      assert.equal(authCli.help, false);
      if (!authCli.help) {
        const feishu = authCli.serverOptions.notifications?.feishu;
        assert.equal(feishu?.transportMode, "authorized_real");
        assert.equal(feishu?.authorizeRealDelivery, true);
        assert.equal(feishu?.realDeliveryAuthorization?.projectId, "proj-real-1");
        assert.equal(feishu?.realDeliveryAuthorization?.bindingId, "fb-1234567890ab");
        assert.equal(feishu?.realDeliveryAuthorization?.bindingVersion, 2);
        assert.equal(feishu?.realDeliveryAuthorization?.targetChatId, "oc_real_chat_0001");
        assert.equal(feishu?.realDeliveryAuthorization?.recipientId, "ou_real_user_0001");
        assert.equal(feishu?.realDeliveryAuthorization?.authorizedBy, "ops_owner");
        assert.equal(feishu?.realDeliveryAuthorization?.authorizedAt, "2026-12-28T10:00:00.000Z");
      }
    } finally {
      store.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
