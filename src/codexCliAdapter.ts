import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  AdapterExecutionInput,
  AdapterExecutionOutput,
  AdapterInternalHooks,
  AdapterPreflightOptions,
  AdapterPreflightResult,
  CapabilityStatus,
  ExecutableIdentity,
  ExecutionAdapter,
  IsolationAssessment,
  PreflightIssue,
  PreflightStatus,
  UnconfirmedExitDetails,
} from "./adapter.js";
import {
  buildUnlaunchedAdapterOutput,
  compareSemver,
  evaluateModelVerification,
  hasFlag,
  parseCliVersion,
  readNonNegInt,
  readNonNegNumber,
  resolveAndVerifyTrustedCli,
  verifyExecutableIdentity,
  type TrustedCliResolution,
  type TrustedCliSpec,
  type UpstreamAttestation,
} from "./adapterCommon.js";
import {
  collectRuntimeSensitiveValues,
  DEFAULT_CODEX_CLI_MIN_VERSION,
  inspectCredentialReference,
  inspectEndpointReference,
  inspectSessionHomeReference,
  resolveBaseUrlForIsolatedChild,
  resolveCredentialValueForIsolatedChild,
  resolveEffectiveBillingMode,
  TRUSTED_CODEX_BASENAME_PATTERN,
  TRUSTED_CODEX_CLI_NAME,
  type CustomResponsesProviderConfig,
  type ExecutionProfile,
} from "./executionConfig.js";
import { executeProcess, type ProcessExecutionOptions } from "./processExecutor.js";
import { redactText } from "./redaction.js";
import { validateRoleExecutionPolicy } from "./rolePermissions.js";
import {
  isRecord,
  type BillingMode,
  type CostBasis,
  type CostSummary,
  type ExecutionMode,
  type ModelVerificationSummary,
  type UsageDataSource,
  type UsageSummary,
} from "./types.js";

const REQUIRED_CODEX_EXEC_ISOLATION_FLAGS = [
  "--sandbox",
  "--ephemeral",
  "--ignore-user-config",
  "--ignore-rules",
  "--skip-git-repo-check",
  "--no-subagents",
] as const;

const CODEX_OS_SANDBOX_GAPS: readonly string[] = [
  "SoloForge does not independently verify or enforce host OS kernel/network sandboxing for the Codex CLI process in V01-C1 (relies on Codex CLI --sandbox read-only plus orchestrator before/after filesystem snapshot verification).",
  "OS-level sandboxing is not enforced when executing untrusted candidate code during candidate and clean-replay verification in V01-C1.",
] as const;

export const CODEX_CLI_SPEC: TrustedCliSpec = {
  displayName: "Codex CLI",
  trustedCommandName: TRUSTED_CODEX_CLI_NAME,
  basenamePattern: TRUSTED_CODEX_BASENAME_PATTERN,
  nativeBinaryPattern: /^codex(?:\.exe)?$/i,
  trustedPackageNames: [
    "@openai/codex",
    "@openai/codex-darwin-arm64",
    "@openai/codex-darwin-x64",
    "@openai/codex-linux-x64",
    "@openai/codex-linux-arm64",
  ],
  trustedCaskroomRelPrefixes: ["Caskroom/codex"],
  extraTrustedBinDirs: ["/opt/codex/bin"],
  extraUserInstallRelRoots: [".codex"],
  extraUserBinRelDirs: [path.join(".codex", "bin")],
};

export function parseCodexVersion(rawOutput: string): string | null {
  return parseCliVersion(rawOutput);
}

export async function resolveAndVerifyTrustedCodexCli(
  profile: ExecutionProfile,
  workspaceDir: string | null,
  envSource: NodeJS.ProcessEnv,
  hooks?: AdapterInternalHooks,
): Promise<TrustedCliResolution> {
  return resolveAndVerifyTrustedCli(CODEX_CLI_SPEC, profile, workspaceDir, envSource, hooks);
}

export interface ParsedCodexJsonlResult {
  readonly isError: boolean;
  readonly textResponse: string | null;
  readonly textResponseValid: boolean;
  readonly errors: readonly string[];
  readonly permissionDenials: readonly string[];
  readonly conversationTurns: number | null;
  readonly apiRequestCount: number | null;
  readonly usage: UsageSummary;
  readonly cost: CostSummary;
  readonly returnedModel: string | null;
  readonly upstreamAttestation: UpstreamAttestation | null;
}

function extractTextFromAgentItem(item: Record<string, unknown>): string | null {
  const rawText = item["text"];
  if (typeof rawText === "string" && rawText.trim().length > 0) {
    return rawText.trim();
  }
  const rawContent = item["content"];
  if (typeof rawContent === "string" && rawContent.trim().length > 0) {
    return rawContent.trim();
  }
  if (Array.isArray(rawContent)) {
    const parts: string[] = [];
    for (const part of rawContent) {
      if (isRecord(part) && typeof part["text"] === "string" && part["text"].trim().length > 0) {
        parts.push(part["text"].trim());
      }
    }
    if (parts.length > 0) {
      return parts.join("\n");
    }
  }
  return null;
}

