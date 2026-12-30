import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { readV02CReport, isV02CFourRoleReport } from "../../src/orchestration/fourRole/report.js";
import { formatV02CFourRoleReportHuman } from "../../src/orchestration/fourRole/demo.js";
import { auditV02Identity } from "../../src/roles/identityAudit.js";
import { parseCases } from "../../src/roles/executor.js";
import { it, type TestContext } from "node:test";
import { loadV02RealRoleProfiles } from "../../src/orchestration/realExecution.js";
import { runV02CFourRoleTask, resumeV02CFourRoleTask } from "../../src/orchestration/fourRole/runner.js";
import { V02B_FROZEN_ACCEPTANCE_CRITERIA as criteria } from "../../src/orchestration/sealedPlan/fixture.js";
import type { ExecutionProfile } from "../../src/config/executionConfig.js";

async function fixture(t: TestContext, mode = "v02-success") {
  const dir = await mkdtemp(path.join(tmpdir(), "sf-external-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const designerHome = path.join(dir, "d");
  const reviewerHome = path.join(dir, "r");
  await mkdir(designerHome, { mode: 0o700 });
  await mkdir(reviewerHome, { mode: 0o700 });
  for (const home of [designerHome, reviewerHome]) await writeFile(path.join(home, ".fake-logged-in"), "ok");
  const profiles = await loadV02RealRoleProfiles({
    designer: "docs/examples/v02-real-designer-codex-openai.example.json",
    tester: "docs/examples/v02-real-tester-codex-deepseek.example.json",
    developer: "docs/examples/v02-real-developer-claude-gateway.example.json",
    reviewer: "docs/examples/v02-real-reviewer-codex-openai.example.json",
  });
  const enable = (p: ExecutionProfile) => ({ ...p,
    policy: { ...p.policy, allowRealExecution: true, allowSendRepoContent: true },
    model: { ...p.model, strictModelVerification: false },
  });
  const codex = (data: unknown) => ({ fakeCliInvocation: { executable: process.execPath,
    prefixArgs: [path.resolve("dist/test/fakeCodexCli.js")], extraEnv: { FAKE_V02_JSON: JSON.stringify(data) } } });
  return {
    evidenceBaseDir: path.join(dir,"runs"), stateDbPath: path.join(dir,"state.sqlite"),
    independencePolicy: "independent_session" as const,
    budgetPolicy: { countAndTimeLimitsAccepted: true },
    external: {
      profiles: { designer: enable(profiles.designer), tester: enable(profiles.tester),
        developer: enable(profiles.developer), reviewer: enable(profiles.reviewer) },
      authorized: true,
      envSources: {
        designer: { SOLOFORGE_V02_DESIGNER_CODEX_HOME: designerHome },
        reviewer: { SOLOFORGE_V02_REVIEWER_CODEX_HOME: reviewerHome },
        tester: { DEEPSEEK_API_KEY: "synthetic-test-key-for-sf" },
        developer: { SOLOFORGE_V02_DEVELOPER_AUTH_TOKEN: "synthetic-only-token",
          SOLOFORGE_V02_DEVELOPER_BASE_URL: "https://gateway.invalid/anthropic" },
      },
      testHooks: {
        designer: codex({ summary: "Use URL-only uncertain filter.", criteria }),
        tester: codex({ cases: criteria.map(({ id }) => ({ criterionId: id, statuses: ["failed","uncertain","succeeded"] })) }),
        developer: { fakeCliInvocation: { executable: process.execPath,
          prefixArgs: [path.resolve("dist/test/fakeClaudeCli.js")], extraEnv: { FAKE_CLAUDE_MODE: mode } } },
        reviewer: codex({ summary: "measured checks passed", verdict: "approve",
          criteria: criteria.map(({id}) => ({ id, status: "pass", evidence: "checked " + id })) }),
      },
    },
  };
}

it("external: require explicit budget acceptance before preflight, including an omitted policy and CLI flag", async t => {
  const { budgetPolicy, ...options } = await fixture(t);
  assert.equal(budgetPolicy.countAndTimeLimitsAccepted, true);
  for (const input of [options, { ...options, budgetPolicy: {} }, { ...options, budgetPolicy: { countAndTimeLimitsAccepted: false } }]) {
    const result = await runV02CFourRoleTask(input);
    assert.equal(result.report?.failureCode, "count_and_time_acceptance_required");
    assert.equal(result.report.usage.roleStarts, 0);
    assert.equal(result.report.usage.entries.length, 0);
  }
  const args = ["dist/src/cli.js", "task", "run", "--workflow-mode", "four_role_v02c",
    "--allow-real-execution", "--state-db", options.stateDbPath,
    ...["designer", "tester", "developer", "reviewer"].flatMap(role => ["--" + role + "-config", "missing-" + role + ".json"])];
  const denied = spawnSync(process.execPath, args, { encoding: "utf8" });
  assert.notEqual(denied.status, 0);
  assert.match(denied.stderr, /count_and_time_acceptance_required/);
  const accepted = spawnSync(process.execPath, [...args, "--accept-count-and-time-limits"], { encoding: "utf8" });
  assert.notEqual(accepted.status, 0);
  assert.match(accepted.stderr, /missing-designer|ENOENT/);
});

it("external: reject conflicting budgets before preflight and preserve the original authorization", async t => {
  const { budgetPolicy, ...options } = await fixture(t);
  const first = await runV02CFourRoleTask({ ...options, budgetPolicy, maxStagesToExecute: 1 });
  assert.equal(first.paused, true);
  const resume = { ...options, taskId: first.taskId };
  for (const conflict of [
    { countAndTimeLimitsAccepted: false },
    { enforcementMode: "strict_monetary" as const, maxBudgetUsd: 1, estimatedAttemptCostUsd: 0.2 },
    { ...budgetPolicy, maxBudgetUsd: 0.005, estimatedAttemptCostUsd: 0.005 },
  ]) {
    const result = await resumeV02CFourRoleTask({
      ...resume, budgetPolicy: conflict,
      // If prepareRoles runs at all this would fail with preflight_failed.
      external: { ...options.external, authorized: false },
    });
    assert.equal(result.report?.failureCode, "config_snapshot_mismatch");
    assert.equal(result.report.usage.roleStarts, 1);
    assert.equal(result.report.usage.monetary.countAndTimeLimitsAccepted, true);
    assert.equal(result.detail?.attempts.length, 1);
  }
  const next = await resumeV02CFourRoleTask({ ...resume, budgetPolicy, maxStagesToExecute: 1 });
  assert.equal(next.paused, true);
  const completed = await resumeV02CFourRoleTask(resume);
  assert.equal(completed.report?.deliveryEligible, true);
  assert.equal(completed.report.usage.roleStarts, 4);
});

it("external: pre-launch timeout and failure release the reservation without erasing elapsed time", async t => {
  for (const timeout of [true, false]) {
    const options = await fixture(t);
    const capture = options.stateDbPath + ".capture";
    Object.assign(options.external.testHooks.designer.fakeCliInvocation.extraEnv, { FAKE_CODEX_CAPTURE_FILE: capture });
    const result = await runV02CFourRoleTask({
      ...options, budgetPolicy: { ...options.budgetPolicy, maxBudgetUsd: 1, estimatedAttemptCostUsd: 0.25 },
      limits: { maxStageMs: timeout ? 20 : 10_000 },
      testHooks: { async onStageStarted() {
        await new Promise(resolve => setTimeout(resolve, 60));
        if (!timeout) throw new Error("failure before execute");
      } },
    });
    const report = result.report;
    assert.equal(report?.failureCode, timeout ? "stage_timeout" : "verifier_error");
    assert.equal(existsSync(capture), false);
    assert.equal(report.participants?.length, 0);
    assert.equal(report.usage.roleStarts, 1);
    assert.equal(report.usage.cliLaunches, 0);
    assert.equal(report.usage.modelApiRequests, 0);
    assert.equal(report.usage.entries[0]?.settlementStatus, "released");
    assert.ok(report.usage.elapsedExecutionMs >= 20);
    assert.equal(report.usage.monetary.reservedCostUsd, 0);
    assert.equal(report.usage.monetary.remainingBudgetUsd, 1);
    assert.ok(isV02CFourRoleReport(report));
  }
});

it("external: local workspace preparation failure occurs before CLI dispatch", async t => {
  const options = await fixture(t);
  const oldTmp = process.env["TMPDIR"];
  try {
    const { report } = await runV02CFourRoleTask({
      ...options, budgetPolicy: { ...options.budgetPolicy, maxBudgetUsd: 1, estimatedAttemptCostUsd: 0.25 },
      testHooks: { onStageStarted() {
        // mkdtemp must fail because the temporary parent is an existing file.
        process.env["TMPDIR"] = options.stateDbPath;
      } },
    });
    assert.equal(report?.status, "failed");
    assert.equal(report.participants?.length, 0);
    assert.equal(report.usage.cliLaunches, 0);
    assert.equal(report.usage.modelApiRequests, 0);
    assert.equal(report.usage.monetary.remainingBudgetUsd, 1);
    assert.equal(report.usage.entries[0]?.settlementStatus, "released");
  } finally {
    if (oldTmp === undefined) delete process.env["TMPDIR"];
    else process.env["TMPDIR"] = oldTmp;
  }
});

// Recreate a migrated snapshot with pre-V04-C receipts and no extension values.
function restoreLegacyBudget(db: DatabaseSync) {
  const snapshot = db.prepare("SELECT json_remove(config_snapshot_json, '$.v02c.budgetPolicy') AS snapshot FROM tasks").get()?.["snapshot"];
  assert.ok(typeof snapshot === "string");
  const digest = createHash("sha256").update(snapshot).digest("hex");
  db.prepare("UPDATE tasks SET config_snapshot_json = ?").run(snapshot);
  db.prepare("UPDATE events SET payload_json = json_set(payload_json, '$.executionProfileDigest', ?) WHERE event_type = 'task_created'").run(digest);
  db.prepare(`UPDATE v02c_task_policies SET profile_binding = ?, budget_mode = NULL,
    count_time_accepted = NULL, hard_cap_enforced = NULL`).run("v1:" + digest);
  db.exec(`
    UPDATE events SET payload_json = json_remove(payload_json,
      '$.reservedCostUsd', '$.settledCostUsd', '$.costSource', '$.settlementStatus',
      '$.unknownCost', '$.cliLaunches', '$.releaseReservation', '$.confirmedNotStarted', '$.settlementDigest', '$.reservationDigest');
    UPDATE v02c_usage_ledger SET cli_launches = NULL, requested_model = NULL, returned_model = NULL,
      verified_upstream_model = NULL, model_verification_status = NULL, input_tokens = NULL, output_tokens = NULL,
      cache_read_tokens = NULL, cache_creation_tokens = NULL, total_tokens = NULL, usage_source = NULL,
      billing_mode = NULL, cost_source = NULL, settlement_status = NULL;
    UPDATE execution_attempts SET cost_usd = 0.0025 WHERE role = 'tester';
  `);
}

it("external: migrated API counts and completed participant evidence gate the next launch", async t => {
  for (const variant of ["legacy-control", "legacy-count", "legacy-unknown", "legacy-receipt", "legacy-missing", "missing", "malformed", "wrong-type", "wrong-run"]) {
    const { budgetPolicy, ...options } = await fixture(t);
    const first = await runV02CFourRoleTask({ ...options, budgetPolicy, maxStagesToExecute: 2 });
    assert.equal(first.paused, true);
    const db = new DatabaseSync(options.stateDbPath);
    try {
      if (variant.startsWith("legacy")) restoreLegacyBudget(db);
      if (variant === "legacy-count" || variant === "legacy-unknown") {
        db.prepare("UPDATE v02c_usage_ledger SET model_api_requests = ? WHERE role = 'tester'").run(variant === "legacy-count" ? 9999 : -1);
      } else if (variant === "legacy-receipt") {
        const receipt = db.prepare(`SELECT json_set(json_extract(artifact_refs_json, '$.participant'), '$.usage.apiRequestCount', 9999) AS data
          FROM execution_attempts WHERE role = 'tester'`).get()?.["data"];
        assert.ok(typeof receipt === "string");
        db.prepare("UPDATE execution_attempts SET artifact_refs_json = json_set(artifact_refs_json, '$.participant', ?) WHERE role = 'tester'").run(receipt);
      } else if (variant !== "legacy-control") {
        if (variant.endsWith("missing")) {
          db.exec("UPDATE execution_attempts SET artifact_refs_json = json_remove(artifact_refs_json, '$.participant') WHERE role = 'tester'");
        } else {
          const wrongRun = db.prepare(`SELECT json_set(json_extract(artifact_refs_json, '$.participant'), '$.runId', 'wrong-run') AS receipt
            FROM execution_attempts WHERE role = 'tester'`).get()?.["receipt"];
          assert.ok(typeof wrongRun === "string");
          db.prepare("UPDATE execution_attempts SET artifact_refs_json = json_set(artifact_refs_json, '$.participant', ?) WHERE role = 'tester'")
            .run(variant === "wrong-run" ? wrongRun : variant === "wrong-type" ? 123 : "{");
        }
      }
    } finally { db.close(); }
    const stages: string[] = [];
    const result = await resumeV02CFourRoleTask({ ...options, taskId: first.taskId,
      testHooks: { onStageStarted({ nodeType }) { stages.push(nodeType); } } });
    if (variant === "legacy-control") {
      assert.equal(result.report?.deliveryEligible, true, result.report?.stopReason);
      assert.equal(result.report.usage.entries.find(row => row.role === "tester")?.settledCostUsd, null);
      assert.ok(isV02CFourRoleReport(result.report));
      const forged = result.report.participants?.map(entry => entry.role !== "tester" ? entry
        : { ...entry, usage: { ...entry.usage, apiRequestCount: 9999 } });
      assert.equal(isV02CFourRoleReport({ ...result.report, participants: forged }), false);
      continue;
    }
    assert.deepEqual(stages, [], variant);
    assert.equal(result.report?.failureCode, "budget_ledger_mismatch", variant);
    assert.equal(result.report.deliveryEligible, false);
    assert.equal(result.detail?.task.status, "needs_inspection");
    assert.equal(result.detail.attempts.length, 2);
  }
});

it("external: refuse resume if tester API counts or known token evidence are altered", async t => {
  for (const change of ["model_api_requests = 9999", "total_tokens = NULL", "input_tokens = NULL"]) {
    const options = await fixture(t);
    const first = await runV02CFourRoleTask({ ...options, maxStagesToExecute: 2 });
    assert.equal(first.paused, true);
    const db = new DatabaseSync(options.stateDbPath);
    try {
      assert.equal(db.prepare("UPDATE v02c_usage_ledger SET " + change + " WHERE role = 'tester'").run().changes, 1);
    } finally { db.close(); }
    const resumed = await resumeV02CFourRoleTask({ ...options, taskId: first.taskId });
    assert.equal(resumed.report?.failureCode, "budget_ledger_mismatch", change);
    assert.equal(resumed.report.deliveryEligible, false);
    assert.equal(resumed.report.usage.roleStarts, 2);
  }
});

it("external adapters: seal designer and tester, resume, reject A and reverify B", async t => {
  const options = await fixture(t, "v02-rework");
  const first = await runV02CFourRoleTask({ ...options, maxStagesToExecute: 2 });
  assert.equal(first.paused, true, first.report?.orchestratorDecision + " " + first.report?.stopReason);
  const result = await resumeV02CFourRoleTask({ ...options, taskId: first.taskId });
  const report = result.report!;
  assert.equal(report.status, "passed", report.orchestratorDecision + " " + report.stopReason);
  assert.equal(report.executionMode, "fake_cli");
  assert.match(formatV02CFourRoleReportHuman(report), /DIAGNOSTIC ONLY/);
  assert.equal(report.simulated, true);
  assert.deepEqual(report.participants?.map(p => p.role), ["designer","tester","developer","developer","reviewer"]);
  assert.deepEqual(report.candidates.map(c => c.verificationPassed), [false,true]);
  assert.deepEqual(report.candidates.map(c => c.authorization.authorized), [false,true]);
  assert.equal(report.usage.programmaticVerifications, 2);
  assert.deepEqual(await readV02CReport(report.collabId, options.evidenceBaseDir), report);
  assert.equal(isV02CFourRoleReport({ ...report, executionMode: "real_cli", simulated: false }), false);
  assert.equal(isV02CFourRoleReport({ ...report, participants: [] }), false);
  for (const changed of [{ apiRequestCount: 9999 }, { totalTokens: null }]) {
    const participants: typeof report.participants = report.participants?.map(p => p.role !== "tester" ? p : { ...p, usage: { ...p.usage, ...changed } });
    assert.equal(isV02CFourRoleReport({ ...report, participants }), false);
  }
  const repeated = await resumeV02CFourRoleTask({ ...options, taskId: first.taskId });
  assert.equal(repeated.report?.collabId, report.collabId);
  const audit = () => auditV02Identity(report.collabId, options.evidenceBaseDir, options.stateDbPath);
  const verdict = await audit();
  assert.equal(verdict.strictIdentityPassed, false);
  assert.ok(verdict.blockers.includes("diagnostic_only"));
  assert.ok(verdict.blockers.includes("simulated"));
  assert.equal(verdict.attempts.length, 5);
  await writeFile(path.join(options.evidenceBaseDir, report.reportPath), JSON.stringify({ ...report, simulated: false }));
  await assert.rejects(audit(), /digest mismatch/);
});

it("external: a review defect after green tests still triggers fresh development, full verification and review", async t => {
  const options = await fixture(t);
  const review = options.external.testHooks.reviewer.fakeCliInvocation.extraEnv;
  const ok = review.FAKE_V02_JSON;
  review.FAKE_V02_JSON = JSON.stringify({
    verdict: "implementation_defect", summary: "AC-2: URL state handling needs correction.",
    criteria: criteria.map(({ id }) => ({ id, status: id === "AC-2" ? "fail" : "pass", evidence: "checked " + id })),
  });
  const first = await runV02CFourRoleTask({ ...options, maxStagesToExecute: 5 });
  assert.equal(first.paused, true, first.report?.orchestratorDecision);
  review.FAKE_V02_JSON = ok;
  const { report } = await resumeV02CFourRoleTask({ ...options, taskId: first.taskId });
  assert.equal(report?.status, "passed", report?.orchestratorDecision);
  assert.deepEqual(report.candidates.map(c => c.authorization.authorized), [false,true]);
  assert.equal(report.usage.programmaticVerifications, 2);
  assert.equal(report.usage.roleStartsByRole.reviewer, 2);
  assert.equal(report.usage.roleStartsByRole.developer, 2);
  assert.deepEqual(report.reworkHandoff?.failedCriteria, ["AC-2"]);
  assert.ok(isV02CFourRoleReport(report));
});

it("external: refuse empty, duplicate, injected and incomplete tester cases", () => {
  const cases = criteria.map(({ id }) => ({ criterionId: id, statuses: ["failed","uncertain","succeeded"] }));
  for (const rows of [[], cases.slice(1), [...cases.slice(1), cases[1]],
    cases.map(c => ({ ...c, code: "ignored" })), cases.map(c => ({ ...c, statuses: ["uncertain"] }))]) {
    assert.throws(() => parseCases({ cases: rows }, []));
  }
  assert.throws(() => parseCases({ cases }, cases));
});

it("external: reject missing authorization or changed connections before starting another role", async t => {
  const options = await fixture(t);
  const first = await runV02CFourRoleTask({ ...options, maxStagesToExecute: 1 });
  assert.equal(first.paused, true);
  const resume = () => resumeV02CFourRoleTask({ ...options, taskId: first.taskId });
  options.external.authorized = false;
  assert.equal((await resume()).report?.failureCode, "preflight_failed");
  options.external.authorized = true;
  options.external.envSources.developer.SOLOFORGE_V02_DEVELOPER_BASE_URL = "https://changed.invalid";
  assert.equal((await resume()).report?.failureCode, "config_snapshot_mismatch");
  options.external.envSources.developer.SOLOFORGE_V02_DEVELOPER_BASE_URL = "https://gateway.invalid/anthropic";
  const result = await resume();
  assert.equal(result.report?.status, "passed", result.report?.orchestratorDecision);
  assert.equal(result.report.usage.roleStarts, 4);
});

for (const [mode, code] of [
  ["stream_api_retry_timeout", "authentication_failed"],
  ["stream_false_success_401", "authentication_failed"], ["v02-429", "rate_limited"],
  ["v02-drift", "model_mismatch"], ["v02-forbidden", "hard_check_violation"], ["v02-overwrite", "hard_check_violation"], ["hang_with_child", "stage_timeout"],
] as const) {
  it("external: " + mode + " never triggers business rework", async t => {
    const options = await fixture(t, mode);
    if (mode === "hang_with_child") options.external.profiles.developer.policy.timeoutMs = 500;
    if (mode === "stream_api_retry_timeout") options.external.profiles.developer.policy.timeoutMs = 800;
    const { report } = await runV02CFourRoleTask(options);
    assert.equal(report?.failureCode, code, report?.orchestratorDecision);
    if (mode === "stream_api_retry_timeout") {
      assert.match(report.orchestratorDecision, /timeout.*status=401/);
      assert.equal(report.usage.roleStartsByRole.developer, 1);
      assert.equal(report.usage.safeRetryAttempts, 0);
    }
    assert.equal(report.deliveryEligible, false);
    assert.equal(report.usage.developerReworkRounds, 0);
    assert.equal(report.usage.programmaticVerifications, 0);
    assert.equal(report.usage.roleStartsByRole.reviewer, 0);
    assert.ok(!JSON.stringify(report).includes("synthetic-only-token"));
  });
}

it("external: an exhausted stage keeps its time limit and reports the preceding 401", async t => {
  const options = await fixture(t, "stream_api_retry_timeout");
  const { report } = await runV02CFourRoleTask({ ...options, limits: { maxStageMs: 2000 } });
  assert.equal(report?.failureCode, "stage_timeout", report?.orchestratorDecision);
  assert.match(report.orchestratorDecision, /HTTP 401/);
  assert.equal(report.deliveryEligible, false);
  assert.equal(report.usage.roleStartsByRole.developer, 1);
  assert.equal(report.usage.roleStartsByRole.reviewer, 0);
  assert.equal(report.usage.safeRetryAttempts, 0);
});

it("external: restart to supplement tests without replacing candidate or original scenarios", async t => {
  const options = await fixture(t);
  const hooks = options.external.testHooks;
  const review = hooks.reviewer.fakeCliInvocation.extraEnv;
  const ok = review.FAKE_V02_JSON;
  review.FAKE_V02_JSON = JSON.stringify({
    verdict: "insufficient_evidence", summary: "AC-3: check clearing via setFilter(null)",
    criteria: criteria.map(({ id }) => ({ id, status: id === "AC-3" ? "insufficient_evidence" : "pass", evidence: "checked " + id })),
  });
  const first = await runV02CFourRoleTask({ ...options, maxStagesToExecute: 5 });
  assert.equal(first.paused, true, first.report?.orchestratorDecision);
  review.FAKE_V02_JSON = ok;
  hooks.tester.fakeCliInvocation.extraEnv.FAKE_V02_JSON = JSON.stringify({
    cases: criteria.map(({ id }) => ({ criterionId: id, statuses: ["uncertain","succeeded","failed","failed"] })),
  });
  const { report } = await resumeV02CFourRoleTask({ ...options, taskId: first.taskId });
  assert.equal(report?.status, "passed", report?.orchestratorDecision);
  assert.equal(report.usage.roleStartsByRole.developer, 1);
  assert.equal(report.usage.roleStartsByRole.tester, 2);
  assert.equal(report.usage.roleStartsByRole.reviewer, 2);
  assert.equal(report.usage.programmaticVerifications, 2);
  assert.equal(report.candidates[0]?.verificationPlanVersions.length, 2);
  assert.ok(isV02CFourRoleReport(report));
});

it("external: modified candidate evidence blocks resume before review", async t => {
  const options = await fixture(t);
  const first = await runV02CFourRoleTask({ ...options, maxStagesToExecute: 4 });
  assert.ok(first.paused);
  const dev = (await readdir(options.evidenceBaseDir)).find(name => name.startsWith("dev-v02c-"));
  assert.ok(dev);
  await writeFile(path.join(options.evidenceBaseDir, dev, "candidate.diff"), "changed");
  const { report } = await resumeV02CFourRoleTask({ ...options, taskId: first.taskId });
  assert.equal(report?.deliveryEligible, false);
  assert.equal(report?.usage.roleStartsByRole.reviewer, 0);
});

it("external: cancellation stops running developer and does not start review", async t => {
  const options = await fixture(t, "hang_with_child");
  const controller = new AbortController();
  const childPidFile = path.join(options.evidenceBaseDir, "child.json");
  const hooks = { ...options.external.testHooks, developer: { ...options.external.testHooks.developer, childPidFile } };
  const timer = setInterval(() => { if (existsSync(childPidFile)) controller.abort(); }, 25);
  t.after(() => clearInterval(timer));
  options.external.profiles.developer.policy.timeoutMs = 4000;
  const { report } = await runV02CFourRoleTask({ ...options, signal: controller.signal,
    external: { ...options.external, testHooks: hooks } });
  assert.equal(report?.status, "cancelled", report?.orchestratorDecision);
  assert.equal(report.usage.roleStartsByRole.reviewer, 0);
  assert.equal(report.deliveryEligible, false);
});

it("external: malformed designer output stops before tester", async t => {
  const options = await fixture(t);
  options.external.testHooks.designer.fakeCliInvocation.extraEnv.FAKE_V02_JSON = "{}";
  const { report } = await runV02CFourRoleTask(options);
  assert.equal(report?.failureCode, "corrupted_output");
  assert.equal(report.usage.cliLaunches, 1);
  assert.notEqual(report.usage.entries[0]?.settlementStatus, "released");
  assert.equal(report.usage.roleStarts, 1);
});

it("external: unconfirmed exit preserves inspection block", async t => {
  const options = await fixture(t, "hang_with_child");
  const developer = { ...options.external.testHooks.developer, confirmExitProbe: async () => false };
  options.external.profiles.developer.policy.timeoutMs = 500;
  options.external.profiles.developer.policy.confirmExitTimeoutMs = 250;
  const result = await runV02CFourRoleTask({ ...options, external: {
    ...options.external, testHooks: { ...options.external.testHooks, developer },
  } });
  assert.equal(result.report?.failureCode, "exit_unconfirmed", result.report?.orchestratorDecision);
  assert.equal(result.report.taskStatus, "needs_inspection");
  assert.equal(result.report.usage.entries.at(-1)?.settlementStatus, "reserved");
  assert.equal(result.report.deliveryEligible, false);
  assert.equal(result.report.usage.roleStartsByRole.reviewer, 0);
});

it("external: strict policy cannot be satisfied by fake processes", async t => {
  const options = await fixture(t);
  const { report } = await runV02CFourRoleTask({ ...options, independencePolicy: "strict_cross_model" });
  assert.equal(report?.deliveryEligible, false);
  assert.equal(report?.failureCode, "cross_model_unverified", report?.orchestratorDecision);
  assert.equal(report?.independence?.autoDowngraded, false);
});

for (const [mode, reset] of [
  ["subscription-limit", /1:01 AM/],
  ["subscription-limit-curly", /6:02 AM/],
] as const) {
  it("external: " + mode + " stops at Designer without retry or delivery", async t => {
    const options = await fixture(t);
    Object.assign(options.external.testHooks.designer.fakeCliInvocation.extraEnv, { FAKE_CODEX_MODE: mode });
    const { report } = await runV02CFourRoleTask(options);
    assert.equal(report?.failureCode, "subscription_limit", report?.orchestratorDecision);
    assert.match(report.orchestratorDecision, reset);
    assert.equal(report.deliveryEligible, false);
    assert.equal(report.usage.roleStarts, 1);
    assert.equal(report.usage.developerReworkRounds, 0);
  });
}

it("external: metered Codex providers do not inherit subscription reset guidance", async t => {
  const options = await fixture(t);
  Object.assign(options.external.testHooks.tester.fakeCliInvocation.extraEnv, { FAKE_CODEX_MODE: "subscription-limit" });
  const { report } = await runV02CFourRoleTask(options);
  assert.equal(report?.failureCode, "failed", report?.orchestratorDecision);
  assert.equal(report.usage.roleStarts, 2);
  assert.equal(report.usage.roleStartsByRole.developer, 0);
  assert.equal(report.deliveryEligible, false);
});
