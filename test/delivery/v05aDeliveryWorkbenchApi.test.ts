import assert from "node:assert/strict";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TaskView } from "../../shared/contracts/task.js";
import type { TaskReviewBundle } from "../../shared/contracts/review.js";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type {
  DeliveryExecuteResponse, DeliveryPreviewView, DeliveryReconcileResponse,
} from "../../shared/contracts/delivery.js";
import { LocalMockNotificationAdapter } from "../../src/notifications/index.js";
import { startWorkbenchServer } from "../../src/workbench/server.js";
import { validWorkbenchResponse } from "../../web/src/workbenchResponses.js";
import { seedTaskInDb } from "../helpers/seedTask.js";
import {
  captureRepoState, createV05ATestWorkspace, listBareRemoteBranches, seedSupervisedDeliveryTask,
} from "../helpers/v05aDeliveryFixture.js";

const TEST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..");
const WEB_DIST_DIR = path.join(REPO_ROOT, "web", "dist");

async function bootstrapSession(baseUrl: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/session/bootstrap`);
  assert.equal(res.status, 200);
  const cookie = res.headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie, "Expected session cookie from /api/session/bootstrap");
  return cookie;
}

async function apiJson(
  baseUrl: string,
  pathname: string,
  options?: {
    readonly method?: string;
    readonly cookie?: string;
    readonly origin?: string;
    readonly idempotencyKey?: string;
    readonly body?: unknown;
  },
): Promise<{ readonly status: number; readonly json: Record<string, unknown> }> {
  const method = options?.method ?? "GET";
  const headers: Record<string, string> = {};
  if (options?.cookie) headers["Cookie"] = options.cookie;
  if (method !== "GET" && method !== "HEAD") {
    headers["Origin"] = options?.origin ?? baseUrl;
    headers["Content-Type"] = "application/json";
  }
  if (options?.idempotencyKey) headers["Idempotency-Key"] = options.idempotencyKey;
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    ...(options?.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json };
}

describe("V05-A Workbench Delivery HTTP API", () => {
  it("enforces session, origin, schema allowlist, idempotency, offline prohibition, and full execute lifecycle", async () => {
    const ws = await createV05ATestWorkspace({ withDirtyUserRepo: true });
    const server = await startWorkbenchServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ws.dbPath,
      evidenceBaseDir: ws.evidenceBaseDir,
      webDistDir: WEB_DIST_DIR,
      quiet: true,
      notifications: { adapter: new LocalMockNotificationAdapter({ recordHistory: false }) },
      delivery: {
        mode: "local_bare_test_remote",
        allowedBareRemoteRoot: ws.rootDir,
      },
    });
    try {
      const seeded = await seedSupervisedDeliveryTask(ws, { key: "v05a-api-main" });
      const offlineId = await seedTaskInDb("V05A API 离线禁止测试", {
        db: ws.dbPath,
        evidenceDir: ws.evidenceBaseDir,
        projectId: ws.projectId,
        key: "v05a-api-offline",
        title: "API 离线演练任务",
        scenario: "normal",
      });
      const repoBefore = captureRepoState(ws.userRepoDir);

      // 1. Missing session cookie -> 401.
      const noAuth = await apiJson(server.url, `/api/tasks/${seeded.taskId}/delivery`);
      assert.equal(noAuth.status, 401);

      const cookie = await bootstrapSession(server.url);

      // 2. Wrong Origin on write -> 403.
      const badOrigin = await apiJson(server.url, `/api/tasks/${seeded.taskId}/delivery/preview`, {
        method: "POST",
        cookie,
        origin: "http://evil.invalid:9999",
        body: {},
      });
      assert.equal(badOrigin.status, 403);

      // 3. Unknown body key -> 400.
      const extraField = await apiJson(server.url, `/api/tasks/${seeded.taskId}/delivery/preview`, {
        method: "POST",
        cookie,
        body: { forcePush: true },
      });
      assert.equal(extraField.status, 400);

      // 4. GET /api/tasks/:taskId/delivery -> 200, valid frontend contract, zero side effects.
      const getRes = await apiJson(server.url, `/api/tasks/${seeded.taskId}/delivery`, { cookie });
      assert.equal(getRes.status, 200);
      assert.equal(validWorkbenchResponse(`/api/tasks/${seeded.taskId}/delivery`, "GET", getRes.json), true);
      const initial = getRes.json["delivery"] as DeliveryPreviewView;
      assert.equal(initial.sideEffectsPerformed, false);
      assert.equal(initial.canDeliver, true);
      assert.equal(initial.realDeliveryAuthorized, true);
      assert.equal(listBareRemoteBranches(ws.bareRemoteDir).size, 1);

      // 5. Missing humanConfirmed or Idempotency-Key -> 400.
      const noConfirm = await apiJson(server.url, `/api/tasks/${seeded.taskId}/delivery/execute`, {
        method: "POST",
        cookie,
        idempotencyKey: "api-idem-no-confirm",
        body: { humanConfirmed: false },
      });
      assert.equal(noConfirm.status, 400);
      const noIdem = await apiJson(server.url, `/api/tasks/${seeded.taskId}/delivery/execute`, {
        method: "POST",
        cookie,
        body: {
          humanConfirmed: true,
          expectedSnapshotDigest: initial.snapshotDigest,
          expectedRequirementVersion: initial.candidate.requirementVersion,
          expectedCandidateId: initial.candidate.candidateId,
          expectedCandidateDigest: initial.candidate.candidateDigest,
          expectedCandidateTreeSha: initial.candidate.candidateTreeSha,
          expectedEvidenceFingerprint: initial.candidate.evidenceFingerprint,
          expectedBaselineSha: initial.repository.baselineSha,
          expectedRemoteName: initial.repository.remoteName,
          expectedRemoteFingerprint: initial.repository.remoteFingerprint,
          targetBranch: initial.target.targetBranch,
          commitMessage: initial.commit.commitMessage,
        },
      });
      assert.equal(noIdem.status, 400);

      // 6. Offline drill task cannot execute via API -> 403.
      const offlineGet = await apiJson(server.url, `/api/tasks/${offlineId}/delivery`, { cookie });
      assert.equal(offlineGet.status, 200);
      assert.equal(validWorkbenchResponse(`/api/tasks/${offlineId}/delivery`, "GET", offlineGet.json), true);
      const offlinePreview = offlineGet.json["delivery"] as DeliveryPreviewView;
      assert.equal(offlinePreview.realDeliveryAuthorized, false);
      assert.equal(offlinePreview.canDeliver, false);
      const offlineExec = await apiJson(server.url, `/api/tasks/${offlineId}/delivery/execute`, {
        method: "POST",
        cookie,
        idempotencyKey: "api-idem-offline",
        body: {
          humanConfirmed: true,
          expectedSnapshotDigest: offlinePreview.snapshotDigest,
          expectedRequirementVersion: 1,
          expectedCandidateId: offlinePreview.candidate.candidateId ?? "none",
          expectedCandidateDigest: offlinePreview.candidate.candidateDigest ?? "none",
          expectedCandidateTreeSha: offlinePreview.candidate.candidateTreeSha ?? "0".repeat(40),
          expectedEvidenceFingerprint: offlinePreview.candidate.evidenceFingerprint ?? "0".repeat(64),
          expectedBaselineSha: offlinePreview.repository.baselineSha ?? ws.baselineSha,
          expectedRemoteName: "origin",
          expectedRemoteFingerprint: offlinePreview.repository.remoteFingerprint ?? "0".repeat(64),
          targetBranch: "soloforge/offline-api",
          commitMessage: "feat: 尝试通过 API 交付离线演练",
        },
      });
      assert.equal(offlineExec.status, 403);

      // 7. POST /preview with custom branch & Chinese commit message, then execute + idempotent replay.
      const customBranch = "soloforge/api-v05a-custom";
      const customMessage = "feat: 通过工作台接口人工确认并交付问候函数";
      const previewRes = await apiJson(server.url, `/api/tasks/${seeded.taskId}/delivery/preview`, {
        method: "POST",
        cookie,
        body: { targetBranch: customBranch, commitMessage: customMessage },
      });
      assert.equal(previewRes.status, 200);
      assert.equal(validWorkbenchResponse(`/api/tasks/${seeded.taskId}/delivery/preview`, "POST", previewRes.json), true);
      const preview = previewRes.json["delivery"] as DeliveryPreviewView;
      assert.equal(preview.canDeliver, true);
      assert.equal(listBareRemoteBranches(ws.bareRemoteDir).size, 1);

      const executeBody = {
        humanConfirmed: true,
        expectedSnapshotDigest: preview.snapshotDigest,
        expectedRequirementVersion: preview.candidate.requirementVersion,
        expectedCandidateId: preview.candidate.candidateId,
        expectedCandidateDigest: preview.candidate.candidateDigest,
        expectedCandidateTreeSha: preview.candidate.candidateTreeSha,
        expectedEvidenceFingerprint: preview.candidate.evidenceFingerprint,
        expectedBaselineSha: preview.repository.baselineSha,
        expectedRemoteName: preview.repository.remoteName,
        expectedRemoteFingerprint: preview.repository.remoteFingerprint,
        targetBranch: preview.target.targetBranch,
        commitMessage: preview.commit.commitMessage,
      };
      const execRes = await apiJson(server.url, `/api/tasks/${seeded.taskId}/delivery/execute`, {
        method: "POST",
        cookie,
        idempotencyKey: "api-idem-deliver-1",
        body: executeBody,
      });
      assert.equal(execRes.status, 200);
      assert.equal(validWorkbenchResponse(`/api/tasks/${seeded.taskId}/delivery/execute`, "POST", execRes.json), true);
      const execData = execRes.json as unknown as DeliveryExecuteResponse;
      assert.equal(execData.idempotentReplay, false);
      assert.equal(execData.delivery.status, "pushed");
      assert.equal(listBareRemoteBranches(ws.bareRemoteDir).get(`refs/heads/${customBranch}`), execData.delivery.commitSha);

      // Replay with same key returns idempotentReplay: true.
      const replayRes = await apiJson(server.url, `/api/tasks/${seeded.taskId}/delivery/execute`, {
        method: "POST",
        cookie,
        idempotencyKey: "api-idem-deliver-1",
        body: executeBody,
      });
      assert.equal(replayRes.status, 200);
      assert.equal((replayRes.json as unknown as DeliveryExecuteResponse).idempotentReplay, true);
      assert.equal((replayRes.json as unknown as DeliveryExecuteResponse).delivery.commitSha, execData.delivery.commitSha);

      // Task & review endpoints remain valid against frontend runtime validators after delivery completion.
      const taskAfter = await apiJson(server.url, `/api/tasks/${seeded.taskId}`, { cookie });
      assert.equal(taskAfter.status, 200);
      assert.equal(validWorkbenchResponse(`/api/tasks/${seeded.taskId}`, "GET", taskAfter.json), true);
      const reviewAfter = await apiJson(server.url, `/api/tasks/${seeded.taskId}/review`, { cookie });
      assert.equal(reviewAfter.status, 200);
      assert.equal(validWorkbenchResponse(`/api/tasks/${seeded.taskId}/review`, "GET", reviewAfter.json), true);
      const taskPath = `/api/tasks/${seeded.taskId}`;
      const checkAuthorization = async (expected: boolean) => {
        const task = (await apiJson(server.url, taskPath, { cookie })).json["task"] as TaskView;
        const review = (await apiJson(server.url, taskPath + "/review", { cookie })).json["review"] as TaskReviewBundle;
        const preview = (await apiJson(server.url, taskPath + "/delivery", { cookie })).json["delivery"] as DeliveryPreviewView;
        for (const view of [task, review.task]) {
          assert.equal(view.status, "completed");
          assert.equal(view.result.realDeliveryAuthorized, expected);
          assert.equal(view.result.simulated, false);
          if (!expected) assert.equal(view.result.diagnostic?.code, "delivery_record_corrupted");
        }
        assert.equal(review.deliverySummary.realDeliveryAuthorized, expected);
        assert.equal(preview.realDeliveryAuthorized, expected);
        assert.equal(preview.canDeliver, false);
        if (!expected) assert.match(review.deliverySummary.authorizationBasis, /人工核查/);
        assert.equal(listBareRemoteBranches(ws.bareRemoteDir).get(`refs/heads/${customBranch}`), execData.delivery.commitSha);
      };
      const db = new DatabaseSync(ws.dbPath);
      try {
        assert.ok(execData.delivery.commitSha);
        await checkAuthorization(true);
        for (const field of ["commit_sha", "remote_head_sha"]) {
          const change = db.prepare(`UPDATE git_deliveries SET ${field} = ? WHERE task_id = ? AND status = 'pushed'`);
          assert.equal(change.run(ws.baselineSha, seeded.taskId).changes, 1);
          await checkAuthorization(false);
          assert.equal(change.run(execData.delivery.commitSha, seeded.taskId).changes, 1);
        }
        await checkAuthorization(true);
      } finally {
        db.close();
      }
      assert.deepEqual(captureRepoState(ws.userRepoDir), repoBefore);
    } finally {
      await server.close();
      await ws.cleanup();
    }
  });

  it("reconciles interrupted delivery after server restart and retries the exact same commit via HTTP API", async () => {
    const ws = await createV05ATestWorkspace();
    const seeded = await seedSupervisedDeliveryTask(ws, { key: "v05a-api-restart" });
    // First server instance crashes right after commit & bundle are persisted.
    const server1 = await startWorkbenchServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ws.dbPath,
      evidenceBaseDir: ws.evidenceBaseDir,
      webDistDir: WEB_DIST_DIR,
      quiet: true,
      notifications: { adapter: new LocalMockNotificationAdapter({ recordHistory: false }) },
      delivery: {
        mode: "local_bare_test_remote",
        allowedBareRemoteRoot: ws.rootDir,
        testHooks: {
          afterCommitPersisted: () => {
            throw new Error("Injected crash after commit");
          },
        },
      },
    });
    let deliveryId: string;
    let originalCommitSha: string;
    let remoteFingerprint: string;
    let targetBranch: string;
    try {
      const cookie1 = await bootstrapSession(server1.url);
      const getRes = await apiJson(server1.url, `/api/tasks/${seeded.taskId}/delivery`, { cookie: cookie1 });
      const preview = getRes.json["delivery"] as DeliveryPreviewView;
      const crashRes = await apiJson(server1.url, `/api/tasks/${seeded.taskId}/delivery/execute`, {
        method: "POST",
        cookie: cookie1,
        idempotencyKey: "api-crash-restart-1",
        body: {
          humanConfirmed: true,
          expectedSnapshotDigest: preview.snapshotDigest,
          expectedRequirementVersion: preview.candidate.requirementVersion,
          expectedCandidateId: preview.candidate.candidateId,
          expectedCandidateDigest: preview.candidate.candidateDigest,
          expectedCandidateTreeSha: preview.candidate.candidateTreeSha,
          expectedEvidenceFingerprint: preview.candidate.evidenceFingerprint,
          expectedBaselineSha: preview.repository.baselineSha,
          expectedRemoteName: preview.repository.remoteName,
          expectedRemoteFingerprint: preview.repository.remoteFingerprint,
          targetBranch: preview.target.targetBranch,
          commitMessage: preview.commit.commitMessage,
        },
      });
      assert.equal(crashRes.status, 500);
      const afterCrash = await apiJson(server1.url, `/api/tasks/${seeded.taskId}/delivery`, { cookie: cookie1 });
      const active = (afterCrash.json["delivery"] as DeliveryPreviewView).activeDelivery!;
      assert.ok(active.commitSha);
      deliveryId = active.deliveryId;
      originalCommitSha = active.commitSha!;
      remoteFingerprint = active.remoteFingerprint;
      targetBranch = active.targetBranch;
    } finally {
      await server1.close();
    }

    // Second server instance restarts on same SQLite DB -> startup reconciliation marks needs_inspection.
    const server2 = await startWorkbenchServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ws.dbPath,
      evidenceBaseDir: ws.evidenceBaseDir,
      webDistDir: WEB_DIST_DIR,
      quiet: true,
      notifications: { adapter: new LocalMockNotificationAdapter({ recordHistory: false }) },
      delivery: {
        mode: "local_bare_test_remote",
        allowedBareRemoteRoot: ws.rootDir,
      },
    });
    try {
      const cookie2 = await bootstrapSession(server2.url);
      const recRes = await apiJson(server2.url, `/api/tasks/${seeded.taskId}/delivery/reconcile`, {
        method: "POST",
        cookie: cookie2,
        body: {},
      });
      assert.equal(recRes.status, 200);
      assert.equal(validWorkbenchResponse(`/api/tasks/${seeded.taskId}/delivery/reconcile`, "POST", recRes.json), true);
      const recData = recRes.json as unknown as DeliveryReconcileResponse;
      assert.equal(recData.outcome, "remote_absent_retryable");
      assert.equal(recData.delivery?.canRetrySameCommit, true);
      assert.ok(recData.delivery?.retryToken);

      const retryRes = await apiJson(server2.url, `/api/tasks/${seeded.taskId}/delivery/retry-push`, {
        method: "POST",
        cookie: cookie2,
        idempotencyKey: "api-retry-same-commit-1",
        body: {
          humanConfirmed: true,
          deliveryId,
          expectedCommitSha: originalCommitSha,
          expectedRemoteFingerprint: remoteFingerprint,
          expectedTargetBranch: targetBranch,
          expectedRetryToken: recData.delivery!.retryToken!,
        },
      });
      assert.equal(retryRes.status, 200);
      assert.equal(validWorkbenchResponse(`/api/tasks/${seeded.taskId}/delivery/retry-push`, "POST", retryRes.json), true);
      const retryData = retryRes.json as unknown as DeliveryExecuteResponse;
      assert.equal(retryData.delivery.status, "pushed");
      assert.equal(retryData.delivery.commitSha, originalCommitSha);
      assert.equal(listBareRemoteBranches(ws.bareRemoteDir).get(`refs/heads/${targetBranch}`), originalCommitSha);
    } finally {
      await server2.close();
      await ws.cleanup();
    }
  });
});
