import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  readCollabReport,
  runPersistentCollabTask,
} from "../src/collabRunner.js";
import {
  createDefaultMockRoleProfile,
} from "../src/executionConfig.js";
import { isPidAlive } from "../src/processExecutor.js";
import {
  computeCandidateDigest,
  CURRENT_CANDIDATE_DIGEST_VERSION,
  readCrossReviewReport,
} from "../src/reviewRunner.js";
import { SqliteStateStore } from "../src/stateStore.js";
import {
  computeBufferSha256,
  DEFAULT_VERIFICATION_PLAN_VERSION,
  TaskOrchestrator,
} from "../src/taskOrchestrator.js";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const DIST_ROOT = path.resolve(TEST_DIR, "..");
const REPO_ROOT = path.resolve(DIST_ROOT, "..");
const CLI_SCRIPT = path.join(DIST_ROOT, "src", "cli.js");
const FAKE_CLAUDE_SCRIPT = path.join(DIST_ROOT, "test", "fakeClaudeCli.js");
const COLLAB_RUNNER_MODULE = path.join(DIST_ROOT, "src", "collabRunner.js");
const EXEC_CONFIG_MODULE = path.join(DIST_ROOT, "src", "executionConfig.js");
const CODEX_DESIGNER_EXAMPLE = path.join(
  REPO_ROOT,
  "docs",
  "examples",
  "v01c1-codex-designer-config.example.json",
);

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v02a-rework-"));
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

