import path from "node:path";
import type { AdapterPreflightResult } from "../adapters/adapter.js";
import {
  isRecord,
  isSafeEvidenceFilePath,
  isSafeRelativePosixPath,
  isSafeRunId,
  type ActorProtocolOutput,
  type AssertionCaseResult,
  type AssertionRunResult,
  type CollabReport,
  type CollabRoleLedgerEntry,
  type CrossReviewReport,
  type DesignReport,
  type EvidencePaths,
  type IsolationReportSummary,
  type ModelVerificationSummary,
  type RoleParticipantSummary,
  type RunReport,
  type StructuredDesignOutput,
  type StructuredReviewOutput,
  type WorkspaceDiffSummary,
} from "../types.js";

const REDACTED = "[REDACTED]";

const SECRET_PATTERNS: readonly RegExp[] = [
  // Private key blocks
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  // Masked provider keys MUST run BEFORE unmasked key patterns so trailing masked/tail characters are never left behind.
  // Covers asterisks (*), ASCII ellipses (../...), Unicode ellipsis (…), bullets (•/·) across varying key lengths.
  /\b(?:[sS][kK][-_]|AIza|gh[pousr]_|github_pat_|cli_)[A-Za-z0-9_-]*(?:\*+|\.{2,}|\u2026+|\u2022+|\u00b7+)(?:[A-Za-z0-9_.*\u2026\u2022\u00b7-]*(?:[A-Za-z0-9_*\u2026\u2022\u00b7-]|\.{2,}))?/g,
  // Provider-style prefixes (Anthropic, OpenAI, DeepSeek, Google/Gemini, GitHub, Feishu-like)
  /\b[sS][kK]-(?:ant-|proj-|svcacct-|org-|live-|test-)?[A-Za-z0-9_-]{4,}\b/g,
  /\bAIza[0-9A-Za-z_-]{10,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9_]{8,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{10,}\b/g,
  /\bcli_[A-Za-z0-9]{10,}\b/g,
  // JWT tokens
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/g,
  // Bearer / Basic Authorization headers (including masked tokens)
  /(\bAuthorization\s*:\s*(?:Bearer|Basic|Token)\s+)[^\s"'`,;]+/gi,
  /(\bBearer\s+)(?:[A-Za-z0-9._~+/=*\u2026\u2022-]{7,}[A-Za-z0-9_~+/=*\u2026\u2022-]|[A-Za-z0-9._~+/=-]*(?:\*+|\.{2,}|\u2026+|\u2022+)(?:[A-Za-z0-9._~+/=*\u2026\u2022-]*[A-Za-z0-9_~+/=*\u2026\u2022-])?)/gi,
  // Key/value pairs in logs, env dumps, or JSON (including quoted JSON keys)
  /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret[_-]?key|client[_-]?secret|gemini[_-]?api[_-]?key|anthropic[_-]?api[_-]?key|openai[_-]?api[_-]?key|deepseek[_-]?api[_-]?key|password|passwd|token|secret)["']?\s*[:=]\s*["']?)[^\s"'`,;}\]]+/gi,
  // Explicit synthetic test secret markers
  /\b(?:FAKE|TEST)_SECRET_[A-Za-z0-9_-]+\b/g,
];

const SENSITIVE_JSON_KEY_PATTERN =
  /^(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret[_-]?key|client[_-]?secret|gemini[_-]?api[_-]?key|anthropic[_-]?api[_-]?key|openai[_-]?api[_-]?key|deepseek[_-]?api[_-]?key|password|passwd|token|secret)$/i;

function normalizeExtraSecrets(extraSecrets?: readonly string[]): readonly string[] {
  if (extraSecrets === undefined || extraSecrets.length === 0) {
    return [];
  }
  const unique = new Set<string>();
  const addVariant = (candidate: string): void => {
    if (candidate.length > 0 && candidate !== REDACTED) {
      unique.add(candidate);
    }
  };
  for (const item of extraSecrets) {
    if (typeof item !== "string" || item.length === 0 || item === REDACTED) {
      continue;
    }
    addVariant(item);
    const jsonEscaped = JSON.stringify(item).slice(1, -1);
    if (jsonEscaped !== item) {
      addVariant(jsonEscaped);
    }
    const slashEscaped = jsonEscaped.replace(/\//g, "\\/");
    if (slashEscaped !== jsonEscaped) {
      addVariant(slashEscaped);
    }
    const doubleJsonEscaped = JSON.stringify(jsonEscaped).slice(1, -1);
    if (doubleJsonEscaped !== jsonEscaped) {
      addVariant(doubleJsonEscaped);
    }
  }
  return [...unique].sort((a, b) => b.length - a.length);
}

function redactPlainText(input: string, orderedSecrets: readonly string[]): string {
  let result = input;
  for (const secret of orderedSecrets) {
    if (result.includes(secret)) {
      result = result.split(secret).join(REDACTED);
    }
  }
  for (const pattern of SECRET_PATTERNS) {
    result = result.replace(pattern, (...args: unknown[]) => {
      const fullMatch = typeof args[0] === "string" ? args[0] : "";
      const group1 = typeof args[1] === "string" ? args[1] : undefined;
      const secretPart =
        group1 !== undefined && fullMatch.startsWith(group1)
          ? fullMatch.slice(group1.length)
          : fullMatch;
      if (secretPart === REDACTED || secretPart === "[REDACTED") {
        return fullMatch;
      }
      if (group1 !== undefined && fullMatch.startsWith(group1)) {
        return `${group1}${REDACTED}`;
      }
      return REDACTED;
    });
  }
  return result;
}

function tryRedactSingleJsonDocument(
  input: string,
  orderedSecrets: readonly string[],
): string | null {
  const trimmed = input.trim();
  const looksLikeJsonContainer =
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"));
  if (!looksLikeJsonContainer) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const redacted = redactUnknownInternal(parsed, orderedSecrets);
  const serialized = trimmed.includes("\n")
    ? JSON.stringify(redacted, null, 2)
    : JSON.stringify(redacted);
  const leading = /^\s*/.exec(input)?.[0] ?? "";
  const trailing = /\s*$/.exec(input)?.[0] ?? "";
  return `${leading}${serialized}${trailing}`;
}

function tryRedactStructuredJson(
  input: string,
  orderedSecrets: readonly string[],
): string | null {
  const singleDoc = tryRedactSingleJsonDocument(input, orderedSecrets);
  if (singleDoc !== null) {
    return singleDoc;
  }
  if (!input.includes("\n")) {
    return null;
  }
  const lines = input.split("\n");
  let jsonLineCount = 0;
  const redactedLines: string[] = [];
  for (const line of lines) {
    if (line.trim().length === 0) {
      redactedLines.push(line);
      continue;
    }
    const redactedLine = tryRedactSingleJsonDocument(line, orderedSecrets);
    if (redactedLine === null) {
      return null;
    }
    jsonLineCount += 1;
    redactedLines.push(redactedLine);
  }
  return jsonLineCount >= 2 ? redactedLines.join("\n") : null;
}

function redactTextInternal(input: string, orderedSecrets: readonly string[]): string {
  for (const secret of orderedSecrets) {
    if (input === secret) {
      return REDACTED;
    }
  }
  const structured = tryRedactStructuredJson(input, orderedSecrets);
  if (structured !== null) {
    return structured;
  }
  return redactPlainText(input, orderedSecrets);
}

function redactUnknownInternal(
  value: unknown,
  orderedSecrets: readonly string[],
  parentKey?: string,
): unknown {
  if (typeof value === "string") {
    if (
      parentKey !== undefined &&
      SENSITIVE_JSON_KEY_PATTERN.test(parentKey) &&
      value.trim().length > 0
    ) {
      return REDACTED;
    }
    return redactTextInternal(value, orderedSecrets);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactUnknownInternal(item, orderedSecrets));
  }
  if (typeof value === "object" && value !== null) {
    const output: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value)) {
      const redactedKey = redactTextInternal(key, orderedSecrets);
      output[redactedKey] = redactUnknownInternal(val, orderedSecrets, key);
    }
    return output;
  }
  return value;
}

export function redactText(input: string, extraSecrets?: readonly string[]): string {
  const orderedSecrets = normalizeExtraSecrets(extraSecrets);
  return redactTextInternal(input, orderedSecrets);
}

export function redactUnknown(value: unknown, extraSecrets?: readonly string[]): unknown {
  const orderedSecrets = normalizeExtraSecrets(extraSecrets);
  return redactUnknownInternal(value, orderedSecrets);
}

export function sanitizeThrownError(err: unknown, extraSecrets?: readonly string[]): Error {
  const rawMessage = err instanceof Error ? err.message : String(err);
  const sanitized = new Error(redactText(rawMessage, extraSecrets));
  if (err instanceof Error) {
    sanitized.name = err.name;
    if (typeof err.stack === "string") {
      sanitized.stack = redactText(err.stack, extraSecrets);
    }
    const errWithProps = err as NodeJS.ErrnoException;
    const target = sanitized as NodeJS.ErrnoException;
    if (errWithProps.code !== undefined) {
      target.code = errWithProps.code;
    }
    if (errWithProps.errno !== undefined) {
      target.errno = errWithProps.errno;
    }
    if (errWithProps.syscall !== undefined) {
      target.syscall = errWithProps.syscall;
    }
    if (typeof errWithProps.path === "string") {
      target.path = redactText(errWithProps.path, extraSecrets);
    }
  }
  return sanitized;
}

function redactUniqueStrings(
  items: readonly string[],
  extraSecrets?: readonly string[],
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of items) {
    const sanitized = redactText(item, extraSecrets);
    if (!seen.has(sanitized)) {
      seen.add(sanitized);
      result.push(sanitized);
    }
  }
  return result;
}

export function sanitizeActorClaim(
  claim: ActorProtocolOutput,
  extraSecrets?: readonly string[],
): ActorProtocolOutput {
  return {
    source: claim.source,
    isAi: claim.isAi,
    scenario: claim.scenario,
    claimedStatus: claim.claimedStatus,
    summary: redactText(claim.summary, extraSecrets),
    modifiedFiles: claim.modifiedFiles.map((file) => redactText(file, extraSecrets)),
  };
}

function sanitizeAssertionCase(
  testCase: AssertionCaseResult,
  extraSecrets?: readonly string[],
): AssertionCaseResult {
  return {
    name: redactText(testCase.name, extraSecrets),
    passed: testCase.passed,
    expected: redactText(testCase.expected, extraSecrets),
    actual: redactText(testCase.actual, extraSecrets),
    message: testCase.message === null ? null : redactText(testCase.message, extraSecrets),
  };
}

export function sanitizeAssertionRunResult(
  result: AssertionRunResult,
  extraSecrets?: readonly string[],
): AssertionRunResult {
  return {
    phase: result.phase,
    status: result.status,
    totalTests: result.totalTests,
    passedTests: result.passedTests,
    failedTests: result.failedTests,
    exitCode: result.exitCode,
    signal: result.signal,
    durationMs: result.durationMs,
    cases: result.cases.map((testCase) => sanitizeAssertionCase(testCase, extraSecrets)),
    error: result.error === null ? null : redactText(result.error, extraSecrets),
  };
}

export function sanitizePreflightResult(
  result: AdapterPreflightResult,
  extraSecrets?: readonly string[],
): AdapterPreflightResult {
  return {
    ...result,
    executablePath:
      result.executablePath === null ? null : redactText(result.executablePath, extraSecrets),
    cliVersion: result.cliVersion === null ? null : redactText(result.cliVersion, extraSecrets),
    isolationAssessment: {
      ...result.isolationAssessment,
      cliPermissionRestrictions: {
        ...result.isolationAssessment.cliPermissionRestrictions,
        gaps: result.isolationAssessment.cliPermissionRestrictions.gaps.map((gap) =>
          redactText(gap, extraSecrets),
        ),
      },
      osSandbox: {
        ...result.isolationAssessment.osSandbox,
        gaps: result.isolationAssessment.osSandbox.gaps.map((gap) =>
          redactText(gap, extraSecrets),
        ),
      },
      gaps: result.isolationAssessment.gaps.map((gap) => redactText(gap, extraSecrets)),
    },
    unconfirmedExit:
      result.unconfirmedExit === null
        ? null
        : {
            pid: result.unconfirmedExit.pid,
            stageLabel: redactText(result.unconfirmedExit.stageLabel, extraSecrets),
          },
    issues: result.issues.map((issue) => ({
      ...issue,
      message: redactText(issue.message, extraSecrets),
    })),
  };
}

export function toRelativeEvidencePath(runId: string, fileName: string): string {
  if (!isSafeRunId(runId)) {
    throw new Error(`Unsafe runId for relative evidence path: ${redactText(runId)}`);
  }
  if (!isSafeRelativePosixPath(fileName)) {
    throw new Error(`Unsafe evidence file name: ${redactText(fileName)}`);
  }
  return `${runId}/${fileName}`;
}

export function resolveEvidencePath(evidenceBaseDir: string, relativeEvidencePath: string): string {
  if (!isSafeRelativePosixPath(relativeEvidencePath)) {
    throw new Error(`Unsafe evidence path rejected: ${redactText(relativeEvidencePath)}`);
  }
  const baseAbs = path.resolve(evidenceBaseDir);
  const resolved = path.resolve(baseAbs, ...relativeEvidencePath.split("/"));
  const rel = path.relative(baseAbs, resolved);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(
      `Evidence path escapes evidence base directory: ${redactText(relativeEvidencePath)}`,
    );
  }
  return resolved;
}

function isSafeLegacyRunDir(runId: string, rawRunDir: string): boolean {
  if (!isSafeRunId(runId) || rawRunDir.length === 0) {
    return false;
  }
  if (rawRunDir.includes("\0") || rawRunDir.includes("\\")) {
    return false;
  }
  if (!rawRunDir.startsWith("/") && !rawRunDir.startsWith("<repo>/")) {
    return false;
  }
  const body = rawRunDir.startsWith("/") ? rawRunDir.slice(1) : rawRunDir;
  const segments = body.split("/");
  if (segments.length === 0) {
    return false;
  }
  if (!segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..")) {
    return false;
  }
  return segments[segments.length - 1] === runId;
}

function normalizeEvidenceFilePath(
  runId: string,
  rawRunDir: string,
  rawPath: string,
): string | null {
  if (!isSafeRunId(runId)) {
    return null;
  }
  if (isSafeEvidenceFilePath(runId, rawPath)) {
    return rawPath;
  }
  if (isSafeLegacyRunDir(runId, rawRunDir)) {
    const prefix = `${rawRunDir}/`;
    if (rawPath.startsWith(prefix)) {
      const suffix = rawPath.slice(prefix.length);
      if (isSafeRelativePosixPath(suffix)) {
        return `${runId}/${suffix}`;
      }
    }
  }
  return null;
}

/**
 * Safely migrates historical V01-A reports that stored absolute or <repo>-prefixed
 * paths into safe run-scoped relative paths without allowing path traversal.
 */
export function normalizeLegacyReportEvidence(raw: unknown): unknown {
  if (!isRecord(raw)) {
    return raw;
  }
  const runId = raw["runId"];
  const evidence = raw["evidence"];
  if (typeof runId !== "string" || !isSafeRunId(runId) || !isRecord(evidence)) {
    return raw;
  }
  const rawRunDir = evidence["runDir"];
  if (typeof rawRunDir !== "string" || rawRunDir === runId || !isSafeLegacyRunDir(runId, rawRunDir)) {
    return raw;
  }

  const normalizeField = (value: unknown): unknown => {
    if (typeof value !== "string") {
      return value;
    }
    return normalizeEvidenceFilePath(runId, rawRunDir, value) ?? value;
  };

  const normalizedEvidence: Record<string, unknown> = {
    ...evidence,
    runDir: runId,
    reportPath: normalizeField(evidence["reportPath"]),
    ...(evidence["actorPromptPath"] !== undefined
      ? { actorPromptPath: normalizeField(evidence["actorPromptPath"]) }
      : {}),
    actorStdoutPath: normalizeField(evidence["actorStdoutPath"]),
    actorStderrPath: normalizeField(evidence["actorStderrPath"]),
    diffPath: normalizeField(evidence["diffPath"]),
    baselineVerifierPath: normalizeField(evidence["baselineVerifierPath"]),
    candidateVerifierPath: normalizeField(evidence["candidateVerifierPath"]),
    ...(evidence["cleanReplayVerifierPath"] !== undefined
      ? { cleanReplayVerifierPath: normalizeField(evidence["cleanReplayVerifierPath"]) }
      : {}),
  };

  const rawChanges = raw["changes"];
  const normalizedChanges = isRecord(rawChanges)
    ? {
        ...rawChanges,
        diffPath: normalizeField(rawChanges["diffPath"]),
      }
    : rawChanges;

  return {
    ...raw,
    evidence: normalizedEvidence,
    changes: normalizedChanges,
  };
}

/**
 * Safely adapts historical v01-b.1 reports (which predated executionMode, split CLI/OS isolation,
 * verifiedUpstreamModel, and conversationTurns) into explicit legacy_unverified records.
 * Never infers legacy reports as real AI model calls, verified upstream models, or real costs.
 */
export function normalizeLegacyV01B1Report(raw: unknown): unknown {
  if (!isRecord(raw) || raw["schemaVersion"] !== "v01-b.1") {
    return raw;
  }
  const source = raw["source"];
  const rawModel = raw["model"];
  const rawUsage = raw["usage"];
  const rawCost = raw["cost"];
  const rawIsolationMode = raw["isolationMode"];

  if (
    (source !== "mock" && source !== "claude_code_cli") ||
    !isRecord(rawModel) ||
    !isRecord(rawUsage) ||
    !isRecord(rawCost) ||
    (rawIsolationMode !== "strict_isolated" &&
      rawIsolationMode !== "supervised_degraded" &&
      rawIsolationMode !== "blocked")
  ) {
    return raw;
  }

  const isMock = source === "mock";
  const rawIsolation = raw["isolation"];
  const requestedIsolation =
    isRecord(rawIsolation) &&
    (rawIsolation["requestedMode"] === "strict_isolated" ||
      rawIsolation["requestedMode"] === "supervised_degraded")
      ? rawIsolation["requestedMode"]
      : rawIsolationMode === "strict_isolated"
        ? "strict_isolated"
        : "supervised_degraded";
  const effectiveIsolation =
    raw["status"] === "blocked" && raw["failureCode"] === "isolation_unsupported"
      ? "blocked"
      : "supervised_degraded";

  const normalizedModel = isMock
    ? {
        requestedModel: rawModel["requestedModel"] ?? null,
        returnedModel: rawModel["returnedModel"] ?? null,
        verifiedUpstreamModel: null,
        expectedModelFamily: rawModel["expectedModelFamily"] ?? null,
        verificationStatus: "not_applicable",
        verificationReason:
          typeof rawModel["verificationReason"] === "string" &&
          rawModel["verificationReason"].trim().length > 0
            ? rawModel["verificationReason"]
            : "Offline deterministic mock test double (not AI).",
      }
    : {
        requestedModel: rawModel["requestedModel"] ?? null,
        returnedModel: rawModel["returnedModel"] ?? null,
        verifiedUpstreamModel: null,
        expectedModelFamily: rawModel["expectedModelFamily"] ?? null,
        verificationStatus: "legacy_unverified",
        verificationReason:
          "Historical v01-b.1 report lacks executionMode/upstream attestation schema; treated as legacy unverified data (not certified as a real model call).",
      };

  const normalizedUsage = isMock
    ? {
        cliLaunchCount: rawUsage["cliLaunchCount"],
        conversationTurns: rawUsage["conversationTurns"] ?? null,
        apiRequestCount: rawUsage["apiRequestCount"] ?? 0,
        inputTokens: rawUsage["inputTokens"] ?? null,
        outputTokens: rawUsage["outputTokens"] ?? null,
        cacheReadInputTokens: rawUsage["cacheReadInputTokens"] ?? null,
        cacheCreationInputTokens: rawUsage["cacheCreationInputTokens"] ?? null,
        totalTokens: rawUsage["totalTokens"] ?? null,
        source: "not_applicable",
      }
    : {
        cliLaunchCount: rawUsage["cliLaunchCount"],
        conversationTurns: rawUsage["conversationTurns"] ?? null,
        // Legacy v01-b.1 conflated num_turns with apiRequestCount and lacked executionMode provenance.
        apiRequestCount: null,
        inputTokens: rawUsage["inputTokens"] ?? null,
        outputTokens: rawUsage["outputTokens"] ?? null,
        cacheReadInputTokens: rawUsage["cacheReadInputTokens"] ?? null,
        cacheCreationInputTokens: rawUsage["cacheCreationInputTokens"] ?? null,
        totalTokens: rawUsage["totalTokens"] ?? null,
        source: "legacy_unverified",
      };

  const normalizedCost = isMock
    ? {
        totalUsd: rawCost["totalUsd"] ?? null,
        currency: rawCost["currency"],
        source: "not_applicable",
        costBasis: "not_applicable",
        cliReportedUsd: null,
        budgetCapUsd: rawCost["budgetCapUsd"] ?? null,
        hardCapEnforced: typeof rawCost["hardCapEnforced"] === "boolean" ? rawCost["hardCapEnforced"] : true,
      }
    : {
        totalUsd: rawCost["totalUsd"] ?? null,
        currency: rawCost["currency"],
        source: "legacy_unverified",
        costBasis: "legacy_unverified",
        cliReportedUsd: rawCost["cliReportedUsd"] ?? null,
        budgetCapUsd: rawCost["budgetCapUsd"] ?? null,
        hardCapEnforced: false,
      };

  const normalizedIsolation = {
    requestedMode: requestedIsolation,
    effectiveMode: effectiveIsolation,
    cliPermissionRestrictionsEnforced: false,
    osSandboxEnforced: false,
    osSandboxAppliesToActor: false,
    osSandboxAppliesToCandidateVerification: false,
    gaps: [
      "Historical v01-b.1 report predates split CLI/OS isolation verification; treated as unverified historical data.",
    ],
  };

  return {
    ...raw,
    isAi: false,
    executionMode: isMock ? "mock" : "legacy_unverified",
    model: normalizedModel,
    usage: normalizedUsage,
    cost: normalizedCost,
    isolationMode: effectiveIsolation,
    isolation: normalizedIsolation,
  };
}

function sanitizeEvidencePaths(
  evidence: EvidencePaths,
  runId: string,
  extraSecrets?: readonly string[],
): EvidencePaths {
  const rawRunDir = evidence.runDir;
  const safeRunDir =
    rawRunDir === runId || isSafeLegacyRunDir(runId, rawRunDir)
      ? runId
      : redactText(rawRunDir, extraSecrets);
  const sanitizeFile = (value: string): string =>
    normalizeEvidenceFilePath(runId, rawRunDir, value) ?? redactText(value, extraSecrets);
  const sanitizeNullableFile = (value: string | null): string | null =>
    value === null ? null : sanitizeFile(value);

  return {
    runDir: safeRunDir,
    reportPath: sanitizeFile(evidence.reportPath),
    ...(evidence.actorPromptPath !== undefined
      ? { actorPromptPath: sanitizeNullableFile(evidence.actorPromptPath) }
      : {}),
    actorStdoutPath: sanitizeNullableFile(evidence.actorStdoutPath),
    actorStderrPath: sanitizeNullableFile(evidence.actorStderrPath),
    diffPath: sanitizeNullableFile(evidence.diffPath),
    baselineVerifierPath: sanitizeNullableFile(evidence.baselineVerifierPath),
    candidateVerifierPath: sanitizeNullableFile(evidence.candidateVerifierPath),
    ...(evidence.cleanReplayVerifierPath !== undefined
      ? { cleanReplayVerifierPath: sanitizeNullableFile(evidence.cleanReplayVerifierPath) }
      : {}),
  };
}

export function sanitizeWorkspaceDiffSummary(
  diff: WorkspaceDiffSummary,
  context?: { readonly runId: string; readonly rawRunDir: string },
  extraSecrets?: readonly string[],
): WorkspaceDiffSummary {
  const addedFiles = redactUniqueStrings(diff.addedFiles, extraSecrets);
  const modifiedFiles = redactUniqueStrings(diff.modifiedFiles, extraSecrets);
  const deletedFiles = redactUniqueStrings(diff.deletedFiles, extraSecrets);
  const changedFiles = redactUniqueStrings(
    [...addedFiles, ...modifiedFiles, ...deletedFiles],
    extraSecrets,
  );
  const changedSet = new Set(changedFiles);
  const unauthorizedPaths = redactUniqueStrings(diff.unauthorizedPaths, extraSecrets).filter(
    (item) => changedSet.has(item),
  );
  let sanitizedDiffPath: string | null = null;
  if (diff.diffPath !== null) {
    if (context !== undefined) {
      sanitizedDiffPath =
        normalizeEvidenceFilePath(context.runId, context.rawRunDir, diff.diffPath) ??
        redactText(diff.diffPath, extraSecrets);
    } else if (isSafeRelativePosixPath(diff.diffPath)) {
      sanitizedDiffPath = diff.diffPath;
    } else {
      sanitizedDiffPath = redactText(diff.diffPath, extraSecrets);
    }
  }
  return {
    allowedPaths: diff.allowedPaths.map((item) => redactText(item, extraSecrets)),
    changedFiles,
    addedFiles,
    modifiedFiles,
    deletedFiles,
    unauthorizedPaths,
    symlinkViolations: diff.symlinkViolations.map((item) => redactText(item, extraSecrets)),
    diffPath: sanitizedDiffPath,
  };
}

export function sanitizeRunReport(
  report: RunReport,
  extraSecrets?: readonly string[],
): RunReport {
  const evidenceContext = { runId: report.runId, rawRunDir: report.evidence.runDir };
  return {
    schemaVersion: report.schemaVersion,
    runId: report.runId,
    source: report.source,
    isAi: report.isAi,
    scenario: report.scenario,
    status: report.status,
    failureCode: report.failureCode,
    startedAt: report.startedAt,
    finishedAt: report.finishedAt,
    durationMs: report.durationMs,
    isolationNotice: report.isolationNotice,
    workspaceMode: report.workspaceMode,
    actorExecution:
      report.actorExecution === null
        ? null
        : {
            ...report.actorExecution,
            executable: redactText(report.actorExecution.executable, extraSecrets),
          },
    actorClaim:
      report.actorClaim === null ? null : sanitizeActorClaim(report.actorClaim, extraSecrets),
    baselineAssertions:
      report.baselineAssertions === null
        ? null
        : sanitizeAssertionRunResult(report.baselineAssertions, extraSecrets),
    candidateAssertions:
      report.candidateAssertions === null
        ? null
        : sanitizeAssertionRunResult(report.candidateAssertions, extraSecrets),
    changes:
      report.changes === null
        ? null
        : sanitizeWorkspaceDiffSummary(report.changes, evidenceContext, extraSecrets),
    ...(report.candidateArtifact !== undefined
      ? {
          candidateArtifact:
            report.candidateArtifact === null
              ? null
              : {
                  diffSha256: report.candidateArtifact.diffSha256,
                  candidateSnapshotSha256: report.candidateArtifact.candidateSnapshotSha256,
                  allowedPaths: [...report.candidateArtifact.allowedPaths],
                  changedFiles: [...report.candidateArtifact.changedFiles],
                  verifiedByCandidateAssertions:
                    report.candidateArtifact.verifiedByCandidateAssertions,
                  verifiedByCleanReplay: report.candidateArtifact.verifiedByCleanReplay,
                },
        }
      : {}),
    sanitizedError:
      report.sanitizedError === null ? null : redactText(report.sanitizedError, extraSecrets),
    evidence: sanitizeEvidencePaths(report.evidence, report.runId, extraSecrets),
    ...(report.executionMode !== undefined ? { executionMode: report.executionMode } : {}),
    ...(report.role !== undefined ? { role: report.role } : {}),
    ...(report.connectionName !== undefined
      ? {
          connectionName:
            report.connectionName === null ? null : redactText(report.connectionName, extraSecrets),
        }
      : {}),
    ...(report.connectionProvider !== undefined
      ? {
          connectionProvider:
            report.connectionProvider === null
              ? null
              : redactText(report.connectionProvider, extraSecrets),
        }
      : {}),
    ...(report.adapter !== undefined
      ? {
          adapter: {
            name: report.adapter.name,
            cliVersion:
              report.adapter.cliVersion === null
                ? null
                : redactText(report.adapter.cliVersion, extraSecrets),
            executable:
              report.adapter.executable === null
                ? null
                : redactText(report.adapter.executable, extraSecrets),
          },
        }
      : {}),
    ...(report.model !== undefined
      ? {
          model: {
            requestedModel:
              report.model.requestedModel === null
                ? null
                : redactText(report.model.requestedModel, extraSecrets),
            returnedModel:
              report.model.returnedModel === null
                ? null
                : redactText(report.model.returnedModel, extraSecrets),
            verifiedUpstreamModel:
              report.model.verifiedUpstreamModel === null
                ? null
                : redactText(report.model.verifiedUpstreamModel, extraSecrets),
            expectedModelFamily:
              report.model.expectedModelFamily === null
                ? null
                : redactText(report.model.expectedModelFamily, extraSecrets),
            verificationStatus: report.model.verificationStatus,
            verificationReason: redactText(report.model.verificationReason, extraSecrets),
          },
        }
      : {}),
    ...(report.usage !== undefined ? { usage: { ...report.usage } } : {}),
    ...(report.cost !== undefined ? { cost: { ...report.cost } } : {}),
    ...(report.isolationMode !== undefined ? { isolationMode: report.isolationMode } : {}),
    ...(report.isolation !== undefined
      ? {
          isolation: {
            requestedMode: report.isolation.requestedMode,
            effectiveMode: report.isolation.effectiveMode,
            cliPermissionRestrictionsEnforced: report.isolation.cliPermissionRestrictionsEnforced,
            osSandboxEnforced: report.isolation.osSandboxEnforced,
            osSandboxAppliesToActor: report.isolation.osSandboxAppliesToActor,
            osSandboxAppliesToCandidateVerification:
              report.isolation.osSandboxAppliesToCandidateVerification,
            gaps: report.isolation.gaps.map((gap) => redactText(gap, extraSecrets)),
          },
        }
      : {}),
    ...(report.stages !== undefined ? { stages: { ...report.stages } } : {}),
    ...(report.textResponse !== undefined
      ? {
          textResponse:
            report.textResponse === null ? null : redactText(report.textResponse, extraSecrets),
        }
      : {}),
    ...(report.permissionDenials !== undefined
      ? {
          permissionDenials: report.permissionDenials.map((item) =>
            redactText(item, extraSecrets),
          ),
        }
      : {}),
    ...(report.cleanReplayAssertions !== undefined
      ? {
          cleanReplayAssertions:
            report.cleanReplayAssertions === null
              ? null
              : sanitizeAssertionRunResult(report.cleanReplayAssertions, extraSecrets),
        }
      : {}),
    ...(report.frozenDesignId !== undefined ? { frozenDesignId: report.frozenDesignId } : {}),
    ...(report.frozenRequirementSummary !== undefined
      ? { frozenRequirementSummary: redactText(report.frozenRequirementSummary, extraSecrets) }
      : {}),
    ...(report.frozenAcceptanceCriteria !== undefined
      ? {
          frozenAcceptanceCriteria: report.frozenAcceptanceCriteria.map((criterion) => ({
            id: redactText(criterion.id, extraSecrets),
            description: redactText(criterion.description, extraSecrets),
            ...(criterion.verificationMethod !== undefined
              ? { verificationMethod: redactText(criterion.verificationMethod, extraSecrets) }
              : {}),
          })),
        }
      : {}),
    ...(report.warnings !== undefined
      ? { warnings: report.warnings.map((item) => redactText(item, extraSecrets)) }
      : {}),
    ...(report.executionDiagnostics !== undefined
      ? {
          executionDiagnostics:
            report.executionDiagnostics === null
              ? null
              : {
                  outputFormat: report.executionDiagnostics.outputFormat,
                  stdoutBytes: report.executionDiagnostics.stdoutBytes,
                  stderrBytes: report.executionDiagnostics.stderrBytes,
                  firstOutputMs: report.executionDiagnostics.firstOutputMs,
                  lastOutputMs: report.executionDiagnostics.lastOutputMs,
                  silentDurationMs: report.executionDiagnostics.silentDurationMs,
                  logTruncated: report.executionDiagnostics.logTruncated,
                  eventCount: report.executionDiagnostics.eventCount,
                  malformedEventCount: report.executionDiagnostics.malformedEventCount,
                  lastEventType:
                    report.executionDiagnostics.lastEventType === null
                      ? null
                      : redactText(report.executionDiagnostics.lastEventType, extraSecrets),
                  hasCliInitEvent: report.executionDiagnostics.hasCliInitEvent,
                  hasModelResponseEvent: report.executionDiagnostics.hasModelResponseEvent,
                  firstCliInitMs: report.executionDiagnostics.firstCliInitMs,
                  firstModelResponseMs: report.executionDiagnostics.firstModelResponseMs,
                  toolCallCount: report.executionDiagnostics.toolCallCount,
                  toolNames: report.executionDiagnostics.toolNames.map((item) =>
                    redactText(item, extraSecrets),
                  ),
                  hasFinalResultEvent: report.executionDiagnostics.hasFinalResultEvent,
                  streamIncomplete: report.executionDiagnostics.streamIncomplete,
                  launchSummary: {
                    outputFormat: report.executionDiagnostics.launchSummary.outputFormat,
                    cliFlags: report.executionDiagnostics.launchSummary.cliFlags.map((flag) =>
                      redactText(flag, extraSecrets),
                    ),
                    envVarNames: report.executionDiagnostics.launchSummary.envVarNames.map((key) =>
                      redactText(key, extraSecrets),
                    ),
                  },
                  ...(report.executionDiagnostics.apiError !== undefined
                    ? {
                        apiError:
                          report.executionDiagnostics.apiError === null
                            ? null
                            : {
                                httpStatus: report.executionDiagnostics.apiError.httpStatus,
                                errorType:
                                  report.executionDiagnostics.apiError.errorType === null
                                    ? null
                                    : redactText(
                                        report.executionDiagnostics.apiError.errorType,
                                        extraSecrets,
                                      ),
                                errorCode:
                                  report.executionDiagnostics.apiError.errorCode === null
                                    ? null
                                    : redactText(
                                        report.executionDiagnostics.apiError.errorCode,
                                        extraSecrets,
                                      ),
                                terminalReason:
                                  report.executionDiagnostics.apiError.terminalReason === null
                                    ? null
                                    : redactText(
                                        report.executionDiagnostics.apiError.terminalReason,
                                        extraSecrets,
                                      ),
                                message: redactText(
                                  report.executionDiagnostics.apiError.message,
                                  extraSecrets,
                                ),
                                source: report.executionDiagnostics.apiError.source,
                              },
                      }
                    : {}),
                  ...(report.executionDiagnostics.retrySummary !== undefined
                    ? {
                        retrySummary:
                          report.executionDiagnostics.retrySummary === null
                            ? null
                            : {
                                cliInternalRetryCount:
                                  report.executionDiagnostics.retrySummary.cliInternalRetryCount,
                                cliInternalMaxRetries:
                                  report.executionDiagnostics.retrySummary.cliInternalMaxRetries,
                                cliInternalPlannedDelayMs:
                                  report.executionDiagnostics.retrySummary
                                    .cliInternalPlannedDelayMs,
                                orchestratorRetryCount:
                                  report.executionDiagnostics.retrySummary.orchestratorRetryCount,
                                lastRetryErrorStatus:
                                  report.executionDiagnostics.retrySummary.lastRetryErrorStatus,
                                lastRetryError:
                                  report.executionDiagnostics.retrySummary.lastRetryError === null
                                    ? null
                                    : redactText(
                                        report.executionDiagnostics.retrySummary.lastRetryError,
                                        extraSecrets,
                                      ),
                              },
                      }
                    : {}),
                },
        }
      : {}),
  };
}

function sanitizeModelVerificationSummary(
  model: ModelVerificationSummary,
  extraSecrets?: readonly string[],
): ModelVerificationSummary {
  return {
    requestedModel:
      model.requestedModel === null ? null : redactText(model.requestedModel, extraSecrets),
    returnedModel:
      model.returnedModel === null ? null : redactText(model.returnedModel, extraSecrets),
    verifiedUpstreamModel:
      model.verifiedUpstreamModel === null
        ? null
        : redactText(model.verifiedUpstreamModel, extraSecrets),
    expectedModelFamily:
      model.expectedModelFamily === null
        ? null
        : redactText(model.expectedModelFamily, extraSecrets),
    verificationStatus: model.verificationStatus,
    verificationReason: redactText(model.verificationReason, extraSecrets),
  };
}

function sanitizeIsolationReportSummary(
  isolation: IsolationReportSummary,
  extraSecrets?: readonly string[],
): IsolationReportSummary {
  return {
    requestedMode: isolation.requestedMode,
    effectiveMode: isolation.effectiveMode,
    cliPermissionRestrictionsEnforced: isolation.cliPermissionRestrictionsEnforced,
    osSandboxEnforced: isolation.osSandboxEnforced,
    osSandboxAppliesToActor: isolation.osSandboxAppliesToActor,
    osSandboxAppliesToCandidateVerification: isolation.osSandboxAppliesToCandidateVerification,
    gaps: isolation.gaps.map((gap) => redactText(gap, extraSecrets)),
  };
}

function sanitizeRoleParticipantSummary(
  participant: RoleParticipantSummary,
  extraSecrets?: readonly string[],
): RoleParticipantSummary {
  return {
    role: participant.role,
    runId: participant.runId,
    adapterName: participant.adapterName,
    cliVersion:
      participant.cliVersion === null ? null : redactText(participant.cliVersion, extraSecrets),
    executionMode: participant.executionMode,
    isAi: participant.isAi,
    connectionName:
      participant.connectionName === null
        ? null
        : redactText(participant.connectionName, extraSecrets),
    connectionProvider:
      participant.connectionProvider === null
        ? null
        : redactText(participant.connectionProvider, extraSecrets),
    ...(participant.authType !== undefined
      ? {
          authType:
            participant.authType === null
              ? null
              : redactText(participant.authType, extraSecrets),
        }
      : {}),
    ...(participant.billingMode !== undefined ? { billingMode: participant.billingMode } : {}),
    model: sanitizeModelVerificationSummary(participant.model, extraSecrets),
    canonicalModelFamily:
      participant.canonicalModelFamily === null
        ? null
        : redactText(participant.canonicalModelFamily, extraSecrets),
    usage: { ...participant.usage },
    cost: { ...participant.cost },
    durationMs: participant.durationMs,
  };
}

function sanitizeStructuredReviewOutput(
  review: StructuredReviewOutput,
  extraSecrets?: readonly string[],
): StructuredReviewOutput {
  return {
    verdict: review.verdict,
    summary: redactText(review.summary, extraSecrets),
    findings: review.findings.map((finding) => ({
      severity: finding.severity,
      filePath: finding.filePath === null ? null : redactText(finding.filePath, extraSecrets),
      line: finding.line,
      description: redactText(finding.description, extraSecrets),
      reproductionBasis: redactText(finding.reproductionBasis, extraSecrets),
      recommendation: redactText(finding.recommendation, extraSecrets),
    })),
    unverifiedItems: review.unverifiedItems.map((item) => redactText(item, extraSecrets)),
    checkedCriteria: review.checkedCriteria.map((item) => redactText(item, extraSecrets)),
    criteriaResults: review.criteriaResults.map((item) => ({
      criterionId: redactText(item.criterionId, extraSecrets),
      status: item.status,
      evidence: redactText(item.evidence, extraSecrets),
    })),
  };
}

export function sanitizeCrossReviewReport(
  report: CrossReviewReport,
  extraSecrets?: readonly string[],
): CrossReviewReport {
  return {
    schemaVersion: report.schemaVersion,
    reviewId: report.reviewId,
    developerRunId: report.developerRunId,
    ...(report.developerStatus !== undefined ? { developerStatus: report.developerStatus } : {}),
    ...(report.developerFailureCode !== undefined
      ? { developerFailureCode: report.developerFailureCode }
      : {}),
    ...(report.deliveryEligible !== undefined ? { deliveryEligible: report.deliveryEligible } : {}),
    ...(report.frozenDesignId !== undefined ? { frozenDesignId: report.frozenDesignId } : {}),
    ...(report.frozenRequirementSummary !== undefined
      ? { frozenRequirementSummary: redactText(report.frozenRequirementSummary, extraSecrets) }
      : {}),
    ...(report.frozenAcceptanceCriteria !== undefined
      ? {
          frozenAcceptanceCriteria: report.frozenAcceptanceCriteria.map((criterion) => ({
            id: redactText(criterion.id, extraSecrets),
            description: redactText(criterion.description, extraSecrets),
            ...(criterion.verificationMethod !== undefined
              ? { verificationMethod: redactText(criterion.verificationMethod, extraSecrets) }
              : {}),
          })),
        }
      : {}),
    ...(report.candidateDigestVersion !== undefined
      ? { candidateDigestVersion: report.candidateDigestVersion }
      : {}),
    candidateDigest: report.candidateDigest,
    status: report.status,
    failureCode: report.failureCode,
    startedAt: report.startedAt,
    finishedAt: report.finishedAt,
    durationMs: report.durationMs,
    isolationNotice: redactText(report.isolationNotice, extraSecrets),
    workspaceMode: report.workspaceMode,
    programmaticVerificationPassed: report.programmaticVerificationPassed,
    orchestratorDecision: redactText(report.orchestratorDecision, extraSecrets),
    developer: sanitizeRoleParticipantSummary(report.developer, extraSecrets),
    reviewer: sanitizeRoleParticipantSummary(report.reviewer, extraSecrets),
    reviewerExecution:
      report.reviewerExecution === null
        ? null
        : {
            ...report.reviewerExecution,
            executable: redactText(report.reviewerExecution.executable, extraSecrets),
          },
    reviewerIsolation: sanitizeIsolationReportSummary(report.reviewerIsolation, extraSecrets),
    readOnlyCheck:
      report.readOnlyCheck === null
        ? null
        : {
            enforced: report.readOnlyCheck.enforced,
            readOnlyIntact: report.readOnlyCheck.readOnlyIntact,
            changedFiles: report.readOnlyCheck.changedFiles.map((p) => redactText(p, extraSecrets)),
            addedFiles: report.readOnlyCheck.addedFiles.map((p) => redactText(p, extraSecrets)),
            modifiedFiles: report.readOnlyCheck.modifiedFiles.map((p) =>
              redactText(p, extraSecrets),
            ),
            deletedFiles: report.readOnlyCheck.deletedFiles.map((p) => redactText(p, extraSecrets)),
            symlinkViolations: report.readOnlyCheck.symlinkViolations.map((p) =>
              redactText(p, extraSecrets),
            ),
          },
    independence: {
      ...report.independence,
      developerCanonicalFamily:
        report.independence.developerCanonicalFamily === null
          ? null
          : redactText(report.independence.developerCanonicalFamily, extraSecrets),
      reviewerCanonicalFamily:
        report.independence.reviewerCanonicalFamily === null
          ? null
          : redactText(report.independence.reviewerCanonicalFamily, extraSecrets),
      reason: redactText(report.independence.reason, extraSecrets),
    },
    review:
      report.review === null
        ? null
        : sanitizeStructuredReviewOutput(report.review, extraSecrets),
    permissionDenials: report.permissionDenials.map((item) => redactText(item, extraSecrets)),
    ...(report.warnings !== undefined
      ? { warnings: report.warnings.map((item) => redactText(item, extraSecrets)) }
      : {}),
    sanitizedError:
      report.sanitizedError === null ? null : redactText(report.sanitizedError, extraSecrets),
    evidence: {
      reviewDir: report.evidence.reviewDir,
      reportPath: report.evidence.reportPath,
      reviewerStdoutPath: report.evidence.reviewerStdoutPath,
      reviewerStderrPath: report.evidence.reviewerStderrPath,
      reviewerPromptPath: report.evidence.reviewerPromptPath,
      developerReportPath: report.evidence.developerReportPath,
      candidateDiffPath: report.evidence.candidateDiffPath,
    },
  };
}

function sanitizeStructuredDesignOutput(
  design: StructuredDesignOutput,
  extraSecrets?: readonly string[],
): StructuredDesignOutput {
  return {
    status: design.status,
    requirementSummary: redactText(design.requirementSummary, extraSecrets),
    technicalPlan: redactText(design.technicalPlan, extraSecrets),
    modificationScope: design.modificationScope.map((item) => redactText(item, extraSecrets)),
    nonGoals: design.nonGoals.map((item) => redactText(item, extraSecrets)),
    risks: design.risks.map((item) => redactText(item, extraSecrets)),
    openQuestions: design.openQuestions.map((item) => redactText(item, extraSecrets)),
    acceptanceCriteria: design.acceptanceCriteria.map((criterion) => ({
      id: redactText(criterion.id, extraSecrets),
      description: redactText(criterion.description, extraSecrets),
      ...(criterion.verificationMethod !== undefined
        ? { verificationMethod: redactText(criterion.verificationMethod, extraSecrets) }
        : {}),
    })),
  };
}

export function sanitizeDesignReport(
  report: DesignReport,
  extraSecrets?: readonly string[],
): DesignReport {
  return {
    schemaVersion: report.schemaVersion,
    designId: report.designId,
    status: report.status,
    designReadiness: report.designReadiness,
    failureCode: report.failureCode,
    startedAt: report.startedAt,
    finishedAt: report.finishedAt,
    durationMs: report.durationMs,
    isolationNotice: redactText(report.isolationNotice, extraSecrets),
    workspaceMode: report.workspaceMode,
    requirement: redactText(report.requirement, extraSecrets),
    projectGuidelines: redactText(report.projectGuidelines, extraSecrets),
    baselineFiles: report.baselineFiles.map((item) => redactText(item, extraSecrets)),
    orchestratorDecision: redactText(report.orchestratorDecision, extraSecrets),
    designer: sanitizeRoleParticipantSummary(report.designer, extraSecrets),
    designerExecution:
      report.designerExecution === null
        ? null
        : {
            ...report.designerExecution,
            executable: redactText(report.designerExecution.executable, extraSecrets),
          },
    designerIsolation: sanitizeIsolationReportSummary(report.designerIsolation, extraSecrets),
    readOnlyCheck:
      report.readOnlyCheck === null
        ? null
        : {
            enforced: report.readOnlyCheck.enforced,
            readOnlyIntact: report.readOnlyCheck.readOnlyIntact,
            changedFiles: report.readOnlyCheck.changedFiles.map((p) => redactText(p, extraSecrets)),
            addedFiles: report.readOnlyCheck.addedFiles.map((p) => redactText(p, extraSecrets)),
            modifiedFiles: report.readOnlyCheck.modifiedFiles.map((p) =>
              redactText(p, extraSecrets),
            ),
            deletedFiles: report.readOnlyCheck.deletedFiles.map((p) => redactText(p, extraSecrets)),
            symlinkViolations: report.readOnlyCheck.symlinkViolations.map((p) =>
              redactText(p, extraSecrets),
            ),
          },
    design:
      report.design === null ? null : sanitizeStructuredDesignOutput(report.design, extraSecrets),
    permissionDenials: report.permissionDenials.map((item) => redactText(item, extraSecrets)),
    ...(report.warnings !== undefined
      ? { warnings: report.warnings.map((item) => redactText(item, extraSecrets)) }
      : {}),
    sanitizedError:
      report.sanitizedError === null ? null : redactText(report.sanitizedError, extraSecrets),
    evidence: {
      designDir: report.evidence.designDir,
      reportPath: report.evidence.reportPath,
      designerStdoutPath: report.evidence.designerStdoutPath,
      designerStderrPath: report.evidence.designerStderrPath,
      designerPromptPath: report.evidence.designerPromptPath,
    },
  };
}

function sanitizeCollabRoleLedgerEntry(
  entry: CollabRoleLedgerEntry,
  extraSecrets?: readonly string[],
): CollabRoleLedgerEntry {
  return {
    role: entry.role,
    executed: entry.executed,
    status: entry.status,
    failureCode: entry.failureCode,
    participant:
      entry.participant === null
        ? null
        : sanitizeRoleParticipantSummary(entry.participant, extraSecrets),
    reportPath: entry.reportPath,
  };
}

export function sanitizeCollabReport(
  report: CollabReport,
  extraSecrets?: readonly string[],
): CollabReport {
  return {
    schemaVersion: report.schemaVersion,
    collabId: report.collabId,
    status: report.status,
    deliveryEligible: report.deliveryEligible,
    stoppedAtStage: report.stoppedAtStage,
    failureCode: report.failureCode,
    startedAt: report.startedAt,
    finishedAt: report.finishedAt,
    durationMs: report.durationMs,
    isolationNotice: redactText(report.isolationNotice, extraSecrets),
    workspaceMode: report.workspaceMode,
    requestedIndependencePolicy: report.requestedIndependencePolicy,
    orchestratorDecision: redactText(report.orchestratorDecision, extraSecrets),
    roles: {
      designer: sanitizeCollabRoleLedgerEntry(report.roles.designer, extraSecrets),
      developer: sanitizeCollabRoleLedgerEntry(report.roles.developer, extraSecrets),
      reviewer: sanitizeCollabRoleLedgerEntry(report.roles.reviewer, extraSecrets),
    },
    sharedAcceptanceBasis: {
      designId: report.sharedAcceptanceBasis.designId,
      requirementSummary:
        report.sharedAcceptanceBasis.requirementSummary === null
          ? null
          : redactText(report.sharedAcceptanceBasis.requirementSummary, extraSecrets),
      criterionIds: report.sharedAcceptanceBasis.criterionIds.map((id) =>
        redactText(id, extraSecrets),
      ),
      developerMatchedDesign: report.sharedAcceptanceBasis.developerMatchedDesign,
      reviewerMatchedDesign: report.sharedAcceptanceBasis.reviewerMatchedDesign,
    },
    programmaticVerification: { ...report.programmaticVerification },
    independence:
      report.independence === null
        ? null
        : {
            ...report.independence,
            developerCanonicalFamily:
              report.independence.developerCanonicalFamily === null
                ? null
                : redactText(report.independence.developerCanonicalFamily, extraSecrets),
            reviewerCanonicalFamily:
              report.independence.reviewerCanonicalFamily === null
                ? null
                : redactText(report.independence.reviewerCanonicalFamily, extraSecrets),
            reason: redactText(report.independence.reason, extraSecrets),
          },
    totals: { ...report.totals },
    ...(report.warnings !== undefined
      ? { warnings: report.warnings.map((item) => redactText(item, extraSecrets)) }
      : {}),
    sanitizedError:
      report.sanitizedError === null ? null : redactText(report.sanitizedError, extraSecrets),
    evidence: {
      collabDir: report.evidence.collabDir,
      reportPath: report.evidence.reportPath,
      designReportPath: report.evidence.designReportPath,
      developerReportPath: report.evidence.developerReportPath,
      reviewReportPath: report.evidence.reviewReportPath,
    },
  };
}
