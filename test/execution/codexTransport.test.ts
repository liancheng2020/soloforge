import { withTempDir } from "../helpers/tempDir.js";
import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { parseClaudeCodeJsonOutput } from "../../src/adapters/claudeCodeAdapter.js";
import { classifyCodexErrorEvent, parseCodexJsonlOutput } from "../../src/adapters/codexCliAdapter.js";
import { readCollabReport, runMultiRoleCollabForTest } from "../../src/orchestration/collabRunner.js";
import { readDesignReport, runDesignAnalysisForTest } from "../../src/roles/designRunner.js";
import { type ExecutionProfile } from "../../src/config/executionConfig.js";
import { isCollabReport, isDesignReport, type DesignReport } from "../../src/types.js";

import {
  makeDesignerProfile, makeDeveloperProfile, makeReviewerProfile, fakeCodexInvocation,
  fakeClaudeInvocation,
} from "../helpers/collabFixture.js";

describe("V01-C2 Multi-Role Collaboration, Shared Acceptance Basis & Independence", () => {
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