async function waitForFile(filePath: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      const raw = await readFile(filePath, "utf8").catch(() => "");
      if (raw.trim().length > 0) {
        return raw;
      }
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for file: ${filePath}`);
}

const SAMPLE_CRITERIA = [
  {
    id: "AC-1",
    description: "Input ['A', '', 'B', 'A'] returns ['A', 'B', 'A'].",
    verificationMethod: "Independent assertion",
  },
  {
    id: "AC-2",
    description: "Empty array returns [].",
    verificationMethod: "Independent assertion",
  },
] as const;

describe("V02-A Independent Review Rework Regressions (P1-1..P1-5, P2-1..P2-2)", () => {
  it("P1-1: unifies candidateDigest with workspaceSnapshot, validates actual review file contents, rejects Candidate A review for Candidate B, and supersedes old approvals without previousCandidateId", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "p1-1.sqlite");

      // Part A: Real persistent collab run MUST produce identical candidateDigest in SQLite and CrossReviewReport
      const realRes = await runPersistentCollabTask({
        designerProfile: createDefaultMockRoleProfile("designer"),
        developerProfile: createDefaultMockRoleProfile("developer"),
        reviewerProfile: createDefaultMockRoleProfile("reviewer"),
        independencePolicy: "independent_session",
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
      });
      assert.ok(realRes.report !== null);
      assert.equal(realRes.report.status, "passed");
      assert.equal(realRes.report.deliveryEligible, true);
      assert.ok(realRes.detail !== null);
      const candA = realRes.detail.candidates[0]!;
      const reviewReportPath = realRes.report.roles.reviewer.reportPath!;
      const reviewReportA = await readCrossReviewReport(reviewReportPath, evidenceDir);
      assert.equal(
        candA.candidateDigest,
        reviewReportA.candidateDigest,
        "SQLite candidateDigest MUST match CrossReviewReport v2-canonical-json digest (including workspaceSnapshot)",
      );
      assert.equal(reviewReportA.developerRunId, candA.sourceRunId);

      // Part B: Dispatch Round 2 WITHOUT passing previousCandidateId -> old Candidate A approval MUST be invalidated immediately
      const store = new SqliteStateStore({ dbPath });
      try {
        const orch = new TaskOrchestrator(store, evidenceDir);
        assert.equal(
          orch.verifyCandidateAuthorization(realRes.taskId, candA.candidateId, {
            requireReviewPass: true,
          }).authorized,
          true,
        );

        const round2 = orch.dispatchNextDevelopRound({
          taskId: realRes.taskId,
          reason: "Start Round 2 without specifying previousCandidateId",
        });
        assert.equal(round2.developNode.round, 2);

        // Old Candidate A MUST no longer be authorized for delivery
        const candAAuthAfterR2 = orch.verifyCandidateAuthorization(
          realRes.taskId,
          candA.candidateId,
          { requireReviewPass: true },
        );
        assert.equal(
          candAAuthAfterR2.authorized,
          false,
          "Starting Round 2 without previousCandidateId MUST supersede Candidate A approval",
        );
        assert.equal(store.getCandidate(candA.candidateId)?.status, "superseded");

        // Produce Candidate B in Round 2
        const repB = await writeEvidenceArtifact(
          evidenceDir,
          "p1-1-runB/report.json",
          JSON.stringify({ runId: "run-cand-b-p11", status: "passed" }),
        );
        const diffB = await writeEvidenceArtifact(
          evidenceDir,
          "p1-1-runB/workspace.diff",
          "diff --git a/src/tags.mjs b/src/tags.mjs\n+candidate B distinct implementation\n",
        );
        const frozenReq = store.getRequirementVersion(realRes.taskId, 1)!;
        const digestB = computeCandidateDigest({
          developerRunId: "run-cand-b-p11",
          allowedPaths: ["src/tags.mjs"],
          diffText: "diff --git a/src/tags.mjs b/src/tags.mjs\n+candidate B distinct implementation\n",
          requirementSummary: frozenReq.frozenRequirementSummary!,
          acceptanceCriteria: frozenReq.acceptanceCriteria,
        });
        assert.notEqual(digestB, candA.candidateDigest);

        const devBStart = orch.startNodeAttempt({
          taskId: realRes.taskId,
          nodeId: round2.developNode.nodeId,
          executorKind: "mock",
          executionMode: "mock",
        });
        assert.equal(devBStart.started, true);
        const devBComp = orch.submitAttemptCompletion({
          eventId: "evt-p11-dev-b",
          taskId: realRes.taskId,
          requirementVersion: 1,
          nodeId: round2.developNode.nodeId,
          round: 2,
          attemptId: devBStart.attempt.attemptId,
          attemptNo: 1,
          leaseToken: devBStart.attempt.leaseToken,
          outcome: "completed",
          telemetry: { exitConfirmed: true },
          sealedCandidate: {
            candidateId: "cand-B-p11",
            sourceRunId: "run-cand-b-p11",
            diffSha256: diffB.sha256,
            snapshotSha256: computeBufferSha256("snap-B-p11"),
            candidateDigest: digestB,
            changedFiles: ["src/tags.mjs"],
            diffPath: diffB.filePath,
            reportPath: repB.filePath,
          },
          evidences: [
            { evidenceType: "developer_report", filePath: repB.filePath, contentSha256: repB.sha256 },
            { evidenceType: "candidate_diff", filePath: diffB.filePath, contentSha256: diffB.sha256 },
          ],
        });
        assert.equal(devBComp.accepted, true);
        const revNodeB = store.getNode(devBComp.createdNextNodeIds[0]!)!;
        const revBStart = orch.startNodeAttempt({
          taskId: realRes.taskId,
          nodeId: revNodeB.nodeId,
          executorKind: "mock",
          executionMode: "mock",
        });
        assert.equal(revBStart.started, true);

        // ATTACK: Replay Candidate A's actual review report file on disk for Candidate B,
        // spoofing reviewOutcome.candidateId/candidateDigest and evInput metadata!
        const revARaw = await readFile(path.join(evidenceDir, reviewReportPath), "utf8");
        const revASha = computeBufferSha256(revARaw);
        const spoofedReviewForB = orch.submitAttemptCompletion({
          eventId: "evt-p11-spoof-revA-for-B",
          taskId: realRes.taskId,
          requirementVersion: 1,
          nodeId: revNodeB.nodeId,
          round: 2,
          attemptId: revBStart.attempt.attemptId,
          attemptNo: 1,
          leaseToken: revBStart.attempt.leaseToken,
          outcome: "completed",
          telemetry: { exitConfirmed: true },
          reviewOutcome: {
            candidateId: "cand-B-p11",
            candidateDigest: digestB,
            verificationPlanVersion: DEFAULT_VERIFICATION_PLAN_VERSION,
            deliveryEligible: true,
          },
          evidences: [
            {
              evidenceType: "review_report",
              filePath: reviewReportPath,
              contentSha256: revASha,
              candidateId: "cand-B-p11",
              candidateDigest: digestB,
              summary: { deliveryEligible: true },
            },
          ],
        });

        assert.equal(
          spoofedReviewForB.accepted,
          false,
          "Candidate B MUST NOT be approved by Candidate A's review report file even when caller spoofs metadata",
        );
        assert.equal(spoofedReviewForB.processingResult, "rejected_evidence_invalid");
        assert.equal(store.getCandidate("cand-B-p11")?.status, "sealed");
        assert.equal(store.getNode(revNodeB.nodeId)?.status, "running");
        assert.notEqual(store.getTask(realRes.taskId)?.status, "ready_for_delivery");
        assert.equal(
          orch.verifyCandidateAuthorization(realRes.taskId, "cand-B-p11", { requireReviewPass: true })
            .authorized,
          false,
        );

        // ATTACK 2: Review file with matching candidateDigest/runId but deliveryEligible=false in file while caller spoofs true
        const falseVerdictRep = await writeEvidenceArtifact(
          evidenceDir,
          "p1-1-revB-false/report.json",
          JSON.stringify({
            developerRunId: "run-cand-b-p11",
            candidateId: "cand-B-p11",
            candidateDigest: digestB,
            candidateDigestVersion: CURRENT_CANDIDATE_DIGEST_VERSION,
            frozenDesignId: frozenReq.sourceDesignId,
            requirementVersion: 1,
            verificationPlanVersion: DEFAULT_VERIFICATION_PLAN_VERSION,
            status: "failed",
            verdict: "request_changes",
            deliveryEligible: false,
          }),
        );
        const spoofedVerdict = orch.submitAttemptCompletion({
          eventId: "evt-p11-spoof-verdict",
          taskId: realRes.taskId,
          requirementVersion: 1,
          nodeId: revNodeB.nodeId,
          round: 2,
          attemptId: revBStart.attempt.attemptId,
          attemptNo: 1,
          leaseToken: revBStart.attempt.leaseToken,
          outcome: "completed",
          telemetry: { exitConfirmed: true },
          reviewOutcome: {
            candidateId: "cand-B-p11",
            candidateDigest: digestB,
            verificationPlanVersion: DEFAULT_VERIFICATION_PLAN_VERSION,
            deliveryEligible: true,
          },
          evidences: [
            {
              evidenceType: "review_report",
              filePath: falseVerdictRep.filePath,
              contentSha256: falseVerdictRep.sha256,
              candidateId: "cand-B-p11",
              candidateDigest: digestB,
              summary: { deliveryEligible: true },
            },
          ],
        });
        assert.equal(spoofedVerdict.accepted, false);
        assert.equal(store.getCandidate("cand-B-p11")?.status, "sealed");
        assert.notEqual(store.getTask(realRes.taskId)?.status, "ready_for_delivery");
      } finally {
        store.close();
      }
    });
  });

  it("P1-2: performs true cross-process cancellation of a hanging Fake CLI, reaps process group before releasing lease, and blocks on unconfirmed exit", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "p1-2.sqlite");
      const childPidFile = path.join(tmpDir, "fake-claude-pids.json");
      const workerScript = path.join(tmpDir, "hangingRunner.mjs");

      await writeFile(
        workerScript,
        [
          `import { runPersistentCollabTaskForTest } from ${JSON.stringify(COLLAB_RUNNER_MODULE)};`,
          `import { createDefaultMockRoleProfile } from ${JSON.stringify(EXEC_CONFIG_MODULE)};`,
          `const [dbPath, evidenceDir, taskId, pidFile, unconfirmedFlag] = process.argv.slice(2);`,
          `const unconfirmed = unconfirmedFlag === "1";`,
          `const devProfile = {`,
          `  role: "developer",`,
          `  tool: { kind: "claude_code_cli", executable: "claude", minVersion: "2.0.0" },`,
          `  connection: {`,
          `    name: "fake-dev-conn",`,
          `    provider: "anthropic_compatible",`,
          `    protocol: "anthropic_messages_compatible",`,
          `    baseUrl: null,`,
          `    authType: "api_key_env",`,
          `    credentialEnvVar: "SOLOFORGE_DEV_SECRET",`,
          `    viaGateway: false,`,
          `    gatewayName: null,`,
          `    declaredUpstream: null,`,
          `    trustsUpstreamModelHeader: false,`,
          `  },`,
          `  model: { requestedModel: "gemini-2.5-pro", expectedModelFamily: "gemini", strictModelVerification: false, trustedAliasTarget: null },`,
          `  policy: {`,
          `    allowRealExecution: true,`,
          `    allowSendRepoContent: true,`,
          `    workspaceMode: "disposable_temp_fixture",`,
          `    isolationMode: "supervised_degraded",`,
          `    permissionMode: "acceptEdits",`,
          `    allowedTools: ["Read", "Edit"],`,
          `    disallowedTools: ["Bash", "Write"],`,
          `    timeoutMs: 25000,`,
          `    killGraceMs: 200,`,
          `    confirmExitTimeoutMs: 1200,`,
          `    maxOutputBytes: 256 * 1024,`,
          `    maxCliLaunches: 1,`,
          `    maxBudgetUsd: 0.5,`,
          `  },`,
          `};`,
          `const res = await runPersistentCollabTaskForTest(`,
          `  {`,
          `    taskId,`,
          `    workspaceKey: "ws:cancel-" + taskId,`,
          `    designerProfile: createDefaultMockRoleProfile("designer"),`,
          `    developerProfile: devProfile,`,
          `    reviewerProfile: createDefaultMockRoleProfile("reviewer"),`,
          `    independencePolicy: "independent_session",`,
          `    evidenceBaseDir: evidenceDir,`,
          `    stateDbPath: dbPath,`,
          `    explicitRealExecutionAuthorized: true,`,
          `    developerEnvSource: {`,
          `      PATH: process.env.PATH ?? "",`,
          `      SOLOFORGE_DEV_SECRET: "FAKE_SECRET_P1_2_CANCEL_TEST_12345",`,
          `    },`,
          `  },`,
          `  {`,
          `    developerHooks: {`,
          `      childPidFile: pidFile,`,
          `      fakeCliInvocation: { executable: process.execPath, prefixArgs: [${JSON.stringify(FAKE_CLAUDE_SCRIPT)}], extraEnv: { FAKE_CLAUDE_MODE: "hang_with_child" } },`,
          `      ...(unconfirmed ? { confirmExitProbe: async () => false } : {}),`,
          `    },`,
          `  },`,
          `);`,
          `process.stdout.write(JSON.stringify({ status: res.report?.status, failureCode: res.report?.failureCode, taskStatus: res.detail?.task.status }) + "\\n");`,
        ].join("\n") + "\n",
        "utf8",
      );

      // Part A: Confirmed cross-process cancellation
      const runnerStart = Date.now();
      const runnerProc = spawn(process.execPath, [workerScript, dbPath, evidenceDir, "task-xproc-cancel", childPidFile, "0"], {
        env: { ...process.env, NODE_NO_WARNINGS: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let runnerOut = "";
      let runnerErr = "";
      runnerProc.stdout.on("data", (c: Buffer) => { runnerOut += c.toString("utf8"); });
      runnerProc.stderr.on("data", (c: Buffer) => { runnerErr += c.toString("utf8"); });
      const runnerExitPromise = new Promise<number | null>((resolve) => {
        runnerProc.on("close", (code) => resolve(code));
      });

      // Wait until Fake Claude CLI is actually hanging and has spawned its grandchild
      const pidRaw = await waitForFile(childPidFile, 10_000);
      const pids = JSON.parse(pidRaw) as { actorPid: number; childPid: number };
      assert.equal(isPidAlive(pids.actorPid), true, "Fake Claude CLI must be alive before cancel");
      assert.equal(isPidAlive(pids.childPid), true, "Fake Claude grandchild must be alive before cancel");

      // Issue cancel from a SEPARATE CLI process
      const cancelCli = await runCli([
        "task",
        "cancel",
        "task-xproc-cancel",
        "--reason",
        "Cross-process cancel test",
        "--evidence-dir",
        evidenceDir,
        "--state-db",
        dbPath,
        "--json",
      ]);
      await runnerExitPromise;
      const elapsedMs = Date.now() - runnerStart;

      assert.equal(cancelCli.exitCode, 0, `cancel stderr=${cancelCli.stderr} runnerErr=${runnerErr}`);
      assert.ok(elapsedMs < 15_000, `Expected prompt cross-process cancel (<15s), took ${String(elapsedMs)}ms`);
      const cancelJson = JSON.parse(cancelCli.stdout) as {
        cancelled: boolean;
        cancellationState?: string;
        task: { status: string };
      };
      assert.equal(cancelJson.cancelled, true);
      assert.equal(cancelJson.cancellationState, "cancelled");
      assert.equal(cancelJson.task.status, "cancelled");
      assert.equal(isPidAlive(pids.actorPid), false, "Fake Claude CLI must be dead after cancel");
      assert.equal(isPidAlive(pids.childPid), false, "Fake Claude grandchild must be dead after cancel");

      const runnerJson = JSON.parse(runnerOut.trim()) as { status: string; taskStatus: string };
      assert.equal(runnerJson.status, "cancelled");
      assert.equal(runnerJson.taskStatus, "cancelled");

      const store = new SqliteStateStore({ dbPath });
      try {
        assert.equal(store.getWorkspaceLease("ws:cancel-task-xproc-cancel"), null, "Lease released only after confirmed exit");
        const events = store.listEvents("task-xproc-cancel");
        assert.ok(events.some((e) => e.eventType === "task_cancel_requested"));
        assert.ok(events.some((e) => e.eventType === "task_cancelled"));
        assert.ok(store.listEvidences("task-xproc-cancel").length >= 1, "Existing Designer evidence preserved");
      } finally {
        store.close();
      }

      // Part B: Unconfirmed exit during cross-process cancel -> MUST enter needs_inspection and retain blocked lease
      const unconfEvidenceDir = path.join(tmpDir, "runs-unconf");
      const unconfDbPath = path.join(tmpDir, "p1-2-unconf.sqlite");
      const unconfPidFile = path.join(tmpDir, "fake-claude-unconf-pids.json");
      const unconfProc = spawn(
        process.execPath,
        [workerScript, unconfDbPath, unconfEvidenceDir, "task-xproc-unconf", unconfPidFile, "1"],
        {
          env: { ...process.env, NODE_NO_WARNINGS: "1" },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      const unconfExitPromise = new Promise<number | null>((resolve) => {
        unconfProc.on("close", (code) => resolve(code));
      });
      await waitForFile(unconfPidFile, 10_000);

      const unconfCancelCli = await runCli([
        "task",
        "cancel",
        "task-xproc-unconf",
        "--evidence-dir",
        unconfEvidenceDir,
        "--state-db",
        unconfDbPath,
        "--json",
      ]);
      await unconfExitPromise;
      assert.equal(unconfCancelCli.exitCode, 1, "Unconfirmed exit on cancel must exit non-zero");

      const unconfStore = new SqliteStateStore({ dbPath: unconfDbPath });
      try {
        const t = unconfStore.getTask("task-xproc-unconf");
        assert.equal(t?.status, "needs_inspection");
        const lease = unconfStore.getWorkspaceLease("ws:cancel-task-xproc-unconf");
        assert.ok(lease !== null, "Workspace lease must NOT be released when exit is unconfirmed");
        assert.equal(lease.status, "blocked_unconfirmed_exit");
        // Second writer must be blocked
        const secondAttempt = unconfStore.acquireWorkspaceLease({
          workspaceKey: "ws:cancel-task-xproc-unconf",
          taskId: "task-xproc-unconf",
        });
        assert.equal(secondAttempt.acquired, false);
        assert.equal(secondAttempt.failureCode, "writer_lease_blocked");
      } finally {
        unconfStore.close();
      }
    });
  });

  it("P1-3: strictly separates resume from create; resuming a non-existent taskId fails non-zero with zero side effects", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "p1-3.sqlite");

      const resCli = await runCli([
        "task",
        "resume",
        "task-does-not-exist-999",
        "--evidence-dir",
        evidenceDir,
        "--state-db",
        dbPath,
        "--json",
      ]);
      assert.notEqual(resCli.exitCode, 0, "task resume on nonexistent taskId MUST exit non-zero");
      assert.match(resCli.stderr + resCli.stdout, /not found|does not exist/i);

      // Must NOT have created the task in SQLite or any collab/role directories on disk
      if (existsSync(dbPath)) {
        const store = new SqliteStateStore({ dbPath });
        try {
          assert.equal(store.getTask("task-does-not-exist-999"), null);
          assert.equal(store.listTasks().length, 0);
        } finally {
          store.close();
        }
      }
      if (existsSync(evidenceDir)) {
        const entries = await readdir(evidenceDir);
        assert.equal(entries.length, 0, `Expected zero run/collab artifacts, found ${entries.join(", ")}`);
      }
    });
  });

  it("P1-4: preserves original requirement, guidelines, role configs, workspace, evidenceDir, and independencePolicy on resume without silent Mock or policy downgrade", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "p1-4.sqlite");

      // 1. Custom --requirement and --guidelines at task create MUST reach Designer prompt on task resume
      const customReq = "CUSTOM_REQUIREMENT_MARKER_P1_4: preserve tag ordering and reject non-arrays";
      const customGuidelines = "CUSTOM_GUIDELINES_MARKER_P1_4: zero deps allowed";
      const createCustom = await runCli([
        "task",
        "create",
        "--task-id",
        "task-custom-req",
        "--requirement",
        customReq,
        "--guidelines",
        customGuidelines,
        "--evidence-dir",
        evidenceDir,
        "--state-db",
        dbPath,
        "--json",
      ]);
      assert.equal(createCustom.exitCode, 0, createCustom.stderr);

      const resumeCustom = await runCli([
        "task",
        "resume",
        "task-custom-req",
        "--max-stages",
        "1",
        "--evidence-dir",
        evidenceDir,
        "--state-db",
        dbPath,
        "--json",
      ]);
      assert.equal(resumeCustom.exitCode, 0, resumeCustom.stderr);
      const entries = await readdir(evidenceDir);
      const designDir = entries.find((e) => e.startsWith("design-"));
      assert.ok(designDir !== undefined, "Designer run directory must exist");
      const designerPrompt = await readFile(path.join(evidenceDir, designDir, "designer.prompt.txt"), "utf8");
      assert.ok(
        designerPrompt.includes("CUSTOM_REQUIREMENT_MARKER_P1_4"),
        "Designer prompt MUST contain persisted custom rawRequirement from SQLite",
      );
      assert.ok(
        designerPrompt.includes("CUSTOM_GUIDELINES_MARKER_P1_4"),
        "Designer prompt MUST contain persisted projectGuidelines",
      );

      // 2. Explicit --independence-policy strict_cross_model with default Mock MUST NOT auto-downgrade
      const strictMockRun = await runCli([
        "task",
        "run",
        "--task-id",
        "task-strict-mock",
        "--independence-policy",
        "strict_cross_model",
        "--evidence-dir",
        evidenceDir,
        "--state-db",
        dbPath,
        "--json",
      ]);
      assert.equal(strictMockRun.exitCode, 1, "strict_cross_model with Mock MUST block and exit non-zero");
      const strictMockJson = JSON.parse(strictMockRun.stdout) as {
        report: { status: string; deliveryEligible: boolean; failureCode: string | null; requestedIndependencePolicy: string };
      };
      assert.equal(strictMockJson.report.requestedIndependencePolicy, "strict_cross_model");
      assert.equal(strictMockJson.report.deliveryEligible, false);
      assert.equal(strictMockJson.report.failureCode, "cross_model_unverified");

      // 3. Task created with non-mock Designer config MUST block if resumed without matching config (no silent Mock fallback)
      const nonMockCreate = await runCli([
        "task",
        "create",
        "--task-id",
        "task-nonmock-cfg",
        "--designer-config",
        CODEX_DESIGNER_EXAMPLE,
        "--evidence-dir",
        evidenceDir,
        "--state-db",
        dbPath,
        "--json",
      ]);
      assert.equal(nonMockCreate.exitCode, 0, nonMockCreate.stderr);

      const mismatchedResume = await runCli([
        "task",
        "resume",
        "task-nonmock-cfg",
        "--evidence-dir",
        evidenceDir,
        "--state-db",
        dbPath,
        "--json",
      ]);
      assert.equal(mismatchedResume.exitCode, 1, "Resuming non-mock task without matching config MUST block");
      const mismatchedJson = JSON.parse(mismatchedResume.stdout) as {
        report: { status: string; roles: { designer: { executed: boolean } } };
      };
      assert.equal(mismatchedJson.report.status, "blocked");
      assert.equal(mismatchedJson.report.roles.designer.executed, false);

      const authMismatchResume = await runCli([
        "task",
        "resume",
        "task-nonmock-cfg",
        "--allow-real-execution",
        "--evidence-dir",
        evidenceDir,
        "--state-db",
        dbPath,
        "--json",
      ]);
      assert.equal(
        authMismatchResume.exitCode,
        1,
        "Even with --allow-real-execution, resuming non-mock task without matching config MUST block",
      );
      const authMismatchJson = JSON.parse(authMismatchResume.stdout) as {
        report: { status: string; failureCode: string | null; roles: { designer: { executed: boolean } } };
      };
      assert.equal(authMismatchJson.report.status, "blocked");
      assert.equal(authMismatchJson.report.failureCode, "preflight_failed");
      assert.equal(authMismatchJson.report.roles.designer.executed, false);

      // 4. Conflicting --workspace-key or --evidence-dir on resume MUST block
      const wrongWsResume = await runCli([
        "task",
        "resume",
        "task-custom-req",
        "--workspace-key",
        "workspace:different-repo",
        "--evidence-dir",
        evidenceDir,
        "--state-db",
        dbPath,
        "--json",
      ]);
      assert.equal(wrongWsResume.exitCode, 1, "Conflicting --workspace-key on resume MUST block");

      const wrongEvDirResume = await runCli([
        "task",
        "resume",
        "task-custom-req",
        "--evidence-dir",
        path.join(tmpDir, "other-runs"),
        "--state-db",
        dbPath,
        "--json",
      ]);
      assert.equal(wrongEvDirResume.exitCode, 1, "Conflicting --evidence-dir on resume MUST block");
    });
  });

  it("P1-5: rejects outcome=completed when artifactSealed=false or exitConfirmed is false/unknown on external nodes, while allowing programmatic nodes", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "p1-5.sqlite");
      const designEv = await writeEvidenceArtifact(
        evidenceDir,
        "p1-5/design.json",
        JSON.stringify({ status: "ready" }),
      );
      const planEv = await writeEvidenceArtifact(
        evidenceDir,
        "p1-5/test-plan.json",
        JSON.stringify({ verificationPlanVersion: "plan-p15-v1" }),
      );

      const store = new SqliteStateStore({ dbPath });
      try {
        const orch = new TaskOrchestrator(store, evidenceDir);
        const created = orch.createTask({
          rawRequirement: "Seal & exit check",
          configSnapshot: { mode: "test" },
          evidenceDir,
        });
        const tid = created.task.taskId;
        const dNode = created.initialNodes[0]!;
        const ds = orch.startNodeAttempt({
          taskId: tid,
          nodeId: dNode.nodeId,
          executorKind: "mock",
          executionMode: "mock",
        });
        assert.equal(ds.started, true);

        // 1. outcome=completed with artifactSealed=false MUST be rejected
        const unsealed = orch.submitAttemptCompletion({
          eventId: "evt-p15-unsealed",
          taskId: tid,
          requirementVersion: 1,
          nodeId: dNode.nodeId,
          round: 1,
          attemptId: ds.attempt.attemptId,
          attemptNo: 1,
          leaseToken: ds.attempt.leaseToken,
          outcome: "completed",
          artifactSealed: false,
          telemetry: { exitConfirmed: true },
          frozenDesign: {
            requirementSummary: "Frozen",
            acceptanceCriteria: SAMPLE_CRITERIA,
            sourceDesignId: "design-p15",
            sourceReportPath: designEv.filePath,
          },
          evidences: [{ evidenceType: "design_report", filePath: designEv.filePath, contentSha256: designEv.sha256 }],
        });
        assert.equal(unsealed.accepted, false);
        assert.equal(unsealed.failureCode, "unsealed_attempt_artifact");
        assert.equal(unsealed.createdNextNodeIds.length, 0);
        assert.equal(store.getNode(dNode.nodeId)?.status, "running");

        // 2. outcome=completed with exitConfirmed=false MUST be rejected
        const unconfExit = orch.submitAttemptCompletion({
          eventId: "evt-p15-unconf",
          taskId: tid,
          requirementVersion: 1,
          nodeId: dNode.nodeId,
          round: 1,
          attemptId: ds.attempt.attemptId,
          attemptNo: 1,
          leaseToken: ds.attempt.leaseToken,
          outcome: "completed",
          artifactSealed: true,
          telemetry: { exitConfirmed: false },
          frozenDesign: {
            requirementSummary: "Frozen",
            acceptanceCriteria: SAMPLE_CRITERIA,
            sourceDesignId: "design-p15",
            sourceReportPath: designEv.filePath,
          },
          evidences: [{ evidenceType: "design_report", filePath: designEv.filePath, contentSha256: designEv.sha256 }],
        });
        assert.equal(unconfExit.accepted, false);
        assert.equal(unconfExit.failureCode, "exit_unconfirmed");
        assert.equal(unconfExit.createdNextNodeIds.length, 0);

        // 3. External execution attempt with unknown/omitted exitConfirmed MUST be rejected
        const unknownExit = orch.submitAttemptCompletion({
          eventId: "evt-p15-unknown-exit",
          taskId: tid,
          requirementVersion: 1,
          nodeId: dNode.nodeId,
          round: 1,
          attemptId: ds.attempt.attemptId,
          attemptNo: 1,
          leaseToken: ds.attempt.leaseToken,
          outcome: "completed",
          artifactSealed: true,
          frozenDesign: {
            requirementSummary: "Frozen",
            acceptanceCriteria: SAMPLE_CRITERIA,
            sourceDesignId: "design-p15",
            sourceReportPath: designEv.filePath,
          },
          evidences: [{ evidenceType: "design_report", filePath: designEv.filePath, contentSha256: designEv.sha256 }],
        });
        assert.equal(unknownExit.accepted, false);
        assert.equal(unknownExit.failureCode, "unknown_process_state");
        assert.equal(unknownExit.createdNextNodeIds.length, 0);

        // 4. External attempt reporting unconfirmed_exit conservatively blocks to needs_inspection while preserving diagnostic evidence
        const blockedUnconf = orch.submitAttemptCompletion({
          eventId: "evt-p15-block-unconf",
          taskId: tid,
          requirementVersion: 1,
          nodeId: dNode.nodeId,
          round: 1,
          attemptId: ds.attempt.attemptId,
          attemptNo: 1,
          leaseToken: ds.attempt.leaseToken,
          outcome: "unconfirmed_exit",
          artifactSealed: false,
          telemetry: { exitConfirmed: false },
          errorSummary: "Child exit unconfirmed",
          evidences: [{ evidenceType: "design_report", filePath: designEv.filePath, contentSha256: designEv.sha256 }],
        });
        assert.equal(blockedUnconf.accepted, true);
        assert.equal(store.getTask(tid)?.status, "needs_inspection");
        assert.equal(store.listEvidences(tid).length, 1, "Diagnostic evidence preserved");
        const insp = await orch.inspectTaskRecovery(tid);
        assert.equal(insp.verdict, "needs_inspection");
        assert.equal(insp.canResume, false);

        // 5. Pure programmatic node completes WITHOUT external process exitConfirmed
        const progTask = orch.createTask({
          workflowMode: "fan_in_verify",
          rawRequirement: "Programmatic node check",
          configSnapshot: { mode: "test" },
          evidenceDir,
          initialFrozenRequirement: {
            frozenRequirementSummary: "Frozen",
            acceptanceCriteria: SAMPLE_CRITERIA,
          },
        });
        const tpNode = progTask.initialNodes.find((n) => n.nodeType === "test_plan")!;
        const tpStart = orch.startNodeAttempt({
          taskId: progTask.task.taskId,
          nodeId: tpNode.nodeId,
          executorKind: "verifier",
          executionMode: "programmatic",
        });
        assert.equal(tpStart.started, true);
        const tpDone = orch.submitAttemptCompletion({
          eventId: "evt-p15-prog-ok",
          taskId: progTask.task.taskId,
          requirementVersion: 1,
          nodeId: tpNode.nodeId,
          round: 1,
          attemptId: tpStart.attempt.attemptId,
          attemptNo: 1,
          leaseToken: tpStart.attempt.leaseToken,
          outcome: "completed",
          testPlan: { verificationPlanVersion: "plan-p15-v1" },
          evidences: [
            {
              evidenceType: "test_plan",
              filePath: planEv.filePath,
              contentSha256: planEv.sha256,
              verificationPlanVersion: "plan-p15-v1",
            },
          ],
        });
        assert.equal(tpDone.accepted, true);
      } finally {
        store.close();
      }
    });
  });

  it("P2-1: keeps task.collabId resolvable across multiple pauses and resumes without overwriting historical collab reports", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "p2-1.sqlite");
      const designerProfile = createDefaultMockRoleProfile("designer");
      const developerProfile = createDefaultMockRoleProfile("developer");
      const reviewerProfile = createDefaultMockRoleProfile("reviewer");

      // Pause 1 after Designer
      const p1 = await runPersistentCollabTask({
        taskId: "task-multi-pause",
        designerProfile,
        developerProfile,
        reviewerProfile,
        independencePolicy: "independent_session",
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        maxStagesToExecute: 1,
      });
      assert.equal(p1.paused, true);
      assert.equal(p1.report, null);
      assert.equal(
        p1.detail?.task.collabId,
        null,
        "Paused task with no finalized CollabReport must NOT store an unresolvable collabId",
      );

      // Pause 2 after Developer
      const p2 = await runPersistentCollabTask({
        taskId: "task-multi-pause",
        designerProfile,
        developerProfile,
        reviewerProfile,
        independencePolicy: "independent_session",
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
        maxStagesToExecute: 1,
      });
      assert.equal(p2.paused, true);
      assert.equal(p2.report, null);
      assert.equal(p2.detail?.task.collabId, null);

      // Resume 3 completes Reviewer and finalizes CollabReport
      const p3 = await runPersistentCollabTask({
        taskId: "task-multi-pause",
        designerProfile,
        developerProfile,
        reviewerProfile,
        independencePolicy: "independent_session",
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
      });
      assert.equal(p3.paused, false);
      assert.ok(p3.report !== null);
      assert.equal(p3.report.status, "passed");
      assert.equal(p3.report.deliveryEligible, true);

      // Reopen SQLite and verify task.collabId resolves directly to the final report on disk and via CLI
      const store = new SqliteStateStore({ dbPath });
      try {
        const persistedTask = store.getTask("task-multi-pause")!;
        assert.equal(persistedTask.collabId, p3.report.collabId);
        const resolved = await readCollabReport(persistedTask.collabId!, evidenceDir);
        assert.equal(resolved.collabId, p3.report.collabId);
        assert.equal(resolved.deliveryEligible, true);
        assert.equal(resolved.roles.designer.executed, true);
        assert.equal(resolved.roles.developer.executed, true);
        assert.equal(resolved.roles.reviewer.executed, true);
      } finally {
        store.close();
      }

      const cliReport = await runCli([
        "report",
        p3.report.collabId,
        "--evidence-dir",
        evidenceDir,
        "--json",
      ]);
      assert.equal(cliReport.exitCode, 0, cliReport.stderr);
    });
  });

  it("P2-2: blocks unsupported fan_in_verify CLI execution with non-zero exit code instead of returning paused=true and exit 0", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "p2-2.sqlite");

      const created = await runCli([
        "task",
        "create",
        "--task-id",
        "task-fanin-cli",
        "--workflow-mode",
        "fan_in_verify",
        "--evidence-dir",
        evidenceDir,
        "--state-db",
        dbPath,
        "--json",
      ]);
      assert.equal(created.exitCode, 0, created.stderr);

      const resumed = await runCli([
        "task",
        "resume",
        "task-fanin-cli",
        "--evidence-dir",
        evidenceDir,
        "--state-db",
        dbPath,
        "--json",
      ]);
      assert.notEqual(resumed.exitCode, 0, "fan_in_verify CLI execution must NOT exit 0 without progress");
      const parsed = JSON.parse(resumed.stdout) as {
        paused: boolean;
        report: { status: string; failureCode: string | null };
      };
      assert.equal(parsed.paused, false);
      assert.equal(parsed.report.status, "blocked");
      assert.equal(parsed.report.failureCode, "role_not_implemented");
    });
  });
});
