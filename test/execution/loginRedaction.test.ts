import { withTempDir } from "../helpers/tempDir.js";
import assert from "node:assert/strict";
import { chmod, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { CodexCliAdapter, evaluateCodexAccountSessionLoginStatus } from "../../src/adapters/codexCliAdapter.js";
import { runDesignAnalysisForTest } from "../../src/roles/designRunner.js";
import { loadExecutionProfileFromFile, type ExecutionProfile } from "../../src/config/executionConfig.js";
import { redactText } from "../../src/security/redaction.js";
import { runAdapterPreflight } from "../../src/orchestration/runner.js";
import { type DesignReport } from "../../src/types.js";
import { readWriterLockState } from "../../src/storage/writerLock.js";

import { CODEX_DESIGNER_CHATGPT_CONFIG, fakeCodexInvocation } from "../helpers/collabFixture.js";

describe("V01-C2 Multi-Role Collaboration, Shared Acceptance Basis & Independence", () => {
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
});
