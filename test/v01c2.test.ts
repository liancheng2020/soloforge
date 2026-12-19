import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { parseClaudeCodeJsonOutput } from "../src/claudeCodeAdapter.js";
import {
  classifyCodexErrorEvent,
  CodexCliAdapter,
  evaluateCodexAccountSessionLoginStatus,
  parseCodexJsonlOutput,
} from "../src/codexCliAdapter.js";
import {
  listCollabIds,
  readCollabReport,
  runCollabPreflightAndDisclosureForTest,
  runMultiRoleCollab,
  runMultiRoleCollabForTest,
} from "../src/collabRunner.js";
import {
  DESIGN_OUTPUT_JSON_SCHEMA,
  readDesignReport,
  runDesignAnalysisForTest,
} from "../src/designRunner.js";
import {
  createDefaultMockProfile,
  loadExecutionProfileFromFile,
  validateExecutionProfile,
  type ExecutionProfile,
} from "../src/executionConfig.js";
import { isProcessGroupAlive } from "../src/processExecutor.js";
import { redactText } from "../src/redaction.js";
import { runIndependentReviewForTest } from "../src/reviewRunner.js";
import { runAdapterPreflight, runAgentTaskForTest } from "../src/runner.js";
import { isCollabReport, isDesignReport, type CollabReport, type DesignReport } from "../src/types.js";
import { readWriterLockState } from "../src/writerLock.js";

const FAKE_CLAUDE_SCRIPT = path.resolve(process.cwd(), "dist", "test", "fakeClaudeCli.js");
const FAKE_CODEX_SCRIPT = path.resolve(process.cwd(), "dist", "test", "fakeCodexCli.js");
const CLI_SCRIPT = path.resolve(process.cwd(), "dist", "src", "cli.js");
const CODEX_DESIGNER_EXAMPLE_CONFIG = path.resolve(
  process.cwd(),
  "docs",
  "examples",
  "v01c1-codex-designer-config.example.json",
);
const CODEX_DESIGNER_CHATGPT_CONFIG = path.resolve(
  process.cwd(),
  "docs",
  "examples",
  "v01c2-codex-designer-chatgpt-config.example.json",
);
const CLAUDE_DEV_EXAMPLE_CONFIG = path.resolve(
  process.cwd(),
  "docs",
  "examples",
  "v01b2-real-execution-config.example.json",
);
const CODEX_REVIEWER_EXAMPLE_CONFIG = path.resolve(
  process.cwd(),
  "docs",
  "examples",
  "v01c1-codex-reviewer-config.example.json",
);
const CODEX_REVIEWER_DEEPSEEK_CONFIG = path.resolve(
  process.cwd(),
  "docs",
  "examples",
  "v01c2-codex-reviewer-deepseek-config.example.json",
);
const COLLAB_EXAMPLE_REPORT = path.resolve(
  process.cwd(),
  "docs",
  "examples",
  "v01c2-sanitized-collab-report.example.json",
);

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v01c2-test-"));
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

