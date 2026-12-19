import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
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
  type CliRetryDiagnosticsSummary,
  type CostBasis,
  type CostSummary,
  type ExecutionDiagnosticsSummary,
  type ExecutionMode,
  type LaunchSummary,
  type ModelVerificationSummary,
  type StructuredApiErrorSummary,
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
  readonly apiError: StructuredApiErrorSummary | null;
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

export interface ClaudeParseOptions {
  readonly viaGateway?: boolean;
  readonly billingMode?: BillingMode;
  readonly extraSecrets?: readonly string[];
}

export interface ClaudeStreamParserOptions {
  readonly extraSecrets?: readonly string[];
  /**
   * Maximum number of recent unique tool_use IDs kept in the FIFO sliding
   * deduplication window (defaults to MAX_TRACKED_TOOL_USE_IDS).
   * When the window reaches capacity, the oldest tracked ID is evicted before
   * inserting a new ID: memory stays strictly bounded, recent duplicate
   * stream_event/assistant tool_use events remain deduplicated, and
   * toolCallCount continues counting subsequent tool calls.
   */
  readonly maxTrackedToolUseIds?: number;
  readonly maxTrackedPermissionDenials?: number;
}

export interface ClaudeStreamJsonSnapshot {
  readonly eventCount: number;
  readonly malformedEventCount: number;
  readonly lastEventType: string | null;
  readonly hasCliInitEvent: boolean;
  readonly hasModelResponseEvent: boolean;
  readonly firstCliInitMs: number | null;
  readonly firstModelResponseMs: number | null;
  readonly toolCallCount: number;
  readonly toolNames: readonly string[];
  readonly hasFinalResultEvent: boolean;
  readonly hasIncompleteTrailingFragment: boolean;
  readonly validResultEventCount: number;
  readonly invalidResultEventCount: number;
  readonly hasDuplicateResultEvent: boolean;
  readonly hasConflictingTerminalResult: boolean;
  readonly hasErrorResultEvent: boolean;
  readonly hasPostResultAnomaly: boolean;
  readonly streamIntegrityViolations: readonly string[];
  readonly permissionDenials: readonly string[];
  readonly trackedToolUseIdCount: number;
  readonly toolUseIdDedupEvictions: number;
  readonly cliInternalRetryCount: number;
  readonly cliInternalMaxRetries: number | null;
  readonly cliInternalPlannedDelayMs: number;
  readonly lastRetryErrorStatus: number | null;
  readonly lastRetryError: string | null;
  readonly latestApiError: StructuredApiErrorSummary | null;
}

export interface ClaudeStreamJsonParser {
  pushChunk(chunk: Buffer | string, elapsedMs?: number): void;
  finish(elapsedMs?: number): void;
  getSnapshot(): ClaudeStreamJsonSnapshot;
  getFinalResult(
    cliLaunchCount: number,
    budgetCapUsd: number | null,
    executionMode?: "fake_cli" | "real_cli",
    options?: ClaudeParseOptions,
  ): ParsedClaudeJsonResult | null;
}

const MAX_STREAM_LINE_CHARS = 4 * 1024 * 1024;
const MAX_TRACKED_TOOL_NAMES = 50;
export const MAX_TRACKED_TOOL_USE_IDS = 2048;
const MAX_TOOL_USE_ID_CHARS = 128;
const MAX_TOOL_NAME_CHARS = 128;
const MAX_EVENT_TYPE_CHARS = 128;
export const MAX_TRACKED_PERMISSION_DENIALS = 100;
const MAX_PERMISSION_DENIAL_CHARS = 512;
const MAX_API_ERROR_MESSAGE_CHARS = 512;
const MAX_API_ERROR_TOKEN_CHARS = 128;

function readHttpStatus(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599) {
    return value;
  }
  if (typeof value === "string" && /^\d{3}$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    if (parsed >= 100 && parsed <= 599) {
      return parsed;
    }
  }
  return null;
}

function normalizeAndRedactBounded(
  value: unknown,
  maxChars: number,
  extraSecrets?: readonly string[],
): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const sanitized = redactText(value.trim(), extraSecrets).trim();
  if (sanitized.length === 0) {
    return null;
  }
  return sanitized.length > maxChars
    ? `${sanitized.slice(0, maxChars)}...[truncated]`
    : sanitized;
}

function enrichTerminalApiError(
  terminal: StructuredApiErrorSummary | null,
  attempt: StructuredApiErrorSummary | null,
): StructuredApiErrorSummary | null {
  // Claude may emit the code only on the assistant event preceding the result.
  if (
    terminal === null || attempt === null || terminal.errorCode !== null ||
    terminal.httpStatus === null || terminal.httpStatus !== attempt.httpStatus ||
    terminal.errorType === null || terminal.errorType !== attempt.errorType
  ) {
    return terminal;
  }
  return { ...terminal, errorCode: attempt.errorCode };
}

function formatStructuredApiErrorSummary(apiError: StructuredApiErrorSummary): string {
  const meta: string[] = [];
  if (apiError.httpStatus !== null) {
    meta.push(`status=${String(apiError.httpStatus)}`);
  }
  if (apiError.errorType !== null) {
    meta.push(`type=${apiError.errorType}`);
  }
  if (apiError.errorCode !== null) {
    meta.push(`code=${apiError.errorCode}`);
  }
  if (apiError.terminalReason !== null) {
    meta.push(`terminalReason=${apiError.terminalReason}`);
  }
  return meta.length > 0
    ? `API Error (${meta.join(", ")}): ${apiError.message}`
    : apiError.message;
}

function synthesizeApiErrorMessage(
  prefix: string,
  httpStatus: number | null,
  errorType: string | null,
  errorCode: string | null,
  terminalReason: string | null,
): string {
  const parts: string[] = [];
  if (httpStatus !== null) {
    parts.push(`HTTP ${String(httpStatus)}`);
  }
  if (errorType !== null) {
    parts.push(errorType);
  }
  if (errorCode !== null && errorCode !== errorType) {
    parts.push(errorCode);
  }
  if (terminalReason !== null) {
    parts.push(`terminal_reason=${terminalReason}`);
  }
  return parts.length > 0 ? `${prefix} (${parts.join(", ")})` : prefix;
}

