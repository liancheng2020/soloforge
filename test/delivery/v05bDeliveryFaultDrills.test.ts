import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { DeliveryExecuteRequest } from "../../shared/contracts/delivery.js";
import {
  GitDeliverer, GitDeliveryError, getGitDelivery, listGitDeliveries,
  recoverInterruptedGitDeliveriesOnStartup, type GitDelivererPolicyOptions,
} from "../../src/delivery/index.js";
import { resolveEvidencePath } from "../../src/security/redaction.js";
import { RoleConfigService, type ProjectConfigurationContext } from "../../src/config/roleConfigService.js";
import { RoleConfigStore } from "../../src/config/roleConfigStore.js";
import { SqliteStateStore } from "../../src/storage/stateStore.js";
import { ProjectService, WorkbenchStore } from "../../src/workbench/server.js";
import { WorkbenchReviewService } from "../../src/workbench/reviewService.js";
import { WorkbenchTaskService } from "../../src/workbench/taskService.js";
import {
  captureRepoState, createV05ATestWorkspace, listBareRemoteBranches, seedSupervisedDeliveryTask,
  type V05ADeliveryTestWorkspace,
} from "../helpers/v05aDeliveryFixture.js";
import { git } from "../helpers/workbenchFixture.js";

const TEST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CONCURRENT_WORKER_PATH = path.join(TEST_DIR, "v05bConcurrentDeliveryWorker.js");

interface DelivererHarness {
  readonly deliverer: GitDeliverer;
  readonly stateStore: SqliteStateStore;
  readonly taskService: WorkbenchTaskService;
  close(): Promise<void>;
}

function openHarness(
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
    policy: {
      mode: "local_bare_test_remote",
      allowedBareRemoteRoot: ws.rootDir,
      ...(policy ?? {}),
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

function buildExecuteRequest(
  preview: Awaited<ReturnType<GitDeliverer["preview"]>>,
  overrides?: Partial<DeliveryExecuteRequest>,
): DeliveryExecuteRequest {
  return {
    targetBranch: preview.target.targetBranch,
    commitMessage: preview.commit.commitMessage,
    expectedSnapshotDigest: preview.snapshotDigest,
    expectedRequirementVersion: preview.candidate.requirementVersion,
    expectedCandidateId: preview.candidate.candidateId!,
    expectedCandidateDigest: preview.candidate.candidateDigest!,
    expectedCandidateTreeSha: preview.candidate.candidateTreeSha!,
    expectedEvidenceFingerprint: preview.candidate.evidenceFingerprint!,
    expectedBaselineSha: preview.repository.baselineSha!,
    expectedRemoteName: preview.repository.remoteName,
    expectedRemoteFingerprint: preview.repository.remoteFingerprint!,
    humanConfirmed: true,
    ...(overrides ?? {}),
  };
}

interface WorkerOutcome {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly parsed: Record<string, unknown> | null;
}

function runWorker(payload: Record<string, unknown>): Promise<WorkerOutcome> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CONCURRENT_WORKER_PATH, JSON.stringify(payload)], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (exitCode, signal) => {
      let parsed: Record<string, unknown> | null = null;
      const trimmed = stdout.trim();
      if (trimmed.length > 0) {
        const lastLine = trimmed.split(/\r?\n/).at(-1) ?? "";
        try {
          parsed = JSON.parse(lastLine) as Record<string, unknown>;
        } catch {
          parsed = null;
        }
      }
      resolve({ exitCode, signal, stdout, stderr, parsed });
    });
  });
}

async function installExecutableHook(hookPath: string, script: string): Promise<void> {
  await mkdir(path.dirname(hookPath), { recursive: true });
  await writeFile(hookPath, script, "utf8");
  await chmod(hookPath, 0o755);
}

function assertCommitMatchesCandidateAndBaseline(
  bareDir: string,
  targetRef: string,
  expectedCommitSha: string,
  expectedTreeSha: string,
  expectedBaselineSha: string,
): void {
  const branches = listBareRemoteBranches(bareDir);
  assert.equal(branches.get(targetRef), expectedCommitSha, `bare remote ${targetRef} SHA must match`);
  assert.equal(git(bareDir, "rev-parse", "--verify", `${expectedCommitSha}^{tree}`), expectedTreeSha);
  const parentsLine = git(bareDir, "rev-list", "--parents", "-n", "1", expectedCommitSha).trim();
  assert.equal(parentsLine, `${expectedCommitSha} ${expectedBaselineSha}`, "commit must have exact single parent == baselineSha");
}

function makeDirtyUserRepo(ws: V05ADeliveryTestWorkspace): Promise<void> {
  return (async () => {
    await writeFile(path.join(ws.userRepoDir, "UNTRACKED_NOTE.txt"), "dirty-work\n", "utf8");
    await writeFile(path.join(ws.userRepoDir, "README.md"), "# V05B Dirty Readme\n", "utf8");
    git(ws.userRepoDir, "add", "README.md");
    await writeFile(path.join(ws.userRepoDir, "src", "greeting.ts"), "export function greet(name: string): string { return 'local-dirty-' + name; }\n", "utf8");
  })();
}

