import assert from "node:assert/strict";
import { access, chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ClaudeCodeAdapter,
  evaluateModelVerification,
  isSameModelOrVersionSnapshot,
  parseClaudeCodeJsonOutput,
  verifyExecutableIdentity,
} from "../src/claudeCodeAdapter.js";
import {
  createDefaultMockProfile,
  loadExecutionProfileFromFile,
  validateExecutionProfile,
  type ExecutionProfile,
} from "../src/executionConfig.js";
import { executeProcess, isPidAlive } from "../src/processExecutor.js";
import { resolveEvidencePath } from "../src/redaction.js";
import {
  getDefaultEvidenceBaseDir,
  listRunIds,
  readRunReport,
  runAdapterPreflight,
  runAgentTask,
  runAgentTaskForTest,
  runOfflineTask,
  runOfflineTaskForTest,
} from "../src/runner.js";
import { isRunReport } from "../src/types.js";
import {
  acquireWriterLock,
  getWriterLockPath,
  markWriterBlockedUnconfirmedExit,
  readWriterLockState,
  releaseWriterLock,
} from "../src/writerLock.js";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..");
const CLI_SCRIPT = path.resolve(TEST_DIR, "..", "src", "cli.js");
const FAKE_CLAUDE_SCRIPT = path.resolve(TEST_DIR, "fakeClaudeCli.js");

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "soloforge-v01b1-test-"));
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
      const content = await readFile(filePath, "utf8");
      if (content.trim().length > 0) {
        return content;
      }
    } catch {
      // wait
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for file: ${filePath}`);
}

function makeFakeClaudeProfile(overrides?: {
  readonly executable?: string;
  readonly approvedExecutablePath?: string | null;
  readonly allowRealExecution?: boolean;
  readonly allowSendRepoContent?: boolean;
  readonly strictModelVerification?: boolean;
  readonly trustsUpstreamModelHeader?: boolean;
  readonly viaGateway?: boolean;
  readonly isolationMode?: "strict_isolated" | "supervised_degraded";
  readonly allowedTools?: readonly string[];
  readonly timeoutMs?: number;
  readonly killGraceMs?: number;
  readonly requestedModel?: string;
  readonly expectedModelFamily?: string | null;
  readonly trustedAliasTarget?: string | null;
  readonly credentialEnvVar?: string;
}): ExecutionProfile {
  return {
    role: "developer",
    tool: {
      kind: "claude_code_cli",
      executable: overrides?.executable ?? "claude",
      minVersion: "2.0.0",
      ...(overrides?.approvedExecutablePath !== undefined
        ? { approvedExecutablePath: overrides.approvedExecutablePath }
        : {}),
    },
    connection: {
      name: "test-gemini-gateway",
      provider: "gemini_via_compatible_gateway",
      protocol: "anthropic_messages_compatible",
      baseUrl: "https://fake-gateway.example.invalid",
      authType: "api_key_env",
      credentialEnvVar: overrides?.credentialEnvVar ?? "SOLOFORGE_TEST_GATEWAY_KEY",
      viaGateway: overrides?.viaGateway ?? true,
      gatewayName: "fake-compatible-gateway",
      declaredUpstream: "gemini-api",
      trustsUpstreamModelHeader: overrides?.trustsUpstreamModelHeader ?? true,
    },
    model: {
      requestedModel: overrides?.requestedModel ?? "gemini-2.5-pro",
      expectedModelFamily:
        overrides?.expectedModelFamily !== undefined ? overrides.expectedModelFamily : "gemini",
      strictModelVerification: overrides?.strictModelVerification ?? false,
      ...(overrides?.trustedAliasTarget !== undefined
        ? { trustedAliasTarget: overrides.trustedAliasTarget }
        : {}),
    },
    policy: {
      allowRealExecution: overrides?.allowRealExecution ?? true,
      allowSendRepoContent: overrides?.allowSendRepoContent ?? true,
      workspaceMode: "disposable_temp_fixture",
      permissionMode: "acceptEdits",
      allowedTools: overrides?.allowedTools ?? ["Read", "Edit"],
      disallowedTools: ["Bash", "PowerShell", "WebFetch", "WebSearch", "Write", "NotebookEdit"],
      isolationMode: overrides?.isolationMode ?? "supervised_degraded",
      timeoutMs: overrides?.timeoutMs ?? 15_000,
      killGraceMs: overrides?.killGraceMs ?? 150,
      confirmExitTimeoutMs: 1500,
      maxOutputBytes: 256 * 1024,
      maxBudgetUsd: 0.5,
      maxCliLaunches: 1,
    },
  };
}

function makeFakeEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const fakeGatewaySecret = ["sk", "ant", "FAKE_GATEWAY_ENV_SECRET_123456"].join("-");
  const fakeOpenAiSecret = ["sk", "proj", "HOST_UNRELATED_OPENAI_SECRET_999"].join("-");
  const fakeGithubToken = ["ghp", "HOST_UNRELATED_GITHUB_TOKEN_999"].join("_");
  return {
    PATH: process.env["PATH"] ?? "",
    SOLOFORGE_TEST_GATEWAY_KEY: fakeGatewaySecret,
    OPENAI_API_KEY: fakeOpenAiSecret,
    GITHUB_TOKEN: fakeGithubToken,
    HOST_SECRET_MARKER: "DO_NOT_INHERIT_ME",
    ...extra,
  };
}

describe("V01-B1 Claude Code Adapter, Offline Preflight & V01-A Legacy Fixes", () => {
  it("V01-A Legacy Fixes: trusted allowedPaths, distinct verifier evidence, direct relative report re-read, and historical compatibility", async () => {
    await withTempDir(async (evidenceBaseDir) => {
      const validReport = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      assert.equal(isRunReport(validReport), true);
      assert.ok(validReport.changes !== null);

      // 1. Report cannot expand its own allowedPaths beyond trusted task constraints
      const selfWidenedReport = {
        ...validReport,
        changes: {
          ...validReport.changes,
          allowedPaths: ["src/tags.mjs", "evil.txt"],
          changedFiles: ["src/tags.mjs", "evil.txt"],
          addedFiles: ["evil.txt"],
          modifiedFiles: ["src/tags.mjs"],
          unauthorizedPaths: [],
        },
      };
      assert.equal(isRunReport(selfWidenedReport), false);

      // Explicit trusted constraints also work when narrower
      assert.equal(isRunReport(validReport, { allowedPaths: ["src/tags.mjs"] }), true);
      assert.equal(isRunReport(validReport, { allowedPaths: ["src/other.mjs"] }), false);

      // 2. Baseline and candidate verifier evidence paths cannot be mixed/reused
      const mixedEvidenceReport = {
        ...validReport,
        evidence: {
          ...validReport.evidence,
          baselineVerifierPath: validReport.evidence.candidateVerifierPath,
        },
      };
      assert.equal(isRunReport(mixedEvidenceReport), false);

      // 3. Relative report path emitted by CLI (<runId>/report.json) can be directly re-read
      const directRelativeReload = await readRunReport(
        validReport.evidence.reportPath,
        evidenceBaseDir,
      );
      assert.deepEqual(directRelativeReload, validReport);

      const cliReportExec = await executeProcess({
        executable: process.execPath,
        args: [
          CLI_SCRIPT,
          "report",
          validReport.evidence.reportPath,
          "--evidence-dir",
          evidenceBaseDir,
          "--json",
        ],
        cwd: process.cwd(),
        timeoutMs: 10_000,
      });
      assert.equal(cliReportExec.summary.exitCode, 0, cliReportExec.stderr);
      assert.deepEqual(JSON.parse(cliReportExec.stdout), validReport);

      // Traversal on run-prefixed .json path must be rejected
      await assert.rejects(
        () => readRunReport("run-123/../../etc/passwd.json", evidenceBaseDir),
        /Unsafe report path rejected/,
      );

      // 4. Both V01-A and V01-B1 example reports & config example pass strict validation
      const v01aExample = await readRunReport(
        path.join(REPO_ROOT, "docs", "examples", "v01a-sanitized-report.example.json"),
      );
      assert.equal(v01aExample.schemaVersion, "v01-a.1");

      const v01b1Example = await readRunReport(
        path.join(REPO_ROOT, "docs", "examples", "v01b1-sanitized-report.example.json"),
      );
      assert.equal(v01b1Example.schemaVersion, "v01-b.2");
      assert.equal(v01b1Example.executionMode, "fake_cli");
      assert.equal(v01b1Example.isAi, false);
      assert.equal(v01b1Example.status, "passed");

      const exampleProfile = await loadExecutionProfileFromFile(
        path.join(REPO_ROOT, "docs", "examples", "v01b1-execution-config.example.json"),
      );
      assert.equal(exampleProfile.tool.kind, "claude_code_cli");
      assert.equal(exampleProfile.policy.allowRealExecution, false);
    });
  });

  it("Execution Config: validates independent Role/CLI/Connection/Model/Policy and rejects unsafe settings", () => {
    const base = makeFakeClaudeProfile();
    assert.equal(validateExecutionProfile(base).valid, true);

    // Literal API key in credentialEnvVar must be rejected
    const literalSecretKey = ["sk", "ant", "LITERAL_SECRET_SHOULD_FAIL"].join("-");
    const literalSecretRes = validateExecutionProfile({
      ...base,
      connection: { ...base.connection, credentialEnvVar: literalSecretKey },
    });
    assert.equal(literalSecretRes.valid, false);

    // bypassPermissions must be rejected
    const bypassRes = validateExecutionProfile({
      ...base,
      policy: { ...base.policy, permissionMode: "bypassPermissions" },
    });
    assert.equal(bypassRes.valid, false);

    // Fixed fixture tool whitelist strictly allows only Read & Edit (rejects Bash, Write, Agent)
    for (const badTools of [["Read", "Edit", "Bash"], ["Read", "Edit", "Write"], ["Read", "Agent"]]) {
      const res = validateExecutionProfile({
        ...base,
        policy: { ...base.policy, allowedTools: badTools },
      });
      assert.equal(res.valid, false, `Expected allowedTools ${badTools.join(",")} to be rejected`);
    }

    // Arbitrary executable paths/commands in configuration must be rejected
    for (const badExec of ["/bin/echo", "/usr/bin/env", "./claude", "node", "sh"]) {
      const res = validateExecutionProfile({
        ...base,
        tool: { ...base.tool, executable: badExec },
      });
      assert.equal(res.valid, false, `Expected executable ${badExec} to be rejected`);
    }

    // Automatic retry (maxCliLaunches > 1) must be rejected in V01-B1
    const retryRes = validateExecutionProfile({
      ...base,
      policy: { ...base.policy, maxCliLaunches: 2 },
    });
    assert.equal(retryRes.valid, false);
  });

  it("Offline Preflight: distinguishes ready, not_installed, incompatible_version, config_missing, capability_unverified, and split CLI/OS isolation", async () => {
    const supervisedProfile = makeFakeClaudeProfile({ isolationMode: "supervised_degraded" });
    const strictProfile = makeFakeClaudeProfile({ isolationMode: "strict_isolated" });
    const envSource = makeFakeEnv();

    // 1. Ready under supervised_degraded with full CLI capabilities, honestly reporting OS sandbox gaps & never leaking credentials
    const ready = await runAdapterPreflight(supervisedProfile, {
      envSource,
      internalHooks: {
        fakeCliInvocation: {
          executable: process.execPath,
          prefixArgs: [FAKE_CLAUDE_SCRIPT],
        },
      },
    });
    assert.equal(ready.status, "ready");
    assert.equal(ready.executionMode, "fake_cli");
    assert.equal(ready.offlineOnly, true);
    assert.equal(ready.cliVersion, "2.1.351");
    assert.equal(ready.capabilities.nonInteractivePrint, "verified");
    assert.equal(ready.capabilities.structuredJsonOutput, "verified");
    assert.equal(ready.capabilities.permissionControls, "verified");
    assert.equal(ready.capabilities.isolationFlags, "verified");
    assert.equal(ready.isolationAssessment.cliPermissionRestrictions.enforceable, true);
    assert.equal(ready.isolationAssessment.osSandbox.enforced, false);
    assert.equal(ready.isolationAssessment.osSandbox.appliesToActor, false);
    assert.equal(ready.isolationAssessment.osSandbox.appliesToCandidateVerification, false);
    assert.equal(ready.isolationAssessment.effectiveMode, "supervised_degraded");
    assert.equal(ready.credentialCheck.present, true);
    assert.equal(
      JSON.stringify(ready).includes(envSource["SOLOFORGE_TEST_GATEWAY_KEY"] ?? "NEVER"),
      false,
      "Preflight must never expose credential values",
    );

    // 2. strict_isolated MUST be blocked even when all CLI flags are present (OS sandbox missing for actor & candidate verification)
    const strictBlocked = await runAdapterPreflight(strictProfile, {
      envSource,
      internalHooks: {
        fakeCliInvocation: {
          executable: process.execPath,
          prefixArgs: [FAKE_CLAUDE_SCRIPT],
        },
      },
    });
    assert.equal(strictBlocked.status, "blocked");
    assert.equal(strictBlocked.isolationAssessment.effectiveMode, "blocked");
    assert.equal(strictBlocked.isolationAssessment.cliPermissionRestrictions.enforceable, true);
    assert.equal(strictBlocked.isolationAssessment.osSandbox.enforced, false);
    assert.equal(strictBlocked.isolationAssessment.osSandbox.appliesToCandidateVerification, false);

    // 3. CLI not installed
    const missing = await runAdapterPreflight(supervisedProfile, {
      envSource,
      internalHooks: { simulateMissingExecutable: true },
    });
    assert.equal(missing.status, "not_installed");

    // 4. Incompatible version
    const oldVer = await runAdapterPreflight(supervisedProfile, {
      envSource,
      internalHooks: {
        fakeCliInvocation: {
          executable: process.execPath,
          prefixArgs: [FAKE_CLAUDE_SCRIPT],
          extraEnv: { FAKE_CLAUDE_VERSION: "1.0.0 (Claude Code)" },
        },
      },
    });
    assert.equal(oldVer.status, "incompatible_version");
    assert.equal(oldVer.cliVersion, "1.0.0");

    // 5. Missing credential env var -> config_missing
    const missingCred = await runAdapterPreflight(supervisedProfile, {
      envSource: { PATH: process.env["PATH"] ?? "" },
      internalHooks: {
        fakeCliInvocation: {
          executable: process.execPath,
          prefixArgs: [FAKE_CLAUDE_SCRIPT],
        },
      },
    });
    assert.equal(missingCred.status, "config_missing");
    assert.equal(missingCred.credentialCheck.present, false);

    // 6. Missing JSON capability -> capability_unverified
    const missingJson = await runAdapterPreflight(supervisedProfile, {
      envSource,
      internalHooks: {
        fakeCliInvocation: {
          executable: process.execPath,
          prefixArgs: [FAKE_CLAUDE_SCRIPT],
          extraEnv: { FAKE_CLAUDE_HELP_MODE: "missing_json" },
        },
      },
    });
    assert.equal(missingJson.status, "capability_unverified");

    // 7. Missing CLI isolation flags -> blocked in strict_isolated, degraded with CLI + OS gaps in supervised_degraded
    const blockedIsolation = await runAdapterPreflight(strictProfile, {
      envSource,
      internalHooks: {
        fakeCliInvocation: {
          executable: process.execPath,
          prefixArgs: [FAKE_CLAUDE_SCRIPT],
          extraEnv: { FAKE_CLAUDE_HELP_MODE: "missing_isolation" },
        },
      },
    });
    assert.equal(blockedIsolation.status, "blocked");
    assert.equal(blockedIsolation.isolationAssessment.cliPermissionRestrictions.enforceable, false);

    const degradedIsolation = await runAdapterPreflight(supervisedProfile, {
      envSource,
      internalHooks: {
        fakeCliInvocation: {
          executable: process.execPath,
          prefixArgs: [FAKE_CLAUDE_SCRIPT],
          extraEnv: { FAKE_CLAUDE_HELP_MODE: "missing_isolation" },
        },
      },
    });
    assert.equal(degradedIsolation.status, "ready");
    assert.equal(degradedIsolation.isolationAssessment.effectiveMode, "supervised_degraded");
    assert.equal(degradedIsolation.isolationAssessment.cliPermissionRestrictions.enforceable, false);
    assert.ok(degradedIsolation.isolationAssessment.cliPermissionRestrictions.gaps.length > 0);
    assert.ok(degradedIsolation.isolationAssessment.osSandbox.gaps.length > 0);
  });

  it("Authorization Gate (R1-P1-1): explicitRealExecutionAuthorized defaults to false across runner, test runner, adapter, and CLI", async () => {
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const captureFile = path.join(tempRoot, "should-not-exist.json");
      const authorizedPolicyProfile = makeFakeClaudeProfile({ allowRealExecution: true });

      // 1. Omitting explicitRealExecutionAuthorized in runAgentTaskForTest MUST block even when profile.policy.allowRealExecution=true
      const omittedAuthReport = await runAgentTaskForTest(
        {
          profile: authorizedPolicyProfile,
          evidenceBaseDir,
        },
        {
          envSource: makeFakeEnv(),
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_CAPTURE_FILE: captureFile },
          },
        },
      );
      assert.equal(omittedAuthReport.status, "blocked");
      assert.equal(omittedAuthReport.failureCode, "real_execution_unauthorized");
      assert.equal(omittedAuthReport.usage?.cliLaunchCount, 0);
      assert.equal(isRunReport(omittedAuthReport), true);
      await assert.rejects(() => access(captureFile), /ENOENT/);

      // 2. Omitting explicitRealExecutionAuthorized in production runAgentTask MUST block
      const prodOmittedReport = await runAgentTask({
        profile: authorizedPolicyProfile,
        evidenceBaseDir,
      });
      assert.equal(prodOmittedReport.status, "blocked");
      assert.equal(prodOmittedReport.failureCode, "real_execution_unauthorized");
      assert.equal(prodOmittedReport.usage?.cliLaunchCount, 0);

      // 3. Direct ClaudeCodeAdapter.execute without explicitRealExecutionAuthorized=true MUST refuse without launching
      const adapter = new ClaudeCodeAdapter();
      const directOut = await adapter.execute({
        runId: "run-direct-auth-check",
        workspaceDir: tempRoot,
        isolatedConfigDir: tempRoot,
        taskPrompt: "Fix removeEmptyTags",
        allowedPaths: ["src/tags.mjs"],
        profile: authorizedPolicyProfile,
        envSource: makeFakeEnv(),
        internalHooks: {
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_CAPTURE_FILE: captureFile },
          },
        },
      });
      assert.equal(directOut.outcome, "failed");
      assert.equal(directOut.usage.cliLaunchCount, 0);
      await assert.rejects(() => access(captureFile), /ENOENT/);

      // 4. policy.allowRealExecution=false with explicitRealExecutionAuthorized=true MUST still block
      const policyFalseReport = await runAgentTaskForTest(
        {
          profile: makeFakeClaudeProfile({ allowRealExecution: false }),
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
        },
        {
          envSource: makeFakeEnv(),
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_CAPTURE_FILE: captureFile },
          },
        },
      );
      assert.equal(policyFalseReport.status, "blocked");
      assert.equal(policyFalseReport.failureCode, "real_execution_unauthorized");
      assert.equal(policyFalseReport.usage?.cliLaunchCount, 0);

      // 5. policy.allowSendRepoContent=false MUST block before spawn
      const noSendReport = await runAgentTaskForTest(
        {
          profile: makeFakeClaudeProfile({
            allowRealExecution: true,
            allowSendRepoContent: false,
          }),
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
        },
        { envSource: makeFakeEnv() },
      );
      assert.equal(noSendReport.status, "blocked");
      assert.equal(noSendReport.failureCode, "real_execution_unauthorized");
      assert.equal(noSendReport.usage?.cliLaunchCount, 0);

      // 6. CLI run --config without --allow-real-execution MUST block
      const configPath = path.join(tempRoot, "profile.json");
      await writeFile(configPath, JSON.stringify(authorizedPolicyProfile), "utf8");
      const cliBlocked = await executeProcess({
        executable: process.execPath,
        args: [CLI_SCRIPT, "run", "--config", configPath, "--evidence-dir", evidenceBaseDir, "--json"],
        cwd: process.cwd(),
        timeoutMs: 10_000,
      });
      assert.equal(cliBlocked.summary.exitCode, 1);
      const parsed: unknown = JSON.parse(cliBlocked.stdout);
      assert.equal(isRunReport(parsed), true);
      if (isRunReport(parsed)) {
        assert.equal(parsed.status, "blocked");
        assert.equal(parsed.failureCode, "real_execution_unauthorized");
      }
    });
  });

  it("Trusted CLI Enforcement (R1-P1-2): preflight and execute reject arbitrary executables and planted temp-dir binaries", async () => {
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const markerFile = path.join(tempRoot, "planted-executed.txt");

      // 1. In-memory profile bypassing config loader with arbitrary executable (/bin/echo) is rejected in BOTH preflight and execute
      const arbitraryProfile = makeFakeClaudeProfile({ executable: "/bin/echo" });
      const preArb = await runAdapterPreflight(arbitraryProfile, { envSource: makeFakeEnv() });
      assert.equal(preArb.status, "blocked");
      assert.ok(preArb.issues.some((issue) => issue.code === "untrusted_executable"));

      const runArb = await runAgentTask({
        profile: arbitraryProfile,
        explicitRealExecutionAuthorized: true,
        evidenceBaseDir,
      });
      assert.equal(runArb.status, "blocked");
      assert.equal(runArb.failureCode, "untrusted_executable");
      assert.equal(runArb.usage?.cliLaunchCount, 0);

      const adapter = new ClaudeCodeAdapter();
      const directArb = await adapter.execute({
        runId: "run-untrusted-direct",
        workspaceDir: tempRoot,
        isolatedConfigDir: tempRoot,
        taskPrompt: "Fix removeEmptyTags",
        allowedPaths: ["src/tags.mjs"],
        profile: arbitraryProfile,
        explicitRealExecutionAuthorized: true,
        envSource: makeFakeEnv(),
      });
      assert.equal(directArb.outcome, "failed");
      assert.equal(directArb.usage.cliLaunchCount, 0);
      assert.match(directArb.errorMessage ?? "", /untrusted executable/i);

      // 2. Planted executable named "claude" inside os.tmpdir() prepended to PATH MUST be rejected without executing
      const plantedBinDir = path.join(tempRoot, "planted-bin");
      await mkdir(plantedBinDir, { recursive: true });
      const plantedClaude = path.join(plantedBinDir, "claude");
      await writeFile(
        plantedClaude,
        `#!/bin/sh\necho PLANTED > ${JSON.stringify(markerFile)}\necho "2.1.351 (Claude Code)"\n`,
        "utf8",
      );
      await chmod(plantedClaude, 0o755);

      const plantedEnv = makeFakeEnv({ PATH: plantedBinDir });
      const prePlanted = await runAdapterPreflight(makeFakeClaudeProfile(), { envSource: plantedEnv });
      assert.equal(prePlanted.status, "blocked");
      assert.ok(prePlanted.issues.some((issue) => issue.code === "untrusted_executable"));
      await assert.rejects(() => access(markerFile), /ENOENT/);

      const runPlanted = await runAgentTaskForTest(
        {
          profile: makeFakeClaudeProfile(),
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
        },
        { envSource: plantedEnv },
      );
      assert.equal(runPlanted.status, "blocked");
      assert.equal(runPlanted.failureCode, "untrusted_executable");
      await assert.rejects(() => access(markerFile), /ENOENT/);
    });
  });

  it("Fake CLI Happy Path: isolated env/args, natural-language prompt, independent verification, clean-copy replay, executionMode=fake_cli, and separated turn/API metrics", async () => {
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const captureFile = path.join(tempRoot, "cli-capture.json");
      const profile = makeFakeClaudeProfile();
      const envSource = makeFakeEnv();

      const report = await runAgentTaskForTest(
        { profile, explicitRealExecutionAuthorized: true, evidenceBaseDir },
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

      assert.equal(report.schemaVersion, "v01-b.2");
      assert.equal(report.status, "passed");
      assert.equal(report.source, "claude_code_cli");
      assert.equal(report.executionMode, "fake_cli");
      assert.equal(report.isAi, false);
      assert.equal(isRunReport(report), true);

      // Stage distinction: text, code modification, candidate verify, and clean-copy replay all true
      assert.deepEqual(report.stages, {
        textResponseSucceeded: true,
        codeModificationSucceeded: true,
        taskVerificationSucceeded: true,
        cleanReplaySucceeded: true,
      });

      // Honest isolation reporting: CLI restrictions enforced, OS sandbox NOT enforced for actor or candidate verify
      assert.equal(report.isolationMode, "supervised_degraded");
      assert.equal(report.isolation?.cliPermissionRestrictionsEnforced, true);
      assert.equal(report.isolation?.osSandboxEnforced, false);
      assert.equal(report.isolation?.osSandboxAppliesToActor, false);
      assert.equal(report.isolation?.osSandboxAppliesToCandidateVerification, false);

      // Baseline failed, candidate passed, clean-copy replay passed with distinct evidence files
      assert.equal(report.baselineAssertions?.status, "failed");
      assert.equal(report.candidateAssertions?.status, "passed");
      assert.equal(report.cleanReplayAssertions?.status, "passed");
      assert.equal(report.cleanReplayAssertions?.passedTests, 4);
      assert.ok(report.evidence.baselineVerifierPath !== null);
      assert.ok(report.evidence.candidateVerifierPath !== null);
      assert.ok(report.evidence.cleanReplayVerifierPath !== undefined);
      assert.ok(report.evidence.cleanReplayVerifierPath !== null);
      assert.equal(
        new Set([
          report.evidence.baselineVerifierPath,
          report.evidence.candidateVerifierPath,
          report.evidence.cleanReplayVerifierPath,
        ]).size,
        3,
      );
      await access(resolveEvidencePath(evidenceBaseDir, report.evidence.cleanReplayVerifierPath));

      // R1-P1-4 & R1-P2-6: CLI launches (1), conversationTurns (3), apiRequestCount (null when unknown), simulated sources
      assert.equal(report.usage?.cliLaunchCount, 1);
      assert.equal(report.usage?.conversationTurns, 3);
      assert.equal(report.usage?.apiRequestCount, null);
      assert.equal(report.usage?.totalTokens, 1740);
      assert.equal(report.usage?.source, "simulated_fake_cli");
      assert.equal(report.cost?.totalUsd, 0.0125);
      assert.equal(report.cost?.source, "simulated_fake_cli");
      assert.equal(report.model?.verificationStatus, "simulated_unverified");
      assert.equal(report.model?.returnedModel, "gemini-2.5-pro");
      assert.equal(report.model?.verifiedUpstreamModel, null);

      // Inspect captured CLI invocation for strict isolation & safe arguments
      const capture = JSON.parse(await readFile(captureFile, "utf8")) as {
        argv: string[];
        cwd: string;
        envKeys: string[];
        home: string | null;
        claudeConfigDir: string | null;
        baseUrl: string | null;
        hasApiKey: boolean;
        stdinPrompt: string;
      };
      assert.ok(capture.argv.includes("--print"));
      assert.ok(capture.argv.includes("--bare"));
      assert.ok(capture.argv.includes("--restricted"));
      assert.ok(capture.argv.includes("--no-session-persistence"));
      assert.ok(capture.argv.includes("--strict-mcp-config"));
      assert.ok(capture.argv.includes("--disable-slash-commands"));
      assert.ok(capture.argv.includes("--permission-prompts"));
      assert.equal(capture.argv.includes("--dangerously-skip-permissions"), false);
      assert.equal(capture.argv.includes("bypassPermissions"), false);

      // Environment isolation: isolated HOME/CLAUDE_CONFIG_DIR, no leaked host secrets
      assert.ok(capture.home !== null && capture.home !== os.homedir());
      assert.equal(capture.claudeConfigDir, capture.home);
      assert.equal(capture.baseUrl, "https://fake-gateway.example.invalid");
      assert.equal(capture.hasApiKey, true);
      assert.equal(capture.envKeys.includes("OPENAI_API_KEY"), false);
      assert.equal(capture.envKeys.includes("GITHUB_TOKEN"), false);
      assert.equal(capture.envKeys.includes("HOST_SECRET_MARKER"), false);
      assert.equal(capture.envKeys.includes("SOLOFORGE_TEST_GATEWAY_KEY"), false);

      // Natural-language task prompt ONLY (no patch / solution leaked)
      assert.match(capture.stdinPrompt, /removeEmptyTags/);
      assert.equal(capture.stdinPrompt.includes("tags.filter("), false);

      // Report re-read directly via relative reportPath
      const reloaded = await readRunReport(report.evidence.reportPath, evidenceBaseDir);
      assert.deepEqual(reloaded, report);
    });
  });

  it("Fake CLI Failures: no_change, wrong_implementation, extra_file, symlink_escape, permission_denied, non_zero_exit, corrupted_output, unexpected_schema", async () => {
    await withTempDir(async (evidenceBaseDir) => {
      const runMode = (mode: string) =>
        runAgentTaskForTest(
          {
            profile: makeFakeClaudeProfile(),
            explicitRealExecutionAuthorized: true,
            evidenceBaseDir,
          },
          {
            envSource: makeFakeEnv(),
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CLAUDE_SCRIPT],
              extraEnv: { FAKE_CLAUDE_MODE: mode },
            },
          },
        );

      // no_change: text succeeded, codeMod failed, verify failed
      const noChange = await runMode("no_change");
      assert.equal(noChange.status, "failed");
      assert.equal(noChange.failureCode, "assertion_failed");
      assert.equal(noChange.stages?.textResponseSucceeded, true);
      assert.equal(noChange.stages?.codeModificationSucceeded, false);
      assert.equal(noChange.stages?.taskVerificationSucceeded, false);
      assert.equal(isRunReport(noChange), true);

      // wrong_implementation: text & codeMod succeeded, verify failed
      const wrongImpl = await runMode("wrong_implementation");
      assert.equal(wrongImpl.status, "failed");
      assert.equal(wrongImpl.failureCode, "assertion_failed");
      assert.equal(wrongImpl.stages?.textResponseSucceeded, true);
      assert.equal(wrongImpl.stages?.codeModificationSucceeded, true);
      assert.equal(wrongImpl.stages?.taskVerificationSucceeded, false);
      assert.equal(isRunReport(wrongImpl), true);

      // extra_file: out_of_bounds_modification
      const extraFile = await runMode("extra_file");
      assert.equal(extraFile.status, "failed");
      assert.equal(extraFile.failureCode, "out_of_bounds_modification");
      assert.equal(extraFile.cleanReplayAssertions, null);
      assert.equal(isRunReport(extraFile), true);

      // symlink_escape
      const symEscape = await runMode("symlink_escape");
      assert.equal(symEscape.status, "failed");
      assert.equal(symEscape.failureCode, "symlink_escape");
      assert.equal(isRunReport(symEscape), true);

      // permission_denied
      const permDenied = await runMode("permission_denied");
      assert.equal(permDenied.status, "failed");
      assert.equal(permDenied.failureCode, "permission_denied");
      assert.ok((permDenied.permissionDenials?.length ?? 0) > 0);
      assert.equal(isRunReport(permDenied), true);

      // non_zero_exit with secret redaction
      const nonZero = await runMode("non_zero_exit");
      assert.equal(nonZero.status, "failed");
      assert.equal(nonZero.failureCode, "non_zero_exit");
      const stderrSecret = ["sk", "ant", "FAKE_CLI_STDERR_SECRET_123456"].join("-");
      assert.equal(JSON.stringify(nonZero).includes(stderrSecret), false);
      assert.equal(isRunReport(nonZero), true);

      // corrupted_output & unexpected_schema
      const corrupted = await runMode("corrupted_output");
      assert.equal(corrupted.status, "failed");
      assert.equal(corrupted.failureCode, "corrupted_output");
      assert.equal(isRunReport(corrupted), true);

      const unexpected = await runMode("unexpected_schema");
      assert.equal(unexpected.status, "failed");
      assert.equal(unexpected.failureCode, "corrupted_output");
      assert.equal(isRunReport(unexpected), true);
    });
  });

  it("Model Identity & Simulation Separation (R1-P1-3, R1-P1-4): rejects same-family wrong model, separates requested/returned/upstream, and blocks simulated runs from posing as real", async () => {
    // Unit checks on strict model matching
    assert.equal(isSameModelOrVersionSnapshot("gemini-2.5-pro", "gemini-2.5-pro"), true);
    assert.equal(isSameModelOrVersionSnapshot("gemini-2.5-pro", "gemini-2.5-pro-001"), true);
    assert.equal(isSameModelOrVersionSnapshot("claude-sonnet-4", "claude-sonnet-4-20250514"), true);
    assert.equal(isSameModelOrVersionSnapshot("gemini-2.5-pro", "gemini-2.5-flash"), false);
    assert.equal(isSameModelOrVersionSnapshot("gemini-2.5-pro", "gemini-2.5-pro-lite"), false);
    assert.equal(isSameModelOrVersionSnapshot("gemini-2.5-pro-001", "gemini-2.5"), false);

    const gwProfile = makeFakeClaudeProfile({ viaGateway: true, trustsUpstreamModelHeader: true });
    // Same family different model in real_cli MUST be alias_mismatch (NEVER verified)
    const sameFamWrong = evaluateModelVerification(
      gwProfile,
      "gemini-2.5-pro",
      { verifiedUpstreamModel: "gemini-2.5-flash", requestId: "req-1" },
      "real_cli",
    );
    assert.equal(sameFamWrong.verificationStatus, "alias_mismatch");
    assert.equal(sameFamWrong.verifiedUpstreamModel, null);
    assert.equal(sameFamWrong.returnedModel, "gemini-2.5-pro");

    // Exact/numeric snapshot in real_cli via trusted gateway -> verified, preserving distinct returnedModel & verifiedUpstreamModel
    const realVerified = evaluateModelVerification(
      gwProfile,
      "gemini-2.5-pro",
      { verifiedUpstreamModel: "gemini-2.5-pro-001", requestId: "req-2" },
      "real_cli",
    );
    assert.equal(realVerified.verificationStatus, "verified");
    assert.equal(realVerified.requestedModel, "gemini-2.5-pro");
    assert.equal(realVerified.returnedModel, "gemini-2.5-pro");
    assert.equal(realVerified.verifiedUpstreamModel, "gemini-2.5-pro-001");

    // Bare alias in direct real_cli -> unverified_alias (NEVER verified)
    const bareAliasDirect = evaluateModelVerification(
      makeFakeClaudeProfile({ viaGateway: false, requestedModel: "sonnet", expectedModelFamily: null }),
      "sonnet",
      null,
      "real_cli",
    );
    assert.equal(bareAliasDirect.verificationStatus, "unverified_alias");
    assert.equal(bareAliasDirect.verifiedUpstreamModel, null);

    // Fake CLI with matching attestation -> simulated_unverified (NEVER verified)
    const fakeSim = evaluateModelVerification(
      gwProfile,
      "gemini-2.5-pro",
      { verifiedUpstreamModel: "gemini-2.5-pro-001", requestId: "req-fake" },
      "fake_cli",
    );
    assert.equal(fakeSim.verificationStatus, "simulated_unverified");
    assert.equal(fakeSim.verifiedUpstreamModel, null);

    await withTempDir(async (evidenceBaseDir) => {
      const envSource = makeFakeEnv();

      // 1. End-to-end: same family different model (gemini-2.5-pro vs gemini-2.5-flash) -> failed/model_mismatch
      const sameFamRun = await runAgentTaskForTest(
        { profile: makeFakeClaudeProfile(), explicitRealExecutionAuthorized: true, evidenceBaseDir },
        {
          envSource,
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "fix_valid_same_family_wrong_model" },
          },
        },
      );
      assert.equal(sameFamRun.status, "failed");
      assert.equal(sameFamRun.failureCode, "model_mismatch");
      assert.equal(sameFamRun.model?.verificationStatus, "alias_mismatch");
      assert.equal(sameFamRun.model?.returnedModel, "gemini-2.5-flash");
      assert.equal(sameFamRun.model?.verifiedUpstreamModel, null);
      assert.equal(isRunReport(sameFamRun), true);

      // 2. End-to-end: cross-family mismatch (requested gemini, returned claude) -> failed/model_mismatch
      const crossFamRun = await runAgentTaskForTest(
        { profile: makeFakeClaudeProfile(), explicitRealExecutionAuthorized: true, evidenceBaseDir },
        {
          envSource,
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "fix_valid_alias_mismatch" },
          },
        },
      );
      assert.equal(crossFamRun.status, "failed");
      assert.equal(crossFamRun.failureCode, "model_mismatch");
      assert.equal(crossFamRun.model?.verificationStatus, "alias_mismatch");
      assert.equal(isRunReport(crossFamRun), true);

      // 3. Strict model verification blocks BOTH gateway echo AND fake_cli simulated_unverified
      const strictEcho = await runAgentTaskForTest(
        {
          profile: makeFakeClaudeProfile({
            strictModelVerification: true,
            trustsUpstreamModelHeader: false,
          }),
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
        },
        {
          envSource,
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "fix_valid_gateway_echo" },
          },
        },
      );
      assert.equal(strictEcho.status, "blocked");
      assert.equal(strictEcho.failureCode, "model_unverified");
      assert.equal(strictEcho.model?.verificationStatus, "unverified_gateway_echo");

      const strictFake = await runAgentTaskForTest(
        {
          profile: makeFakeClaudeProfile({
            strictModelVerification: true,
            trustsUpstreamModelHeader: true,
          }),
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
        },
        {
          envSource,
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "fix_valid_verified" },
          },
        },
      );
      assert.equal(strictFake.status, "blocked");
      assert.equal(strictFake.failureCode, "model_unverified");
      assert.equal(strictFake.model?.verificationStatus, "simulated_unverified");

      // 4. Non-strict gateway echo still honestly reports unverified_gateway_echo
      const relaxedEcho = await runAgentTaskForTest(
        {
          profile: makeFakeClaudeProfile({
            strictModelVerification: false,
            trustsUpstreamModelHeader: false,
          }),
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
        },
        {
          envSource,
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "fix_valid_gateway_echo" },
          },
        },
      );
      assert.equal(relaxedEcho.status, "passed");
      assert.equal(relaxedEcho.model?.verificationStatus, "unverified_gateway_echo");
      assert.equal(relaxedEcho.model?.verifiedUpstreamModel, null);
      assert.equal(isRunReport(relaxedEcho), true);

      // 5. Schema rejects fake_cli masquerading as real_cli / verified / cli_reported / strict_isolated without OS sandbox
      const forgedReports: readonly [string, unknown][] = [
        ["fake_cli claiming isAi=true", { ...relaxedEcho, isAi: true }],
        [
          "fake_cli claiming verified model",
          {
            ...relaxedEcho,
            model: {
              ...relaxedEcho.model,
              verificationStatus: "verified",
              verifiedUpstreamModel: "gemini-2.5-pro-001",
            },
          },
        ],
        [
          "fake_cli claiming cli_reported usage",
          { ...relaxedEcho, usage: { ...relaxedEcho.usage, source: "cli_reported" } },
        ],
        [
          "fake_cli claiming cli_reported cost",
          { ...relaxedEcho, cost: { ...relaxedEcho.cost, source: "cli_reported" } },
        ],
        [
          "strict_isolated without OS sandbox on candidate verification",
          {
            ...relaxedEcho,
            isolationMode: "strict_isolated",
            isolation: {
              ...relaxedEcho.isolation,
              effectiveMode: "strict_isolated",
              osSandboxEnforced: false,
              osSandboxAppliesToCandidateVerification: false,
            },
          },
        ],
      ];
      for (const [label, sample] of forgedReports) {
        assert.equal(isRunReport(sample), false, `Expected forged report to be rejected: ${label}`);
      }
    });
  });

  it("Usage/Cost Separation, Unknown Cost, & Text Response Validation (R1-P2-6, R1-P2-7): separates turns vs apiRequestCount and rejects blank/missing/invalid text", async () => {
    // Direct parser verification: num_turns != apiRequestCount
    const parsedTurnsOnly = parseClaudeCodeJsonOutput(
      JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok", num_turns: 4 }),
      1,
      0.5,
      "fake_cli",
    );
    assert.equal(parsedTurnsOnly?.usage.cliLaunchCount, 1);
    assert.equal(parsedTurnsOnly?.usage.conversationTurns, 4);
    assert.equal(parsedTurnsOnly?.usage.apiRequestCount, null);

    await withTempDir(async (evidenceBaseDir) => {
      const envSource = makeFakeEnv();

      // 1. Explicit api_request_count distinct from num_turns
      const explicitApiRun = await runAgentTaskForTest(
        { profile: makeFakeClaudeProfile(), explicitRealExecutionAuthorized: true, evidenceBaseDir },
        {
          envSource,
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "fix_valid_explicit_api_count" },
          },
        },
      );
      assert.equal(explicitApiRun.status, "passed");
      assert.equal(explicitApiRun.usage?.cliLaunchCount, 1);
      assert.equal(explicitApiRun.usage?.conversationTurns, 2);
      assert.equal(explicitApiRun.usage?.apiRequestCount, 5);
      assert.equal(isRunReport(explicitApiRun), true);

      // 2. Unknown usage & cost must be null / 'unknown', NEVER 0
      const unknownUsage = await runAgentTaskForTest(
        { profile: makeFakeClaudeProfile(), explicitRealExecutionAuthorized: true, evidenceBaseDir },
        {
          envSource,
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "fix_valid_usage_unknown" },
          },
        },
      );
      assert.equal(unknownUsage.status, "passed");
      assert.equal(unknownUsage.usage?.cliLaunchCount, 1);
      assert.equal(unknownUsage.usage?.conversationTurns, null);
      assert.equal(unknownUsage.usage?.apiRequestCount, null);
      assert.equal(unknownUsage.usage?.totalTokens, null);
      assert.equal(unknownUsage.usage?.source, "unknown");
      assert.equal(unknownUsage.cost?.totalUsd, null);
      assert.equal(unknownUsage.cost?.source, "unknown");
      assert.equal(isRunReport(unknownUsage), true);
      assert.equal(
        isRunReport({ ...unknownUsage, cost: { ...unknownUsage.cost, source: "unknown", totalUsd: 0 } }),
        false,
      );
      assert.equal(
        isRunReport({ ...unknownUsage, usage: { ...unknownUsage.usage, source: "unknown", totalTokens: 0 } }),
        false,
      );

      // 3. Blank, missing, and non-string text responses must NOT pass, while codeModification & verification are evaluated independently
      for (const badTextMode of [
        "fix_valid_blank_text",
        "fix_valid_missing_text",
        "fix_valid_invalid_text_type",
      ]) {
        const r = await runAgentTaskForTest(
          { profile: makeFakeClaudeProfile(), explicitRealExecutionAuthorized: true, evidenceBaseDir },
          {
            envSource,
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CLAUDE_SCRIPT],
              extraEnv: { FAKE_CLAUDE_MODE: badTextMode },
            },
          },
        );
        assert.equal(r.status, "failed", `Mode ${badTextMode} must fail`);
        assert.equal(r.failureCode, "invalid_text_response", `Mode ${badTextMode} failureCode`);
        assert.equal(r.textResponse, null);
        assert.equal(r.stages?.textResponseSucceeded, false);
        assert.equal(r.stages?.codeModificationSucceeded, true);
        assert.equal(r.stages?.taskVerificationSucceeded, true);
        assert.equal(r.stages?.cleanReplaySucceeded, true);
        assert.equal(isRunReport(r), true);
      }

      // Schema must reject forged report claiming textResponseSucceeded=true with blank/null textResponse
      assert.equal(
        isRunReport({
          ...explicitApiRun,
          textResponse: "   ",
          stages: { ...explicitApiRun.stages, textResponseSucceeded: true },
        }),
        false,
      );
      assert.equal(
        isRunReport({
          ...explicitApiRun,
          textResponse: null,
          stages: { ...explicitApiRun.stages, textResponseSucceeded: true },
        }),
        false,
      );

      // 4. Secrets in CLI result and stderr are completely redacted
      const redactedRun = await runAgentTaskForTest(
        { profile: makeFakeClaudeProfile(), explicitRealExecutionAuthorized: true, evidenceBaseDir },
        {
          envSource,
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "secret_in_result" },
          },
        },
      );
      assert.equal(redactedRun.status, "passed");
      const secretA = ["sk", "ant", "FAKE_RESULT_KEY_9876543210"].join("-");
      const secretB = ["AIzaSy", "FAKE_RESULT_GEMINI_1234567890"].join("");
      assert.equal(JSON.stringify(redactedRun).includes(secretA), false);
      assert.equal(JSON.stringify(redactedRun).includes(secretB), false);
      assert.match(redactedRun.textResponse ?? "", /\[REDACTED\]/);
      assert.ok(redactedRun.evidence.actorStderrPath !== null);
      const stderrText = await readFile(
        resolveEvidencePath(evidenceBaseDir, redactedRun.evidence.actorStderrPath),
        "utf8",
      );
      assert.equal(stderrText.includes(secretB), false);
    });
  });

  it("AbortSignal Across Preflight & Execution (R1-P2-8): cancels pre-aborted, hanging --version, and hanging --help while reaping subprocesses", async () => {
    await withTempDir(async (tempRoot) => {
      const envSource = makeFakeEnv();
      const profile = makeFakeClaudeProfile({ killGraceMs: 120 });

      // 1. Pre-aborted signal cancels preflight immediately
      const preCtrl = new AbortController();
      preCtrl.abort();
      const preCancelled = await runAdapterPreflight(profile, {
        envSource,
        signal: preCtrl.signal,
        internalHooks: {
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
          },
        },
      });
      assert.equal(preCancelled.status, "cancelled");
      assert.ok(preCancelled.issues.some((i) => i.code === "preflight_cancelled"));

      // 2. Active cancel during hanging --version terminates process + grandchild and stops before --help
      const versionPidFile = path.join(tempRoot, "preflight-version-pids.json");
      const versionCtrl = new AbortController();
      const versionPreflightPromise = runAdapterPreflight(profile, {
        envSource,
        signal: versionCtrl.signal,
        killGraceMs: 120,
        internalHooks: {
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_HANG_VERSION_PID_FILE: versionPidFile },
          },
        },
      });
      const vPids = JSON.parse(await waitForFile(versionPidFile, 5_000)) as {
        actorPid: number;
        childPid: number;
      };
      assert.equal(isPidAlive(vPids.actorPid), true);
      assert.equal(isPidAlive(vPids.childPid), true);
      versionCtrl.abort();
      const versionRes = await versionPreflightPromise;
      assert.equal(versionRes.status, "cancelled");
      assert.equal(isPidAlive(vPids.actorPid), false);
      assert.equal(isPidAlive(vPids.childPid), false);

      // 3. Active cancel during hanging --help inside runAgentTaskForTest cancels run, reaps processes, never launches actor
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const helpPidFile = path.join(tempRoot, "preflight-help-pids.json");
      const helpCtrl = new AbortController();
      const runPromise = runAgentTaskForTest(
        {
          profile,
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
          signal: helpCtrl.signal,
        },
        {
          envSource,
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_HANG_HELP_PID_FILE: helpPidFile },
          },
        },
      );
      const hPids = JSON.parse(await waitForFile(helpPidFile, 5_000)) as {
        actorPid: number;
        childPid: number;
      };
      assert.equal(isPidAlive(hPids.actorPid), true);
      assert.equal(isPidAlive(hPids.childPid), true);
      helpCtrl.abort();
      const cancelledRun = await runPromise;
      assert.equal(cancelledRun.status, "cancelled");
      assert.equal(cancelledRun.failureCode, "cancelled");
      assert.equal(cancelledRun.actorExecution, null);
      assert.equal(cancelledRun.usage?.cliLaunchCount, 0);
      assert.equal(isPidAlive(hPids.actorPid), false);
      assert.equal(isPidAlive(hPids.childPid), false);
      assert.equal(isRunReport(cancelledRun), true);
    });
  });

  it("Process Control & Combined Faults: timeout, active cancel, subprocess cleanup, and unconfirmed exit + IO exception", async () => {
    // 1. Timeout reaps fake CLI and grandchild
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const childPidFile = path.join(tempRoot, "timeout-pids.json");
      const report = await runAgentTaskForTest(
        {
          profile: makeFakeClaudeProfile({ timeoutMs: 500, killGraceMs: 120 }),
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
        },
        {
          envSource: makeFakeEnv(),
          childPidFile,
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "hang_with_child" },
          },
        },
      );
      assert.equal(report.status, "timed_out");
      assert.equal(report.actorExecution?.exitConfirmed, true);
      const pids = JSON.parse(await readFile(childPidFile, "utf8")) as {
        actorPid: number;
        childPid: number;
      };
      assert.equal(isPidAlive(pids.actorPid), false);
      assert.equal(isPidAlive(pids.childPid), false);
    });

    // 2. Active cancel reaps fake CLI and grandchild
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const childPidFile = path.join(tempRoot, "cancel-pids.json");
      const controller = new AbortController();

      const runPromise = runAgentTaskForTest(
        {
          profile: makeFakeClaudeProfile({ timeoutMs: 15_000, killGraceMs: 120 }),
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
          signal: controller.signal,
        },
        {
          envSource: makeFakeEnv(),
          childPidFile,
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "hang_with_child" },
          },
        },
      );

      const pids = JSON.parse(await waitForFile(childPidFile, 5_000)) as {
        actorPid: number;
        childPid: number;
      };
      assert.equal(isPidAlive(pids.actorPid), true);
      assert.equal(isPidAlive(pids.childPid), true);
      controller.abort();
      const report = await runPromise;
      assert.equal(report.status, "cancelled");
      assert.equal(isPidAlive(pids.actorPid), false);
      assert.equal(isPidAlive(pids.childPid), false);
    });

    // 3. Combined fault: Fake CLI unconfirmed exit + EISDIR on actor.stdout.log protects lock
    await withTempDir(async (evidenceBaseDir) => {
      await assert.rejects(
        () =>
          runAgentTaskForTest(
            {
              profile: makeFakeClaudeProfile({ timeoutMs: 250, killGraceMs: 80 }),
              explicitRealExecutionAuthorized: true,
              evidenceBaseDir,
            },
            {
              envSource: makeFakeEnv(),
              fakeCliInvocation: {
                executable: process.execPath,
                prefixArgs: [FAKE_CLAUDE_SCRIPT],
                extraEnv: { FAKE_CLAUDE_MODE: "hang_with_child" },
              },
              confirmExitProbe: async () => {
                const ids = await listRunIds(evidenceBaseDir);
                const runId = ids[0];
                assert.ok(runId !== undefined);
                await mkdir(path.join(evidenceBaseDir, runId, "actor.stdout.log"));
                return false;
              },
            },
          ),
        /EISDIR/,
      );
      const lockState = await readWriterLockState(evidenceBaseDir);
      assert.equal(lockState?.status, "blocked_unconfirmed_exit");
      const next = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      assert.equal(next.status, "blocked");
      assert.equal(next.failureCode, "writer_blocked_unconfirmed_exit");
    });

    // 4. Combined fault: clean-copy replay verifier unconfirmed exit + EISDIR protects lock
    await withTempDir(async (evidenceBaseDir) => {
      await assert.rejects(
        () =>
          runAgentTaskForTest(
            {
              profile: makeFakeClaudeProfile(),
              explicitRealExecutionAuthorized: true,
              evidenceBaseDir,
            },
            {
              envSource: makeFakeEnv(),
              fakeCliInvocation: {
                executable: process.execPath,
                prefixArgs: [FAKE_CLAUDE_SCRIPT],
                extraEnv: { FAKE_CLAUDE_MODE: "fix_valid_verified" },
              },
              cleanReplayConfirmExitProbe: async () => {
                const ids = await listRunIds(evidenceBaseDir);
                const runId = ids[0];
                assert.ok(runId !== undefined);
                await mkdir(path.join(evidenceBaseDir, runId, "clean-replay-verifier.json"));
                return false;
              },
            },
          ),
        /EISDIR/,
      );
      const lockState = await readWriterLockState(evidenceBaseDir);
      assert.equal(lockState?.status, "blocked_unconfirmed_exit");
      const next = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      assert.equal(next.status, "blocked");
      assert.equal(next.failureCode, "writer_blocked_unconfirmed_exit");
    });
  });

  it("Adapter Decoupling & Isolation Enforcement (R1-P1-5): MockAdapter runs via runAgentTask and strict_isolated blocks without OS sandbox", async () => {
    await withTempDir(async (evidenceBaseDir) => {
      const mockReport = await runAgentTask({
        profile: createDefaultMockProfile(),
        evidenceBaseDir,
        mockScenario: "fix_valid",
      });
      assert.equal(mockReport.schemaVersion, "v01-b.2");
      assert.equal(mockReport.executionMode, "mock");
      assert.equal(mockReport.source, "mock");
      assert.equal(mockReport.isAi, false);
      assert.equal(mockReport.status, "passed");
      assert.equal(mockReport.isolationMode, "supervised_degraded");
      assert.equal(mockReport.isolation?.osSandboxEnforced, false);
      assert.equal(mockReport.cleanReplayAssertions?.status, "passed");
      assert.equal(isRunReport(mockReport), true);

      // strict_isolated MUST block ClaudeCodeAdapter run in V01-B1 (no OS sandbox for actor/candidate verify)
      const strictBlockedRun = await runAgentTaskForTest(
        {
          profile: makeFakeClaudeProfile({ isolationMode: "strict_isolated" }),
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
        },
        {
          envSource: makeFakeEnv(),
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "fix_valid_verified" },
          },
        },
      );
      assert.equal(strictBlockedRun.status, "blocked");
      assert.equal(strictBlockedRun.failureCode, "isolation_unsupported");
      assert.equal(strictBlockedRun.isolationMode, "blocked");
      assert.equal(strictBlockedRun.isolation?.osSandboxEnforced, false);
      assert.equal(strictBlockedRun.isolation?.osSandboxAppliesToCandidateVerification, false);
      assert.equal(strictBlockedRun.usage?.cliLaunchCount, 0);
      assert.equal(isRunReport(strictBlockedRun), true);
    });
  });

  it("R2-P1-1: short model alias verification never skips consistency checks and requires explicit trustedAliasTarget", async () => {
    // 1. Short alias "pro" with actual "gemini-2.5-flash" MUST be alias_mismatch (NEVER verified)
    const proProfileNoMapping = makeFakeClaudeProfile({
      requestedModel: "pro",
      expectedModelFamily: "gemini",
      viaGateway: true,
      trustsUpstreamModelHeader: true,
    });
    const proGotFlash = evaluateModelVerification(
      proProfileNoMapping,
      "gemini-2.5-flash",
      { verifiedUpstreamModel: "gemini-2.5-flash", requestId: "req-pro-flash" },
      "real_cli",
    );
    assert.equal(proGotFlash.verificationStatus, "alias_mismatch");
    assert.equal(proGotFlash.verifiedUpstreamModel, null);

    // 2. Short alias "pro" echoing "pro" as returnedModel but upstream "gemini-2.5-flash" -> alias_mismatch
    const proEchoGotFlash = evaluateModelVerification(
      proProfileNoMapping,
      "pro",
      { verifiedUpstreamModel: "gemini-2.5-flash", requestId: "req-pro-echo-flash" },
      "real_cli",
    );
    assert.equal(proEchoGotFlash.verificationStatus, "alias_mismatch");
    assert.equal(proEchoGotFlash.verifiedUpstreamModel, null);

    // 3. Short alias "pro" without explicit trustedAliasTarget getting "gemini-2.5-pro-001" -> unverified_alias (NEVER verified)
    const proNoMappingGotPro = evaluateModelVerification(
      proProfileNoMapping,
      "gemini-2.5-pro",
      { verifiedUpstreamModel: "gemini-2.5-pro-001", requestId: "req-pro-nomap" },
      "real_cli",
    );
    assert.equal(proNoMappingGotPro.verificationStatus, "unverified_alias");
    assert.equal(proNoMappingGotPro.verifiedUpstreamModel, null);

    // 4. Short alias "pro" WITH explicit trustedAliasTarget="gemini-2.5-pro"
    const proMappedProfile = makeFakeClaudeProfile({
      requestedModel: "pro",
      expectedModelFamily: "gemini",
      trustedAliasTarget: "gemini-2.5-pro",
      viaGateway: true,
      trustsUpstreamModelHeader: true,
    });
    const proMappedVerified = evaluateModelVerification(
      proMappedProfile,
      "pro",
      { verifiedUpstreamModel: "gemini-2.5-pro-001", requestId: "req-pro-mapped-ok" },
      "real_cli",
    );
    assert.equal(proMappedVerified.verificationStatus, "verified");
    assert.equal(proMappedVerified.verifiedUpstreamModel, "gemini-2.5-pro-001");

    const proMappedWrongModel = evaluateModelVerification(
      proMappedProfile,
      "pro",
      { verifiedUpstreamModel: "gemini-2.5-flash", requestId: "req-pro-mapped-bad" },
      "real_cli",
    );
    assert.equal(proMappedWrongModel.verificationStatus, "alias_mismatch");
    assert.equal(proMappedWrongModel.verifiedUpstreamModel, null);

    const proMappedWrongVersion = evaluateModelVerification(
      proMappedProfile,
      "gemini-2.0-pro",
      { verifiedUpstreamModel: "gemini-2.0-pro", requestId: "req-pro-mapped-old" },
      "real_cli",
    );
    assert.equal(proMappedWrongVersion.verificationStatus, "alias_mismatch");
    assert.equal(proMappedWrongVersion.verifiedUpstreamModel, null);

    // 5. Config validation rejects another short alias as trustedAliasTarget
    const badAliasTarget = validateExecutionProfile({
      ...proMappedProfile,
      model: { ...proMappedProfile.model, trustedAliasTarget: "flash" },
    });
    assert.equal(badAliasTarget.valid, false);

    // 6. End-to-end Fake CLI run: requestedModel="pro" + returned/upstream "gemini-2.5-flash" -> failed/model_mismatch
    await withTempDir(async (evidenceBaseDir) => {
      const report = await runAgentTaskForTest(
        {
          profile: makeFakeClaudeProfile({
            requestedModel: "pro",
            expectedModelFamily: "gemini",
            strictModelVerification: true,
          }),
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
        },
        {
          envSource: makeFakeEnv(),
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "fix_valid_same_family_wrong_model" },
          },
        },
      );
      assert.equal(report.status, "failed");
      assert.equal(report.failureCode, "model_mismatch");
      assert.equal(report.model?.verificationStatus, "alias_mismatch");
      assert.equal(report.model?.verifiedUpstreamModel, null);
      assert.equal(isRunReport(report), true);
    });
  });

  it("R2-P1-2: trusted CLI sources reject project/temp planted binaries, support NVM & approvedExecutablePath, and bind preflight/execute identity", async () => {
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");

      // 1. Planted "claude" inside project directory (.soloforge/...) MUST be rejected without executing
      const projectBinDir = path.join(REPO_ROOT, ".soloforge", `test-planted-${Date.now()}`);
      const markerFile = path.join(tempRoot, "project-planted-ran.txt");
      await mkdir(projectBinDir, { recursive: true });
      try {
        const plantedProjectClaude = path.join(projectBinDir, "claude");
        await writeFile(
          plantedProjectClaude,
          `#!/bin/sh\necho RAN > ${JSON.stringify(markerFile)}\necho "2.1.351 (Claude Code)"\n`,
          "utf8",
        );
        await chmod(plantedProjectClaude, 0o755);

        // Even if real PATH follows projectBinDir, fail-closed PATH hijack detection rejects it immediately
        const hijackedEnv = makeFakeEnv({
          PATH: `${projectBinDir}${path.delimiter}${process.env["PATH"] ?? ""}`,
        });
        const preHijack = await runAdapterPreflight(makeFakeClaudeProfile(), {
          envSource: hijackedEnv,
        });
        assert.equal(preHijack.status, "blocked");
        assert.ok(preHijack.issues.some((i) => i.code === "untrusted_executable"));
        await assert.rejects(() => access(markerFile), /ENOENT/);

        // Explicit approvedExecutablePath pointing inside project dir is ALSO rejected
        const preApprovedInProject = await runAdapterPreflight(
          makeFakeClaudeProfile({ approvedExecutablePath: plantedProjectClaude }),
          { envSource: makeFakeEnv() },
        );
        assert.equal(preApprovedInProject.status, "blocked");
        assert.ok(preApprovedInProject.issues.some((i) => i.code === "untrusted_executable"));
        await assert.rejects(() => access(markerFile), /ENOENT/);
      } finally {
        await rm(projectBinDir, { recursive: true, force: true });
      }

      // 2. approvedExecutablePath pointing into os.tmpdir() or non-claude binary is rejected
      const tmpPlanted = path.join(tempRoot, "claude");
      await writeFile(tmpPlanted, "#!/bin/sh\necho 2.1.351\n", "utf8");
      await chmod(tmpPlanted, 0o755);
      const preApprovedInTmp = await runAdapterPreflight(
        makeFakeClaudeProfile({ approvedExecutablePath: tmpPlanted }),
        { envSource: makeFakeEnv() },
      );
      assert.equal(preApprovedInTmp.status, "blocked");
      assert.ok(preApprovedInTmp.issues.some((i) => i.code === "untrusted_executable"));

      assert.equal(
        validateExecutionProfile(
          makeFakeClaudeProfile({ approvedExecutablePath: "/bin/echo" }),
        ).valid,
        false,
      );

      // 3. Offline preflight compatibility with local installed Claude Code CLI (e.g. NVM) via auto-discovery AND approvedExecutablePath
      const whichRes = await executeProcess({
        executable: "which",
        args: ["claude"],
        cwd: os.tmpdir(),
        timeoutMs: 5_000,
      });
      if (whichRes.summary.exitCode === 0 && whichRes.stdout.trim().length > 0) {
        const localClaudeReal = await realpath(whichRes.stdout.trim());
        const autoPreflight = await runAdapterPreflight(makeFakeClaudeProfile(), {
          envSource: makeFakeEnv(),
        });
        assert.equal(autoPreflight.status, "ready");
        assert.equal(autoPreflight.executableIdentity?.trustSource, "trusted_install_source");
        assert.equal(autoPreflight.executableIdentity?.realPath, localClaudeReal);
        assert.ok((autoPreflight.executableIdentity?.sha256.length ?? 0) === 64);

        const approvedPreflight = await runAdapterPreflight(
          makeFakeClaudeProfile({ approvedExecutablePath: localClaudeReal }),
          { envSource: makeFakeEnv({ PATH: "/nonexistent-path" }) },
        );
        assert.equal(approvedPreflight.status, "ready");
        assert.equal(approvedPreflight.executableIdentity?.trustSource, "user_approved_path");
        assert.equal(approvedPreflight.executableIdentity?.sha256, autoPreflight.executableIdentity?.sha256);
      }

      // 4. Executable identity change between preflight and execute MUST block execution with zero CLI launch
      const mutableFakeCli = path.join(tempRoot, "mutable-fake-cli.mjs");
      await copyFile(FAKE_CLAUDE_SCRIPT, mutableFakeCli);
      const captureFile = path.join(tempRoot, "should-not-run-after-tamper.json");

      const tamperedRun = await runAgentTaskForTest(
        {
          profile: makeFakeClaudeProfile(),
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
        },
        {
          envSource: makeFakeEnv(),
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [mutableFakeCli],
            extraEnv: {
              FAKE_CLAUDE_MODE: "fix_valid_verified",
              FAKE_CLAUDE_CAPTURE_FILE: captureFile,
            },
          },
          beforeAdapterExecute: async () => {
            // Tamper with the executable script after preflight succeeded and before execute runs
            const original = await readFile(mutableFakeCli, "utf8");
            await writeFile(mutableFakeCli, `${original}\n// tampered after preflight\n`, "utf8");
          },
        },
      );
      assert.equal(tamperedRun.status, "blocked");
      assert.equal(tamperedRun.failureCode, "executable_identity_changed");
      assert.equal(tamperedRun.usage?.cliLaunchCount, 0);
      assert.equal(isRunReport(tamperedRun), true);
      await assert.rejects(() => access(captureFile), /ENOENT/);

      // Direct unit check on verifyExecutableIdentity
      const baseId = {
        realPath: "/opt/claude/bin/claude",
        trustSource: "trusted_install_source" as const,
        sha256: "a".repeat(64),
        sizeBytes: 100,
        deviceId: 1,
        inode: 2,
        mtimeMs: 3,
      };
      assert.equal(verifyExecutableIdentity(baseId, { ...baseId }).match, true);
      assert.equal(verifyExecutableIdentity(baseId, { ...baseId, sha256: "b".repeat(64) }).match, false);
      assert.equal(verifyExecutableIdentity(baseId, { ...baseId, realPath: "/opt/other/claude" }).match, false);
    });
  });

  it("R2-P1-3: preflight unconfirmed exit persists writer lock across --version, --help, cancel, and IO exceptions without deadlocking normal failures", async () => {
    // 1. Preflight --version unconfirmed exit persists lock and blocks next run
    await withTempDir(async (evidenceBaseDir) => {
      const r1 = await runAgentTaskForTest(
        {
          profile: makeFakeClaudeProfile(),
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
        },
        {
          envSource: makeFakeEnv(),
          fakeCliInvocation: { executable: process.execPath, prefixArgs: [FAKE_CLAUDE_SCRIPT] },
          preflightConfirmExitProbe: async (_pid, stage) => stage !== "version",
        },
      );
      assert.equal(r1.status, "blocked");
      assert.equal(r1.failureCode, "exit_unconfirmed");
      assert.equal(isRunReport(r1), true);
      const lock = await readWriterLockState(evidenceBaseDir);
      assert.equal(lock?.status, "blocked_unconfirmed_exit");

      const next = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      assert.equal(next.status, "blocked");
      assert.equal(next.failureCode, "writer_blocked_unconfirmed_exit");
    });

    // 2. Preflight --help unconfirmed exit persists lock and blocks next run
    await withTempDir(async (evidenceBaseDir) => {
      const r1 = await runAgentTaskForTest(
        {
          profile: makeFakeClaudeProfile(),
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
        },
        {
          envSource: makeFakeEnv(),
          fakeCliInvocation: { executable: process.execPath, prefixArgs: [FAKE_CLAUDE_SCRIPT] },
          preflightConfirmExitProbe: async (_pid, stage) => stage !== "help",
        },
      );
      assert.equal(r1.status, "blocked");
      assert.equal(r1.failureCode, "exit_unconfirmed");
      const lock = await readWriterLockState(evidenceBaseDir);
      assert.equal(lock?.status, "blocked_unconfirmed_exit");

      const next = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      assert.equal(next.status, "blocked");
      assert.equal(next.failureCode, "writer_blocked_unconfirmed_exit");
    });

    // 3. Cancel during hanging --help + unconfirmed exit STILL blocks and persists lock (fail-closed)
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const helpPidFile = path.join(tempRoot, "help-cancel-unconfirmed.json");
      const ctrl = new AbortController();
      const runPromise = runAgentTaskForTest(
        {
          profile: makeFakeClaudeProfile({ killGraceMs: 100 }),
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
          signal: ctrl.signal,
        },
        {
          envSource: makeFakeEnv(),
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_HANG_HELP_PID_FILE: helpPidFile },
          },
          preflightConfirmExitProbe: async (_pid, stage) => stage !== "help",
        },
      );
      await waitForFile(helpPidFile, 5_000);
      ctrl.abort();
      const res = await runPromise;
      assert.equal(res.status, "blocked");
      assert.equal(res.failureCode, "exit_unconfirmed");
      const lock = await readWriterLockState(evidenceBaseDir);
      assert.equal(lock?.status, "blocked_unconfirmed_exit");

      const next = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      assert.equal(next.status, "blocked");
      assert.equal(next.failureCode, "writer_blocked_unconfirmed_exit");
    });

    // 4. Combined fault: preflight --version unconfirmed exit + EISDIR on report.json protects lock
    await withTempDir(async (evidenceBaseDir) => {
      await assert.rejects(
        () =>
          runAgentTaskForTest(
            {
              profile: makeFakeClaudeProfile(),
              explicitRealExecutionAuthorized: true,
              evidenceBaseDir,
            },
            {
              envSource: makeFakeEnv(),
              fakeCliInvocation: { executable: process.execPath, prefixArgs: [FAKE_CLAUDE_SCRIPT] },
              preflightConfirmExitProbe: async (_pid, stage) => {
                if (stage === "version") {
                  const ids = await listRunIds(evidenceBaseDir);
                  const runId = ids[0];
                  assert.ok(runId !== undefined);
                  await mkdir(path.join(evidenceBaseDir, runId, "report.json"));
                  return false;
                }
                return true;
              },
            },
          ),
        /EISDIR/,
      );
      const lock = await readWriterLockState(evidenceBaseDir);
      assert.equal(lock?.status, "blocked_unconfirmed_exit");
      const next = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      assert.equal(next.status, "blocked");
      assert.equal(next.failureCode, "writer_blocked_unconfirmed_exit");
    });

    // 5. Combined fault: preflight --help unconfirmed exit + read-only lock file (EACCES) does NOT release lock in finally
    await withTempDir(async (evidenceBaseDir) => {
      const lockPath = getWriterLockPath(evidenceBaseDir);
      try {
        await assert.rejects(
          () =>
            runAgentTaskForTest(
              {
                profile: makeFakeClaudeProfile(),
                explicitRealExecutionAuthorized: true,
                evidenceBaseDir,
              },
              {
                envSource: makeFakeEnv(),
                fakeCliInvocation: { executable: process.execPath, prefixArgs: [FAKE_CLAUDE_SCRIPT] },
                preflightConfirmExitProbe: async (_pid, stage) => {
                  if (stage === "help") {
                    await chmod(lockPath, 0o444);
                    return false;
                  }
                  return true;
                },
              },
            ),
          /EACCES|EPERM/,
        );
        await access(lockPath);
        const next = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
        assert.equal(next.status, "blocked");
        assert.ok(
          next.failureCode === "writer_busy" ||
            next.failureCode === "writer_blocked_unconfirmed_exit",
        );
      } finally {
        await chmod(lockPath, 0o644).catch(() => {});
      }
    });

    // 6. Standalone runAdapterPreflight with evidenceBaseDir persists blocked lock on unconfirmed exit
    await withTempDir(async (evidenceBaseDir) => {
      const preRes = await runAdapterPreflight(makeFakeClaudeProfile(), {
        envSource: makeFakeEnv(),
        evidenceBaseDir,
        internalHooks: {
          fakeCliInvocation: { executable: process.execPath, prefixArgs: [FAKE_CLAUDE_SCRIPT] },
          preflightConfirmExitProbe: async () => false,
        },
      });
      assert.equal(preRes.status, "blocked");
      assert.ok(preRes.unconfirmedExit !== null);
      const lock = await readWriterLockState(evidenceBaseDir);
      assert.equal(lock?.status, "blocked_unconfirmed_exit");
      const next = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      assert.equal(next.status, "blocked");
      assert.equal(next.failureCode, "writer_blocked_unconfirmed_exit");
    });

    // 7. Normal preflight failures MUST release lock cleanly (no permanent deadlock)
    await withTempDir(async (evidenceBaseDir) => {
      const failMissingCred = await runAgentTaskForTest(
        {
          profile: makeFakeClaudeProfile(),
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
        },
        {
          envSource: { PATH: process.env["PATH"] ?? "" },
          fakeCliInvocation: { executable: process.execPath, prefixArgs: [FAKE_CLAUDE_SCRIPT] },
        },
      );
      assert.equal(failMissingCred.status, "blocked");
      assert.equal(failMissingCred.failureCode, "preflight_failed");
      assert.equal(await readWriterLockState(evidenceBaseDir), null);

      const failOldVersion = await runAgentTaskForTest(
        {
          profile: makeFakeClaudeProfile(),
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
        },
        {
          envSource: makeFakeEnv(),
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_VERSION: "1.0.0 (Claude Code)" },
          },
        },
      );
      assert.equal(failOldVersion.status, "blocked");
      assert.equal(failOldVersion.failureCode, "preflight_failed");
      assert.equal(await readWriterLockState(evidenceBaseDir), null);

      const subsequentSuccess = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      assert.equal(subsequentSuccess.status, "passed");
    });
  });

  it("R2-P2-4: schema versioning distinguishes v01-a.1, legacy v01-b.1 (marked legacy_unverified), and v01-b.2", async () => {
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const freshB2 = await runAgentTaskForTest(
        {
          profile: makeFakeClaudeProfile(),
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
        },
        {
          envSource: makeFakeEnv(),
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "fix_valid_verified" },
          },
        },
      );
      assert.equal(freshB2.schemaVersion, "v01-b.2");
      assert.equal(isRunReport(freshB2), true);

      // 1. Construct a legacy v01-b.1 report (pre-executionMode, pre-isolation, pre-verifiedUpstreamModel, pre-conversationTurns)
      const legacyB1Raw = {
        schemaVersion: "v01-b.1",
        runId: "run-20261218-030000-legacyb1",
        source: "claude_code_cli",
        isAi: true,
        scenario: "natural_language_task",
        status: "passed",
        failureCode: null,
        startedAt: freshB2.startedAt,
        finishedAt: freshB2.finishedAt,
        durationMs: freshB2.durationMs,
        isolationNotice: freshB2.isolationNotice,
        workspaceMode: "disposable_temp_fixture",
        actorExecution: freshB2.actorExecution,
        actorClaim: null,
        baselineAssertions: freshB2.baselineAssertions,
        candidateAssertions: freshB2.candidateAssertions,
        cleanReplayAssertions: freshB2.cleanReplayAssertions,
        changes: {
          ...freshB2.changes,
          diffPath: "run-20261218-030000-legacyb1/workspace.diff",
        },
        sanitizedError: null,
        evidence: {
          runDir: "run-20261218-030000-legacyb1",
          reportPath: "run-20261218-030000-legacyb1/report.json",
          actorStdoutPath: "run-20261218-030000-legacyb1/actor.stdout.log",
          actorStderrPath: "run-20261218-030000-legacyb1/actor.stderr.log",
          diffPath: "run-20261218-030000-legacyb1/workspace.diff",
          baselineVerifierPath: "run-20261218-030000-legacyb1/baseline-verifier.json",
          candidateVerifierPath: "run-20261218-030000-legacyb1/candidate-verifier.json",
          cleanReplayVerifierPath: "run-20261218-030000-legacyb1/clean-replay-verifier.json",
        },
        role: "developer",
        connectionName: "personal-gemini-compatible-gateway",
        adapter: { name: "claude_code_cli", cliVersion: "2.1.351", executable: "claude" },
        model: {
          requestedModel: "gemini-2.5-pro",
          returnedModel: "gemini-2.5-pro-001",
          expectedModelFamily: "gemini",
          verificationStatus: "verified",
          verificationReason: "Legacy verified claim",
        },
        usage: {
          cliLaunchCount: 1,
          apiRequestCount: 3,
          inputTokens: 1200,
          outputTokens: 340,
          cacheReadInputTokens: 200,
          cacheCreationInputTokens: 0,
          totalTokens: 1740,
          source: "cli_reported",
        },
        cost: {
          totalUsd: 0.0125,
          currency: "USD",
          source: "cli_reported",
          budgetCapUsd: 0.5,
          hardCapEnforced: false,
        },
        isolationMode: "strict_isolated",
        stages: freshB2.stages,
        textResponse: "Updated src/tags.mjs.",
        permissionDenials: [],
      };

      const legacyPath = path.join(tempRoot, "legacy-b1-report.json");
      await writeFile(legacyPath, `${JSON.stringify(legacyB1Raw, null, 2)}\n`, "utf8");

      const reloadedLegacy = await readRunReport(legacyPath);
      assert.equal(reloadedLegacy.schemaVersion, "v01-b.1");
      assert.equal(reloadedLegacy.status, "passed");
      assert.equal(reloadedLegacy.executionMode, "legacy_unverified");
      assert.equal(reloadedLegacy.isAi, false, "Legacy v01-b.1 must NOT be inferred as real AI call");
      assert.equal(reloadedLegacy.model?.verificationStatus, "legacy_unverified");
      assert.equal(reloadedLegacy.model?.verifiedUpstreamModel, null);
      assert.equal(reloadedLegacy.usage?.source, "legacy_unverified");
      assert.equal(reloadedLegacy.usage?.apiRequestCount, null);
      assert.equal(reloadedLegacy.cost?.source, "legacy_unverified");
      assert.equal(reloadedLegacy.isolation?.osSandboxEnforced, false);
      assert.equal(isRunReport(reloadedLegacy), true);

      // Idempotency: persisting and re-reading the normalized legacy report returns identical output
      const normalizedPath = path.join(tempRoot, "legacy-b1-normalized.json");
      await writeFile(normalizedPath, `${JSON.stringify(reloadedLegacy, null, 2)}\n`, "utf8");
      const reloadedTwice = await readRunReport(normalizedPath);
      assert.deepEqual(reloadedTwice, reloadedLegacy);

      // 2. Tampered legacy v01-b.1 (unauthorized path) is STILL rejected
      const tamperedLegacyPath = path.join(tempRoot, "tampered-legacy-b1.json");
      await writeFile(
        tamperedLegacyPath,
        JSON.stringify({
          ...legacyB1Raw,
          changes: {
            ...legacyB1Raw.changes,
            allowedPaths: ["src/tags.mjs", "evil.txt"],
            changedFiles: ["src/tags.mjs", "evil.txt"],
            addedFiles: ["evil.txt"],
            modifiedFiles: ["src/tags.mjs"],
            unauthorizedPaths: [],
          },
        }),
        "utf8",
      );
      await assert.rejects(() => readRunReport(tamperedLegacyPath), /does not match/);

      // 3. New v01-b.2 report MUST reject legacy_unverified placeholders
      assert.equal(
        isRunReport({ ...freshB2, executionMode: "legacy_unverified" }),
        false,
      );
      assert.equal(
        isRunReport({
          ...freshB2,
          cost: { ...freshB2.cost, source: "legacy_unverified" },
        }),
        false,
      );
    });
  });

  it("R3-P1: unified writer lock protects standalone preflight and run against concurrency, unconfirmed exit, and non-owner tampering", async () => {
    // 1. Concurrent standalone preflight during an active run is blocked without launching subprocess or overwriting run lock
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const childPidFile = path.join(tempRoot, "active-run-pids.json");
      const preflightSentinelFile = path.join(tempRoot, "preflight-should-not-launch.json");
      const runCtrl = new AbortController();

      const activeRunPromise = runOfflineTaskForTest(
        {
          scenario: "hang_with_child",
          timeoutMs: 15_000,
          killGraceMs: 150,
          signal: runCtrl.signal,
          evidenceBaseDir,
        },
        { childPidFile },
      );

      await waitForFile(childPidFile, 5_000);
      const activeLockBefore = await readWriterLockState(evidenceBaseDir);
      assert.ok(activeLockBefore !== null);
      assert.equal(activeLockBefore.status, "active");
      assert.ok(typeof activeLockBefore.leaseToken === "string" && activeLockBefore.leaseToken.length > 0);

      const concurrentPreflight = await runAdapterPreflight(makeFakeClaudeProfile(), {
        evidenceBaseDir,
        envSource: makeFakeEnv(),
        internalHooks: {
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_HANG_VERSION_PID_FILE: preflightSentinelFile },
          },
          preflightConfirmExitProbe: async () => false,
        },
      });

      assert.equal(concurrentPreflight.status, "blocked");
      assert.equal(concurrentPreflight.unconfirmedExit, null);
      assert.ok(
        concurrentPreflight.issues.some((issue) => issue.code === "writer_busy"),
        "Concurrent preflight must report writer_busy",
      );
      await assert.rejects(() => access(preflightSentinelFile), /ENOENT/);
      const activeLockAfter = await readWriterLockState(evidenceBaseDir);
      assert.deepEqual(activeLockAfter, activeLockBefore);

      runCtrl.abort();
      const activeRunReport = await activeRunPromise;
      assert.equal(activeRunReport.status, "cancelled");
      assert.equal(activeRunReport.actorExecution?.exitConfirmed, true);
      assert.equal(await readWriterLockState(evidenceBaseDir), null);

      // Reverse direction: concurrent run while standalone preflight is active is also blocked with writer_busy
      const preflightPidFile = path.join(tempRoot, "active-preflight-pids.json");
      const preflightCtrl = new AbortController();
      const activePreflightPromise = runAdapterPreflight(makeFakeClaudeProfile({ killGraceMs: 120 }), {
        evidenceBaseDir,
        envSource: makeFakeEnv(),
        signal: preflightCtrl.signal,
        killGraceMs: 120,
        internalHooks: {
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_HANG_VERSION_PID_FILE: preflightPidFile },
          },
        },
      });

      await waitForFile(preflightPidFile, 5_000);
      const concurrentRun = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      assert.equal(concurrentRun.status, "blocked");
      assert.equal(concurrentRun.failureCode, "writer_busy");
      assert.equal(concurrentRun.actorExecution, null);

      preflightCtrl.abort();
      const preflightCancelled = await activePreflightPromise;
      assert.equal(preflightCancelled.status, "cancelled");
      assert.equal(preflightCancelled.unconfirmedExit, null);
      assert.equal(await readWriterLockState(evidenceBaseDir), null);

      const afterRelease = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      assert.equal(afterRelease.status, "passed");
    });

    // 2. Standalone preflight refuses to launch when an unconfirmed-exit blocked lock already exists
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const preflightSentinelFile = path.join(tempRoot, "blocked-preflight-should-not-launch.json");

      const firstRun = await runOfflineTaskForTest(
        {
          scenario: "hang_with_child",
          timeoutMs: 250,
          killGraceMs: 80,
          evidenceBaseDir,
        },
        { confirmExitProbe: async () => false },
      );
      assert.equal(firstRun.status, "blocked");
      assert.equal(firstRun.failureCode, "exit_unconfirmed");
      const blockedLockBefore = await readWriterLockState(evidenceBaseDir);
      assert.equal(blockedLockBefore?.status, "blocked_unconfirmed_exit");

      const blockedClaudePreflight = await runAdapterPreflight(makeFakeClaudeProfile(), {
        evidenceBaseDir,
        envSource: makeFakeEnv(),
        internalHooks: {
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_HANG_VERSION_PID_FILE: preflightSentinelFile },
          },
        },
      });
      assert.equal(blockedClaudePreflight.status, "blocked");
      assert.equal(blockedClaudePreflight.unconfirmedExit, null);
      assert.ok(
        blockedClaudePreflight.issues.some((issue) => issue.code === "writer_blocked_unconfirmed_exit"),
      );
      await assert.rejects(() => access(preflightSentinelFile), /ENOENT/);
      assert.deepEqual(await readWriterLockState(evidenceBaseDir), blockedLockBefore);

      const blockedMockPreflight = await runAdapterPreflight(createDefaultMockProfile(), {
        evidenceBaseDir,
      });
      assert.equal(blockedMockPreflight.status, "blocked");
      assert.ok(
        blockedMockPreflight.issues.some((issue) => issue.code === "writer_blocked_unconfirmed_exit"),
      );
      assert.deepEqual(await readWriterLockState(evidenceBaseDir), blockedLockBefore);
    });

    // 3. Standalone preflight without evidenceBaseDir uses default directory and persists blocked lock on unconfirmed exit
    await withTempDir(async (tempCwd) => {
      const realTempCwd = await realpath(tempCwd);
      const originalCwd = process.cwd();
      process.chdir(realTempCwd);
      try {
        const defaultEvidenceDir = getDefaultEvidenceBaseDir();
        assert.equal(defaultEvidenceDir, path.resolve(realTempCwd, ".soloforge", "runs"));

        const preRes = await runAdapterPreflight(makeFakeClaudeProfile(), {
          envSource: makeFakeEnv(),
          internalHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CLAUDE_SCRIPT],
            },
            preflightConfirmExitProbe: async () => false,
          },
        });
        assert.equal(preRes.status, "blocked");
        assert.ok(preRes.unconfirmedExit !== null);

        const persistedLock = await readWriterLockState(defaultEvidenceDir);
        assert.ok(persistedLock !== null);
        assert.equal(persistedLock.status, "blocked_unconfirmed_exit");
        assert.ok(persistedLock.runId.startsWith("preflight-"));

        const nextRun = await runOfflineTask({ scenario: "fix_valid" });
        assert.equal(nextRun.status, "blocked");
        assert.equal(nextRun.failureCode, "writer_blocked_unconfirmed_exit");

        const nextPreflight = await runAdapterPreflight(makeFakeClaudeProfile(), {
          envSource: makeFakeEnv(),
          internalHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CLAUDE_SCRIPT],
            },
          },
        });
        assert.equal(nextPreflight.status, "blocked");
        assert.ok(
          nextPreflight.issues.some((issue) => issue.code === "writer_blocked_unconfirmed_exit"),
        );
      } finally {
        process.chdir(originalCwd);
      }
    });

    // 4. Non-owner cannot release or overwrite an active or blocked lock, and blocked lock cannot be auto-released
    await withTempDir(async (evidenceBaseDir) => {
      // Refuses creating a blocked lock when no lock exists
      const missingUpdate = await markWriterBlockedUnconfirmedExit(
        evidenceBaseDir,
        { runId: "run-ghost", holderPid: process.pid, leaseToken: "ghost-token" },
        12345,
        "should not create lock",
      );
      assert.equal(missingUpdate.updated, false);
      assert.equal(missingUpdate.reason, "lock_missing");
      assert.equal(await readWriterLockState(evidenceBaseDir), null);

      const acquiredA = await acquireWriterLock(evidenceBaseDir, "run-owner-a");
      assert.equal(acquiredA.acquired, true);
      const activeStateA = await readWriterLockState(evidenceBaseDir);
      assert.ok(activeStateA !== null);
      assert.equal(activeStateA.runId, "run-owner-a");

      const nonOwnerDifferentRun = {
        runId: "run-other-b",
        holderPid: process.pid,
        leaseToken: "other-token",
      };
      const nonOwnerWrongToken = {
        runId: "run-owner-a",
        holderPid: process.pid,
        leaseToken: "wrong-token",
      };
      const nonOwnerMissingToken = {
        runId: "run-owner-a",
        holderPid: process.pid,
      };

      for (const intruder of [nonOwnerDifferentRun, nonOwnerWrongToken, nonOwnerMissingToken]) {
        const rel = await releaseWriterLock(evidenceBaseDir, intruder);
        assert.equal(rel.released, false);
        assert.equal(rel.reason, "owner_mismatch");

        const upd = await markWriterBlockedUnconfirmedExit(
          evidenceBaseDir,
          intruder,
          99999,
          "intruder attempt",
        );
        assert.equal(upd.updated, false);
        assert.equal(upd.reason, "owner_mismatch");

        assert.deepEqual(await readWriterLockState(evidenceBaseDir), activeStateA);
      }

      // Legitimate owner transitions its active lock to blocked_unconfirmed_exit
      const validBlock = await markWriterBlockedUnconfirmedExit(
        evidenceBaseDir,
        acquiredA.lease,
        42424,
        "owner unconfirmed exit",
      );
      assert.equal(validBlock.updated, true);
      const blockedStateA = await readWriterLockState(evidenceBaseDir);
      assert.equal(blockedStateA?.status, "blocked_unconfirmed_exit");
      assert.equal(blockedStateA?.childPid, 42424);

      // Neither intruder nor original owner can release or overwrite a blocked_unconfirmed_exit lock
      const intruderRelBlocked = await releaseWriterLock(evidenceBaseDir, nonOwnerDifferentRun);
      assert.equal(intruderRelBlocked.released, false);
      assert.equal(intruderRelBlocked.reason, "owner_mismatch");

      const ownerRelBlocked = await releaseWriterLock(evidenceBaseDir, acquiredA.lease);
      assert.equal(ownerRelBlocked.released, false);
      assert.equal(ownerRelBlocked.reason, "blocked_unconfirmed_exit");

      const intruderOverwriteBlocked = await markWriterBlockedUnconfirmedExit(
        evidenceBaseDir,
        nonOwnerDifferentRun,
        11111,
        "intruder overwrite",
      );
      assert.equal(intruderOverwriteBlocked.updated, false);
      assert.equal(intruderOverwriteBlocked.reason, "owner_mismatch");

      const ownerOverwriteBlocked = await markWriterBlockedUnconfirmedExit(
        evidenceBaseDir,
        acquiredA.lease,
        11111,
        "owner overwrite",
      );
      assert.equal(ownerOverwriteBlocked.updated, false);
      assert.equal(ownerOverwriteBlocked.reason, "invalid_status");

      assert.deepEqual(await readWriterLockState(evidenceBaseDir), blockedStateA);
    });

    // 5. Normal preflight success, ordinary failure, and confirmed-exit cancel all release lock cleanly, and run-internal preflight does not deadlock
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");

      // 5a. Normal ready preflight releases lock
      const readyPre = await runAdapterPreflight(makeFakeClaudeProfile(), {
        evidenceBaseDir,
        envSource: makeFakeEnv(),
        internalHooks: {
          fakeCliInvocation: { executable: process.execPath, prefixArgs: [FAKE_CLAUDE_SCRIPT] },
        },
      });
      assert.equal(readyPre.status, "ready");
      assert.equal(await readWriterLockState(evidenceBaseDir), null);

      // 5b. Normal preflight failure (missing credential) releases lock
      const failedPre = await runAdapterPreflight(makeFakeClaudeProfile(), {
        evidenceBaseDir,
        envSource: { PATH: process.env["PATH"] ?? "" },
        internalHooks: {
          fakeCliInvocation: { executable: process.execPath, prefixArgs: [FAKE_CLAUDE_SCRIPT] },
        },
      });
      assert.equal(failedPre.status, "config_missing");
      assert.equal(await readWriterLockState(evidenceBaseDir), null);

      // 5c. Confirmed-exit cancellation during standalone preflight releases lock
      const cancelPidFile = path.join(tempRoot, "cancel-preflight-pids.json");
      const cancelCtrl = new AbortController();
      const cancelPromise = runAdapterPreflight(makeFakeClaudeProfile({ killGraceMs: 120 }), {
        evidenceBaseDir,
        envSource: makeFakeEnv(),
        signal: cancelCtrl.signal,
        killGraceMs: 120,
        internalHooks: {
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_HANG_VERSION_PID_FILE: cancelPidFile },
          },
        },
      });
      await waitForFile(cancelPidFile, 5_000);
      cancelCtrl.abort();
      const cancelRes = await cancelPromise;
      assert.equal(cancelRes.status, "cancelled");
      assert.equal(cancelRes.unconfirmedExit, null);
      assert.equal(await readWriterLockState(evidenceBaseDir), null);

      // 5d. Subsequent agent run (with internal preflight under single run lock) succeeds without deadlocking
      const agentRun = await runAgentTaskForTest(
        {
          profile: makeFakeClaudeProfile(),
          explicitRealExecutionAuthorized: true,
          evidenceBaseDir,
        },
        {
          envSource: makeFakeEnv(),
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "fix_valid_verified" },
          },
        },
      );
      assert.equal(agentRun.status, "passed");
      assert.equal(await readWriterLockState(evidenceBaseDir), null);

      // 5e. Subsequent offline task also succeeds cleanly
      const offlineRun = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      assert.equal(offlineRun.status, "passed");
      assert.equal(await readWriterLockState(evidenceBaseDir), null);
    });
  });
});
