import { withTempDir } from "../helpers/tempDir.js";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { ClaudeCodeAdapter, parseClaudeCodeJsonOutput } from "../../src/adapters/claudeCodeAdapter.js";
import {
  applyExecutionProfileOverrides, createDefaultMockProfile, inspectCredentialReference, loadExecutionProfileFromFile,
  resolveCredentialValueForIsolatedChild,
  validateExecutionProfile, type ExecutionProfile,
} from "../../src/config/executionConfig.js";
import { executeProcess } from "../../src/adapters/processExecutor.js";
import { redactText, resolveEvidencePath } from "../../src/security/redaction.js";
import {
  buildRealExecutionDisclosure, listRunIds, readRunReport, runAdapterPreflight, runAgentTaskForTest,
} from "../../src/orchestration/runner.js";
import { isRunReport } from "../../src/types.js";
import {
  applyDeliveredPatchToCleanWorkspace, captureWorkspaceSnapshot, computeWorkspaceDiff,
} from "../../src/workspace/workspaceDiff.js";

const TEST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..");
const CLI_SCRIPT = path.resolve(TEST_DIR, "..", "src", "cli.js");
const FAKE_CLAUDE_SCRIPT = path.resolve(TEST_DIR, "fakeClaudeCli.js");
const V01B2_EXAMPLE_CONFIG = path.join(
  REPO_ROOT,
  "test",
  "fixtures",
  "examples",
  "v01b2-real-execution-config.example.json",
);

function makeAuthTokenGatewayProfile(overrides?: {
  readonly allowRealExecution?: boolean;
  readonly allowSendRepoContent?: boolean;
  readonly strictModelVerification?: boolean;
  readonly baseUrl?: string | null;
  readonly baseUrlEnvVar?: string | null;
}): ExecutionProfile {
  return {
    role: "developer",
    tool: {
      kind: "claude_code_cli",
      executable: "claude",
      minVersion: "2.0.0",
    },
    connection: {
      name: "local-gemini-compatible-gateway",
      provider: "gemini_via_compatible_gateway",
      protocol: "anthropic_messages_compatible",
      baseUrl: overrides?.baseUrl ?? null,
      ...(overrides?.baseUrlEnvVar !== undefined
        ? { baseUrlEnvVar: overrides.baseUrlEnvVar }
        : { baseUrlEnvVar: "SOLOFORGE_TEST_GATEWAY_BASE_URL" }),
      authType: "auth_token_env",
      credentialEnvVar: "SOLOFORGE_TEST_GATEWAY_AUTH_TOKEN",
      viaGateway: true,
      gatewayName: "test-compatible-gateway",
      declaredUpstream: "gemini-api",
      trustsUpstreamModelHeader: false,
    },
    model: {
      requestedModel: "gemini-2.5-pro",
      expectedModelFamily: "gemini",
      strictModelVerification: overrides?.strictModelVerification ?? false,
    },
    policy: {
      allowRealExecution: overrides?.allowRealExecution ?? true,
      allowSendRepoContent: overrides?.allowSendRepoContent ?? true,
      workspaceMode: "disposable_temp_fixture",
      permissionMode: "acceptEdits",
      allowedTools: ["Read", "Edit"],
      disallowedTools: ["Bash", "PowerShell", "WebFetch", "WebSearch", "Write", "NotebookEdit"],
      isolationMode: "supervised_degraded",
      timeoutMs: 15_000,
      killGraceMs: 300,
      confirmExitTimeoutMs: 1500,
      maxOutputBytes: 256 * 1024,
      maxBudgetUsd: 0.5,
      maxCliLaunches: 1,
    },
  };
}

