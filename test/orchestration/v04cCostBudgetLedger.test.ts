import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { V02C_LIMIT_DEFAULTS } from "../../shared/contracts/budget.js";
import { getDecisionNotificationByDecision } from "../../src/notifications/index.js";
import { toRelativeEvidencePath } from "../../src/security/redaction.js";
import { RoleConfigService, type ProjectConfigurationContext } from "../../src/config/roleConfigService.js";
import { RoleConfigStore } from "../../src/config/roleConfigStore.js";
import type { ConnectionView, RoleConfig } from "../../src/config/roleConfigTypes.js";
import { SqliteStateStore } from "../../src/storage/stateStore.js";
import { auditV02Identity } from "../../src/roles/identityAudit.js";
import {
  DELIVERY_FIXTURE_ALLOWED_PATHS, DELIVERY_FIXTURE_PROTECTED_PATHS, V02B_DEFAULT_RAW_REQUIREMENT,
  V02B_FROZEN_ACCEPTANCE_CRITERIA, V02B_FROZEN_REQUIREMENT_SUMMARY,
} from "../../src/orchestration/sealedPlan/fixture.js";
import type { V02BDesignReport } from "../../src/orchestration/sealedPlan/runner.js";
import { generateSealedIndependentTestPlan } from "../../src/verification/planVerifier.js";
import { V02COrchestrator } from "../../src/orchestration/fourRole/orchestrator.js";
import { resolveV02CBudgetPolicy, summarizeV02CUsage } from "../../src/orchestration/fourRole/policies.js";
import { isV02CFourRoleReport, readV02CReport } from "../../src/orchestration/fourRole/report.js";
import { resumeV02CFourRoleTask, runV02CFourRoleTask } from "../../src/orchestration/fourRole/runner.js";
import type { ExecutorBudgetCapability } from "../../src/orchestration/fourRole/types.js";
import { ProjectService, WorkbenchStore } from "../../src/workbench/server.js";
import { WorkbenchReviewService } from "../../src/workbench/reviewService.js";
import { WorkbenchTaskError, WorkbenchTaskService } from "../../src/workbench/taskService.js";
import { connectionFactory, git } from "../helpers/workbenchFixture.js";

const connectionPayload = connectionFactory("V04C_TEST", "V04C Offline Gateway");

const TRUSTED_TEST_METERED_CAPABILITY: ExecutorBudgetCapability = {
  hardCapEnforced: true,
  verified: true,
  source: "test_metered_executor",
  executorKind: "mock",
};

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function makeVirtualClock(initialMs = Date.parse("2026-12-28T00:00:00.000Z")) {
  let currentMs = initialMs;
  return {
    now: () => currentMs,
    advance: (ms: number) => {
      currentMs += ms;
    },
    set: (ms: number) => {
      currentMs = ms;
    },
  };
}

async function createTempGitRepo(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "v04c-test@example.invalid");
  git(dir, "config", "user.name", "V04C Test");
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "v04c-fixture", scripts: { test: "node --test" } }));
  git(dir, "add", ".");
  git(dir, "commit", "-m", "initial");
  return dir;
}

async function setupWorkbenchServices(dbPath: string, evidenceDir: string, repoDir: string, clockNow: () => number) {
  const workbenchStore = new WorkbenchStore(dbPath);
  let roleStore: RoleConfigStore | null = null;
  let stateStore: SqliteStateStore | null = null;
  let taskService: WorkbenchTaskService | null = null;
  try {
    const projectService = new ProjectService(workbenchStore);
    const project = await projectService.create({ path: repoDir, name: "V04C Repo" });
    roleStore = new RoleConfigStore(dbPath);
    const roleConfigService = new RoleConfigService(roleStore, {
      getProject: (id): ProjectConfigurationContext | null => {
        const item = workbenchStore.get(id);
        return item === null ? null : { id: item.id, name: item.name, hardLimits: item.hardLimits };
      },
      listProjects: () => workbenchStore.list().map((item) => ({ id: item.id, name: item.name })),
    });
    // Each role toolKind strictly matches its connection protocol (codex_cli -> openai_responses_compatible, claude_code_cli -> anthropic_messages_compatible).
    const designer = roleConfigService.createConnection(connectionPayload("V04C Designer", "openai"));
    const developer = roleConfigService.createConnection(connectionPayload("V04C Developer", "gateway"));
    const tester = roleConfigService.createConnection(connectionPayload("V04C Tester", "deepseek"));
    const reviewer = roleConfigService.createConnection(connectionPayload("V04C Reviewer", "openai"));
    const makeRole = (
      toolKind: RoleConfig["toolKind"],
      conn: ConnectionView,
      requestedModel: string,
      family: string,
      permissionMode: RoleConfig["permissionMode"],
      allowedTools: string[],
    ): RoleConfig => ({
      toolKind,
      connectionId: conn.id,
      connectionVersion: conn.configVersion,
      requestedModel,
      expectedModelFamily: family,
      strictModelVerification: true,
      timeoutMs: 60_000,
      maxLaunches: 4,
      permissionMode,
      allowedTools,
    });
    const template = roleConfigService.createTemplate({
      name: "V04C Standard Offline Template",
      independencePolicy: "independent_session",
      roles: {
        designer: makeRole("codex_cli", designer, "gpt-5.4", "gpt", "plan", ["Read"]),
        developer: makeRole("claude_code_cli", developer, "claude-sonnet-4-6", "claude", "acceptEdits", ["Read", "Edit"]),
        tester: makeRole("codex_cli", tester, "deepseek-reasoner", "deepseek", "plan", ["Read"]),
        reviewer: makeRole("codex_cli", reviewer, "gpt-5.4", "gpt", "plan", ["Read"]),
      },
    });
    roleConfigService.saveProjectBinding(project.id, { templateId: template.id, templateVersion: template.configVersion });
    stateStore = new SqliteStateStore({ dbPath });
    taskService = new WorkbenchTaskService({
      store: workbenchStore,
      roleConfigService,
      stateStore,
      stateDbPath: dbPath,
      evidenceBaseDir: evidenceDir,
      inspectProject: (projectPath) => projectService.inspect(projectPath),
      now: clockNow,
    });
    const reviewService = new WorkbenchReviewService({ stateStore, taskService });
    return { workbenchStore, projectService, project, roleStore, roleConfigService, stateStore, taskService, reviewService };
  } catch (error) {
    if (taskService !== null) await taskService.close().catch(() => undefined);
    if (stateStore !== null && !stateStore.isClosed()) stateStore.close();
    if (roleStore !== null) roleStore.close();
    workbenchStore.close();
    throw error;
  }
}

async function commitLegalDesign(
  orch: V02COrchestrator,
  evidenceDir: string,
  started: Extract<ReturnType<V02COrchestrator["startAttempt"]>, { readonly started: true }>,
  telemetry: NonNullable<Parameters<V02COrchestrator["commitDesign"]>[0]["telemetry"]>,
  elapsedMs = 300,
): Promise<void> {
  const designId = `v02c-design-${started.attempt.attemptId}`;
  const dirAbs = path.join(evidenceDir, designId);
  await mkdir(dirAbs, { recursive: true });
  const reportRel = toRelativeEvidencePath(designId, "report.json");
  const designReport: V02BDesignReport = {
    schemaVersion: "v02b-design-report.1",
    executionMode: "mock",
    simulated: true,
    role: "designer",
    designerSessionId: `sess-designer-${started.attempt.attemptId}`,
    designId,
    taskId: started.task.taskId,
    requirementVersion: started.node.requirementVersion,
    createdAt: new Date().toISOString(),
    status: "passed",
    designReadiness: "ready",
    baselineRef: started.task.baselineRef,
    rawRequirement: V02B_DEFAULT_RAW_REQUIREMENT,
    requirementSummary: V02B_FROZEN_REQUIREMENT_SUMMARY,
    acceptanceCriteria: V02B_FROZEN_ACCEPTANCE_CRITERIA,
    allowedPaths: DELIVERY_FIXTURE_ALLOWED_PATHS,
    protectedPaths: DELIVERY_FIXTURE_PROTECTED_PATHS,
    isolationProof: { readOnly: true, modifiedBusinessCode: false },
  };
  const designJson = `${JSON.stringify(designReport, null, 2)}\n`;
  await writeFile(path.join(dirAbs, "report.json"), designJson, "utf8");
  orch.commitDesign({
    node: started.node,
    attempt: started.attempt,
    elapsedMs,
    frozenRequirementSummary: V02B_FROZEN_REQUIREMENT_SUMMARY,
    acceptanceCriteria: V02B_FROZEN_ACCEPTANCE_CRITERIA,
    sourceDesignId: designId,
    evidence: {
      evidenceType: "design_report",
      filePath: reportRel,
      contentSha256: sha256(designJson),
      requirementVersion: started.node.requirementVersion,
      summary: { designId, criteriaCount: V02B_FROZEN_ACCEPTANCE_CRITERIA.length, requirementVersion: started.node.requirementVersion },
    },
    resultSummary: "Legal design committed.",
    telemetry,
  });
}

async function commitLegalTestPlan(
  orch: V02COrchestrator,
  evidenceDir: string,
  started: Extract<ReturnType<V02COrchestrator["startAttempt"]>, { readonly started: true }>,
  telemetry: NonNullable<Parameters<V02COrchestrator["commitTestPlan"]>[0]["telemetry"]>,
  elapsedMs = 300,
): Promise<void> {
  const req = orch.store.getRequirementVersion(started.task.taskId, started.node.requirementVersion);
  assert.ok(req !== null && req.requirementDigest !== null);
  const sealed = await generateSealedIndependentTestPlan({
    taskId: started.task.taskId,
    requirement: req,
    baselineRef: started.task.baselineRef,
    evidenceBaseDir: evidenceDir,
    planDirName: `v02c-plan-${started.attempt.attemptId}`,
    testerSessionId: `sess-tester-${started.attempt.attemptId}`,
    planRevision: 1,
    changeReason: "Initial sealed independent test plan.",
    supplementalCases: [],
  });
  orch.commitTestPlan({
    node: started.node,
    attempt: started.attempt,
    elapsedMs,
    plan: sealed.plan,
    planRelPath: sealed.planRelPath,
    planSha256: sealed.planSha256,
    casesRelPath: sealed.casesRelPath,
    casesSha256: sealed.plan.casesSha256,
    revision: 1,
    previousPlanVersion: null,
    changeReason: "Initial sealed independent test plan.",
    resultSummary: "Legal test plan committed.",
    telemetry,
  });
}

