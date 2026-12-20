import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  readCollabReport,
  runPersistentCollabTask,
  runPersistentCollabTaskForTest,
} from "../src/collabRunner.js";
import { createDefaultMockRoleProfile } from "../src/executionConfig.js";
import { computeCandidateDigest, CURRENT_CANDIDATE_DIGEST_VERSION } from "../src/reviewRunner.js";
import { SqliteStateStore } from "../src/stateStore.js";
import { CURRENT_STATE_SCHEMA_VERSION } from "../src/stateTypes.js";
import { runV02AOfflineDemo } from "../src/taskCli.js";
import {
  computeBufferSha256,
  DEFAULT_VERIFICATION_PLAN_VERSION,
  TaskOrchestrator,
} from "../src/taskOrchestrator.js";
import { acquireWriterLock, markWriterBlockedUnconfirmedExit } from "../src/writerLock.js";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const DIST_ROOT = path.resolve(TEST_DIR, "..");
const REPO_ROOT = path.resolve(DIST_ROOT, "..");
const CLI_SCRIPT = path.join(DIST_ROOT, "src", "cli.js");
const STATE_STORE_MODULE = path.join(DIST_ROOT, "src", "stateStore.js");

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v02a-test-"));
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
  await rm(absPath, { force: true }).catch(() => {});
  const { mkdir } = await import("node:fs/promises");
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
  {
    id: "AC-2",
    description: "Empty array returns [].",
    verificationMethod: "Independent assertion",
  },
] as const;

