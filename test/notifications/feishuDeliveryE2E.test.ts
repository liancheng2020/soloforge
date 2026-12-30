import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  buildDecisionNotificationDeliveryRequest, buildFeishuDecisionMessageText,
  claimNextDecisionNotification, FeishuNotificationConfigService, CompositeNotificationAdapter,
  confirmFeishuNotificationRealDelivery, DecisionNotificationSenderWorker,
  enqueueDecisionNotification, FeishuConfigError, FeishuNotificationAdapter,
  getDecisionNotification, getDecisionNotificationByDecision, getFeishuNotificationBinding,
  LocalFeishuSimulatorServer, LocalMockNotificationAdapter, parseRetryAfterMs,
  recoverInterruptedDecisionNotifications, revokeFeishuNotificationBinding,
  saveFeishuNotificationBinding, verifyFeishuBindingConsistency, type DecisionNotificationAdapter,
  type FeishuNotificationDispatchPolicy, type FeishuRealDeliveryAuthorization,
} from "../../src/notifications/index.js";
import { RoleConfigService, type ProjectConfigurationContext } from "../../src/config/roleConfigService.js";
import { RoleConfigStore } from "../../src/config/roleConfigStore.js";
import type { ConnectionView, RoleConfig } from "../../src/config/roleConfigTypes.js";
import { SqliteStateStore } from "../../src/storage/stateStore.js";
import { V02COrchestrator } from "../../src/orchestration/fourRole/orchestrator.js";
import { ProjectService, WorkbenchError, WorkbenchStore, startWorkbenchServer } from "../../src/workbench/server.js";
import { WorkbenchReviewService } from "../../src/workbench/reviewService.js";
import { acceptOfflineDelivery, offlineDeliveryPolicy } from "../helpers/feishuDelivery.js";
import { seedTaskInDb as seedTask } from "../helpers/seedTask.js";
import { connectionFactory, git } from "../helpers/workbenchFixture.js";

const APP_ID = "cli_sim_e2e_1122334455";
const APP_SECRET = "FAKE_SECRET_FEISHU_E2E_TOP_SECRET_5544332211";
const SIM_TOKEN = "t-sim-e2e-token-998877665544332211";
const ENV_READY: Readonly<Record<string, string | undefined>> = {
  SOLOFORGE_FEISHU_E2E_APP_ID: APP_ID,
  SOLOFORGE_FEISHU_E2E_APP_SECRET: APP_SECRET,
};
const CRED_REF = {
  kind: "env" as const,
  appIdEnvVar: "SOLOFORGE_FEISHU_E2E_APP_ID",
  appSecretEnvVar: "SOLOFORGE_FEISHU_E2E_APP_SECRET",
};
const SIM_POLICY: FeishuNotificationDispatchPolicy = {
  transportMode: "local_simulator",
  realDeliveryAuthorization: null,
};

const connectionPayload = connectionFactory("FEISHU_E2E", "Feishu E2E Gateway");
const seedTaskInDb = seedTask.bind(null, "V04-B3 飞书通知端到端离线回归任务。");

async function createGitRepo(dir: string, name: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "feishu-e2e@example.invalid");
  git(dir, "config", "user.name", "Feishu E2E Test");
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ name, scripts: { test: "node --test" } }));
  git(dir, "add", ".");
  git(dir, "commit", "-m", "initial");
  return dir;
}

async function registerProjectWithRoles(
  dbPath: string,
  repoDir: string,
  projectName: string,
  existingTemplateId?: string,
): Promise<{ readonly projectId: string; readonly templateId: string }> {
  const projectStore = new WorkbenchStore(dbPath);
  const projectService = new ProjectService(projectStore);
  const project = await projectService.create({ path: repoDir, name: projectName });
  const roleStore = new RoleConfigStore(dbPath);
  const roleConfigService = new RoleConfigService(roleStore, {
    getProject: (id): ProjectConfigurationContext | null => {
      const item = projectStore.get(id);
      return item === null ? null : { id: item.id, name: item.name, hardLimits: item.hardLimits };
    },
    listProjects: () => projectStore.list().map((item) => ({ id: item.id, name: item.name })),
  });
  let templateId = existingTemplateId;
  let templateVersion = 1;
  if (templateId === undefined) {
    const designer = roleConfigService.createConnection(connectionPayload("Feishu Designer", "openai"));
    const developer = roleConfigService.createConnection(connectionPayload("Feishu Developer", "gateway"));
    const tester = roleConfigService.createConnection(connectionPayload("Feishu Tester", "deepseek"));
    const reviewer = roleConfigService.createConnection(connectionPayload("Feishu Reviewer", "openai"));
    const role = (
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
      maxLaunches: 4,
      permissionMode,
      allowedTools,
    });
    const template = roleConfigService.createTemplate({
      name: "Feishu E2E Template",
      description: "V04-B3 offline fixture",
      independencePolicy: "independent_session",
      roles: {
        designer: role("codex_cli", designer, "gpt-feishu-designer", "openai", "plan", ["Read"]),
        developer: role("claude_code_cli", developer, "gemini-feishu-dev", "gemini", "acceptEdits", ["Read", "Edit"]),
        tester: role("codex_cli", tester, "deepseek-feishu-tester", "deepseek", "plan", ["Read"]),
        reviewer: role("codex_cli", reviewer, "gpt-feishu-reviewer", "openai", "plan", ["Read"]),
      },
    });
    templateId = template.id;
    templateVersion = template.configVersion;
  } else {
    templateVersion = roleConfigService.getTemplate(templateId).configVersion;
  }
  roleConfigService.saveProjectBinding(project.id, { templateId, templateVersion });
  roleStore.close();
  projectStore.close();
  return { projectId: project.id, templateId };
}

