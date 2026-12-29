import { withTempDir } from "../helpers/tempDir.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { parseClaudeCodeJsonOutput } from "../../src/adapters/claudeCodeAdapter.js";
import { type ExecutionProfile } from "../../src/config/executionConfig.js";
import { isProcessGroupAlive } from "../../src/adapters/processExecutor.js";
import { resolveEvidencePath } from "../../src/security/redaction.js";
import { readRunReport, runAgentTaskForTest } from "../../src/orchestration/runner.js";
import { isRunReport } from "../../src/types.js";

import { runCliCommand } from "../helpers/cli.js";
import { FAKE_CLAUDE_SCRIPT, makeDeveloperProfile } from "../helpers/collabFixture.js";

describe("V01-C2 Multi-Role Collaboration, Shared Acceptance Basis & Independence", () => {
  it("401 Auth Failure Regression: prioritizes structured API error over stderr noise on non-zero exit and separates CLI internal retries from orchestrator retries", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceBaseDir = path.join(tmpDir, "runs");
      const envSource: NodeJS.ProcessEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_DEV_SECRET: "sk-synthetic-401-nonzero-key-0001",
      };
      const report = await runAgentTaskForTest(
        {
          profile: makeDeveloperProfile({ strictModelVerification: false }),
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
        },
        {
          envSource,
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "stream_401_auth_retry_nonzero" },
          },
        },
      );

      assert.equal(report.status, "failed");
      assert.equal(report.failureCode, "non_zero_exit");
      assert.equal(report.actorExecution?.exitCode, 1);
      assert.equal(report.stages?.textResponseSucceeded, false);
      assert.equal(report.stages?.codeModificationSucceeded, false);
      assert.equal(isRunReport(report), true);

      // Structured API error must be prioritized over stderr unrecognized_model noise.
      assert.match(report.sanitizedError ?? "", /status=401/);
      assert.match(report.sanitizedError ?? "", /type=authentication_error/);
      assert.match(report.sanitizedError ?? "", /code=authentication_failed/);
      assert.match(report.sanitizedError ?? "", /terminalReason=api_error/);
      assert.match(report.sanitizedError ?? "", /User not found/);
      assert.equal((report.sanitizedError ?? "").includes("unrecognized_model"), false);
      assert.match(report.sanitizedError ?? "", /cliRetries=10\/10\(175421ms\), orchRetries=0/);

      const diag = report.executionDiagnostics;
      assert.ok(diag !== undefined && diag !== null);
      assert.equal(diag.hasCliInitEvent, true);
      assert.equal(diag.hasModelResponseEvent, false);
      assert.equal(diag.firstModelResponseMs, null);
      assert.equal(diag.hasFinalResultEvent, true);
      assert.equal(diag.streamIncomplete, false);
      assert.equal(diag.lastEventType, "result:error(subtype=success)");
      assert.equal(diag.eventCount, 14);
      assert.equal(diag.malformedEventCount, 0);
      assert.deepEqual(diag.apiError, {
        httpStatus: 401,
        errorType: "authentication_error",
        errorCode: "authentication_failed",
        terminalReason: "api_error",
        message: "Failed to authenticate. API Error: 401 User not found.",
        source: "result",
      });
      assert.deepEqual(diag.retrySummary, {
        cliInternalRetryCount: 10,
        cliInternalMaxRetries: 10,
        cliInternalPlannedDelayMs: 175421,
        orchestratorRetryCount: 0,
        lastRetryErrorStatus: 401,
        lastRetryError: "authentication_failed",
      });
      // SoloForge launched the CLI once (0 orchestrator retries), while CLI retried 10 times internally.
      assert.equal(report.usage?.cliLaunchCount, 1);

      const reloaded = await readRunReport(report.runId, evidenceBaseDir);
      assert.equal(isRunReport(reloaded), true);
      assert.deepEqual(reloaded.executionDiagnostics?.apiError, diag.apiError);
      assert.deepEqual(reloaded.executionDiagnostics?.retrySummary, diag.retrySummary);

      // CLI report summary surfaces both Retries and API Error lines cleanly.
      const cliRes = await runCliCommand(["report", report.runId, "--evidence-dir", evidenceBaseDir]);
      assert.equal(cliRes.exitCode, 0);
      assert.match(cliRes.stdout, /Retries:\s+cliInternal=10\/10 plannedDelay=175421ms orchestrator=0 lastStatus=401 lastError=authentication_failed/);
      assert.match(cliRes.stdout, /API Error:\s+status=401 type=authentication_error code=authentication_failed terminalReason=api_error source=result message=Failed to authenticate\. API Error: 401 User not found\./);
    });
  });

  it("401 Auth Failure Regression: never misclassifies subtype=success with is_error=true as success, redacts error secrets, and preserves bare contradictory guard", async () => {
    // Unit test: real CLI subtype=success + is_error=true with structured API metadata parses as isError=true (not null/corrupted)
    const realSingleErrorPayload = JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: true,
      terminal_reason: "api_error",
      api_error_status: 401,
      api_error_type: "authentication_error",
      result: "Failed to authenticate. API Error: 401 User not found.",
      num_turns: 1,
      usage: { input_tokens: 0, output_tokens: 0 },
    });
    const parsedRealSingle = parseClaudeCodeJsonOutput(realSingleErrorPayload, 1, null, "fake_cli");
    assert.ok(parsedRealSingle !== null);
    assert.equal(parsedRealSingle.subtype, "success");
    assert.equal(parsedRealSingle.isError, true);
    assert.equal(parsedRealSingle.apiError?.httpStatus, 401);
    assert.equal(parsedRealSingle.apiError?.errorType, "authentication_error");
    assert.equal(parsedRealSingle.apiError?.terminalReason, "api_error");

    await withTempDir(async (tmpDir) => {
      const evidenceBaseDir = path.join(tmpDir, "runs");
      const syntheticCred = "unprefixed_401_token_secret_44556677";
      const syntheticHost = "private-auth-401-gw.internal.example";
      const syntheticGatewayUrl = `https://${syntheticHost}/anthropic`;
      const syntheticFakeKey = ["sk", "ant", "FAKE_401_ERR_SECRET_123456"].join("-");

      const gatewayProfile: ExecutionProfile = {
        ...makeDeveloperProfile({ viaGateway: true, strictModelVerification: false }),
        connection: {
          name: "auth-401-secret-gateway",
          provider: "gemini_via_compatible_gateway",
          protocol: "anthropic_messages_compatible",
          baseUrl: null,
          baseUrlEnvVar: "SOLOFORGE_401_GW_URL",
          authType: "auth_token_env",
          credentialEnvVar: "SOLOFORGE_401_GW_TOKEN",
          viaGateway: true,
          gatewayName: "Auth401GW",
          declaredUpstream: "Google Gemini",
          trustsUpstreamModelHeader: false,
        },
      };
      const envSource: NodeJS.ProcessEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_401_GW_URL: syntheticGatewayUrl,
        SOLOFORGE_401_GW_TOKEN: syntheticCred,
      };

      // E2E 1: exitCode=0 + file edited + subtype=success + is_error=true + API metadata -> MUST fail as cli_error_event (never passed, never corrupted_output) and redact all secrets
      const exitZeroErrReport = await runAgentTaskForTest(
        {
          profile: gatewayProfile,
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
        },
        {
          envSource,
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "stream_401_subtype_success_is_error_exit_zero" },
          },
        },
      );
      assert.equal(exitZeroErrReport.status, "failed");
      assert.equal(exitZeroErrReport.failureCode, "cli_error_event");
      assert.equal(exitZeroErrReport.stages?.textResponseSucceeded, false);
      assert.equal(isRunReport(exitZeroErrReport), true);
      assert.equal(exitZeroErrReport.executionDiagnostics?.lastEventType, "result:error(subtype=success)");
      assert.equal(exitZeroErrReport.executionDiagnostics?.streamIncomplete, false);
      assert.equal(exitZeroErrReport.executionDiagnostics?.apiError?.httpStatus, 401);
      assert.equal(exitZeroErrReport.executionDiagnostics?.apiError?.errorType, "authentication_error");
      assert.equal(exitZeroErrReport.executionDiagnostics?.apiError?.terminalReason, "api_error");
      assert.equal(exitZeroErrReport.executionDiagnostics?.retrySummary?.cliInternalRetryCount, 1);
      assert.equal(exitZeroErrReport.executionDiagnostics?.retrySummary?.cliInternalMaxRetries, 3);
      assert.equal(exitZeroErrReport.executionDiagnostics?.retrySummary?.cliInternalPlannedDelayMs, 450);
      assert.equal(exitZeroErrReport.executionDiagnostics?.retrySummary?.orchestratorRetryCount, 0);
      assert.match(exitZeroErrReport.sanitizedError ?? "", /status=401, type=authentication_error/);

      const serialized = JSON.stringify(exitZeroErrReport);
      for (const secret of [syntheticCred, syntheticHost, syntheticFakeKey]) {
        assert.equal(serialized.includes(secret), false, `Report leaked ${secret}`);
      }
      const savedFiles = [
        exitZeroErrReport.evidence.reportPath,
        exitZeroErrReport.evidence.actorStdoutPath,
        exitZeroErrReport.evidence.actorStderrPath,
        exitZeroErrReport.evidence.actorPromptPath,
      ].filter((p): p is string => typeof p === "string");
      for (const relPath of savedFiles) {
        const raw = await readFile(resolveEvidencePath(evidenceBaseDir, relPath), "utf8");
        for (const secret of [syntheticCred, syntheticHost, syntheticFakeKey]) {
          assert.equal(raw.includes(secret), false, `${relPath} leaked ${secret}`);
        }
      }

      // E2E 2: exitCode=0 + file edited + bare subtype=success + is_error=true (without error metadata) -> MUST still fail (never passed)
      const bareErrReport = await runAgentTaskForTest(
        {
          profile: makeDeveloperProfile({ strictModelVerification: false }),
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
        },
        {
          envSource: { PATH: process.env["PATH"] ?? "", SOLOFORGE_DEV_SECRET: "sk-synthetic-bare-err-key" },
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "stream_bare_subtype_success_is_error_exit_zero" },
          },
        },
      );
      assert.equal(bareErrReport.status, "failed");
      assert.equal(bareErrReport.failureCode, "corrupted_output");
      assert.equal(bareErrReport.stages?.textResponseSucceeded, false);
      assert.equal(isRunReport(bareErrReport), true);
    });
  });

  async function runTerminalFixture(tmpDir: string, mode: string) {
    return runAgentTaskForTest(
      {
        profile: makeDeveloperProfile({ strictModelVerification: false }),
        explicitRealExecutionAuthorized: true,
        evidenceBaseDir: path.join(tmpDir, "runs"),
      },
      {
        envSource: { PATH: process.env["PATH"] ?? "", SOLOFORGE_DEV_SECRET: "synthetic-terminal-key" },
        fakeCliInvocation: {
          executable: process.execPath, prefixArgs: [FAKE_CLAUDE_SCRIPT],
          extraEnv: { FAKE_CLAUDE_MODE: mode },
        },
      },
    );
  }

  it("rejects nominal success with terminal API failure in both JSON and stream-json", async () => {
    for (const metadata of [
      { terminal_reason: "api_error" }, { api_error_status: 401 }, { api_error_type: "authentication_error" },
    ]) {
      const result = { type: "result", subtype: "success", is_error: false, result: "ok", ...metadata };
      assert.equal(parseClaudeCodeJsonOutput(JSON.stringify(result), 1, null, "fake_cli"), null);
    }
    await withTempDir(async (tmpDir) => {
      for (const mode of ["stream_false_success_401", "pretty_false_success_401"]) {
        const report = await runTerminalFixture(tmpDir, mode);
        assert.equal(report.status, "failed");
        assert.equal(report.failureCode, "corrupted_output");
        assert.equal(report.stages?.textResponseSucceeded, false);
        const diag = report.executionDiagnostics;
        assert.equal(diag?.apiError?.httpStatus, 401);
        assert.equal(diag?.hasModelResponseEvent, false);
        assert.equal(diag?.firstModelResponseMs, null);
        assert.equal(diag?.lastEventType, "result:error(subtype=success)");
        assert.equal(isRunReport(report), true);
      }
    });
  });

  it("keeps retry metadata separate from a different final API error or local budget failure", async () => {
    await withTempDir(async (tmpDir) => {
      for (const mode of ["stream_429_then_401", "stream_429_then_budget"]) {
        const report = await runTerminalFixture(tmpDir, mode);
        const diag = report.executionDiagnostics;
        assert.equal(report.failureCode, "non_zero_exit");
        assert.equal(diag?.retrySummary?.lastRetryErrorStatus, 429);
        assert.equal(diag?.retrySummary?.lastRetryError, "rate_limit");
        assert.equal(diag?.retrySummary?.cliInternalPlannedDelayMs, 900);
        if (mode === "stream_429_then_401") {
          assert.equal(diag?.apiError?.httpStatus, 401);
          assert.equal(diag?.apiError?.errorType, "authentication_error");
          assert.equal(diag?.apiError?.errorCode, null);
        } else {
          assert.equal(diag?.apiError, null);
          assert.match(report.sanitizedError ?? "", /Exceeded USD budget/);
        }
        assert.equal(isRunReport(report), true);
      }
    });
  });

  it("401 Auth Failure Regression: records transient CLI retries on recovery, retains retry/API error on timeout, and preserves historical report compatibility & schema guards", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceBaseDir = path.join(tmpDir, "runs");
      const envSource: NodeJS.ProcessEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_DEV_SECRET: "sk-synthetic-retry-compat-key-0001",
      };

      // 1. Transient 429 CLI retries followed by clean recovery -> passes with retrySummary recorded and apiError=null
      const recoveredReport = await runAgentTaskForTest(
        {
          profile: makeDeveloperProfile({ strictModelVerification: false }),
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
        },
        {
          envSource,
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "stream_retry_then_recover_success" },
          },
        },
      );
      assert.equal(recoveredReport.status, "passed");
      assert.equal(isRunReport(recoveredReport), true);
      assert.equal(recoveredReport.executionDiagnostics?.apiError, null);
      assert.deepEqual(recoveredReport.executionDiagnostics?.retrySummary, {
        cliInternalRetryCount: 2,
        cliInternalMaxRetries: 10,
        cliInternalPlannedDelayMs: 1700,
        orchestratorRetryCount: 0,
        lastRetryErrorStatus: 429,
        lastRetryError: "rate_limit",
      });

      // 2. Timeout during 401 api_retry loop -> retains retrySummary & api_retry fallback error while reaping grandchild
      const retryPidFile = path.join(tmpDir, "retry-timeout-child.pid.json");
      const retryTimeoutReport = await runAgentTaskForTest(
        {
          profile: makeDeveloperProfile({ timeoutMs: 350, killGraceMs: 120 }),
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
        },
        {
          envSource,
          childPidFile: retryPidFile,
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "stream_api_retry_timeout" },
          },
        },
      );
      assert.equal(retryTimeoutReport.status, "timed_out");
      assert.equal(retryTimeoutReport.failureCode, "timed_out");
      assert.equal(isRunReport(retryTimeoutReport), true);
      assert.equal(retryTimeoutReport.executionDiagnostics?.retrySummary?.cliInternalRetryCount, 2);
      assert.equal(retryTimeoutReport.executionDiagnostics?.retrySummary?.cliInternalPlannedDelayMs, 1813);
      assert.equal(retryTimeoutReport.executionDiagnostics?.retrySummary?.orchestratorRetryCount, 0);
      assert.equal(retryTimeoutReport.executionDiagnostics?.apiError?.source, "api_retry");
      assert.equal(retryTimeoutReport.executionDiagnostics?.apiError?.httpStatus, 401);
      assert.equal(retryTimeoutReport.executionDiagnostics?.apiError?.errorCode, "authentication_failed");
      assert.match(retryTimeoutReport.sanitizedError ?? "", /status=401.*cliRetries=2\/10\(1813ms\), orchRetries=0/);
      const retryPids = JSON.parse(await readFile(retryPidFile, "utf8")) as { childPid: number };
      assert.equal(isProcessGroupAlive(retryPids.childPid), false);

      // 3. Historical compatibility: report with executionDiagnostics omitting apiError & retrySummary remains valid
      const historicalDiag = { ...recoveredReport.executionDiagnostics! } as Record<string, unknown>;
      delete historicalDiag["apiError"];
      delete historicalDiag["retrySummary"];
      assert.equal(
        isRunReport({
          ...recoveredReport,
          executionDiagnostics: historicalDiag,
        }),
        true,
      );

      // 4. Schema guard: a passed report carrying a non-null apiError MUST be rejected
      assert.equal(
        isRunReport({
          ...recoveredReport,
          executionDiagnostics: {
            ...recoveredReport.executionDiagnostics!,
            apiError: {
              httpStatus: 401,
              errorType: "authentication_error",
              errorCode: "authentication_failed",
              terminalReason: "api_error",
              message: "Failed to authenticate.",
              source: "result",
            },
          },
        }),
        false,
      );

      // 5. Schema guard: contradictory retrySummary (0 retries with non-zero planned delay) MUST be rejected
      assert.equal(
        isRunReport({
          ...recoveredReport,
          executionDiagnostics: {
            ...recoveredReport.executionDiagnostics!,
            retrySummary: {
              cliInternalRetryCount: 0,
              cliInternalMaxRetries: null,
              cliInternalPlannedDelayMs: 500,
              orchestratorRetryCount: 0,
              lastRetryErrorStatus: null,
              lastRetryError: null,
            },
          },
        }),
        false,
      );
    });
  });
});
