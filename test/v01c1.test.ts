import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { ClaudeCodeAdapter } from "../src/claudeCodeAdapter.js";
import {
  CodexCliAdapter,
  parseCodexJsonlOutput,
} from "../src/codexCliAdapter.js";
import { evaluateCrossModelIndependence } from "../src/crossModelIndependence.js";
import {
  readDesignReport,
  runDesignAnalysis,
  runDesignAnalysisForTest,
} from "../src/designRunner.js";
import {
  loadExecutionProfileFromFile,
  validateExecutionProfile,
  type ExecutionProfile,
} from "../src/executionConfig.js";
import { MockAdapter } from "../src/mockAdapter.js";
import { isProcessGroupAlive } from "../src/processExecutor.js";
import {
  computeCandidateDigest,
  CURRENT_CANDIDATE_DIGEST_VERSION,
  evaluateCrossReviewFreshness,
  LEGACY_CANDIDATE_DIGEST_VERSION,
  readCrossReviewReport,
  REVIEW_OUTPUT_JSON_SCHEMA,
  runIndependentReview,
  runIndependentReviewForTest,
  validateReviewFreshness,
} from "../src/reviewRunner.js";
import {
  readRunReport,
  runAdapterPreflight,
  runAgentTaskForTest,
  runOfflineTask,
} from "../src/runner.js";
import { createDisposableFixture, cleanupDisposableFixture } from "../src/fixture.js";
import {
  isCrossReviewReport,
  isDesignReport,
  type CrossReviewReport,
  type DesignReport,
  type RoleParticipantSummary,
  type RunReport,
} from "../src/types.js";
import { readWriterLockState } from "../src/writerLock.js";

const FAKE_CLAUDE_SCRIPT = path.resolve(process.cwd(), "dist", "test", "fakeClaudeCli.js");
const FAKE_CODEX_SCRIPT = path.resolve(process.cwd(), "dist", "test", "fakeCodexCli.js");
const CLI_SCRIPT = path.resolve(process.cwd(), "dist", "src", "cli.js");
const CODEX_EXAMPLE_CONFIG = path.resolve(
  process.cwd(),
  "docs",
  "examples",
  "v01c1-codex-reviewer-config.example.json",
);
const CODEX_DESIGNER_EXAMPLE_CONFIG = path.resolve(
  process.cwd(),
  "docs",
  "examples",
  "v01c1-codex-designer-config.example.json",
);
const REVIEW_EXAMPLE_REPORT = path.resolve(
  process.cwd(),
  "docs",
  "examples",
  "v01c1-sanitized-review-report.example.json",
);
const DESIGN_EXAMPLE_REPORT = path.resolve(
  process.cwd(),
  "docs",
  "examples",
  "v01c1-sanitized-design-report.example.json",
);

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v01c1-test-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function waitForFile(filePath: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      return await readFile(filePath, "utf8");
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  throw new Error(`Timed out waiting for file: ${filePath}`);
}

async function runCliCommand(
  args: readonly string[],
  extraEnv?: Readonly<Record<string, string>>,
): Promise<{ readonly exitCode: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_SCRIPT, ...args], {
      env: {
        ...process.env,
        ...(extraEnv ?? {}),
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
    child.on("error", reject);
    child.on("close", (exitCode) => resolve({ exitCode, stdout, stderr }));
  });
}

function makeFakeClaudeDeveloperProfile(overrides?: {
  readonly requestedModel?: string;
  readonly expectedModelFamily?: string | null;
  readonly viaGateway?: boolean;
  readonly trustsUpstreamModelHeader?: boolean;
  readonly strictModelVerification?: boolean;
}): ExecutionProfile {
  const viaGateway = overrides?.viaGateway ?? false;
  return {
    role: "developer",
    tool: {
      kind: "claude_code_cli",
      executable: "claude",
      minVersion: "2.0.0",
    },
    connection: {
      name: "dev-claude-conn",
      provider: viaGateway ? "gemini_via_compatible_gateway" : "anthropic_compatible",
      protocol: "anthropic_messages_compatible",
      baseUrl: viaGateway ? "https://gateway.example.test/anthropic" : null,
      authType: "api_key_env",
      credentialEnvVar: "SOLOFORGE_DEV_SECRET",
      viaGateway,
      gatewayName: viaGateway ? "TestGateway" : null,
      declaredUpstream: viaGateway ? "Google Gemini" : "Anthropic",
      trustsUpstreamModelHeader: overrides?.trustsUpstreamModelHeader ?? false,
    },
    model: {
      requestedModel: overrides?.requestedModel ?? "gemini-2.5-pro",
      expectedModelFamily:
        overrides?.expectedModelFamily !== undefined ? overrides.expectedModelFamily : "gemini",
      strictModelVerification: overrides?.strictModelVerification ?? false,
      trustedAliasTarget: null,
    },
    policy: {
      allowRealExecution: true,
      allowSendRepoContent: true,
      workspaceMode: "disposable_temp_fixture",
      isolationMode: "supervised_degraded",
      permissionMode: "acceptEdits",
      allowedTools: ["Read", "Edit"],
      disallowedTools: ["Bash", "Write", "WebFetch", "WebSearch"],
      timeoutMs: 15_000,
      killGraceMs: 250,
      confirmExitTimeoutMs: 1_500,
      maxOutputBytes: 512 * 1024,
      maxCliLaunches: 1,
      maxBudgetUsd: 0.5,
    },
  };
}

function makeFakeCodexReviewerProfile(overrides?: {
  readonly allowRealExecution?: boolean;
  readonly allowSendRepoContent?: boolean;
  readonly isolationMode?: "strict_isolated" | "supervised_degraded";
  readonly permissionMode?: "plan" | "acceptEdits" | "dontAsk";
  readonly allowedTools?: readonly string[];
  readonly requestedModel?: string;
  readonly expectedModelFamily?: string | null;
  readonly strictModelVerification?: boolean;
  readonly viaGateway?: boolean;
  readonly baseUrlEnvVar?: string;
  readonly authType?: "api_key_env" | "auth_token_env";
  readonly credentialEnvVar?: string;
  readonly timeoutMs?: number;
  readonly killGraceMs?: number;
  readonly minVersion?: string;
}): ExecutionProfile {
  const viaGateway = overrides?.viaGateway ?? false;
  return {
    role: "reviewer",
    tool: {
      kind: "codex_cli",
      executable: "codex",
      minVersion: overrides?.minVersion ?? "0.100.0",
    },
    connection: {
      name: "reviewer-codex-conn",
      provider: viaGateway ? "openai_via_compatible_gateway" : "openai_direct",
      protocol: "openai_responses_compatible",
      baseUrl: null,
      ...(overrides?.baseUrlEnvVar !== undefined ? { baseUrlEnvVar: overrides.baseUrlEnvVar } : {}),
      authType: overrides?.authType ?? "api_key_env",
      credentialEnvVar: overrides?.credentialEnvVar ?? "SOLOFORGE_CODEX_REVIEW_KEY",
      viaGateway,
      gatewayName: viaGateway ? "TestCodexGateway" : null,
      declaredUpstream: "OpenAI",
      trustsUpstreamModelHeader: false,
    },
    model: {
      requestedModel: overrides?.requestedModel ?? "gpt-5.3-codex",
      expectedModelFamily:
        overrides?.expectedModelFamily !== undefined ? overrides.expectedModelFamily : "openai",
      strictModelVerification: overrides?.strictModelVerification ?? true,
      trustedAliasTarget: null,
    },
    policy: {
      allowRealExecution: overrides?.allowRealExecution ?? true,
      allowSendRepoContent: overrides?.allowSendRepoContent ?? true,
      workspaceMode: "disposable_temp_fixture",
      isolationMode: overrides?.isolationMode ?? "supervised_degraded",
      permissionMode: overrides?.permissionMode ?? "plan",
      allowedTools: overrides?.allowedTools ?? ["Read"],
      disallowedTools: ["Edit", "Write", "Bash", "WebFetch", "WebSearch"],
      timeoutMs: overrides?.timeoutMs ?? 15_000,
      killGraceMs: overrides?.killGraceMs ?? 250,
      confirmExitTimeoutMs: 1_500,
      maxOutputBytes: 512 * 1024,
      maxCliLaunches: 1,
      maxBudgetUsd: 0.5,
    },
  };
}

