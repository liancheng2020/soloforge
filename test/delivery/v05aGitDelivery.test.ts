import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import {
  GitDeliverer, GitDeliveryError, listGitDeliveries, type GitDelivererPolicyOptions,
} from "../../src/delivery/index.js";
import { SqliteStateStore } from "../../src/storage/stateStore.js";
import { RoleConfigService, type ProjectConfigurationContext } from "../../src/config/roleConfigService.js";
import { RoleConfigStore } from "../../src/config/roleConfigStore.js";
import { ProjectService, WorkbenchStore } from "../../src/workbench/server.js";
import { WorkbenchReviewService } from "../../src/workbench/reviewService.js";
import { WorkbenchTaskService } from "../../src/workbench/taskService.js";
import type { DeliveryExecuteRequest } from "../../shared/contracts/delivery.js";
import { seedTaskInDb } from "../helpers/seedTask.js";
import {
  captureRepoState, createV05ATestWorkspace, listBareRemoteBranches, seedSupervisedDeliveryTask,
  type V05ADeliveryTestWorkspace,
} from "../helpers/v05aDeliveryFixture.js";
import { git } from "../helpers/workbenchFixture.js";

interface DelivererHarness {
  readonly deliverer: GitDeliverer;
  readonly stateStore: SqliteStateStore;
  readonly taskService: WorkbenchTaskService;
  close(): Promise<void>;
}

function openDelivererHarness(
  ws: V05ADeliveryTestWorkspace,
  policy?: GitDelivererPolicyOptions,
): DelivererHarness {
  const store = new WorkbenchStore(ws.dbPath);
  const projectService = new ProjectService(store);
  const roleStore = new RoleConfigStore(ws.dbPath);
  const roleConfigService = new RoleConfigService(roleStore, {
    getProject: (id): ProjectConfigurationContext | null => {
      const item = store.get(id);
      return item === null ? null : { id: item.id, name: item.name, hardLimits: item.hardLimits };
    },
    listProjects: () => store.list().map((item) => ({ id: item.id, name: item.name })),
  });
  const stateStore = new SqliteStateStore({ dbPath: ws.dbPath });
  const taskService = new WorkbenchTaskService({
    store,
    roleConfigService,
    stateStore,
    stateDbPath: ws.dbPath,
    evidenceBaseDir: ws.evidenceBaseDir,
    inspectProject: (projectPath) => projectService.inspect(projectPath),
  });
  const reviewService = new WorkbenchReviewService({ stateStore, taskService });
  const deliverer = new GitDeliverer({
    stateStore,
    evidenceBaseDir: ws.evidenceBaseDir,
    getProject: (id) => {
      const proj = store.get(id);
      return proj === null ? null : { id: proj.id, name: proj.name, rootPath: proj.git.rootPath };
    },
    getReviewBundle: (taskId) => reviewService.getReview(taskId),
    policy: policy ?? {
      mode: "local_bare_test_remote",
      allowedBareRemoteRoot: ws.rootDir,
    },
  });
  return {
    deliverer,
    stateStore,
    taskService,
    async close() {
      await taskService.close();
      stateStore.close();
      roleStore.close();
      store.close();
    },
  };
}

function buildExecuteRequestFromPreview(
  preview: Awaited<ReturnType<GitDeliverer["preview"]>>,
  overrides?: Partial<DeliveryExecuteRequest>,
): DeliveryExecuteRequest {
  return {
    humanConfirmed: true,
    expectedSnapshotDigest: preview.snapshotDigest,
    expectedRequirementVersion: preview.candidate.requirementVersion,
    expectedCandidateId: preview.candidate.candidateId!,
    expectedCandidateDigest: preview.candidate.candidateDigest!,
    expectedCandidateTreeSha: preview.candidate.candidateTreeSha!,
    expectedEvidenceFingerprint: preview.candidate.evidenceFingerprint!,
    expectedBaselineSha: preview.repository.baselineSha!,
    expectedRemoteName: preview.repository.remoteName,
    expectedRemoteFingerprint: preview.repository.remoteFingerprint!,
    targetBranch: preview.target.targetBranch,
    commitMessage: preview.commit.commitMessage,
    ...overrides,
  };
}

