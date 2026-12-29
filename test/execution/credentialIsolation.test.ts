import { withTempDir } from "../helpers/tempDir.js";
import assert from "node:assert/strict";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { CodexCliAdapter, evaluateCodexAccountSessionLoginStatus } from "../../src/adapters/codexCliAdapter.js";
import {
  runCollabPreflightAndDisclosureForTest, runMultiRoleCollabForTest,
} from "../../src/orchestration/collabRunner.js";
import { runDesignAnalysisForTest } from "../../src/roles/designRunner.js";
import {
  loadExecutionProfileFromFile, validateExecutionProfile, type ExecutionProfile,
} from "../../src/config/executionConfig.js";
import { runAdapterPreflight } from "../../src/orchestration/runner.js";
import { isCollabReport } from "../../src/types.js";

import {
  CODEX_DESIGNER_CHATGPT_CONFIG, CODEX_REVIEWER_DEEPSEEK_CONFIG, makeDeveloperProfile,
  fakeCodexInvocation, fakeClaudeInvocation,
} from "../helpers/collabFixture.js";

describe("V01-C2 Multi-Role Collaboration, Shared Acceptance Basis & Independence", () => {
  it("validates decoupled 4D example configs (ChatGPT subscription Designer + DeepSeek official Responses API Reviewer) and rejects unsafe auth/billing/provider mixes", async () => {
    const chatgptDesigner = await loadExecutionProfileFromFile(CODEX_DESIGNER_CHATGPT_CONFIG);
    assert.equal(chatgptDesigner.role, "designer");
    assert.equal(chatgptDesigner.tool.kind, "codex_cli");
    assert.equal(chatgptDesigner.connection.provider, "openai_direct");
    assert.equal(chatgptDesigner.connection.authType, "account_session_home_env");
    assert.equal(chatgptDesigner.connection.credentialEnvVar, null);
    assert.equal(chatgptDesigner.connection.sessionHomeEnvVar, "SOLOFORGE_CODEX_DESIGNER_HOME");
    assert.equal(chatgptDesigner.connection.billingMode, "subscription_quota");
    assert.equal(chatgptDesigner.model.requestedModel, "gpt-6.3-astra");
    assert.equal(chatgptDesigner.model.strictModelVerification, true);
    assert.equal(chatgptDesigner.policy.allowRealExecution, false);
    assert.equal(chatgptDesigner.policy.permissionMode, "plan");
    assert.deepEqual(chatgptDesigner.policy.allowedTools, ["Read"]);

    const deepseekReviewer = await loadExecutionProfileFromFile(CODEX_REVIEWER_DEEPSEEK_CONFIG);
    assert.equal(deepseekReviewer.role, "reviewer");
    assert.equal(deepseekReviewer.tool.kind, "codex_cli");
    assert.equal(deepseekReviewer.connection.provider, "deepseek_official");
    assert.equal(deepseekReviewer.connection.protocol, "openai_responses_compatible");
    assert.equal(deepseekReviewer.connection.baseUrl, "https://api.deepseek.com");
    assert.equal(deepseekReviewer.connection.authType, "api_key_env");
    assert.equal(deepseekReviewer.connection.credentialEnvVar, "DEEPSEEK_API_KEY");
    assert.equal(deepseekReviewer.connection.providerConfig?.id, "deepseek");
    assert.equal(deepseekReviewer.connection.providerConfig?.wireApi, "responses");
    assert.equal(deepseekReviewer.connection.providerConfig?.envKey, "DEEPSEEK_API_KEY");
    assert.equal(deepseekReviewer.connection.providerConfig?.requiresOpenAiAuth, false);
    assert.equal(deepseekReviewer.connection.billingMode, "api_pay_as_you_go");
    assert.equal(deepseekReviewer.model.requestedModel, "deepseek-flash");
    assert.equal(deepseekReviewer.model.strictModelVerification, true);
    assert.equal(deepseekReviewer.policy.allowRealExecution, false);
    assert.equal(deepseekReviewer.policy.permissionMode, "plan");
    assert.deepEqual(deepseekReviewer.policy.allowedTools, ["Read"]);

    // Reject mixing account_session_home_env with credentialEnvVar.
    const mixedAuth = validateExecutionProfile({
      ...chatgptDesigner,
      connection: {
        ...chatgptDesigner.connection,
        credentialEnvVar: "OPENAI_API_KEY",
      },
    });
    assert.equal(mixedAuth.valid, false);

    // Reject billingMode=subscription_quota on api_key_env.
    const wrongBilling = validateExecutionProfile({
      ...deepseekReviewer,
      connection: {
        ...deepseekReviewer.connection,
        billingMode: "subscription_quota",
      },
    });
    assert.equal(wrongBilling.valid, false);

    // Reject deprecated wireApi='chat' on custom providerConfig.
    const badWireApi = validateExecutionProfile({
      ...deepseekReviewer,
      connection: {
        ...deepseekReviewer.connection,
        providerConfig: {
          ...deepseekReviewer.connection.providerConfig!,
          wireApi: "chat",
        },
      },
    });
    assert.equal(badWireApi.valid, false);

    // Reject reusing OPENAI_API_KEY as custom providerConfig.envKey.
    const reusedOpenAiKey = validateExecutionProfile({
      ...deepseekReviewer,
      connection: {
        ...deepseekReviewer.connection,
        providerConfig: {
          ...deepseekReviewer.connection.providerConfig!,
          envKey: "OPENAI_API_KEY",
        },
      },
    });
    assert.equal(reusedOpenAiKey.valid, false);

    // Reject deepseek_official without providerConfig.
    const missingProviderCfg = validateExecutionProfile({
      ...deepseekReviewer,
      connection: {
        ...deepseekReviewer.connection,
        providerConfig: null,
      },
    });
    assert.equal(missingProviderCfg.valid, false);
  });

  it("enforces isolated CODEX_HOME security boundaries, offline login status preflight, and forbids cross-role session sharing", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceBaseDir = path.join(tmpDir, "evidence");
      const baseDesigner = await loadExecutionProfileFromFile(CODEX_DESIGNER_CHATGPT_CONFIG);
      const designerProfile: ExecutionProfile = {
        ...baseDesigner,
        model: { ...baseDesigner.model, strictModelVerification: false },
        policy: { ...baseDesigner.policy, allowRealExecution: true, allowSendRepoContent: true },
      };

      // 1. Unset SOLOFORGE_CODEX_DESIGNER_HOME -> config_missing.
      const unsetRes = await runAdapterPreflight(designerProfile, {
        evidenceBaseDir,
        envSource: {},
        internalHooks: { fakeCliInvocation: fakeCodexInvocation({}) },
      });
      assert.equal(unsetRes.status, "config_missing");
      assert.ok(unsetRes.issues.some((i) => i.code === "missing_session_home_env"));

      // 2. Rejects ~/.codex, $HOME, and current repository directory -> blocked (invalid_session_home).
      const personalCodexRes = await runAdapterPreflight(designerProfile, {
        evidenceBaseDir,
        envSource: { SOLOFORGE_CODEX_DESIGNER_HOME: path.join(os.homedir(), ".codex") },
        internalHooks: { fakeCliInvocation: fakeCodexInvocation({}) },
      });
      assert.equal(personalCodexRes.status, "blocked");
      assert.ok(personalCodexRes.issues.some((i) => i.code === "invalid_session_home" && i.message.includes(".codex")));

      const homeDirRes = await runAdapterPreflight(designerProfile, {
        evidenceBaseDir,
        envSource: { SOLOFORGE_CODEX_DESIGNER_HOME: os.homedir() },
        internalHooks: { fakeCliInvocation: fakeCodexInvocation({}) },
      });
      assert.equal(homeDirRes.status, "blocked");
      assert.ok(homeDirRes.issues.some((i) => i.code === "invalid_session_home"));

      const repoDirRes = await runAdapterPreflight(designerProfile, {
        evidenceBaseDir,
        envSource: { SOLOFORGE_CODEX_DESIGNER_HOME: process.cwd() },
        internalHooks: { fakeCliInvocation: fakeCodexInvocation({}) },
      });
      assert.equal(repoDirRes.status, "blocked");
      assert.ok(repoDirRes.issues.some((i) => i.code === "invalid_session_home"));

      // 3. Rejects overly permissive directory (mode 0755) -> blocked.
      const wideDir = path.join(tmpDir, "wide-codex-home");
      await mkdir(wideDir, { mode: 0o755 });
      await chmod(wideDir, 0o755);
      const wideRes = await runAdapterPreflight(designerProfile, {
        evidenceBaseDir,
        envSource: { SOLOFORGE_CODEX_DESIGNER_HOME: wideDir },
        internalHooks: { fakeCliInvocation: fakeCodexInvocation({}) },
      });
      assert.equal(wideRes.status, "blocked");
      assert.ok(wideRes.issues.some((i) => i.code === "invalid_session_home"));

      // 4. Valid 0700 isolated dir that is NOT logged in -> config_missing (account_session_not_logged_in).
      const cleanAuthDir = path.join(tmpDir, "designer-codex-auth");
      await mkdir(cleanAuthDir, { mode: 0o700 });
      await chmod(cleanAuthDir, 0o700);
      const notLoggedInRes = await runAdapterPreflight(designerProfile, {
        evidenceBaseDir,
        envSource: { SOLOFORGE_CODEX_DESIGNER_HOME: cleanAuthDir },
        internalHooks: { fakeCliInvocation: fakeCodexInvocation({}) },
      });
      assert.equal(notLoggedInRes.status, "config_missing");
      assert.ok(notLoggedInRes.issues.some((i) => i.code === "account_session_not_logged_in"));

      // 5. Logged-in 0700 isolated dir -> ready.
      await writeFile(path.join(cleanAuthDir, ".fake-logged-in"), "ok\n", "utf8");
      const readyRes = await runAdapterPreflight(designerProfile, {
        evidenceBaseDir,
        envSource: { SOLOFORGE_CODEX_DESIGNER_HOME: cleanAuthDir },
        internalHooks: { fakeCliInvocation: fakeCodexInvocation({}) },
      });
      assert.equal(readyRes.status, "ready");
      assert.equal(readyRes.sessionHomeCheck?.valid, true);

      // 6. Forbids two roles sharing the same physical isolated CODEX_HOME.
      const sharedReviewerProfile: ExecutionProfile = {
        ...designerProfile,
        role: "reviewer",
        connection: {
          ...designerProfile.connection,
          name: "reviewer-shared-home-attempt",
          sessionHomeEnvVar: "SOLOFORGE_CODEX_REVIEWER_HOME",
        },
      };
      const sharedPlan = await runCollabPreflightAndDisclosureForTest(
        {
          designerProfile,
          developerProfile: makeDeveloperProfile(),
          reviewerProfile: sharedReviewerProfile,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          designerEnvSource: { SOLOFORGE_CODEX_DESIGNER_HOME: cleanAuthDir },
          developerEnvSource: { SOLOFORGE_DEV_SECRET: "sk-dev-shared-check-1111" },
          reviewerEnvSource: { SOLOFORGE_CODEX_REVIEWER_HOME: cleanAuthDir },
        },
        {
          designerHooks: { fakeCliInvocation: fakeCodexInvocation({}) },
          developerHooks: { fakeCliInvocation: fakeClaudeInvocation({}) },
          reviewerHooks: { fakeCliInvocation: fakeCodexInvocation({}) },
        },
      );
      assert.equal(sharedPlan.isolationChecks.separateRoleConfigDirsGuaranteed, false);
      assert.equal(sharedPlan.readyForUserApproval, false);
      assert.ok(sharedPlan.blockers.some((b) => b.includes("Cross-role session isolation violation")));

      const blockedCollab = await runMultiRoleCollabForTest(
        {
          designerProfile,
          developerProfile: makeDeveloperProfile(),
          reviewerProfile: sharedReviewerProfile,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          designerEnvSource: { SOLOFORGE_CODEX_DESIGNER_HOME: cleanAuthDir },
          developerEnvSource: { SOLOFORGE_DEV_SECRET: "sk-dev-shared-check-1111" },
          reviewerEnvSource: { SOLOFORGE_CODEX_REVIEWER_HOME: cleanAuthDir },
          explicitRealExecutionAuthorized: true,
        },
        {
          designerHooks: {
            adapterHooks: { fakeCliInvocation: fakeCodexInvocation({ FAKE_CODEX_MODE: "design_ready" }) },
          },
          developerHooks: {
            fakeCliInvocation: fakeClaudeInvocation({ FAKE_CLAUDE_MODE: "fix_valid_verified" }),
          },
          reviewerHooks: {
            adapterHooks: {
              fakeCliInvocation: fakeCodexInvocation({ FAKE_CODEX_MODE: "approve_with_criteria_results" }),
            },
          },
        },
      );
      assert.equal(blockedCollab.status, "blocked");
      assert.equal(blockedCollab.failureCode, "role_permission_violation");
      assert.equal(blockedCollab.stoppedAtStage, "preflight");
      assert.equal(blockedCollab.roles.designer.executed, false);
    });
  });

  it("runs same Codex CLI with ChatGPT subscription Designer (gpt-6.3-astra) and DeepSeek official Responses API Reviewer (deepseek-flash) with strict isolation, billing split, and secret redaction", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceBaseDir = path.join(tmpDir, "evidence");
      const designerAuthDir = path.join(tmpDir, "designer-chatgpt-auth");
      await mkdir(designerAuthDir, { mode: 0o700 });
      await chmod(designerAuthDir, 0o700);
      await writeFile(path.join(designerAuthDir, ".fake-logged-in"), "ok\n", "utf8");

      const baseDesigner = await loadExecutionProfileFromFile(CODEX_DESIGNER_CHATGPT_CONFIG);
      const baseReviewer = await loadExecutionProfileFromFile(CODEX_REVIEWER_DEEPSEEK_CONFIG);
      const designerProfile: ExecutionProfile = {
        ...baseDesigner,
        model: { ...baseDesigner.model, strictModelVerification: false },
        policy: { ...baseDesigner.policy, allowRealExecution: true, allowSendRepoContent: true },
      };
      const developerProfile = makeDeveloperProfile({
        viaGateway: true,
        trustsUpstreamModelHeader: false,
        strictModelVerification: false,
      });
      const reviewerProfile: ExecutionProfile = {
        ...baseReviewer,
        model: { ...baseReviewer.model, strictModelVerification: false },
        policy: { ...baseReviewer.policy, allowRealExecution: true, allowSendRepoContent: true },
      };

      const deepseekSecret = "sk-deepseek-secret-token-987654";
      const devSecret = "sk-gemini-gateway-secret-123456";
      const designerCapturePath = path.join(tmpDir, "designer-dual-capture.json");
      const reviewerCapturePath = path.join(tmpDir, "reviewer-dual-capture.json");

      // 1. Offline multi-role preflight & disclosure shows distinct auth/billing & public DeepSeek URL.
      const plan = await runCollabPreflightAndDisclosureForTest(
        {
          designerProfile,
          developerProfile,
          reviewerProfile,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          designerEnvSource: { SOLOFORGE_CODEX_DESIGNER_HOME: designerAuthDir },
          developerEnvSource: { SOLOFORGE_DEV_SECRET: devSecret },
          reviewerEnvSource: { DEEPSEEK_API_KEY: deepseekSecret },
        },
        {
          designerHooks: { fakeCliInvocation: fakeCodexInvocation({}) },
          developerHooks: { fakeCliInvocation: fakeClaudeInvocation({}) },
          reviewerHooks: { fakeCliInvocation: fakeCodexInvocation({}) },
        },
      );
      assert.equal(plan.readyForUserApproval, true);
      assert.equal(plan.roles.designer.disclosure.connection.authType, "account_session_home_env");
      assert.equal(plan.roles.designer.disclosure.connection.billingMode, "subscription_quota");
      assert.equal(plan.roles.developer.disclosure.connection.billingMode, "gateway_billed");
      assert.equal(plan.roles.reviewer.disclosure.connection.authType, "api_key_env");
      assert.equal(plan.roles.reviewer.disclosure.connection.billingMode, "api_pay_as_you_go");
      assert.equal(plan.roles.reviewer.disclosure.connection.customProviderId, "deepseek");
      assert.equal(plan.roles.reviewer.disclosure.connection.customProviderEnvKey, "DEEPSEEK_API_KEY");
      assert.equal(plan.roles.reviewer.disclosure.connection.endpointDisplay, "https://api.deepseek.com");
      assert.ok(
        plan.roles.reviewer.preflight.isolationAssessment.cliPermissionRestrictions.enforcedFlags.includes(
          "--strict-config",
        ),
      );
      assert.equal(JSON.stringify(plan).includes(deepseekSecret), false);

      // 2. Full 3-role collaboration under explicit independent_session.
      const report = await runMultiRoleCollabForTest(
        {
          designerProfile,
          developerProfile,
          reviewerProfile,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          designerEnvSource: { SOLOFORGE_CODEX_DESIGNER_HOME: designerAuthDir },
          developerEnvSource: { SOLOFORGE_DEV_SECRET: devSecret },
          reviewerEnvSource: { DEEPSEEK_API_KEY: deepseekSecret },
          explicitRealExecutionAuthorized: true,
        },
        {
          designerHooks: {
            adapterHooks: {
              fakeCliInvocation: fakeCodexInvocation({
                FAKE_CODEX_MODE: "design_ready",
                FAKE_CODEX_CAPTURE_FILE: designerCapturePath,
                FAKE_CODEX_WRITE_SESSION_MARKER: "chatgpt-designer.marker",
              }),
            },
          },
          developerHooks: {
            fakeCliInvocation: fakeClaudeInvocation({ FAKE_CLAUDE_MODE: "fix_valid_gateway_echo" }),
          },
          reviewerHooks: {
            adapterHooks: {
              fakeCliInvocation: fakeCodexInvocation({
                FAKE_CODEX_MODE: "approve_with_criteria_results",
                FAKE_CODEX_CAPTURE_FILE: reviewerCapturePath,
              }),
            },
          },
        },
      );

      assert.equal(isCollabReport(report), true);
      assert.equal(report.status, "passed");
      assert.equal(report.deliveryEligible, true);
      assert.equal(report.independence?.effectiveLevel, "independent_session_only");
      assert.equal(report.independence?.autoDowngraded, false);

      // Distinct canonical families across all 3 roles (openai / gemini / deepseek).
      assert.equal(report.roles.designer.participant?.canonicalModelFamily, "openai");
      assert.equal(report.roles.developer.participant?.canonicalModelFamily, "gemini");
      assert.equal(report.roles.reviewer.participant?.canonicalModelFamily, "deepseek");

      // Explicit separation of subscription quota vs gateway vs official API billing.
      assert.equal(report.roles.designer.participant?.authType, "account_session_home_env");
      assert.equal(report.roles.designer.participant?.billingMode, "subscription_quota");
      assert.equal(report.roles.designer.participant?.cost.costBasis, "subscription_included");
      assert.equal(report.roles.designer.participant?.cost.totalUsd, null);

      assert.equal(report.roles.developer.participant?.billingMode, "gateway_billed");
      assert.equal(report.roles.reviewer.participant?.authType, "api_key_env");
      assert.equal(report.roles.reviewer.participant?.billingMode, "api_pay_as_you_go");
      assert.equal(report.roles.reviewer.participant?.cost.totalUsd, 0.0025);

      assert.equal(report.totals.totalCostUsd, null);
      assert.equal(report.totals.costComplete, false);
      assert.equal(report.totals.subscriptionQuotaLaunches, 1);
      assert.equal(report.totals.gatewayBilledLaunches, 1);
      assert.equal(report.totals.apiPayAsYouGoLaunches, 1);
      assert.equal(report.totals.apiPayAsYouGoCostComplete, true);
      assert.equal(report.totals.apiPayAsYouGoCostUsd, 0.0025);

      // Verify zero credential/config/session cross-contamination between Designer and Reviewer.
      const desCap = JSON.parse(await readFile(designerCapturePath, "utf8")) as {
        home: string;
        codexHome: string;
        hasIgnoreUserConfigFlag: boolean;
        hasStrictConfigFlag: boolean;
        hasOpenAiApiKey: boolean;
        hasDeepSeekApiKey: boolean;
        hasAnthropicLeak: boolean;
      };
      const revCap = JSON.parse(await readFile(reviewerCapturePath, "utf8")) as {
        home: string;
        codexHome: string;
        codexHomeEntries: string[];
        configToml: string | null;
        hasIgnoreUserConfigFlag: boolean;
        hasStrictConfigFlag: boolean;
        hasOpenAiApiKey: boolean;
        hasDeepSeekApiKey: boolean;
        hasAnthropicLeak: boolean;
      };
      assert.notEqual(desCap.home, desCap.codexHome);
      assert.equal(desCap.hasIgnoreUserConfigFlag, true);
      assert.equal(desCap.hasStrictConfigFlag, false);
      assert.equal(desCap.hasOpenAiApiKey, false);
      assert.equal(desCap.hasDeepSeekApiKey, false);
      assert.equal(desCap.hasAnthropicLeak, false);

      assert.notEqual(revCap.codexHome, desCap.codexHome);
      assert.equal(revCap.codexHomeEntries.includes("chatgpt-designer.marker"), false);
      assert.equal(revCap.hasStrictConfigFlag, true);
      assert.equal(revCap.hasIgnoreUserConfigFlag, false);
      assert.equal(revCap.hasDeepSeekApiKey, true);
      assert.equal(revCap.hasOpenAiApiKey, false);
      assert.equal(revCap.hasAnthropicLeak, false);
      assert.ok(revCap.configToml?.includes('model_provider = "deepseek"'));
      assert.ok(revCap.configToml?.includes('base_url = "https://api.deepseek.com"'));
      assert.ok(revCap.configToml?.includes('env_key = "DEEPSEEK_API_KEY"'));
      assert.ok(revCap.configToml?.includes('wire_api = "responses"'));
      assert.ok(revCap.configToml?.includes("requires_openai_auth = false"));

      // 3. DEEPSEEK_API_KEY leaked in Reviewer stdout/stderr is completely redacted from reports & logs.
      const secretTestReport = await runMultiRoleCollabForTest(
        {
          designerProfile,
          developerProfile,
          reviewerProfile,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          designerEnvSource: { SOLOFORGE_CODEX_DESIGNER_HOME: designerAuthDir },
          developerEnvSource: { SOLOFORGE_DEV_SECRET: devSecret },
          reviewerEnvSource: { DEEPSEEK_API_KEY: deepseekSecret },
          explicitRealExecutionAuthorized: true,
        },
        {
          designerHooks: {
            adapterHooks: { fakeCliInvocation: fakeCodexInvocation({ FAKE_CODEX_MODE: "design_ready" }) },
          },
          developerHooks: {
            fakeCliInvocation: fakeClaudeInvocation({ FAKE_CLAUDE_MODE: "fix_valid_gateway_echo" }),
          },
          reviewerHooks: {
            adapterHooks: { fakeCliInvocation: fakeCodexInvocation({ FAKE_CODEX_MODE: "secret_in_logs" }) },
          },
        },
      );
      assert.equal(secretTestReport.status, "passed");
      assert.equal(JSON.stringify(secretTestReport).includes(deepseekSecret), false);
      const reviewDisk = await readFile(
        path.join(evidenceBaseDir, secretTestReport.evidence.reviewReportPath!),
        "utf8",
      );
      assert.equal(reviewDisk.includes(deepseekSecret), false);
      assert.ok(reviewDisk.includes("[REDACTED]"));

      // 4. strict_cross_model still blocks without auto-downgrade under fake_cli.
      const strictBlocked = await runMultiRoleCollabForTest(
        {
          designerProfile,
          developerProfile,
          reviewerProfile,
          independencePolicy: "strict_cross_model",
          evidenceBaseDir,
          designerEnvSource: { SOLOFORGE_CODEX_DESIGNER_HOME: designerAuthDir },
          developerEnvSource: { SOLOFORGE_DEV_SECRET: devSecret },
          reviewerEnvSource: { DEEPSEEK_API_KEY: deepseekSecret },
          explicitRealExecutionAuthorized: true,
        },
        {
          designerHooks: {
            adapterHooks: { fakeCliInvocation: fakeCodexInvocation({ FAKE_CODEX_MODE: "design_ready" }) },
          },
          developerHooks: {
            fakeCliInvocation: fakeClaudeInvocation({ FAKE_CLAUDE_MODE: "fix_valid_gateway_echo" }),
          },
          reviewerHooks: {
            adapterHooks: {
              fakeCliInvocation: fakeCodexInvocation({ FAKE_CODEX_MODE: "approve_with_criteria_results" }),
            },
          },
        },
      );
      assert.equal(strictBlocked.status, "blocked");
      assert.equal(strictBlocked.failureCode, "cross_model_unverified");
      assert.equal(strictBlocked.deliveryEligible, false);
      assert.equal(strictBlocked.independence?.autoDowngraded, false);
    });
  });

  it("P1 Regression: strictly requires explicit ChatGPT account login across stdout and stderr, blocking API key, empty output, unknown auth, and contradictory status with redacted errors", async () => {
    // 1. Direct unit checks across stdout and stderr.
    const okStdout = evaluateCodexAccountSessionLoginStatus({
      exitCode: 0,
      stdout: "Logged in using ChatGPT\n",
      stderr: "",
      envVarName: "SOLOFORGE_CODEX_DESIGNER_HOME",
    });
    assert.equal(okStdout.ok, true);
    assert.equal(okStdout.sourceStream, "stdout");

    const okStderr = evaluateCodexAccountSessionLoginStatus({
      exitCode: 0,
      stdout: "",
      stderr: "Logged in using ChatGPT (Plus)\n",
      envVarName: "SOLOFORGE_CODEX_DESIGNER_HOME",
    });
    assert.equal(okStderr.ok, true);
    assert.equal(okStderr.sourceStream, "stderr");

    const apiKeyStderr = evaluateCodexAccountSessionLoginStatus({
      exitCode: 0,
      stdout: "",
      stderr: "API key configured - sk-dummy***23456\nAuthentication is checked when you send a request.\n",
      envVarName: "SOLOFORGE_CODEX_DESIGNER_HOME",
    });
    assert.equal(apiKeyStderr.ok, false);
    assert.equal(apiKeyStderr.failureKind, "api_key_auth");
    assert.equal(apiKeyStderr.issueCode, "account_session_non_chatgpt_auth");
    assert.equal(apiKeyStderr.reason.includes("sk-dummy"), false);
    assert.equal(apiKeyStderr.reason.includes("23456"), false);
    assert.ok(apiKeyStderr.reason.includes("[code=account_session_non_chatgpt_auth/api_key_auth]"));

    const apiKeyStdout = evaluateCodexAccountSessionLoginStatus({
      exitCode: 0,
      stdout: "Logged in using an API key - sk-proj-secret1234567890\n",
      stderr: "",
      envVarName: "SOLOFORGE_CODEX_DESIGNER_HOME",
    });
    assert.equal(apiKeyStdout.ok, false);
    assert.equal(apiKeyStdout.failureKind, "api_key_auth");
    assert.equal(apiKeyStdout.issueCode, "account_session_non_chatgpt_auth");
    assert.equal(apiKeyStdout.reason.includes("sk-proj-secret1234567890"), false);
    assert.equal(apiKeyStdout.reason.includes("1234567890"), false);
    assert.ok(apiKeyStdout.reason.includes("[code=account_session_non_chatgpt_auth/api_key_auth]"));

    const emptyExit0 = evaluateCodexAccountSessionLoginStatus({
      exitCode: 0,
      stdout: "   \n",
      stderr: "\t\n",
      envVarName: "SOLOFORGE_CODEX_DESIGNER_HOME",
    });
    assert.equal(emptyExit0.ok, false);
    assert.equal(emptyExit0.failureKind, "empty_output");
    assert.equal(emptyExit0.issueCode, "account_session_status_invalid");

    const unknownStdout = evaluateCodexAccountSessionLoginStatus({
      exitCode: 0,
      stdout: "Logged in using SSO\n",
      stderr: "",
      envVarName: "SOLOFORGE_CODEX_DESIGNER_HOME",
    });
    assert.equal(unknownStdout.ok, false);
    assert.equal(unknownStdout.failureKind, "unknown_auth_method");
    assert.equal(unknownStdout.issueCode, "account_session_non_chatgpt_auth");

    const unknownStderr = evaluateCodexAccountSessionLoginStatus({
      exitCode: 0,
      stdout: "",
      stderr: "Authenticated successfully\n",
      envVarName: "SOLOFORGE_CODEX_DESIGNER_HOME",
    });
    assert.equal(unknownStderr.ok, false);
    assert.equal(unknownStderr.failureKind, "unknown_auth_method");
    assert.equal(unknownStderr.issueCode, "account_session_non_chatgpt_auth");

    const contradictStreams = evaluateCodexAccountSessionLoginStatus({
      exitCode: 0,
      stdout: "Logged in using ChatGPT\n",
      stderr: "Not logged in\n",
      envVarName: "SOLOFORGE_CODEX_DESIGNER_HOME",
    });
    assert.equal(contradictStreams.ok, false);
    assert.equal(contradictStreams.failureKind, "contradictory_output");
    assert.equal(contradictStreams.issueCode, "account_session_status_invalid");

    const contradictReverse = evaluateCodexAccountSessionLoginStatus({
      exitCode: 0,
      stdout: "Not logged in\n",
      stderr: "Logged in using ChatGPT\n",
      envVarName: "SOLOFORGE_CODEX_DESIGNER_HOME",
    });
    assert.equal(contradictReverse.ok, false);
    assert.equal(contradictReverse.failureKind, "contradictory_output");

    const contradictApiKey = evaluateCodexAccountSessionLoginStatus({
      exitCode: 0,
      stdout: "Logged in using ChatGPT\n",
      stderr: "API key configured - sk-live***9999\n",
      envVarName: "SOLOFORGE_CODEX_DESIGNER_HOME",
    });
    assert.equal(contradictApiKey.ok, false);
    assert.equal(contradictApiKey.failureKind, "contradictory_output");
    assert.equal(contradictApiKey.reason.includes("sk-live***9999"), false);

    const contradictOtherMethod = evaluateCodexAccountSessionLoginStatus({
      exitCode: 0,
      stdout: "Logged in using ChatGPT\n",
      stderr: "Logged in using SSO\n",
      envVarName: "SOLOFORGE_CODEX_DESIGNER_HOME",
    });
    assert.equal(contradictOtherMethod.ok, false);
    assert.equal(contradictOtherMethod.failureKind, "contradictory_output");

    const contradictNonZeroExit = evaluateCodexAccountSessionLoginStatus({
      exitCode: 1,
      stdout: "",
      stderr: "Logged in using ChatGPT\n",
      envVarName: "SOLOFORGE_CODEX_DESIGNER_HOME",
    });
    assert.equal(contradictNonZeroExit.ok, false);
    assert.equal(contradictNonZeroExit.failureKind, "contradictory_output");

    const contradictExitZeroNotLoggedIn = evaluateCodexAccountSessionLoginStatus({
      exitCode: 0,
      stdout: "Not logged in using ChatGPT\n",
      stderr: "",
      envVarName: "SOLOFORGE_CODEX_DESIGNER_HOME",
    });
    assert.equal(contradictExitZeroNotLoggedIn.ok, false);
    assert.equal(contradictExitZeroNotLoggedIn.failureKind, "contradictory_output");

    const contradictExpiredEmail = evaluateCodexAccountSessionLoginStatus({
      exitCode: 0,
      stdout: "Logged in using ChatGPT (alice@example.com)\n",
      stderr: "Error: session token expired\n",
      envVarName: "SOLOFORGE_CODEX_DESIGNER_HOME",
    });
    assert.equal(contradictExpiredEmail.ok, false);
    assert.equal(contradictExpiredEmail.failureKind, "contradictory_output");
    assert.equal(contradictExpiredEmail.reason.includes("alice@example.com"), false);
    assert.equal(contradictExpiredEmail.reason.includes("session token expired"), false);
    assert.ok(
      contradictExpiredEmail.reason.includes(
        "[code=account_session_status_invalid/contradictory_output]",
      ),
    );

    const normalNotLoggedInStderr = evaluateCodexAccountSessionLoginStatus({
      exitCode: 1,
      stdout: "",
      stderr: "Not logged in\n",
      envVarName: "SOLOFORGE_CODEX_DESIGNER_HOME",
    });
    assert.equal(normalNotLoggedInStderr.ok, false);
    assert.equal(normalNotLoggedInStderr.failureKind, "not_logged_in");
    assert.equal(normalNotLoggedInStderr.issueCode, "account_session_not_logged_in");

    // 2. End-to-end preflight & Designer orchestrator blocking across stdout and stderr.
    await withTempDir(async (tmpDir) => {
      const evidenceBaseDir = path.join(tmpDir, "evidence");
      const authDir = path.join(tmpDir, "isolated-designer-auth");
      await mkdir(authDir, { mode: 0o700 });
      await chmod(authDir, 0o700);

      const baseDesigner = await loadExecutionProfileFromFile(CODEX_DESIGNER_CHATGPT_CONFIG);
      const designerProfile: ExecutionProfile = {
        ...baseDesigner,
        model: { ...baseDesigner.model, strictModelVerification: false },
        policy: { ...baseDesigner.policy, allowRealExecution: true, allowSendRepoContent: true },
      };

      // 2a. Valid ChatGPT status on stderr (matches real Codex CLI behavior) -> ready.
      const stderrReady = await runAdapterPreflight(designerProfile, {
        evidenceBaseDir,
        envSource: { SOLOFORGE_CODEX_DESIGNER_HOME: authDir },
        internalHooks: {
          fakeCliInvocation: fakeCodexInvocation({
            FAKE_CODEX_LOGIN_STATUS_STDOUT: "",
            FAKE_CODEX_LOGIN_STATUS_STDERR: "Logged in using ChatGPT\n",
            FAKE_CODEX_LOGIN_STATUS_EXIT: "0",
          }),
        },
      });
      assert.equal(stderrReady.status, "ready");
      assert.ok(
        stderrReady.isolationAssessment.cliPermissionRestrictions.enforcedFlags.includes(
          '-c cli_auth_credentials_store="file"',
        ),
      );
      assert.ok(
        stderrReady.isolationAssessment.cliPermissionRestrictions.enforcedFlags.includes(
          '-c forced_login_method="chatgpt"',
        ),
      );

      // 2b. API key login on stderr with exit 0 -> preflight blocked + Designer blocked without launching exec.
      const apiKeyBlockedPreflight = await runAdapterPreflight(designerProfile, {
        evidenceBaseDir,
        envSource: { SOLOFORGE_CODEX_DESIGNER_HOME: authDir },
        internalHooks: {
          fakeCliInvocation: fakeCodexInvocation({
            FAKE_CODEX_LOGIN_STATUS_STDOUT: "",
            FAKE_CODEX_LOGIN_STATUS_STDERR:
              "API key configured - sk-dummy***23456\nAuthentication is checked when you send a request.\n",
            FAKE_CODEX_LOGIN_STATUS_EXIT: "0",
          }),
        },
      });
      assert.equal(apiKeyBlockedPreflight.status, "blocked");
      assert.ok(
        apiKeyBlockedPreflight.issues.some((i) => i.code === "account_session_non_chatgpt_auth"),
      );
      assert.equal(JSON.stringify(apiKeyBlockedPreflight).includes("sk-dummy***23456"), false);

      const apiKeyBlockedDesign = await runDesignAnalysisForTest(
        {
          designerProfile,
          evidenceBaseDir,
          designerEnvSource: { SOLOFORGE_CODEX_DESIGNER_HOME: authDir },
          explicitRealExecutionAuthorized: true,
        },
        {
          adapterHooks: {
            fakeCliInvocation: fakeCodexInvocation({
              FAKE_CODEX_MODE: "design_ready",
              FAKE_CODEX_LOGIN_STATUS_STDOUT: "",
              FAKE_CODEX_LOGIN_STATUS_STDERR: "API key configured - sk-dummy***23456\n",
              FAKE_CODEX_LOGIN_STATUS_EXIT: "0",
            }),
          },
        },
      );
      assert.equal(apiKeyBlockedDesign.status, "blocked");
      assert.equal(apiKeyBlockedDesign.designerExecution, null);
      assert.equal(JSON.stringify(apiKeyBlockedDesign).includes("sk-dummy***23456"), false);

      // 2c. Empty output with exit 0 -> blocked.
      const emptyBlocked = await runAdapterPreflight(designerProfile, {
        evidenceBaseDir,
        envSource: { SOLOFORGE_CODEX_DESIGNER_HOME: authDir },
        internalHooks: {
          fakeCliInvocation: fakeCodexInvocation({
            FAKE_CODEX_LOGIN_STATUS_STDOUT: "",
            FAKE_CODEX_LOGIN_STATUS_STDERR: "",
            FAKE_CODEX_LOGIN_STATUS_EXIT: "0",
          }),
        },
      });
      assert.equal(emptyBlocked.status, "blocked");
      assert.ok(emptyBlocked.issues.some((i) => i.code === "account_session_status_invalid"));

      // 2d. Unknown auth method on stdout -> blocked.
      const unknownBlocked = await runAdapterPreflight(designerProfile, {
        evidenceBaseDir,
        envSource: { SOLOFORGE_CODEX_DESIGNER_HOME: authDir },
        internalHooks: {
          fakeCliInvocation: fakeCodexInvocation({
            FAKE_CODEX_LOGIN_STATUS_STDOUT: "Logged in using Enterprise SSO\n",
            FAKE_CODEX_LOGIN_STATUS_STDERR: "",
            FAKE_CODEX_LOGIN_STATUS_EXIT: "0",
          }),
        },
      });
      assert.equal(unknownBlocked.status, "blocked");
      assert.ok(unknownBlocked.issues.some((i) => i.code === "account_session_non_chatgpt_auth"));

      // 2e. Contradictory stdout vs stderr -> blocked.
      const contradictBlocked = await runAdapterPreflight(designerProfile, {
        evidenceBaseDir,
        envSource: { SOLOFORGE_CODEX_DESIGNER_HOME: authDir },
        internalHooks: {
          fakeCliInvocation: fakeCodexInvocation({
            FAKE_CODEX_LOGIN_STATUS_STDOUT: "Logged in using ChatGPT\n",
            FAKE_CODEX_LOGIN_STATUS_STDERR: "Not logged in\n",
            FAKE_CODEX_LOGIN_STATUS_EXIT: "0",
          }),
        },
      });
      assert.equal(contradictBlocked.status, "blocked");
      assert.ok(contradictBlocked.issues.some((i) => i.code === "account_session_status_invalid"));
    });
  });

  it("P1 Regression: enforces identical isolated credential source between preflight and execute, forbids ~/.codex and API key fallback, and blocks direct execute or mid-run session swap", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceBaseDir = path.join(tmpDir, "evidence");
      const authDirA = path.join(tmpDir, "designer-auth-a");
      const authDirB = path.join(tmpDir, "designer-auth-b");
      await mkdir(authDirA, { mode: 0o700 });
      await chmod(authDirA, 0o700);
      await mkdir(authDirB, { mode: 0o700 });
      await chmod(authDirB, 0o700);
      await writeFile(path.join(authDirA, ".fake-logged-in"), "ok\n", "utf8");
      await writeFile(path.join(authDirB, ".fake-logged-in"), "ok\n", "utf8");

      const baseDesigner = await loadExecutionProfileFromFile(CODEX_DESIGNER_CHATGPT_CONFIG);
      const designerProfile: ExecutionProfile = {
        ...baseDesigner,
        model: { ...baseDesigner.model, strictModelVerification: false },
        policy: { ...baseDesigner.policy, allowRealExecution: true, allowSendRepoContent: true },
      };

      const loginCapturePath = path.join(tmpDir, "login-status-capture.json");
      const execCapturePath = path.join(tmpDir, "exec-capture.json");
      const hostileHostEnv: NodeJS.ProcessEnv = {
        SOLOFORGE_CODEX_DESIGNER_HOME: authDirA,
        OPENAI_API_KEY: "sk-host-openai-must-not-leak-9999",
        CODEX_API_KEY: "sk-host-codex-must-not-leak-8888",
        CODEX_ACCESS_TOKEN: "tok-host-must-not-leak-7777",
        DEEPSEEK_API_KEY: "sk-host-deepseek-must-not-leak-6666",
      };

      // 1. Both preflight/pre-launch login status and exec use the exact same isolated CODEX_HOME, file store, and zero API keys.
      const designReport = await runDesignAnalysisForTest(
        {
          designerProfile,
          evidenceBaseDir,
          designerEnvSource: hostileHostEnv,
          explicitRealExecutionAuthorized: true,
        },
        {
          adapterHooks: {
            fakeCliInvocation: fakeCodexInvocation({
              FAKE_CODEX_MODE: "design_ready",
              FAKE_CODEX_LOGIN_STATUS_CAPTURE_FILE: loginCapturePath,
              FAKE_CODEX_LOGIN_STATUS_STDOUT: "",
              FAKE_CODEX_LOGIN_STATUS_STDERR: "Logged in using ChatGPT\n",
              FAKE_CODEX_LOGIN_STATUS_EXIT: "0",
              FAKE_CODEX_CAPTURE_FILE: execCapturePath,
            }),
          },
        },
      );
      assert.equal(designReport.status, "passed");
      const loginCap = JSON.parse(await readFile(loginCapturePath, "utf8")) as {
        argv: string[];
        home: string;
        codexHome: string;
        hasOpenAiApiKey: boolean;
        hasCodexApiKey: boolean;
        hasCodexAccessToken: boolean;
        hasDeepSeekApiKey: boolean;
      };
      const execCap = JSON.parse(await readFile(execCapturePath, "utf8")) as {
        argv: string[];
        home: string;
        codexHome: string;
        hasIgnoreUserConfigFlag: boolean;
        hasOpenAiApiKey: boolean;
        hasCodexApiKey: boolean;
        hasCodexAccessToken: boolean;
        hasDeepSeekApiKey: boolean;
      };
      assert.equal(loginCap.codexHome, execCap.codexHome);
      assert.notEqual(loginCap.home, os.homedir());
      assert.notEqual(execCap.home, os.homedir());
      assert.notEqual(loginCap.home, loginCap.codexHome);
      assert.notEqual(execCap.home, execCap.codexHome);
      assert.ok(loginCap.argv.includes('cli_auth_credentials_store="file"'));
      assert.ok(loginCap.argv.includes('model_provider="openai"'));
      assert.equal(execCap.hasIgnoreUserConfigFlag, true);
      assert.ok(execCap.argv.includes('cli_auth_credentials_store="file"'));
      assert.ok(execCap.argv.includes('forced_login_method="chatgpt"'));
      assert.equal(loginCap.hasOpenAiApiKey, false);
      assert.equal(loginCap.hasCodexApiKey, false);
      assert.equal(loginCap.hasCodexAccessToken, false);
      assert.equal(loginCap.hasDeepSeekApiKey, false);
      assert.equal(execCap.hasOpenAiApiKey, false);
      assert.equal(execCap.hasCodexApiKey, false);
      assert.equal(execCap.hasCodexAccessToken, false);
      assert.equal(execCap.hasDeepSeekApiKey, false);

      // 2. Direct adapter.execute() without preflight still blocks API key auth and never launches codex exec.
      const adapter = new CodexCliAdapter();
      const directExecCapture = path.join(tmpDir, "direct-exec-should-not-exist.json");
      const isolatedTempDir = path.join(tmpDir, "isolated-run-dir");
      await mkdir(isolatedTempDir, { recursive: true });
      const directOut = await adapter.execute({
        runId: "design-20261219-110000-direct01",
        profile: designerProfile,
        workspaceDir: tmpDir,
        isolatedConfigDir: isolatedTempDir,
        allowedPaths: [],
        taskPrompt: "Analyze fixture",
        envSource: { SOLOFORGE_CODEX_DESIGNER_HOME: authDirA },
        explicitRealExecutionAuthorized: true,
        internalHooks: {
          fakeCliInvocation: fakeCodexInvocation({
            FAKE_CODEX_MODE: "design_ready",
            FAKE_CODEX_CAPTURE_FILE: directExecCapture,
            FAKE_CODEX_LOGIN_STATUS_STDOUT: "",
            FAKE_CODEX_LOGIN_STATUS_STDERR: "API key configured - sk-direct***4321\n",
            FAKE_CODEX_LOGIN_STATUS_EXIT: "0",
          }),
        },
      });
      assert.equal(directOut.outcome, "failed");
      assert.equal(directOut.processResult.summary.pid, null);
      assert.equal(directOut.errorMessage?.includes("sk-direct"), false);
      assert.equal(directOut.errorMessage?.includes("4321"), false);
      assert.ok(
        directOut.errorMessage?.includes("[code=account_session_non_chatgpt_auth/api_key_auth]"),
      );
      await assert.rejects(() => readFile(directExecCapture, "utf8"));

      // 3. Changing SOLOFORGE_CODEX_DESIGNER_HOME between preflight and execute is rejected before launch.
      const preflightA = await runAdapterPreflight(designerProfile, {
        evidenceBaseDir,
        envSource: { SOLOFORGE_CODEX_DESIGNER_HOME: authDirA },
        internalHooks: { fakeCliInvocation: fakeCodexInvocation({}) },
      });
      assert.equal(preflightA.status, "ready");
      const swappedOut = await adapter.execute({
        runId: "design-20261219-110001-swap0001",
        profile: designerProfile,
        workspaceDir: tmpDir,
        isolatedConfigDir: isolatedTempDir,
        allowedPaths: [],
        taskPrompt: "Analyze fixture",
        preflightResult: preflightA,
        envSource: { SOLOFORGE_CODEX_DESIGNER_HOME: authDirB },
        explicitRealExecutionAuthorized: true,
        internalHooks: {
          fakeCliInvocation: fakeCodexInvocation({
            FAKE_CODEX_MODE: "design_ready",
            FAKE_CODEX_CAPTURE_FILE: directExecCapture,
          }),
        },
      });
      assert.equal(swappedOut.outcome, "failed");
      assert.equal(swappedOut.processResult.summary.pid, null);
      assert.ok(swappedOut.errorMessage?.includes("changed between preflight and execution"));
      await assert.rejects(() => readFile(directExecCapture, "utf8"));
    });
  });
});
