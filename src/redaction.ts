import type {
  ActorProtocolOutput,
  AssertionCaseResult,
  AssertionRunResult,
  RunReport,
  WorkspaceDiffSummary,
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

export function sanitizeWorkspaceDiffSummary(diff: WorkspaceDiffSummary): WorkspaceDiffSummary {
  const addedFiles = redactUniqueStrings(diff.addedFiles);
  const modifiedFiles = redactUniqueStrings(diff.modifiedFiles);
  const deletedFiles = redactUniqueStrings(diff.deletedFiles);
  const changedFiles = redactUniqueStrings([...addedFiles, ...modifiedFiles, ...deletedFiles]);
  const changedSet = new Set(changedFiles);
  const unauthorizedPaths = redactUniqueStrings(diff.unauthorizedPaths).filter((item) =>
    changedSet.has(item),
  );
  return {
    allowedPaths: diff.allowedPaths.map((item) => redactText(item)),
    changedFiles,
    addedFiles,
    modifiedFiles,
    deletedFiles,
    unauthorizedPaths,
    symlinkViolations: diff.symlinkViolations.map((item) => redactText(item)),
    // Preserve actual local evidence path so callers can locate and inspect workspace.diff.
    diffPath: diff.diffPath,
  };
}

export function sanitizeRunReport(report: RunReport): RunReport {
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
    changes: report.changes === null ? null : sanitizeWorkspaceDiffSummary(report.changes),
    sanitizedError: report.sanitizedError === null ? null : redactText(report.sanitizedError),
    // Preserve local evidence paths untouched so persisted and in-memory reports remain traceable.
    evidence: { ...report.evidence },
  };
}
