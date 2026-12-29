import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmod, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { DeliveryExecuteRequest, DeliveryPreviewView } from "../../shared/contracts/delivery.js";
import {
  GitDeliverer, GitDeliveryError, inspectGitRemote, listGitDeliveries, redactRemoteUrl,
  type GitDelivererPolicyOptions,
} from "../../src/delivery/index.js";
import { RoleConfigService, type ProjectConfigurationContext } from "../../src/config/roleConfigService.js";
import { RoleConfigStore } from "../../src/config/roleConfigStore.js";
import { SqliteStateStore } from "../../src/storage/stateStore.js";
import { ProjectService, WorkbenchStore } from "../../src/workbench/server.js";
import { WorkbenchReviewService } from "../../src/workbench/reviewService.js";
import { WorkbenchTaskService } from "../../src/workbench/taskService.js";
import {
  createV05ATestWorkspace, listBareRemoteBranches, seedSupervisedDeliveryTask,
  type V05ADeliveryTestWorkspace,
} from "../helpers/v05aDeliveryFixture.js";

const TEST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..");
const WORKER_SCRIPT = path.join(TEST_DIR, "v05bConcurrentDeliveryWorker.js");

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      LC_ALL: "C",
      GIT_AUTHOR_NAME: "Test Author",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test Author",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
  }).trim();
}

interface Harness {
  readonly deliverer: GitDeliverer;
  readonly stateStore: SqliteStateStore;
  readonly close: () => Promise<void>;
}

function openHarness(ws: V05ADeliveryTestWorkspace, policyOverrides?: Partial<GitDelivererPolicyOptions>): Harness {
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
    policy: {
      mode: "local_bare_test_remote",
      allowedBareRemoteRoot: ws.rootDir,
      ...policyOverrides,
    },
  });
  return {
    deliverer,
    stateStore,
    close: async () => {
      await taskService.close();
      stateStore.close();
      roleStore.close();
      store.close();
    },
  };
}

function buildExecuteRequest(preview: DeliveryPreviewView): DeliveryExecuteRequest {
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
  };
}

