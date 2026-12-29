import { withTempDir } from "../helpers/tempDir.js";
import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { ClaudeCodeAdapter } from "../../src/adapters/claudeCodeAdapter.js";
import { CodexCliAdapter } from "../../src/adapters/codexCliAdapter.js";
import { readDesignReport, runDesignAnalysis, runDesignAnalysisForTest } from "../../src/roles/designRunner.js";
import {
  loadExecutionProfileFromFile, validateExecutionProfile, type ExecutionProfile,
} from "../../src/config/executionConfig.js";
import { MockAdapter } from "../../src/adapters/mockAdapter.js";
import { runIndependentReviewForTest } from "../../src/roles/reviewRunner.js";
import { runAgentTaskForTest, runOfflineTask } from "../../src/orchestration/runner.js";
import { isDesignReport } from "../../src/types.js";

import { runCliCommand } from "../helpers/cli.js";
import {
  FAKE_CLAUDE_SCRIPT, FAKE_CODEX_SCRIPT, CODEX_DESIGNER_EXAMPLE_CONFIG, DESIGN_EXAMPLE_REPORT,
  makeFakeClaudeDeveloperProfile, makeFakeCodexReviewerProfile,
} from "../helpers/reviewFixture.js";

describe("V01-C1 Codex CLI Adapter, Read-Only Review & Cross-Model Independence", () => {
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
});
