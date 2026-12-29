import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { BrowserContext, Page } from "playwright";
import { LocalMockNotificationAdapter } from "../src/notifications/index.js";
import { startWorkbenchServer } from "../src/workbench.js";
import { launchBrowser } from "./helpers/browser.js";
import {
  captureRepoState,
  createV05ATestWorkspace,
  listBareRemoteBranches,
  seedSupervisedDeliveryTask,
} from "./helpers/v05aDeliveryFixture.js";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..");
const WEB_DIST_DIR = path.join(REPO_ROOT, "web", "dist");

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  }).trim();
}

async function assertNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
    innerWidth: window.innerWidth,
  }));
  assert.ok(
    metrics.scrollWidth <= metrics.innerWidth + 1,
    `${label}: horizontal overflow detected (scrollWidth=${String(metrics.scrollWidth)}, innerWidth=${String(metrics.innerWidth)})`,
  );
}

async function pushAlternateCommitToBareBranch(
  bareRemoteDir: string,
  scratchDir: string,
  branchName: string,
): Promise<string> {
  await mkdir(scratchDir, { recursive: true });
  git(scratchDir, "clone", bareRemoteDir, "repo");
  const repoDir = path.join(scratchDir, "repo");
  git(repoDir, "config", "user.name", "Other Dev");
  git(repoDir, "config", "user.email", "other@example.invalid");
  git(repoDir, "checkout", "-b", branchName);
  await writeFile(path.join(repoDir, "CONFLICT_UI.md"), "conflict from remote\n", "utf8");
  git(repoDir, "add", "CONFLICT_UI.md");
  git(repoDir, "commit", "-m", `other: conflict on ${branchName}`);
  const sha = git(repoDir, "rev-parse", "HEAD");
  git(repoDir, "push", "origin", `HEAD:refs/heads/${branchName}`);
  await rm(scratchDir, { recursive: true, force: true });
  return sha;
}

async function triggerCrashAfterCommitViaApi(
  baseUrl: string,
  taskId: string,
  branch: string,
  commitMessage: string,
): Promise<void> {
  const boot = await fetch(`${baseUrl}/api/session/bootstrap`);
  assert.equal(boot.status, 200);
  const cookie = boot.headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie);
  const pRes = await fetch(`${baseUrl}/api/tasks/${encodeURIComponent(taskId)}/delivery/preview`, {
    method: "POST",
    headers: { Cookie: cookie, Origin: baseUrl, "Content-Type": "application/json" },
    body: JSON.stringify({ targetBranch: branch, commitMessage }),
  });
  assert.equal(pRes.status, 200);
  const preview = ((await pRes.json()) as { delivery: Record<string, unknown> }).delivery;
  const cand = preview["candidate"] as Record<string, unknown>;
  const repo = preview["repository"] as Record<string, unknown>;
  const tgt = preview["target"] as Record<string, unknown>;
  const commit = preview["commit"] as Record<string, unknown>;
  const execRes = await fetch(`${baseUrl}/api/tasks/${encodeURIComponent(taskId)}/delivery/execute`, {
    method: "POST",
    headers: {
      Cookie: cookie,
      Origin: baseUrl,
      "Content-Type": "application/json",
      "Idempotency-Key": `ui-crash-${taskId}`,
    },
    body: JSON.stringify({
      humanConfirmed: true,
      expectedSnapshotDigest: preview["snapshotDigest"],
      expectedRequirementVersion: cand["requirementVersion"],
      expectedCandidateId: cand["candidateId"],
      expectedCandidateDigest: cand["candidateDigest"],
      expectedCandidateTreeSha: cand["candidateTreeSha"],
      expectedEvidenceFingerprint: cand["evidenceFingerprint"],
      expectedBaselineSha: repo["baselineSha"],
      expectedRemoteName: repo["remoteName"],
      expectedRemoteFingerprint: repo["remoteFingerprint"],
      targetBranch: tgt["targetBranch"],
      commitMessage: commit["commitMessage"],
    }),
  });
  assert.equal(execRes.status, 500);
}

