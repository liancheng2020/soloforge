import {
  type ClaudeParseOptions, formatStructuredApiErrorSummary, mergeDeduplicatedPermissionDenials,
  isContradictoryResultRecord, isResultModelResponseConfirmed, parseSingleClaudeJsonObject,
  createClaudeStreamJsonParser,
} from "./claudeStream.js";
import os from "node:os";
import path from "node:path";
import type {
  AdapterExecutionInput, AdapterExecutionOutput, AdapterInternalHooks, AdapterPreflightOptions,
  AdapterPreflightResult, CapabilityStatus, ExecutableIdentity, ExecutionAdapter,
  IsolationAssessment, PreflightIssue, PreflightStatus, UnconfirmedExitDetails,
} from "./adapter.js";
import {
  buildUnlaunchedAdapterOutput, compareSemver, evaluateModelVerification, hasFlag,
  isSameModelOrVersionSnapshot, parseCliVersion, resolveAndVerifyTrustedCli,
  verifyExecutableIdentity, type TrustedCliResolution, type TrustedCliSpec,
} from "./adapterCommon.js";
import {
  collectRuntimeSensitiveValues, DEFAULT_CLAUDE_CODE_MIN_VERSION, FIXED_FIXTURE_ALLOWED_TOOLS,
  inspectCredentialReference, inspectEndpointReference, resolveBaseUrlForIsolatedChild,
  resolveCredentialValueForIsolatedChild, resolveEffectiveBillingMode,
  TRUSTED_CLAUDE_BASENAME_PATTERN, TRUSTED_CLAUDE_CLI_NAME, type ExecutionProfile,
} from "../config/executionConfig.js";
import { executeProcess, type ProcessExecutionOptions } from "./processExecutor.js";
import { redactText } from "../security/redaction.js";
import { validateRoleExecutionPolicy } from "../roles/rolePermissions.js";
import {
  type CliRetryDiagnosticsSummary, type CostSummary, type ExecutionDiagnosticsSummary,
  type ExecutionMode, type LaunchSummary, type ModelVerificationSummary, type UsageSummary,
} from "../types.js";
export {
  type ClaudeParseOptions, type ClaudeStreamParserOptions, type ClaudeStreamJsonSnapshot,
  type
  ClaudeStreamJsonParser, MAX_TRACKED_TOOL_USE_IDS, MAX_TRACKED_PERMISSION_DENIALS,
  createClaudeStreamJsonParser, parseClaudeCodeJsonOutput,
} from "./claudeStream.js";

export {
  compareSemver,
  evaluateModelVerification,
  isSameModelOrVersionSnapshot,
  verifyExecutableIdentity,
  type TrustedCliResolution,
};

export function parseClaudeCodeVersion(rawOutput: string): string | null {
  return parseCliVersion(rawOutput);
}

const BASE_ISOLATION_FLAGS = [
  "--restricted",
  "--no-session-persistence",
  "--strict-mcp-config",
  "--disable-slash-commands",
  "--permission-prompts",
] as const;

function getRequiredIsolationFlags(profile: ExecutionProfile): readonly string[] {
  // Claude Code CLI --bare restricts auth strictly to ANTHROPIC_API_KEY / apiKeyHelper,
  // whereas --safe-mode disables all user/project customizations while preserving ANTHROPIC_AUTH_TOKEN.
  const minimalModeFlag = profile.connection.authType === "auth_token_env" ? "--safe-mode" : "--bare";
  return [minimalModeFlag, ...BASE_ISOLATION_FLAGS];
}

const OS_SANDBOX_GAPS: readonly string[] = [
  "OS-level process/filesystem/network sandboxing is not enforced for the Claude Code CLI process in V01-B1.",
  "OS-level sandboxing is not enforced when executing untrusted candidate code during candidate and clean-replay verification in V01-B1.",
] as const;

const CLAUDE_CLI_SPEC: TrustedCliSpec = {
  displayName: "Claude Code CLI",
  trustedCommandName: TRUSTED_CLAUDE_CLI_NAME,
  basenamePattern: TRUSTED_CLAUDE_BASENAME_PATTERN,
  nativeBinaryPattern: /^claude(?:\.exe)?$/i,
  trustedPackageNames: ["@anthropic-ai/claude-code"],
  trustedCaskroomRelPrefixes: ["Caskroom/claude-code"],
  extraTrustedBinDirs: ["/opt/claude/bin"],
  extraUserInstallRelRoots: [".claude", path.join("Library", "Application Support", "Claude")],
  extraUserBinRelDirs: [path.join(".claude", "local"), path.join(".claude", "bin")],
};

export async function resolveAndVerifyTrustedClaudeCli(
  profile: ExecutionProfile,
  workspaceDir: string | null,
  envSource: NodeJS.ProcessEnv,
  hooks?: AdapterInternalHooks,
): Promise<TrustedCliResolution> {
  return resolveAndVerifyTrustedCli(CLAUDE_CLI_SPEC, profile, workspaceDir, envSource, hooks);
}

function helpFlagSupportsValue(helpText: string, flag: string, expectedValue: string): boolean {
  const lines = helpText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (!line.includes(flag)) {
      continue;
    }
    // Collect the flag line and any wrapped continuation lines belonging to the same option.
    let block = line;
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j] ?? "";
      if (next.trim().length === 0 || /^\s*-{1,2}[A-Za-z0-9]/.test(next)) {
        break;
      }
      block += ` ${next}`;
    }
    if (block.includes(expectedValue)) {
      return true;
    }
  }
  return false;
}

function formatClaudeDiagnosticsHint(diagnostics: ExecutionDiagnosticsSummary): string {
  const toolsDesc =
    diagnostics.toolCallCount > 0 && diagnostics.toolNames.length > 0
      ? `${String(diagnostics.toolCallCount)}(${diagnostics.toolNames.join(",")})`
      : String(diagnostics.toolCallCount);
  const retryPart =
    diagnostics.retrySummary !== undefined && diagnostics.retrySummary !== null
      ? `, cliRetries=${
          diagnostics.retrySummary.cliInternalMaxRetries !== null
            ? `${String(diagnostics.retrySummary.cliInternalRetryCount)}/${String(diagnostics.retrySummary.cliInternalMaxRetries)}`
            : String(diagnostics.retrySummary.cliInternalRetryCount)
        }(${String(diagnostics.retrySummary.cliInternalPlannedDelayMs)}ms), orchRetries=${String(diagnostics.retrySummary.orchestratorRetryCount)}`
      : "";
  return `[stdoutBytes=${String(diagnostics.stdoutBytes)}, stderrBytes=${String(diagnostics.stderrBytes)}, events=${String(diagnostics.eventCount)}, malformed=${String(diagnostics.malformedEventCount)}, cliInit=${String(diagnostics.hasCliInitEvent)}, modelResponse=${String(diagnostics.hasModelResponseEvent)}, lastEvent=${diagnostics.lastEventType ?? "none"}, tools=${toolsDesc}, silentMs=${String(diagnostics.silentDurationMs)}, logTruncated=${String(diagnostics.logTruncated)}${retryPart}]`;
}