describe("V02-A Task State Persistence, Idempotent Handoff & Crash Recovery", () => {
  it("A1: executes real persistent collab workflow in dependency order and persists full traceable chain across DB reopen", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");

      const result = await runPersistentCollabTask({
        designerProfile: createDefaultMockRoleProfile("designer"),
        developerProfile: createDefaultMockRoleProfile("developer"),
        reviewerProfile: createDefaultMockRoleProfile("reviewer"),
        independencePolicy: "independent_session",
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
      });

      assert.equal(result.paused, false);
      assert.ok(result.report !== null);
      assert.equal(result.report.status, "passed");
      assert.equal(result.report.deliveryEligible, true);
      assert.equal(result.report.stoppedAtStage, "completed");

      // Reopen a brand new SQLite connection from disk to verify durable persistence.
      const reopenedStore = new SqliteStateStore({ dbPath });
      try {
        assert.equal(reopenedStore.getSchemaVersion(), CURRENT_STATE_SCHEMA_VERSION);
        const migrations = reopenedStore.listAppliedMigrations();
        assert.equal(migrations.length, 1);
        assert.equal(migrations[0]?.version, 1);

        const orch = new TaskOrchestrator(reopenedStore, evidenceDir);
        const detail = orch.getTaskDetail(result.taskId);
        assert.ok(detail !== null);

        // Task level state
        assert.equal(detail.task.status, "ready_for_delivery");
        assert.equal(detail.task.currentRequirementVersion, 1);
        assert.ok(detail.task.stateVersion >= 3);
        assert.equal(detail.workspaceLease, null, "Lease must be released after clean completion");

        // Requirement version frozen
        assert.equal(detail.requirementVersions.length, 1);
        const reqV1 = detail.requirementVersions[0]!;
        assert.equal(reqV1.status, "frozen");
        assert.ok(reqV1.acceptanceCriteria.length >= 4);
        assert.ok(reqV1.requirementDigest !== null);
        assert.ok(reqV1.sourceDesignId !== null);

        // Execution nodes & dependency chain: design -> develop -> review
        assert.equal(detail.nodes.length, 3);
        const designNode = detail.nodes.find((n) => n.nodeType === "design");
        const devNode = detail.nodes.find((n) => n.nodeType === "develop");
        const revNode = detail.nodes.find((n) => n.nodeType === "review");
        assert.ok(designNode && devNode && revNode);
        assert.equal(designNode.status, "completed");
        assert.equal(devNode.status, "completed");
        assert.equal(revNode.status, "completed");
        assert.ok(
          detail.dependencies.some(
            (d) => d.nodeId === devNode.nodeId && d.dependsOnNodeId === designNode.nodeId,
          ),
        );
        assert.ok(
          detail.dependencies.some(
            (d) => d.nodeId === revNode.nodeId && d.dependsOnNodeId === devNode.nodeId,
          ),
        );

        // Attempts & telemetry
        assert.equal(detail.attempts.length, 3);
        for (const att of detail.attempts) {
          assert.equal(att.status, "completed");
          assert.equal(att.leaseStatus, "released");
          assert.equal(att.exitConfirmed, true);
          assert.equal(att.artifactSealed, true);
          assert.equal(att.executionMode, "mock");
        }

        // Candidate & traceability: task -> req -> round -> attempt -> candidate -> evidence
        assert.equal(detail.candidates.length, 1);
        const cand = detail.candidates[0]!;
        assert.equal(cand.requirementVersion, 1);
        assert.equal(cand.round, 1);
        assert.equal(cand.status, "verified");
        assert.equal(cand.candidateDigestVersion, CURRENT_CANDIDATE_DIGEST_VERSION);
        assert.equal(revNode.candidateId, cand.candidateId);
        assert.equal(revNode.candidateDigest, cand.candidateDigest);

        // Evidence integrity on disk
        assert.ok(detail.evidences.length >= 7);
        assert.ok(detail.evidenceIntegrity.every((c) => c.valid && c.exists && c.digestMatches));

        // Strictly monotonic event sequence
        assert.ok(detail.events.length >= 15);
        for (let i = 1; i < detail.events.length; i += 1) {
          assert.ok(detail.events[i]!.seq > detail.events[i - 1]!.seq);
        }

        // Candidate authorization verified from persisted state
        const auth = orch.verifyCandidateAuthorization(result.taskId, cand.candidateId, {
          requireReviewPass: true,
        });
        assert.equal(auth.authorized, true);
        assert.ok(auth.matchedEvidenceIds.length >= 1);

        // CollabReport remains readable by v0.1 reader
        const reloadedCollab = await readCollabReport(result.report.collabId, evidenceDir);
        assert.equal(reloadedCollab.collabId, result.report.collabId);
        assert.equal(reloadedCollab.deliveryEligible, true);
      } finally {
        reopenedStore.close();
      }
    });
  });

  it("A2 & A3: deduplicates repeated completion events with same eventId AND different eventIds for the same business result across restarts", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const designEv = await writeEvidenceArtifact(
        evidenceDir,
        "design-a2/report.json",
        JSON.stringify({ designId: "design-a2", status: "ready" }),
      );

      const store = new SqliteStateStore({ dbPath });
      let taskId: string;
      let designNodeId: string;
      let attemptId: string;
      let attemptNo: number;
      let leaseToken: string;
      try {
        const orch = new TaskOrchestrator(store, evidenceDir);
        const created = orch.createTask({
          rawRequirement: "Fix removeEmptyTags",
          configSnapshot: { mode: "test" },
          evidenceDir,
        });
        taskId = created.task.taskId;
        designNodeId = created.initialNodes[0]!.nodeId;

        const started = orch.startNodeAttempt({
          taskId,
          nodeId: designNodeId,
          executorKind: "mock",
          executionMode: "mock",
        });
        assert.equal(started.started, true);
        attemptId = started.attempt.attemptId;
        attemptNo = started.attempt.attemptNo;
        leaseToken = started.attempt.leaseToken;

        const baseInput = {
          taskId,
          requirementVersion: 1,
          nodeId: designNodeId,
          round: 1,
          attemptId,
          attemptNo,
          leaseToken,
          outcome: "completed" as const,
          telemetry: { exitConfirmed: true },
          frozenDesign: {
            requirementSummary: "Fix removeEmptyTags preserving order.",
            acceptanceCriteria: SAMPLE_CRITERIA,
            sourceDesignId: "design-a2",
            sourceReportPath: designEv.filePath,
          },
          evidences: [
            {
              evidenceType: "design_report" as const,
              filePath: designEv.filePath,
              contentSha256: designEv.sha256,
            },
          ],
        };

        // First submission -> accepted and creates exactly 1 develop node
        const first = orch.submitAttemptCompletion({ ...baseInput, eventId: "evt-same-id-001" });
        assert.equal(first.accepted, true);
        assert.equal(first.processingResult, "applied");
        assert.equal(first.createdNextNodeIds.length, 1);

        // A2: Submit exact same eventId multiple times -> deduplicated, 0 new nodes
        for (let i = 0; i < 3; i += 1) {
          const dup = orch.submitAttemptCompletion({ ...baseInput, eventId: "evt-same-id-001" });
          assert.equal(dup.accepted, false);
          assert.equal(dup.processingResult, "deduplicated");
          assert.equal(dup.failureCode, "duplicate_event_id");
          assert.equal(dup.createdNextNodeIds.length, 0);
        }

        // A3: Submit SAME business completion result with DIFFERENT eventIds -> deduplicated, 0 new nodes
        const diffEvt1 = orch.submitAttemptCompletion({ ...baseInput, eventId: "evt-diff-id-002" });
        assert.equal(diffEvt1.accepted, false);
        assert.equal(diffEvt1.processingResult, "deduplicated");
        assert.equal(diffEvt1.failureCode, "duplicate_business_completion");
        assert.equal(diffEvt1.createdNextNodeIds.length, 0);
      } finally {
        store.close();
      }

      // Reopen SQLite from disk (not in-memory dedup) and replay both same & different event IDs
      const reopened = new SqliteStateStore({ dbPath });
      try {
        const orch = new TaskOrchestrator(reopened, evidenceDir);
        const replaySame = orch.submitAttemptCompletion({
          eventId: "evt-same-id-001",
          taskId,
          requirementVersion: 1,
          nodeId: designNodeId,
          round: 1,
          attemptId,
          attemptNo,
          leaseToken,
          outcome: "completed",
        });
        assert.equal(replaySame.accepted, false);
        assert.equal(replaySame.failureCode, "duplicate_event_id");

        const replayDiff = orch.submitAttemptCompletion({
          eventId: "evt-diff-id-after-restart-003",
          taskId,
          requirementVersion: 1,
          nodeId: designNodeId,
          round: 1,
          attemptId,
          attemptNo,
          leaseToken,
          outcome: "completed",
          frozenDesign: {
            requirementSummary: "Fix removeEmptyTags preserving order.",
            acceptanceCriteria: SAMPLE_CRITERIA,
            sourceDesignId: "design-a2",
            sourceReportPath: designEv.filePath,
          },
          evidences: [
            {
              evidenceType: "design_report",
              filePath: designEv.filePath,
              contentSha256: designEv.sha256,
            },
          ],
        });
        assert.equal(replayDiff.accepted, false);
        assert.equal(replayDiff.processingResult, "deduplicated");
        assert.equal(replayDiff.failureCode, "duplicate_business_completion");

        const devNodes = reopened.listNodes(taskId).filter((n) => n.nodeType === "develop");
        assert.equal(devNodes.length, 1, "Must have created exactly one develop successor node");
      } finally {
        reopened.close();
      }
    });
  });

  it("A4: rejects late events from stale requirement version, stale round, revoked lease, and expired lease without overwriting current state", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const evFile = await writeEvidenceArtifact(evidenceDir, "a4/report.json", JSON.stringify({ ok: true }));
      const diffFile = await writeEvidenceArtifact(evidenceDir, "a4/workspace.diff", "diff --git a/src/tags.mjs b/src/tags.mjs\n+fix\n");

      const store = new SqliteStateStore({ dbPath });
      try {
        const orch = new TaskOrchestrator(store, evidenceDir);

        // 1. Stale requirement version: R1 attempt starts -> requirement upgrades to R2 -> R1 late completion rejected
        const created1 = orch.createTask({
          rawRequirement: "Req v1",
          configSnapshot: { mode: "test" },
          evidenceDir,
        });
        const t1 = created1.task.taskId;
        const d1Node = created1.initialNodes[0]!;
        const d1Att = orch.startNodeAttempt({
          taskId: t1,
          nodeId: d1Node.nodeId,
          executorKind: "mock",
          executionMode: "mock",
        });
        assert.equal(d1Att.started, true);

        const upgraded = orch.createNewRequirementVersion({
          taskId: t1,
          rawRequirement: "Req v2 updated scope",
          reason: "User clarified requirements",
        });
        assert.equal(upgraded.task.currentRequirementVersion, 2);

        const lateReqV1 = orch.submitAttemptCompletion({
          eventId: "evt-late-req-v1",
          taskId: t1,
          requirementVersion: 1,
          nodeId: d1Node.nodeId,
          round: 1,
          attemptId: d1Att.attempt.attemptId,
          attemptNo: d1Att.attempt.attemptNo,
          leaseToken: d1Att.attempt.leaseToken,
          outcome: "completed",
          frozenDesign: {
            requirementSummary: "Old R1",
            acceptanceCriteria: SAMPLE_CRITERIA,
            sourceDesignId: "design-old",
            sourceReportPath: evFile.filePath,
          },
          evidences: [{ evidenceType: "design_report", filePath: evFile.filePath, contentSha256: evFile.sha256 }],
        });
        assert.equal(lateReqV1.accepted, false);
        assert.equal(lateReqV1.processingResult, "rejected_stale");
        assert.equal(lateReqV1.failureCode, "stale_requirement_version");
        assert.equal(store.getTask(t1)?.currentRequirementVersion, 2);
        assert.equal(
          store.listNodes(t1).filter((n) => n.nodeType === "develop").length,
          0,
          "Late R1 event must not dispatch downstream develop node",
        );

        // 2. Stale round: Round 1 develop attempt starts -> Round 2 dispatched -> late Round 1 completion rejected
        const created2 = orch.createTask({
          workflowMode: "fan_in_verify",
          rawRequirement: "Req rounds",
          configSnapshot: { mode: "test" },
          evidenceDir,
          initialFrozenRequirement: {
            frozenRequirementSummary: "Frozen R1",
            acceptanceCriteria: SAMPLE_CRITERIA,
          },
        });
        const t2 = created2.task.taskId;
        const devR1 = created2.initialNodes.find((n) => n.nodeType === "develop")!;
        const devR1Start = orch.startNodeAttempt({
          taskId: t2,
          nodeId: devR1.nodeId,
          executorKind: "mock",
          executionMode: "mock",
        });
        assert.equal(devR1Start.started, true);

        const round2 = orch.dispatchNextDevelopRound({
          taskId: t2,
          reason: "Superseding slow round 1 with round 2",
        });
        assert.equal(round2.developNode.round, 2);

        const lateRound1 = orch.submitAttemptCompletion({
          eventId: "evt-late-round-1",
          taskId: t2,
          requirementVersion: 1,
          nodeId: devR1.nodeId,
          round: 1,
          attemptId: devR1Start.attempt.attemptId,
          attemptNo: devR1Start.attempt.attemptNo,
          leaseToken: devR1Start.attempt.leaseToken,
          outcome: "completed",
          sealedCandidate: {
            sourceRunId: "run-r1-late",
            diffSha256: diffFile.sha256,
            snapshotSha256: computeBufferSha256("snap-r1"),
            changedFiles: ["src/tags.mjs"],
            diffPath: diffFile.filePath,
            reportPath: evFile.filePath,
          },
          evidences: [{ evidenceType: "developer_report", filePath: evFile.filePath, contentSha256: evFile.sha256 }],
        });
        assert.equal(lateRound1.accepted, false);
        assert.equal(lateRound1.processingResult, "rejected_stale");
        assert.equal(lateRound1.failureCode, "stale_round");
        assert.equal(store.listCandidates(t2).length, 0);

        // 3. Expired lease & revoked lease on Round 2
        const devR2Start = orch.startNodeAttempt({
          taskId: t2,
          nodeId: round2.developNode.nodeId,
          executorKind: "mock",
          executionMode: "mock",
          leaseTtlMs: 120,
        });
        assert.equal(devR2Start.started, true);
        // Wait past lease TTL
        await new Promise((r) => setTimeout(r, 180));
        const expiredRes = orch.submitAttemptCompletion({
          eventId: "evt-expired-lease",
          taskId: t2,
          requirementVersion: 1,
          nodeId: round2.developNode.nodeId,
          round: 2,
          attemptId: devR2Start.attempt.attemptId,
          attemptNo: devR2Start.attempt.attemptNo,
          leaseToken: devR2Start.attempt.leaseToken,
          outcome: "completed",
          sealedCandidate: {
            sourceRunId: "run-r2-exp",
            diffSha256: diffFile.sha256,
            snapshotSha256: computeBufferSha256("snap-r2"),
            changedFiles: ["src/tags.mjs"],
            diffPath: diffFile.filePath,
            reportPath: evFile.filePath,
          },
          evidences: [{ evidenceType: "developer_report", filePath: evFile.filePath, contentSha256: evFile.sha256 }],
        });
        assert.equal(expiredRes.accepted, false);
        assert.equal(expiredRes.processingResult, "rejected_lease_invalid");
        assert.equal(expiredRes.failureCode, "invalid_or_expired_lease");

        // Revoke old attempt & start attempt #2 -> old attempt #1 cannot submit even with valid payload
        orch.revokeAttemptLease(t2, devR2Start.attempt.attemptId, "Lease expired; reassigned", "expired");
        const devR2Att2 = orch.startNodeAttempt({
          taskId: t2,
          nodeId: round2.developNode.nodeId,
          executorKind: "mock",
          executionMode: "mock",
        });
        assert.equal(devR2Att2.started, true);
        assert.equal(devR2Att2.attempt.attemptNo, 2);

        const wrongLeaseToken = orch.submitAttemptCompletion({
          eventId: "evt-wrong-lease-token",
          taskId: t2,
          requirementVersion: 1,
          nodeId: round2.developNode.nodeId,
          round: 2,
          attemptId: devR2Att2.attempt.attemptId,
          attemptNo: devR2Att2.attempt.attemptNo,
          leaseToken: devR2Start.attempt.leaseToken,
          outcome: "completed",
          evidences: [{ evidenceType: "developer_report", filePath: evFile.filePath, contentSha256: evFile.sha256 }],
        });
        assert.equal(wrongLeaseToken.accepted, false);
        assert.equal(wrongLeaseToken.processingResult, "rejected_lease_invalid");
        assert.equal(wrongLeaseToken.failureCode, "invalid_or_expired_lease");
      } finally {
        store.close();
      }
    });
  });

  it("A5: fan-in prerequisites (develop + test_plan -> verify) hold until BOTH complete regardless of completion order, and dispatch verify exactly once", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const devRep = await writeEvidenceArtifact(evidenceDir, "a5/dev-report.json", JSON.stringify({ run: 1 }));
      const devDiff = await writeEvidenceArtifact(evidenceDir, "a5/workspace.diff", "--- a/src/tags.mjs\n+++ b/src/tags.mjs\n+fixed\n");
      const planFile = await writeEvidenceArtifact(evidenceDir, "a5/test-plan.json", JSON.stringify({ plan: "tp-v1", cases: 4 }));

      const store = new SqliteStateStore({ dbPath });
      try {
        const orch = new TaskOrchestrator(store, evidenceDir);

        const runFanInOrder = (order: "develop_first" | "test_plan_first"): void => {
          const created = orch.createTask({
            workflowMode: "fan_in_verify",
            rawRequirement: `Fan-in order ${order}`,
            configSnapshot: { order },
            evidenceDir,
            initialFrozenRequirement: {
              frozenRequirementSummary: "Frozen R1 for fan-in",
              acceptanceCriteria: SAMPLE_CRITERIA,
            },
          });
          const tid = created.task.taskId;
          const devNode = created.initialNodes.find((n) => n.nodeType === "develop")!;
          const tpNode = created.initialNodes.find((n) => n.nodeType === "test_plan")!;

          const completeDevelop = (): readonly string[] => {
            const s = orch.startNodeAttempt({
              taskId: tid,
              nodeId: devNode.nodeId,
              executorKind: "mock",
              executionMode: "mock",
            });
            assert.equal(s.started, true);
            const res = orch.submitAttemptCompletion({
              eventId: `evt-dev-${order}`,
              taskId: tid,
              requirementVersion: 1,
              nodeId: devNode.nodeId,
              round: 1,
              attemptId: s.attempt.attemptId,
              attemptNo: s.attempt.attemptNo,
              leaseToken: s.attempt.leaseToken,
              outcome: "completed",
              telemetry: { exitConfirmed: true },
              sealedCandidate: {
                sourceRunId: `run-${order}`,
                diffSha256: devDiff.sha256,
                snapshotSha256: computeBufferSha256(`snap-${order}`),
                diffText: "+fixed",
                changedFiles: ["src/tags.mjs"],
                diffPath: devDiff.filePath,
                reportPath: devRep.filePath,
              },
              evidences: [
                { evidenceType: "developer_report", filePath: devRep.filePath, contentSha256: devRep.sha256 },
                { evidenceType: "candidate_diff", filePath: devDiff.filePath, contentSha256: devDiff.sha256 },
              ],
            });
            assert.equal(res.accepted, true);
            return res.createdNextNodeIds;
          };

          const completeTestPlan = (): readonly string[] => {
            const s = orch.startNodeAttempt({
              taskId: tid,
              nodeId: tpNode.nodeId,
              executorKind: "mock",
              executionMode: "programmatic",
            });
            assert.equal(s.started, true);
            const res = orch.submitAttemptCompletion({
              eventId: `evt-tp-${order}`,
              taskId: tid,
              requirementVersion: 1,
              nodeId: tpNode.nodeId,
              round: 1,
              attemptId: s.attempt.attemptId,
              attemptNo: s.attempt.attemptNo,
              leaseToken: s.attempt.leaseToken,
              outcome: "completed",
              testPlan: { verificationPlanVersion: "plan-v1", summary: "4 counterexample cases" },
              evidences: [
                {
                  evidenceType: "test_plan",
                  filePath: planFile.filePath,
                  contentSha256: planFile.sha256,
                  verificationPlanVersion: "plan-v1",
                },
              ],
            });
            assert.equal(res.accepted, true);
            return res.createdNextNodeIds;
          };

          if (order === "develop_first") {
            const afterFirst = completeDevelop();
            assert.equal(afterFirst.length, 0, "Missing test_plan must NOT dispatch verify");
            assert.equal(store.listNodes(tid).filter((n) => n.nodeType === "verify").length, 0);
            const afterSecond = completeTestPlan();
            assert.equal(afterSecond.length, 1, "Completing second prerequisite must dispatch verify once");
          } else {
            const afterFirst = completeTestPlan();
            assert.equal(afterFirst.length, 0, "Missing candidate must NOT dispatch verify");
            assert.equal(store.listNodes(tid).filter((n) => n.nodeType === "verify").length, 0);
            const afterSecond = completeDevelop();
            assert.equal(afterSecond.length, 1, "Completing second prerequisite must dispatch verify once");
          }

          const verifyNodes = store.listNodes(tid).filter((n) => n.nodeType === "verify");
          assert.equal(verifyNodes.length, 1);
          const verifyNode = verifyNodes[0]!;
          assert.equal(verifyNode.verificationPlanVersion, "plan-v1");
          assert.ok(verifyNode.candidateDigest !== null);
          const deps = store.listDependenciesForNode(verifyNode.nodeId);
          assert.equal(deps.length, 2);
          assert.ok(deps.some((d) => d.dependsOnNodeId === devNode.nodeId && d.dependencyType === "candidate"));
          assert.ok(deps.some((d) => d.dependsOnNodeId === tpNode.nodeId && d.dependencyType === "test_plan"));
        };

        runFanInOrder("develop_first");
        runFanInOrder("test_plan_first");
      } finally {
        store.close();
      }
    });
  });

  it("A6: tracks Candidates A and B independently under same requirement; Candidate A pass NEVER authorizes Candidate B", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const digestA = computeCandidateDigest({
        developerRunId: "run-cand-a",
        allowedPaths: ["src/tags.mjs"],
        diffText: "diff A: removeEmptyTags vA\n",
        requirementSummary: "Frozen R1",
        acceptanceCriteria: SAMPLE_CRITERIA,
      });
      const digestB = computeCandidateDigest({
        developerRunId: "run-cand-b",
        allowedPaths: ["src/tags.mjs"],
        diffText: "diff B: removeEmptyTags vB changed line\n",
        requirementSummary: "Frozen R1",
        acceptanceCriteria: SAMPLE_CRITERIA,
      });
      const repA = await writeEvidenceArtifact(evidenceDir, "a6/runA/report.json", JSON.stringify({ runId: "run-cand-a", status: "passed" }));
      const diffA = await writeEvidenceArtifact(evidenceDir, "a6/runA/workspace.diff", "diff A: removeEmptyTags vA\n");
      const revRepA = await writeEvidenceArtifact(
        evidenceDir,
        "a6/revA/report.json",
        JSON.stringify({
          reviewId: "rev-cand-a",
          developerRunId: "run-cand-a",
          frozenDesignId: "design-a6",
          candidateDigest: digestA,
          candidateDigestVersion: CURRENT_CANDIDATE_DIGEST_VERSION,
          status: "passed",
          deliveryEligible: true,
          review: { verdict: "approve" },
        }),
      );
      const repB = await writeEvidenceArtifact(evidenceDir, "a6/runB/report.json", JSON.stringify({ runId: "run-cand-b", status: "passed" }));
      const diffB = await writeEvidenceArtifact(evidenceDir, "a6/runB/workspace.diff", "diff B: removeEmptyTags vB changed line\n");
      const revRepB = await writeEvidenceArtifact(
        evidenceDir,
        "a6/revB/report.json",
        JSON.stringify({
          reviewId: "rev-cand-b",
          developerRunId: "run-cand-b",
          frozenDesignId: "design-a6",
          candidateDigest: digestB,
          candidateDigestVersion: CURRENT_CANDIDATE_DIGEST_VERSION,
          status: "passed",
          deliveryEligible: true,
          review: { verdict: "approve" },
        }),
      );
      const designRep = await writeEvidenceArtifact(evidenceDir, "a6/design/report.json", JSON.stringify({ designId: "design-a6", status: "passed", designReadiness: "ready" }));

      const store = new SqliteStateStore({ dbPath });
      try {
        const orch = new TaskOrchestrator(store, evidenceDir);
        const created = orch.createTask({
          rawRequirement: "Fix removeEmptyTags",
          configSnapshot: { mode: "test" },
          evidenceDir,
        });
        const tid = created.task.taskId;
        const designNode = created.initialNodes[0]!;
        const ds = orch.startNodeAttempt({ taskId: tid, nodeId: designNode.nodeId, executorKind: "mock", executionMode: "mock" });
        assert.equal(ds.started, true);
        const dc = orch.submitAttemptCompletion({
          eventId: "evt-a6-design",
          taskId: tid,
          requirementVersion: 1,
          nodeId: designNode.nodeId,
          round: 1,
          attemptId: ds.attempt.attemptId,
          attemptNo: 1,
          leaseToken: ds.attempt.leaseToken,
          outcome: "completed",
          telemetry: { exitConfirmed: true },
          frozenDesign: {
            requirementSummary: "Frozen R1",
            acceptanceCriteria: SAMPLE_CRITERIA,
            sourceDesignId: "design-a6",
            sourceReportPath: designRep.filePath,
          },
          evidences: [{ evidenceType: "design_report", filePath: designRep.filePath, contentSha256: designRep.sha256 }],
        });
        assert.equal(dc.accepted, true);

        // Round 1 -> Candidate A -> Review A passes
        const devNodeA = store.getNode(dc.createdNextNodeIds[0]!)!;
        const devAStart = orch.startNodeAttempt({ taskId: tid, nodeId: devNodeA.nodeId, executorKind: "mock", executionMode: "mock" });
        assert.equal(devAStart.started, true);
        const devAComp = orch.submitAttemptCompletion({
          eventId: "evt-a6-dev-a",
          taskId: tid,
          requirementVersion: 1,
          nodeId: devNodeA.nodeId,
          round: 1,
          attemptId: devAStart.attempt.attemptId,
          attemptNo: 1,
          leaseToken: devAStart.attempt.leaseToken,
          outcome: "completed",
          telemetry: { exitConfirmed: true },
          sealedCandidate: {
            candidateId: "cand-A",
            sourceRunId: "run-cand-a",
            diffSha256: diffA.sha256,
            snapshotSha256: computeBufferSha256("snap-A"),
            candidateDigest: digestA,
            changedFiles: ["src/tags.mjs"],
            diffPath: diffA.filePath,
            reportPath: repA.filePath,
          },
          evidences: [
            { evidenceType: "developer_report", filePath: repA.filePath, contentSha256: repA.sha256 },
            { evidenceType: "candidate_diff", filePath: diffA.filePath, contentSha256: diffA.sha256 },
          ],
        });
        assert.equal(devAComp.accepted, true);
        const revNodeA = store.getNode(devAComp.createdNextNodeIds[0]!)!;
        const revAStart = orch.startNodeAttempt({ taskId: tid, nodeId: revNodeA.nodeId, executorKind: "mock", executionMode: "mock" });
        assert.equal(revAStart.started, true);
        const revAComp = orch.submitAttemptCompletion({
          eventId: "evt-a6-rev-a",
          taskId: tid,
          requirementVersion: 1,
          nodeId: revNodeA.nodeId,
          round: 1,
          attemptId: revAStart.attempt.attemptId,
          attemptNo: 1,
          leaseToken: revAStart.attempt.leaseToken,
          outcome: "completed",
          telemetry: { exitConfirmed: true },
          reviewOutcome: {
            candidateId: "cand-A",
            candidateDigest: digestA,
            verificationPlanVersion: DEFAULT_VERIFICATION_PLAN_VERSION,
            deliveryEligible: true,
          },
          evidences: [
            {
              evidenceType: "review_report",
              filePath: revRepA.filePath,
              contentSha256: revRepA.sha256,
              candidateId: "cand-A",
              candidateDigest: digestA,
              summary: { deliveryEligible: true },
            },
          ],
        });
        assert.equal(revAComp.accepted, true);
        assert.equal(orch.verifyCandidateAuthorization(tid, "cand-A", { requireReviewPass: true }).authorized, true);

        // Round 2 under SAME requirement v1 -> Candidate B
        const round2 = orch.dispatchNextDevelopRound({
          taskId: tid,
          reason: "Candidate modified after review; produce Candidate B",
          previousCandidateId: "cand-A",
        });
        const devBStart = orch.startNodeAttempt({ taskId: tid, nodeId: round2.developNode.nodeId, executorKind: "mock", executionMode: "mock" });
        assert.equal(devBStart.started, true);
        assert.notEqual(digestA, digestB);
        const devBComp = orch.submitAttemptCompletion({
          eventId: "evt-a6-dev-b",
          taskId: tid,
          requirementVersion: 1,
          nodeId: round2.developNode.nodeId,
          round: 2,
          attemptId: devBStart.attempt.attemptId,
          attemptNo: 1,
          leaseToken: devBStart.attempt.leaseToken,
          outcome: "completed",
          telemetry: { exitConfirmed: true },
          sealedCandidate: {
            candidateId: "cand-B",
            sourceRunId: "run-cand-b",
            diffSha256: diffB.sha256,
            snapshotSha256: computeBufferSha256("snap-B"),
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

        // Both candidates exist independently
        const candidates = store.listCandidates(tid);
        assert.equal(candidates.length, 2);
        assert.equal(candidates[0]?.candidateId, "cand-A");
        assert.equal(candidates[0]?.round, 1);
        assert.equal(candidates[0]?.status, "superseded");
        assert.equal(candidates[1]?.candidateId, "cand-B");
        assert.equal(candidates[1]?.round, 2);
        assert.equal(candidates[1]?.status, "sealed");

        // Candidate A's pass record MUST NOT authorize Candidate B (and superseded A is no longer authorized)
        const authB = orch.verifyCandidateAuthorization(tid, "cand-B", { requireReviewPass: true });
        assert.equal(authB.authorized, false);
        assert.equal(authB.failureCode, "candidate_not_authorized");
        const authA = orch.verifyCandidateAuthorization(tid, "cand-A", { requireReviewPass: true });
        assert.equal(authA.authorized, false);

        // Attempting to forge review completion for Candidate B using Candidate A's digest is rejected
        const revNodeB = store.getNode(devBComp.createdNextNodeIds[0]!)!;
        const revBStart = orch.startNodeAttempt({ taskId: tid, nodeId: revNodeB.nodeId, executorKind: "mock", executionMode: "mock" });
        assert.equal(revBStart.started, true);
        const forgedReview = orch.submitAttemptCompletion({
          eventId: "evt-a6-rev-b-forged",
          taskId: tid,
          requirementVersion: 1,
          nodeId: revNodeB.nodeId,
          round: 2,
          attemptId: revBStart.attempt.attemptId,
          attemptNo: 1,
          leaseToken: revBStart.attempt.leaseToken,
          outcome: "completed",
          telemetry: { exitConfirmed: true },
          reviewOutcome: {
            candidateId: "cand-B",
            candidateDigest: digestA,
            verificationPlanVersion: DEFAULT_VERIFICATION_PLAN_VERSION,
            deliveryEligible: true,
          },
          evidences: [{ evidenceType: "review_report", filePath: revRepA.filePath, contentSha256: revRepA.sha256 }],
        });
        assert.equal(forgedReview.accepted, false);
        assert.equal(forgedReview.failureCode, "candidate_digest_mismatch");

        // Legitimate review of Candidate B authorizes Candidate B
        const legitReviewB = orch.submitAttemptCompletion({
          eventId: "evt-a6-rev-b-valid",
          taskId: tid,
          requirementVersion: 1,
          nodeId: revNodeB.nodeId,
          round: 2,
          attemptId: revBStart.attempt.attemptId,
          attemptNo: 1,
          leaseToken: revBStart.attempt.leaseToken,
          outcome: "completed",
          telemetry: { exitConfirmed: true },
          reviewOutcome: {
            candidateId: "cand-B",
            candidateDigest: digestB,
            verificationPlanVersion: DEFAULT_VERIFICATION_PLAN_VERSION,
            deliveryEligible: true,
          },
          evidences: [
            {
              evidenceType: "review_report",
              filePath: revRepB.filePath,
              contentSha256: revRepB.sha256,
              candidateId: "cand-B",
              candidateDigest: digestB,
              summary: { deliveryEligible: true },
            },
          ],
        });
        assert.equal(legitReviewB.accepted, true);
        assert.equal(orch.verifyCandidateAuthorization(tid, "cand-B", { requireReviewPass: true }).authorized, true);
      } finally {
        store.close();
      }
    });
  });

  it("A7: rolls back interrupted transaction atomically on commit fault and supports pause/reopen/resume without losing or duplicating successor nodes", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "state.sqlite");
      const designEv = await writeEvidenceArtifact(evidenceDir, "a7/design.json", JSON.stringify({ status: "ready" }));

      // Part 1: Fault injection right before COMMIT -> complete rollback, zero half-written state
      const store1 = new SqliteStateStore({ dbPath });
      let taskId: string;
      let designNodeId: string;
      let attemptId: string;
      let leaseToken: string;
      try {
        const orch = new TaskOrchestrator(store1, evidenceDir);
        const created = orch.createTask({
          rawRequirement: "Atomic tx test",
          configSnapshot: { mode: "test" },
          evidenceDir,
        });
        taskId = created.task.taskId;
        designNodeId = created.initialNodes[0]!.nodeId;
        const started = orch.startNodeAttempt({
          taskId,
          nodeId: designNodeId,
          executorKind: "mock",
          executionMode: "mock",
        });
        assert.equal(started.started, true);
        attemptId = started.attempt.attemptId;
        leaseToken = started.attempt.leaseToken;

        assert.throws(() => {
          orch.submitAttemptCompletion({
            eventId: "evt-tx-fault-1",
            taskId,
            requirementVersion: 1,
            nodeId: designNodeId,
            round: 1,
            attemptId,
            attemptNo: 1,
            leaseToken,
            outcome: "completed",
            telemetry: { exitConfirmed: true },
            frozenDesign: {
              requirementSummary: "Frozen",
              acceptanceCriteria: SAMPLE_CRITERIA,
              sourceDesignId: "design-a7",
              sourceReportPath: designEv.filePath,
            },
            evidences: [{ evidenceType: "design_report", filePath: designEv.filePath, contentSha256: designEv.sha256 }],
            faultInjectBeforeCommit: () => {
              throw new Error("SIMULATED_POWER_LOSS_BEFORE_COMMIT");
            },
          });
        }, /SIMULATED_POWER_LOSS_BEFORE_COMMIT/);
      } finally {
        store1.close();
      }

      // Reopen SQLite from disk: verify ZERO partial state and clean retry succeeds
      const store2 = new SqliteStateStore({ dbPath });
      try {
        const orch = new TaskOrchestrator(store2, evidenceDir);
        assert.equal(store2.getNode(designNodeId)?.status, "running");
        assert.equal(store2.getAttempt(attemptId)?.status, "running");
        assert.equal(store2.getRequirementVersion(taskId, 1)?.status, "draft");
        assert.equal(store2.getEventByEventId("evt-tx-fault-1"), null);
        assert.equal(store2.listNodes(taskId).filter((n) => n.nodeType === "develop").length, 0);
        assert.equal(store2.listEvidences(taskId).length, 0);

        const retryOk = orch.submitAttemptCompletion({
          eventId: "evt-tx-fault-1",
          taskId,
          requirementVersion: 1,
          nodeId: designNodeId,
          round: 1,
          attemptId,
          attemptNo: 1,
          leaseToken,
          outcome: "completed",
          telemetry: { exitConfirmed: true },
          frozenDesign: {
            requirementSummary: "Frozen",
            acceptanceCriteria: SAMPLE_CRITERIA,
            sourceDesignId: "design-a7",
            sourceReportPath: designEv.filePath,
          },
          evidences: [{ evidenceType: "design_report", filePath: designEv.filePath, contentSha256: designEv.sha256 }],
        });
        assert.equal(retryOk.accepted, true);
        assert.equal(retryOk.createdNextNodeIds.length, 1);
        assert.equal(store2.listNodes(taskId).filter((n) => n.nodeType === "develop").length, 1);
      } finally {
        store2.close();
      }

      // Part 2: End-to-end pause after Designer -> DB close/reopen -> inspect -> resume completes remaining stages once
      const demo = await runV02AOfflineDemo({
        evidenceDir: path.join(tmpDir, "demo-runs"),
        stateDbPath: path.join(tmpDir, "demo.sqlite"),
      });
      assert.equal(demo.phase1PausedAfterDesign.paused, true);
      assert.equal(demo.phase2RestartRecovery.verdict, "resumable");
      assert.equal(demo.phase2RestartRecovery.canResume, true);
      assert.equal(demo.phase3ResumedCompletion.taskStatus, "ready_for_delivery");
      assert.equal(demo.phase3ResumedCompletion.deliveryEligible, true);
      assert.equal(demo.phase3ResumedCompletion.totalAttempts, 3, "Designer must not be re-executed on resume");
      assert.equal(demo.phase4ReopenedVerification.allEvidenceIntegrityValid, true);
      assert.equal(demo.phase4ReopenedVerification.duplicateEventRejectedCode, "duplicate_event_id");
    });
  });

  it("A8: two independent OS processes competing for the same workspace lease allow exactly one writer and explicitly block the second", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "contend.sqlite");
      const goFile = path.join(tmpDir, "go.signal");

      // Pre-create two tasks targeting the exact same workspaceKey
      const initStore = new SqliteStateStore({ dbPath });
      try {
        const orch = new TaskOrchestrator(initStore, evidenceDir);
        orch.createTask({
          taskId: "task-proc-1",
          workspaceKey: "workspace:shared-repo",
          rawRequirement: "Task 1",
          configSnapshot: { worker: 1 },
          evidenceDir,
        });
        orch.createTask({
          taskId: "task-proc-2",
          workspaceKey: "workspace:shared-repo",
          rawRequirement: "Task 2",
          configSnapshot: { worker: 2 },
          evidenceDir,
        });
      } finally {
        initStore.close();
      }

      // Worker script executed in two independent OS Node processes
      const workerScript = path.join(tmpDir, "leaseWorker.mjs");
      await writeFile(
        workerScript,
        [
          `import { existsSync } from "node:fs";`,
          `import { SqliteStateStore } from ${JSON.stringify(STATE_STORE_MODULE)};`,
          `const [dbPath, goFile, taskId, holdMsStr] = process.argv.slice(2);`,
          `const holdMs = Number.parseInt(holdMsStr, 10);`,
          `while (!existsSync(goFile)) { await new Promise((r) => setTimeout(r, 10)); }`,
          `const store = new SqliteStateStore({ dbPath, busyTimeoutMs: 5000 });`,
          `try {`,
          `  const res = store.acquireWorkspaceLease({ workspaceKey: "workspace:shared-repo", taskId, reason: "Process " + process.pid });`,
          `  if (res.acquired) {`,
          `    await new Promise((r) => setTimeout(r, holdMs));`,
          `    const released = store.releaseWorkspaceLease("workspace:shared-repo", res.lease.leaseToken);`,
          `    process.stdout.write(JSON.stringify({ pid: process.pid, taskId, acquired: true, released }) + "\\n");`,
          `  } else {`,
          `    process.stdout.write(JSON.stringify({ pid: process.pid, taskId, acquired: false, failureCode: res.failureCode, existingHolderPid: res.existingLease.holderPid }) + "\\n");`,
          `  }`,
          `} finally { store.close(); }`,
        ].join("\n") + "\n",
        "utf8",
      );

      const spawnWorker = (taskId: string): Promise<Record<string, unknown>> =>
        new Promise((resolve, reject) => {
          const child = spawn(process.execPath, [workerScript, dbPath, goFile, taskId, "450"], {
            env: { ...process.env, NODE_NO_WARNINGS: "1" },
            stdio: ["ignore", "pipe", "pipe"],
          });
          let stdout = "";
          let stderr = "";
          child.stdout.on("data", (c: Buffer) => {
            stdout += c.toString("utf8");
          });
          child.stderr.on("data", (c: Buffer) => {
            stderr += c.toString("utf8");
          });
          child.on("close", (code) => {
            if (code !== 0) {
              reject(new Error(`Worker ${taskId} exited ${String(code)}: ${stderr}`));
              return;
            }
            try {
              resolve(JSON.parse(stdout.trim()) as Record<string, unknown>);
            } catch (e) {
              reject(new Error(`Invalid worker JSON (${stdout}): ${String(e)}`));
            }
          });
        });

      const p1 = spawnWorker("task-proc-1");
      const p2 = spawnWorker("task-proc-2");
      await new Promise((r) => setTimeout(r, 80));
      await writeFile(goFile, "start\n", "utf8");
      const [r1, r2] = await Promise.all([p1, p2]);

      assert.notEqual(r1["pid"], r2["pid"], "Must be two independent OS processes");
      const winners = [r1, r2].filter((r) => r["acquired"] === true);
      const losers = [r1, r2].filter((r) => r["acquired"] === false);
      assert.equal(winners.length, 1, `Expected exactly 1 winner, got ${JSON.stringify([r1, r2])}`);
      assert.equal(losers.length, 1, `Expected exactly 1 blocked loser, got ${JSON.stringify([r1, r2])}`);
      assert.equal(winners[0]?.["released"], true);
      assert.equal(losers[0]?.["failureCode"], "writer_lease_busy");
      assert.equal(losers[0]?.["existingHolderPid"], winners[0]?.["pid"]);

      // After winner released cleanly, DB lease is empty and a subsequent acquisition succeeds
      const checkStore = new SqliteStateStore({ dbPath });
      try {
        assert.equal(checkStore.getWorkspaceLease("workspace:shared-repo"), null);
      } finally {
        checkStore.close();
      }

      // Part 2: Two full CLI `task run` OS processes competing for the same workspaceKey
      const cliDbPath = path.join(tmpDir, "cli-contend.sqlite");
      const cliEvidenceDir = path.join(tmpDir, "cli-contend-runs");
      const [cliA, cliB] = await Promise.all([
        runCli([
          "task",
          "run",
          "--task-id",
          "task-cli-race-1",
          "--workspace-key",
          "workspace:cli-race",
          "--evidence-dir",
          cliEvidenceDir,
          "--state-db",
          cliDbPath,
          "--json",
        ]),
        runCli([
          "task",
          "run",
          "--task-id",
          "task-cli-race-2",
          "--workspace-key",
          "workspace:cli-race",
          "--evidence-dir",
          cliEvidenceDir,
          "--state-db",
          cliDbPath,
          "--json",
        ]),
      ]);
      const parsedA = JSON.parse(cliA.stdout) as {
        taskId: string;
        report: { status: string; failureCode: string | null; deliveryEligible: boolean };
      };
      const parsedB = JSON.parse(cliB.stdout) as {
        taskId: string;
        report: { status: string; failureCode: string | null; deliveryEligible: boolean };
      };
      const passedRuns = [parsedA, parsedB].filter(
        (p) => p.report.status === "passed" && p.report.deliveryEligible,
      );
      const blockedRuns = [parsedA, parsedB].filter(
        (p) => p.report.status === "blocked" && p.report.failureCode === "writer_busy",
      );
      assert.equal(
        passedRuns.length,
        1,
        `Expected 1 passing CLI task, got ${JSON.stringify([parsedA.report.status, parsedB.report.status])}`,
      );
      assert.equal(
        blockedRuns.length,
        1,
        `Expected 1 writer_busy blocked CLI task, got ${JSON.stringify([parsedA.report, parsedB.report])}`,
      );
    });
  });

  it("A9: blocks automatic second writer and paid calls on restart when old process state is unknown, artifact unsealed, writer-lock blocked, or real-CLI auth missing", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "recovery.sqlite");

      // 1. Crash/unknown process state: separate OS child starts attempt + acquires workspace lease, then exits without releasing
      const crashScript = path.join(tmpDir, "crashWorker.mjs");
      const taskOrchModule = path.join(DIST_ROOT, "src", "taskOrchestrator.js");
      await writeFile(
        crashScript,
        [
          `import { SqliteStateStore } from ${JSON.stringify(STATE_STORE_MODULE)};`,
          `import { TaskOrchestrator } from ${JSON.stringify(taskOrchModule)};`,
          `const [dbPath, evidenceDir] = process.argv.slice(2);`,
          `const store = new SqliteStateStore({ dbPath });`,
          `const orch = new TaskOrchestrator(store, evidenceDir);`,
          `const created = orch.createTask({ taskId: "task-crashed", workspaceKey: "ws:crash", rawRequirement: "Crash test", configSnapshot: { mode: "mock" }, evidenceDir });`,
          `const lease = orch.acquireWorkspaceLease({ workspaceKey: "ws:crash", taskId: "task-crashed" });`,
          `orch.startNodeAttempt({ taskId: "task-crashed", nodeId: created.initialNodes[0].nodeId, executorKind: "mock", executionMode: "mock", workspaceLeaseToken: lease.lease.leaseToken, requireWorkspaceLease: true });`,
          `store.close();`,
          `process.exit(0);`, // Exits abruptly without releasing lease or sealing attempt
        ].join("\n") + "\n",
        "utf8",
      );
      await new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, [crashScript, dbPath, evidenceDir], {
          env: { ...process.env, NODE_NO_WARNINGS: "1" },
          stdio: "inherit",
        });
        child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`crash worker failed: ${String(code)}`))));
      });

      // Inspect after restart -> MUST transition to needs_inspection and forbid auto-resume
      const store = new SqliteStateStore({ dbPath });
      try {
        const orch = new TaskOrchestrator(store, evidenceDir);
        const insp = await orch.inspectTaskRecovery("task-crashed");
        assert.equal(insp.verdict, "needs_inspection");
        assert.equal(insp.canResume, false);
        assert.equal(insp.taskStatus, "needs_inspection");
        assert.ok(insp.failureCodes.includes("unknown_process_state"));
        assert.ok(insp.unsealedAttemptIds.length === 1);
        const detail = orch.getTaskDetail("task-crashed")!;
        assert.equal(detail.attempts[0]?.status, "unknown_outcome");
        assert.equal(detail.nodes[0]?.status, "needs_inspection");
        assert.equal(detail.workspaceLease?.status, "blocked_unconfirmed_exit");
      } finally {
        store.close();
      }

      // Trying to resume task-crashed via runPersistentCollabTask MUST block without launching a second writer
      const blockedResume = await runPersistentCollabTask({
        taskId: "task-crashed",
        workspaceKey: "ws:crash",
        designerProfile: createDefaultMockRoleProfile("designer"),
        developerProfile: createDefaultMockRoleProfile("developer"),
        reviewerProfile: createDefaultMockRoleProfile("reviewer"),
        independencePolicy: "independent_session",
        evidenceBaseDir: evidenceDir,
        stateDbPath: dbPath,
      });
      assert.ok(blockedResume.report !== null);
      assert.equal(blockedResume.report.status, "blocked");
      assert.equal(blockedResume.report.roles.designer.executed, false);
      assert.equal(blockedResume.report.roles.developer.executed, false);

      // 2. Unsealed attempt (artifactSealed = false): rejected for outcome=completed, and needs_inspection on unknown_outcome
      const store2 = new SqliteStateStore({ dbPath });
      try {
        const orch = new TaskOrchestrator(store2, evidenceDir);
        const ev = await writeEvidenceArtifact(evidenceDir, "a9/unsealed-design.json", JSON.stringify({ ok: true }));
        const created = orch.createTask({
          taskId: "task-unsealed",
          workspaceKey: "ws:unsealed",
          rawRequirement: "Unsealed artifact",
          configSnapshot: { mode: "mock" },
          evidenceDir,
        });
        const s = orch.startNodeAttempt({
          taskId: "task-unsealed",
          nodeId: created.initialNodes[0]!.nodeId,
          executorKind: "mock",
          executionMode: "mock",
        });
        assert.equal(s.started, true);
        const rejectedUnsealed = orch.submitAttemptCompletion({
          eventId: "evt-unsealed-completed",
          taskId: "task-unsealed",
          requirementVersion: 1,
          nodeId: created.initialNodes[0]!.nodeId,
          round: 1,
          attemptId: s.attempt.attemptId,
          attemptNo: 1,
          leaseToken: s.attempt.leaseToken,
          outcome: "completed",
          artifactSealed: false,
          telemetry: { exitConfirmed: true },
          frozenDesign: {
            requirementSummary: "Unsealed",
            acceptanceCriteria: SAMPLE_CRITERIA,
            sourceDesignId: "design-unsealed",
            sourceReportPath: ev.filePath,
          },
          evidences: [{ evidenceType: "design_report", filePath: ev.filePath, contentSha256: ev.sha256 }],
        });
        assert.equal(rejectedUnsealed.accepted, false);
        assert.equal(rejectedUnsealed.failureCode, "unsealed_attempt_artifact");

        const comp = orch.submitAttemptCompletion({
          eventId: "evt-unsealed",
          taskId: "task-unsealed",
          requirementVersion: 1,
          nodeId: created.initialNodes[0]!.nodeId,
          round: 1,
          attemptId: s.attempt.attemptId,
          attemptNo: 1,
          leaseToken: s.attempt.leaseToken,
          outcome: "unknown_outcome",
          artifactSealed: false,
          evidences: [{ evidenceType: "design_report", filePath: ev.filePath, contentSha256: ev.sha256 }],
        });
        assert.equal(comp.accepted, true);
        const insp = await orch.inspectTaskRecovery("task-unsealed");
        assert.equal(insp.verdict, "needs_inspection");
        assert.equal(insp.canResume, false);
        assert.ok(insp.failureCodes.includes("unsealed_attempt_artifact"));
      } finally {
        store2.close();
      }

      // 3. Filesystem .writer-lock.json blocked_unconfirmed_exit -> blocks recovery
      const lockedEvidenceDir = path.join(tmpDir, "locked-runs");
      const lockedDbPath = path.join(tmpDir, "locked.sqlite");
      const lockRes = await acquireWriterLock(lockedEvidenceDir, "run-prev-unconfirmed");
      assert.equal(lockRes.acquired, true);
      await markWriterBlockedUnconfirmedExit(
        lockedEvidenceDir,
        lockRes.lease,
        null,
        "Simulated unconfirmed child exit",
      );
      const store3 = new SqliteStateStore({ dbPath: lockedDbPath });
      try {
        const orch = new TaskOrchestrator(store3, lockedEvidenceDir);
        orch.createTask({
          taskId: "task-lock-blocked",
          workspaceKey: "ws:lock",
          rawRequirement: "Locked test",
          configSnapshot: { mode: "mock" },
          evidenceDir: lockedEvidenceDir,
        });
        const insp = await orch.inspectTaskRecovery("task-lock-blocked");
        assert.equal(insp.verdict, "needs_inspection");
        assert.equal(insp.canResume, false);
        assert.equal(insp.writerLockPresent, true);
        assert.equal(insp.writerLockStatus, "blocked_unconfirmed_exit");
      } finally {
        store3.close();
      }

      // 4. Paid non-mock task MUST NOT auto-trigger paid calls on restart without explicitRealExecutionAuthorized
      const paidDbPath = path.join(tmpDir, "paid.sqlite");
      const paidEvidenceDir = path.join(tmpDir, "paid-runs");
      const store4 = new SqliteStateStore({ dbPath: paidDbPath });
      try {
        const orch = new TaskOrchestrator(store4, paidEvidenceDir);
        orch.createTask({
          taskId: "task-paid-resume",
          workspaceKey: "ws:paid",
          rawRequirement: "Paid task",
          configSnapshot: {
            roles: {
              designer: { toolKind: "codex_cli" },
              developer: { toolKind: "claude_code_cli" },
              reviewer: { toolKind: "codex_cli" },
            },
          },
          evidenceDir: paidEvidenceDir,
        });
        const insp = await orch.inspectTaskRecovery("task-paid-resume");
        assert.equal(insp.canResume, true);
        assert.equal(insp.requiresExplicitPaidAuthorization, true);
      } finally {
        store4.close();
      }
      const unauthResume = await runPersistentCollabTask({
        taskId: "task-paid-resume",
        workspaceKey: "ws:paid",
        designerProfile: createDefaultMockRoleProfile("designer"),
        developerProfile: createDefaultMockRoleProfile("developer"),
        reviewerProfile: createDefaultMockRoleProfile("reviewer"),
        independencePolicy: "independent_session",
        evidenceBaseDir: paidEvidenceDir,
        stateDbPath: paidDbPath,
        explicitRealExecutionAuthorized: false,
      });
      assert.ok(unauthResume.report !== null);
      assert.equal(unauthResume.report.status, "blocked");
      assert.equal(unauthResume.report.failureCode, "real_execution_unauthorized");
      assert.equal(unauthResume.report.roles.designer.executed, false);
    });
  });

  it("A10: cancelling a task preserves existing evidence and blocks late events or revival", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "cancel.sqlite");
      const designEv = await writeEvidenceArtifact(evidenceDir, "a10/design.json", JSON.stringify({ status: "ready" }));
      const devEv = await writeEvidenceArtifact(evidenceDir, "a10/dev.json", JSON.stringify({ status: "passed" }));
      const diffEv = await writeEvidenceArtifact(evidenceDir, "a10/workspace.diff", "diff --git a/src/tags.mjs\n+fix\n");

      const store = new SqliteStateStore({ dbPath });
      try {
        const orch = new TaskOrchestrator(store, evidenceDir);
        const created = orch.createTask({
          rawRequirement: "Cancel test",
          configSnapshot: { mode: "test" },
          evidenceDir,
        });
        const tid = created.task.taskId;
        const dNode = created.initialNodes[0]!;
        const ds = orch.startNodeAttempt({ taskId: tid, nodeId: dNode.nodeId, executorKind: "mock", executionMode: "mock" });
        assert.equal(ds.started, true);
        const dc = orch.submitAttemptCompletion({
          eventId: "evt-a10-design",
          taskId: tid,
          requirementVersion: 1,
          nodeId: dNode.nodeId,
          round: 1,
          attemptId: ds.attempt.attemptId,
          attemptNo: 1,
          leaseToken: ds.attempt.leaseToken,
          outcome: "completed",
          telemetry: { exitConfirmed: true },
          frozenDesign: {
            requirementSummary: "Frozen R1",
            acceptanceCriteria: SAMPLE_CRITERIA,
            sourceDesignId: "design-a10",
            sourceReportPath: designEv.filePath,
          },
          evidences: [{ evidenceType: "design_report", filePath: designEv.filePath, contentSha256: designEv.sha256 }],
        });
        assert.equal(dc.accepted, true);

        const devNode = store.getNode(dc.createdNextNodeIds[0]!)!;
        const devStart = orch.startNodeAttempt({ taskId: tid, nodeId: devNode.nodeId, executorKind: "mock", executionMode: "mock" });
        assert.equal(devStart.started, true);

        // Cancel task while developer is running
        const cancelled = orch.cancelTask(tid, "User requested cancellation");
        assert.equal(cancelled.cancelled, true);
        assert.equal(cancelled.task.status, "cancelled");
        assert.equal(cancelled.preservedEvidenceCount, 1);

        // Late developer completion event arrives after cancellation -> MUST be rejected
        const lateAfterCancel = orch.submitAttemptCompletion({
          eventId: "evt-a10-late-dev",
          taskId: tid,
          requirementVersion: 1,
          nodeId: devNode.nodeId,
          round: 1,
          attemptId: devStart.attempt.attemptId,
          attemptNo: 1,
          leaseToken: devStart.attempt.leaseToken,
          outcome: "completed",
          telemetry: { exitConfirmed: true },
          sealedCandidate: {
            sourceRunId: "run-late-cancel",
            diffSha256: diffEv.sha256,
            snapshotSha256: computeBufferSha256("snap-cancel"),
            changedFiles: ["src/tags.mjs"],
            diffPath: diffEv.filePath,
            reportPath: devEv.filePath,
          },
          evidences: [{ evidenceType: "developer_report", filePath: devEv.filePath, contentSha256: devEv.sha256 }],
        });
        assert.equal(lateAfterCancel.accepted, false);
        assert.equal(lateAfterCancel.processingResult, "rejected_cancelled");
        assert.equal(lateAfterCancel.failureCode, "task_cancelled");

        // Evidence file and DB record still intact; task still cancelled; recovery refuses resume
        const detail = orch.getTaskDetail(tid)!;
        assert.equal(detail.task.status, "cancelled");
        assert.equal(detail.evidences.length, 1);
        assert.equal(detail.evidenceIntegrity[0]?.valid, true);
        assert.equal(detail.candidates.length, 0);
        const insp = await orch.inspectTaskRecovery(tid);
        assert.equal(insp.verdict, "cancelled");
        assert.equal(insp.canResume, false);
      } finally {
        store.close();
      }
    });
  });

  it("A11: rejects missing evidence, tampered SHA-256, version mismatch, illegal state transitions, and unsupported schema versions with clear reasons", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "validation.sqlite");
      const realFile = await writeEvidenceArtifact(evidenceDir, "a11/design.json", JSON.stringify({ status: "ready" }));

      const store = new SqliteStateStore({ dbPath });
      try {
        const orch = new TaskOrchestrator(store, evidenceDir);
        const created = orch.createTask({
          rawRequirement: "Validation test",
          configSnapshot: { mode: "test" },
          evidenceDir,
        });
        const tid = created.task.taskId;
        const dNode = created.initialNodes[0]!;

        // 1. Illegal task transition: queued -> completed
        const badTaskTrans = orch.transitionTaskStatus({
          taskId: tid,
          targetStatus: "completed",
          reason: "Illegal jump",
        });
        assert.equal(badTaskTrans.transitioned, false);
        assert.equal(badTaskTrans.failureCode, "invalid_state_transition");
        assert.equal(store.getTask(tid)?.status, "queued");

        const started = orch.startNodeAttempt({ taskId: tid, nodeId: dNode.nodeId, executorKind: "mock", executionMode: "mock" });
        assert.equal(started.started, true);

        // 2. Missing evidence file on disk
        const missingEv = orch.submitAttemptCompletion({
          eventId: "evt-a11-missing",
          taskId: tid,
          requirementVersion: 1,
          nodeId: dNode.nodeId,
          round: 1,
          attemptId: started.attempt.attemptId,
          attemptNo: 1,
          leaseToken: started.attempt.leaseToken,
          outcome: "completed",
          telemetry: { exitConfirmed: true },
          frozenDesign: {
            requirementSummary: "Frozen",
            acceptanceCriteria: SAMPLE_CRITERIA,
            sourceDesignId: "design-a11",
            sourceReportPath: "a11/nonexistent.json",
          },
          evidences: [
            {
              evidenceType: "design_report",
              filePath: "a11/nonexistent.json",
              contentSha256: "0".repeat(64),
            },
          ],
        });
        assert.equal(missingEv.accepted, false);
        assert.equal(missingEv.processingResult, "rejected_evidence_invalid");
        assert.equal(missingEv.failureCode, "evidence_missing");
        assert.equal(store.getNode(dNode.nodeId)?.status, "running");

        // 3. SHA-256 digest mismatch (tampered content)
        const badHashEv = orch.submitAttemptCompletion({
          eventId: "evt-a11-badhash",
          taskId: tid,
          requirementVersion: 1,
          nodeId: dNode.nodeId,
          round: 1,
          attemptId: started.attempt.attemptId,
          attemptNo: 1,
          leaseToken: started.attempt.leaseToken,
          outcome: "completed",
          telemetry: { exitConfirmed: true },
          frozenDesign: {
            requirementSummary: "Frozen",
            acceptanceCriteria: SAMPLE_CRITERIA,
            sourceDesignId: "design-a11",
            sourceReportPath: realFile.filePath,
          },
          evidences: [
            {
              evidenceType: "design_report",
              filePath: realFile.filePath,
              contentSha256: "f".repeat(64),
            },
          ],
        });
        assert.equal(badHashEv.accepted, false);
        assert.equal(badHashEv.processingResult, "rejected_evidence_invalid");
        assert.equal(badHashEv.failureCode, "evidence_digest_mismatch");

        // 4. Evidence requirementVersion mismatch
        const wrongVerEv = orch.submitAttemptCompletion({
          eventId: "evt-a11-wrongver",
          taskId: tid,
          requirementVersion: 1,
          nodeId: dNode.nodeId,
          round: 1,
          attemptId: started.attempt.attemptId,
          attemptNo: 1,
          leaseToken: started.attempt.leaseToken,
          outcome: "completed",
          telemetry: { exitConfirmed: true },
          frozenDesign: {
            requirementSummary: "Frozen",
            acceptanceCriteria: SAMPLE_CRITERIA,
            sourceDesignId: "design-a11",
            sourceReportPath: realFile.filePath,
          },
          evidences: [
            {
              evidenceType: "design_report",
              filePath: realFile.filePath,
              contentSha256: realFile.sha256,
              requirementVersion: 99,
            },
          ],
        });
        assert.equal(wrongVerEv.accepted, false);
        assert.equal(wrongVerEv.processingResult, "rejected_evidence_invalid");
        assert.equal(wrongVerEv.failureCode, "evidence_version_mismatch");

        // Valid completion succeeds, then starting completed node again is rejected as illegal transition
        const okComp = orch.submitAttemptCompletion({
          eventId: "evt-a11-ok",
          taskId: tid,
          requirementVersion: 1,
          nodeId: dNode.nodeId,
          round: 1,
          attemptId: started.attempt.attemptId,
          attemptNo: 1,
          leaseToken: started.attempt.leaseToken,
          outcome: "completed",
          telemetry: { exitConfirmed: true },
          frozenDesign: {
            requirementSummary: "Frozen",
            acceptanceCriteria: SAMPLE_CRITERIA,
            sourceDesignId: "design-a11",
            sourceReportPath: realFile.filePath,
          },
          evidences: [{ evidenceType: "design_report", filePath: realFile.filePath, contentSha256: realFile.sha256 }],
        });
        assert.equal(okComp.accepted, true);

        const restartCompletedNode = orch.startNodeAttempt({
          taskId: tid,
          nodeId: dNode.nodeId,
          executorKind: "mock",
          executionMode: "mock",
        });
        assert.equal(restartCompletedNode.started, false);
        assert.equal(restartCompletedNode.failureCode, "invalid_state_transition");

        // 5. Post-hoc disk tampering is caught by recovery inspection
        await writeFile(realFile.absPath, JSON.stringify({ status: "TAMPERED" }), "utf8");
        const tamperedInsp = await orch.inspectTaskRecovery(tid);
        assert.equal(tamperedInsp.verdict, "needs_inspection");
        assert.equal(tamperedInsp.canResume, false);
        assert.equal(tamperedInsp.evidenceFailures.length, 1);
        assert.equal(tamperedInsp.evidenceFailures[0]?.digestMatches, false);
      } finally {
        store.close();
      }

      // 6. Future schema version guard
      const futureDbPath = path.join(tmpDir, "future.sqlite");
      const rawDb = new DatabaseSync(futureDbPath);
      rawDb.exec("PRAGMA user_version = 999;");
      rawDb.close();
      assert.throws(() => new SqliteStateStore({ dbPath: futureDbPath }), /Unsupported SoloForge state database schema version 999/);
    });
  });

  it("A12: verifies V02-A CLI commands, JSON output, secret redaction in SQLite, real-repo rejection, and historical report compatibility", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "cli-runs");
      const dbPath = path.join(tmpDir, "cli-state.sqlite");

      // 1. CLI task create -> task run (--max-stages 1) -> task inspect -> task resume -> task list/show/events
      const createdCli = await runCli([
        "task",
        "create",
        "--task-id",
        "task-cli-e2e",
        "--evidence-dir",
        evidenceDir,
        "--state-db",
        dbPath,
        "--json",
      ]);
      assert.equal(createdCli.exitCode, 0, createdCli.stderr);
      const createdJson = JSON.parse(createdCli.stdout) as { task: { taskId: string; status: string } };
      assert.equal(createdJson.task.taskId, "task-cli-e2e");
      assert.equal(createdJson.task.status, "queued");

      const stage1Cli = await runCli([
        "task",
        "run",
        "--task-id",
        "task-cli-e2e",
        "--max-stages",
        "1",
        "--evidence-dir",
        evidenceDir,
        "--state-db",
        dbPath,
        "--json",
      ]);
      assert.equal(stage1Cli.exitCode, 0, stage1Cli.stderr);
      const stage1Json = JSON.parse(stage1Cli.stdout) as { paused: boolean; taskId: string };
      assert.equal(stage1Json.paused, true);
      assert.equal(stage1Json.taskId, "task-cli-e2e");

      const inspectCli = await runCli([
        "task",
        "inspect",
        "task-cli-e2e",
        "--evidence-dir",
        evidenceDir,
        "--state-db",
        dbPath,
        "--json",
      ]);
      assert.equal(inspectCli.exitCode, 0, inspectCli.stderr);
      const inspectJson = JSON.parse(inspectCli.stdout) as { verdict: string; canResume: boolean };
      assert.equal(inspectJson.verdict, "resumable");
      assert.equal(inspectJson.canResume, true);

      const resumeCli = await runCli([
        "task",
        "resume",
        "task-cli-e2e",
        "--evidence-dir",
        evidenceDir,
        "--state-db",
        dbPath,
        "--json",
      ]);
      assert.equal(resumeCli.exitCode, 0, resumeCli.stderr);
      const resumeJson = JSON.parse(resumeCli.stdout) as {
        paused: boolean;
        resumed: boolean;
        report: { status: string; deliveryEligible: boolean };
      };
      assert.equal(resumeJson.paused, false);
      assert.equal(resumeJson.resumed, true);
      assert.equal(resumeJson.report.status, "passed");
      assert.equal(resumeJson.report.deliveryEligible, true);

      const listCli = await runCli([
        "task",
        "list",
        "--evidence-dir",
        evidenceDir,
        "--state-db",
        dbPath,
        "--json",
      ]);
      assert.equal(listCli.exitCode, 0, listCli.stderr);
      const listJson = JSON.parse(listCli.stdout) as Array<{ taskId: string; status: string }>;
      assert.equal(listJson.length, 1);
      assert.equal(listJson[0]?.taskId, "task-cli-e2e");
      assert.equal(listJson[0]?.status, "ready_for_delivery");

      const showCli = await runCli([
        "task",
        "show",
        "task-cli-e2e",
        "--evidence-dir",
        evidenceDir,
        "--state-db",
        dbPath,
        "--json",
      ]);
      assert.equal(showCli.exitCode, 0, showCli.stderr);
      const showJson = JSON.parse(showCli.stdout) as {
        attempts: unknown[];
        candidates: unknown[];
        evidences: unknown[];
        events: Array<{ seq: number }>;
      };
      assert.equal(showJson.attempts.length, 3);
      assert.equal(showJson.candidates.length, 1);
      assert.ok(showJson.evidences.length >= 7);
      assert.ok(showJson.events.length >= 15);

      const midSeq = showJson.events[Math.floor(showJson.events.length / 2)]!.seq;
      const eventsCli = await runCli([
        "task",
        "events",
        "task-cli-e2e",
        "--after-seq",
        String(midSeq),
        "--evidence-dir",
        evidenceDir,
        "--state-db",
        dbPath,
        "--json",
      ]);
      assert.equal(eventsCli.exitCode, 0, eventsCli.stderr);
      const eventsJson = JSON.parse(eventsCli.stdout) as Array<{ seq: number }>;
      assert.ok(eventsJson.length > 0);
      assert.ok(eventsJson.every((e) => e.seq > midSeq));

      // 2. CLI task cancel works on an active task
      const cancelTarget = await runCli([
        "task",
        "create",
        "--task-id",
        "task-cli-cancel",
        "--evidence-dir",
        evidenceDir,
        "--state-db",
        dbPath,
        "--json",
      ]);
      assert.equal(cancelTarget.exitCode, 0, cancelTarget.stderr);
      const cancelCli = await runCli([
        "task",
        "cancel",
        "task-cli-cancel",
        "--reason",
        "CLI cancel check",
        "--evidence-dir",
        evidenceDir,
        "--state-db",
        dbPath,
        "--json",
      ]);
      assert.equal(cancelCli.exitCode, 0, cancelCli.stderr);
      const cancelJson = JSON.parse(cancelCli.stdout) as { cancelled: boolean; task: { status: string } };
      assert.equal(cancelJson.cancelled, true);
      assert.equal(cancelJson.task.status, "cancelled");

      // 3. Real-repo boundary remains strictly enforced on task run
      const repoReject = await runCli([
        "task",
        "run",
        "--repo",
        ".",
        "--evidence-dir",
        evidenceDir,
        "--state-db",
        dbPath,
        "--json",
      ]);
      assert.equal(repoReject.exitCode, 1);
      const repoRejectJson = JSON.parse(repoReject.stdout) as { report: { failureCode: string } };
      assert.equal(repoRejectJson.report.failureCode, "real_repo_rejected");

      // 4. Secret redaction in SQLite persisted records
      const syntheticSecret = ["sk", "ant", "V02A_SQLITE_SECRET_9876543210"].join("-");
      const secretDbPath = path.join(tmpDir, "secret.sqlite");
      const secretStore = new SqliteStateStore({ dbPath: secretDbPath, extraSecrets: [syntheticSecret] });
      try {
        const orch = new TaskOrchestrator(secretStore, evidenceDir);
        orch.createTask({
          taskId: "task-secret",
          rawRequirement: `Do not leak ${syntheticSecret}`,
          configSnapshot: { note: `token=${syntheticSecret}` },
          evidenceDir,
        });
      } finally {
        secretStore.close();
      }
      const rawDbBytes = await readFile(secretDbPath, "utf8");
      assert.equal(rawDbBytes.includes(syntheticSecret), false, "SQLite file must never persist unredacted secrets");

      // 5. CLI task demo --json succeeds end-to-end
      const demoCli = await runCli([
        "task",
        "demo",
        "--evidence-dir",
        path.join(tmpDir, "cli-demo-runs"),
        "--json",
      ]);
      assert.equal(demoCli.exitCode, 0, demoCli.stderr);
      const demoJson = JSON.parse(demoCli.stdout) as {
        phase3ResumedCompletion: { taskStatus: string; deliveryEligible: boolean };
      };
      assert.equal(demoJson.phase3ResumedCompletion.taskStatus, "ready_for_delivery");
      assert.equal(demoJson.phase3ResumedCompletion.deliveryEligible, true);

      // 6. Historical sanitized v0.1 example report remains readable unchanged
      const exampleCollabPath = path.join(REPO_ROOT, "docs", "examples", "v01c2-sanitized-collab-report.example.json");
      const reportCli = await runCli(["report", exampleCollabPath, "--json"]);
      assert.equal(reportCli.exitCode, 0, reportCli.stderr);
      const parsedExample = JSON.parse(reportCli.stdout) as { schemaVersion: string; collabId: string };
      assert.equal(parsedExample.schemaVersion, "v01-c.2");

      // 7. Existing runPersistentCollabTaskForTest with developer failure stops cleanly and persists failed state
      const failRes = await runPersistentCollabTaskForTest({
        designerProfile: createDefaultMockRoleProfile("designer"),
        developerProfile: createDefaultMockRoleProfile("developer"),
        reviewerProfile: createDefaultMockRoleProfile("reviewer"),
        developerMockScenario: "wrong_implementation",
        independencePolicy: "independent_session",
        evidenceBaseDir: path.join(tmpDir, "fail-runs"),
        stateDbPath: path.join(tmpDir, "fail.sqlite"),
      });
      assert.ok(failRes.report !== null);
      assert.equal(failRes.report.status, "failed");
      assert.equal(failRes.report.failureCode, "assertion_failed");
      assert.equal(failRes.report.roles.reviewer.executed, false);
      assert.equal(failRes.detail?.task.status, "failed");
    });
  });

  it("A3 & A6 extended: binds verification dispatch uniqueness to (candidateDigest, verificationPlanVersion) and persists Fake CLI model/usage telemetry", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceDir = path.join(tmpDir, "runs");
      const dbPath = path.join(tmpDir, "verify-bind.sqlite");
      const devRepA = await writeEvidenceArtifact(evidenceDir, "bind/devA.json", JSON.stringify({ cand: "A" }));
      const diffA = await writeEvidenceArtifact(evidenceDir, "bind/diffA.diff", "diff A\n");
      const devRepB = await writeEvidenceArtifact(evidenceDir, "bind/devB.json", JSON.stringify({ cand: "B" }));
      const diffB = await writeEvidenceArtifact(evidenceDir, "bind/diffB.diff", "diff B\n");
      const planEv = await writeEvidenceArtifact(evidenceDir, "bind/plan-v1.json", JSON.stringify({ plan: "plan-v1" }));
      const verRepA = await writeEvidenceArtifact(evidenceDir, "bind/verifyA.json", JSON.stringify({ passed: true }));

      const store = new SqliteStateStore({ dbPath });
      try {
        const orch = new TaskOrchestrator(store, evidenceDir);
        const created = orch.createTask({
          workflowMode: "fan_in_verify",
          rawRequirement: "Verify uniqueness binding",
          configSnapshot: { mode: "test" },
          evidenceDir,
          initialFrozenRequirement: {
            frozenRequirementSummary: "Frozen R1",
            acceptanceCriteria: SAMPLE_CRITERIA,
          },
        });
        const tid = created.task.taskId;
        const devNode1 = created.initialNodes.find((n) => n.nodeType === "develop")!;
        const tpNode = created.initialNodes.find((n) => n.nodeType === "test_plan")!;

        // Complete test_plan with plan-v1
        const tpStart = orch.startNodeAttempt({
          taskId: tid,
          nodeId: tpNode.nodeId,
          executorKind: "mock",
          executionMode: "programmatic",
        });
        assert.equal(tpStart.started, true);
        const tpComp = orch.submitAttemptCompletion({
          eventId: "evt-bind-tp",
          taskId: tid,
          requirementVersion: 1,
          nodeId: tpNode.nodeId,
          round: 1,
          attemptId: tpStart.attempt.attemptId,
          attemptNo: 1,
          leaseToken: tpStart.attempt.leaseToken,
          outcome: "completed",
          testPlan: { verificationPlanVersion: "plan-v1" },
          evidences: [
            {
              evidenceType: "test_plan",
              filePath: planEv.filePath,
              contentSha256: planEv.sha256,
              verificationPlanVersion: "plan-v1",
            },
          ],
        });
        assert.equal(tpComp.accepted, true);

        // Complete develop Round 1 -> Candidate A -> dispatches verify(candA, plan-v1)
        const dev1Start = orch.startNodeAttempt({
          taskId: tid,
          nodeId: devNode1.nodeId,
          executorKind: "claude_code_cli",
          executionMode: "fake_cli",
        });
        assert.equal(dev1Start.started, true);
        const digestA = computeCandidateDigest({
          developerRunId: "run-bind-a",
          allowedPaths: ["src/tags.mjs"],
          diffText: "diff A\n",
          requirementSummary: "Frozen R1",
          acceptanceCriteria: SAMPLE_CRITERIA,
        });
        const dev1Comp = orch.submitAttemptCompletion({
          eventId: "evt-bind-dev1",
          taskId: tid,
          requirementVersion: 1,
          nodeId: devNode1.nodeId,
          round: 1,
          attemptId: dev1Start.attempt.attemptId,
          attemptNo: 1,
          leaseToken: dev1Start.attempt.leaseToken,
          outcome: "completed",
          telemetry: {
            cliVersion: "2.1.351",
            requestedModel: "gemini-test-model",
            returnedModel: "gemini-test-model",
            verifiedUpstreamModel: null,
            modelVerificationStatus: "simulated_unverified",
            usageSource: "simulated_fake_cli",
            billingMode: "gateway_billed",
            cliLaunchCount: 1,
            totalTokens: 1234,
            costUsd: null,
            exitConfirmed: true,
            artifactRefs: { reportPath: devRepA.filePath, diffPath: diffA.filePath },
          },
          sealedCandidate: {
            candidateId: "cand-bind-A",
            sourceRunId: "run-bind-a",
            diffSha256: diffA.sha256,
            snapshotSha256: computeBufferSha256("snap-bind-A"),
            candidateDigest: digestA,
            changedFiles: ["src/tags.mjs"],
            diffPath: diffA.filePath,
            reportPath: devRepA.filePath,
          },
          evidences: [
            { evidenceType: "developer_report", filePath: devRepA.filePath, contentSha256: devRepA.sha256 },
            { evidenceType: "candidate_diff", filePath: diffA.filePath, contentSha256: diffA.sha256 },
          ],
        });
        assert.equal(dev1Comp.accepted, true);
        assert.equal(dev1Comp.createdNextNodeIds.length, 1);
        const verifyNodeA = store.getNode(dev1Comp.createdNextNodeIds[0]!)!;
        assert.equal(verifyNodeA.nodeType, "verify");
        assert.equal(verifyNodeA.candidateDigest, digestA);
        assert.equal(verifyNodeA.verificationPlanVersion, "plan-v1");

        // Verify persisted Fake CLI telemetry on attempt
        const savedAttempt = store.getAttempt(dev1Start.attempt.attemptId)!;
        assert.equal(savedAttempt.executionMode, "fake_cli");
        assert.equal(savedAttempt.modelVerificationStatus, "simulated_unverified");
        assert.equal(savedAttempt.usageSource, "simulated_fake_cli");
        assert.equal(savedAttempt.totalTokens, 1234);
        assert.equal(savedAttempt.costUsd, null);

        // Mismatched verificationPlanVersion on verify completion is rejected
        const vStart = orch.startNodeAttempt({
          taskId: tid,
          nodeId: verifyNodeA.nodeId,
          executorKind: "verifier",
          executionMode: "programmatic",
        });
        assert.equal(vStart.started, true);
        const wrongPlanComp = orch.submitAttemptCompletion({
          eventId: "evt-bind-verify-wrong-plan",
          taskId: tid,
          requirementVersion: 1,
          nodeId: verifyNodeA.nodeId,
          round: 1,
          attemptId: vStart.attempt.attemptId,
          attemptNo: 1,
          leaseToken: vStart.attempt.leaseToken,
          outcome: "completed",
          verificationOutcome: {
            candidateId: "cand-bind-A",
            candidateDigest: digestA,
            verificationPlanVersion: "plan-v2-wrong",
            passed: true,
          },
          evidences: [
            {
              evidenceType: "verification_report",
              filePath: verRepA.filePath,
              contentSha256: verRepA.sha256,
              verificationPlanVersion: "plan-v2-wrong",
            },
          ],
        });
        assert.equal(wrongPlanComp.accepted, false);
        assert.equal(wrongPlanComp.failureCode, "evidence_version_mismatch");

        // Round 2 with DIFFERENT candidate content (Candidate B) creates a distinct verify node
        const r2 = orch.dispatchNextDevelopRound({
          taskId: tid,
          reason: "New candidate B",
          previousCandidateId: "cand-bind-A",
        });
        const dev2Start = orch.startNodeAttempt({
          taskId: tid,
          nodeId: r2.developNode.nodeId,
          executorKind: "claude_code_cli",
          executionMode: "fake_cli",
        });
        assert.equal(dev2Start.started, true);
        const digestB = computeCandidateDigest({
          developerRunId: "run-bind-b",
          allowedPaths: ["src/tags.mjs"],
          diffText: "diff B\n",
          requirementSummary: "Frozen R1",
          acceptanceCriteria: SAMPLE_CRITERIA,
        });
        const dev2Comp = orch.submitAttemptCompletion({
          eventId: "evt-bind-dev2",
          taskId: tid,
          requirementVersion: 1,
          nodeId: r2.developNode.nodeId,
          round: 2,
          attemptId: dev2Start.attempt.attemptId,
          attemptNo: 1,
          leaseToken: dev2Start.attempt.leaseToken,
          outcome: "completed",
          telemetry: { exitConfirmed: true },
          sealedCandidate: {
            candidateId: "cand-bind-B",
            sourceRunId: "run-bind-b",
            diffSha256: diffB.sha256,
            snapshotSha256: computeBufferSha256("snap-bind-B"),
            candidateDigest: digestB,
            changedFiles: ["src/tags.mjs"],
            diffPath: diffB.filePath,
            reportPath: devRepB.filePath,
          },
          evidences: [
            { evidenceType: "developer_report", filePath: devRepB.filePath, contentSha256: devRepB.sha256 },
            { evidenceType: "candidate_diff", filePath: diffB.filePath, contentSha256: diffB.sha256 },
          ],
        });
        assert.equal(dev2Comp.accepted, true);
        assert.equal(dev2Comp.createdNextNodeIds.length, 1);
        const verifyNodes = store.listNodes(tid).filter((n) => n.nodeType === "verify");
        assert.equal(verifyNodes.length, 2);
        assert.notEqual(verifyNodes[0]?.dispatchDedupKey, verifyNodes[1]?.dispatchDedupKey);
      } finally {
        store.close();
      }
    });
  });
});