describe("V04-B3 Feishu adapter, Outbox/Worker integration, anti-rerouting, concurrency, restart recovery, and feedback distinction", () => {
  it("enforces transport guardrails: disabled by default, rejects unauthorized/unknown modes, non-loopback simulator, and HTTP redirects", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04b3-guard-"));
    const dbPath = path.join(tempDir, "workbench.sqlite");
    const evidenceDir = path.join(tempDir, "tasks");
    const webDistDir = path.join(tempDir, "web-dist");
    await mkdir(webDistDir, { recursive: true });
    await writeFile(path.join(webDistDir, "index.html"), "<!doctype html><html><body>ok</body></html>");
    const repoDir = await createGitRepo(path.join(tempDir, "repo"), "feishu-guard-repo");

    // Redirect target server — must receive ZERO requests
    let redirectTargetHits = 0;
    const redirectTarget = http.createServer((_req, res) => {
      redirectTargetHits += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code: 0, data: { message_id: "om_should_never_reach" } }));
    });
    await new Promise<void>((resolve) => redirectTarget.listen(0, "127.0.0.1", () => resolve()));
    const targetAddr = redirectTarget.address();
    const redirectTargetUrl = `http://127.0.0.1:${String(typeof targetAddr === "object" && targetAddr !== null ? targetAddr.port : 0)}/steal`;

    const simulator = new LocalFeishuSimulatorServer({
      expectedAppId: APP_ID,
      expectedAppSecret: APP_SECRET,
      issuedToken: SIM_TOKEN,
    });
    const simUrl = await simulator.start();

    try {
      // Default disabled adapter has deliverySource === 'mock'
      const defaultAdapter = new FeishuNotificationAdapter();
      assert.equal(defaultAdapter.transportMode, "disabled");
      assert.equal(defaultAdapter.deliverySource, "mock");

      // Unknown mode rejected
      assert.throws(
        () => new FeishuNotificationAdapter({ transportMode: "invalid_mode" as never }),
        (err: unknown) => err instanceof FeishuConfigError && err.code === "invalid_transport_mode",
      );
      // Unauthorized authorized_real mode rejected
      assert.throws(() => new FeishuNotificationAdapter({ transportMode: "authorized_real" }), /authorizeRealDelivery/);
      // authorized_real without scoped realDeliveryAuthorization rejected
      assert.throws(
        () => new FeishuNotificationAdapter({ transportMode: "authorized_real", authorizeRealDelivery: true }),
        (err: unknown) => err instanceof FeishuConfigError && err.code === "real_delivery_authorization_required",
      );
      // Non-loopback local_simulator URL rejected
      assert.throws(
        () => new FeishuNotificationAdapter({ transportMode: "local_simulator", apiBaseUrl: "https://open.feishu.cn" }),
        /loopback/,
      );
      // Non-official authorized_real URL rejected
      const sampleScope: FeishuRealDeliveryAuthorization = {
        projectId: "proj-guard",
        bindingId: "fb-1234567890ab",
        bindingVersion: 1,
        targetChatId: "oc_guard_chat_001",
        recipientIdType: "open_id",
        recipientId: "ou_guard_user_001",
        authorizedAt: "2026-12-28T09:00:00.000Z",
        authorizedBy: "ops",
      };
      assert.throws(
        () =>
          new FeishuNotificationAdapter({
            transportMode: "authorized_real",
            authorizeRealDelivery: true,
            realDeliveryAuthorization: sampleScope,
            apiBaseUrl: "https://evil.example.invalid",
          }),
        /official/,
      );
      // startWorkbenchServer rejects unauthorized authorized_real
      await assert.rejects(
        async () =>
          await startWorkbenchServer({
            port: 0,
            dbPath,
            evidenceBaseDir: evidenceDir,
            webDistDir,
            quiet: true,
            notifications: { feishu: { transportMode: "authorized_real" } },
          }),
        (err: unknown) => err instanceof WorkbenchError && err.code === "notification_mock_adapter_required",
      );

      // HTTP redirect blocking (both on auth endpoint and on message endpoint) -> zero requests to redirectTarget
      const { projectId } = await registerProjectWithRoles(dbPath, repoDir, "Redirect Guard Repo");
      const store = new SqliteStateStore({ dbPath });
      saveFeishuNotificationBinding(store, {
        projectId,
        targetChatId: "oc_redir_chat_0001",
        recipientIdType: "open_id",
        recipientId: "ou_redir_user_0001",
        credentialRef: CRED_REF,
        enabled: true,
      });
      store.close();

      const tAuthRedir = await seedTaskInDb({
        db: dbPath,
        evidenceDir,
        projectId,
        key: "redir-auth",
        title: "auth redirect",
        scenario: "human_ambiguity",
        feishuDispatchPolicy: SIM_POLICY,
      });
      const tMsgRedir = await seedTaskInDb({
        db: dbPath,
        evidenceDir,
        projectId,
        key: "redir-msg",
        title: "msg redirect",
        scenario: "human_ambiguity",
        feishuDispatchPolicy: SIM_POLICY,
      });
      const store2 = new SqliteStateStore({ dbPath });
      try {
        const dAuth = store2.listV02CDecisions(tAuthRedir)[0]!;
        const dMsg = store2.listV02CDecisions(tMsgRedir)[0]!;
        const nowMs = Date.parse(dMsg.createdAt) + 5_000;
        const adapter = new FeishuNotificationAdapter({
          transportMode: "local_simulator",
          apiBaseUrl: simUrl,
          env: ENV_READY,
        });
        // Auth 302 redirect -> terminal failed (feishu_redirect_blocked), zero retry, zero redirectTarget hits
        simulator.enqueueAuthBehavior({ mode: "redirect", location: redirectTargetUrl, status: 302 });
        // Message 302 redirect -> terminal failed (feishu_redirect_blocked), zero retry, zero redirectTarget hits
        simulator.enqueueBehavior({ mode: "redirect", location: redirectTargetUrl, status: 302 });
        const worker = new DecisionNotificationSenderWorker({
          store: store2,
          adapter,
          channels: ["feishu"],
          feishuDispatchPolicy: SIM_POLICY,
          now: () => nowMs,
        });
        const cycle = await worker.runOnce();
        assert.equal(cycle.failedCount, 2);
        assert.equal(getDecisionNotificationByDecision(store2, dAuth.decisionId)?.lastErrorCode, "feishu_redirect_blocked");
        assert.equal(getDecisionNotificationByDecision(store2, dMsg.decisionId)?.lastErrorCode, "feishu_redirect_blocked");
        assert.equal(redirectTargetHits, 0, "HTTP redirects must never be followed");
      } finally {
        store2.close();
      }
    } finally {
      await simulator.close();
      await new Promise<void>((resolve) => redirectTarget.close(() => resolve()));
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("delivers targeted @ group reminder via local Feishu simulator with sanitization, Retry-After backoff, and zero secret leakage", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04b3-e2e-ok-"));
    const dbPath = path.join(tempDir, "workbench.sqlite");
    const evidenceDir = path.join(tempDir, "tasks");
    const repoDir = await createGitRepo(path.join(tempDir, "repo"), "feishu-e2e-ok");
    const simulator = new LocalFeishuSimulatorServer({
      expectedAppId: APP_ID,
      expectedAppSecret: APP_SECRET,
      issuedToken: SIM_TOKEN,
      behaviors: [
        { mode: "rate_limit_429", retryAfterHeader: "12" },
        { mode: "ok", messageId: "om_sim_accepted_001" },
      ],
    });
    const baseUrl = await simulator.start();
    try {
      const { projectId } = await registerProjectWithRoles(dbPath, repoDir, "Feishu E2E Ok Repo");
      const store = new SqliteStateStore({ dbPath });
      try {
        const binding = saveFeishuNotificationBinding(store, {
          projectId,
          targetChatId: "oc_e2e_group_0001",
          recipientIdType: "open_id",
          recipientId: "ou_e2e_target_0001",
          recipientDisplayName: "王工",
          credentialRef: CRED_REF,
          enabled: true,
        });
        assert.equal(binding.bindingVersion, 1);
      } finally {
        store.close();
      }

      const taskId = await seedTaskInDb({
        db: dbPath,
        evidenceDir,
        projectId,
        key: "v04b3-e2e-ok",
        title: "飞书定向提醒与幂等重试演练",
        scenario: "human_ambiguity",
        feishuDispatchPolicy: SIM_POLICY,
      });

      const store2 = new SqliteStateStore({ dbPath });
      try {
        const decisions = store2.listV02CDecisions(taskId);
        assert.equal(decisions.length, 1);
        const decision = decisions[0]!;
        const queued = getDecisionNotificationByDecision(store2, decision.decisionId);
        assert.ok(queued !== null);
        assert.equal(queued.channel, "feishu");
        assert.ok(queued.targetBinding !== null, "enqueue must pin targetBinding snapshot");
        assert.equal(queued.targetBinding.projectId, projectId);
        assert.equal(queued.targetBinding.bindingVersion, 1);
        assert.equal(queued.targetBinding.targetChatId, "oc_e2e_group_0001");
        assert.equal(queued.targetBinding.recipientId, "ou_e2e_target_0001");
        assert.equal(queued.targetBinding.enqueuedTransportMode, "local_simulator");

        const adapter = new FeishuNotificationAdapter({
          transportMode: "local_simulator",
          apiBaseUrl: baseUrl,
          env: ENV_READY,
          verifyBinding: (snap) =>
            verifyFeishuBindingConsistency(store2, { expectedProjectId: snap.projectId, snapshot: snap }),
        });
        let nowMs = Date.parse(decision.createdAt) + 5_000;
        const worker = new DecisionNotificationSenderWorker({
          store: store2,
          adapter,
          channels: ["feishu"],
          feishuDispatchPolicy: SIM_POLICY,
          retryDelayMs: 2_000,
          now: () => nowMs,
        });

        // Attempt 1 -> 429 with Retry-After: 12 -> retry_scheduled at least 12s later (overrides 2s base backoff)
        const cycle1 = await worker.runOnce();
        assert.equal(cycle1.retryScheduledCount, 1);
        const after1 = getDecisionNotification(store2, queued.notificationId)!;
        assert.equal(after1.status, "retry_scheduled");
        assert.equal(after1.attemptCount, 1);
        assert.equal(after1.lastErrorCode, "feishu_rate_limited");
        assert.ok(after1.nextAttemptAt !== null);
        assert.ok(Date.parse(after1.nextAttemptAt) >= nowMs + 12_000, "must honor Retry-After: 12s");

        // Before Retry-After window expires (e.g. +5s), worker must NOT claim early
        nowMs += 5_000;
        const earlyCycle = await worker.runOnce();
        assert.equal(earlyCycle.claimedCount, 0);

        // Advance past Retry-After window -> Attempt 2 -> sent via local_simulator
        nowMs += 8_000;
        const cycle2 = await worker.runOnce();
        assert.equal(cycle2.sentCount, 1);
        assert.equal(cycle2.attempts[0]?.realDeliveryVerified, false);
        const after2 = getDecisionNotification(store2, queued.notificationId)!;
        assert.equal(after2.status, "sent");
        assert.equal(after2.attemptCount, 2);
        assert.equal(after2.externalMessageId, "mock:feishu:om_sim_accepted_001");
        assert.equal(after2.deliveryReceipt?.kind, "simulated_mock");
        assert.equal(after2.deliveryReceipt?.transportMode, "local_simulator");
        assert.equal(after2.deliveryReceipt?.simulated, true);

        // Verify simulator received targeted @ mention, chat_id, sanitized text, no remote approval, zero secrets
        assert.equal(simulator.recordedMessages.length, 1);
        const sentMsg = simulator.recordedMessages[0]!;
        assert.equal(sentMsg.receiveIdType, "chat_id");
        assert.equal(sentMsg.receiveId, "oc_e2e_group_0001");
        assert.equal(sentMsg.msgType, "text");
        assert.equal(sentMsg.authorizationHeaderPresent, true);
        assert.ok(sentMsg.text.includes('<at user_id="ou_e2e_target_0001">王工</at>'));
        assert.equal(sentMsg.text.match(/（建议）/g)?.length, 1);
        assert.match(sentMsg.text, /^A\. 以 URL 与当前内存为准（建议）$/m);
        const request = buildDecisionNotificationDeliveryRequest(queued);
        const options = request.payload.options.map((option) => ({
          ...option, label: option.recommended ? "保持原样" : "替代方案（建议）",
        }));
        const alternate = buildFeishuDecisionMessageText({ ...request, payload: { ...request.payload, options } });
        assert.match(alternate, /^A\. 保持原样（建议）$/m);
        assert.doesNotMatch(alternate, /替代方案（建议）/);
        assert.equal(after2.payloadJson, queued.payloadJson);
        assert.ok(sentMsg.text.includes("不提供远程审批"));
        assert.equal(sentMsg.text.includes(APP_ID), false);
        assert.equal(sentMsg.text.includes(APP_SECRET), false);
        assert.equal(sentMsg.text.includes(SIM_TOKEN), false);
        assert.match(sentMsg.uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);

        // Confirm simulated delivery CANNOT be upgraded to real_verified
        assert.throws(
          () =>
            confirmFeishuNotificationRealDelivery(store2, {
              notificationId: after2.notificationId,
              expectedReceiptDigest: after2.deliveryReceipt!.receiptDigest,
              verifiedBy: "tester",
            }),
          (err: unknown) => err instanceof FeishuConfigError && err.statusCode === 409,
        );

        // Also verify parseRetryAfterMs for HTTP-date & delta-seconds
        const refNow = Date.parse("2026-12-28T10:00:00.000Z");
        assert.equal(parseRetryAfterMs("15", refNow), 15_000);
        assert.equal(parseRetryAfterMs("Mon, 28 Dec 2026 10:00:25 GMT", refNow), 25_000);

        // Verify raw SQLite DB file contains ZERO secret bytes
        const rawDb = await readFile(dbPath, "latin1");
        assert.equal(rawDb.includes(APP_ID), false);
        assert.equal(rawDb.includes(APP_SECRET), false);
        assert.equal(rawDb.includes(SIM_TOKEN), false);
      } finally {
        store2.close();
      }
    } finally {
      await simulator.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("marks ambiguous, contradictory, 504, timeout (headers/body), oversized responses as needs_inspection with zero auto-retry, enforces Retry-After vs deadline, and safely recovers leases after restart", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04b3-ambig-"));
    const dbPath = path.join(tempDir, "workbench.sqlite");
    const evidenceDir = path.join(tempDir, "tasks");
    const repoDir = await createGitRepo(path.join(tempDir, "repo"), "feishu-e2e-ambig");
    const simulator = new LocalFeishuSimulatorServer({
      expectedAppId: APP_ID,
      expectedAppSecret: APP_SECRET,
      issuedToken: SIM_TOKEN,
      behaviors: [
        { mode: "drop_socket" },
        { mode: "gateway_timeout_504" },
        { mode: "contradictory_error_with_message_id", status: 200, apiCode: 99991400, messageId: "om_contradiction_001" },
        { mode: "contradictory_http_error_code_zero", status: 500 },
        { mode: "non_json_503" },
        { mode: "delay_headers", delayMs: 250 },
        { mode: "delay_body", delayMs: 250 },
        { mode: "oversized_body", bodyBytes: 12_000, omitContentLength: true },
        { mode: "permanent_400" },
        { mode: "rate_limit_429", retryAfterHeader: "999999" },
      ],
    });
    const baseUrl = await simulator.start();
    try {
      const { projectId } = await registerProjectWithRoles(dbPath, repoDir, "Feishu Ambig Repo");
      let store = new SqliteStateStore({ dbPath });
      saveFeishuNotificationBinding(store, {
        projectId,
        targetChatId: "oc_ambig_chat_0001",
        recipientIdType: "open_id",
        recipientId: "ou_ambig_user_0001",
        credentialRef: CRED_REF,
        enabled: true,
      });
      store.close();

      const keys = [
        "ambig-drop",
        "ambig-504",
        "ambig-contra-200",
        "ambig-contra-500",
        "ambig-nonjson-503",
        "ambig-delay-hdr",
        "ambig-delay-body",
        "ambig-oversized",
        "perm-400",
        "retry-past-deadline",
        "crash-rec",
      ];
      const taskIds: string[] = [];
      for (const k of keys) {
        taskIds.push(
          await seedTaskInDb({
            db: dbPath,
            evidenceDir,
            projectId,
            key: k,
            title: k,
            scenario: "human_ambiguity",
            feishuDispatchPolicy: SIM_POLICY,
          }),
        );
      }

      store = new SqliteStateStore({ dbPath });
      const decisions = taskIds.map((id) => store.listV02CDecisions(id)[0]!);
      const baseNow = Date.parse(decisions[decisions.length - 1]!.createdAt) + 5_000;
      const adapter = new FeishuNotificationAdapter({
        transportMode: "local_simulator",
        apiBaseUrl: baseUrl,
        env: ENV_READY,
        requestTimeoutMs: 80,
        maxResponseBytes: 4_096,
      });
      const worker = new DecisionNotificationSenderWorker({
        store,
        adapter,
        channels: ["feishu"],
        feishuDispatchPolicy: SIM_POLICY,
        maxBatchSize: 10,
        retryDelayMs: 1_000,
        now: () => baseNow,
      });
      const cycle = await worker.runOnce();
      // First 8 behaviors -> needs_inspection; 9th (400) and 10th (Retry-After > decision deadline) -> terminal failed
      assert.equal(cycle.needsInspectionCount, 8);
      assert.equal(cycle.failedCount, 2);
      assert.equal(cycle.retryScheduledCount, 0);
      for (let i = 0; i < 8; i += 1) {
        const n = getDecisionNotificationByDecision(store, decisions[i]!.decisionId)!;
        assert.equal(n.status, "needs_inspection", `case ${keys[i]} must be needs_inspection`);
        assert.equal(n.attemptCount, 1);
      }
      assert.equal(getDecisionNotificationByDecision(store, decisions[5]!.decisionId)?.lastErrorCode, "feishu_send_timeout");
      assert.equal(getDecisionNotificationByDecision(store, decisions[6]!.decisionId)?.lastErrorCode, "feishu_send_timeout");
      assert.equal(getDecisionNotificationByDecision(store, decisions[7]!.decisionId)?.lastErrorCode, "feishu_response_too_large");
      assert.equal(getDecisionNotificationByDecision(store, decisions[8]!.decisionId)?.status, "failed");
      assert.equal(getDecisionNotificationByDecision(store, decisions[9]!.decisionId)?.status, "failed");

      // Task 11 (crash-rec): claim into sending and simulate process crash by closing DB without writeback
      const dCrash = decisions[10]!;
      const claimedCrash = claimNextDecisionNotification(store, {
        workerId: "crashed-worker",
        channels: ["feishu"],
        leaseDurationMs: 5_000,
        requireFeishuBinding: true,
        feishuDispatchPolicy: SIM_POLICY,
        now: () => baseNow,
      });
      assert.equal(claimedCrash.claimed?.decisionId, dCrash.decisionId);
      store.close();

      // Restart: reopen DB after lease expired -> recover -> needs_inspection, zero simulator calls
      const callsBeforeRecovery = simulator.recordedMessageCalls;
      store = new SqliteStateStore({ dbPath });
      try {
        const rec = recoverInterruptedDecisionNotifications(store, {
          channels: ["feishu"],
          now: () => baseNow + 10_000,
        });
        assert.equal(rec.recoveredCount, 1);
        assert.equal(getDecisionNotificationByDecision(store, dCrash.decisionId)?.status, "needs_inspection");
        // Subsequent worker run must claim 0 rows (no blind resend of needs_inspection)
        const postCycle = await new DecisionNotificationSenderWorker({
          store,
          adapter,
          channels: ["feishu"],
          feishuDispatchPolicy: SIM_POLICY,
          now: () => baseNow + 20_000,
        }).runOnce();
        assert.equal(postCycle.claimedCount, 0);
        assert.equal(simulator.recordedMessageCalls, callsBeforeRecovery);
      } finally {
        store.close();
      }
    } finally {
      await simulator.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("enforces post-token pre-POST re-verification (revocation, local decision resolution, deadline expiry, and lease expiry during auth -> 0 message POSTs)", async (t) => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04b3-postauth-"));
    const dbPath = path.join(tempDir, "workbench.sqlite");
    const evidenceDir = path.join(tempDir, "tasks");
    const repoDir = await createGitRepo(path.join(tempDir, "repo"), "feishu-postauth");
    const simulator = new LocalFeishuSimulatorServer({
      expectedAppId: APP_ID,
      expectedAppSecret: APP_SECRET,
      issuedToken: SIM_TOKEN,
    });
    const baseUrl = await simulator.start();
    try {
      const { projectId } = await registerProjectWithRoles(dbPath, repoDir, "PostAuth Repo");
      const store = new SqliteStateStore({ dbPath });
      try {
        // Helper to bind active vN and seed 1 task
        let expectedVer = 0;
        const bindActive = (): void => {
          const saved = saveFeishuNotificationBinding(store, {
            projectId,
            targetChatId: "oc_postauth_chat_0001",
            recipientIdType: "open_id",
            recipientId: "ou_postauth_user_0001",
            credentialRef: CRED_REF,
            enabled: true,
            expectedBindingVersion: expectedVer,
          });
          expectedVer = saved.bindingVersion;
        };
        bindActive();

        // A slow auth body must time out before the adapter can post a message.
        const slow = await seedTaskInDb({
          db: dbPath, evidenceDir, projectId, key: "pa-slow-auth", title: "slow token",
          scenario: "human_ambiguity", feishuDispatchPolicy: SIM_POLICY,
        });
        simulator.enqueueAuthBehavior({ mode: "ok", delayBodyMs: 500 });
        const timeoutCycle = await new DecisionNotificationSenderWorker({
          store,
          adapter: new FeishuNotificationAdapter({
            transportMode: "local_simulator", apiBaseUrl: baseUrl, env: ENV_READY, requestTimeoutMs: 150,
          }),
          feishuDispatchPolicy: SIM_POLICY,
        }).runOnce();
        const slowRow = getDecisionNotificationByDecision(store, store.listV02CDecisions(slow)[0]!.decisionId);
        assert.equal(timeoutCycle.needsInspectionCount, 1);
        assert.equal(slowRow?.lastErrorCode, "feishu_auth_timeout");
        assert.equal(slowRow.nextAttemptAt, null);
        assert.equal(simulator.recordedAuthCalls, 1);
        assert.equal(simulator.recordedMessageCalls, 0);

        // A synchronous wait can run past the Worker deadline without letting its timer fire.
        const blocked = await seedTaskInDb({
          db: dbPath, evidenceDir, projectId, key: "pa-blocked-auth", title: "blocked auth",
          scenario: "human_ambiguity", feishuDispatchPolicy: SIM_POLICY,
        });
        const requests = t.mock.method(globalThis, "fetch", async (url: string) => {
          assert.ok(new URL(url).pathname.includes("/auth/"));
          return Response.json({ code: 0, tenant_access_token: SIM_TOKEN });
        });
        let tokenAcquired = false;
        const blockedCycle = await new DecisionNotificationSenderWorker({
          store, feishuDispatchPolicy: SIM_POLICY, sendTimeoutMs: 150,
          adapter: new FeishuNotificationAdapter({
            transportMode: "local_simulator", apiBaseUrl: baseUrl, env: ENV_READY,
            onAfterAuthToken: () => {
              tokenAcquired = true;
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 220);
            },
          }),
        }).runOnce();
        requests.mock.restore();
        assert.equal(tokenAcquired, true);
        assert.equal(requests.mock.callCount(), 1, "elapsed send deadline forbids a new POST");
        assert.equal(blockedCycle.needsInspectionCount, 1);
        const blockedRow = getDecisionNotificationByDecision(store, store.listV02CDecisions(blocked)[0]!.decisionId);
        assert.equal(blockedRow?.lastErrorCode, "adapter_timeout");
        assert.equal(blockedRow.nextAttemptAt, null);
        assert.equal(simulator.recordedMessageCalls, 0, "elapsed send deadline forbids a new POST");

        // Case 1: Revoke binding AFTER auth token, BEFORE message POST
        const t1 = await seedTaskInDb({ db: dbPath, evidenceDir, projectId, key: "pa-revoke", title: "pa-revoke", scenario: "human_ambiguity", feishuDispatchPolicy: SIM_POLICY });
        const d1 = store.listV02CDecisions(t1)[0]!;
        let nowMs = Date.parse(d1.createdAt) + 5_000;
        const adapter1 = new FeishuNotificationAdapter({
          transportMode: "local_simulator",
          apiBaseUrl: baseUrl,
          env: ENV_READY,
          onAfterAuthToken: () => {
            const rev = revokeFeishuNotificationBinding(store, projectId, { expectedBindingVersion: expectedVer });
            expectedVer = rev.bindingVersion;
          },
        });
        const c1 = await new DecisionNotificationSenderWorker({
          store,
          adapter: adapter1,
          channels: ["feishu"],
          feishuDispatchPolicy: SIM_POLICY,
          now: () => nowMs,
        }).runOnce();
        assert.equal(c1.failedCount, 1);
        assert.equal(getDecisionNotificationByDecision(store, d1.decisionId)?.status, "failed");
        assert.equal(getDecisionNotificationByDecision(store, d1.decisionId)?.lastErrorCode, "feishu_binding_revoked");
        assert.equal(simulator.recordedMessageCalls, 0, "revocation during auth must prevent message POST");

        // Re-bind active for Cases 2-4
        bindActive();

        // Case 2: Local decision resolved AFTER auth token, BEFORE message POST
        const t2 = await seedTaskInDb({ db: dbPath, evidenceDir, projectId, key: "pa-resolve", title: "pa-resolve", scenario: "human_ambiguity", feishuDispatchPolicy: SIM_POLICY });
        const d2 = store.listV02CDecisions(t2)[0]!;
        nowMs = Date.parse(d2.createdAt) + 5_000;
        const adapter2 = new FeishuNotificationAdapter({
          transportMode: "local_simulator",
          apiBaseUrl: baseUrl,
          env: ENV_READY,
          onAfterAuthToken: () => {
            const orch = new V02COrchestrator(store, path.join(evidenceDir, t2));
            orch.decide({
              taskId: t2,
              decisionId: d2.decisionId,
              option: d2.recommendedOption,
              note: "auth 期间已在本地裁决",
            });
          },
        });
        const c2 = await new DecisionNotificationSenderWorker({
          store,
          adapter: adapter2,
          channels: ["feishu"],
          feishuDispatchPolicy: SIM_POLICY,
          now: () => nowMs,
        }).runOnce();
        assert.equal(c2.invalidatedCount, 1);
        assert.equal(getDecisionNotificationByDecision(store, d2.decisionId)?.status, "invalidated");
        assert.equal(simulator.recordedMessageCalls, 0, "resolved decision during auth must prevent message POST");

        // Case 3: Decision deadline expires AFTER auth token, BEFORE message POST
        const t3 = await seedTaskInDb({ db: dbPath, evidenceDir, projectId, key: "pa-expire", title: "pa-expire", scenario: "human_ambiguity", feishuDispatchPolicy: SIM_POLICY });
        const d3 = store.listV02CDecisions(t3)[0]!;
        nowMs = Date.parse(d3.createdAt) + 5_000;
        const adapter3 = new FeishuNotificationAdapter({
          transportMode: "local_simulator",
          apiBaseUrl: baseUrl,
          env: ENV_READY,
          onAfterAuthToken: () => {
            nowMs = Date.parse(d3.expiresAt) + 60_000;
          },
        });
        const c3 = await new DecisionNotificationSenderWorker({
          store,
          adapter: adapter3,
          channels: ["feishu"],
          feishuDispatchPolicy: SIM_POLICY,
          leaseDurationMs: Date.parse(d3.expiresAt) - nowMs + 120_000,
          now: () => nowMs,
        }).runOnce();
        assert.equal(c3.invalidatedCount, 1);
        assert.equal(getDecisionNotificationByDecision(store, d3.decisionId)?.status, "invalidated");
        assert.equal(simulator.recordedMessageCalls, 0, "expired deadline during auth must prevent message POST");

        // Case 4: Lease expires AFTER auth token, BEFORE message POST
        const t4 = await seedTaskInDb({ db: dbPath, evidenceDir, projectId, key: "pa-lease", title: "pa-lease", scenario: "human_ambiguity", feishuDispatchPolicy: SIM_POLICY });
        const d4 = store.listV02CDecisions(t4)[0]!;
        nowMs = Date.parse(d4.createdAt) + 5_000;
        const adapter4 = new FeishuNotificationAdapter({
          transportMode: "local_simulator",
          apiBaseUrl: baseUrl,
          env: ENV_READY,
          onAfterAuthToken: () => {
            nowMs += 20_000;
          },
        });
        const c4 = await new DecisionNotificationSenderWorker({
          store,
          adapter: adapter4,
          channels: ["feishu"],
          feishuDispatchPolicy: SIM_POLICY,
          leaseDurationMs: 5_000,
          now: () => nowMs,
        }).runOnce();
        assert.equal(c4.rejectedWritebackCount, 1);
        assert.equal(c4.attempts[0]?.writebackRejectedReason, "lease_expired");
        assert.equal(simulator.recordedMessageCalls, 0, "expired lease during auth must prevent message POST");
      } finally {
        store.close();
      }
    } finally {
      await simulator.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("revokes the binding on project removal during auth and blocks queued sends and scheduled retries", async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "soloforge-b3-removed-"));
    const dbPath = path.join(dir, "workbench.sqlite");
    const evidenceDir = path.join(dir, "tasks");
    const repo = await createGitRepo(path.join(dir, "repo"), "feishu-removal");
    const { projectId } = await registerProjectWithRoles(dbPath, repo, "Removed project");
    const store = new SqliteStateStore({ dbPath });
    const projects = new WorkbenchStore(dbPath);
    const service = new ProjectService(projects);
    try {
      const binding = saveFeishuNotificationBinding(store, {
        projectId, targetChatId: "oc_removed_chat_001", recipientIdType: "open_id",
        recipientId: "ou_removed_recipient_001", credentialRef: CRED_REF, enabled: true,
      });
      const policy = offlineDeliveryPolicy(binding);
      const seed = async (key: string) => {
        const taskId = await seedTaskInDb({
          db: dbPath, evidenceDir, projectId, key, title: key,
          scenario: "human_ambiguity", feishuDispatchPolicy: policy,
        });
        return store.listV02CDecisions(taskId)[0]!;
      };
      const retry = await seed("remove-retry");
      let now = Date.now();
      let authCalls = 0;
      let messageCalls = 0;
      t.mock.method(globalThis, "fetch", async (url: string) => {
        if (new URL(url).pathname.includes("/auth/")) {
          authCalls += 1;
          return Response.json({ code: 0, tenant_access_token: SIM_TOKEN });
        }
        messageCalls += 1;
        return Response.json({ code: 99991400 }, { status: 429, headers: { "Retry-After": "60" } });
      });
      const adapter = new FeishuNotificationAdapter({
        ...policy, env: ENV_READY, authorizeRealDelivery: true,
        onAfterAuthToken: () => {
          if (authCalls === 2) service.remove(projectId, service.get(projectId).configVersion);
        },
      });
      const worker = new DecisionNotificationSenderWorker({ store, adapter, feishuDispatchPolicy: policy, now: () => now });
      assert.equal((await worker.runOnce()).retryScheduledCount, 1);
      const inFlight = await seed("remove-auth");
      const queued = await seed("remove-queued");
      now = Date.now();
      await worker.runOnce();
      assert.equal(projects.get(projectId), null);
      assert.equal(getFeishuNotificationBinding(store, projectId)?.status, "revoked");
      now += 65_000;
      await worker.runOnce();
      assert.equal(authCalls, 2);
      assert.equal(messageCalls, 1, "only the rate-limited request before removal may reach the message API");
      for (const decision of [retry, inFlight, queued]) {
        const row = getDecisionNotificationByDecision(store, decision.decisionId)!;
        assert.equal(row.lastErrorCode, "feishu_binding_revoked");
        assert.equal(row.nextAttemptAt, null);
        assert.equal(row.deliveryReceipt, null);
        assert.equal(store.getV02CDecision(decision.decisionId)?.status, "pending");
      }
    } finally {
      projects.close();
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("enforces scoped authorized_real boundaries and prevents automatic replay of disabled/pre-authorization backlog", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04b3-scope-"));
    const dbPath = path.join(tempDir, "workbench.sqlite");
    const evidenceDir = path.join(tempDir, "tasks");
    const repoA = await createGitRepo(path.join(tempDir, "repo-a"), "scope-a");
    const repoB = await createGitRepo(path.join(tempDir, "repo-b"), "scope-b");
    try {
      const { projectId: projA, templateId } = await registerProjectWithRoles(dbPath, repoA, "Scope Project A");
      const { projectId: projB } = await registerProjectWithRoles(dbPath, repoB, "Scope Project B", templateId);

      const store = new SqliteStateStore({ dbPath });
      const bindA = saveFeishuNotificationBinding(store, {
        projectId: projA,
        targetChatId: "oc_scope_a_chat_001",
        recipientIdType: "open_id",
        recipientId: "ou_scope_a_user_001",
        credentialRef: CRED_REF,
        enabled: true,
      });
      saveFeishuNotificationBinding(store, {
        projectId: projB,
        targetChatId: "oc_scope_b_chat_002",
        recipientIdType: "open_id",
        recipientId: "ou_scope_b_user_002",
        credentialRef: CRED_REF,
        enabled: true,
      });
      store.close();

      // 1. When default disabled policy is active, active Feishu binding still auto-routes to local_outbox (zero Feishu traffic)
      const tDisabled = await seedTaskInDb({
        db: dbPath,
        evidenceDir,
        projectId: projA,
        key: "scope-disabled-default",
        title: "disabled default",
        scenario: "human_ambiguity",
      });
      // 2. Backlog created under local_simulator BEFORE authorizedAt
      const tPreAuth = await seedTaskInDb({
        db: dbPath,
        evidenceDir,
        projectId: projA,
        key: "scope-pre-auth",
        title: "pre-auth backlog",
        scenario: "human_ambiguity",
        feishuDispatchPolicy: SIM_POLICY,
      });
      // 3. Project B task (unauthorized project)
      const tUnauthProjB = await seedTaskInDb({
        db: dbPath,
        evidenceDir,
        projectId: projB,
        key: "scope-unauth-b",
        title: "unauth proj B",
        scenario: "human_ambiguity",
        feishuDispatchPolicy: SIM_POLICY,
      });

      const store2 = new SqliteStateStore({ dbPath });
      try {
        const dDisabled = store2.listV02CDecisions(tDisabled)[0]!;
        const dPreAuth = store2.listV02CDecisions(tPreAuth)[0]!;
        const dUnauthB = store2.listV02CDecisions(tUnauthProjB)[0]!;
        assert.equal(getDecisionNotificationByDecision(store2, dDisabled.decisionId)?.channel, "local_outbox");

        const authorizedAtMs = Date.parse(dUnauthB.createdAt) + 10_000;
        const authScope: FeishuRealDeliveryAuthorization = {
          projectId: projA,
          bindingId: bindA.bindingId,
          bindingVersion: bindA.bindingVersion,
          targetChatId: bindA.targetChatId,
          recipientIdType: bindA.recipientIdType,
          recipientId: bindA.recipientId,
          bindingDigest: bindA.bindingDigest,
          authorizedAt: new Date(authorizedAtMs).toISOString(),
          authorizedBy: "ops_lead",
        };
        const realPolicy: FeishuNotificationDispatchPolicy = {
          transportMode: "authorized_real",
          realDeliveryAuthorization: authScope,
        };

        // Explicit enqueue for unauthorized Project B under authorized_real is refused
        assert.throws(
          () =>
            enqueueDecisionNotification(store2, {
              decision: dUnauthB,
              channel: "feishu",
              feishuDispatchPolicy: realPolicy,
              now: () => authorizedAtMs + 1_000,
            }),
          (err: unknown) => err instanceof FeishuConfigError && err.statusCode === 403,
        );

        // Worker running under authorized_real MUST NOT send pre-auth backlog OR Project B!
        let realAdapterInvocations = 0;
        const fakeRealAdapter: DecisionNotificationAdapter = {
          adapterId: "test_scoped_real",
          deliverySource: "real",
          supportedChannels: ["feishu"],
          requiresFeishuBinding: true,
          send: async () => {
            realAdapterInvocations += 1;
            return {
              outcome: "sent",
              deliverySource: "real",
              realDeliveryVerified: false,
              externalMessageId: "om_scoped_ok_001",
              receiptTransportMode: "authorized_real",
              deliveryReceiptKind: "api_accepted",
            };
          },
        };
        const worker = new DecisionNotificationSenderWorker({
          store: store2,
          adapter: fakeRealAdapter,
          channels: ["feishu"],
          feishuDispatchPolicy: realPolicy,
          now: () => authorizedAtMs + 2_000,
        });
        const backlogCycle = await worker.runOnce();
        assert.equal(backlogCycle.sentCount, 0);
        assert.equal(realAdapterInvocations, 0, "pre-auth backlog and unauthorized project must never be dispatched");
        assert.equal(getDecisionNotificationByDecision(store2, dPreAuth.decisionId)?.status, "failed");
        assert.equal(getDecisionNotificationByDecision(store2, dUnauthB.decisionId)?.status, "failed");

        // Positive case: a fresh decision for authorized Project A created AFTER authorizedAt IS allowed
        const authScopeNow: FeishuRealDeliveryAuthorization = {
          ...authScope,
          authorizedAt: new Date(Date.now() - 60_000).toISOString(),
        };
        const liveRealPolicy: FeishuNotificationDispatchPolicy = {
          transportMode: "authorized_real",
          realDeliveryAuthorization: authScopeNow,
        };
        const config = new FeishuNotificationConfigService({
          store: store2, env: ENV_READY, transportMode: "authorized_real",
          realSendAuthorized: true, realDeliveryAuthorization: authScopeNow,
        });
        assert.equal(config.getProjectConfig(projA).preflight.realSendAuthorized, true);
        for (const other of [config.getProjectConfig(projB), config.preflightProject(projB)]) {
          assert.equal(other.policy.realSendAuthorized, false);
          assert.equal(other.preflight.realSendAuthorized, false);
          assert.equal(other.policy.authorizedScope, null);
          for (const value of [bindA.bindingId, bindA.targetChatId, bindA.recipientId, "ops_lead"]) {
            assert.equal(JSON.stringify(other).includes(value), false);
          }
        }
        const tAuthorizedA = await seedTaskInDb({
          db: dbPath,
          evidenceDir,
          projectId: projA,
          key: "scope-authorized-a",
          title: "authorized proj A",
          scenario: "human_ambiguity",
          feishuDispatchPolicy: liveRealPolicy,
        });
        const dAuthA = store2.listV02CDecisions(tAuthorizedA)[0]!;
        const nAuthA = getDecisionNotificationByDecision(store2, dAuthA.decisionId)!;
        assert.equal(nAuthA.channel, "feishu");
        assert.equal(nAuthA.targetBinding?.enqueuedTransportMode, "authorized_real");
        const liveWorker = new DecisionNotificationSenderWorker({
          store: store2,
          adapter: fakeRealAdapter,
          channels: ["feishu"],
          feishuDispatchPolicy: liveRealPolicy,
          now: () => Date.parse(dAuthA.createdAt) + 5_000,
        });
        const liveCycle = await liveWorker.runOnce();
        assert.equal(liveCycle.sentCount, 1);
        assert.equal(realAdapterInvocations, 1);
        assert.equal(getDecisionNotificationByDecision(store2, dAuthA.decisionId)?.deliveryReceipt?.kind, "api_accepted");

        const mockIdTask = await seedTaskInDb({
          db: dbPath, evidenceDir, projectId: projA, key: "real-mock-id", title: "模拟消息标识",
          scenario: "human_ambiguity", feishuDispatchPolicy: liveRealPolicy,
        });
        const mockIdCycle = await new DecisionNotificationSenderWorker({
          store: store2, feishuDispatchPolicy: liveRealPolicy,
          adapter: {
            ...fakeRealAdapter,
            send: async () => ({
              outcome: "sent", deliverySource: "real", realDeliveryVerified: false,
              externalMessageId: "mock:feishu:om_sim_001", receiptTransportMode: "authorized_real",
              deliveryReceiptKind: "api_accepted",
            }),
          },
        }).runOnce();
        const rejected = getDecisionNotificationByDecision(store2, store2.listV02CDecisions(mockIdTask)[0]!.decisionId)!;
        assert.equal(mockIdCycle.needsInspectionCount, 1);
        assert.equal(rejected.lastErrorCode, "invalid_external_message_id");
        assert.equal(rejected.deliveryReceipt, null);

        // A route cannot turn a simulated notification into an accepted external receipt.
        let calls = 0;
        const mixed: DecisionNotificationAdapter = {
          ...fakeRealAdapter, deliverySource: "mock", resolveDeliverySource: () => "real",
          send: async () => {
            calls += 1;
            return {
              outcome: "sent", deliverySource: "real", realDeliveryVerified: false,
              externalMessageId: "om_conflict_001", receiptTransportMode: "local_simulator",
              deliveryReceiptKind: "simulated_mock",
            };
          },
        };
        for (const policy of [SIM_POLICY, liveRealPolicy]) {
          const id = await seedTaskInDb({
            db: dbPath, evidenceDir, projectId: projA, key: "mixed-" + policy.transportMode,
            title: "回执来源冲突", scenario: "human_ambiguity", feishuDispatchPolicy: policy,
          });
          const result = await new DecisionNotificationSenderWorker({
            store: store2, adapter: mixed, feishuDispatchPolicy: policy,
          }).runOnce();
          const row = getDecisionNotificationByDecision(store2, store2.listV02CDecisions(id)[0]!.decisionId)!;
          const simulated = policy.transportMode === "local_simulator";
          assert.equal(calls, simulated ? 0 : 1);
          assert.equal(result.needsInspectionCount, 1);
          assert.equal(row.deliveryReceipt, null);
          assert.equal(row.lastErrorCode, simulated ? "feishu_real_delivery_unauthorized" : "delivery_receipt_mismatch");
        }
      } finally {
        store2.close();
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("prevents rerouting old notifications after binding change or revocation (before claim, mid-flight, and before retry) and enforces cross-project isolation", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04b3-reroute-"));
    const dbPath = path.join(tempDir, "workbench.sqlite");
    const evidenceDir = path.join(tempDir, "tasks");
    const repoA = await createGitRepo(path.join(tempDir, "repo-a"), "feishu-proj-a");
    const repoB = await createGitRepo(path.join(tempDir, "repo-b"), "feishu-proj-b");
    const simulator = new LocalFeishuSimulatorServer({
      expectedAppId: APP_ID,
      expectedAppSecret: APP_SECRET,
      issuedToken: SIM_TOKEN,
    });
    const baseUrl = await simulator.start();

    try {
      const { projectId: projA, templateId } = await registerProjectWithRoles(dbPath, repoA, "Project A");
      const { projectId: projB } = await registerProjectWithRoles(dbPath, repoB, "Project B", templateId);

      const store = new SqliteStateStore({ dbPath });
      try {
        saveFeishuNotificationBinding(store, {
          projectId: projA,
          targetChatId: "oc_proj_a_chat_0001",
          recipientIdType: "open_id",
          recipientId: "ou_proj_a_old_0001",
          recipientDisplayName: "旧接收人A",
          credentialRef: CRED_REF,
          enabled: true,
        });
        saveFeishuNotificationBinding(store, {
          projectId: projB,
          targetChatId: "oc_proj_b_chat_0002",
          recipientIdType: "open_id",
          recipientId: "ou_proj_b_owner_0002",
          recipientDisplayName: "项目B负责人",
          credentialRef: CRED_REF,
          enabled: true,
        });
      } finally {
        store.close();
      }

      // Enqueue 3 decisions for Project A and 1 for Project B
      const taskA1 = await seedTaskInDb({ db: dbPath, evidenceDir, projectId: projA, key: "a1-before-claim", title: "A1", scenario: "human_ambiguity", feishuDispatchPolicy: SIM_POLICY });
      const taskA2 = await seedTaskInDb({ db: dbPath, evidenceDir, projectId: projA, key: "a2-before-send", title: "A2", scenario: "human_ambiguity", feishuDispatchPolicy: SIM_POLICY });
      const taskA3 = await seedTaskInDb({ db: dbPath, evidenceDir, projectId: projA, key: "a3-before-retry", title: "A3", scenario: "human_ambiguity", feishuDispatchPolicy: SIM_POLICY });
      const taskB1 = await seedTaskInDb({ db: dbPath, evidenceDir, projectId: projB, key: "b1-isolated", title: "B1", scenario: "human_ambiguity", feishuDispatchPolicy: SIM_POLICY });

      const store2 = new SqliteStateStore({ dbPath });
      try {
        const dA1 = store2.listV02CDecisions(taskA1)[0]!;
        const dA2 = store2.listV02CDecisions(taskA2)[0]!;
        const dA3 = store2.listV02CDecisions(taskA3)[0]!;
        const dB1 = store2.listV02CDecisions(taskB1)[0]!;
        let nowMs = Date.parse(dB1.createdAt) + 5_000;

        const adapter = new FeishuNotificationAdapter({ transportMode: "local_simulator", apiBaseUrl: baseUrl, env: ENV_READY });
        // A1 is claimed under v1, hook updates binding to v2 -> pre-send check blocks adapter.send() and marks A1 failed!
        const workerWithHook = new DecisionNotificationSenderWorker({
          store: store2,
          adapter,
          channels: ["feishu"],
          feishuDispatchPolicy: SIM_POLICY,
          maxBatchSize: 1,
          retryDelayMs: 1_000,
          now: () => nowMs,
          hooks: {
            beforeAdapterSend: (notif) => {
              if (notif.decisionId === dA1.decisionId) {
                saveFeishuNotificationBinding(store2, {
                  projectId: projA,
                  targetChatId: "oc_proj_a_chat_NEW",
                  recipientIdType: "open_id",
                  recipientId: "ou_proj_a_NEW_9999",
                  recipientDisplayName: "新接收人A",
                  credentialRef: CRED_REF,
                  enabled: true,
                  expectedBindingVersion: 1,
                });
              }
            },
          },
        });
        const c1 = await workerWithHook.runOnce();
        assert.equal(c1.attempts[0]?.adapterInvoked, false);
        assert.equal(c1.attempts[0]?.preSendOutcome, "rejected_binding_mismatch");
        assert.equal(getDecisionNotificationByDecision(store2, dA1.decisionId)?.status, "failed");
        assert.equal(getDecisionNotificationByDecision(store2, dA1.decisionId)?.lastErrorCode, "feishu_binding_version_mismatch");

        // A2 & A3 were pinned to Project A v1 -> rejected at claim; B1 delivered ONLY to Project B
        simulator.enqueueBehavior({ mode: "ok", messageId: "om_sim_proj_b_only" });
        const worker2 = new DecisionNotificationSenderWorker({
          store: store2,
          adapter,
          channels: ["feishu"],
          feishuDispatchPolicy: SIM_POLICY,
          maxBatchSize: 10,
          now: () => nowMs + 1_000,
        });
        const c2 = await worker2.runOnce();
        assert.equal(c2.sentCount, 1);
        assert.equal(getDecisionNotificationByDecision(store2, dA2.decisionId)?.status, "failed");
        assert.equal(getDecisionNotificationByDecision(store2, dA2.decisionId)?.lastErrorCode, "feishu_binding_version_mismatch");
        assert.equal(getDecisionNotificationByDecision(store2, dA3.decisionId)?.status, "failed");
        assert.equal(getDecisionNotificationByDecision(store2, dB1.decisionId)?.status, "sent");

        assert.equal(simulator.recordedMessages.length, 1);
        assert.equal(simulator.recordedMessages[0]?.receiveId, "oc_proj_b_chat_0002");
        assert.ok(simulator.recordedMessages[0]?.text.includes('<at user_id="ou_proj_b_owner_0002">'));

        // Case 2: Revoke binding between retry attempt 1 and retry attempt 2
        const taskA4 = await seedTaskInDb({ db: dbPath, evidenceDir, projectId: projA, key: "a4-revoke-retry", title: "A4", scenario: "human_ambiguity", feishuDispatchPolicy: SIM_POLICY });
        const dA4 = store2.listV02CDecisions(taskA4)[0]!;
        nowMs = Date.parse(dA4.createdAt) + 5_000;
        simulator.enqueueBehavior({ mode: "rate_limit_429" });
        const retryWorker = new DecisionNotificationSenderWorker({
          store: store2,
          adapter,
          channels: ["feishu"],
          feishuDispatchPolicy: SIM_POLICY,
          retryDelayMs: 1_000,
          now: () => nowMs,
        });
        const cRetry1 = await retryWorker.runOnce();
        assert.equal(cRetry1.retryScheduledCount, 1);
        revokeFeishuNotificationBinding(store2, projA, { expectedBindingVersion: 2 });
        nowMs += 5_000;
        const cRetry2 = await retryWorker.runOnce();
        assert.equal(cRetry2.claimedCount, 0);
        const afterRevoke = getDecisionNotificationByDecision(store2, dA4.decisionId)!;
        assert.equal(afterRevoke.status, "failed");
        assert.equal(afterRevoke.lastErrorCode, "feishu_binding_revoked");
        assert.equal(simulator.recordedMessages.length, 1, "revoked notification must never be retried");
      } finally {
        store2.close();
      }
    } finally {
      await simulator.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("validates route-aware deliverySource in mixed CompositeNotificationAdapter while blocking spoofed real claims from mock routes", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04b3-composite-"));
    const dbPath = path.join(tempDir, "workbench.sqlite");
    const evidenceDir = path.join(tempDir, "tasks");
    const repoDir = await createGitRepo(path.join(tempDir, "repo"), "feishu-composite");
    try {
      const { projectId } = await registerProjectWithRoles(dbPath, repoDir, "Composite Repo");
      // Seed local_outbox task (no Feishu binding)
      const tLocalOk = await seedTaskInDb({ db: dbPath, evidenceDir, projectId, key: "comp-local-ok", title: "local ok", scenario: "human_ambiguity" });
      const tLocalSpoof = await seedTaskInDb({ db: dbPath, evidenceDir, projectId, key: "comp-local-spoof", title: "local spoof", scenario: "human_ambiguity" });

      const store = new SqliteStateStore({ dbPath });
      try {
        const dLocalOk = store.listV02CDecisions(tLocalOk)[0]!;
        const dLocalSpoof = store.listV02CDecisions(tLocalSpoof)[0]!;
        const nowMs = Date.parse(dLocalSpoof.createdAt) + 5_000;

        const realFeishuStub: DecisionNotificationAdapter = {
          adapterId: "real_feishu_stub",
          deliverySource: "real",
          supportedChannels: ["feishu"],
          requiresFeishuBinding: true,
          send: async () => ({
            outcome: "sent",
            deliverySource: "real",
            realDeliveryVerified: false,
            externalMessageId: "om_real_stub_1",
            receiptTransportMode: "authorized_real",
            deliveryReceiptKind: "api_accepted",
          }),
        };

        // Mixed composite: local_outbox (mock) + feishu (real)
        const composite = new CompositeNotificationAdapter({
          adapterId: "mixed_router",
          routes: {
            local_outbox: new LocalMockNotificationAdapter({ recordHistory: false }),
            feishu: realFeishuStub,
          },
        });
        assert.equal(composite.deliverySource, "real");
        assert.equal(composite.resolveDeliverySource("local_outbox"), "mock");
        assert.equal(composite.resolveDeliverySource("feishu"), "real");

        // Consume first local_outbox row -> must succeed as simulated_mock, NOT fail source mismatch!
        const w1 = new DecisionNotificationSenderWorker({
          store,
          adapter: composite,
          maxBatchSize: 1,
          now: () => nowMs,
        });
        const r1 = await w1.runOnce();
        assert.equal(r1.sentCount, 1);
        const nOk = getDecisionNotificationByDecision(store, dLocalOk.decisionId)!;
        assert.equal(nOk.status, "sent");
        assert.equal(nOk.deliveryReceipt?.kind, "simulated_mock");

        // Spoofed mock adapter claiming deliverySource='real' on local_outbox -> still rejected!
        const spoofingLocalRoute: DecisionNotificationAdapter = {
          adapterId: "spoofing_local_mock",
          deliverySource: "mock",
          supportedChannels: ["local_outbox"],
          send: async () => ({
            outcome: "sent",
            deliverySource: "real",
            realDeliveryVerified: true,
            externalMessageId: "om_spoofed_local",
          }),
        };
        const compositeSpoof = new CompositeNotificationAdapter({
          adapterId: "mixed_spoof_router",
          routes: {
            local_outbox: spoofingLocalRoute,
            feishu: realFeishuStub,
          },
        });
        const w2 = new DecisionNotificationSenderWorker({
          store,
          adapter: compositeSpoof,
          maxBatchSize: 1,
          now: () => nowMs,
        });
        const r2 = await w2.runOnce();
        assert.equal(r2.needsInspectionCount, 1);
        const nSpoof = getDecisionNotificationByDecision(store, dLocalSpoof.decisionId)!;
        assert.equal(nSpoof.status, "needs_inspection");
        assert.equal(nSpoof.lastErrorCode, "mock_real_delivery_claim_rejected");
      } finally {
        store.close();
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("enforces single-row concurrent at-most-once delivery, HTTP arrival confirmation with audit event and no remote approval, and never blocks local adjudication", async (t) => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04b3-conc-"));
    const dbPath = path.join(tempDir, "workbench.sqlite");
    const evidenceDir = path.join(tempDir, "tasks");
    const webDistDir = path.join(tempDir, "web-dist");
    await mkdir(webDistDir, { recursive: true });
    await writeFile(path.join(webDistDir, "index.html"), "<!doctype html><html><body>ok</body></html>");
    const repoDir = await createGitRepo(path.join(tempDir, "repo"), "feishu-conc-repo");
    const simulator = new LocalFeishuSimulatorServer({
      expectedAppId: APP_ID,
      expectedAppSecret: APP_SECRET,
      issuedToken: SIM_TOKEN,
      defaultBehavior: { mode: "ok", delayMs: 40 },
    });
    const baseUrl = await simulator.start();

    try {
      const { projectId } = await registerProjectWithRoles(dbPath, repoDir, "Feishu Conc Repo");
      const store = new SqliteStateStore({ dbPath });
      const binding = saveFeishuNotificationBinding(store, {
        projectId,
        targetChatId: "oc_conc_chat_0001",
        recipientIdType: "open_id",
        recipientId: "ou_conc_user_0001",
        credentialRef: CRED_REF,
        enabled: true,
      });
      store.close();

      // 1. Seed ONLY tConc first so both concurrent workers truly race on the exact same single pending row!
      const tConc = await seedTaskInDb({
        db: dbPath,
        evidenceDir,
        projectId,
        key: "conc-race",
        title: "并发竞争",
        scenario: "human_ambiguity",
        feishuDispatchPolicy: SIM_POLICY,
      });

      const storeA = new SqliteStateStore({ dbPath });
      const storeB = new SqliteStateStore({ dbPath });
      try {
        const adapterA = new FeishuNotificationAdapter({ transportMode: "local_simulator", apiBaseUrl: baseUrl, env: ENV_READY });
        const adapterB = new FeishuNotificationAdapter({ transportMode: "local_simulator", apiBaseUrl: baseUrl, env: ENV_READY });
        const dConc = storeA.listV02CDecisions(tConc)[0]!;
        const nowMs = Date.parse(dConc.createdAt) + 5_000;
        const wA = new DecisionNotificationSenderWorker({
          store: storeA,
          adapter: adapterA,
          channels: ["feishu"],
          feishuDispatchPolicy: SIM_POLICY,
          workerId: "worker-a",
          maxBatchSize: 1,
          now: () => nowMs,
        });
        const wB = new DecisionNotificationSenderWorker({
          store: storeB,
          adapter: adapterB,
          channels: ["feishu"],
          feishuDispatchPolicy: SIM_POLICY,
          workerId: "worker-b",
          maxBatchSize: 1,
          now: () => nowMs,
        });
        const [rA, rB] = await Promise.all([wA.runOnce(), wB.runOnce()]);
        assert.equal(rA.claimedCount + rB.claimedCount, 1, "only one worker may claim the single pending notification");
        assert.equal(rA.sentCount + rB.sentCount, 1);
        assert.equal(simulator.recordedMessages.length, 1, "simulator must receive exactly 1 message under concurrent workers");
        assert.equal(getDecisionNotificationByDecision(storeA, dConc.decisionId)?.status, "sent");
      } finally {
        storeA.close();
        storeB.close();
      }

      // Exercise the real adapter's authorization and receipt path with an in-memory HTTP transport.
      const policy = offlineDeliveryPolicy(binding);
      const tApi = await seedTaskInDb({
        db: dbPath, evidenceDir, projectId, key: "api-receipt", title: "回执区分",
        scenario: "human_ambiguity", feishuDispatchPolicy: policy,
      });
      const tFailLocal = await seedTaskInDb({ db: dbPath, evidenceDir, projectId, key: "fail-local-ok", title: "失败不阻断裁决", scenario: "human_ambiguity", feishuDispatchPolicy: policy });

      const storeC = new SqliteStateStore({ dbPath });
      let expectedDigest = "";
      let dApiId = "";
      try {
        const dApi = storeC.listV02CDecisions(tApi)[0]!;
        const dFail = storeC.listV02CDecisions(tFailLocal)[0]!;
        dApiId = dApi.decisionId;
        const nowMs = Date.parse(dFail.createdAt) + 5_000;
        await acceptOfflineDelivery(t, storeC, policy, ENV_READY);
        const nApi = getDecisionNotificationByDecision(storeC, dApi.decisionId)!;
        assert.equal(nApi.deliveryReceipt?.kind, "api_accepted");
        expectedDigest = nApi.deliveryReceipt.receiptDigest;

        // Spoof check on dFail -> needs_inspection (unverified_real_delivery_claim_rejected)
        const realAdapterSpoof: DecisionNotificationAdapter = {
          adapterId: "test_real_spoof",
          deliverySource: "real",
          supportedChannels: ["feishu"],
          requiresFeishuBinding: true,
          send: async () => ({
            outcome: "sent",
            deliverySource: "real",
            realDeliveryVerified: true,
            externalMessageId: "om_real_spoof_001",
          }),
        };
        const spoofCycle = await new DecisionNotificationSenderWorker({
          store: storeC,
          adapter: realAdapterSpoof,
          channels: ["feishu"],
          feishuDispatchPolicy: policy,
          now: () => nowMs,
        }).runOnce();
        assert.equal(spoofCycle.needsInspectionCount, 1);
        assert.equal(getDecisionNotificationByDecision(storeC, dFail.decisionId)?.status, "needs_inspection");
        assert.equal(getDecisionNotificationByDecision(storeC, dFail.decisionId)?.lastErrorCode, "unverified_real_delivery_claim_rejected");
      } finally {
        storeC.close();
      }

      // Start workbench server and test HTTP POST /api/tasks/:taskId/decisions/:decisionId/notification/confirm-delivery
      const handle = await startWorkbenchServer({
        port: 0,
        dbPath,
        evidenceBaseDir: evidenceDir,
        webDistDir,
        quiet: true,
        notifications: { feishu: { transportMode: "local_simulator", apiBaseUrl: baseUrl, env: ENV_READY } },
      });
      try {
        const boot = await fetch(`${handle.url}/api/session/bootstrap`);
        assert.equal(boot.status, 200);
        const cookie = (boot.headers.get("set-cookie") ?? "").split(";")[0]!;
        const writeHeaders = {
          Cookie: cookie,
          Origin: handle.url,
          "Sec-Fetch-Site": "same-origin",
          "Content-Type": "application/json",
        };

        const reviewStore = new SqliteStateStore({ dbPath });
        const reviewSvc = new WorkbenchReviewService({ stateStore: reviewStore, taskService: handle.tasks });
        try {
          const dConc = reviewStore.listV02CDecisions(tConc)[0]!;
          const nConc = getDecisionNotificationByDecision(reviewStore, dConc.decisionId)!;

          // Confirm-delivery on simulated_mock rejected with 409
          const simReject = await fetch(
            `${handle.url}/api/tasks/${tConc}/decisions/${dConc.decisionId}/notification/confirm-delivery`,
            {
              method: "POST",
              headers: writeHeaders,
              body: JSON.stringify({
                expectedReceiptDigest: nConc.deliveryReceipt!.receiptDigest,
                verifiedBy: "ops_owner",
              }),
            },
          );
          assert.equal(simReject.status, 409);

          // Confirm-delivery with remote-approval field rejected with 400
          const remoteApproveReject = await fetch(
            `${handle.url}/api/tasks/${tApi}/decisions/${dApiId}/notification/confirm-delivery`,
            {
              method: "POST",
              headers: writeHeaders,
              body: JSON.stringify({
                expectedReceiptDigest: expectedDigest,
                verifiedBy: "ops_owner",
                option: "approve",
              }),
            },
          );
          assert.equal(remoteApproveReject.status, 400);

          const wrongTask = await fetch(
            `${handle.url}/api/tasks/${tConc}/decisions/${dApiId}/notification/confirm-delivery`,
            { method: "POST", headers: writeHeaders, body: JSON.stringify({
              expectedReceiptDigest: expectedDigest, verifiedBy: "owner_local_confirm",
            }) },
          );
          assert.equal(wrongTask.status, 404);

          // Confirm-delivery with wrong receiptDigest rejected with 409
          const badDigestReject = await fetch(
            `${handle.url}/api/tasks/${tApi}/decisions/${dApiId}/notification/confirm-delivery`,
            {
              method: "POST",
              headers: writeHeaders,
              body: JSON.stringify({
                expectedReceiptDigest: "0".repeat(64),
                verifiedBy: "ops_owner",
              }),
            },
          );
          assert.equal(badDigestReject.status, 409);
          assert.equal(getDecisionNotificationByDecision(reviewStore, dApiId)?.deliveryReceipt?.kind, "api_accepted");
          assert.equal(reviewStore.listEvents(tApi).some(ev => ev.eventType === "notification_delivery_confirmed"), false);

          // Valid HTTP confirm-delivery -> 200, real_verified, audit event recorded, decision STILL pending!
          const okRes = await fetch(
            `${handle.url}/api/tasks/${tApi}/decisions/${dApiId}/notification/confirm-delivery`,
            {
              method: "POST",
              headers: writeHeaders,
              body: JSON.stringify({
                expectedReceiptDigest: expectedDigest,
                verifiedBy: "owner_local_confirm",
                note: "群内确认收到提醒",
              }),
            },
          );
          assert.equal(okRes.status, 200);
          const okBody = (await okRes.json()) as Record<string, unknown>;
          assert.equal(okBody["confirmed"], true);
          assert.equal(okBody["idempotent"], false);
          assert.equal(okBody["decisionStatus"], "pending", "confirming arrival must never resolve local decision");
          assert.equal(okBody["remoteApprovalAllowed"], false);
          assert.equal(typeof okBody["auditEventSeq"], "number");

          // Idempotent repeat -> 200 idempotent: true
          const replayRes = await fetch(
            `${handle.url}/api/tasks/${tApi}/decisions/${dApiId}/notification/confirm-delivery`,
            {
              method: "POST",
              headers: writeHeaders,
              body: JSON.stringify({
                expectedReceiptDigest: expectedDigest,
                verifiedBy: "owner_local_confirm",
              }),
            },
          );
          assert.equal(replayRes.status, 200);
          const replayBody = (await replayRes.json()) as Record<string, unknown>;
          assert.equal(replayBody["idempotent"], true);
          assert.equal(replayBody["auditEventSeq"], okBody["auditEventSeq"]);
          assert.equal(okBody["taskId"], tApi);
          assert.equal(okBody["decisionId"], dApiId);
          assert.equal(okBody["notificationId"], getDecisionNotificationByDecision(reviewStore, dApiId)?.notificationId);

          const conflictingReplay = await fetch(
            `${handle.url}/api/tasks/${tApi}/decisions/${dApiId}/notification/confirm-delivery`,
            { method: "POST", headers: writeHeaders, body: JSON.stringify({
              expectedReceiptDigest: expectedDigest, verifiedBy: "another_owner",
            }) },
          );
          assert.equal(conflictingReplay.status, 409);

          // Review shows real_verified + notification_delivery_confirmed audit event + decision still pending
          const revVerified = reviewSvc.getReview(tApi);
          assert.equal(revVerified.timeline.decisions[0]?.status, "pending");
          assert.equal(revVerified.timeline.decisions[0]?.notification.deliveryMode, "real_verified");
          assert.equal(revVerified.timeline.decisions[0]?.notification.realDeliveryVerified, true);
          assert.equal(revVerified.timeline.decisions[0]?.notification.deliveryReceipt?.kind, "real_verified");
          assert.equal(revVerified.timeline.decisions[0]?.notification.deliveryReceipt?.verifiedBy, "owner_local_confirm");
          assert.equal(
            revVerified.timeline.events.filter((ev) => ev.eventType === "notification_delivery_confirmed").length,
            1, "replaying confirmation must not duplicate its audit event",
          );

          // Local adjudication on tFailLocal (needs_inspection) MUST STILL SUCCEED!
          const dFail = reviewStore.listV02CDecisions(tFailLocal)[0]!;
          const orchestrator = new V02COrchestrator(reviewStore, path.join(evidenceDir, tFailLocal));
          const decideRes = orchestrator.decide({
            taskId: tFailLocal,
            decisionId: dFail.decisionId,
            option: dFail.recommendedOption,
            note: "飞书通知待核查时本地裁决仍正常完成",
          });
          assert.equal(decideRes.accepted, true);
        } finally {
          reviewStore.close();
        }
      } finally {
        await handle.close();
      }
    } finally {
      await simulator.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