function readModelString(record: Record<string, unknown>): string | null {
  for (const key of ["model", "response_model"]) {
    const val = record[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return null;
}

export function buildControlledProviderConfigToml(
  providerConfig: CustomResponsesProviderConfig,
  baseUrl: string,
): string {
  return [
    'cli_auth_credentials_store = "file"',
    `model_provider = ${JSON.stringify(providerConfig.id)}`,
    "",
    `[model_providers.${providerConfig.id}]`,
    `name = ${JSON.stringify(providerConfig.displayName)}`,
    `base_url = ${JSON.stringify(baseUrl)}`,
    `env_key = ${JSON.stringify(providerConfig.envKey)}`,
    `wire_api = ${JSON.stringify(providerConfig.wireApi)}`,
    "requires_openai_auth = false",
    "",
  ].join("\n");
}

export function parseCodexJsonlOutput(
  rawStdout: string,
  cliLaunchCount: number,
  budgetCapUsd: number | null,
  executionMode: "fake_cli" | "real_cli" = "real_cli",
  options?: {
    readonly viaGateway?: boolean;
    readonly billingMode?: BillingMode;
    readonly lastMessageFallback?: string | null;
  },
): ParsedCodexJsonlResult | null {
  const trimmed = rawStdout.trim();
  if (trimmed.length === 0) {
    return null;
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) {
    return null;
  }

  const events: Record<string, unknown>[] = [];
  for (const line of lines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return null;
    }
    if (!isRecord(parsed)) {
      return null;
    }
    events.push(parsed);
  }

  const viaGateway = options?.viaGateway === true;
  let isError = false;
  const errors: string[] = [];
  const permissionDenials: string[] = [];
  const agentMessages: string[] = [];
  let returnedModel: string | null = null;
  let upstreamAttestation: UpstreamAttestation | null = null;
  let explicitTurns: number | null = null;
  let turnCompletedCount = 0;
  let explicitApiRequests: number | null = null;
  let reportedCostUsd: number | null = null;

  let usageRecordCount = 0;
  let sumIn = 0;
  let sumOut = 0;
  let sumCacheRead = 0;
  let sumCacheCreate = 0;
  let countIn = 0;
  let countOut = 0;
  let countCacheRead = 0;
  let countCacheCreate = 0;

  for (const event of events) {
    const eventType = typeof event["type"] === "string" ? event["type"].trim() : "";

    const eventModel = readModelString(event);
    if (eventModel !== null) {
      returnedModel = eventModel;
    }

    const rawAttestation = event["upstream_attestation"];
    if (
      isRecord(rawAttestation) &&
      typeof rawAttestation["verified_upstream_model"] === "string" &&
      rawAttestation["verified_upstream_model"].trim().length > 0 &&
      typeof rawAttestation["request_id"] === "string" &&
      rawAttestation["request_id"].trim().length > 0
    ) {
      upstreamAttestation = {
        verifiedUpstreamModel: rawAttestation["verified_upstream_model"].trim(),
        requestId: rawAttestation["request_id"].trim(),
      };
    }

    const numTurns = readNonNegInt(event["num_turns"]);
    if (numTurns !== null) {
      explicitTurns = numTurns;
    }
    const apiReq = readNonNegInt(event["api_request_count"]);
    if (apiReq !== null) {
      explicitApiRequests = apiReq;
    }
    const costVal = readNonNegNumber(event["total_cost_usd"]);
    if (costVal !== null) {
      reportedCostUsd = costVal;
    }

    if (Array.isArray(event["permission_denials"])) {
      for (const denial of event["permission_denials"]) {
        if (typeof denial === "string" && denial.trim().length > 0) {
          permissionDenials.push(denial.trim());
        } else if (isRecord(denial)) {
          const tool = typeof denial["tool_name"] === "string" ? denial["tool_name"] : "unknown";
          const reason = typeof denial["reason"] === "string" ? denial["reason"] : "permission denied";
          permissionDenials.push(`${tool}: ${reason}`);
        }
      }
    }

    if (eventType === "error") {
      isError = true;
      if (typeof event["message"] === "string" && event["message"].trim().length > 0) {
        errors.push(event["message"].trim());
      }
    } else if (eventType === "turn.failed") {
      isError = true;
      const errObj = event["error"];
      if (isRecord(errObj) && typeof errObj["message"] === "string" && errObj["message"].trim().length > 0) {
        errors.push(errObj["message"].trim());
      } else if (typeof event["message"] === "string" && event["message"].trim().length > 0) {
        errors.push(event["message"].trim());
      }
    } else if (eventType === "turn.completed") {
      turnCompletedCount += 1;
    }

    if (eventType === "item.completed" && isRecord(event["item"])) {
      const item = event["item"];
      const itemType = typeof item["type"] === "string" ? item["type"].trim() : "";
      const itemModel = readModelString(item);
      if (itemModel !== null) {
        returnedModel = itemModel;
      }
      if (itemType === "agent_message" || itemType === "message") {
        const extracted = extractTextFromAgentItem(item);
        if (extracted !== null) {
          agentMessages.push(extracted);
        }
      } else if (itemType === "error") {
        isError = true;
        if (typeof item["message"] === "string" && item["message"].trim().length > 0) {
          errors.push(item["message"].trim());
        }
      }
    }

    const rawUsage = event["usage"];
    if (isRecord(rawUsage)) {
      usageRecordCount += 1;
      const inTok = readNonNegInt(rawUsage["input_tokens"]);
      const outTok = readNonNegInt(rawUsage["output_tokens"]);
      const cacheReadTok =
        readNonNegInt(rawUsage["cached_input_tokens"]) ??
        readNonNegInt(rawUsage["cache_read_input_tokens"]);
      const cacheCreateTok = readNonNegInt(rawUsage["cache_creation_input_tokens"]);
      if (inTok !== null) {
        sumIn += inTok;
        countIn += 1;
      }
      if (outTok !== null) {
        sumOut += outTok;
        countOut += 1;
      }
      if (cacheReadTok !== null) {
        sumCacheRead += cacheReadTok;
        countCacheRead += 1;
      }
      if (cacheCreateTok !== null) {
        sumCacheCreate += cacheCreateTok;
        countCacheCreate += 1;
      }
    }
  }

  const inputTokens = usageRecordCount > 0 && countIn === usageRecordCount ? sumIn : null;
  const outputTokens = usageRecordCount > 0 && countOut === usageRecordCount ? sumOut : null;
  const cacheReadInputTokens =
    usageRecordCount > 0 && countCacheRead === usageRecordCount ? sumCacheRead : null;
  const cacheCreationInputTokens =
    usageRecordCount > 0 && countCacheCreate === usageRecordCount ? sumCacheCreate : null;
  const hasIncompleteUsageAggregation =
    usageRecordCount > 0 &&
    ((countIn > 0 && countIn < usageRecordCount) ||
      (countOut > 0 && countOut < usageRecordCount) ||
      (countCacheRead > 0 && countCacheRead < usageRecordCount) ||
      (countCacheCreate > 0 && countCacheCreate < usageRecordCount));

  const hasCoreTokens = inputTokens !== null && outputTokens !== null;
  const hasAnyTokens =
    inputTokens !== null ||
    outputTokens !== null ||
    cacheReadInputTokens !== null ||
    cacheCreationInputTokens !== null;
  const totalTokens =
    hasCoreTokens && !hasIncompleteUsageAggregation
      ? inputTokens + outputTokens + (cacheReadInputTokens ?? 0) + (cacheCreationInputTokens ?? 0)
      : null;

  const usageSource: UsageDataSource = hasAnyTokens
    ? executionMode === "fake_cli"
      ? "simulated_fake_cli"
      : "cli_reported"
    : "unknown";

  const isGatewayZeroPlaceholder =
    executionMode === "real_cli" &&
    viaGateway &&
    reportedCostUsd === 0 &&
    ((totalTokens !== null && totalTokens > 0) ||
      (inputTokens !== null && inputTokens > 0) ||
      (outputTokens !== null && outputTokens > 0));

  const billingMode = options?.billingMode;
  let costTotalUsd: number | null = reportedCostUsd;
  let costSource: UsageDataSource = "unknown";
  let costBasis: CostBasis = "unknown";
  if (billingMode === "subscription_quota") {
    // Membership subscription quota consumption is never reported as USD API spend.
    costTotalUsd = null;
    costSource = executionMode === "fake_cli" ? "simulated_fake_cli" : "subscription_quota";
    costBasis = "subscription_included";
  } else if (reportedCostUsd !== null) {
    if (executionMode === "fake_cli") {
      costSource = "simulated_fake_cli";
      costBasis = "simulated";
    } else if (isGatewayZeroPlaceholder) {
      costTotalUsd = null;
      costSource = "unknown";
      costBasis = "unknown";
    } else if (viaGateway) {
      // Third-party compatible gateway: CLI-reported USD is only a local estimate, not actual upstream billing.
      costTotalUsd = null;
      costSource = "unknown";
      costBasis = "cli_estimated";
    } else {
      costSource = "cli_reported";
      costBasis = "cli_reported";
    }
  }

  const conversationTurns =
    explicitTurns !== null ? explicitTurns : turnCompletedCount > 0 ? turnCompletedCount : null;
  const apiRequestCount = explicitApiRequests;

  const lastAgentMessage = agentMessages.length > 0 ? agentMessages[agentMessages.length - 1] ?? null : null;
  const fallbackMessage =
    typeof options?.lastMessageFallback === "string" && options.lastMessageFallback.trim().length > 0
      ? options.lastMessageFallback.trim()
      : null;
  const textResponse = lastAgentMessage ?? fallbackMessage;
  const textResponseValid = textResponse !== null && textResponse.trim().length > 0;

  return {
    isError,
    textResponse,
    textResponseValid,
    errors,
    permissionDenials,
    conversationTurns,
    apiRequestCount,
    usage: {
      cliLaunchCount,
      conversationTurns,
      apiRequestCount,
      inputTokens,
      outputTokens,
      cacheReadInputTokens,
      cacheCreationInputTokens,
      totalTokens,
      source: usageSource,
    },
    cost: {
      totalUsd: costTotalUsd,
      currency: "USD",
      source: costSource,
      costBasis,
      ...(billingMode !== undefined ? { billingMode } : {}),
      cliReportedUsd: reportedCostUsd,
      budgetCapUsd,
      hardCapEnforced: false,
    },
    returnedModel,
    upstreamAttestation,
  };
}

function buildCodexIsolationAssessment(
  profile: ExecutionProfile,
  enforcedFlags: readonly string[],
  cliGaps: readonly string[],
): IsolationAssessment {
  const cliEnforceable = cliGaps.length === 0;
  const allGaps = [...cliGaps, ...CODEX_OS_SANDBOX_GAPS];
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
    gaps: [...CODEX_OS_SANDBOX_GAPS],
  };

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

function buildCodexIsolatedEnv(
  profile: ExecutionProfile,
  runTempDir: string,
  codexHomeDir: string,
  envSource: NodeJS.ProcessEnv,
  resolvedBaseUrl: string | null,
  resolvedCredential: string | null,
  extraEnv?: Readonly<Record<string, string>>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ["PATH", "LANG", "LC_ALL", "TZ", "TMPDIR"] as const) {
    const val = envSource[key] ?? process.env[key];
    if (typeof val === "string" && val.length > 0) {
      env[key] = val;
    }
  }
  env["HOME"] = runTempDir;
  env["CODEX_HOME"] = codexHomeDir;
  env["XDG_CONFIG_HOME"] = path.join(runTempDir, "xdg-config");
  env["XDG_CACHE_HOME"] = path.join(runTempDir, "xdg-cache");
  env["NO_COLOR"] = "1";

  const customProvider = profile.connection.providerConfig ?? null;
  if (profile.connection.authType === "account_session_home_env") {
    // Subscription auth uses only the user-authorized isolated CODEX_HOME; never inject API keys.
  } else if (customProvider !== null) {
    // Custom Responses API provider (e.g. DeepSeek): inject ONLY the provider's dedicated envKey.
    if (resolvedCredential !== null) {
      env[customProvider.envKey] = resolvedCredential;
    }
  } else {
    if (resolvedBaseUrl !== null) {
      env["OPENAI_BASE_URL"] = resolvedBaseUrl;
    }
    if (resolvedCredential !== null) {
      if (profile.connection.authType === "api_key_env") {
        env["OPENAI_API_KEY"] = resolvedCredential;
      } else if (profile.connection.authType === "auth_token_env") {
        env["CODEX_ACCESS_TOKEN"] = resolvedCredential;
      }
    }
  }
  if (extraEnv !== undefined) {
    for (const [key, value] of Object.entries(extraEnv)) {
      env[key] = value;
    }
  }
  return env;
}

