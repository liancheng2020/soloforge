import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { toRelativeEvidencePath } from "../src/security/redaction.js";
import { SqliteStateStore } from "../src/storage/stateStore.js";
import {
  DELIVERY_FIXTURE_ALLOWED_PATHS,
  DELIVERY_FIXTURE_PROTECTED_PATHS,
  V02B_DEFAULT_RAW_REQUIREMENT,
  V02B_FROZEN_ACCEPTANCE_CRITERIA,
  V02B_FROZEN_REQUIREMENT_SUMMARY,
} from "../src/orchestration/sealedPlan/fixture.js";
import type { V02BDesignReport } from "../src/orchestration/sealedPlan/runner.js";
import { V02COrchestrator } from "../src/orchestration/fourRole/orchestrator.js";

const [dbPath, evidenceDir, taskId, workspaceKey, nodeId, startAtMsRaw] = process.argv.slice(2);
if (!dbPath || !evidenceDir || !taskId || !workspaceKey || !nodeId || !startAtMsRaw) {
  console.error("Missing required arguments");
  process.exit(2);
}

const startAtMs = Number(startAtMsRaw);
const delay = Math.max(0, startAtMs - Date.now());
setTimeout(() => {
  const store = new SqliteStateStore({ dbPath });
  try {
    const orchestrator = new V02COrchestrator(store, evidenceDir, {
      executorBudgetCapability: {
        hardCapEnforced: true,
        verified: true,
        source: "test_metered_executor",
        executorKind: "mock",
      },
    });
    const lease = orchestrator.acquireWorkspaceLease({ workspaceKey, taskId });
    if (!lease.acquired || lease.lease === null) {
      process.stdout.write(JSON.stringify({ started: false, attemptId: null, failureCode: "writer_lease_busy" }));
      return;
    }
    const leaseToken = lease.lease.leaseToken;
    try {
      const res = orchestrator.startAttempt({
        taskId,
        nodeId,
        executorKind: "mock",
        executionMode: "mock",
        workspaceLeaseToken: leaseToken,
        requestedModel: "gpt-5.4",
      });
      if (!res.started) {
        process.stdout.write(JSON.stringify({ started: false, attemptId: null, failureCode: res.failureCode }));
        return;
      }
      const holdUntil = Date.now() + 120;
      while (Date.now() < holdUntil) {
        // Hold live lease & running reservation briefly so sibling process genuinely contends.
      }
      const designId = `v02c-design-${res.attempt.attemptId}`;
      const dirAbs = path.join(evidenceDir, designId);
      mkdirSync(dirAbs, { recursive: true });
      const reportRel = toRelativeEvidencePath(designId, "report.json");
      const designReport: V02BDesignReport = {
        schemaVersion: "v02b-design-report.1",
        executionMode: "mock",
        simulated: true,
        role: "designer",
        designerSessionId: `sess-designer-${res.attempt.attemptId}`,
        designId,
        taskId,
        requirementVersion: res.node.requirementVersion,
        createdAt: new Date().toISOString(),
        status: "passed",
        designReadiness: "ready",
        baselineRef: res.task.baselineRef,
        rawRequirement: V02B_DEFAULT_RAW_REQUIREMENT,
        requirementSummary: V02B_FROZEN_REQUIREMENT_SUMMARY,
        acceptanceCriteria: V02B_FROZEN_ACCEPTANCE_CRITERIA,
        allowedPaths: DELIVERY_FIXTURE_ALLOWED_PATHS,
        protectedPaths: DELIVERY_FIXTURE_PROTECTED_PATHS,
        isolationProof: { readOnly: true, modifiedBusinessCode: false },
      };
      const designJson = `${JSON.stringify(designReport, null, 2)}\n`;
      writeFileSync(path.join(dirAbs, "report.json"), designJson, "utf8");
      const sha = createHash("sha256").update(designJson, "utf8").digest("hex");
      orchestrator.commitDesign({
        node: res.node,
        attempt: res.attempt,
        elapsedMs: 500,
        frozenRequirementSummary: V02B_FROZEN_REQUIREMENT_SUMMARY,
        acceptanceCriteria: V02B_FROZEN_ACCEPTANCE_CRITERIA,
        sourceDesignId: designId,
        evidence: {
          evidenceType: "design_report",
          filePath: reportRel,
          contentSha256: sha,
          requirementVersion: res.node.requirementVersion,
          summary: { designId, criteriaCount: V02B_FROZEN_ACCEPTANCE_CRITERIA.length, requirementVersion: res.node.requirementVersion },
        },
        resultSummary: "Design committed cleanly under real concurrency.",
        telemetry: {
          cliLaunchCount: 1,
          modelApiRequests: 2,
          totalTokens: 1_000,
          usageSource: "cli_reported",
          billingMode: "api_pay_as_you_go",
          costSource: "verified_actual",
          costUsd: 0.18,
        },
      });
      process.stdout.write(JSON.stringify({ started: true, attemptId: res.attempt.attemptId, failureCode: null }));
    } finally {
      orchestrator.releaseWorkspaceLease(workspaceKey, leaseToken, taskId);
    }
  } catch (error: unknown) {
    process.stdout.write(JSON.stringify({
      started: false,
      attemptId: null,
      failureCode: error instanceof Error ? error.message : String(error),
    }));
  } finally {
    store.close();
  }
}, delay);