function hasTerminalApiFailure(record: Record<string, unknown>): boolean {
  const nested = isRecord(record["error"]) ? record["error"] : null;
  const status = readHttpStatus(record["api_error_status"]) ??
    readHttpStatus(record["error_status"]) ?? readHttpStatus(nested?.["status"]);
  return (
    (status !== null && status >= 400) ||
    (typeof record["terminal_reason"] === "string" &&
      record["terminal_reason"].trim().toLowerCase() === "api_error") ||
    (typeof record["api_error_type"] === "string" && record["api_error_type"].trim().length > 0)
  );
}

function extractStructuredApiErrorFromResultRecord(
  record: Record<string, unknown>,
  extraSecrets?: readonly string[],
): StructuredApiErrorSummary | null {
  const subtype = typeof record["subtype"] === "string" ? record["subtype"].trim() : "";
  const isError = record["is_error"] === true;
  if (subtype === "error_max_budget_usd" ||
      (!isError && subtype === "success" && !hasTerminalApiFailure(record))) {
    return null;
  }
  const rawErrorObj = isRecord(record["error"]) ? record["error"] : null;
  const httpStatus =
    readHttpStatus(record["api_error_status"]) ??
    readHttpStatus(record["error_status"]) ??
    (rawErrorObj !== null ? readHttpStatus(rawErrorObj["status"]) : null);
  const errorType =
    normalizeAndRedactBounded(record["api_error_type"], MAX_API_ERROR_TOKEN_CHARS, extraSecrets) ??
    (rawErrorObj !== null
      ? normalizeAndRedactBounded(rawErrorObj["type"], MAX_API_ERROR_TOKEN_CHARS, extraSecrets)
      : null);
  const errorCode =
    (typeof record["error"] === "string"
      ? normalizeAndRedactBounded(record["error"], MAX_API_ERROR_TOKEN_CHARS, extraSecrets)
      : null) ??
    normalizeAndRedactBounded(record["error_code"], MAX_API_ERROR_TOKEN_CHARS, extraSecrets) ??
    (rawErrorObj !== null
      ? normalizeAndRedactBounded(rawErrorObj["code"], MAX_API_ERROR_TOKEN_CHARS, extraSecrets)
      : null);
  const terminalReason = normalizeAndRedactBounded(
    record["terminal_reason"],
    MAX_API_ERROR_TOKEN_CHARS,
    extraSecrets,
  );
  const hasPermissionDenials =
    Array.isArray(record["permission_denials"]) && record["permission_denials"].length > 0;
  if (
    hasPermissionDenials &&
    httpStatus === null &&
    errorType === null &&
    errorCode === null &&
    terminalReason !== "api_error"
  ) {
    return null;
  }

  const errors: string[] = [];
  if (Array.isArray(record["errors"])) {
    for (const item of record["errors"]) {
      const clean = normalizeAndRedactBounded(item, MAX_API_ERROR_MESSAGE_CHARS, extraSecrets);
      if (clean !== null) {
        errors.push(clean);
      }
    }
  }
  const resultMsg = normalizeAndRedactBounded(
    record["result"],
    MAX_API_ERROR_MESSAGE_CHARS,
    extraSecrets,
  );
  const nestedMsg =
    rawErrorObj !== null
      ? normalizeAndRedactBounded(rawErrorObj["message"], MAX_API_ERROR_MESSAGE_CHARS, extraSecrets)
      : null;

  let message: string | null = null;
  if (errors.length > 0) {
    message = clampBoundedString(errors.join("; "), MAX_API_ERROR_MESSAGE_CHARS);
  } else if (resultMsg !== null) {
    message = resultMsg;
  } else if (nestedMsg !== null) {
    message = nestedMsg;
  } else if (
    httpStatus !== null ||
    errorType !== null ||
    errorCode !== null ||
    terminalReason !== null
  ) {
    message = synthesizeApiErrorMessage(
      "CLI reported API error",
      httpStatus,
      errorType,
      errorCode,
      terminalReason,
    );
  }
  if (message === null) {
    return null;
  }
  return {
    httpStatus,
    errorType,
    errorCode,
    terminalReason,
    message,
    source: "result",
  };
}

function extractStructuredApiErrorFromAssistantRecord(
  record: Record<string, unknown>,
  extraSecrets?: readonly string[],
): StructuredApiErrorSummary | null {
  const msg = isRecord(record["message"]) ? record["message"] : null;
  const rawErrorObj = isRecord(record["error"])
    ? record["error"]
    : msg !== null && isRecord(msg["error"])
      ? msg["error"]
      : null;
  const httpStatus =
    readHttpStatus(record["api_error_status"]) ??
    readHttpStatus(record["error_status"]) ??
    (msg !== null
      ? (readHttpStatus(msg["api_error_status"]) ?? readHttpStatus(msg["error_status"]))
      : null) ??
    (rawErrorObj !== null ? readHttpStatus(rawErrorObj["status"]) : null);
  const errorType =
    normalizeAndRedactBounded(record["api_error_type"], MAX_API_ERROR_TOKEN_CHARS, extraSecrets) ??
    (msg !== null
      ? normalizeAndRedactBounded(msg["api_error_type"], MAX_API_ERROR_TOKEN_CHARS, extraSecrets)
      : null) ??
    (rawErrorObj !== null
      ? normalizeAndRedactBounded(rawErrorObj["type"], MAX_API_ERROR_TOKEN_CHARS, extraSecrets)
      : null);
  const errorCode =
    (typeof record["error"] === "string"
      ? normalizeAndRedactBounded(record["error"], MAX_API_ERROR_TOKEN_CHARS, extraSecrets)
      : null) ??
    (msg !== null && typeof msg["error"] === "string"
      ? normalizeAndRedactBounded(msg["error"], MAX_API_ERROR_TOKEN_CHARS, extraSecrets)
      : null) ??
    (rawErrorObj !== null
      ? normalizeAndRedactBounded(rawErrorObj["code"], MAX_API_ERROR_TOKEN_CHARS, extraSecrets)
      : null);
  const terminalReason = normalizeAndRedactBounded(
    record["terminal_reason"],
    MAX_API_ERROR_TOKEN_CHARS,
    extraSecrets,
  );
  const content =
    msg !== null && Array.isArray(msg["content"])
      ? msg["content"]
      : Array.isArray(record["content"])
        ? record["content"]
        : [];
  const textParts: string[] = [];
  for (const block of content) {
    if (isRecord(block) && block["type"] === "text" && typeof block["text"] === "string") {
      const clean = normalizeAndRedactBounded(block["text"], MAX_API_ERROR_MESSAGE_CHARS, extraSecrets);
      if (clean !== null) {
        textParts.push(clean);
      }
    }
  }
  const nestedMsg =
    rawErrorObj !== null
      ? normalizeAndRedactBounded(rawErrorObj["message"], MAX_API_ERROR_MESSAGE_CHARS, extraSecrets)
      : null;
  const message =
    textParts.length > 0
      ? clampBoundedString(textParts.join(" "), MAX_API_ERROR_MESSAGE_CHARS)
      : nestedMsg ??
        synthesizeApiErrorMessage(
          "Assistant API error",
          httpStatus,
          errorType,
          errorCode,
          terminalReason,
        );
  return {
    httpStatus,
    errorType,
    errorCode,
    terminalReason,
    message,
    source: "assistant",
  };
}

