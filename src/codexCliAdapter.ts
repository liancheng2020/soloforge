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

// Strict allowlist for recoverable transport reconnect / fallback notices and local model metadata
// fallback warnings emitted by Codex CLI.
// Any error event that does not match these exact patterns, carries an invalid retry counter,
// lacks required warning severity, or contains terminal/contradictory/unknown error text remains fatal.
const CODEX_RECOVERABLE_RECONNECT_PATTERN =
  /^Reconnecting\.\.\.\s+(\d+)\/(\d+)(?:\s*\((.+)\))?\.?$/i;
const CODEX_RECOVERABLE_TRANSPORT_FALLBACK_PATTERN =
  /^Falling back from WebSockets to HTTPS transport(?:\.(?:\s+(.+))?|:\s+(.+)|\s*\((.+)\))?$/i;
// Non-fatal local catalog notice emitted when a custom/third-party model slug is absent from Codex CLI's
// bundled model metadata table. Does NOT hardcode any provider/model name, requires a single clean model
// identifier inside backticks, exact fallback phrasing with no extra clauses, and severity="warning".
const CODEX_RECOVERABLE_MODEL_METADATA_FALLBACK_PATTERN =
  /^Model metadata for `([A-Za-z0-9][A-Za-z0-9._:/@-]{0,127})` not found\. Defaulting to fallback metadata; this can degrade performance and cause issues\.$/;
const CODEX_TRANSIENT_OS_ERROR_SUFFIX =
  "(?:\\s*\\(os\\s+error\\s+(?:32|54|60|104|110|10053|10054|10060)\\))?";