describe("V05-B Workbench Delivery Fault & Recovery Browser E2E (desktop 1440px & mobile 390px)", () => {
  it("displays failed reason, inspection states, reconcile outcomes, retry-push, keyboard flow, and 390px layout cleanly", async (t) => {
    const browser = await launchBrowser(t);
    if (browser === null) return;

    const ws = await createV05ATestWorkspace({ withDirtyUserRepo: true, projectName: "V05B 故障恢复浏览器项目" });
    const taskFailed = await seedSupervisedDeliveryTask(ws, { key: "v05b-ui-failed" });
    const taskRetry = await seedSupervisedDeliveryTask(ws, { key: "v05b-ui-retry" });
    const taskConflict = await seedSupervisedDeliveryTask(ws, { key: "v05b-ui-conflict" });
    const repoBefore = captureRepoState(ws.userRepoDir);

    // Stage 1: Use temporary server to simulate real crashes right after commit.bundle is persisted.
    const crashServer = await startWorkbenchServer({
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
            throw new Error("simulated crash right after commit persisted");
          },
        },
      },
    });
    try {
      await triggerCrashAfterCommitViaApi(crashServer.url, taskRetry.taskId, "soloforge/ui-retry-same", "feat: 浏览器中断后重推原提交");
      await triggerCrashAfterCommitViaApi(crashServer.url, taskConflict.taskId, "soloforge/ui-remote-conflict", "feat: 浏览器远端冲突阻止");
    } finally {
      await crashServer.close();
    }

    const foreignSha = await pushAlternateCommitToBareBranch(
      ws.bareRemoteDir,
      path.join(ws.rootDir, "scratch-ui-conflict"),
      "soloforge/ui-remote-conflict",
    );

    // Stage 2: Start recovered workbench server with a race-branch hook on taskFailed's first branch.
    let uiRaceTriggered = false;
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
            if (!uiRaceTriggered && targetRef === "refs/heads/soloforge/ui-race-fail") {
              uiRaceTriggered = true;
              git(ws.bareRemoteDir, "update-ref", targetRef, ws.baselineSha);
            }
          },
        },
      },
    });

    let desktopCtx: BrowserContext | null = null;
    let desktopPage: Page | null = null;
    let mobileCtx: BrowserContext | null = null;
    let mobilePage: Page | null = null;
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];

    try {
      desktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      desktopPage = await desktopCtx.newPage();
      desktopPage.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });
      desktopPage.on("pageerror", (err) => pageErrors.push(err.message));

      // --- Scenario A: Branch conflict failure banner + error banner preservation + recovery via keyboard ---
      await desktopPage.goto(`${server.url}/?task=${encodeURIComponent(taskFailed.taskId)}`, {
        waitUntil: "domcontentloaded",
        timeout: 15_000,
      });
      await desktopPage.getByRole("tab", { name: "交付摘要与提交建议" }).click();
      await desktopPage.getByTestId("delivery-repo-card").waitFor({ state: "visible", timeout: 10_000 });

      await desktopPage.getByTestId("delivery-branch-input").fill("soloforge/ui-race-fail");
      await desktopPage.getByTestId("delivery-message-input").fill("feat: 浏览器分支冲突失败与恢复");
      await desktopPage.getByTestId("delivery-recheck-btn").click();
      await desktopPage.getByTestId("delivery-dirty-warning").waitFor({ state: "hidden", timeout: 10_000 });
      await desktopPage.getByTestId("delivery-confirm-checkbox").check();
      await desktopPage.getByTestId("delivery-execute-btn").click();

      // Error banner MUST remain visible after preview refresh, and failed delivery banner MUST show code & guidance.
      await desktopPage.getByTestId("delivery-error-banner").waitFor({ state: "visible", timeout: 15_000 });
      await desktopPage.getByTestId("delivery-failed-banner").waitFor({ state: "visible", timeout: 15_000 });
      assert.equal((await desktopPage.getByTestId("delivery-failed-code").innerText()).trim(), "delivery_branch_conflict");
      await assertNoHorizontalOverflow(desktopPage, "桌面端 1440px 失败恢复面板");

      // Recover by switching to a clean branch, rechecking, and confirming via keyboard (focus + Space + Enter).
      await desktopPage.getByTestId("delivery-branch-input").fill("soloforge/ui-recovered-ok");
      await desktopPage.getByTestId("delivery-recheck-btn").click();
      await desktopPage.getByTestId("delivery-dirty-warning").waitFor({ state: "hidden", timeout: 10_000 });
      const confirmBox = desktopPage.getByTestId("delivery-confirm-checkbox");
      await confirmBox.focus();
      await desktopPage.keyboard.press("Space");
      assert.equal(await confirmBox.isChecked(), true);
      const execBtn = desktopPage.getByTestId("delivery-execute-btn");
      await execBtn.focus();
      await desktopPage.keyboard.press("Enter");
      await desktopPage.getByTestId("delivery-pushed-banner").waitFor({ state: "visible", timeout: 15_000 });
      assert.ok(listBareRemoteBranches(ws.bareRemoteDir).has("refs/heads/soloforge/ui-recovered-ok"));

      // --- Scenario B: Interrupted commit -> unreachable -> absent -> human-confirmed retry-push (same SHA) ---
      await desktopPage.goto(`${server.url}/?task=${encodeURIComponent(taskRetry.taskId)}`, {
        waitUntil: "domcontentloaded",
        timeout: 15_000,
      });
      await desktopPage.getByRole("tab", { name: "交付摘要与提交建议" }).click();
      await desktopPage.getByTestId("delivery-inspection-box").waitFor({ state: "visible", timeout: 10_000 });
      assert.equal((await desktopPage.getByTestId("delivery-inspection-code").innerText()).trim(), "delivery_push_unknown");
      assert.equal(await desktopPage.getByTestId("delivery-retry-push-btn").count(), 0, "retry button must stay hidden before reconcile");
      const inspectionTextBefore = await desktopPage.getByTestId("delivery-inspection-box").innerText();
      const shaMatch = inspectionTextBefore.match(/[0-9a-f]{40}/);
      assert.ok(shaMatch, `Expected 40-char commitSha in inspection box: ${inspectionTextBefore}`);
      const originalCommitSha = shaMatch[0];

      // Simulate unreachable remote -> reconcile shows red error banner & keeps needs_inspection.
      const offlineBare = `${ws.bareRemoteDir}.ui-offline`;
      await rename(ws.bareRemoteDir, offlineBare);
      await desktopPage.getByTestId("delivery-reconcile-btn").click();
      await desktopPage.getByTestId("delivery-error-banner").waitFor({ state: "visible", timeout: 10_000 });
      const unreachableCode = (await desktopPage.getByTestId("delivery-inspection-code").innerText()).trim();
      assert.ok(
        unreachableCode === "delivery_remote_unreachable" || unreachableCode === "delivery_remote_mismatch",
        `Expected unreachable/mismatch code when bare remote is offline, got ${unreachableCode}`,
      );
      assert.equal(await desktopPage.getByTestId("delivery-retry-push-btn").count(), 0);

      // Restore bare remote -> reconcile verifies absent -> retry controls appear (disabled until checked).
      await rename(offlineBare, ws.bareRemoteDir);
      await desktopPage.getByTestId("delivery-reconcile-btn").click();
      await desktopPage.getByTestId("delivery-retry-push-btn").waitFor({ state: "visible", timeout: 10_000 });
      assert.equal((await desktopPage.getByTestId("delivery-inspection-code").innerText()).trim(), "delivery_remote_absent_verified");
      assert.equal(await desktopPage.getByTestId("delivery-retry-push-btn").isDisabled(), true);

      await desktopPage.getByTestId("delivery-retry-checkbox").check();
      assert.equal(await desktopPage.getByTestId("delivery-retry-push-btn").isDisabled(), false);
      // A second client obtains a fresh retry token. Refresh must invalidate the old checkbox.
      const oldToken = (await server.delivery.preview(taskRetry.taskId)).activeDelivery?.retryToken;
      const newCheck = await server.delivery.reconcile(taskRetry.taskId);
      assert.ok(oldToken && newCheck.delivery?.retryToken && oldToken !== newCheck.delivery.retryToken);
      const refreshed = desktopPage.waitForResponse((res) => res.url().endsWith("/delivery/preview"));
      await desktopPage.getByTestId("delivery-refresh-btn").click();
      await refreshed;
      await desktopPage.locator('[data-testid="delivery-refresh-btn"]:enabled').waitFor();
      assert.equal(await desktopPage.getByTestId("delivery-retry-checkbox").isChecked(), false);
      assert.equal(await desktopPage.getByTestId("delivery-retry-push-btn").isDisabled(), true);
      await desktopPage.getByTestId("delivery-retry-checkbox").check();
      // The remote changes after token issuance. Read-only refresh must suppress every copy of the token.
      const ref = "refs/heads/soloforge/ui-retry-same";
      git(ws.bareRemoteDir, "update-ref", ref, ws.baselineSha);
      const conflict = await server.delivery.preview(taskRetry.taskId);
      assert.equal(conflict.target.remoteBranchState, "exists");
      for (const row of [conflict.activeDelivery, conflict.latestDelivery, ...conflict.history]) {
        assert.equal(row?.canRetrySameCommit, false);
        assert.equal(row?.retryToken, null);
      }
      await desktopPage.getByTestId("delivery-refresh-btn").click();
      await desktopPage.getByTestId("delivery-retry-push-btn").waitFor({ state: "hidden" });
      assert.match(await desktopPage.getByTestId("delivery-inspection-guidance").innerText(), /严禁覆盖/);
      assert.equal(listBareRemoteBranches(ws.bareRemoteDir).get(ref), ws.baselineSha);
      git(ws.bareRemoteDir, "update-ref", "-d", ref, ws.baselineSha);
      assert.ok(newCheck.delivery.bundleRelPath);
      const bundle = path.join(ws.evidenceBaseDir, newCheck.delivery.bundleRelPath);
      await rename(bundle, bundle + ".offline");
      for (const expectedCode of ["delivery_bundle_missing", "delivery_bundle_invalid"]) {
        const checked = desktopPage.waitForResponse((res) => res.url().endsWith("/delivery/preview"));
        await desktopPage.getByTestId("delivery-refresh-btn").click();
        await checked;
        await desktopPage.locator('[data-testid="delivery-refresh-btn"]:enabled').waitFor();
        assert.equal(await desktopPage.getByTestId("delivery-inspection-code").innerText(), expectedCode);
        assert.equal(await desktopPage.getByTestId("delivery-retry-checkbox").count(), 0);
        assert.equal(await desktopPage.getByTestId("delivery-retry-push-btn").count(), 0);
        assert.doesNotMatch(await desktopPage.getByTestId("delivery-inspection-guidance").innerText(), /提交包完整/);
        if (expectedCode === "delivery_bundle_missing") await rename(bundle + ".offline", bundle);
      }
      await desktopPage.getByTestId("delivery-reconcile-btn").click();
      await desktopPage.getByTestId("delivery-retry-checkbox").waitFor({ state: "visible" });
      assert.equal(await desktopPage.getByTestId("delivery-retry-checkbox").isChecked(), false);
      assert.equal(await desktopPage.getByTestId("delivery-retry-push-btn").isDisabled(), true);
      await desktopPage.getByTestId("delivery-retry-checkbox").check();
      await desktopPage.getByTestId("delivery-retry-push-btn").click();
      await desktopPage.getByTestId("delivery-pushed-banner").waitFor({ state: "visible", timeout: 15_000 });
      const pushedBannerText = await desktopPage.getByTestId("delivery-pushed-banner").innerText();
      assert.ok(pushedBannerText.includes(originalCommitSha), "Retry push must push the exact original commit SHA");
      assert.equal(listBareRemoteBranches(ws.bareRemoteDir).get("refs/heads/soloforge/ui-retry-same"), originalCommitSha);

      // A changed branch tip is not evidence of a corrupt local delivery.
      git(ws.bareRemoteDir, "update-ref", ref, ws.baselineSha, originalCommitSha);
      const historical = await server.delivery.preview(taskRetry.taskId);
      assert.equal(historical.latestDelivery?.status, "pushed");
      assert.equal(historical.latestDelivery.commitSha, originalCommitSha);
      git(ws.bareRemoteDir, "update-ref", ref, originalCommitSha, ws.baselineSha);
      const db = new DatabaseSync(ws.dbPath);
      try {
        const update = db.prepare("UPDATE git_deliveries SET commit_sha = ? WHERE task_id = ? AND status = 'pushed'");
        assert.equal(update.run(ws.baselineSha, taskRetry.taskId).changes, 1);
        const damaged = await server.delivery.preview(taskRetry.taskId);
        assert.equal(damaged.realDeliveryAuthorized, false);
        assert.equal(damaged.canDeliver, false);
        assert.ok(damaged.blockers.some((item) => item.code === "delivery_record_corrupted"));
        for (const row of [damaged.latestDelivery, ...damaged.history]) {
          assert.equal(row?.status, "needs_inspection");
          assert.equal(row.commitSha, null);
          assert.equal(row.canRetrySameCommit, false);
        }
        await desktopPage.getByTestId("delivery-refresh-btn").click();
        await desktopPage.getByTestId("delivery-inspection-box").waitFor({ state: "visible" });
        assert.equal(await desktopPage.getByTestId("delivery-pushed-banner").count(), 0);
        assert.match(await desktopPage.getByTestId("delivery-inspection-guidance").innerText(), /完整性校验异常/);
        const notice = await desktopPage.getByTestId("delivery-inspection-box").innerText();
        assert.match(notice, /校验失败，已隐藏/);
        assert.doesNotMatch(notice, /尚未生成|未确认 \/ 不存在/);
        assert.equal(await desktopPage.getByTestId("delivery-retry-push-btn").count(), 0);
        assert.equal(listBareRemoteBranches(ws.bareRemoteDir).get(ref), originalCommitSha);
        const assertRevoked = async (page: Page) => {
          const header = page.locator(".head-badges").first();
          await header.getByText(/真实交付待核查/).waitFor();
          assert.doesNotMatch(await header.innerText(), /真实交付: true/);
          const summary = page.getByTestId("review-delivery-summary").locator(".eligibility-grid");
          await summary.getByText(/交付记录校验失败/).waitFor();
          assert.doesNotMatch(await summary.innerText(), /程序门禁已通过/);
          assert.match(await page.getByTestId("delivery-auth-chip").innerText(), /未授权/);
        };
        await assertRevoked(desktopPage);
        await desktopPage.reload({ waitUntil: "domcontentloaded" });
        await desktopPage.getByRole("tab", { name: "交付摘要与提交建议" }).click();
        await desktopPage.getByTestId("delivery-inspection-box").waitFor();
        await assertRevoked(desktopPage);
        assert.equal(update.run(originalCommitSha, taskRetry.taskId).changes, 1);
      } finally {
        db.close();
      }

      // --- Scenario C: Remote conflict -> blocks delivery, forbids retry button, passes 390px layout ---
      await desktopPage.goto(`${server.url}/?task=${encodeURIComponent(taskConflict.taskId)}`, {
        waitUntil: "domcontentloaded",
        timeout: 15_000,
      });
      await desktopPage.getByRole("tab", { name: "交付摘要与提交建议" }).click();
      await desktopPage.getByTestId("delivery-inspection-box").waitFor({ state: "visible", timeout: 10_000 });
      await desktopPage.getByTestId("delivery-reconcile-btn").click();
      await desktopPage.getByTestId("delivery-error-banner").waitFor({ state: "visible", timeout: 10_000 });
      assert.equal((await desktopPage.getByTestId("delivery-inspection-code").innerText()).trim(), "delivery_remote_conflict");
      assert.equal(await desktopPage.getByTestId("delivery-retry-push-btn").count(), 0);
      assert.match(await desktopPage.getByTestId("delivery-inspection-guidance").innerText(), /严禁覆盖或强推/);
      assert.equal(listBareRemoteBranches(ws.bareRemoteDir).get("refs/heads/soloforge/ui-remote-conflict"), foreignSha);

      // --- Narrow screen 390px layout check on remote-conflict inspection panel ---
      mobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
      mobilePage = await mobileCtx.newPage();
      mobilePage.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });
      mobilePage.on("pageerror", (err) => pageErrors.push(err.message));
      await mobilePage.goto(`${server.url}/?task=${encodeURIComponent(taskConflict.taskId)}`, {
        waitUntil: "domcontentloaded",
        timeout: 15_000,
      });
      await mobilePage.getByRole("tab", { name: "交付摘要与提交建议" }).click();
      await mobilePage.getByTestId("delivery-inspection-box").waitFor({ state: "visible", timeout: 10_000 });
      await assertNoHorizontalOverflow(mobilePage, "窄屏 390px 远端冲突待核查面板");

      assert.deepEqual(captureRepoState(ws.userRepoDir), repoBefore, "user working tree must remain untouched");
      const expected409Errors = consoleErrors.filter((line) => line.includes("status of 409"));
      const unexpectedConsoleErrors = consoleErrors.filter((line) => !line.includes("status of 409"));
      assert.equal(expected409Errors.length, 1, `Expected exactly 1 intentional 409 conflict network log, got: ${consoleErrors.join(" | ")}`);
      assert.deepEqual(unexpectedConsoleErrors, [], `Unexpected console errors: ${unexpectedConsoleErrors.join(" | ")}`);
      assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join(" | ")}`);
    } finally {
      await mobilePage?.close().catch(() => undefined);
      await mobileCtx?.close().catch(() => undefined);
      await desktopPage?.close().catch(() => undefined);
      await desktopCtx?.close().catch(() => undefined);
      await browser.close().catch(() => undefined);
      await server.close();
      await ws.cleanup();
    }
  });
});
