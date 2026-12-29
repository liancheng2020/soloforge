import { withTempDir } from "../helpers/tempDir.js";
import assert from "node:assert/strict";
import { access, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { CodexCliAdapter, parseCodexJsonlOutput } from "../../src/adapters/codexCliAdapter.js";
import { evaluateCrossModelIndependence } from "../../src/roles/crossModelIndependence.js";
import { loadExecutionProfileFromFile, validateExecutionProfile } from "../../src/config/executionConfig.js";
import { isProcessGroupAlive } from "../../src/adapters/processExecutor.js";
import {
  computeCandidateDigest, readCrossReviewReport, runIndependentReview, runIndependentReviewForTest,
  validateReviewFreshness,
} from "../../src/roles/reviewRunner.js";
import { runAdapterPreflight, runAgentTaskForTest, runOfflineTask } from "../../src/orchestration/runner.js";
import { isCrossReviewReport } from "../../src/types.js";
import { readWriterLockState } from "../../src/storage/writerLock.js";

import { waitForFile, runCliCommand } from "../helpers/cli.js";
import {
  FAKE_CLAUDE_SCRIPT, FAKE_CODEX_SCRIPT, CODEX_EXAMPLE_CONFIG, REVIEW_EXAMPLE_REPORT,
  makeFakeClaudeDeveloperProfile, makeFakeCodexReviewerProfile, makeParticipant,
} from "../helpers/reviewFixture.js";

describe("V01-C1 Codex CLI Adapter, Read-Only Review & Cross-Model Independence", () => {
  it("validates Codex CLI reviewer config, read-only policy, and example artifacts", async () => {
    const profile = await loadExecutionProfileFromFile(CODEX_EXAMPLE_CONFIG);
    assert.equal(profile.role, "reviewer");
    assert.equal(profile.tool.kind, "codex_cli");
    assert.equal(profile.tool.executable, "codex");
    assert.equal(profile.connection.protocol, "openai_responses_compatible");
    assert.equal(profile.policy.allowRealExecution, false);
    assert.equal(profile.policy.allowSendRepoContent, false);
    assert.equal(profile.policy.permissionMode, "plan");
    assert.deepEqual(profile.policy.allowedTools, ["Read"]);

    // Reject writable reviewer configuration
    const writableReview = validateExecutionProfile({
      ...profile,
      policy: { ...profile.policy, permissionMode: "acceptEdits", allowedTools: ["Read", "Edit"] },
    });
    assert.equal(writableReview.valid, false);

    // Reject mismatched protocol on codex_cli
    const wrongProtocol = validateExecutionProfile({
      ...profile,
      connection: { ...profile.connection, protocol: "anthropic_messages_compatible" },
    });
    assert.equal(wrongProtocol.valid, false);

    // Validate sanitized example report schema
    const rawExampleReport = JSON.parse(await readFile(REVIEW_EXAMPLE_REPORT, "utf8")) as unknown;
    assert.equal(isCrossReviewReport(rawExampleReport), true);
  });

  it("Codex CLI offline preflight covers capabilities, local codex binary, unconfirmed exit lock, and JSONL usage parsing", async () => {
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const reviewerProfile = makeFakeCodexReviewerProfile();
      const reviewerEnv = { SOLOFORGE_CODEX_REVIEW_KEY: "sk-fake-codex-review-key-12345" };

      // 1. Fake Codex ready
      const ready = await runAdapterPreflight(reviewerProfile, {
        evidenceBaseDir,
        envSource: reviewerEnv,
        internalHooks: {
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CODEX_SCRIPT],
          },
        },
      });
      assert.equal(ready.adapterName, "codex_cli");
      assert.equal(ready.executionMode, "fake_cli");
      assert.equal(ready.status, "ready");
      assert.equal(ready.cliVersion, "0.179.0");
      assert.equal(ready.capabilities.nonInteractivePrint, "verified");
      assert.equal(ready.capabilities.structuredJsonOutput, "verified");
      assert.equal(ready.capabilities.permissionControls, "verified");
      assert.equal(ready.capabilities.isolationFlags, "verified");
      assert.equal(ready.isolationAssessment.osSandbox.enforced, false);
      assert.equal(ready.isolationAssessment.effectiveMode, "supervised_degraded");

      // 2. Missing credential -> config_missing
      const missingCred = await runAdapterPreflight(reviewerProfile, {
        evidenceBaseDir,
        envSource: {},
        internalHooks: {
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CODEX_SCRIPT],
          },
        },
      });
      assert.equal(missingCred.status, "config_missing");
      assert.ok(missingCred.issues.some((i) => i.code === "missing_credential_env"));

      // 3. Incompatible old version
      const oldVer = await runAdapterPreflight(reviewerProfile, {
        evidenceBaseDir,
        envSource: reviewerEnv,
        internalHooks: {
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CODEX_SCRIPT],
            extraEnv: { FAKE_CODEX_VERSION: "0.50.0" },
          },
        },
      });
      assert.equal(oldVer.status, "incompatible_version");

      // 4. Missing required exec flag (--output-schema) -> capability_unverified
      const missingSchema = await runAdapterPreflight(reviewerProfile, {
        evidenceBaseDir,
        envSource: reviewerEnv,
        internalHooks: {
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CODEX_SCRIPT],
            extraEnv: { FAKE_CODEX_OMIT_EXEC_HELP_FLAGS: "--output-schema" },
          },
        },
      });
      assert.equal(missingSchema.status, "capability_unverified");
      assert.equal(missingSchema.capabilities.structuredJsonOutput, "unsupported");

      // 5. strict_isolated blocked honestly without OS sandbox
      const strictBlocked = await runAdapterPreflight(
        makeFakeCodexReviewerProfile({ isolationMode: "strict_isolated" }),
        {
          evidenceBaseDir,
          envSource: reviewerEnv,
          internalHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CODEX_SCRIPT],
            },
          },
        },
      );
      assert.equal(strictBlocked.status, "blocked");
      assert.equal(strictBlocked.isolationAssessment.effectiveMode, "blocked");
      assert.ok(strictBlocked.issues.some((i) => i.code === "isolation_unsupported"));

      // 6. Simulated missing executable -> not_installed
      const notInstalled = await runAdapterPreflight(reviewerProfile, {
        evidenceBaseDir,
        envSource: reviewerEnv,
        internalHooks: { simulateMissingExecutable: true },
      });
      assert.equal(notInstalled.status, "not_installed");

      // 7. Real local codex offline preflight (zero API calls; checks --version, --help, exec --help)
      const exampleProfile = await loadExecutionProfileFromFile(CODEX_EXAMPLE_CONFIG);
      const realLocalPreflight = await runAdapterPreflight(exampleProfile, {
        evidenceBaseDir,
        envSource: { PATH: process.env["PATH"] ?? "" },
      });
      assert.equal(realLocalPreflight.offlineOnly, true);
      if (realLocalPreflight.status !== "not_installed") {
        assert.equal(realLocalPreflight.executionMode, "real_cli");
        assert.equal(realLocalPreflight.capabilities.nonInteractivePrint, "verified");
        assert.equal(realLocalPreflight.capabilities.structuredJsonOutput, "verified");
        assert.equal(realLocalPreflight.capabilities.permissionControls, "verified");
        assert.equal(realLocalPreflight.capabilities.isolationFlags, "verified");
        assert.equal(realLocalPreflight.status, "config_missing");
      }

      // 8. Preflight exec_help unconfirmed exit persists writer lock
      const unconfirmedDir = path.join(tempRoot, "runs-unconfirmed");
      const unconfirmed = await runAdapterPreflight(reviewerProfile, {
        evidenceBaseDir: unconfirmedDir,
        timeoutMs: 250,
        killGraceMs: 80,
        envSource: reviewerEnv,
        internalHooks: {
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CODEX_SCRIPT],
            extraEnv: {
              FAKE_CODEX_HANG_EXEC_HELP_PID_FILE: path.join(tempRoot, "hang-exec-help.json"),
            },
          },
          preflightConfirmExitProbe: async (_pid, stage) => stage !== "exec_help",
        },
      });
      assert.equal(unconfirmed.status, "blocked");
      assert.ok(unconfirmed.unconfirmedExit !== null);
      const lockState = await readWriterLockState(unconfirmedDir);
      assert.equal(lockState?.status, "blocked_unconfirmed_exit");
    });

    // 9. parseCodexJsonlOutput edge cases: partial tokens, gateway zero cost, corrupted JSONL
    const partialUsage = parseCodexJsonlOutput(
      [
        JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100 } }),
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "{}" } }),
      ].join("\n"),
      1,
      0.5,
      "real_cli",
    );
    assert.ok(partialUsage !== null);
    assert.equal(partialUsage.usage.inputTokens, 100);
    assert.equal(partialUsage.usage.outputTokens, null);
    assert.equal(partialUsage.usage.totalTokens, null);
    assert.equal(partialUsage.usage.apiRequestCount, null);

    const gatewayZero = parseCodexJsonlOutput(
      JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 200, output_tokens: 50 },
        total_cost_usd: 0,
      }),
      1,
      0.5,
      "real_cli",
      { viaGateway: true },
    );
    assert.ok(gatewayZero !== null);
    assert.equal(gatewayZero.usage.totalTokens, 250);
    assert.equal(gatewayZero.cost.totalUsd, null);
    assert.equal(gatewayZero.cost.costBasis, "unknown");
    assert.equal(gatewayZero.cost.cliReportedUsd, 0);

    assert.equal(parseCodexJsonlOutput("not-json\n", 1, 0.5, "real_cli"), null);
    assert.equal(new CodexCliAdapter().name, "codex_cli");
  });

  it("enforces role, env, config, and developer-chat isolation during read-only independent review", async () => {
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const devProfile = makeFakeClaudeDeveloperProfile();
      const devMarker = "DEVELOPER_PRIVATE_SELF_ASSESSMENT_DO_NOT_LEAK";
      const devReport = await runAgentTaskForTest(
        {
          profile: devProfile,
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
        },
        {
          envSource: {
            PATH: process.env["PATH"] ?? "",
            SOLOFORGE_DEV_SECRET: "sk-ant-dev-secret-999999999",
          },
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: {
              FAKE_CLAUDE_MODE: "fix_valid_verified",
              FAKE_CLAUDE_RESULT_TEXT: `Fixed src/tags.mjs (${devMarker})`,
            },
          },
        },
      );
      assert.equal(devReport.status, "passed");
      assert.ok(devReport.textResponse?.includes(devMarker));

      const captureFile = path.join(tempRoot, "codex-capture.json");
      const reviewerProfile = makeFakeCodexReviewerProfile({ strictModelVerification: false });
      const reviewReport = await runIndependentReviewForTest(
        {
          reviewerProfile,
          developerReportPath: devReport.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: {
            PATH: process.env["PATH"] ?? "",
            SOLOFORGE_CODEX_REVIEW_KEY: "sk-proj-codex-reviewer-secret-88888",
            ANTHROPIC_API_KEY: "sk-ant-parent-should-never-leak-77777",
            SOLOFORGE_DEV_SECRET: "sk-ant-dev-should-never-leak-66666",
          },
        },
        {
          adapterHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CODEX_SCRIPT],
              extraEnv: {
                FAKE_CODEX_MODE: "approve",
                FAKE_CODEX_CAPTURE_FILE: captureFile,
                FAKE_CODEX_RETURNED_MODEL: "gpt-5.3-codex",
              },
            },
          },
        },
      );

      assert.equal(reviewReport.status, "passed");
      assert.equal(reviewReport.failureCode, null);
      assert.equal(reviewReport.programmaticVerificationPassed, true);
      assert.equal(reviewReport.readOnlyCheck?.readOnlyIntact, true);
      assert.equal(reviewReport.independence.passed, true);
      assert.equal(reviewReport.independence.effectiveLevel, "independent_session_only");
      assert.equal(reviewReport.independence.differentTools, true);
      assert.equal(reviewReport.independence.differentSessions, true);
      assert.equal(reviewReport.independence.differentModels, true);
      assert.equal(reviewReport.independence.differentModelFamilies, true);
      assert.equal(reviewReport.independence.autoDowngraded, false);
      assert.equal(reviewReport.review?.verdict, "approve");

      const captured = JSON.parse(await readFile(captureFile, "utf8")) as {
        argv: string[];
        stdinPrompt: string;
        home: string;
        codexHome: string;
        hasOpenAiApiKey: boolean;
        hasAnthropicLeak: boolean;
        outputSchemaValid: boolean;
      };
      // Verified local Codex CLI grammar: -a never MUST precede exec
      const aIdx = captured.argv.indexOf("-a");
      const execIdx = captured.argv.indexOf("exec");
      assert.ok(aIdx !== -1 && execIdx !== -1 && aIdx < execIdx);
      assert.equal(captured.argv[aIdx + 1], "never");
      assert.ok(captured.argv.includes("--sandbox"));
      assert.equal(captured.argv[captured.argv.indexOf("--sandbox") + 1], "read-only");
      assert.ok(captured.argv.includes("--ephemeral"));
      assert.ok(captured.argv.includes("--ignore-user-config"));
      assert.ok(captured.argv.includes("--ignore-rules"));
      assert.ok(captured.argv.includes("--skip-git-repo-check"));
      assert.ok(captured.argv.includes("--no-subagents"));
      assert.ok(captured.argv.includes("--json"));
      assert.ok(captured.argv.includes("-"));
      // Forbidden flags must NEVER appear
      for (const bad of [
        "--dangerously-bypass-approvals-and-sandbox",
        "--approve-for-me",
        "--trust",
        "workspace-write",
        "danger-full-access",
      ]) {
        assert.ok(!captured.argv.includes(bad), `Forbidden flag present: ${bad}`);
      }
      assert.equal(captured.outputSchemaValid, true);
      assert.equal(captured.hasOpenAiApiKey, true);
      assert.equal(captured.hasAnthropicLeak, false);
      assert.ok(captured.codexHome.includes("soloforge-v01c-reviewer-config-"));
      assert.equal(captured.home, captured.codexHome);
      // Developer chat/self-assessment MUST NOT be injected into reviewer prompt
      assert.ok(!captured.stdinPrompt.includes(devMarker));
      assert.ok(captured.stdinPrompt.includes("src/tags.mjs"));
      assert.ok(captured.stdinPrompt.includes("Baseline:"));
      assert.ok(captured.stdinPrompt.includes("Candidate:"));

      // Re-read saved v01-c.1 report via API and CLI
      const reread = await readCrossReviewReport(reviewReport.reviewId, evidenceBaseDir);
      assert.deepEqual(reread, reviewReport);
      const cliReport = await runCliCommand([
        "report",
        reviewReport.reviewId,
        "--evidence-dir",
        evidenceBaseDir,
        "--json",
      ]);
      assert.equal(cliReport.exitCode, 0);
      assert.deepEqual(JSON.parse(cliReport.stdout), reviewReport);
      assert.equal(await readWriterLockState(evidenceBaseDir), null);
    });
  });

  it("Counterexamples 1-4: strict cross-model independence blocks same-model, same-family, gateway-echo, and unverified identities without auto-downgrade", async () => {
    const devVerifiedGemini = makeParticipant({
      role: "developer",
      runId: "run-dev-1",
      adapterName: "claude_code_cli",
      requestedModel: "gemini-2.5-pro",
      returnedModel: "gemini-2.5-pro",
      verifiedUpstreamModel: "gemini-2.5-pro-001",
      verificationStatus: "verified",
    });
    const revVerifiedOpenAi = makeParticipant({
      role: "reviewer",
      runId: "review-1",
      adapterName: "codex_cli",
      requestedModel: "gpt-5.3-codex",
      returnedModel: "gpt-5.3-codex",
      verifiedUpstreamModel: "gpt-5.3-codex",
      verificationStatus: "verified",
    });

    // Positive baseline: verified distinct tools + sessions + models + canonical families
    const strictPass = evaluateCrossModelIndependence(
      devVerifiedGemini,
      revVerifiedOpenAi,
      "strict_cross_model",
    );
    assert.equal(strictPass.passed, true);
    assert.equal(strictPass.effectiveLevel, "strict_cross_model_verified");
    assert.equal(strictPass.differentTools, true);
    assert.equal(strictPass.differentSessions, true);
    assert.equal(strictPass.differentModels, true);
    assert.equal(strictPass.differentModelFamilies, true);
    assert.equal(strictPass.autoDowngraded, false);

    // Counterexample 1: Different CLIs using the SAME concrete model (or pure version snapshot)
    const revSameModel = makeParticipant({
      role: "reviewer",
      runId: "review-2",
      adapterName: "codex_cli",
      requestedModel: "gemini-2.5-pro",
      returnedModel: "gemini-2.5-pro",
      verifiedUpstreamModel: "gemini-2.5-pro",
      verificationStatus: "verified",
    });
    const sameModelCheck = evaluateCrossModelIndependence(
      devVerifiedGemini,
      revSameModel,
      "strict_cross_model",
    );
    assert.equal(sameModelCheck.passed, false);
    assert.equal(sameModelCheck.failureCode, "same_model_not_independent");
    assert.equal(sameModelCheck.differentTools, true);
    assert.equal(sameModelCheck.differentModels, false);
    assert.equal(sameModelCheck.autoDowngraded, false);

    // Counterexample 2a: Different model names in the SAME canonical family (gemini-2.5-pro vs gemini-2.5-flash)
    const revSameFamilyGemini = makeParticipant({
      role: "reviewer",
      runId: "review-3",
      adapterName: "codex_cli",
      requestedModel: "gemini-2.5-flash",
      returnedModel: "gemini-2.5-flash",
      verifiedUpstreamModel: "gemini-2.5-flash",
      verificationStatus: "verified",
    });
    const sameFamilyGemini = evaluateCrossModelIndependence(
      devVerifiedGemini,
      revSameFamilyGemini,
      "strict_cross_model",
    );
    assert.equal(sameFamilyGemini.passed, false);
    assert.equal(sameFamilyGemini.failureCode, "same_model_family_not_independent");
    assert.equal(sameFamilyGemini.differentModels, true);
    assert.equal(sameFamilyGemini.differentModelFamilies, false);
    assert.equal(sameFamilyGemini.autoDowngraded, false);

    // Counterexample 2b: OpenAI same canonical family across naming schemes (gpt-5.3-codex vs o3-mini)
    const devOpenAiO3 = makeParticipant({
      role: "developer",
      runId: "run-dev-o3",
      adapterName: "claude_code_cli",
      requestedModel: "o3-mini",
      returnedModel: "o3-mini",
      verifiedUpstreamModel: "o3-mini",
      verificationStatus: "verified",
    });
    const sameFamilyOpenAi = evaluateCrossModelIndependence(
      devOpenAiO3,
      revVerifiedOpenAi,
      "strict_cross_model",
    );
    assert.equal(sameFamilyOpenAi.passed, false);
    assert.equal(sameFamilyOpenAi.failureCode, "same_model_family_not_independent");
    assert.equal(sameFamilyOpenAi.developerCanonicalFamily, "openai");
    assert.equal(sameFamilyOpenAi.reviewerCanonicalFamily, "openai");
    assert.equal(sameFamilyOpenAi.autoDowngraded, false);

    // Counterexample 3: Gateway echoing only requested alias -> unverified, NO auto-downgrade
    const devGatewayEcho = makeParticipant({
      role: "developer",
      runId: "run-dev-gw",
      adapterName: "claude_code_cli",
      requestedModel: "gemini-2.5-pro",
      returnedModel: "gemini-2.5-pro",
      verifiedUpstreamModel: null,
      verificationStatus: "unverified_gateway_echo",
    });
    const gatewayEchoCheck = evaluateCrossModelIndependence(
      devGatewayEcho,
      revVerifiedOpenAi,
      "strict_cross_model",
    );
    assert.equal(gatewayEchoCheck.passed, false);
    assert.equal(gatewayEchoCheck.failureCode, "cross_model_unverified");
    assert.equal(gatewayEchoCheck.developerModelVerified, false);
    assert.equal(gatewayEchoCheck.autoDowngraded, false);

    // Counterexample 4: Reviewer missing model or simulated_unverified or alias_mismatch -> unverified, NO auto-downgrade
    const revMissingModel = makeParticipant({
      role: "reviewer",
      runId: "review-missing",
      adapterName: "codex_cli",
      requestedModel: "gpt-5.3-codex",
      returnedModel: null,
      verifiedUpstreamModel: null,
      verificationStatus: "unverified_missing_model",
    });
    const missingCheck = evaluateCrossModelIndependence(
      devVerifiedGemini,
      revMissingModel,
      "strict_cross_model",
    );
    assert.equal(missingCheck.passed, false);
    assert.equal(missingCheck.failureCode, "cross_model_unverified");
    assert.equal(missingCheck.autoDowngraded, false);

    // End-to-end verification under default strict_cross_model with Fake CLI (simulated_unverified, same model, same family)
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const devReport = await runAgentTaskForTest(
        {
          profile: makeFakeClaudeDeveloperProfile({ requestedModel: "gemini-2.5-pro" }),
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
        },
        {
          envSource: { PATH: process.env["PATH"] ?? "", SOLOFORGE_DEV_SECRET: "sk-dev-secret-11111" },
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "fix_valid_verified" },
          },
        },
      );

      const env = { PATH: process.env["PATH"] ?? "", SOLOFORGE_CODEX_REVIEW_KEY: "sk-codex-secret-11111" };

      // E2E Counterexample 1: Same model across Claude + Codex
      const e2eSameModel = await runIndependentReviewForTest(
        {
          reviewerProfile: makeFakeCodexReviewerProfile({
            requestedModel: "gemini-2.5-pro",
            expectedModelFamily: "gemini",
          }),
          developerReportPath: devReport.runId,
          independencePolicy: "strict_cross_model",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: env,
        },
        {
          adapterHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CODEX_SCRIPT],
              extraEnv: { FAKE_CODEX_MODE: "approve", FAKE_CODEX_RETURNED_MODEL: "gemini-2.5-pro" },
            },
          },
        },
      );
      assert.equal(e2eSameModel.status, "blocked");
      assert.equal(e2eSameModel.failureCode, "same_model_not_independent");
      assert.equal(e2eSameModel.independence.autoDowngraded, false);

      // E2E Counterexample 2: Same family (gemini-2.5-pro vs gemini-2.5-flash)
      const e2eSameFamily = await runIndependentReviewForTest(
        {
          reviewerProfile: makeFakeCodexReviewerProfile({
            requestedModel: "gemini-2.5-flash",
            expectedModelFamily: "gemini",
          }),
          developerReportPath: devReport.runId,
          independencePolicy: "strict_cross_model",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: env,
        },
        {
          adapterHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CODEX_SCRIPT],
              extraEnv: { FAKE_CODEX_MODE: "approve", FAKE_CODEX_RETURNED_MODEL: "gemini-2.5-flash" },
            },
          },
        },
      );
      assert.equal(e2eSameFamily.status, "blocked");
      assert.equal(e2eSameFamily.failureCode, "same_model_family_not_independent");
      assert.equal(e2eSameFamily.independence.autoDowngraded, false);

      // E2E Counterexample 4: Different families (gemini vs openai) but Fake CLI is simulated_unverified -> strict blocks, never auto-downgrades
      const e2eUnverified = await runIndependentReviewForTest(
        {
          reviewerProfile: makeFakeCodexReviewerProfile(),
          developerReportPath: devReport.runId,
          independencePolicy: "strict_cross_model",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: env,
        },
        {
          adapterHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CODEX_SCRIPT],
              extraEnv: { FAKE_CODEX_MODE: "approve", FAKE_CODEX_RETURNED_MODEL: "gpt-5.3-codex" },
            },
          },
        },
      );
      assert.equal(e2eUnverified.status, "blocked");
      assert.equal(e2eUnverified.failureCode, "cross_model_unverified");
      assert.equal(e2eUnverified.independence.autoDowngraded, false);
    });
  });

  it("Counterexamples 5 & 6: blocks reviewer workspace writes/symlinks and rejects empty, plain-text, malformed, or corrupted review outputs", async () => {
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const devReport = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      assert.equal(devReport.status, "passed");
      const reviewerProfile = makeFakeCodexReviewerProfile();
      const env = { PATH: process.env["PATH"] ?? "", SOLOFORGE_CODEX_REVIEW_KEY: "sk-codex-key-22222" };

      const runMode = (mode: string) =>
        runIndependentReviewForTest(
          {
            reviewerProfile,
            developerReportPath: devReport.runId,
            independencePolicy: "independent_session",
            evidenceBaseDir,
            explicitRealExecutionAuthorized: true,
            reviewerEnvSource: env,
          },
          {
            adapterHooks: {
              fakeCliInvocation: {
                executable: process.execPath,
                prefixArgs: [FAKE_CODEX_SCRIPT],
                extraEnv: { FAKE_CODEX_MODE: mode },
              },
            },
          },
        );

      // Counterexample 5a: Reviewer illegally modifies src/tags.mjs even while returning approve
      const modified = await runMode("modify_workspace");
      assert.equal(modified.status, "blocked");
      assert.equal(modified.failureCode, "reviewer_workspace_modified");
      assert.equal(modified.readOnlyCheck?.readOnlyIntact, false);
      assert.ok(modified.readOnlyCheck?.modifiedFiles.includes("src/tags.mjs"));

      // Counterexample 5b: Reviewer illegally creates symlink
      const symlinked = await runMode("symlink_workspace");
      assert.equal(symlinked.status, "blocked");
      assert.equal(symlinked.failureCode, "reviewer_workspace_modified");
      assert.equal(symlinked.readOnlyCheck?.readOnlyIntact, false);
      assert.ok((symlinked.readOnlyCheck?.symlinkViolations.length ?? 0) > 0);

      // Counterexample 6a: Empty review text
      const empty = await runMode("empty_text");
      assert.equal(empty.status, "failed");
      assert.equal(empty.failureCode, "invalid_review_output");

      // Counterexample 6b: Plain-text self-approval without structured JSON
      const plain = await runMode("plain_text_approve");
      assert.equal(plain.status, "failed");
      assert.equal(plain.failureCode, "invalid_review_output");

      // Counterexample 6c: Malformed structured review JSON (empty checkedCriteria)
      const malformed = await runMode("malformed_review_json");
      assert.equal(malformed.status, "failed");
      assert.equal(malformed.failureCode, "invalid_review_output");

      // Counterexample 6d: Corrupted non-JSONL stdout
      const corrupted = await runMode("corrupted_jsonl");
      assert.equal(corrupted.status, "failed");
      assert.equal(corrupted.failureCode, "corrupted_output");
    });
  });

  it("Counterexample 7: enforces timeout, active cancel, unconfirmed exit lock, and special-format credential/URL redaction", async () => {
    // 7a. Timeout & active cancel reap parent + grandchild
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const devReport = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const env = { PATH: process.env["PATH"] ?? "", SOLOFORGE_CODEX_REVIEW_KEY: "sk-codex-key-33333" };

      const timeoutPidFile = path.join(tempRoot, "timeout-pids.json");
      const timedOut = await runIndependentReviewForTest(
        {
          reviewerProfile: makeFakeCodexReviewerProfile({ timeoutMs: 300, killGraceMs: 100 }),
          developerReportPath: devReport.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: env,
        },
        {
          adapterHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CODEX_SCRIPT],
              extraEnv: {
                FAKE_CODEX_MODE: "hang_with_child",
                FAKE_CODEX_CHILD_PID_FILE: timeoutPidFile,
              },
            },
          },
        },
      );
      assert.equal(timedOut.status, "timed_out");
      assert.equal(timedOut.failureCode, "timed_out");
      assert.equal(timedOut.reviewerExecution?.exitConfirmed, true);
      const timeoutPids = JSON.parse(await readFile(timeoutPidFile, "utf8")) as {
        parentPid: number;
        childPid: number | null;
      };
      assert.equal(isProcessGroupAlive(timeoutPids.parentPid), false);
      if (timeoutPids.childPid !== null) {
        assert.equal(isProcessGroupAlive(timeoutPids.childPid), false);
      }
      assert.equal(await readWriterLockState(evidenceBaseDir), null);

      // Active cancel
      const cancelPidFile = path.join(tempRoot, "cancel-pids.json");
      const controller = new AbortController();
      const cancelPromise = runIndependentReviewForTest(
        {
          reviewerProfile: makeFakeCodexReviewerProfile({ timeoutMs: 15_000, killGraceMs: 100 }),
          developerReportPath: devReport.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          signal: controller.signal,
          reviewerEnvSource: env,
        },
        {
          adapterHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CODEX_SCRIPT],
              extraEnv: {
                FAKE_CODEX_MODE: "hang_with_child",
                FAKE_CODEX_CHILD_PID_FILE: cancelPidFile,
              },
            },
          },
        },
      );
      const cancelPidsRaw = await waitForFile(cancelPidFile, 5_000);
      controller.abort();
      const cancelled = await cancelPromise;
      assert.equal(cancelled.status, "cancelled");
      assert.equal(cancelled.failureCode, "cancelled");
      const cancelPids = JSON.parse(cancelPidsRaw) as { parentPid: number; childPid: number | null };
      assert.equal(isProcessGroupAlive(cancelPids.parentPid), false);
      if (cancelPids.childPid !== null) {
        assert.equal(isProcessGroupAlive(cancelPids.childPid), false);
      }
      assert.equal(await readWriterLockState(evidenceBaseDir), null);
    });

    // 7b. Unconfirmed exit persists blocked writer lock and blocks subsequent review
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const devReport = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const env = { PATH: process.env["PATH"] ?? "", SOLOFORGE_CODEX_REVIEW_KEY: "sk-codex-key-44444" };
      const first = await runIndependentReviewForTest(
        {
          reviewerProfile: makeFakeCodexReviewerProfile({ timeoutMs: 250, killGraceMs: 80 }),
          developerReportPath: devReport.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: env,
        },
        {
          adapterHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CODEX_SCRIPT],
              extraEnv: { FAKE_CODEX_MODE: "hang_with_child" },
            },
            confirmExitProbe: async () => false,
          },
        },
      );
      assert.equal(first.status, "blocked");
      assert.equal(first.failureCode, "exit_unconfirmed");
      const lockState = await readWriterLockState(evidenceBaseDir);
      assert.equal(lockState?.status, "blocked_unconfirmed_exit");

      const second = await runIndependentReviewForTest(
        {
          reviewerProfile: makeFakeCodexReviewerProfile(),
          developerReportPath: devReport.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: env,
        },
        {
          adapterHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CODEX_SCRIPT],
              extraEnv: { FAKE_CODEX_MODE: "approve" },
            },
          },
        },
      );
      assert.equal(second.status, "blocked");
      assert.equal(second.failureCode, "writer_blocked_unconfirmed_exit");
    });

    // 7c. Special-format credential (quotes/backslash) + private gateway URL redaction across all artifacts
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const devReport = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const specialCred = 'codex"raw\\tok!99';
      const privateGatewayUrl = "https://codex-gw.internal.corp:9443/v1";
      const reviewReport = await runIndependentReviewForTest(
        {
          reviewerProfile: makeFakeCodexReviewerProfile({
            strictModelVerification: false,
            viaGateway: true,
            baseUrlEnvVar: "SOLOFORGE_CODEX_GW_URL",
            credentialEnvVar: "SOLOFORGE_CODEX_SPECIAL_KEY",
          }),
          developerReportPath: devReport.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: {
            PATH: process.env["PATH"] ?? "",
            SOLOFORGE_CODEX_GW_URL: privateGatewayUrl,
            SOLOFORGE_CODEX_SPECIAL_KEY: specialCred,
          },
        },
        {
          adapterHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CODEX_SCRIPT],
              extraEnv: { FAKE_CODEX_MODE: "secret_in_logs" },
            },
          },
        },
      );
      assert.equal(reviewReport.status, "passed");

      const artifacts = [
        path.join(evidenceBaseDir, reviewReport.evidence.reportPath),
        path.join(evidenceBaseDir, reviewReport.evidence.reviewerStdoutPath!),
        path.join(evidenceBaseDir, reviewReport.evidence.reviewerStderrPath!),
        path.join(evidenceBaseDir, reviewReport.evidence.reviewerPromptPath!),
      ];
      for (const filePath of artifacts) {
        const text = await readFile(filePath, "utf8");
        assert.ok(!text.includes(specialCred), `Raw credential leaked in ${filePath}`);
        assert.ok(!text.includes(JSON.stringify(specialCred).slice(1, -1)), `JSON-escaped credential leaked in ${filePath}`);
        assert.ok(!text.includes("codex-gw.internal.corp"), `Private gateway host leaked in ${filePath}`);
      }
      // Ensure redacted stdout JSONL remains parseable line-by-line
      const stdoutLines = (await readFile(path.join(evidenceBaseDir, reviewReport.evidence.reviewerStdoutPath!), "utf8"))
        .trim()
        .split(/\r?\n/);
      assert.ok(stdoutLines.length >= 2);
      for (const line of stdoutLines) {
        assert.doesNotThrow(() => JSON.parse(line));
      }
    });
  });

  it("Counterexample 8: failing programmatic tests and critical/high findings ALWAYS override reviewer approve verdict", async () => {
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const env = { PATH: process.env["PATH"] ?? "", SOLOFORGE_CODEX_REVIEW_KEY: "sk-codex-key-55555" };

      // 8a. Developer produced wrong_implementation (candidate assertions FAILED), reviewer claims approve
      const failedDev = await runOfflineTask({ scenario: "wrong_implementation", evidenceBaseDir });
      assert.equal(failedDev.status, "failed");
      assert.equal(failedDev.candidateAssertions?.status, "failed");

      const overriddenApprove = await runIndependentReviewForTest(
        {
          reviewerProfile: makeFakeCodexReviewerProfile({ strictModelVerification: false }),
          developerReportPath: failedDev.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: env,
        },
        {
          adapterHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CODEX_SCRIPT],
              extraEnv: { FAKE_CODEX_MODE: "approve" },
            },
          },
        },
      );
      assert.equal(overriddenApprove.programmaticVerificationPassed, false);
      assert.equal(overriddenApprove.review?.verdict, "approve");
      assert.equal(overriddenApprove.status, "failed");
      assert.equal(overriddenApprove.failureCode, "programmatic_verification_failed");

      // 8b. Developer tests passed, reviewer returns request_changes -> failed / review_changes_requested
      const passedDev = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const changesReq = await runIndependentReviewForTest(
        {
          reviewerProfile: makeFakeCodexReviewerProfile({ strictModelVerification: false }),
          developerReportPath: passedDev.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: env,
        },
        {
          adapterHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CODEX_SCRIPT],
              extraEnv: { FAKE_CODEX_MODE: "request_changes" },
            },
          },
        },
      );
      assert.equal(changesReq.status, "failed");
      assert.equal(changesReq.failureCode, "review_changes_requested");
      assert.equal(changesReq.review?.findings.length, 1);

      // 8c. Inconsistent reviewer output (verdict=approve + critical finding) -> orchestrator overrides
      const inconsistent = await runIndependentReviewForTest(
        {
          reviewerProfile: makeFakeCodexReviewerProfile({ strictModelVerification: false }),
          developerReportPath: passedDev.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: env,
        },
        {
          adapterHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CODEX_SCRIPT],
              extraEnv: { FAKE_CODEX_MODE: "approve_with_critical_finding" },
            },
          },
        },
      );
      assert.equal(inconsistent.status, "failed");
      assert.equal(inconsistent.failureCode, "review_changes_requested");
    });
  });

  it("Counterexample 9: candidate change during or after review invalidates review report (stale_review_candidate_changed)", async () => {
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const env = { PATH: process.env["PATH"] ?? "", SOLOFORGE_CODEX_REVIEW_KEY: "sk-codex-key-66666" };
      const devReport = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });

      // 9a. Candidate diff modified mid-review -> orchestrator immediately blocks with stale_review_candidate_changed
      const staleMidReview = await runIndependentReviewForTest(
        {
          reviewerProfile: makeFakeCodexReviewerProfile(),
          developerReportPath: devReport.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: env,
        },
        {
          adapterHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CODEX_SCRIPT],
              extraEnv: { FAKE_CODEX_MODE: "approve" },
            },
          },
          beforeReviewFinalize: async ({ developerDiffAbsPath }) => {
            assert.ok(developerDiffAbsPath !== null);
            const existing = await readFile(developerDiffAbsPath, "utf8");
            await writeFile(developerDiffAbsPath, `${existing}\n# candidate modified mid-review\n`, "utf8");
          },
        },
      );
      assert.equal(staleMidReview.status, "blocked");
      assert.equal(staleMidReview.failureCode, "stale_review_candidate_changed");

      // 9b. Candidate changes AFTER a passing review -> validateReviewFreshness rejects reuse
      const freshDev = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const passedReview = await runIndependentReviewForTest(
        {
          reviewerProfile: makeFakeCodexReviewerProfile({ strictModelVerification: false }),
          developerReportPath: freshDev.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: env,
        },
        {
          adapterHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CODEX_SCRIPT],
              extraEnv: { FAKE_CODEX_MODE: "approve" },
            },
          },
        },
      );
      assert.equal(passedReview.status, "passed");
      assert.equal(validateReviewFreshness(passedReview, passedReview.candidateDigest).fresh, true);

      const mutatedDigest = computeCandidateDigest({
        developerRunId: freshDev.runId,
        allowedPaths: ["src/tags.mjs"],
        diffText: "diff --git a/src/tags.mjs b/src/tags.mjs\n+mutated\n",
      });
      const freshness = validateReviewFreshness(passedReview, mutatedDigest);
      assert.equal(freshness.fresh, false);
      assert.equal(freshness.failureCode, "stale_review_candidate_changed");
    });
  });

  it("enforces fail-closed authorization, --repo rejection, and CLI review/report commands", async () => {
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const devReport = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const sentinelFile = path.join(tempRoot, "should-not-launch.json");

      // Missing explicitRealExecutionAuthorized -> blocked without launching Codex
      const unauth = await runIndependentReview({
        reviewerProfile: makeFakeCodexReviewerProfile({ allowRealExecution: true }),
        developerReportPath: devReport.runId,
        evidenceBaseDir,
        explicitRealExecutionAuthorized: false,
      });
      assert.equal(unauth.status, "blocked");
      assert.equal(unauth.failureCode, "real_execution_unauthorized");
      await assert.rejects(() => access(sentinelFile), /ENOENT/);

      // --repo rejected in V01-C1
      const repoBlocked = await runIndependentReview({
        reviewerProfile: makeFakeCodexReviewerProfile(),
        developerReportPath: devReport.runId,
        evidenceBaseDir,
        repoPath: tempRoot,
        explicitRealExecutionAuthorized: true,
      });
      assert.equal(repoBlocked.status, "blocked");
      assert.equal(repoBlocked.failureCode, "real_repo_rejected");

      // CLI review with fail-closed example config blocks cleanly with exitCode=1
      const cliReview = await runCliCommand([
        "review",
        "--developer-report",
        devReport.runId,
        "--config",
        CODEX_EXAMPLE_CONFIG,
        "--evidence-dir",
        evidenceBaseDir,
        "--json",
      ]);
      assert.equal(cliReview.exitCode, 1);
      const parsedCliReview = JSON.parse(cliReview.stdout) as unknown;
      assert.equal(isCrossReviewReport(parsedCliReview), true);
      if (isCrossReviewReport(parsedCliReview)) {
        assert.equal(parsedCliReview.status, "blocked");
        assert.equal(parsedCliReview.failureCode, "real_execution_unauthorized");
      }

      // CLI report reads sanitized example v01-c.1 report cleanly
      const cliExampleReport = await runCliCommand([
        "report",
        REVIEW_EXAMPLE_REPORT,
        "--json",
      ]);
      assert.equal(cliExampleReport.exitCode, 0);
      assert.equal(isCrossReviewReport(JSON.parse(cliExampleReport.stdout)), true);
    });
  });
});