function extractStructuredApiErrorFromStreamEventRecord(
  record: Record<string, unknown>,
  extraSecrets?: readonly string[],
): StructuredApiErrorSummary | null {
  const inner = isRecord(record["event"]) ? record["event"] : null;
  const innerMsg = inner !== null && isRecord(inner["message"]) ? inner["message"] : null;
  const errObj = isRecord(inner?.["error"])
    ? inner["error"]
    : isRecord(innerMsg?.["error"])
      ? innerMsg["error"]
      : isRecord(record["error"])
        ? record["error"]
        : null;
  const httpStatus =
    readHttpStatus(record["api_error_status"]) ??
    readHttpStatus(record["error_status"]) ??
    (inner !== null ? readHttpStatus(inner["status"]) : null) ??
    (errObj !== null ? readHttpStatus(errObj["status"]) : null);
  const errorType =
    normalizeAndRedactBounded(record["api_error_type"], MAX_API_ERROR_TOKEN_CHARS, extraSecrets) ??
    (errObj !== null
      ? normalizeAndRedactBounded(errObj["type"], MAX_API_ERROR_TOKEN_CHARS, extraSecrets)
      : null);
  const errorCode =
    (typeof record["error"] === "string"
      ? normalizeAndRedactBounded(record["error"], MAX_API_ERROR_TOKEN_CHARS, extraSecrets)
      : null) ??
    (typeof inner?.["error"] === "string"
      ? normalizeAndRedactBounded(inner["error"], MAX_API_ERROR_TOKEN_CHARS, extraSecrets)
      : null) ??
    (errObj !== null
      ? normalizeAndRedactBounded(errObj["code"], MAX_API_ERROR_TOKEN_CHARS, extraSecrets)
      : null);
  const message =
    (errObj !== null
      ? normalizeAndRedactBounded(errObj["message"], MAX_API_ERROR_MESSAGE_CHARS, extraSecrets)
      : null) ??
    normalizeAndRedactBounded(record["message"], MAX_API_ERROR_MESSAGE_CHARS, extraSecrets) ??
    synthesizeApiErrorMessage("Stream API error", httpStatus, errorType, errorCode, null);
  return {
    httpStatus,
    errorType,
    errorCode,
    terminalReason: null,
    message,
    source: "stream_event",
  };
}

function extractStructuredApiErrorFromRetryRecord(
  record: Record<string, unknown>,
  extraSecrets?: readonly string[],
): StructuredApiErrorSummary | null {
  const errObj = isRecord(record["error"]) ? record["error"] : null;
  const httpStatus =
    readHttpStatus(record["error_status"]) ??
    readHttpStatus(record["api_error_status"]) ??
    readHttpStatus(record["status"]) ??
    (errObj !== null ? readHttpStatus(errObj["status"]) : null);
  const errorType =
    normalizeAndRedactBounded(record["api_error_type"], MAX_API_ERROR_TOKEN_CHARS, extraSecrets) ??
    (errObj !== null
      ? normalizeAndRedactBounded(errObj["type"], MAX_API_ERROR_TOKEN_CHARS, extraSecrets)
      : null);
  const errorCode =
    (typeof record["error"] === "string"
      ? normalizeAndRedactBounded(record["error"], MAX_API_ERROR_TOKEN_CHARS, extraSecrets)
      : null) ??
    (errObj !== null
      ? normalizeAndRedactBounded(errObj["code"], MAX_API_ERROR_TOKEN_CHARS, extraSecrets)
      : null);
  const rawMsg =
    normalizeAndRedactBounded(record["message"], MAX_API_ERROR_MESSAGE_CHARS, extraSecrets) ??
    (errObj !== null
      ? normalizeAndRedactBounded(errObj["message"], MAX_API_ERROR_MESSAGE_CHARS, extraSecrets)
      : null);
  if (httpStatus === null && errorType === null && errorCode === null && rawMsg === null) {
    return null;
  }
  const message =
    rawMsg ??
    synthesizeApiErrorMessage("CLI API retry failed", httpStatus, errorType, errorCode, null);
  return {
    httpStatus,
    errorType,
    errorCode,
    terminalReason: null,
    message,
    source: "api_retry",
  };
}

const VALID_STREAM_MODEL_EVENT_TYPES = new Set<string>([
  "message_start",
  "content_block_start",
  "content_block_delta",
  "content_block_stop",
  "message_delta",
  "message_stop",
]);

function clampBoundedString(raw: string, maxChars: number): string {
  const trimmed = raw.trim();
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  return `${trimmed.slice(0, maxChars)}...[truncated]`;
}

