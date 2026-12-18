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
  isSameModelOrVersionSnapshot,
  parseCliVersion,
  readNonNegInt,
  readNonNegNumber,
  resolveAndVerifyTrustedCli,
  verifyExecutableIdentity,
  type TrustedCliResolution,
  type TrustedCliSpec,
} from "./adapterCommon.js";
import {
  collectRuntimeSensitiveValues,
  DEFAULT_CLAUDE_CODE_MIN_VERSION,
  FIXED_FIXTURE_ALLOWED_TOOLS,
  inspectCredentialReference,
  inspectEndpointReference,
  resolveBaseUrlForIsolatedChild,
  resolveCredentialValueForIsolatedChild,
  resolveEffectiveBillingMode,
  TRUSTED_CLAUDE_BASENAME_PATTERN,
  TRUSTED_CLAUDE_CLI_NAME,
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

interface ParsedClaudeJsonResult {
  readonly subtype: string;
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
  readonly upstreamAttestation: {
    readonly verifiedUpstreamModel: string;
    readonly requestId: string;
  } | null;
}

function extractUsageAndModel(
  parsed: Record<string, unknown>,
  cliLaunchCount: number,
  budgetCapUsd: number | null,
  executionMode: "fake_cli" | "real_cli",
  viaGateway: boolean,
  billingMode?: BillingMode,
): {
  readonly usage: UsageSummary;
  readonly cost: CostSummary;
  readonly returnedModel: string | null;
  readonly conversationTurns: number | null;
  readonly apiRequestCount: number | null;
} {
  // num_turns is conversation turns, NOT actual upstream API request count.
  const conversationTurns = readNonNegInt(parsed["num_turns"]);
  // Only populate apiRequestCount if explicitly reported; otherwise unknown (null).
  const apiRequestCount = readNonNegInt(parsed["api_request_count"]);
  const rawUsage = parsed["usage"];
  const rawModelUsage = parsed["modelUsage"];

  let inputTokens: number | null = null;
  let outputTokens: number | null = null;
  let cacheReadInputTokens: number | null = null;
  let cacheCreationInputTokens: number | null = null;

  if (isRecord(rawUsage)) {
    inputTokens = readNonNegInt(rawUsage["input_tokens"]);
    outputTokens = readNonNegInt(rawUsage["output_tokens"]);
    cacheReadInputTokens = readNonNegInt(rawUsage["cache_read_input_tokens"]);
    cacheCreationInputTokens = readNonNegInt(rawUsage["cache_creation_input_tokens"]);
  }

  let returnedModel: string | null = null;
  if (typeof parsed["model"] === "string" && parsed["model"].trim().length > 0) {
    returnedModel = parsed["model"].trim();
  } else if (
    typeof parsed["response_model"] === "string" &&
    parsed["response_model"].trim().length > 0
  ) {
    returnedModel = parsed["response_model"].trim();
  }

  let modelUsageCost: number | null = null;
  let hasIncompleteMultiModelCost = false;
  let hasIncompleteTokenBackfill = false;
  if (isRecord(rawModelUsage)) {
    const modelKeys = Object.keys(rawModelUsage).filter((key) => key.trim().length > 0);
    if (returnedModel === null && modelKeys.length > 0 && modelKeys[0] !== undefined) {
      returnedModel = modelKeys[0].trim();
    }
    if (modelKeys.length > 0) {
      let sumIn = 0;
      let sumOut = 0;
      let sumCacheRead = 0;
      let sumCacheCreate = 0;
      let countIn = 0;
      let countOut = 0;
      let countCacheRead = 0;
      let countCacheCreate = 0;
      let sumCost = 0;
      let countCost = 0;
      let allEntriesValidRecords = true;

      for (const key of modelKeys) {
        const entry = rawModelUsage[key];
        if (!isRecord(entry)) {
          allEntriesValidRecords = false;
          continue;
        }
        const eIn = readNonNegInt(entry["inputTokens"]);
        const eOut = readNonNegInt(entry["outputTokens"]);
        const eRead = readNonNegInt(entry["cacheReadInputTokens"]);
        const eCreate = readNonNegInt(entry["cacheCreationInputTokens"]);
        const eCost = readNonNegNumber(entry["costUSD"]);
        if (eIn !== null) {
          sumIn += eIn;
          countIn += 1;
        }
        if (eOut !== null) {
          sumOut += eOut;
          countOut += 1;
        }
        if (eRead !== null) {
          sumCacheRead += eRead;
          countCacheRead += 1;
        }
        if (eCreate !== null) {
          sumCacheCreate += eCreate;
          countCacheCreate += 1;
        }
        if (eCost !== null) {
          sumCost += eCost;
          countCost += 1;
        }
      }

      const totalModelCount = modelKeys.length;
      // Backfill only missing top-level usage fields when every model entry provides that field.
      // Never add modelUsage onto an existing top-level field (avoids double-counting),
      // and never overwrite a present top-level field with null.
      if (inputTokens === null) {
        if (allEntriesValidRecords && countIn === totalModelCount) {
          inputTokens = sumIn;
        } else if (countIn > 0) {
          hasIncompleteTokenBackfill = true;
        }
      }
      if (outputTokens === null) {
        if (allEntriesValidRecords && countOut === totalModelCount) {
          outputTokens = sumOut;
        } else if (countOut > 0) {
          hasIncompleteTokenBackfill = true;
        }
      }
      if (cacheReadInputTokens === null) {
        if (allEntriesValidRecords && countCacheRead === totalModelCount) {
          cacheReadInputTokens = sumCacheRead;
        } else if (countCacheRead > 0) {
          hasIncompleteTokenBackfill = true;
        }
      }
      if (cacheCreationInputTokens === null) {
        if (allEntriesValidRecords && countCacheCreate === totalModelCount) {
          cacheCreationInputTokens = sumCacheCreate;
        } else if (countCacheCreate > 0) {
          hasIncompleteTokenBackfill = true;
        }
      }

      // Multi-model cost: only treat as complete when EVERY model entry reports a valid costUSD.
      if (allEntriesValidRecords && countCost === totalModelCount) {
        modelUsageCost = sumCost;
      } else if (totalModelCount > 1 && (countCost > 0 || !allEntriesValidRecords)) {
        hasIncompleteMultiModelCost = true;
      }
    }
  }

  const hasAnyToken =
    inputTokens !== null ||
    outputTokens !== null ||
    cacheReadInputTokens !== null ||
    cacheCreationInputTokens !== null;
  // Core token fields (inputTokens and outputTokens) must both be known (explicit 0 is valid;
  // missing null must never be coerced to 0 when computing totalTokens).
  const totalTokens =
    inputTokens !== null && outputTokens !== null && !hasIncompleteTokenBackfill
      ? inputTokens +
        outputTokens +
        (cacheReadInputTokens ?? 0) +
        (cacheCreationInputTokens ?? 0)
      : null;

  const topLevelCostUsd = readNonNegNumber(parsed["total_cost_usd"]);
  const cliReportedUsd = hasIncompleteMultiModelCost
    ? topLevelCostUsd
    : (topLevelCostUsd ?? modelUsageCost);
  const effectiveCompleteCost = hasIncompleteMultiModelCost
    ? null
    : (topLevelCostUsd ?? modelUsageCost);

  const reportedSource: UsageDataSource =
    executionMode === "fake_cli" ? "simulated_fake_cli" : "cli_reported";

  let totalUsd: number | null;
  let costSource: UsageDataSource;
  let costBasis: CostBasis;

  if (effectiveCompleteCost === null) {
    totalUsd = null;
    costSource = "unknown";
    costBasis = "unknown";
  } else if (executionMode === "fake_cli") {
    totalUsd = effectiveCompleteCost;
    costSource = "simulated_fake_cli";
    costBasis = "simulated";
  } else if (viaGateway) {
    // On third-party compatible gateways, CLI-reported USD is a local estimate rather than verified
    // actual gateway billing (and $0 with consumed tokens indicates unknown local pricing).
    // Keep totalUsd=null (unknown) while preserving cliReportedUsd and costBasis for transparency.
    totalUsd = null;
    costSource = "unknown";
    costBasis = effectiveCompleteCost > 0 ? "cli_estimated" : "unknown";
  } else {
    totalUsd = effectiveCompleteCost;
    costSource = "cli_reported";
    costBasis = "cli_reported";
  }

  return {
    usage: {
      cliLaunchCount,
      conversationTurns,
      apiRequestCount,
      inputTokens,
      outputTokens,
      cacheReadInputTokens,
      cacheCreationInputTokens,
      totalTokens,
      source: hasAnyToken ? reportedSource : "unknown",
    },
    cost: {
      totalUsd,
      currency: "USD",
      source: costSource,
      costBasis,
      ...(billingMode !== undefined ? { billingMode } : {}),
      cliReportedUsd,
      budgetCapUsd,
      // Compatible third-party gateways may not honor CLI-side USD limits strictly.
      hardCapEnforced: false,
    },
    returnedModel,
    conversationTurns,
    apiRequestCount,
  };
}

export function parseClaudeCodeJsonOutput(
  rawStdout: string,
  cliLaunchCount: number,
  budgetCapUsd: number | null,
  executionMode: "fake_cli" | "real_cli" = "real_cli",
  options?: {
    readonly viaGateway?: boolean;
    readonly billingMode?: BillingMode;
    readonly extraSecrets?: readonly string[];
  },
): ParsedClaudeJsonResult | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawStdout.trim());
  } catch {
    return null;
  }
  if (!isRecord(parsed)) {
    return null;
  }
  if (parsed["type"] !== "result") {
    return null;
  }
  const subtype = parsed["subtype"];
  const isError = parsed["is_error"];
  if (typeof subtype !== "string" || subtype.trim().length === 0 || typeof isError !== "boolean") {
    return null;
  }

  const extraSecrets = options?.extraSecrets;

  // Strict text response check: missing, non-string, empty, or whitespace-only is invalid.
  const rawResult = parsed["result"];
  let textResponse: string | null = null;
  let textResponseValid = false;
  if (typeof rawResult === "string") {
    const sanitized = redactText(rawResult, extraSecrets).trim();
    if (sanitized.length > 0) {
      textResponse = sanitized;
      textResponseValid = true;
    }
  }

  const errors: string[] = [];
  if (Array.isArray(parsed["errors"])) {
    for (const item of parsed["errors"]) {
      if (typeof item === "string" && item.trim().length > 0) {
        errors.push(redactText(item.trim(), extraSecrets));
      }
    }
  }

  const permissionDenials: string[] = [];
  if (Array.isArray(parsed["permission_denials"])) {
    for (const item of parsed["permission_denials"]) {
      if (typeof item === "string" && item.trim().length > 0) {
        permissionDenials.push(redactText(item.trim(), extraSecrets));
      } else if (isRecord(item) && typeof item["tool_name"] === "string") {
        const toolName = item["tool_name"].trim();
        const reason =
          typeof item["reason"] === "string" && item["reason"].trim().length > 0
            ? `: ${item["reason"].trim()}`
            : "";
        permissionDenials.push(redactText(`${toolName}${reason}`, extraSecrets));
      }
    }
  }

  const { usage, cost, returnedModel, conversationTurns, apiRequestCount } = extractUsageAndModel(
    parsed,
    cliLaunchCount,
    budgetCapUsd,
    executionMode,
    options?.viaGateway === true,
    options?.billingMode,
  );

  let upstreamAttestation: {
    readonly verifiedUpstreamModel: string;
    readonly requestId: string;
  } | null = null;
  const rawAttestation = parsed["upstream_attestation"];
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

  return {
    subtype: subtype.trim(),
    isError,
    textResponse,
    textResponseValid,
    errors,
    permissionDenials,
    conversationTurns,
    apiRequestCount,
    usage,
    cost,
    returnedModel,
    upstreamAttestation,
  };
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

    const rolePolicyCheck = validateRoleExecutionPolicy(profile);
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
        helpText.includes("json")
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
        message: "CLI does not advertise --input-format/--output-format json support.",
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
    const rolePolicyCheck = validateRoleExecutionPolicy(profile);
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

    const cliArgs: string[] = [
      ...resolution.prefixArgs,
      "--print",
      "--input-format",
      "text",
      "--output-format",
      "json",
      "--model",
      profile.model.requestedModel,
      "--permission-mode",
      profile.policy.permissionMode,
    ];
    if (canUseFlag("--permission-prompts")) {
      cliArgs.push("--permission-prompts", "none");
    }
    if (canUseFlag("--no-session-persistence")) {
      cliArgs.push("--no-session-persistence");
    }
    if (profile.connection.authType === "auth_token_env") {
      if (canUseFlag("--safe-mode")) {
        cliArgs.push("--safe-mode");
      }
    } else if (canUseFlag("--bare")) {
      cliArgs.push("--bare");
    }
    if (canUseFlag("--restricted")) {
      cliArgs.push("--restricted");
    }
    if (canUseFlag("--strict-mcp-config")) {
      cliArgs.push("--strict-mcp-config");
    }
    if (canUseFlag("--disable-slash-commands")) {
      cliArgs.push("--disable-slash-commands");
    }
    cliArgs.push(
      "--tools",
      profile.policy.allowedTools.join(","),
      "--allowed-tools",
      profile.policy.allowedTools.join(","),
    );
    if (profile.policy.disallowedTools.length > 0) {
      cliArgs.push("--disallowed-tools", profile.policy.disallowedTools.join(","));
    }
    if (profile.policy.maxBudgetUsd !== null) {
      cliArgs.push("--max-budget-usd", String(profile.policy.maxBudgetUsd));
    }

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
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
      ...(input.internalHooks?.confirmExitProbe !== undefined
        ? { confirmExitProbe: input.internalHooks.confirmExitProbe }
        : {}),
    };

    const processResult = await executeProcess(execOptions);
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
        permissionDenials: [],
        modelVerification: unverifiedModel,
        usage: unknownUsage,
        cost: unknownCost,
        errorMessage: "Claude Code CLI process exit could not be confirmed.",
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
        permissionDenials: [],
        modelVerification: unverifiedModel,
        usage: unknownUsage,
        cost: unknownCost,
        errorMessage: isMissing
          ? `Claude Code CLI executable was not found: ${profile.tool.executable} (${processResult.summary.spawnErrorCode}).`
          : `Failed to spawn Claude Code CLI ${profile.tool.executable}: ${processResult.summary.spawnErrorCode} (${redactText(processResult.stderr.trim(), runtimeSecrets)}).`,
      };
    }

    if (processResult.summary.timedOut) {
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
        permissionDenials: [],
        modelVerification: unverifiedModel,
        usage: unknownUsage,
        cost: unknownCost,
        errorMessage: `Claude Code CLI exceeded timeout of ${String(profile.policy.timeoutMs)}ms and process group termination was confirmed.`,
      };
    }

    if (processResult.summary.cancelled) {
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
        permissionDenials: [],
        modelVerification: unverifiedModel,
        usage: unknownUsage,
        cost: unknownCost,
        errorMessage:
          "Claude Code CLI was actively cancelled and process group termination was confirmed.",
      };
    }

    const parsedJson = parseClaudeCodeJsonOutput(
      processResult.stdout,
      cliLaunchCount,
      profile.policy.maxBudgetUsd,
      executionMode,
      { viaGateway: profile.connection.viaGateway, billingMode, extraSecrets: runtimeSecrets },
    );

    if (parsedJson !== null && parsedJson.permissionDenials.length > 0) {
      const modelVerification = evaluateModelVerification(
        profile,
        parsedJson.returnedModel,
        parsedJson.upstreamAttestation,
        executionMode,
      );
      return {
        adapterName: "claude_code_cli",
        executionMode,
        source: "claude_code_cli",
        isAi,
        cliVersion,
        processResult,
        outcome: "permission_denied",
        textResponse: parsedJson.textResponse,
        textResponseSucceeded: false,
        actorClaim: null,
        permissionDenials: parsedJson.permissionDenials,
        modelVerification,
        usage: parsedJson.usage,
        cost: parsedJson.cost,
        errorMessage: `Claude Code CLI reported tool permission denials: ${parsedJson.permissionDenials.join("; ")}`,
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
        parsedJson !== null && parsedJson.errors.length > 0
          ? parsedJson.errors.join("; ")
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
        permissionDenials: parsedJson?.permissionDenials ?? [],
        modelVerification,
        usage: parsedJson?.usage ?? unknownUsage,
        cost: parsedJson?.cost ?? unknownCost,
        errorMessage: `Claude Code CLI exited with non-zero status (exitCode=${String(processResult.summary.exitCode)}, signal=${String(processResult.summary.signal)}): ${detail}`,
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
        permissionDenials: [],
        modelVerification: unverifiedModel,
        usage: unknownUsage,
        cost: unknownCost,
        errorMessage:
          "Claude Code CLI exited 0 but emitted corrupted or schema-invalid JSON output.",
      };
    }

    const modelVerification = evaluateModelVerification(
      profile,
      parsedJson.returnedModel,
      parsedJson.upstreamAttestation,
      executionMode,
    );

    if (parsedJson.isError || parsedJson.subtype !== "success") {
      const detail =
        parsedJson.errors.length > 0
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
        permissionDenials: parsedJson.permissionDenials,
        modelVerification,
        usage: parsedJson.usage,
        cost: parsedJson.cost,
        errorMessage: `Claude Code CLI reported error result (subtype=${parsedJson.subtype}): ${detail}`,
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
      errorMessage: null,
    };
  }
}