function spawnConcurrentReserveWorker(args: readonly string[]): Promise<{ readonly exitCode: number | null; readonly stdout: string; readonly stderr: string }> {
  const workerScript = path.resolve(process.cwd(), "dist", "test", "v04cConcurrentReserveWorker.js");
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [workerScript, ...args], {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", reject);
    child.once("exit", (exitCode) => resolve({ exitCode, stdout, stderr }));
  });
}

describe("V04-C Cost & Budget Management", () => {
  it("rolls back final review and blocks delivery when its reservation disappears, closes or changes in flight", async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04c-settle-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    for (const [name, sql] of Object.entries({
      missing: "DELETE FROM v02c_usage_ledger WHERE attempt_id = ?",
      closed: "UPDATE v02c_usage_ledger SET settlement_status = 'released', finished_at = started_at WHERE attempt_id = ?",
      rebound: "UPDATE v02c_usage_ledger SET reserved_cost_usd = 0.01 WHERE attempt_id = ?",
      consent: "UPDATE v02c_task_policies SET count_time_accepted = 0 WHERE task_id = ?",
      starts: "UPDATE v02c_task_policies SET max_role_starts = 2 WHERE task_id = ?",
      duration: "UPDATE v02c_task_policies SET max_task_ms = 1 WHERE task_id = ?",
      hardCap: "UPDATE v02c_task_policies SET hard_cap_enforced = 1 WHERE task_id = ?",
      amount: "UPDATE v02c_task_policies SET max_budget_usd = 0.5 WHERE task_id = ?",
    })) {
      const stateDbPath = path.join(dir, name + ".sqlite");
      const result = await runV02CFourRoleTask({
        stateDbPath, evidenceBaseDir: path.join(dir, name), workspaceKey: name, scenario: "normal",
        budgetPolicy: { countAndTimeLimitsAccepted: true, maxBudgetUsd: 1, estimatedAttemptCostUsd: 0.1 },
        faults: { stageTelemetry: Object.fromEntries(["design", "test_plan", "develop", "review"].map(stage =>
          [stage, { costSource: "verified_actual", settledCostUsd: 0.1 }])) },
        testHooks: {
          onStageStarted({ nodeType, attemptId, taskId }) {
            if (nodeType !== "review") return;
            const db = new DatabaseSync(stateDbPath);
            try { assert.equal(db.prepare(sql).run(sql.includes("task_id") ? taskId : attemptId).changes, 1); }
            finally { db.close(); }
          },
        },
      });
      assert.equal(result.report?.failureCode, "budget_ledger_mismatch", name);
      assert.equal(result.report.status, "blocked");
      assert.equal(result.report.deliveryEligible, false);
      assert.ok(result.report.candidates.every(candidate => !candidate.authorization.authorized));
      const store = new SqliteStateStore({ dbPath: stateDbPath, readOnly: true });
      try {
        assert.equal(store.getTask(result.taskId)?.status, "needs_inspection");
        assert.equal(store.listAttempts(result.taskId).find(a => a.role === "reviewer")?.status, "running");
        assert.ok(!store.listEvidences(result.taskId).some(e => e.evidenceType === "review_report"));
      } finally { store.close(); }
    }
  });

  it("preserves unreadable ledger rows for inspection without exposing raw values or inventing a balance", async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04c-corrupt-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    for (const [column, value] of Object.entries({
      cost_source: "private-invalid-value", settlement_status: null, usage_source: "private-invalid-value",
      billing_mode: "private-invalid-value", unknown_cost: 8, safe_retry: -1, reserved_cost_usd: -1,
      model_api_requests: 9223372036854775807n, total_tokens: -1,
    })) {
      const stateDbPath = path.join(dir, column + ".sqlite");
      const evidenceBaseDir = path.join(dir, column);
      const result = await runV02CFourRoleTask({
        stateDbPath, evidenceBaseDir, scenario: "normal",
        testHooks: { onStageStarted({ nodeType, attemptId }) {
          if (nodeType !== "review") return;
          const db = new DatabaseSync(stateDbPath);
          try { db.prepare("UPDATE v02c_usage_ledger SET " + column + " = ? WHERE attempt_id = ?").run(value, attemptId); }
          finally { db.close(); }
        } },
      });
      assert.equal(result.report, null);
      assert.equal(result.detail?.task.status, "needs_inspection");
      assert.equal(result.detail.task.failureCode, "budget_ledger_mismatch");
      assert.doesNotMatch(JSON.stringify(result), /private-invalid-value/);
      const store = new SqliteStateStore({ dbPath: stateDbPath, readOnly: true });
      try {
        const orch = new V02COrchestrator(store, evidenceBaseDir);
        const inspection = orch.inspectRecovery(result.taskId, { readOnly: true });
        assert.equal(inspection.canResume, false);
        assert.ok(inspection.failureCodes.includes("budget_ledger_mismatch"));
        assert.doesNotMatch(JSON.stringify(inspection), /private-invalid-value/);
        assert.equal(orch.verifyCandidateAuthorization(result.taskId, result.detail.candidates.at(-1)!.candidateId).authorized, false);
      } finally { store.close(); }
      const again = await resumeV02CFourRoleTask({ stateDbPath, evidenceBaseDir, taskId: result.taskId });
      assert.equal(again.detail?.task.status, "needs_inspection");
      assert.equal(again.detail.attempts.length, result.detail.attempts.length);
      const db = new DatabaseSync(stateDbPath, { readOnly: true });
      try {
        assert.equal(db.prepare("SELECT 1 FROM v02c_usage_ledger WHERE role = 'reviewer' AND " + column + " IS ?").get(value)?.["1"], 1);
      } finally { db.close(); }
    }
  });

  it("blocks missing or malformed budget policies during settlement and after restart", async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04c-policy-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    for (const [name, sql] of Object.entries({
      missing: "DELETE FROM v02c_task_policies",
      mode: "UPDATE v02c_task_policies SET budget_mode = 'private-invalid-value'",
      money: "UPDATE v02c_task_policies SET max_budget_usd = 'private-invalid-value'",
      consent: "UPDATE v02c_task_policies SET count_time_accepted = 2",
    })) {
      const stateDbPath = path.join(dir, name + ".sqlite");
      const evidenceBaseDir = path.join(dir, name);
      const first = await runV02CFourRoleTask({ stateDbPath, evidenceBaseDir, scenario: "normal",
        testHooks: { onStageStarted({ nodeType }) {
          if (nodeType !== "review") return;
          const db = new DatabaseSync(stateDbPath);
          try { db.exec(sql); } finally { db.close(); }
        } },
      });
      const again = await resumeV02CFourRoleTask({ stateDbPath, evidenceBaseDir, taskId: first.taskId });
      for (const result of [first, again]) {
        assert.equal(result.detail?.task.status, "needs_inspection");
        assert.equal(result.report, null);
        assert.equal(result.detail.attempts.filter(a => a.role === "reviewer").length, 1);
        assert.ok(!result.detail.evidences.some(e => e.evidenceType === "review_report"));
        assert.doesNotMatch(JSON.stringify(result), /private-invalid-value/);
      }
    }
  });

  it("records per-role/attempt ledger telemetry with rework, separates CLI launches from API requests, validates report read/reuse & identity audit, and rejects tampered reports", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04c-ledger-"));
    const dbPath = path.join(tmp, "state.sqlite");
    const evidenceDir = path.join(tmp, "evidence");
    const clock = makeVirtualClock();
    try {
      // scenario: "normal" runs 1 developer rework round -> 5 role starts (design, test_plan, develop r1, develop r2, review) + 2 programmatic verifies.
      const run = await runV02CFourRoleTask({
        stateDbPath: dbPath,
        evidenceBaseDir: evidenceDir,
        workspaceKey: "v04c-partial-cost",
        scenario: "normal",
        clock,
        faults: {
          stageDurationsMs: { design: 1_200, test_plan: 800, develop: 2_500, verify: 400, review: 1_100 },
          stageTelemetry: {
            design: {
              requestedModel: "gpt-5.4",
              returnedModel: "gpt-5.4-2026-03",
              modelVerificationStatus: "simulated_unverified",
              cliLaunches: 1,
              modelApiRequests: 3,
              inputTokens: 1_200,
              outputTokens: 600,
              cacheReadTokens: 200,
              totalTokens: 1_800,
              usageSource: "cli_reported",
              billingMode: "api_pay_as_you_go",
              costSource: "verified_actual",
              settledCostUsd: 0.125,
            },
            test_plan: {
              requestedModel: "deepseek-reasoner",
              modelVerificationStatus: "unverified_gateway_echo",
              cliLaunches: 1,
              modelApiRequests: 2,
              inputTokens: null,
              outputTokens: null,
              totalTokens: null,
              usageSource: "subscription_quota",
              billingMode: "subscription_quota",
              costSource: "unknown",
              settledCostUsd: null,
            },
            develop: {
              requestedModel: "claude-sonnet-4-6",
              modelVerificationStatus: "simulated_unverified",
              cliLaunches: 1,
              modelApiRequests: 4,
              inputTokens: 2_100,
              outputTokens: 1_100,
              totalTokens: 3_200,
              usageSource: "cli_reported",
              billingMode: "api_pay_as_you_go",
              costSource: "cli_reported",
              settledCostUsd: 0.275,
            },
            review: {
              requestedModel: "gpt-5.4",
              modelVerificationStatus: "simulated_unverified",
              cliLaunches: 1,
              modelApiRequests: 2,
              inputTokens: 900,
              outputTokens: 400,
              totalTokens: 1_300,
              usageSource: "cli_reported",
              billingMode: "api_pay_as_you_go",
              costSource: "verified_actual",
              settledCostUsd: 0.1,
            },
          },
        },
      });
      assert.ok(run.report, "report must exist");
      assert.equal(run.report.status, "passed");
      const usage = run.report.usage;

      // Accurate rework statistics + CLI launches (5) vs API requests (3+2+4+4+2=15) vs programmatic verifications (2)
      assert.equal(usage.roleStarts, 5);
      assert.equal(usage.developerReworkRounds, 1);
      assert.equal(usage.cliLaunches, 5);
      assert.equal(usage.modelApiRequests, 15);
      assert.equal(usage.programmaticVerifications, 2);
      assert.equal(usage.elapsedExecutionMs, 8_900);

      // Partial-known cost MUST only be reported as a subtotal (0.125 + 0.275 + 0.275 + 0.1 = 0.775), NEVER as complete costUsd
      assert.equal(usage.costCompleteness, "partial");
      assert.equal(usage.costUsd, null, "partial known costs must never be reported as complete total costUsd");
      assert.equal(usage.knownCostSubtotalUsd, 0.775);
      assert.equal(usage.costBasis, "partial_subtotal");
      assert.equal(usage.costKnownAttemptCount, 4);
      assert.equal(usage.costUnknownAttemptCount, 1);
      assert.match(usage.costNote, /小计/);
      assert.match(usage.costNote, /不记为零/);

      // Partial-known tokens (1800 + 3200 + 3200 + 1300 = 9500) MUST never record unknown as 0
      assert.equal(usage.tokens.completeness, "partial");
      assert.equal(usage.tokens.totalTokens, null);
      assert.equal(usage.tokens.knownTotalTokensSubtotal, 9_500);
      assert.equal(usage.tokens.knownAttemptCount, 4);
      assert.equal(usage.tokens.unknownAttemptCount, 1);

      // Item 1: Report read validation, terminal report reuse on resume, and identity audit MUST all succeed!
      const reread = await readV02CReport(run.report.collabId, evidenceDir);
      assert.equal(reread.collabId, run.report.collabId);
      assert.equal(reread.usage.knownCostSubtotalUsd, 0.775);
      assert.equal(reread.usage.modelApiRequests, 15);

      const reused = await resumeV02CFourRoleTask({
        taskId: run.taskId,
        stateDbPath: dbPath,
        evidenceBaseDir: evidenceDir,
        workspaceKey: "v04c-partial-cost",
        clock,
      });
      assert.equal(reused.report?.collabId, run.report.collabId, "terminal resume must reuse valid V04-C report");
      assert.equal(reused.report?.status, "passed");

      const identityAudit = await auditV02Identity(run.report.collabId, evidenceDir, dbPath);
      assert.equal(identityAudit.collabId, run.report.collabId);
      assert.equal(identityAudit.executionMode, "mock");
      assert.equal(identityAudit.strictIdentityPassed, false);
      assert.ok(identityAudit.blockers.includes("simulated"));

      // Item 1: Historical pre-V04-C report compatibility (no V04-C extended fields)
      const rawReport = JSON.parse(await readFile(path.join(evidenceDir, run.report.reportPath), "utf8")) as Record<string, unknown>;
      const legacyReport = structuredClone(rawReport) as Record<string, unknown>;
      const legacyUsage = structuredClone(legacyReport["usage"] as Record<string, unknown>);
      for (const k of [
        "cliLaunches", "knownModelApiRequestsSubtotal", "modelApiRequestsCompleteness", "tokens",
        "knownCostSubtotalUsd", "costCompleteness", "costKnownAttemptCount", "costUnknownAttemptCount",
        "costSources", "monetary", "byRole", "entries", "roleLaunchLimits", "remainingRoleLaunches",
      ]) {
        delete legacyUsage[k];
      }
      legacyUsage["modelApiRequests"] = 0;
      legacyUsage["costUsd"] = null;
      legacyUsage["costBasis"] = "unknown";
      legacyReport["usage"] = legacyUsage;
      assert.equal(isV02CFourRoleReport(legacyReport), true, "historical pre-V04-C report must remain readable");

      // Item 1 negative tests: tampered historical & V04-C reports MUST be rejected!
      const badLegacyCost = structuredClone(legacyReport) as { usage: Record<string, unknown> };
      badLegacyCost.usage["costUsd"] = 0;
      assert.equal(isV02CFourRoleReport(badLegacyCost), false, "historical report with non-null costUsd must be rejected");

      const badLegacyApi = structuredClone(legacyReport) as { usage: Record<string, unknown> };
      badLegacyApi.usage["modelApiRequests"] = 5;
      assert.equal(isV02CFourRoleReport(badLegacyApi), false, "historical mock report with non-zero modelApiRequests must be rejected");

      const badSubtotal = structuredClone(rawReport) as { usage: Record<string, unknown> };
      badSubtotal.usage["knownCostSubtotalUsd"] = 0.999;
      assert.equal(isV02CFourRoleReport(badSubtotal), false, "tampered knownCostSubtotalUsd disagreeing with entries must be rejected");

      const badPartialAsTotal = structuredClone(rawReport) as { usage: Record<string, unknown> };
      badPartialAsTotal.usage["costUsd"] = 0.775;
      assert.equal(isV02CFourRoleReport(badPartialAsTotal), false, "partial subtotal forged as complete costUsd must be rejected");

      const badSources = structuredClone(rawReport) as { usage: Record<string, unknown> };
      badSources.usage["costSources"] = ["verified_actual"];
      assert.equal(isV02CFourRoleReport(badSources), false, "tampered costSources must be rejected");

      const badApiCount = structuredClone(rawReport) as { usage: Record<string, unknown> };
      badApiCount.usage["modelApiRequests"] = 99;
      assert.equal(isV02CFourRoleReport(badApiCount), false, "tampered modelApiRequests disagreeing with entries must be rejected");

      const badUntrustedEntry = structuredClone(rawReport) as { usage: { entries: Array<Record<string, unknown>> } };
      badUntrustedEntry.usage.entries[0]!["costSource"] = "legacy_unverified";
      assert.equal(isV02CFourRoleReport(badUntrustedEntry), false, "entry with settledCostUsd and untrusted costSource must be rejected");

      // Per-role breakdown accuracy
      const designerRole = usage.byRole.find((item) => item.role === "designer");
      const testerRole = usage.byRole.find((item) => item.role === "tester");
      const developerRole = usage.byRole.find((item) => item.role === "developer");
      const verifierRole = usage.byRole.find((item) => item.role === "verifier");
      assert.ok(designerRole && testerRole && developerRole && verifierRole);
      assert.equal(designerRole.cliLaunches, 1);
      assert.equal(designerRole.modelApiRequests, 3);
      assert.equal(designerRole.costUsd, 0.125);
      assert.equal(designerRole.costCompleteness, "complete");
      assert.equal(developerRole.roleStarts, 2);
      assert.equal(developerRole.cliLaunches, 2);
      assert.equal(developerRole.modelApiRequests, 8);
      assert.equal(developerRole.costUsd, 0.55);
      assert.equal(testerRole.totalTokens, null);
      assert.equal(testerRole.costUsd, null);
      assert.equal(testerRole.costCompleteness, "unknown");
      assert.equal(verifierRole.cliLaunches, 0);
      assert.equal(verifierRole.modelApiRequests, 0);
      assert.equal(verifierRole.elapsedExecutionMs, 800);

      // Persisted entries survive reopen
      const reopened = new SqliteStateStore({ dbPath, readOnly: true });
      let persistedEntries: ReturnType<SqliteStateStore["listV02CUsage"]>;
      try {
        persistedEntries = reopened.listV02CUsage(run.taskId);
        assert.equal(persistedEntries.length, 7);
        const testerEntry = persistedEntries.find((e) => e.role === "tester");
        assert.ok(testerEntry);
        assert.equal(testerEntry.totalTokens, null);
        assert.equal(testerEntry.settledCostUsd, null);
        assert.equal(testerEntry.unknownCost, true);
        assert.equal(testerEntry.settlementStatus, "settled");
      } finally {
        reopened.close();
      }

      // Complete cost aggregation when all billable role attempts report verifiable cost
      const completeSummary = summarizeV02CUsage(
        persistedEntries.map((entry) => ({
          ...entry,
          costSource: entry.category === "role_start" ? "verified_actual" : "not_applicable",
          settledCostUsd: entry.category === "role_start" ? (entry.settledCostUsd ?? 0.05) : null,
          unknownCost: entry.category !== "role_start",
          createdAt: entry.startedAt,
        })),
        usage.limits,
      );
      assert.equal(completeSummary.costCompleteness, "complete");
      assert.equal(completeSummary.costUsd, 0.825);
      assert.equal(completeSummary.costBasis, "verified_actual");

      // A previously approved candidate must also fail a fresh authorization after ledger drift.
      const db = new DatabaseSync(dbPath);
      try {
        assert.equal(db.prepare("UPDATE v02c_usage_ledger SET model_api_requests = 9999 WHERE role = 'tester'").run().changes, 1);
      } finally { db.close(); }
      const check = new SqliteStateStore({ dbPath, readOnly: true });
      try {
        assert.ok(run.report.finalCandidateId);
        const authorization = new V02COrchestrator(check, evidenceDir)
          .verifyCandidateAuthorization(run.taskId, run.report.finalCandidateId);
        assert.equal(authorization.authorized, false);
        assert.equal(authorization.failureCode, "budget_ledger_mismatch");
      } finally { check.close(); }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("enforces real multi-process concurrency, legal transitions, at-limit & over-limit monetary boundaries, idempotent settlement, and restart persistence", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04c-atomic-"));
    const dbPath = path.join(tmp, "state.sqlite");
    const evidenceDir = path.join(tmp, "evidence");
    const clock = makeVirtualClock();
    const store = new SqliteStateStore({ dbPath });
    try {
      const orch = new V02COrchestrator(store, evidenceDir, {
        now: clock.now,
        executorBudgetCapability: TRUSTED_TEST_METERED_CAPABILITY,
      });
      const budgetPolicy = {
        enforcementMode: "strict_monetary" as const,
        maxBudgetUsd: 0.5,
        estimatedAttemptCostUsd: 0.25,
        hardCapEnforced: true,
        countAndTimeLimitsAccepted: true,
      };
      const created = orch.createTask({
        taskId: "task-v04c-atomic-01",
        workspaceKey: "ws-v04c-atomic",
        baselineRef: "0".repeat(40),
        rawRequirement: V02B_DEFAULT_RAW_REQUIREMENT,
        configSnapshot: {
          workflowMode: "four_role_v02c",
          sourceMode: "mock",
          simulated: true,
          v02c: { limits: { ...V02C_LIMIT_DEFAULTS }, budgetPolicy },
        },
        evidenceDir,
        limits: { ...V02C_LIMIT_DEFAULTS },
        budgetPolicy,
      });
      const designNode = created.initialNodes[0]!;
      // Close parent store before spawning concurrent worker processes (or leave WAL concurrent; both work cleanly).
      const targetStartMs = Date.now() + 180;
      const [w1, w2] = await Promise.all([
        spawnConcurrentReserveWorker([dbPath, evidenceDir, created.task.taskId, "ws-v04c-atomic", designNode.nodeId, String(targetStartMs)]),
        spawnConcurrentReserveWorker([dbPath, evidenceDir, created.task.taskId, "ws-v04c-atomic", designNode.nodeId, String(targetStartMs)]),
      ]);
      assert.equal(w1.exitCode, 0, `worker1 failed: ${w1.stderr}`);
      assert.equal(w2.exitCode, 0, `worker2 failed: ${w2.stderr}`);
      const r1 = JSON.parse(w1.stdout) as { started: boolean; attemptId: string | null; failureCode: string | null };
      const r2 = JSON.parse(w2.stdout) as { started: boolean; attemptId: string | null; failureCode: string | null };
      const winners = [r1, r2].filter((r) => r.started);
      assert.equal(winners.length, 1, `Real multi-process race must allow exactly 1 winner, got: ${w1.stdout} | ${w2.stdout}`);
      const designAttemptId = winners[0]!.attemptId!;

      // After design settled at $0.18 -> $0.32 remaining, duplicate settlement is strictly idempotent.
      const usageAfterDesign = orch.getUsage(created.task.taskId);
      assert.equal(usageAfterDesign.entries.length, 1);
      assert.equal(usageAfterDesign.monetary.settledKnownCostUsd, 0.18);
      assert.equal(usageAfterDesign.monetary.reservedCostUsd, 0);
      assert.equal(usageAfterDesign.monetary.remainingBudgetUsd, 0.32);

      const dupSettle = store.settleV02CUsage({
        attemptId: designAttemptId,
        elapsedMs: 9_999,
        finishedAt: new Date(clock.now() + 1_000).toISOString(),
        costSource: "verified_actual",
        settledCostUsd: 0.99,
      });
      assert.equal(dupSettle.settled, false);
      assert.equal(dupSettle.idempotent, false);
      const first = usageAfterDesign.entries[0]!;
      assert.ok(first.finishedAt);
      const replay = store.settleV02CUsage({
        attemptId: designAttemptId, elapsedMs: first.elapsedMs, finishedAt: first.finishedAt,
        costSource: "verified_actual", settledCostUsd: first.settledCostUsd,
      });
      assert.equal(replay.settled, false);
      assert.equal(replay.idempotent, true);
      assert.equal(dupSettle.entry?.settledCostUsd, 0.18);
      assert.equal(dupSettle.entry?.elapsedMs, 500);

      // Development becomes ready only after the sealed plan is committed.
      const nodes = store.listNodes(created.task.taskId);
      const testPlanNode = nodes.find((n) => n.nodeType === "test_plan")!;
      assert.equal(testPlanNode.status, "ready");

      const lease = orch.acquireWorkspaceLease({ workspaceKey: "ws-v04c-atomic", taskId: created.task.taskId });
      assert.ok(lease.acquired && lease.lease !== null);
      const leaseToken = lease.lease.leaseToken;

      // Exact AT-LIMIT monetary reservation test: $0.18 settled + $0.32 reserve === $0.50 cap -> ALLOWED!
      const atLimitStart = orch.startAttempt({
        taskId: created.task.taskId,
        nodeId: testPlanNode.nodeId,
        executorKind: "mock",
        executionMode: "mock",
        workspaceLeaseToken: leaseToken,
        estimatedReserveCostUsd: 0.32,
      });
      assert.equal(atLimitStart.started, true, "exact at-limit reservation ($0.18 + $0.32 === $0.50) must be allowed");
      assert.equal(orch.getUsage(created.task.taskId).monetary.remainingBudgetUsd, 0);

      // Settle test_plan at $0.26 -> total committed = $0.44, remaining = $0.06.
      await commitLegalTestPlan(orch, evidenceDir, atLimitStart, {
        cliLaunchCount: 1,
        modelApiRequests: 2,
        totalTokens: 900,
        usageSource: "cli_reported",
        billingMode: "api_pay_as_you_go",
        costSource: "verified_actual",
        costUsd: 0.26,
      });
      assert.equal(orch.getUsage(created.task.taskId).monetary.remainingBudgetUsd, 0.06);

      const developNode = store.listNodes(created.task.taskId).find((n) => n.nodeType === "develop");
      assert.ok(developNode);
      assert.equal(developNode.status, "ready");

      // Simulate real restart (close store, reopen from disk) -> OVER-LIMIT reservation ($0.44 + $0.25 > $0.50) DENIED!
      orch.releaseWorkspaceLease("ws-v04c-atomic", leaseToken, created.task.taskId);
      store.close();

      const restartedStore = new SqliteStateStore({ dbPath });
      try {
        const restartedOrch = new V02COrchestrator(restartedStore, evidenceDir, {
          now: clock.now,
          executorBudgetCapability: TRUSTED_TEST_METERED_CAPABILITY,
        });
        const inspection = restartedOrch.inspectRecovery(created.task.taskId, { readOnly: true });
        assert.equal(inspection.canResume, true, `Restart recovery must pass cleanly: ${inspection.summary}`);
        const lease2 = restartedOrch.acquireWorkspaceLease({ workspaceKey: "ws-v04c-atomic", taskId: created.task.taskId });
        assert.ok(lease2.acquired && lease2.lease !== null);
        try {
          const overLimit = restartedOrch.startAttempt({
            taskId: created.task.taskId,
            nodeId: developNode.nodeId,
            executorKind: "mock",
            executionMode: "mock",
            workspaceLeaseToken: lease2.lease.leaseToken,
          });
          assert.equal(overLimit.started, false);
          assert.equal(overLimit.quotaDenied, true);
          assert.equal(overLimit.failureCode, "budget_limit_exceeded");
          const finalUsage = restartedOrch.getUsage(created.task.taskId);
          assert.equal(finalUsage.entries.length, 2, "denied over-limit attempt must not create ledger row");
          assert.equal(finalUsage.monetary.committedCostUsd, 0.44);
          assert.equal(finalUsage.monetary.remainingBudgetUsd, 0.06);
        } finally {
          restartedOrch.releaseWorkspaceLease("ws-v04c-atomic", lease2.lease.leaseToken, created.task.taskId);
        }
      } finally {
        restartedStore.close();
      }
    } finally {
      if (!store.isClosed()) store.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("rejects missing/untrusted cost sources without releasing reservations, displays unknown balance, and forbids continuing money-capped tasks", async () => {
    const untrustedSources = [
      null,
      "unknown",
      "cli_estimated",
      "legacy_unverified",
      "subscription_included",
      "subscription_quota",
      "simulated",
      "simulated_fake_cli",
    ] as const;
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04c-untrusted-"));
    try {
      for (const [idx, badSource] of untrustedSources.entries()) {
        const dbPath = path.join(tmp, `untrusted-${String(idx)}.sqlite`);
        const evidenceDir = path.join(tmp, `ev-${String(idx)}`);
        const store = new SqliteStateStore({ dbPath });
        try {
          const orch = new V02COrchestrator(store, evidenceDir, {
            executorBudgetCapability: TRUSTED_TEST_METERED_CAPABILITY,
          });
          const budgetPolicy = {
            enforcementMode: "strict_monetary" as const,
            maxBudgetUsd: 1.0,
            estimatedAttemptCostUsd: 0.3,
            hardCapEnforced: true,
            countAndTimeLimitsAccepted: true,
          };
          const created = orch.createTask({
            taskId: `task-untrusted-${String(idx)}`,
            workspaceKey: `ws-untrusted-${String(idx)}`,
            baselineRef: "0".repeat(40),
            rawRequirement: V02B_DEFAULT_RAW_REQUIREMENT,
            configSnapshot: {
              workflowMode: "four_role_v02c",
              sourceMode: "mock",
              simulated: true,
              v02c: { limits: { ...V02C_LIMIT_DEFAULTS }, budgetPolicy },
            },
            evidenceDir,
            limits: { ...V02C_LIMIT_DEFAULTS },
            budgetPolicy,
          });
          const lease = orch.acquireWorkspaceLease({ workspaceKey: `ws-untrusted-${String(idx)}`, taskId: created.task.taskId });
          assert.ok(lease.acquired && lease.lease !== null);
          const started = orch.startAttempt({
            taskId: created.task.taskId,
            nodeId: created.initialNodes[0]!.nodeId,
            executorKind: "mock",
            executionMode: "mock",
            workspaceLeaseToken: lease.lease.leaseToken,
          });
          assert.equal(started.started, true);
          await commitLegalDesign(orch, evidenceDir, started, {
            cliLaunchCount: 1,
            modelApiRequests: 2,
            totalTokens: 500,
            costSource: badSource,
            costUsd: 0.1,
          });
          const usage = orch.getUsage(created.task.taskId);
          const entry = usage.entries[0]!;
          // Must NOT be counted as verified cost, and MUST NOT release the $0.30 reservation!
          assert.equal(entry.settledCostUsd, null, `source=${String(badSource)} must not produce verified settledCostUsd`);
          assert.equal(entry.settlementStatus, "reserved", `source=${String(badSource)} must retain reservation`);
          assert.equal(usage.costUsd, null);
          assert.equal(usage.knownCostSubtotalUsd, null);
          assert.equal(usage.monetary.reservedCostUsd, 0.3);
          assert.equal(usage.monetary.hasUnverifiedMonetarySpend, true);
          assert.equal(usage.monetary.remainingBudgetUsd, null, `source=${String(badSource)} must show unknown (null) remaining balance`);

          // Attempting to dispatch the next legal stage (test_plan) MUST be denied with monetary_cost_unverifiable!
          const testPlanNode = store.listNodes(created.task.taskId).find((n) => n.nodeType === "test_plan")!;
          const nextDispatch = orch.startAttempt({
            taskId: created.task.taskId,
            nodeId: testPlanNode.nodeId,
            executorKind: "mock",
            executionMode: "mock",
            workspaceLeaseToken: lease.lease.leaseToken,
          });
          assert.equal(nextDispatch.started, false, `source=${String(badSource)} must block next money-capped dispatch`);
          assert.equal(nextDispatch.quotaDenied, true);
          assert.equal(nextDispatch.failureCode, "monetary_cost_unverifiable");
          orch.releaseWorkspaceLease(`ws-untrusted-${String(idx)}`, lease.lease.leaseToken, created.task.taskId);
        } finally {
          store.close();
        }
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("reconciles frozen reservations, attempt records, settled amounts, sources & release states before dispatch and on restart, transitioning any contradiction to needs_inspection", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04c-reconcile-"));
    const mutations: ReadonlyArray<{ readonly name: string; readonly sql: string }> = [
      {
        name: "tampered_reserved_cost",
        sql: "UPDATE v02c_usage_ledger SET reserved_cost_usd = 0.01",
      },
      {
        name: "tampered_settled_cost_vs_attempt",
        sql: "UPDATE v02c_usage_ledger SET settled_cost_usd = 0.02",
      },
      {
        name: "tampered_untrusted_cost_source",
        sql: "UPDATE v02c_usage_ledger SET cost_source = 'legacy_unverified'",
      },
      {
        name: "illegal_released_status_on_completed_attempt",
        sql: "UPDATE v02c_usage_ledger SET settlement_status = 'released', settled_cost_usd = NULL, unknown_cost = 1",
      },
      {
        name: "tampered_policy_cap",
        sql: "UPDATE v02c_task_policies SET max_budget_usd = 999",
      },
    ];
    try {
      for (const mut of mutations) {
        const dbPath = path.join(tmp, `${mut.name}.sqlite`);
        const evidenceDir = path.join(tmp, `ev-${mut.name}`);
        const store = new SqliteStateStore({ dbPath });
        let taskId = "";
        let testPlanNodeId = "";
        try {
          const orch = new V02COrchestrator(store, evidenceDir, {
            executorBudgetCapability: TRUSTED_TEST_METERED_CAPABILITY,
          });
          const budgetPolicy = {
            enforcementMode: "strict_monetary" as const,
            maxBudgetUsd: 1.0,
            estimatedAttemptCostUsd: 0.3,
            hardCapEnforced: true,
            countAndTimeLimitsAccepted: true,
          };
          const created = orch.createTask({
            taskId: `task-${mut.name}`,
            workspaceKey: `ws-${mut.name}`,
            baselineRef: "0".repeat(40),
            rawRequirement: V02B_DEFAULT_RAW_REQUIREMENT,
            configSnapshot: {
              workflowMode: "four_role_v02c",
              sourceMode: "mock",
              simulated: true,
              v02c: { limits: { ...V02C_LIMIT_DEFAULTS }, budgetPolicy },
            },
            evidenceDir,
            limits: { ...V02C_LIMIT_DEFAULTS },
            budgetPolicy,
          });
          taskId = created.task.taskId;
          const lease = orch.acquireWorkspaceLease({ workspaceKey: `ws-${mut.name}`, taskId });
          assert.ok(lease.acquired && lease.lease !== null);
          const started = orch.startAttempt({
            taskId,
            nodeId: created.initialNodes[0]!.nodeId,
            executorKind: "mock",
            executionMode: "mock",
            workspaceLeaseToken: lease.lease.leaseToken,
          });
          assert.equal(started.started, true);
          await commitLegalDesign(orch, evidenceDir, started, {
            cliLaunchCount: 1,
            modelApiRequests: 2,
            totalTokens: 700,
            usageSource: "cli_reported",
            billingMode: "api_pay_as_you_go",
            costSource: "verified_actual",
            costUsd: 0.15,
          });
          testPlanNodeId = store.listNodes(taskId).find((n) => n.nodeType === "test_plan")!.nodeId;
          orch.releaseWorkspaceLease(`ws-${mut.name}`, lease.lease.leaseToken, taskId);
        } finally {
          store.close();
        }

        // Inject contradiction directly in SQLite
        const raw = new DatabaseSync(dbPath);
        try {
          raw.exec(mut.sql);
        } finally {
          raw.close();
        }

        // 1. Pre-dispatch check MUST detect contradiction, transition to needs_inspection, and forbid dispatch!
        const reopened = new SqliteStateStore({ dbPath });
        try {
          const orch2 = new V02COrchestrator(reopened, evidenceDir, {
            executorBudgetCapability: TRUSTED_TEST_METERED_CAPABILITY,
          });
          const roInspect = orch2.inspectRecovery(taskId, { readOnly: true });
          assert.equal(roInspect.canResume, false, `${mut.name}: readOnly restart inspection must reject contradiction`);
          assert.equal(roInspect.verdict, "needs_inspection", `${mut.name}: verdict must be needs_inspection`);

          const lease2 = orch2.acquireWorkspaceLease({ workspaceKey: `ws-${mut.name}`, taskId });
          assert.ok(lease2.acquired && lease2.lease !== null);
          try {
            const dispatch = orch2.startAttempt({
              taskId,
              nodeId: testPlanNodeId,
              executorKind: "mock",
              executionMode: "mock",
              workspaceLeaseToken: lease2.lease.leaseToken,
            });
            assert.equal(dispatch.started, false, `${mut.name}: pre-dispatch must forbid extra dispatch`);
            assert.equal(reopened.getTask(taskId)?.status, "needs_inspection", `${mut.name}: task must transition to needs_inspection`);
            assert.equal(reopened.listAttempts(taskId).length, 1, `${mut.name}: must not insert extra attempt`);
          } finally {
            orch2.releaseWorkspaceLease(`ws-${mut.name}`, lease2.lease.leaseToken, taskId);
          }
        } finally {
          reopened.close();
        }
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("never trusts caller hardCapEnforced, blocks strict_monetary before first dispatch without trusted executor capability, and binds explicit count/time acceptance to preview & create", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04c-guardrail-"));
    const dbPath = path.join(tmp, "workbench.sqlite");
    const evidenceDir = path.join(tmp, "evidence");
    const repoDir = await createTempGitRepo(path.join(tmp, "repo"));
    const clock = makeVirtualClock();
    try {
      // 1. Policy unit checks: spoofed caller hardCapEnforced=true MUST be ignored without trusted executor capability!
      const refusedSpoofed = resolveV02CBudgetPolicy({
        enforcementMode: "strict_monetary",
        maxBudgetUsd: 5,
        estimatedAttemptCostUsd: 0.5,
        hardCapEnforced: true,
      });
      assert.equal(refusedSpoofed.ok, false);
      assert.equal(refusedSpoofed.failureCode, "strict_monetary_budget_unsupported");

      // Missing acceptance MUST NOT default to true!
      const refusedMissingAccept = resolveV02CBudgetPolicy({
        enforcementMode: "count_and_time",
      });
      assert.equal(refusedMissingAccept.ok, false);
      assert.equal(refusedMissingAccept.failureCode, "count_and_time_acceptance_required");

      const refusedDeclinedAccept = resolveV02CBudgetPolicy({
        enforcementMode: "count_and_time",
        countAndTimeLimitsAccepted: false,
      });
      assert.equal(refusedDeclinedAccept.ok, false);
      assert.equal(refusedDeclinedAccept.failureCode, "count_and_time_acceptance_required");

      // 2. Runner refuses spoofed caller hardCapEnforced=true BEFORE task creation / first dispatch!
      const runnerBlocked = await runV02CFourRoleTask({
        stateDbPath: path.join(tmp, "runner-guard.sqlite"),
        evidenceBaseDir: path.join(tmp, "runner-ev"),
        workspaceKey: "v04c-guard-strict",
        scenario: "normal",
        clock,
        budgetPolicy: {
          enforcementMode: "strict_monetary",
          maxBudgetUsd: 2,
          estimatedAttemptCostUsd: 0.5,
          hardCapEnforced: true,
        },
      });
      assert.equal(runnerBlocked.report?.status, "blocked");
      assert.equal(runnerBlocked.report?.failureCode, "strict_monetary_budget_unsupported");
      assert.equal(runnerBlocked.report?.usage.roleStarts, 0);

      // 3. Runner also blocks count_and_time when budgetPolicy omits countAndTimeLimitsAccepted!
      const runnerMissingAccept = await runV02CFourRoleTask({
        stateDbPath: path.join(tmp, "runner-unaccepted.sqlite"),
        evidenceBaseDir: path.join(tmp, "runner-ev-unaccepted"),
        workspaceKey: "v04c-guard-unaccepted",
        scenario: "normal",
        clock,
        budgetPolicy: {
          enforcementMode: "count_and_time",
        },
      });
      assert.equal(runnerMissingAccept.report?.status, "blocked");
      assert.equal(runnerMissingAccept.report?.failureCode, "count_and_time_acceptance_required");
      assert.equal(runnerMissingAccept.report?.usage.roleStarts, 0);

      // 4. Orchestrator without trusted executor capability blocks DB-persisted strict_monetary before first dispatch!
      const untrustedDb = path.join(tmp, "untrusted-orch.sqlite");
      const untrustedEv = path.join(tmp, "untrusted-orch-ev");
      const s1 = new SqliteStateStore({ dbPath: untrustedDb });
      try {
        const trustedOrch = new V02COrchestrator(s1, untrustedEv, { executorBudgetCapability: TRUSTED_TEST_METERED_CAPABILITY });
        const bp = { enforcementMode: "strict_monetary" as const, maxBudgetUsd: 2, estimatedAttemptCostUsd: 0.5, hardCapEnforced: true, countAndTimeLimitsAccepted: true };
        const created = trustedOrch.createTask({
          taskId: "task-untrusted-exec-01",
          workspaceKey: "ws-untrusted-exec",
          baselineRef: "0".repeat(40),
          rawRequirement: V02B_DEFAULT_RAW_REQUIREMENT,
          configSnapshot: { workflowMode: "four_role_v02c", sourceMode: "mock", simulated: true, v02c: { limits: { ...V02C_LIMIT_DEFAULTS }, budgetPolicy: bp } },
          evidenceDir: untrustedEv,
          limits: { ...V02C_LIMIT_DEFAULTS },
          budgetPolicy: bp,
        });
        // Default orchestrator lacks trusted executor capability -> blocks before first dispatch!
        const untrustedOrch = new V02COrchestrator(s1, untrustedEv);
        const lease = untrustedOrch.acquireWorkspaceLease({ workspaceKey: "ws-untrusted-exec", taskId: created.task.taskId });
        assert.ok(lease.acquired && lease.lease !== null);
        try {
          const blockedFirst = untrustedOrch.startAttempt({
            taskId: created.task.taskId,
            nodeId: created.initialNodes[0]!.nodeId,
            executorKind: "mock",
            executionMode: "mock",
            workspaceLeaseToken: lease.lease.leaseToken,
          });
          assert.equal(blockedFirst.started, false);
          assert.equal(blockedFirst.failureCode, "strict_monetary_budget_unsupported");
          assert.equal(s1.listAttempts(created.task.taskId).length, 0);
        } finally {
          untrustedOrch.releaseWorkspaceLease("ws-untrusted-exec", lease.lease.leaseToken, created.task.taskId);
        }
      } finally {
        s1.close();
      }

      // 5. Workbench preview & create bind explicit acceptCountAndTimeLimits and refuse missing/declined/strict_monetary
      const wb = await setupWorkbenchServices(dbPath, evidenceDir, repoDir, clock.now);
      try {
        const missingAcceptPreview = await wb.taskService.preview({
          projectId: wb.project.id,
          title: "缺失接受次数时间限额测试",
          requirement: "验证省略 acceptCountAndTimeLimits 不得记为已同意",
          budgets: { maxStageMs: 300_000, maxTaskMs: 900_000 },
        });
        assert.equal(missingAcceptPreview.checks.canCreate, false);
        assert.equal(missingAcceptPreview.budgets.guardrail.countAndTimeLimitsAccepted, false);
        assert.ok(missingAcceptPreview.checks.blockers.some((b) => b.includes("count_and_time_acceptance_required")));

        const declinedPreview = await wb.taskService.preview({
          projectId: wb.project.id,
          title: "显式拒绝次数时间限额测试",
          requirement: "验证显式拒绝次数与时间限额被阻断",
          budgets: { enforcementMode: "count_and_time", acceptCountAndTimeLimits: false },
        });
        assert.equal(declinedPreview.checks.canCreate, false);
        assert.equal(declinedPreview.budgets.guardrail.countAndTimeLimitsAccepted, false);
        assert.ok(declinedPreview.checks.blockers.some((b) => b.includes("count_and_time_acceptance_required")));

        const strictPreview = await wb.taskService.preview({
          projectId: wb.project.id,
          title: "严格金额预算阻断测试",
          requirement: "验证无硬性金额上限时禁止严格金额预算无人值守",
          budgets: { enforcementMode: "strict_monetary", maxBudgetUsd: 5, estimatedAttemptCostUsd: 0.5 },
        });
        assert.equal(strictPreview.checks.canCreate, false);
        assert.ok(strictPreview.checks.blockers.some((b) => b.includes("strict_monetary_budget_unsupported")));
        assert.equal(strictPreview.budgets.guardrail.hardCapEnforced, false);

        const acceptedPreview = await wb.taskService.preview({
          projectId: wb.project.id,
          title: "明确接受次数与时间限额",
          requirement: "验证显式接受次数与时间限额可创建任务",
          budgets: { maxStageMs: 300_000, maxTaskMs: 900_000, maxReworkRounds: 1, maxRoleStarts: 8, maxSafeRetries: 1, enforcementMode: "count_and_time", acceptCountAndTimeLimits: true },
        });
        assert.equal(acceptedPreview.checks.canCreate, true);
        assert.equal(acceptedPreview.budgets.guardrail.enforcementMode, "count_and_time");
        assert.equal(acceptedPreview.budgets.guardrail.countAndTimeLimitsAccepted, true);

        // Tampering acceptCountAndTimeLimits between preview and create MUST fail with task_preview_stale!
        await assert.rejects(
          () =>
            wb.taskService.create(
              {
                projectId: wb.project.id,
                title: "明确接受次数与时间限额",
                requirement: "验证显式接受次数与时间限额可创建任务",
                projectConfigVersion: acceptedPreview.project.configVersion,
                projectHeadSha: acceptedPreview.project.headSha,
                repositoryIdentity: acceptedPreview.project.repositoryIdentity,
                expectedPreviewDigest: acceptedPreview.previewDigest,
                budgets: { maxStageMs: 300_000, maxTaskMs: 900_000, maxReworkRounds: 1, maxRoleStarts: 8, maxSafeRetries: 1, enforcementMode: "count_and_time", acceptCountAndTimeLimits: false },
              },
              "idem-tampered-accept-01",
            ),
          (err: unknown) => err instanceof WorkbenchTaskError && err.statusCode === 409 && err.code === "task_preview_stale",
        );

        // Attempting to create from blocked missing-acceptance preview MUST fail with 409!
        await assert.rejects(
          () =>
            wb.taskService.create(
              {
                projectId: wb.project.id,
                title: "缺失接受次数时间限额测试",
                requirement: "验证省略 acceptCountAndTimeLimits 不得记为已同意",
                projectConfigVersion: missingAcceptPreview.project.configVersion,
                projectHeadSha: missingAcceptPreview.project.headSha,
                repositoryIdentity: missingAcceptPreview.project.repositoryIdentity,
                expectedPreviewDigest: missingAcceptPreview.previewDigest,
                budgets: { maxStageMs: 300_000, maxTaskMs: 900_000 },
              },
              "idem-missing-accept-01",
            ),
          (err: unknown) => err instanceof WorkbenchTaskError && err.statusCode === 409 && err.code === "task_creation_blocked",
        );
      } finally {
        await wb.taskService.close();
        wb.stateStore.close();
        wb.roleStore.close();
        wb.workbenchStore.close();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("regresses pre-launch cancellation (releases reservation & records CLI=0) vs unconfirmed cancellation (retains reservation & moves to needs_inspection) through actual runner path", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04c-cancel-runner-"));
    try {
      // 1. Confirmed pre-launch cancellation through actual runV02CFourRoleTask path
      const preLaunchAbort = new AbortController();
      const preDb = path.join(tmp, "prelaunch.sqlite");
      const preEv = path.join(tmp, "prelaunch-ev");
      const preRes = await runV02CFourRoleTask({
        stateDbPath: preDb,
        evidenceBaseDir: preEv,
        workspaceKey: "v04c-cancel-prelaunch",
        scenario: "role_limit",
        clock: makeVirtualClock(),
        signal: preLaunchAbort.signal,
        budgetPolicy: {
          enforcementMode: "count_and_time",
          maxBudgetUsd: 1.0,
          estimatedAttemptCostUsd: 0.3,
          countAndTimeLimitsAccepted: true,
        },
        faults: { roleDelaysMs: { design: 5_000 } },
        testHooks: {
          onStageStarted: () => {
            // Cancel before role execution/process starts!
            preLaunchAbort.abort(new Error("Cancelled before process launch."));
          },
        },
      });
      assert.equal(preRes.report?.status, "cancelled");
      assert.equal(preRes.report?.usage.cliLaunches, 0, "confirmed pre-launch cancel must record CLI launches as 0");
      assert.equal(preRes.report?.usage.monetary.reservedCostUsd, 0, "confirmed pre-launch cancel must release reservation");
      assert.equal(preRes.report?.usage.monetary.remainingBudgetUsd, 1.0);
      assert.equal(preRes.report?.usage.entries.length, 1);
      assert.equal(preRes.report?.usage.entries[0]?.settlementStatus, "released");
      assert.equal(preRes.report?.usage.entries[0]?.cliLaunches, 0);
      assert.equal(preRes.report?.usage.entries[0]?.settledCostUsd, null);
      const preStore = new SqliteStateStore({ dbPath: preDb, readOnly: true });
      try {
        const preOrch = new V02COrchestrator(preStore, preEv);
        const inspect = preOrch.inspectRecovery(preRes.taskId, { readOnly: true });
        assert.equal(inspect.failureCodes.includes("budget_ledger_mismatch"), false);
      } finally {
        preStore.close();
      }

      // 2. Unconfirmed/unknown cancellation outcome through actual runV02CFourRoleTask path -> retains reservation & needs_inspection!
      const unconfDb = path.join(tmp, "unconfirmed.sqlite");
      const unconfEv = path.join(tmp, "unconfirmed-ev");
      const unconfRes = await runV02CFourRoleTask({
        stateDbPath: unconfDb,
        evidenceBaseDir: unconfEv,
        workspaceKey: "v04c-cancel-unconfirmed",
        scenario: "role_limit",
        clock: makeVirtualClock(),
        budgetPolicy: {
          enforcementMode: "count_and_time",
          maxBudgetUsd: 2.0,
          estimatedAttemptCostUsd: 0.3,
          countAndTimeLimitsAccepted: true,
        },
        faults: {
          stageTelemetry: {
            design: { cliLaunches: 1, modelApiRequests: 1, totalTokens: 500, costSource: "verified_actual", settledCostUsd: 0.1 },
            test_plan: { cliLaunches: 1, modelApiRequests: 1, totalTokens: 400, costSource: "verified_actual", settledCostUsd: 0.1 },
          },
          developerReplayFault: "cancelled_unconfirmed",
        },
      });
      assert.equal(unconfRes.report?.taskStatus, "needs_inspection");
      const devEntry = unconfRes.report?.usage.entries.find((e) => e.role === "developer");
      assert.ok(devEntry, "developer ledger entry must exist");
      assert.equal(devEntry.settlementStatus, "reserved", "unconfirmed cancel MUST NOT release reservation");
      assert.equal(devEntry.settledCostUsd, null);
      assert.equal(unconfRes.report?.usage.monetary.reservedCostUsd, 0.3);
      assert.equal(unconfRes.report?.usage.monetary.remainingBudgetUsd, null, "unconfirmed outcome must show unknown remaining balance");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("stays backward-compatible with historical pre-V04-C SQLite ledgers without fabricating explicit acceptance", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04c-legacy-"));
    const dbPath = path.join(tmp, "legacy.sqlite");
    const evidenceDir = path.join(tmp, "evidence");
    try {
      const initStore = new SqliteStateStore({ dbPath });
      try {
        const initOrch = new V02COrchestrator(initStore, evidenceDir);
        const created = initOrch.createTask({
          taskId: "task-legacy-01",
          workspaceKey: "ws-legacy-01",
          baselineRef: "0".repeat(40),
          rawRequirement: V02B_DEFAULT_RAW_REQUIREMENT,
          configSnapshot: { workflowMode: "four_role_v02c", sourceMode: "mock", simulated: true, v02c: { limits: { ...V02C_LIMIT_DEFAULTS } } },
          evidenceDir,
          limits: { ...V02C_LIMIT_DEFAULTS },
        });
        assert.equal(created.policy.countAndTimeLimitsAccepted, false);
        assert.notEqual(created.policy.legacyPreV04CPolicy, true);
        const lease = initOrch.acquireWorkspaceLease({ workspaceKey: "ws-legacy-01", taskId: created.task.taskId });
        assert.ok(lease.acquired && lease.lease !== null);
        const started = initOrch.startAttempt({
          taskId: created.task.taskId,
          nodeId: created.initialNodes[0]!.nodeId,
          executorKind: "mock",
          executionMode: "mock",
          workspaceLeaseToken: lease.lease.leaseToken,
        });
        assert.equal(started.started, true);
        initOrch.abortAttempt({
          taskId: created.task.taskId,
          nodeId: created.initialNodes[0]!.nodeId,
          attemptId: started.attempt.attemptId,
          leaseToken: started.attempt.leaseToken,
          outcome: "failed",
          failureCode: "transient_readonly_failure",
          errorSummary: "legacy failure",
          resultSummary: "legacy failure",
          exitConfirmed: true,
          artifactSealed: false,
          elapsedMs: 1_234,
        });
        initOrch.releaseWorkspaceLease("ws-legacy-01", lease.lease.leaseToken, created.task.taskId);
      } finally {
        initStore.close();
      }

      // Strip V04-C columns to recreate an authentic historical pre-V04-C database
      const raw = new DatabaseSync(dbPath);
      try {
        raw.exec("PRAGMA foreign_keys = OFF;");
        raw.exec(`
          CREATE TABLE v02c_task_policies_old (
            task_id TEXT PRIMARY KEY,
            max_stage_ms INTEGER NOT NULL,
            max_task_ms INTEGER NOT NULL,
            max_rework_rounds INTEGER NOT NULL,
            max_role_starts INTEGER NOT NULL,
            max_safe_retries INTEGER NOT NULL,
            decision_ttl_ms INTEGER NOT NULL,
            profile_binding TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          INSERT INTO v02c_task_policies_old
            SELECT task_id, max_stage_ms, max_task_ms, max_rework_rounds, max_role_starts,
                   max_safe_retries, decision_ttl_ms, profile_binding, created_at, updated_at
            FROM v02c_task_policies;
          DROP TABLE v02c_task_policies;
          ALTER TABLE v02c_task_policies_old RENAME TO v02c_task_policies;

          CREATE TABLE v02c_usage_ledger_old (
            quota_key TEXT PRIMARY KEY,
            task_id TEXT NOT NULL,
            node_id TEXT,
            attempt_id TEXT,
            role TEXT,
            category TEXT NOT NULL,
            units INTEGER NOT NULL DEFAULT 1,
            model_api_requests INTEGER NOT NULL DEFAULT 0,
            safe_retry INTEGER NOT NULL DEFAULT 0,
            logical_round INTEGER,
            started_at TEXT NOT NULL,
            finished_at TEXT,
            elapsed_ms INTEGER NOT NULL DEFAULT 0,
            unknown_cost INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL
          );
          INSERT INTO v02c_usage_ledger_old
            SELECT quota_key, task_id, node_id, attempt_id, role, category, units,
                   model_api_requests, safe_retry, logical_round, started_at, finished_at,
                   elapsed_ms, unknown_cost, created_at
            FROM v02c_usage_ledger;
          DROP TABLE v02c_usage_ledger;
          ALTER TABLE v02c_usage_ledger_old RENAME TO v02c_usage_ledger;
          UPDATE execution_attempts SET cost_usd = 0.0025;
          UPDATE events SET payload_json = json_remove(payload_json,
            '$.reservedCostUsd', '$.settledCostUsd', '$.costSource', '$.settlementStatus',
            '$.unknownCost', '$.cliLaunches', '$.releaseReservation', '$.settlementDigest', '$.reservationDigest');
          DELETE FROM addon_migrations WHERE name = 'v04c_cost_and_budget_ledger';
        `);
      } finally {
        raw.close();
      }

      const roStore = new SqliteStateStore({ dbPath, readOnly: true });
      try {
        const roOrch = new V02COrchestrator(roStore, evidenceDir);
        const policy = roOrch.getPolicy("task-legacy-01");
        assert.equal(policy.budgetMode, "count_and_time");
        assert.equal(policy.maxBudgetUsd, null);
        assert.equal(policy.hardCapEnforced, false);
        assert.equal(policy.legacyPreV04CPolicy, true, "historical row must be tagged as legacyPreV04CPolicy");
        assert.equal(policy.countAndTimeLimitsAccepted, false, "historical row must NOT fabricate explicit acceptance=true");

        const usage = roOrch.getUsage("task-legacy-01");
        assert.equal(usage.roleStarts, 1);
        assert.equal(usage.elapsedExecutionMs, 1_234);
        assert.equal(usage.cliLaunches, null, "missing legacy cli_launches must stay null, never 0");
        assert.equal(usage.tokens.totalTokens, null);
        assert.equal(usage.costUsd, null);
        assert.equal(usage.costBasis, "unknown");
        assert.equal(usage.entries[0]?.settlementStatus, "settled");

        const recovery = roOrch.inspectRecovery("task-legacy-01", { readOnly: true });
        assert.equal(recovery.failureCodes.includes("budget_ledger_mismatch"), false);
        assert.equal(recovery.failureCodes.includes("count_and_time_acceptance_required"), false);
      } finally {
        roStore.close();
      }

      const rwStore = new SqliteStateStore({ dbPath });
      try {
        assert.equal(rwStore.getSchemaVersion(), 1);
        assert.ok(rwStore.listAppliedAddonMigrations().some((m) => m.name === "v04c_cost_and_budget_ledger"));
        const migratedPolicy = rwStore.getV02CTaskPolicy("task-legacy-01");
        assert.equal(migratedPolicy?.legacyPreV04CPolicy, true, "migration must not backfill count_time_accepted on historical rows");
        assert.equal(migratedPolicy?.countAndTimeLimitsAccepted, false);
      } finally {
        rwStore.close();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("verifies at-limit and over-limit boundaries for all default and tightened limits (stage/task time, rework, role starts, safe retries)", async () => {
    assert.equal(V02C_LIMIT_DEFAULTS.maxStageMs, 15 * 60 * 1000);
    assert.equal(V02C_LIMIT_DEFAULTS.maxTaskMs, 45 * 60 * 1000);
    assert.equal(V02C_LIMIT_DEFAULTS.maxReworkRounds, 2);
    assert.equal(V02C_LIMIT_DEFAULTS.maxRoleStarts, 12);
    assert.equal(V02C_LIMIT_DEFAULTS.maxSafeRetries, 2);
    assert.equal(V02C_LIMIT_DEFAULTS.decisionTtlMs, 24 * 60 * 60 * 1000);

    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04c-limits-"));
    try {
      // 1. Single-stage timeout: AT-LIMIT (15m exact -> stage passes) vs OVER-LIMIT (15m + 1ms -> stage_timeout)
      const stageAtLimit = await runV02CFourRoleTask({
        stateDbPath: path.join(tmp, "stage-at.sqlite"),
        evidenceBaseDir: path.join(tmp, "ev-stage-at"),
        workspaceKey: "v04c-stage-at",
        scenario: "role_limit",
        limits: { maxRoleStarts: 4 },
        clock: makeVirtualClock(),
        faults: { stageDurationsMs: { design: 15 * 60 * 1000, test_plan: 1_000, develop: 1_000, verify: 1_000, review: 1_000 } },
      });
      assert.equal(stageAtLimit.report?.status, "passed");
      assert.equal(stageAtLimit.report?.usage.elapsedExecutionMs, 15 * 60 * 1000 + 4_000);

      const stageOverLimit = await runV02CFourRoleTask({
        stateDbPath: path.join(tmp, "stage-over.sqlite"),
        evidenceBaseDir: path.join(tmp, "ev-stage-over"),
        workspaceKey: "v04c-stage-over",
        scenario: "role_limit",
        limits: { maxRoleStarts: 4 },
        clock: makeVirtualClock(),
        faults: { stageDurationsMs: { design: 15 * 60 * 1000 + 1 } },
      });
      assert.equal(stageOverLimit.report?.status, "timed_out");
      assert.equal(stageOverLimit.report?.failureCode, "stage_timeout");
      assert.equal(stageOverLimit.report?.usage.elapsedExecutionMs, 15 * 60 * 1000);

      // 2. Cumulative task timeout: AT-LIMIT (sum === maxTaskMs -> passes) vs OVER-LIMIT (3 × 15m = 45m -> 4th stage hits task_time_limit)
      const taskAtLimit = await runV02CFourRoleTask({
        stateDbPath: path.join(tmp, "task-at.sqlite"),
        evidenceBaseDir: path.join(tmp, "ev-task-at"),
        workspaceKey: "v04c-task-at",
        scenario: "role_limit",
        limits: { maxRoleStarts: 4, maxStageMs: 2_000, maxTaskMs: 5_000 },
        clock: makeVirtualClock(),
        faults: { stageDurationsMs: { design: 1_000, test_plan: 1_000, develop: 1_000, verify: 1_000, review: 1_000 } },
      });
      assert.equal(taskAtLimit.report?.status, "passed");
      assert.equal(taskAtLimit.report?.usage.elapsedExecutionMs, 5_000);
      assert.equal(taskAtLimit.report?.usage.remaining.taskExecutionMs, 0);

      const task45Over = await runV02CFourRoleTask({
        stateDbPath: path.join(tmp, "task45.sqlite"),
        evidenceBaseDir: path.join(tmp, "ev-task45"),
        workspaceKey: "v04c-task45",
        scenario: "role_limit",
        limits: { maxRoleStarts: 4 },
        clock: makeVirtualClock(),
        faults: {
          stageDurationsMs: {
            design: 15 * 60 * 1000,
            test_plan: 15 * 60 * 1000,
            develop: 15 * 60 * 1000,
            verify: 1_000,
          },
        },
      });
      assert.equal(task45Over.report?.status, "timed_out");
      assert.equal(task45Over.report?.failureCode, "task_time_limit");
      assert.equal(task45Over.report?.usage.elapsedExecutionMs, 45 * 60 * 1000);
      assert.equal(task45Over.report?.usage.remaining.taskExecutionMs, 0);

      // 3. Rework rounds: AT-LIMIT (different_defects with default maxReworkRounds=2 uses 2 rework rounds and PASSES!) vs OVER-LIMIT (maxReworkRounds=1 -> blocked!)
      const reworkAtLimit = await runV02CFourRoleTask({
        stateDbPath: path.join(tmp, "rework2.sqlite"),
        evidenceBaseDir: path.join(tmp, "ev-rework2"),
        workspaceKey: "v04c-rework2",
        scenario: "different_defects",
        clock: makeVirtualClock(),
      });
      assert.equal(reworkAtLimit.report?.status, "passed");
      assert.equal(reworkAtLimit.report?.usage.developerReworkRounds, 2);
      assert.equal(reworkAtLimit.report?.usage.remaining.reworkRounds, 0);

      const reworkOverLimit = await runV02CFourRoleTask({
        stateDbPath: path.join(tmp, "rework1.sqlite"),
        evidenceBaseDir: path.join(tmp, "ev-rework1"),
        workspaceKey: "v04c-rework1",
        scenario: "different_defects",
        limits: { maxReworkRounds: 1 },
        clock: makeVirtualClock(),
      });
      assert.equal(reworkOverLimit.report?.status, "blocked");
      assert.equal(reworkOverLimit.report?.usage.developerReworkRounds, 1);
      assert.equal(reworkOverLimit.report?.usage.remaining.reworkRounds, 0);
      assert.equal(reworkOverLimit.report?.failureCode, "execution_limit_exceeded");

      // 4. Role starts: AT-LIMIT (role_limit with maxRoleStarts=4 -> PASSES) vs OVER-LIMIT (maxRoleStarts=3 -> blocked!)
      const roleAtLimit = await runV02CFourRoleTask({
        stateDbPath: path.join(tmp, "roles4.sqlite"),
        evidenceBaseDir: path.join(tmp, "ev-roles4"),
        workspaceKey: "v04c-roles4",
        scenario: "role_limit",
        limits: { maxRoleStarts: 4 },
        clock: makeVirtualClock(),
      });
      assert.equal(roleAtLimit.report?.status, "passed");
      assert.equal(roleAtLimit.report?.usage.roleStarts, 4);
      assert.equal(roleAtLimit.report?.usage.remaining.roleStarts, 0);

      const roleOverLimit = await runV02CFourRoleTask({
        stateDbPath: path.join(tmp, "roles3.sqlite"),
        evidenceBaseDir: path.join(tmp, "ev-roles3"),
        workspaceKey: "v04c-roles3",
        scenario: "role_limit",
        limits: { maxRoleStarts: 3 },
        clock: makeVirtualClock(),
      });
      assert.equal(roleOverLimit.report?.status, "blocked");
      assert.equal(roleOverLimit.report?.usage.roleStarts, 3);
      assert.equal(roleOverLimit.report?.usage.remaining.roleStarts, 0);
      assert.equal(roleOverLimit.report?.failureCode, "execution_limit_exceeded");

      // 5. Safe read-only retries: AT-LIMIT (2 transient failures with maxSafeRetries=2 -> PASSES) vs OVER-LIMIT (3 transient failures -> STOPS)
      const retryAtLimit = await runV02CFourRoleTask({
        stateDbPath: path.join(tmp, "retry2-at.sqlite"),
        evidenceBaseDir: path.join(tmp, "ev-retry2-at"),
        workspaceKey: "v04c-retry2-at",
        scenario: "role_limit",
        limits: { maxRoleStarts: 4 },
        faults: { verifierTransientFailures: 2 },
        clock: makeVirtualClock(),
      });
      assert.equal(retryAtLimit.report?.status, "passed");
      assert.equal(retryAtLimit.report?.usage.safeRetryAttempts, 2);
      assert.equal(retryAtLimit.report?.usage.programmaticVerifications, 3);
      assert.equal(retryAtLimit.report?.usage.remaining.safeRetries, 0);

      const retryOverLimit = await runV02CFourRoleTask({
        stateDbPath: path.join(tmp, "retry2-over.sqlite"),
        evidenceBaseDir: path.join(tmp, "ev-retry2-over"),
        workspaceKey: "v04c-retry2-over",
        scenario: "role_limit",
        limits: { maxRoleStarts: 4 },
        faults: { verifierTransientFailures: 3 },
        clock: makeVirtualClock(),
      });
      assert.notEqual(retryOverLimit.report?.status, "passed");
      assert.equal(retryOverLimit.report?.usage.safeRetryAttempts, 2);
      assert.equal(retryOverLimit.report?.usage.programmaticVerifications, 3);
      assert.equal(retryOverLimit.report?.usage.remaining.safeRetries, 0);

      // Tightened maxSafeRetries=1: 1 passes, 2 stops
      const retryTightAt = await runV02CFourRoleTask({
        stateDbPath: path.join(tmp, "retry1-at.sqlite"),
        evidenceBaseDir: path.join(tmp, "ev-retry1-at"),
        workspaceKey: "v04c-retry1-at",
        scenario: "role_limit",
        limits: { maxRoleStarts: 4, maxSafeRetries: 1 },
        faults: { verifierTransientFailures: 1 },
        clock: makeVirtualClock(),
      });
      assert.equal(retryTightAt.report?.status, "passed");
      assert.equal(retryTightAt.report?.usage.safeRetryAttempts, 1);
      assert.equal(retryTightAt.report?.usage.remaining.safeRetries, 0);

      const retryTightOver = await runV02CFourRoleTask({
        stateDbPath: path.join(tmp, "retry1-over.sqlite"),
        evidenceBaseDir: path.join(tmp, "ev-retry1-over"),
        workspaceKey: "v04c-retry1-over",
        scenario: "role_limit",
        limits: { maxRoleStarts: 4, maxSafeRetries: 1 },
        faults: { verifierTransientFailures: 2 },
        clock: makeVirtualClock(),
      });
      assert.notEqual(retryTightOver.report?.status, "passed");
      assert.equal(retryTightOver.report?.usage.safeRetryAttempts, 1);
      assert.equal(retryTightOver.report?.usage.programmaticVerifications, 2);
      assert.equal(retryTightOver.report?.usage.remaining.safeRetries, 0);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("excludes waiting_decision time from execution budget, performs zero model polling while waiting, and expires after 24h with local prompt & invalidated approval", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "soloforge-v04c-wait24h-"));
    const dbPath = path.join(tmp, "wait.sqlite");
    const evidenceDir = path.join(tmp, "evidence");
    const clock = makeVirtualClock(Date.parse("2026-12-28T00:00:00.000Z"));
    try {
      const paused = await runV02CFourRoleTask({
        stateDbPath: dbPath,
        evidenceBaseDir: evidenceDir,
        workspaceKey: "v04c-wait24h",
        scenario: "human_ambiguity",
        clock,
        faults: { stageDurationsMs: { design: 500 } },
      });
      assert.equal(paused.waitingForDecision, true);
      assert.equal(paused.report?.status, "waiting_decision");
      assert.equal(paused.report?.usage.elapsedExecutionMs, 500);
      assert.equal(paused.report?.usage.roleStarts, 1);
      assert.equal(paused.report?.progressQueryCount, 0);

      const decisionId = paused.report?.pendingDecisionId;
      assert.ok(decisionId, "pendingDecisionId must be set");

      clock.advance(23 * 60 * 60 * 1000 + 59 * 60 * 1000);
      const stillWaiting = await resumeV02CFourRoleTask({
        taskId: paused.taskId,
        stateDbPath: dbPath,
        evidenceBaseDir: evidenceDir,
        workspaceKey: "v04c-wait24h",
        clock,
      });
      assert.equal(stillWaiting.report?.status, "waiting_decision");
      assert.equal(stillWaiting.report?.usage.elapsedExecutionMs, 500, "23h59m human wait must NOT count toward execution elapsedMs");
      assert.equal(stillWaiting.report?.usage.roleStarts, 1, "waiting_decision must NOT poll or re-launch models");
      assert.equal(stillWaiting.report?.usage.modelApiRequests, 0);
      assert.equal(stillWaiting.report?.progressQueryCount, 0);

      clock.advance(60 * 1000 + 10_000);
      const store = new SqliteStateStore({ dbPath });
      try {
        const orch = new V02COrchestrator(store, evidenceDir, { now: clock.now });
        const inspection = orch.inspectRecovery(paused.taskId, { readOnly: true });
        assert.equal(inspection.verdict, "waiting_decision");
        assert.ok(inspection.failureCodes.includes("decision_expired"));

        const lateAttempt = orch.decide({
          taskId: paused.taskId,
          decisionId,
          option: "url_only",
        });
        assert.equal(lateAttempt.accepted, false);
        assert.equal(lateAttempt.failureCode, "decision_expired");
        assert.equal(lateAttempt.decision?.status, "expired");
        assert.equal(lateAttempt.resultingRequirementVersion, null);

        const notif = getDecisionNotificationByDecision(store, decisionId);
        assert.equal(notif?.status, "invalidated");
        assert.equal(notif?.invalidationReason, "decision_expired");

        const usageAfter24h = orch.getUsage(paused.taskId);
        assert.equal(usageAfter24h.elapsedExecutionMs, 500);
        assert.equal(usageAfter24h.roleStarts, 1);
      } finally {
        store.close();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