export class CodexCliAdapter implements ExecutionAdapter {
  readonly name = "codex_cli" as const;
  readonly source = "codex_cli" as const;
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
    const sessionHomeCheck = await inspectSessionHomeReference(profile.connection, envSource);
    const customProvider = profile.connection.providerConfig ?? null;
    const runtimeSecrets = collectRuntimeSensitiveValues(profile.connection, envSource);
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
      adapterName: "codex_cli",
      executionMode: initialMode,
      status: "cancelled",
      executablePath,
      executableIdentity,
      cliVersion,
      capabilities,
      credentialCheck,
      isolationAssessment: buildCodexIsolationAssessment(profile, [], [
        "Preflight was cancelled before Codex CLI isolation flags could be verified.",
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

    const rolePolicyCheck = validateRoleExecutionPolicy(profile);
    if (!rolePolicyCheck.ok || rolePolicyCheck.spec.codexSandboxMode === null) {
      const errorMessage = !rolePolicyCheck.ok
        ? rolePolicyCheck.message
        : `Role "${profile.role}" does not have a supported Codex CLI sandbox mode in V01-C1.`;
      const issueCode = !rolePolicyCheck.ok ? rolePolicyCheck.issueCode : "role_not_implemented";
      issues.push({
        code: issueCode,
        severity: "error",
        message: errorMessage,
      });
      return {
        adapterName: "codex_cli",
        executionMode: initialMode,
        status: "blocked",
        executablePath: null,
        executableIdentity: null,
        cliVersion: null,
        capabilities,
        credentialCheck,
        isolationAssessment: {
          ...buildCodexIsolationAssessment(profile, [], [errorMessage]),
          effectiveMode: "blocked",
        },
        unconfirmedExit: null,
        issues,
        offlineOnly: true,
      };
    }
    const sandboxMode = rolePolicyCheck.spec.codexSandboxMode;

    // 1. Resolve & verify trusted Codex CLI executable before spawning anything.
    const resolution = await resolveAndVerifyTrustedCodexCli(
      profile,
      null,
      envSource,
      options?.internalHooks,
    );
    if (!resolution.ok) {
      issues.push({
        code:
          resolution.reasonCode === "untrusted_executable"
            ? "untrusted_executable"
            : "cli_not_installed",
        severity: "error",
        message: resolution.message,
      });
      return {
        adapterName: "codex_cli",
        executionMode: resolution.executionMode,
        status: resolution.reasonCode === "untrusted_executable" ? "blocked" : "not_installed",
        executablePath: null,
        executableIdentity: null,
        cliVersion: null,
        capabilities,
        credentialCheck,
        isolationAssessment: {
          ...buildCodexIsolationAssessment(profile, [], [resolution.message]),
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
      NO_COLOR: "1",
      ...(resolution.extraEnv ?? {}),
    };
    const preflightProbe = options?.internalHooks?.preflightConfirmExitProbe;

    const makeUnconfirmedPreflight = (
      pid: number | null,
      stageLabel: string,
      cliVersion: string | null,
    ): AdapterPreflightResult => {
      const unconfirmedExit: UnconfirmedExitDetails = { pid, stageLabel };
      issues.push({
        code: "exit_unconfirmed",
        severity: "error",
        message: `${stageLabel} process exit could not be confirmed (pid=${String(pid)}).`,
      });
      return {
        adapterName: "codex_cli",
        executionMode: resolution.executionMode,
        status: "blocked",
        executablePath: resolution.verifiedPath,
        executableIdentity: resolution.identity,
        cliVersion,
        capabilities,
        credentialCheck,
        isolationAssessment: {
          ...buildCodexIsolationAssessment(profile, [], [
            `${stageLabel} subprocess exit could not be confirmed.`,
          ]),
          effectiveMode: "blocked",
        },
        unconfirmedExit,
        issues,
        offlineOnly: true,
      };
    };

    // 2. Check Codex CLI version offline (--version makes zero network calls).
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
      return makeUnconfirmedPreflight(versionExec.summary.pid, "Offline preflight (--version)", null);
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
          ? `Codex CLI executable "${profile.tool.executable}" was not found.`
          : `Failed to execute Codex CLI "${profile.tool.executable}": ${versionExec.summary.spawnErrorCode}.`,
      });
      return {
        adapterName: "codex_cli",
        executionMode: resolution.executionMode,
        status: "not_installed",
        executablePath: null,
        executableIdentity: null,
        cliVersion: null,
        capabilities,
        credentialCheck,
        isolationAssessment: {
          ...buildCodexIsolationAssessment(profile, [], ["Codex CLI executable could not be spawned."]),
          effectiveMode: "blocked",
        },
        unconfirmedExit: null,
        issues,
        offlineOnly: true,
      };
    }

    const cliVersion = parseCodexVersion(`${versionExec.stdout}\n${versionExec.stderr}`);
    const minVersion = profile.tool.minVersion ?? DEFAULT_CODEX_CLI_MIN_VERSION;
    if (versionExec.summary.exitCode !== 0 || cliVersion === null) {
      issues.push({
        code: "cli_version_probe_failed",
        severity: "error",
        message: `Codex CLI --version failed or returned unparseable output (exitCode=${String(versionExec.summary.exitCode)}, timedOut=${String(versionExec.summary.timedOut)}).`,
      });
      return {
        adapterName: "codex_cli",
        executionMode: resolution.executionMode,
        status: "incompatible_version",
        executablePath: resolution.verifiedPath,
        executableIdentity: resolution.identity,
        cliVersion,
        capabilities,
        credentialCheck,
        isolationAssessment: {
          ...buildCodexIsolationAssessment(profile, [], [
            "Codex CLI version could not be verified.",
          ]),
          effectiveMode: "blocked",
        },
        unconfirmedExit: null,
        issues,
        offlineOnly: true,
      };
    }

    const versionSupported = compareSemver(cliVersion, minVersion) >= 0;
    if (!versionSupported) {
      issues.push({
        code: "cli_version_too_old",
        severity: "error",
        message: `Codex CLI version ${cliVersion} is below minimum supported version ${minVersion}.`,
      });
    }

    // 3. Probe top-level --help offline (verifies exec subcommand and global -a/--ask-for-approval).
    const topHelpExec = await executeProcess({
      executable: resolution.executable,
      args: [...resolution.prefixArgs, "--help"],
      cwd: os.tmpdir(),
      env: baseProbeEnv,
      timeoutMs,
      killGraceMs,
      confirmExitTimeoutMs,
      maxOutputBytes: 128 * 1024,
      ...(signal !== undefined ? { signal } : {}),
      ...(preflightProbe !== undefined
        ? { confirmExitProbe: (pid: number) => preflightProbe(pid, "help") }
        : {}),
    });

    if (!topHelpExec.summary.exitConfirmed) {
      return makeUnconfirmedPreflight(
        topHelpExec.summary.pid,
        "Offline preflight (--help)",
        cliVersion,
      );
    }
    if (topHelpExec.summary.cancelled || signal?.aborted) {
      return makeCancelledPreflight(resolution.verifiedPath, resolution.identity, cliVersion);
    }

    // 4. Probe `codex exec --help` offline (verifies non-interactive flags).
    const execHelpExec = await executeProcess({
      executable: resolution.executable,
      args: [...resolution.prefixArgs, "exec", "--help"],
      cwd: os.tmpdir(),
      env: baseProbeEnv,
      timeoutMs,
      killGraceMs,
      confirmExitTimeoutMs,
      maxOutputBytes: 128 * 1024,
      ...(signal !== undefined ? { signal } : {}),
      ...(preflightProbe !== undefined
        ? { confirmExitProbe: (pid: number) => preflightProbe(pid, "exec_help") }
        : {}),
    });

    if (!execHelpExec.summary.exitConfirmed) {
      return makeUnconfirmedPreflight(
        execHelpExec.summary.pid,
        "Offline preflight (exec --help)",
        cliVersion,
      );
    }
    if (execHelpExec.summary.cancelled || signal?.aborted) {
      return makeCancelledPreflight(resolution.verifiedPath, resolution.identity, cliVersion);
    }

    const topHelpText = `${topHelpExec.stdout}\n${topHelpExec.stderr}`;
    const execHelpText = `${execHelpExec.stdout}\n${execHelpExec.stderr}`;
    const enforcedFlags: string[] = [];
    const cliGaps: string[] = [];

    if (topHelpExec.summary.exitCode !== 0 || execHelpExec.summary.exitCode !== 0) {
      issues.push({
        code: "cli_help_probe_failed",
        severity: "error",
        message: `Codex CLI help probe failed (topExit=${String(topHelpExec.summary.exitCode)}, execExit=${String(execHelpExec.summary.exitCode)}).`,
      });
      cliGaps.push("Codex CLI --help / exec --help failed; flags could not be verified.");
    } else {
      const hasExecSubcommand = /\bexec\b/.test(topHelpText);
      const hasModelFlag = hasFlag(execHelpText, "--model", "-m");
      const hasCdFlag = hasFlag(execHelpText, "--cd", "-C");
      capabilities.nonInteractivePrint =
        hasExecSubcommand && hasModelFlag && hasCdFlag ? "verified" : "unsupported";
      if (capabilities.nonInteractivePrint !== "verified") {
        issues.push({
          code: "missing_non_interactive_exec",
          severity: "error",
          message: "Codex CLI does not advertise non-interactive `exec` with --model and --cd.",
        });
      }

      const hasJsonFlag = hasFlag(execHelpText, "--json");
      const hasOutputSchemaFlag = hasFlag(execHelpText, "--output-schema");
      capabilities.structuredJsonOutput =
        hasJsonFlag && hasOutputSchemaFlag ? "verified" : "unsupported";
      if (capabilities.structuredJsonOutput !== "verified") {
        issues.push({
          code: "missing_structured_json_output",
          severity: "error",
          message: "Codex CLI `exec` does not advertise required --json and --output-schema flags.",
        });
      }

      const hasApprovalFlag = hasFlag(topHelpText, "--ask-for-approval", "-a");
      const hasSandboxFlag = hasFlag(execHelpText, "--sandbox", "-s");
      capabilities.permissionControls =
        hasApprovalFlag && hasSandboxFlag ? "verified" : "unsupported";
      if (capabilities.permissionControls !== "verified") {
        issues.push({
          code: "missing_permission_controls",
          severity: "error",
          message: "Codex CLI does not advertise required --ask-for-approval and --sandbox flags.",
        });
        cliGaps.push("Required Codex CLI permission flags (--ask-for-approval, --sandbox) are unsupported.");
      } else {
        enforcedFlags.push("--ask-for-approval never", `--sandbox ${sandboxMode}`);
      }

      const missingIsoFlags = REQUIRED_CODEX_EXEC_ISOLATION_FLAGS.filter(
        (flag) => !hasFlag(execHelpText, flag),
      );
      const hasStrictConfigFlag =
        hasFlag(execHelpText, "--strict-config") || hasFlag(topHelpText, "--strict-config");
      if (missingIsoFlags.length === 0 && (customProvider === null || hasStrictConfigFlag)) {
        capabilities.isolationFlags = "verified";
        if (customProvider !== null) {
          enforcedFlags.push(
            ...REQUIRED_CODEX_EXEC_ISOLATION_FLAGS.filter(
              (flag) => flag !== "--sandbox" && flag !== "--ignore-user-config",
            ),
            "--strict-config",
          );
        } else {
          enforcedFlags.push(
            ...REQUIRED_CODEX_EXEC_ISOLATION_FLAGS.filter((flag) => flag !== "--sandbox"),
          );
        }
        if (hasFlag(topHelpText, "--no-daemon")) {
          enforcedFlags.push("--no-daemon");
        }
      } else {
        capabilities.isolationFlags = "unsupported";
        const missingAll = [
          ...missingIsoFlags,
          ...(customProvider !== null && !hasStrictConfigFlag ? ["--strict-config"] : []),
        ];
        const msg = `Codex CLI exec is missing required isolation flags: ${missingAll.join(", ")}.`;
        issues.push({
          code: "missing_isolation_flags",
          severity: "error",
          message: msg,
        });
        cliGaps.push(msg);
      }
    }

    // 5. Connection protocol, endpoint, credential, and isolated session home checks.
    if (profile.connection.protocol !== "openai_responses_compatible") {
      issues.push({
        code: "unsupported_connection_protocol",
        severity: "error",
        message: `CodexCliAdapter requires connection.protocol="openai_responses_compatible" (got "${profile.connection.protocol}").`,
      });
    }

    const endpointCheck = inspectEndpointReference(profile.connection, envSource);
    if (endpointCheck.required && !endpointCheck.present) {
      issues.push({
        code: "missing_gateway_base_url",
        severity: "error",
        message:
          endpointCheck.envVarName !== null
            ? `Connection requires endpoint env var "${endpointCheck.envVarName}", which is currently unset or empty.`
            : customProvider !== null
              ? `Custom provider "${customProvider.displayName}" requires connection.baseUrl or connection.baseUrlEnvVar.`
              : "Gateway connection requires connection.baseUrl or connection.baseUrlEnvVar.",
      });
    } else if (endpointCheck.present && !endpointCheck.validUrl) {
      issues.push({
        code: "invalid_gateway_base_url",
        severity: "error",
        message:
          endpointCheck.envVarName !== null
            ? `Endpoint env var "${endpointCheck.envVarName}" does not contain a valid http/https URL.`
            : "Configured connection.baseUrl is not a valid http/https URL.",
      });
    }

    if (credentialCheck.required && !credentialCheck.present) {
      issues.push({
        code: "missing_credential_env",
        severity: "error",
        message: `Required credential env var "${credentialCheck.envVarName ?? "(unset)"}" is not set or empty.`,
      });
    } else if (credentialCheck.required && credentialCheck.valid === false) {
      issues.push({
        code: "invalid_credential_env",
        severity: "error",
        message:
          credentialCheck.reason ??
          `Configured credential env var "${credentialCheck.envVarName ?? "(unset)"}" failed minimum length validation.`,
      });
    }

    if (sessionHomeCheck.required) {
      if (!sessionHomeCheck.present) {
        issues.push({
          code: "missing_session_home_env",
          severity: "error",
          message:
            sessionHomeCheck.reason ??
            `Required isolated session home env var "${sessionHomeCheck.envVarName ?? "(unset)"}" is not set or empty.`,
        });
      } else if (!sessionHomeCheck.valid || sessionHomeCheck.resolvedRealPath === null) {
        issues.push({
          code: "invalid_session_home",
          severity: "error",
          message:
            sessionHomeCheck.reason ??
            `Configured isolated session home env var "${sessionHomeCheck.envVarName ?? "(unset)"}" failed isolation boundary checks.`,
        });
      } else if (versionSupported) {
        // Offline login-state probe via `codex login status` without ever reading auth.json.
        const probeTempHome = await mkdtemp(path.join(os.tmpdir(), "soloforge-codex-auth-probe-"));
        try {
          const loginProbeEnv: Record<string, string> = {
            ...baseProbeEnv,
            HOME: probeTempHome,
            CODEX_HOME: sessionHomeCheck.resolvedRealPath,
            XDG_CONFIG_HOME: path.join(probeTempHome, "xdg-config"),
            XDG_CACHE_HOME: path.join(probeTempHome, "xdg-cache"),
          };
          for (const key of ["PATH", "LANG", "LC_ALL", "TZ", "TMPDIR"] as const) {
            const val = envSource[key] ?? process.env[key];
            if (typeof val === "string" && val.length > 0) {
              loginProbeEnv[key] = val;
            }
          }
          const loginStatusExec = await executeProcess({
            executable: resolution.executable,
            args: [...resolution.prefixArgs, "login", "status"],
            cwd: os.tmpdir(),
            env: loginProbeEnv,
            timeoutMs,
            killGraceMs,
            confirmExitTimeoutMs,
            maxOutputBytes: 32 * 1024,
            ...(signal !== undefined ? { signal } : {}),
            ...(preflightProbe !== undefined
              ? { confirmExitProbe: (pid: number) => preflightProbe(pid, "login_status") }
              : {}),
          });
          if (!loginStatusExec.summary.exitConfirmed) {
            return makeUnconfirmedPreflight(
              loginStatusExec.summary.pid,
              "Offline preflight (login status)",
              cliVersion,
            );
          }
          if (loginStatusExec.summary.cancelled || signal?.aborted) {
            return makeCancelledPreflight(resolution.verifiedPath, resolution.identity, cliVersion);
          }
          const statusOutput = redactText(
            `${loginStatusExec.stdout}\n${loginStatusExec.stderr}`.trim(),
            runtimeSecrets,
          );
          if (loginStatusExec.summary.exitCode !== 0 || /not logged in/i.test(statusOutput)) {
            issues.push({
              code: "account_session_not_logged_in",
              severity: "error",
              message: `Isolated Codex session home (${sessionHomeCheck.envVarName}) is not logged in. Authorize explicitly with: CODEX_HOME="<isolated-dir>" codex login -c cli_auth_credentials_store="file"`,
            });
          }
        } finally {
          await rm(probeTempHome, { recursive: true, force: true }).catch(() => {});
        }
      }
    }

    const isolationAssessment = buildCodexIsolationAssessment(profile, enforcedFlags, cliGaps);
    if (profile.policy.isolationMode === "strict_isolated") {
      issues.push({
        code: "isolation_unsupported",
        severity: "error",
        message:
          "policy.isolationMode=strict_isolated is blocked because host OS-level sandboxing for Codex CLI and candidate verification is not enforced in V01-C1.",
      });
    }

    let status: PreflightStatus = "ready";
    if (!versionSupported) {
      status = "incompatible_version";
    } else if (
      issues.some((i) => i.code === "isolation_unsupported" || i.code === "invalid_session_home")
    ) {
      status = "blocked";
    } else if (
      capabilities.nonInteractivePrint !== "verified" ||
      capabilities.structuredJsonOutput !== "verified" ||
      capabilities.permissionControls !== "verified" ||
      capabilities.isolationFlags !== "verified"
    ) {
      status = "capability_unverified";
    } else if (
      issues.some(
        (i) =>
          i.code === "missing_credential_env" ||
          i.code === "invalid_credential_env" ||
          i.code === "missing_session_home_env" ||
          i.code === "account_session_not_logged_in" ||
          i.code === "missing_gateway_base_url" ||
          i.code === "invalid_gateway_base_url" ||
          i.code === "unsupported_connection_protocol",
      )
    ) {
      status = "config_missing";
    }

    return {
      adapterName: "codex_cli",
      executionMode: resolution.executionMode,
      status,
      executablePath: resolution.verifiedPath,
      executableIdentity: resolution.identity,
      cliVersion,
      capabilities,
      credentialCheck,
      ...(sessionHomeCheck.required ? { sessionHomeCheck } : {}),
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
        adapterName: "codex_cli",
        executionMode,
        cliVersion,
        profile,
        outcome,
        executable,
        message,
        runtimeSecrets,
        cancelled,
      });