function buildClaudeIsolationAssessment(
  profile: ExecutionProfile,
  enforcedFlags: readonly string[],
  cliGaps: readonly string[],
): IsolationAssessment {
  const cliEnforceable = cliGaps.length === 0;
  const allGaps = [...cliGaps, ...OS_SANDBOX_GAPS];
  const cliPermissionRestrictions = {
    enforceable: cliEnforceable,
    enforcedFlags: [...enforcedFlags],
    allowedTools: [...profile.policy.allowedTools],
    gaps: [...cliGaps],
  };
  const osSandbox = {
    enforced: false,
    appliesToActor: false,
    appliesToCandidateVerification: false,
    gaps: [...OS_SANDBOX_GAPS],
  };

  // OS-level sandboxing for actor and candidate code verification is not enforceable in V01-B1.
  // Therefore strict_isolated MUST block rather than overstating CLI flags as OS isolation.
  if (profile.policy.isolationMode === "strict_isolated") {
    return {
      requestedMode: "strict_isolated",
      enforceable: false,
      effectiveMode: "blocked",
      cliPermissionRestrictions,
      osSandbox,
      gaps: allGaps,
    };
  }

  return {
    requestedMode: "supervised_degraded",
    enforceable: false,
    effectiveMode: "supervised_degraded",
    cliPermissionRestrictions,
    osSandbox,
    gaps: allGaps,
  };
}

export class ClaudeCodeAdapter implements ExecutionAdapter {
  readonly name = "claude_code_cli" as const;
  readonly source = "claude_code_cli" as const;
  readonly isAi = true as const;

