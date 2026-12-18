import path from "node:path";
import {
  isRecord,
  isSafeEvidenceFilePath,
  isSafeRelativePosixPath,
  isSafeRunId,
  type ActorProtocolOutput,
  type AssertionCaseResult,
  type AssertionRunResult,
  type EvidencePaths,
  type RunReport,
  type WorkspaceDiffSummary,
} from "./types.js";

const REDACTED = "[REDACTED]";

const SECRET_PATTERNS: readonly RegExp[] = [
  // Private key blocks
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  // Provider-style prefixes (Anthropic, OpenAI, Google/Gemini, GitHub, Slack, Feishu-like)
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{8,}\b/g,
  /\bAIza[0-9A-Za-z_-]{10,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9_]{8,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{10,}\b/g,
  /\bcli_[A-Za-z0-9]{10,}\b/g,
  // Bearer / Basic Authorization headers
  /(\bAuthorization\s*:\s*(?:Bearer|Basic|Token)\s+)[^\s"'`,;]+/gi,
  /(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  // Key/value pairs in logs, env dumps, or JSON (including quoted JSON keys)
  /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret[_-]?key|client[_-]?secret|gemini[_-]?api[_-]?key|anthropic[_-]?api[_-]?key|openai[_-]?api[_-]?key|password|passwd|token|secret)["']?\s*[:=]\s*["']?)[^\s"'`,;}\]]+/gi,
  // Explicit synthetic test secret markers
  /\b(?:FAKE|TEST)_SECRET_[A-Za-z0-9_-]+\b/g,
];

export function redactText(input: string): string {
  let result = input;
  for (const pattern of SECRET_PATTERNS) {
    result = result.replace(pattern, (...args: unknown[]) => {
      const fullMatch = typeof args[0] === "string" ? args[0] : "";
      const group1 = typeof args[1] === "string" ? args[1] : undefined;
      if (group1 !== undefined && fullMatch.startsWith(group1)) {
        return `${group1}${REDACTED}`;
      }
      return REDACTED;
    });
  }
  return result;
}

export function redactUnknown(value: unknown): unknown {
  if (typeof value === "string") {
    return redactText(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactUnknown(item));
  }
  if (typeof value === "object" && value !== null) {
    const output: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value)) {
      output[key] = redactUnknown(val);
    }
    return output;
  }
  return value;
}

function redactUniqueStrings(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of items) {
    const sanitized = redactText(item);
    if (!seen.has(sanitized)) {
      seen.add(sanitized);
      result.push(sanitized);
    }
  }
  return result;
}

export function sanitizeActorClaim(claim: ActorProtocolOutput): ActorProtocolOutput {
  return {
    source: claim.source,
    isAi: claim.isAi,
    scenario: claim.scenario,
    claimedStatus: claim.claimedStatus,
    summary: redactText(claim.summary),
    modifiedFiles: claim.modifiedFiles.map((file) => redactText(file)),
  };
}

function sanitizeAssertionCase(testCase: AssertionCaseResult): AssertionCaseResult {
  return {
    name: redactText(testCase.name),
    passed: testCase.passed,
    expected: redactText(testCase.expected),
    actual: redactText(testCase.actual),
    message: testCase.message === null ? null : redactText(testCase.message),
  };
}

export function sanitizeAssertionRunResult(result: AssertionRunResult): AssertionRunResult {
  return {
    phase: result.phase,
    status: result.status,
    totalTests: result.totalTests,
    passedTests: result.passedTests,
    failedTests: result.failedTests,
    exitCode: result.exitCode,
    signal: result.signal,
    durationMs: result.durationMs,
    cases: result.cases.map(sanitizeAssertionCase),
    error: result.error === null ? null : redactText(result.error),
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
    actorStdoutPath: normalizeField(evidence["actorStdoutPath"]),
    actorStderrPath: normalizeField(evidence["actorStderrPath"]),
    diffPath: normalizeField(evidence["diffPath"]),
    baselineVerifierPath: normalizeField(evidence["baselineVerifierPath"]),
    candidateVerifierPath: normalizeField(evidence["candidateVerifierPath"]),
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

function sanitizeEvidencePaths(evidence: EvidencePaths, runId: string): EvidencePaths {
  const rawRunDir = evidence.runDir;
  const safeRunDir =
    rawRunDir === runId || isSafeLegacyRunDir(runId, rawRunDir) ? runId : redactText(rawRunDir);
  const sanitizeFile = (value: string): string =>
    normalizeEvidenceFilePath(runId, rawRunDir, value) ?? redactText(value);
  const sanitizeNullableFile = (value: string | null): string | null =>
    value === null ? null : sanitizeFile(value);

  return {
    runDir: safeRunDir,
    reportPath: sanitizeFile(evidence.reportPath),
    actorStdoutPath: sanitizeNullableFile(evidence.actorStdoutPath),
    actorStderrPath: sanitizeNullableFile(evidence.actorStderrPath),
    diffPath: sanitizeNullableFile(evidence.diffPath),
    baselineVerifierPath: sanitizeNullableFile(evidence.baselineVerifierPath),
    candidateVerifierPath: sanitizeNullableFile(evidence.candidateVerifierPath),
  };
}

export function sanitizeWorkspaceDiffSummary(
  diff: WorkspaceDiffSummary,
  context?: { readonly runId: string; readonly rawRunDir: string },
): WorkspaceDiffSummary {
  const addedFiles = redactUniqueStrings(diff.addedFiles);
  const modifiedFiles = redactUniqueStrings(diff.modifiedFiles);
  const deletedFiles = redactUniqueStrings(diff.deletedFiles);
  const changedFiles = redactUniqueStrings([...addedFiles, ...modifiedFiles, ...deletedFiles]);
  const changedSet = new Set(changedFiles);
  const unauthorizedPaths = redactUniqueStrings(diff.unauthorizedPaths).filter((item) =>
    changedSet.has(item),
  );
  let sanitizedDiffPath: string | null = null;
  if (diff.diffPath !== null) {
    if (context !== undefined) {
      sanitizedDiffPath =
        normalizeEvidenceFilePath(context.runId, context.rawRunDir, diff.diffPath) ??
        redactText(diff.diffPath);
    } else if (isSafeRelativePosixPath(diff.diffPath)) {
      sanitizedDiffPath = diff.diffPath;
    } else {
      sanitizedDiffPath = redactText(diff.diffPath);
    }
  }
  return {
    allowedPaths: diff.allowedPaths.map((item) => redactText(item)),
    changedFiles,
    addedFiles,
    modifiedFiles,
    deletedFiles,
    unauthorizedPaths,
    symlinkViolations: diff.symlinkViolations.map((item) => redactText(item)),
    diffPath: sanitizedDiffPath,
  };
}

export function sanitizeRunReport(report: RunReport): RunReport {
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
    actorExecution: report.actorExecution,
    actorClaim: report.actorClaim === null ? null : sanitizeActorClaim(report.actorClaim),
    baselineAssertions:
      report.baselineAssertions === null
        ? null
        : sanitizeAssertionRunResult(report.baselineAssertions),
    candidateAssertions:
      report.candidateAssertions === null
        ? null
        : sanitizeAssertionRunResult(report.candidateAssertions),
    changes:
      report.changes === null
        ? null
        : sanitizeWorkspaceDiffSummary(report.changes, evidenceContext),
    sanitizedError: report.sanitizedError === null ? null : redactText(report.sanitizedError),
    evidence: sanitizeEvidencePaths(report.evidence, report.runId),
  };
}