function makeDesignerProfile(overrides?: {
  readonly allowRealExecution?: boolean;
  readonly allowSendRepoContent?: boolean;
  readonly permissionMode?: "plan" | "acceptEdits" | "dontAsk";
  readonly allowedTools?: readonly string[];
  readonly strictModelVerification?: boolean;
  readonly timeoutMs?: number;
  readonly killGraceMs?: number;
  readonly requestedModel?: string;
}): ExecutionProfile {
  return {
    role: "designer",
    tool: {
      kind: "codex_cli",
      executable: "codex",
      minVersion: "0.100.0",
    },
    connection: {
      name: "designer-codex-conn",
      provider: "openai_direct",
      protocol: "openai_responses_compatible",
      baseUrl: null,
      authType: "api_key_env",
      credentialEnvVar: "SOLOFORGE_CODEX_DESIGNER_KEY",
      viaGateway: false,
      gatewayName: null,
      declaredUpstream: "OpenAI",
      trustsUpstreamModelHeader: false,
    },
    model: {
      requestedModel: overrides?.requestedModel ?? "gpt-5.3-codex",
      expectedModelFamily: "gpt",
      strictModelVerification: overrides?.strictModelVerification ?? false,
      trustedAliasTarget: null,
    },
    policy: {
      allowRealExecution: overrides?.allowRealExecution ?? true,
      allowSendRepoContent: overrides?.allowSendRepoContent ?? true,
      workspaceMode: "disposable_temp_fixture",
      isolationMode: "supervised_degraded",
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

function makeDeveloperProfile(overrides?: {
  readonly allowRealExecution?: boolean;
  readonly allowSendRepoContent?: boolean;
  readonly viaGateway?: boolean;
  readonly trustsUpstreamModelHeader?: boolean;
  readonly strictModelVerification?: boolean;
  readonly requestedModel?: string;
  readonly expectedModelFamily?: string | null;
  readonly timeoutMs?: number;
  readonly killGraceMs?: number;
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
      name: "developer-gemini-conn",
      provider: viaGateway ? "gemini_via_compatible_gateway" : "anthropic_compatible",
      protocol: "anthropic_messages_compatible",
      baseUrl: viaGateway ? "https://gateway.example.test/anthropic" : null,
      authType: "api_key_env",
      credentialEnvVar: "SOLOFORGE_DEV_SECRET",
      viaGateway,
      gatewayName: viaGateway ? "GeminiCompatGateway" : null,
      declaredUpstream: "Google Gemini",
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
      allowRealExecution: overrides?.allowRealExecution ?? true,
      allowSendRepoContent: overrides?.allowSendRepoContent ?? true,
      workspaceMode: "disposable_temp_fixture",
      isolationMode: "supervised_degraded",
      permissionMode: "acceptEdits",
      allowedTools: ["Read", "Edit"],
      disallowedTools: ["Bash", "Write", "WebFetch", "WebSearch"],
      timeoutMs: overrides?.timeoutMs ?? 15_000,
      killGraceMs: overrides?.killGraceMs ?? 250,
      confirmExitTimeoutMs: 1_500,
      maxOutputBytes: 512 * 1024,
      maxCliLaunches: 1,
      maxBudgetUsd: 0.5,
    },
  };
}

function makeReviewerProfile(overrides?: {
  readonly allowRealExecution?: boolean;
  readonly allowSendRepoContent?: boolean;
  readonly permissionMode?: "plan" | "acceptEdits" | "dontAsk";
  readonly allowedTools?: readonly string[];
  readonly strictModelVerification?: boolean;
  readonly requestedModel?: string;
  readonly expectedModelFamily?: string | null;
  readonly timeoutMs?: number;
  readonly killGraceMs?: number;
}): ExecutionProfile {
  return {
    role: "reviewer",
    tool: {
      kind: "codex_cli",
      executable: "codex",
      minVersion: "0.100.0",
    },
    connection: {
      name: "reviewer-codex-conn",
      provider: "openai_direct",
      protocol: "openai_responses_compatible",
      baseUrl: null,
      authType: "api_key_env",
      credentialEnvVar: "SOLOFORGE_CODEX_REVIEW_KEY",
      viaGateway: false,
      gatewayName: null,
      declaredUpstream: "OpenAI",
      trustsUpstreamModelHeader: false,
    },
    model: {
      requestedModel: overrides?.requestedModel ?? "gpt-5.3-codex",
      expectedModelFamily:
        overrides?.expectedModelFamily !== undefined ? overrides.expectedModelFamily : "gpt",
      strictModelVerification: overrides?.strictModelVerification ?? false,
      trustedAliasTarget: null,
    },
    policy: {
      allowRealExecution: overrides?.allowRealExecution ?? true,
      allowSendRepoContent: overrides?.allowSendRepoContent ?? true,
      workspaceMode: "disposable_temp_fixture",
      isolationMode: "supervised_degraded",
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

function fakeCodexInvocation(extraEnv: Record<string, string>) {
  return {
    executable: process.execPath,
    prefixArgs: [FAKE_CODEX_SCRIPT],
    extraEnv,
  };
}

function fakeClaudeInvocation(extraEnv: Record<string, string>) {
  return {
    executable: process.execPath,
    prefixArgs: [FAKE_CLAUDE_SCRIPT],
    extraEnv,
  };
}

describe("V01-C2 Multi-Role Collaboration, Shared Acceptance Basis & Independence", () => {
  it("runs multi-role offline preflight and pre-execution disclosure with independence projection and secret protection", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceBaseDir = path.join(tmpDir, "evidence");
      const designerSecret = "sk-designer-preflight-secret-9911";
      const devSecret = "sk-dev-preflight-secret-8822";
      const reviewerSecret = "sk-reviewer-preflight-secret-7733";

      // 1. Gateway with trustsUpstreamModelHeader=false -> projects strict_cross_model block honestly.
      const gatewayPlan = await runCollabPreflightAndDisclosureForTest(
        {
          designerProfile: makeDesignerProfile({ strictModelVerification: true }),
          developerProfile: makeDeveloperProfile({
            viaGateway: true,
            trustsUpstreamModelHeader: false,
            strictModelVerification: true,
          }),
          reviewerProfile: makeReviewerProfile({ strictModelVerification: true }),
          independencePolicy: "strict_cross_model",
          evidenceBaseDir,
          designerEnvSource: { SOLOFORGE_CODEX_DESIGNER_KEY: designerSecret },
          developerEnvSource: { SOLOFORGE_DEV_SECRET: devSecret },
          reviewerEnvSource: { SOLOFORGE_CODEX_REVIEW_KEY: reviewerSecret },
        },
        {
          designerHooks: { fakeCliInvocation: fakeCodexInvocation({}) },
          developerHooks: { fakeCliInvocation: fakeClaudeInvocation({}) },
          reviewerHooks: { fakeCliInvocation: fakeCodexInvocation({}) },
        },
      );

      assert.equal(gatewayPlan.schemaVersion, "v01-c.2-plan");
      assert.equal(gatewayPlan.offlineOnly, true);
      assert.equal(gatewayPlan.readyForUserApproval, true);
      assert.equal(gatewayPlan.roles.designer.preflight.status, "ready");
      assert.equal(gatewayPlan.roles.developer.preflight.status, "ready");
      assert.equal(gatewayPlan.roles.reviewer.preflight.status, "ready");
      assert.ok(
        gatewayPlan.roles.designer.preflight.isolationAssessment.cliPermissionRestrictions.enforcedFlags.includes(
          "--no-daemon",
        ),
      );
      assert.equal(gatewayPlan.isolationChecks.allRolePermissionsValid, true);
      assert.equal(gatewayPlan.isolationChecks.separateRoleConfigDirsGuaranteed, true);
      assert.equal(gatewayPlan.isolationChecks.globalUserCliConfigUntouched, true);
      assert.equal(gatewayPlan.independenceProjection.strictCrossModelOutcome, "will_block_unverified_gateway");
      assert.equal(gatewayPlan.independenceProjection.willBlockUnderCurrentConfig, true);
      assert.equal(gatewayPlan.independenceProjection.developerProjectedFamily, "gemini");
      assert.equal(gatewayPlan.independenceProjection.reviewerProjectedFamily, "openai");
      assert.equal(gatewayPlan.callPlan.maxTotalCliLaunches, 3);
      assert.equal(gatewayPlan.callPlan.autoRetryEnabled, false);
      assert.equal(gatewayPlan.callPlan.hardBudgetCapEnforced, false);
      assert.equal(gatewayPlan.callPlan.configuredMaxBudgetUsdSum, 1.5);
      assert.ok(gatewayPlan.callPlan.stopConditions.length >= 4);
      assert.ok(gatewayPlan.fixturePayload.files.some((f) => f.path === "src/tags.mjs"));
      assert.ok(gatewayPlan.blockers.some((b) => b.includes("unverified_gateway_echo")));

      const serialized = JSON.stringify(gatewayPlan);
      assert.equal(serialized.includes(designerSecret), false);
      assert.equal(serialized.includes(devSecret), false);
      assert.equal(serialized.includes(reviewerSecret), false);

      // 2. Direct/trusted distinct families -> projects feasible.
      const feasiblePlan = await runCollabPreflightAndDisclosureForTest(
        {
          designerProfile: makeDesignerProfile({ strictModelVerification: true }),
          developerProfile: makeDeveloperProfile({
            viaGateway: false,
            strictModelVerification: true,
          }),
          reviewerProfile: makeReviewerProfile({ strictModelVerification: true }),
          independencePolicy: "strict_cross_model",
          evidenceBaseDir,
          designerEnvSource: { SOLOFORGE_CODEX_DESIGNER_KEY: designerSecret },
          developerEnvSource: { SOLOFORGE_DEV_SECRET: devSecret },
          reviewerEnvSource: { SOLOFORGE_CODEX_REVIEW_KEY: reviewerSecret },
        },
        {
          designerHooks: { fakeCliInvocation: fakeCodexInvocation({}) },
          developerHooks: { fakeCliInvocation: fakeClaudeInvocation({}) },
          reviewerHooks: { fakeCliInvocation: fakeCodexInvocation({}) },
        },
      );
      assert.equal(feasiblePlan.independenceProjection.strictCrossModelOutcome, "feasible");
      assert.equal(feasiblePlan.independenceProjection.willBlockUnderCurrentConfig, false);
      assert.equal(feasiblePlan.blockers.length, 0);
    });
  });

  it("binds Designer output as the shared acceptance basis across Developer and Reviewer, and rejects unready or mismatched designs", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceBaseDir = path.join(tmpDir, "evidence");
      const devCapturePath = path.join(tmpDir, "dev-capture.json");
      const revCapturePath = path.join(tmpDir, "rev-capture.json");

      // 1. Produce a ready Designer report.
      const readyDesign = await runDesignAnalysisForTest(
        {
          designerProfile: makeDesignerProfile(),
          evidenceBaseDir,
          designerEnvSource: { SOLOFORGE_CODEX_DESIGNER_KEY: "sk-design-basis-1111" },
          explicitRealExecutionAuthorized: true,
        },
        {
          adapterHooks: { fakeCliInvocation: fakeCodexInvocation({ FAKE_CODEX_MODE: "design_ready" }) },
        },
      );
      assert.equal(readyDesign.status, "passed");
      assert.equal(readyDesign.designReadiness, "ready");

      // 2. Developer consumes readyDesign via designReportPath.
      const devReport = await runAgentTaskForTest(
        {
          profile: makeDeveloperProfile(),
          evidenceBaseDir,
          designReportPath: readyDesign.designId,
          explicitRealExecutionAuthorized: true,
        },
        {
          envSource: { SOLOFORGE_DEV_SECRET: "sk-dev-basis-2222" },
          fakeCliInvocation: fakeClaudeInvocation({
            FAKE_CLAUDE_MODE: "fix_valid_verified",
            FAKE_CLAUDE_CAPTURE_FILE: devCapturePath,
          }),
        },
      );
      assert.equal(devReport.status, "passed");
      assert.equal(devReport.frozenDesignId, readyDesign.designId);
      assert.equal(devReport.frozenRequirementSummary, readyDesign.design?.requirementSummary);
      assert.equal(devReport.frozenAcceptanceCriteria?.length, 4);

      const devCaptured = JSON.parse(await readFile(devCapturePath, "utf8")) as { stdinPrompt: string };
      assert.ok(devCaptured.stdinPrompt.includes("## Frozen Requirement Summary"));
      assert.ok(devCaptured.stdinPrompt.includes("[AC-1]"));
      assert.ok(devCaptured.stdinPrompt.includes("[AC-4]"));

      // 3. Reviewer automatically inherits Developer's frozen design when designReportPath is omitted.
      const inheritedReview = await runIndependentReviewForTest(
        {
          reviewerProfile: makeReviewerProfile(),
          developerReportPath: devReport.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          reviewerEnvSource: { SOLOFORGE_CODEX_REVIEW_KEY: "sk-rev-basis-3333" },
          explicitRealExecutionAuthorized: true,
        },
        {
          adapterHooks: {
            fakeCliInvocation: fakeCodexInvocation({
              FAKE_CODEX_MODE: "approve_with_criteria_results",
              FAKE_CODEX_CAPTURE_FILE: revCapturePath,
            }),
          },
        },
      );
      assert.equal(inheritedReview.status, "passed");
      assert.equal(inheritedReview.deliveryEligible, true);
      assert.equal(inheritedReview.frozenDesignId, readyDesign.designId);
      assert.equal(inheritedReview.frozenAcceptanceCriteria?.length, 4);
      const revCaptured = JSON.parse(await readFile(revCapturePath, "utf8")) as { stdinPrompt: string };
      assert.ok(revCaptured.stdinPrompt.includes("[AC-1]"));
      assert.ok(revCaptured.stdinPrompt.includes("[AC-4]"));

      // 4. Reviewer rejects conflicting frozenRequirement that does not match Developer's bound design.
      const mismatchedReview = await runIndependentReviewForTest(
        {
          reviewerProfile: makeReviewerProfile(),
          developerReportPath: devReport.runId,
          frozenRequirement: {
            requirementSummary: "Conflicting requirement summary that Developer never implemented.",
            acceptanceCriteria: [
              { id: "AC-1", description: "Different criterion" },
            ],
          },
          independencePolicy: "independent_session",
          evidenceBaseDir,
          reviewerEnvSource: { SOLOFORGE_CODEX_REVIEW_KEY: "sk-rev-basis-3333" },
          explicitRealExecutionAuthorized: true,
        },
        {
          adapterHooks: {
            fakeCliInvocation: fakeCodexInvocation({ FAKE_CODEX_MODE: "approve_with_criteria_results" }),
          },
        },
      );
      assert.equal(mismatchedReview.status, "failed");
      assert.equal(mismatchedReview.failureCode, "candidate_evidence_mismatch");
      assert.equal(mismatchedReview.deliveryEligible, false);
      assert.equal(mismatchedReview.reviewerExecution, null);

      // 5. Developer blocks before launching CLI when supplied an unready Designer report.
      const unreadyDesign = await runDesignAnalysisForTest(
        {
          designerProfile: makeDesignerProfile(),
          evidenceBaseDir,
          designerEnvSource: { SOLOFORGE_CODEX_DESIGNER_KEY: "sk-design-basis-1111" },
          explicitRealExecutionAuthorized: true,
        },
        {
          adapterHooks: {
            fakeCliInvocation: fakeCodexInvocation({ FAKE_CODEX_MODE: "design_needs_clarification" }),
          },
        },
      );
      assert.equal(unreadyDesign.status, "blocked");

      const blockedDev = await runAgentTaskForTest(
        {
          profile: makeDeveloperProfile(),
          evidenceBaseDir,
          designReportPath: unreadyDesign.designId,
          explicitRealExecutionAuthorized: true,
        },
        {
          envSource: { SOLOFORGE_DEV_SECRET: "sk-dev-basis-2222" },
          fakeCliInvocation: fakeClaudeInvocation({ FAKE_CLAUDE_MODE: "fix_valid_verified" }),
        },
      );
      assert.equal(blockedDev.status, "blocked");
      assert.equal(blockedDev.failureCode, "design_not_ready");
      assert.equal(blockedDev.actorExecution, null);
    });
  });

  it("executes normal multi-role collaboration under independent_session with complete per-role ledger and config/session/credential isolation", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceBaseDir = path.join(tmpDir, "evidence");
      const designerCapturePath = path.join(tmpDir, "designer-capture.json");
      const developerCapturePath = path.join(tmpDir, "developer-capture.json");
      const reviewerCapturePath = path.join(tmpDir, "reviewer-capture.json");

      const report = await runMultiRoleCollabForTest(
        {
          designerProfile: makeDesignerProfile(),
          developerProfile: makeDeveloperProfile(),
          reviewerProfile: makeReviewerProfile(),
          independencePolicy: "independent_session",
          evidenceBaseDir,
          designerEnvSource: { SOLOFORGE_CODEX_DESIGNER_KEY: "sk-designer-only-111111" },
          developerEnvSource: { SOLOFORGE_DEV_SECRET: "sk-developer-only-222222" },
          reviewerEnvSource: { SOLOFORGE_CODEX_REVIEW_KEY: "sk-reviewer-only-333333" },
          explicitRealExecutionAuthorized: true,
        },
        {
          designerHooks: {
            adapterHooks: {
              fakeCliInvocation: fakeCodexInvocation({
                FAKE_CODEX_MODE: "design_ready",
                FAKE_CODEX_CAPTURE_FILE: designerCapturePath,
                FAKE_CODEX_WRITE_SESSION_MARKER: "designer-only-session.marker",
              }),
            },
          },
          developerHooks: {
            fakeCliInvocation: fakeClaudeInvocation({
              FAKE_CLAUDE_MODE: "fix_valid_verified",
              FAKE_CLAUDE_CAPTURE_FILE: developerCapturePath,
            }),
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
      assert.equal(report.stoppedAtStage, "completed");
      assert.equal(report.failureCode, null);
      assert.equal(report.requestedIndependencePolicy, "independent_session");

      // Shared acceptance basis verified across all 3 roles.
      assert.ok(report.sharedAcceptanceBasis.designId !== null);
      assert.deepEqual(report.sharedAcceptanceBasis.criterionIds, ["AC-1", "AC-2", "AC-3", "AC-4"]);
      assert.equal(report.sharedAcceptanceBasis.developerMatchedDesign, true);
      assert.equal(report.sharedAcceptanceBasis.reviewerMatchedDesign, true);

      // Programmatic verification summary.
      assert.equal(report.programmaticVerification.baselineStatus, "failed");
      assert.equal(report.programmaticVerification.candidateStatus, "passed");
      assert.equal(report.programmaticVerification.cleanReplayStatus, "passed");
      assert.equal(report.programmaticVerification.passed, true);

      // Complete per-role ledger.
      assert.equal(report.roles.designer.executed, true);
      assert.equal(report.roles.designer.participant?.adapterName, "codex_cli");
      assert.equal(report.roles.designer.participant?.executionMode, "fake_cli");
      assert.equal(report.roles.designer.participant?.model.requestedModel, "gpt-5.3-codex");
      assert.equal(report.roles.designer.participant?.model.verificationStatus, "simulated_unverified");
      assert.equal(report.roles.developer.executed, true);
      assert.equal(report.roles.developer.participant?.adapterName, "claude_code_cli");
      assert.equal(report.roles.developer.participant?.model.requestedModel, "gemini-2.5-pro");
      assert.equal(report.roles.reviewer.executed, true);
      assert.equal(report.roles.reviewer.participant?.adapterName, "codex_cli");
      assert.equal(report.roles.reviewer.participant?.model.requestedModel, "gpt-5.3-codex");

      // Honest aggregate totals.
      assert.equal(report.totals.totalCliLaunches, 3);
      assert.equal(report.totals.tokensComplete, true);
      // Codex (OpenAI Responses semantics): cached_input_tokens=40 is a subset of input_tokens=240 -> 240+95=335.
      // Anthropic/Claude (additive cache semantics): 1200+340+200+0=1740 (untouched).
      assert.equal(report.totals.totalTokens, 335 + 1740 + 335);
      assert.equal(report.totals.costComplete, true);
      assert.equal(report.totals.totalCostUsd, 0.0175);

      // Independence clearly records independent_session_only (never fakes strict_cross_model_verified).
      assert.equal(report.independence?.policy, "independent_session");
      assert.equal(report.independence?.passed, true);
      assert.equal(report.independence?.effectiveLevel, "independent_session_only");
      assert.equal(report.independence?.autoDowngraded, false);

      // Config, session, daemon, and credential isolation across all 3 roles.
      const desCap = JSON.parse(await readFile(designerCapturePath, "utf8")) as {
        argv: string[];
        home: string;
        codexHome: string;
        openAiApiKeyTag: string;
        hasAnthropicLeak: boolean;
      };
      const devCap = JSON.parse(await readFile(developerCapturePath, "utf8")) as {
        home: string;
        claudeConfigDir: string;
        envKeys: string[];
      };
      const revCap = JSON.parse(await readFile(reviewerCapturePath, "utf8")) as {
        argv: string[];
        home: string;
        codexHome: string;
        codexHomeEntries: string[];
        openAiApiKeyTag: string;
        hasAnthropicLeak: boolean;
      };
      assert.notEqual(desCap.home, devCap.home);
      assert.notEqual(desCap.home, revCap.home);
      assert.notEqual(devCap.home, revCap.home);
      assert.notEqual(desCap.codexHome, revCap.codexHome);
      assert.equal(revCap.codexHomeEntries.includes("designer-only-session.marker"), false);
      assert.notEqual(desCap.openAiApiKeyTag, revCap.openAiApiKeyTag);
      assert.equal(desCap.hasAnthropicLeak, false);
      assert.equal(revCap.hasAnthropicLeak, false);
      assert.equal(devCap.envKeys.includes("OPENAI_API_KEY"), false);
      assert.ok(desCap.argv.includes("--no-daemon"));
      assert.ok(revCap.argv.includes("--no-daemon"));
      assert.ok(desCap.argv.includes("read-only"));
      assert.ok(revCap.argv.includes("read-only"));

      // Persistence & re-read round-trip.
      const ids = await listCollabIds(evidenceBaseDir);
      assert.deepEqual(ids, [report.collabId]);
      const reloaded = await readCollabReport(report.collabId, evidenceBaseDir);
      assert.deepEqual(reloaded, report);
    });
  });

  it("strictly separates strict_cross_model from independent_session without lowering standards or auto-downgrading", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceBaseDir = path.join(tmpDir, "evidence");

      // 1. Default strict_cross_model blocks fake_cli (unverified) without auto-downgrade.
      const strictFakeReport = await runMultiRoleCollabForTest(
        {
          designerProfile: makeDesignerProfile({ strictModelVerification: false }),
          developerProfile: makeDeveloperProfile({ strictModelVerification: false }),
          reviewerProfile: makeReviewerProfile({ strictModelVerification: false }),
          independencePolicy: "strict_cross_model",
          evidenceBaseDir,
          designerEnvSource: { SOLOFORGE_CODEX_DESIGNER_KEY: "sk-des-strict-1111" },
          developerEnvSource: { SOLOFORGE_DEV_SECRET: "sk-dev-strict-2222" },
          reviewerEnvSource: { SOLOFORGE_CODEX_REVIEW_KEY: "sk-rev-strict-3333" },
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
      assert.equal(strictFakeReport.status, "blocked");
      assert.equal(strictFakeReport.deliveryEligible, false);
      assert.equal(strictFakeReport.stoppedAtStage, "reviewer");
      assert.equal(strictFakeReport.failureCode, "cross_model_unverified");
      assert.equal(strictFakeReport.independence?.policy, "strict_cross_model");
      assert.equal(strictFakeReport.independence?.passed, false);
      assert.equal(strictFakeReport.independence?.autoDowngraded, false);

      // 2. Developer gateway with strictModelVerification=true stops at developer (Reviewer never launched).
      const devBlockedReport = await runMultiRoleCollabForTest(
        {
          designerProfile: makeDesignerProfile({ strictModelVerification: false }),
          developerProfile: makeDeveloperProfile({
            viaGateway: true,
            trustsUpstreamModelHeader: false,
            strictModelVerification: true,
          }),
          reviewerProfile: makeReviewerProfile({ strictModelVerification: false }),
          independencePolicy: "independent_session",
          evidenceBaseDir,
          designerEnvSource: { SOLOFORGE_CODEX_DESIGNER_KEY: "sk-des-strict-1111" },
          developerEnvSource: { SOLOFORGE_DEV_SECRET: "sk-dev-strict-2222" },
          reviewerEnvSource: { SOLOFORGE_CODEX_REVIEW_KEY: "sk-rev-strict-3333" },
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
      assert.equal(devBlockedReport.status, "blocked");
      assert.equal(devBlockedReport.deliveryEligible, false);
      assert.equal(devBlockedReport.stoppedAtStage, "developer");
      assert.equal(devBlockedReport.failureCode, "model_unverified");
      assert.equal(devBlockedReport.roles.reviewer.executed, false);
      assert.equal(devBlockedReport.roles.reviewer.status, "not_run");

      // 3. Diagnostic review mode still inherits upstream_developer_blocked and keeps deliveryEligible=false.
      const diagnosticReport = await runMultiRoleCollabForTest(
        {
          designerProfile: makeDesignerProfile({ strictModelVerification: false }),
          developerProfile: makeDeveloperProfile({
            viaGateway: true,
            trustsUpstreamModelHeader: false,
            strictModelVerification: true,
          }),
          reviewerProfile: makeReviewerProfile({ strictModelVerification: false }),
          independencePolicy: "independent_session",
          allowDiagnosticReviewOnBlockedDeveloper: true,
          evidenceBaseDir,
          designerEnvSource: { SOLOFORGE_CODEX_DESIGNER_KEY: "sk-des-strict-1111" },
          developerEnvSource: { SOLOFORGE_DEV_SECRET: "sk-dev-strict-2222" },
          reviewerEnvSource: { SOLOFORGE_CODEX_REVIEW_KEY: "sk-rev-strict-3333" },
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
      assert.equal(diagnosticReport.status, "blocked");
      assert.equal(diagnosticReport.deliveryEligible, false);
      assert.equal(diagnosticReport.failureCode, "upstream_developer_blocked");
      assert.equal(diagnosticReport.roles.reviewer.executed, true);

      // 4. Schema rejects forged passed/deliveryEligible report with unverified strict_cross_model.
      const forged = JSON.parse(JSON.stringify(strictFakeReport)) as Record<string, unknown>;
      forged["status"] = "passed";
      forged["deliveryEligible"] = true;
      forged["stoppedAtStage"] = "completed";
      forged["failureCode"] = null;
      forged["sanitizedError"] = null;
      assert.equal(isCollabReport(forged), false);
    });
  });

  it("blocks cleanly at preflight, designer, developer, and reviewer failure stages without advancing downstream", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceBaseDir = path.join(tmpDir, "evidence");
      const baseEnv = {
        designerEnvSource: { SOLOFORGE_CODEX_DESIGNER_KEY: "sk-des-fail-1111" },
        developerEnvSource: { SOLOFORGE_DEV_SECRET: "sk-dev-fail-2222" },
        reviewerEnvSource: { SOLOFORGE_CODEX_REVIEW_KEY: "sk-rev-fail-3333" },
      };

      // 1. Unauthorized real execution blocks at preflight.
      const unauthorized = await runMultiRoleCollab({
        designerProfile: makeDesignerProfile(),
        developerProfile: makeDeveloperProfile(),
        reviewerProfile: makeReviewerProfile(),
        evidenceBaseDir,
        ...baseEnv,
        explicitRealExecutionAuthorized: false,
      });
      assert.equal(unauthorized.status, "blocked");
      assert.equal(unauthorized.failureCode, "real_execution_unauthorized");
      assert.equal(unauthorized.stoppedAtStage, "preflight");
      assert.equal(unauthorized.roles.designer.executed, false);

      // 2. --repo real repository path rejected at preflight.
      const realRepo = await runMultiRoleCollab({
        designerProfile: makeDesignerProfile(),
        developerProfile: makeDeveloperProfile(),
        reviewerProfile: makeReviewerProfile(),
        evidenceBaseDir,
        repoPath: ".",
        ...baseEnv,
        explicitRealExecutionAuthorized: true,
      });
      assert.equal(realRepo.status, "blocked");
      assert.equal(realRepo.failureCode, "real_repo_rejected");
      assert.equal(realRepo.stoppedAtStage, "preflight");

      // 3. Writable Designer role rejected at preflight.
      const writableDesigner = await runMultiRoleCollab({
        designerProfile: makeDesignerProfile({ permissionMode: "acceptEdits", allowedTools: ["Read", "Edit"] }),
        developerProfile: makeDeveloperProfile(),
        reviewerProfile: makeReviewerProfile(),
        evidenceBaseDir,
        ...baseEnv,
        explicitRealExecutionAuthorized: true,
      });
      assert.equal(writableDesigner.status, "blocked");
      assert.equal(writableDesigner.failureCode, "role_permission_violation");
      assert.equal(writableDesigner.stoppedAtStage, "preflight");

      // 4. Designer needs_clarification stops at designer; Developer & Reviewer never run.
      const needsClarification = await runMultiRoleCollabForTest(
        {
          designerProfile: makeDesignerProfile(),
          developerProfile: makeDeveloperProfile(),
          reviewerProfile: makeReviewerProfile(),
          independencePolicy: "independent_session",
          evidenceBaseDir,
          ...baseEnv,
          explicitRealExecutionAuthorized: true,
        },
        {
          designerHooks: {
            adapterHooks: {
              fakeCliInvocation: fakeCodexInvocation({ FAKE_CODEX_MODE: "design_needs_clarification" }),
            },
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
      assert.equal(needsClarification.status, "blocked");
      assert.equal(needsClarification.failureCode, "design_needs_clarification");
      assert.equal(needsClarification.stoppedAtStage, "designer");
      assert.equal(needsClarification.roles.developer.executed, false);
      assert.equal(needsClarification.roles.reviewer.executed, false);

      // 5. Designer workspace write violation stops at designer.
      const designerTamper = await runMultiRoleCollabForTest(
        {
          designerProfile: makeDesignerProfile(),
          developerProfile: makeDeveloperProfile(),
          reviewerProfile: makeReviewerProfile(),
          independencePolicy: "independent_session",
          evidenceBaseDir,
          ...baseEnv,
          explicitRealExecutionAuthorized: true,
        },
        {
          designerHooks: {
            adapterHooks: {
              fakeCliInvocation: fakeCodexInvocation({ FAKE_CODEX_MODE: "design_modify_workspace" }),
            },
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
      assert.equal(designerTamper.status, "blocked");
      assert.equal(designerTamper.failureCode, "designer_workspace_modified");
      assert.equal(designerTamper.stoppedAtStage, "designer");
      assert.equal(designerTamper.roles.developer.executed, false);

      // 6. Developer wrong implementation stops at developer; Reviewer never runs.
      const devWrong = await runMultiRoleCollabForTest(
        {
          designerProfile: makeDesignerProfile(),
          developerProfile: makeDeveloperProfile(),
          reviewerProfile: makeReviewerProfile(),
          independencePolicy: "independent_session",
          evidenceBaseDir,
          ...baseEnv,
          explicitRealExecutionAuthorized: true,
        },
        {
          designerHooks: {
            adapterHooks: { fakeCliInvocation: fakeCodexInvocation({ FAKE_CODEX_MODE: "design_ready" }) },
          },
          developerHooks: {
            fakeCliInvocation: fakeClaudeInvocation({ FAKE_CLAUDE_MODE: "wrong_implementation" }),
          },
          reviewerHooks: {
            adapterHooks: {
              fakeCliInvocation: fakeCodexInvocation({ FAKE_CODEX_MODE: "approve_with_criteria_results" }),
            },
          },
        },
      );
      assert.equal(devWrong.status, "failed");
      assert.equal(devWrong.failureCode, "assertion_failed");
      assert.equal(devWrong.stoppedAtStage, "developer");
      assert.equal(devWrong.programmaticVerification.passed, false);
      assert.equal(devWrong.roles.reviewer.executed, false);

      // 7. Reviewer request_changes and workspace write violation stop at reviewer with deliveryEligible=false.
      const revReject = await runMultiRoleCollabForTest(
        {
          designerProfile: makeDesignerProfile(),
          developerProfile: makeDeveloperProfile(),
          reviewerProfile: makeReviewerProfile(),
          independencePolicy: "independent_session",
          evidenceBaseDir,
          ...baseEnv,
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
            adapterHooks: { fakeCliInvocation: fakeCodexInvocation({ FAKE_CODEX_MODE: "request_changes" }) },
          },
        },
      );
      assert.equal(revReject.status, "failed");
      assert.equal(revReject.failureCode, "review_changes_requested");
      assert.equal(revReject.stoppedAtStage, "reviewer");
      assert.equal(revReject.deliveryEligible, false);

      const revTamper = await runMultiRoleCollabForTest(
        {
          designerProfile: makeDesignerProfile(),
          developerProfile: makeDeveloperProfile(),
          reviewerProfile: makeReviewerProfile(),
          independencePolicy: "independent_session",
          evidenceBaseDir,
          ...baseEnv,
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
            adapterHooks: { fakeCliInvocation: fakeCodexInvocation({ FAKE_CODEX_MODE: "modify_workspace" }) },
          },
        },
      );
      assert.equal(revTamper.status, "blocked");
      assert.equal(revTamper.failureCode, "reviewer_workspace_modified");
      assert.equal(revTamper.stoppedAtStage, "reviewer");
      assert.equal(revTamper.deliveryEligible, false);
    });
  });

  it("handles timeout, active AbortSignal cancellation with process-tree cleanup, and honest unknown usage/cost totals", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceBaseDir = path.join(tmpDir, "evidence");
      const baseEnv = {
        designerEnvSource: { SOLOFORGE_CODEX_DESIGNER_KEY: "sk-des-proc-1111" },
        developerEnvSource: { SOLOFORGE_DEV_SECRET: "sk-dev-proc-2222" },
        reviewerEnvSource: { SOLOFORGE_CODEX_REVIEW_KEY: "sk-rev-proc-3333" },
      };

      // 1. Pre-aborted signal cancels before launching any role.
      const preAborted = new AbortController();
      preAborted.abort();
      const cancelledEarly = await runMultiRoleCollabForTest(
        {
          designerProfile: makeDesignerProfile(),
          developerProfile: makeDeveloperProfile(),
          reviewerProfile: makeReviewerProfile(),
          independencePolicy: "independent_session",
          evidenceBaseDir,
          signal: preAborted.signal,
          ...baseEnv,
          explicitRealExecutionAuthorized: true,
        },
        {
          designerHooks: {
            adapterHooks: { fakeCliInvocation: fakeCodexInvocation({ FAKE_CODEX_MODE: "design_ready" }) },
          },
        },
      );
      assert.equal(cancelledEarly.status, "cancelled");
      assert.equal(cancelledEarly.stoppedAtStage, "preflight");
      assert.equal(cancelledEarly.roles.designer.executed, false);

      // 2. Timeout during Designer reaps process tree and leaves no writer lock.
      const designerPidFile = path.join(tmpDir, "designer-hang-pids.json");
      const timedOutReport = await runMultiRoleCollabForTest(
        {
          designerProfile: makeDesignerProfile({ timeoutMs: 400, killGraceMs: 150 }),
          developerProfile: makeDeveloperProfile(),
          reviewerProfile: makeReviewerProfile(),
          independencePolicy: "independent_session",
          evidenceBaseDir,
          ...baseEnv,
          explicitRealExecutionAuthorized: true,
        },
        {
          designerHooks: {
            adapterHooks: {
              fakeCliInvocation: fakeCodexInvocation({
                FAKE_CODEX_MODE: "hang_with_child",
                FAKE_CODEX_CHILD_PID_FILE: designerPidFile,
              }),
            },
          },
        },
      );
      assert.equal(timedOutReport.status, "timed_out");
      assert.equal(timedOutReport.failureCode, "timed_out");
      assert.equal(timedOutReport.stoppedAtStage, "designer");
      assert.equal(timedOutReport.roles.developer.executed, false);
      const desPids = JSON.parse(await readFile(designerPidFile, "utf8")) as {
        parentPid: number;
        childPid: number | null;
      };
      assert.equal(isProcessGroupAlive(desPids.parentPid), false);
      if (desPids.childPid !== null) {
        assert.equal(isProcessGroupAlive(desPids.childPid), false);
      }
      assert.equal(await readWriterLockState(evidenceBaseDir), null);

      // 3. Active AbortSignal during Developer cancels and reaps subprocesses without running Reviewer.
      const devPidFile = path.join(tmpDir, "dev-hang-pids.json");
      const controller = new AbortController();
      const activeCancelPromise = runMultiRoleCollabForTest(
        {
          designerProfile: makeDesignerProfile(),
          developerProfile: makeDeveloperProfile({ timeoutMs: 10_000, killGraceMs: 150 }),
          reviewerProfile: makeReviewerProfile(),
          independencePolicy: "independent_session",
          evidenceBaseDir,
          signal: controller.signal,
          ...baseEnv,
          explicitRealExecutionAuthorized: true,
        },
        {
          designerHooks: {
            adapterHooks: { fakeCliInvocation: fakeCodexInvocation({ FAKE_CODEX_MODE: "design_ready" }) },
          },
          developerHooks: {
            fakeCliInvocation: fakeClaudeInvocation({
              FAKE_CLAUDE_MODE: "hang_with_child",
              SOLOFORGE_TEST_CHILD_PID_FILE: devPidFile,
            }),
          },
        },
      );
      const devPidsRaw = await waitForFile(devPidFile, 5_000);
      controller.abort();
      const cancelledDevReport = await activeCancelPromise;
      assert.equal(cancelledDevReport.status, "cancelled");
      assert.equal(cancelledDevReport.failureCode, "cancelled");
      assert.equal(cancelledDevReport.stoppedAtStage, "developer");
      assert.equal(cancelledDevReport.roles.reviewer.executed, false);
      const devPids = JSON.parse(devPidsRaw) as { actorPid: number; childPid: number };
      assert.equal(isProcessGroupAlive(devPids.actorPid), false);
      assert.equal(isProcessGroupAlive(devPids.childPid), false);
      assert.equal(await readWriterLockState(evidenceBaseDir), null);

      // 4. Unknown usage/cost in Developer keeps aggregate totals honest (null, never 0).
      const unknownTotalsReport = await runMultiRoleCollabForTest(
        {
          designerProfile: makeDesignerProfile(),
          developerProfile: makeDeveloperProfile(),
          reviewerProfile: makeReviewerProfile(),
          independencePolicy: "independent_session",
          evidenceBaseDir,
          ...baseEnv,
          explicitRealExecutionAuthorized: true,
        },
        {
          designerHooks: {
            adapterHooks: { fakeCliInvocation: fakeCodexInvocation({ FAKE_CODEX_MODE: "design_ready" }) },
          },
          developerHooks: {
            fakeCliInvocation: fakeClaudeInvocation({ FAKE_CLAUDE_MODE: "fix_valid_usage_unknown" }),
          },
          reviewerHooks: {
            adapterHooks: {
              fakeCliInvocation: fakeCodexInvocation({ FAKE_CODEX_MODE: "approve_with_criteria_results" }),
            },
          },
        },
      );
      assert.equal(unknownTotalsReport.status, "passed");
      assert.equal(unknownTotalsReport.totals.totalCliLaunches, 3);
      assert.equal(unknownTotalsReport.totals.tokensComplete, false);
      assert.equal(unknownTotalsReport.totals.totalTokens, null);
      assert.equal(unknownTotalsReport.totals.costComplete, false);
      assert.equal(unknownTotalsReport.totals.totalCostUsd, null);
    });
  });

  it("ensures OpenAI strict JSON Schema compatibility, validates example artifact, and verifies CLI collab/report/list commands", async () => {
    // 1. DESIGN_OUTPUT_JSON_SCHEMA includes every property in required (including verificationMethod).
    const schemaProps = DESIGN_OUTPUT_JSON_SCHEMA["properties"] as Record<string, Record<string, unknown>>;
    const criteriaItemSchema = schemaProps["acceptanceCriteria"]?.["items"] as {
      required: readonly string[];
      properties: Record<string, unknown>;
    };
    for (const propName of Object.keys(criteriaItemSchema.properties)) {
      assert.ok(
        criteriaItemSchema.required.includes(propName),
        `Expected DESIGN_OUTPUT_JSON_SCHEMA.acceptanceCriteria.items.required to include "${propName}"`,
      );
    }

    await withTempDir(async (tmpDir) => {
      const evidenceBaseDir = path.join(tmpDir, "evidence");

      // 2. Designer accepts verificationMethod: null from strict OpenAI structured output.
      const nullMethodDesign = await runDesignAnalysisForTest(
        {
          designerProfile: makeDesignerProfile(),
          evidenceBaseDir,
          designerEnvSource: { SOLOFORGE_CODEX_DESIGNER_KEY: "sk-des-schema-1111" },
          explicitRealExecutionAuthorized: true,
        },
        {
          adapterHooks: {
            fakeCliInvocation: fakeCodexInvocation({
              FAKE_CODEX_MODE: "design_ready_null_verification_method",
            }),
          },
        },
      );
      assert.equal(nullMethodDesign.status, "passed");
      assert.equal(nullMethodDesign.designReadiness, "ready");
      assert.equal(nullMethodDesign.design?.acceptanceCriteria.length, 4);
      assert.equal(nullMethodDesign.design?.acceptanceCriteria[0]?.verificationMethod, undefined);

      // 3. Example CollabReport passes schema validation and CLI report re-read.
      const exampleRaw = JSON.parse(await readFile(COLLAB_EXAMPLE_REPORT, "utf8")) as unknown;
      assert.equal(isCollabReport(exampleRaw), true);
      const reportCli = await runCliCommand(["report", COLLAB_EXAMPLE_REPORT, "--json"]);
      assert.equal(reportCli.exitCode, 0);
      const parsedExample = JSON.parse(reportCli.stdout) as CollabReport;
      assert.equal(parsedExample.collabId, "collab-20261219-001000-e2a1b3c4");
      assert.equal(parsedExample.deliveryEligible, true);

      const reportHuman = await runCliCommand(["report", COLLAB_EXAMPLE_REPORT]);
      assert.equal(reportHuman.exitCode, 0);
      assert.ok(reportHuman.stdout.includes("Collab ID:"));
      assert.ok(reportHuman.stdout.includes("Shared Basis:"));

      // 4. CLI collab fail-closed authorization & --repo boundary (no real models launched).
      const unauthCli = await runCliCommand([
        "collab",
        "--designer-config",
        CODEX_DESIGNER_EXAMPLE_CONFIG,
        "--developer-config",
        CLAUDE_DEV_EXAMPLE_CONFIG,
        "--reviewer-config",
        CODEX_REVIEWER_EXAMPLE_CONFIG,
        "--evidence-dir",
        evidenceBaseDir,
        "--json",
      ]);
      assert.equal(unauthCli.exitCode, 1);
      const unauthReport = JSON.parse(unauthCli.stdout) as CollabReport;
      assert.equal(unauthReport.status, "blocked");
      assert.equal(unauthReport.failureCode, "real_execution_unauthorized");

      const repoCli = await runCliCommand([
        "collab",
        "--designer-config",
        CODEX_DESIGNER_EXAMPLE_CONFIG,
        "--developer-config",
        CLAUDE_DEV_EXAMPLE_CONFIG,
        "--reviewer-config",
        CODEX_REVIEWER_EXAMPLE_CONFIG,
        "--repo",
        ".",
        "--allow-real-execution",
        "--evidence-dir",
        evidenceBaseDir,
        "--json",
      ]);
      assert.equal(repoCli.exitCode, 1);
      const repoReport = JSON.parse(repoCli.stdout) as CollabReport;
      assert.equal(repoReport.status, "blocked");
      assert.equal(repoReport.failureCode, "real_repo_rejected");

      // 5. CLI list includes collab-* IDs alongside design-* IDs.
      const listCli = await runCliCommand(["list", "--evidence-dir", evidenceBaseDir, "--json"]);
      assert.equal(listCli.exitCode, 0);
      const listed = JSON.parse(listCli.stdout) as string[];
      assert.ok(listed.includes(unauthReport.collabId));
      assert.ok(listed.includes(repoReport.collabId));
      assert.ok(listed.includes(nullMethodDesign.designId));

      // 6. CLI collab --preflight --disclosure --json runs completely offline without launching models.
      const preflightCli = await runCliCommand([
        "collab",
        "--designer-config",
        CODEX_DESIGNER_EXAMPLE_CONFIG,
        "--developer-config",
        CLAUDE_DEV_EXAMPLE_CONFIG,
        "--reviewer-config",
        CODEX_REVIEWER_EXAMPLE_CONFIG,
        "--preflight",
        "--disclosure",
        "--evidence-dir",
        evidenceBaseDir,
        "--json",
      ]);
      const preflightPlan = JSON.parse(preflightCli.stdout) as {
        schemaVersion: string;
        offlineOnly: boolean;
        callPlan: { maxTotalCliLaunches: number };
        roles: { designer: unknown; developer: unknown; reviewer: unknown };
      };
      assert.equal(preflightPlan.schemaVersion, "v01-c.2-plan");
      assert.equal(preflightPlan.offlineOnly, true);
      assert.equal(preflightPlan.callPlan.maxTotalCliLaunches, 3);
      assert.ok(preflightPlan.roles.designer);
      assert.ok(preflightPlan.roles.developer);
      assert.ok(preflightPlan.roles.reviewer);

      // 7. CLI run --design-report requires --config (does not silently ignore design report).
      const badRunCli = await runCliCommand([
        "run",
        "--design-report",
        nullMethodDesign.designId,
        "--evidence-dir",
        evidenceBaseDir,
      ]);
      assert.equal(badRunCli.exitCode, 1);
      assert.ok(badRunCli.stderr.includes("--design-report requires --config"));

      // Ensure temp config writing works if needed without modifying repo configs.
      const mockDevConfigPath = path.join(tmpDir, "mock-dev.json");
      await writeFile(
        mockDevConfigPath,
        JSON.stringify(createDefaultMockProfile(), null, 2),
        "utf8",
      );
      const runWithDesignCli = await runCliCommand([
        "run",
        "--config",
        mockDevConfigPath,
        "--design-report",
        nullMethodDesign.designId,
        "--evidence-dir",
        evidenceBaseDir,
        "--json",
      ]);
      assert.equal(runWithDesignCli.exitCode, 0);
      const runWithDesignReport = JSON.parse(runWithDesignCli.stdout) as {
        status: string;
        frozenDesignId: string;
        frozenAcceptanceCriteria: readonly { id: string }[];
      };
      assert.equal(runWithDesignReport.status, "passed");
      assert.equal(runWithDesignReport.frozenDesignId, nullMethodDesign.designId);
      assert.equal(runWithDesignReport.frozenAcceptanceCriteria.length, 4);
    });
  });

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

  it("P1 Final Regression: strict complete-line ChatGPT allowlist rejects historical, inactive, and mixed statuses, and blocks timedOut/outputTruncated probes identically in preflight and execute even with exit 0", async () => {
    // 1. Unit checks: false-positive status phrasings MUST be rejected even with exitCode === 0.
    const falsePositiveCases: ReadonlyArray<{
      readonly label: string;
      readonly stdout: string;
      readonly stderr: string;
    }> = [
      {
        label: "previously logged in",
        stdout: "Previously logged in using ChatGPT\n",
        stderr: "",
      },
      {
        label: "no longer logged in",
        stdout: "",
        stderr: "No longer logged in using ChatGPT\n",
      },
      {
        label: "session inactive",
        stdout: "Logged in using ChatGPT (session inactive)\n",
        stderr: "",
      },
      {
        label: "active line plus unknown extra stdout line",
        stdout: "Logged in using ChatGPT\nAdditional unknown auth notice\n",
        stderr: "",
      },
      {
        label: "active stdout plus unknown stderr line",
        stdout: "Logged in using ChatGPT\n",
        stderr: "Fallback auth status: unknown\n",
      },
      {
        label: "conflicting plan lines across stdout and stderr",
        stdout: "Logged in using ChatGPT\n",
        stderr: "Logged in using ChatGPT (Plus)\n",
      },
    ];
    for (const tc of falsePositiveCases) {
      const res = evaluateCodexAccountSessionLoginStatus({
        exitCode: 0,
        stdout: tc.stdout,
        stderr: tc.stderr,
        envVarName: "SOLOFORGE_CODEX_DESIGNER_HOME",
      });
      assert.equal(res.ok, false, `Expected rejection for: ${tc.label}`);
      assert.equal(res.failureKind, "contradictory_output", `Expected contradictory_output for: ${tc.label}`);
      assert.equal(res.issueCode, "account_session_status_invalid", `Expected account_session_status_invalid for: ${tc.label}`);
    }

    // Identical supported active line on both streams is unambiguous.
    const sameBothStreams = evaluateCodexAccountSessionLoginStatus({
      exitCode: 0,
      stdout: "Logged in using ChatGPT\n",
      stderr: "Logged in using ChatGPT\n",
      envVarName: "SOLOFORGE_CODEX_DESIGNER_HOME",
    });
    assert.equal(sameBothStreams.ok, true);
    assert.equal(sameBothStreams.sourceStream, "both");

    // 2. Unit checks: timedOut and outputTruncated MUST block even with exitCode === 0 and active ChatGPT output.
    const timedOutWithExit0 = evaluateCodexAccountSessionLoginStatus({
      exitCode: 0,
      timedOut: true,
      stdout: "Logged in using ChatGPT\n",
      stderr: "",
      envVarName: "SOLOFORGE_CODEX_DESIGNER_HOME",
    });
    assert.equal(timedOutWithExit0.ok, false);
    assert.equal(timedOutWithExit0.failureKind, "timed_out");
    assert.equal(timedOutWithExit0.issueCode, "account_session_status_invalid");
    assert.ok(
      timedOutWithExit0.reason.includes("[code=account_session_status_invalid/timed_out]"),
    );

    const truncatedWithExit0 = evaluateCodexAccountSessionLoginStatus({
      exitCode: 0,
      outputTruncated: true,
      stdout: "Logged in using ChatGPT\n",
      stderr: "",
      envVarName: "SOLOFORGE_CODEX_DESIGNER_HOME",
    });
    assert.equal(truncatedWithExit0.ok, false);
    assert.equal(truncatedWithExit0.failureKind, "output_truncated");
    assert.equal(truncatedWithExit0.issueCode, "account_session_status_invalid");
    assert.ok(
      truncatedWithExit0.reason.includes("[code=account_session_status_invalid/output_truncated]"),
    );

    // 3. Real subprocess parity checks across BOTH preflight and direct execute().
    await withTempDir(async (tmpDir) => {
      const evidenceBaseDir = path.join(tmpDir, "evidence");
      const authDir = path.join(tmpDir, "isolated-designer-auth");
      const isolatedRunDir = path.join(tmpDir, "isolated-run-dir");
      await mkdir(authDir, { mode: 0o700 });
      await chmod(authDir, 0o700);
      await mkdir(isolatedRunDir, { recursive: true });

      const baseDesigner = await loadExecutionProfileFromFile(CODEX_DESIGNER_CHATGPT_CONFIG);
      const designerProfile: ExecutionProfile = {
        ...baseDesigner,
        model: { ...baseDesigner.model, strictModelVerification: false },
        policy: {
          ...baseDesigner.policy,
          allowRealExecution: true,
          allowSendRepoContent: true,
          timeoutMs: 600,
          killGraceMs: 250,
          confirmExitTimeoutMs: 1500,
        },
      };

      const adapter = new CodexCliAdapter();
      const execCaptureShouldNotExist = path.join(tmpDir, "codex-exec-must-not-run.json");

      // 3a. Historical, inactive, and mixed-line outputs block identically in preflight and execute.
      const e2eFalsePositives: ReadonlyArray<{
        readonly label: string;
        readonly stdout: string;
        readonly stderr: string;
      }> = [
        { label: "previously", stdout: "Previously logged in using ChatGPT\n", stderr: "" },
        { label: "no-longer", stdout: "", stderr: "No longer logged in using ChatGPT\n" },
        { label: "inactive", stdout: "Logged in using ChatGPT (session inactive)\n", stderr: "" },
        {
          label: "mixed-unknown",
          stdout: "Logged in using ChatGPT\nUnrecognized auth status\n",
          stderr: "",
        },
      ];
      for (const tc of e2eFalsePositives) {
        const envOverrides = {
          FAKE_CODEX_MODE: "design_ready",
          FAKE_CODEX_CAPTURE_FILE: execCaptureShouldNotExist,
          FAKE_CODEX_LOGIN_STATUS_STDOUT: tc.stdout,
          FAKE_CODEX_LOGIN_STATUS_STDERR: tc.stderr,
          FAKE_CODEX_LOGIN_STATUS_EXIT: "0",
        };
        const pf = await runAdapterPreflight(designerProfile, {
          evidenceBaseDir,
          timeoutMs: 600,
          envSource: { SOLOFORGE_CODEX_DESIGNER_HOME: authDir },
          internalHooks: { fakeCliInvocation: fakeCodexInvocation(envOverrides) },
        });
        assert.equal(pf.status, "blocked", `Preflight must block ${tc.label}`);
        assert.ok(
          pf.issues.some((i) => i.code === "account_session_status_invalid"),
          `Preflight must report account_session_status_invalid for ${tc.label}`,
        );

        const execOut = await adapter.execute({
          runId: `design-20261219-111000-${tc.label}`,
          profile: designerProfile,
          workspaceDir: tmpDir,
          isolatedConfigDir: isolatedRunDir,
          allowedPaths: [],
          taskPrompt: "Analyze fixture",
          envSource: { SOLOFORGE_CODEX_DESIGNER_HOME: authDir },
          explicitRealExecutionAuthorized: true,
          internalHooks: { fakeCliInvocation: fakeCodexInvocation(envOverrides) },
        });
        assert.equal(execOut.outcome, "failed", `Execute must reject ${tc.label}`);
        assert.equal(execOut.processResult.summary.pid, null);
        assert.ok(
          execOut.errorMessage?.includes("[code=account_session_status_invalid/contradictory_output]"),
        );
        await assert.rejects(() => readFile(execCaptureShouldNotExist, "utf8"));
      }

      // 3b. Real subprocess timeout with exitCode === 0 + partial "Logged in using ChatGPT" -> blocked in both preflight and execute.
      const timeoutEnv = {
        FAKE_CODEX_MODE: "design_ready",
        FAKE_CODEX_CAPTURE_FILE: execCaptureShouldNotExist,
        FAKE_CODEX_LOGIN_STATUS_STDOUT: "Logged in using ChatGPT\n",
        FAKE_CODEX_LOGIN_STATUS_EXIT_ZERO_ON_SIGTERM: "1",
      };
      const pfTimeout = await runAdapterPreflight(designerProfile, {
        evidenceBaseDir,
        timeoutMs: 600,
        envSource: { SOLOFORGE_CODEX_DESIGNER_HOME: authDir },
        internalHooks: { fakeCliInvocation: fakeCodexInvocation(timeoutEnv) },
      });
      assert.equal(pfTimeout.status, "blocked");
      assert.ok(
        pfTimeout.issues.some(
          (i) =>
            i.code === "account_session_status_invalid" &&
            i.message.includes("[code=account_session_status_invalid/timed_out]"),
        ),
      );

      const execTimeout = await adapter.execute({
        runId: "design-20261219-111001-timeout0",
        profile: designerProfile,
        workspaceDir: tmpDir,
        isolatedConfigDir: isolatedRunDir,
        allowedPaths: [],
        taskPrompt: "Analyze fixture",
        envSource: { SOLOFORGE_CODEX_DESIGNER_HOME: authDir },
        explicitRealExecutionAuthorized: true,
        internalHooks: { fakeCliInvocation: fakeCodexInvocation(timeoutEnv) },
      });
      assert.equal(execTimeout.outcome, "timed_out");
      assert.equal(execTimeout.processResult.summary.timedOut, true);
      assert.equal(execTimeout.processResult.summary.pid, null);
      assert.ok(
        execTimeout.errorMessage?.includes("[code=account_session_status_invalid/timed_out]"),
      );
      await assert.rejects(() => readFile(execCaptureShouldNotExist, "utf8"));

      // 3c. Real subprocess output truncation (>32 KiB) with exitCode === 0 + "Logged in using ChatGPT" -> blocked in both preflight and execute.
      const truncatedEnv = {
        FAKE_CODEX_MODE: "design_ready",
        FAKE_CODEX_CAPTURE_FILE: execCaptureShouldNotExist,
        FAKE_CODEX_LOGIN_STATUS_STDOUT: "Logged in using ChatGPT\n",
        FAKE_CODEX_LOGIN_STATUS_PAD_BYTES: "40000",
        FAKE_CODEX_LOGIN_STATUS_TAIL: "Not logged in\n",
        FAKE_CODEX_LOGIN_STATUS_EXIT: "0",
      };
      const pfTruncated = await runAdapterPreflight(designerProfile, {
        evidenceBaseDir,
        timeoutMs: 2000,
        envSource: { SOLOFORGE_CODEX_DESIGNER_HOME: authDir },
        internalHooks: { fakeCliInvocation: fakeCodexInvocation(truncatedEnv) },
      });
      assert.equal(pfTruncated.status, "blocked");
      assert.ok(
        pfTruncated.issues.some(
          (i) =>
            i.code === "account_session_status_invalid" &&
            i.message.includes("[code=account_session_status_invalid/output_truncated]"),
        ),
      );

      const execTruncated = await adapter.execute({
        runId: "design-20261219-111002-trunc000",
        profile: { ...designerProfile, policy: { ...designerProfile.policy, timeoutMs: 2000 } },
        workspaceDir: tmpDir,
        isolatedConfigDir: isolatedRunDir,
        allowedPaths: [],
        taskPrompt: "Analyze fixture",
        envSource: { SOLOFORGE_CODEX_DESIGNER_HOME: authDir },
        explicitRealExecutionAuthorized: true,
        internalHooks: { fakeCliInvocation: fakeCodexInvocation(truncatedEnv) },
      });
      assert.equal(execTruncated.outcome, "failed");
      assert.equal(execTruncated.processResult.summary.pid, null);
      assert.ok(
        execTruncated.errorMessage?.includes("[code=account_session_status_invalid/output_truncated]"),
      );
      await assert.rejects(() => readFile(execCaptureShouldNotExist, "utf8"));
    });
  });

  it("P2 Final Regression: redacts masked keys across asterisks, ellipses, and bullets of varying lengths with zero trailing characters, and auth failures never leak raw output into errors or saved evidence", async () => {
    // 1. Unit redaction matrix: asterisks, ASCII ellipses (../...), Unicode ellipsis (…), bullets (•/·), varying lengths.
    const maskedKeyCases: ReadonlyArray<{
      readonly label: string;
      readonly input: string;
      readonly expected: string;
      readonly forbiddenFragments: readonly string[];
    }> = [
      {
        label: "short asterisk key",
        input: "API key configured - sk-a*b",
        expected: "API key configured - [REDACTED]",
        forbiddenFragments: ["sk-", "*", "*b"],
      },
      {
        label: "medium asterisk key",
        input: "API key configured - sk-dummy***23456",
        expected: "API key configured - [REDACTED]",
        forbiddenFragments: ["sk-dummy", "***", "23456"],
      },
      {
        label: "long prefix + asterisk tail (previously left ***9012)",
        input: "API key configured - sk-12345678***9012",
        expected: "API key configured - [REDACTED]",
        forbiddenFragments: ["sk-12345678", "***", "9012"],
      },
      {
        label: "project key + long prefix + asterisks",
        input: "token=sk-proj-1234567890abcdef****wxyz",
        expected: "token=[REDACTED]",
        forbiddenFragments: ["sk-proj", "1234567890", "****", "wxyz"],
      },
      {
        label: "ASCII double-dot ellipsis",
        input: "key sk-12345678..9012 failed",
        expected: "key [REDACTED] failed",
        forbiddenFragments: ["sk-", "..", "9012"],
      },
      {
        label: "ASCII triple-dot ellipsis (previously left ...9012)",
        input: "key sk-12345678...9012 and sk-proj-abcdef123456...wxyz",
        expected: "key [REDACTED] and [REDACTED]",
        forbiddenFragments: ["sk-", "...", "9012", "wxyz"],
      },
      {
        label: "trailing ellipsis without tail",
        input: "key sk-12345678...",
        expected: "key [REDACTED]",
        forbiddenFragments: ["sk-", "..."],
      },
      {
        label: "Unicode ellipsis",
        input: "key sk-12345678\u20269012 and sk-ant-api03-abcdef123456\u20265678",
        expected: "key [REDACTED] and [REDACTED]",
        forbiddenFragments: ["sk-", "\u2026", "9012", "5678"],
      },
      {
        label: "bullet masks (• and ·)",
        input: "key sk-12345678\u2022\u2022\u2022\u20229012 and sk-12345678\u00b7\u00b7\u00b7\u00b74321",
        expected: "key [REDACTED] and [REDACTED]",
        forbiddenFragments: ["sk-", "\u2022", "\u00b7", "9012", "4321"],
      },
      {
        label: "non-OpenAI masked provider keys (AIza and ghp_)",
        input: "google=AIzaSy1234567890...abcd github=ghp_1234567890***efgh",
        expected: "google=[REDACTED] github=[REDACTED]",
        forbiddenFragments: ["AIza", "ghp_", "...", "***", "abcd", "efgh"],
      },
      {
        label: "masked Bearer token",
        input: "Authorization: Bearer tok12345678...9012",
        expected: "Authorization: Bearer [REDACTED]",
        forbiddenFragments: ["tok12345678", "...", "9012"],
      },
    ];

    for (const tc of maskedKeyCases) {
      const redacted = redactText(tc.input);
      assert.equal(redacted, tc.expected, `Redaction mismatch for ${tc.label}: got ${redacted}`);
      for (const fragment of tc.forbiddenFragments) {
        assert.equal(
          redacted.includes(fragment),
          false,
          `Redaction for ${tc.label} left forbidden fragment "${fragment}" in: ${redacted}`,
        );
      }
    }

    // 2. End-to-end auth failure: neither in-memory report nor persisted report.json embeds raw CLI auth output or masked tails.
    // Uses unique synthetic sensitive markers for full-JSON scans and targeted semantic fields for short numeric tails,
    // preventing timestamp/ID collisions (e.g. UTC 12:43:21 -> design-YYYYMMDD-124321-... colliding with "4321").
    const assertNoSensitiveAuthLeakInDesignReport = (
      targetReport: DesignReport,
      persistedJson: string,
      uniqueFullReportMarkers: readonly string[],
      targetedSemanticFragments: readonly string[],
    ): void => {
      const serializedMemory = JSON.stringify(targetReport);
      assert.ok(serializedMemory.includes("[code=account_session_non_chatgpt_auth/api_key_auth]"));
      assert.ok(persistedJson.includes("[code=account_session_non_chatgpt_auth/api_key_auth]"));

      for (const marker of uniqueFullReportMarkers) {
        assert.equal(
          serializedMemory.includes(marker),
          false,
          `In-memory report leaked marker "${marker}"`,
        );
        assert.equal(
          persistedJson.includes(marker),
          false,
          `Persisted report.json leaked marker "${marker}"`,
        );
      }

      // Inspect only diagnostic/semantic fields (excluding designId, timestamps, durations, and evidence paths)
      // when asserting short numeric tails such as "4321".
      const semanticFields: ReadonlyArray<{ readonly name: string; readonly value: string }> = [
        { name: "sanitizedError", value: targetReport.sanitizedError ?? "" },
        { name: "orchestratorDecision", value: targetReport.orchestratorDecision },
        {
          name: "designer.model.verificationReason",
          value: targetReport.designer.model.verificationReason ?? "",
        },
        {
          name: "designerIsolation.gaps",
          value: JSON.stringify(targetReport.designerIsolation.gaps),
        },
        {
          name: "permissionDenials",
          value: JSON.stringify(targetReport.permissionDenials),
        },
      ];
      for (const field of semanticFields) {
        for (const fragment of targetedSemanticFragments) {
          assert.equal(
            field.value.includes(fragment),
            false,
            `Report field ${field.name} leaked sensitive fragment "${fragment}": ${field.value}`,
          );
        }
      }
    };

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

      const rawSensitiveStderr =
        "API key configured - sk-12345678***SK_TAIL_Q9Z8M7 / sk-proj-abcdef12...PROJ_TAIL_K6P5V4 / sk-ant-12345678\u2026ANT_TAIL_N3R2X1 / sk-12345678\u2022\u2022\u2022\u20224321 (synthetic-auth-leak@example.test)\n";
      const report = await runDesignAnalysisForTest(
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
              FAKE_CODEX_LOGIN_STATUS_STDERR: rawSensitiveStderr,
              FAKE_CODEX_LOGIN_STATUS_EXIT: "0",
            }),
          },
        },
      );

      assert.equal(report.status, "blocked");
      assert.equal(report.designerExecution, null);
      const savedReportAbs = path.resolve(evidenceBaseDir, report.evidence.reportPath);
      const savedDiskJson = await readFile(savedReportAbs, "utf8");

      const uniqueFullReportMarkers = [
        "API key configured",
        "sk-12345678",
        "sk-proj-abcdef12",
        "sk-ant-12345678",
        "***SK_TAIL_Q9Z8M7",
        "...PROJ_TAIL_K6P5V4",
        "\u2026ANT_TAIL_N3R2X1",
        "\u2022\u2022\u2022\u20224321",
        "SK_TAIL_Q9Z8M7",
        "PROJ_TAIL_K6P5V4",
        "ANT_TAIL_N3R2X1",
        "synthetic-auth-leak@example.test",
      ];
      const targetedSemanticFragments = [...uniqueFullReportMarkers, "4321"];

      assertNoSensitiveAuthLeakInDesignReport(
        report,
        savedDiskJson,
        uniqueFullReportMarkers,
        targetedSemanticFragments,
      );

      // 3. Explicit UTC 12:43:21 regression: timestamps and designId containing "124321" / "4321"
      // must NOT trigger a false-positive leak failure.
      const utc124321Report: DesignReport = {
        ...report,
        designId: "design-20261219-124321-a1b24321",
        startedAt: "2026-12-19T12:43:21.000Z",
        finishedAt: "2026-12-19T12:43:21.432Z",
        evidence: {
          ...report.evidence,
          reportPath: "design-20261219-124321-a1b24321/report.json",
        },
      };
      const utc124321DiskJson = JSON.stringify(utc124321Report, null, 2);
      assert.ok(utc124321DiskJson.includes("124321"));
      assert.ok(utc124321DiskJson.includes("4321"));
      assertNoSensitiveAuthLeakInDesignReport(
        utc124321Report,
        utc124321DiskJson,
        uniqueFullReportMarkers,
        targetedSemanticFragments,
      );
    });
  });

  it("P2 Unconfirmed-Exit Log Protection: login status unconfirmed_exit suppresses raw stdout/stderr (emails & masked keys) across adapter, persisted logs, and report while preserving writer-lock blocking", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceBaseDir = path.join(tmpDir, "evidence");
      const preflightEvidenceDir = path.join(tmpDir, "preflight-evidence");
      const authDir = path.join(tmpDir, "isolated-designer-auth");
      const isolatedRunDir = path.join(tmpDir, "isolated-run-dir");
      const stageFile = path.join(tmpDir, "login-status-stage.txt");
      const execCaptureShouldNotExist = path.join(tmpDir, "exec-should-not-run.json");
      await mkdir(authDir, { mode: 0o700 });
      await chmod(authDir, 0o700);
      await mkdir(isolatedRunDir, { recursive: true });

      const baseDesigner = await loadExecutionProfileFromFile(CODEX_DESIGNER_CHATGPT_CONFIG);
      const designerProfile: ExecutionProfile = {
        ...baseDesigner,
        model: { ...baseDesigner.model, strictModelVerification: false },
        policy: {
          ...baseDesigner.policy,
          allowRealExecution: true,
          allowSendRepoContent: true,
          timeoutMs: 3000,
          killGraceMs: 100,
          confirmExitTimeoutMs: 250,
        },
      };

      const rawSensitiveStdout =
        "Logged in using ChatGPT (leak-stdout-user@example.test) token=sk-12345678***UNCONF_TAIL_Q9Z8\n";
      const rawSensitiveStderr =
        "API key configured - sk-proj-abcdef12...UNCONF_TAIL_K6P5 account=leak-stderr-user@example.test\n";
      const forbiddenLeakMarkers = [
        "leak-stdout-user@example.test",
        "leak-stderr-user@example.test",
        "UNCONF_TAIL_Q9Z8",
        "UNCONF_TAIL_K6P5",
        "sk-12345678",
        "sk-proj-abcdef12",
        "Logged in using ChatGPT",
        "API key configured",
      ];

      // 1. Direct CodexCliAdapter.execute() unconfirmed_exit on login status probe.
      const adapter = new CodexCliAdapter();
      const directOut = await adapter.execute({
        runId: "design-20261219-124321-unconf01",
        profile: designerProfile,
        workspaceDir: tmpDir,
        isolatedConfigDir: isolatedRunDir,
        allowedPaths: [],
        taskPrompt: "Analyze fixture",
        envSource: { SOLOFORGE_CODEX_DESIGNER_HOME: authDir },
        explicitRealExecutionAuthorized: true,
        internalHooks: {
          fakeCliInvocation: fakeCodexInvocation({
            FAKE_CODEX_MODE: "design_ready",
            FAKE_CODEX_CAPTURE_FILE: execCaptureShouldNotExist,
            FAKE_CODEX_LOGIN_STATUS_STDOUT: rawSensitiveStdout,
            FAKE_CODEX_LOGIN_STATUS_STDERR: rawSensitiveStderr,
            FAKE_CODEX_LOGIN_STATUS_EXIT: "0",
          }),
          confirmExitProbe: async () => false,
        },
      });
      assert.equal(directOut.outcome, "unconfirmed_exit");
      assert.equal(directOut.processResult.summary.exitConfirmed, false);
      assert.equal(directOut.processResult.stdout, "");
      assert.ok(
        directOut.processResult.stderr.includes(
          "[code=account_session_status_invalid/unconfirmed_exit",
        ),
      );
      assert.ok(directOut.processResult.stderr.includes("exitConfirmed=false"));
      assert.ok(
        directOut.errorMessage?.includes("[code=account_session_status_invalid/unconfirmed_exit]"),
      );
      const directSerialized = JSON.stringify(directOut);
      for (const marker of forbiddenLeakMarkers) {
        assert.equal(
          directSerialized.includes(marker),
          false,
          `Direct adapter unconfirmed_exit leaked "${marker}"`,
        );
      }
      await assert.rejects(() => readFile(execCaptureShouldNotExist, "utf8"));

      // 2. End-to-end runDesignAnalysisForTest(): preflight login status passes (1st call),
      // pre-launch execute() login status emits simulated emails/keys and hits unconfirmed_exit (2nd call).
      // Must suppress raw logs in designer.stdout.log / designer.stderr.log / report.json / .writer-lock.json
      // while preserving unconfirmed-exit writer-lock blocking.
      let loginStatusProbeCalls = 0;
      const report = await runDesignAnalysisForTest(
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
              FAKE_CODEX_CAPTURE_FILE: execCaptureShouldNotExist,
              FAKE_CODEX_LOGIN_STATUS_STAGE_FILE: stageFile,
              FAKE_CODEX_LOGIN_STATUS_STDOUT: rawSensitiveStdout,
              FAKE_CODEX_LOGIN_STATUS_STDERR: rawSensitiveStderr,
              FAKE_CODEX_LOGIN_STATUS_EXIT: "0",
            }),
            preflightConfirmExitProbe: async (_pid, stage) => {
              if (stage === "login_status") {
                loginStatusProbeCalls += 1;
                // 1st call = preflight (succeeds); 2nd call = execute() pre-launch probe (unconfirmed_exit)
                return loginStatusProbeCalls === 1;
              }
              return true;
            },
          },
        },
      );

      assert.equal(loginStatusProbeCalls, 2);
      assert.equal(report.status, "blocked");
      assert.equal(report.failureCode, "exit_unconfirmed");
      assert.equal(report.designerExecution?.exitConfirmed, false);
      assert.ok(report.evidence.designerStdoutPath !== null);
      assert.ok(report.evidence.designerStderrPath !== null);

      const savedReportJson = await readFile(
        path.resolve(evidenceBaseDir, report.evidence.reportPath),
        "utf8",
      );
      const savedStdoutLog = await readFile(
        path.resolve(evidenceBaseDir, report.evidence.designerStdoutPath),
        "utf8",
      );
      const savedStderrLog = await readFile(
        path.resolve(evidenceBaseDir, report.evidence.designerStderrPath),
        "utf8",
      );
      const lockFileRaw = await readFile(path.join(evidenceBaseDir, ".writer-lock.json"), "utf8");

      assert.equal(savedStdoutLog, "");
      assert.ok(
        savedStderrLog.includes("[code=account_session_status_invalid/unconfirmed_exit"),
      );
      assert.ok(savedStderrLog.includes("exitConfirmed=false"));

      const artifactsToAudit: ReadonlyArray<{ readonly label: string; readonly content: string }> = [
        { label: "in-memory DesignReport", content: JSON.stringify(report) },
        { label: "persisted report.json", content: savedReportJson },
        { label: "persisted designer.stdout.log", content: savedStdoutLog },
        { label: "persisted designer.stderr.log", content: savedStderrLog },
        { label: "persisted .writer-lock.json", content: lockFileRaw },
      ];
      for (const artifact of artifactsToAudit) {
        for (const marker of forbiddenLeakMarkers) {
          assert.equal(
            artifact.content.includes(marker),
            false,
            `${artifact.label} leaked "${marker}"`,
          );
        }
      }
      await assert.rejects(() => readFile(execCaptureShouldNotExist, "utf8"));

      // Writer lock protection must remain intact and block subsequent runs on the same evidence dir.
      const lockState = await readWriterLockState(evidenceBaseDir);
      assert.ok(lockState !== null);
      assert.equal(lockState.status, "blocked_unconfirmed_exit");
      assert.match(lockState.reason, /could not be confirmed/i);

      const blockedFollowup = await runDesignAnalysisForTest(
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
              FAKE_CODEX_LOGIN_STATUS_STDOUT: "Logged in using ChatGPT\n",
              FAKE_CODEX_LOGIN_STATUS_EXIT: "0",
            }),
          },
        },
      );
      assert.equal(blockedFollowup.status, "blocked");
      assert.equal(blockedFollowup.failureCode, "writer_blocked_unconfirmed_exit");

      // 3. Offline preflight unconfirmed_exit on login status also persists writer lock without leaking raw output.
      const pfUnconfirmed = await runAdapterPreflight(designerProfile, {
        evidenceBaseDir: preflightEvidenceDir,
        timeoutMs: 2000,
        envSource: { SOLOFORGE_CODEX_DESIGNER_HOME: authDir },
        internalHooks: {
          fakeCliInvocation: fakeCodexInvocation({
            FAKE_CODEX_LOGIN_STATUS_STDOUT: rawSensitiveStdout,
            FAKE_CODEX_LOGIN_STATUS_STDERR: rawSensitiveStderr,
            FAKE_CODEX_LOGIN_STATUS_EXIT: "0",
          }),
          preflightConfirmExitProbe: async (_pid, stage) => stage !== "login_status",
        },
      });
      assert.equal(pfUnconfirmed.status, "blocked");
      assert.ok(pfUnconfirmed.unconfirmedExit !== null);
      const pfLockRaw = await readFile(
        path.join(preflightEvidenceDir, ".writer-lock.json"),
        "utf8",
      );
      const pfSerialized = JSON.stringify(pfUnconfirmed);
      for (const marker of forbiddenLeakMarkers) {
        assert.equal(pfSerialized.includes(marker), false, `Preflight leaked "${marker}"`);
        assert.equal(pfLockRaw.includes(marker), false, `Preflight lock leaked "${marker}"`);
      }
    });
  });

  it("P1-1 Regression: distinguishes recoverable Codex transport reconnect/fallback warnings from terminal failures, parses all 8 acceptance criteria, and classifies exit-0 vs non-zero failures accurately", async () => {
    // 1. Unit-level classifier checks: strict allowlist for recoverable transport notices vs fatal errors.
    assert.equal(
      classifyCodexErrorEvent(
        "Reconnecting... 2/5 (stream disconnected before completion: Connection reset by peer (os error 54))",
      ),
      "recoverable_transport",
    );
    assert.equal(
      classifyCodexErrorEvent(
        "Falling back from WebSockets to HTTPS transport. stream disconnected before completion: Connection reset by peer (os error 54)",
        "warning",
      ),
      "recoverable_transport",
    );
    assert.equal(
      classifyCodexErrorEvent(
        "Falling back from WebSockets to HTTPS transport.",
        "fatal",
      ),
      "fatal",
    );
    assert.equal(
      classifyCodexErrorEvent("Upstream quota exceeded", "warning"),
      "fatal",
    );
    assert.equal(
      classifyCodexErrorEvent("stream disconnected before completion"),
      "fatal",
    );
    assert.equal(classifyCodexErrorEvent(""), "fatal");
    assert.equal(classifyCodexErrorEvent(null), "fatal");

    // 2. Unit-level parseCodexJsonlOutput checks: trailing reconnect after turn.completed is NOT recovered.
    const trailingReconnect = parseCodexJsonlOutput(
      [
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "ok", phase: "final_answer" } }),
        JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }),
        JSON.stringify({ type: "error", message: "Reconnecting... 1/5 (stream disconnected before completion)" }),
      ].join("\n"),
      1,
      null,
      "real_cli",
    );
    assert.ok(trailingReconnect !== null);
    assert.equal(trailingReconnect.isError, true);
    assert.equal(trailingReconnect.warnings.length, 1);

    const warningSeverityUnknown = parseCodexJsonlOutput(
      [
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({
          type: "item.completed",
          item: { type: "error", message: "Unexpected upstream policy rejection", severity: "warning" },
        }),
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "ok", phase: "final_answer" } }),
        JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }),
      ].join("\n"),
      1,
      null,
      "real_cli",
    );
    assert.ok(warningSeverityUnknown !== null);
    assert.equal(warningSeverityUnknown.isError, true);
    assert.equal(warningSeverityUnknown.fatalErrors.length, 1);

    // 3. End-to-end Designer & full 3-role Collab with sanitized real-run reconnect + 8 acceptance criteria.
    await withTempDir(async (tmpDir) => {
      const evidenceBaseDir = path.join(tmpDir, "runs");
      const designerProfile = makeDesignerProfile({ strictModelVerification: false });
      const developerProfile = makeDeveloperProfile({ strictModelVerification: false });
      const reviewerProfile = makeReviewerProfile({ strictModelVerification: false });

      const designerEnv = { SOLOFORGE_CODEX_DESIGNER_KEY: "sk-synthetic-designer-p1-1-key" };
      const developerEnv = { SOLOFORGE_DEV_SECRET: "sk-synthetic-dev-p1-1-key" };
      const reviewerEnv = { SOLOFORGE_CODEX_REVIEW_KEY: "sk-synthetic-reviewer-p1-1-key" };

      const recoveredDesign = await runDesignAnalysisForTest(
        {
          designerProfile,
          evidenceBaseDir,
          designerEnvSource: designerEnv,
          explicitRealExecutionAuthorized: true,
        },
        {
          adapterHooks: {
            fakeCliInvocation: fakeCodexInvocation({ FAKE_CODEX_MODE: "reconnect_recover_8ac" }),
          },
        },
      );
      assert.equal(recoveredDesign.status, "passed");
      assert.equal(recoveredDesign.designReadiness, "ready");
      assert.equal(recoveredDesign.failureCode, null);
      assert.equal(isDesignReport(recoveredDesign), true);
      assert.ok(recoveredDesign.design !== null);
      assert.equal(recoveredDesign.design.acceptanceCriteria.length, 8);
      assert.deepEqual(
        recoveredDesign.design.acceptanceCriteria.map((c) => c.id),
        ["AC-1", "AC-2", "AC-3", "AC-4", "AC-5", "AC-6", "AC-7", "AC-8"],
      );
      assert.ok(recoveredDesign.warnings !== undefined && recoveredDesign.warnings.length === 5);
      assert.match(recoveredDesign.warnings[0] ?? "", /^Reconnecting\.\.\. 2\/5/);
      assert.match(recoveredDesign.warnings[4] ?? "", /^Falling back from WebSockets to HTTPS transport/);
      // Token accounting matches real-run expectation: 22485 + 672 = 23157 (NOT 34235).
      assert.equal(recoveredDesign.designer.usage.inputTokens, 22485);
      assert.equal(recoveredDesign.designer.usage.cacheReadInputTokens, 11078);
      assert.equal(recoveredDesign.designer.usage.cacheCreationInputTokens, 0);
      assert.equal(recoveredDesign.designer.usage.outputTokens, 672);
      assert.equal(recoveredDesign.designer.usage.totalTokens, 23157);

      // Disk re-read preserves warnings and passes schema validation.
      const rereadDesign = await readDesignReport(recoveredDesign.designId, evidenceBaseDir);
      assert.equal(rereadDesign.design?.acceptanceCriteria.length, 8);
      assert.equal(rereadDesign.warnings?.length, 5);

      // Full 3-role collaboration propagates recovered warnings and binds all 8 ACs.
      const collabReport = await runMultiRoleCollabForTest(
        {
          designerProfile,
          developerProfile,
          reviewerProfile,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          designerEnvSource: designerEnv,
          developerEnvSource: developerEnv,
          reviewerEnvSource: reviewerEnv,
          explicitRealExecutionAuthorized: true,
        },
        {
          designerHooks: {
            adapterHooks: {
              fakeCliInvocation: fakeCodexInvocation({ FAKE_CODEX_MODE: "reconnect_recover_8ac" }),
            },
          },
          developerHooks: {
            fakeCliInvocation: fakeClaudeInvocation({ FAKE_CLAUDE_MODE: "fix_valid_verified" }),
          },
          reviewerHooks: {
            adapterHooks: {
              fakeCliInvocation: fakeCodexInvocation({ FAKE_CODEX_MODE: "review_approve_8ac" }),
            },
          },
        },
      );
      assert.equal(collabReport.status, "passed");
      assert.equal(collabReport.deliveryEligible, true);
      assert.equal(isCollabReport(collabReport), true);
      assert.equal(collabReport.sharedAcceptanceBasis.criterionIds.length, 8);
      assert.equal(collabReport.sharedAcceptanceBasis.developerMatchedDesign, true);
      assert.equal(collabReport.sharedAcceptanceBasis.reviewerMatchedDesign, true);
      assert.ok(collabReport.warnings !== undefined && collabReport.warnings.length === 5);
      assert.ok(collabReport.warnings.every((w) => w.startsWith("[designer] ")));
      assert.equal(collabReport.totals.totalTokens, 23157 + 1740 + 335);
      const rereadCollab = await readCollabReport(collabReport.collabId, evidenceBaseDir);
      assert.equal(rereadCollab.warnings?.length, 5);

      // 4. Genuine failures MUST STILL fail and MUST NOT be misclassified as non_zero_exit when exitCode=0.
      const runDesignerMode = async (
        mode: string,
        profileOverride?: ExecutionProfile,
      ): Promise<DesignReport> =>
        runDesignAnalysisForTest(
          {
            designerProfile: profileOverride ?? designerProfile,
            evidenceBaseDir,
            designerEnvSource: designerEnv,
            explicitRealExecutionAuthorized: true,
          },
          {
            adapterHooks: {
              fakeCliInvocation: fakeCodexInvocation({ FAKE_CODEX_MODE: mode }),
            },
          },
        );

      // 4a. turn.failed with exitCode=0 -> cli_error_event (NOT non_zero_exit).
      const turnFailed = await runDesignerMode("reconnect_then_turn_failed");
      assert.equal(turnFailed.status, "failed");
      assert.equal(turnFailed.designerExecution?.exitCode, 0);
      assert.equal(turnFailed.failureCode, "cli_error_event");
      assert.match(turnFailed.sanitizedError ?? "", /max retries/i);

      // 4b. Missing turn.completed (incomplete stream) with exitCode=0 -> cli_error_event.
      const incompleteStream = await runDesignerMode("reconnect_incomplete_stream");
      assert.equal(incompleteStream.status, "failed");
      assert.equal(incompleteStream.designerExecution?.exitCode, 0);
      assert.equal(incompleteStream.failureCode, "cli_error_event");
      assert.match(incompleteStream.sanitizedError ?? "", /turn\.completed/i);

      // 4c. Unknown fatal error event with turn.completed & exitCode=0 -> cli_error_event.
      const fatalErr = await runDesignerMode("fatal_error_event_exit_zero");
      assert.equal(fatalErr.status, "failed");
      assert.equal(fatalErr.designerExecution?.exitCode, 0);
      assert.equal(fatalErr.failureCode, "cli_error_event");
      assert.match(fatalErr.sanitizedError ?? "", /quota exceeded/i);

      // 4d. Reconnect + turn.completed + exitCode=0 with empty output -> cli_error_event.
      const emptyAfterReconnect = await runDesignerMode("reconnect_empty_output_exit_zero");
      assert.equal(emptyAfterReconnect.status, "failed");
      assert.equal(emptyAfterReconnect.designerExecution?.exitCode, 0);
      assert.equal(emptyAfterReconnect.failureCode, "cli_error_event");
      assert.match(emptyAfterReconnect.sanitizedError ?? "", /recovery not confirmed/i);

      // 4e. Output truncation with exitCode=0 -> blocked/failed (corrupted_output -> invalid_design_output).
      const tightOutputProfile: ExecutionProfile = {
        ...designerProfile,
        policy: { ...designerProfile.policy, maxOutputBytes: 512 },
      };
      const truncated = await runDesignerMode("truncated_stream_exit_zero", tightOutputProfile);
      assert.equal(truncated.status, "failed");
      assert.equal(truncated.designerExecution?.exitCode, 0);
      assert.equal(truncated.designerExecution?.outputTruncated, true);
      assert.equal(truncated.failureCode, "invalid_design_output");
      assert.match(truncated.sanitizedError ?? "", /truncated/i);

      // 4f. Genuine non-zero exit -> non_zero_exit.
      const realNonZero = await runDesignerMode("non_zero_exit");
      assert.equal(realNonZero.status, "failed");
      assert.equal(realNonZero.designerExecution?.exitCode, 2);
      assert.equal(realNonZero.failureCode, "non_zero_exit");

      // 4g. Permission denial -> permission_denied.
      const permDenied = await runDesignerMode("permission_denied");
      assert.equal(permDenied.status, "failed");
      assert.equal(permDenied.failureCode, "permission_denied");

      // 4h. Timeout -> timed_out.
      const shortTimeoutProfile: ExecutionProfile = {
        ...designerProfile,
        policy: { ...designerProfile.policy, timeoutMs: 250, killGraceMs: 100 },
      };
      const timedOut = await runDesignerMode("hang_with_child", shortTimeoutProfile);
      assert.equal(timedOut.status, "timed_out");
      assert.equal(timedOut.failureCode, "timed_out");
    });
  });

  it("P1-2 Regression: preserves strict model identity policy when Codex omits returned model, never copies requestedModel, and permits explicit independent_session only with explicit strictModelVerification=false", async () => {
    // 1. parseCodexJsonlOutput MUST keep returnedModel=null when Codex omits `model` (never copies requestedModel).
    const parsedNoModel = parseCodexJsonlOutput(
      [
        JSON.stringify({ type: "thread.started", thread_id: "t-1" }),
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "ok", phase: "final_answer" } }),
        JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, output_tokens: 20 } }),
      ].join("\n"),
      1,
      null,
      "real_cli",
    );
    assert.ok(parsedNoModel !== null);
    assert.equal(parsedNoModel.returnedModel, null);
    assert.equal(parsedNoModel.upstreamAttestation, null);

    await withTempDir(async (tmpDir) => {
      const evidenceBaseDir = path.join(tmpDir, "runs");
      const designerEnv = { SOLOFORGE_CODEX_DESIGNER_KEY: "sk-synthetic-designer-p1-2-key" };
      const developerEnv = { SOLOFORGE_DEV_SECRET: "sk-synthetic-dev-p1-2-key" };
      const reviewerEnv = { SOLOFORGE_CODEX_REVIEW_KEY: "sk-synthetic-reviewer-p1-2-key" };

      // 2. strictModelVerification=true blocks Designer when Codex omits `model` (never auto-relaxes).
      const strictDesignerBlocked = await runDesignAnalysisForTest(
        {
          designerProfile: makeDesignerProfile({
            requestedModel: "gpt-6.3-astra",
            strictModelVerification: true,
          }),
          evidenceBaseDir,
          designerEnvSource: designerEnv,
          explicitRealExecutionAuthorized: true,
        },
        {
          adapterHooks: {
            fakeCliInvocation: fakeCodexInvocation({ FAKE_CODEX_MODE: "reconnect_recover_8ac" }),
          },
        },
      );
      assert.equal(strictDesignerBlocked.status, "blocked");
      assert.equal(strictDesignerBlocked.failureCode, "model_unverified");
      assert.equal(strictDesignerBlocked.designer.model.requestedModel, "gpt-6.3-astra");
      assert.equal(strictDesignerBlocked.designer.model.returnedModel, null);
      assert.equal(strictDesignerBlocked.designer.model.verifiedUpstreamModel, null);
      assert.equal(strictDesignerBlocked.designer.model.verificationStatus, "unverified_missing_model");

      // 3. Even with strictModelVerification=false, strict_cross_model STILL blocks (no auto-downgrade).
      const strictPolicyBlocked = await runMultiRoleCollabForTest(
        {
          designerProfile: makeDesignerProfile({
            requestedModel: "gpt-6.3-astra",
            strictModelVerification: false,
          }),
          developerProfile: makeDeveloperProfile({ strictModelVerification: false }),
          reviewerProfile: makeReviewerProfile({
            requestedModel: "deepseek-flash",
            strictModelVerification: false,
          }),
          independencePolicy: "strict_cross_model",
          evidenceBaseDir,
          designerEnvSource: designerEnv,
          developerEnvSource: developerEnv,
          reviewerEnvSource: reviewerEnv,
          explicitRealExecutionAuthorized: true,
        },
        {
          designerHooks: {
            adapterHooks: {
              fakeCliInvocation: fakeCodexInvocation({ FAKE_CODEX_MODE: "reconnect_recover_8ac" }),
            },
          },
          developerHooks: {
            fakeCliInvocation: fakeClaudeInvocation({ FAKE_CLAUDE_MODE: "fix_valid_verified" }),
          },
          reviewerHooks: {
            adapterHooks: {
              fakeCliInvocation: fakeCodexInvocation({ FAKE_CODEX_MODE: "review_approve_8ac" }),
            },
          },
        },
      );
      assert.equal(strictPolicyBlocked.status, "blocked");
      assert.equal(strictPolicyBlocked.failureCode, "cross_model_unverified");
      assert.equal(strictPolicyBlocked.independence?.autoDowngraded, false);
      assert.equal(strictPolicyBlocked.roles.designer.participant?.model.returnedModel, null);
      assert.equal(strictPolicyBlocked.roles.reviewer.participant?.model.returnedModel, null);

      // 4. Explicit independent_session + explicit strictModelVerification=false succeeds honestly.
      const independentSessionPassed = await runMultiRoleCollabForTest(
        {
          designerProfile: makeDesignerProfile({
            requestedModel: "gpt-6.3-astra",
            strictModelVerification: false,
          }),
          developerProfile: makeDeveloperProfile({ strictModelVerification: false }),
          reviewerProfile: makeReviewerProfile({
            requestedModel: "deepseek-flash",
            strictModelVerification: false,
          }),
          independencePolicy: "independent_session",
          evidenceBaseDir,
          designerEnvSource: designerEnv,
          developerEnvSource: developerEnv,
          reviewerEnvSource: reviewerEnv,
          explicitRealExecutionAuthorized: true,
        },
        {
          designerHooks: {
            adapterHooks: {
              fakeCliInvocation: fakeCodexInvocation({ FAKE_CODEX_MODE: "reconnect_recover_8ac" }),
            },
          },
          developerHooks: {
            fakeCliInvocation: fakeClaudeInvocation({ FAKE_CLAUDE_MODE: "fix_valid_verified" }),
          },
          reviewerHooks: {
            adapterHooks: {
              fakeCliInvocation: fakeCodexInvocation({ FAKE_CODEX_MODE: "review_approve_8ac" }),
            },
          },
        },
      );
      assert.equal(independentSessionPassed.status, "passed");
      assert.equal(independentSessionPassed.deliveryEligible, true);
      assert.equal(independentSessionPassed.roles.designer.participant?.model.returnedModel, null);
      assert.equal(
        independentSessionPassed.roles.designer.participant?.model.verificationStatus,
        "unverified_missing_model",
      );
      assert.equal(independentSessionPassed.roles.reviewer.participant?.model.returnedModel, null);
      assert.equal(
        independentSessionPassed.roles.reviewer.participant?.model.verificationStatus,
        "unverified_missing_model",
      );
      assert.equal(independentSessionPassed.independence?.effectiveLevel, "independent_session_only");
    });
  });

  it("P2 Regression: fixes Codex token accounting without double-counting cached_input_tokens, supports cache_write_input_tokens, distinguishes 0 vs null, and preserves Anthropic additive semantics", () => {
    // 1. Real-run Codex usage: input_tokens=22485, cached_input_tokens=11078, cache_write_input_tokens=0, output_tokens=672
    const realRunUsage = parseCodexJsonlOutput(
      [
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "ok", phase: "final_answer" } }),
        JSON.stringify({
          type: "turn.completed",
          usage: {
            input_tokens: 22485,
            cached_input_tokens: 11078,
            cache_write_input_tokens: 0,
            output_tokens: 672,
            reasoning_output_tokens: 0,
          },
        }),
      ].join("\n"),
      1,
      null,
      "real_cli",
    );
    assert.ok(realRunUsage !== null);
    assert.equal(realRunUsage.usage.inputTokens, 22485);
    assert.equal(realRunUsage.usage.outputTokens, 672);
    assert.equal(realRunUsage.usage.cacheReadInputTokens, 11078);
    assert.equal(realRunUsage.usage.cacheCreationInputTokens, 0);
    assert.equal(realRunUsage.usage.totalTokens, 23157);
    assert.notEqual(realRunUsage.usage.totalTokens, 34235);
    assert.equal(realRunUsage.usage.source, "cli_reported");

    // 2. Non-zero cache_write_input_tokens and legacy cache_creation_input_tokens recorded separately without double-counting.
    const withCacheWrite = parseCodexJsonlOutput(
      JSON.stringify({
        type: "turn.completed",
        usage: {
          input_tokens: 1000,
          cached_input_tokens: 250,
          cache_write_input_tokens: 300,
          output_tokens: 120,
        },
      }),
      1,
      null,
      "real_cli",
    );
    assert.ok(withCacheWrite !== null);
    assert.equal(withCacheWrite.usage.cacheReadInputTokens, 250);
    assert.equal(withCacheWrite.usage.cacheCreationInputTokens, 300);
    assert.equal(withCacheWrite.usage.totalTokens, 1120);

    const withLegacyCacheCreation = parseCodexJsonlOutput(
      JSON.stringify({
        type: "turn.completed",
        usage: {
          input_tokens: 800,
          cache_creation_input_tokens: 150,
          output_tokens: 50,
        },
      }),
      1,
      null,
      "real_cli",
    );
    assert.ok(withLegacyCacheCreation !== null);
    assert.equal(withLegacyCacheCreation.usage.cacheReadInputTokens, null);
    assert.equal(withLegacyCacheCreation.usage.cacheCreationInputTokens, 150);
    assert.equal(withLegacyCacheCreation.usage.totalTokens, 850);

    // 3. Explicit 0 vs unknown (null) distinction.
    const explicitZeros = parseCodexJsonlOutput(
      JSON.stringify({
        type: "turn.completed",
        usage: {
          input_tokens: 0,
          cached_input_tokens: 0,
          cache_write_input_tokens: 0,
          output_tokens: 0,
        },
      }),
      1,
      null,
      "real_cli",
    );
    assert.ok(explicitZeros !== null);
    assert.equal(explicitZeros.usage.inputTokens, 0);
    assert.equal(explicitZeros.usage.outputTokens, 0);
    assert.equal(explicitZeros.usage.cacheReadInputTokens, 0);
    assert.equal(explicitZeros.usage.cacheCreationInputTokens, 0);
    assert.equal(explicitZeros.usage.totalTokens, 0);
    assert.equal(explicitZeros.usage.source, "cli_reported");

    const omittedCacheFields = parseCodexJsonlOutput(
      JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 500, output_tokens: 100 },
      }),
      1,
      null,
      "real_cli",
    );
    assert.ok(omittedCacheFields !== null);
    assert.equal(omittedCacheFields.usage.cacheReadInputTokens, null);
    assert.equal(omittedCacheFields.usage.cacheCreationInputTokens, null);
    assert.equal(omittedCacheFields.usage.totalTokens, 600);

    const missingOutput = parseCodexJsonlOutput(
      JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 500, cached_input_tokens: 200 },
      }),
      1,
      null,
      "real_cli",
    );
    assert.ok(missingOutput !== null);
    assert.equal(missingOutput.usage.inputTokens, 500);
    assert.equal(missingOutput.usage.outputTokens, null);
    assert.equal(missingOutput.usage.cacheReadInputTokens, 200);
    assert.equal(missingOutput.usage.totalTokens, null);

    const emptyUsage = parseCodexJsonlOutput(
      JSON.stringify({ type: "turn.completed", usage: {} }),
      1,
      null,
      "real_cli",
    );
    assert.ok(emptyUsage !== null);
    assert.equal(emptyUsage.usage.totalTokens, null);
    assert.equal(emptyUsage.usage.source, "unknown");

    // 4. Anthropic / Claude Code token accounting remains additive (untouched).
    const claudeParsed = parseClaudeCodeJsonOutput(
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "ok",
        usage: {
          input_tokens: 1200,
          output_tokens: 340,
          cache_read_input_tokens: 200,
          cache_creation_input_tokens: 50,
        },
      }),
      1,
      null,
      "real_cli",
    );
    assert.ok(claudeParsed !== null);
    assert.equal(claudeParsed.usage.totalTokens, 1200 + 340 + 200 + 50);
  });

  it("P1 Follow-up Regression: binds Codex JSONL final answer to current valid turn, rejects commentary/stale/post-completion answers, preserves legacy no-phase events, and blocks missing final output", async () => {
    // 1. Multi-turn: Turn 2 completes without final answer -> MUST NOT reuse Turn 1 answer or lastMessageFallback.
    const turn2Empty = parseCodexJsonlOutput(
      [
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "turn-1-stale", phase: "final_answer" } }),
        JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, output_tokens: 20 } }),
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({ type: "turn.completed", usage: { input_tokens: 50, output_tokens: 10 } }),
      ].join("\n"),
      1,
      null,
      "real_cli",
      { lastMessageFallback: "turn-1-stale" },
    );
    assert.ok(turn2Empty !== null);
    assert.equal(turn2Empty.streamCompleted, true);
    assert.equal(turn2Empty.textResponse, null);
    assert.equal(turn2Empty.textResponseValid, false);

    // 2. Multi-turn: Turn 2 emits only commentary -> MUST NOT reuse Turn 1 answer or accept commentary.
    const turn2CommentaryOnly = parseCodexJsonlOutput(
      [
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "turn-1-stale", phase: "final_answer" } }),
        JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, output_tokens: 20 } }),
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Only commentary", phase: "commentary" } }),
        JSON.stringify({ type: "turn.completed", usage: { input_tokens: 50, output_tokens: 10 } }),
      ].join("\n"),
      1,
      null,
      "real_cli",
      { lastMessageFallback: "Only commentary" },
    );
    assert.ok(turn2CommentaryOnly !== null);
    assert.equal(turn2CommentaryOnly.textResponse, null);
    assert.equal(turn2CommentaryOnly.textResponseValid, false);

    // 3. Multi-turn: Turn 2 produces a fresh valid final_answer -> selects Turn 2 answer.
    const turn2Fresh = parseCodexJsonlOutput(
      [
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "turn-1-answer", phase: "final_answer" } }),
        JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, output_tokens: 20 } }),
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "thinking...", phase: "commentary" } }),
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "turn-2-answer", phase: "final_answer" } }),
        JSON.stringify({ type: "turn.completed", usage: { input_tokens: 60, output_tokens: 30 } }),
      ].join("\n"),
      1,
      null,
      "real_cli",
    );
    assert.ok(turn2Fresh !== null);
    assert.equal(turn2Fresh.isError, false);
    assert.equal(turn2Fresh.textResponse, "turn-2-answer");
    assert.equal(turn2Fresh.textResponseValid, true);

    // 4. Multi-turn: Turn 2 starts and never completes -> unclosed stream error, Turn 1 NOT reused.
    const turn2Unclosed = parseCodexJsonlOutput(
      [
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "turn-1-answer", phase: "final_answer" } }),
        JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, output_tokens: 20 } }),
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "unconfirmed-turn-2", phase: "final_answer" } }),
      ].join("\n"),
      1,
      null,
      "real_cli",
      { lastMessageFallback: "unconfirmed-turn-2" },
    );
    assert.ok(turn2Unclosed !== null);
    assert.equal(turn2Unclosed.streamCompleted, false);
    assert.equal(turn2Unclosed.isError, true);
    assert.equal(turn2Unclosed.textResponse, null);
    assert.equal(turn2Unclosed.textResponseValid, false);

    // 5. Overlapping unclosed turn (turn.started before previous turn.completed) -> stream error.
    const overlappingTurn = parseCodexJsonlOutput(
      [
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "orphan", phase: "final_answer" } }),
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "turn-2", phase: "final_answer" } }),
        JSON.stringify({ type: "turn.completed", usage: { input_tokens: 50, output_tokens: 10 } }),
      ].join("\n"),
      1,
      null,
      "real_cli",
    );
    assert.ok(overlappingTurn !== null);
    assert.equal(overlappingTurn.streamCompleted, false);
    assert.equal(overlappingTurn.isError, true);
    assert.equal(overlappingTurn.textResponse, null);
    assert.equal(overlappingTurn.textResponseValid, false);

    // 6. Explicit non-final phases (commentary / analysis / empty string) MUST NOT be treated as final answer.
    for (const nonFinalPhase of ["commentary", "analysis", ""]) {
      const nonFinalOnly = parseCodexJsonlOutput(
        [
          JSON.stringify({ type: "turn.started" }),
          JSON.stringify({
            type: "item.completed",
            item: { type: "agent_message", text: "{\"status\":\"ready\"}", phase: nonFinalPhase },
          }),
          JSON.stringify({ type: "turn.completed", usage: { input_tokens: 50, output_tokens: 10 } }),
        ].join("\n"),
        1,
        null,
        "real_cli",
        { lastMessageFallback: "{\"status\":\"ready\"}" },
      );
      assert.ok(nonFinalOnly !== null);
      assert.equal(nonFinalOnly.textResponse, null, `phase="${nonFinalPhase}" must not become final answer`);
      assert.equal(nonFinalOnly.textResponseValid, false);
    }

    // 7. Answer appearing AFTER turn.completed MUST NOT retroactively backfill or overwrite the completed turn.
    for (const lateItem of [
      { type: "agent_message", text: "late-final", phase: "final_answer" },
      { type: "agent_message", text: "late-untyped" },
    ]) {
      const postCompletionBackfill = parseCodexJsonlOutput(
        [
          JSON.stringify({ type: "turn.started" }),
          JSON.stringify({ type: "turn.completed", usage: { input_tokens: 50, output_tokens: 10 } }),
          JSON.stringify({ type: "item.completed", item: lateItem }),
        ].join("\n"),
        1,
        null,
        "real_cli",
        { lastMessageFallback: "late-fallback" },
      );
      assert.ok(postCompletionBackfill !== null);
      assert.equal(postCompletionBackfill.textResponse, null);
      assert.equal(postCompletionBackfill.textResponseValid, false);
    }

    const postCompletionNoOverwrite = parseCodexJsonlOutput(
      [
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "valid-turn-1", phase: "final_answer" } }),
        JSON.stringify({ type: "turn.completed", usage: { input_tokens: 50, output_tokens: 10 } }),
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "stray-after-close", phase: "final_answer" } }),
      ].join("\n"),
      1,
      null,
      "real_cli",
    );
    assert.ok(postCompletionNoOverwrite !== null);
    assert.equal(postCompletionNoOverwrite.textResponse, "valid-turn-1");

    // 8. Legacy compatibility: valid agent_message without phase field (with or without turn.started) still works.
    const legacyWithTurnStart = parseCodexJsonlOutput(
      [
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "legacy-ok" } }),
        JSON.stringify({ type: "turn.completed", usage: { input_tokens: 50, output_tokens: 10 } }),
      ].join("\n"),
      1,
      null,
      "real_cli",
    );
    assert.ok(legacyWithTurnStart !== null);
    assert.equal(legacyWithTurnStart.isError, false);
    assert.equal(legacyWithTurnStart.textResponse, "legacy-ok");
    assert.equal(legacyWithTurnStart.textResponseValid, true);

    const legacyWithoutTurnStart = parseCodexJsonlOutput(
      [
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "legacy-implicit-ok" } }),
        JSON.stringify({ type: "turn.completed", usage: { input_tokens: 50, output_tokens: 10 } }),
      ].join("\n"),
      1,
      null,
      "real_cli",
    );
    assert.ok(legacyWithoutTurnStart !== null);
    assert.equal(legacyWithoutTurnStart.isError, false);
    assert.equal(legacyWithoutTurnStart.textResponse, "legacy-implicit-ok");
    assert.equal(legacyWithoutTurnStart.textResponseValid, true);

    // 9. End-to-end Designer execution blocks whenever valid current-turn final output is missing.
    await withTempDir(async (tmpDir) => {
      const evidenceBaseDir = path.join(tmpDir, "runs");
      const designerProfile = makeDesignerProfile({ strictModelVerification: false });
      const designerEnv = { SOLOFORGE_CODEX_DESIGNER_KEY: "sk-synthetic-designer-p1-turn-key" };
      const runMode = async (mode: string): Promise<DesignReport> =>
        runDesignAnalysisForTest(
          {
            designerProfile,
            evidenceBaseDir,
            designerEnvSource: designerEnv,
            explicitRealExecutionAuthorized: true,
          },
          {
            adapterHooks: {
              fakeCliInvocation: fakeCodexInvocation({ FAKE_CODEX_MODE: mode }),
            },
          },
        );

      const staleTurn1Blocked = await runMode("turn2_empty_after_turn1_answer");
      assert.equal(staleTurn1Blocked.status, "failed");
      assert.equal(staleTurn1Blocked.designReadiness, "not_ready");
      assert.equal(staleTurn1Blocked.failureCode, "invalid_design_output");
      assert.equal(staleTurn1Blocked.design, null);

      const commentaryBlocked = await runMode("commentary_only_exit_zero");
      assert.equal(commentaryBlocked.status, "failed");
      assert.equal(commentaryBlocked.designReadiness, "not_ready");
      assert.equal(commentaryBlocked.failureCode, "invalid_design_output");
      assert.equal(commentaryBlocked.design, null);

      const postCompletionBlocked = await runMode("post_completion_answer_exit_zero");
      assert.equal(postCompletionBlocked.status, "failed");
      assert.equal(postCompletionBlocked.designReadiness, "not_ready");
      assert.equal(postCompletionBlocked.failureCode, "invalid_design_output");
      assert.equal(postCompletionBlocked.design, null);

      const unclosedTurn2Blocked = await runMode("turn2_unclosed_after_turn1_answer");
      assert.equal(unclosedTurn2Blocked.status, "failed");
      assert.equal(unclosedTurn2Blocked.designReadiness, "not_ready");
      assert.equal(unclosedTurn2Blocked.failureCode, "cli_error_event");
      assert.equal(unclosedTurn2Blocked.design, null);
    });
  });

  it("P2-1 Follow-up Regression: tightens Codex transport recovery allowlist and keeps terminal, auth, invalid-counter, or contradictory fallback errors fatal", async () => {
    // 1. Explicitly supported recoverable notices remain recoverable_transport.
    assert.equal(
      classifyCodexErrorEvent(
        "Reconnecting... 2/5 (stream disconnected before completion: Connection reset by peer (os error 54))",
      ),
      "recoverable_transport",
    );
    assert.equal(
      classifyCodexErrorEvent("Reconnecting... 5/5 (stream disconnected before completion)"),
      "recoverable_transport",
    );
    assert.equal(
      classifyCodexErrorEvent(
        "Falling back from WebSockets to HTTPS transport. stream disconnected before completion: Connection reset by peer (os error 54)",
        "warning",
      ),
      "recoverable_transport",
    );
    assert.equal(
      classifyCodexErrorEvent("Falling back from WebSockets to HTTPS transport.", "warning"),
      "recoverable_transport",
    );

    // 2. Terminal, auth, fallback-failure, mixed business/unknown, contradictory, multiline, and invalid-counter messages MUST stay fatal.
    const mustBeFatal: ReadonlyArray<readonly [string, string | null | undefined]> = [
      ["Falling back from WebSockets to HTTPS transport failed: 401 Unauthorized", "warning"],
      ["Falling back from WebSockets to HTTPS transport failed: Connection reset by peer", "warning"],
      ["Falling back from WebSockets to HTTPS transport. Authentication rejected", "warning"],
      ["Falling back from WebSockets to HTTPS transport. stream disconnected before completion; 403 forbidden", "warning"],
      ["Falling back from WebSockets to HTTPS transport. stream disconnected before completion (invalid_api_key)", "warning"],
      ["Falling back from WebSockets to HTTPS transport. stream disconnected before completion: context_length_exceeded", "warning"],
      ["Falling back from WebSockets to HTTPS transport. stream disconnected before completion: invalid_request_error", "warning"],
      ["Falling back from WebSockets to HTTPS transport. stream disconnected before completion: unknown_upstream_error", "warning"],
      ["Falling back from WebSockets to HTTPS transport. Connection reset by peer: extra_unrecognized_clause", "warning"],
      ["Falling back from WebSockets to HTTPS transport. Upstream quota exceeded", "warning"],
      ["Falling back from WebSockets to HTTPS transport. Unexpected unrecognized upstream error", "warning"],
      ["Falling back from WebSockets to HTTPS transport.\nFatal error: unauthorized", "warning"],
      ["Reconnecting... 0/5 (stream disconnected before completion)", undefined],
      ["Reconnecting... 6/5 (stream disconnected before completion)", undefined],
      ["Reconnecting... 2/5 (stream disconnected before completion: context_length_exceeded)", undefined],
      ["Reconnecting... 2/5 (stream disconnected before completion: invalid_request_error)", undefined],
      ["Reconnecting... 2/5 (stream disconnected before completion: unknown_upstream_error)", undefined],
      ["Reconnecting... 2/5 (stream disconnected before completion: Connection reset by peer; context_length_exceeded)", undefined],
      ["Reconnecting... 2/5 (stream disconnected before completion (context_length_exceeded))", undefined],
      ["Reconnecting... 2/5 (Connection reset by peer (os error 13))", undefined],
      ["Reconnecting... 1/5 (late disconnect)", undefined],
      ["Reconnecting... 2/5 (stream disconnected before completion:)", undefined],
      ["Reconnecting... 2/5 (stream disconnected before completion: Connection reset by peer: broken pipe: extra)", undefined],
      ["Reconnecting... 2/5 (401 Unauthorized)", undefined],
      ["Reconnecting... 2/5 (permission_denied)", undefined],
      ["Reconnecting... 2/5 (insufficient_quota)", undefined],
      ["Reconnecting... 2/5 (unrecognized error)", undefined],
      ["Reconnecting... 2/5 ()", undefined],
    ];
    for (const [msg, sev] of mustBeFatal) {
      assert.equal(
        classifyCodexErrorEvent(msg, sev),
        "fatal",
        `Expected fatal classification for: ${JSON.stringify(msg)} (severity=${String(sev)})`,
      );
    }

    // 3. Unit-level parseCodexJsonlOutput checks: mixed transport + business/unknown errors stay fatal even before turn.completed.
    for (const mixedError of [
      "Reconnecting... 2/5 (stream disconnected before completion: context_length_exceeded)",
      "Reconnecting... 2/5 (stream disconnected before completion: invalid_request_error)",
      "Falling back from WebSockets to HTTPS transport. stream disconnected before completion: context_length_exceeded",
      "Falling back from WebSockets to HTTPS transport. stream disconnected before completion: invalid_request_error",
    ]) {
      const parsedMixed = parseCodexJsonlOutput(
        [
          JSON.stringify({ type: "turn.started" }),
          JSON.stringify({ type: "error", message: mixedError }),
          JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "ok", phase: "final_answer" } }),
          JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }),
        ].join("\n"),
        1,
        null,
        "real_cli",
      );
      assert.ok(parsedMixed !== null);
      assert.equal(parsedMixed.isError, true, `Expected isError=true for ${mixedError}`);
      assert.equal(parsedMixed.fatalErrors.length, 1, `Expected 1 fatalError for ${mixedError}`);
      assert.equal(parsedMixed.warnings.length, 0, `Expected 0 warnings for ${mixedError}`);
    }

    // 4. End-to-end Designer fails with cli_error_event when fallback warning embeds a terminal auth error
    //    or when reconnect notice mixes a transport disconnect phrase with a business error.
    await withTempDir(async (tmpDir) => {
      const evidenceBaseDir = path.join(tmpDir, "runs");
      const report = await runDesignAnalysisForTest(
        {
          designerProfile: makeDesignerProfile({ strictModelVerification: false }),
          evidenceBaseDir,
          designerEnvSource: { SOLOFORGE_CODEX_DESIGNER_KEY: "sk-synthetic-designer-p2-1-key" },
          explicitRealExecutionAuthorized: true,
        },
        {
          adapterHooks: {
            fakeCliInvocation: fakeCodexInvocation({ FAKE_CODEX_MODE: "fallback_terminal_error_exit_zero" }),
          },
        },
      );
      assert.equal(report.status, "failed");
      assert.equal(report.designReadiness, "not_ready");
      assert.equal(report.designerExecution?.exitCode, 0);
      assert.equal(report.failureCode, "cli_error_event");
      assert.match(report.sanitizedError ?? "", /401 Unauthorized/i);

      const mixedBusinessReport = await runDesignAnalysisForTest(
        {
          designerProfile: makeDesignerProfile({ strictModelVerification: false }),
          evidenceBaseDir,
          designerEnvSource: { SOLOFORGE_CODEX_DESIGNER_KEY: "sk-synthetic-designer-p2-1-mixed-key" },
          explicitRealExecutionAuthorized: true,
        },
        {
          adapterHooks: {
            fakeCliInvocation: fakeCodexInvocation({ FAKE_CODEX_MODE: "reconnect_mixed_business_error_exit_zero" }),
          },
        },
      );
      assert.equal(mixedBusinessReport.status, "failed");
      assert.equal(mixedBusinessReport.designReadiness, "not_ready");
      assert.equal(mixedBusinessReport.designerExecution?.exitCode, 0);
      assert.equal(mixedBusinessReport.failureCode, "cli_error_event");
      assert.equal(mixedBusinessReport.warnings?.length ?? 0, 0);
      assert.match(mixedBusinessReport.sanitizedError ?? "", /context_length_exceeded/i);
    });
  });

  it("P2-2 Follow-up Regression: enforces multi-turn Codex token accounting completeness without double-counting cache or altering Claude additive semantics", async () => {
    // 1. Multi-turn where Turn 1 has full usage and Turn 2 completely omits usage -> totals MUST be null (unknown).
    const turn2MissingUsage = parseCodexJsonlOutput(
      [
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "t1", phase: "final_answer" } }),
        JSON.stringify({
          type: "turn.completed",
          usage: { input_tokens: 1000, cached_input_tokens: 200, cache_write_input_tokens: 50, output_tokens: 100 },
        }),
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "t2", phase: "final_answer" } }),
        JSON.stringify({ type: "turn.completed" }),
      ].join("\n"),
      1,
      null,
      "real_cli",
    );
    assert.ok(turn2MissingUsage !== null);
    assert.equal(turn2MissingUsage.isError, false);
    assert.equal(turn2MissingUsage.textResponse, "t2");
    assert.equal(turn2MissingUsage.usage.conversationTurns, 2);
    assert.equal(turn2MissingUsage.usage.inputTokens, null);
    assert.equal(turn2MissingUsage.usage.outputTokens, null);
    assert.equal(turn2MissingUsage.usage.cacheReadInputTokens, null);
    assert.equal(turn2MissingUsage.usage.cacheCreationInputTokens, null);
    assert.equal(turn2MissingUsage.usage.totalTokens, null);
    assert.equal(turn2MissingUsage.usage.source, "unknown");

    // 2. Reverse order: Turn 1 omits usage and Turn 2 has full usage -> still MUST NOT report Turn 2 as full total.
    const turn1MissingUsage = parseCodexJsonlOutput(
      [
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({ type: "turn.completed" }),
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "t2", phase: "final_answer" } }),
        JSON.stringify({
          type: "turn.completed",
          usage: { input_tokens: 400, output_tokens: 60 },
        }),
      ].join("\n"),
      1,
      null,
      "real_cli",
    );
    assert.ok(turn1MissingUsage !== null);
    assert.equal(turn1MissingUsage.usage.inputTokens, null);
    assert.equal(turn1MissingUsage.usage.outputTokens, null);
    assert.equal(turn1MissingUsage.usage.totalTokens, null);
    assert.equal(turn1MissingUsage.usage.source, "unknown");

    // 3. Multi-turn where middle turn has usage: null -> incomplete totals remain null.
    const middleNullUsage = parseCodexJsonlOutput(
      [
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({ type: "turn.completed", usage: { input_tokens: 200, output_tokens: 30 } }),
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({ type: "turn.completed", usage: null }),
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "t3", phase: "final_answer" } }),
        JSON.stringify({ type: "turn.completed", usage: { input_tokens: 300, output_tokens: 40 } }),
      ].join("\n"),
      1,
      null,
      "real_cli",
    );
    assert.ok(middleNullUsage !== null);
    assert.equal(middleNullUsage.usage.totalTokens, null);
    assert.equal(middleNullUsage.usage.inputTokens, null);
    assert.equal(middleNullUsage.usage.outputTokens, null);
    assert.equal(middleNullUsage.usage.source, "unknown");

    // 4. Multi-turn where ALL turns report full usage -> accurate sum without cache double-counting.
    const allTurnsComplete = parseCodexJsonlOutput(
      [
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({
          type: "turn.completed",
          usage: { input_tokens: 1000, cached_input_tokens: 200, cache_write_input_tokens: 50, output_tokens: 100 },
        }),
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "t2", phase: "final_answer" } }),
        JSON.stringify({
          type: "turn.completed",
          usage: { input_tokens: 1500, cached_input_tokens: 400, cache_write_input_tokens: 0, output_tokens: 250 },
        }),
      ].join("\n"),
      1,
      null,
      "real_cli",
    );
    assert.ok(allTurnsComplete !== null);
    assert.equal(allTurnsComplete.usage.inputTokens, 2500);
    assert.equal(allTurnsComplete.usage.outputTokens, 350);
    assert.equal(allTurnsComplete.usage.cacheReadInputTokens, 600);
    assert.equal(allTurnsComplete.usage.cacheCreationInputTokens, 50);
    assert.equal(allTurnsComplete.usage.totalTokens, 2850);
    assert.equal(allTurnsComplete.usage.source, "cli_reported");

    // 5. Multi-turn where core tokens exist on all turns but Turn 2 omits optional cache fields -> known core vs unknown cache.
    const partialCacheAcrossTurns = parseCodexJsonlOutput(
      [
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({
          type: "turn.completed",
          usage: { input_tokens: 1000, cached_input_tokens: 200, cache_write_input_tokens: 0, output_tokens: 100 },
        }),
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "t2", phase: "final_answer" } }),
        JSON.stringify({ type: "turn.completed", usage: { input_tokens: 500, output_tokens: 50 } }),
      ].join("\n"),
      1,
      null,
      "real_cli",
    );
    assert.ok(partialCacheAcrossTurns !== null);
    assert.equal(partialCacheAcrossTurns.usage.inputTokens, 1500);
    assert.equal(partialCacheAcrossTurns.usage.outputTokens, 150);
    assert.equal(partialCacheAcrossTurns.usage.totalTokens, 1650);
    assert.equal(partialCacheAcrossTurns.usage.cacheReadInputTokens, null);
    assert.equal(partialCacheAcrossTurns.usage.cacheCreationInputTokens, null);
    assert.equal(partialCacheAcrossTurns.usage.source, "cli_reported");

    // 6. End-to-end Designer report with missing Turn 2 usage keeps usage unknown and passes DesignReport schema validation.
    await withTempDir(async (tmpDir) => {
      const evidenceBaseDir = path.join(tmpDir, "runs");
      const report = await runDesignAnalysisForTest(
        {
          designerProfile: makeDesignerProfile({ strictModelVerification: false }),
          evidenceBaseDir,
          designerEnvSource: { SOLOFORGE_CODEX_DESIGNER_KEY: "sk-synthetic-designer-p2-2-key" },
          explicitRealExecutionAuthorized: true,
        },
        {
          adapterHooks: {
            fakeCliInvocation: fakeCodexInvocation({ FAKE_CODEX_MODE: "multi_turn_missing_usage_exit_zero" }),
          },
        },
      );
      assert.equal(report.status, "passed");
      assert.equal(report.designReadiness, "ready");
      assert.equal(isDesignReport(report), true);
      assert.equal(report.designer.usage.conversationTurns, 2);
      assert.equal(report.designer.usage.inputTokens, null);
      assert.equal(report.designer.usage.outputTokens, null);
      assert.equal(report.designer.usage.totalTokens, null);
      assert.equal(report.designer.usage.source, "unknown");
    });

    // 7. Claude Code additive token semantics remain unchanged.
    const claudeAdditive = parseClaudeCodeJsonOutput(
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "ok",
        usage: {
          input_tokens: 500,
          output_tokens: 120,
          cache_read_input_tokens: 80,
          cache_creation_input_tokens: 20,
        },
      }),
      1,
      null,
      "real_cli",
    );
    assert.ok(claudeAdditive !== null);
    assert.equal(claudeAdditive.usage.totalTokens, 720);
  });
});
