import { withTempDir } from "../helpers/tempDir.js";
import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { evaluateModelVerification } from "../../src/adapters/adapterCommon.js";
import { classifyCodexErrorEvent, parseCodexJsonlOutput } from "../../src/adapters/codexCliAdapter.js";
import { loadExecutionProfileFromFile, type ExecutionProfile } from "../../src/config/executionConfig.js";
import { resolveEvidencePath } from "../../src/security/redaction.js";
import { readCrossReviewReport, runIndependentReviewForTest } from "../../src/roles/reviewRunner.js";
import { runAgentTaskForTest } from "../../src/orchestration/runner.js";
import { isCrossReviewReport } from "../../src/types.js";

import { runCliCommand } from "../helpers/cli.js";
import {
  FAKE_CLAUDE_SCRIPT, CODEX_REVIEWER_DEEPSEEK_CONFIG, makeDeveloperProfile, makeReviewerProfile,
  fakeCodexInvocation,
} from "../helpers/collabFixture.js";

describe("V01-C2 Multi-Role Collaboration, Shared Acceptance Basis & Independence", () => {
  it("Codex Reviewer P1-1 Regression: strictly classifies local model metadata fallback warnings as recoverable without generalizing error events or fabricating returnedModel", () => {
    // 1. Exact local model metadata fallback notice with severity="warning" is recoverable across arbitrary model slugs (no vendor hardcoding).
    for (const slug of ["deepseek-flash", "qwen-3-coder", "acme/custom-model:v2.1", "custom_model@2026"]) {
      const notice = `Model metadata for \`${slug}\` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.`;
      assert.equal(
        classifyCodexErrorEvent(notice, "warning"),
        "recoverable_model_metadata_fallback",
        `Expected recoverable_model_metadata_fallback for slug ${slug}`,
      );
      assert.equal(
        classifyCodexErrorEvent(notice, "WARNING"),
        "recoverable_model_metadata_fallback",
      );
    }

    // 2. Missing/non-warning severity, API 404 model errors, truncated/appended clauses, empty/whitespace slugs, and multiline injections MUST stay fatal.
    const baseNotice =
      "Model metadata for `deepseek-flash` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.";
    const mustBeFatal: ReadonlyArray<readonly [string, string | null | undefined]> = [
      [baseNotice, undefined],
      [baseNotice, null],
      [baseNotice, ""],
      [baseNotice, "error"],
      [baseNotice, "fatal"],
      [baseNotice, "info"],
      ["Model `deepseek-flash` not found.", "warning"],
      ["model_not_found: deepseek-flash", "warning"],
      ["Model metadata for `deepseek-flash` not found.", "warning"],
      [`${baseNotice} 401 Unauthorized`, "warning"],
      [`${baseNotice} Extra unexpected clause.`, "warning"],
      ["Model metadata for `` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.", "warning"],
      ["Model metadata for `bad slug` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.", "warning"],
      ["Model metadata for `401` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.", "warning"],
      [`${baseNotice}\n401 Unauthorized`, "warning"],
    ];
    for (const [msg, sev] of mustBeFatal) {
      assert.equal(
        classifyCodexErrorEvent(msg, sev),
        "fatal",
        `Expected fatal classification for ${JSON.stringify(msg)} (severity=${String(sev)})`,
      );
    }

    // 3. Top-level type="error" event carrying the metadata fallback text MUST remain fatal (only item.completed type="error" warning is recoverable).
    const topLevelMetadataError = parseCodexJsonlOutput(
      [
        JSON.stringify({ type: "thread.started", thread_id: "t-top-err" }),
        JSON.stringify({ type: "error", message: baseNotice, severity: "warning" }),
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({ type: "item.completed", item: { id: "item_1", type: "agent_message", text: "ok", phase: "final_answer" } }),
        JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, output_tokens: 20 } }),
      ].join("\n"),
      1,
      null,
      "real_cli",
    );
    assert.ok(topLevelMetadataError !== null);
    assert.equal(topLevelMetadataError.isError, true);
    assert.equal(topLevelMetadataError.fatalErrors.length, 1);
    assert.equal(topLevelMetadataError.warnings.length, 0);

    // 4. Trailing metadata fallback warning AFTER turn.completed is NOT recovered.
    const trailingMetadataWarning = parseCodexJsonlOutput(
      [
        JSON.stringify({ type: "thread.started", thread_id: "t-trail" }),
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({ type: "item.completed", item: { id: "item_1", type: "agent_message", text: "ok", phase: "final_answer" } }),
        JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, output_tokens: 20 } }),
        JSON.stringify({ type: "item.completed", item: { id: "item_2", type: "error", message: baseNotice, severity: "warning" } }),
      ].join("\n"),
      1,
      null,
      "real_cli",
    );
    assert.ok(trailingMetadataWarning !== null);
    assert.equal(trailingMetadataWarning.isError, true);
    assert.equal(trailingMetadataWarning.warnings.length, 1);

    // 5. Sanitized historical sequence (metadata fallback warning + transport reconnect warning BEFORE turn.completed)
    //    recovers cleanly, preserves both warnings, and NEVER extracts the slug as returnedModel.
    const combinedRecovered = parseCodexJsonlOutput(
      [
        JSON.stringify({ type: "thread.started", thread_id: "t-combo" }),
        JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "error", message: baseNotice, severity: "warning" } }),
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({ type: "error", message: "Reconnecting... 1/5 (stream disconnected before completion: Connection reset by peer (os error 54))" }),
        JSON.stringify({ type: "item.completed", item: { id: "item_1", type: "agent_message", text: "{\"verdict\":\"approve\"}", phase: "final_answer" } }),
        JSON.stringify({ type: "turn.completed", usage: { input_tokens: 28688, cached_input_tokens: 19456, cache_write_input_tokens: 0, output_tokens: 2612, reasoning_output_tokens: 841 } }),
      ].join("\n"),
      1,
      null,
      "real_cli",
    );
    assert.ok(combinedRecovered !== null);
    assert.equal(combinedRecovered.isError, false);
    assert.equal(combinedRecovered.fatalErrors.length, 0);
    assert.equal(combinedRecovered.warnings.length, 2);
    assert.equal(combinedRecovered.warnings[0], baseNotice);
    assert.equal(combinedRecovered.returnedModel, null);
    assert.equal(combinedRecovered.usage.inputTokens, 28688);
    assert.equal(combinedRecovered.usage.cacheReadInputTokens, 19456);
    assert.equal(combinedRecovered.usage.outputTokens, 2612);
    assert.equal(combinedRecovered.usage.totalTokens, 31300);
  });

  it("Codex Reviewer P1-1 & P1-2 E2E: recovers from model metadata fallback warning with warning evidence while enforcing strict verification, independence boundaries, and fatal failure guards", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceBaseDir = path.join(tmpDir, "runs");
      const devEnv: NodeJS.ProcessEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_DEV_SECRET: "sk-synthetic-dev-codex-compat-0001",
      };
      const devReport = await runAgentTaskForTest(
        {
          profile: makeDeveloperProfile({ strictModelVerification: false }),
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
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
      assert.equal(devReport.status, "passed");
      const devReportPath = resolveEvidencePath(evidenceBaseDir, devReport.evidence.reportPath);

      const baseDeepSeekProfile = await loadExecutionProfileFromFile(CODEX_REVIEWER_DEEPSEEK_CONFIG);
      const deepSeekSecret = "sk-synthetic-custom-provider-secret-991122";
      const reviewerEnv: NodeJS.ProcessEnv = {
        PATH: process.env["PATH"] ?? "",
        DEEPSEEK_API_KEY: deepSeekSecret,
      };
      const makeCustomProviderReviewer = (overrides?: {
        readonly requestedModel?: string;
        readonly expectedModelFamily?: string | null;
        readonly strictModelVerification?: boolean;
      }): ExecutionProfile => ({
        ...baseDeepSeekProfile,
        model: {
          ...baseDeepSeekProfile.model,
          requestedModel: overrides?.requestedModel ?? baseDeepSeekProfile.model.requestedModel,
          expectedModelFamily:
            overrides?.expectedModelFamily !== undefined
              ? overrides.expectedModelFamily
              : baseDeepSeekProfile.model.expectedModelFamily,
          strictModelVerification: overrides?.strictModelVerification ?? false,
        },
        policy: {
          ...baseDeepSeekProfile.policy,
          allowRealExecution: true,
          allowSendRepoContent: true,
          timeoutMs: 15_000,
        },
      });

      // 1. Sanitized historical replay (independent_session + explicit strictModelVerification=false)
      //    with non-hardcoded custom slug -> passes, preserves warning, keeps returnedModel=null.
      const genericPassed = await runIndependentReviewForTest(
        {
          developerReportPath: devReportPath,
          reviewerProfile: makeCustomProviderReviewer({
            requestedModel: "acme-thirdparty-flash",
            expectedModelFamily: null,
            strictModelVerification: false,
          }),
          independencePolicy: "independent_session",
          reviewerEnvSource: reviewerEnv,
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
        },
        {
          adapterHooks: {
            fakeCliInvocation: fakeCodexInvocation({ FAKE_CODEX_MODE: "review_model_metadata_fallback_approve" }),
          },
        },
      );
      assert.equal(genericPassed.status, "passed");
      assert.equal(genericPassed.failureCode, null);
      assert.equal(genericPassed.deliveryEligible, true);
      assert.equal(genericPassed.review?.verdict, "approve");
      assert.equal(genericPassed.reviewer.model.requestedModel, "acme-thirdparty-flash");
      assert.equal(genericPassed.reviewer.model.returnedModel, null);
      assert.equal(genericPassed.reviewer.model.verificationStatus, "unverified_missing_model");
      assert.equal(genericPassed.independence.effectiveLevel, "independent_session_only");
      assert.deepEqual(genericPassed.warnings, [
        "Model metadata for `acme-thirdparty-flash` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.",
      ]);
      assert.equal(isCrossReviewReport(genericPassed), true);
      const reloadedGeneric = await readCrossReviewReport(genericPassed.reviewId, evidenceBaseDir);
      assert.equal(isCrossReviewReport(reloadedGeneric), true);
      assert.deepEqual(reloadedGeneric.warnings, genericPassed.warnings);

      const cliSummary = await runCliCommand([
        "report",
        genericPassed.reviewId,
        "--evidence-dir",
        evidenceBaseDir,
      ]);
      assert.equal(cliSummary.exitCode, 0);
      assert.match(cliSummary.stdout, /Warnings:\s+Model metadata for `acme-thirdparty-flash` not found\./);

      // 2. P1-2 Boundary: strictModelVerification=true MUST still block (never copy requestedModel -> returnedModel).
      const strictBlocked = await runIndependentReviewForTest(
        {
          developerReportPath: devReportPath,
          reviewerProfile: makeCustomProviderReviewer({
            requestedModel: "deepseek-flash",
            expectedModelFamily: "deepseek",
            strictModelVerification: true,
          }),
          independencePolicy: "independent_session",
          reviewerEnvSource: reviewerEnv,
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
        },
        {
          adapterHooks: {
            fakeCliInvocation: fakeCodexInvocation({ FAKE_CODEX_MODE: "review_model_metadata_fallback_approve" }),
          },
        },
      );
      assert.equal(strictBlocked.status, "blocked");
      assert.equal(strictBlocked.failureCode, "model_unverified");
      assert.equal(strictBlocked.deliveryEligible, false);
      assert.equal(strictBlocked.reviewer.model.returnedModel, null);
      assert.equal(strictBlocked.reviewer.model.verificationStatus, "unverified_missing_model");
      assert.equal(strictBlocked.warnings?.length, 1);
      assert.equal(isCrossReviewReport(strictBlocked), true);

      // 3. P1-2 Boundary: strict_cross_model MUST still block without auto-downgrading.
      const strictCrossBlocked = await runIndependentReviewForTest(
        {
          developerReportPath: devReportPath,
          reviewerProfile: makeCustomProviderReviewer({
            requestedModel: "deepseek-flash",
            expectedModelFamily: "deepseek",
            strictModelVerification: false,
          }),
          independencePolicy: "strict_cross_model",
          reviewerEnvSource: reviewerEnv,
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
        },
        {
          adapterHooks: {
            fakeCliInvocation: fakeCodexInvocation({ FAKE_CODEX_MODE: "review_model_metadata_fallback_approve" }),
          },
        },
      );
      assert.equal(strictCrossBlocked.status, "blocked");
      assert.equal(strictCrossBlocked.failureCode, "cross_model_unverified");
      assert.equal(strictCrossBlocked.deliveryEligible, false);
      assert.equal(strictCrossBlocked.independence.autoDowngraded, false);
      assert.equal(strictCrossBlocked.reviewer.model.returnedModel, null);
      assert.equal(strictCrossBlocked.warnings?.length, 1);
      assert.equal(isCrossReviewReport(strictCrossBlocked), true);

      // 4. Failure guard: metadata fallback warning + real 401 API error (even exit 0) MUST fail with cli_error_event.
      const apiErrReview = await runIndependentReviewForTest(
        {
          developerReportPath: devReportPath,
          reviewerProfile: makeCustomProviderReviewer({ strictModelVerification: false }),
          independencePolicy: "independent_session",
          reviewerEnvSource: reviewerEnv,
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
        },
        {
          adapterHooks: {
            fakeCliInvocation: fakeCodexInvocation({
              FAKE_CODEX_MODE: "review_model_metadata_fallback_then_api_error_exit_zero",
            }),
          },
        },
      );
      assert.equal(apiErrReview.status, "failed");
      assert.equal(apiErrReview.failureCode, "cli_error_event");
      assert.equal(apiErrReview.deliveryEligible, false);
      assert.match(apiErrReview.sanitizedError ?? "", /401 Unauthorized: invalid_api_key/);
      assert.equal(apiErrReview.warnings?.length, 1);
      assert.equal(isCrossReviewReport(apiErrReview), true);

      // 5. Failure guard: metadata fallback warning + incomplete stream (missing turn.completed) MUST fail.
      const incompleteReview = await runIndependentReviewForTest(
        {
          developerReportPath: devReportPath,
          reviewerProfile: makeCustomProviderReviewer({ strictModelVerification: false }),
          independencePolicy: "independent_session",
          reviewerEnvSource: reviewerEnv,
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
        },
        {
          adapterHooks: {
            fakeCliInvocation: fakeCodexInvocation({
              FAKE_CODEX_MODE: "review_model_metadata_fallback_incomplete_stream_exit_zero",
            }),
          },
        },
      );
      assert.equal(incompleteReview.status, "failed");
      assert.equal(incompleteReview.failureCode, "cli_error_event");
      assert.equal(incompleteReview.deliveryEligible, false);
      assert.equal(incompleteReview.warnings?.length, 1);
      assert.equal(isCrossReviewReport(incompleteReview), true);

      // 6. Failure guard: metadata fallback warning + non-zero exit MUST fail as non_zero_exit and redact stderr secret.
      const nonZeroReview = await runIndependentReviewForTest(
        {
          developerReportPath: devReportPath,
          reviewerProfile: makeCustomProviderReviewer({ strictModelVerification: false }),
          independencePolicy: "independent_session",
          reviewerEnvSource: reviewerEnv,
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
        },
        {
          adapterHooks: {
            fakeCliInvocation: fakeCodexInvocation({
              FAKE_CODEX_MODE: "review_model_metadata_fallback_nonzero_exit",
            }),
          },
        },
      );
      assert.equal(nonZeroReview.status, "failed");
      assert.equal(nonZeroReview.failureCode, "non_zero_exit");
      assert.equal(nonZeroReview.deliveryEligible, false);
      assert.match(nonZeroReview.sanitizedError ?? "", /Upstream connection terminated unexpectedly/);
      assert.equal(JSON.stringify(nonZeroReview).includes(deepSeekSecret), false);
      assert.equal(nonZeroReview.warnings?.length, 1);
      assert.equal(isCrossReviewReport(nonZeroReview), true);
    });
  });

  describe("Codex final response evidence", () => {
    const start = { type: "turn.started" };
    const end = { type: "turn.completed", usage: { input_tokens: 12, output_tokens: 3 } };
    const identity = {
      model: "model-a",
      upstream_attestation: { verified_upstream_model: "model-a", request_id: "request-a" },
    };
    const answer = (text: string, model?: string, phase: string | null = "final_answer") => ({
      type: "item.completed",
      item: { type: "agent_message", text, model, phase: phase ?? undefined },
    });
    const parse = (...events: readonly object[]) => {
      const parsed = parseCodexJsonlOutput(events.map((event) => JSON.stringify(event)).join("\n"), 1, null);
      assert.ok(parsed);
      return parsed;
    };
    const assertNoIdentity = (parsed: ReturnType<typeof parse>) => {
      assert.equal(parsed.returnedModel, null);
      assert.equal(parsed.returnedModelSource, "none");
      assert.equal(parsed.upstreamAttestation, null);
    };

    it("keeps usage across turns but never attributes the previous turn's identity to the last answer", () => {
      const first = [start, answer("first"), { ...end, ...identity }];
      const parsed = parse(...first, start, answer("last"), end);
      assert.equal(parsed.isError, false);
      assert.equal(parsed.textResponse, "last");
      assert.equal(parsed.usage.totalTokens, 30);
      assertNoIdentity(parsed);
      const replaced = parse(...first, start, answer("last", "model-b"), end);
      assert.equal(replaced.returnedModel, "model-b");
      assert.equal(replaced.upstreamAttestation, null);
      assertNoIdentity(parse(...first, start, answer("unfinished")));
    });

    it("selects text and model from the same final or legacy answer", () => {
      for (const phase of ["final_answer", null]) {
        const first = answer("first", "model-a", phase);
        const last = answer("last", undefined, phase);
        const parsed = parse(start, first, last, end);
        assert.equal(parsed.textResponse, "last");
        assertNoIdentity(parsed);
        assertNoIdentity(parse(start, first, { type: "response.completed", ...identity }, last, end));
      }
    });

    it("replaces response evidence as a unit, including missing model and attestation fields", () => {
      const first = { type: "response.completed", ...identity };
      const last = { type: "response.completed", response: { status: "completed" } };
      const parsed = parse(start, first, last, answer("last"), end);
      assert.equal(parsed.textResponse, "last");
      assertNoIdentity(parsed);
      const replaced = parse(start, first, { ...last, response_model: "model-b" }, answer("last"), end);
      assert.equal(replaced.returnedModel, "model-b");
      assert.equal(replaced.returnedModelSource, "response.completed");
      assert.equal(replaced.upstreamAttestation, null);
    });

    it("keeps the latest response paired with its answer in either event order", () => {
      const first = { type: "response.completed", ...identity, usage: end.usage };
      const second = { type: "response.completed", model: "model-b" };
      for (const pair of [
        [first, answer("first"), second, answer("last")],
        [answer("first"), first, answer("last"), second],
      ]) {
        const parsed = parse(start, ...pair, { type: "turn.completed" });
        assert.equal(parsed.textResponse, "last");
        assert.equal(parsed.returnedModel, "model-b");
        assert.equal(parsed.upstreamAttestation, null);
        assert.equal(parsed.usage.totalTokens, 15);
      }
    });

    it("does not allow a later turn completion to hide a failed response or message", () => {
      const response = { status: "failed", error: { message: "upstream failed" } };
      for (const failure of [
        { type: "response.failed", response },
        { type: "response.incomplete" },
        { type: "item.completed", item: { ...answer("bad").item, response } },
      ]) {
        const parsed = parse(start, answer("first"), failure, { ...end, ...identity });
        assert.equal(parsed.isError, true);
        assert.equal(parsed.textResponseValid, false);
        assertNoIdentity(parsed);
      }
    });

    for (const type of ["turn.completed", "response.completed"]) {
      it(`rejects terminal errors nested in ${type} even with valid outer evidence`, () => {
        for (const response of [
          { status: "failed", error: { message: "upstream failed" } },
          { status: "incomplete" },
          { status: "cancelled" },
          { status: "completed", error: "upstream failed" },
          { is_error: true },
        ]) {
          const parsed = parse(
            start, answer("first"), { ...end, ...identity },
            start, answer("last", "model-a"), { type, ...identity, response },
            ...(type === "response.completed" ? [{ ...end, ...identity }] : []),
          );
          assert.equal(parsed.isError, true);
          assert.equal(parsed.textResponseValid, false);
          assertNoIdentity(parsed);
          if ("error" in response) assert.match(parsed.errors.join(" "), /upstream failed/);
        }
        const ok = parse(
          start, answer("last"), { type, ...identity, response: { status: "completed", error: null } },
          ...(type === "response.completed" ? [end] : []),
        );
        assert.equal(ok.isError, false);
        assert.equal(ok.returnedModel, "model-a");
      });
    }
  });

  it("P1 Rework Regression (Unit): isolates Codex model identity, upstream attestation, and usage from local diagnostic, error, reconnect, metadata fallback, init, tool, commentary, and post-completion events while preserving valid response evidence", () => {
    const fallbackWarning =
      "Model metadata for `acme-custom-flash` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.";
    const reconnectWarning =
      "Reconnecting... 1/5 (stream disconnected before completion: Connection reset by peer (os error 54))";

    // 1. Untrusted / diagnostic / metadata-fallback / init / tool / subagent / commentary events carrying model,
    //    response_model, upstream_attestation, and usage MUST NEVER produce returnedModel, attestation, or bogus tokens.
    const diagnosticOnlyModelStream = parseCodexJsonlOutput(
      [
        JSON.stringify({
          type: "thread.started",
          thread_id: "t-diag-iso",
          model: "acme-custom-flash",
          upstream_attestation: { verified_upstream_model: "acme-custom-flash", request_id: "req-thread" },
          usage: { input_tokens: 777, output_tokens: 77 },
        }),
        JSON.stringify({
          type: "session_meta",
          model: "acme-custom-flash",
          response_model: "acme-custom-flash",
        }),
        JSON.stringify({
          type: "item.completed",
          model: "acme-custom-flash",
          response_model: "acme-custom-flash",
          upstream_attestation: { verified_upstream_model: "acme-custom-flash", request_id: "req-fallback" },
          item: {
            id: "item_0",
            type: "error",
            message: fallbackWarning,
            severity: "warning",
            model: "acme-custom-flash",
            response_model: "acme-custom-flash",
          },
        }),
        JSON.stringify({
          type: "turn.started",
          model: "acme-custom-flash",
          response_model: "acme-custom-flash",
        }),
        JSON.stringify({
          type: "error",
          message: reconnectWarning,
          model: "acme-custom-flash",
          upstream_attestation: { verified_upstream_model: "acme-custom-flash", request_id: "req-reconnect" },
          usage: { input_tokens: 999, output_tokens: 99 },
        }),
        JSON.stringify({
          type: "item.completed",
          model: "acme-custom-flash",
          item: {
            id: "item_cmd",
            type: "command_execution",
            command: "cat src/tags.mjs",
            exit_code: 0,
            status: "completed",
            model: "acme-custom-flash",
          },
        }),
        JSON.stringify({
          type: "item.completed",
          item: { id: "item_sub", type: "sub_agent_activity", model: "gpt-5.3-codex" },
        }),
        JSON.stringify({
          type: "item.completed",
          item: {
            id: "item_commentary",
            type: "agent_message",
            text: "Reviewing files...",
            phase: "commentary",
            model: "acme-custom-flash",
            response_model: "acme-custom-flash",
          },
        }),
        JSON.stringify({
          type: "item.completed",
          // Outer item.completed envelope model MUST NOT be trusted when item itself has no model.
          model: "acme-custom-flash",
          item: {
            id: "item_final",
            type: "agent_message",
            text: "{\"verdict\":\"approve\"}",
            phase: "final_answer",
          },
        }),
        JSON.stringify({
          type: "turn.completed",
          usage: { input_tokens: 28688, cached_input_tokens: 19456, cache_write_input_tokens: 0, output_tokens: 2612 },
        }),
      ].join("\n"),
      1,
      null,
      "real_cli",
    );
    assert.ok(diagnosticOnlyModelStream !== null);
    assert.equal(diagnosticOnlyModelStream.isError, false);
    assert.equal(diagnosticOnlyModelStream.streamCompleted, true);
    assert.equal(diagnosticOnlyModelStream.warnings.length, 2);
    assert.equal(diagnosticOnlyModelStream.warnings[0], fallbackWarning);
    assert.equal(diagnosticOnlyModelStream.warnings[1], reconnectWarning);
    assert.equal(diagnosticOnlyModelStream.returnedModel, null);
    assert.equal(diagnosticOnlyModelStream.returnedModelSource, "none");
    assert.equal(diagnosticOnlyModelStream.upstreamAttestation, null);
    assert.equal(diagnosticOnlyModelStream.usage.inputTokens, 28688);
    assert.equal(diagnosticOnlyModelStream.usage.outputTokens, 2612);
    assert.equal(diagnosticOnlyModelStream.usage.totalTokens, 31300);

    const missingModelEval = evaluateModelVerification(
      makeReviewerProfile({ requestedModel: "acme-custom-flash", expectedModelFamily: null, strictModelVerification: true }),
      diagnosticOnlyModelStream.returnedModel,
      diagnosticOnlyModelStream.upstreamAttestation,
      "real_cli",
    );
    assert.equal(missingModelEval.verificationStatus, "unverified_missing_model");
    assert.equal(missingModelEval.returnedModel, null);
    assert.equal(missingModelEval.verifiedUpstreamModel, null);

    // 2. Valid response evidence MUST be retained and NEVER overwritten by preceding or trailing
    //    local diagnostic, metadata fallback, sub-agent, or post-completion orphan events.
    const preservedValidResponse = parseCodexJsonlOutput(
      [
        JSON.stringify({ type: "thread.started", thread_id: "t-preserve", model: "init-configured-model" }),
        JSON.stringify({
          type: "item.completed",
          model: "pre-diag-model",
          upstream_attestation: { verified_upstream_model: "pre-fake-upstream", request_id: "req-pre" },
          item: {
            id: "item_0",
            type: "error",
            message: fallbackWarning,
            severity: "warning",
            model: "pre-fallback-model",
          },
        }),
        JSON.stringify({ type: "turn.started", model: "turn-start-model" }),
        JSON.stringify({
          type: "item.completed",
          item: {
            id: "item_1",
            type: "agent_message",
            text: "{\"verdict\":\"approve\"}",
            phase: "final_answer",
            model: "gpt-5.3-codex",
          },
        }),
        JSON.stringify({
          type: "turn.completed",
          model: "gpt-5.3-codex",
          response_model: "gpt-5.3-codex-20260201",
          upstream_attestation: { verified_upstream_model: "gpt-5.3-codex-20260201", request_id: "req-valid-1" },
          usage: { input_tokens: 500, output_tokens: 120 },
        }),
        JSON.stringify({
          type: "diagnostic",
          model: "post-diag-spoof",
          response_model: "post-diag-spoof",
          upstream_attestation: { verified_upstream_model: "post-fake-upstream", request_id: "req-post" },
        }),
        JSON.stringify({
          type: "item.completed",
          item: { id: "item_late_sub", type: "sub_agent_activity", model: "post-subagent-spoof" },
        }),
        JSON.stringify({
          type: "item.completed",
          item: {
            id: "item_late_msg",
            type: "agent_message",
            text: "late orphan",
            phase: "final_answer",
            model: "post-orphan-spoof",
          },
        }),
      ].join("\n"),
      1,
      null,
      "real_cli",
    );
    assert.ok(preservedValidResponse !== null);
    assert.equal(preservedValidResponse.isError, false);
    assert.equal(preservedValidResponse.returnedModel, "gpt-5.3-codex-20260201");
    assert.equal(preservedValidResponse.returnedModelSource, "turn.completed");
    assert.deepEqual(preservedValidResponse.upstreamAttestation, {
      verifiedUpstreamModel: "gpt-5.3-codex-20260201",
      requestId: "req-valid-1",
    });

    // 3. Trusted source precedence: response.completed nested response.model and turn-bound final agent_message,
    //    without double-counting usage when both response.completed and turn.completed report usage.
    const fromResponseCompleted = parseCodexJsonlOutput(
      [
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({
          type: "item.completed",
          item: { id: "item_1", type: "agent_message", text: "ok", phase: "final_answer", model: "gpt-5.3-codex" },
        }),
        JSON.stringify({
          type: "response.completed",
          response: { status: "completed", model: "gpt-5.3-codex-20260301", usage: { input_tokens: 400, output_tokens: 80 } },
        }),
        JSON.stringify({
          type: "turn.completed",
          usage: { input_tokens: 400, output_tokens: 80 },
        }),
      ].join("\n"),
      1,
      null,
      "real_cli",
    );
    assert.ok(fromResponseCompleted !== null);
    assert.equal(fromResponseCompleted.isError, false);
    assert.equal(fromResponseCompleted.returnedModel, "gpt-5.3-codex-20260301");
    assert.equal(fromResponseCompleted.returnedModelSource, "response.completed");
    assert.equal(fromResponseCompleted.usage.inputTokens, 400);
    assert.equal(fromResponseCompleted.usage.outputTokens, 80);
    assert.equal(fromResponseCompleted.usage.totalTokens, 480);

    const fromFinalAgentMessage = parseCodexJsonlOutput(
      [
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({
          type: "item.completed",
          item: { id: "item_1", type: "agent_message", text: "ok", phase: "final_answer", model: "gpt-5.3-codex" },
        }),
        JSON.stringify({ type: "turn.completed", usage: { input_tokens: 200, output_tokens: 50 } }),
      ].join("\n"),
      1,
      null,
      "real_cli",
    );
    assert.ok(fromFinalAgentMessage !== null);
    assert.equal(fromFinalAgentMessage.isError, false);
    assert.equal(fromFinalAgentMessage.returnedModel, "gpt-5.3-codex");
    assert.equal(fromFinalAgentMessage.returnedModelSource, "item.completed:agent_message");

    // 4. Synthetic placeholders, error-flagged completions/messages, unclosed turns, and failed turns
    //    MUST NEVER establish returnedModel; trailing fallback warning after valid completion fails
    //    without overwriting the valid completed turn's returnedModel.
    const unclosedOrFailedStreams = [
      [
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "ok", phase: "final_answer", model: "gpt-5.3-codex" } }),
        JSON.stringify({ type: "turn.failed", model: "gpt-5.3-codex", error: { message: "upstream aborted" } }),
      ],
      [
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "ok", phase: "final_answer", model: "<synthetic>" } }),
        JSON.stringify({ type: "turn.completed", model: "<synthetic>", usage: { input_tokens: 0, output_tokens: 0 } }),
      ],
      [
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Auth error", phase: "final_answer", is_error: true, model: "gpt-5.3-codex" } }),
        JSON.stringify({ type: "turn.completed", usage: { input_tokens: 0, output_tokens: 0 } }),
      ],
      [
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "ok", phase: "final_answer" } }),
        JSON.stringify({ type: "turn.completed", is_error: true, status: "failed", model: "gpt-5.3-codex", error: "server_error" }),
      ],
    ];
    for (const lines of unclosedOrFailedStreams) {
      const parsed = parseCodexJsonlOutput(lines.join("\n"), 1, null, "real_cli");
      assert.ok(parsed !== null);
      assert.equal(parsed.returnedModel, null);
      assert.equal(parsed.returnedModelSource, "none");
      assert.equal(parsed.upstreamAttestation, null);
    }

    const trailingFallbackAfterValidModel = parseCodexJsonlOutput(
      [
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "ok", phase: "final_answer" } }),
        JSON.stringify({ type: "turn.completed", model: "gpt-5.3-codex", usage: { input_tokens: 120, output_tokens: 30 } }),
        JSON.stringify({
          type: "item.completed",
          model: "spoofed-trailing",
          item: { id: "item_late_err", type: "error", message: fallbackWarning, severity: "warning", model: "spoofed-trailing" },
        }),
      ].join("\n"),
      1,
      null,
      "real_cli",
    );
    assert.ok(trailingFallbackAfterValidModel !== null);
    assert.equal(trailingFallbackAfterValidModel.isError, true);
    assert.equal(trailingFallbackAfterValidModel.returnedModel, "gpt-5.3-codex");
    assert.equal(trailingFallbackAfterValidModel.returnedModelSource, "turn.completed");
  });

  it("P1 Rework Regression (E2E): rejects diagnostic/metadata-fallback model fields under strict verification and preserves valid response model evidence without overwriting", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceBaseDir = path.join(tmpDir, "runs");
      const devEnv: NodeJS.ProcessEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_DEV_SECRET: "sk-synthetic-dev-p1-rework-0001",
      };
      const devReport = await runAgentTaskForTest(
        {
          profile: makeDeveloperProfile({ strictModelVerification: false }),
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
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
      assert.equal(devReport.status, "passed");
      const devReportPath = resolveEvidencePath(evidenceBaseDir, devReport.evidence.reportPath);

      const baseCustomProfile = await loadExecutionProfileFromFile(CODEX_REVIEWER_DEEPSEEK_CONFIG);
      const reviewerEnv: NodeJS.ProcessEnv = {
        PATH: process.env["PATH"] ?? "",
        DEEPSEEK_API_KEY: "sk-synthetic-p1-rework-custom-key-0001",
      };
      const makeCustomProfile = (overrides?: {
        readonly requestedModel?: string;
        readonly expectedModelFamily?: string | null;
        readonly strictModelVerification?: boolean;
      }): ExecutionProfile => ({
        ...baseCustomProfile,
        model: {
          ...baseCustomProfile.model,
          requestedModel: overrides?.requestedModel ?? "acme-thirdparty-flash",
          expectedModelFamily:
            overrides?.expectedModelFamily !== undefined ? overrides.expectedModelFamily : null,
          strictModelVerification: overrides?.strictModelVerification ?? false,
        },
        policy: {
          ...baseCustomProfile.policy,
          allowRealExecution: true,
          allowSendRepoContent: true,
          timeoutMs: 15_000,
        },
      });

      // 1. Metadata fallback + diagnostic/init/tool/commentary events ALL carry model & attestation, while
      //    turn.completed omits model -> strictModelVerification=true MUST remain blocked (unverified_missing_model).
      const strictBlocked = await runIndependentReviewForTest(
        {
          developerReportPath: devReportPath,
          reviewerProfile: makeCustomProfile({ strictModelVerification: true }),
          independencePolicy: "independent_session",
          reviewerEnvSource: reviewerEnv,
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
        },
        {
          adapterHooks: {
            fakeCliInvocation: fakeCodexInvocation({
              FAKE_CODEX_MODE: "review_model_metadata_fallback_with_diagnostic_models",
            }),
          },
        },
      );
      assert.equal(strictBlocked.status, "blocked");
      assert.equal(strictBlocked.failureCode, "model_unverified");
      assert.equal(strictBlocked.deliveryEligible, false);
      assert.equal(strictBlocked.reviewer.model.returnedModel, null);
      assert.equal(strictBlocked.reviewer.model.verifiedUpstreamModel, null);
      assert.equal(strictBlocked.reviewer.model.verificationStatus, "unverified_missing_model");
      assert.equal(strictBlocked.warnings?.length, 2);
      assert.equal(strictBlocked.reviewer.usage.inputTokens, 28688);
      assert.equal(strictBlocked.reviewer.usage.outputTokens, 2612);
      assert.equal(strictBlocked.reviewer.usage.totalTokens, 31300);
      assert.equal(isCrossReviewReport(strictBlocked), true);

      // 2. Same stream under strict_cross_model -> MUST remain blocked without auto-downgrading.
      const crossBlocked = await runIndependentReviewForTest(
        {
          developerReportPath: devReportPath,
          reviewerProfile: makeCustomProfile({ strictModelVerification: false }),
          independencePolicy: "strict_cross_model",
          reviewerEnvSource: reviewerEnv,
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
        },
        {
          adapterHooks: {
            fakeCliInvocation: fakeCodexInvocation({
              FAKE_CODEX_MODE: "review_model_metadata_fallback_with_diagnostic_models",
            }),
          },
        },
      );
      assert.equal(crossBlocked.status, "blocked");
      assert.equal(crossBlocked.failureCode, "cross_model_unverified");
      assert.equal(crossBlocked.independence.autoDowngraded, false);
      assert.equal(crossBlocked.reviewer.model.returnedModel, null);
      assert.equal(isCrossReviewReport(crossBlocked), true);

      // 3. Same stream under independent_session + explicit strictModelVerification=false -> recovers metadata
      //    fallback cleanly with warning evidence preserved and returnedModel still null.
      const recoveredIndependent = await runIndependentReviewForTest(
        {
          developerReportPath: devReportPath,
          reviewerProfile: makeCustomProfile({ strictModelVerification: false }),
          independencePolicy: "independent_session",
          reviewerEnvSource: reviewerEnv,
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
        },
        {
          adapterHooks: {
            fakeCliInvocation: fakeCodexInvocation({
              FAKE_CODEX_MODE: "review_model_metadata_fallback_with_diagnostic_models",
            }),
          },
        },
      );
      assert.equal(recoveredIndependent.status, "passed");
      assert.equal(recoveredIndependent.deliveryEligible, true);
      assert.equal(recoveredIndependent.reviewer.model.returnedModel, null);
      assert.equal(recoveredIndependent.reviewer.model.verificationStatus, "unverified_missing_model");
      assert.equal(recoveredIndependent.warnings?.length, 2);
      assert.equal(isCrossReviewReport(recoveredIndependent), true);

      // 4. Valid turn.completed response_model with preceding metadata fallback warning and trailing diagnostic
      //    events -> preserves valid returnedModel without being overwritten by diagnostic model fields.
      const validPreserved = await runIndependentReviewForTest(
        {
          developerReportPath: devReportPath,
          reviewerProfile: makeCustomProfile({
            requestedModel: "acme-thirdparty-flash",
            expectedModelFamily: null,
            strictModelVerification: false,
          }),
          independencePolicy: "independent_session",
          reviewerEnvSource: reviewerEnv,
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
        },
        {
          adapterHooks: {
            fakeCliInvocation: fakeCodexInvocation({
              FAKE_CODEX_MODE: "review_valid_response_model_with_metadata_fallback_and_post_diag",
              FAKE_CODEX_RETURNED_MODEL: "acme-thirdparty-flash-20260401",
            }),
          },
        },
      );
      assert.equal(validPreserved.status, "passed");
      assert.equal(validPreserved.deliveryEligible, true);
      assert.equal(validPreserved.reviewer.model.returnedModel, "acme-thirdparty-flash-20260401");
      assert.equal(validPreserved.reviewer.model.verificationStatus, "simulated_unverified");
      assert.equal(validPreserved.warnings?.length, 1);
      assert.match(validPreserved.warnings?.[0] ?? "", /^Model metadata for `acme-thirdparty-flash` not found\./);
      assert.equal(isCrossReviewReport(validPreserved), true);
    });
  });
});