    // Defense-in-depth gates before spawning any subprocess.
    if (input.signal?.aborted) {
      return buildUnlaunchedResult(
        "cancelled",
        profile.tool.executable,
        "Execution was cancelled before launching Codex CLI.",
        true,
      );
    }
    if (!profile.policy.allowRealExecution || input.explicitRealExecutionAuthorized !== true) {
      return buildUnlaunchedResult(
        "failed",
        profile.tool.executable,
        "Real Codex CLI execution requires both policy.allowRealExecution=true and explicitRealExecutionAuthorized=true.",
      );
    }
    if (!profile.policy.allowSendRepoContent) {
      return buildUnlaunchedResult(
        "failed",
        profile.tool.executable,
        "Sending fixture/review content to external model services is disabled (policy.allowSendRepoContent=false).",
      );
    }
    if (profile.policy.maxCliLaunches < 1) {
      return buildUnlaunchedResult(
        "failed",
        profile.tool.executable,
        "policy.maxCliLaunches does not permit launching a CLI process.",
      );
    }
    const rolePolicyCheck = validateRoleExecutionPolicy(profile);
    if (!rolePolicyCheck.ok || rolePolicyCheck.spec.codexSandboxMode === null) {
      return buildUnlaunchedResult(
        "failed",
        profile.tool.executable,
        !rolePolicyCheck.ok
          ? rolePolicyCheck.message
          : `Role "${profile.role}" does not have a supported Codex CLI sandbox mode in V01-C1.`,
      );
    }
    const sandboxMode = rolePolicyCheck.spec.codexSandboxMode;
    if (profile.policy.isolationMode === "strict_isolated") {
      return buildUnlaunchedResult(
        "failed",
        profile.tool.executable,
        "Host OS-level sandboxing for Codex CLI and candidate verification is not enforced in V01-C1; strict_isolated mode is blocked.",
      );
    }