function normalizeToolUseDedupKey(rawId: string): string {
  const trimmed = rawId.trim();
  if (trimmed.length <= MAX_TOOL_USE_ID_CHARS) {
    return trimmed;
  }
  return `sha256:${createHash("sha256").update(trimmed, "utf8").digest("hex")}`;
}

function normalizeAndRedactDenial(
  raw: string,
  extraSecrets?: readonly string[],
): string | null {
  const sanitized = redactText(raw.trim(), extraSecrets).trim();
  if (sanitized.length === 0) {
    return null;
  }
  return sanitized.length > MAX_PERMISSION_DENIAL_CHARS
    ? `${sanitized.slice(0, MAX_PERMISSION_DENIAL_CHARS)}...[truncated]`
    : sanitized;
}

function extractPermissionDenialsFromArray(
  rawList: unknown,
  extraSecrets?: readonly string[],
): string[] {
  if (!Array.isArray(rawList)) {
    return [];
  }
  const extracted: string[] = [];
  for (const item of rawList) {
    if (typeof item === "string") {
      const clean = normalizeAndRedactDenial(item, extraSecrets);
      if (clean !== null) {
        extracted.push(clean);
      }
    } else if (isRecord(item)) {
      const rawTool =
        typeof item["tool_name"] === "string"
          ? item["tool_name"]
          : typeof item["toolName"] === "string"
            ? item["toolName"]
            : typeof item["tool"] === "string"
              ? item["tool"]
              : "";
      const rawReason =
        typeof item["reason"] === "string"
          ? item["reason"]
          : typeof item["message"] === "string"
            ? item["message"]
            : typeof item["error"] === "string"
              ? item["error"]
              : "";
      const toolName = rawTool.trim();
      const reason = rawReason.trim();
      const combined =
        toolName.length > 0 && reason.length > 0
          ? `${toolName}: ${reason}`
          : toolName.length > 0
            ? toolName
            : reason;
      if (combined.length > 0) {
        const clean = normalizeAndRedactDenial(combined, extraSecrets);
        if (clean !== null) {
          extracted.push(clean);
        }
      }
    }
  }
  return extracted;
}

function extractSystemPermissionDenials(
  record: Record<string, unknown>,
  extraSecrets?: readonly string[],
): string[] {
  const extracted = extractPermissionDenialsFromArray(record["permission_denials"], extraSecrets);
  const rawTool =
    typeof record["tool_name"] === "string"
      ? record["tool_name"]
      : typeof record["toolName"] === "string"
        ? record["toolName"]
        : typeof record["tool"] === "string"
          ? record["tool"]
          : "";
  const rawReason =
    typeof record["reason"] === "string"
      ? record["reason"]
      : typeof record["message"] === "string"
        ? record["message"]
        : typeof record["error"] === "string"
          ? record["error"]
          : typeof record["description"] === "string"
            ? record["description"]
            : "";
  const toolName = rawTool.trim();
  const reason = rawReason.trim();
  const combined =
    toolName.length > 0 && reason.length > 0
      ? `${toolName}: ${reason}`
      : toolName.length > 0
        ? toolName
        : reason;
  if (combined.length > 0) {
    const clean = normalizeAndRedactDenial(combined, extraSecrets);
    if (clean !== null) {
      extracted.push(clean);
    }
  }
  if (extracted.length === 0) {
    extracted.push("system:permission_denied");
  }
  return extracted;
}

function mergeDeduplicatedPermissionDenials(
  lists: readonly (readonly string[])[],
  extraSecrets?: readonly string[],
  maxItems: number = MAX_TRACKED_PERMISSION_DENIALS,
): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  const boundedMax = Number.isInteger(maxItems) && maxItems > 0 ? maxItems : MAX_TRACKED_PERMISSION_DENIALS;
  for (const list of lists) {
    for (const entry of list) {
      const clean = normalizeAndRedactDenial(entry, extraSecrets);
      if (clean === null || seen.has(clean)) {
        continue;
      }
      if (merged.length >= boundedMax) {
        return merged;
      }
      seen.add(clean);
      merged.push(clean);
    }
  }
  return merged;
}

function parseClaudeResultRecord(
  parsed: Record<string, unknown>,
  cliLaunchCount: number,
  budgetCapUsd: number | null,
  executionMode: "fake_cli" | "real_cli" = "real_cli",
  options?: ClaudeParseOptions,
): ParsedClaudeJsonResult | null {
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

  const permissionDenials = mergeDeduplicatedPermissionDenials(
    [extractPermissionDenialsFromArray(parsed["permission_denials"], extraSecrets)],
    extraSecrets,
  );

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

  const apiError = extractStructuredApiErrorFromResultRecord(parsed, extraSecrets);

  return {
    subtype: subtype.trim(),
    isError: isError || hasTerminalApiFailure(parsed),
    textResponse,
    textResponseValid,
    errors,
    apiError,
    permissionDenials,
    conversationTurns,
    apiRequestCount,
    usage,
    cost,
    returnedModel,
    upstreamAttestation,
  };
}

function isValidClaudeResultHeader(record: Record<string, unknown>): boolean {
  return (
    record["type"] === "result" &&
    typeof record["subtype"] === "string" &&
    record["subtype"].trim().length > 0 &&
    typeof record["is_error"] === "boolean"
  );
}

function hasStructuredResultErrorMetadata(record: Record<string, unknown>): boolean {
  if (
    readHttpStatus(record["api_error_status"]) !== null ||
    readHttpStatus(record["error_status"]) !== null
  ) {
    return true;
  }
  if (typeof record["api_error_type"] === "string" && record["api_error_type"].trim().length > 0) {
    return true;
  }
  if (typeof record["terminal_reason"] === "string") {
    const tr = record["terminal_reason"].trim().toLowerCase();
    if (tr.length > 0 && tr !== "completed" && tr !== "end_turn") {
      return true;
    }
  }
  if (hasTruthyErrorField(record["error"])) {
    return true;
  }
  if (
    Array.isArray(record["errors"]) &&
    record["errors"].some((item) => typeof item === "string" && item.trim().length > 0)
  ) {
    return true;
  }
  return false;
}