  async preflight(
    profile: ExecutionProfile,
    options?: AdapterPreflightOptions,
  ): Promise<AdapterPreflightResult> {
    const envSource = options?.envSource ?? process.env;
    const timeoutMs = options?.timeoutMs ?? 5_000;
    const killGraceMs = options?.killGraceMs ?? profile.policy.killGraceMs;
    const confirmExitTimeoutMs =
      options?.confirmExitTimeoutMs ?? profile.policy.confirmExitTimeoutMs;
    const signal = options?.signal;
    const credentialCheck = inspectCredentialReference(profile.connection, envSource);
    const issues: PreflightIssue[] = [];

    const capabilities: {
      nonInteractivePrint: CapabilityStatus;
      structuredJsonOutput: CapabilityStatus;
      permissionControls: CapabilityStatus;
      isolationFlags: CapabilityStatus;
    } = {
      nonInteractivePrint: "unverified",
      structuredJsonOutput: "unverified",
      permissionControls: "unverified",
      isolationFlags: "unverified",
    };

    const initialMode: ExecutionMode =
      options?.internalHooks?.fakeCliInvocation !== undefined ? "fake_cli" : "real_cli";

    const makeCancelledPreflight = (
      executablePath: string | null,
      executableIdentity: ExecutableIdentity | null,
      cliVersion: string | null,
    ): AdapterPreflightResult => ({
      adapterName: "claude_code_cli",
      executionMode: initialMode,
      status: "cancelled",
      executablePath,
      executableIdentity,
      cliVersion,
      capabilities,
      credentialCheck,
      isolationAssessment: buildClaudeIsolationAssessment(profile, [], [
        "Preflight was cancelled before CLI isolation flags could be verified.",
      ]),
      unconfirmedExit: null,
      issues: [
        ...issues,
        {
          code: "preflight_cancelled",
          severity: "error",
          message: "Offline preflight was cancelled via AbortSignal.",
        },
      ],
      offlineOnly: true,
    });

    if (signal?.aborted) {
      return makeCancelledPreflight(null, null, null);
    }

    // 0. Validate fixed-fixture tool whitelist even if profile was constructed in memory.
    const disallowedToolsInAllowlist = profile.policy.allowedTools.filter(
      (tool) => !FIXED_FIXTURE_ALLOWED_TOOLS.has(tool),
    );
    if (disallowedToolsInAllowlist.length > 0) {
      const msg = `Fixed fixture tool whitelist only allows [Read, Edit]; rejected allowedTools: ${disallowedToolsInAllowlist.join(", ")}.`;
      issues.push({ code: "disallowed_tool_in_whitelist", severity: "error", message: msg });
      return {
        adapterName: "claude_code_cli",
        executionMode: initialMode,
        status: "blocked",
        executablePath: null,
        executableIdentity: null,
        cliVersion: null,
        capabilities,
        credentialCheck,
        isolationAssessment: {
          ...buildClaudeIsolationAssessment(profile, [], [msg]),
          effectiveMode: "blocked",
        },
        unconfirmedExit: null,
        issues,
        offlineOnly: true,
      };
    }

    const rolePolicyCheck = validateRoleExecutionPolicy(profile, undefined, {
      allowV02TesterRole: options?.allowV02TesterRole === true,
    });
    if (!rolePolicyCheck.ok) {
      issues.push({
        code: rolePolicyCheck.issueCode,
        severity: "error",
        message: rolePolicyCheck.message,
      });
      return {
        adapterName: "claude_code_cli",
        executionMode: initialMode,
        status: "blocked",
        executablePath: null,
        executableIdentity: null,
        cliVersion: null,
        capabilities,
        credentialCheck,
        isolationAssessment: {
          ...buildClaudeIsolationAssessment(profile, [], [rolePolicyCheck.message]),
          effectiveMode: "blocked",
        },
        unconfirmedExit: null,
        issues,
        offlineOnly: true,
      };
    }

    // 1. Verify trusted CLI executable source and compute identity before spawning anything.
    const resolution = await resolveAndVerifyTrustedClaudeCli(
      profile,
      null,
      envSource,
      options?.internalHooks,
    );
    if (!resolution.ok) {
      issues.push({
        code: resolution.reasonCode === "untrusted_executable" ? "untrusted_executable" : "cli_not_installed",
        severity: "error",
        message: resolution.message,
      });
      return {
        adapterName: "claude_code_cli",
        executionMode: resolution.executionMode,
        status: resolution.reasonCode === "untrusted_executable" ? "blocked" : "not_installed",
        executablePath: null,
        executableIdentity: null,
        cliVersion: null,
        capabilities,
        credentialCheck,
        isolationAssessment: {
          ...buildClaudeIsolationAssessment(profile, [], [resolution.message]),
          effectiveMode: "blocked",
        },
        unconfirmedExit: null,
        issues,
        offlineOnly: true,
      };
    }

    if (signal?.aborted) {
      return makeCancelledPreflight(resolution.verifiedPath, resolution.identity, null);
    }

    const baseProbeEnv: Record<string, string> = {
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      ...(resolution.extraEnv ?? {}),
    };

    const preflightProbe = options?.internalHooks?.preflightConfirmExitProbe;

    // 2. Check executable availability & version offline (--version produces zero API calls).
    const versionExec = await executeProcess({
      executable: resolution.executable,
      args: [...resolution.prefixArgs, "--version"],
      cwd: os.tmpdir(),
      env: baseProbeEnv,
      timeoutMs,
      killGraceMs,
      confirmExitTimeoutMs,
      maxOutputBytes: 64 * 1024,
      ...(signal !== undefined ? { signal } : {}),
      ...(preflightProbe !== undefined
        ? { confirmExitProbe: (pid: number) => preflightProbe(pid, "version") }
        : {}),
    });

    if (!versionExec.summary.exitConfirmed) {
      const unconfirmedExit: UnconfirmedExitDetails = {
        pid: versionExec.summary.pid,
        stageLabel: "Offline preflight (--version)",
      };
      issues.push({
        code: "exit_unconfirmed",
        severity: "error",
        message: `Offline preflight (--version) process exit could not be confirmed (pid=${String(versionExec.summary.pid)}).`,
      });
      return {
        adapterName: "claude_code_cli",
        executionMode: resolution.executionMode,
        status: "blocked",
        executablePath: resolution.verifiedPath,
        executableIdentity: resolution.identity,
        cliVersion: null,
        capabilities,
        credentialCheck,
        isolationAssessment: {
          ...buildClaudeIsolationAssessment(profile, [], [
            "Preflight --version subprocess exit could not be confirmed.",
          ]),
          effectiveMode: "blocked",
        },
        unconfirmedExit,
        issues,
        offlineOnly: true,
      };
    }

    if (versionExec.summary.cancelled || signal?.aborted) {
      return makeCancelledPreflight(resolution.verifiedPath, resolution.identity, null);
    }

    if (versionExec.summary.spawnErrorCode !== null) {
      const isMissing = versionExec.summary.spawnErrorCode === "ENOENT";
      issues.push({
        code: isMissing ? "cli_not_installed" : "cli_spawn_error",
        severity: "error",
        message: isMissing
          ? `Claude Code CLI executable "${profile.tool.executable}" was not found.`
          : `Failed to execute Claude Code CLI "${profile.tool.executable}": ${versionExec.summary.spawnErrorCode}.`,
      });
      return {
        adapterName: "claude_code_cli",
        executionMode: resolution.executionMode,
        status: "not_installed",
        executablePath: null,
        executableIdentity: null,
        cliVersion: null,
        capabilities,
        credentialCheck,
        isolationAssessment: {
          ...buildClaudeIsolationAssessment(profile, [], [
            "CLI executable could not be spawned.",
          ]),
          effectiveMode: "blocked",
        },
        unconfirmedExit: null,
        issues,
        offlineOnly: true,
      };
    }

    const cliVersion = parseClaudeCodeVersion(`${versionExec.stdout}\n${versionExec.stderr}`);
    const minVersion = profile.tool.minVersion ?? DEFAULT_CLAUDE_CODE_MIN_VERSION;
    if (versionExec.summary.exitCode !== 0 || cliVersion === null) {
      issues.push({
        code: "cli_version_unreadable",
        severity: "error",
        message: `Unable to parse Claude Code CLI version (exitCode=${String(versionExec.summary.exitCode)}).`,
      });
      return {
        adapterName: "claude_code_cli",
        executionMode: resolution.executionMode,
        status: "incompatible_version",
        executablePath: resolution.verifiedPath,
        executableIdentity: resolution.identity,
        cliVersion,
        capabilities,
        credentialCheck,
        isolationAssessment: {
          ...buildClaudeIsolationAssessment(profile, [], ["CLI version could not be verified."]),
          effectiveMode: "blocked",
        },
        unconfirmedExit: null,
        issues,
        offlineOnly: true,
      };
    }

    if (compareSemver(cliVersion, minVersion) < 0) {
      issues.push({
        code: "cli_version_too_old",
        severity: "error",
        message: `Claude Code CLI version ${cliVersion} is below minimum required version ${minVersion}.`,
      });
      return {
        adapterName: "claude_code_cli",
        executionMode: resolution.executionMode,
        status: "incompatible_version",
        executablePath: resolution.verifiedPath,
        executableIdentity: resolution.identity,
        cliVersion,
        capabilities,
        credentialCheck,
        isolationAssessment: {
          ...buildClaudeIsolationAssessment(profile, [], [
            `CLI version ${cliVersion} < ${minVersion}.`,
          ]),
          effectiveMode: "blocked",
        },
        unconfirmedExit: null,
        issues,
        offlineOnly: true,
      };
    }

    if (signal?.aborted) {
      return makeCancelledPreflight(resolution.verifiedPath, resolution.identity, cliVersion);
    }

    // 3. Inspect supported CLI flags offline via --help (zero API calls).
    const helpExec = await executeProcess({
      executable: resolution.executable,
      args: [...resolution.prefixArgs, "--help"],
      cwd: os.tmpdir(),
      env: baseProbeEnv,
      timeoutMs,
      killGraceMs,
      confirmExitTimeoutMs,
      maxOutputBytes: 256 * 1024,
      ...(signal !== undefined ? { signal } : {}),
      ...(preflightProbe !== undefined
        ? { confirmExitProbe: (pid: number) => preflightProbe(pid, "help") }
        : {}),
    });

    if (!helpExec.summary.exitConfirmed) {
      const unconfirmedExit: UnconfirmedExitDetails = {
        pid: helpExec.summary.pid,
        stageLabel: "Offline preflight (--help)",
      };
      issues.push({
        code: "exit_unconfirmed",
        severity: "error",
        message: `Offline preflight (--help) process exit could not be confirmed (pid=${String(helpExec.summary.pid)}).`,
      });
      return {
        adapterName: "claude_code_cli",
        executionMode: resolution.executionMode,
        status: "blocked",
        executablePath: resolution.verifiedPath,
        executableIdentity: resolution.identity,
        cliVersion,
        capabilities,
        credentialCheck,
        isolationAssessment: {
          ...buildClaudeIsolationAssessment(profile, [], [
            "Preflight --help subprocess exit could not be confirmed.",
          ]),
          effectiveMode: "blocked",
        },
        unconfirmedExit,
        issues,
        offlineOnly: true,
      };
    }

    if (helpExec.summary.cancelled || signal?.aborted) {
      return makeCancelledPreflight(resolution.verifiedPath, resolution.identity, cliVersion);
    }

    const helpText = `${helpExec.stdout}\n${helpExec.stderr}`;
    const enforcedFlags: string[] = [];
    const missingIsolationFlags: string[] = [];

    if (helpExec.summary.exitCode !== 0 || helpText.trim().length === 0) {
      issues.push({
        code: "cli_help_unreadable",
        severity: "error",
        message: "Failed to inspect Claude Code CLI flags via --help.",
      });
    } else {
      capabilities.nonInteractivePrint = hasFlag(helpText, "--print", "-p,")
        ? "verified"
        : "unsupported";
      capabilities.structuredJsonOutput =
        hasFlag(helpText, "--output-format") &&
        hasFlag(helpText, "--input-format") &&
        helpFlagSupportsValue(helpText, "--output-format", "stream-json") &&
        hasFlag(helpText, "--verbose")
          ? "verified"
          : "unsupported";
      capabilities.permissionControls =
        hasFlag(helpText, "--permission-mode") &&
        hasFlag(helpText, "--tools") &&
        hasFlag(helpText, "--allowed-tools", "--allowedTools") &&
        hasFlag(helpText, "--disallowed-tools", "--disallowedTools")
          ? "verified"
          : "unsupported";

      const requiredIsolationFlags = getRequiredIsolationFlags(profile);
      for (const flag of requiredIsolationFlags) {
        if (helpText.includes(flag)) {
          enforcedFlags.push(flag);
        } else {
          missingIsolationFlags.push(flag);
        }
      }
      capabilities.isolationFlags =
        missingIsolationFlags.length === 0 ? "verified" : "unsupported";
    }

    if (capabilities.nonInteractivePrint !== "verified") {
      issues.push({
        code: "missing_non_interactive_print",
        severity: "error",
        message: "CLI does not advertise non-interactive --print mode.",
      });
    }
    if (capabilities.structuredJsonOutput !== "verified") {
      issues.push({
        code: "missing_structured_json_output",
        severity: "error",
        message:
          "CLI does not advertise --input-format/--output-format stream-json and --verbose support.",
      });
    }
    if (capabilities.permissionControls !== "verified") {
      issues.push({
        code: "missing_permission_controls",
        severity: "error",
        message:
          "CLI does not advertise required --permission-mode/--tools/--allowed-tools/--disallowed-tools controls.",
      });
    }

    // 4. Check connection & credential reference completeness (never reads or prints secret value).
    let configMissing = false;
    if (profile.connection.protocol !== "anthropic_messages_compatible") {
      configMissing = true;
      issues.push({
        code: "unsupported_protocol",
        severity: "error",
        message: `Connection protocol "${profile.connection.protocol}" is not compatible with Claude Code CLI.`,
      });
    }
    const endpointCheck = inspectEndpointReference(profile.connection, envSource);
    if (endpointCheck.required && !endpointCheck.present) {
      configMissing = true;
      issues.push({
        code: profile.connection.viaGateway ? "missing_gateway_base_url" : "missing_custom_base_url",
        severity: "error",
        message:
          endpointCheck.source === "env" && endpointCheck.envVarName !== null
            ? `Required endpoint environment variable "${endpointCheck.envVarName}" is not set or is empty.`
            : endpointCheck.source === "env"
              ? "Configured connection.baseUrlEnvVar is empty or invalid."
              : "Gateway connection requires connection.baseUrl or connection.baseUrlEnvVar.",
      });
    } else if (endpointCheck.present && !endpointCheck.validUrl) {
      configMissing = true;
      issues.push({
        code: profile.connection.viaGateway ? "invalid_gateway_base_url" : "invalid_custom_base_url",
        severity: "error",
        message:
          endpointCheck.source === "env" && endpointCheck.envVarName !== null
            ? `Endpoint environment variable "${endpointCheck.envVarName}" does not contain a valid http:// or https:// URL.`
            : "Configured connection.baseUrl is not a valid http:// or https:// URL.",
      });
    }
    if (profile.model.requestedModel.trim().length === 0) {
      configMissing = true;
      issues.push({
        code: "missing_requested_model",
        severity: "error",
        message: "model.requestedModel must be configured.",
      });
    }
    if (credentialCheck.required && !credentialCheck.present) {
      configMissing = true;
      issues.push({
        code: "missing_credential_env",
        severity: "error",
        message: `Required credential environment variable "${credentialCheck.envVarName ?? "(unset)"}" is not set or is empty.`,
      });
    } else if (credentialCheck.required && credentialCheck.valid === false) {
      configMissing = true;
      issues.push({
        code: "invalid_credential_env",
        severity: "error",
        message:
          credentialCheck.reason ??
          `Required credential environment variable "${credentialCheck.envVarName ?? "(unset)"}" is invalid.`,
      });
    }

    // 5. Evaluate CLI permission restrictions separately from OS-level sandboxing
    // (covering both actor CLI execution and candidate code verification).
    const cliGaps: string[] = missingIsolationFlags.map(
      (flag) => `CLI does not advertise isolation flag ${flag}`,
    );
    if (capabilities.isolationFlags !== "verified" && cliGaps.length === 0) {
      cliGaps.push("CLI isolation flags could not be verified.");
    }
    const isolationAssessment = buildClaudeIsolationAssessment(profile, enforcedFlags, cliGaps);

    if (isolationAssessment.effectiveMode === "blocked") {
      issues.push({
        code: "isolation_unsupported",
        severity: "error",
        message:
          "OS-level process/filesystem/network sandboxing (covering both CLI execution and candidate code verification) is not enforceable in V01-B1; strict_isolated mode is blocked. Explicitly configure isolationMode='supervised_degraded' for human-supervised runs.",
      });
    } else {
      if (cliGaps.length > 0) {
        issues.push({
          code: "cli_isolation_flags_missing",
          severity: "warning",
          message: `Missing CLI isolation flags (${missingIsolationFlags.join(", ") || "unverified"}); running under explicit supervised_degraded mode.`,
        });
      }
      issues.push({
        code: "os_sandbox_unavailable",
        severity: "warning",
        message:
          "CLI permission restrictions are active, but OS-level sandboxing is not enforced for the CLI or candidate code verification; running under explicit supervised_degraded mode.",
      });
    }

    // Determine overall preflight status.
    let status: PreflightStatus = "ready";
    if (
      capabilities.nonInteractivePrint !== "verified" ||
      capabilities.structuredJsonOutput !== "verified" ||
      capabilities.permissionControls !== "verified"
    ) {
      status = "capability_unverified";
    } else if (configMissing) {
      status = "config_missing";
    } else if (isolationAssessment.effectiveMode === "blocked") {
      status = "blocked";
    }

    return {
      adapterName: "claude_code_cli",
      executionMode: resolution.executionMode,
      status,
      executablePath: resolution.verifiedPath,
      executableIdentity: resolution.identity,
      cliVersion,
      capabilities,
      credentialCheck,
      isolationAssessment,
      unconfirmedExit: null,
      issues,
      offlineOnly: true,
    };
  }