    const resolution = await resolveAndVerifyTrustedCodexCli(
      profile,
      input.workspaceDir,
      envSource,
      input.internalHooks,
    );
    if (!resolution.ok) {
      return buildUnlaunchedResult("failed", profile.tool.executable, resolution.message);
    }

    if (input.preflightResult !== undefined) {
      const expectedIdentity = input.preflightResult.executableIdentity;
      if (expectedIdentity === null) {
        return buildUnlaunchedResult(
          "identity_mismatch",
          resolution.verifiedPath,
          "Preflight result did not record a verified Codex CLI executable identity; refusing to launch.",
        );
      }
      const identityCheck = verifyExecutableIdentity(expectedIdentity, resolution.identity);
      if (!identityCheck.match) {
        return buildUnlaunchedResult(
          "identity_mismatch",
          resolution.verifiedPath,
          identityCheck.reason ?? "Codex CLI executable identity mismatch between preflight and execution.",
        );
      }
    }

    if (profile.connection.protocol !== "openai_responses_compatible") {
      return buildUnlaunchedResult(
        "failed",
        resolution.verifiedPath,
        `CodexCliAdapter requires connection.protocol="openai_responses_compatible" (got "${profile.connection.protocol}").`,
      );
    }

    const endpointCheck = inspectEndpointReference(profile.connection, envSource);
    if (endpointCheck.required && !endpointCheck.present) {
      return buildUnlaunchedResult(
        "failed",
        resolution.verifiedPath,
        endpointCheck.envVarName !== null
          ? `Gateway connection requires endpoint env var "${endpointCheck.envVarName}", which is unset or empty.`
          : "Gateway connection requires connection.baseUrl or connection.baseUrlEnvVar.",
      );
    }
    if (endpointCheck.present && !endpointCheck.validUrl) {
      return buildUnlaunchedResult(
        "failed",
        resolution.verifiedPath,
        endpointCheck.envVarName !== null
          ? `Endpoint env var "${endpointCheck.envVarName}" does not contain a valid http/https URL.`
          : "Configured connection.baseUrl is not a valid http/https URL.",
      );
    }
    const resolvedBaseUrl = resolveBaseUrlForIsolatedChild(profile.connection, envSource);