function isContradictoryResultRecord(
  record: Record<string, unknown>,
  hasPriorApiErrorContext: boolean,
): boolean {
  const subtype = typeof record["subtype"] === "string" ? record["subtype"].trim() : "";
  const isError = record["is_error"] === true;
  if (!isError && (subtype !== "success" || hasTerminalApiFailure(record))) {
    return true;
  }
  if (isError && subtype === "success") {
    // Real Claude Code CLI 2.1.x emits subtype="success" with is_error=true on terminal API errors
    // (with terminal_reason/api_error_status/api_error_type/errors or prior API error/retry events).
    // Bare subtype="success" + is_error=true without any error metadata or error context remains contradictory.
    return !hasStructuredResultErrorMetadata(record) && !hasPriorApiErrorContext;
  }
  return false;
}

function readPositiveTokenMetric(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function hasPositiveUsageObject(rawUsage: unknown): boolean {
  if (!isRecord(rawUsage)) {
    return false;
  }
  const tokenFields = [
    "input_tokens",
    "output_tokens",
    "cache_read_input_tokens",
    "cache_creation_input_tokens",
    "total_tokens",
    "inputTokens",
    "outputTokens",
    "cacheReadInputTokens",
    "cacheCreationInputTokens",
    "totalTokens",
  ] as const;
  for (const key of tokenFields) {
    if (readPositiveTokenMetric(rawUsage[key])) {
      return true;
    }
  }
  return false;
}

function hasPositiveResultModelUsage(record: Record<string, unknown>): boolean {
  if (hasPositiveUsageObject(record["usage"])) {
    return true;
  }
  const rawModelUsage = record["modelUsage"];
  if (isRecord(rawModelUsage)) {
    for (const entry of Object.values(rawModelUsage)) {
      if (hasPositiveUsageObject(entry)) {
        return true;
      }
    }
  }
  return false;
}

function hasTruthyErrorField(value: unknown): boolean {
  if (value === undefined || value === null || value === false) {
    return false;
  }
  if (typeof value === "string") {
    return value.trim().length > 0;
  }
  return true;
}

function isAssistantErrorEvent(record: Record<string, unknown>): boolean {
  if (
    record["is_error"] === true ||
    record["is_api_error_message"] === true ||
    hasTruthyErrorField(record["error"]) ||
    hasTruthyErrorField(record["api_error_type"]) ||
    readHttpStatus(record["api_error_status"]) !== null
  ) {
    return true;
  }
  const msg = isRecord(record["message"]) ? record["message"] : null;
  if (
    msg !== null &&
    (msg["is_error"] === true ||
      msg["is_api_error_message"] === true ||
      hasTruthyErrorField(msg["error"]) ||
      hasTruthyErrorField(msg["api_error_type"]) ||
      readHttpStatus(msg["api_error_status"]) !== null)
  ) {
    return true;
  }
  return false;
}

function hasValidAssistantModelContent(record: Record<string, unknown>): boolean {
  const msg = isRecord(record["message"]) ? record["message"] : null;
  if (msg !== null && hasPositiveUsageObject(msg["usage"])) {
    return true;
  }
  const content =
    msg !== null && Array.isArray(msg["content"])
      ? msg["content"]
      : Array.isArray(record["content"])
        ? record["content"]
        : [];
  for (const block of content) {
    if (!isRecord(block)) {
      continue;
    }
    const blockType = typeof block["type"] === "string" ? block["type"].trim() : "";
    if (
      blockType === "text" &&
      typeof block["text"] === "string" &&
      block["text"].trim().length > 0
    ) {
      return true;
    }
    if (
      blockType === "thinking" &&
      ((typeof block["thinking"] === "string" && block["thinking"].trim().length > 0) ||
        (typeof block["text"] === "string" && block["text"].trim().length > 0))
    ) {
      return true;
    }
    if (blockType === "redacted_thinking") {
      return true;
    }
    if (
      (blockType === "tool_use" || blockType === "server_tool_use") &&
      typeof block["name"] === "string" &&
      block["name"].trim().length > 0
    ) {
      return true;
    }
  }
  return false;
}

function isStreamEventError(record: Record<string, unknown>, rawSubtype: string): boolean {
  if (
    rawSubtype === "error" ||
    record["is_error"] === true ||
    hasTruthyErrorField(record["error"])
  ) {
    return true;
  }
  const inner = isRecord(record["event"]) ? record["event"] : null;
  if (inner !== null) {
    const innerType = typeof inner["type"] === "string" ? inner["type"].trim() : "";
    if (innerType === "error" || hasTruthyErrorField(inner["error"])) {
      return true;
    }
    if (
      innerType === "message_start" &&
      isRecord(inner["message"]) &&
      hasTruthyErrorField(inner["message"]["error"])
    ) {
      return true;
    }
  }
  return false;
}

function isValidStreamModelEvent(record: Record<string, unknown>, rawSubtype: string): boolean {
  if (isStreamEventError(record, rawSubtype)) {
    return false;
  }
  const inner = isRecord(record["event"]) ? record["event"] : null;
  if (inner === null) {
    return false;
  }
  const innerType = typeof inner["type"] === "string" ? inner["type"].trim() : "";
  return VALID_STREAM_MODEL_EVENT_TYPES.has(innerType);
}

function isResultModelResponseConfirmed(record: Record<string, unknown>): boolean {
  if (hasTerminalApiFailure(record)) {
    return false;
  }
  if (hasPositiveResultModelUsage(record)) {
    return true;
  }
  const subtype = typeof record["subtype"] === "string" ? record["subtype"].trim() : "";
  if (
    record["is_error"] === false &&
    subtype === "success" &&
    typeof record["result"] === "string" &&
    record["result"].trim().length > 0
  ) {
    return true;
  }
  return false;
}

function parseSingleClaudeJsonObject(
  rawStdout: string,
  cliLaunchCount: number,
  budgetCapUsd: number | null,
  executionMode: "fake_cli" | "real_cli" = "real_cli",
  options?: ClaudeParseOptions,
): { readonly parsed: ParsedClaudeJsonResult; readonly rawRecord: Record<string, unknown> } | null {
  const trimmed = rawStdout.trim();
  if (trimmed.length === 0) {
    return null;
  }
  try {
    const singleParsed: unknown = JSON.parse(trimmed);
    if (!isRecord(singleParsed)) {
      return null;
    }
    const parsed = parseClaudeResultRecord(
      singleParsed,
      cliLaunchCount,
      budgetCapUsd,
      executionMode,
      options,
    );
    if (parsed === null) {
      return null;
    }
    return { parsed, rawRecord: singleParsed };
  } catch {
    return null;
  }
}

export function createClaudeStreamJsonParser(
  parserOptions?: ClaudeStreamParserOptions,
): ClaudeStreamJsonParser {
  const decoder = new StringDecoder("utf8");
  const extraSecrets = parserOptions?.extraSecrets;
  const maxTrackedToolUseIds =
    parserOptions?.maxTrackedToolUseIds !== undefined &&
    Number.isInteger(parserOptions.maxTrackedToolUseIds) &&
    parserOptions.maxTrackedToolUseIds > 0
      ? parserOptions.maxTrackedToolUseIds
      : MAX_TRACKED_TOOL_USE_IDS;
  const maxTrackedPermissionDenials =
    parserOptions?.maxTrackedPermissionDenials !== undefined &&
    Number.isInteger(parserOptions.maxTrackedPermissionDenials) &&
    parserOptions.maxTrackedPermissionDenials > 0
      ? parserOptions.maxTrackedPermissionDenials
      : MAX_TRACKED_PERMISSION_DENIALS;

  let pendingLine = "";
  let discardingOversizedLine = false;
  let eventCount = 0;
  let malformedEventCount = 0;
  let lastEventType: string | null = null;
  let hasCliInitEvent = false;
  let firstCliInitMs: number | null = null;
  let hasModelResponseEvent = false;
  let firstModelResponseMs: number | null = null;
  let toolCallCount = 0;
  const toolNameSet = new Set<string>();
  const seenToolUseIds = new Set<string>();
  let toolUseIdDedupEvictions = 0;
  const permissionDenialSet = new Set<string>();
  const permissionDenials: string[] = [];

  let validResultEventCount = 0;
  let invalidResultEventCount = 0;
  let hasSuccessResultEvent = false;
  let hasErrorResultEvent = false;
  let hasConflictingTerminalResult = false;
  let firstResultSubtype: string | null = null;
  let firstResultIsError: boolean | null = null;
  let hasSeenAnyResultLine = false;
  let hasPostResultAnomaly = false;
  let latestValidResultRecord: Record<string, unknown> | null = null;
  let latestErrorResultRecord: Record<string, unknown> | null = null;
  let hasIncompleteTrailingFragment = false;
  let cliInternalRetryCount = 0;
  let cliInternalMaxRetries: number | null = null;
  let cliInternalPlannedDelayMs = 0;
  let lastRetryErrorStatus: number | null = null;
  let lastRetryError: string | null = null;
  let latestResultApiError: StructuredApiErrorSummary | null = null;
  let attemptApiError: StructuredApiErrorSummary | null = null;
  let latestRetryApiError: StructuredApiErrorSummary | null = null;
  let finished = false;

  const resolveLatestStreamApiError = (): StructuredApiErrorSummary | null => {
    if (hasSeenAnyResultLine) {
      return latestResultApiError;
    }
    return attemptApiError ?? latestRetryApiError;
  };

  const recordPermissionDenials = (entries: readonly string[]): void => {
    for (const entry of entries) {
      const clean = normalizeAndRedactDenial(entry, extraSecrets);
      if (clean === null || permissionDenialSet.has(clean)) {
        continue;
      }
      if (permissionDenials.length >= maxTrackedPermissionDenials) {
        return;
      }
      permissionDenialSet.add(clean);
      permissionDenials.push(clean);
    }
  };

  const recordToolUse = (rawName: string, rawId: string | null): void => {
    const cleanId = rawId !== null && rawId.trim().length > 0 ? normalizeToolUseDedupKey(rawId) : null;
    if (cleanId !== null) {
      if (seenToolUseIds.has(cleanId)) {
        return;
      }
      if (seenToolUseIds.size >= maxTrackedToolUseIds) {
        const oldest = seenToolUseIds.values().next().value;
        if (oldest !== undefined) {
          seenToolUseIds.delete(oldest);
          toolUseIdDedupEvictions += 1;
        }
      }
      seenToolUseIds.add(cleanId);
    }
    toolCallCount += 1;
    const cleanName = clampBoundedString(rawName, MAX_TOOL_NAME_CHARS);
    if (cleanName.length > 0 && toolNameSet.size < MAX_TRACKED_TOOL_NAMES) {
      toolNameSet.add(cleanName);
    }
  };

  const processLine = (rawLine: string, elapsedMs: number, isTrailingFragment: boolean): void => {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      malformedEventCount += 1;
      if (isTrailingFragment) {
        hasIncompleteTrailingFragment = true;
      }
      if (hasSeenAnyResultLine) {
        hasPostResultAnomaly = true;
      }
      return;
    }
    if (!isRecord(parsed)) {
      malformedEventCount += 1;
      if (isTrailingFragment) {
        hasIncompleteTrailingFragment = true;
      }
      if (hasSeenAnyResultLine) {
        hasPostResultAnomaly = true;
      }
      return;
    }

    eventCount += 1;
    const rawType = typeof parsed["type"] === "string" ? parsed["type"].trim() : "";
    const rawSubtype = typeof parsed["subtype"] === "string" ? parsed["subtype"].trim() : "";
    const computedEventType =
      rawType === "result" && rawSubtype === "success" &&
      (parsed["is_error"] === true || hasTerminalApiFailure(parsed))
        ? "result:error(subtype=success)"
        : rawType.length > 0
          ? rawSubtype.length > 0
            ? `${rawType}:${rawSubtype}`
            : rawType
          : "unknown";
    lastEventType = clampBoundedString(computedEventType, MAX_EVENT_TYPE_CHARS);

    const safeElapsedMs = Number.isFinite(elapsedMs) && elapsedMs >= 0 ? elapsedMs : 0;

    if (hasSeenAnyResultLine) {
      // A result event must be the sole clean terminal event of the stream.
      hasPostResultAnomaly = true;
    }

    if (rawType === "system") {
      if (rawSubtype === "init") {
        hasCliInitEvent = true;
        if (firstCliInitMs === null) {
          firstCliInitMs = safeElapsedMs;
        }
      } else if (rawSubtype === "api_retry") {
        // A retry starts a new attempt. Its predecessor cannot supply terminal error fields.
        attemptApiError = null;
        cliInternalRetryCount += 1;
        const reportedMax = readNonNegInt(parsed["max_retries"]);
        if (reportedMax !== null) {
          cliInternalMaxRetries = reportedMax;
        }
        const plannedDelayMs =
          readNonNegNumber(parsed["retry_delay_ms"]) ?? readNonNegNumber(parsed["delay_ms"]);
        if (plannedDelayMs !== null) {
          cliInternalPlannedDelayMs += plannedDelayMs;
        }
        const retryStatus =
          readHttpStatus(parsed["error_status"]) ??
          readHttpStatus(parsed["api_error_status"]) ??
          readHttpStatus(parsed["status"]);
        lastRetryErrorStatus = retryStatus;
        const retryErrText =
          typeof parsed["error"] === "string"
            ? normalizeAndRedactBounded(parsed["error"], MAX_API_ERROR_TOKEN_CHARS, extraSecrets)
            : isRecord(parsed["error"])
              ? normalizeAndRedactBounded(
                  parsed["error"]["type"] ?? parsed["error"]["code"] ?? parsed["error"]["message"],
                  MAX_API_ERROR_TOKEN_CHARS,
                  extraSecrets,
                )
              : null;
        lastRetryError = retryErrText;
        latestRetryApiError = extractStructuredApiErrorFromRetryRecord(parsed, extraSecrets);
      } else if (rawSubtype === "permission_denied") {
        recordPermissionDenials(extractSystemPermissionDenials(parsed, extraSecrets));
      } else if (Array.isArray(parsed["permission_denials"])) {
        recordPermissionDenials(
          extractPermissionDenialsFromArray(parsed["permission_denials"], extraSecrets),
        );
      }
      return;
    }

    if (rawType === "assistant") {
      if (isAssistantErrorEvent(parsed)) {
        attemptApiError = extractStructuredApiErrorFromAssistantRecord(parsed, extraSecrets);
        return;
      }
      const content =
        isRecord(parsed["message"]) && Array.isArray(parsed["message"]["content"])
          ? parsed["message"]["content"]
          : Array.isArray(parsed["content"])
            ? parsed["content"]
            : [];
      for (const block of content) {
        if (
          isRecord(block) &&
          (block["type"] === "tool_use" || block["type"] === "server_tool_use") &&
          typeof block["name"] === "string" &&
          block["name"].trim().length > 0
        ) {
          const id = typeof block["id"] === "string" ? block["id"] : null;
          recordToolUse(block["name"], id);
        }
      }
      if (hasValidAssistantModelContent(parsed)) {
        hasModelResponseEvent = true;
        if (firstModelResponseMs === null) {
          firstModelResponseMs = safeElapsedMs;
        }
      }
      return;
    }

    if (rawType === "stream_event") {
      if (isStreamEventError(parsed, rawSubtype)) {
        attemptApiError = extractStructuredApiErrorFromStreamEventRecord(parsed, extraSecrets);
        return;
      }
      if (!isValidStreamModelEvent(parsed, rawSubtype)) {
        return;
      }
      hasModelResponseEvent = true;
      if (firstModelResponseMs === null) {
        firstModelResponseMs = safeElapsedMs;
      }
      const inner = isRecord(parsed["event"]) ? parsed["event"] : null;
      if (
        inner !== null &&
        inner["type"] === "content_block_start" &&
        isRecord(inner["content_block"]) &&
        (inner["content_block"]["type"] === "tool_use" ||
          inner["content_block"]["type"] === "server_tool_use") &&
        typeof inner["content_block"]["name"] === "string" &&
        inner["content_block"]["name"].trim().length > 0
      ) {
        const id =
          typeof inner["content_block"]["id"] === "string" ? inner["content_block"]["id"] : null;
        recordToolUse(inner["content_block"]["name"], id);
      }
      return;
    }

    if (rawType === "result") {
      hasSeenAnyResultLine = true;
      recordPermissionDenials(
        extractPermissionDenialsFromArray(parsed["permission_denials"], extraSecrets),
      );
      if (isValidClaudeResultHeader(parsed)) {
        validResultEventCount += 1;
        latestValidResultRecord = parsed;
        const isError = parsed["is_error"] === true;
        const isCleanSuccess = !isError && rawSubtype === "success" && !hasTerminalApiFailure(parsed);
        if (isCleanSuccess) {
          hasSuccessResultEvent = true;
        } else {
          hasErrorResultEvent = true;
          latestErrorResultRecord = parsed;
          const resultApiErr = extractStructuredApiErrorFromResultRecord(parsed, extraSecrets);
          latestResultApiError = enrichTerminalApiError(resultApiErr, attemptApiError);
        }
        const hasPriorApiErrorContext =
          cliInternalRetryCount > 0 || attemptApiError !== null;
        if (isContradictoryResultRecord(parsed, hasPriorApiErrorContext)) {
          hasConflictingTerminalResult = true;
        }
        if (firstResultSubtype === null) {
          firstResultSubtype = rawSubtype;
          firstResultIsError = isError;
        } else if (
          firstResultSubtype !== rawSubtype ||
          firstResultIsError !== isError ||
          (hasSuccessResultEvent && hasErrorResultEvent)
        ) {
          hasConflictingTerminalResult = true;
        }
        if (isResultModelResponseConfirmed(parsed)) {
          hasModelResponseEvent = true;
          if (firstModelResponseMs === null) {
            firstModelResponseMs = safeElapsedMs;
          }
        }
      } else {
        malformedEventCount += 1;
        invalidResultEventCount += 1;
      }
    }
  };

  const consumeText = (text: string, elapsedMs: number): void => {
    let offset = 0;
    while (offset < text.length) {
      const newlineIdx = text.indexOf("\n", offset);
      if (newlineIdx === -1) {
        const tail = text.slice(offset);
        if (!discardingOversizedLine) {
          if (pendingLine.length + tail.length > MAX_STREAM_LINE_CHARS) {
            malformedEventCount += 1;
            if (hasSeenAnyResultLine) {
              hasPostResultAnomaly = true;
            }
            pendingLine = "";
            discardingOversizedLine = true;
          } else {
            pendingLine += tail;
          }
        }
        break;
      }
      const segment = text.slice(offset, newlineIdx);
      offset = newlineIdx + 1;
      if (discardingOversizedLine) {
        discardingOversizedLine = false;
        pendingLine = "";
        continue;
      }
      if (pendingLine.length + segment.length > MAX_STREAM_LINE_CHARS) {
        malformedEventCount += 1;
        if (hasSeenAnyResultLine) {
          hasPostResultAnomaly = true;
        }
        pendingLine = "";
        continue;
      }
      const fullLine = `${pendingLine}${segment}`;
      pendingLine = "";
      processLine(fullLine, elapsedMs, false);
    }
  };

  const buildIntegrityViolations = (): string[] => {
    const violations: string[] = [];
    if (hasIncompleteTrailingFragment) {
      violations.push("incomplete_trailing_fragment");
    }
    if (invalidResultEventCount > 0) {
      violations.push("invalid_result_event");
    }
    if (validResultEventCount > 1) {
      violations.push("duplicate_result_event");
    }
    if (hasConflictingTerminalResult) {
      violations.push("conflicting_terminal_result");
    }
    if (hasPostResultAnomaly) {
      violations.push("post_result_anomaly");
    }
    return violations;
  };

  return {
    pushChunk(chunk: Buffer | string, elapsedMs = 0): void {
      if (finished) {
        return;
      }
      const text = Buffer.isBuffer(chunk) ? decoder.write(chunk) : chunk;
      if (text.length > 0) {
        consumeText(text, elapsedMs);
      }
    },
    finish(elapsedMs = 0): void {
      if (finished) {
        return;
      }
      finished = true;
      const remaining = decoder.end();
      if (remaining.length > 0) {
        consumeText(remaining, elapsedMs);
      }
      if (discardingOversizedLine) {
        hasIncompleteTrailingFragment = true;
        if (hasSeenAnyResultLine) {
          hasPostResultAnomaly = true;
        }
        discardingOversizedLine = false;
        pendingLine = "";
        return;
      }
      if (pendingLine.length > 0) {
        const trailing = pendingLine;
        pendingLine = "";
        processLine(trailing, elapsedMs, true);
      }
    },
    getSnapshot(): ClaudeStreamJsonSnapshot {
      return {
        eventCount,
        malformedEventCount,
        lastEventType,
        hasCliInitEvent,
        hasModelResponseEvent,
        firstCliInitMs,
        firstModelResponseMs,
        toolCallCount,
        toolNames: Array.from(toolNameSet),
        hasFinalResultEvent: latestValidResultRecord !== null,
        hasIncompleteTrailingFragment,
        validResultEventCount,
        invalidResultEventCount,
        hasDuplicateResultEvent: validResultEventCount > 1,
        hasConflictingTerminalResult,
        hasErrorResultEvent,
        hasPostResultAnomaly,
        streamIntegrityViolations: buildIntegrityViolations(),
        permissionDenials: [...permissionDenials],
        trackedToolUseIdCount: seenToolUseIds.size,
        toolUseIdDedupEvictions,
        cliInternalRetryCount,
        cliInternalMaxRetries,
        cliInternalPlannedDelayMs,
        lastRetryErrorStatus,
        lastRetryError,
        latestApiError: resolveLatestStreamApiError(),
      };
    },
    getFinalResult(
      cliLaunchCount: number,
      budgetCapUsd: number | null,
      executionMode: "fake_cli" | "real_cli" = "real_cli",
      options?: ClaudeParseOptions,
    ): ParsedClaudeJsonResult | null {
      const selectedRecord = latestErrorResultRecord ?? latestValidResultRecord;
      if (selectedRecord === null) {
        return null;
      }
      const parsed = parseClaudeResultRecord(
        selectedRecord,
        cliLaunchCount,
        budgetCapUsd,
        executionMode,
        options,
      );
      if (parsed === null) {
        return null;
      }
      const combinedDenials = mergeDeduplicatedPermissionDenials(
        [permissionDenials, parsed.permissionDenials],
        options?.extraSecrets ?? extraSecrets,
        maxTrackedPermissionDenials,
      );
      return {
        ...parsed,
        apiError: enrichTerminalApiError(parsed.apiError, attemptApiError),
        permissionDenials: combinedDenials,
      };
    },
  };
}