function makeParticipant(overrides: {
  readonly role: "developer" | "reviewer";
  readonly runId: string;
  readonly adapterName: "claude_code_cli" | "codex_cli" | "mock";
  readonly executionMode?: "real_cli" | "fake_cli" | "mock" | "legacy_unverified";
  readonly isAi?: boolean;
  readonly requestedModel: string | null;
  readonly returnedModel: string | null;
  readonly verifiedUpstreamModel: string | null;
  readonly verificationStatus: RoleParticipantSummary["model"]["verificationStatus"];
  readonly canonicalModelFamily?: string | null;
}): RoleParticipantSummary {
  const executionMode = overrides.executionMode ?? "real_cli";
  return {
    role: overrides.role,
    runId: overrides.runId,
    adapterName: overrides.adapterName,
    cliVersion: overrides.adapterName === "codex_cli" ? "0.179.0" : "2.1.351",
    executionMode,
    isAi: overrides.isAi ?? executionMode === "real_cli",
    connectionName: `${overrides.role}-conn`,
    connectionProvider: overrides.adapterName === "codex_cli" ? "openai_direct" : "gemini_via_compatible_gateway",
    model: {
      requestedModel: overrides.requestedModel,
      returnedModel: overrides.returnedModel,
      verifiedUpstreamModel: overrides.verifiedUpstreamModel,
      expectedModelFamily: null,
      verificationStatus: overrides.verificationStatus,
      verificationReason: `Status: ${overrides.verificationStatus}`,
    },
    canonicalModelFamily: overrides.canonicalModelFamily ?? null,
    usage: {
      cliLaunchCount: 1,
      conversationTurns: 1,
      apiRequestCount: null,
      inputTokens: 100,
      outputTokens: 50,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: null,
      totalTokens: 150,
      source: executionMode === "real_cli" ? "cli_reported" : "simulated_fake_cli",
    },
    cost: {
      totalUsd: 0.002,
      currency: "USD",
      source: executionMode === "real_cli" ? "cli_reported" : "simulated_fake_cli",
      costBasis: executionMode === "real_cli" ? "cli_reported" : "simulated",
      cliReportedUsd: 0.002,
      budgetCapUsd: 0.5,
      hardCapEnforced: false,
    },
    durationMs: 1000,
  };
}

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

  it("Role Permission Matrix: blocks writable Designer/Reviewer across Codex and Claude adapters, rejects unimplemented Tester, and enforces role boundaries", async () => {
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const devReport = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const designerTemplate = await loadExecutionProfileFromFile(CODEX_DESIGNER_EXAMPLE_CONFIG);
      assert.equal(designerTemplate.role, "designer");
      assert.equal(designerTemplate.tool.kind, "codex_cli");
      assert.equal(designerTemplate.policy.permissionMode, "plan");
      assert.deepEqual(designerTemplate.policy.allowedTools, ["Read"]);

      const rawExampleDesign = JSON.parse(await readFile(DESIGN_EXAMPLE_REPORT, "utf8")) as unknown;
      assert.equal(isDesignReport(rawExampleDesign), true);

      const codexAdapter = new CodexCliAdapter();
      const claudeAdapter = new ClaudeCodeAdapter();
      const mockAdapter = new MockAdapter();
      const sentinelFile = path.join(tempRoot, "must-never-spawn.json");
      const envSource = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_CODEX_DESIGNER_API_KEY: "FAKE_SECRET_DESIGNER_KEY_11111",
        SOLOFORGE_CODEX_REVIEW_KEY: "FAKE_SECRET_REVIEWER_KEY_22222",
        SOLOFORGE_DEV_SECRET: "FAKE_SECRET_DEVELOPER_KEY_33333",
      };

      // 1. Config validation rejects writable Designer and writable Reviewer regardless of tool
      for (const role of ["designer", "reviewer"] as const) {
        const badCodexPerm = validateExecutionProfile({
          ...designerTemplate,
          role,
          policy: { ...designerTemplate.policy, permissionMode: "acceptEdits" },
        });
        assert.equal(badCodexPerm.valid, false);

        const badCodexTools = validateExecutionProfile({
          ...designerTemplate,
          role,
          policy: { ...designerTemplate.policy, allowedTools: ["Read", "Edit"] },
        });
        assert.equal(badCodexTools.valid, false);

        const claudeBase = makeFakeClaudeDeveloperProfile();
        const badClaudeTools = validateExecutionProfile({
          ...claudeBase,
          role,
          policy: { ...claudeBase.policy, permissionMode: "plan", allowedTools: ["Read", "Edit"] },
        });
        assert.equal(badClaudeTools.valid, false);
      }

      // 2. Adapters (BOTH CodexCliAdapter AND ClaudeCodeAdapter) block writable Designer/Reviewer in preflight & execute with ZERO subprocess launches
      const writableCodexDesigner: ExecutionProfile = {
        ...designerTemplate,
        policy: {
          ...designerTemplate.policy,
          allowRealExecution: true,
          allowSendRepoContent: true,
          permissionMode: "acceptEdits",
          allowedTools: ["Read", "Edit"],
        },
      };
      const writableClaudeReviewer: ExecutionProfile = {
        ...makeFakeClaudeDeveloperProfile(),
        role: "reviewer",
        policy: {
          ...makeFakeClaudeDeveloperProfile().policy,
          permissionMode: "acceptEdits",
          allowedTools: ["Read", "Edit"],
        },
      };
      const writableClaudeDesigner: ExecutionProfile = {
        ...writableClaudeReviewer,
        role: "designer",
      };

      const codexPre = await codexAdapter.preflight(writableCodexDesigner, {
        envSource,
        internalHooks: {
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CODEX_SCRIPT],
            extraEnv: { FAKE_CODEX_CAPTURE_FILE: sentinelFile },
          },
        },
      });
      assert.equal(codexPre.status, "blocked");
      assert.ok(codexPre.issues.some((i) => i.code === "role_permission_violation"));

      const codexExec = await codexAdapter.execute({
        runId: "design-test-blocked",
        profile: writableCodexDesigner,
        workspaceDir: tempRoot,
        isolatedConfigDir: tempRoot,
        allowedPaths: [],
        taskPrompt: "Analyze",
        envSource,
        explicitRealExecutionAuthorized: true,
        internalHooks: {
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CODEX_SCRIPT],
            extraEnv: { FAKE_CODEX_CAPTURE_FILE: sentinelFile },
          },
        },
      });
      assert.equal(codexExec.outcome, "failed");
      assert.equal(codexExec.processResult.summary.pid, null);

      for (const badClaudeProfile of [writableClaudeDesigner, writableClaudeReviewer]) {
        const claudePre = await claudeAdapter.preflight(badClaudeProfile, {
          envSource,
          internalHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CLAUDE_SCRIPT],
            },
          },
        });
        assert.equal(claudePre.status, "blocked");
        assert.ok(claudePre.issues.some((i) => i.code === "role_permission_violation"));

        const claudeExec = await claudeAdapter.execute({
          runId: "claude-role-blocked",
          profile: badClaudeProfile,
          workspaceDir: tempRoot,
          isolatedConfigDir: tempRoot,
          allowedPaths: [],
          taskPrompt: "Analyze",
          envSource,
          explicitRealExecutionAuthorized: true,
          internalHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CLAUDE_SCRIPT],
            },
          },
        });
        assert.equal(claudeExec.outcome, "failed");
        assert.equal(claudeExec.processResult.summary.pid, null);
      }

      // Orchestrator-level checks block writable Designer & Reviewer too
      const blockedDesignRun = await runDesignAnalysisForTest({
        designerProfile: writableCodexDesigner,
        evidenceBaseDir,
        designerEnvSource: envSource,
        explicitRealExecutionAuthorized: true,
      });
      assert.equal(blockedDesignRun.status, "blocked");
      assert.equal(blockedDesignRun.failureCode, "role_permission_violation");
      assert.equal(blockedDesignRun.designReadiness, "not_ready");
      assert.equal(blockedDesignRun.designerExecution, null);

      const blockedReviewRun = await runIndependentReviewForTest({
        reviewerProfile: writableClaudeReviewer,
        developerReportPath: devReport.runId,
        evidenceBaseDir,
        reviewerEnvSource: envSource,
        explicitRealExecutionAuthorized: true,
      });
      assert.equal(blockedReviewRun.status, "blocked");
      assert.equal(blockedReviewRun.failureCode, "role_permission_violation");
      assert.equal(blockedReviewRun.reviewerExecution, null);

      // 3. Tester role is not yet implemented -> rejected before launch across ALL adapters & orchestrators
      const testerCodexProfile: ExecutionProfile = {
        ...designerTemplate,
        role: "tester",
        policy: {
          ...designerTemplate.policy,
          allowRealExecution: true,
          allowSendRepoContent: true,
        },
      };
      const testerClaudeProfile: ExecutionProfile = {
        ...makeFakeClaudeDeveloperProfile(),
        role: "tester",
        policy: {
          ...makeFakeClaudeDeveloperProfile().policy,
          permissionMode: "plan",
          allowedTools: ["Read"],
        },
      };
      const testerMockProfile: ExecutionProfile = {
        ...testerCodexProfile,
        tool: { kind: "mock", executable: process.execPath, minVersion: null },
        connection: {
          name: "mock-tester",
          provider: "mock",
          protocol: "mock",
          baseUrl: null,
          authType: "none",
          credentialEnvVar: null,
          viaGateway: false,
          gatewayName: null,
          declaredUpstream: null,
          trustsUpstreamModelHeader: false,
        },
      };

      assert.equal((await codexAdapter.preflight(testerCodexProfile, { envSource })).status, "blocked");
      assert.equal((await claudeAdapter.preflight(testerClaudeProfile, { envSource })).status, "blocked");
      assert.equal((await mockAdapter.preflight(testerMockProfile)).status, "blocked");

      const testerInDevRunner = await runAgentTaskForTest(
        {
          profile: testerClaudeProfile,
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
        },
        { envSource },
      );
      assert.equal(testerInDevRunner.status, "blocked");
      assert.equal(testerInDevRunner.failureCode, "role_not_implemented");
      assert.equal(testerInDevRunner.actorExecution, null);

      const testerInDesignRunner = await runDesignAnalysisForTest({
        designerProfile: testerCodexProfile,
        evidenceBaseDir,
        designerEnvSource: envSource,
        explicitRealExecutionAuthorized: true,
      });
      assert.equal(testerInDesignRunner.status, "blocked");
      assert.equal(testerInDesignRunner.failureCode, "role_not_implemented");

      const testerInReviewRunner = await runIndependentReviewForTest({
        reviewerProfile: testerCodexProfile,
        developerReportPath: devReport.runId,
        evidenceBaseDir,
        reviewerEnvSource: envSource,
        explicitRealExecutionAuthorized: true,
      });
      assert.equal(testerInReviewRunner.status, "blocked");
      assert.equal(testerInReviewRunner.failureCode, "role_not_implemented");

      // 4. Role mismatch (read-only designer passed to developer runner) -> blocked
      const designerInDevRunner = await runAgentTaskForTest(
        {
          profile: {
            ...designerTemplate,
            policy: {
              ...designerTemplate.policy,
              allowRealExecution: true,
              allowSendRepoContent: true,
            },
          },
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
        },
        { envSource },
      );
      assert.equal(designerInDevRunner.status, "blocked");
      assert.equal(designerInDevRunner.failureCode, "role_permission_violation");
      await assert.rejects(() => access(sentinelFile), /ENOENT/);
    });
  });

  it("Designer Role: handles ready design, needs_clarification without auto-deciding, blocks missing acceptance criteria, and blocks unauthorized workspace writes", async () => {
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const baseTemplate = await loadExecutionProfileFromFile(CODEX_DESIGNER_EXAMPLE_CONFIG);
      assert.equal(baseTemplate.model.strictModelVerification, true);
      const designerProfile: ExecutionProfile = {
        ...baseTemplate,
        model: {
          ...baseTemplate.model,
          strictModelVerification: false,
        },
        policy: {
          ...baseTemplate.policy,
          allowRealExecution: true,
          allowSendRepoContent: true,
        },
      };
      const designerEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_CODEX_DESIGNER_API_KEY: "FAKE_SECRET_CODEX_DESIGNER_99999",
      };

      // 1. Ready design with full structured fields & numbered acceptance criteria (AC-1..AC-4)
      const readyReport = await runDesignAnalysisForTest(
        {
          designerProfile,
          evidenceBaseDir,
          designerEnvSource: designerEnv,
          explicitRealExecutionAuthorized: true,
        },
        {
          adapterHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CODEX_SCRIPT],
              extraEnv: { FAKE_CODEX_MODE: "design_ready" },
            },
          },
        },
      );
      assert.equal(readyReport.status, "passed");
      assert.equal(readyReport.designReadiness, "ready");
      assert.equal(readyReport.failureCode, null);
      assert.equal(readyReport.readOnlyCheck?.readOnlyIntact, true);
      assert.equal(readyReport.design?.status, "ready");
      assert.equal(readyReport.design?.acceptanceCriteria.length, 4);
      assert.equal(readyReport.design?.acceptanceCriteria[0]?.id, "AC-1");
      assert.ok(readyReport.baselineFiles.includes("src/tags.mjs"));
      const rereadReady = await readDesignReport(readyReport.designId, evidenceBaseDir);
      assert.deepEqual(rereadReady, readyReport);

      // 2. Key ambiguity -> needs_clarification (stopped for user decision, NOT ready)
      const clarifyReport = await runDesignAnalysisForTest(
        {
          designerProfile,
          requirement: "Clean up tags array (unclear if whitespace should be trimmed or deduplicated).",
          evidenceBaseDir,
          designerEnvSource: designerEnv,
          explicitRealExecutionAuthorized: true,
        },
        {
          adapterHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CODEX_SCRIPT],
              extraEnv: { FAKE_CODEX_MODE: "design_needs_clarification" },
            },
          },
        },
      );
      assert.equal(clarifyReport.status, "blocked");
      assert.equal(clarifyReport.designReadiness, "needs_clarification");
      assert.equal(clarifyReport.failureCode, "design_needs_clarification");
      assert.ok((clarifyReport.design?.openQuestions.length ?? 0) >= 2);

      // 3. Missing acceptance criteria MUST NOT enter ready state
      const missingAcReport = await runDesignAnalysisForTest(
        {
          designerProfile,
          evidenceBaseDir,
          designerEnvSource: designerEnv,
          explicitRealExecutionAuthorized: true,
        },
        {
          adapterHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CODEX_SCRIPT],
              extraEnv: { FAKE_CODEX_MODE: "design_missing_criteria" },
            },
          },
        },
      );
      assert.equal(missingAcReport.status, "failed");
      assert.equal(missingAcReport.designReadiness, "not_ready");
      assert.equal(missingAcReport.failureCode, "missing_acceptance_criteria");

      // Passing an unready design report to Reviewer is blocked with design_not_ready
      const devReport = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const reviewWithUnreadyDesign = await runIndependentReviewForTest({
        reviewerProfile: makeFakeCodexReviewerProfile(),
        developerReportPath: devReport.runId,
        designReport: missingAcReport,
        independencePolicy: "independent_session",
        evidenceBaseDir,
        explicitRealExecutionAuthorized: true,
        reviewerEnvSource: { SOLOFORGE_CODEX_REVIEW_KEY: "FAKE_SECRET_REVIEWER_44444" },
      });
      assert.equal(reviewWithUnreadyDesign.status, "blocked");
      assert.equal(reviewWithUnreadyDesign.failureCode, "design_not_ready");
      assert.equal(reviewWithUnreadyDesign.reviewerExecution, null);

      // 4. Designer unauthorized file edit OR symlink creation -> blocked with designer_workspace_modified
      const modifiedReport = await runDesignAnalysisForTest(
        {
          designerProfile,
          evidenceBaseDir,
          designerEnvSource: designerEnv,
          explicitRealExecutionAuthorized: true,
        },
        {
          adapterHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CODEX_SCRIPT],
              extraEnv: { FAKE_CODEX_MODE: "design_modify_workspace" },
            },
          },
        },
      );
      assert.equal(modifiedReport.status, "blocked");
      assert.equal(modifiedReport.designReadiness, "not_ready");
      assert.equal(modifiedReport.failureCode, "designer_workspace_modified");
      assert.equal(modifiedReport.readOnlyCheck?.readOnlyIntact, false);

      const symlinkReport = await runDesignAnalysisForTest(
        {
          designerProfile,
          evidenceBaseDir,
          designerEnvSource: designerEnv,
          explicitRealExecutionAuthorized: true,
        },
        {
          adapterHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CODEX_SCRIPT],
              extraEnv: { FAKE_CODEX_MODE: "design_symlink_workspace" },
            },
          },
        },
      );
      assert.equal(symlinkReport.status, "blocked");
      assert.equal(symlinkReport.designReadiness, "not_ready");
      assert.equal(symlinkReport.failureCode, "designer_workspace_modified");
      assert.equal(symlinkReport.readOnlyCheck?.readOnlyIntact, false);
      assert.ok((symlinkReport.readOnlyCheck?.symlinkViolations.length ?? 0) > 0);

      // 5. Fail-closed auth & --repo boundary on production runDesignAnalysis & CLI design/report
      const unauthDesign = await runDesignAnalysis({
        designerProfile,
        evidenceBaseDir,
        explicitRealExecutionAuthorized: false,
      });
      assert.equal(unauthDesign.status, "blocked");
      assert.equal(unauthDesign.failureCode, "real_execution_unauthorized");

      const repoDesign = await runDesignAnalysis({
        designerProfile,
        evidenceBaseDir,
        repoPath: tempRoot,
        explicitRealExecutionAuthorized: true,
      });
      assert.equal(repoDesign.status, "blocked");
      assert.equal(repoDesign.failureCode, "real_repo_rejected");

      const cliDesignBlocked = await runCliCommand([
        "design",
        "--config",
        CODEX_DESIGNER_EXAMPLE_CONFIG,
        "--evidence-dir",
        evidenceBaseDir,
        "--json",
      ]);
      assert.equal(cliDesignBlocked.exitCode, 1);
      const parsedCliDesign = JSON.parse(cliDesignBlocked.stdout) as unknown;
      assert.equal(isDesignReport(parsedCliDesign), true);
      if (isDesignReport(parsedCliDesign)) {
        assert.equal(parsedCliDesign.failureCode, "real_execution_unauthorized");
      }

      const cliExampleDesign = await runCliCommand([
        "report",
        DESIGN_EXAMPLE_REPORT,
        "--json",
      ]);
      assert.equal(cliExampleDesign.exitCode, 0);
      assert.equal(isDesignReport(JSON.parse(cliExampleDesign.stdout)), true);
    });
  });

  it("Shared Codex CLI Isolation & Numbered Acceptance Review: Designer and Reviewer share codex_cli with zero session/config/chat pollution and verify AC-N criteria", async () => {
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const designerCaptureFile = path.join(tempRoot, "designer-codex-capture.json");
      const reviewerCaptureFile = path.join(tempRoot, "reviewer-codex-capture.json");
      const designerSecretChatMarker = "DESIGNER_PRIVATE_REASONING_NEVER_LEAK_8811";
      const developerSelfClaimMarker = "DEVELOPER_SELF_PRAISE_NEVER_LEAK_7722";

      const baseDesigner = await loadExecutionProfileFromFile(CODEX_DESIGNER_EXAMPLE_CONFIG);
      const designerProfile: ExecutionProfile = {
        ...baseDesigner,
        model: {
          ...baseDesigner.model,
          strictModelVerification: false,
        },
        policy: {
          ...baseDesigner.policy,
          allowRealExecution: true,
          allowSendRepoContent: true,
        },
      };

      // Step 1: Designer runs on Codex CLI and writes a session marker into its isolated CODEX_HOME
      const designReport = await runDesignAnalysisForTest(
        {
          designerProfile,
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          designerEnvSource: {
            PATH: process.env["PATH"] ?? "",
            SOLOFORGE_CODEX_DESIGNER_API_KEY: "FAKE_SECRET_DESIGNER_ONLY_123456",
            SOLOFORGE_CODEX_REVIEW_KEY: "FAKE_SECRET_SHOULD_NOT_ENTER_DESIGNER",
          },
        },
        {
          adapterHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CODEX_SCRIPT],
              extraEnv: {
                FAKE_CODEX_MODE: "design_ready",
                FAKE_CODEX_CAPTURE_FILE: designerCaptureFile,
                FAKE_CODEX_WRITE_SESSION_MARKER: "designer-only-session.marker",
                FAKE_CODEX_DESIGN_EXTRA_NOTE: designerSecretChatMarker,
              },
            },
          },
        },
      );
      assert.equal(designReport.status, "passed");
      assert.equal(designReport.designReadiness, "ready");

      // Step 2: Developer runs on Claude Code CLI with self-assessment marker
      const devReport = await runAgentTaskForTest(
        {
          profile: makeFakeClaudeDeveloperProfile(),
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
        },
        {
          envSource: {
            PATH: process.env["PATH"] ?? "",
            SOLOFORGE_DEV_SECRET: "FAKE_SECRET_DEV_ONLY_654321",
          },
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: {
              FAKE_CLAUDE_MODE: "fix_valid_verified",
              FAKE_CLAUDE_RESULT_TEXT: `Implemented fix (${developerSelfClaimMarker})`,
            },
          },
        },
      );
      assert.equal(devReport.status, "passed");

      // Step 3: Reviewer runs on the SAME Codex CLI tool in a fresh session using frozen design + dev diff
      const reviewerProfile = makeFakeCodexReviewerProfile({ strictModelVerification: false });
      const reviewReport = await runIndependentReviewForTest(
        {
          reviewerProfile,
          developerReportPath: devReport.runId,
          designReportPath: designReport.designId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: {
            PATH: process.env["PATH"] ?? "",
            SOLOFORGE_CODEX_REVIEW_KEY: "FAKE_SECRET_REVIEWER_ONLY_987654",
            SOLOFORGE_CODEX_DESIGNER_API_KEY: "FAKE_SECRET_SHOULD_NOT_ENTER_REVIEWER",
          },
        },
        {
          adapterHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CODEX_SCRIPT],
              extraEnv: {
                FAKE_CODEX_MODE: "approve_with_criteria_results",
                FAKE_CODEX_CAPTURE_FILE: reviewerCaptureFile,
              },
            },
          },
        },
      );
      assert.equal(reviewReport.status, "passed");
      assert.equal(reviewReport.frozenDesignId, designReport.designId);
      assert.equal(reviewReport.review?.criteriaResults?.length, 4);
      assert.equal(reviewReport.review?.criteriaResults?.[0]?.criterionId, "AC-1");
      assert.equal(reviewReport.readOnlyCheck?.readOnlyIntact, true);

      // Verify strict session, config dir, schema, credential, and prompt isolation between Designer and Reviewer
      interface CaptureShape {
        home: string;
        codexHome: string;
        codexHomeEntries: string[];
        xdgConfigHome: string;
        outputSchemaBasename: string;
        openAiApiKeyTag: string;
        hasCrossRoleCodexEnvLeak: boolean;
        stdinPrompt: string;
        argv: string[];
      }
      const designerCap = JSON.parse(await readFile(designerCaptureFile, "utf8")) as CaptureShape;
      const reviewerCap = JSON.parse(await readFile(reviewerCaptureFile, "utf8")) as CaptureShape;

      assert.notEqual(designerCap.home, reviewerCap.home);
      assert.notEqual(designerCap.codexHome, reviewerCap.codexHome);
      assert.notEqual(designerCap.xdgConfigHome, reviewerCap.xdgConfigHome);
      assert.equal(reviewerCap.codexHomeEntries.includes("designer-only-session.marker"), false);
      assert.equal(designerCap.outputSchemaBasename, "designer-output.schema.json");
      assert.equal(reviewerCap.outputSchemaBasename, "reviewer-output.schema.json");
      assert.notEqual(designerCap.openAiApiKeyTag, reviewerCap.openAiApiKeyTag);
      assert.equal(designerCap.hasCrossRoleCodexEnvLeak, false);
      assert.equal(reviewerCap.hasCrossRoleCodexEnvLeak, false);

      // Reviewer prompt contains frozen requirement + numbered [AC-1]..[AC-4], NEVER Designer/Developer chats
      assert.ok(reviewerCap.stdinPrompt.includes("[AC-1]"));
      assert.ok(reviewerCap.stdinPrompt.includes("[AC-4]"));
      assert.equal(reviewerCap.stdinPrompt.includes(designerSecretChatMarker), false);
      assert.equal(reviewerCap.stdinPrompt.includes(developerSelfClaimMarker), false);

      // Step 4: If Reviewer marks any numbered criterion as fail while claiming approve, orchestrator overrides to failed
      const failedCriterionReview = await runIndependentReviewForTest(
        {
          reviewerProfile,
          developerReportPath: devReport.runId,
          designReport,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: {
            PATH: process.env["PATH"] ?? "",
            SOLOFORGE_CODEX_REVIEW_KEY: "FAKE_SECRET_REVIEWER_ONLY_987654",
          },
        },
        {
          adapterHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CODEX_SCRIPT],
              extraEnv: { FAKE_CODEX_MODE: "approve_with_failed_criterion" },
            },
          },
        },
      );
      assert.equal(failedCriterionReview.status, "failed");
      assert.equal(failedCriterionReview.failureCode, "review_changes_requested");
    });
  });

  it("P1-1 Regression: binds verified candidate patch & snapshot digests, rejects empty/tampered/missing/forged evidence, and keeps historical reports readable without impersonating bound evidence", async () => {
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const reviewerEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_CODEX_REVIEW_KEY: "FAKE_SECRET_P1_1_KEY_11111",
      };
      const reviewerProfile = makeFakeCodexReviewerProfile({ strictModelVerification: false });
      const sentinelFile = path.join(tempRoot, "p1-1-must-not-spawn.json");
      const reviewerHooks = {
        adapterHooks: {
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CODEX_SCRIPT],
            extraEnv: {
              FAKE_CODEX_MODE: "approve",
              FAKE_CODEX_CAPTURE_FILE: sentinelFile,
            },
          },
        },
      };

      // Positive: Developer run persists candidateArtifact digests bound to verified patch & snapshot
      const devReport = await runAgentTaskForTest(
        {
          profile: makeFakeClaudeDeveloperProfile(),
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
        },
        {
          envSource: {
            PATH: process.env["PATH"] ?? "",
            SOLOFORGE_DEV_SECRET: "FAKE_SECRET_P1_1_DEV_22222",
          },
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "fix_valid_verified" },
          },
        },
      );
      assert.equal(devReport.status, "passed");
      assert.ok(devReport.candidateArtifact !== undefined && devReport.candidateArtifact !== null);
      assert.match(devReport.candidateArtifact.diffSha256, /^[a-f0-9]{64}$/);
      assert.match(devReport.candidateArtifact.candidateSnapshotSha256, /^[a-f0-9]{64}$/);
      assert.equal(devReport.candidateArtifact.verifiedByCandidateAssertions, true);
      assert.equal(devReport.candidateArtifact.verifiedByCleanReplay, true);

      // 1. Negative: Empty workspace.diff -> rejected before reviewer launch
      const emptyDiffDev = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      await writeFile(path.join(evidenceBaseDir, emptyDiffDev.evidence.diffPath!), "", "utf8");
      const emptyDiffReview = await runIndependentReviewForTest(
        {
          reviewerProfile,
          developerReportPath: emptyDiffDev.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        reviewerHooks,
      );
      assert.equal(emptyDiffReview.status, "failed");
      assert.equal(emptyDiffReview.failureCode, "candidate_evidence_mismatch");
      assert.equal(emptyDiffReview.reviewerExecution, null);

      // 2. Negative: Replaced/tampered workspace.diff -> SHA-256 mismatch rejected before reviewer launch
      const tamperedDiffDev = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const origDiff = await readFile(path.join(evidenceBaseDir, tamperedDiffDev.evidence.diffPath!), "utf8");
      await writeFile(
        path.join(evidenceBaseDir, tamperedDiffDev.evidence.diffPath!),
        `${origDiff}\n# tampered after verification\n`,
        "utf8",
      );
      const tamperedDiffReview = await runIndependentReviewForTest(
        {
          reviewerProfile,
          developerReportPath: tamperedDiffDev.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        reviewerHooks,
      );
      assert.equal(tamperedDiffReview.status, "failed");
      assert.equal(tamperedDiffReview.failureCode, "candidate_evidence_mismatch");
      assert.equal(tamperedDiffReview.reviewerExecution, null);

      // 3. Negative: Missing candidate-verifier.json evidence file -> rejected before reviewer launch
      const missingEvidenceDev = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      await rm(path.join(evidenceBaseDir, missingEvidenceDev.evidence.candidateVerifierPath!));
      const missingEvidenceReview = await runIndependentReviewForTest(
        {
          reviewerProfile,
          developerReportPath: missingEvidenceDev.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        reviewerHooks,
      );
      assert.equal(missingEvidenceReview.status, "failed");
      assert.equal(missingEvidenceReview.failureCode, "candidate_evidence_mismatch");
      assert.equal(missingEvidenceReview.reviewerExecution, null);

      // 4. Negative: Forged report.json + workspace.diff swapping a passing candidate for a broken patch
      //    with updated SHA-256 digests -> pre-review clean-copy re-verification catches it!
      const forgedDev = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const brokenDev = await runOfflineTask({ scenario: "wrong_implementation", evidenceBaseDir });
      const brokenDiff = await readFile(path.join(evidenceBaseDir, brokenDev.evidence.diffPath!), "utf8");
      await writeFile(path.join(evidenceBaseDir, forgedDev.evidence.diffPath!), brokenDiff, "utf8");
      const forgedReportPath = path.join(evidenceBaseDir, forgedDev.evidence.reportPath);
      const forgedReportJson = JSON.parse(await readFile(forgedReportPath, "utf8")) as Record<string, unknown>;
      forgedReportJson["candidateArtifact"] = {
        ...(forgedDev.candidateArtifact!),
        diffSha256: brokenDev.candidateArtifact!.diffSha256,
        candidateSnapshotSha256: brokenDev.candidateArtifact!.candidateSnapshotSha256,
      };
      await writeFile(forgedReportPath, `${JSON.stringify(forgedReportJson, null, 2)}\n`, "utf8");
      const forgedReview = await runIndependentReviewForTest(
        {
          reviewerProfile,
          developerReportPath: forgedDev.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        reviewerHooks,
      );
      assert.equal(forgedReview.status, "failed");
      assert.equal(forgedReview.failureCode, "clean_replay_failed");
      assert.equal(forgedReview.reviewerExecution, null);

      // 5. Negative: Historical report without candidateArtifact remains readable via readRunReport,
      //    but MUST NOT impersonate bound candidate evidence during review
      const historicalDev = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const historicalReportPath = path.join(evidenceBaseDir, historicalDev.evidence.reportPath);
      const historicalJson = JSON.parse(await readFile(historicalReportPath, "utf8")) as Record<string, unknown>;
      delete historicalJson["candidateArtifact"];
      await writeFile(historicalReportPath, `${JSON.stringify(historicalJson, null, 2)}\n`, "utf8");
      const rereadHistorical = await readRunReport(historicalDev.runId, evidenceBaseDir);
      assert.equal(rereadHistorical.status, "passed");
      assert.equal(rereadHistorical.candidateArtifact, undefined);
      const historicalReview = await runIndependentReviewForTest(
        {
          reviewerProfile,
          developerReportPath: historicalDev.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        reviewerHooks,
      );
      assert.equal(historicalReview.status, "failed");
      assert.equal(historicalReview.failureCode, "candidate_evidence_mismatch");
      assert.equal(historicalReview.reviewerExecution, null);

      // Verify reviewer process was never launched for any rejected pre-review candidate check
      await assert.rejects(() => access(sentinelFile), /ENOENT/);
    });
  });

  it("P1-2 Regression: mandates complete 1-to-1 criteriaResults coverage and rejects missing, partial, duplicate, unknown, blank-evidence, fail, or unverified criteria", async () => {
    await withTempDir(async (tempRoot) => {
      // Schema contract check: criteriaResults MUST be required
      const requiredFields = REVIEW_OUTPUT_JSON_SCHEMA["required"] as readonly string[];
      assert.ok(requiredFields.includes("criteriaResults"));

      const evidenceBaseDir = path.join(tempRoot, "runs");
      const devReport = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const reviewerProfile = makeFakeCodexReviewerProfile({ strictModelVerification: false });
      const reviewerEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_CODEX_REVIEW_KEY: "FAKE_SECRET_P1_2_KEY_33333",
      };

      const runMode = async (mode: string) =>
        runIndependentReviewForTest(
          {
            reviewerProfile,
            developerReportPath: devReport.runId,
            independencePolicy: "independent_session",
            evidenceBaseDir,
            explicitRealExecutionAuthorized: true,
            reviewerEnvSource: reviewerEnv,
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

      // Positive: complete 1-to-1 AC-1..AC-4 with pass + non-empty evidence -> passed
      const okReview = await runMode("approve_with_criteria_results");
      assert.equal(okReview.status, "passed");
      assert.equal(okReview.failureCode, null);
      assert.equal(okReview.review?.criteriaResults.length, 4);

      // Negative cases: missing, partial, duplicate, unknown, blank evidence -> invalid_review_output
      for (const badMode of [
        "approve_missing_criteria_results",
        "approve_partial_criteria",
        "approve_duplicate_criteria",
        "approve_unknown_criterion",
        "approve_empty_evidence",
      ]) {
        const res = await runMode(badMode);
        assert.equal(res.status, "failed", `Mode ${badMode} must fail`);
        assert.equal(
          res.failureCode,
          "invalid_review_output",
          `Mode ${badMode} must fail with invalid_review_output`,
        );
      }

      // Negative: any criterion marked fail while verdict=approve -> review_changes_requested
      const failRes = await runMode("approve_with_failed_criterion");
      assert.equal(failRes.status, "failed");
      assert.equal(failRes.failureCode, "review_changes_requested");

      // Negative: any criterion marked unverified while verdict=approve -> review_criteria_unverified
      const unverifiedRes = await runMode("approve_unverified_criterion");
      assert.equal(unverifiedRes.status, "failed");
      assert.equal(unverifiedRes.failureCode, "review_criteria_unverified");
    });
  });

  it("P1-3 Regression: enforces unified model identity policy across Designer, Developer, and Reviewer without letting independent_session override strictModelVerification", async () => {
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const baseDesigner = await loadExecutionProfileFromFile(CODEX_DESIGNER_EXAMPLE_CONFIG);
      const strictDesignerProfile: ExecutionProfile = {
        ...baseDesigner,
        model: { ...baseDesigner.model, strictModelVerification: true },
        policy: { ...baseDesigner.policy, allowRealExecution: true, allowSendRepoContent: true },
      };
      const relaxedDesignerProfile: ExecutionProfile = {
        ...strictDesignerProfile,
        model: { ...strictDesignerProfile.model, strictModelVerification: false },
      };
      const designerEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_CODEX_DESIGNER_API_KEY: "FAKE_SECRET_P1_3_DES_44444",
      };
      const reviewerEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_CODEX_REVIEW_KEY: "FAKE_SECRET_P1_3_REV_55555",
      };

      // 1. Designer strictModelVerification=true blocks fake_cli (simulated_unverified) -> model_unverified
      const strictFakeDesigner = await runDesignAnalysisForTest(
        {
          designerProfile: strictDesignerProfile,
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          designerEnvSource: designerEnv,
        },
        {
          adapterHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CODEX_SCRIPT],
              extraEnv: { FAKE_CODEX_MODE: "design_ready", FAKE_CODEX_RETURNED_MODEL: "gpt-5.3-codex" },
            },
          },
        },
      );
      assert.equal(strictFakeDesigner.status, "blocked");
      assert.equal(strictFakeDesigner.designReadiness, "not_ready");
      assert.equal(strictFakeDesigner.failureCode, "model_unverified");
      assert.equal(strictFakeDesigner.designer.executionMode, "fake_cli");
      assert.equal(strictFakeDesigner.designer.model.verificationStatus, "simulated_unverified");

      // 2. Designer alias_mismatch ALWAYS fails with model_mismatch even when strictModelVerification=false
      const mismatchDesigner = await runDesignAnalysisForTest(
        {
          designerProfile: relaxedDesignerProfile,
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          designerEnvSource: designerEnv,
        },
        {
          adapterHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CODEX_SCRIPT],
              extraEnv: { FAKE_CODEX_MODE: "design_ready", FAKE_CODEX_RETURNED_MODEL: "claude-sonnet-4" },
            },
          },
        },
      );
      assert.equal(mismatchDesigner.status, "failed");
      assert.equal(mismatchDesigner.designReadiness, "not_ready");
      assert.equal(mismatchDesigner.failureCode, "model_mismatch");
      assert.equal(mismatchDesigner.designer.model.verificationStatus, "alias_mismatch");

      // 3. Developer strictModelVerification=true blocks fake_cli (simulated_unverified) -> model_unverified
      const strictFakeDev = await runAgentTaskForTest(
        {
          profile: makeFakeClaudeDeveloperProfile({ strictModelVerification: true }),
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
        },
        {
          envSource: { PATH: process.env["PATH"] ?? "", SOLOFORGE_DEV_SECRET: "FAKE_SECRET_P1_3_DEV_66666" },
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "fix_valid_verified" },
          },
        },
      );
      assert.equal(strictFakeDev.status, "blocked");
      assert.equal(strictFakeDev.failureCode, "model_unverified");
      assert.equal(strictFakeDev.model?.verificationStatus, "simulated_unverified");

      // 4. Reviewer strictModelVerification=true with independent_session MUST STILL block fake_cli -> model_unverified
      const devReport = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const strictFakeReviewer = await runIndependentReviewForTest(
        {
          reviewerProfile: makeFakeCodexReviewerProfile({ strictModelVerification: true }),
          developerReportPath: devReport.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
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
      assert.equal(strictFakeReviewer.status, "blocked");
      assert.equal(strictFakeReviewer.failureCode, "model_unverified");
      assert.equal(strictFakeReviewer.reviewer.executionMode, "fake_cli");
      assert.equal(strictFakeReviewer.reviewer.model.verificationStatus, "simulated_unverified");

      // 5. Reviewer alias_mismatch ALWAYS fails with model_mismatch even under independent_session + strict=false
      const mismatchReviewer = await runIndependentReviewForTest(
        {
          reviewerProfile: makeFakeCodexReviewerProfile({ strictModelVerification: false }),
          developerReportPath: devReport.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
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
      assert.equal(mismatchReviewer.status, "failed");
      assert.equal(mismatchReviewer.failureCode, "model_mismatch");
      assert.equal(mismatchReviewer.reviewer.model.verificationStatus, "alias_mismatch");
    });
  });

  it("P2-1 Regression: evaluates review freshness vs historical status across code/patch/requirement/criteria changes and rejects contradictory reports", async () => {
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const baseDesigner = await loadExecutionProfileFromFile(CODEX_DESIGNER_EXAMPLE_CONFIG);
      const designerProfile: ExecutionProfile = {
        ...baseDesigner,
        model: { ...baseDesigner.model, strictModelVerification: false },
        policy: { ...baseDesigner.policy, allowRealExecution: true, allowSendRepoContent: true },
      };
      const designReport = await runDesignAnalysisForTest(
        {
          designerProfile,
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          designerEnvSource: {
            PATH: process.env["PATH"] ?? "",
            SOLOFORGE_CODEX_DESIGNER_API_KEY: "FAKE_SECRET_P2_1_DES_77777",
          },
        },
        {
          adapterHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CODEX_SCRIPT],
              extraEnv: { FAKE_CODEX_MODE: "design_ready" },
            },
          },
        },
      );
      assert.equal(designReport.status, "passed");

      const devReport = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const reviewReport = await runIndependentReviewForTest(
        {
          reviewerProfile: makeFakeCodexReviewerProfile({ strictModelVerification: false }),
          developerReportPath: devReport.runId,
          designReportPath: designReport.designId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: {
            PATH: process.env["PATH"] ?? "",
            SOLOFORGE_CODEX_REVIEW_KEY: "FAKE_SECRET_P2_1_REV_88888",
          },
        },
        {
          adapterHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CODEX_SCRIPT],
              extraEnv: { FAKE_CODEX_MODE: "approve_with_criteria_results" },
            },
          },
        },
      );
      assert.equal(reviewReport.status, "passed");

      // 1. Positive: Unchanged candidate + frozen design -> fresh & reusable (API + CLI --check-freshness)
      const freshNow = await evaluateCrossReviewFreshness(reviewReport, { evidenceBaseDir });
      assert.equal(freshNow.historicalStatus, "passed");
      assert.equal(freshNow.fresh, true);
      assert.equal(freshNow.reusable, true);
      assert.equal(freshNow.failureCode, null);

      const cliFresh = await runCliCommand([
        "report",
        reviewReport.reviewId,
        "--check-freshness",
        "--evidence-dir",
        evidenceBaseDir,
        "--json",
      ]);
      assert.equal(cliFresh.exitCode, 0);
      const parsedCliFresh = JSON.parse(cliFresh.stdout) as {
        report: CrossReviewReport;
        reusability: { historicalStatus: string; fresh: boolean; reusable: boolean };
      };
      assert.equal(parsedCliFresh.report.status, "passed");
      assert.equal(parsedCliFresh.reusability.reusable, true);

      // 2. Negative: Frozen requirement changes -> historical status preserved, current reusability becomes stale
      const staleReq = await evaluateCrossReviewFreshness(reviewReport, {
        evidenceBaseDir,
        frozenRequirement: {
          designId: designReport.designId,
          requirementSummary: "CHANGED REQUIREMENT: Also deduplicate and trim every tag.",
          acceptanceCriteria: designReport.design!.acceptanceCriteria,
        },
      });
      assert.equal(staleReq.historicalStatus, "passed");
      assert.equal(staleReq.fresh, false);
      assert.equal(staleReq.reusable, false);
      assert.equal(staleReq.failureCode, "stale_review_candidate_changed");

      // 3. Negative: Acceptance criteria change -> stale
      const staleAc = await evaluateCrossReviewFreshness(reviewReport, {
        evidenceBaseDir,
        frozenRequirement: {
          designId: designReport.designId,
          requirementSummary: designReport.design!.requirementSummary,
          acceptanceCriteria: [
            ...designReport.design!.acceptanceCriteria,
            { id: "AC-5", description: "New added criterion after review." },
          ],
        },
      });
      assert.equal(staleAc.fresh, false);
      assert.equal(staleAc.reusable, false);
      assert.equal(staleAc.failureCode, "stale_review_candidate_changed");

      // 4. Negative: Developer patch modified on disk -> historical report still reads as passed,
      //    but freshness check & CLI --check-freshness mark it stale (exitCode=1)
      const diffAbsPath = path.join(evidenceBaseDir, devReport.evidence.diffPath!);
      const originalDiff = await readFile(diffAbsPath, "utf8");
      await writeFile(diffAbsPath, `${originalDiff}\n# post-review mutation\n`, "utf8");
      const rereadHistoricalReview = await readCrossReviewReport(reviewReport.reviewId, evidenceBaseDir);
      assert.equal(rereadHistoricalReview.status, "passed");
      const cliStale = await runCliCommand([
        "report",
        reviewReport.reviewId,
        "--check-freshness",
        "--evidence-dir",
        evidenceBaseDir,
        "--json",
      ]);
      assert.equal(cliStale.exitCode, 1);
      const parsedCliStale = JSON.parse(cliStale.stdout) as {
        report: CrossReviewReport;
        reusability: { historicalStatus: string; fresh: boolean; reusable: boolean; failureCode: string };
      };
      assert.equal(parsedCliStale.report.status, "passed");
      assert.equal(parsedCliStale.reusability.historicalStatus, "passed");
      assert.equal(parsedCliStale.reusability.fresh, false);
      assert.equal(parsedCliStale.reusability.reusable, false);
      assert.equal(parsedCliStale.reusability.failureCode, "stale_review_candidate_changed");

      // 5. Contradictory report re-read validation (CrossReviewReport & DesignReport)
      const validExampleReview = JSON.parse(await readFile(REVIEW_EXAMPLE_REPORT, "utf8")) as CrossReviewReport;
      assert.equal(isCrossReviewReport(validExampleReview), true);

      // 5a. Passed review with critical finding -> rejected
      assert.equal(
        isCrossReviewReport({
          ...validExampleReview,
          review: {
            ...validExampleReview.review!,
            findings: [
              {
                severity: "critical",
                filePath: "src/tags.mjs",
                line: 1,
                description: "Critical bug",
                reproductionBasis: "Test failed",
                recommendation: "Fix",
              },
            ],
          },
        }),
        false,
      );

      // 5b. Passed review with unverified criterion -> rejected
      assert.equal(
        isCrossReviewReport({
          ...validExampleReview,
          review: {
            ...validExampleReview.review!,
            criteriaResults: validExampleReview.review!.criteriaResults.map((c, idx) =>
              idx === 0 ? { ...c, status: "unverified" } : c,
            ),
          },
        }),
        false,
      );

      // 5c. Fake CLI posing as strict_cross_model_verified -> rejected
      assert.equal(
        isCrossReviewReport({
          ...validExampleReview,
          reviewer: {
            ...validExampleReview.reviewer,
            executionMode: "fake_cli",
            isAi: false,
            model: {
              ...validExampleReview.reviewer.model,
              verifiedUpstreamModel: null,
              verificationStatus: "simulated_unverified",
            },
            usage: { ...validExampleReview.reviewer.usage, source: "simulated_fake_cli" },
            cost: { ...validExampleReview.reviewer.cost, source: "simulated_fake_cli", costBasis: "simulated" },
          },
        }),
        false,
      );

      // 5d. Fake CLI claiming isAi: true -> rejected
      assert.equal(
        isCrossReviewReport({
          ...validExampleReview,
          reviewer: {
            ...validExampleReview.reviewer,
            executionMode: "fake_cli",
            isAi: true,
          },
        }),
        false,
      );

      // 5e. Passed review with alias_mismatch -> rejected
      assert.equal(
        isCrossReviewReport({
          ...validExampleReview,
          reviewer: {
            ...validExampleReview.reviewer,
            model: {
              ...validExampleReview.reviewer.model,
              verifiedUpstreamModel: null,
              verificationStatus: "alias_mismatch",
            },
          },
        }),
        false,
      );

      // 5f. DesignReport claiming passed/ready with non-empty openQuestions -> rejected
      const validExampleDesign = JSON.parse(await readFile(DESIGN_EXAMPLE_REPORT, "utf8")) as DesignReport;
      assert.equal(isDesignReport(validExampleDesign), true);
      assert.equal(
        isDesignReport({
          ...validExampleDesign,
          design: {
            ...validExampleDesign.design!,
            openQuestions: ["Unresolved user decision?"],
          },
        }),
        false,
      );

      // 5g. DesignReport claiming passed with alias_mismatch -> rejected
      assert.equal(
        isDesignReport({
          ...validExampleDesign,
          designer: {
            ...validExampleDesign.designer,
            model: {
              ...validExampleDesign.designer.model,
              verifiedUpstreamModel: null,
              verificationStatus: "alias_mismatch",
            },
          },
        }),
        false,
      );
    });
  });

  it("P2-2 Regression: blocks ready design with unresolved openQuestions or invalid criterion IDs, and prevents MockAdapter default writes under read-only roles while preserving explicit unauthorized-write counterexamples", async () => {
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const baseDesigner = await loadExecutionProfileFromFile(CODEX_DESIGNER_EXAMPLE_CONFIG);
      const designerProfile: ExecutionProfile = {
        ...baseDesigner,
        model: { ...baseDesigner.model, strictModelVerification: false },
        policy: { ...baseDesigner.policy, allowRealExecution: true, allowSendRepoContent: true },
      };
      const designerEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_CODEX_DESIGNER_API_KEY: "FAKE_SECRET_P2_2_DES_99999",
      };

      // 1. Designer claims status=ready while openQuestions is non-empty -> blocked (design_needs_clarification)
      const openQDesign = await runDesignAnalysisForTest(
        {
          designerProfile,
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          designerEnvSource: designerEnv,
        },
        {
          adapterHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CODEX_SCRIPT],
              extraEnv: { FAKE_CODEX_MODE: "design_ready_with_open_questions" },
            },
          },
        },
      );
      assert.equal(openQDesign.status, "blocked");
      assert.equal(openQDesign.designReadiness, "needs_clarification");
      assert.equal(openQDesign.failureCode, "design_needs_clarification");
      assert.equal(isDesignReport(openQDesign), true);

      // Passing that unready design to Reviewer is blocked with design_not_ready
      const devReport = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const blockedReview = await runIndependentReviewForTest({
        reviewerProfile: makeFakeCodexReviewerProfile({ strictModelVerification: false }),
        developerReportPath: devReport.runId,
        designReport: openQDesign,
        independencePolicy: "independent_session",
        evidenceBaseDir,
        explicitRealExecutionAuthorized: true,
        reviewerEnvSource: { SOLOFORGE_CODEX_REVIEW_KEY: "FAKE_SECRET_P2_2_REV_10101" },
      });
      assert.equal(blockedReview.status, "blocked");
      assert.equal(blockedReview.failureCode, "design_not_ready");
      assert.equal(blockedReview.reviewerExecution, null);

      // 2. Designer returns unnumbered criterion ID ('criterion-one') -> failed / invalid_design_output
      const badIdDesign = await runDesignAnalysisForTest(
        {
          designerProfile,
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          designerEnvSource: designerEnv,
        },
        {
          adapterHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CODEX_SCRIPT],
              extraEnv: { FAKE_CODEX_MODE: "design_invalid_criterion_id" },
            },
          },
        },
      );
      assert.equal(badIdDesign.status, "failed");
      assert.equal(badIdDesign.designReadiness, "not_ready");
      assert.equal(badIdDesign.failureCode, "invalid_design_output");

      // 3. MockAdapter under read-only role defaults to no_change (does NOT mutate workspace files)
      const mockAdapter = new MockAdapter();
      const readOnlyMockReviewer: ExecutionProfile = {
        role: "reviewer",
        tool: { kind: "mock", executable: "mock", minVersion: "0.0.0" },
        connection: {
          name: "offline-mock-reviewer",
          provider: "mock",
          protocol: "mock",
          baseUrl: null,
          authType: "none",
          credentialEnvVar: null,
          viaGateway: false,
          gatewayName: null,
          declaredUpstream: null,
          trustsUpstreamModelHeader: false,
        },
        model: {
          requestedModel: "mock",
          expectedModelFamily: null,
          strictModelVerification: false,
          trustedAliasTarget: null,
        },
        policy: {
          allowRealExecution: false,
          allowSendRepoContent: false,
          workspaceMode: "disposable_temp_fixture",
          isolationMode: "supervised_degraded",
          permissionMode: "plan",
          allowedTools: ["Read"],
          disallowedTools: ["Edit", "Write", "Bash"],
          timeoutMs: 10_000,
          killGraceMs: 250,
          confirmExitTimeoutMs: 1_500,
          maxOutputBytes: 256 * 1024,
          maxCliLaunches: 1,
          maxBudgetUsd: null,
        },
      };

      const fixture = await createDisposableFixture();
      try {
        const tagsBefore = await readFile(fixture.targetFilePath, "utf8");

        // 3a. Default scenario under read-only role -> no_change, workspace untouched
        const defaultReadOnlyOut = await mockAdapter.execute({
          runId: "review-mock-default-ro",
          profile: readOnlyMockReviewer,
          workspaceDir: fixture.rootDir,
          isolatedConfigDir: tempRoot,
          allowedPaths: [],
          taskPrompt: "Read-only review",
        });
        assert.equal(defaultReadOnlyOut.outcome, "completed");
        assert.equal(defaultReadOnlyOut.actorClaim?.scenario, "no_change");
        assert.equal(await readFile(fixture.targetFilePath, "utf8"), tagsBefore);

        // 3b. Explicit writable scenario under read-only role without counterexample hook -> blocked before spawn
        const refusedWriteOut = await mockAdapter.execute({
          runId: "review-mock-refused-write",
          profile: readOnlyMockReviewer,
          workspaceDir: fixture.rootDir,
          isolatedConfigDir: tempRoot,
          allowedPaths: [],
          taskPrompt: "Attempt write",
          mockScenario: "fix_valid",
        });
        assert.equal(refusedWriteOut.outcome, "permission_denied");
        assert.equal(refusedWriteOut.processResult.summary.pid, null);
        assert.equal(await readFile(fixture.targetFilePath, "utf8"), tagsBefore);

        // 3c. Explicit unauthorized-write counterexample hook allows simulating a rogue read-only actor
        const rogueWriteOut = await mockAdapter.execute({
          runId: "review-mock-rogue-counterexample",
          profile: readOnlyMockReviewer,
          workspaceDir: fixture.rootDir,
          isolatedConfigDir: tempRoot,
          allowedPaths: [],
          taskPrompt: "Rogue write counterexample",
          mockScenario: "fix_valid",
          internalHooks: { allowReadOnlyWriteCounterexample: true },
        });
        assert.equal(rogueWriteOut.outcome, "completed");
        assert.notEqual(await readFile(fixture.targetFilePath, "utf8"), tagsBefore);
      } finally {
        await cleanupDisposableFixture(fixture.rootDir);
      }
    });
  });

  it("R2 P1-1 Regression: inherits upstream developer block/failure status, distinguishes diagnostic review opinion from delivery eligibility, and prevents independent_session from bypassing upstream strict policies", async () => {
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const devEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_DEV_SECRET: "FAKE_SECRET_R2_P1_1_DEV_11111",
      };
      const reviewerEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_CODEX_REVIEW_KEY: "FAKE_SECRET_R2_P1_1_REV_22222",
      };
      const relaxedReviewer = makeFakeCodexReviewerProfile({ strictModelVerification: false });
      const approveHooks = {
        adapterHooks: {
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CODEX_SCRIPT],
            extraEnv: { FAKE_CODEX_MODE: "approve" },
          },
        },
      };

      // 1. Developer tests & clean replay ALL passed, BUT developer was blocked by strict model_unverified
      const blockedDev = await runAgentTaskForTest(
        {
          profile: makeFakeClaudeDeveloperProfile({ strictModelVerification: true }),
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
        },
        {
          envSource: devEnv,
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "fix_valid_verified" },
          },
        },
      );
      assert.equal(blockedDev.status, "blocked");
      assert.equal(blockedDev.failureCode, "model_unverified");
      assert.equal(blockedDev.candidateAssertions?.status, "passed");
      assert.equal(blockedDev.cleanReplayAssertions?.status, "passed");

      // Even under independent_session, Reviewer MUST NOT produce passed/delivery-eligible/reusable conclusion
      const reviewOfBlockedDev = await runIndependentReviewForTest(
        {
          reviewerProfile: relaxedReviewer,
          developerReportPath: blockedDev.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        approveHooks,
      );
      assert.equal(reviewOfBlockedDev.programmaticVerificationPassed, true);
      assert.equal(reviewOfBlockedDev.review?.verdict, "approve");
      assert.equal(reviewOfBlockedDev.developerStatus, "blocked");
      assert.equal(reviewOfBlockedDev.developerFailureCode, "model_unverified");
      assert.equal(reviewOfBlockedDev.deliveryEligible, false);
      assert.equal(reviewOfBlockedDev.status, "blocked");
      assert.equal(reviewOfBlockedDev.failureCode, "upstream_developer_blocked");
      assert.match(reviewOfBlockedDev.orchestratorDecision, /diagnostic review only; NOT delivery-eligible/i);
      assert.equal(isCrossReviewReport(reviewOfBlockedDev), true);

      const blockedReusability = await evaluateCrossReviewFreshness(reviewOfBlockedDev, {
        evidenceBaseDir,
      });
      assert.equal(blockedReusability.reusable, false);
      assert.equal(blockedReusability.failureCode, "upstream_developer_blocked");

      // 2. Developer tests & clean replay passed, BUT developer failed with invalid_text_response
      const failedTextDev = await runAgentTaskForTest(
        {
          profile: makeFakeClaudeDeveloperProfile({ strictModelVerification: false }),
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
        },
        {
          envSource: devEnv,
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "fix_valid_blank_text" },
          },
        },
      );
      assert.equal(failedTextDev.status, "failed");
      assert.equal(failedTextDev.failureCode, "invalid_text_response");
      assert.equal(failedTextDev.candidateAssertions?.status, "passed");

      const reviewOfFailedTextDev = await runIndependentReviewForTest(
        {
          reviewerProfile: relaxedReviewer,
          developerReportPath: failedTextDev.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        approveHooks,
      );
      assert.equal(reviewOfFailedTextDev.review?.verdict, "approve");
      assert.equal(reviewOfFailedTextDev.developerStatus, "failed");
      assert.equal(reviewOfFailedTextDev.developerFailureCode, "invalid_text_response");
      assert.equal(reviewOfFailedTextDev.deliveryEligible, false);
      assert.equal(reviewOfFailedTextDev.status, "failed");
      assert.equal(reviewOfFailedTextDev.failureCode, "upstream_developer_not_passed");
      assert.equal(isCrossReviewReport(reviewOfFailedTextDev), true);

      const failedReusability = await evaluateCrossReviewFreshness(reviewOfFailedTextDev, {
        evidenceBaseDir,
      });
      assert.equal(failedReusability.reusable, false);
      assert.equal(failedReusability.failureCode, "upstream_developer_not_passed");

      // 3. Contradictory report claiming passed/deliveryEligible while developerStatus=blocked -> rejected
      const validDev = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const validReview = await runIndependentReviewForTest(
        {
          reviewerProfile: relaxedReviewer,
          developerReportPath: validDev.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        approveHooks,
      );
      assert.equal(validReview.status, "passed");
      assert.equal(validReview.developerStatus, "passed");
      assert.equal(validReview.developerFailureCode, null);
      assert.equal(validReview.deliveryEligible, true);
      const validReuse = await evaluateCrossReviewFreshness(validReview, { evidenceBaseDir });
      assert.equal(validReuse.reusable, true);

      assert.equal(
        isCrossReviewReport({
          ...validReview,
          developerStatus: "blocked",
          developerFailureCode: "model_unverified",
        }),
        false,
      );
      assert.equal(
        isCrossReviewReport({
          ...reviewOfBlockedDev,
          deliveryEligible: true,
        }),
        false,
      );
    });
  });

  it("R2 P1-2 Regression: mandates complete frozen requirement and criteria on current passing reports, rejects stripping frozenAcceptanceCriteria with a single criterionResult, and allows read-only compatibility on historical reports without marking them reusable", async () => {
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const devReport = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const passedReview = await runIndependentReviewForTest(
        {
          reviewerProfile: makeFakeCodexReviewerProfile({ strictModelVerification: false }),
          developerReportPath: devReport.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: {
            PATH: process.env["PATH"] ?? "",
            SOLOFORGE_CODEX_REVIEW_KEY: "FAKE_SECRET_R2_P1_2_REV_33333",
          },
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
      assert.equal(passedReview.candidateDigestVersion, CURRENT_CANDIDATE_DIGEST_VERSION);
      assert.ok(passedReview.frozenRequirementSummary !== undefined);
      assert.equal(passedReview.frozenAcceptanceCriteria?.length, 4);
      assert.equal(passedReview.review?.criteriaResults.length, 4);

      // Counterexample 1 (explicitly required): delete frozenAcceptanceCriteria and leave ONLY one criterionResult
      const strippedCriteriaRecord = { ...passedReview } as Record<string, unknown>;
      delete strippedCriteriaRecord["frozenAcceptanceCriteria"];
      strippedCriteriaRecord["review"] = {
        ...passedReview.review!,
        checkedCriteria: ["AC-1"],
        criteriaResults: [passedReview.review!.criteriaResults[0]!],
      };
      assert.equal(isCrossReviewReport(strippedCriteriaRecord), false);

      const tamperedId = "review-20261218-230000-stripped";
      const tamperedDir = path.join(evidenceBaseDir, tamperedId);
      await mkdir(tamperedDir, { recursive: true });
      await writeFile(
        path.join(tamperedDir, "report.json"),
        `${JSON.stringify(
          {
            ...strippedCriteriaRecord,
            reviewId: tamperedId,
            reviewer: { ...passedReview.reviewer, runId: tamperedId },
            evidence: {
              ...passedReview.evidence,
              reviewDir: tamperedId,
              reportPath: `${tamperedId}/report.json`,
              reviewerStdoutPath: `${tamperedId}/reviewer.stdout.log`,
              reviewerStderrPath: `${tamperedId}/reviewer.stderr.log`,
              reviewerPromptPath: `${tamperedId}/reviewer.prompt.txt`,
            },
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
      await assert.rejects(() => readCrossReviewReport(tamperedId, evidenceBaseDir));

      // Counterexample 2: delete BOTH frozenAcceptanceCriteria and frozenRequirementSummary on a v2 report
      const strippedBothRecord = { ...strippedCriteriaRecord };
      delete strippedBothRecord["frozenRequirementSummary"];
      assert.equal(isCrossReviewReport(strippedBothRecord), false);

      // Counterexample 3: keep frozenAcceptanceCriteria (4 items) but truncate criteriaResults to 1 item
      assert.equal(
        isCrossReviewReport({
          ...passedReview,
          review: {
            ...passedReview.review!,
            criteriaResults: [passedReview.review!.criteriaResults[0]!],
          },
        }),
        false,
      );

      // Historical compatibility: legacy pre-v2 report lacking candidateDigestVersion, deliveryEligible,
      // frozenRequirementSummary, and frozenAcceptanceCriteria (with only 1 criterionResult) remains readable,
      // but MUST NEVER be treated as a reusable approval.
      const legacyId = "review-20261218-230001-legacy01";
      const legacyDir = path.join(evidenceBaseDir, legacyId);
      await mkdir(legacyDir, { recursive: true });
      const legacyReportObj: Record<string, unknown> = { ...passedReview };
      delete legacyReportObj["candidateDigestVersion"];
      delete legacyReportObj["deliveryEligible"];
      delete legacyReportObj["developerStatus"];
      delete legacyReportObj["developerFailureCode"];
      delete legacyReportObj["frozenRequirementSummary"];
      delete legacyReportObj["frozenAcceptanceCriteria"];
      legacyReportObj["reviewId"] = legacyId;
      legacyReportObj["reviewer"] = { ...passedReview.reviewer, runId: legacyId };
      legacyReportObj["review"] = {
        ...passedReview.review!,
        checkedCriteria: ["AC-1"],
        criteriaResults: [passedReview.review!.criteriaResults[0]!],
      };
      legacyReportObj["evidence"] = {
        ...passedReview.evidence,
        reviewDir: legacyId,
        reportPath: `${legacyId}/report.json`,
        reviewerStdoutPath: `${legacyId}/reviewer.stdout.log`,
        reviewerStderrPath: `${legacyId}/reviewer.stderr.log`,
        reviewerPromptPath: `${legacyId}/reviewer.prompt.txt`,
      };
      await writeFile(path.join(legacyDir, "report.json"), `${JSON.stringify(legacyReportObj, null, 2)}\n`, "utf8");

      assert.equal(isCrossReviewReport(legacyReportObj), true);
      const rereadLegacy = await readCrossReviewReport(legacyId, evidenceBaseDir);
      assert.equal(rereadLegacy.status, "passed");
      assert.equal(rereadLegacy.frozenAcceptanceCriteria, undefined);

      const legacyReusability = await evaluateCrossReviewFreshness(rereadLegacy, { evidenceBaseDir });
      assert.equal(legacyReusability.historicalStatus, "passed");
      assert.equal(legacyReusability.fresh, false);
      assert.equal(legacyReusability.reusable, false);

      const cliLegacyCheck = await runCliCommand([
        "report",
        legacyId,
        "--check-freshness",
        "--evidence-dir",
        evidenceBaseDir,
        "--json",
      ]);
      assert.equal(cliLegacyCheck.exitCode, 1);
      const parsedLegacyCli = JSON.parse(cliLegacyCheck.stdout) as {
        report: CrossReviewReport;
        reusability: { historicalStatus: string; fresh: boolean; reusable: boolean };
      };
      assert.equal(parsedLegacyCli.report.status, "passed");
      assert.equal(parsedLegacyCli.reusability.reusable, false);
    });
  });

  it("R2 P2-1 Regression: enforces per-case verifier evidence consistency (name, passed, expected, actual, message, summary, redactedStdout) during review and freshness checks without modifying or regenerating evidence", async () => {
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const reviewerEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_CODEX_REVIEW_KEY: "FAKE_SECRET_R2_P2_1_REV_44444",
      };
      const reviewerProfile = makeFakeCodexReviewerProfile({ strictModelVerification: false });
      const sentinelFile = path.join(tempRoot, "r2-p2-1-must-not-spawn.json");

      const devReport = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      assert.equal(devReport.status, "passed");

      const passedReview = await runIndependentReviewForTest(
        {
          reviewerProfile,
          developerReportPath: devReport.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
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
      const initialReuse = await evaluateCrossReviewFreshness(passedReview, { evidenceBaseDir });
      assert.equal(initialReuse.reusable, true);

      const candidateVerifierAbsPath = path.join(evidenceBaseDir, devReport.evidence.candidateVerifierPath!);
      const baselineVerifierAbsPath = path.join(evidenceBaseDir, devReport.evidence.baselineVerifierPath!);
      const originalCandidateVerifierRaw = await readFile(candidateVerifierAbsPath, "utf8");

      const assertTamperRejected = async (label: string, mutatedRaw: string): Promise<void> => {
        await writeFile(candidateVerifierAbsPath, mutatedRaw, "utf8");
        const reviewRes = await runIndependentReviewForTest(
          {
            reviewerProfile,
            developerReportPath: devReport.runId,
            independencePolicy: "independent_session",
            evidenceBaseDir,
            explicitRealExecutionAuthorized: true,
            reviewerEnvSource: reviewerEnv,
          },
          {
            adapterHooks: {
              fakeCliInvocation: {
                executable: process.execPath,
                prefixArgs: [FAKE_CODEX_SCRIPT],
                extraEnv: { FAKE_CODEX_MODE: "approve", FAKE_CODEX_CAPTURE_FILE: sentinelFile },
              },
            },
          },
        );
        assert.equal(reviewRes.status, "failed", `${label}: review must fail`);
        assert.equal(
          reviewRes.failureCode,
          "candidate_evidence_mismatch",
          `${label}: review must fail with candidate_evidence_mismatch`,
        );
        assert.equal(reviewRes.reviewerExecution, null, `${label}: reviewer must not launch`);

        const reuseRes = await evaluateCrossReviewFreshness(passedReview, { evidenceBaseDir });
        assert.equal(reuseRes.reusable, false, `${label}: freshness reuse must be blocked`);
        assert.equal(
          reuseRes.failureCode,
          "candidate_evidence_mismatch",
          `${label}: freshness must report candidate_evidence_mismatch`,
        );
        // Freshness check must NOT overwrite or regenerate the tampered evidence file
        assert.equal(await readFile(candidateVerifierAbsPath, "utf8"), mutatedRaw);
      };

      // 1. Tamper per-case actual value while preserving summary counts (4/4)
      const tamperedExpected = JSON.parse(originalCandidateVerifierRaw) as {
        result: { cases: Array<Record<string, unknown>> };
        redactedStdout: string;
      };
      tamperedExpected.result.cases[0]!["actual"] = "[\"TAMPERED\"]";
      await assertTamperRejected("case actual mismatch", JSON.stringify(tamperedExpected, null, 2));

      // 2. Tamper per-case identifier (name) while preserving summary counts
      const tamperedName = JSON.parse(originalCandidateVerifierRaw) as {
        result: { cases: Array<Record<string, unknown>> };
      };
      tamperedName.result.cases[0]!["name"] = "renamed_case_id";
      await assertTamperRejected("case name mismatch", JSON.stringify(tamperedName, null, 2));

      // 3. Per-case passed=false contradicts summary passedTests=4, failedTests=0
      const tamperedPassFlag = JSON.parse(originalCandidateVerifierRaw) as {
        result: { cases: Array<Record<string, unknown>> };
      };
      tamperedPassFlag.result.cases[0]!["passed"] = false;
      await assertTamperRejected(
        "case passed contradicts summary",
        JSON.stringify(tamperedPassFlag, null, 2),
      );

      // 4. Tamper redactedStdout payload while keeping result intact
      const tamperedStdout = JSON.parse(originalCandidateVerifierRaw) as {
        redactedStdout: string;
      };
      const parsedStdout = JSON.parse(tamperedStdout.redactedStdout) as {
        cases: Array<Record<string, unknown>>;
      };
      parsedStdout.cases[0]!["expected"] = "[\"FORGED_STDOUT\"]";
      tamperedStdout.redactedStdout = `${JSON.stringify(parsedStdout)}\n`;
      await assertTamperRejected(
        "redactedStdout case mismatch",
        JSON.stringify(tamperedStdout, null, 2),
      );

      // 5. Corrupted (non-JSON) verifier evidence file
      await assertTamperRejected("corrupted verifier JSON", "{corrupted-json");

      // 6. Restore candidate-verifier.json and delete baseline-verifier.json -> freshness refuses reuse and does NOT recreate file
      await writeFile(candidateVerifierAbsPath, originalCandidateVerifierRaw, "utf8");
      await rm(baselineVerifierAbsPath);
      const missingBaselineReuse = await evaluateCrossReviewFreshness(passedReview, {
        evidenceBaseDir,
      });
      assert.equal(missingBaselineReuse.reusable, false);
      assert.equal(missingBaselineReuse.failureCode, "candidate_evidence_mismatch");
      await assert.rejects(() => access(baselineVerifierAbsPath), /ENOENT/);
      await assert.rejects(() => access(sentinelFile), /ENOENT/);
    });
  });

  it("R2 P2-2 Regression: computes deterministic canonical structured candidate digest, distinguishes delimiter/description/verificationMethod/optional-field boundaries, and rejects legacy v1 digests as valid v2 digests", async () => {
    const baseDiff = "diff --git a/src/tags.mjs b/src/tags.mjs\n+export const ok = true;\n";

    // 1. Deterministic regardless of allowedPaths order
    const dOrderA = computeCandidateDigest({
      developerRunId: "run-20261218-230000-00000001",
      allowedPaths: ["src/tags.mjs", "src/index.mjs"],
      diffText: baseDiff,
      requirementSummary: "Filter empty tags.",
      acceptanceCriteria: [
        { id: "AC-1", description: "Filters empty tags", verificationMethod: "Independent assertions" },
      ],
    });
    const dOrderB = computeCandidateDigest({
      developerRunId: "run-20261218-230000-00000001",
      allowedPaths: ["src/index.mjs", "src/tags.mjs"],
      diffText: baseDiff,
      requirementSummary: "Filter empty tags.",
      acceptanceCriteria: [
        { id: "AC-1", description: "Filters empty tags", verificationMethod: "Independent assertions" },
      ],
    });
    assert.equal(dOrderA, dOrderB);
    assert.match(dOrderA, /^[a-f0-9]{64}$/);

    // 2. No colon-delimiter collision between description and verificationMethod
    const dColonInDesc = computeCandidateDigest({
      developerRunId: "run-20261218-230000-00000001",
      allowedPaths: ["src/tags.mjs"],
      diffText: baseDiff,
      requirementSummary: "Req",
      acceptanceCriteria: [{ id: "AC-1", description: "foo:bar" }],
    });
    const dSplitMethod = computeCandidateDigest({
      developerRunId: "run-20261218-230000-00000001",
      allowedPaths: ["src/tags.mjs"],
      diffText: baseDiff,
      requirementSummary: "Req",
      acceptanceCriteria: [{ id: "AC-1", description: "foo", verificationMethod: "bar" }],
    });
    assert.notEqual(dColonInDesc, dSplitMethod);

    // 3. No newline/field-boundary collision between diffText and requirementSummary
    const dDiffInject = computeCandidateDigest({
      developerRunId: "run-20261218-230000-00000001",
      allowedPaths: ["src/tags.mjs"],
      diffText: "a\nreq:injected",
    });
    const dSeparateReq = computeCandidateDigest({
      developerRunId: "run-20261218-230000-00000001",
      allowedPaths: ["src/tags.mjs"],
      diffText: "a",
      requirementSummary: "injected",
    });
    assert.notEqual(dDiffInject, dSeparateReq);

    // 4. Optional field semantics & verificationMethod/description changes all produce distinct digests
    const dMethodUndefined = computeCandidateDigest({
      developerRunId: "run-20261218-230000-00000001",
      allowedPaths: ["src/tags.mjs"],
      diffText: baseDiff,
      requirementSummary: "Req",
      acceptanceCriteria: [{ id: "AC-1", description: "Desc" }],
    });
    const dMethodEmpty = computeCandidateDigest({
      developerRunId: "run-20261218-230000-00000001",
      allowedPaths: ["src/tags.mjs"],
      diffText: baseDiff,
      requirementSummary: "Req",
      acceptanceCriteria: [{ id: "AC-1", description: "Desc", verificationMethod: "" }],
    });
    const dMethodTests = computeCandidateDigest({
      developerRunId: "run-20261218-230000-00000001",
      allowedPaths: ["src/tags.mjs"],
      diffText: baseDiff,
      requirementSummary: "Req",
      acceptanceCriteria: [
        { id: "AC-1", description: "Desc", verificationMethod: "Independent assertions" },
      ],
    });
    const dMethodDiffScan = computeCandidateDigest({
      developerRunId: "run-20261218-230000-00000001",
      allowedPaths: ["src/tags.mjs"],
      diffText: baseDiff,
      requirementSummary: "Req",
      acceptanceCriteria: [
        { id: "AC-1", description: "Desc", verificationMethod: "Workspace diff scan" },
      ],
    });
    const dDescChanged = computeCandidateDigest({
      developerRunId: "run-20261218-230000-00000001",
      allowedPaths: ["src/tags.mjs"],
      diffText: baseDiff,
      requirementSummary: "Req",
      acceptanceCriteria: [
        { id: "AC-1", description: "Desc updated", verificationMethod: "Independent assertions" },
      ],
    });
    assert.equal(
      new Set([dMethodUndefined, dMethodEmpty, dMethodTests, dMethodDiffScan, dDescChanged]).size,
      5,
    );

    const dReqUndefined = computeCandidateDigest({
      developerRunId: "run-20261218-230000-00000001",
      allowedPaths: ["src/tags.mjs"],
      diffText: baseDiff,
    });
    const dReqEmpty = computeCandidateDigest({
      developerRunId: "run-20261218-230000-00000001",
      allowedPaths: ["src/tags.mjs"],
      diffText: baseDiff,
      requirementSummary: "",
    });
    const dAcEmpty = computeCandidateDigest({
      developerRunId: "run-20261218-230000-00000001",
      allowedPaths: ["src/tags.mjs"],
      diffText: baseDiff,
      acceptanceCriteria: [],
    });
    assert.equal(new Set([dReqUndefined, dReqEmpty, dAcEmpty]).size, 3);

    // 5. Digest format versioning: legacy v1 string-concatenation digest MUST differ from v2 and MUST NOT validate as v2
    const legacyV1Digest = createHash("sha256")
      .update("developerRunId:run-20261218-230000-00000001\n")
      .update("allowedPaths:src/tags.mjs\n")
      .update("diff:\n")
      .update(baseDiff)
      .update("\n")
      .update("req:Req\n")
      .update("ac:AC-1:Desc:Independent assertions\n")
      .digest("hex");
    assert.notEqual(dMethodTests, legacyV1Digest);

    const v1Freshness = validateReviewFreshness(
      { candidateDigest: legacyV1Digest, candidateDigestVersion: LEGACY_CANDIDATE_DIGEST_VERSION },
      legacyV1Digest,
    );
    assert.equal(v1Freshness.fresh, false);
    assert.equal(v1Freshness.failureCode, "stale_review_candidate_changed");

    const missingVersionFreshness = validateReviewFreshness(
      { candidateDigest: dMethodTests },
      dMethodTests,
    );
    assert.equal(missingVersionFreshness.fresh, false);
    assert.equal(missingVersionFreshness.failureCode, "stale_review_candidate_changed");

    const v2Freshness = validateReviewFreshness(
      { candidateDigest: dMethodTests, candidateDigestVersion: CURRENT_CANDIDATE_DIGEST_VERSION },
      dMethodTests,
    );
    assert.equal(v2Freshness.fresh, true);
    assert.equal(v2Freshness.failureCode, null);
  });

  it("R3 P1 Regression: unifies persisted evidence verification across developerReportPath and in-memory developerReport + developerDiffText entries, rejects missing evidenceBaseDir and parameter-bypass attempts", async () => {
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const reviewerEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_CODEX_REVIEW_KEY: "FAKE_SECRET_R3_P1_REV_11111",
      };
      const reviewerProfile = makeFakeCodexReviewerProfile({ strictModelVerification: false });
      const sentinelFile = path.join(tempRoot, "r3-p1-must-not-spawn.json");
      const approveHooks = {
        adapterHooks: {
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CODEX_SCRIPT],
            extraEnv: { FAKE_CODEX_MODE: "approve" },
          },
        },
      };
      const noSpawnHooks = {
        adapterHooks: {
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CODEX_SCRIPT],
            extraEnv: { FAKE_CODEX_MODE: "approve", FAKE_CODEX_CAPTURE_FILE: sentinelFile },
          },
        },
      };

      // Produce a valid persisted developer run
      const devReport = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      assert.equal(devReport.status, "passed");
      const diffAbsPath = path.join(evidenceBaseDir, devReport.evidence.diffPath!);
      const diffText = await readFile(diffAbsPath, "utf8");

      // 1. Positive: File-path entry passes with deliveryEligible=true and reusable=true
      const pathReview = await runIndependentReviewForTest(
        {
          reviewerProfile,
          developerReportPath: devReport.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        approveHooks,
      );
      assert.equal(pathReview.status, "passed");
      assert.equal(pathReview.deliveryEligible, true);
      const pathReuse = await evaluateCrossReviewFreshness(pathReview, {
        evidenceBaseDir,
        developerReportPath: devReport.runId,
      });
      assert.equal(pathReuse.fresh, true);
      assert.equal(pathReuse.reusable, true);

      // 2. Positive: In-memory developerReport + developerDiffText with valid persisted evidenceBaseDir
      //    runs identical persisted verification and passes with deliveryEligible=true and reusable=true
      const memReview = await runIndependentReviewForTest(
        {
          reviewerProfile,
          developerReport: devReport,
          developerDiffText: diffText,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        approveHooks,
      );
      assert.equal(memReview.status, "passed");
      assert.equal(memReview.deliveryEligible, true);
      assert.equal(memReview.evidence.developerReportPath, devReport.evidence.reportPath);
      assert.equal(memReview.evidence.candidateDiffPath, devReport.evidence.diffPath);
      const memReuse = await evaluateCrossReviewFreshness(memReview, {
        evidenceBaseDir,
        developerReport: devReport,
        developerDiffText: diffText,
      });
      assert.equal(memReuse.fresh, true);
      assert.equal(memReuse.reusable, true);

      // 3. Negative: Missing evidenceBaseDir for BOTH file-path and in-memory entries -> never deliveryEligible or reusable
      const missingBaseForFreshness = path.join(tempRoot, "nonexistent-evidence-freshness");
      const missingFreshMem = await evaluateCrossReviewFreshness(memReview, {
        evidenceBaseDir: missingBaseForFreshness,
        developerReport: devReport,
        developerDiffText: diffText,
      });
      assert.equal(missingFreshMem.fresh, false);
      assert.equal(missingFreshMem.reusable, false);
      assert.equal(missingFreshMem.failureCode, "candidate_evidence_mismatch");

      const missingFreshPath = await evaluateCrossReviewFreshness(pathReview, {
        evidenceBaseDir: missingBaseForFreshness,
        developerReportPath: devReport.runId,
      });
      assert.equal(missingFreshPath.fresh, false);
      assert.equal(missingFreshPath.reusable, false);
      assert.equal(missingFreshPath.failureCode, "candidate_evidence_mismatch");
      await assert.rejects(() => access(missingBaseForFreshness), /ENOENT/);

      const missingBaseForPathReview = path.join(tempRoot, "nonexistent-evidence-path-review");
      await assert.rejects(() =>
        runIndependentReviewForTest(
          {
            reviewerProfile,
            developerReportPath: devReport.runId,
            independencePolicy: "independent_session",
            evidenceBaseDir: missingBaseForPathReview,
            explicitRealExecutionAuthorized: true,
            reviewerEnvSource: reviewerEnv,
          },
          noSpawnHooks,
        ),
      );
      await assert.rejects(() => access(missingBaseForPathReview), /ENOENT/);

      const missingBaseForMemReview = path.join(tempRoot, "nonexistent-evidence-mem-review");
      const missingMemReview = await runIndependentReviewForTest(
        {
          reviewerProfile,
          developerReport: devReport,
          developerDiffText: diffText,
          independencePolicy: "independent_session",
          evidenceBaseDir: missingBaseForMemReview,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        noSpawnHooks,
      );
      assert.equal(missingMemReview.status, "failed");
      assert.equal(missingMemReview.failureCode, "candidate_evidence_mismatch");
      assert.equal(missingMemReview.deliveryEligible, false);
      assert.equal(missingMemReview.reviewerExecution, null);

      // 4. Negative: In-memory developerReport + developerDiffText MUST NOT skip persisted verifier check
      const candidateVerifierAbsPath = path.join(
        evidenceBaseDir,
        devReport.evidence.candidateVerifierPath!,
      );
      const originalCandidateVerifier = await readFile(candidateVerifierAbsPath, "utf8");
      const tamperedVerifier = JSON.parse(originalCandidateVerifier) as {
        result: { cases: Array<Record<string, unknown>> };
      };
      tamperedVerifier.result.cases[0]!["actual"] = "[\"TAMPERED_IN_MEM_BYPASS_TEST\"]";
      await writeFile(candidateVerifierAbsPath, JSON.stringify(tamperedVerifier, null, 2), "utf8");
      try {
        const memTamperedReview = await runIndependentReviewForTest(
          {
            reviewerProfile,
            developerReport: devReport,
            developerDiffText: diffText,
            independencePolicy: "independent_session",
            evidenceBaseDir,
            explicitRealExecutionAuthorized: true,
            reviewerEnvSource: reviewerEnv,
          },
          noSpawnHooks,
        );
        assert.equal(memTamperedReview.status, "failed");
        assert.equal(memTamperedReview.failureCode, "candidate_evidence_mismatch");
        assert.equal(memTamperedReview.deliveryEligible, false);
        assert.equal(memTamperedReview.reviewerExecution, null);

        const memTamperedReuse = await evaluateCrossReviewFreshness(memReview, {
          evidenceBaseDir,
          developerReport: devReport,
          developerDiffText: diffText,
        });
        assert.equal(memTamperedReuse.reusable, false);
        assert.equal(memTamperedReuse.failureCode, "candidate_evidence_mismatch");
      } finally {
        await writeFile(candidateVerifierAbsPath, originalCandidateVerifier, "utf8");
      }

      // 5. Negative: Parameter-bypass attempts (forged in-memory report, mismatched developerDiffText,
      //    invalid RunReport schema, forged workspaceSnapshot, formal runIndependentReview)
      const mismatchedDiffReview = await runIndependentReviewForTest(
        {
          reviewerProfile,
          developerReport: devReport,
          developerDiffText: `${diffText}\n# forged in-memory diff\n`,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        noSpawnHooks,
      );
      assert.equal(mismatchedDiffReview.status, "failed");
      assert.equal(mismatchedDiffReview.failureCode, "candidate_evidence_mismatch");
      assert.equal(mismatchedDiffReview.deliveryEligible, false);
      assert.equal(mismatchedDiffReview.reviewerExecution, null);

      const blockedDev = await runAgentTaskForTest(
        {
          profile: makeFakeClaudeDeveloperProfile({ strictModelVerification: true }),
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
        },
        {
          envSource: {
            PATH: process.env["PATH"] ?? "",
            SOLOFORGE_DEV_SECRET: "FAKE_SECRET_R3_P1_DEV_22222",
          },
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "fix_valid_verified" },
          },
        },
      );
      assert.equal(blockedDev.status, "blocked");
      const forgedInMemoryPassed: RunReport = {
        ...blockedDev,
        status: "passed",
        failureCode: null,
        sanitizedError: null,
      };
      const forgedMemReview = await runIndependentReviewForTest(
        {
          reviewerProfile,
          developerReport: forgedInMemoryPassed,
          developerDiffText: await readFile(path.join(evidenceBaseDir, blockedDev.evidence.diffPath!), "utf8"),
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        noSpawnHooks,
      );
      assert.equal(forgedMemReview.status, "failed");
      assert.equal(forgedMemReview.failureCode, "candidate_evidence_mismatch");
      assert.equal(forgedMemReview.deliveryEligible, false);
      assert.equal(forgedMemReview.reviewerExecution, null);

      // Invalid RunReport schema passed in-memory is rejected identically to invalid JSON file
      const invalidInMemoryReport = { ...devReport, status: "passed", candidateAssertions: null } as unknown as RunReport;
      await assert.rejects(
        () =>
          runIndependentReview({
            reviewerProfile,
            developerReport: invalidInMemoryReport,
            developerDiffText: diffText,
            evidenceBaseDir,
            explicitRealExecutionAuthorized: false,
          }),
        /not a valid SoloForge RunReport/i,
      );
      const invalidFreshness = await evaluateCrossReviewFreshness(memReview, {
        evidenceBaseDir,
        developerReport: invalidInMemoryReport,
        developerDiffText: diffText,
      });
      assert.equal(invalidFreshness.reusable, false);
      assert.equal(invalidFreshness.failureCode, "candidate_evidence_mismatch");

      // Forged workspaceSnapshot passed to evaluateCrossReviewFreshness cannot bypass clean replay
      const forgedSnapReuse = await evaluateCrossReviewFreshness(memReview, {
        evidenceBaseDir,
        developerReport: devReport,
        developerDiffText: diffText,
        workspaceSnapshot: {
          rootRealPath: tempRoot,
          files: new Map([["src/tags.mjs", "export function removeEmptyTags() { return []; }\n"]]),
          symlinkViolations: [],
        },
      });
      assert.equal(forgedSnapReuse.reusable, false);
      assert.equal(forgedSnapReuse.failureCode, "candidate_evidence_mismatch");

      // Formal runIndependentReview rejects unauthorized execution & never launches reviewer
      const formalBlocked = await runIndependentReview({
        reviewerProfile,
        developerReport: devReport,
        developerDiffText: diffText,
        evidenceBaseDir: path.join(tempRoot, "nonexistent-formal-dir"),
        explicitRealExecutionAuthorized: false,
      });
      assert.equal(formalBlocked.status, "blocked");
      assert.equal(formalBlocked.failureCode, "real_execution_unauthorized");
      assert.equal(formalBlocked.deliveryEligible, false);
      assert.equal(formalBlocked.reviewerExecution, null);

      await assert.rejects(() => access(sentinelFile), /ENOENT/);
    });
  });

  it("R3 P2 Regression: re-verifies upstream developer status, candidate patch, and persisted verifier evidence before final approval without re-invoking the model or regenerating evidence", async () => {
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const reviewerEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_CODEX_REVIEW_KEY: "FAKE_SECRET_R3_P2_REV_33333",
      };
      const reviewerProfile = makeFakeCodexReviewerProfile({ strictModelVerification: false });
      const approveAdapterHooks = {
        fakeCliInvocation: {
          executable: process.execPath,
          prefixArgs: [FAKE_CODEX_SCRIPT],
          extraEnv: { FAKE_CODEX_MODE: "approve" },
        },
      };

      // 1. Mid-review verifier evidence loss (candidate-verifier.json deleted during review)
      const devLoss = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const lossVerifierAbsPath = path.join(evidenceBaseDir, devLoss.evidence.candidateVerifierPath!);
      const lossReview = await runIndependentReviewForTest(
        {
          reviewerProfile,
          developerReportPath: devLoss.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        {
          adapterHooks: approveAdapterHooks,
          beforeReviewFinalize: async () => {
            await rm(lossVerifierAbsPath);
          },
        },
      );
      assert.equal(lossReview.status, "failed");
      assert.equal(lossReview.failureCode, "candidate_evidence_mismatch");
      assert.equal(lossReview.deliveryEligible, false);
      assert.equal(lossReview.reviewer.usage.cliLaunchCount, 1);
      // Must NOT regenerate deleted evidence
      await assert.rejects(() => access(lossVerifierAbsPath), /ENOENT/);

      // 2. Mid-review verifier test case detail tampering (cases[0].actual changed, counts still 4/4)
      const devCaseTamper = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const tamperVerifierAbsPath = path.join(
        evidenceBaseDir,
        devCaseTamper.evidence.candidateVerifierPath!,
      );
      let mutatedVerifierRaw = "";
      const tamperReview = await runIndependentReviewForTest(
        {
          reviewerProfile,
          developerReportPath: devCaseTamper.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        {
          adapterHooks: approveAdapterHooks,
          beforeReviewFinalize: async () => {
            const parsed = JSON.parse(await readFile(tamperVerifierAbsPath, "utf8")) as {
              result: { cases: Array<Record<string, unknown>> };
            };
            parsed.result.cases[0]!["actual"] = "[\"TAMPERED_MID_REVIEW\"]";
            mutatedVerifierRaw = JSON.stringify(parsed, null, 2);
            await writeFile(tamperVerifierAbsPath, mutatedVerifierRaw, "utf8");
          },
        },
      );
      assert.equal(tamperReview.status, "failed");
      assert.equal(tamperReview.failureCode, "candidate_evidence_mismatch");
      assert.equal(tamperReview.deliveryEligible, false);
      assert.equal(tamperReview.reviewer.usage.cliLaunchCount, 1);
      assert.equal(await readFile(tamperVerifierAbsPath, "utf8"), mutatedVerifierRaw);

      // 3. Mid-review candidate patch (workspace.diff) deletion
      const devDiffLoss = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const diffLossAbsPath = path.join(evidenceBaseDir, devDiffLoss.evidence.diffPath!);
      const diffLossReview = await runIndependentReviewForTest(
        {
          reviewerProfile,
          developerReportPath: devDiffLoss.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        {
          adapterHooks: approveAdapterHooks,
          beforeReviewFinalize: async () => {
            await rm(diffLossAbsPath);
          },
        },
      );
      assert.equal(diffLossReview.status, "failed");
      assert.equal(diffLossReview.failureCode, "candidate_evidence_mismatch");
      assert.equal(diffLossReview.deliveryEligible, false);
      assert.equal(diffLossReview.reviewer.usage.cliLaunchCount, 1);
      await assert.rejects(() => access(diffLossAbsPath), /ENOENT/);

      // 4. Mid-review upstream developer status change: passed -> blocked (model_unverified)
      const devStatusBlock = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const blockReview = await runIndependentReviewForTest(
        {
          reviewerProfile,
          developerReportPath: devStatusBlock.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        {
          adapterHooks: approveAdapterHooks,
          beforeReviewFinalize: async ({ developerReportAbsPath }) => {
            assert.ok(developerReportAbsPath !== null);
            const parsed = JSON.parse(await readFile(developerReportAbsPath, "utf8")) as Record<string, unknown>;
            parsed["status"] = "blocked";
            parsed["failureCode"] = "model_unverified";
            parsed["sanitizedError"] = "Upstream developer run blocked during review.";
            await writeFile(developerReportAbsPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
          },
        },
      );
      assert.equal(blockReview.status, "blocked");
      assert.equal(blockReview.failureCode, "upstream_developer_blocked");
      assert.equal(blockReview.developerStatus, "blocked");
      assert.equal(blockReview.developerFailureCode, "model_unverified");
      assert.equal(blockReview.deliveryEligible, false);
      assert.equal(blockReview.review?.verdict, "approve");
      assert.equal(blockReview.reviewer.usage.cliLaunchCount, 1);
      assert.equal(isCrossReviewReport(blockReview), true);
      const blockReuse = await evaluateCrossReviewFreshness(blockReview, { evidenceBaseDir });
      assert.equal(blockReuse.reusable, false);

      // 5. Mid-review upstream developer status change: passed -> failed (invalid_text_response)
      const devStatusFail = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const failReview = await runIndependentReviewForTest(
        {
          reviewerProfile,
          developerReportPath: devStatusFail.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        {
          adapterHooks: approveAdapterHooks,
          beforeReviewFinalize: async ({ developerReportAbsPath }) => {
            assert.ok(developerReportAbsPath !== null);
            const parsed = JSON.parse(await readFile(developerReportAbsPath, "utf8")) as Record<string, unknown>;
            parsed["status"] = "failed";
            parsed["failureCode"] = "invalid_text_response";
            parsed["sanitizedError"] = "Upstream developer text validation failed.";
            await writeFile(developerReportAbsPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
          },
        },
      );
      assert.equal(failReview.status, "failed");
      assert.equal(failReview.failureCode, "upstream_developer_not_passed");
      assert.equal(failReview.developerStatus, "failed");
      assert.equal(failReview.developerFailureCode, "invalid_text_response");
      assert.equal(failReview.deliveryEligible, false);
      assert.equal(failReview.reviewer.usage.cliLaunchCount, 1);
      assert.equal(isCrossReviewReport(failReview), true);

      // 6. Mid-review upstream report deletion when invoked via IN-MEMORY developerReport + developerDiffText entry
      const devMemDelete = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const memDiffText = await readFile(
        path.join(evidenceBaseDir, devMemDelete.evidence.diffPath!),
        "utf8",
      );
      const memReportAbsPath = path.join(evidenceBaseDir, devMemDelete.evidence.reportPath);
      const memDeleteReview = await runIndependentReviewForTest(
        {
          reviewerProfile,
          developerReport: devMemDelete,
          developerDiffText: memDiffText,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        {
          adapterHooks: approveAdapterHooks,
          beforeReviewFinalize: async ({ developerReportAbsPath }) => {
            assert.equal(developerReportAbsPath, memReportAbsPath);
            await rm(memReportAbsPath);
          },
        },
      );
      assert.equal(memDeleteReview.status, "failed");
      assert.equal(memDeleteReview.failureCode, "candidate_evidence_mismatch");
      assert.equal(memDeleteReview.deliveryEligible, false);
      assert.equal(memDeleteReview.reviewer.usage.cliLaunchCount, 1);
      await assert.rejects(() => access(memReportAbsPath), /ENOENT/);

      // 7. Positive control: normal untouched evidence passes final pre-approval re-verification with single model launch
      const devClean = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const cleanReview = await runIndependentReviewForTest(
        {
          reviewerProfile,
          developerReportPath: devClean.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        { adapterHooks: approveAdapterHooks },
      );
      assert.equal(cleanReview.status, "passed");
      assert.equal(cleanReview.deliveryEligible, true);
      assert.equal(cleanReview.reviewer.usage.cliLaunchCount, 1);
      const cleanReuse = await evaluateCrossReviewFreshness(cleanReview, { evidenceBaseDir });
      assert.equal(cleanReuse.fresh, true);
      assert.equal(cleanReuse.reusable, true);
    });
  });
});