describe("V01-B2 Real Execution Preparation, Gateway Auth & Disclosure", () => {
  it("blocks malformed header credentials before dispatch and on direct execution without disclosing values", async () => {
    const profile = makeAuthTokenGatewayProfile();
    const key = "SOLOFORGE_TEST_GATEWAY_AUTH_TOKEN";
    const marker = "offline-marker-123";
    const pasted = `\x1b[200~${marker}\x1b[201~`;
    for (const authType of ["auth_token_env", "api_key_env"] as const) {
      const connection = { ...profile.connection, authType };
      for (const value of [pasted, `${marker}\x7f`, `\t${marker}`, `${marker}\r\n`, `${marker}\x00`,
        `${marker}\u200b`, `${marker} 中文`, `Bearer ${marker}`]) {
        const env = { [key]: value };
        const check = inspectCredentialReference(connection, env);
        assert.equal(check.present, true);
        assert.equal(check.valid, false);
        assert.equal(JSON.stringify(check).includes(marker), false);
        assert.equal(resolveCredentialValueForIsolatedChild(connection, env), null);
      }
      const valid = { [key]: "  Demo+token/abc==  " };
      assert.equal(inspectCredentialReference(connection, valid).valid, true);
      assert.equal(resolveCredentialValueForIsolatedChild(connection, valid), "Demo+token/abc==");
    }
    await withTempDir(async root => {
      const envSource = { PATH: process.env["PATH"] ?? "", [key]: pasted,
        SOLOFORGE_TEST_GATEWAY_BASE_URL: "https://gateway.example.invalid" };
      const internalHooks = { fakeCliInvocation: { executable: process.execPath, prefixArgs: [FAKE_CLAUDE_SCRIPT] } };
      const pre = await runAdapterPreflight(profile, { envSource, internalHooks, evidenceBaseDir: root });
      assert.equal(pre.status, "config_missing");
      assert.ok(pre.issues.some(i => i.code === "invalid_credential_env"));
      assert.equal(JSON.stringify(pre).includes(marker), false);
      const result = await new ClaudeCodeAdapter().execute({
        runId: "invalid-header", workspaceDir: root, isolatedConfigDir: root, taskPrompt: "Check fixture",
        allowedPaths: ["src/tags.mjs"], profile, explicitRealExecutionAuthorized: true, envSource, internalHooks,
      });
      assert.equal(result.outcome, "failed");
      assert.equal(result.usage.cliLaunchCount, 0);
      assert.equal(result.processResult.summary.pid, null);
      assert.equal(JSON.stringify(result).includes(marker), false);
    });
  });

  it("validates connection.baseUrlEnvVar and blocks missing or invalid gateway endpoint env values without leaking URLs", async () => {
    const baseProfile = makeAuthTokenGatewayProfile();
    assert.equal(validateExecutionProfile(baseProfile).valid, true);

    // Reject literal URL inside baseUrlEnvVar
    const literalInEnvVar = validateExecutionProfile({
      ...baseProfile,
      connection: {
        ...baseProfile.connection,
        baseUrlEnvVar: "https://gateway.example.invalid",
      },
    });
    assert.equal(literalInEnvVar.valid, false);
    assert.ok(literalInEnvVar.errors.some((e) => e.includes("baseUrlEnvVar")));

    // Reject specifying both baseUrl and baseUrlEnvVar
    const bothEndpoints = validateExecutionProfile({
      ...baseProfile,
      connection: {
        ...baseProfile.connection,
        baseUrl: "https://gateway.example.invalid",
        baseUrlEnvVar: "ANTHROPIC_BASE_URL",
      },
    });
    assert.equal(bothEndpoints.valid, false);
    assert.ok(bothEndpoints.errors.some((e) => e.includes("not both")));

    // Reject viaGateway=true with neither baseUrl nor baseUrlEnvVar
    const noEndpoint = validateExecutionProfile({
      ...baseProfile,
      connection: {
        ...baseProfile.connection,
        baseUrl: null,
        baseUrlEnvVar: null,
      },
    });
    assert.equal(noEndpoint.valid, false);
    assert.ok(noEndpoint.errors.some((e) => e.includes("baseUrl")));

    await withTempDir(async (evidenceBaseDir) => {
      const secretToken = ["fake", "token", "val", "998877"].join("-");

      // Missing baseUrlEnvVar fails preflight with config_missing
      const missingUrlPre = await runAdapterPreflight(baseProfile, {
        evidenceBaseDir,
        envSource: {
          PATH: process.env["PATH"] ?? "",
          SOLOFORGE_TEST_GATEWAY_AUTH_TOKEN: secretToken,
        },
        internalHooks: {
          fakeCliInvocation: { executable: process.execPath, prefixArgs: [FAKE_CLAUDE_SCRIPT] },
        },
      });
      assert.equal(missingUrlPre.status, "config_missing");
      assert.ok(missingUrlPre.issues.some((i) => i.code === "missing_gateway_base_url"));

      // Invalid URL in baseUrlEnvVar fails preflight without echoing raw value
      const badUrlValue = "not-a-valid-gateway-url-secret-host";
      const invalidUrlPre = await runAdapterPreflight(baseProfile, {
        evidenceBaseDir,
        envSource: {
          PATH: process.env["PATH"] ?? "",
          SOLOFORGE_TEST_GATEWAY_BASE_URL: badUrlValue,
          SOLOFORGE_TEST_GATEWAY_AUTH_TOKEN: secretToken,
        },
        internalHooks: {
          fakeCliInvocation: { executable: process.execPath, prefixArgs: [FAKE_CLAUDE_SCRIPT] },
        },
      });
      assert.equal(invalidUrlPre.status, "config_missing");
      assert.ok(invalidUrlPre.issues.some((i) => i.code === "invalid_gateway_base_url"));
      assert.equal(JSON.stringify(invalidUrlPre).includes(badUrlValue), false);
    });
  });

  it("uses --safe-mode (not --bare) for auth_token_env, resolves baseUrlEnvVar, and records connectionProvider on RunReport", async () => {
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const captureFile = path.join(tempRoot, "capture.json");
      const privateGatewayUrl = "https://private-gateway.example.invalid/anthropic";
      const fakeAuthToken = ["fake", "auth", "token", "abc123"].join("-");
      const envSource: NodeJS.ProcessEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_TEST_GATEWAY_BASE_URL: privateGatewayUrl,
        SOLOFORGE_TEST_GATEWAY_AUTH_TOKEN: fakeAuthToken,
      };

      const profile = makeAuthTokenGatewayProfile({ strictModelVerification: false });
      const preflight = await runAdapterPreflight(profile, {
        evidenceBaseDir,
        envSource,
        internalHooks: {
          fakeCliInvocation: { executable: process.execPath, prefixArgs: [FAKE_CLAUDE_SCRIPT] },
        },
      });
      assert.equal(preflight.status, "ready");
      assert.ok(
        preflight.isolationAssessment.cliPermissionRestrictions.enforcedFlags.includes(
          "--safe-mode",
        ),
      );
      assert.equal(
        preflight.isolationAssessment.cliPermissionRestrictions.enforcedFlags.includes("--bare"),
        false,
      );

      const report = await runAgentTaskForTest(
        {
          profile,
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
        },
        {
          envSource,
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: {
              FAKE_CLAUDE_MODE: "fix_valid_verified",
              FAKE_CLAUDE_CAPTURE_FILE: captureFile,
            },
          },
        },
      );

      assert.equal(report.status, "passed");
      assert.equal(report.connectionProvider, "gemini_via_compatible_gateway");
      assert.equal(report.stages?.textResponseSucceeded, true);
      assert.equal(report.stages?.codeModificationSucceeded, true);
      assert.equal(report.stages?.taskVerificationSucceeded, true);
      assert.equal(report.stages?.cleanReplaySucceeded, true);
      assert.equal(isRunReport(report), true);

      const reloaded = await readRunReport(report.runId, evidenceBaseDir);
      assert.equal(reloaded.connectionProvider, "gemini_via_compatible_gateway");
      assert.equal(isRunReport(reloaded), true);

      const capture = JSON.parse(await readFile(captureFile, "utf8")) as {
        argv: string[];
        baseUrl: string | null;
        hasApiKey: boolean;
        hasAuthToken: boolean;
      };
      assert.ok(capture.argv.includes("--safe-mode"));
      assert.equal(capture.argv.includes("--bare"), false);
      assert.ok(capture.argv.includes("--restricted"));
      assert.equal(capture.baseUrl, privateGatewayUrl);
      assert.equal(capture.hasAuthToken, true);
      assert.equal(capture.hasApiKey, false);
    });
  });

  it("marks zero CLI-reported cost as unknown on third-party gateways when tokens were consumed", () => {
    const gatewayZeroCostPayload = JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "Fixed removeEmptyTags.",
      num_turns: 2,
      total_cost_usd: 0,
      model: "gemini-2.5-pro",
      usage: {
        input_tokens: 800,
        output_tokens: 150,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
      permission_denials: [],
    });

    const viaGatewayParsed = parseClaudeCodeJsonOutput(
      gatewayZeroCostPayload,
      1,
      0.5,
      "real_cli",
      { viaGateway: true },
    );
    assert.ok(viaGatewayParsed !== null);
    assert.equal(viaGatewayParsed.usage.totalTokens, 950);
    assert.equal(viaGatewayParsed.cost.totalUsd, null);
    assert.equal(viaGatewayParsed.cost.source, "unknown");

    const directParsed = parseClaudeCodeJsonOutput(
      gatewayZeroCostPayload,
      1,
      0.5,
      "real_cli",
      { viaGateway: false },
    );
    assert.ok(directParsed !== null);
    assert.equal(directParsed.cost.totalUsd, 0);
    assert.equal(directParsed.cost.source, "cli_reported");
  });

  it("builds pre-execution disclosure with exact fictional fixture payload and never leaks env secrets or private URLs", async () => {
    await withTempDir(async (evidenceBaseDir) => {
      const privateGatewayUrl = "https://secret-internal-gateway.corp.invalid/v1";
      const fakeAuthToken = ["fake", "disclosure", "secret", "token"].join("-");
      const envSource: NodeJS.ProcessEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_TEST_GATEWAY_BASE_URL: privateGatewayUrl,
        SOLOFORGE_TEST_GATEWAY_AUTH_TOKEN: fakeAuthToken,
      };
      const profile = makeAuthTokenGatewayProfile({
        allowRealExecution: false,
        allowSendRepoContent: false,
        strictModelVerification: true,
      });
      const preflight = await runAdapterPreflight(profile, {
        evidenceBaseDir,
        envSource,
        internalHooks: {
          fakeCliInvocation: { executable: process.execPath, prefixArgs: [FAKE_CLAUDE_SCRIPT] },
        },
      });
      const disclosure = buildRealExecutionDisclosure(profile, preflight, envSource);

      assert.equal(disclosure.authorization.readyForUserApproval, true);
      assert.equal(disclosure.authorization.profileAllowRealExecution, false);
      assert.equal(disclosure.authorization.profileAllowSendRepoContent, false);
      assert.equal(disclosure.bounds.maxCliLaunches, 1);
      assert.equal(disclosure.bounds.autoRetryEnabled, false);
      assert.equal(disclosure.bounds.hardBudgetCapEnforced, false);
      assert.equal(disclosure.connection.provider, "gemini_via_compatible_gateway");
      assert.equal(disclosure.connection.endpointSource, "env");
      assert.equal(disclosure.connection.endpointReady, true);
      assert.equal(disclosure.connection.credentialPresent, true);
      assert.deepEqual(disclosure.fixturePayload.allowedPaths, ["src/tags.mjs"]);
      assert.equal(disclosure.fixturePayload.files.length, 3);
      assert.ok(disclosure.fixturePayload.taskPrompt.includes("removeEmptyTags"));

      const serialized = JSON.stringify(disclosure);
      assert.equal(serialized.includes(privateGatewayUrl), false);
      assert.equal(serialized.includes(fakeAuthToken), false);
    });
  });

  it("validates v01b2 example config, keeps real execution fail-closed, and supports CLI preflight --disclosure", async () => {
    const loaded = await loadExecutionProfileFromFile(V01B2_EXAMPLE_CONFIG);
    assert.equal(loaded.tool.kind, "claude_code_cli");
    assert.equal(loaded.connection.provider, "gemini_via_compatible_gateway");
    assert.equal(loaded.connection.baseUrlEnvVar, "ANTHROPIC_BASE_URL");
    assert.equal(loaded.connection.authType, "auth_token_env");
    assert.equal(loaded.connection.credentialEnvVar, "ANTHROPIC_AUTH_TOKEN");
    assert.equal(loaded.policy.allowRealExecution, false);
    assert.equal(loaded.policy.allowSendRepoContent, false);
    assert.equal(loaded.policy.maxCliLaunches, 1);

    await withTempDir(async (evidenceBaseDir) => {
      // Running CLI with example config MUST block even when --allow-real-execution is passed (profile defaults to false)
      const blockedRun = await executeProcess({
        executable: process.execPath,
        args: [
          CLI_SCRIPT,
          "run",
          "--config",
          V01B2_EXAMPLE_CONFIG,
          "--allow-real-execution",
          "--evidence-dir",
          evidenceBaseDir,
          "--json",
        ],
        cwd: REPO_ROOT,
        timeoutMs: 10_000,
      });
      assert.equal(blockedRun.summary.exitCode, 1);
      const parsedReport: unknown = JSON.parse(blockedRun.stdout);
      assert.equal(isRunReport(parsedReport), true);
      if (isRunReport(parsedReport)) {
        assert.equal(parsedReport.status, "blocked");
        assert.equal(parsedReport.failureCode, "real_execution_unauthorized");
        assert.equal(parsedReport.actorExecution, null);
      }

      // CLI preflight --disclosure --json runs completely offline and includes fixture payload & bounds
      const preflightExec = await executeProcess({
        executable: process.execPath,
        args: [
          CLI_SCRIPT,
          "preflight",
          "--config",
          V01B2_EXAMPLE_CONFIG,
          "--disclosure",
          "--evidence-dir",
          evidenceBaseDir,
          "--json",
        ],
        cwd: REPO_ROOT,
        env: {
          ANTHROPIC_BASE_URL: "https://synthetic-gateway.example.invalid",
          ANTHROPIC_AUTH_TOKEN: "synthetic-non-secret-token-for-preflight",
        },
        timeoutMs: 15_000,
      });
      const parsed = JSON.parse(preflightExec.stdout) as {
        preflight: { offlineOnly: boolean; adapterName: string };
        disclosure: {
          fixturePayload: { allowedPaths: string[]; taskPrompt: string };
          bounds: { maxCliLaunches: number; autoRetryEnabled: boolean };
        };
      };
      assert.equal(parsed.preflight.offlineOnly, true);
      assert.equal(parsed.preflight.adapterName, "claude_code_cli");
      assert.deepEqual(parsed.disclosure.fixturePayload.allowedPaths, ["src/tags.mjs"]);
      assert.ok(parsed.disclosure.fixturePayload.taskPrompt.includes("removeEmptyTags"));
      assert.equal(parsed.disclosure.bounds.maxCliLaunches, 1);
      assert.equal(parsed.disclosure.bounds.autoRetryEnabled, false);
      assert.equal(
        preflightExec.stdout.includes("synthetic-non-secret-token-for-preflight"),
        false,
      );
      assert.equal(
        preflightExec.stdout.includes("synthetic-gateway.example.invalid"),
        false,
      );
    });
  });

  it("P1-1: redacts unprefixed runtime credentials and private gateway URLs across stdout, stderr, report.json, evidence, and thrown errors", async () => {
    const rawSyntheticToken = ["zx9Kp4mQ7vR2wL8n", "B3tH6jD5cY"].join("");
    const privateGatewayHost = "gw-priv-8472.corp.internal";
    const privateGatewayUrl = `https://${privateGatewayHost}:8443/v1/proxy`;
    const envSource: NodeJS.ProcessEnv = {
      PATH: process.env["PATH"] ?? "",
      SOLOFORGE_TEST_GATEWAY_BASE_URL: privateGatewayUrl,
      SOLOFORGE_TEST_GATEWAY_AUTH_TOKEN: rawSyntheticToken,
    };
    const profile = makeAuthTokenGatewayProfile({ strictModelVerification: false });

    // Idempotency check on redactText
    const once = redactText(`token=${rawSyntheticToken} url=${privateGatewayUrl}`, [
      rawSyntheticToken,
      privateGatewayUrl,
      privateGatewayHost,
    ]);
    const twice = redactText(once, [rawSyntheticToken, privateGatewayUrl, privateGatewayHost]);
    assert.equal(twice, once);
    assert.equal(once.includes(rawSyntheticToken), false);
    assert.equal(once.includes(privateGatewayHost), false);
    assert.equal(once.includes("[REDACTED]]"), false);

    await withTempDir(async (evidenceBaseDir) => {
      // 1. Success run where CLI emits unprefixed token & private URL in stdout JSON result and stderr
      const okReport = await runAgentTaskForTest(
        { profile, explicitRealExecutionAuthorized: true, evidenceBaseDir },
        {
          envSource,
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "leak_runtime_env_in_logs" },
          },
        },
      );
      assert.equal(okReport.status, "passed");
      assert.equal(isRunReport(okReport), true);
      const serializedReport = JSON.stringify(okReport);
      assert.equal(serializedReport.includes(rawSyntheticToken), false);
      assert.equal(serializedReport.includes(privateGatewayUrl), false);
      assert.equal(serializedReport.includes(privateGatewayHost), false);
      assert.match(okReport.textResponse ?? "", /\[REDACTED\]/);

      const evidenceRelPaths = [
        okReport.evidence.reportPath,
        okReport.evidence.actorStdoutPath,
        okReport.evidence.actorStderrPath,
        okReport.evidence.diffPath,
        okReport.evidence.baselineVerifierPath,
        okReport.evidence.candidateVerifierPath,
        okReport.evidence.cleanReplayVerifierPath,
      ].filter((p): p is string => typeof p === "string");
      assert.equal(evidenceRelPaths.length, 7);
      for (const relPath of evidenceRelPaths) {
        const text = await readFile(resolveEvidencePath(evidenceBaseDir, relPath), "utf8");
        assert.equal(text.includes(rawSyntheticToken), false, `${relPath} leaked raw token`);
        assert.equal(text.includes(privateGatewayUrl), false, `${relPath} leaked private URL`);
        assert.equal(text.includes(privateGatewayHost), false, `${relPath} leaked private host`);
      }
      const stderrLog = await readFile(
        resolveEvidencePath(evidenceBaseDir, okReport.evidence.actorStderrPath!),
        "utf8",
      );
      assert.match(stderrLog, /\[REDACTED\]/);

      // 2. Failure run where CLI emits unprefixed token & private URL in error payload and stderr
      const failReport = await runAgentTaskForTest(
        { profile, explicitRealExecutionAuthorized: true, evidenceBaseDir },
        {
          envSource,
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: {
              FAKE_CLAUDE_MODE: "leak_runtime_env_in_logs",
              FAKE_CLAUDE_LEAK_FAIL: "1",
            },
          },
        },
      );
      assert.equal(failReport.status, "failed");
      assert.equal(failReport.failureCode, "non_zero_exit");
      assert.equal(JSON.stringify(failReport).includes(rawSyntheticToken), false);
      assert.equal(JSON.stringify(failReport).includes(privateGatewayHost), false);
      assert.match(failReport.sanitizedError ?? "", /\[REDACTED\]/);
      const failDiskReport = await readFile(
        resolveEvidencePath(evidenceBaseDir, failReport.evidence.reportPath),
        "utf8",
      );
      assert.equal(failDiskReport.includes(rawSyntheticToken), false);
      assert.equal(failDiskReport.includes(privateGatewayHost), false);

      // 3. Thrown exception carrying unprefixed token & private URL is redacted while preserving errno code
      let caughtErr: unknown = null;
      try {
        await runAgentTaskForTest(
          { profile, explicitRealExecutionAuthorized: true, evidenceBaseDir },
          {
            envSource,
            fakeCliInvocation: { executable: process.execPath, prefixArgs: [FAKE_CLAUDE_SCRIPT] },
            beforeAdapterExecute: () => {
              const err = new Error(
                `Transport failed at ${privateGatewayUrl} with ${rawSyntheticToken}`,
              ) as NodeJS.ErrnoException;
              err.code = "ECONNREFUSED";
              throw err;
            },
          },
        );
      } catch (err: unknown) {
        caughtErr = err;
      }
      assert.ok(caughtErr instanceof Error);
      assert.equal((caughtErr as NodeJS.ErrnoException).code, "ECONNREFUSED");
      assert.equal(caughtErr.message.includes(rawSyntheticToken), false);
      assert.equal(caughtErr.message.includes(privateGatewayUrl), false);
      assert.equal(caughtErr.message.includes(privateGatewayHost), false);
      assert.match(caughtErr.message, /\[REDACTED\]/);
    });
  });

  it("P1-2: blocks missing, empty, or invalid baseUrlEnvVar even when viaGateway is false, while preserving official direct mode", async () => {
    const syntheticToken = ["directTok", "94827165", "XyZ"].join("");
    const customDirectProfile: ExecutionProfile = {
      ...makeAuthTokenGatewayProfile({ strictModelVerification: false }),
      connection: {
        name: "custom-direct-endpoint",
        provider: "anthropic_compatible",
        protocol: "anthropic_messages_compatible",
        baseUrl: null,
        baseUrlEnvVar: "SOLOFORGE_CUSTOM_DIRECT_URL",
        authType: "auth_token_env",
        credentialEnvVar: "SOLOFORGE_TEST_GATEWAY_AUTH_TOKEN",
        viaGateway: false,
        gatewayName: null,
        declaredUpstream: "anthropic-api",
        trustsUpstreamModelHeader: false,
      },
    };
    assert.equal(validateExecutionProfile(customDirectProfile).valid, true);

    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const captureFile = path.join(tempRoot, "capture-should-not-exist.json");
      const adapter = new ClaudeCodeAdapter();

      // 1. Missing, empty, and invalid custom baseUrlEnvVar MUST fail preflight & execute without falling back
      const badEnvCases: Array<{ label: string; env: NodeJS.ProcessEnv; expectedCode: string }> = [
        {
          label: "missing",
          env: { PATH: process.env["PATH"] ?? "", SOLOFORGE_TEST_GATEWAY_AUTH_TOKEN: syntheticToken },
          expectedCode: "missing_custom_base_url",
        },
        {
          label: "empty",
          env: {
            PATH: process.env["PATH"] ?? "",
            SOLOFORGE_TEST_GATEWAY_AUTH_TOKEN: syntheticToken,
            SOLOFORGE_CUSTOM_DIRECT_URL: "   ",
          },
          expectedCode: "missing_custom_base_url",
        },
        {
          label: "invalid",
          env: {
            PATH: process.env["PATH"] ?? "",
            SOLOFORGE_TEST_GATEWAY_AUTH_TOKEN: syntheticToken,
            SOLOFORGE_CUSTOM_DIRECT_URL: "ftp://not-http.invalid/endpoint",
          },
          expectedCode: "invalid_custom_base_url",
        },
      ];

      for (const badCase of badEnvCases) {
        const pre = await runAdapterPreflight(customDirectProfile, {
          evidenceBaseDir,
          envSource: badCase.env,
          internalHooks: {
            fakeCliInvocation: { executable: process.execPath, prefixArgs: [FAKE_CLAUDE_SCRIPT] },
          },
        });
        assert.equal(pre.status, "config_missing", `preflight must block on ${badCase.label}`);
        assert.ok(
          pre.issues.some((i) => i.code === badCase.expectedCode),
          `expected issue ${badCase.expectedCode} for ${badCase.label}`,
        );
        const disclosure = buildRealExecutionDisclosure(customDirectProfile, pre, badCase.env);
        assert.equal(disclosure.connection.endpointReady, false);

        // Direct adapter.execute MUST also refuse to launch without silent fallback
        const execOut = await adapter.execute({
          runId: `run-direct-${badCase.label}`,
          workspaceDir: tempRoot,
          isolatedConfigDir: tempRoot,
          taskPrompt: "Fix removeEmptyTags.",
          allowedPaths: ["src/tags.mjs"],
          profile: customDirectProfile,
          explicitRealExecutionAuthorized: true,
          envSource: badCase.env,
          internalHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CLAUDE_SCRIPT],
              extraEnv: { FAKE_CLAUDE_CAPTURE_FILE: captureFile },
            },
          },
        });
        assert.equal(execOut.outcome, "failed");
        assert.equal(execOut.usage.cliLaunchCount, 0);
        assert.equal(execOut.processResult.summary.pid, null);

        // Runner path MUST also block at preflight with zero CLI launch
        const runRep = await runAgentTaskForTest(
          { profile: customDirectProfile, explicitRealExecutionAuthorized: true, evidenceBaseDir },
          {
            envSource: badCase.env,
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CLAUDE_SCRIPT],
              extraEnv: { FAKE_CLAUDE_CAPTURE_FILE: captureFile },
            },
          },
        );
        assert.equal(runRep.status, "blocked");
        assert.equal(runRep.failureCode, "preflight_failed");
        assert.equal(runRep.actorExecution, null);
      }

      // 2. Valid custom baseUrlEnvVar with viaGateway=false succeeds and injects ANTHROPIC_BASE_URL
      const customUrl = "https://custom-direct.example.invalid/anthropic";
      const validCustomCapture = path.join(tempRoot, "valid-custom-capture.json");
      const validCustomRun = await runAgentTaskForTest(
        { profile: customDirectProfile, explicitRealExecutionAuthorized: true, evidenceBaseDir },
        {
          envSource: {
            PATH: process.env["PATH"] ?? "",
            SOLOFORGE_TEST_GATEWAY_AUTH_TOKEN: syntheticToken,
            SOLOFORGE_CUSTOM_DIRECT_URL: customUrl,
          },
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: {
              FAKE_CLAUDE_MODE: "fix_valid_verified",
              FAKE_CLAUDE_CAPTURE_FILE: validCustomCapture,
            },
          },
        },
      );
      assert.equal(validCustomRun.status, "passed");
      const customCapture = JSON.parse(await readFile(validCustomCapture, "utf8")) as {
        baseUrl: string | null;
      };
      assert.equal(customCapture.baseUrl, customUrl);

      // 3. Official direct connection (viaGateway=false, baseUrl=null, no baseUrlEnvVar) remains allowed
      const officialDirectProfile: ExecutionProfile = {
        ...customDirectProfile,
        connection: {
          name: "official-anthropic-direct",
          provider: "anthropic_compatible",
          protocol: "anthropic_messages_compatible",
          baseUrl: null,
          authType: "auth_token_env",
          credentialEnvVar: "SOLOFORGE_TEST_GATEWAY_AUTH_TOKEN",
          viaGateway: false,
          gatewayName: null,
          declaredUpstream: "anthropic-api",
          trustsUpstreamModelHeader: false,
        },
      };
      const officialEnv: NodeJS.ProcessEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_TEST_GATEWAY_AUTH_TOKEN: syntheticToken,
      };
      const officialPre = await runAdapterPreflight(officialDirectProfile, {
        evidenceBaseDir,
        envSource: officialEnv,
        internalHooks: {
          fakeCliInvocation: { executable: process.execPath, prefixArgs: [FAKE_CLAUDE_SCRIPT] },
        },
      });
      assert.equal(officialPre.status, "ready");
      assert.equal(
        buildRealExecutionDisclosure(officialDirectProfile, officialPre, officialEnv).connection
          .endpointReady,
        true,
      );
      const officialCaptureFile = path.join(tempRoot, "official-capture.json");
      const officialRun = await runAgentTaskForTest(
        { profile: officialDirectProfile, explicitRealExecutionAuthorized: true, evidenceBaseDir },
        {
          envSource: officialEnv,
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: {
              FAKE_CLAUDE_MODE: "fix_valid_verified",
              FAKE_CLAUDE_CAPTURE_FILE: officialCaptureFile,
            },
          },
        },
      );
      assert.equal(officialRun.status, "passed");
      const officialCapture = JSON.parse(await readFile(officialCaptureFile, "utf8")) as {
        baseUrl: string | null;
      };
      assert.equal(officialCapture.baseUrl, null);
    });
  });

  it("P2-1: generates canonical applicable Git patches and rejects corrupted, binary, or redaction-altered patches during clean-copy replay", async () => {
    // 1. Unit verification of canonical Git patches across edge cases (context, trailing newline, CRLF, special lines, add/delete)
    const edgeCases: Array<{
      readonly label: string;
      readonly allowedPaths: readonly string[];
      readonly before: Record<string, string>;
      readonly after: Record<string, string>;
    }> = [
      {
        label: "multi_hunk_with_context",
        allowedPaths: ["src/tags.mjs"],
        before: {
          "src/tags.mjs": Array.from({ length: 20 }, (_, i) => `line ${String(i + 1)}`).join("\n") + "\n",
        },
        after: {
          "src/tags.mjs":
            Array.from({ length: 20 }, (_, i) =>
              i === 1 ? "line 2 edited" : i === 17 ? "line 18 edited" : `line ${String(i + 1)}`,
            ).join("\n") + "\n",
        },
      },
      {
        label: "remove_trailing_newline",
        allowedPaths: ["src/tags.mjs"],
        before: { "src/tags.mjs": "export const a = 1;\nexport const b = 2;\n" },
        after: { "src/tags.mjs": "export const a = 1;\nexport const b = 2;" },
      },
      {
        label: "add_trailing_newline_and_no_newline_context",
        allowedPaths: ["src/tags.mjs"],
        before: { "src/tags.mjs": "line1\nline2\nlastNoNewline" },
        after: { "src/tags.mjs": "line1\nline2-fixed\nlastNoNewline" },
      },
      {
        label: "crlf_and_special_diff_marker_lines",
        allowedPaths: ["src/tags.mjs"],
        before: {
          "src/tags.mjs":
            "--- a/not-a-header\r\n+++ b/not-a-header\r\n@@ -1,1 +1,1 @@\r\nold\r\n\\ No newline at end of file\r\n",
        },
        after: {
          "src/tags.mjs":
            "--- a/not-a-header\r\n+++ b/not-a-header\r\n@@ -1,1 +1,1 @@\r\nnew\r\n\\ No newline at end of file\r\n",
        },
      },
      {
        label: "add_and_delete_files_including_empty",
        allowedPaths: ["src/added.mjs", "src/empty.txt", "src/removed.mjs"],
        before: { "src/removed.mjs": "to be deleted" },
        after: { "src/added.mjs": "export const x = 1;", "src/empty.txt": "" },
      },
    ];

    for (const testCase of edgeCases) {
      await withTempDir(async (root) => {
        const beforeDir = path.join(root, "before");
        const afterDir = path.join(root, "after");
        const cleanDir = path.join(root, "clean");
        await mkdir(beforeDir, { recursive: true });
        await mkdir(afterDir, { recursive: true });
        await mkdir(cleanDir, { recursive: true });

        const writeTree = async (dir: string, tree: Record<string, string>): Promise<void> => {
          for (const [rel, content] of Object.entries(tree)) {
            const full = path.join(dir, ...rel.split("/"));
            await mkdir(path.dirname(full), { recursive: true });
            await writeFile(full, content, "utf8");
          }
        };
        await writeTree(beforeDir, testCase.before);
        await writeTree(cleanDir, testCase.before);
        await writeTree(afterDir, testCase.after);

        const beforeSnap = await captureWorkspaceSnapshot(beforeDir);
        const afterSnap = await captureWorkspaceSnapshot(afterDir);
        const diff = computeWorkspaceDiff(beforeSnap, afterSnap, testCase.allowedPaths);
        assert.match(diff.diffText, /^diff --git /m, `Case ${testCase.label} must emit git header`);

        const replay = await applyDeliveredPatchToCleanWorkspace({
          cleanRootDir: cleanDir,
          patchText: diff.diffText,
          afterSnapshot: afterSnap,
          trustedAllowedPaths: testCase.allowedPaths,
        });
        assert.equal(replay.ok, true, `Case ${testCase.label} failed: ${replay.ok ? "" : replay.reason}`);
      });
    }

    // 2. Corrupted workspace.diff on disk MUST fail clean-copy replay (never falsely pass)
    await withTempDir(async (evidenceBaseDir) => {
      const profile = makeAuthTokenGatewayProfile({ strictModelVerification: false });
      const envSource: NodeJS.ProcessEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_TEST_GATEWAY_BASE_URL: "https://patch-check.example.invalid",
        SOLOFORGE_TEST_GATEWAY_AUTH_TOKEN: "tokPatchCheck12345",
      };
      const corruptedRun = await runAgentTaskForTest(
        { profile, explicitRealExecutionAuthorized: true, evidenceBaseDir },
        {
          envSource,
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "fix_valid_verified" },
          },
          beforeCleanReplayVerify: async () => {
            const ids = await listRunIds(evidenceBaseDir);
            const latestRunId = ids[ids.length - 1];
            assert.ok(latestRunId !== undefined);
            await writeFile(
              path.join(evidenceBaseDir, latestRunId, "workspace.diff"),
              "diff --git a/src/tags.mjs b/src/tags.mjs\n--- a/src/tags.mjs\n+++ b/src/tags.mjs\n@@ -1,2 +1,2 @@\n-CORRUPTED\n+BROKEN\n",
              "utf8",
            );
          },
        },
      );
      assert.equal(corruptedRun.status, "failed");
      assert.equal(corruptedRun.failureCode, "clean_replay_failed");
      assert.equal(corruptedRun.stages?.taskVerificationSucceeded, true);
      assert.equal(corruptedRun.stages?.cleanReplaySucceeded, false);
      assert.equal(isRunReport(corruptedRun), true);
    });

    // 3. Redaction-altered workspace.diff (secret embedded in candidate code) MUST redact the diff AND fail clean_replay_failed
    await withTempDir(async (evidenceBaseDir) => {
      const rawToken = ["noPrefixCodeSecret", "73915482"].join("");
      const profile = makeAuthTokenGatewayProfile({ strictModelVerification: false });
      const envSource: NodeJS.ProcessEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_TEST_GATEWAY_BASE_URL: "https://patch-redaction.example.invalid",
        SOLOFORGE_TEST_GATEWAY_AUTH_TOKEN: rawToken,
      };
      const redactedCodeRun = await runAgentTaskForTest(
        { profile, explicitRealExecutionAuthorized: true, evidenceBaseDir },
        {
          envSource,
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "leak_runtime_secret_in_code" },
          },
        },
      );
      assert.equal(redactedCodeRun.status, "failed");
      assert.equal(redactedCodeRun.failureCode, "clean_replay_failed");
      assert.equal(redactedCodeRun.stages?.cleanReplaySucceeded, false);
      assert.equal(isRunReport(redactedCodeRun), true);
      const persistedDiff = await readFile(
        resolveEvidencePath(evidenceBaseDir, redactedCodeRun.evidence.diffPath!),
        "utf8",
      );
      assert.equal(persistedDiff.includes(rawToken), false);
      assert.match(persistedDiff, /\[REDACTED\]/);
    });

    // 4. Binary file patch cannot be replayed as text diff and is rejected
    await withTempDir(async (root) => {
      const beforeDir = path.join(root, "before");
      const afterDir = path.join(root, "after");
      const cleanDir = path.join(root, "clean");
      await mkdir(path.join(beforeDir, "src"), { recursive: true });
      await mkdir(path.join(afterDir, "src"), { recursive: true });
      await mkdir(path.join(cleanDir, "src"), { recursive: true });
      await writeFile(path.join(beforeDir, "src/tags.mjs"), "text\n", "utf8");
      await writeFile(path.join(cleanDir, "src/tags.mjs"), "text\n", "utf8");
      await writeFile(path.join(afterDir, "src/tags.mjs"), Buffer.from([0x00, 0x01, 0x02, 0xff]));
      const beforeSnap = await captureWorkspaceSnapshot(beforeDir);
      const afterSnap = await captureWorkspaceSnapshot(afterDir);
      const diff = computeWorkspaceDiff(beforeSnap, afterSnap, ["src/tags.mjs"]);
      assert.match(diff.diffText, /Binary files /);
      const replay = await applyDeliveredPatchToCleanWorkspace({
        cleanRootDir: cleanDir,
        patchText: diff.diffText,
        afterSnapshot: afterSnap,
        trustedAllowedPaths: ["src/tags.mjs"],
      });
      assert.equal(replay.ok, false);
    });
  });

  it("P2-2: preserves costBasis, fixes partial token backfill without double-counting, rejects partial multi-model cost, and keeps historical report compatibility", async () => {
    // 1. Gateway real_cli non-zero CLI-reported USD is recorded as unknown actual cost with costBasis='cli_estimated' and preserved cliReportedUsd
    const gatewayEstimatedPayload = JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "Fixed removeEmptyTags.",
      num_turns: 3,
      total_cost_usd: 0.0177728,
      model: "gemini-2.5-pro",
      usage: {
        input_tokens: 2536,
        output_tokens: 338,
        cache_read_input_tokens: 4344,
        cache_creation_input_tokens: 0,
      },
      permission_denials: [],
    });
    const gwParsed = parseClaudeCodeJsonOutput(gatewayEstimatedPayload, 1, 0.5, "real_cli", {
      viaGateway: true,
    });
    assert.ok(gwParsed !== null);
    assert.equal(gwParsed.cost.totalUsd, null);
    assert.equal(gwParsed.cost.source, "unknown");
    assert.equal(gwParsed.cost.costBasis, "cli_estimated");
    assert.equal(gwParsed.cost.cliReportedUsd, 0.0177728);

    // Direct real_cli keeps cli_reported basis distinct from verified_actual
    const directParsed = parseClaudeCodeJsonOutput(gatewayEstimatedPayload, 1, 0.5, "real_cli", {
      viaGateway: false,
    });
    assert.ok(directParsed !== null);
    assert.equal(directParsed.cost.totalUsd, 0.0177728);
    assert.equal(directParsed.cost.source, "cli_reported");
    assert.equal(directParsed.cost.costBasis, "cli_reported");
    assert.equal(directParsed.cost.cliReportedUsd, 0.0177728);

    // 2. Partial top-level token fields backfill ONLY missing fields without double-counting or clobbering
    const partialUsagePayload = JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "Done.",
      usage: { input_tokens: 100 },
      modelUsage: {
        "gemini-2.5-pro": {
          inputTokens: 100,
          outputTokens: 50,
          cacheReadInputTokens: 20,
          cacheCreationInputTokens: 10,
          costUSD: 0.01,
        },
      },
    });
    const partialBackfill = parseClaudeCodeJsonOutput(partialUsagePayload, 1, 0.5, "real_cli", {
      viaGateway: false,
    });
    assert.ok(partialBackfill !== null);
    assert.equal(partialBackfill.usage.inputTokens, 100);
    assert.equal(partialBackfill.usage.outputTokens, 50);
    assert.equal(partialBackfill.usage.cacheReadInputTokens, 20);
    assert.equal(partialBackfill.usage.cacheCreationInputTokens, 10);
    assert.equal(partialBackfill.usage.totalTokens, 180);

    // Present top-level cache_read_input_tokens is preserved even when modelUsage lacks it
    const preserveTopCachePayload = JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "Done.",
      usage: { cache_read_input_tokens: 200 },
      modelUsage: {
        "gemini-2.5-pro": { inputTokens: 100, outputTokens: 50 },
      },
    });
    const preservedCache = parseClaudeCodeJsonOutput(preserveTopCachePayload, 1, 0.5, "real_cli", {
      viaGateway: false,
    });
    assert.ok(preservedCache !== null);
    assert.equal(preservedCache.usage.inputTokens, 100);
    assert.equal(preservedCache.usage.outputTokens, 50);
    assert.equal(preservedCache.usage.cacheReadInputTokens, 200);
    assert.equal(preservedCache.usage.totalTokens, 350);

    // 3. Incomplete multi-model cost MUST NOT treat partial sum as complete total cost
    const incompleteMultiModelPayload = JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "Done.",
      modelUsage: {
        "gemini-2.5-pro": { inputTokens: 100, outputTokens: 50, costUSD: 0.01 },
        "gemini-2.5-flash": { inputTokens: 200, outputTokens: 80 },
      },
    });
    const incompleteCost = parseClaudeCodeJsonOutput(
      incompleteMultiModelPayload,
      1,
      0.5,
      "real_cli",
      { viaGateway: false },
    );
    assert.ok(incompleteCost !== null);
    assert.equal(incompleteCost.usage.inputTokens, 300);
    assert.equal(incompleteCost.usage.outputTokens, 130);
    assert.equal(incompleteCost.usage.totalTokens, 430);
    assert.equal(incompleteCost.cost.totalUsd, null);
    assert.equal(incompleteCost.cost.source, "unknown");
    assert.equal(incompleteCost.cost.costBasis, "unknown");

    // Incomplete multi-model tokens MUST NOT produce partial outputTokens or totalTokens
    const incompleteMultiModelTokensPayload = JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "Done.",
      modelUsage: {
        "gemini-2.5-pro": { inputTokens: 100, outputTokens: 50, costUSD: 0.01 },
        "gemini-2.5-flash": { inputTokens: 200, costUSD: 0.02 },
      },
    });
    const incompleteTokens = parseClaudeCodeJsonOutput(
      incompleteMultiModelTokensPayload,
      1,
      0.5,
      "real_cli",
      { viaGateway: false },
    );
    assert.ok(incompleteTokens !== null);
    assert.equal(incompleteTokens.usage.inputTokens, 300);
    assert.equal(incompleteTokens.usage.outputTokens, null);
    assert.equal(incompleteTokens.usage.totalTokens, null);
    assert.equal(incompleteTokens.cost.totalUsd, 0.03);
    assert.equal(incompleteTokens.cost.costBasis, "cli_reported");

    // 4. Historical report compatibility (v01b1 example without costBasis/cliReportedUsd still validates)
    const historicalExamplePath = path.join(
      REPO_ROOT,
      "test",
      "fixtures",
      "examples",
      "v01b1-sanitized-report.example.json",
    );
    const reloadedHistorical = await readRunReport(historicalExamplePath);
    assert.equal(reloadedHistorical.schemaVersion, "v01-b.2");
    assert.equal(isRunReport(reloadedHistorical), true);

    // Schema rejects forged costBasis combinations
    assert.equal(
      isRunReport({
        ...reloadedHistorical,
        cost: { ...reloadedHistorical.cost, costBasis: "verified_actual" },
      }),
      false,
    );
    assert.equal(
      isRunReport({
        ...reloadedHistorical,
        cost: {
          ...reloadedHistorical.cost,
          source: "unknown",
          totalUsd: 0.01,
          costBasis: "cli_estimated",
          cliReportedUsd: 0.01,
        },
      }),
      false,
    );
  });

  it("P2-3: preflight disclosure and actual run share the same effective profile overrides (e.g. --timeout-ms)", async () => {
    const baseMockProfile = createDefaultMockProfile({ timeoutMs: 60_000 });
    const overridden = applyExecutionProfileOverrides(baseMockProfile, { timeoutMs: 1234 });
    assert.equal(overridden.policy.timeoutMs, 1234);
    assert.equal(baseMockProfile.policy.timeoutMs, 60_000);
    assert.throws(() => applyExecutionProfileOverrides(baseMockProfile, { timeoutMs: 0 }));
    assert.throws(() => applyExecutionProfileOverrides(baseMockProfile, { timeoutMs: 1.5 }));

    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const mockConfigPath = path.join(tempRoot, "mock-profile.json");
      await writeFile(mockConfigPath, `${JSON.stringify(baseMockProfile, null, 2)}\n`, "utf8");

      // 1. CLI preflight --disclosure --timeout-ms 250 reflects the effective overridden timeoutMs (250, not 60000)
      const preflightExec = await executeProcess({
        executable: process.execPath,
        args: [
          CLI_SCRIPT,
          "preflight",
          "--config",
          mockConfigPath,
          "--timeout-ms",
          "250",
          "--disclosure",
          "--evidence-dir",
          evidenceBaseDir,
          "--json",
        ],
        cwd: REPO_ROOT,
        timeoutMs: 10_000,
      });
      assert.equal(preflightExec.summary.exitCode, 0, preflightExec.stderr);
      const parsedPre = JSON.parse(preflightExec.stdout) as {
        preflight: { status: string };
        disclosure: { bounds: { timeoutMs: number } };
      };
      assert.equal(parsedPre.preflight.status, "ready");
      assert.equal(parsedPre.disclosure.bounds.timeoutMs, 250);

      // 2. CLI run with the exact same --config and --timeout-ms 250 enforces the same 250ms timeout
      const runExec = await executeProcess({
        executable: process.execPath,
        args: [
          CLI_SCRIPT,
          "run",
          "--config",
          mockConfigPath,
          "--scenario",
          "hang_with_child",
          "--timeout-ms",
          "250",
          "--evidence-dir",
          evidenceBaseDir,
          "--json",
        ],
        cwd: REPO_ROOT,
        timeoutMs: 10_000,
      });
      assert.equal(runExec.summary.exitCode, 1);
      const parsedRun: unknown = JSON.parse(runExec.stdout);
      assert.equal(isRunReport(parsedRun), true);
      if (isRunReport(parsedRun)) {
        assert.equal(parsedRun.status, "timed_out");
        assert.equal(parsedRun.failureCode, "timed_out");
        assert.equal(parsedRun.actorExecution?.timedOut, true);
        assert.equal(parsedRun.actorExecution?.exitConfirmed, true);
        assert.ok(parsedRun.durationMs < 5_000);
      }

      // 3. Claude Code example profile also reflects --timeout-ms override in preflight --disclosure
      const claudePreExec = await executeProcess({
        executable: process.execPath,
        args: [
          CLI_SCRIPT,
          "preflight",
          "--config",
          V01B2_EXAMPLE_CONFIG,
          "--timeout-ms",
          "12345",
          "--disclosure",
          "--evidence-dir",
          evidenceBaseDir,
          "--json",
        ],
        cwd: REPO_ROOT,
        env: {
          ANTHROPIC_BASE_URL: "https://synthetic-timeout-check.example.invalid",
          ANTHROPIC_AUTH_TOKEN: "syntheticTimeoutToken99",
        },
        timeoutMs: 15_000,
      });
      const parsedClaudePre = JSON.parse(claudePreExec.stdout) as {
        disclosure: { bounds: { timeoutMs: number } };
      };
      assert.equal(parsedClaudePre.disclosure.bounds.timeoutMs, 12345);
    });
  });

  it("R2-P1: redacts special-format credentials (quotes, backslashes, JSON/unicode escapes) while keeping structured JSON parsable, and rejects overly short credentials before launch", async () => {
    // 1. Direct redactText checks on structured JSON, NDJSON, and corrupted JSON with quotes/backslashes/unicode escapes
    const trickyCred = ['qk"8', '\\z9"', 't/4'].join("");
    const trickyJsonEscaped = JSON.stringify(trickyCred).slice(1, -1);
    const structuredInput = `${JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: `Used ${trickyCred} inside {"nested":"${trickyJsonEscaped}"}`,
      api_key: trickyCred,
    })}\n`;
    const redactedStructured = redactText(structuredInput, [trickyCred]);
    assert.equal(redactedStructured.includes(trickyCred), false);
    assert.equal(redactedStructured.includes(trickyJsonEscaped), false);
    const parsedRedacted = JSON.parse(redactedStructured) as {
      result: string;
      api_key: string;
    };
    assert.equal(parsedRedacted.result.includes(trickyCred), false);
    assert.equal(parsedRedacted.api_key, "[REDACTED]");
    assert.match(parsedRedacted.result, /\[REDACTED\]/);

    // NDJSON lines stay individually parsable after redaction
    const ndjsonInput = [
      JSON.stringify({ event: "start", detail: `token=${trickyCred}` }),
      JSON.stringify({ event: "end", detail: trickyCred }),
    ].join("\n");
    const redactedNdjson = redactText(ndjsonInput, [trickyCred]);
    for (const line of redactedNdjson.split("\n")) {
      const parsedLine = JSON.parse(line) as { detail: string };
      assert.equal(parsedLine.detail.includes(trickyCred), false);
      assert.match(parsedLine.detail, /\[REDACTED\]/);
    }

    // Truncated/corrupted JSON still redacts JSON-escaped credential without leaking
    const corruptedJsonInput = `{"type":"result","result":"broken ${trickyJsonEscaped}`;
    const redactedCorrupted = redactText(corruptedJsonInput, [trickyCred]);
    assert.equal(redactedCorrupted.includes(trickyCred), false);
    assert.equal(redactedCorrupted.includes(trickyJsonEscaped), false);
    assert.match(redactedCorrupted, /\[REDACTED\]/);

    // 2. End-to-end success & failure runs with special-format credentials (including 4-char minimum boundary)
    const specialCredentials = [
      ['v9"p', '\\x7"q/3'].join(""),
      ['k"9', '\\'].join(""), // exact 4-char boundary with quote + trailing backslash
    ];
    const privateGatewayHost = "gw-special-9911.corp.internal";
    const privateGatewayUrl = `https://${privateGatewayHost}/proxy`;
    const profile = makeAuthTokenGatewayProfile({ strictModelVerification: false });

    for (const syntheticCred of specialCredentials) {
      const jsonEscapedCred = JSON.stringify(syntheticCred).slice(1, -1);
      const unicodeEscapedCred = jsonEscapedCred
        .replace(/\\"/g, "\\u0022")
        .replace(/\\\\/g, "\\u005c");
      const envSource: NodeJS.ProcessEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_TEST_GATEWAY_BASE_URL: privateGatewayUrl,
        SOLOFORGE_TEST_GATEWAY_AUTH_TOKEN: syntheticCred,
      };

      await withTempDir(async (evidenceBaseDir) => {
        // 2a. Success run
        const okReport = await runAgentTaskForTest(
          { profile, explicitRealExecutionAuthorized: true, evidenceBaseDir },
          {
            envSource,
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CLAUDE_SCRIPT],
              extraEnv: { FAKE_CLAUDE_MODE: "leak_runtime_special_formats" },
            },
          },
        );
        assert.equal(okReport.status, "passed");
        assert.equal(isRunReport(okReport), true);
        const okReportJson = JSON.stringify(okReport);
        assert.equal(okReportJson.includes(syntheticCred), false);
        assert.equal(okReportJson.includes(jsonEscapedCred), false);
        assert.equal(okReportJson.includes(unicodeEscapedCred), false);
        assert.equal(okReportJson.includes(privateGatewayHost), false);

        const allOkFiles = [
          okReport.evidence.reportPath,
          okReport.evidence.actorStdoutPath,
          okReport.evidence.actorStderrPath,
          okReport.evidence.diffPath,
          okReport.evidence.baselineVerifierPath,
          okReport.evidence.candidateVerifierPath,
          okReport.evidence.cleanReplayVerifierPath,
        ].filter((p): p is string => typeof p === "string");
        assert.equal(allOkFiles.length, 7);
        for (const relPath of allOkFiles) {
          const content = await readFile(resolveEvidencePath(evidenceBaseDir, relPath), "utf8");
          assert.equal(content.includes(syntheticCred), false, `${relPath} leaked raw credential`);
          assert.equal(
            content.includes(jsonEscapedCred),
            false,
            `${relPath} leaked JSON-escaped credential`,
          );
          assert.equal(
            content.includes(unicodeEscapedCred),
            false,
            `${relPath} leaked unicode-escaped credential`,
          );
          assert.equal(
            content.includes(privateGatewayHost),
            false,
            `${relPath} leaked gateway host`,
          );
        }

        // Persisted actor.stdout.log MUST remain valid parsable JSON and never reconstruct raw credential
        const okStdoutRaw = await readFile(
          resolveEvidencePath(evidenceBaseDir, okReport.evidence.actorStdoutPath!),
          "utf8",
        );
        const okStdoutParsed = JSON.parse(okStdoutRaw) as {
          result: string;
          debug_unicode_marker: string;
        };
        assert.equal(okStdoutParsed.result.includes(syntheticCred), false);
        assert.equal(okStdoutParsed.debug_unicode_marker, "[REDACTED]");
        assert.match(okStdoutParsed.result, /\[REDACTED\]/);

        // 2b. Failure run
        const failReport = await runAgentTaskForTest(
          { profile, explicitRealExecutionAuthorized: true, evidenceBaseDir },
          {
            envSource,
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CLAUDE_SCRIPT],
              extraEnv: {
                FAKE_CLAUDE_MODE: "leak_runtime_special_formats",
                FAKE_CLAUDE_LEAK_FAIL: "1",
              },
            },
          },
        );
        assert.equal(failReport.status, "failed");
        assert.equal(failReport.failureCode, "non_zero_exit");
        assert.equal(isRunReport(failReport), true);
        assert.equal(JSON.stringify(failReport).includes(syntheticCred), false);
        assert.equal(JSON.stringify(failReport).includes(jsonEscapedCred), false);

        const failStdoutRaw = await readFile(
          resolveEvidencePath(evidenceBaseDir, failReport.evidence.actorStdoutPath!),
          "utf8",
        );
        const failStdoutParsed = JSON.parse(failStdoutRaw) as {
          result: string;
          errors: string[];
        };
        assert.equal(failStdoutParsed.result.includes(syntheticCred), false);
        for (const errLine of failStdoutParsed.errors) {
          assert.equal(errLine.includes(syntheticCred), false);
        }
        const failStderrRaw = await readFile(
          resolveEvidencePath(evidenceBaseDir, failReport.evidence.actorStderrPath!),
          "utf8",
        );
        assert.equal(failStderrRaw.includes(syntheticCred), false);
        assert.equal(failStderrRaw.includes(jsonEscapedCred), false);
      });
    }

    // 3. Credentials shorter than 4 chars are rejected BEFORE execution (never injected, never corrupt normal text)
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const adapter = new ClaudeCodeAdapter();
      for (const shortCred of ["a", "ab", "abc", "  ab  "]) {
        const shortEnv: NodeJS.ProcessEnv = {
          PATH: process.env["PATH"] ?? "",
          SOLOFORGE_TEST_GATEWAY_BASE_URL: "https://short-cred.example.invalid",
          SOLOFORGE_TEST_GATEWAY_AUTH_TOKEN: shortCred,
        };

        const pre = await runAdapterPreflight(profile, {
          evidenceBaseDir,
          envSource: shortEnv,
          internalHooks: {
            fakeCliInvocation: { executable: process.execPath, prefixArgs: [FAKE_CLAUDE_SCRIPT] },
          },
        });
        assert.equal(pre.status, "config_missing");
        assert.equal(pre.credentialCheck.present, true);
        assert.equal(pre.credentialCheck.valid, false);
        assert.ok(pre.issues.some((i) => i.code === "invalid_credential_env"));
        // Normal English words (e.g. "variable") must NOT be falsely redacted by a 2-char token like "ab"
        const invalidIssue = pre.issues.find((i) => i.code === "invalid_credential_env");
        assert.ok(invalidIssue?.message.includes("variable"));
        assert.equal(invalidIssue?.message.includes("[REDACTED]"), false);

        const directExec = await adapter.execute({
          runId: "run-short-cred",
          workspaceDir: tempRoot,
          isolatedConfigDir: tempRoot,
          taskPrompt: "Fix removeEmptyTags.",
          allowedPaths: ["src/tags.mjs"],
          profile,
          explicitRealExecutionAuthorized: true,
          envSource: shortEnv,
          internalHooks: {
            fakeCliInvocation: { executable: process.execPath, prefixArgs: [FAKE_CLAUDE_SCRIPT] },
          },
        });
        assert.equal(directExec.outcome, "failed");
        assert.equal(directExec.usage.cliLaunchCount, 0);
        assert.equal(directExec.processResult.summary.pid, null);
        assert.ok(directExec.errorMessage?.includes("too short"));

        const runRep = await runAgentTaskForTest(
          { profile, explicitRealExecutionAuthorized: true, evidenceBaseDir },
          {
            envSource: shortEnv,
            fakeCliInvocation: { executable: process.execPath, prefixArgs: [FAKE_CLAUDE_SCRIPT] },
          },
        );
        assert.equal(runRep.status, "blocked");
        assert.equal(runRep.failureCode, "preflight_failed");
        assert.equal(runRep.actorExecution, null);
        assert.equal(isRunReport(runRep), true);
      }
    });
  });

  it("R2-P2: sets totalTokens to null when input_tokens or output_tokens is missing and cannot be backfilled, while distinguishing explicit 0 and avoiding double-counting", async () => {
    const parse = (payload: Record<string, unknown>, viaGateway = false) =>
      parseClaudeCodeJsonOutput(
        JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          result: "Done.",
          ...payload,
        }),
        1,
        0.5,
        "real_cli",
        { viaGateway },
      );

    // 1. Only input_tokens (output_tokens missing, no modelUsage) -> preserve inputTokens, totalTokens=null
    const onlyInput = parse({ usage: { input_tokens: 120 }, total_cost_usd: 0.015 }, true);
    assert.ok(onlyInput !== null);
    assert.equal(onlyInput.usage.inputTokens, 120);
    assert.equal(onlyInput.usage.outputTokens, null);
    assert.equal(onlyInput.usage.totalTokens, null);
    assert.equal(onlyInput.usage.source, "cli_reported");
    // Existing gateway cost logic stays intact
    assert.equal(onlyInput.cost.totalUsd, null);
    assert.equal(onlyInput.cost.costBasis, "cli_estimated");
    assert.equal(onlyInput.cost.cliReportedUsd, 0.015);

    // 2. Only output_tokens (input_tokens missing, no modelUsage) -> preserve outputTokens, totalTokens=null
    const onlyOutput = parse({ usage: { output_tokens: 45 }, total_cost_usd: 0.015 }, false);
    assert.ok(onlyOutput !== null);
    assert.equal(onlyOutput.usage.inputTokens, null);
    assert.equal(onlyOutput.usage.outputTokens, 45);
    assert.equal(onlyOutput.usage.totalTokens, null);
    assert.equal(onlyOutput.usage.source, "cli_reported");
    assert.equal(onlyOutput.cost.totalUsd, 0.015);
    assert.equal(onlyOutput.cost.costBasis, "cli_reported");

    // 3. Only cache_read_input_tokens (both core fields missing) -> preserve cacheReadInputTokens, totalTokens=null
    const onlyCache = parse({ usage: { cache_read_input_tokens: 300 } });
    assert.ok(onlyCache !== null);
    assert.equal(onlyCache.usage.inputTokens, null);
    assert.equal(onlyCache.usage.outputTokens, null);
    assert.equal(onlyCache.usage.cacheReadInputTokens, 300);
    assert.equal(onlyCache.usage.totalTokens, null);
    assert.equal(onlyCache.usage.source, "cli_reported");

    // 4. Top-level input_tokens + modelUsage lacking outputTokens -> cannot backfill outputTokens -> totalTokens=null
    const unbackfillableOutput = parse({
      usage: { input_tokens: 120 },
      modelUsage: {
        "gemini-2.5-pro": { inputTokens: 120 },
      },
    });
    assert.ok(unbackfillableOutput !== null);
    assert.equal(unbackfillableOutput.usage.inputTokens, 120);
    assert.equal(unbackfillableOutput.usage.outputTokens, null);
    assert.equal(unbackfillableOutput.usage.totalTokens, null);

    // 5. Top-level input_tokens + multi-model modelUsage with incomplete outputTokens -> totalTokens=null, no double-counting
    const partialMultiModel = parse({
      usage: { input_tokens: 120 },
      modelUsage: {
        "gemini-2.5-pro": { inputTokens: 70, outputTokens: 25 },
        "gemini-2.5-flash": { inputTokens: 50 },
      },
    });
    assert.ok(partialMultiModel !== null);
    assert.equal(partialMultiModel.usage.inputTokens, 120);
    assert.equal(partialMultiModel.usage.outputTokens, null);
    assert.equal(partialMultiModel.usage.totalTokens, null);

    // 6. Distinguish explicit 0 from missing null
    const explicitZeroOutput = parse({ usage: { input_tokens: 120, output_tokens: 0 } });
    assert.ok(explicitZeroOutput !== null);
    assert.equal(explicitZeroOutput.usage.inputTokens, 120);
    assert.equal(explicitZeroOutput.usage.outputTokens, 0);
    assert.equal(explicitZeroOutput.usage.totalTokens, 120);

    const explicitZeroInput = parse({ usage: { input_tokens: 0, output_tokens: 45 } });
    assert.ok(explicitZeroInput !== null);
    assert.equal(explicitZeroInput.usage.inputTokens, 0);
    assert.equal(explicitZeroInput.usage.outputTokens, 45);
    assert.equal(explicitZeroInput.usage.totalTokens, 45);

    const explicitZeroBoth = parse({
      usage: { input_tokens: 0, output_tokens: 0 },
      modelUsage: { "gemini-2.5-pro": { inputTokens: 99, outputTokens: 88 } },
    });
    assert.ok(explicitZeroBoth !== null);
    // Explicit 0 in top-level usage MUST NOT be overwritten or double-counted by modelUsage
    assert.equal(explicitZeroBoth.usage.inputTokens, 0);
    assert.equal(explicitZeroBoth.usage.outputTokens, 0);
    assert.equal(explicitZeroBoth.usage.totalTokens, 0);

    const explicitZeroInputOnly = parse({ usage: { input_tokens: 0 } });
    assert.ok(explicitZeroInputOnly !== null);
    assert.equal(explicitZeroInputOnly.usage.inputTokens, 0);
    assert.equal(explicitZeroInputOnly.usage.outputTokens, null);
    assert.equal(explicitZeroInputOnly.usage.totalTokens, null);

    // 7. Complete backfill of explicit 0 outputTokens from modelUsage avoids double-counting inputTokens
    const backfilledZeroOutput = parse({
      usage: { input_tokens: 120 },
      modelUsage: { "gemini-2.5-pro": { inputTokens: 120, outputTokens: 0 } },
    });
    assert.ok(backfilledZeroOutput !== null);
    assert.equal(backfilledZeroOutput.usage.inputTokens, 120);
    assert.equal(backfilledZeroOutput.usage.outputTokens, 0);
    assert.equal(backfilledZeroOutput.usage.totalTokens, 120);

    // 8. Schema accepts partial known usage with totalTokens=null and keeps historical reports valid
    const historicalExample = await readRunReport(
      path.join(REPO_ROOT, "test", "fixtures", "examples", "v01b1-sanitized-report.example.json"),
    );
    assert.equal(isRunReport(historicalExample), true);
    assert.equal(
      isRunReport({
        ...historicalExample,
        usage: {
          ...historicalExample.usage,
          inputTokens: 120,
          outputTokens: null,
          cacheReadInputTokens: null,
          cacheCreationInputTokens: null,
          totalTokens: null,
          source: "simulated_fake_cli",
        },
      }),
      true,
    );
  });
});