    const credentialCheck = inspectCredentialReference(profile.connection, envSource);
    if (credentialCheck.required && !credentialCheck.present) {
      return buildUnlaunchedResult(
        "failed",
        resolution.verifiedPath,
        `Required credential env var "${credentialCheck.envVarName ?? "(unset)"}" is not set or empty.`,
      );
    }
    if (credentialCheck.required && credentialCheck.valid === false) {
      return buildUnlaunchedResult(
        "failed",
        resolution.verifiedPath,
        credentialCheck.reason ??
          `Configured credential env var "${credentialCheck.envVarName ?? "(unset)"}" failed minimum length validation.`,
      );
    }
    const resolvedCredential = resolveCredentialValueForIsolatedChild(profile.connection, envSource);
    const sessionHomeCheck = await inspectSessionHomeReference(profile.connection, envSource);
    if (sessionHomeCheck.required) {
      if (!sessionHomeCheck.present || !sessionHomeCheck.valid || sessionHomeCheck.resolvedRealPath === null) {
        return buildUnlaunchedResult(
          "failed",
          resolution.verifiedPath,
          sessionHomeCheck.reason ??
            `Isolated session home env var "${sessionHomeCheck.envVarName ?? "(unset)"}" failed validation.`,
        );
      }
    }
    const customProvider = profile.connection.providerConfig ?? null;
    const billingMode = resolveEffectiveBillingMode(profile.connection);
    if (customProvider !== null && resolvedBaseUrl === null) {
      return buildUnlaunchedResult(
        "failed",
        resolution.verifiedPath,
        `Custom provider "${customProvider.displayName}" requires a valid http/https baseUrl.`,
      );
    }