export function parseClaudeCodeJsonOutput(
  rawStdout: string,
  cliLaunchCount: number,
  budgetCapUsd: number | null,
  executionMode: "fake_cli" | "real_cli" = "real_cli",
  options?: ClaudeParseOptions,
): ParsedClaudeJsonResult | null {
  const trimmed = rawStdout.trim();
  if (trimmed.length === 0) {
    return null;
  }
  // 1. Backward-compatible single-JSON parse (supports both single-line and pretty-printed JSON).
  const single = parseSingleClaudeJsonObject(
    trimmed,
    cliLaunchCount,
    budgetCapUsd,
    executionMode,
    options,
  );
  if (single !== null) {
    if (isContradictoryResultRecord(single.rawRecord, false)) {
      return null;
    }
    return single.parsed;
  }

  // 2. NDJSON stream-json parse (multiple events per stdout stream).
  const streamParser = createClaudeStreamJsonParser({
    ...(options?.extraSecrets !== undefined ? { extraSecrets: options.extraSecrets } : {}),
  });
  streamParser.pushChunk(rawStdout, 0);
  streamParser.finish(0);
  const snapshot = streamParser.getSnapshot();
  if (snapshot.streamIntegrityViolations.length > 0) {
    return null;
  }
  return streamParser.getFinalResult(cliLaunchCount, budgetCapUsd, executionMode, options);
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
