import { withTempDir } from "../helpers/tempDir.js";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import {
  ClaudeCodeAdapter, createClaudeStreamJsonParser, MAX_TRACKED_PERMISSION_DENIALS,
  MAX_TRACKED_TOOL_USE_IDS, parseClaudeCodeJsonOutput,
} from "../../src/adapters/claudeCodeAdapter.js";
import { runDesignAnalysisForTest } from "../../src/roles/designRunner.js";
import { type ExecutionProfile } from "../../src/config/executionConfig.js";
import { isProcessGroupAlive } from "../../src/adapters/processExecutor.js";
import { resolveEvidencePath } from "../../src/security/redaction.js";
import { readRunReport, runAgentTaskForTest } from "../../src/orchestration/runner.js";
import { isRunReport, type DesignReport } from "../../src/types.js";
import { readWriterLockState } from "../../src/storage/writerLock.js";

import { waitForFile, runCliCommand } from "../helpers/cli.js";
import {
  FAKE_CLAUDE_SCRIPT, makeDesignerProfile, makeDeveloperProfile, fakeCodexInvocation,
} from "../helpers/collabFixture.js";

describe("V01-C2 Multi-Role Collaboration, Shared Acceptance Basis & Independence", () => {
  it("P0 Streaming & Observability: preflight verifies stream-json/--verbose, normal streaming records full diagnostics, launch summary, and actor.prompt.txt", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceBaseDir = path.join(tmpDir, "runs");
      const captureFile = path.join(tmpDir, "claude-capture.json");
      const profile = makeDeveloperProfile({ strictModelVerification: false });
      const envSource: NodeJS.ProcessEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_DEV_SECRET: "sk-synthetic-stream-dev-key-0001",
      };

      // 1. Preflight blocks when stream-json or --verbose is missing.
      const adapter = new ClaudeCodeAdapter();
      const missingStreamJson = await adapter.preflight(profile, {
        envSource,
        internalHooks: {
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_HELP_MODE: "missing_stream_json" },
          },
        },
      });
      assert.equal(missingStreamJson.status, "capability_unverified");
      assert.equal(missingStreamJson.capabilities.structuredJsonOutput, "unsupported");
      assert.ok(
        missingStreamJson.issues.some((i) => i.code === "missing_structured_json_output"),
      );

      const missingVerbose = await adapter.preflight(profile, {
        envSource,
        internalHooks: {
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_HELP_MODE: "missing_verbose" },
          },
        },
      });
      assert.equal(missingVerbose.status, "capability_unverified");
      assert.equal(missingVerbose.capabilities.structuredJsonOutput, "unsupported");

      // 2. Normal streaming Developer execution records full observability & actor.prompt.txt.
      const report = await runAgentTaskForTest(
        { profile, explicitRealExecutionAuthorized: true, evidenceBaseDir },
        {
          envSource,
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: {
              FAKE_CLAUDE_MODE: "stream_fix_valid_verified",
              FAKE_CLAUDE_CAPTURE_FILE: captureFile,
            },
          },
        },
      );
      assert.equal(report.status, "passed");
      assert.equal(isRunReport(report), true);
      assert.equal(report.stages?.textResponseSucceeded, true);
      assert.equal(report.stages?.codeModificationSucceeded, true);
      assert.equal(report.stages?.taskVerificationSucceeded, true);
      assert.equal(report.stages?.cleanReplaySucceeded, true);
      assert.ok(report.textResponse?.includes("stream-json"));

      // Verify actual CLI invocation used --output-format stream-json --verbose.
      const capture = JSON.parse(await readFile(captureFile, "utf8")) as { argv: string[]; stdinPrompt: string };
      const fmtIdx = capture.argv.indexOf("--output-format");
      assert.ok(fmtIdx >= 0 && capture.argv[fmtIdx + 1] === "stream-json");
      assert.ok(capture.argv.includes("--verbose"));

      // Verify persisted actor.prompt.txt matches sanitized prompt.
      assert.equal(report.evidence.actorPromptPath, `${report.runId}/actor.prompt.txt`);
      const savedPrompt = await readFile(
        resolveEvidencePath(evidenceBaseDir, report.evidence.actorPromptPath!),
        "utf8",
      );
      assert.ok(savedPrompt.includes("removeEmptyTags"));
      assert.equal(savedPrompt, capture.stdinPrompt);

      // Verify executionDiagnostics metrics.
      const diag = report.executionDiagnostics;
      assert.ok(diag !== undefined && diag !== null);
      assert.equal(diag.outputFormat, "stream-json");
      assert.ok(diag.stdoutBytes > 0);
      assert.equal(diag.stderrBytes, 0);
      assert.ok(diag.firstOutputMs !== null && diag.firstOutputMs >= 0);
      assert.ok(diag.lastOutputMs !== null && diag.lastOutputMs >= diag.firstOutputMs);
      assert.ok(diag.silentDurationMs >= 0);
      assert.equal(diag.logTruncated, false);
      assert.equal(diag.eventCount, 7);
      assert.equal(diag.malformedEventCount, 0);
      assert.equal(diag.lastEventType, "result:success");
      assert.equal(diag.hasCliInitEvent, true);
      assert.ok(diag.firstCliInitMs !== null && diag.firstCliInitMs >= 0);
      assert.equal(diag.hasModelResponseEvent, true);
      assert.ok(diag.firstModelResponseMs !== null && diag.firstModelResponseMs >= 0);
      assert.equal(diag.toolCallCount, 2);
      assert.deepEqual(diag.toolNames, ["Read", "Edit"]);
      assert.equal(diag.hasFinalResultEvent, true);
      assert.equal(diag.streamIncomplete, false);
      assert.equal(diag.launchSummary.outputFormat, "stream-json");
      assert.ok(diag.launchSummary.cliFlags.includes("stream-json"));
      assert.ok(diag.launchSummary.cliFlags.includes("--verbose"));
      assert.ok(diag.launchSummary.envVarNames.includes("ANTHROPIC_API_KEY"));
      assert.ok(diag.launchSummary.envVarNames.includes("CLAUDE_CONFIG_DIR"));

      // Verify CLI `report` re-reads and renders Diagnostics / Launch / Prompt Path.
      const reread = await readRunReport(report.runId, evidenceBaseDir);
      assert.equal(reread.runId, report.runId);
      assert.deepEqual(reread.executionDiagnostics, report.executionDiagnostics);
      const cliSummary = await runCliCommand(["report", report.runId, "--evidence-dir", evidenceBaseDir]);
      assert.equal(cliSummary.exitCode, 0);
      assert.match(cliSummary.stdout, /Diagnostics:\s+format=stream-json/);
      assert.match(cliSummary.stdout, /tools=2\(Read,Edit\)/);
      assert.match(cliSummary.stdout, /Launch:\s+format=stream-json/);
      assert.match(cliSummary.stdout, /Prompt Path:\s+run-/);
    });
  });

  it("P0 Streaming & Observability: preserves single-JSON and historical RunReport compatibility while parsing chunked, cross-line, UTF-8, and malformed NDJSON streams", async () => {
    // 1. Direct parser unit test: single-line JSON, pretty-printed multi-line JSON, and NDJSON stream-json.
    const singleLine = JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "Single-line JSON ok",
      usage: { input_tokens: 100, output_tokens: 40 },
      total_cost_usd: 0.002,
    });
    const prettyMultiLine = JSON.stringify(JSON.parse(singleLine), null, 2);
    const ndjsonStream = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "u1" }),
      JSON.stringify({
        type: "stream_event",
        event: { type: "content_block_start", content_block: { type: "tool_use", id: "toolu_dedup_1", name: "Read" } },
      }),
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: "toolu_dedup_1", name: "Read" },
            { type: "tool_use", id: "toolu_dedup_2", name: "Edit" },
          ],
        },
      }),
      singleLine,
    ].join("\n");

    const p1 = parseClaudeCodeJsonOutput(singleLine, 1, null, "real_cli");
    const p2 = parseClaudeCodeJsonOutput(prettyMultiLine, 1, null, "real_cli");
    const p3 = parseClaudeCodeJsonOutput(ndjsonStream, 1, null, "real_cli");
    assert.equal(p1?.textResponse, "Single-line JSON ok");
    assert.equal(p2?.textResponse, "Single-line JSON ok");
    assert.equal(p3?.textResponse, "Single-line JSON ok");
    assert.equal(p3?.usage.totalTokens, 140);

    // Direct incremental parser test: tool deduplication by tool_use id across stream_event + assistant.
    const incParser = createClaudeStreamJsonParser();
    const rawBuf = Buffer.from(ndjsonStream, "utf8");
    for (let i = 0; i < rawBuf.length; i += 5) {
      incParser.pushChunk(rawBuf.subarray(i, Math.min(i + 5, rawBuf.length)), i);
    }
    incParser.finish(500);
    const snap = incParser.getSnapshot();
    assert.equal(snap.eventCount, 4);
    assert.equal(snap.malformedEventCount, 0);
    assert.equal(snap.hasCliInitEvent, true);
    assert.equal(snap.hasModelResponseEvent, true);
    assert.equal(snap.toolCallCount, 2);
    assert.deepEqual(snap.toolNames, ["Read", "Edit"]);
    assert.equal(snap.hasFinalResultEvent, true);

    // 2. End-to-end chunked cross-line UTF-8 + malformed noise line.
    await withTempDir(async (tmpDir) => {
      const evidenceBaseDir = path.join(tmpDir, "runs");
      const profile = makeDeveloperProfile({ strictModelVerification: false });
      const envSource: NodeJS.ProcessEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_DEV_SECRET: "sk-synthetic-chunked-dev-key-0002",
      };
      const report = await runAgentTaskForTest(
        { profile, explicitRealExecutionAuthorized: true, evidenceBaseDir },
        {
          envSource,
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "stream_chunked_cross_line" },
          },
        },
      );
      assert.equal(report.status, "passed");
      assert.equal(isRunReport(report), true);
      assert.ok(report.textResponse?.includes("已完成 src/tags.mjs 修复"));
      assert.equal(report.executionDiagnostics?.eventCount, 3);
      assert.equal(report.executionDiagnostics?.malformedEventCount, 1);
      assert.equal(report.executionDiagnostics?.hasCliInitEvent, true);
      assert.equal(report.executionDiagnostics?.hasModelResponseEvent, true);
      assert.deepEqual(report.executionDiagnostics?.toolNames, ["Edit"]);
      assert.equal(report.executionDiagnostics?.hasFinalResultEvent, true);

      // 3. Historical v01-b.2 report WITHOUT executionDiagnostics, actorPromptPath, or ProcessExecutionSummary byte/timing fields remains valid.
      const historicalRunId = "run-20261218-080000-histcompat";
      const historicalClone = JSON.parse(JSON.stringify(report)) as Record<string, unknown>;
      historicalClone["runId"] = historicalRunId;
      delete historicalClone["executionDiagnostics"];
      const histExec = historicalClone["actorExecution"] as Record<string, unknown>;
      delete histExec["stdoutBytes"];
      delete histExec["stderrBytes"];
      delete histExec["firstOutputMs"];
      delete histExec["lastOutputMs"];
      delete histExec["silentDurationMs"];
      const histEv = historicalClone["evidence"] as Record<string, unknown>;
      delete histEv["actorPromptPath"];
      histEv["runDir"] = historicalRunId;
      for (const key of [
        "reportPath",
        "actorStdoutPath",
        "actorStderrPath",
        "diffPath",
        "baselineVerifierPath",
        "candidateVerifierPath",
        "cleanReplayVerifierPath",
      ] as const) {
        const val = histEv[key];
        if (typeof val === "string") {
          histEv[key] = val.replace(report.runId, historicalRunId);
        }
      }
      const histChanges = historicalClone["changes"] as Record<string, unknown>;
      if (typeof histChanges["diffPath"] === "string") {
        histChanges["diffPath"] = histChanges["diffPath"].replace(report.runId, historicalRunId);
      }
      assert.equal(isRunReport(historicalClone), true);
      const histDir = path.join(evidenceBaseDir, historicalRunId);
      await mkdir(histDir, { recursive: true });
      await writeFile(path.join(histDir, "report.json"), JSON.stringify(historicalClone, null, 2), "utf8");
      const rereadHist = await readRunReport(historicalRunId, evidenceBaseDir);
      assert.equal(rereadHist.runId, historicalRunId);
      assert.equal(rereadHist.executionDiagnostics, undefined);
      assert.equal(rereadHist.evidence.actorPromptPath, undefined);
    });
  });

  it("P0 Streaming & Observability: separates log truncation from final result parsing and blocks incomplete streams without a result event", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceBaseDir = path.join(tmpDir, "runs");
      const envSource: NodeJS.ProcessEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_DEV_SECRET: "sk-synthetic-trunc-dev-key-0003",
      };

      // 1. Verbose stream exceeds maxOutputBytes (2048B) -> log truncated, YET incremental parser still parses final result cleanly!
      const tightLogProfile: ExecutionProfile = {
        ...makeDeveloperProfile({ strictModelVerification: false }),
        policy: {
          ...makeDeveloperProfile({ strictModelVerification: false }).policy,
          maxOutputBytes: 2048,
        },
      };
      const truncReport = await runAgentTaskForTest(
        { profile: tightLogProfile, explicitRealExecutionAuthorized: true, evidenceBaseDir },
        {
          envSource,
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "stream_verbose_log_truncated_with_result" },
          },
        },
      );
      assert.equal(truncReport.status, "passed");
      assert.equal(isRunReport(truncReport), true);
      assert.equal(truncReport.actorExecution?.outputTruncated, true);
      assert.equal(truncReport.executionDiagnostics?.logTruncated, true);
      assert.ok((truncReport.executionDiagnostics?.stdoutBytes ?? 0) > 12_000);
      assert.equal(truncReport.executionDiagnostics?.hasFinalResultEvent, true);
      assert.equal(truncReport.executionDiagnostics?.streamIncomplete, false);
      assert.equal(truncReport.executionDiagnostics?.eventCount, 9);
      assert.ok(truncReport.textResponse?.includes("exceeded maxOutputBytes"));
      const savedLog = await readFile(
        resolveEvidencePath(evidenceBaseDir, truncReport.evidence.actorStdoutPath!),
        "utf8",
      );
      assert.ok(Buffer.byteLength(savedLog, "utf8") <= 2048);

      // 2. Incomplete stream (emits init + assistant + edits file + exits 0, but NO final result event) -> MUST NOT pass!
      const incompleteReport = await runAgentTaskForTest(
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
            extraEnv: { FAKE_CLAUDE_MODE: "stream_incomplete_no_result" },
          },
        },
      );
      assert.equal(incompleteReport.status, "failed");
      assert.equal(incompleteReport.failureCode, "corrupted_output");
      assert.equal(isRunReport(incompleteReport), true);
      assert.equal(incompleteReport.stages?.textResponseSucceeded, false);
      assert.equal(incompleteReport.executionDiagnostics?.hasCliInitEvent, true);
      assert.equal(incompleteReport.executionDiagnostics?.hasModelResponseEvent, true);
      assert.equal(incompleteReport.executionDiagnostics?.toolCallCount, 1);
      assert.deepEqual(incompleteReport.executionDiagnostics?.toolNames, ["Edit"]);
      assert.equal(incompleteReport.executionDiagnostics?.hasFinalResultEvent, false);
      assert.equal(incompleteReport.executionDiagnostics?.streamIncomplete, true);
      assert.ok((incompleteReport.executionDiagnostics?.malformedEventCount ?? 0) >= 1);
    });
  });

  it("P0 Streaming & Observability: captures zero-output, init-only, and partial-response timeouts/cancels, permission denials, and non-zero exits without losing diagnostics or process reaping", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceBaseDir = path.join(tmpDir, "runs");
      const envSource: NodeJS.ProcessEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_DEV_SECRET: "sk-synthetic-timeout-dev-key-0004",
      };

      // 1. Zero-output timeout -> distinguishes silence before CLI init or model response & reaps grandchild.
      const zeroPidFile = path.join(tmpDir, "zero-child.pid.json");
      const zeroTimeoutReport = await runAgentTaskForTest(
        {
          profile: makeDeveloperProfile({ timeoutMs: 300, killGraceMs: 120 }),
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
        },
        {
          envSource,
          childPidFile: zeroPidFile,
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "hang_with_child" },
          },
        },
      );
      assert.equal(zeroTimeoutReport.status, "timed_out");
      assert.equal(zeroTimeoutReport.failureCode, "timed_out");
      assert.equal(isRunReport(zeroTimeoutReport), true);
      assert.equal(zeroTimeoutReport.actorExecution?.exitConfirmed, true);
      assert.equal(zeroTimeoutReport.executionDiagnostics?.stdoutBytes, 0);
      assert.equal(zeroTimeoutReport.executionDiagnostics?.stderrBytes, 0);
      assert.equal(zeroTimeoutReport.executionDiagnostics?.firstOutputMs, null);
      assert.equal(zeroTimeoutReport.executionDiagnostics?.lastOutputMs, null);
      assert.ok((zeroTimeoutReport.executionDiagnostics?.silentDurationMs ?? 0) >= 200);
      assert.equal(zeroTimeoutReport.executionDiagnostics?.eventCount, 0);
      assert.equal(zeroTimeoutReport.executionDiagnostics?.hasCliInitEvent, false);
      assert.equal(zeroTimeoutReport.executionDiagnostics?.hasModelResponseEvent, false);
      assert.equal(zeroTimeoutReport.executionDiagnostics?.hasFinalResultEvent, false);
      assert.equal(zeroTimeoutReport.executionDiagnostics?.streamIncomplete, true);
      assert.ok(zeroTimeoutReport.evidence.actorPromptPath !== null);
      assert.match(zeroTimeoutReport.sanitizedError ?? "", /stdoutBytes=0.*cliInit=false.*modelResponse=false/);
      const zeroPids = JSON.parse(await readFile(zeroPidFile, "utf8")) as { childPid: number };
      assert.equal(isProcessGroupAlive(zeroPids.childPid), false);

      // 2. Init-only timeout -> CLI initialized, model NEVER responded.
      const initPidFile = path.join(tmpDir, "init-child.pid.json");
      const initOnlyReport = await runAgentTaskForTest(
        {
          profile: makeDeveloperProfile({ timeoutMs: 350, killGraceMs: 120 }),
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
        },
        {
          envSource,
          childPidFile: initPidFile,
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "stream_init_only_timeout" },
          },
        },
      );
      assert.equal(initOnlyReport.status, "timed_out");
      assert.equal(initOnlyReport.failureCode, "timed_out");
      assert.equal(isRunReport(initOnlyReport), true);
      assert.equal(initOnlyReport.executionDiagnostics?.hasCliInitEvent, true);
      assert.ok(initOnlyReport.executionDiagnostics?.firstCliInitMs !== null);
      assert.equal(initOnlyReport.executionDiagnostics?.hasModelResponseEvent, false);
      assert.equal(initOnlyReport.executionDiagnostics?.firstModelResponseMs, null);
      assert.equal(initOnlyReport.executionDiagnostics?.eventCount, 1);
      assert.equal(initOnlyReport.executionDiagnostics?.lastEventType, "system:init");
      assert.equal(initOnlyReport.executionDiagnostics?.hasFinalResultEvent, false);
      const initPids = JSON.parse(await readFile(initPidFile, "utf8")) as { childPid: number };
      assert.equal(isProcessGroupAlive(initPids.childPid), false);

      // 3. Partial-response timeout -> model started & called Read, then hung -> MUST remain timed_out with diagnostics.
      const partialPidFile = path.join(tmpDir, "partial-child.pid.json");
      const partialTimeoutReport = await runAgentTaskForTest(
        {
          profile: makeDeveloperProfile({ timeoutMs: 400, killGraceMs: 120 }),
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
        },
        {
          envSource,
          childPidFile: partialPidFile,
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "stream_partial_response_timeout" },
          },
        },
      );
      assert.equal(partialTimeoutReport.status, "timed_out");
      assert.equal(partialTimeoutReport.failureCode, "timed_out");
      assert.equal(isRunReport(partialTimeoutReport), true);
      assert.equal(partialTimeoutReport.stages?.textResponseSucceeded, false);
      assert.equal(partialTimeoutReport.executionDiagnostics?.hasCliInitEvent, true);
      assert.equal(partialTimeoutReport.executionDiagnostics?.hasModelResponseEvent, true);
      assert.ok(partialTimeoutReport.executionDiagnostics?.firstModelResponseMs !== null);
      assert.equal(partialTimeoutReport.executionDiagnostics?.toolCallCount, 1);
      assert.deepEqual(partialTimeoutReport.executionDiagnostics?.toolNames, ["Read"]);
      assert.equal(partialTimeoutReport.executionDiagnostics?.lastEventType, "assistant");
      assert.equal(partialTimeoutReport.executionDiagnostics?.hasFinalResultEvent, false);
      assert.equal(partialTimeoutReport.executionDiagnostics?.streamIncomplete, true);
      const partialPids = JSON.parse(await readFile(partialPidFile, "utf8")) as { childPid: number };
      assert.equal(isProcessGroupAlive(partialPids.childPid), false);

      // 4. Active cancellation during partial response preserves diagnostics & reaps grandchild.
      const cancelPidFile = path.join(tmpDir, "cancel-child.pid.json");
      const controller = new AbortController();
      const cancelPromise = runAgentTaskForTest(
        {
          profile: makeDeveloperProfile({ timeoutMs: 10_000, killGraceMs: 120 }),
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
          signal: controller.signal,
        },
        {
          envSource,
          childPidFile: cancelPidFile,
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "stream_partial_response_timeout" },
          },
        },
      );
      const cancelPidsRaw = await waitForFile(cancelPidFile, 5_000);
      controller.abort();
      const cancelReport = await cancelPromise;
      assert.equal(cancelReport.status, "cancelled");
      assert.equal(cancelReport.failureCode, "cancelled");
      assert.equal(isRunReport(cancelReport), true);
      assert.equal(cancelReport.executionDiagnostics?.hasCliInitEvent, true);
      assert.equal(cancelReport.executionDiagnostics?.hasModelResponseEvent, true);
      assert.equal(cancelReport.executionDiagnostics?.toolCallCount, 1);
      assert.equal(cancelReport.executionDiagnostics?.streamIncomplete, true);
      const cancelPids = JSON.parse(cancelPidsRaw) as { childPid: number };
      assert.equal(isProcessGroupAlive(cancelPids.childPid), false);

      // 5. Permission denial preserves diagnostics without changing failure classification.
      const permReport = await runAgentTaskForTest(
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
            extraEnv: { FAKE_CLAUDE_MODE: "stream_permission_denied" },
          },
        },
      );
      assert.equal(permReport.status, "failed");
      assert.equal(permReport.failureCode, "permission_denied");
      assert.equal(isRunReport(permReport), true);
      assert.ok((permReport.permissionDenials?.length ?? 0) > 0);
      assert.equal(permReport.executionDiagnostics?.hasCliInitEvent, true);
      assert.equal(permReport.executionDiagnostics?.hasModelResponseEvent, true);
      assert.deepEqual(permReport.executionDiagnostics?.toolNames, ["Bash"]);

      // 6. Non-zero exit preserves diagnostics & redacts stderr secrets.
      const nonZeroReport = await runAgentTaskForTest(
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
            extraEnv: { FAKE_CLAUDE_MODE: "stream_non_zero_exit" },
          },
        },
      );
      assert.equal(nonZeroReport.status, "failed");
      assert.equal(nonZeroReport.failureCode, "non_zero_exit");
      assert.equal(isRunReport(nonZeroReport), true);
      assert.equal(nonZeroReport.executionDiagnostics?.hasCliInitEvent, true);
      assert.equal(nonZeroReport.executionDiagnostics?.hasModelResponseEvent, true);
      assert.ok((nonZeroReport.executionDiagnostics?.stderrBytes ?? 0) > 0);
      assert.equal(nonZeroReport.executionDiagnostics?.streamIncomplete, true);
      assert.equal(JSON.stringify(nonZeroReport).includes("FAKE_STREAM_NONZERO_987654321"), false);
    });
  });

  it("P0 Streaming & Observability: redacts runtime credentials, gateway URLs, and synthetic secrets across actor.prompt.txt, stream logs, executionDiagnostics, launchSummary, and report.json", async () => {
    await withTempDir(async (tmpDir) => {
      const evidenceBaseDir = path.join(tmpDir, "runs");
      const syntheticCred = "unprefixed_stream_secret_token_99887766";
      const syntheticHost = "private-stream-gw.internal.example";
      const syntheticGatewayUrl = `https://${syntheticHost}/anthropic`;
      const syntheticPromptSecret = ["sk", "ant", "FAKE_PROMPT_SECRET_55443322"].join("-");
      const syntheticEventSecret = ["sk", "ant", "FAKE_STREAM_EVENT_KEY_11223344"].join("-");

      const gatewayProfile: ExecutionProfile = {
        ...makeDeveloperProfile({ viaGateway: true, strictModelVerification: false }),
        connection: {
          name: "stream-secret-gateway",
          provider: "gemini_via_compatible_gateway",
          protocol: "anthropic_messages_compatible",
          baseUrl: null,
          baseUrlEnvVar: "SOLOFORGE_STREAM_GW_URL",
          authType: "auth_token_env",
          credentialEnvVar: "SOLOFORGE_STREAM_GW_TOKEN",
          viaGateway: true,
          gatewayName: "StreamSecretGW",
          declaredUpstream: "Google Gemini",
          trustsUpstreamModelHeader: false,
        },
      };
      const envSource: NodeJS.ProcessEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_STREAM_GW_URL: syntheticGatewayUrl,
        SOLOFORGE_STREAM_GW_TOKEN: syntheticCred,
      };

      // First create a ready Designer report whose requirementSummary contains a synthetic secret to verify actor.prompt.txt redaction.
      const readyDesign = await runDesignAnalysisForTest(
        {
          designerProfile: makeDesignerProfile({ strictModelVerification: false }),
          evidenceBaseDir,
          designerEnvSource: { SOLOFORGE_CODEX_DESIGNER_KEY: "sk-synthetic-designer-redaction-key" },
          explicitRealExecutionAuthorized: true,
        },
        {
          adapterHooks: {
            fakeCliInvocation: fakeCodexInvocation({ FAKE_CODEX_MODE: "design_ready" }),
          },
        },
      );
      assert.equal(readyDesign.status, "passed");
      const taintedDesign: DesignReport = {
        ...readyDesign,
        design: {
          ...readyDesign.design!,
          requirementSummary: `${readyDesign.design!.requirementSummary} (debug=${syntheticPromptSecret} gw=${syntheticGatewayUrl})`,
        },
      };

      const report = await runAgentTaskForTest(
        {
          profile: gatewayProfile,
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
          designReport: taintedDesign,
        },
        {
          envSource,
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "stream_secret_in_events" },
          },
        },
      );
      assert.equal(report.status, "passed");
      assert.equal(isRunReport(report), true);
      assert.ok(report.executionDiagnostics !== undefined && report.executionDiagnostics !== null);

      // launchSummary MUST list env var names only, NEVER values.
      assert.ok(report.executionDiagnostics.launchSummary.envVarNames.includes("ANTHROPIC_AUTH_TOKEN"));
      assert.ok(report.executionDiagnostics.launchSummary.envVarNames.includes("ANTHROPIC_BASE_URL"));

      // Verify zero secret leakage across in-memory report and ALL persisted evidence files (including actor.prompt.txt).
      const reportSerialized = JSON.stringify(report);
      const evidenceFiles = [
        report.evidence.reportPath,
        report.evidence.actorPromptPath,
        report.evidence.actorStdoutPath,
        report.evidence.actorStderrPath,
        report.evidence.diffPath,
        report.evidence.baselineVerifierPath,
        report.evidence.candidateVerifierPath,
        report.evidence.cleanReplayVerifierPath,
      ].filter((p): p is string => typeof p === "string");
      assert.equal(evidenceFiles.length, 8);

      for (const secret of [syntheticCred, syntheticHost, syntheticPromptSecret, syntheticEventSecret]) {
        assert.equal(reportSerialized.includes(secret), false, `In-memory report leaked ${secret}`);
      }
      for (const relPath of evidenceFiles) {
        const content = await readFile(resolveEvidencePath(evidenceBaseDir, relPath), "utf8");
        for (const secret of [syntheticCred, syntheticHost, syntheticPromptSecret, syntheticEventSecret]) {
          assert.equal(content.includes(secret), false, `${relPath} leaked ${secret}`);
        }
      }
      const promptContent = await readFile(
        resolveEvidencePath(evidenceBaseDir, report.evidence.actorPromptPath!),
        "utf8",
      );
      assert.match(promptContent, /\[REDACTED\]/);
    });
  });

  it("P1-1 Regression: blocks trailing incomplete fragments, invalid/conflicting/duplicate results after early success while preserving single-JSON, intermediate noise, and log-truncation distinction", async () => {
    // Unit checks on parser & parseClaudeCodeJsonOutput
    // 1. Success result followed by trailing incomplete error fragment -> rejected
    const trailingAfterSuccess = [
      JSON.stringify({ type: "system", subtype: "init" }),
      JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok", usage: { input_tokens: 10, output_tokens: 5 } }),
      '{"type":"result","subtype":"error_during_execution","is_error":true,"errors":["cut off',
    ].join("\n");
    const trailParser = createClaudeStreamJsonParser();
    trailParser.pushChunk(trailingAfterSuccess, 15);
    trailParser.finish(20);
    const trailSnap = trailParser.getSnapshot();
    assert.equal(trailSnap.hasFinalResultEvent, true);
    assert.equal(trailSnap.hasIncompleteTrailingFragment, true);
    assert.equal(trailSnap.hasPostResultAnomaly, true);
    assert.ok(trailSnap.streamIntegrityViolations.includes("incomplete_trailing_fragment"));
    assert.ok(trailSnap.streamIntegrityViolations.includes("post_result_anomaly"));
    assert.equal(parseClaudeCodeJsonOutput(trailingAfterSuccess, 1, null, "fake_cli"), null);

    // 2. Contradictory single result headers -> rejected
    const contradictorySingleA = JSON.stringify({
      type: "result",
      subtype: "error_during_execution",
      is_error: false,
      result: "contradictory",
    });
    const contradictorySingleB = JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: true,
      result: "contradictory",
    });
    assert.equal(parseClaudeCodeJsonOutput(contradictorySingleA, 1, null, "fake_cli"), null);
    assert.equal(parseClaudeCodeJsonOutput(contradictorySingleB, 1, null, "fake_cli"), null);

    // 3. Error result followed by later success result -> conflicting terminal state, error not masked
    const errorThenSuccess = [
      JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "failed first" }),
      JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "masked success" }),
    ].join("\n") + "\n";
    const conflictParser = createClaudeStreamJsonParser();
    conflictParser.pushChunk(errorThenSuccess, 10);
    conflictParser.finish(12);
    const conflictSnap = conflictParser.getSnapshot();
    assert.equal(conflictSnap.validResultEventCount, 2);
    assert.equal(conflictSnap.hasDuplicateResultEvent, true);
    assert.equal(conflictSnap.hasConflictingTerminalResult, true);
    assert.equal(conflictSnap.hasErrorResultEvent, true);
    assert.equal(parseClaudeCodeJsonOutput(errorThenSuccess, 1, null, "fake_cli"), null);

    // 4. Post-result non-result error event -> post_result_anomaly
    const successThenPostError = [
      JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok" }),
      JSON.stringify({ type: "error", error: { message: "late stream error" } }),
    ].join("\n") + "\n";
    assert.equal(parseClaudeCodeJsonOutput(successThenPostError, 1, null, "fake_cli"), null);

    // 5. Normal intermediate non-JSON noise BEFORE a clean single result -> still allowed
    const intermediateNoise = [
      JSON.stringify({ type: "system", subtype: "init" }),
      "INTERMEDIATE_STD_NOISE_BEFORE_RESULT",
      JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "clean result", usage: { input_tokens: 50, output_tokens: 10 } }),
    ].join("\n") + "\n";
    const noiseParsed = parseClaudeCodeJsonOutput(intermediateNoise, 1, null, "fake_cli");
    assert.ok(noiseParsed !== null);
    assert.equal(noiseParsed.textResponse, "clean result");

    // Fake CLI end-to-end verification
    await withTempDir(async (tmpDir) => {
      const evidenceBaseDir = path.join(tmpDir, "runs");
      const envSource: NodeJS.ProcessEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_DEV_SECRET: "sk-synthetic-p1-1-key-0001",
      };

      const runMode = async (mode: string, profileOverride?: ExecutionProfile) =>
        runAgentTaskForTest(
          {
            profile: profileOverride ?? makeDeveloperProfile({ strictModelVerification: false }),
            explicitRealExecutionAuthorized: true,
            evidenceBaseDir,
          },
          {
            envSource,
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CLAUDE_SCRIPT],
              extraEnv: { FAKE_CLAUDE_MODE: mode },
            },
          },
        );

      // E2E 1: Early success result + trailing incomplete error fragment -> MUST fail with streamIncomplete=true
      const trailingReport = await runMode("stream_success_then_incomplete_trailing");
      assert.equal(trailingReport.status, "failed");
      assert.equal(trailingReport.failureCode, "corrupted_output");
      assert.equal(isRunReport(trailingReport), true);
      assert.equal(trailingReport.executionDiagnostics?.hasFinalResultEvent, true);
      assert.equal(trailingReport.executionDiagnostics?.streamIncomplete, true);
      assert.equal(trailingReport.executionDiagnostics?.logTruncated, false);
      assert.match(trailingReport.sanitizedError ?? "", /incomplete_trailing_fragment/);
      // Schema guard: a passed report with streamIncomplete=true MUST be rejected by isRunReport
      assert.equal(
        isRunReport({
          ...trailingReport,
          status: "passed",
          failureCode: null,
          sanitizedError: null,
        }),
        false,
      );

      // E2E 2: Early success result + conflicting error result -> MUST fail
      const conflictingReport = await runMode("stream_success_then_conflicting_error_result");
      assert.equal(conflictingReport.status, "failed");
      assert.equal(conflictingReport.failureCode, "corrupted_output");
      assert.equal(isRunReport(conflictingReport), true);
      assert.equal(conflictingReport.executionDiagnostics?.streamIncomplete, true);
      assert.match(conflictingReport.sanitizedError ?? "", /conflicting_terminal_result/);

      // E2E 3: Duplicate success result events -> MUST fail
      const duplicateReport = await runMode("stream_duplicate_success_result");
      assert.equal(duplicateReport.status, "failed");
      assert.equal(duplicateReport.failureCode, "corrupted_output");
      assert.equal(isRunReport(duplicateReport), true);
      assert.equal(duplicateReport.executionDiagnostics?.streamIncomplete, true);
      assert.match(duplicateReport.sanitizedError ?? "", /duplicate_result_event/);

      // E2E 4: Early success result + invalid result event -> MUST fail
      const invalidTerminalReport = await runMode("stream_success_then_invalid_result");
      assert.equal(invalidTerminalReport.status, "failed");
      assert.equal(invalidTerminalReport.failureCode, "corrupted_output");
      assert.equal(isRunReport(invalidTerminalReport), true);
      assert.equal(invalidTerminalReport.executionDiagnostics?.streamIncomplete, true);
      assert.match(invalidTerminalReport.sanitizedError ?? "", /invalid_result_event/);

      // E2E 5: Pretty-printed single JSON compatibility remains intact
      const prettySingleReport = await runMode("stream_pretty_single_json_valid");
      assert.equal(prettySingleReport.status, "passed");
      assert.equal(isRunReport(prettySingleReport), true);
      assert.equal(prettySingleReport.executionDiagnostics?.outputFormat, "json");
      assert.equal(prettySingleReport.executionDiagnostics?.hasFinalResultEvent, true);
      assert.equal(prettySingleReport.executionDiagnostics?.streamIncomplete, false);
      assert.equal(prettySingleReport.executionDiagnostics?.hasModelResponseEvent, true);
      assert.ok(prettySingleReport.executionDiagnostics?.firstModelResponseMs !== null);

      // E2E 6: Bounded log truncation (logTruncated=true) with clean complete stream remains distinct from streamIncomplete
      const baseDevProfile = makeDeveloperProfile({ strictModelVerification: false });
      const logTruncatedReport = await runMode("stream_verbose_log_truncated_with_result", {
        ...baseDevProfile,
        policy: { ...baseDevProfile.policy, maxOutputBytes: 4096 },
      });
      assert.equal(logTruncatedReport.status, "passed");
      assert.equal(isRunReport(logTruncatedReport), true);
      assert.equal(logTruncatedReport.executionDiagnostics?.logTruncated, true);
      assert.equal(logTruncatedReport.executionDiagnostics?.streamIncomplete, false);
    });
  });

  it("P1-2 Regression: accumulates, redacts, and deduplicates permission denials across system/result events without allowing later success to overwrite or losing evidence under timeout/cancel/unconfirmed_exit", async () => {
    // Unit check: permission denial accumulation, deduplication, redaction, and cap
    const unitSecret = "synth_perm_secret_99887766";
    const unitParser = createClaudeStreamJsonParser({
      extraSecrets: [unitSecret],
      maxTrackedPermissionDenials: 3,
    });
    unitParser.pushChunk(
      [
        JSON.stringify({ type: "system", subtype: "permission_denied", tool_name: "Bash", reason: `Blocked ${unitSecret}` }),
        JSON.stringify({ type: "system", subtype: "permission_denied", tool_name: "Bash", reason: `Blocked ${unitSecret}` }),
        JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, permission_denials: [{ tool_name: "WebFetch", reason: "Disallowed" }, { tool_name: "Bash", reason: `Blocked ${unitSecret}` }] }),
        JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok", permission_denials: [{ tool_name: "Write", reason: "Denied" }, { tool_name: "NotebookEdit", reason: "Over cap" }] }),
      ].join("\n") + "\n",
      10,
    );
    unitParser.finish(15);
    const unitSnap = unitParser.getSnapshot();
    assert.equal(unitSnap.permissionDenials.length, 3);
    assert.equal(unitSnap.permissionDenials[0], "Bash: Blocked [REDACTED]");
    assert.equal(unitSnap.permissionDenials[1], "WebFetch: Disallowed");
    assert.equal(unitSnap.permissionDenials[2], "Write: Denied");
    assert.equal(unitSnap.permissionDenials.some((d) => d.includes(unitSecret)), false);
    assert.ok(MAX_TRACKED_PERMISSION_DENIALS >= 50);

    // Fake CLI end-to-end verification
    await withTempDir(async (tmpDir) => {
      const evidenceBaseDir = path.join(tmpDir, "runs");
      const runtimeCred = "synth-perm-e2e-cred-alpha-776655";
      const fakeNestedKey = ["sk", "ant", "FAKE_PERM_DENIAL_SECRET_778899"].join("-");
      const envSource: NodeJS.ProcessEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_DEV_SECRET: runtimeCred,
      };

      // E2E 1: system:permission_denied (duplicated, with secrets) followed by later success result -> MUST fail as permission_denied with deduplicated redacted denial
      const sysDenialReport = await runAgentTaskForTest(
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
            extraEnv: { FAKE_CLAUDE_MODE: "stream_system_permission_denied_then_success" },
          },
        },
      );
      assert.equal(sysDenialReport.status, "failed");
      assert.equal(sysDenialReport.failureCode, "permission_denied");
      assert.equal(isRunReport(sysDenialReport), true);
      assert.equal(sysDenialReport.permissionDenials?.length, 1);
      assert.match(sysDenialReport.permissionDenials?.[0] ?? "", /^Bash: Disallowed Bash call with cred=\[REDACTED\]/);
      const sysSerialized = JSON.stringify(sysDenialReport);
      assert.equal(sysSerialized.includes(runtimeCred), false);
      assert.equal(sysSerialized.includes(fakeNestedKey), false);

      // E2E 2: Early result with permission_denials followed by later success result with permission_denials: [] -> MUST NOT overwrite
      const resDenialReport = await runAgentTaskForTest(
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
            extraEnv: { FAKE_CLAUDE_MODE: "stream_result_permission_denied_then_success" },
          },
        },
      );
      assert.equal(resDenialReport.status, "failed");
      assert.equal(resDenialReport.failureCode, "permission_denied");
      assert.equal(isRunReport(resDenialReport), true);
      assert.deepEqual(resDenialReport.permissionDenials, ["WebFetch: Blocked by --disallowed-tools"]);

      // E2E 3: system:permission_denied followed by timeout -> preserves timed_out precedence AND retains observed permissionDenials
      const timeoutPidFile = path.join(tmpDir, "perm-timeout.pid.json");
      const timeoutWithDenial = await runAgentTaskForTest(
        {
          profile: makeDeveloperProfile({ timeoutMs: 350, killGraceMs: 120 }),
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
        },
        {
          envSource,
          childPidFile: timeoutPidFile,
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "stream_permission_denied_then_hang" },
          },
        },
      );
      assert.equal(timeoutWithDenial.status, "timed_out");
      assert.equal(timeoutWithDenial.failureCode, "timed_out");
      assert.equal(isRunReport(timeoutWithDenial), true);
      assert.equal(timeoutWithDenial.permissionDenials?.length, 1);
      assert.match(timeoutWithDenial.permissionDenials?.[0] ?? "", /^Bash: Blocked Bash before hang \(\[REDACTED\]\)$/);
      assert.equal(JSON.stringify(timeoutWithDenial).includes(runtimeCred), false);
      const timeoutPids = JSON.parse(await readFile(timeoutPidFile, "utf8")) as { childPid: number };
      assert.equal(isProcessGroupAlive(timeoutPids.childPid), false);

      // E2E 4: system:permission_denied followed by active cancel -> preserves cancelled precedence AND retains observed permissionDenials
      const cancelPidFile = path.join(tmpDir, "perm-cancel.pid.json");
      const cancelController = new AbortController();
      const cancelPromise = runAgentTaskForTest(
        {
          profile: makeDeveloperProfile({ timeoutMs: 5000, killGraceMs: 120 }),
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
          signal: cancelController.signal,
        },
        {
          envSource,
          childPidFile: cancelPidFile,
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "stream_permission_denied_then_hang" },
          },
        },
      );
      const cancelPidRaw = await waitForFile(cancelPidFile, 3000);
      const cancelPids = JSON.parse(cancelPidRaw) as { childPid: number };
      await new Promise((resolve) => setTimeout(resolve, 40));
      cancelController.abort();
      const cancelWithDenial = await cancelPromise;
      assert.equal(cancelWithDenial.status, "cancelled");
      assert.equal(cancelWithDenial.failureCode, "cancelled");
      assert.equal(isRunReport(cancelWithDenial), true);
      assert.equal(cancelWithDenial.permissionDenials?.length, 1);
      assert.match(cancelWithDenial.permissionDenials?.[0] ?? "", /^Bash: Blocked Bash before hang \(\[REDACTED\]\)$/);
      assert.equal(isProcessGroupAlive(cancelPids.childPid), false);

      // E2E 5: system:permission_denied followed by unconfirmed_exit -> preserves blocked/unconfirmed_exit precedence AND retains observed permissionDenials
      const unconfirmedEvidenceDir = path.join(tmpDir, "runs-unconfirmed");
      const unconfirmedBaseProfile = makeDeveloperProfile({ timeoutMs: 250, killGraceMs: 80 });
      const unconfirmedWithDenial = await runAgentTaskForTest(
        {
          profile: {
            ...unconfirmedBaseProfile,
            policy: { ...unconfirmedBaseProfile.policy, confirmExitTimeoutMs: 120 },
          },
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir: unconfirmedEvidenceDir,
        },
        {
          envSource,
          confirmExitProbe: async () => false,
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "stream_permission_denied_then_hang" },
          },
        },
      );
      assert.equal(unconfirmedWithDenial.status, "blocked");
      assert.equal(unconfirmedWithDenial.failureCode, "exit_unconfirmed");
      assert.equal(isRunReport(unconfirmedWithDenial), true);
      assert.equal(unconfirmedWithDenial.permissionDenials?.length, 1);
      assert.match(unconfirmedWithDenial.permissionDenials?.[0] ?? "", /^Bash: Blocked Bash before hang \(\[REDACTED\]\)$/);
      const lockState = await readWriterLockState(unconfirmedEvidenceDir);
      assert.ok(lockState !== null);
      assert.equal(lockState.status, "blocked_unconfirmed_exit");
    });
  });

  it("P2-1 Regression: excludes non-init system events from cliInit and rejects auth-error assistant, stream_event:error, and zero-token error results as model responses without fabricating response time", async () => {
    // Unit tests for strict init and model response classification
    const errOnlyParser = createClaudeStreamJsonParser();
    errOnlyParser.pushChunk(`${JSON.stringify({ type: "system", subtype: "api_retry", attempt: 1 })}\n`, 10);
    errOnlyParser.pushChunk(`${JSON.stringify({ type: "system", subtype: "permission_denied", tool_name: "Bash" })}\n`, 15);
    errOnlyParser.pushChunk(
      `${JSON.stringify({
        type: "assistant",
        error: "authentication_failed",
        message: { role: "assistant", content: [{ type: "text", text: "Invalid API key" }] },
      })}\n`,
      20,
    );
    errOnlyParser.pushChunk(
      `${JSON.stringify({
        type: "stream_event",
        subtype: "error",
        event: { type: "error", error: { type: "authentication_error" } },
      })}\n`,
      25,
    );
    errOnlyParser.pushChunk(
      `${JSON.stringify({ type: "stream_event", event: { type: "ping" } })}\n`,
      30,
    );
    errOnlyParser.pushChunk(
      `${JSON.stringify({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        result: "Failed before model response",
        usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        modelUsage: { "gemini-2.5-pro": { inputTokens: 0, outputTokens: 0, costUSD: 0 } },
      })}\n`,
      35,
    );
    errOnlyParser.finish(40);
    const errSnap = errOnlyParser.getSnapshot();
    assert.equal(errSnap.hasCliInitEvent, false);
    assert.equal(errSnap.firstCliInitMs, null);
    assert.equal(errSnap.hasModelResponseEvent, false);
    assert.equal(errSnap.firstModelResponseMs, null);

    // Unit test: init after api_retry and valid assistant after auth/stream errors record ONLY valid timestamps
    const delayedValidParser = createClaudeStreamJsonParser();
    delayedValidParser.pushChunk(`${JSON.stringify({ type: "system", subtype: "api_retry", attempt: 1 })}\n`, 10);
    delayedValidParser.pushChunk(`${JSON.stringify({ type: "system", subtype: "init", session_id: "s-late" })}\n`, 45);
    delayedValidParser.pushChunk(`${JSON.stringify({ type: "assistant", error: "rate_limit", message: { content: [{ type: "text", text: "retry" }] } })}\n`, 55);
    delayedValidParser.pushChunk(`${JSON.stringify({ type: "stream_event", event: { type: "error", error: { type: "overloaded" } } })}\n`, 60);
    delayedValidParser.pushChunk(`${JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Real response" }] } })}\n`, 95);
    delayedValidParser.finish(100);
    const delayedSnap = delayedValidParser.getSnapshot();
    assert.equal(delayedSnap.hasCliInitEvent, true);
    assert.equal(delayedSnap.firstCliInitMs, 45);
    assert.equal(delayedSnap.hasModelResponseEvent, true);
    assert.equal(delayedSnap.firstModelResponseMs, 95);

    // Unit test: error result WITH positive token usage DOES confirm model response at its event time
    const positiveTokenErrorParser = createClaudeStreamJsonParser();
    positiveTokenErrorParser.pushChunk(
      `${JSON.stringify({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        result: "Aborted mid-generation",
        usage: { input_tokens: 240, output_tokens: 35 },
      })}\n`,
      80,
    );
    positiveTokenErrorParser.finish(85);
    const posErrSnap = positiveTokenErrorParser.getSnapshot();
    assert.equal(posErrSnap.hasModelResponseEvent, true);
    assert.equal(posErrSnap.firstModelResponseMs, 80);

    // Fake CLI E2E: stream_non_init_and_error_events -> never marks init or modelResponse and never fabricates timestamps
    await withTempDir(async (tmpDir) => {
      const evidenceBaseDir = path.join(tmpDir, "runs");
      const envSource: NodeJS.ProcessEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_DEV_SECRET: "sk-synthetic-p2-1-key-0001",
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
            extraEnv: { FAKE_CLAUDE_MODE: "stream_non_init_and_error_events" },
          },
        },
      );
      assert.equal(report.status, "failed");
      assert.equal(isRunReport(report), true);
      assert.equal(report.executionDiagnostics?.eventCount, 4);
      assert.equal(report.executionDiagnostics?.lastEventType, "result:error_during_execution");
      assert.equal(report.executionDiagnostics?.hasCliInitEvent, false);
      assert.equal(report.executionDiagnostics?.firstCliInitMs, null);
      assert.equal(report.executionDiagnostics?.hasModelResponseEvent, false);
      assert.equal(report.executionDiagnostics?.firstModelResponseMs, null);
      assert.equal(report.executionDiagnostics?.hasFinalResultEvent, true);
    });
  });

  it("P2-2 Regression: bounds seenToolUseIds with FIFO sliding-window deduplication and toolNames/denials caps without affecting final result parsing or process cleanup", async () => {
    // Unit test 1: Default MAX_TRACKED_TOOL_USE_IDS cap with paired stream_event + assistant duplicates and oversized IDs
    const totalUniqueTools = MAX_TRACKED_TOOL_USE_IDS + 250;
    const boundedParser = createClaudeStreamJsonParser();
    boundedParser.pushChunk(`${JSON.stringify({ type: "system", subtype: "init" })}\n`, 1);
    for (let i = 0; i < totalUniqueTools; i += 1) {
      const id = i === 0 ? `oversized_${"x".repeat(400)}_${String(i)}` : `toolu_bound_${String(i)}`;
      const toolName = `Tool_${String(i % 65)}`;
      boundedParser.pushChunk(
        `${JSON.stringify({
          type: "stream_event",
          event: { type: "content_block_start", content_block: { type: "tool_use", id, name: toolName } },
        })}\n`,
        2,
      );
      // Immediate duplicate from assistant event MUST be deduplicated within the sliding window
      boundedParser.pushChunk(
        `${JSON.stringify({
          type: "assistant",
          message: { role: "assistant", content: [{ type: "tool_use", id, name: toolName }] },
        })}\n`,
        2,
      );
    }
    // Replaying a recent ID still inside the sliding window MUST NOT increment toolCallCount
    boundedParser.pushChunk(
      `${JSON.stringify({
        type: "assistant",
        message: { role: "assistant", content: [{ type: "tool_use", id: `toolu_bound_${String(totalUniqueTools - 1)}`, name: "Tool_0" }] },
      })}\n`,
      3,
    );
    const snapBeforeOldReplay = boundedParser.getSnapshot();
    assert.equal(snapBeforeOldReplay.trackedToolUseIdCount, MAX_TRACKED_TOOL_USE_IDS);
    assert.equal(snapBeforeOldReplay.toolUseIdDedupEvictions, 250);
    assert.equal(snapBeforeOldReplay.toolCallCount, totalUniqueTools);
    assert.equal(snapBeforeOldReplay.toolNames.length, 50);

    // Replaying an evicted oldest ID follows documented FIFO sliding-window semantics (treated as new rather than unbounded memory)
    boundedParser.pushChunk(
      `${JSON.stringify({
        type: "assistant",
        message: { role: "assistant", content: [{ type: "tool_use", id: `oversized_${"x".repeat(400)}_0`, name: "Tool_0" }] },
      })}\n`,
      4,
    );
    boundedParser.pushChunk(
      `${JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "Completed cleanly after bounded high-volume stream.",
        usage: { input_tokens: 900, output_tokens: 200 },
      })}\n`,
      5,
    );
    boundedParser.finish(6);
    const finalSnap = boundedParser.getSnapshot();
    assert.equal(finalSnap.trackedToolUseIdCount, MAX_TRACKED_TOOL_USE_IDS);
    assert.equal(finalSnap.toolUseIdDedupEvictions, 251);
    assert.equal(finalSnap.toolCallCount, totalUniqueTools + 1);
    assert.equal(finalSnap.streamIntegrityViolations.length, 0);
    const finalRes = boundedParser.getFinalResult(1, null, "fake_cli");
    assert.ok(finalRes !== null);
    assert.equal(finalRes.textResponse, "Completed cleanly after bounded high-volume stream.");

    // Fake CLI E2E: high-volume stream (> MAX_TRACKED_TOOL_USE_IDS paired calls) passes cleanly with confirmed process exit
    await withTempDir(async (tmpDir) => {
      const evidenceBaseDir = path.join(tmpDir, "runs");
      const envSource: NodeJS.ProcessEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_DEV_SECRET: "sk-synthetic-p2-2-key-0001",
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
            extraEnv: { FAKE_CLAUDE_MODE: "stream_high_volume_tool_calls" },
          },
        },
      );
      assert.equal(report.status, "passed");
      assert.equal(isRunReport(report), true);
      assert.equal(report.actorExecution?.exitConfirmed, true);
      assert.equal(report.executionDiagnostics?.toolCallCount, 2200);
      assert.deepEqual(report.executionDiagnostics?.toolNames, ["Read", "Edit"]);
      assert.equal(report.executionDiagnostics?.hasFinalResultEvent, true);
      assert.equal(report.executionDiagnostics?.streamIncomplete, false);
    });
  });
});