const CODEX_STRICT_TRANSIENT_TRANSPORT_CLAUSE_PATTERN = new RegExp(
  `^(?:${[
    "stream\\s+disconnected\\s+before\\s+completion",
    "connection\\s+reset\\s+by\\s+peer",
    "connection\\s+(?:reset|closed(?:\\s+(?:unexpectedly|before\\s+message\\s+completed))?|lost|dropped|timed\\s+out|timeout)",
    "broken\\s+pipe",
    "(?:unexpected|early)\\s+(?:eof|end\\s+of\\s+file)",
    "websockets?\\s+(?:connection\\s+)?(?:closed|disconnected|reset|timed\\s+out|timeout|lost)",
    "transport\\s+(?:closed|disconnected|reset|timed\\s+out|timeout)",
    "socket\\s+(?:closed|hang\\s+up|reset|timed\\s+out|timeout)",
    "network\\s+(?:reset|interrupted|unreachable|timed\\s+out|timeout)",
    "(?:operation\\s+|request\\s+|read\\s+)?(?:timed\\s+out|timeout)",
    "os\\s+error\\s+(?:32|54|60|104|110|10053|10054|10060)",
    "econnreset",
    "etimedout",
    "epipe",
    "econnaborted",
    "enetreset",
  ].join("|")})${CODEX_TRANSIENT_OS_ERROR_SUFFIX}$`,
  "i",
);
const CODEX_TERMINAL_OR_CONTRADICTORY_ERROR_PATTERN =
  /\b(?:failed|failure|unable|cannot|can't|could[\s_-]+not|unrecoverable|fatal|abort(?:ed)?|cancel(?:led|ed)?|max[\s_-]+retries|retries?[\s_-]+exhausted|exhausted|auth(?:entication|orization)?(?:[\s_-]+(?:error|failed|rejected))?|unauthenticated|unauthorized|forbidden|permission[\s_-]+denied|access[\s_-]+denied|rejected|denied|invalid[\s_-]+(?:api[\s_-]?key|key|token|credentials?|auth|request|model)(?:[\s_-]+error)?|context[\s_-]+length[\s_-]+exceeded|content[\s_-]+policy|token[\s_-]+expired|revoked|expired|quota|insufficient[\s_-]+(?:quota|credits?|balance|funds?)|rate[\s_-]?limit(?:ed)?|too[\s_-]+many[\s_-]+requests|billing|payment|insufficient|policy|not[\s_-]+logged[\s_-]+in|suspended|bad[\s_-]+request|model[\s_-]+not[\s_-]+found|unsupported[\s_-]+model|overloaded|server[\s_-]+error|400|401|402|403|404|422|429|500|502|503)\b/i;

export type CodexErrorEventClassification =
  | "recoverable_transport"
  | "recoverable_model_metadata_fallback"
  | "fatal";

function isAllowedTransientTransportDetail(detail: string | undefined): boolean {
  if (detail === undefined) {
    return true;
  }
  const trimmed = detail.trim();
  if (trimmed.length === 0) {
    return false;
  }
  if (CODEX_TERMINAL_OR_CONTRADICTORY_ERROR_PATTERN.test(trimmed)) {
    return false;
  }
  const withoutTrailingPeriod = trimmed.endsWith(".") ? trimmed.slice(0, -1).trim() : trimmed;
  if (withoutTrailingPeriod.length === 0) {
    return false;
  }
  // Require strict full-string / clause-by-clause allowlist match (at most 3 `:`-delimited clauses),
  // so matching a network keyword can never mask unknown, business, or terminal errors.
  const clauses = withoutTrailingPeriod.split(":");
  if (clauses.length === 0 || clauses.length > 3) {
    return false;
  }
  return clauses.every((rawClause) => {
    const clause = rawClause.trim();
    return clause.length > 0 && CODEX_STRICT_TRANSIENT_TRANSPORT_CLAUSE_PATTERN.test(clause);
  });
}

export function classifyCodexErrorEvent(
  message: string | null,
  severity?: string | null,
): CodexErrorEventClassification {
  if (message === null) {
    return "fatal";
  }
  const trimmed = message.trim();
  if (trimmed.length === 0 || /[\r\n]/.test(trimmed)) {
    return "fatal";
  }
  let normalizedSeverity: string | null = null;
  if (severity !== undefined && severity !== null) {
    const norm = severity.trim().toLowerCase();
    if (norm.length > 0) {
      if (norm !== "warning") {
        return "fatal";
      }
      normalizedSeverity = norm;
    }
  }
  if (CODEX_TERMINAL_OR_CONTRADICTORY_ERROR_PATTERN.test(trimmed)) {
    return "fatal";
  }
  const reconnectMatch = CODEX_RECOVERABLE_RECONNECT_PATTERN.exec(trimmed);
  if (reconnectMatch !== null) {
    const attempt = Number(reconnectMatch[1]);
    const maxAttempts = Number(reconnectMatch[2]);
    if (
      !Number.isSafeInteger(attempt) ||
      !Number.isSafeInteger(maxAttempts) ||
      attempt < 1 ||
      maxAttempts < 1 ||
      attempt > maxAttempts
    ) {
      return "fatal";
    }
    return isAllowedTransientTransportDetail(reconnectMatch[3]) ? "recoverable_transport" : "fatal";
  }
  const fallbackMatch = CODEX_RECOVERABLE_TRANSPORT_FALLBACK_PATTERN.exec(trimmed);
  if (fallbackMatch !== null) {
    const detail = fallbackMatch[1] ?? fallbackMatch[2] ?? fallbackMatch[3];
    return isAllowedTransientTransportDetail(detail) ? "recoverable_transport" : "fatal";
  }
  if (
    normalizedSeverity === "warning" &&
    CODEX_RECOVERABLE_MODEL_METADATA_FALLBACK_PATTERN.test(trimmed)
  ) {
    return "recoverable_model_metadata_fallback";
  }
  return "fatal";
}

export type CodexModelEvidenceSource =
  | "turn.completed"
  | "response.completed"
  | "item.completed:agent_message"
  | "none";

export interface ParsedCodexJsonlResult {
  readonly isError: boolean;
  readonly streamCompleted: boolean;
  readonly hasTurnFailed: boolean;
  readonly textResponse: string | null;
  readonly textResponseValid: boolean;
  readonly errors: readonly string[];
  readonly fatalErrors: readonly string[];
  readonly warnings: readonly string[];
  readonly permissionDenials: readonly string[];
  readonly conversationTurns: number | null;
  readonly apiRequestCount: number | null;
  readonly usage: UsageSummary;
  readonly cost: CostSummary;
  readonly returnedModel: string | null;
  readonly returnedModelSource: CodexModelEvidenceSource;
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

const SYNTHETIC_MODEL_PLACEHOLDER_PATTERN = /^<[^>]+>$/;

function readSafeModelId(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    /[\r\n\0]/.test(trimmed) ||
    SYNTHETIC_MODEL_PLACEHOLDER_PATTERN.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

function hasTruthyErrorProperty(value: unknown): boolean {
  if (value === undefined || value === null || value === false) {
    return false;
  }
  if (typeof value === "string") {
    return value.trim().length > 0;
  }
  return true;
}

function isCodexFailure(record: Record<string, unknown>): boolean {
  if (record["is_error"] === true || record["is_api_error_message"] === true) {
    return true;
  }
  if (hasTruthyErrorProperty(record["error"])) {
    return true;
  }
  const rawSeverity = record["severity"];
  if (typeof rawSeverity === "string") {
    const normalizedSeverity = rawSeverity.trim().toLowerCase();
    if (normalizedSeverity === "error" || normalizedSeverity === "fatal") {
      return true;
    }
  }
  const rawStatus = record["status"];
  if (typeof rawStatus === "string") {
    const normalizedStatus = rawStatus.trim().toLowerCase();
    if (
      normalizedStatus === "failed" ||
      normalizedStatus === "error" ||
      normalizedStatus === "cancelled" ||
      normalizedStatus === "canceled" ||
      normalizedStatus === "incomplete"
    ) {
      return true;
    }
  }
  return false;
}

function isCodexErrorOrDiagnosticRecord(record: Record<string, unknown>): boolean {
  const severity = record["severity"];
  return isCodexFailure(record) ||
    (typeof severity === "string" && /^(warning|diagnostic)$/i.test(severity.trim()));
}

function completionFailureMessage(record: Record<string, unknown>, eventType: string): string {
  const error = record["error"];
  const message = isRecord(error) ? error["message"] : error;
  for (const detail of [message, record["message"], record["status"]]) {
    if (typeof detail === "string" && detail.trim()) {
      return detail.trim();
    }
  }
  return `Codex CLI emitted an error-flagged ${eventType} event.`;
}

function completionUsage(event: Record<string, unknown>): Record<string, unknown> | null {
  if (isRecord(event["usage"])) {
    return event["usage"];
  }
  const response = event["response"];
  return isRecord(response) && isRecord(response["usage"]) ? response["usage"] : null;
}

/**
 * Extracts a returned model identifier ONLY from an already-validated trusted response record
 * (turn.completed, response.completed, or a turn-bound non-error final agent_message item).
 * Priority reflects explicit response semantics: response_model > response.model > model.
 * Never call this on local diagnostic, error, reconnect, metadata fallback, thread/turn init,
 * tool execution, or sub-agent events.
 */
function extractTrustedModelFromRecord(record: Record<string, unknown>): string | null {
  if (isCodexErrorOrDiagnosticRecord(record)) {
    return null;
  }
  const explicitResponseModel = readSafeModelId(record["response_model"]);
  if (explicitResponseModel !== null) {
    return explicitResponseModel;
  }
  const nestedResponse = record["response"];
  if (isRecord(nestedResponse) && !isCodexErrorOrDiagnosticRecord(nestedResponse)) {
    const nestedModel =
      readSafeModelId(nestedResponse["response_model"]) ??
      readSafeModelId(nestedResponse["model"]);
    if (nestedModel !== null) {
      return nestedModel;
    }
  }
  return readSafeModelId(record["model"]);
}

/**
 * Extracts upstream attestation ONLY from trusted completed response events
 * (turn.completed / response.completed) that carry no error or diagnostic markers.
 */
function extractTrustedUpstreamAttestation(
  record: Record<string, unknown>,
): UpstreamAttestation | null {
  if (isCodexErrorOrDiagnosticRecord(record)) {
    return null;
  }
  const rawAttestation = record["upstream_attestation"];
  if (!isRecord(rawAttestation)) {
    return null;
  }
  const verifiedUpstreamModel = readSafeModelId(rawAttestation["verified_upstream_model"]);
  const requestId =
    typeof rawAttestation["request_id"] === "string" ? rawAttestation["request_id"].trim() : "";
  if (verifiedUpstreamModel === null || requestId.length === 0 || /[\r\n\0]/.test(requestId)) {
    return null;
  }
  return {
    verifiedUpstreamModel,
    requestId,
  };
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
  let hasTurnFailed = false;
  let hasUnclosedTurn = false;
  let hasPostCompletionAgentMessage = false;
  const fatalErrors: string[] = [];
  const warnings: string[] = [];
  const permissionDenials: string[] = [];
  let explicitTurns: number | null = null;
  let lastRecoverableWarningIndex = -1;
  let lastTurnCompletedIndex = -1;
  let explicitApiRequests: number | null = null;
  let reportedCostUsd: number | null = null;

  interface ActiveTurnState {
    answer: { text: string; model: string | null; explicitFinal: boolean } | null;
    completedResponse: Record<string, unknown> | null;
    responseUsage: Record<string, unknown> | null;
    responseMetrics: Record<string, unknown> | null;
    sawAnyAgentMessage: boolean;
    sawNonFinalPhaseMessage: boolean;
  }
  interface CompletedTurnSummary {
    readonly finalText: string | null;
    readonly sawAnyAgentMessage: boolean;
    readonly sawNonFinalPhaseMessage: boolean;
    readonly returnedModel: string | null;
    readonly returnedModelSource: CodexModelEvidenceSource;
    readonly upstreamAttestation: UpstreamAttestation | null;
  }
  let activeTurn: ActiveTurnState | null = null;
  const completedTurns: CompletedTurnSummary[] = [];
  let completedTurnsWithoutUsage = 0;

  let usageRecordCount = 0;
  let sumIn = 0;
  let sumOut = 0;
  let sumCacheRead = 0;
  let sumCacheCreate = 0;
  let countIn = 0;
  let countOut = 0;
  let countCacheRead = 0;
  let countCacheCreate = 0;

  const createActiveTurn = (): ActiveTurnState => ({
    answer: null,
    completedResponse: null,
    responseUsage: null,
    responseMetrics: null,
    sawAnyAgentMessage: false,
    sawNonFinalPhaseMessage: false,
  });

  const recordUsageObject = (rawUsage: unknown): boolean => {
    if (!isRecord(rawUsage)) {
      return false;
    }
    usageRecordCount += 1;
    const inTok = readNonNegInt(rawUsage["input_tokens"]);
    const outTok = readNonNegInt(rawUsage["output_tokens"]);
    const cacheReadTok =
      readNonNegInt(rawUsage["cached_input_tokens"]) ??
      readNonNegInt(rawUsage["cache_read_input_tokens"]);
    const cacheCreateTok =
      readNonNegInt(rawUsage["cache_write_input_tokens"]) ??
      readNonNegInt(rawUsage["cache_creation_input_tokens"]);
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
    return true;
  };

  const recordCompletionMetrics = (event: Record<string, unknown>): void => {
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
  };

  for (let eventIndex = 0; eventIndex < events.length; eventIndex += 1) {
    const event = events[eventIndex]!;
    const eventType = typeof event["type"] === "string" ? event["type"].trim() : "";

    // Fail-closed security signal: capture permission denials from any event.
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

    // Local diagnostic, error, reconnect, init, and metadata-fallback events MUST NEVER supply
    // or overwrite returnedModel, upstreamAttestation, usage, or completion metrics.
    if (eventType === "error") {
      const rawMessage = typeof event["message"] === "string" ? event["message"].trim() : "";
      const rawSeverity = typeof event["severity"] === "string" ? event["severity"].trim() : null;
      if (classifyCodexErrorEvent(rawMessage.length > 0 ? rawMessage : null, rawSeverity) === "recoverable_transport") {
        warnings.push(rawMessage);
        lastRecoverableWarningIndex = eventIndex;
      } else {
        fatalErrors.push(rawMessage.length > 0 ? rawMessage : "Codex CLI emitted an error event without a message.");
      }
      continue;
    }

    if (eventType === "turn.failed") {
      hasTurnFailed = true;
      activeTurn = null;
      const errObj = event["error"];
      if (isRecord(errObj) && typeof errObj["message"] === "string" && errObj["message"].trim().length > 0) {
        fatalErrors.push(errObj["message"].trim());
      } else if (typeof event["message"] === "string" && event["message"].trim().length > 0) {
        fatalErrors.push(event["message"].trim());
      } else {
        fatalErrors.push("Codex CLI emitted turn.failed without an error message.");
      }
      continue;
    }

    if (eventType === "turn.started") {
      if (activeTurn !== null) {
        hasUnclosedTurn = true;
      }
      activeTurn = createActiveTurn();
      continue;
    }

    const failedResponse = eventType === "response.failed" || eventType === "response.incomplete";
    if (failedResponse || eventType === "turn.completed" || eventType === "response.completed") {
      const nested = isRecord(event["response"]) ? event["response"] : null;
      // A successful envelope cannot supersede a terminal failure in the response.
      const nestedFailure = nested !== null && isCodexFailure(nested);
      if (failedResponse || nestedFailure || isCodexFailure(event)) {
        hasTurnFailed = true;
        activeTurn = null;
        fatalErrors.push(completionFailureMessage(nestedFailure ? nested : event, eventType));
        continue;
      }
      if (isCodexErrorOrDiagnosticRecord(event) || (nested && isCodexErrorOrDiagnosticRecord(nested))) {
        continue;
      }
    }

    if (eventType === "response.completed") {
      if (activeTurn === null && completedTurns.length > 0) {
        continue;
      }
      activeTurn ??= createActiveTurn();
      // A new response cannot certify the previous answer. Usage is accounted per turn,
      // independently of which response supplied the final text.
      if (activeTurn.completedResponse !== null) {
        activeTurn.answer = null;
      }
      activeTurn.completedResponse = event;
      activeTurn.responseUsage = completionUsage(event) ?? activeTurn.responseUsage;
      activeTurn.responseMetrics = event;
      continue;
    }

    if (eventType === "turn.completed") {
      const response = activeTurn?.completedResponse;
      const answer = activeTurn?.answer;
      const usage = completionUsage(event) ?? activeTurn?.responseUsage;
      if (!recordUsageObject(usage)) {
        completedTurnsWithoutUsage += 1;
      }
      if (activeTurn?.responseMetrics) {
        recordCompletionMetrics(activeTurn.responseMetrics);
      }
      recordCompletionMetrics(event);

      const turnModel = extractTrustedModelFromRecord(event);
      const responseModel = response ? extractTrustedModelFromRecord(response) : null;
      const source: CodexModelEvidenceSource = turnModel
        ? "turn.completed"
        : responseModel
          ? "response.completed"
          : answer?.model
            ? "item.completed:agent_message"
            : "none";
      completedTurns.push({
        finalText: answer?.text ?? null,
        sawAnyAgentMessage: activeTurn?.sawAnyAgentMessage ?? false,
        sawNonFinalPhaseMessage: activeTurn?.sawNonFinalPhaseMessage ?? false,
        returnedModel: turnModel ?? responseModel ?? answer?.model ?? null,
        returnedModelSource: source,
        upstreamAttestation: extractTrustedUpstreamAttestation(event) ??
          (response ? extractTrustedUpstreamAttestation(response) : null),
      });
      activeTurn = null;
      lastTurnCompletedIndex = eventIndex;
      continue;
    }

    if (eventType === "item.completed" && isRecord(event["item"])) {
      const item = event["item"];
      const itemType = typeof item["type"] === "string" ? item["type"].trim() : "";
      if (itemType === "agent_message" || itemType === "message") {
        if (activeTurn === null) {
          if (completedTurns.length > 0) {
            // An agent_message appearing after turn.completed without a new turn.started
            // MUST NOT retroactively backfill or overwrite the completed turn or its model identity.
            hasPostCompletionAgentMessage = true;
          } else {
            // Legacy single-turn fixture compatibility when turn.started was omitted.
            activeTurn = createActiveTurn();
          }
        }
        if (activeTurn !== null) {
          activeTurn.sawAnyAgentMessage = true;
          const records = [item["response"], event["response"], item, event].filter(isRecord);
          const failure = records.find(isCodexFailure);
          if (failure) {
            hasTurnFailed = true;
            fatalErrors.push(completionFailureMessage(failure, itemType));
            continue;
          }
          if (records.some(isCodexErrorOrDiagnosticRecord)) {
            continue;
          }
          const extracted = extractTextFromAgentItem(item);
          const rawPhase = item["phase"];
          const explicitFinal = typeof rawPhase === "string" && rawPhase.trim().toLowerCase() === "final_answer";
          if (rawPhase !== undefined && rawPhase !== null && !explicitFinal) {
            activeTurn.sawNonFinalPhaseMessage = true;
          } else if (extracted !== null && (explicitFinal || !activeTurn.answer?.explicitFinal)) {
            // An explicit final answer outranks legacy phase-less messages. Replace text and
            // identity together, even when the replacement has no model.
            if (activeTurn.answer !== null) {
              activeTurn.completedResponse = null;
            }
            activeTurn.answer = { text: extracted, model: extractTrustedModelFromRecord(item), explicitFinal };
          }
        }
      } else if (itemType === "error") {
        const rawMessage = typeof item["message"] === "string" ? item["message"].trim() : "";
        const rawSeverity = typeof item["severity"] === "string" ? item["severity"].trim() : null;
        const classification = classifyCodexErrorEvent(
          rawMessage.length > 0 ? rawMessage : null,
          rawSeverity,
        );
        if (
          classification === "recoverable_transport" ||
          classification === "recoverable_model_metadata_fallback"
        ) {
          warnings.push(rawMessage);
          lastRecoverableWarningIndex = eventIndex;
        } else {
          fatalErrors.push(
            rawMessage.length > 0 ? rawMessage : "Codex CLI emitted an item error without a message.",
          );
        }
      }
    }
  }

  // Multi-turn token accounting completeness: every completed turn MUST have reported usage.
  // If any completed turn completely omitted usage, partial sums from other turns are NEVER
  // presented as complete run totals.
  const totalUsageSlots = usageRecordCount + completedTurnsWithoutUsage;
  const inputTokens = totalUsageSlots > 0 && countIn === totalUsageSlots ? sumIn : null;
  const outputTokens = totalUsageSlots > 0 && countOut === totalUsageSlots ? sumOut : null;
  const cacheReadInputTokens =
    totalUsageSlots > 0 && countCacheRead === totalUsageSlots ? sumCacheRead : null;
  const cacheCreationInputTokens =
    totalUsageSlots > 0 && countCacheCreate === totalUsageSlots ? sumCacheCreate : null;

  const hasCoreTokens = inputTokens !== null && outputTokens !== null;
  const hasAnyTokens =
    inputTokens !== null ||
    outputTokens !== null ||
    cacheReadInputTokens !== null ||
    cacheCreationInputTokens !== null;
  // In OpenAI / Codex Responses API usage semantics, cached_input_tokens (and cache_write_input_tokens)
  // are breakdown subsets already included inside input_tokens; never double-add them to totalTokens.
  const totalTokens = hasCoreTokens ? inputTokens + outputTokens : null;

  const turnCompletedCount = completedTurns.length;
  const streamCompleted =
    turnCompletedCount > 0 && activeTurn === null && !hasUnclosedTurn && !hasTurnFailed;
  const recoveredAfterRecoverableWarnings =
    warnings.length === 0 || (streamCompleted && lastTurnCompletedIndex > lastRecoverableWarningIndex);
  const isError =
    hasTurnFailed || fatalErrors.length > 0 || !streamCompleted || !recoveredAfterRecoverableWarnings;
  const errors: string[] = !isError
    ? []
    : fatalErrors.length > 0
      ? [...fatalErrors]
      : hasTurnFailed
        ? ["Codex CLI reported turn.failed without an error message."]
        : !streamCompleted
          ? [
              ...warnings,
              hasUnclosedTurn || activeTurn !== null
                ? "Codex CLI event stream contained an unclosed turn without a confirming turn.completed event."
                : "Codex CLI event stream ended without a confirming turn.completed event.",
            ]
          : [
              ...warnings,
              "Codex CLI emitted recoverable diagnostic/transport warning(s) without a subsequent confirming turn.completed event.",
            ];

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

  const lastCompletedTurn =
    completedTurns.length > 0 ? completedTurns[completedTurns.length - 1] ?? null : null;
  const finalEvidence = streamCompleted ? lastCompletedTurn : null;
  const fallbackMessage =
    typeof options?.lastMessageFallback === "string" && options.lastMessageFallback.trim().length > 0
      ? options.lastMessageFallback.trim()
      : null;
  // Only allow --output-last-message fallback for a clean single-turn completion that emitted no
  // agent_message items at all (never masking commentary-only, multi-turn empty, or post-completion output).
  const canUseLastMessageFallback =
    streamCompleted &&
    recoveredAfterRecoverableWarnings &&
    completedTurns.length === 1 &&
    lastCompletedTurn !== null &&
    !lastCompletedTurn.sawAnyAgentMessage &&
    !lastCompletedTurn.sawNonFinalPhaseMessage &&
    !hasPostCompletionAgentMessage;
  const textResponse =
    streamCompleted && recoveredAfterRecoverableWarnings && lastCompletedTurn !== null
      ? lastCompletedTurn.finalText ?? (canUseLastMessageFallback ? fallbackMessage : null)
      : null;
  const textResponseValid = textResponse !== null && textResponse.trim().length > 0;

  return {
    isError,
    streamCompleted,
    hasTurnFailed,
    textResponse,
    textResponseValid,
    errors,
    fatalErrors,
    warnings,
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
    returnedModel: finalEvidence?.returnedModel ?? null,
    returnedModelSource: finalEvidence?.returnedModelSource ?? "none",
    upstreamAttestation: finalEvidence?.upstreamAttestation ?? null,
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

const CODEX_ACCOUNT_SESSION_STORE_OVERRIDE = 'cli_auth_credentials_store="file"';
const CODEX_ACCOUNT_SESSION_PROVIDER_OVERRIDE = 'model_provider="openai"';
const CODEX_ACCOUNT_SESSION_FORCED_LOGIN_OVERRIDE = 'forced_login_method="chatgpt"';

// Strict whole-line allowlist for active, unambiguous ChatGPT account login status.
// Partial matches (e.g. "Previously logged in using ChatGPT", "No longer logged in using ChatGPT",
// "Logged in using ChatGPT (session inactive)") are strictly rejected.
const SUPPORTED_ACTIVE_CHATGPT_STATUS_LINE =
  /^Logged in using ChatGPT(?:\s+\((?:Free|Plus|Pro|Team|Business|Enterprise|Edu)\))?\.?$/i;

const NOT_LOGGED_IN_PATTERN =
  /\b(?:not\s+logged\s+in|no\s+longer\s+logged\s+in|previously\s+logged\s+in|logged\s+out|signed\s+out|no\s+(?:codex\s+)?credentials?|unauthenticated)\b/i;
const INACTIVE_SESSION_PATTERN =
  /\b(?:inactive|expired|revoked|disabled|invalid\s+(?:auth|token|session|credentials?)|re-?authenticate|session\s+ended)\b/i;
const API_KEY_AUTH_PATTERN =
  /\bapi[\s_-]?key\b|\b(?:openai_api_key|codex_api_key|codex_access_token)\b|\b(?:access|bearer|api)[\s_-]?token\b|\blogged\s+in\s+(?:using|with)\s+(?:an?\s+)?(?:api[\s_-]?key|(?:access|bearer|api)?[\s_-]?token)\b/i;

export type CodexAccountSessionAuthFailureKind =
  | "not_logged_in"
  | "api_key_auth"
  | "empty_output"
  | "unknown_auth_method"
  | "contradictory_output"
  | "timed_out"
  | "output_truncated"
  | "probe_failed";

export type CodexAccountSessionLoginCheckResult =
  | {
      readonly ok: true;
      readonly authMethod: "chatgpt";
      readonly sourceStream: "stdout" | "stderr" | "both";
    }
  | {
      readonly ok: false;
      readonly failureKind: CodexAccountSessionAuthFailureKind;
      readonly issueCode:
        | "account_session_not_logged_in"
        | "account_session_non_chatgpt_auth"
        | "account_session_status_invalid";
      readonly reason: string;
    };

export function evaluateCodexAccountSessionLoginStatus(params: {
  readonly exitCode: number | null;
  readonly signal?: NodeJS.Signals | null;
  readonly timedOut?: boolean;
  readonly outputTruncated?: boolean;
  readonly spawnErrorCode?: string | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly envVarName?: string | null;
  readonly extraSecrets?: readonly string[];
}): CodexAccountSessionLoginCheckResult {
  const label = params.envVarName ?? "CODEX_HOME";
  const authHint =
    'Authorize explicitly with a ChatGPT account: CODEX_HOME="<isolated-dir>" codex login -c cli_auth_credentials_store="file" (never use ~/.codex or API key login).';

  // Reject incomplete or timed-out probes BEFORE inspecting any partial output, even if exitCode === 0.
  if (params.timedOut === true) {
    return {
      ok: false,
      failureKind: "timed_out",
      issueCode: "account_session_status_invalid",
      reason: `Isolated Codex session home (${label}) login status probe timed out [code=account_session_status_invalid/timed_out]; refusing to trust partial authentication status. ${authHint}`,
    };
  }
  if (params.outputTruncated === true) {
    return {
      ok: false,
      failureKind: "output_truncated",
      issueCode: "account_session_status_invalid",
      reason: `Isolated Codex session home (${label}) login status output was truncated [code=account_session_status_invalid/output_truncated]; refusing to trust partial authentication status. ${authHint}`,
    };
  }
  if (params.spawnErrorCode !== undefined && params.spawnErrorCode !== null) {
    return {
      ok: false,
      failureKind: "probe_failed",
      issueCode: "account_session_status_invalid",
      reason: `Isolated Codex session home (${label}) login status probe failed to spawn [code=account_session_status_invalid/probe_failed, spawnError=${params.spawnErrorCode}]. ${authHint}`,
    };
  }
  if (params.signal !== undefined && params.signal !== null) {
    return {
      ok: false,
      failureKind: "probe_failed",
      issueCode: "account_session_status_invalid",
      reason: `Isolated Codex session home (${label}) login status probe terminated by signal [code=account_session_status_invalid/probe_failed, signal=${params.signal}]. ${authHint}`,
    };
  }

  const stdoutLines = params.stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const stderrLines = params.stderr
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const allLines = [...stdoutLines, ...stderrLines];

  if (allLines.length === 0) {
    return {
      ok: false,
      failureKind: "empty_output",
      issueCode: "account_session_status_invalid",
      reason: `Isolated Codex session home (${label}) login status returned empty output [code=account_session_status_invalid/empty_output, exitCode=${String(params.exitCode)}]; refusing to assume ChatGPT account authentication. ${authHint}`,
    };
  }

  const supportedStdoutLines = stdoutLines.filter((line) =>
    SUPPORTED_ACTIVE_CHATGPT_STATUS_LINE.test(line),
  );
  const supportedStderrLines = stderrLines.filter((line) =>
    SUPPORTED_ACTIVE_CHATGPT_STATUS_LINE.test(line),
  );
  const hasSupportedChatGptStdout = supportedStdoutLines.length > 0;
  const hasSupportedChatGptStderr = supportedStderrLines.length > 0;
  const hasSupportedChatGpt = hasSupportedChatGptStdout || hasSupportedChatGptStderr;
  const hasUnsupportedLine = allLines.some(
    (line) => !SUPPORTED_ACTIVE_CHATGPT_STATUS_LINE.test(line),
  );
  const normalizedSupportedLines = new Set(
    [...supportedStdoutLines, ...supportedStderrLines].map((line) =>
      line.replace(/\.$/, "").toLowerCase(),
    ),
  );

  const hasNotLoggedIn = allLines.some((line) => NOT_LOGGED_IN_PATTERN.test(line));
  const hasInactiveSession = allLines.some((line) => INACTIVE_SESSION_PATTERN.test(line));
  const hasApiKey = allLines.some((line) => API_KEY_AUTH_PATTERN.test(line));

  // Standardized error reasons never embed raw CLI auth output to prevent leaking masked keys, tokens, or emails.
  if (params.exitCode !== 0) {
    if (hasSupportedChatGpt) {
      return {
        ok: false,
        failureKind: "contradictory_output",
        issueCode: "account_session_status_invalid",
        reason: `Isolated Codex session home (${label}) login status returned contradictory state [code=account_session_status_invalid/contradictory_output, exitCode=${String(params.exitCode)}]: non-zero exit conflicted with ChatGPT login status. ${authHint}`,
      };
    }
    if (hasApiKey && (hasNotLoggedIn || hasInactiveSession)) {
      return {
        ok: false,
        failureKind: "contradictory_output",
        issueCode: "account_session_status_invalid",
        reason: `Isolated Codex session home (${label}) login status returned contradictory authentication signals [code=account_session_status_invalid/contradictory_output, exitCode=${String(params.exitCode)}]. ${authHint}`,
      };
    }
    if (hasApiKey) {
      return {
        ok: false,
        failureKind: "api_key_auth",
        issueCode: "account_session_non_chatgpt_auth",
        reason: `Isolated Codex session home (${label}) is configured with API key / token authentication [code=account_session_non_chatgpt_auth/api_key_auth], not an active ChatGPT account session. account_session_home_env forbids switching to API billing. ${authHint}`,
      };
    }
    if (hasNotLoggedIn || hasInactiveSession) {
      return {
        ok: false,
        failureKind: "not_logged_in",
        issueCode: "account_session_not_logged_in",
        reason: `Isolated Codex session home (${label}) is not logged in [code=account_session_not_logged_in/not_logged_in]. ${authHint}`,
      };
    }
    return {
      ok: false,
      failureKind: "probe_failed",
      issueCode: "account_session_status_invalid",
      reason: `Isolated Codex session home (${label}) login status probe failed [code=account_session_status_invalid/probe_failed, exitCode=${String(params.exitCode)}]. ${authHint}`,
    };
  }

  // exitCode === 0: allow ONLY exact, complete, unambiguous supported active ChatGPT login status lines.
  if (hasSupportedChatGpt && !hasUnsupportedLine && normalizedSupportedLines.size === 1) {
    return {
      ok: true,
      authMethod: "chatgpt",
      sourceStream:
        hasSupportedChatGptStdout && hasSupportedChatGptStderr
          ? "both"
          : hasSupportedChatGptStdout
            ? "stdout"
            : "stderr",
    };
  }

  if (hasSupportedChatGpt) {
    return {
      ok: false,
      failureKind: "contradictory_output",
      issueCode: "account_session_status_invalid",
      reason: `Isolated Codex session home (${label}) login status contained unrecognized or contradictory lines alongside ChatGPT login status [code=account_session_status_invalid/contradictory_output]. ${authHint}`,
    };
  }

  if (hasNotLoggedIn || hasInactiveSession) {
    return {
      ok: false,
      failureKind: "contradictory_output",
      issueCode: "account_session_status_invalid",
      reason: `Isolated Codex session home (${label}) login status exited 0 while reporting a logged-out, historical, or inactive session state [code=account_session_status_invalid/contradictory_output]. ${authHint}`,
    };
  }

  if (hasApiKey) {
    return {
      ok: false,
      failureKind: "api_key_auth",
      issueCode: "account_session_non_chatgpt_auth",
      reason: `Isolated Codex session home (${label}) is authenticated with an API key / token [code=account_session_non_chatgpt_auth/api_key_auth], not an active ChatGPT account. account_session_home_env requires ChatGPT subscription login and forbids switching to API billing. ${authHint}`,
    };
  }

  return {
    ok: false,
    failureKind: "unknown_auth_method",
    issueCode: "account_session_non_chatgpt_auth",
    reason: `Isolated Codex session home (${label}) login status did not report an exact supported active ChatGPT account status [code=account_session_non_chatgpt_auth/unknown_auth_method]. ${authHint}`,
  };
}

type IsolatedAccountSessionProbeResult =
  | {
      readonly kind: "unconfirmed_exit";
      readonly processResult: Awaited<ReturnType<typeof executeProcess>>;
    }
  | {
      readonly kind: "cancelled";
    }
  | {
      readonly kind: "evaluated";
      readonly check: CodexAccountSessionLoginCheckResult;
    };

async function probeIsolatedChatGptAccountSession(params: {
  readonly profile: ExecutionProfile;
  readonly resolution: Extract<TrustedCliResolution, { readonly ok: true }>;
  readonly codexHomeRealPath: string;
  readonly envVarName: string | null;
  readonly envSource: NodeJS.ProcessEnv;
  readonly runtimeSecrets: readonly string[];
  readonly timeoutMs: number;
  readonly killGraceMs: number;
  readonly confirmExitTimeoutMs: number;
  readonly signal?: AbortSignal;
  readonly confirmExitProbe?: (pid: number) => Promise<boolean>;
}): Promise<IsolatedAccountSessionProbeResult> {
  const probeTempHome = await mkdtemp(path.join(os.tmpdir(), "soloforge-codex-auth-probe-"));
  try {
    const loginProbeEnv = buildCodexIsolatedEnv(
      params.profile,
      probeTempHome,
      params.codexHomeRealPath,
      params.envSource,
      null,
      null,
      params.resolution.extraEnv,
    );
    const rawExec = await executeProcess({
      executable: params.resolution.executable,
      args: [
        ...params.resolution.prefixArgs,
        "login",
        "status",
        "-c",
        CODEX_ACCOUNT_SESSION_STORE_OVERRIDE,
        "-c",
        CODEX_ACCOUNT_SESSION_PROVIDER_OVERRIDE,
      ],
      cwd: os.tmpdir(),
      env: loginProbeEnv,
      timeoutMs: params.timeoutMs,
      killGraceMs: params.killGraceMs,
      confirmExitTimeoutMs: params.confirmExitTimeoutMs,
      maxOutputBytes: 32 * 1024,
      ...(params.signal !== undefined ? { signal: params.signal } : {}),
      ...(params.confirmExitProbe !== undefined
        ? { confirmExitProbe: params.confirmExitProbe }
        : {}),
    });
    if (!rawExec.summary.exitConfirmed) {
      // Never return or persist raw stdout/stderr from `codex login status`, even on
      // unconfirmed_exit (raw auth status may include emails, account labels, or masked keys).
      // Preserve rawExec.summary so caller writer-lock / unconfirmed-exit protection stays intact.
      const label = params.envVarName ?? "CODEX_HOME";
      const standardizedDiagnostic = `Isolated Codex session home (${label}) login status probe exit could not be confirmed [code=account_session_status_invalid/unconfirmed_exit, pid=${String(rawExec.summary.pid)}, timedOut=${String(rawExec.summary.timedOut)}, cancelled=${String(rawExec.summary.cancelled)}, exitConfirmed=false]; raw auth probe output suppressed.\n`;
      return {
        kind: "unconfirmed_exit",
        processResult: {
          summary: rawExec.summary,
          stdout: "",
          stderr: standardizedDiagnostic,
        },
      };
    }
    if (rawExec.summary.cancelled || params.signal?.aborted) {
      return { kind: "cancelled" };
    }
    const check = evaluateCodexAccountSessionLoginStatus({
      exitCode: rawExec.summary.exitCode,
      signal: rawExec.summary.signal,
      timedOut: rawExec.summary.timedOut,
      outputTruncated: rawExec.summary.outputTruncated,
      spawnErrorCode: rawExec.summary.spawnErrorCode,
      stdout: rawExec.stdout,
      stderr: rawExec.stderr,
      envVarName: params.envVarName,
      extraSecrets: params.runtimeSecrets,
    });
    return { kind: "evaluated", check };
  } finally {
    await rm(probeTempHome, { recursive: true, force: true }).catch(() => {});
  }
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
          if (profile.connection.authType === "account_session_home_env") {
            enforcedFlags.push(
              `-c ${CODEX_ACCOUNT_SESSION_STORE_OVERRIDE}`,
              `-c ${CODEX_ACCOUNT_SESSION_FORCED_LOGIN_OVERRIDE}`,
            );
          }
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
        // Offline login-state probe via `codex login status` pinned to the isolated file store.
        const probe = await probeIsolatedChatGptAccountSession({
          profile,
          resolution,
          codexHomeRealPath: sessionHomeCheck.resolvedRealPath,
          envVarName: sessionHomeCheck.envVarName,
          envSource,
          runtimeSecrets,
          timeoutMs,
          killGraceMs,
          confirmExitTimeoutMs,
          ...(signal !== undefined ? { signal } : {}),
          ...(preflightProbe !== undefined
            ? { confirmExitProbe: (pid: number) => preflightProbe(pid, "login_status") }
            : {}),
        });
        if (probe.kind === "unconfirmed_exit") {
          return makeUnconfirmedPreflight(
            probe.processResult.summary.pid,
            "Offline preflight (login status)",
            cliVersion,
          );
        }
        if (probe.kind === "cancelled") {
          return makeCancelledPreflight(resolution.verifiedPath, resolution.identity, cliVersion);
        }
        if (!probe.check.ok) {
          issues.push({
            code: probe.check.issueCode,
            severity: "error",
            message: probe.check.reason,
          });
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
      issues.some(
        (i) =>
          i.code === "isolation_unsupported" ||
          i.code === "invalid_session_home" ||
          i.code === "account_session_non_chatgpt_auth" ||
          i.code === "account_session_status_invalid",
      )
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
    const customProvider = profile.connection.providerConfig ?? null;
    const billingMode = resolveEffectiveBillingMode(profile.connection);
    if (sessionHomeCheck.required) {
      if (!sessionHomeCheck.present || !sessionHomeCheck.valid || sessionHomeCheck.resolvedRealPath === null) {
        return buildUnlaunchedResult(
          "failed",
          resolution.verifiedPath,
          sessionHomeCheck.reason ??
            `Isolated session home env var "${sessionHomeCheck.envVarName ?? "(unset)"}" failed validation.`,
        );
      }
      const expectedSessionHome = input.preflightResult?.sessionHomeCheck?.resolvedRealPath ?? null;
      if (expectedSessionHome !== null && expectedSessionHome !== sessionHomeCheck.resolvedRealPath) {
        return buildUnlaunchedResult(
          "failed",
          resolution.verifiedPath,
          `Isolated session home (${sessionHomeCheck.envVarName ?? "CODEX_HOME"}) target changed between preflight and execution; refusing to launch.`,
        );
      }
      // Defense-in-depth: re-verify ChatGPT account session on the exact same isolated file store
      // immediately before launching `codex exec` (prevents direct-execute bypass or mid-run API key swap).
      const preLaunchProbe = await probeIsolatedChatGptAccountSession({
        profile,
        resolution,
        codexHomeRealPath: sessionHomeCheck.resolvedRealPath,
        envVarName: sessionHomeCheck.envVarName,
        envSource,
        runtimeSecrets,
        timeoutMs: Math.min(profile.policy.timeoutMs, 10_000),
        killGraceMs: profile.policy.killGraceMs,
        confirmExitTimeoutMs: profile.policy.confirmExitTimeoutMs,
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
        ...(input.internalHooks?.preflightConfirmExitProbe !== undefined
          ? {
              confirmExitProbe: (pid: number) =>
                input.internalHooks!.preflightConfirmExitProbe!(pid, "login_status"),
            }
          : input.internalHooks?.confirmExitProbe !== undefined
            ? { confirmExitProbe: input.internalHooks.confirmExitProbe }
            : {}),
      });
      if (preLaunchProbe.kind === "unconfirmed_exit") {
        return {
          adapterName: "codex_cli",
          executionMode: resolution.executionMode,
          source: "codex_cli",
          isAi,
          cliVersion,
          processResult: preLaunchProbe.processResult,
          outcome: "unconfirmed_exit",
          textResponse: null,
          textResponseSucceeded: false,
          actorClaim: null,
          permissionDenials: [],
          modelVerification: {
            requestedModel: profile.model.requestedModel,
            returnedModel: null,
            verifiedUpstreamModel: null,
            expectedModelFamily: profile.model.expectedModelFamily,
            verificationStatus: "unverified_missing_model",
            verificationReason:
              "Codex CLI isolated ChatGPT login status probe exit could not be confirmed [code=account_session_status_invalid/unconfirmed_exit].",
          },
          usage: {
            cliLaunchCount: 0,
            conversationTurns: null,
            apiRequestCount: null,
            inputTokens: null,
            outputTokens: null,
            cacheReadInputTokens: null,
            cacheCreationInputTokens: null,
            totalTokens: null,
            source: "unknown",
          },
          cost: {
            totalUsd: null,
            currency: "USD",
            source: "unknown",
            costBasis: "unknown",
            billingMode,
            cliReportedUsd: null,
            budgetCapUsd: profile.policy.maxBudgetUsd,
            hardCapEnforced: false,
          },
          errorMessage:
            "Codex CLI isolated ChatGPT login status probe exit could not be confirmed before launch [code=account_session_status_invalid/unconfirmed_exit]; raw auth probe output suppressed.",
        };
      }
      if (preLaunchProbe.kind === "cancelled") {
        return buildUnlaunchedResult(
          "cancelled",
          resolution.verifiedPath,
          "Execution was cancelled while verifying isolated ChatGPT account session.",
          true,
        );
      }
      if (!preLaunchProbe.check.ok) {
        return buildUnlaunchedResult(
          preLaunchProbe.check.failureKind === "timed_out" ? "timed_out" : "failed",
          resolution.verifiedPath,
          preLaunchProbe.check.reason,
        );
      }
    }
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

    const accountSessionExecFlags =
      profile.connection.authType === "account_session_home_env"
        ? [
            "-c",
            CODEX_ACCOUNT_SESSION_STORE_OVERRIDE,
            "-c",
            CODEX_ACCOUNT_SESSION_FORCED_LOGIN_OVERRIDE,
          ]
        : [];

    // Verified local Codex CLI grammar: global `-a never` (and optional `--no-daemon`) MUST precede `exec`.
    const args: string[] = [
      ...resolution.prefixArgs,
      "-a",
      "never",
      ...(supportsNoDaemon ? ["--no-daemon"] : []),
      "exec",
      ...(customProvider !== null ? ["--strict-config"] : ["--ignore-user-config"]),
      ...accountSessionExecFlags,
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
    const redactedWarnings =
      parsed !== null
        ? parsed.warnings.map((warning) => redactText(warning, runtimeSecrets))
        : [];
    const warningsField = redactedWarnings.length > 0 ? { warnings: redactedWarnings } : {};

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
      const stderrSummary = processResult.stderr.trim().slice(0, 400);
      const detail =
        parsed !== null && parsed.fatalErrors.length > 0
          ? parsed.fatalErrors.join("; ")
          : parsed !== null && parsed.errors.length > 0
            ? stderrSummary.length > 0
              ? `${parsed.errors.join("; ")} (stderr: ${stderrSummary})`
              : parsed.errors.join("; ")
            : stderrSummary.length > 0
              ? `Codex CLI exited with code ${String(processResult.summary.exitCode)}: ${stderrSummary}`
              : parsed !== null && parsed.warnings.length > 0
                ? `Codex CLI exited with code ${String(processResult.summary.exitCode)} (warnings: ${parsed.warnings.join("; ")}).`
                : `Codex CLI exited with code ${String(processResult.summary.exitCode)}.`;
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
        ...warningsField,
        modelVerification,
        usage: parsed?.usage ?? fallbackUsage,
        cost: parsed?.cost ?? fallbackCost,
        errorMessage: redactText(detail, runtimeSecrets),
      };
    }

    if (processResult.summary.outputTruncated) {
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
        permissionDenials: parsed?.permissionDenials ?? [],
        ...warningsField,
        modelVerification: unverifiedModel,
        usage: fallbackUsage,
        cost: fallbackCost,
        errorMessage:
          "Codex CLI stdout was truncated at the configured maxOutputBytes limit; refusing to trust incomplete JSONL output.",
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
        ...warningsField,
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
        ...warningsField,
        modelVerification,
        usage: parsed.usage,
        cost: parsed.cost,
        errorMessage: redactText(
          parsed.errors.join("; ") || "Codex CLI reported an execution error event.",
          runtimeSecrets,
        ),
      };
    }

    if (redactedWarnings.length > 0 && !parsed.textResponseValid) {
      return {
        adapterName: "codex_cli",
        executionMode: resolution.executionMode,
        source: "codex_cli",
        isAi,
        cliVersion,
        processResult,
        outcome: "failed",
        textResponse: null,
        textResponseSucceeded: false,
        actorClaim: null,
        permissionDenials: [],
        ...warningsField,
        modelVerification,
        usage: parsed.usage,
        cost: parsed.cost,
        errorMessage:
          "Codex CLI emitted recoverable diagnostic/transport warnings and exited 0 without producing a valid final response; recovery not confirmed.",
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
      ...warningsField,
      modelVerification,
      usage: parsed.usage,
      cost: parsed.cost,
      errorMessage: null,
    };
  }
}