    const codexHomeDir =
      profile.connection.authType === "account_session_home_env"
        ? sessionHomeCheck.resolvedRealPath!
        : input.isolatedConfigDir;
    if (customProvider !== null) {
      const controlledConfigPath = path.join(codexHomeDir, "config.toml");
      await writeFile(
        controlledConfigPath,
        buildControlledProviderConfigToml(customProvider, resolvedBaseUrl!),
        "utf8",
      );
    }

    let schemaFilePath: string | null = null;
    if (input.outputSchema !== undefined) {
      schemaFilePath = path.join(input.isolatedConfigDir, `${profile.role}-output.schema.json`);
      await writeFile(schemaFilePath, `${JSON.stringify(input.outputSchema, null, 2)}\n`, "utf8");
    }
    const lastMessagePath = path.join(input.isolatedConfigDir, "codex-last-message.txt");

    const supportsNoDaemon =
      input.preflightResult?.isolationAssessment.cliPermissionRestrictions.enforcedFlags.includes(
        "--no-daemon",
      ) === true;

    // Verified local Codex CLI grammar: global `-a never` (and optional `--no-daemon`) MUST precede `exec`.
    const args: string[] = [
      ...resolution.prefixArgs,
      "-a",
      "never",
      ...(supportsNoDaemon ? ["--no-daemon"] : []),
      "exec",
      ...(customProvider !== null ? ["--strict-config"] : ["--ignore-user-config"]),
      "--model",
      profile.model.requestedModel,
      "--sandbox",
      sandboxMode,
      "--cd",
      input.workspaceDir,
      "--json",
      "--color",
      "never",
      "--ephemeral",
      "--ignore-rules",
      "--skip-git-repo-check",
      "--no-subagents",
      "--output-last-message",
      lastMessagePath,
    ];
    if (schemaFilePath !== null) {
      args.push("--output-schema", schemaFilePath);
    }
    // Read prompt from stdin to avoid any shell interpolation or argument-length limits.
    args.push("-");

    const env = buildCodexIsolatedEnv(
      profile,
      input.isolatedConfigDir,
      codexHomeDir,
      envSource,
      resolvedBaseUrl,
      resolvedCredential,
      resolution.extraEnv,
    );

    const execOptions: ProcessExecutionOptions = {
      executable: resolution.executable,
      args,
      cwd: input.workspaceDir,
      env,
      stdin: input.taskPrompt,
      timeoutMs: profile.policy.timeoutMs,
      killGraceMs: profile.policy.killGraceMs,
      confirmExitTimeoutMs: profile.policy.confirmExitTimeoutMs,
      maxOutputBytes: profile.policy.maxOutputBytes,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
      ...(input.internalHooks?.confirmExitProbe !== undefined
        ? { confirmExitProbe: input.internalHooks.confirmExitProbe }
        : {}),
    };

    const rawProcessResult = await executeProcess(execOptions);
    const processResult = {
      summary: rawProcessResult.summary,
      stdout: redactText(rawProcessResult.stdout, runtimeSecrets),
      stderr: redactText(rawProcessResult.stderr, runtimeSecrets),
    };

    let lastMessageFallback: string | null = null;
    try {
      const rawLastMessage = await readFile(lastMessagePath, "utf8");
      if (rawLastMessage.trim().length > 0) {
        lastMessageFallback = redactText(rawLastMessage, runtimeSecrets);
      }
    } catch {
      // fallback file is optional
    }

