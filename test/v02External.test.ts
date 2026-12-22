import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { readV02CReport, isV02CFourRoleReport } from "../src/v02cReport.js";
import { formatV02CFourRoleReportHuman } from "../src/v02cDemo.js";
import { auditV02Identity } from "../src/v02IdentityAudit.js";
import { parseCases } from "../src/v02Roles.js";
import { it, type TestContext } from "node:test";
import { loadV02RealRoleProfiles } from "../src/v02RealExecution.js";
import { runV02CFourRoleTask, resumeV02CFourRoleTask } from "../src/v02cRunner.js";
import { V02B_FROZEN_ACCEPTANCE_CRITERIA as criteria } from "../src/v02bFixture.js";
import type { ExecutionProfile } from "../src/executionConfig.js";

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
  ["stream_false_success_401", "authentication_failed"], ["v02-429", "rate_limited"],
  ["v02-drift", "model_mismatch"], ["v02-forbidden", "hard_check_violation"], ["v02-overwrite", "hard_check_violation"], ["hang_with_child", "stage_timeout"],
] as const) {
  it("external: " + mode + " never triggers business rework", async t => {
    const options = await fixture(t, mode);
    if (mode === "hang_with_child") options.external.profiles.developer.policy.timeoutMs = 500;
    const { report } = await runV02CFourRoleTask(options);
    assert.equal(report?.failureCode, code, report?.orchestratorDecision);
    assert.equal(report.deliveryEligible, false);
    assert.equal(report.usage.developerReworkRounds, 0);
    assert.equal(report.usage.programmaticVerifications, 0);
    assert.equal(report.usage.roleStartsByRole.reviewer, 0);
    assert.ok(!JSON.stringify(report).includes("synthetic-only-token"));
  });
}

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