describe("V05-A independent Git deliverer & temporary bare remote E2E", () => {
  it("delivers verified candidate tree to new branch on temp bare remote with zero pre-confirm side effects and user repo untouched", async () => {
    const ws = await createV05ATestWorkspace({ withDirtyUserRepo: true });
    const harness = openDelivererHarness(ws);
    try {
      const seeded = await seedSupervisedDeliveryTask(ws, { key: "v05a-normal-1" });
      const repoBefore = captureRepoState(ws.userRepoDir);
      const remoteBefore = listBareRemoteBranches(ws.bareRemoteDir);
      assert.equal(remoteBefore.size, 1);
      assert.ok(remoteBefore.has("refs/heads/main"));

      // Preview must have ZERO side effects.
      const preview = await harness.deliverer.preview(seeded.taskId);
      assert.equal(preview.sideEffectsPerformed, false);
      assert.equal(preview.realDeliveryAuthorized, true);
      assert.equal(preview.canDeliver, true);
      assert.equal(preview.blockers.length, 0);
      assert.match(preview.target.defaultBranch, /^soloforge\/task-v05a-/);
      assert.equal(preview.repository.remoteKind, "local_bare");
      assert.equal(preview.repository.baselineSha, ws.baselineSha);
      assert.equal(preview.repository.workingTreeDirty, true);
      assert.ok(preview.candidate.candidateTreeSha && /^[0-9a-f]{40}$/.test(preview.candidate.candidateTreeSha));
      assert.deepEqual(captureRepoState(ws.userRepoDir), repoBefore);
      assert.deepEqual(listBareRemoteBranches(ws.bareRemoteDir), remoteBefore);
      assert.equal(listGitDeliveries(harness.stateStore, seeded.taskId).length, 0);

      // Edit Chinese commit message & re-preview before execute.
      const editedMessage = "feat: 为 greet 函数补充中文空白兜底并经人工确认交付";
      const rechecked = await harness.deliverer.preview(seeded.taskId, {
        targetBranch: preview.target.defaultBranch,
        commitMessage: editedMessage,
      });
      assert.equal(rechecked.canDeliver, true);
      assert.notEqual(rechecked.snapshotDigest, preview.snapshotDigest);
      assert.deepEqual(listBareRemoteBranches(ws.bareRemoteDir), remoteBefore);

      // Execute delivery.
      const result = await harness.deliverer.execute(
        seeded.taskId,
        "idem-normal-1",
        buildExecuteRequestFromPreview(rechecked),
      );
      assert.equal(result.idempotentReplay, false);
      assert.equal(result.delivery.status, "pushed");
      assert.ok(result.delivery.commitSha && /^[0-9a-f]{40}$/.test(result.delivery.commitSha));
      assert.equal(result.preview.taskStatus, "completed");

      // Verify bare remote received exact commit from verified candidate tree & baseline.
      const remoteAfter = listBareRemoteBranches(ws.bareRemoteDir);
      assert.equal(remoteAfter.size, 2);
      assert.equal(remoteAfter.get("refs/heads/main"), ws.baselineSha);
      const targetRef = `refs/heads/${rechecked.target.targetBranch}`;
      assert.equal(remoteAfter.get(targetRef), result.delivery.commitSha);
      assert.equal(git(ws.bareRemoteDir, "rev-parse", `${result.delivery.commitSha!}^{tree}`), rechecked.candidate.candidateTreeSha);
      assert.equal(git(ws.bareRemoteDir, "rev-parse", `${result.delivery.commitSha!}^`), ws.baselineSha);
      assert.equal(git(ws.bareRemoteDir, "log", "-1", "--format=%B", result.delivery.commitSha!).trim(), editedMessage);
      const pushedCode = git(ws.bareRemoteDir, "show", `${result.delivery.commitSha!}:src/greeting.ts`);
      assert.match(pushedCode, /你好，朋友/);

      // Verify user's original repo (dirty working tree, index, current branch, refs) is 100% untouched.
      assert.deepEqual(captureRepoState(ws.userRepoDir), repoBefore);
      assert.equal(await readFile(path.join(ws.userRepoDir, "local-draft.txt"), "utf8"), "untracked user draft\n");
    } finally {
      await harness.close();
      await ws.cleanup();
    }
  });

  it("strictly blocks offline drills, unapproved candidates, disabled policy, protected branches, and forbidden remotes", async () => {
    const ws = await createV05ATestWorkspace();
    const disabledHarness = openDelivererHarness(ws, { mode: "disabled" });
    const enabledHarness = openDelivererHarness(ws);
    try {
      // 1. Offline drill task MUST NEVER obtain real delivery permission.
      const offlineTaskId = await seedTaskInDb("V05A 离线演练边界校验", {
        db: ws.dbPath,
        evidenceDir: ws.evidenceBaseDir,
        projectId: ws.projectId,
        key: "v05a-offline-drill",
        title: "离线演练禁止交付",
        scenario: "normal",
      });
      const offlinePreview = await enabledHarness.deliverer.preview(offlineTaskId);
      assert.equal(offlinePreview.realDeliveryAuthorized, false);
      assert.equal(offlinePreview.canDeliver, false);
      assert.ok(offlinePreview.blockers.some((b) => b.code === "offline_drill_delivery_forbidden"));
      await assert.rejects(
        () =>
          enabledHarness.deliverer.execute(offlineTaskId, "idem-offline", {
            humanConfirmed: true,
            expectedSnapshotDigest: offlinePreview.snapshotDigest,
            expectedRequirementVersion: 1,
            expectedCandidateId: offlinePreview.candidate.candidateId ?? "cand-none",
            expectedCandidateDigest: offlinePreview.candidate.candidateDigest ?? "digest",
            expectedCandidateTreeSha: offlinePreview.candidate.candidateTreeSha ?? "0".repeat(40),
            expectedEvidenceFingerprint: offlinePreview.candidate.evidenceFingerprint ?? "0".repeat(64),
            expectedBaselineSha: offlinePreview.repository.baselineSha ?? ws.baselineSha,
            expectedRemoteName: "origin",
            expectedRemoteFingerprint: offlinePreview.repository.remoteFingerprint ?? "0".repeat(64),
            targetBranch: "soloforge/offline-attempt",
            commitMessage: "feat: 尝试交付离线演练任务",
          }),
        (err: unknown) => err instanceof GitDeliveryError && err.status === 403 && err.code === "offline_drill_delivery_forbidden",
      );

      // 2. Unapproved / unreviewed candidate MUST be rejected.
      const unreviewed = await seedSupervisedDeliveryTask(ws, { key: "v05a-unreviewed", skipReview: true });
      const unreviewedPreview = await enabledHarness.deliverer.preview(unreviewed.taskId);
      assert.equal(unreviewedPreview.canDeliver, false);
      assert.equal(unreviewedPreview.candidate.authorizationPassed, false);
      await assert.rejects(
        () =>
          enabledHarness.deliverer.execute(unreviewed.taskId, "idem-unrev", {
            humanConfirmed: true,
            expectedSnapshotDigest: unreviewedPreview.snapshotDigest,
            expectedRequirementVersion: 1,
            expectedCandidateId: unreviewed.candidateId,
            expectedCandidateDigest: unreviewed.candidateDigest,
            expectedCandidateTreeSha: unreviewedPreview.candidate.candidateTreeSha ?? "0".repeat(40),
            expectedEvidenceFingerprint: "0".repeat(64),
            expectedBaselineSha: ws.baselineSha,
            expectedRemoteName: "origin",
            expectedRemoteFingerprint: unreviewedPreview.repository.remoteFingerprint!,
            targetBranch: unreviewedPreview.target.defaultBranch,
            commitMessage: "feat: 尝试交付未经验收的候选",
          }),
        (err: unknown) => err instanceof GitDeliveryError && (err.code === "delivery_not_authorized" || err.code === "candidate_not_authorized"),
      );

      // 3. Policy disabled blocks execution while allowing read-only preview.
      const valid = await seedSupervisedDeliveryTask(ws, { key: "v05a-policy-disabled" });
      const disabledPreview = await disabledHarness.deliverer.preview(valid.taskId);
      assert.equal(disabledPreview.policyMode, "disabled");
      assert.equal(disabledPreview.canDeliver, false);
      await assert.rejects(
        () => disabledHarness.deliverer.execute(valid.taskId, "idem-disabled", buildExecuteRequestFromPreview(disabledPreview)),
        (err: unknown) => err instanceof GitDeliveryError && err.status === 403 && err.code === "delivery_policy_blocked",
      );

      // 4. Protected branches & non-Chinese commit message rejected.
      const validPreview = await enabledHarness.deliverer.preview(valid.taskId);
      for (const badBranch of ["main", "master", "HEAD", "develop", "+soloforge/force", "refs/heads/foo"]) {
        const p = await enabledHarness.deliverer.preview(valid.taskId, { targetBranch: badBranch });
        assert.equal(p.target.branchValid, false, `Expected branch ${badBranch} to be invalid`);
        assert.equal(p.canDeliver, false);
        await assert.rejects(
          () => enabledHarness.deliverer.execute(valid.taskId, `idem-br-${badBranch.replace(/[^a-z0-9]/gi, "")}`, buildExecuteRequestFromPreview(validPreview, { targetBranch: badBranch })),
          (err: unknown) => err instanceof GitDeliveryError && (err.code === "delivery_protected_branch_forbidden" || err.code === "delivery_invalid_branch"),
        );
      }
      await assert.rejects(
        () => enabledHarness.deliverer.execute(valid.taskId, "idem-eng-msg", buildExecuteRequestFromPreview(validPreview, { commitMessage: "feat: english only message" })),
        (err: unknown) => err instanceof GitDeliveryError && err.code === "delivery_invalid_commit_message",
      );

      // 5. Network remote and non-bare local remote blocked without network access.
      git(ws.userRepoDir, "remote", "add", "netremote", "https://example.invalid/org/repo.git");
      const netPreview = await enabledHarness.deliverer.preview(valid.taskId, { remoteName: "netremote" });
      assert.equal(netPreview.repository.remoteKind, "network");
      assert.equal(netPreview.repository.remoteAllowedByPolicy, false);
      assert.equal(netPreview.target.remoteBranchState, "not_checked");

      const nonBareDir = path.join(ws.rootDir, "non-bare");
      await mkdir(nonBareDir, { recursive: true });
      git(nonBareDir, "init", "-b", "main");
      git(ws.userRepoDir, "remote", "add", "nonbare", nonBareDir);
      const nonBarePreview = await enabledHarness.deliverer.preview(valid.taskId, { remoteName: "nonbare" });
      assert.equal(nonBarePreview.repository.remoteKind, "local_non_bare");
      assert.equal(nonBarePreview.repository.remoteAllowedByPolicy, false);

      // Bare remote stays completely untouched.
      assert.equal(listBareRemoteBranches(ws.bareRemoteDir).size, 1);
    } finally {
      await disabledHarness.close();
      await enabledHarness.close();
      await ws.cleanup();
    }
  });

  it("blocks delivery when candidate, evidence, baseline, remote, branch, or commit message changes after preview", async () => {
    const ws = await createV05ATestWorkspace();
    const harness = openDelivererHarness(ws);
    try {
      const seeded = await seedSupervisedDeliveryTask(ws, { key: "v05a-drift" });
      const preview = await harness.deliverer.preview(seeded.taskId);
      assert.equal(preview.canDeliver, true);

      // 1. Target branch edited without re-preview -> snapshot_digest mismatch.
      await assert.rejects(
        () =>
          harness.deliverer.execute(
            seeded.taskId,
            "idem-drift-branch",
            buildExecuteRequestFromPreview(preview, { targetBranch: "soloforge/other-branch-name" }),
          ),
        (err: unknown) => err instanceof GitDeliveryError && err.status === 409 && err.code === "delivery_snapshot_changed",
      );

      // 2. Commit message edited without re-preview -> snapshot_digest mismatch.
      await assert.rejects(
        () =>
          harness.deliverer.execute(
            seeded.taskId,
            "idem-drift-msg",
            buildExecuteRequestFromPreview(preview, { commitMessage: "feat: 未重新核对就篡改的中文提交信息" }),
          ),
        (err: unknown) => err instanceof GitDeliveryError && err.status === 409 && err.code === "delivery_snapshot_changed",
      );

      // 3. Requirement version mismatch.
      await assert.rejects(
        () =>
          harness.deliverer.execute(
            seeded.taskId,
            "idem-drift-req",
            buildExecuteRequestFromPreview(preview, { expectedRequirementVersion: 2 }),
          ),
        (err: unknown) => err instanceof GitDeliveryError && err.status === 409 && err.code === "delivery_snapshot_changed",
      );

      // 4. Remote URL changed after preview -> remote fingerprint mismatch.
      const secondBare = path.join(ws.rootDir, "remote-second.git");
      await mkdir(secondBare, { recursive: true });
      git(secondBare, "init", "--bare", "-b", "main");
      git(ws.userRepoDir, "remote", "set-url", "origin", secondBare);
      await assert.rejects(
        () => harness.deliverer.execute(seeded.taskId, "idem-drift-remote", buildExecuteRequestFromPreview(preview)),
        (err: unknown) => err instanceof GitDeliveryError && err.status === 409 && err.code === "delivery_snapshot_changed",
      );
      git(ws.userRepoDir, "remote", "set-url", "origin", ws.bareRemoteDir);

      // 5. Baseline HEAD moved on repo after preview -> snapshot_digest mismatch.
      await writeFile(path.join(ws.userRepoDir, "README.md"), "# Demo Repo\n\nMoved HEAD commit.\n", "utf8");
      git(ws.userRepoDir, "add", "README.md");
      git(ws.userRepoDir, "commit", "-m", "docs: move head after preview");
      await assert.rejects(
        () => harness.deliverer.execute(seeded.taskId, "idem-drift-head", buildExecuteRequestFromPreview(preview)),
        (err: unknown) => err instanceof GitDeliveryError && err.status === 409 && err.code === "delivery_snapshot_changed",
      );
      git(ws.userRepoDir, "reset", "--hard", ws.baselineSha);

      // 6. Acceptance evidence tampered on disk -> blocks delivery.
      const originalReview = await readFile(seeded.reviewReportAbsPath, "utf8");
      await writeFile(seeded.reviewReportAbsPath, `${originalReview}\n`, "utf8");
      await assert.rejects(
        () => harness.deliverer.execute(seeded.taskId, "idem-drift-ev", buildExecuteRequestFromPreview(preview)),
        (err: unknown) => err instanceof GitDeliveryError && (err.status === 409 || err.status === 403),
      );
      await writeFile(seeded.reviewReportAbsPath, originalReview, "utf8");

      // 7. Candidate diff tampered on disk -> blocks delivery.
      const originalDiff = await readFile(seeded.diffAbsPath, "utf8");
      await writeFile(seeded.diffAbsPath, `${originalDiff}\n`, "utf8");
      await assert.rejects(
        () => harness.deliverer.execute(seeded.taskId, "idem-drift-diff", buildExecuteRequestFromPreview(preview)),
        (err: unknown) => err instanceof GitDeliveryError && (err.status === 409 || err.status === 403),
      );
      await writeFile(seeded.diffAbsPath, originalDiff, "utf8");

      // Nothing was ever pushed to either bare remote.
      assert.equal(listBareRemoteBranches(ws.bareRemoteDir).size, 1);
      assert.equal(listBareRemoteBranches(secondBare).size, 0);
    } finally {
      await harness.close();
      await ws.cleanup();
    }
  });

  it("rejects overwriting existing remote branches including fast-forward and race-created branches", async () => {
    const ws = await createV05ATestWorkspace();
    let injectRaceBranch = false;
    const harness = openDelivererHarness(ws, {
      mode: "local_bare_test_remote",
      allowedBareRemoteRoot: ws.rootDir,
      testHooks: {
        beforePush: (record) => {
          if (injectRaceBranch) {
            git(ws.bareRemoteDir, "update-ref", record.targetRef, ws.baselineSha);
          }
        },
      },
    });
    try {
      const seeded = await seedSupervisedDeliveryTask(ws, { key: "v05a-branch-conflict" });
      const initialPreview = await harness.deliverer.preview(seeded.taskId);
      const conflictBranch = initialPreview.target.defaultBranch;

      // 1. Pre-existing branch on remote (pointing to baselineSha, which would be a fast-forward!).
      git(ws.bareRemoteDir, "update-ref", `refs/heads/${conflictBranch}`, ws.baselineSha);
      const conflictPreview = await harness.deliverer.preview(seeded.taskId, { targetBranch: conflictBranch });
      assert.equal(conflictPreview.target.remoteBranchState, "exists");
      assert.equal(conflictPreview.canDeliver, false);
      await assert.rejects(
        () => harness.deliverer.execute(seeded.taskId, "idem-conflict-pre", buildExecuteRequestFromPreview(conflictPreview)),
        (err: unknown) => err instanceof GitDeliveryError && err.status === 409 && err.code === "delivery_branch_conflict",
      );
      assert.equal(listBareRemoteBranches(ws.bareRemoteDir).get(`refs/heads/${conflictBranch}`), ws.baselineSha);

      // 2. Race condition: pick fresh branch, create it right before push -> conditional create refuses overwrite.
      const raceBranch = `${conflictBranch}-race`;
      const racePreview = await harness.deliverer.preview(seeded.taskId, { targetBranch: raceBranch });
      assert.equal(racePreview.canDeliver, true);
      injectRaceBranch = true;
      await assert.rejects(
        () => harness.deliverer.execute(seeded.taskId, "idem-conflict-race", buildExecuteRequestFromPreview(racePreview)),
        (err: unknown) => err instanceof GitDeliveryError && err.status === 409 && err.code === "delivery_branch_conflict",
      );
      injectRaceBranch = false;
      assert.equal(listBareRemoteBranches(ws.bareRemoteDir).get(`refs/heads/${raceBranch}`), ws.baselineSha);
      assert.equal(harness.stateStore.getTask(seeded.taskId)?.status, "ready_for_delivery");

      // 3. Switching to a clean branch succeeds cleanly.
      const cleanBranch = `${conflictBranch}-clean`;
      const cleanPreview = await harness.deliverer.preview(seeded.taskId, { targetBranch: cleanBranch });
      const ok = await harness.deliverer.execute(seeded.taskId, "idem-conflict-clean", buildExecuteRequestFromPreview(cleanPreview));
      assert.equal(ok.delivery.status, "pushed");
      assert.equal(listBareRemoteBranches(ws.bareRemoteDir).get(`refs/heads/${cleanBranch}`), ok.delivery.commitSha);
    } finally {
      await harness.close();
      await ws.cleanup();
    }
  });

  it("enforces idempotency across duplicate clicks, key conflicts, and concurrent requests", async () => {
    const ws = await createV05ATestWorkspace();
    let releaseIntentBarrier: (() => void) | null = null;
    let intentReached = false;
    const harness = openDelivererHarness(ws, {
      mode: "local_bare_test_remote",
      allowedBareRemoteRoot: ws.rootDir,
      testHooks: {
        afterIntentPersisted: async () => {
          if (!intentReached) {
            intentReached = true;
            await new Promise<void>((resolve) => {
              releaseIntentBarrier = resolve;
            });
          }
        },
      },
    });
    try {
      const seeded = await seedSupervisedDeliveryTask(ws, { key: "v05a-concurrency" });
      const preview = await harness.deliverer.preview(seeded.taskId);
      const req = buildExecuteRequestFromPreview(preview);

      const p1 = harness.deliverer.execute(seeded.taskId, "idem-concurrent-same", req);
      while (!intentReached) {
        await new Promise((r) => setTimeout(r, 10));
      }
      const pSameKey = harness.deliverer.execute(seeded.taskId, "idem-concurrent-same", req);
      const pOtherKey = harness.deliverer.execute(seeded.taskId, "idem-concurrent-other", req);
      releaseIntentBarrier!();

      const [r1, rSame, rOther] = await Promise.allSettled([p1, pSameKey, pOtherKey]);
      assert.equal(r1.status, "fulfilled");
      assert.equal(rSame.status, "fulfilled");
      assert.equal(rOther.status, "rejected");
      if (r1.status === "fulfilled" && rSame.status === "fulfilled") {
        assert.equal(r1.value.idempotentReplay, false);
        assert.equal(rSame.value.idempotentReplay, true);
        assert.equal(rSame.value.delivery.deliveryId, r1.value.delivery.deliveryId);
        assert.equal(rSame.value.delivery.commitSha, r1.value.delivery.commitSha);
      }
      if (rOther.status === "rejected") {
        assert.ok(rOther.reason instanceof GitDeliveryError && rOther.reason.status === 409 && rOther.reason.code === "delivery_in_progress");
      }

      const replay = await harness.deliverer.execute(seeded.taskId, "idem-concurrent-same", req);
      assert.equal(replay.idempotentReplay, true);
      assert.equal(listGitDeliveries(harness.stateStore, seeded.taskId).length, 1);

      await assert.rejects(
        () => harness.deliverer.execute(seeded.taskId, "idem-concurrent-same", { ...req, commitMessage: "feat: 篡改重放载荷" }),
        (err: unknown) => err instanceof GitDeliveryError && err.status === 409 && err.code === "idempotency_key_conflict",
      );
    } finally {
      await harness.close();
      await ws.cleanup();
    }
  });

  it("recovers safely after crash: reconciles remote SHA first, retries exact same commit when absent, and blocks on remote conflict", async () => {
    const ws = await createV05ATestWorkspace();
    // Case A: Crash AFTER push landed on remote BEFORE SQLite updated.
    const crashAfterPush = openDelivererHarness(ws, {
      mode: "local_bare_test_remote",
      allowedBareRemoteRoot: ws.rootDir,
      testHooks: {
        afterPushSucceededBeforePersist: () => {
          throw new Error("Simulated process crash after remote accepted push");
        },
      },
    });
    try {
      const taskA = await seedSupervisedDeliveryTask(ws, { key: "v05a-crash-after-push" });
      const previewA = await crashAfterPush.deliverer.preview(taskA.taskId);
      await assert.rejects(
        () => crashAfterPush.deliverer.execute(taskA.taskId, "idem-crash-a", buildExecuteRequestFromPreview(previewA)),
        /Simulated process crash/,
      );
      const midRow = listGitDeliveries(crashAfterPush.stateStore, taskA.taskId)[0]!;
      assert.equal(midRow.status, "pushing");
      assert.ok(midRow.commitSha);
      await crashAfterPush.close();

      const restartedA = openDelivererHarness(ws);
      try {
        const recSummary = restartedA.deliverer.recoverOnStartup();
        assert.equal(recSummary.flaggedInspectionCount, 1);
        assert.equal(restartedA.stateStore.getTask(taskA.taskId)?.status, "needs_inspection");

        const reconciled = await restartedA.deliverer.reconcile(taskA.taskId);
        assert.equal(reconciled.outcome, "reconciled_pushed");
        assert.equal(reconciled.delivery?.status, "pushed");
        assert.equal(reconciled.delivery?.commitSha, midRow.commitSha);
        assert.equal(restartedA.stateStore.getTask(taskA.taskId)?.status, "completed");
        assert.equal(listGitDeliveries(restartedA.stateStore, taskA.taskId).length, 1);
      } finally {
        await restartedA.close();
      }

      // Case B: Crash AFTER commit & bundle persisted BEFORE push executed.
      const crashAfterCommit = openDelivererHarness(ws, {
        mode: "local_bare_test_remote",
        allowedBareRemoteRoot: ws.rootDir,
        testHooks: {
          afterCommitPersisted: () => {
            throw new Error("Simulated process crash before push");
          },
        },
      });
      const taskB = await seedSupervisedDeliveryTask(ws, { key: "v05a-crash-after-commit" });
      const previewB = await crashAfterCommit.deliverer.preview(taskB.taskId);
      await assert.rejects(
        () => crashAfterCommit.deliverer.execute(taskB.taskId, "idem-crash-b", buildExecuteRequestFromPreview(previewB)),
        /Simulated process crash before push/,
      );
      const committedRow = listGitDeliveries(crashAfterCommit.stateStore, taskB.taskId)[0]!;
      assert.equal(committedRow.status, "committed");
      assert.ok(committedRow.commitSha);
      const originalCommitSha = committedRow.commitSha!;
      await crashAfterCommit.close();

      const restartedB = openDelivererHarness(ws);
      try {
        restartedB.deliverer.recoverOnStartup();
        await assert.rejects(
          () =>
            restartedB.deliverer.retryPush(taskB.taskId, "idem-blind-retry", {
              humanConfirmed: true,
              deliveryId: committedRow.deliveryId,
              expectedCommitSha: originalCommitSha,
              expectedRemoteFingerprint: committedRow.remoteFingerprint,
              expectedTargetBranch: committedRow.targetBranch,
              expectedRetryToken: "rtok-unverified-placeholder",
            }),
          (err: unknown) => err instanceof GitDeliveryError && err.status === 409 && err.code === "delivery_reconcile_required",
        );

        const recB = await restartedB.deliverer.reconcile(taskB.taskId);
        assert.equal(recB.outcome, "remote_absent_retryable");
        assert.equal(recB.delivery?.canRetrySameCommit, true);
        assert.ok(recB.delivery?.retryToken);

        const retried = await restartedB.deliverer.retryPush(taskB.taskId, "idem-verified-retry", {
          humanConfirmed: true,
          deliveryId: committedRow.deliveryId,
          expectedCommitSha: originalCommitSha,
          expectedRemoteFingerprint: committedRow.remoteFingerprint,
          expectedTargetBranch: committedRow.targetBranch,
          expectedRetryToken: recB.delivery!.retryToken!,
        });
        assert.equal(retried.delivery.status, "pushed");
        assert.equal(retried.delivery.commitSha, originalCommitSha);
        assert.equal(listBareRemoteBranches(ws.bareRemoteDir).get(committedRow.targetRef), originalCommitSha);
        assert.equal(listGitDeliveries(restartedB.stateStore, taskB.taskId).length, 1);
      } finally {
        await restartedB.close();
      }

      // Case C: Remote conflict during reconcile -> blocks retry.
      const crashBeforeConflict = openDelivererHarness(ws, {
        mode: "local_bare_test_remote",
        allowedBareRemoteRoot: ws.rootDir,
        testHooks: {
          afterCommitPersisted: () => {
            throw new Error("Crash before remote conflict");
          },
        },
      });
      const taskC = await seedSupervisedDeliveryTask(ws, { key: "v05a-remote-conflict" });
      const previewC = await crashBeforeConflict.deliverer.preview(taskC.taskId);
      await assert.rejects(
        () => crashBeforeConflict.deliverer.execute(taskC.taskId, "idem-crash-c", buildExecuteRequestFromPreview(previewC)),
        /Crash before remote conflict/,
      );
      const rowC = listGitDeliveries(crashBeforeConflict.stateStore, taskC.taskId)[0]!;
      await crashBeforeConflict.close();
      // External actor creates the same ref on remote with baselineSha.
      git(ws.bareRemoteDir, "update-ref", rowC.targetRef, ws.baselineSha);

      const restartedC = openDelivererHarness(ws);
      try {
        restartedC.deliverer.recoverOnStartup();
        const recC = await restartedC.deliverer.reconcile(taskC.taskId);
        assert.equal(recC.outcome, "remote_conflict");
        assert.equal(recC.delivery?.canRetrySameCommit, false);
        assert.equal(recC.delivery?.remoteHeadSha, ws.baselineSha);
        await assert.rejects(
          () =>
            restartedC.deliverer.retryPush(taskC.taskId, "idem-retry-conflict", {
              humanConfirmed: true,
              deliveryId: rowC.deliveryId,
              expectedCommitSha: rowC.commitSha!,
              expectedRemoteFingerprint: rowC.remoteFingerprint,
              expectedTargetBranch: rowC.targetBranch,
              expectedRetryToken: "rtok-conflict-placeholder",
            }),
          (err: unknown) => err instanceof GitDeliveryError && err.status === 409 && err.code === "delivery_reconcile_required",
        );
      } finally {
        await restartedC.close();
      }

      // Case D: Commit-time tree mismatch aborts before push.
      const treeMismatch = openDelivererHarness(ws, {
        mode: "local_bare_test_remote",
        allowedBareRemoteRoot: ws.rootDir,
        testHooks: {
          overrideCommitTreeSha: () => git(ws.userRepoDir, "rev-parse", `${ws.baselineSha}^{tree}`),
        },
      });
      try {
        const taskD = await seedSupervisedDeliveryTask(ws, { key: "v05a-tree-mismatch" });
        const previewD = await treeMismatch.deliverer.preview(taskD.taskId);
        await assert.rejects(
          () => treeMismatch.deliverer.execute(taskD.taskId, "idem-tree-mismatch", buildExecuteRequestFromPreview(previewD)),
          (err: unknown) => err instanceof GitDeliveryError && err.status === 409 && err.code === "delivery_commit_failed",
        );
        assert.equal(listBareRemoteBranches(ws.bareRemoteDir).has(previewD.target.targetRef), false);
        assert.equal(treeMismatch.stateStore.getTask(taskD.taskId)?.status, "ready_for_delivery");
      } finally {
        await treeMismatch.close();
      }
    } finally {
      await ws.cleanup();
    }
  });
});
