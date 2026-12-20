import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  buildSanitizedConfigSnapshot,
  readCollabReport,
  resumePersistentCollabTask,
  runPersistentCollabTask,
} from "../src/collabRunner.js";
import {
  applyExecutionProfileOverrides,
  createDefaultMockRoleProfile,
  loadExecutionProfileFromFile,
} from "../src/executionConfig.js";
import { SqliteStateStore } from "../src/stateStore.js";
import { computeBufferSha256, TaskOrchestrator } from "../src/taskOrchestrator.js";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const DIST_ROOT = path.resolve(TEST_DIR, "..");
const REPO_ROOT = path.resolve(DIST_ROOT, "..");
const CLI_SCRIPT = path.join(DIST_ROOT, "src", "cli.js");

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v02a-rework2-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function writeEvidenceArtifact(
  evidenceDir: string,
  relPath: string,
  content: string,
): Promise<{ readonly filePath: string; readonly sha256: string; readonly absPath: string }> {
  const absPath = path.join(evidenceDir, relPath);
  await mkdir(path.dirname(absPath), { recursive: true });
  await writeFile(absPath, content, "utf8");
  return {
    filePath: relPath,
    sha256: computeBufferSha256(content),
    absPath,
  };
}

async function runCli(
  args: readonly string[],
  cwd: string = REPO_ROOT,
): Promise<{ readonly exitCode: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_SCRIPT, ...args], {
      cwd,
      env: {
        ...process.env,
        NODE_NO_WARNINGS: "1",
      },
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
    child.on("close", (exitCode) => resolve({ exitCode, stdout, stderr }));
  });
}

const SAMPLE_CRITERIA = [
  {
    id: "AC-1",
    description: "Input ['A', '', 'B', 'A'] returns ['A', 'B', 'A'].",
    verificationMethod: "Independent assertion",
  },
] as const;