function spawnWorker(payload: Record<string, unknown>): {
  readonly child: ReturnType<typeof spawn>;
  readonly done: Promise<{ readonly exitCode: number | null; readonly stdout: string; readonly stderr: string; readonly parsed: Record<string, unknown> | null }>;
} {
  const child = spawn(process.execPath, [WORKER_SCRIPT, JSON.stringify(payload)], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const done = new Promise<{ readonly exitCode: number | null; readonly stdout: string; readonly stderr: string; readonly parsed: Record<string, unknown> | null }>((resolve) => {
    child.on("close", (code) => {
      let parsed: Record<string, unknown> | null = null;
      const line = stdout.trim().split(/\r?\n/).filter(Boolean).at(-1);
      if (line) {
        try {
          parsed = JSON.parse(line) as Record<string, unknown>;
        } catch {
          parsed = null;
        }
      }
      resolve({ exitCode: code, stdout, stderr, parsed });
    });
  });
  return { child, done };
}

describe("V05-A / V05-B Joint Review 8-item Regression Suite", () => {
  it("P1-1: stages .gitignore-matched candidate files and independently verifies commit tree files, paths, and contents", async () => {
    const ws = await createV05ATestWorkspace();
    try {
      // Add a .gitignore that ignores src/generated.ts and commit it as the new baseline.
      await writeFile(path.join(ws.userRepoDir, ".gitignore"), "src/generated.ts\n", "utf8");
      git(ws.userRepoDir, "add", ".gitignore");
      git(ws.userRepoDir, "commit", "-m", "chore: add gitignore for generated output");
      const newBaselineSha = git(ws.userRepoDir, "rev-parse", "HEAD");
      git(ws.userRepoDir, "push", "origin", "main");

      const generatedContent = "export const GENERATED_TOKEN = 'v05-ignored-file-preserved';\n";
      const seeded = await seedSupervisedDeliveryTask(ws, {
        key: "p1-1-gitignore",
        baselineRef: newBaselineSha,
        extraFiles: { "src/generated.ts": generatedContent },
      });

      const h = openHarness(ws);
      try {
        const prev = await h.deliverer.preview(seeded.taskId, {
          targetBranch: "soloforge/p1-1-gitignore",
          commitMessage: "feat: 交付包含被忽略路径的已验收候选",
        });
        assert.equal(prev.canDeliver, true, `expected deliverable, blockers=${JSON.stringify(prev.blockers)}`);
        const res = await h.deliverer.execute(seeded.taskId, "idem-p1-1", buildExecuteRequest(prev));
        assert.equal(res.delivery.status, "pushed");
        const commitSha = res.delivery.commitSha!;

        // Independently inspect the bare remote commit tree: src/generated.ts MUST be present with exact content!
        const treeFiles = git(ws.bareRemoteDir, "ls-tree", "-r", "--name-only", commitSha).split(/\r?\n/).filter(Boolean);
        assert.ok(treeFiles.includes("src/generated.ts"), `commit tree missed .gitignore-matched file: ${JSON.stringify(treeFiles)}`);
        const committedGenerated = git(ws.bareRemoteDir, "show", `${commitSha}:src/generated.ts`);
        assert.equal(`${committedGenerated}\n`, generatedContent);
      } finally {
        await h.close();
      }

      // 1b. If accepted candidate changed_files disagrees with patch files, preview/delivery MUST block.
      const seededMismatch = await seedSupervisedDeliveryTask(ws, {
        key: "p1-1-file-mismatch",
        baselineRef: newBaselineSha,
      });
      const hMis = openHarness(ws);
      try {
        hMis.stateStore.runInTransactionWithConnection((db) => {
          db.prepare("UPDATE candidates SET changed_files_json = ? WHERE candidate_id = ?").run(
            JSON.stringify(["src/greeting.ts", "src/missing.ts"]),
            seededMismatch.candidateId,
          );
        });
        const prevMis = await hMis.deliverer.preview(seededMismatch.taskId, {
          targetBranch: "soloforge/p1-1-mismatch",
          commitMessage: "feat: 候选文件清单不一致应被拦截",
        });
        assert.equal(prevMis.canDeliver, false);
        assert.equal(prevMis.candidate.candidateTreeVerified, false);
        assert.ok(prevMis.blockers.some((b) => b.code === "delivery_candidate_tree_invalid"));
      } finally {
        await hMis.close();
      }
    } finally {
      await ws.cleanup();
    }
  });

  it("P1-2: freezes full 40-char baseline SHA, forbids symbolic refs, and re-verifies HEAD + baseline + approval before retryPush", async () => {
    // 2a. Symbolic baselineRef ("main") MUST be rejected.
    const wsSym = await createV05ATestWorkspace();
    try {
      const seededSym = await seedSupervisedDeliveryTask(wsSym, {
        key: "p1-2-symbolic",
        baselineRef: "main",
      });
      const hSym = openHarness(wsSym);
      try {
        const prevSym = await hSym.deliverer.preview(seededSym.taskId, {
          targetBranch: "soloforge/p1-2-symbolic",
          commitMessage: "feat: 符号基线引用应被阻止",
        });
        assert.equal(prevSym.canDeliver, false, "symbolic baselineRef must not be deliverable");
        assert.ok(
          prevSym.blockers.some((b) => b.code === "delivery_baseline_not_frozen"),
          `expected delivery_baseline_not_frozen blocker, got ${JSON.stringify(prevSym.blockers)}`,
        );
      } finally {
        await hSym.close();
      }
    } finally {
      await wsSym.cleanup();
    }

    // 2b. HEAD drift before retryPush MUST block retryPush.
    const wsRetryDrift = await createV05ATestWorkspace();
    try {
      const seeded = await seedSupervisedDeliveryTask(wsRetryDrift, { key: "p1-2-retry-head" });
      const h1 = openHarness(wsRetryDrift, {
        testHooks: {
          afterCommitPersisted: () => {
            throw new Error("crash after commit");
          },
        },
      });
      try {
        const prev = await h1.deliverer.preview(seeded.taskId, {
          targetBranch: "soloforge/p1-2-retry-head",
          commitMessage: "feat: 重推前 HEAD 漂移阻断演练",
        });
        await assert.rejects(() => h1.deliverer.execute(seeded.taskId, "idem-p1-2-crash", buildExecuteRequest(prev)));
      } finally {
        await h1.close();
      }

      const h2 = openHarness(wsRetryDrift);
      try {
        h2.deliverer.recoverOnStartup();
        const rec = await h2.deliverer.reconcile(seeded.taskId);
        assert.equal(rec.outcome, "remote_absent_retryable");
        const row = rec.delivery!;
        assert.ok(row.retryToken);

        // Advance repo HEAD after reconcile, before retryPush.
        await writeFile(path.join(wsRetryDrift.userRepoDir, "HEAD_MOVED.md"), "head moved\n", "utf8");
        git(wsRetryDrift.userRepoDir, "add", "HEAD_MOVED.md");
        git(wsRetryDrift.userRepoDir, "commit", "-m", "advance HEAD before retryPush");

        await assert.rejects(
          () =>
            h2.deliverer.retryPush(seeded.taskId, "idem-p1-2-retry", {
              humanConfirmed: true,
              deliveryId: row.deliveryId,
              expectedCommitSha: row.commitSha!,
              expectedRemoteFingerprint: row.remoteFingerprint,
              expectedTargetBranch: row.targetBranch,
              expectedRetryToken: row.retryToken!,
            }),
          (err: unknown) => err instanceof GitDeliveryError && err.status === 409 && err.code === "delivery_snapshot_changed",
        );
        assert.equal(listBareRemoteBranches(wsRetryDrift.bareRemoteDir).has("refs/heads/soloforge/p1-2-retry-head"), false);
      } finally {
        await h2.close();
      }
    } finally {
      await wsRetryDrift.cleanup();
    }
  });

  it("blocks retry if the verified bundle disappears after the final remote precheck", async () => {
    const ws = await createV05ATestWorkspace();
    let file = "";
    const h = openHarness(ws, { testHooks: {
      afterCommitPersisted: () => { throw new Error("interrupted"); },
      afterPushPreCheck: async () => { await rename(file, file + ".offline"); },
    } });
    try {
      const { taskId } = await seedSupervisedDeliveryTask(ws);
      const preview = await h.deliverer.preview(taskId);
      await assert.rejects(h.deliverer.execute(taskId, "first", buildExecuteRequest(preview)), /interrupted/);
      h.deliverer.recoverOnStartup();
      const { delivery } = await h.deliverer.reconcile(taskId);
      assert.ok(delivery?.retryToken && delivery.commitSha && delivery.bundleRelPath);
      file = path.join(ws.evidenceBaseDir, delivery.bundleRelPath);
      await assert.rejects(h.deliverer.retryPush(taskId, "retry", {
        humanConfirmed: true, deliveryId: delivery.deliveryId, expectedCommitSha: delivery.commitSha,
        expectedRemoteFingerprint: delivery.remoteFingerprint, expectedTargetBranch: delivery.targetBranch,
        expectedRetryToken: delivery.retryToken,
      }), (err: unknown) => err instanceof GitDeliveryError && err.code === "delivery_bundle_missing");
      assert.equal(listBareRemoteBranches(ws.bareRemoteDir).has(delivery.targetRef), false);
      const current = (await h.deliverer.preview(taskId)).activeDelivery;
      assert.equal(current?.status, "needs_inspection");
      assert.equal(current.retryToken, null);
      assert.equal(current.commitSha, delivery.commitSha);
    } finally {
      await h.close();
      await ws.cleanup();
    }
  });

  for (const change of ["symref", "replace"] as const) {
    for (const retry of [false, true]) {
      it("guards " + change + " after precheck on " + (retry ? "retry" : "first push"), async () => {
        const ws = await createV05ATestWorkspace();
        const bare = path.join(ws.rootDir, "empty.git");
        const initBare = () => git(ws.rootDir, "init", "--bare", "-b", "main", bare);
        initBare();
        git(ws.userRepoDir, "remote", "set-url", "origin", bare);
        const replace = async () => { await rename(bare, bare + ".old"); initBare(); };
        const ref = "refs/heads/soloforge/approved";
        let injected = false;
        const h = openHarness(ws, { testHooks: {
          afterCommitPersisted: () => { if (retry) throw new Error("interrupted"); },
          afterPushPreCheck: async () => {
            if (change === "replace") await replace();
            else git(bare, "symbolic-ref", ref, "refs/heads/main");
            injected = true;
          },
        } });
        try {
          const { taskId } = await seedSupervisedDeliveryTask(ws);
          const preview = () => h.deliverer.preview(taskId, { targetBranch: "soloforge/approved" });
          const approved = await preview();
          assert.ok(approved.canDeliver);
          const submit = () => h.deliverer.execute(taskId, "first", buildExecuteRequest(approved));
          const changed = (err: unknown) => err instanceof GitDeliveryError && err.code === "delivery_snapshot_changed";
          if (retry) {
            await assert.rejects(submit, /interrupted/);
            h.deliverer.recoverOnStartup();
            if (change === "replace") {
              await replace();
              const stale = await h.deliverer.reconcile(taskId);
              assert.equal(stale.delivery?.failureCode, "delivery_remote_mismatch");
              assert.equal(stale.delivery?.retryToken, null);
              await rename(bare, bare + ".other");
              await rename(bare + ".old", bare);
            } else {
              git(bare, "symbolic-ref", ref, "refs/heads/main");
              const blocked = await h.deliverer.reconcile(taskId);
              assert.equal(blocked.delivery?.retryToken, null);
              assert.equal(blocked.outcome, "remote_unreachable");
              git(bare, "symbolic-ref", "--delete", ref);
            }
            const { delivery } = await h.deliverer.reconcile(taskId);
            assert.ok(delivery?.retryToken && delivery.commitSha);
            await assert.rejects(h.deliverer.retryPush(taskId, "retry", {
              humanConfirmed: true, deliveryId: delivery.deliveryId,
              expectedCommitSha: delivery.commitSha, expectedRemoteFingerprint: delivery.remoteFingerprint,
              expectedTargetBranch: delivery.targetBranch, expectedRetryToken: delivery.retryToken,
            }), changed);
          } else {
            if (change === "replace") {
              await replace();
              assert.notEqual((await preview()).repository.remoteFingerprint, approved.repository.remoteFingerprint);
              await assert.rejects(submit, changed);
              await rename(bare, bare + ".other");
              await rename(bare + ".old", bare);
            } else {
              git(bare, "symbolic-ref", ref, "refs/heads/alias");
              git(bare, "symbolic-ref", "refs/heads/alias", "refs/heads/main");
              assert.equal((await preview()).canDeliver, false);
              git(bare, "symbolic-ref", "--delete", ref);
            }
            await assert.rejects(submit, changed);
          }
          assert.equal(injected, true);
          assert.equal(git(bare, "for-each-ref", "--format=%(refname)"), "");
          if (change === "symref") {
            assert.equal(git(bare, "symbolic-ref", ref), "refs/heads/main");
          } else {
            assert.equal(git(bare + ".old", "for-each-ref", "--format=%(refname)"), "");
          }
          assert.equal(listGitDeliveries(h.stateStore, taskId)[0]?.status, retry ? "needs_inspection" : "failed");
          assert.notEqual(h.stateStore.getTask(taskId)?.status, "completed");
        } finally {
          await h.close();
          await ws.cleanup();
        }
      });
    }
  }

  it("rejects redirection inside receive-pack after the final sender check", async () => {
    const ws = await createV05ATestWorkspace();
    const h = openHarness(ws);
    try {
      const { taskId } = await seedSupervisedDeliveryTask(ws);
      const preview = await h.deliverer.preview(taskId, { targetBranch: "approved" });
      const hook = path.join(ws.bareRemoteDir, "hooks", "pre-receive");
      await writeFile(hook, "#!/bin/sh\nset -eu\necho 'ref: refs/heads/other' > refs/heads/approved\n");
      await chmod(hook, 0o755);
      await assert.rejects(h.deliverer.execute(taskId, "receive", buildExecuteRequest(preview)),
        (err: unknown) => err instanceof GitDeliveryError && err.code === "delivery_push_unknown");
      assert.equal(git(ws.bareRemoteDir, "symbolic-ref", "refs/heads/approved"), "refs/heads/other");
      assert.equal(git(ws.bareRemoteDir, "for-each-ref", "--format=%(refname)"), "refs/heads/main");
      assert.equal(h.stateStore.getTask(taskId)?.status, "needs_inspection");
    } finally {
      await h.close();
      await ws.cleanup();
    }
  });

  for (const retry of [false, true]) {
    it(`stops ${retry ? "retry" : "first push"} on HEAD drift after remote precheck`, async () => {
      const ws = await createV05ATestWorkspace();
      let interrupt = retry;
      const h = openHarness(ws, {
        testHooks: {
          afterCommitPersisted: () => { if (interrupt) throw new Error("stop before push"); },
          afterPushPreCheck: () => { git(ws.userRepoDir, "commit", "--allow-empty", "-m", "late drift"); },
        },
      });
      try {
        const { taskId } = await seedSupervisedDeliveryTask(ws);
        const prev = await h.deliverer.preview(taskId);
        const execute = () => h.deliverer.execute(taskId, "first", buildExecuteRequest(prev));
        const drift = (err: unknown) => err instanceof GitDeliveryError && err.code === "delivery_snapshot_changed";
        if (retry) {
          await assert.rejects(execute, /stop before push/);
          interrupt = false;
          h.deliverer.recoverOnStartup();
          const { delivery } = await h.deliverer.reconcile(taskId);
          assert.ok(delivery?.retryToken && delivery.commitSha);
          await assert.rejects(h.deliverer.retryPush(taskId, "retry", {
            humanConfirmed: true, deliveryId: delivery.deliveryId,
            expectedCommitSha: delivery.commitSha, expectedRemoteFingerprint: delivery.remoteFingerprint,
            expectedTargetBranch: delivery.targetBranch, expectedRetryToken: delivery.retryToken,
          }), drift);
        } else {
          await assert.rejects(execute, drift);
        }
        assert.equal(listBareRemoteBranches(ws.bareRemoteDir).size, 1);
        assert.equal(listGitDeliveries(h.stateStore, taskId)[0]?.status, retry ? "needs_inspection" : "failed");
      } finally {
        await h.close();
        await ws.cleanup();
      }
    });
  }

  for (const reconcile of [true, false]) {
    it(`rejects commit SHA substitution during ${reconcile ? "reconcile" : "push writeback"}`, async () => {
      const ws = await createV05ATestWorkspace();
      const { taskId } = await seedSupervisedDeliveryTask(ws);
      function changeCommit(): void {
        h.stateStore.runInTransactionWithConnection((db) => {
          db.prepare("UPDATE git_deliveries SET commit_sha = ? WHERE task_id = ?").run(ws.baselineSha, taskId);
        });
      }
      const h = openHarness(ws, {
        testHooks: {
          afterCommitPersisted: () => { if (reconcile) throw new Error("stop before push"); },
          afterPushSucceededBeforePersist: changeCommit,
        },
      });
      try {
        const prev = await h.deliverer.preview(taskId);
        const execute = () => h.deliverer.execute(taskId, "sha-check", buildExecuteRequest(prev));
        const corrupt = (err: unknown) => err instanceof GitDeliveryError && err.code === "delivery_record_corrupted";
        if (reconcile) {
          await assert.rejects(execute, /stop before push/);
          h.deliverer.recoverOnStartup();
          git(ws.bareRemoteDir, "update-ref", prev.target.targetRef, ws.baselineSha);
          changeCommit();
          await assert.rejects(h.deliverer.reconcile(taskId), corrupt);
        } else {
          await assert.rejects(execute, corrupt);
          const observed = listBareRemoteBranches(ws.bareRemoteDir).get(prev.target.targetRef);
          assert.ok(observed && observed !== ws.baselineSha);
          const row = listGitDeliveries(h.stateStore, taskId)[0]!;
          assert.equal(row.remoteHeadSha, observed);
          assert.equal(row.failureCode, "delivery_record_corrupted");
          assert.equal(row.retryToken, null);
        }
        assert.equal(listGitDeliveries(h.stateStore, taskId)[0]?.status, "needs_inspection");
        assert.equal(h.stateStore.getTask(taskId)?.status, "needs_inspection");
      } finally {
        await h.close();
        await ws.cleanup();
      }
    });
  }

  it("P1-3: rejects corrupted persisted delivery records (approval_key / target_ref / target_branch mismatch) on reconcile and retryPush", async () => {
    const ws = await createV05ATestWorkspace();
    try {
      const seeded = await seedSupervisedDeliveryTask(ws, { key: "p1-3-corrupt" });
      const h1 = openHarness(ws, {
        testHooks: {
          afterCommitPersisted: () => {
            throw new Error("crash after commit");
          },
        },
      });
      let deliveryId = "";
      let commitSha = "";
      let remoteFingerprint = "";
      let targetBranch = "";
      try {
        const prev = await h1.deliverer.preview(seeded.taskId, {
          targetBranch: "soloforge/p1-3-corrupt",
          commitMessage: "feat: 持久化记录篡改校验",
        });
        await assert.rejects(() => h1.deliverer.execute(seeded.taskId, "idem-p1-3", buildExecuteRequest(prev)));
        const row = listGitDeliveries(h1.stateStore, seeded.taskId)[0]!;
        deliveryId = row.deliveryId;
        commitSha = row.commitSha!;
        remoteFingerprint = row.remoteFingerprint;
        targetBranch = row.targetBranch;
      } finally {
        await h1.close();
      }

      const h2 = openHarness(ws);
      try {
        h2.deliverer.recoverOnStartup();
        // A syntactically valid snapshot digest still has to match the creation event.
        const original = listGitDeliveries(h2.stateStore, seeded.taskId)[0]!;
        h2.stateStore.runInTransactionWithConnection((db) => {
          db.prepare("UPDATE git_deliveries SET snapshot_digest = ? WHERE delivery_id = ?").run("0".repeat(64), deliveryId);
        });
        await assert.rejects(
          h2.deliverer.reconcile(seeded.taskId),
          (err: unknown) => err instanceof GitDeliveryError && err.code === "delivery_record_corrupted",
        );
        h2.stateStore.runInTransactionWithConnection((db) => {
          db.prepare("UPDATE git_deliveries SET snapshot_digest = ? WHERE delivery_id = ?").run(original.snapshotDigest, deliveryId);
          // Compatibility with creation events recorded before the binding digest was added.
          const changed = db.prepare(
            "UPDATE events SET payload_json = json_remove(payload_json, '$.commitBinding') WHERE task_id = ? AND event_type = 'delivery_commit_created'",
          ).run(seeded.taskId);
          assert.equal(changed.changes, 1);
        });
        const validRec = await h2.deliverer.reconcile(seeded.taskId);
        assert.equal(validRec.outcome, "remote_absent_retryable");
        const validToken = validRec.delivery!.retryToken!;

        // 3a. Tamper target_ref in SQLite to refs/heads/main while target_branch stays soloforge/p1-3-corrupt.
        h2.stateStore.runInTransactionWithConnection((db) => {
          db.prepare("UPDATE git_deliveries SET target_ref = 'refs/heads/main' WHERE delivery_id = ?").run(deliveryId);
        });
        await assert.rejects(
          () => h2.deliverer.reconcile(seeded.taskId),
          (err: unknown) => err instanceof GitDeliveryError && err.status === 409 && err.code === "delivery_record_corrupted",
        );
        await assert.rejects(
          () =>
            h2.deliverer.retryPush(seeded.taskId, "idem-p1-3-retry-ref", {
              humanConfirmed: true,
              deliveryId,
              expectedCommitSha: commitSha,
              expectedRemoteFingerprint: remoteFingerprint,
              expectedTargetBranch: targetBranch,
              expectedRetryToken: validToken,
            }),
          (err: unknown) => err instanceof GitDeliveryError && err.status === 409 && err.code === "delivery_record_corrupted",
        );

        // 3b. Restore target_ref, tamper approval_key -> MUST also be rejected without writing to remote or DB!
        h2.stateStore.runInTransactionWithConnection((db) => {
          db.prepare("UPDATE git_deliveries SET target_ref = ?, approval_key = ? WHERE delivery_id = ?").run(
            `refs/heads/${targetBranch}`,
            "0".repeat(64),
            deliveryId,
          );
        });
        await assert.rejects(
          () => h2.deliverer.reconcile(seeded.taskId),
          (err: unknown) => err instanceof GitDeliveryError && err.status === 409 && err.code === "delivery_record_corrupted",
        );
        await assert.rejects(
          () =>
            h2.deliverer.retryPush(seeded.taskId, "idem-p1-3-retry-approval", {
              humanConfirmed: true,
              deliveryId,
              expectedCommitSha: commitSha,
              expectedRemoteFingerprint: remoteFingerprint,
              expectedTargetBranch: targetBranch,
              expectedRetryToken: validToken,
            }),
          (err: unknown) => err instanceof GitDeliveryError && err.status === 409 && err.code === "delivery_record_corrupted",
        );
        assert.equal(listBareRemoteBranches(ws.bareRemoteDir).size, 1, "corrupted record must never push to remote");
      } finally {
        await h2.close();
      }
    } finally {
      await ws.cleanup();
    }
  });

  it("P1-4: protects active cross-process delivery from startup recovery/reconcile and fences deposed executors", async () => {
    // 4a. Live cross-process delivery MUST NOT be hijacked by startup recovery or reconcile.
    const ws = await createV05ATestWorkspace();
    try {
      const seeded = await seedSupervisedDeliveryTask(ws, { key: "p1-4-lease" });
      const hPrev = openHarness(ws);
      let req: DeliveryExecuteRequest;
      try {
        const prev = await hPrev.deliverer.preview(seeded.taskId, {
          targetBranch: "soloforge/p1-4-lease",
          commitMessage: "feat: 跨实例执行权租约保护演练",
        });
        req = buildExecuteRequest(prev);
      } finally {
        await hPrev.close();
      }

      const workerA = spawnWorker({
        action: "execute",
        dbPath: ws.dbPath,
        evidenceBaseDir: ws.evidenceBaseDir,
        allowedBareRemoteRoot: ws.rootDir,
        taskId: seeded.taskId,
        idempotencyKey: "idem-p1-4-worker-a",
        request: req,
        delayBeforeCommitMs: 1200,
      });

      const hB = openHarness(ws);
      try {
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          const rows = listGitDeliveries(hB.stateStore, seeded.taskId);
          if (rows.length > 0 && rows[0]!.status === "intent") break;
          await new Promise((r) => setTimeout(r, 40));
        }
        assert.equal(listGitDeliveries(hB.stateStore, seeded.taskId)[0]?.status, "intent");

        const recovery = hB.deliverer.recoverOnStartup();
        assert.equal(recovery.recoveredIntentCount, 0, "recoverOnStartup must NOT hijack an active live cross-process intent");
        assert.equal(recovery.flaggedInspectionCount, 0);
        assert.equal(recovery.skippedActiveCount, 1);

        await assert.rejects(
          () => hB.deliverer.reconcile(seeded.taskId),
          (err: unknown) => err instanceof GitDeliveryError && err.status === 409 && err.code === "delivery_in_progress",
        );

        const resA = await workerA.done;
        assert.equal(resA.exitCode, 0, `Worker A stderr: ${resA.stderr}`);
        assert.equal(resA.parsed?.["ok"], true, `Worker A result: ${JSON.stringify(resA.parsed)}`);
        assert.equal(resA.parsed?.["status"], "pushed");
        assert.ok(listBareRemoteBranches(ws.bareRemoteDir).has("refs/heads/soloforge/p1-4-lease"));
      } finally {
        await hB.close();
      }
    } finally {
      await ws.cleanup();
    }

    // 4b. Deposed executor (lease expired & taken over by startup recovery) MUST NOT push or write back!
    for (const checkpoint of ["beforePush", "afterPushPreCheck"] as const) {
      const wsFence = await createV05ATestWorkspace();
      try {
        const seededFence = await seedSupervisedDeliveryTask(wsFence, { key: "p1-4-fencing" });
        const hPeer = openHarness(wsFence, { instanceId: "peer-recovery-instance" });
        let peerRecovered = false;
        const hDeposed = openHarness(wsFence, {
          instanceId: "stalled-executor-instance",
          leaseTtlMs: 30_000,
          leaseHeartbeatIntervalMs: 0,
          testHooks: {
            [checkpoint]: async () => {
              // Start the short expiry window at the intended checkpoint, independent of Git setup time.
              const expiresAtMs = Date.now() + 200;
              hPeer.stateStore.runInTransactionWithConnection((db) => {
                const result = db.prepare(
                  "UPDATE git_deliveries SET lease_expires_at = ? WHERE task_id = ? AND status = 'pushing'",
                ).run(new Date(expiresAtMs).toISOString(), seededFence.taskId);
                assert.equal(result.changes, 1);
              });
              await new Promise((r) => setTimeout(r, Math.max(1, expiresAtMs - Date.now() + 100)));
              const summary = hPeer.deliverer.recoverOnStartup();
              assert.equal(summary.flaggedInspectionCount, 1);
              peerRecovered = true;
            },
          },
        });
        try {
          const prev = await hDeposed.deliverer.preview(seededFence.taskId, {
            targetBranch: "soloforge/p1-4-fenced",
            commitMessage: "feat: 失权执行者禁止继续推送或回写",
          });
          await assert.rejects(
            () => hDeposed.deliverer.execute(seededFence.taskId, "idem-p1-4-fenced", buildExecuteRequest(prev)),
            (err: unknown) => err instanceof GitDeliveryError && err.status === 409 && err.code === "delivery_lease_lost",
          );
          assert.equal(peerRecovered, true);
          assert.equal(listBareRemoteBranches(wsFence.bareRemoteDir).has("refs/heads/soloforge/p1-4-fenced"), false);
          const rowAfter = listGitDeliveries(hPeer.stateStore, seededFence.taskId)[0]!;
          assert.equal(rowAfter.status, "needs_inspection");
          assert.equal(rowAfter.failureCode, "delivery_push_unknown");
        } finally {
          await hDeposed.close();
          await hPeer.close();
        }
      } finally {
        await wsFence.cleanup();
      }
    }
  });

  it("P1-5: persists retryPush idempotency keys, binds & consumes retryToken atomically, and forbids cross-reconcile replay", async () => {
    const ws = await createV05ATestWorkspace();
    try {
      const seeded = await seedSupervisedDeliveryTask(ws, { key: "p1-5-retry-idem" });
      const h1 = openHarness(ws, {
        testHooks: {
          afterCommitPersisted: () => {
            throw new Error("crash after commit");
          },
        },
      });
      try {
        const prev = await h1.deliverer.preview(seeded.taskId, {
          targetBranch: "soloforge/p1-5-retry-idem",
          commitMessage: "feat: 重推幂等键持久化与跨核查防重放",
        });
        await assert.rejects(() => h1.deliverer.execute(seeded.taskId, "idem-p1-5-init", buildExecuteRequest(prev)));
      } finally {
        await h1.close();
      }

      // Install a pre-receive hook that rejects the first retryPush.
      const preReceive = path.join(ws.bareRemoteDir, "hooks", "pre-receive");
      await writeFile(preReceive, "#!/bin/sh\necho 'temporary reject' >&2\nexit 1\n", "utf8");
      await chmod(preReceive, 0o755);

      const h2 = openHarness(ws);
      try {
        h2.deliverer.recoverOnStartup();
        const rec1 = await h2.deliverer.reconcile(seeded.taskId);
        assert.equal(rec1.outcome, "remote_absent_retryable");
        const row1 = rec1.delivery!;
        const token1 = row1.retryToken!;
        assert.ok(token1);

        const firstRetryReq = {
          humanConfirmed: true as const,
          deliveryId: row1.deliveryId,
          expectedCommitSha: row1.commitSha!,
          expectedRemoteFingerprint: row1.remoteFingerprint,
          expectedTargetBranch: row1.targetBranch,
          expectedRetryToken: token1,
        };

        // Retry #1 fails with unknown push outcome -> retryToken1 consumed, "retry-k1" persisted.
        await assert.rejects(
          () => h2.deliverer.retryPush(seeded.taskId, "retry-k1", firstRetryReq),
          (err: unknown) => err instanceof GitDeliveryError && err.code === "delivery_push_unknown",
        );

        // Same key with DIFFERENT payload -> 409 idempotency_key_conflict.
        await assert.rejects(
          () =>
            h2.deliverer.retryPush(seeded.taskId, "retry-k1", {
              ...firstRetryReq,
              expectedRetryToken: "rtok-different-payload",
            }),
          (err: unknown) => err instanceof GitDeliveryError && err.status === 409 && err.code === "idempotency_key_conflict",
        );

        // Remove hook & run Reconcile #2 -> mints brand new token2.
        await rm(preReceive, { force: true });
        const rec2 = await h2.deliverer.reconcile(seeded.taskId);
        assert.equal(rec2.outcome, "remote_absent_retryable");
        const token2 = rec2.delivery!.retryToken!;
        assert.ok(token2 && token2 !== token1);

        // 5a. Replaying the SAME old Idempotency-Key "retry-k1" across reconciles MUST be rejected!
        await assert.rejects(
          () => h2.deliverer.retryPush(seeded.taskId, "retry-k1", firstRetryReq),
          (err: unknown) => err instanceof GitDeliveryError && err.status === 409 && err.code === "delivery_needs_inspection",
        );

        // 5b. Replaying stale token1 with a BRAND-NEW Idempotency-Key MUST also be rejected!
        await assert.rejects(
          () => h2.deliverer.retryPush(seeded.taskId, "retry-k-stale-token", firstRetryReq),
          (err: unknown) => err instanceof GitDeliveryError && err.status === 409 && err.code === "delivery_reconcile_required",
        );
        assert.equal(listBareRemoteBranches(ws.bareRemoteDir).has("refs/heads/soloforge/p1-5-retry-idem"), false);

        // 5c. Fresh key + token2 succeeds, and replaying the SAME pushed key+payload returns idempotentReplay: true!
        const secondRetryReq = { ...firstRetryReq, expectedRetryToken: token2 };
        const okRes = await h2.deliverer.retryPush(seeded.taskId, "retry-k2", secondRetryReq);
        assert.equal(okRes.idempotentReplay, false);
        assert.equal(okRes.delivery.status, "pushed");
        assert.equal(okRes.delivery.commitSha, row1.commitSha);

        const replayRes = await h2.deliverer.retryPush(seeded.taskId, "retry-k2", secondRetryReq);
        assert.equal(replayRes.idempotentReplay, true);
        assert.equal(replayRes.delivery.status, "pushed");
        assert.equal(replayRes.delivery.commitSha, row1.commitSha);
      } finally {
        await h2.close();
      }
    } finally {
      await ws.cleanup();
    }
  });

  it("P1-6: preserves original commit in needs_inspection when remote changes AFTER git push succeeded", async () => {
    const ws = await createV05ATestWorkspace();
    try {
      const seeded = await seedSupervisedDeliveryTask(ws, { key: "p1-6-post-push-change" });
      const h = openHarness(ws, {
        testHooks: {
          afterPushBeforePostCheck: ({ targetRef }) => {
            // Simulate remote ref being moved/replaced right AFTER git push succeeded, before postCheck.
            git(ws.bareRemoteDir, "update-ref", targetRef, ws.baselineSha);
          },
        },
      });
      try {
        const prev = await h.deliverer.preview(seeded.taskId, {
          targetBranch: "soloforge/p1-6-post-push",
          commitMessage: "feat: 区分实际写入后远端变化与推送前冲突",
        });
        await assert.rejects(
          () => h.deliverer.execute(seeded.taskId, "idem-p1-6", buildExecuteRequest(prev)),
          (err: unknown) =>
            err instanceof GitDeliveryError && err.code === "delivery_remote_changed_after_push",
        );

        // MUST stay in needs_inspection (NOT failed!), preserving original commitSha, forbidding a second commit!
        const rows = listGitDeliveries(h.stateStore, seeded.taskId);
        assert.equal(rows.length, 1);
        assert.equal(rows[0]!.status, "needs_inspection");
        assert.ok(rows[0]!.commitSha, "original commitSha must be preserved");
        assert.equal(h.stateStore.getTask(seeded.taskId)?.status, "needs_inspection");

        // Attempting to execute a second commit MUST be blocked with delivery_needs_inspection!
        await assert.rejects(
          () => h.deliverer.execute(seeded.taskId, "idem-p1-6-second", buildExecuteRequest(prev)),
          (err: unknown) => err instanceof GitDeliveryError && err.status === 409 && err.code === "delivery_needs_inspection",
        );
        assert.equal(listGitDeliveries(h.stateStore, seeded.taskId).length, 1);
      } finally {
        await h.close();
      }
    } finally {
      await ws.cleanup();
    }
  });

  it("P2-7: local_bare_test_remote rejects missing, unresolvable, non-directory, or non-temp allowedBareRemoteRoot", async () => {
    const ws = await createV05ATestWorkspace();
    try {
      const missingRoot = await inspectGitRemote(ws.userRepoDir, "origin", {
        mode: "local_bare_test_remote",
      });
      assert.equal(missingRoot.remoteAllowedByPolicy, false, "missing allowedBareRemoteRoot must be rejected");

      const nonExistentRoot = await inspectGitRemote(ws.userRepoDir, "origin", {
        mode: "local_bare_test_remote",
        allowedBareRemoteRoot: path.join(ws.rootDir, "does-not-exist-dir"),
      });
      assert.equal(nonExistentRoot.remoteAllowedByPolicy, false, "unresolvable allowedBareRemoteRoot must be rejected");

      const fileAsRoot = path.join(ws.rootDir, "not-a-dir.txt");
      await writeFile(fileAsRoot, "x", "utf8");
      const notDirRoot = await inspectGitRemote(ws.userRepoDir, "origin", {
        mode: "local_bare_test_remote",
        allowedBareRemoteRoot: fileAsRoot,
      });
      assert.equal(notDirRoot.remoteAllowedByPolicy, false, "non-directory allowedBareRemoteRoot must be rejected");

      const outsideTempRoot = await inspectGitRemote(ws.userRepoDir, "origin", {
        mode: "local_bare_test_remote",
        allowedBareRemoteRoot: REPO_ROOT,
      });
      assert.equal(outsideTempRoot.remoteAllowedByPolicy, false, "non-temp allowedBareRemoteRoot must be rejected");

      const validRoot = await inspectGitRemote(ws.userRepoDir, "origin", {
        mode: "local_bare_test_remote",
        allowedBareRemoteRoot: ws.rootDir,
      });
      assert.equal(validRoot.remoteAllowedByPolicy, true);
    } finally {
      await ws.cleanup();
    }
  });

  it("P2-8: separates remote identity fingerprint from display redaction, preserves SSH user, and leaks zero credentials", async () => {
    const scratch = await mkdtemp(path.join(os.tmpdir(), "sf-p2-8-"));
    try {
      git(scratch, "init", "-b", "main");

      git(scratch, "remote", "add", "ssh-alice", "ssh://alice@git.example.invalid/org/repo.git");
      git(scratch, "remote", "add", "ssh-bob", "ssh://bob@git.example.invalid/org/repo.git");
      git(scratch, "remote", "add", "ssh-alice-pw", "ssh://alice:TOP_SECRET_SSH_PW@git.example.invalid/org/repo.git");
      git(scratch, "remote", "add", "scp-git", "git@git.example.invalid:org/repo.git");
      git(scratch, "remote", "add", "scp-deploy", "deploy@git.example.invalid:org/repo.git");
      git(scratch, "remote", "add", "https-tok1", "https://x-access-token:ghp_1234567890abcdef@github.com/org/repo.git");
      git(scratch, "remote", "add", "https-tok2", "https://otheruser:mySecretPass99@github.com/org/repo.git?token=querySecret42");

      const alice = await inspectGitRemote(scratch, "ssh-alice", { mode: "disabled" });
      const bob = await inspectGitRemote(scratch, "ssh-bob", { mode: "disabled" });
      const alicePw = await inspectGitRemote(scratch, "ssh-alice-pw", { mode: "disabled" });
      const scpGit = await inspectGitRemote(scratch, "scp-git", { mode: "disabled" });
      const scpDeploy = await inspectGitRemote(scratch, "scp-deploy", { mode: "disabled" });
      const https1 = await inspectGitRemote(scratch, "https-tok1", { mode: "disabled" });
      const https2 = await inspectGitRemote(scratch, "https-tok2", { mode: "disabled" });

      assert.notEqual(alice.remoteFingerprint, bob.remoteFingerprint, "distinct SSH users must have distinct remote fingerprints");
      assert.equal(alice.remoteFingerprint, alicePw.remoteFingerprint, "SSH password must not change SSH remote identity fingerprint");
      assert.ok(alice.remoteUrlDisplay?.includes("alice@"), `expected SSH user preserved in display: ${String(alice.remoteUrlDisplay)}`);
      assert.ok(alicePw.remoteUrlDisplay?.includes("alice@"), `expected SSH user preserved in display: ${String(alicePw.remoteUrlDisplay)}`);
      assert.ok(!alicePw.remoteUrlDisplay?.includes("TOP_SECRET_SSH_PW"), "SSH password must never leak in display");

      git(scratch, "remote", "add", "absolute", "git@git.example.invalid:/org/repo.git");
      git(scratch, "remote", "add", "ssh-absolute", "ssh://git@git.example.invalid/org/repo.git");
      const allowRelative = { mode: "authorized_remote", allowedRemoteFingerprints: [scpGit.remoteFingerprint!] } as const;
      for (const name of ["absolute", "ssh-absolute"]) {
        const absolute = await inspectGitRemote(scratch, name, allowRelative);
        assert.notEqual(absolute.remoteFingerprint, scpGit.remoteFingerprint);
        assert.equal(absolute.remoteAllowedByPolicy, false);
      }
      assert.notEqual(scpGit.remoteFingerprint, scpDeploy.remoteFingerprint, "distinct SCP SSH users must have distinct fingerprints");
      assert.ok(scpGit.remoteUrlDisplay?.startsWith("git@"));
      assert.ok(scpDeploy.remoteUrlDisplay?.startsWith("deploy@"));

      assert.equal(https1.remoteFingerprint, https2.remoteFingerprint, "rotated HTTPS credentials for same repo must keep stable identity fingerprint");
      assert.ok(!https1.remoteUrlDisplay?.includes("ghp_1234567890abcdef"), "HTTPS PAT must never leak in display");
      assert.ok(!https1.remoteUrlDisplay?.includes("x-access-token"), "HTTPS username must never leak in display");
      assert.ok(!https2.remoteUrlDisplay?.includes("mySecretPass99"), "HTTPS password must never leak in display");
      assert.ok(!https2.remoteUrlDisplay?.includes("querySecret42"), "URL query token must never leak in display");
      assert.ok(!redactRemoteUrl("https://u:p@example.com/a/b.git").includes("p@"));
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });
});
