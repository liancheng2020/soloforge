import {
  hasTruthyErrorField, readNonNegInt, readNonNegNumber, type UpstreamAttestation,
  readCompletionProof, readSafeModelId,
} from "./adapterCommon.js";
import {
  isRecord, type BillingMode, type CostBasis, type CostSummary, type UsageDataSource,
  type UsageSummary,
} from "../types.js";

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

      const proof = readCompletionProof([
        ...completionRecords(event),
        ...(response ? completionRecords(response) : []),
      ], answer?.model);
      if (proof.conflict) fatalErrors.push("Inconsistent model or request identity in Codex completion.");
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
        returnedModel: proof.conflict ? null : turnModel ?? responseModel ?? answer?.model ?? null,
        returnedModelSource: proof.conflict ? "none" : source,
        upstreamAttestation: proof.attestation,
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


function isCodexFailure(record: Record<string, unknown>): boolean {
  if (record["is_error"] === true || record["is_api_error_message"] === true) {
    return true;
  }
  if (hasTruthyErrorField(record["error"])) {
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

function completionRecords(record: Record<string, unknown>): Record<string, unknown>[] {
  const nested = record["response"];
  return isRecord(nested) && !isCodexErrorOrDiagnosticRecord(nested) ? [record, nested] : [record];
}