describe("V02-A Secondary Re-verification Fixes (P1-A/B/C & P2-A/B/C)", () => {
  it("does not let an aborted resume confirm cancellation for a live lease holder", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const store = new SqliteStateStore({ dbPath });
      try {
        const orch = new TaskOrchestrator(store, evidenceDir);
        const profiles = {
          designerProfile: createDefaultMockRoleProfile("designer"),
          developerProfile: createDefaultMockRoleProfile("developer"),
          reviewerProfile: createDefaultMockRoleProfile("reviewer"),
          independencePolicy: "independent_session" as const,
        };
        const { task, initialNodes } = orch.createTask({
          rawRequirement: "Verify cancellation ownership.",
          configSnapshot: buildSanitizedConfigSnapshot(profiles),
          evidenceDir,
        });
        const lease = orch.acquireWorkspaceLease({ taskId: task.taskId, workspaceKey: task.workspaceKey });
        assert.equal(lease.acquired, true);
        const running = orch.startNodeAttempt({
          taskId: task.taskId,
          nodeId: initialNodes[0]!.nodeId,
          executorKind: "mock",
          executionMode: "mock",
          requireWorkspaceLease: true,
          workspaceLeaseToken: lease.lease.leaseToken,
        });
        assert.equal(running.started, true);
        assert.equal(orch.transitionTaskStatus({
          taskId: task.taskId,
          targetStatus: "cancelling",
          reason: "A separate cancellation request is pending.",
        }).transitioned, true);

        const importSource = (name: string): string =>
          JSON.stringify(pathToFileURL(path.join(DIST_ROOT, "src", name)).href);
        const worker = spawnSync(process.execPath, ["--input-type=module", "-e", `
          import { resumePersistentCollabTask } from ${importSource("collabRunner.js")};
          import { createDefaultMockRoleProfile as mock } from ${importSource("executionConfig.js")};
          const result = await resumePersistentCollabTask({
            taskId: ${JSON.stringify(task.taskId)},
            stateDbPath: ${JSON.stringify(dbPath)},
            evidenceBaseDir: ${JSON.stringify(evidenceDir)},
            designerProfile: mock("designer"), developerProfile: mock("developer"),
            reviewerProfile: mock("reviewer"), signal: AbortSignal.abort(),
          });
          console.log(result.report?.status);
        `], { encoding: "utf8", timeout: 5_000 });
        assert.equal(worker.status, 0, worker.stderr);
        assert.equal(worker.stdout.trim(), "cancelled");
        assert.equal(store.getTask(task.taskId)?.status, "cancelling");
        assert.equal(store.getAttempt(running.attempt.attemptId)?.status, "running");
        assert.equal(store.getAttempt(running.attempt.attemptId)?.exitConfirmed, null);
        assert.equal(store.getWorkspaceLease(task.workspaceKey)?.leaseToken, lease.lease.leaseToken);
        assert.equal(orch.cancelTask(task.taskId).cancellationState, "cancelling");

        const completion = {
          taskId: task.taskId,
          requirementVersion: running.attempt.requirementVersion,
          nodeId: running.node.nodeId,
          round: running.node.round,
          attemptId: running.attempt.attemptId,
          attemptNo: running.attempt.attemptNo,
          leaseToken: running.attempt.leaseToken,
          outcome: "cancelled" as const,
          telemetry: { exitConfirmed: true },
        };
        assert.equal(orch.submitAttemptCompletion({
          ...completion, eventId: "cancel-without-workspace-owner",
        }).accepted, false);
        assert.equal(orch.submitAttemptCompletion({
          ...completion, eventId: "cancel-by-workspace-owner",
          workspaceLeaseToken: lease.lease.leaseToken,
        }).accepted, true);
        assert.equal(store.getTask(task.taskId)?.status, "cancelled");
        assert.equal(store.getAttempt(running.attempt.attemptId)?.exitConfirmed, true);
        assert.equal(orch.releaseWorkspaceLease(task.workspaceKey, lease.lease.leaseToken), true);

        const idle = orch.createTask({
          rawRequirement: "Cancel between stages.",
          configSnapshot: buildSanitizedConfigSnapshot(profiles),
          evidenceDir,
        }).task;
        const idleLease = orch.acquireWorkspaceLease({ taskId: idle.taskId, workspaceKey: idle.workspaceKey });
        assert.equal(idleLease.acquired, true);
        assert.equal(orch.cancelTask(idle.taskId, "Cancel requested.").cancellationState, "cancelling");
        assert.equal(store.getWorkspaceLease(idle.workspaceKey)?.leaseToken, idleLease.lease.leaseToken);
        assert.equal(orch.cancelTask(
          idle.taskId, "Owner is between stages.", idleLease.lease.leaseToken,
        ).cancellationState, "cancelled");
        assert.equal(store.getWorkspaceLease(idle.workspaceKey), null);
      } finally {
        store.close();
      }
    });
  });

  it("pins resolved endpoint and auth sources across resume without persisting credentials", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const base = await loadExecutionProfileFromFile(path.join(
        REPO_ROOT, "docs", "examples", "v01b2-real-execution-config.example.json",
      ));
      const originalEndpoint = "https://original-gateway.invalid/anthropic";
      const changedEndpoint = "https://original-gateway.invalid/other-route";
      const originalToken = "offline-fixture-secret-original";
      const developerProfile = {
        ...base,
        policy: { ...base.policy, allowRealExecution: true, allowSendRepoContent: true },
        connection: {
          ...base.connection,
          baseUrl: null,
          baseUrlEnvVar: "SOLOFORGE_TEST_GATEWAY",
          credentialEnvVar: "SOLOFORGE_TEST_TOKEN",
        },
      };
      const profiles = {
        designerProfile: createDefaultMockRoleProfile("designer"),
        developerProfile,
        developerEnvSource: {
          SOLOFORGE_TEST_GATEWAY: originalEndpoint, SOLOFORGE_TEST_TOKEN: originalToken,
        },
        reviewerProfile: createDefaultMockRoleProfile("reviewer"),
        independencePolicy: "independent_session" as const,
      };
      const snapshot = buildSanitizedConfigSnapshot(profiles);
      for (const value of [originalEndpoint, originalToken]) {
        assert.equal(JSON.stringify(snapshot).includes(value), false);
      }
      const store = new SqliteStateStore({ dbPath });
      const orch = new TaskOrchestrator(store, evidenceDir);
      const { task } = orch.createTask({
        rawRequirement: "Offline connection validation.", configSnapshot: snapshot, evidenceDir,
      });
      const legacy = orch.createTask({
        rawRequirement: "Legacy snapshot without connection identity.",
        configSnapshot: { roles: {
          designer: { toolKind: "mock" },
          developer: { toolKind: developerProfile.tool.kind },
          reviewer: { toolKind: "mock" },
        } },
        evidenceDir,
      }).task;
      store.close();

      const options = {
        ...profiles,
        taskId: task.taskId,
        stateDbPath: dbPath,
        evidenceBaseDir: evidenceDir,
        explicitRealExecutionAuthorized: true,
        signal: AbortSignal.abort(), // Reach configuration validation but never launch an actor.
      };
      const changedAuthSource = {
        ...developerProfile,
        connection: { ...developerProfile.connection, credentialEnvVar: "SOLOFORGE_TEST_OTHER_TOKEN" },
      };
      for (const overrides of [
        { developerEnvSource: { ...profiles.developerEnvSource, SOLOFORGE_TEST_GATEWAY: changedEndpoint } },
        { developerEnvSource: { SOLOFORGE_TEST_TOKEN: originalToken } },
        { developerProfile: changedAuthSource },
      ]) {
        const result = await resumePersistentCollabTask({ ...options, ...overrides });
        assert.equal(result.report?.status, "blocked");
        assert.equal(result.report?.failureCode, "preflight_failed");
        assert.match(result.report?.sanitizedError ?? "", /connection identity/);
        assert.equal(result.detail?.task.status, "queued");
        assert.equal(result.detail?.attempts.length, 0);
        assert.equal(result.detail?.task.collabId, null);
        const serialized = JSON.stringify(result);
        for (const value of [originalEndpoint, changedEndpoint, originalToken]) {
          assert.equal(serialized.includes(value), false);
        }
      }
      const unchangedConnection = await resumePersistentCollabTask({
        ...options,
        developerEnvSource: { ...profiles.developerEnvSource, SOLOFORGE_TEST_TOKEN: "offline-token-rotated" },
      });
      assert.equal(unchangedConnection.report?.failureCode, "cancelled");
      assert.equal(unchangedConnection.detail?.attempts.length, 0);

      const legacyResult = await resumePersistentCollabTask({ ...options, taskId: legacy.taskId });
      assert.equal(legacyResult.report?.status, "blocked");
      assert.match(legacyResult.report?.sanitizedError ?? "", /no connection identity/);
      assert.equal(legacyResult.detail?.attempts.length, 0);
    });
  });

  it("P1-A: cancelling a task revokes candidate authorization and invalidates active/verified candidates while preserving historical evidence", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "p1-a.sqlite");

      const runRes = await runPersistentCollabTask({
        taskId: "task-p1a-cancel",
        designerProfile: createDefaultMockRoleProfile("designer"),
        developerProfile: createDefaultMockRoleProfile("developer"),
        reviewerProfile: createDefaultMockRoleProfile("reviewer"),
        independencePolicy: "independent_session",
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
      });
      assert.ok(runRes.report !== null);
      assert.equal(runRes.report.status, "passed");
      assert.equal(runRes.report.deliveryEligible, true);
      assert.equal(runRes.detail?.task.status, "ready_for_delivery");

      const candidateId = runRes.detail!.candidates[0]!.candidateId;
      const initialEvidenceCount = runRes.detail!.evidences.length;
      assert.ok(initialEvidenceCount >= 4);

      const store = new SqliteStateStore({ dbPath });
      try {
        const orch = new TaskOrchestrator(store, evidenceDir);

        // Before cancel: candidate IS authorized
        const authBefore = orch.verifyCandidateAuthorization("task-p1a-cancel", candidateId, {
          requireReviewPass: true,
        });
        assert.equal(authBefore.authorized, true);

        // Cancel the ready_for_delivery task
        const cancelled = orch.cancelTask("task-p1a-cancel", "Revoke delivery authorization after review");
        assert.equal(cancelled.cancelled, true);
        assert.equal(cancelled.task.status, "cancelled");
        assert.equal(cancelled.preservedEvidenceCount, initialEvidenceCount);

        // Historical evidences remain preserved and intact on disk
        const detailAfter = orch.getTaskDetail("task-p1a-cancel")!;
        assert.equal(detailAfter.evidences.length, initialEvidenceCount);
        assert.ok(detailAfter.evidenceIntegrity.every((c) => c.valid));

        // Candidate is invalidated and authorization is strictly revoked
        const candAfter = store.getCandidate(candidateId)!;
        assert.equal(candAfter.status, "invalidated");

        const authAfter = orch.verifyCandidateAuthorization("task-p1a-cancel", candidateId, {
          requireReviewPass: true,
        });
        assert.equal(authAfter.authorized, false);
        assert.equal(authAfter.failureCode, "task_cancelled");
      } finally {
        store.close();
      }
    });
  });

  it("P1-B: resume preserves saved execution limits and rejects conflicting limits/permissions before launch without polluting task state", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "p1-b.sqlite");

      // 1. Start task via CLI with explicit --timeout-ms 4321 and pause after Designer
      const run1 = await runCli([
        "task",
        "run",
        "--task-id",
        "task-p1b-limits",
        "--max-stages",
        "1",
        "--timeout-ms",
        "4321",
        "--evidence-dir",
        evidenceDir,
        "--state-db",
        dbPath,
        "--json",
      ]);
      assert.equal(run1.exitCode, 0, run1.stderr);
      const run1Json = JSON.parse(run1.stdout) as { paused: boolean; detail: { task: { status: string } } };
      assert.equal(run1Json.paused, true);
      assert.equal(run1Json.detail.task.status, "running");

      // 2. Resuming with a conflicting --timeout-ms 9999 MUST be rejected BEFORE launch & leave task status unpolluted
      const badTimeoutResume = await runCli([
        "task",
        "resume",
        "task-p1b-limits",
        "--timeout-ms",
        "9999",
        "--evidence-dir",
        evidenceDir,
        "--state-db",
        dbPath,
        "--json",
      ]);
      assert.equal(badTimeoutResume.exitCode, 1, "Conflicting --timeout-ms on resume MUST fail");
      const badTimeoutJson = JSON.parse(badTimeoutResume.stdout) as {
        report: { status: string; failureCode: string | null; roles: { developer: { executed: boolean } } };
        detail: { task: { status: string }; attempts: unknown[] };
      };
      assert.equal(badTimeoutJson.report.status, "blocked");
      assert.equal(badTimeoutJson.report.failureCode, "preflight_failed");
      assert.equal(badTimeoutJson.report.roles.developer.executed, false);
      assert.equal(badTimeoutJson.detail.task.status, "running", "Task status must NOT be polluted by rejected resume");
      assert.equal(badTimeoutJson.detail.attempts.length, 1, "No new attempt may start on config conflict");

      // 3. Programmatic resume with conflicting profile limits (maxBudgetUsd, maxCliLaunches, allowedTools, allowDiagnosticReviewOnBlockedDeveloper) MUST reject before launch
      const baseDesigner = applyExecutionProfileOverrides(createDefaultMockRoleProfile("designer"), { timeoutMs: 4321 });
      const baseDeveloper = applyExecutionProfileOverrides(createDefaultMockRoleProfile("developer"), { timeoutMs: 4321 });
      const baseReviewer = applyExecutionProfileOverrides(createDefaultMockRoleProfile("reviewer"), { timeoutMs: 4321 });

      const conflictingDevBudget = {
        ...baseDeveloper,
        policy: { ...baseDeveloper.policy, maxBudgetUsd: 9.5 },
      };
      const badBudgetRes = await resumePersistentCollabTask({
        taskId: "task-p1b-limits",
        designerProfile: baseDesigner,
        developerProfile: conflictingDevBudget,
        reviewerProfile: baseReviewer,
        independencePolicy: "independent_session",
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
      });
      assert.equal(badBudgetRes.report?.status, "blocked");
      assert.equal(badBudgetRes.report?.failureCode, "preflight_failed");
      assert.equal(badBudgetRes.detail?.task.status, "running");
      assert.equal(badBudgetRes.detail?.attempts.length, 1);

      const conflictingDevLaunches = {
        ...baseDeveloper,
        policy: { ...baseDeveloper.policy, maxCliLaunches: 3 },
      };
      const badLaunchesRes = await resumePersistentCollabTask({
        taskId: "task-p1b-limits",
        designerProfile: baseDesigner,
        developerProfile: conflictingDevLaunches,
        reviewerProfile: baseReviewer,
        independencePolicy: "independent_session",
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
      });
      assert.equal(badLaunchesRes.report?.status, "blocked");
      assert.equal(badLaunchesRes.detail?.attempts.length, 1);

      const conflictingTools = {
        ...baseDeveloper,
        policy: { ...baseDeveloper.policy, allowedTools: ["Read"] },
      };
      const badToolsRes = await resumePersistentCollabTask({
        taskId: "task-p1b-limits",
        designerProfile: baseDesigner,
        developerProfile: conflictingTools,
        reviewerProfile: baseReviewer,
        independencePolicy: "independent_session",
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
      });
      assert.equal(badToolsRes.report?.status, "blocked");
      assert.equal(badToolsRes.detail?.attempts.length, 1);

      const badDiagFlagRes = await resumePersistentCollabTask({
        taskId: "task-p1b-limits",
        designerProfile: baseDesigner,
        developerProfile: baseDeveloper,
        reviewerProfile: baseReviewer,
        independencePolicy: "independent_session",
        allowDiagnosticReviewOnBlockedDeveloper: true,
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
      });
      assert.equal(badDiagFlagRes.report?.status, "blocked");
      assert.equal(badDiagFlagRes.detail?.attempts.length, 1);

      // 4. Resuming via CLI WITHOUT repeating --timeout-ms or --evidence-dir MUST inherit saved limits (4321) and complete cleanly
      const cleanResume = await runCli([
        "task",
        "resume",
        "task-p1b-limits",
        "--state-db",
        dbPath,
        "--json",
      ]);
      assert.equal(cleanResume.exitCode, 0, cleanResume.stderr);
      const cleanJson = JSON.parse(cleanResume.stdout) as {
        report: { status: string; deliveryEligible: boolean };
        detail: { task: { status: string }; attempts: unknown[] };
      };
      assert.equal(cleanJson.report.status, "passed");
      assert.equal(cleanJson.report.deliveryEligible, true);
      assert.equal(cleanJson.detail.task.status, "ready_for_delivery");
      assert.equal(cleanJson.detail.attempts.length, 3);
    });
  });

  it("P1-C: diagnostic blocked develop branch rejects unsealed or unconfirmed-exit attempts and never seals candidates or dispatches review", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "p1-c.sqlite");
      const diffEv = await writeEvidenceArtifact(evidenceDir, "p1c/workspace.diff", "--- a/src/tags.mjs\n+++ b/src/tags.mjs\n+fixed\n");
      const devRepEv = await writeEvidenceArtifact(
        evidenceDir,
        "p1c/dev-report.json",
        JSON.stringify({ runId: "run-p1c", diffSha256: diffEv.sha256, status: "blocked" }),
      );

      const store = new SqliteStateStore({ dbPath });
      try {
        const orch = new TaskOrchestrator(store, evidenceDir);
        const created = orch.createTask({
          rawRequirement: "Diagnostic branch safety check",
          configSnapshot: { mode: "test" },
          evidenceDir,
        });
        const tid = created.task.taskId;
        const designNode = created.initialNodes[0]!;
        const designEv = await writeEvidenceArtifact(
          evidenceDir,
          "p1c/design.json",
          JSON.stringify({ status: "ready" }),
        );
        const ds = orch.startNodeAttempt({
          taskId: tid,
          nodeId: designNode.nodeId,
          executorKind: "mock",
          executionMode: "mock",
        });
        assert.equal(ds.started, true);
        const dc = orch.submitAttemptCompletion({
          eventId: "evt-p1c-design",
          taskId: tid,
          requirementVersion: 1,
          nodeId: designNode.nodeId,
          round: 1,
          attemptId: ds.attempt.attemptId,
          attemptNo: 1,
          leaseToken: ds.attempt.leaseToken,
          outcome: "completed",
          artifactSealed: true,
          telemetry: { exitConfirmed: true },
          frozenDesign: {
            requirementSummary: "Frozen P1-C",
            acceptanceCriteria: SAMPLE_CRITERIA,
            sourceDesignId: "design-p1c",
            sourceReportPath: designEv.filePath,
          },
          evidences: [{ evidenceType: "design_report", filePath: designEv.filePath, contentSha256: designEv.sha256 }],
        });
        assert.equal(dc.accepted, true);
        const devNodeId = dc.createdNextNodeIds[0]!;

        const devStart = orch.startNodeAttempt({
          taskId: tid,
          nodeId: devNodeId,
          executorKind: "mock",
          executionMode: "mock",
        });
        assert.equal(devStart.started, true);

        const sealedCandidatePayload = {
          sourceRunId: "run-p1c",
          diffSha256: diffEv.sha256,
          snapshotSha256: computeBufferSha256("snap-p1c"),
          diffText: "+fixed",
          changedFiles: ["src/tags.mjs"],
          diffPath: diffEv.filePath,
          reportPath: devRepEv.filePath,
        };
        const devEvidences = [
          { evidenceType: "developer_report" as const, filePath: devRepEv.filePath, contentSha256: devRepEv.sha256 },
          { evidenceType: "candidate_diff" as const, filePath: diffEv.filePath, contentSha256: diffEv.sha256 },
        ];

        // 1. artifactSealed=false MUST be rejected
        const r1 = orch.submitAttemptCompletion({
          eventId: "evt-p1c-unsealed-false",
          taskId: tid,
          requirementVersion: 1,
          nodeId: devNodeId,
          round: 1,
          attemptId: devStart.attempt.attemptId,
          attemptNo: 1,
          leaseToken: devStart.attempt.leaseToken,
          outcome: "blocked",
          failureCode: "model_unverified",
          artifactSealed: false,
          telemetry: { exitConfirmed: true },
          allowDiagnosticDispatchOnBlocked: true,
          sealedCandidate: sealedCandidatePayload,
          evidences: devEvidences,
        });
        assert.equal(r1.accepted, false);
        assert.equal(r1.failureCode, "unsealed_attempt_artifact");
        assert.equal(r1.candidate, null);
        assert.equal(r1.createdNextNodeIds.length, 0);
        assert.equal(store.listCandidates(tid).length, 0);

        // 2. omitted artifactSealed MUST also be rejected on diagnostic blocked branch
        const r2 = orch.submitAttemptCompletion({
          eventId: "evt-p1c-unsealed-omitted",
          taskId: tid,
          requirementVersion: 1,
          nodeId: devNodeId,
          round: 1,
          attemptId: devStart.attempt.attemptId,
          attemptNo: 1,
          leaseToken: devStart.attempt.leaseToken,
          outcome: "blocked",
          failureCode: "model_unverified",
          telemetry: { exitConfirmed: true },
          allowDiagnosticDispatchOnBlocked: true,
          sealedCandidate: sealedCandidatePayload,
          evidences: devEvidences,
        });
        assert.equal(r2.accepted, false);
        assert.equal(r2.failureCode, "unsealed_attempt_artifact");
        assert.equal(store.listCandidates(tid).length, 0);

        // 3. exitConfirmed=false MUST be rejected
        const r3 = orch.submitAttemptCompletion({
          eventId: "evt-p1c-exit-false",
          taskId: tid,
          requirementVersion: 1,
          nodeId: devNodeId,
          round: 1,
          attemptId: devStart.attempt.attemptId,
          attemptNo: 1,
          leaseToken: devStart.attempt.leaseToken,
          outcome: "blocked",
          failureCode: "model_unverified",
          artifactSealed: true,
          telemetry: { exitConfirmed: false },
          allowDiagnosticDispatchOnBlocked: true,
          sealedCandidate: sealedCandidatePayload,
          evidences: devEvidences,
        });
        assert.equal(r3.accepted, false);
        assert.equal(r3.failureCode, "exit_unconfirmed");
        assert.equal(store.listCandidates(tid).length, 0);

        // 4. External attempt with omitted/unknown exitConfirmed MUST be rejected
        const r4 = orch.submitAttemptCompletion({
          eventId: "evt-p1c-exit-unknown",
          taskId: tid,
          requirementVersion: 1,
          nodeId: devNodeId,
          round: 1,
          attemptId: devStart.attempt.attemptId,
          attemptNo: 1,
          leaseToken: devStart.attempt.leaseToken,
          outcome: "blocked",
          failureCode: "model_unverified",
          artifactSealed: true,
          allowDiagnosticDispatchOnBlocked: true,
          sealedCandidate: sealedCandidatePayload,
          evidences: devEvidences,
        });
        assert.equal(r4.accepted, false);
        assert.equal(r4.failureCode, "unknown_process_state");
        assert.equal(store.listCandidates(tid).length, 0);
        assert.equal(store.listNodes(tid).filter((n) => n.nodeType === "review").length, 0);

        // 5. Valid diagnostic blocked event WITH artifactSealed=true AND exitConfirmed=true AND verified evidence succeeds
        const r5 = orch.submitAttemptCompletion({
          eventId: "evt-p1c-valid-diag",
          taskId: tid,
          requirementVersion: 1,
          nodeId: devNodeId,
          round: 1,
          attemptId: devStart.attempt.attemptId,
          attemptNo: 1,
          leaseToken: devStart.attempt.leaseToken,
          outcome: "blocked",
          failureCode: "model_unverified",
          artifactSealed: true,
          telemetry: { exitConfirmed: true },
          allowDiagnosticDispatchOnBlocked: true,
          sealedCandidate: sealedCandidatePayload,
          evidences: devEvidences,
        });
        assert.equal(r5.accepted, true);
        assert.ok(r5.candidate !== null);
        assert.equal(r5.createdNextNodeIds.length, 1);
      } finally {
        store.close();
      }
    });
  });

  it("P2-A: task inspect resolves evidenceDir from persisted task record without polluting state, and explicit conflicting --evidence-dir fails cleanly", async () => {
    await withTempDir(async (tmpDir) => {
      const customEvidenceDir = path.join(tmpDir, "custom-runs-dir");
      const wrongEvidenceDir = path.join(tmpDir, "wrong-runs-dir");
      const dbPath = path.join(tmpDir, "p2-a.sqlite");

      const run1 = await runCli([
        "task",
        "run",
        "--task-id",
        "task-p2a-inspect",
        "--max-stages",
        "1",
        "--evidence-dir",
        customEvidenceDir,
        "--state-db",
        dbPath,
        "--json",
      ]);
      assert.equal(run1.exitCode, 0, run1.stderr);

      // 1. task inspect WITHOUT --evidence-dir MUST resolve task.evidenceDir from DB and report resumable (NOT needs_inspection)
      const inspDefault = await runCli([
        "task",
        "inspect",
        "task-p2a-inspect",
        "--state-db",
        dbPath,
        "--json",
      ]);
      assert.equal(inspDefault.exitCode, 0, `Expected exit 0, stderr=${inspDefault.stderr}, stdout=${inspDefault.stdout}`);
      const inspJson = JSON.parse(inspDefault.stdout) as {
        verdict: string;
        canResume: boolean;
        taskStatus: string;
        evidenceFailures: unknown[];
      };
      assert.equal(inspJson.verdict, "resumable");
      assert.equal(inspJson.canResume, true);
      assert.equal(inspJson.taskStatus, "running");
      assert.equal(inspJson.evidenceFailures.length, 0);

      // 2. task show WITHOUT --evidence-dir MUST also verify evidence integrity against persisted task.evidenceDir
      const showDefault = await runCli([
        "task",
        "show",
        "task-p2a-inspect",
        "--state-db",
        dbPath,
        "--json",
      ]);
      assert.equal(showDefault.exitCode, 0, showDefault.stderr);
      const showJson = JSON.parse(showDefault.stdout) as {
        evidenceIntegrity: Array<{ valid: boolean }>;
      };
      assert.ok(showJson.evidenceIntegrity.length > 0);
      assert.ok(showJson.evidenceIntegrity.every((c) => c.valid));

      // 3. task inspect WITH explicit conflicting --evidence-dir MUST fail explicitly WITHOUT polluting task status to needs_inspection
      const inspConflict = await runCli([
        "task",
        "inspect",
        "task-p2a-inspect",
        "--evidence-dir",
        wrongEvidenceDir,
        "--state-db",
        dbPath,
        "--json",
      ]);
      assert.notEqual(inspConflict.exitCode, 0, "Conflicting --evidence-dir on task inspect MUST fail");

      // 4. task resume WITH invalid --repo . MUST fail WITHOUT polluting task status to blocked
      const badRepoResume = await runCli([
        "task",
        "resume",
        "task-p2a-inspect",
        "--repo",
        ".",
        "--state-db",
        dbPath,
        "--json",
      ]);
      assert.equal(badRepoResume.exitCode, 1);

      // Verify persisted task status is STILL cleanly running (never polluted to needs_inspection or blocked)
      const store = new SqliteStateStore({ dbPath });
      try {
        const persisted = store.getTask("task-p2a-inspect")!;
        assert.equal(persisted.status, "running");
        const orchWithWrongCtorDir = new TaskOrchestrator(store, wrongEvidenceDir);
        const progInsp = await orchWithWrongCtorDir.inspectTaskRecovery("task-p2a-inspect");
        assert.equal(progInsp.verdict, "resumable");
        assert.equal(progInsp.canResume, true);
        assert.equal(store.getTask("task-p2a-inspect")?.status, "running");
      } finally {
        store.close();
      }
    });
  });

  it("P2-B: failed resume requests never overwrite an existing successful task.collabId report pointer", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "p2-b.sqlite");

      const initial = await runPersistentCollabTask({
        taskId: "task-p2b-pointer",
        designerProfile: createDefaultMockRoleProfile("designer"),
        developerProfile: createDefaultMockRoleProfile("developer"),
        reviewerProfile: createDefaultMockRoleProfile("reviewer"),
        independencePolicy: "independent_session",
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
      });
      assert.ok(initial.report !== null);
      assert.equal(initial.report.status, "passed");
      assert.equal(initial.report.deliveryEligible, true);
      const originalCollabId = initial.report.collabId;

      // Trigger multiple failed resume requests against the completed task
      // 1) --repo . (real_repo_rejected)
      const badRepo = await runCli([
        "task",
        "resume",
        "task-p2b-pointer",
        "--repo",
        ".",
        "--evidence-dir",
        evidenceDir,
        "--state-db",
        dbPath,
        "--json",
      ]);
      assert.equal(badRepo.exitCode, 1);

      // 2) normal resume against already_terminal task
      const termResume = await runCli([
        "task",
        "resume",
        "task-p2b-pointer",
        "--evidence-dir",
        evidenceDir,
        "--state-db",
        dbPath,
        "--json",
      ]);
      assert.equal(termResume.exitCode, 1);

      // 3) conflicting workspaceKey
      const badWs = await runCli([
        "task",
        "resume",
        "task-p2b-pointer",
        "--workspace-key",
        "workspace:other",
        "--evidence-dir",
        evidenceDir,
        "--state-db",
        dbPath,
        "--json",
      ]);
      assert.equal(badWs.exitCode, 1);

      // Verify task.collabId STILL points to the original successful report and task status is untouched
      const store = new SqliteStateStore({ dbPath });
      try {
        const persisted = store.getTask("task-p2b-pointer")!;
        assert.equal(persisted.status, "ready_for_delivery");
        assert.equal(
          persisted.collabId,
          originalCollabId,
          "Failed resume requests MUST NOT overwrite successful task.collabId",
        );
      } finally {
        store.close();
      }
      const resolved = await readCollabReport(originalCollabId, evidenceDir);
      assert.equal(resolved.status, "passed");
      assert.equal(resolved.deliveryEligible, true);
    });
  });

  it("P2-C: task run explicitly rejects unsupported --workflow-mode fan_in_verify without silently running collab_v01", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "p2-c.sqlite");

      const res = await runCli([
        "task",
        "run",
        "--workflow-mode",
        "fan_in_verify",
        "--evidence-dir",
        evidenceDir,
        "--state-db",
        dbPath,
        "--json",
      ]);
      assert.notEqual(
        res.exitCode,
        0,
        "task run --workflow-mode fan_in_verify MUST fail with non-zero exit code",
      );
      assert.match(
        `${res.stderr}\n${res.stdout}`,
        /fan_in_verify|not executable|unsupported|role_not_implemented/i,
      );

      // Must NOT have silently created a collab_v01 task or launched any roles
      if (existsSync(dbPath)) {
        const store = new SqliteStateStore({ dbPath });
        try {
          assert.equal(store.listTasks().length, 0, "Must not create a collab_v01 task when fan_in_verify is rejected");
        } finally {
          store.close();
        }
      }
      if (existsSync(evidenceDir)) {
        const entries = await readdir(evidenceDir);
        assert.equal(entries.length, 0, "Must not create any run/collab directories when fan_in_verify is rejected");
      }
    });
  });
});