    const fallbackUsage: UsageSummary = {
      cliLaunchCount: processResult.summary.pid !== null ? 1 : 0,
      conversationTurns: null,
      apiRequestCount: null,
      inputTokens: null,
      outputTokens: null,
      cacheReadInputTokens: null,
      cacheCreationInputTokens: null,
      totalTokens: null,
      source: "unknown",
    };
    const fallbackCost: CostSummary = {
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
      verificationReason: "Codex CLI did not return a parseable JSONL result.",
    };

    if (!processResult.summary.exitConfirmed) {
      return {
        adapterName: "codex_cli",
        executionMode: resolution.executionMode,
        source: "codex_cli",
        isAi,
        cliVersion,
        processResult,
        outcome: "unconfirmed_exit",
        textResponse: null,
        textResponseSucceeded: false,
        actorClaim: null,
        permissionDenials: [],
        modelVerification: unverifiedModel,
        usage: fallbackUsage,
        cost: fallbackCost,
        errorMessage: "Codex CLI subprocess exit could not be confirmed after termination.",
      };
    }
    if (processResult.summary.spawnErrorCode !== null) {
      return {
        adapterName: "codex_cli",
        executionMode: resolution.executionMode,
        source: "codex_cli",
        isAi,
        cliVersion,
        processResult,
        outcome: "spawn_error",
        textResponse: null,
        textResponseSucceeded: false,
        actorClaim: null,
        permissionDenials: [],
        modelVerification: unverifiedModel,
        usage: fallbackUsage,
        cost: fallbackCost,
        errorMessage: `Failed to spawn Codex CLI: ${processResult.summary.spawnErrorCode}`,
      };
    }
    if (processResult.summary.timedOut) {
      return {
        adapterName: "codex_cli",
        executionMode: resolution.executionMode,
        source: "codex_cli",
        isAi,
        cliVersion,
        processResult,
        outcome: "timed_out",
        textResponse: null,
        textResponseSucceeded: false,
        actorClaim: null,
        permissionDenials: [],
        modelVerification: unverifiedModel,
        usage: fallbackUsage,
        cost: fallbackCost,
        errorMessage: `Codex CLI timed out after ${String(profile.policy.timeoutMs)}ms.`,
      };
    }
    if (processResult.summary.cancelled) {
      return {
        adapterName: "codex_cli",
        executionMode: resolution.executionMode,
        source: "codex_cli",
        isAi,
        cliVersion,
        processResult,
        outcome: "cancelled",
        textResponse: null,
        textResponseSucceeded: false,
        actorClaim: null,
        permissionDenials: [],
        modelVerification: unverifiedModel,
        usage: fallbackUsage,
        cost: fallbackCost,
        errorMessage: "Codex CLI execution was cancelled via AbortSignal.",
      };
    }

    const parsed = parseCodexJsonlOutput(
      processResult.stdout,
      fallbackUsage.cliLaunchCount,
      profile.policy.maxBudgetUsd,
      resolution.executionMode,
      {
        viaGateway: profile.connection.viaGateway,
        billingMode,
        lastMessageFallback,
      },
    );

    if (processResult.summary.exitCode !== 0) {
      const modelVerification =
        parsed !== null
          ? evaluateModelVerification(
              profile,
              parsed.returnedModel,
              parsed.upstreamAttestation,
              resolution.executionMode,
            )
          : unverifiedModel;
      const detail =
        parsed !== null && parsed.errors.length > 0
          ? parsed.errors.join("; ")
          : processResult.stderr.trim().slice(0, 400) ||
            `Codex CLI exited with code ${String(processResult.summary.exitCode)}.`;
      return {
        adapterName: "codex_cli",
        executionMode: resolution.executionMode,
        source: "codex_cli",
        isAi,
        cliVersion,
        processResult,
        outcome:
          parsed !== null && parsed.permissionDenials.length > 0
            ? "permission_denied"
            : "failed",
        textResponse: parsed?.textResponse ?? null,
        textResponseSucceeded: parsed?.textResponseValid ?? false,
        actorClaim: null,
        permissionDenials: parsed?.permissionDenials ?? [],
        modelVerification,
        usage: parsed?.usage ?? fallbackUsage,
        cost: parsed?.cost ?? fallbackCost,
        errorMessage: redactText(detail, runtimeSecrets),
      };
    }

    if (parsed === null) {
      return {
        adapterName: "codex_cli",
        executionMode: resolution.executionMode,
        source: "codex_cli",
        isAi,
        cliVersion,
        processResult,
        outcome: "corrupted_output",
        textResponse: null,
        textResponseSucceeded: false,
        actorClaim: null,
        permissionDenials: [],
        modelVerification: unverifiedModel,
        usage: fallbackUsage,
        cost: fallbackCost,
        errorMessage: "Codex CLI exited 0 but stdout was not valid JSONL output.",
      };
    }

    const modelVerification = evaluateModelVerification(
      profile,
      parsed.returnedModel,
      parsed.upstreamAttestation,
      resolution.executionMode,
    );

    if (parsed.permissionDenials.length > 0) {
      return {
        adapterName: "codex_cli",
        executionMode: resolution.executionMode,
        source: "codex_cli",
        isAi,
        cliVersion,
        processResult,
        outcome: "permission_denied",
        textResponse: parsed.textResponse,
        textResponseSucceeded: parsed.textResponseValid,
        actorClaim: null,
        permissionDenials: parsed.permissionDenials,
        modelVerification,
        usage: parsed.usage,
        cost: parsed.cost,
        errorMessage: `Codex CLI reported permission denials: ${parsed.permissionDenials.join("; ")}`,
      };
    }

    if (parsed.isError) {
      return {
        adapterName: "codex_cli",
        executionMode: resolution.executionMode,
        source: "codex_cli",
        isAi,
        cliVersion,
        processResult,
        outcome: "failed",
        textResponse: parsed.textResponse,
        textResponseSucceeded: parsed.textResponseValid,
        actorClaim: null,
        permissionDenials: [],
        modelVerification,
        usage: parsed.usage,
        cost: parsed.cost,
        errorMessage: redactText(
          parsed.errors.join("; ") || "Codex CLI reported an execution error event.",
          runtimeSecrets,
        ),
      };
    }

    return {
      adapterName: "codex_cli",
      executionMode: resolution.executionMode,
      source: "codex_cli",
      isAi,
      cliVersion,
      processResult,
      outcome: "completed",
      textResponse: parsed.textResponse,
      textResponseSucceeded: parsed.textResponseValid,
      actorClaim: null,
      permissionDenials: [],
      modelVerification,
      usage: parsed.usage,
      cost: parsed.cost,
      errorMessage: null,
    };
  }
}