  async execute(input: AdapterExecutionInput): Promise<AdapterExecutionOutput> {
    const { profile } = input;
    const envSource = input.envSource ?? process.env;
    const runtimeSecrets = collectRuntimeSensitiveValues(profile.connection, envSource);
    const cliVersion = input.preflightResult?.cliVersion ?? null;
    const executionMode: "fake_cli" | "real_cli" =
      input.internalHooks?.fakeCliInvocation !== undefined ? "fake_cli" : "real_cli";
    const isAi = executionMode === "real_cli";

    const buildUnlaunchedResult = (
      outcome: AdapterExecutionOutput["outcome"],
      executable: string,
      message: string,
      cancelled = false,
    ): AdapterExecutionOutput =>
      buildUnlaunchedAdapterOutput({
        adapterName: "claude_code_cli",
        executionMode,
        cliVersion,
        profile,
        outcome,
        executable,
        message,
        runtimeSecrets,
        cancelled,
      });

    // Defense-in-depth authorization & cancellation gates inside adapter.
    if (input.signal?.aborted) {
      return buildUnlaunchedResult(
        "cancelled",
        profile.tool.executable,
        "Execution was cancelled before launching Claude Code CLI.",
        true,
      );
    }
    if (!profile.policy.allowRealExecution || input.explicitRealExecutionAuthorized !== true) {
      return buildUnlaunchedResult(
        "failed",
        profile.tool.executable,
        "Real Claude Code CLI execution requires both policy.allowRealExecution=true and explicitRealExecutionAuthorized=true.",
      );
    }
    if (!profile.policy.allowSendRepoContent) {
      return buildUnlaunchedResult(
        "failed",
        profile.tool.executable,
        "Sending fixture content to external model services is disabled (policy.allowSendRepoContent=false).",
      );
    }
    if (profile.policy.maxCliLaunches < 1) {
      return buildUnlaunchedResult(
        "failed",
        profile.tool.executable,
        "policy.maxCliLaunches does not permit launching a CLI process.",
      );
    }
    const rolePolicyCheck = validateRoleExecutionPolicy(profile, undefined, {
      allowV02TesterRole: input.allowV02TesterRole === true,
    });
    if (!rolePolicyCheck.ok) {
      return buildUnlaunchedResult("failed", profile.tool.executable, rolePolicyCheck.message);
    }
    const disallowedTools = profile.policy.allowedTools.filter(
      (tool) => !FIXED_FIXTURE_ALLOWED_TOOLS.has(tool),
    );
    if (disallowedTools.length > 0) {
      return buildUnlaunchedResult(
        "failed",
        profile.tool.executable,
        `Fixed fixture tool whitelist only allows [Read, Edit]; rejected allowedTools: ${disallowedTools.join(", ")}.`,
      );
    }
    if (profile.policy.isolationMode === "strict_isolated") {
      return buildUnlaunchedResult(
        "failed",
        profile.tool.executable,
        "OS-level sandboxing for CLI and candidate code verification is not enforceable in V01-B1; strict_isolated mode is blocked.",
      );
    }

    // Unified trusted CLI verification in execute (same rules as preflight).
    const resolution = await resolveAndVerifyTrustedClaudeCli(
      profile,
      input.workspaceDir,
      envSource,
      input.internalHooks,
    );
    if (!resolution.ok) {
      return buildUnlaunchedResult(
        resolution.reasonCode === "not_installed" ? "spawn_error" : "failed",
        profile.tool.executable,
        resolution.message,
      );
    }

    // Enforce executable identity binding between preflight and execute.
    const expectedIdentity = input.preflightResult?.executableIdentity ?? null;
    if (expectedIdentity !== null) {
      const identityCheck = verifyExecutableIdentity(expectedIdentity, resolution.identity);
      if (!identityCheck.match) {
        return buildUnlaunchedResult(
          "identity_mismatch",
          resolution.verifiedPath,
          identityCheck.reason ??
            "Executable identity changed between preflight and execution; blocking run.",
        );
      }
    }

    // Build strictly isolated child environment without inheriting unrelated host credentials.
    const childEnv: Record<string, string> = {
      HOME: input.isolatedConfigDir,
      CLAUDE_CONFIG_DIR: input.isolatedConfigDir,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      ...(resolution.extraEnv ?? {}),
    };
    const endpointCheck = inspectEndpointReference(profile.connection, envSource);
    const resolvedBaseUrl = resolveBaseUrlForIsolatedChild(profile.connection, envSource);
    if (endpointCheck.required && resolvedBaseUrl === null) {
      return buildUnlaunchedResult(
        "failed",
        resolution.verifiedPath,
        endpointCheck.source === "env" && endpointCheck.envVarName !== null
          ? `Required endpoint environment variable "${endpointCheck.envVarName}" is missing, empty, or does not contain a valid http:// or https:// URL.`
          : endpointCheck.source === "env"
            ? "Configured connection.baseUrlEnvVar is empty or invalid."
            : "Connection requires a valid connection.baseUrl or connection.baseUrlEnvVar.",
      );
    }
    if (resolvedBaseUrl !== null) {
      childEnv["ANTHROPIC_BASE_URL"] = resolvedBaseUrl;
    }
    if (profile.connection.authType !== "none") {
      const credCheck = inspectCredentialReference(profile.connection, envSource);
      const credValue = resolveCredentialValueForIsolatedChild(profile.connection, envSource);
      if (credValue === null) {
        return buildUnlaunchedResult(
          "failed",
          resolution.verifiedPath,
          credCheck.reason ??
            `Required credential environment variable "${profile.connection.credentialEnvVar ?? "(unset)"}" is missing, empty, or invalid.`,
        );
      }
      if (profile.connection.authType === "api_key_env") {
        childEnv["ANTHROPIC_API_KEY"] = credValue;
      } else if (profile.connection.authType === "auth_token_env") {
        childEnv["ANTHROPIC_AUTH_TOKEN"] = credValue;
      }
    }
    if (input.internalHooks?.childPidFile !== undefined) {
      childEnv["SOLOFORGE_TEST_CHILD_PID_FILE"] = input.internalHooks.childPidFile;
    }

    // Build fixed argument array using only verified non-interactive & safe permission flags.
    // Never passes --dangerously-skip-permissions or --permission-mode bypassPermissions.
    const cliGaps = input.preflightResult?.isolationAssessment.cliPermissionRestrictions.gaps ?? [];
    const canUseFlag = (flag: string): boolean =>
      input.preflightResult === undefined || !cliGaps.some((gap) => gap.includes(flag));

    const claudeFlags: string[] = [
      "--print",
      "--input-format",
      "text",
      "--output-format",
      "stream-json",
      "--verbose",
      "--model",
      profile.model.requestedModel,
      "--permission-mode",
      profile.policy.permissionMode,
    ];
    if (canUseFlag("--permission-prompts")) {
      claudeFlags.push("--permission-prompts", "none");
    }
    if (canUseFlag("--no-session-persistence")) {
      claudeFlags.push("--no-session-persistence");
    }
    if (profile.connection.authType === "auth_token_env") {
      if (canUseFlag("--safe-mode")) {
        claudeFlags.push("--safe-mode");
      }
    } else if (canUseFlag("--bare")) {
      claudeFlags.push("--bare");
    }
    if (canUseFlag("--restricted")) {
      claudeFlags.push("--restricted");
    }
    if (canUseFlag("--strict-mcp-config")) {
      claudeFlags.push("--strict-mcp-config");
    }
    if (canUseFlag("--disable-slash-commands")) {
      claudeFlags.push("--disable-slash-commands");
    }
    claudeFlags.push(
      "--tools",
      profile.policy.allowedTools.join(","),
      "--allowed-tools",
      profile.policy.allowedTools.join(","),
    );
    if (profile.policy.disallowedTools.length > 0) {
      claudeFlags.push("--disallowed-tools", profile.policy.disallowedTools.join(","));
    }
    if (profile.policy.maxBudgetUsd !== null) {
      claudeFlags.push("--max-budget-usd", String(profile.policy.maxBudgetUsd));
    }
    const cliArgs: string[] = [...resolution.prefixArgs, ...claudeFlags];

    const launchSummary: LaunchSummary = {
      outputFormat: "stream-json",
      cliFlags: claudeFlags.map((flag) => redactText(flag, runtimeSecrets)),
      envVarNames: Object.keys(childEnv)
        .sort()
        .map((key) => redactText(key, runtimeSecrets)),
    };

    const streamParser = createClaudeStreamJsonParser({ extraSecrets: runtimeSecrets });

    const execOptions: ProcessExecutionOptions = {
      executable: resolution.executable,
      args: cliArgs,
      cwd: input.workspaceDir,
      env: childEnv,
      stdin: input.taskPrompt,
      timeoutMs: profile.policy.timeoutMs,
      killGraceMs: profile.policy.killGraceMs,
      confirmExitTimeoutMs: profile.policy.confirmExitTimeoutMs,
      maxOutputBytes: profile.policy.maxOutputBytes,
      onStdoutChunk: (chunk: Buffer, elapsedMs: number) => {
        streamParser.pushChunk(chunk, elapsedMs);
      },
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
      ...(input.internalHooks?.confirmExitProbe !== undefined
        ? { confirmExitProbe: input.internalHooks.confirmExitProbe }
        : {}),
    };

    const processResult = await executeProcess(execOptions);
    streamParser.finish(processResult.summary.durationMs);
    const streamSnap = streamParser.getSnapshot();
    const cliLaunchCount = processResult.summary.pid !== null ? 1 : 0;

    const unknownUsage: UsageSummary = {
      cliLaunchCount,
      conversationTurns: null,
      apiRequestCount: null,
      inputTokens: null,
      outputTokens: null,
      cacheReadInputTokens: null,
      cacheCreationInputTokens: null,
      totalTokens: null,
      source: "unknown",
    };
    const billingMode = resolveEffectiveBillingMode(profile.connection);
    const unknownCost: CostSummary = {
      totalUsd: null,
      currency: "USD",
      source: "unknown",
      costBasis: "unknown",
      billingMode,
      cliReportedUsd: null,
      budgetCapUsd: profile.policy.maxBudgetUsd,
      hardCapEnforced: false,
    };
    const unverifiedModel: ModelVerificationSummary = {
      requestedModel: profile.model.requestedModel,
      returnedModel: null,
      verifiedUpstreamModel: null,
      expectedModelFamily: profile.model.expectedModelFamily,
      verificationStatus: "unverified_missing_model",
      verificationReason: "CLI did not produce a structured result payload with model metadata.",
    };

    const parseOpts: ClaudeParseOptions = {
      viaGateway: profile.connection.viaGateway,
      billingMode,
      extraSecrets: runtimeSecrets,
    };
    let parsedJson = streamParser.getFinalResult(
      cliLaunchCount,
      profile.policy.maxBudgetUsd,
      executionMode,
      parseOpts,
    );
    let usedSingleJsonFallback = false;
    let singleJsonRawRecord: Record<string, unknown> | null = null;
    if (
      parsedJson === null &&
      streamSnap.eventCount === 0 &&
      streamSnap.invalidResultEventCount === 0 &&
      !processResult.summary.outputTruncated &&
      processResult.stdout.trim().length > 0
    ) {
      const singleFallback = parseSingleClaudeJsonObject(
        processResult.stdout,
        cliLaunchCount,
        profile.policy.maxBudgetUsd,
        executionMode,
        parseOpts,
      );
      if (singleFallback !== null) {
        parsedJson = singleFallback.parsed;
        singleJsonRawRecord = singleFallback.rawRecord;
        usedSingleJsonFallback = true;
      }
    }

    const observedPermissionDenials = mergeDeduplicatedPermissionDenials(
      [streamSnap.permissionDenials, parsedJson?.permissionDenials ?? []],
      runtimeSecrets,
    );
    const singleJsonContradictoryHeader =
      usedSingleJsonFallback &&
      singleJsonRawRecord !== null &&
      isContradictoryResultRecord(singleJsonRawRecord, false);
    const effectiveIntegrityViolations: readonly string[] = usedSingleJsonFallback
      ? singleJsonContradictoryHeader
        ? ["conflicting_terminal_result"]
        : []
      : streamSnap.streamIntegrityViolations;
    const hasStreamIntegrityFailure = effectiveIntegrityViolations.length > 0;

    const singleJsonConfirmedModelResponse =
      usedSingleJsonFallback &&
      singleJsonRawRecord !== null &&
      isResultModelResponseConfirmed(singleJsonRawRecord);
    const effectiveFirstModelResponseMs =
      streamSnap.firstModelResponseMs !== null
        ? streamSnap.firstModelResponseMs
        : singleJsonConfirmedModelResponse
          ? (processResult.summary.firstOutputMs ?? null)
          : null;
    const effectiveHasModelResponse =
      effectiveFirstModelResponseMs !== null &&
      (streamSnap.hasModelResponseEvent || singleJsonConfirmedModelResponse);
    const effectiveEventCount =
      streamSnap.eventCount > 0 ? streamSnap.eventCount : usedSingleJsonFallback ? 1 : 0;
    const effectiveLastEventType =
      streamSnap.lastEventType !== null
        ? redactText(streamSnap.lastEventType, runtimeSecrets)
        : usedSingleJsonFallback && parsedJson !== null
          ? redactText(
              parsedJson.isError && parsedJson.subtype === "success"
                ? "result:error(subtype=success)"
                : `result:${parsedJson.subtype}`,
              runtimeSecrets,
            )
          : null;
    const hasFinalResultEvent = parsedJson !== null;
    const streamIncomplete =
      !hasFinalResultEvent ||
      hasStreamIntegrityFailure ||
      processResult.summary.timedOut ||
      processResult.summary.cancelled ||
      !processResult.summary.exitConfirmed;
    const retrySummary: CliRetryDiagnosticsSummary = {
      cliInternalRetryCount: streamSnap.cliInternalRetryCount,
      cliInternalMaxRetries: streamSnap.cliInternalMaxRetries,
      cliInternalPlannedDelayMs: streamSnap.cliInternalPlannedDelayMs,
      orchestratorRetryCount: Math.max(0, cliLaunchCount - 1),
      lastRetryErrorStatus: streamSnap.lastRetryErrorStatus,
      lastRetryError: streamSnap.lastRetryError,
    };
    const isCleanCompletedRun =
      processResult.summary.exitConfirmed &&
      processResult.summary.spawnErrorCode === null &&
      !processResult.summary.timedOut &&
      !processResult.summary.cancelled &&
      processResult.summary.exitCode === 0 &&
      observedPermissionDenials.length === 0 &&
      parsedJson !== null &&
      !hasStreamIntegrityFailure &&
      !parsedJson.isError &&
      parsedJson.subtype === "success";
    const effectiveApiError = isCleanCompletedRun
      ? null
      : parsedJson !== null
        ? parsedJson.apiError
        : observedPermissionDenials.length > 0 ? null : streamSnap.latestApiError;

    const diagnostics: ExecutionDiagnosticsSummary = {
      outputFormat: usedSingleJsonFallback ? "json" : "stream-json",
      stdoutBytes:
        processResult.summary.stdoutBytes ?? Buffer.byteLength(processResult.stdout, "utf8"),
      stderrBytes:
        processResult.summary.stderrBytes ?? Buffer.byteLength(processResult.stderr, "utf8"),
      firstOutputMs: processResult.summary.firstOutputMs ?? null,
      lastOutputMs: processResult.summary.lastOutputMs ?? null,
      silentDurationMs:
        processResult.summary.silentDurationMs ?? processResult.summary.durationMs,
      logTruncated: processResult.summary.outputTruncated,
      eventCount: effectiveEventCount,
      malformedEventCount: usedSingleJsonFallback ? 0 : streamSnap.malformedEventCount,
      lastEventType: effectiveLastEventType,
      hasCliInitEvent: streamSnap.hasCliInitEvent,
      hasModelResponseEvent: effectiveHasModelResponse,
      firstCliInitMs: streamSnap.firstCliInitMs,
      firstModelResponseMs: effectiveFirstModelResponseMs,
      toolCallCount: streamSnap.toolCallCount,
      toolNames: streamSnap.toolNames.map((name) => redactText(name, runtimeSecrets)),
      hasFinalResultEvent,
      streamIncomplete,
      launchSummary,
      apiError: effectiveApiError,
      retrySummary,
    };
    const diagnosticsHint = formatClaudeDiagnosticsHint(diagnostics);

    if (!processResult.summary.exitConfirmed) {
      return {
        adapterName: "claude_code_cli",
        executionMode,
        source: "claude_code_cli",
        isAi,
        cliVersion,
        processResult,
        outcome: "unconfirmed_exit",
        textResponse: null,
        textResponseSucceeded: false,
        actorClaim: null,
        permissionDenials: observedPermissionDenials,
        modelVerification: unverifiedModel,
        usage: unknownUsage,
        cost: unknownCost,
        diagnostics,
        errorMessage: `Claude Code CLI process exit could not be confirmed. ${diagnosticsHint}`,
      };
    }

    if (processResult.summary.spawnErrorCode !== null) {
      const isMissing = processResult.summary.spawnErrorCode === "ENOENT";
      return {
        adapterName: "claude_code_cli",
        executionMode,
        source: "claude_code_cli",
        isAi,
        cliVersion,
        processResult,
        outcome: "spawn_error",
        textResponse: null,
        textResponseSucceeded: false,
        actorClaim: null,
        permissionDenials: observedPermissionDenials,
        modelVerification: unverifiedModel,
        usage: unknownUsage,
        cost: unknownCost,
        diagnostics,
        errorMessage: isMissing
          ? `Claude Code CLI executable was not found: ${profile.tool.executable} (${processResult.summary.spawnErrorCode}).`
          : `Failed to spawn Claude Code CLI ${profile.tool.executable}: ${processResult.summary.spawnErrorCode} (${redactText(processResult.stderr.trim(), runtimeSecrets)}).`,
      };
    }

    if (processResult.summary.timedOut) {
      const apiErrorNote =
        effectiveApiError !== null
          ? ` (${formatStructuredApiErrorSummary(effectiveApiError)})`
          : "";
      return {
        adapterName: "claude_code_cli",
        executionMode,
        source: "claude_code_cli",
        isAi,
        cliVersion,
        processResult,
        outcome: "timed_out",
        textResponse: null,
        textResponseSucceeded: false,
        actorClaim: null,
        permissionDenials: observedPermissionDenials,
        modelVerification: unverifiedModel,
        usage: unknownUsage,
        cost: unknownCost,
        diagnostics,
        errorMessage: `Claude Code CLI exceeded timeout of ${String(profile.policy.timeoutMs)}ms and process group termination was confirmed${apiErrorNote}. ${diagnosticsHint}`,
      };
    }

    if (processResult.summary.cancelled) {
      const apiErrorNote =
        effectiveApiError !== null
          ? ` (${formatStructuredApiErrorSummary(effectiveApiError)})`
          : "";
      return {
        adapterName: "claude_code_cli",
        executionMode,
        source: "claude_code_cli",
        isAi,
        cliVersion,
        processResult,
        outcome: "cancelled",
        textResponse: null,
        textResponseSucceeded: false,
        actorClaim: null,
        permissionDenials: observedPermissionDenials,
        modelVerification: unverifiedModel,
        usage: unknownUsage,
        cost: unknownCost,
        diagnostics,
        errorMessage: `Claude Code CLI was actively cancelled and process group termination was confirmed${apiErrorNote}. ${diagnosticsHint}`,
      };
    }

    if (observedPermissionDenials.length > 0) {
      const modelVerification =
        parsedJson !== null
          ? evaluateModelVerification(
              profile,
              parsedJson.returnedModel,
              parsedJson.upstreamAttestation,
              executionMode,
            )
          : unverifiedModel;
      return {
        adapterName: "claude_code_cli",
        executionMode,
        source: "claude_code_cli",
        isAi,
        cliVersion,
        processResult,
        outcome: "permission_denied",
        textResponse: parsedJson?.textResponse ?? null,
        textResponseSucceeded: false,
        actorClaim: null,
        permissionDenials: observedPermissionDenials,
        modelVerification,
        usage: parsedJson?.usage ?? unknownUsage,
        cost: parsedJson?.cost ?? unknownCost,
        diagnostics,
        errorMessage: `Claude Code CLI reported tool permission denials: ${observedPermissionDenials.join("; ")}`,
      };
    }

    if (processResult.summary.exitCode !== 0) {
      const modelVerification =
        parsedJson !== null
          ? evaluateModelVerification(
              profile,
              parsedJson.returnedModel,
              parsedJson.upstreamAttestation,
              executionMode,
            )
          : unverifiedModel;
      const detail =
        effectiveApiError !== null
          ? formatStructuredApiErrorSummary(effectiveApiError)
          : parsedJson !== null && parsedJson.errors.length > 0
            ? parsedJson.errors.join("; ")
            : parsedJson !== null && parsedJson.isError && parsedJson.textResponse !== null
              ? parsedJson.textResponse
              : redactText(processResult.stderr.trim(), runtimeSecrets);
      return {
        adapterName: "claude_code_cli",
        executionMode,
        source: "claude_code_cli",
        isAi,
        cliVersion,
        processResult,
        outcome: "failed",
        textResponse: parsedJson?.textResponse ?? null,
        textResponseSucceeded: false,
        actorClaim: null,
        permissionDenials: observedPermissionDenials,
        modelVerification,
        usage: parsedJson?.usage ?? unknownUsage,
        cost: parsedJson?.cost ?? unknownCost,
        diagnostics,
        errorMessage: `Claude Code CLI exited with non-zero status (exitCode=${String(processResult.summary.exitCode)}, signal=${String(processResult.summary.signal)}): ${detail} ${diagnosticsHint}`,
      };
    }

    if (parsedJson === null) {
      return {
        adapterName: "claude_code_cli",
        executionMode,
        source: "claude_code_cli",
        isAi,
        cliVersion,
        processResult,
        outcome: "corrupted_output",
        textResponse: null,
        textResponseSucceeded: false,
        actorClaim: null,
        permissionDenials: observedPermissionDenials,
        modelVerification: unverifiedModel,
        usage: unknownUsage,
        cost: unknownCost,
        diagnostics,
        errorMessage: `Claude Code CLI exited 0 but emitted corrupted, incomplete, or schema-invalid JSON output. ${diagnosticsHint}`,
      };
    }

    const modelVerification = evaluateModelVerification(
      profile,
      parsedJson.returnedModel,
      parsedJson.upstreamAttestation,
      executionMode,
    );

    if (hasStreamIntegrityFailure) {
      return {
        adapterName: "claude_code_cli",
        executionMode,
        source: "claude_code_cli",
        isAi,
        cliVersion,
        processResult,
        outcome: "corrupted_output",
        textResponse: parsedJson.textResponse,
        textResponseSucceeded: false,
        actorClaim: null,
        permissionDenials: observedPermissionDenials,
        modelVerification,
        usage: parsedJson.usage,
        cost: parsedJson.cost,
        diagnostics,
        errorMessage: `Claude Code CLI emitted an incomplete or inconsistent event stream (${effectiveIntegrityViolations.join(", ")}). ${effectiveApiError ? formatStructuredApiErrorSummary(effectiveApiError) + " " : ""}${diagnosticsHint}`,
      };
    }

    if (parsedJson.isError || parsedJson.subtype !== "success") {
      const detail =
        effectiveApiError !== null
          ? formatStructuredApiErrorSummary(effectiveApiError)
          : parsedJson.errors.length > 0
            ? parsedJson.errors.join("; ")
            : parsedJson.textResponse ?? `subtype=${parsedJson.subtype}`;
      return {
        adapterName: "claude_code_cli",
        executionMode,
        source: "claude_code_cli",
        isAi,
        cliVersion,
        processResult,
        outcome: "failed",
        textResponse: parsedJson.textResponse,
        textResponseSucceeded: false,
        actorClaim: null,
        permissionDenials: observedPermissionDenials,
        modelVerification,
        usage: parsedJson.usage,
        cost: parsedJson.cost,
        diagnostics,
        errorMessage: `Claude Code CLI reported error result (subtype=${parsedJson.subtype}, is_error=${String(parsedJson.isError)}): ${detail} ${diagnosticsHint}`,
      };
    }

    return {
      adapterName: "claude_code_cli",
      executionMode,
      source: "claude_code_cli",
      isAi,
      cliVersion,
      processResult,
      outcome: "completed",
      textResponse: parsedJson.textResponse,
      textResponseSucceeded: parsedJson.textResponseValid,
      actorClaim: null,
      permissionDenials: [],
      modelVerification,
      usage: parsedJson.usage,
      cost: parsedJson.cost,
      diagnostics,
      errorMessage: null,
    };
  }
}