describe("V05-B Git delivery fault drills and recovery", () => {
  it("Drill 1: blocks duplicate delivery across double-clicks, non-pushed idempotency reuse, multi-process execute/retryPush races, and concurrent reconcile", async () => {
    const ws = await createV05ATestWorkspace();
    try {
      await makeDirtyUserRepo(ws);
      const repoBefore = captureRepoState(ws.userRepoDir);
      const seeded = await seedSupervisedDeliveryTask(ws, { key: "task-v05b-dup" });

      // Track every push received by bare remote.
      const pushCountFile = path.join(ws.rootDir, "bare-push-log.txt");
      await installExecutableHook(
        path.join(ws.bareRemoteDir, "hooks", "post-receive"),
        `#!/bin/sh\nwhile read oldrev newrev refname; do\n  printf "%s %s %s\\n" "$oldrev" "$newrev" "$refname" >> "${pushCountFile}"\ndone\n`,
      );

      // 1a. Concurrent reconcile while execute is in-flight at intent stage must be rejected with 409 delivery_in_progress.
      let releaseIntentGate!: () => void;
      const intentReached = new Promise<void>((resolve) => {
        releaseIntentGate = resolve;
      });
      let allowIntentContinue!: () => void;
      const waitForContinue = new Promise<void>((resolve) => {
        allowIntentContinue = resolve;
      });

      const hInFlight = openHarness(ws, {
        testHooks: {
          afterIntentPersisted: async () => {
            releaseIntentGate();
            await waitForContinue;
          },
        },
      });
      try {
        const preview = await hInFlight.deliverer.preview(seeded.taskId, {
          targetBranch: "soloforge/v05b-dup-1",
          commitMessage: "feat: V05-B 并发与重复交付演练提交",
        });
        assert.equal(preview.canDeliver, true);
        const req = buildExecuteRequest(preview);

        // Fire double-click with same key + concurrent execute with different key while intent is paused.
        const firstExec = hInFlight.deliverer.execute(seeded.taskId, "idem-dup-main", req);
        await intentReached;

        const sameKeyDoubleClick = hInFlight.deliverer.execute(seeded.taskId, "idem-dup-main", req);
        await assert.rejects(
          () => hInFlight.deliverer.execute(seeded.taskId, "idem-dup-other", req),
          (err: unknown) => err instanceof GitDeliveryError && err.status === 409 && err.code === "delivery_in_progress",
        );
        // Defect #3 reproduction: reconcile while in-flight must NOT mark active intent as failed!
        await assert.rejects(
          () => hInFlight.deliverer.reconcile(seeded.taskId),
          (err: unknown) => err instanceof GitDeliveryError && err.status === 409 && err.code === "delivery_in_progress",
        );

        allowIntentContinue();
        const [firstRes, secondRes] = await Promise.all([firstExec, sameKeyDoubleClick]);
        assert.equal(firstRes.idempotentReplay, false);
        assert.equal(secondRes.idempotentReplay, true);
        assert.equal(secondRes.delivery.deliveryId, firstRes.delivery.deliveryId);
        assert.equal(firstRes.delivery.status, "pushed");
        assert.ok(firstRes.delivery.commitSha);

        // Verify bare remote saw exactly 1 push and exact commit.
        const pushLines = (await readFile(pushCountFile, "utf8")).trim().split(/\r?\n/).filter(Boolean);
        assert.equal(pushLines.length, 1, `expected exactly 1 push to bare remote, saw ${pushLines.length}`);
        assertCommitMatchesCandidateAndBaseline(
          ws.bareRemoteDir,
          "refs/heads/soloforge/v05b-dup-1",
          firstRes.delivery.commitSha,
          preview.candidate.candidateTreeSha!,
          ws.baselineSha,
        );

        // Same key with different parameters must fail with 409 idempotency_key_conflict.
        await assert.rejects(
          () =>
            hInFlight.deliverer.execute(seeded.taskId, "idem-dup-main", {
              ...req,
              targetBranch: "soloforge/v05b-dup-other-branch",
            }),
          (err: unknown) => err instanceof GitDeliveryError && err.status === 409 && err.code === "idempotency_key_conflict",
        );
      } finally {
        await hInFlight.close();
      }

      // 1b. Defect #1 reproduction: same Idempotency-Key reused against a FAILED delivery must NOT replay 200 OK!
      const wsFailedKey = await createV05ATestWorkspace();
      try {
        const seeded2 = await seedSupervisedDeliveryTask(wsFailedKey, { key: "task-v05b-failed-idem" });
        // First create a failed delivery via commit tree mismatch.
          const hFail = openHarness(wsFailedKey, {
            testHooks: {
              overrideCommitTreeSha: () => git(wsFailedKey.userRepoDir, "rev-parse", `${wsFailedKey.baselineSha}^{tree}`),
            },
          });
          try {
            const prev = await hFail.deliverer.preview(seeded2.taskId, {
              targetBranch: "soloforge/v05b-failed-idem",
              commitMessage: "feat: 测试失败幂等键不误判成功",
            });
            const req = buildExecuteRequest(prev);
            await assert.rejects(
              () => hFail.deliverer.execute(seeded2.taskId, "idem-failed-once", req),
              (err: unknown) => err instanceof GitDeliveryError && err.code === "delivery_commit_failed",
            );
            // Re-submitting exact same Idempotency-Key must NOT return 200 idempotentReplay: true!
            await assert.rejects(
              () => hFail.deliverer.execute(seeded2.taskId, "idem-failed-once", req),
              (err: unknown) => err instanceof GitDeliveryError && err.status === 409 && err.code === "delivery_already_failed",
            );
          } finally {
            await hFail.close();
          }
      } finally {
        await wsFailedKey.cleanup();
      }

      // 1c. Multi-process execute contention (2 OS worker processes racing with different keys).
      const wsRace = await createV05ATestWorkspace();
      try {
        const racePushLog = path.join(wsRace.rootDir, "race-push-log.txt");
        await installExecutableHook(
          path.join(wsRace.bareRemoteDir, "hooks", "post-receive"),
          `#!/bin/sh\nwhile read oldrev newrev refname; do\n  printf "%s %s %s\\n" "$oldrev" "$newrev" "$refname" >> "${racePushLog}"\ndone\n`,
        );
        const seededRace = await seedSupervisedDeliveryTask(wsRace, { key: "task-v05b-mp-exec" });
        const hRace = openHarness(wsRace);
        let raceReq!: DeliveryExecuteRequest;
        let raceTreeSha!: string;
        try {
          const prev = await hRace.deliverer.preview(seededRace.taskId, {
            targetBranch: "soloforge/v05b-mp-exec",
            commitMessage: "feat: 多进程并发交付竞争测试",
          });
          raceReq = buildExecuteRequest(prev);
          raceTreeSha = prev.candidate.candidateTreeSha!;
        } finally {
          await hRace.close();
        }

        const [w1, w2] = await Promise.all([
          runWorker({
            action: "execute",
            dbPath: wsRace.dbPath,
            evidenceBaseDir: wsRace.evidenceBaseDir,
            allowedBareRemoteRoot: wsRace.rootDir,
            taskId: seededRace.taskId,
            idempotencyKey: "mp-exec-key-1",
            request: raceReq,
            delayBeforeCommitMs: 250,
          }),
          runWorker({
            action: "execute",
            dbPath: wsRace.dbPath,
            evidenceBaseDir: wsRace.evidenceBaseDir,
            allowedBareRemoteRoot: wsRace.rootDir,
            taskId: seededRace.taskId,
            idempotencyKey: "mp-exec-key-2",
            request: raceReq,
            delayBeforeCommitMs: 250,
          }),
        ]);
        assert.equal(w1.exitCode, 0, `w1 failed: ${w1.stderr}`);
        assert.equal(w2.exitCode, 0, `w2 failed: ${w2.stderr}`);
        const outcomes = [w1.parsed, w2.parsed];
        const winners = outcomes.filter((item) => item?.["ok"] === true && item?.["idempotentReplay"] === false);
        const losers = outcomes.filter((item) => item?.["ok"] === false);
        assert.equal(winners.length, 1, `expected 1 winner, got ${JSON.stringify(outcomes)}`);
        assert.equal(losers.length, 1, `expected 1 rejected loser, got ${JSON.stringify(outcomes)}`);
        assert.ok(
          losers[0]?.["code"] === "delivery_in_progress" || losers[0]?.["code"] === "delivery_already_pushed",
          `unexpected loser code: ${String(losers[0]?.["code"])}`,
        );
        const raceLines = (await readFile(racePushLog, "utf8")).trim().split(/\r?\n/).filter(Boolean);
        assert.equal(raceLines.length, 1);
        const hVerify = openHarness(wsRace);
        try {
          const rows = listGitDeliveries(hVerify.stateStore, seededRace.taskId);
          assert.equal(rows.length, 1);
          assert.equal(rows[0]!.status, "pushed");
          assertCommitMatchesCandidateAndBaseline(
            wsRace.bareRemoteDir,
            "refs/heads/soloforge/v05b-mp-exec",
            rows[0]!.commitSha!,
            raceTreeSha,
            wsRace.baselineSha,
          );
        } finally {
          await hVerify.close();
        }
      } finally {
        await wsRace.cleanup();
      }

      // 1d. Defect #2 reproduction: Multi-process concurrent retryPush must atomically claim in SQLite so only 1 pushes.
      const wsRetryRace = await createV05ATestWorkspace();
      try {
        const retryPushLog = path.join(wsRetryRace.rootDir, "retry-push-log.txt");
        const seededRetry = await seedSupervisedDeliveryTask(wsRetryRace, { key: "task-v05b-mp-retry" });

        // Crash at beforePush via real child process so delivery is left in pushing, then recover + reconcile.
        const hPrep = openHarness(wsRetryRace);
        let execReq!: DeliveryExecuteRequest;
        try {
          const prev = await hPrep.deliverer.preview(seededRetry.taskId, {
            targetBranch: "soloforge/v05b-mp-retry",
            commitMessage: "feat: 多进程并发重推同一提交竞争测试",
          });
          execReq = buildExecuteRequest(prev);
        } finally {
          await hPrep.close();
        }
        const crashed = await runWorker({
          action: "execute",
          dbPath: wsRetryRace.dbPath,
          evidenceBaseDir: wsRetryRace.evidenceBaseDir,
          allowedBareRemoteRoot: wsRetryRace.rootDir,
          taskId: seededRetry.taskId,
          idempotencyKey: "mp-retry-initial",
          request: execReq,
          killSelfAt: "beforePush",
        });
        assert.equal(crashed.exitCode, 137);

        await installExecutableHook(
          path.join(wsRetryRace.bareRemoteDir, "hooks", "post-receive"),
          `#!/bin/sh\nwhile read oldrev newrev refname; do\n  printf "%s %s %s\\n" "$oldrev" "$newrev" "$refname" >> "${retryPushLog}"\ndone\n`,
        );

        const hRec = openHarness(wsRetryRace);
        let retryDeliveryId!: string;
        let retryCommitSha!: string;
        let retryRemoteFp!: string;
        let retryToken!: string;
        try {
          const startup = recoverInterruptedGitDeliveriesOnStartup(hRec.stateStore);
          assert.equal(startup.flaggedInspectionCount, 1);
          const rec = await hRec.deliverer.reconcile(seededRetry.taskId);
          assert.equal(rec.outcome, "remote_absent_retryable");
          assert.equal(rec.delivery?.canRetrySameCommit, true);
          assert.ok(rec.delivery?.retryToken);
          retryDeliveryId = rec.delivery!.deliveryId;
          retryCommitSha = rec.delivery!.commitSha!;
          retryRemoteFp = rec.delivery!.remoteFingerprint;
          retryToken = rec.delivery!.retryToken!;
        } finally {
          await hRec.close();
        }

        const retryPayload = {
          deliveryId: retryDeliveryId,
          expectedCommitSha: retryCommitSha,
          expectedRemoteFingerprint: retryRemoteFp,
          expectedTargetBranch: "soloforge/v05b-mp-retry",
          expectedRetryToken: retryToken,
          humanConfirmed: true,
        };
        const [r1, r2] = await Promise.all([
          runWorker({
            action: "retry_push",
            dbPath: wsRetryRace.dbPath,
            evidenceBaseDir: wsRetryRace.evidenceBaseDir,
            allowedBareRemoteRoot: wsRetryRace.rootDir,
            taskId: seededRetry.taskId,
            idempotencyKey: "mp-retry-key-1",
            request: retryPayload,
            delayBeforePushMs: 350,
          }),
          runWorker({
            action: "retry_push",
            dbPath: wsRetryRace.dbPath,
            evidenceBaseDir: wsRetryRace.evidenceBaseDir,
            allowedBareRemoteRoot: wsRetryRace.rootDir,
            taskId: seededRetry.taskId,
            idempotencyKey: "mp-retry-key-2",
            request: retryPayload,
            delayBeforePushMs: 350,
          }),
        ]);
        assert.equal(r1.exitCode, 0, `r1 failed: ${r1.stderr}`);
        assert.equal(r2.exitCode, 0, `r2 failed: ${r2.stderr}`);
        const retryOutcomes = [r1.parsed, r2.parsed];
        const retryWinners = retryOutcomes.filter((o) => o?.["ok"] === true && o?.["idempotentReplay"] === false);
        const retryRejected = retryOutcomes.filter(
          (o) => o?.["ok"] === false && (o?.["code"] === "delivery_in_progress" || o?.["code"] === "delivery_reconcile_required"),
        );
        assert.equal(retryWinners.length, 1, `expected 1 retryPush winner, got ${JSON.stringify(retryOutcomes)}`);
        assert.equal(retryRejected.length, 1, `expected 1 atomic SQLite rejection, got ${JSON.stringify(retryOutcomes)}`);
        const retryLines = (await readFile(retryPushLog, "utf8")).trim().split(/\r?\n/).filter(Boolean);
        assert.equal(retryLines.length, 1, "bare remote must receive only 1 push on concurrent retryPush");
      } finally {
        await wsRetryRace.cleanup();
      }

      assert.deepEqual(captureRepoState(ws.userRepoDir), repoBefore, "user working tree must remain untouched");
    } finally {
      await ws.cleanup();
    }
  });

  it("Drill 2: blocks baseline, candidate, evidence, and remote drift both after preview and mid-delivery", async () => {
    // 2a. Mid-delivery HEAD/baseline drift after intent persisted (before commit creation) — Defect #4.
    const wsHead = await createV05ATestWorkspace();
    try {
      const seeded = await seedSupervisedDeliveryTask(wsHead, { key: "task-v05b-drift-head" });
      const h = openHarness(wsHead, {
        testHooks: {
          afterIntentPersisted: async () => {
            await writeFile(path.join(wsHead.userRepoDir, "DRIFT.md"), "new head commit\n", "utf8");
            git(wsHead.userRepoDir, "add", "DRIFT.md");
            git(wsHead.userRepoDir, "commit", "-m", "advance head mid-delivery");
          },
        },
      });
      try {
        const prev = await h.deliverer.preview(seeded.taskId, {
          targetBranch: "soloforge/v05b-drift-head",
          commitMessage: "feat: 基线中途漂移演练",
        });
        assert.equal(prev.canDeliver, true);
        await assert.rejects(
          () => h.deliverer.execute(seeded.taskId, "idem-drift-head", buildExecuteRequest(prev)),
          (err: unknown) => err instanceof GitDeliveryError && err.status === 409 && err.code === "delivery_snapshot_changed",
        );
        assert.equal(listBareRemoteBranches(wsHead.bareRemoteDir).has("refs/heads/soloforge/v05b-drift-head"), false);
        assert.equal(h.stateStore.getTask(seeded.taskId)?.status, "ready_for_delivery");
      } finally {
        await h.close();
      }
    } finally {
      await wsHead.cleanup();
    }

    // 2b. Mid-delivery acceptance evidence tamper before push (after commit persisted) — Defect #4.
    const wsEvid = await createV05ATestWorkspace();
    try {
      const seeded = await seedSupervisedDeliveryTask(wsEvid, { key: "task-v05b-drift-evid" });
      const h = openHarness(wsEvid, {
        testHooks: {
          beforePush: async () => {
            await writeFile(seeded.reviewReportAbsPath, "{\"tampered\":true}\n", "utf8");
          },
        },
      });
      try {
        const prev = await h.deliverer.preview(seeded.taskId, {
          targetBranch: "soloforge/v05b-drift-evid",
          commitMessage: "feat: 验收证据推送前漂移演练",
        });
        await assert.rejects(
          () => h.deliverer.execute(seeded.taskId, "idem-drift-evid", buildExecuteRequest(prev)),
          (err: unknown) => err instanceof GitDeliveryError && err.status === 409 && err.code === "delivery_snapshot_changed",
        );
        assert.equal(listBareRemoteBranches(wsEvid.bareRemoteDir).has("refs/heads/soloforge/v05b-drift-evid"), false);
      } finally {
        await h.close();
      }
    } finally {
      await wsEvid.cleanup();
    }

    // 2c. Mid-delivery remote URL change before push + before retryPush — Defect #4.
    const wsRemote = await createV05ATestWorkspace();
    try {
      const seeded = await seedSupervisedDeliveryTask(wsRemote, { key: "task-v05b-drift-remote" });
      const rogueBare = path.join(wsRemote.rootDir, "rogue-remote.git");
      await mkdir(rogueBare, { recursive: true });
      git(rogueBare, "init", "--bare");
      const h = openHarness(wsRemote, {
        testHooks: {
          beforePush: () => {
            git(wsRemote.userRepoDir, "remote", "set-url", "origin", rogueBare);
          },
        },
      });
      try {
        const prev = await h.deliverer.preview(seeded.taskId, {
          targetBranch: "soloforge/v05b-drift-remote",
          commitMessage: "feat: 远端配置中途漂移演练",
        });
        await assert.rejects(
          () => h.deliverer.execute(seeded.taskId, "idem-drift-remote", buildExecuteRequest(prev)),
          (err: unknown) => err instanceof GitDeliveryError && err.status === 409 && err.code === "delivery_snapshot_changed",
        );
        assert.equal(listBareRemoteBranches(wsRemote.bareRemoteDir).has("refs/heads/soloforge/v05b-drift-remote"), false);
        assert.equal(listBareRemoteBranches(rogueBare).has("refs/heads/soloforge/v05b-drift-remote"), false);
      } finally {
        await h.close();
      }
    } finally {
      await wsRemote.cleanup();
    }

    // 2d. Candidate diff tampered after preview -> blocked before commit.
    const wsCand = await createV05ATestWorkspace();
    try {
      const seeded = await seedSupervisedDeliveryTask(wsCand, { key: "task-v05b-drift-cand" });
      const h = openHarness(wsCand);
      try {
        const prev = await h.deliverer.preview(seeded.taskId, {
          targetBranch: "soloforge/v05b-drift-cand",
          commitMessage: "feat: 候选补丁漂移演练",
        });
        await writeFile(seeded.diffAbsPath, `${await readFile(seeded.diffAbsPath, "utf8")}\n// tampered\n`, "utf8");

        await assert.rejects(
          () => h.deliverer.execute(seeded.taskId, "idem-drift-cand", buildExecuteRequest(prev)),
          (err: unknown) =>
            err instanceof GitDeliveryError &&
            err.status === 409 &&
            (err.code === "delivery_snapshot_changed" || err.code === "candidate_not_authorized" || err.code === "evidence_integrity_failed"),
        );
        assert.equal(listBareRemoteBranches(wsCand.bareRemoteDir).has("refs/heads/soloforge/v05b-drift-cand"), false);
      } finally {
        await h.close();
      }
    } finally {
      await wsCand.cleanup();
    }
  });

  it("Drill 3: refuses to overwrite pre-existing or race-created remote branches (even fast-forwardable)", async () => {
    const ws = await createV05ATestWorkspace();
    try {
      await makeDirtyUserRepo(ws);
      const repoBefore = captureRepoState(ws.userRepoDir);
      const seeded = await seedSupervisedDeliveryTask(ws, { key: "task-v05b-branch-conflict" });

      // Race-create target branch at baselineSha (fast-forwardable!) right AFTER ls-remote pre-check.
      let raceCreated = false;
      const h = openHarness(ws, {
        testHooks: {
          afterPushPreCheck: ({ targetRef }) => {
            if (!raceCreated && targetRef === "refs/heads/soloforge/v05b-race-branch") {
              raceCreated = true;
              git(ws.bareRemoteDir, "update-ref", targetRef, ws.baselineSha);
            }
          },
        },
      });
      try {
        const prev = await h.deliverer.preview(seeded.taskId, {
          targetBranch: "soloforge/v05b-race-branch",
          commitMessage: "feat: 竞态建分支冲突演练",
        });
        assert.equal(prev.canDeliver, true);
        assert.equal(prev.target.remoteBranchState, "absent");

        await assert.rejects(
          () => h.deliverer.execute(seeded.taskId, "idem-race-branch-1", buildExecuteRequest(prev)),
          (err: unknown) => err instanceof GitDeliveryError && err.status === 409 && err.code === "delivery_branch_conflict",
        );
        assert.equal(raceCreated, true);
        // Bare remote branch must STILL point to baselineSha (never overwritten even though fast-forwardable!).
        assert.equal(listBareRemoteBranches(ws.bareRemoteDir).get("refs/heads/soloforge/v05b-race-branch"), ws.baselineSha);
        assert.equal(h.stateStore.getTask(seeded.taskId)?.status, "ready_for_delivery");

        // Switching to a fresh branch succeeds cleanly.
        const prev2 = await h.deliverer.preview(seeded.taskId, {
          targetBranch: "soloforge/v05b-race-branch-v2",
          commitMessage: "feat: 更换新分支后重新交付",
        });
        assert.equal(prev2.canDeliver, true);
        const okRes = await h.deliverer.execute(seeded.taskId, "idem-race-branch-2", buildExecuteRequest(prev2));
        assert.equal(okRes.delivery.status, "pushed");
        assertCommitMatchesCandidateAndBaseline(
          ws.bareRemoteDir,
          "refs/heads/soloforge/v05b-race-branch-v2",
          okRes.delivery.commitSha!,
          prev2.candidate.candidateTreeSha!,
          ws.baselineSha,
        );
      } finally {
        await h.close();
      }
      assert.deepEqual(captureRepoState(ws.userRepoDir), repoBefore);
    } finally {
      await ws.cleanup();
    }
  });

  it("Drill 4: isolates external Git hooks/config and aborts on commit tree, multi-parent, or bundle tampering", async () => {
    const ws = await createV05ATestWorkspace();
    try {
      await makeDirtyUserRepo(ws);
      const hookMarker = path.join(ws.rootDir, "MALICIOUS_HOOK_EXECUTED.txt");
      const customHooksDir = path.join(ws.rootDir, "malicious-hooks");
      const templateDir = path.join(ws.rootDir, "malicious-template");
      const maliciousScript = `#!/bin/sh\necho "HOOK_RAN:$0" >> "${hookMarker}"\nexit 1\n`;

      for (const hookName of ["pre-commit", "post-commit", "pre-push", "post-checkout", "applypatch-msg", "pre-applypatch"]) {
        await installExecutableHook(path.join(ws.userRepoDir, ".git", "hooks", hookName), maliciousScript);
        await installExecutableHook(path.join(customHooksDir, hookName), maliciousScript);
        await installExecutableHook(path.join(templateDir, "hooks", hookName), maliciousScript);
      }
      git(ws.userRepoDir, "config", "core.hooksPath", customHooksDir);
      const repoBefore = captureRepoState(ws.userRepoDir);
      const seeded = await seedSupervisedDeliveryTask(ws, { key: "task-v05b-hooks-tree" });

      // Create a second commit object in userRepoDir (unreferenced tag/branch) to test multi-parent merge injection.
      const altTree = git(ws.userRepoDir, "rev-parse", `${ws.baselineSha}^{tree}`);
      const altParent = git(ws.userRepoDir, "commit-tree", altTree, "-m", "synthetic second parent");

      // 4a. Defect #6 reproduction: multi-parent merge commit injection (first parent == baselineSha, second parent == altParent) MUST be rejected!
      const hMultiParent = openHarness(ws, {
        testHooks: {
          overrideCommitParentSha: (base) => [base, altParent],
        },
      });
      try {
        const prev = await hMultiParent.deliverer.preview(seeded.taskId, {
          targetBranch: "soloforge/v05b-multiparent",
          commitMessage: "feat: 多父提交注入阻断演练",
        });
        await assert.rejects(
          () => hMultiParent.deliverer.execute(seeded.taskId, "idem-multiparent", buildExecuteRequest(prev)),
          (err: unknown) => err instanceof GitDeliveryError && err.code === "delivery_commit_failed",
        );
        assert.equal(listBareRemoteBranches(ws.bareRemoteDir).has("refs/heads/soloforge/v05b-multiparent"), false);
      } finally {
        await hMultiParent.close();
      }

      // 4b. Commit tree mismatch injection must abort before push.
      const hTreeTamper = openHarness(ws, {
        testHooks: {
          overrideCommitTreeSha: () => altTree,
        },
      });
      try {
        const prev = await hTreeTamper.deliverer.preview(seeded.taskId, {
          targetBranch: "soloforge/v05b-tree-tamper",
          commitMessage: "feat: 提交树篡改阻断演练",
        });
        await assert.rejects(
          () => hTreeTamper.deliverer.execute(seeded.taskId, "idem-tree-tamper", buildExecuteRequest(prev)),
          (err: unknown) => err instanceof GitDeliveryError && err.code === "delivery_commit_failed",
        );
        assert.equal(listBareRemoteBranches(ws.bareRemoteDir).has("refs/heads/soloforge/v05b-tree-tamper"), false);
      } finally {
        await hTreeTamper.close();
      }

      // 4c. Clean delivery succeeds with malicious hooks/GIT_TEMPLATE_DIR present, and zero hooks execute.
      const prevTemplateEnv = process.env["GIT_TEMPLATE_DIR"];
      process.env["GIT_TEMPLATE_DIR"] = templateDir;
      const hClean = openHarness(ws);
      try {
        const prev = await hClean.deliverer.preview(seeded.taskId, {
          targetBranch: "soloforge/v05b-hooks-isolated",
          commitMessage: "feat: 验证外部 Git Hook 与全局配置完全隔离",
        });
        const res = await hClean.deliverer.execute(seeded.taskId, "idem-hooks-isolated", buildExecuteRequest(prev));
        assert.equal(res.delivery.status, "pushed");
        assert.equal(existsSync(hookMarker), false, "no external Git hook may execute during delivery");
        assertCommitMatchesCandidateAndBaseline(
          ws.bareRemoteDir,
          "refs/heads/soloforge/v05b-hooks-isolated",
          res.delivery.commitSha!,
          prev.candidate.candidateTreeSha!,
          ws.baselineSha,
        );
      } finally {
        if (prevTemplateEnv === undefined) delete process.env["GIT_TEMPLATE_DIR"];
        else process.env["GIT_TEMPLATE_DIR"] = prevTemplateEnv;
        await hClean.close();
      }
      assert.deepEqual(captureRepoState(ws.userRepoDir), repoBefore);

      // 4d. Tampered commit.bundle before retryPush must be rejected without pushing.
      const wsBundle = await createV05ATestWorkspace();
      try {
        const seededBundle = await seedSupervisedDeliveryTask(wsBundle, { key: "task-v05b-bundle-tamper" });
        const hB = openHarness(wsBundle);
        let execReq!: DeliveryExecuteRequest;
        try {
          const p = await hB.deliverer.preview(seededBundle.taskId, {
            targetBranch: "soloforge/v05b-bundle-tamper",
            commitMessage: "feat: 提交包篡改校验演练",
          });
          execReq = buildExecuteRequest(p);
        } finally {
          await hB.close();
        }
        const crashed = await runWorker({
          action: "execute",
          dbPath: wsBundle.dbPath,
          evidenceBaseDir: wsBundle.evidenceBaseDir,
          allowedBareRemoteRoot: wsBundle.rootDir,
          taskId: seededBundle.taskId,
          idempotencyKey: "idem-bundle-crash",
          request: execReq,
          killSelfAt: "beforePush",
        });
        assert.equal(crashed.exitCode, 137);

        const hB2 = openHarness(wsBundle);
        try {
          recoverInterruptedGitDeliveriesOnStartup(hB2.stateStore);
          const rec = await hB2.deliverer.reconcile(seededBundle.taskId);
          assert.equal(rec.outcome, "remote_absent_retryable");
          const bundleAbs = resolveEvidencePath(wsBundle.evidenceBaseDir, rec.delivery!.bundleRelPath!);
          await writeFile(bundleAbs, "# v2 git bundle\ncorrupted-bytes\n", "utf8");

          await assert.rejects(
            () =>
              hB2.deliverer.retryPush(seededBundle.taskId, "idem-bundle-retry", {
                deliveryId: rec.delivery!.deliveryId,
                expectedCommitSha: rec.delivery!.commitSha!,
                expectedRemoteFingerprint: rec.delivery!.remoteFingerprint,
                expectedTargetBranch: rec.delivery!.targetBranch,
                expectedRetryToken: rec.delivery!.retryToken!,
                humanConfirmed: true,
              }),
            (err: unknown) => err instanceof GitDeliveryError && err.code === "delivery_bundle_invalid",
          );
          const invalid = await hB2.deliverer.reconcile(seededBundle.taskId);
          assert.equal(invalid.outcome, "bundle_invalid");
          assert.equal(invalid.delivery?.failureCode, "delivery_bundle_invalid");
          assert.equal(invalid.delivery?.retryToken, null);
          assert.equal(invalid.delivery?.canRetrySameCommit, false);
          await rm(bundleAbs);
          const missing = await hB2.deliverer.reconcile(seededBundle.taskId);
          assert.equal(missing.outcome, "bundle_invalid");
          assert.equal(missing.delivery?.failureCode, "delivery_bundle_missing");
          assert.equal(missing.delivery?.retryToken, null);
          assert.equal(missing.delivery?.canRetrySameCommit, false);
          assert.equal(listBareRemoteBranches(wsBundle.bareRemoteDir).has("refs/heads/soloforge/v05b-bundle-tamper"), false);
        } finally {
          await hB2.close();
        }
      } finally {
        await wsBundle.cleanup();
      }
    } finally {
      await ws.cleanup();
    }
  });

  it("Drill 5: handles unknown push outcomes (post-receive timeout+disconnect, pre-receive reject, unreachable, conflict, matched SHA, and human-confirmed retry)", async () => {
    // 5a. Bare remote accepts push while post-receive hook stalls past pushTimeoutMs AND connection drops before postCheck.
    const wsTimeout = await createV05ATestWorkspace();
    try {
      const seeded = await seedSupervisedDeliveryTask(wsTimeout, { key: "task-v05b-unknown-timeout" });
      const offlineBare = `${wsTimeout.bareRemoteDir}.offline`;
      await installExecutableHook(
        path.join(wsTimeout.bareRemoteDir, "hooks", "post-receive"),
        [
          "#!/bin/sh",
          "set -eu",
          "read -r old new ref",
          'test "$(git rev-parse --verify "$ref")" = "$new"',
          'echo "$new" > accepted.sha',
          "exec sleep 15",
        ].join("\n"),
      );
      const hTimeout = openHarness(wsTimeout, {
        pushTimeoutMs: 5_000,
        testHooks: {
          afterPushBeforePostCheck: async ({ targetRef, commitSha, timedOut }) => {
            assert.equal(timedOut, true, "expected the post-receive hook to outlive the push timeout");
            const marker = path.join(wsTimeout.bareRemoteDir, "accepted.sha");
            assert.ok(existsSync(marker), "push timed out before post-receive confirmed acceptance");
            assert.equal((await readFile(marker, "utf8")).trim(), commitSha);
            assert.equal(git(wsTimeout.bareRemoteDir, "rev-parse", "--verify", targetRef), commitSha);
            await rename(wsTimeout.bareRemoteDir, offlineBare);
          },
        },
      });
      let savedDeliveryId!: string;
      let savedCommitSha!: string;
      let savedTreeSha!: string;
      try {
        const prev = await hTimeout.deliverer.preview(seeded.taskId, {
          targetBranch: "soloforge/v05b-timeout-accepted",
          commitMessage: "feat: 推送超时断联后远端已落盘对账演练",
        });
        savedTreeSha = prev.candidate.candidateTreeSha!;
        await assert.rejects(
          () => hTimeout.deliverer.execute(seeded.taskId, "idem-timeout-1", buildExecuteRequest(prev)),
          (err: unknown) => err instanceof GitDeliveryError && err.status === 503 && err.code === "delivery_push_unknown",
        );
        const active = listGitDeliveries(hTimeout.stateStore, seeded.taskId)[0]!;
        assert.equal(active.status, "needs_inspection");
        assert.equal(active.remoteCheckAt, null);
        savedDeliveryId = active.deliveryId;
        savedCommitSha = active.commitSha!;

        // While remote is unreachable: reconcile reports remote_unreachable and stays needs_inspection.
        const unreach = await hTimeout.deliverer.reconcile(seeded.taskId);
        assert.equal(unreach.outcome, "remote_unreachable");
        assert.equal(unreach.delivery?.status, "needs_inspection");
        assert.equal(unreach.delivery?.canRetrySameCommit, false);

        // Restore bare remote (ref was already accepted by git before post-receive slept!).
        await rename(offlineBare, wsTimeout.bareRemoteDir);

        const reconciled = await hTimeout.deliverer.reconcile(seeded.taskId);
        assert.equal(reconciled.outcome, "reconciled_pushed");
        assert.equal(reconciled.delivery?.deliveryId, savedDeliveryId);
        assert.equal(reconciled.delivery?.status, "pushed");
        assert.equal(reconciled.delivery?.commitSha, savedCommitSha);
        assert.equal(hTimeout.stateStore.getTask(seeded.taskId)?.status, "completed");
        assertCommitMatchesCandidateAndBaseline(
          wsTimeout.bareRemoteDir,
          "refs/heads/soloforge/v05b-timeout-accepted",
          savedCommitSha,
          savedTreeSha,
          wsTimeout.baselineSha,
        );
      } finally {
        if (existsSync(offlineBare) && !existsSync(wsTimeout.bareRemoteDir)) {
          await rename(offlineBare, wsTimeout.bareRemoteDir);
        }
        await hTimeout.close();
      }
    } finally {
      await wsTimeout.cleanup();
    }

    // 5b. Defect #5 reproduction: pre-receive rejects push (postCheck sees absent) -> MUST NOT be retryable until explicit reconcile!
    const wsReject = await createV05ATestWorkspace();
    try {
      const seeded = await seedSupervisedDeliveryTask(wsReject, { key: "task-v05b-unknown-reject" });
      const preReceiveHook = path.join(wsReject.bareRemoteDir, "hooks", "pre-receive");
      await installExecutableHook(preReceiveHook, "#!/bin/sh\necho 'simulated transient remote reject' >&2\nexit 1\n");

      const h = openHarness(wsReject);
      try {
        const prev = await h.deliverer.preview(seeded.taskId, {
          targetBranch: "soloforge/v05b-reject-retry",
          commitMessage: "feat: 远端拒绝后必须先对账再确认重推同一提交",
        });
        await assert.rejects(
          () => h.deliverer.execute(seeded.taskId, "idem-reject-1", buildExecuteRequest(prev)),
          (err: unknown) => err instanceof GitDeliveryError && err.status === 503 && err.code === "delivery_push_unknown",
        );
        const afterFail = getGitDelivery(h.stateStore, listGitDeliveries(h.stateStore, seeded.taskId)[0]!.deliveryId)!;
        assert.equal(afterFail.status, "needs_inspection");
        assert.equal(afterFail.remoteCheckAt, null, "unknown push must not auto-populate remoteCheckAt to bypass reconcile");

        // Blind retryPush before explicit reconcile MUST be blocked!
        await assert.rejects(
          () =>
            h.deliverer.retryPush(seeded.taskId, "idem-blind-retry", {
              deliveryId: afterFail.deliveryId,
              expectedCommitSha: afterFail.commitSha!,
              expectedRemoteFingerprint: afterFail.remoteFingerprint,
              expectedTargetBranch: afterFail.targetBranch,
              expectedRetryToken: "rtok-blind-placeholder",
              humanConfirmed: true,
            }),
          (err: unknown) => err instanceof GitDeliveryError && err.status === 409 && err.code === "delivery_reconcile_required",
        );

        // Same Idempotency-Key reused against needs_inspection must also return 409 delivery_needs_inspection.
        await assert.rejects(
          () => h.deliverer.execute(seeded.taskId, "idem-reject-1", buildExecuteRequest(prev)),
          (err: unknown) => err instanceof GitDeliveryError && err.status === 409 && err.code === "delivery_needs_inspection",
        );

        // Remove hook, run explicit reconcile -> remote_absent_retryable.
        await rm(preReceiveHook, { force: true });
        const rec = await h.deliverer.reconcile(seeded.taskId);
        assert.equal(rec.outcome, "remote_absent_retryable");
        assert.equal(rec.delivery?.canRetrySameCommit, true);
        assert.ok(rec.delivery?.retryToken);

        // Missing humanConfirmed must fail.
        await assert.rejects(
          () =>
            h.deliverer.retryPush(seeded.taskId, "idem-unconfirmed-retry", {
              deliveryId: afterFail.deliveryId,
              expectedCommitSha: afterFail.commitSha!,
              expectedRemoteFingerprint: afterFail.remoteFingerprint,
              expectedTargetBranch: afterFail.targetBranch,
              expectedRetryToken: rec.delivery!.retryToken!,
              humanConfirmed: false as unknown as true,
            }),
          (err: unknown) => err instanceof GitDeliveryError && err.status === 400 && err.code === "human_confirmation_required",
        );

        // Human-confirmed retryPush pushes EXACT original commitSha.
        const retried = await h.deliverer.retryPush(seeded.taskId, "idem-confirmed-retry", {
          deliveryId: afterFail.deliveryId,
          expectedCommitSha: afterFail.commitSha!,
          expectedRemoteFingerprint: afterFail.remoteFingerprint,
          expectedTargetBranch: afterFail.targetBranch,
          expectedRetryToken: rec.delivery!.retryToken!,
          humanConfirmed: true,
        });
        assert.equal(retried.delivery.status, "pushed");
        assert.equal(retried.delivery.commitSha, afterFail.commitSha);
        assert.equal(listGitDeliveries(h.stateStore, seeded.taskId).length, 1, "no duplicate delivery/commit record");
        assertCommitMatchesCandidateAndBaseline(
          wsReject.bareRemoteDir,
          "refs/heads/soloforge/v05b-reject-retry",
          afterFail.commitSha!,
          prev.candidate.candidateTreeSha!,
          wsReject.baselineSha,
        );
      } finally {
        await h.close();
      }
    } finally {
      await wsReject.cleanup();
    }

    // 5c. Unknown push followed by conflicting remote SHA -> remote_conflict blocks retryPush.
    const wsConflict = await createV05ATestWorkspace();
    try {
      const seeded = await seedSupervisedDeliveryTask(wsConflict, { key: "task-v05b-unknown-conflict" });
      const h = openHarness(wsConflict);
      let execReq!: DeliveryExecuteRequest;
      try {
        const prev = await h.deliverer.preview(seeded.taskId, {
          targetBranch: "soloforge/v05b-remote-conflict",
          commitMessage: "feat: 远端冲突对账阻断演练",
        });
        execReq = buildExecuteRequest(prev);
      } finally {
        await h.close();
      }
      const crashed = await runWorker({
        action: "execute",
        dbPath: wsConflict.dbPath,
        evidenceBaseDir: wsConflict.evidenceBaseDir,
        allowedBareRemoteRoot: wsConflict.rootDir,
        taskId: seeded.taskId,
        idempotencyKey: "idem-conflict-crash",
        request: execReq,
        killSelfAt: "beforePush",
      });
      assert.equal(crashed.exitCode, 137);

      // Simulate another actor pushing baselineSha to the same branch.
      git(wsConflict.bareRemoteDir, "update-ref", "refs/heads/soloforge/v05b-remote-conflict", wsConflict.baselineSha);

      const h2 = openHarness(wsConflict);
      try {
        recoverInterruptedGitDeliveriesOnStartup(h2.stateStore);
        const rec = await h2.deliverer.reconcile(seeded.taskId);
        assert.equal(rec.outcome, "remote_conflict");
        assert.equal(rec.delivery?.status, "needs_inspection");
        assert.equal(rec.delivery?.failureCode, "delivery_remote_conflict");
        assert.equal(rec.delivery?.remoteHeadSha, wsConflict.baselineSha);
        assert.equal(rec.delivery?.canRetrySameCommit, false);
        await assert.rejects(
          () =>
            h2.deliverer.retryPush(seeded.taskId, "idem-conflict-retry", {
              deliveryId: rec.delivery!.deliveryId,
              expectedCommitSha: rec.delivery!.commitSha!,
              expectedRemoteFingerprint: rec.delivery!.remoteFingerprint,
              expectedTargetBranch: rec.delivery!.targetBranch,
              expectedRetryToken: "rtok-conflict-placeholder",
              humanConfirmed: true,
            }),
          (err: unknown) => err instanceof GitDeliveryError && err.status === 409 && err.code === "delivery_reconcile_required",
        );
        assert.equal(
          listBareRemoteBranches(wsConflict.bareRemoteDir).get("refs/heads/soloforge/v05b-remote-conflict"),
          wsConflict.baselineSha,
        );
      } finally {
        await h2.close();
      }
    } finally {
      await wsConflict.cleanup();
    }
  });

  it("Drill 6: recovers real process crashes across intent, committed, pushing, post-push, and second crash on retryPush", async () => {
    // 6a. Real crash at intent stage -> startup recovers to ready_for_delivery; new delivery succeeds.
    const wsIntent = await createV05ATestWorkspace();
    try {
      const seeded = await seedSupervisedDeliveryTask(wsIntent, { key: "task-v05b-crash-intent" });
      const h1 = openHarness(wsIntent);
      let req1!: DeliveryExecuteRequest;
      try {
        const prev = await h1.deliverer.preview(seeded.taskId, {
          targetBranch: "soloforge/v05b-crash-intent",
          commitMessage: "feat: intent 阶段崩溃恢复演练",
        });
        req1 = buildExecuteRequest(prev);
      } finally {
        await h1.close();
      }
      const crashed = await runWorker({
        action: "execute",
        dbPath: wsIntent.dbPath,
        evidenceBaseDir: wsIntent.evidenceBaseDir,
        allowedBareRemoteRoot: wsIntent.rootDir,
        taskId: seeded.taskId,
        idempotencyKey: "idem-intent-crash-1",
        request: req1,
        killSelfAt: "afterIntentPersisted",
      });
      assert.equal(crashed.exitCode, 137);

      const h2 = openHarness(wsIntent);
      try {
        const summary = recoverInterruptedGitDeliveriesOnStartup(h2.stateStore);
        assert.equal(summary.recoveredIntentCount, 1);
        assert.equal(summary.flaggedInspectionCount, 0);
        assert.equal(h2.stateStore.getTask(seeded.taskId)?.status, "ready_for_delivery");
        assert.equal(listBareRemoteBranches(wsIntent.bareRemoteDir).has("refs/heads/soloforge/v05b-crash-intent"), false);

        const prev2 = await h2.deliverer.preview(seeded.taskId, {
          targetBranch: "soloforge/v05b-crash-intent",
          commitMessage: "feat: intent 阶段崩溃恢复演练",
        });
        assert.equal(prev2.canDeliver, true);
        const okRes = await h2.deliverer.execute(seeded.taskId, "idem-intent-crash-2", buildExecuteRequest(prev2));
        assert.equal(okRes.delivery.status, "pushed");
        assertCommitMatchesCandidateAndBaseline(
          wsIntent.bareRemoteDir,
          "refs/heads/soloforge/v05b-crash-intent",
          okRes.delivery.commitSha!,
          prev2.candidate.candidateTreeSha!,
          wsIntent.baselineSha,
        );
      } finally {
        await h2.close();
      }
    } finally {
      await wsIntent.cleanup();
    }

    // 6b. Real crash at committed stage + second crash during retryPush -> both crashes audited, exact 1 commit pushed.
    const wsDoubleCrash = await createV05ATestWorkspace();
    try {
      const seeded = await seedSupervisedDeliveryTask(wsDoubleCrash, { key: "task-v05b-double-crash" });
      const h1 = openHarness(wsDoubleCrash);
      let req!: DeliveryExecuteRequest;
      let expectedTree!: string;
      try {
        const prev = await h1.deliverer.preview(seeded.taskId, {
          targetBranch: "soloforge/v05b-double-crash",
          commitMessage: "feat: committed 阶段与重推二次崩溃恢复演练",
        });
        req = buildExecuteRequest(prev);
        expectedTree = prev.candidate.candidateTreeSha!;
      } finally {
        await h1.close();
      }

      const crash1 = await runWorker({
        action: "execute",
        dbPath: wsDoubleCrash.dbPath,
        evidenceBaseDir: wsDoubleCrash.evidenceBaseDir,
        allowedBareRemoteRoot: wsDoubleCrash.rootDir,
        taskId: seeded.taskId,
        idempotencyKey: "idem-double-crash-1",
        request: req,
        killSelfAt: "afterCommitPersisted",
      });
      assert.equal(crash1.exitCode, 137);

      const hRec1 = openHarness(wsDoubleCrash);
      let deliveryId!: string;
      let commitSha!: string;
      let remoteFp!: string;
      let retryToken1!: string;
      try {
        const s1 = recoverInterruptedGitDeliveriesOnStartup(hRec1.stateStore);
        assert.equal(s1.flaggedInspectionCount, 1);
        const rec1 = await hRec1.deliverer.reconcile(seeded.taskId);
        assert.equal(rec1.outcome, "remote_absent_retryable");
        assert.ok(rec1.delivery?.retryToken);
        deliveryId = rec1.delivery!.deliveryId;
        commitSha = rec1.delivery!.commitSha!;
        remoteFp = rec1.delivery!.remoteFingerprint;
        retryToken1 = rec1.delivery!.retryToken!;
      } finally {
        await hRec1.close();
      }

      // Second crash during retryPush right after marking pushing.
      const crash2 = await runWorker({
        action: "retry_push",
        dbPath: wsDoubleCrash.dbPath,
        evidenceBaseDir: wsDoubleCrash.evidenceBaseDir,
        allowedBareRemoteRoot: wsDoubleCrash.rootDir,
        taskId: seeded.taskId,
        idempotencyKey: "idem-double-crash-retry-1",
        request: {
          deliveryId,
          expectedCommitSha: commitSha,
          expectedRemoteFingerprint: remoteFp,
          expectedTargetBranch: "soloforge/v05b-double-crash",
          expectedRetryToken: retryToken1,
          humanConfirmed: true,
        },
        killSelfAt: "beforePush",
      });
      assert.equal(crash2.exitCode, 137);

      // Second startup recovery must append a second delivery_needs_inspection audit event (Defect #6).
      const hRec2 = openHarness(wsDoubleCrash);
      try {
        const s2 = recoverInterruptedGitDeliveriesOnStartup(hRec2.stateStore);
        assert.equal(s2.flaggedInspectionCount, 1);
        const inspectionEvents = hRec2.stateStore
          .listEvents(seeded.taskId)
          .filter((e) => e.eventType === "delivery_needs_inspection" && e.processingResult === "applied");
        assert.equal(inspectionEvents.length, 2, `expected 2 startup inspection audit events, got ${inspectionEvents.length}`);

        const rec2 = await hRec2.deliverer.reconcile(seeded.taskId);
        assert.equal(rec2.outcome, "remote_absent_retryable");
        assert.ok(rec2.delivery?.retryToken);
        assert.notEqual(rec2.delivery!.retryToken, retryToken1, "new reconcile must mint a fresh retryToken");
        const finalRes = await hRec2.deliverer.retryPush(seeded.taskId, "idem-double-crash-retry-2", {
          deliveryId,
          expectedCommitSha: commitSha,
          expectedRemoteFingerprint: remoteFp,
          expectedTargetBranch: "soloforge/v05b-double-crash",
          expectedRetryToken: rec2.delivery!.retryToken!,
          humanConfirmed: true,
        });
        assert.equal(finalRes.delivery.status, "pushed");
        assert.equal(finalRes.delivery.commitSha, commitSha);
        assert.equal(listGitDeliveries(hRec2.stateStore, seeded.taskId).length, 1);
        assertCommitMatchesCandidateAndBaseline(
          wsDoubleCrash.bareRemoteDir,
          "refs/heads/soloforge/v05b-double-crash",
          commitSha,
          expectedTree,
          wsDoubleCrash.baselineSha,
        );
      } finally {
        await hRec2.close();
      }
    } finally {
      await wsDoubleCrash.cleanup();
    }

    // 6c. Real crash AFTER remote accepted push, before local DB marked pushed -> reconcile confirms without re-push.
    const wsPostPush = await createV05ATestWorkspace();
    try {
      const seeded = await seedSupervisedDeliveryTask(wsPostPush, { key: "task-v05b-crash-postpush" });
      const h1 = openHarness(wsPostPush);
      let req!: DeliveryExecuteRequest;
      let expectedTree!: string;
      try {
        const prev = await h1.deliverer.preview(seeded.taskId, {
          targetBranch: "soloforge/v05b-crash-postpush",
          commitMessage: "feat: 远端落盘后落库前崩溃恢复演练",
        });
        req = buildExecuteRequest(prev);
        expectedTree = prev.candidate.candidateTreeSha!;
      } finally {
        await h1.close();
      }
      const crashed = await runWorker({
        action: "execute",
        dbPath: wsPostPush.dbPath,
        evidenceBaseDir: wsPostPush.evidenceBaseDir,
        allowedBareRemoteRoot: wsPostPush.rootDir,
        taskId: seeded.taskId,
        idempotencyKey: "idem-postpush-crash",
        request: req,
        killSelfAt: "afterPushSucceededBeforePersist",
      });
      assert.equal(crashed.exitCode, 137);

      const h2 = openHarness(wsPostPush);
      try {
        const s = recoverInterruptedGitDeliveriesOnStartup(h2.stateStore);
        assert.equal(s.flaggedInspectionCount, 1);
        const rec = await h2.deliverer.reconcile(seeded.taskId);
        assert.equal(rec.outcome, "reconciled_pushed");
        assert.equal(rec.delivery?.status, "pushed");
        assert.equal(h2.stateStore.getTask(seeded.taskId)?.status, "completed");
        assertCommitMatchesCandidateAndBaseline(
          wsPostPush.bareRemoteDir,
          "refs/heads/soloforge/v05b-crash-postpush",
          rec.delivery!.commitSha!,
          expectedTree,
          wsPostPush.baselineSha,
        );
      } finally {
        await h2.close();
      }
    } finally {
      await wsPostPush.cleanup();
    }
  });
});
