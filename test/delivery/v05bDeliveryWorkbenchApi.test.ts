import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type {
  DeliveryExecuteResponse, DeliveryPreviewView, DeliveryReconcileResponse,
} from "../../shared/contracts/delivery.js";
import { LocalMockNotificationAdapter } from "../../src/notifications/index.js";
import { startWorkbenchServer } from "../../src/workbench/server.js";
import { validWorkbenchResponse } from "../../web/src/workbenchResponses.js";
import {
  captureRepoState, createV05ATestWorkspace, listBareRemoteBranches, seedSupervisedDeliveryTask,
} from "../helpers/v05aDeliveryFixture.js";

const TEST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..");
const WEB_DIST_DIR = path.join(REPO_ROOT, "web", "dist");

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  }).trim();
}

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
): Promise<{ readonly status: number; readonly json: Record<string, unknown>; readonly errorCode: string | null }> {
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
  const errorObj = typeof json["error"] === "object" && json["error"] !== null ? (json["error"] as Record<string, unknown>) : null;
  return { status: res.status, json, errorCode: typeof errorObj?.["code"] === "string" ? errorObj["code"] : null };
}

function buildExecuteBody(preview: DeliveryPreviewView): Record<string, unknown> {
  return {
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
}

async function pushAlternateCommitToBareBranch(
  bareRemoteDir: string,
  scratchDir: string,
  branchName: string,
  fileName: string,
  content: string,
): Promise<string> {
  await mkdir(scratchDir, { recursive: true });
  git(scratchDir, "clone", bareRemoteDir, "repo");
  const repoDir = path.join(scratchDir, "repo");
  git(repoDir, "config", "user.name", "Other Dev");
  git(repoDir, "config", "user.email", "other@example.invalid");
  git(repoDir, "checkout", "-b", branchName);
  await writeFile(path.join(repoDir, fileName), content, "utf8");
  git(repoDir, "add", fileName);
  git(repoDir, "commit", "-m", `other: create ${branchName}`);
  const sha = git(repoDir, "rev-parse", "HEAD");
  git(repoDir, "push", "origin", `HEAD:refs/heads/${branchName}`);
  await rm(scratchDir, { recursive: true, force: true });
  return sha;
}

describe("V05-B Workbench Delivery Fault & Recovery HTTP API", () => {
  it("rejects stale preview drift, prevents failed idempotency replay, and recovers to clean delivery", async () => {
    const ws = await createV05ATestWorkspace({ withDirtyUserRepo: true });
    let raceBranchCreated = false;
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
        testHooks: {
          afterPushPreCheck: ({ targetRef }) => {
            if (!raceBranchCreated && targetRef === "refs/heads/soloforge/api-race-branch") {
              raceBranchCreated = true;
              git(ws.bareRemoteDir, "update-ref", targetRef, ws.baselineSha);
            }
          },
        },
      },
    });

    try {
      const seeded = await seedSupervisedDeliveryTask(ws, { key: "v05b-api-fail-recover" });
      const repoBefore = captureRepoState(ws.userRepoDir);
      const cookie = await bootstrapSession(server.url);

      // 1. Preview on race branch.
      const prevRes = await apiJson(server.url, `/api/tasks/${seeded.taskId}/delivery/preview`, {
        method: "POST",
        cookie,
        body: {
          targetBranch: "soloforge/api-race-branch",
          commitMessage: "feat: API 分支竞争与失败恢复回归",
        },
      });
      assert.equal(prevRes.status, 200);
      assert.equal(validWorkbenchResponse(`/api/tasks/${seeded.taskId}/delivery/preview`, "POST", prevRes.json), true);
      const preview1 = prevRes.json["delivery"] as DeliveryPreviewView;
      assert.equal(preview1.canDeliver, true);

      // 2. Race branch created right after ls-remote -> 409 delivery_branch_conflict.
      const conflictExec = await apiJson(server.url, `/api/tasks/${seeded.taskId}/delivery/execute`, {
        method: "POST",
        cookie,
        idempotencyKey: "v05b-api-race-key-1",
        body: buildExecuteBody(preview1),
      });
      assert.equal(conflictExec.status, 409);
      assert.equal(conflictExec.errorCode, "delivery_branch_conflict");
      assert.equal(listBareRemoteBranches(ws.bareRemoteDir).get("refs/heads/soloforge/api-race-branch"), ws.baselineSha);

      // 3. Reusing the SAME Idempotency-Key of a failed attempt must return 409 delivery_already_failed (never false replay).
      const failedReplay = await apiJson(server.url, `/api/tasks/${seeded.taskId}/delivery/execute`, {
        method: "POST",
        cookie,
        idempotencyKey: "v05b-api-race-key-1",
        body: buildExecuteBody(preview1),
      });
      assert.equal(failedReplay.status, 409);
      assert.equal(failedReplay.errorCode, "delivery_already_failed");

      // 4. GET /delivery surfaces failed record + reason + ready_for_delivery recovery state.
      const afterFail = await apiJson(server.url, `/api/tasks/${seeded.taskId}/delivery`, { cookie });
      assert.equal(afterFail.status, 200);
      const failedView = afterFail.json["delivery"] as DeliveryPreviewView;
      assert.equal(failedView.activeDelivery, null);
      assert.equal(failedView.latestDelivery?.status, "failed");
      assert.equal(failedView.latestDelivery?.failureCode, "delivery_branch_conflict");
      assert.equal(failedView.taskStatus, "ready_for_delivery");

      // 5. Re-preview on a clean branch, then tamper candidate_diff before execute -> 409 delivery_snapshot_changed.
      const prevRes2 = await apiJson(server.url, `/api/tasks/${seeded.taskId}/delivery/preview`, {
        method: "POST",
        cookie,
        body: {
          targetBranch: "soloforge/api-recovered-branch",
          commitMessage: "feat: API 失败后切换分支重新核对并交付",
        },
      });
      assert.equal(prevRes2.status, 200);
      const preview2 = prevRes2.json["delivery"] as DeliveryPreviewView;
      assert.equal(preview2.canDeliver, true);

      const originalDiff = await (await import("node:fs/promises")).readFile(seeded.diffAbsPath, "utf8");
      await writeFile(seeded.diffAbsPath, `${originalDiff}\n// drifted\n`, "utf8");
      const driftExec = await apiJson(server.url, `/api/tasks/${seeded.taskId}/delivery/execute`, {
        method: "POST",
        cookie,
        idempotencyKey: "v05b-api-drift-key",
        body: buildExecuteBody(preview2),
      });
      assert.equal(driftExec.status, 409);
      assert.equal(driftExec.errorCode, "delivery_snapshot_changed");
      assert.equal(listBareRemoteBranches(ws.bareRemoteDir).has("refs/heads/soloforge/api-recovered-branch"), false);

      // 6. Restore diff, re-preview, and execute cleanly with a fresh Idempotency-Key.
      await writeFile(seeded.diffAbsPath, originalDiff, "utf8");
      const prevRes3 = await apiJson(server.url, `/api/tasks/${seeded.taskId}/delivery/preview`, {
        method: "POST",
        cookie,
        body: {
          targetBranch: "soloforge/api-recovered-branch",
          commitMessage: "feat: API 失败后切换分支重新核对并交付",
        },
      });
      assert.equal(prevRes3.status, 200);
      const preview3 = prevRes3.json["delivery"] as DeliveryPreviewView;
      assert.equal(preview3.canDeliver, true);

      const okExec = await apiJson(server.url, `/api/tasks/${seeded.taskId}/delivery/execute`, {
        method: "POST",
        cookie,
        idempotencyKey: "v05b-api-recovered-key",
        body: buildExecuteBody(preview3),
      });
      assert.equal(okExec.status, 200);
      assert.equal(validWorkbenchResponse(`/api/tasks/${seeded.taskId}/delivery/execute`, "POST", okExec.json), true);
      const okBody = okExec.json as unknown as DeliveryExecuteResponse;
      assert.equal(okBody.delivery.status, "pushed");
      assert.equal(
        listBareRemoteBranches(ws.bareRemoteDir).get("refs/heads/soloforge/api-recovered-branch"),
        okBody.delivery.commitSha,
      );
      assert.deepEqual(captureRepoState(ws.userRepoDir), repoBefore);
    } finally {
      await server.close();
      await ws.cleanup();
    }
  });

  it("handles unknown push outcomes across server restart: unreachable -> matched SHA, remote conflict, and absent -> human-confirmed retry", async () => {
    const ws = await createV05ATestWorkspace({ withDirtyUserRepo: true });
    const seededMatched = await seedSupervisedDeliveryTask(ws, { key: "v05b-api-matched" });
    const seededConflict = await seedSupervisedDeliveryTask(ws, { key: "v05b-api-conflict" });
    const seededRetry = await seedSupervisedDeliveryTask(ws, { key: "v05b-api-retry" });
    const repoBefore = captureRepoState(ws.userRepoDir);

    // Server 1: inject crashes at post-push (matched) and post-commit (conflict & retry).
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
          afterPushSucceededBeforePersist: (rec) => {
            if (rec.taskId === seededMatched.taskId) {
              throw new Error("simulated crash right after remote accepted push");
            }
          },
          afterCommitPersisted: (rec) => {
            if (rec.taskId === seededConflict.taskId || rec.taskId === seededRetry.taskId) {
              throw new Error("simulated crash after commit persisted before push");
            }
          },
        },
      },
    });

    let matchedCommitSha: string | null = null;
    let conflictCommitSha: string | null = null;
    let retryCommitSha: string | null = null;
    let retryDeliveryId: string | null = null;
    let retryRemoteFingerprint: string | null = null;

    try {
      const cookie1 = await bootstrapSession(server1.url);
      for (const item of [
        { taskId: seededMatched.taskId, branch: "soloforge/api-matched", msg: "feat: 推送后崩溃远端一致核销" },
        { taskId: seededConflict.taskId, branch: "soloforge/api-conflict", msg: "feat: 重启后远端冲突阻断" },
        { taskId: seededRetry.taskId, branch: "soloforge/api-retry", msg: "feat: 重启后确认不存在并重推原提交" },
      ]) {
        const pRes = await apiJson(server1.url, `/api/tasks/${item.taskId}/delivery/preview`, {
          method: "POST",
          cookie: cookie1,
          body: { targetBranch: item.branch, commitMessage: item.msg },
        });
        assert.equal(pRes.status, 200);
        const preview = pRes.json["delivery"] as DeliveryPreviewView;
        const execRes = await apiJson(server1.url, `/api/tasks/${item.taskId}/delivery/execute`, {
          method: "POST",
          cookie: cookie1,
          idempotencyKey: `crash-${item.taskId}`,
          body: buildExecuteBody(preview),
        });
        assert.equal(execRes.status, 500);
      }
    } finally {
      await server1.close();
    }

    // Push a conflicting commit on seededConflict's branch before Server 2 starts.
    const foreignSha = await pushAlternateCommitToBareBranch(
      ws.bareRemoteDir,
      path.join(ws.rootDir, "scratch-conflict"),
      "soloforge/api-conflict",
      "CONFLICT.md",
      "conflicting remote branch\n",
    );

    // Server 2: restart -> recoverInterruptedGitDeliveriesOnStartup transitions all 3 to needs_inspection.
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

      // Inspect initial needs_inspection state for all 3.
      const matchedGet = await apiJson(server2.url, `/api/tasks/${seededMatched.taskId}/delivery`, { cookie: cookie2 });
      const matchedPreview = matchedGet.json["delivery"] as DeliveryPreviewView;
      assert.equal(matchedPreview.activeDelivery?.status, "needs_inspection");
      assert.equal(matchedPreview.activeDelivery?.canRetrySameCommit, false);
      matchedCommitSha = matchedPreview.activeDelivery?.commitSha ?? null;
      assert.ok(matchedCommitSha);

      // 1. Remote temporarily unreachable -> reconcile keeps needs_inspection and blocks retry.
      const offlineBare = `${ws.bareRemoteDir}.offline`;
      await rename(ws.bareRemoteDir, offlineBare);
      const unreachRes = await apiJson(server2.url, `/api/tasks/${seededMatched.taskId}/delivery/reconcile`, {
        method: "POST",
        cookie: cookie2,
        body: {},
      });
      assert.equal(unreachRes.status, 200);
      const unreachBody = unreachRes.json as unknown as DeliveryReconcileResponse;
      assert.equal(unreachBody.outcome, "remote_unreachable");
      assert.equal(unreachBody.delivery?.status, "needs_inspection");
      assert.equal(unreachBody.delivery?.canRetrySameCommit, false);

      // Restore bare remote -> reconcile finds matching SHA and marks pushed without re-pushing!
      await rename(offlineBare, ws.bareRemoteDir);
      const matchedRec = await apiJson(server2.url, `/api/tasks/${seededMatched.taskId}/delivery/reconcile`, {
        method: "POST",
        cookie: cookie2,
        body: {},
      });
      assert.equal(matchedRec.status, 200);
      const matchedRecBody = matchedRec.json as unknown as DeliveryReconcileResponse;
      assert.equal(matchedRecBody.outcome, "reconciled_pushed");
      assert.equal(matchedRecBody.delivery?.status, "pushed");
      assert.equal(matchedRecBody.delivery?.commitSha, matchedCommitSha);
      assert.equal(listBareRemoteBranches(ws.bareRemoteDir).get("refs/heads/soloforge/api-matched"), matchedCommitSha);

      // 2. Remote conflict -> blocks delivery, forbids retry-push, never overwrites remote.
      const conflictGet = await apiJson(server2.url, `/api/tasks/${seededConflict.taskId}/delivery`, { cookie: cookie2 });
      const conflictPreview = conflictGet.json["delivery"] as DeliveryPreviewView;
      conflictCommitSha = conflictPreview.activeDelivery?.commitSha ?? null;
      assert.ok(conflictCommitSha);
      const conflictRec = await apiJson(server2.url, `/api/tasks/${seededConflict.taskId}/delivery/reconcile`, {
        method: "POST",
        cookie: cookie2,
        body: {},
      });
      assert.equal(conflictRec.status, 200);
      const conflictRecBody = conflictRec.json as unknown as DeliveryReconcileResponse;
      assert.equal(conflictRecBody.outcome, "remote_conflict");
      assert.equal(conflictRecBody.delivery?.failureCode, "delivery_remote_conflict");
      assert.equal(conflictRecBody.delivery?.remoteHeadSha, foreignSha);
      assert.equal(conflictRecBody.delivery?.canRetrySameCommit, false);

      const blockedRetry = await apiJson(server2.url, `/api/tasks/${seededConflict.taskId}/delivery/retry-push`, {
        method: "POST",
        cookie: cookie2,
        idempotencyKey: "retry-conflict-blocked",
        body: {
          humanConfirmed: true,
          deliveryId: conflictRecBody.delivery!.deliveryId,
          expectedCommitSha: conflictCommitSha,
          expectedRemoteFingerprint: conflictRecBody.delivery!.remoteFingerprint,
          expectedTargetBranch: "soloforge/api-conflict",
          expectedRetryToken: "rtok-conflict-placeholder",
        },
      });
      assert.equal(blockedRetry.status, 409);
      assert.equal(blockedRetry.errorCode, "delivery_reconcile_required");
      assert.equal(listBareRemoteBranches(ws.bareRemoteDir).get("refs/heads/soloforge/api-conflict"), foreignSha);

      // 3. Remote absent -> blind retry blocked before reconcile; allowed only after reconcile + humanConfirmed: true.
      const retryGet = await apiJson(server2.url, `/api/tasks/${seededRetry.taskId}/delivery`, { cookie: cookie2 });
      const retryPreview = retryGet.json["delivery"] as DeliveryPreviewView;
      retryDeliveryId = retryPreview.activeDelivery?.deliveryId ?? null;
      retryCommitSha = retryPreview.activeDelivery?.commitSha ?? null;
      retryRemoteFingerprint = retryPreview.activeDelivery?.remoteFingerprint ?? null;
      assert.ok(retryDeliveryId && retryCommitSha && retryRemoteFingerprint);

      const blindRetry = await apiJson(server2.url, `/api/tasks/${seededRetry.taskId}/delivery/retry-push`, {
        method: "POST",
        cookie: cookie2,
        idempotencyKey: "retry-blind-1",
        body: {
          humanConfirmed: true,
          deliveryId: retryDeliveryId,
          expectedCommitSha: retryCommitSha,
          expectedRemoteFingerprint: retryRemoteFingerprint,
          expectedTargetBranch: "soloforge/api-retry",
          expectedRetryToken: "rtok-blind-placeholder",
        },
      });
      assert.equal(blindRetry.status, 409);
      assert.equal(blindRetry.errorCode, "delivery_reconcile_required");

      const absentRec = await apiJson(server2.url, `/api/tasks/${seededRetry.taskId}/delivery/reconcile`, {
        method: "POST",
        cookie: cookie2,
        body: {},
      });
      assert.equal(absentRec.status, 200);
      const absentBody = absentRec.json as unknown as DeliveryReconcileResponse;
      assert.equal(absentBody.outcome, "remote_absent_retryable");
      assert.equal(absentBody.delivery?.canRetrySameCommit, true);
      const firstToken = absentBody.delivery?.retryToken;
      assert.ok(firstToken && absentBody.delivery?.bundleRelPath);
      const bundle = path.join(ws.evidenceBaseDir, absentBody.delivery.bundleRelPath);
      const bytes = await readFile(bundle);
      const retryPath = `/api/tasks/${seededRetry.taskId}/delivery`;
      const checkBlocked = async (code: string) => {
        const response = await apiJson(server2.url, retryPath, { cookie: cookie2 });
        assert.equal(response.status, 200);
        const preview = response.json["delivery"] as DeliveryPreviewView;
        assert.equal(preview.sideEffectsPerformed, false);
        for (const view of [preview.activeDelivery, preview.latestDelivery, ...preview.history]) {
          assert.equal(view?.failureCode, code);
          assert.equal(view.retryToken, null);
          assert.equal(view.canRetrySameCommit, false);
        }
      };
      await rename(bundle, bundle + ".offline");
      await checkBlocked("delivery_bundle_missing");
      await rename(bundle + ".offline", bundle);
      await writeFile(bundle, Buffer.alloc(bytes.length));
      await checkBlocked("delivery_bundle_invalid");
      await writeFile(bundle, bytes);
      await checkBlocked("delivery_bundle_invalid");
      const stale = await apiJson(server2.url, retryPath + "/retry-push", {
        method: "POST", cookie: cookie2, idempotencyKey: "retry-restored-stale",
        body: {
          humanConfirmed: true, deliveryId: retryDeliveryId, expectedCommitSha: retryCommitSha,
          expectedRemoteFingerprint: retryRemoteFingerprint, expectedTargetBranch: "soloforge/api-retry",
          expectedRetryToken: firstToken,
        },
      });
      assert.equal(stale.status, 409);
      assert.equal(stale.errorCode, "delivery_bundle_invalid");
      assert.equal(listBareRemoteBranches(ws.bareRemoteDir).has("refs/heads/soloforge/api-retry"), false);
      const renewed = await apiJson(server2.url, retryPath + "/reconcile", {
        method: "POST", cookie: cookie2, body: {},
      });
      const retryToken = (renewed.json as unknown as DeliveryReconcileResponse).delivery?.retryToken;
      assert.ok(retryToken && retryToken !== firstToken);

      // Without human confirmation -> 400.
      const unconfirmedRetry = await apiJson(server2.url, `/api/tasks/${seededRetry.taskId}/delivery/retry-push`, {
        method: "POST",
        cookie: cookie2,
        idempotencyKey: "retry-unconfirmed",
        body: {
          humanConfirmed: false,
          deliveryId: retryDeliveryId,
          expectedCommitSha: retryCommitSha,
          expectedRemoteFingerprint: retryRemoteFingerprint,
          expectedTargetBranch: "soloforge/api-retry",
          expectedRetryToken: retryToken,
        },
      });
      assert.equal(unconfirmedRetry.status, 400);

      // Missing expectedRetryToken -> 400; mismatched token -> 409 delivery_retry_token_mismatch.
      const missingTokenRetry = await apiJson(server2.url, `/api/tasks/${seededRetry.taskId}/delivery/retry-push`, {
        method: "POST",
        cookie: cookie2,
        idempotencyKey: "retry-missing-token",
        body: {
          humanConfirmed: true,
          deliveryId: retryDeliveryId,
          expectedCommitSha: retryCommitSha,
          expectedRemoteFingerprint: retryRemoteFingerprint,
          expectedTargetBranch: "soloforge/api-retry",
        },
      });
      assert.equal(missingTokenRetry.status, 400);

      const wrongTokenRetry = await apiJson(server2.url, `/api/tasks/${seededRetry.taskId}/delivery/retry-push`, {
        method: "POST",
        cookie: cookie2,
        idempotencyKey: "retry-wrong-token",
        body: {
          humanConfirmed: true,
          deliveryId: retryDeliveryId,
          expectedCommitSha: retryCommitSha,
          expectedRemoteFingerprint: retryRemoteFingerprint,
          expectedTargetBranch: "soloforge/api-retry",
          expectedRetryToken: "rtok-wrong-stale-token",
        },
      });
      assert.equal(wrongTokenRetry.status, 409);
      assert.equal(wrongTokenRetry.errorCode, "delivery_reconcile_required");

      // Install push-count hook to verify concurrent retry-push sends ONLY 1 push to bare remote.
      const pushCountLog = path.join(ws.rootDir, "retry-api-push.log");
      const hookPath = path.join(ws.bareRemoteDir, "hooks", "post-receive");
      await writeFile(hookPath, `#!/bin/sh\nprintf 'pushed\\n' >> "${pushCountLog}"\n`, "utf8");
      await chmod(hookPath, 0o755);

      const [rt1, rt2] = await Promise.all([
        apiJson(server2.url, `/api/tasks/${seededRetry.taskId}/delivery/retry-push`, {
          method: "POST",
          cookie: cookie2,
          idempotencyKey: "retry-concurrent-1",
          body: {
            humanConfirmed: true,
            deliveryId: retryDeliveryId,
            expectedCommitSha: retryCommitSha,
            expectedRemoteFingerprint: retryRemoteFingerprint,
            expectedTargetBranch: "soloforge/api-retry",
            expectedRetryToken: retryToken,
          },
        }),
        apiJson(server2.url, `/api/tasks/${seededRetry.taskId}/delivery/retry-push`, {
          method: "POST",
          cookie: cookie2,
          idempotencyKey: "retry-concurrent-2",
          body: {
            humanConfirmed: true,
            deliveryId: retryDeliveryId,
            expectedCommitSha: retryCommitSha,
            expectedRemoteFingerprint: retryRemoteFingerprint,
            expectedTargetBranch: "soloforge/api-retry",
            expectedRetryToken: retryToken,
          },
        }),
      ]);
      const statuses = [rt1.status, rt2.status].sort((a, b) => a - b);
      assert.equal(statuses[0], 200);
      assert.equal(statuses[1], 409, `Second concurrent retry with distinct key must be rejected with 409, got ${String(statuses[1])}`);
      const winningKey = rt1.status === 200 ? "retry-concurrent-1" : "retry-concurrent-2";

      // Replaying the winning Idempotency-Key with same body -> 200 idempotentReplay; with different body -> 409 conflict.
      const replayWin = await apiJson(server2.url, `/api/tasks/${seededRetry.taskId}/delivery/retry-push`, {
        method: "POST",
        cookie: cookie2,
        idempotencyKey: winningKey,
        body: {
          humanConfirmed: true,
          deliveryId: retryDeliveryId,
          expectedCommitSha: retryCommitSha,
          expectedRemoteFingerprint: retryRemoteFingerprint,
          expectedTargetBranch: "soloforge/api-retry",
          expectedRetryToken: retryToken,
        },
      });
      assert.equal(replayWin.status, 200);
      assert.equal(replayWin.json?.["idempotentReplay"], true);

      const conflictReplay = await apiJson(server2.url, `/api/tasks/${seededRetry.taskId}/delivery/retry-push`, {
        method: "POST",
        cookie: cookie2,
        idempotencyKey: winningKey,
        body: {
          humanConfirmed: true,
          deliveryId: retryDeliveryId,
          expectedCommitSha: retryCommitSha,
          expectedRemoteFingerprint: retryRemoteFingerprint,
          expectedTargetBranch: "soloforge/api-retry",
          expectedRetryToken: "rtok-different-payload",
        },
      });
      assert.equal(conflictReplay.status, 409);
      assert.equal(conflictReplay.errorCode, "idempotency_key_conflict");

      assert.equal(listBareRemoteBranches(ws.bareRemoteDir).get("refs/heads/soloforge/api-retry"), retryCommitSha);
      const logLines = (await (await import("node:fs/promises")).readFile(pushCountLog, "utf8")).trim().split(/\r?\n/).filter(Boolean);
      assert.equal(logLines.length, 1, "Concurrent retry-push must only push once to bare remote");

      assert.deepEqual(captureRepoState(ws.userRepoDir), repoBefore);
    } finally {
      await server2.close();
      await ws.cleanup();
    }
  });
});
