import path from "node:path";

export type RunSource = "mock";

export const RUN_STATUSES = ["passed", "failed", "timed_out", "cancelled", "blocked"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export const FAILURE_CODES = [
  "real_repo_rejected",
  "writer_busy",
  "writer_blocked_unconfirmed_exit",
  "baseline_unexpectedly_passed",
  "executable_not_found",
  "spawn_error",
  "non_zero_exit",
  "timed_out",
  "cancelled",
  "exit_unconfirmed",
  "corrupted_output",
  "out_of_bounds_modification",
  "symlink_escape",
  "zero_tests",
  "assertion_failed",
  "verifier_error",
] as const;
export type FailureCode = (typeof FAILURE_CODES)[number];

export const ASSERTION_STATUSES = ["passed", "failed", "zero_tests", "cancelled", "error"] as const;
export type AssertionStatus = (typeof ASSERTION_STATUSES)[number];

const BLOCKED_FAILURE_CODES: ReadonlySet<FailureCode> = new Set<FailureCode>([
  "real_repo_rejected",
  "writer_busy",
  "writer_blocked_unconfirmed_exit",
  "exit_unconfirmed",
]);

const FAILED_FAILURE_CODES: ReadonlySet<FailureCode> = new Set<FailureCode>([
  "baseline_unexpectedly_passed",
  "executable_not_found",
  "spawn_error",
  "non_zero_exit",
  "corrupted_output",
  "out_of_bounds_modification",
  "symlink_escape",
  "zero_tests",
  "assertion_failed",
  "verifier_error",
]);

export type MockScenario =
  | "fix_valid"
  | "no_change"
  | "wrong_implementation"
  | "non_zero_exit"
  | "corrupted_output"
  | "hang_with_child"
  | "extra_file"
  | "symlink_escape"
  | "secret_in_logs";

export const MOCK_SCENARIOS: readonly MockScenario[] = [
  "fix_valid",
  "no_change",
  "wrong_implementation",
  "non_zero_exit",
  "corrupted_output",
  "hang_with_child",
  "extra_file",
  "symlink_escape",
  "secret_in_logs",
] as const;

export function isMockScenario(value: string): value is MockScenario {
  return (MOCK_SCENARIOS as readonly string[]).includes(value);
}

export function isRunStatus(value: unknown): value is RunStatus {
  return typeof value === "string" && (RUN_STATUSES as readonly string[]).includes(value);
}

export function isFailureCode(value: unknown): value is FailureCode {
  return typeof value === "string" && (FAILURE_CODES as readonly string[]).includes(value);
}

export function isAssertionStatus(value: unknown): value is AssertionStatus {
  return typeof value === "string" && (ASSERTION_STATUSES as readonly string[]).includes(value);
}

export interface ActorProtocolOutput {
  readonly source: "mock";
  readonly isAi: false;
  readonly scenario: MockScenario;
  readonly claimedStatus: "completed" | "failed";
  readonly summary: string;
  readonly modifiedFiles: readonly string[];
}

export interface ProcessExecutionSummary {
  readonly executable: string;
  readonly pid: number | null;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly cancelled: boolean;
  readonly exitConfirmed: boolean;
  readonly outputTruncated: boolean;
  readonly durationMs: number;
  readonly spawnErrorCode: string | null;
}

export interface AssertionCaseResult {
  readonly name: string;
  readonly passed: boolean;
  readonly expected: string;
  readonly actual: string;
  readonly message: string | null;
}

export interface AssertionRunResult {
  readonly phase: "baseline" | "candidate";
  readonly status: AssertionStatus;
  readonly totalTests: number;
  readonly passedTests: number;
  readonly failedTests: number;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly durationMs: number;
  readonly cases: readonly AssertionCaseResult[];
  readonly error: string | null;
}

export interface WorkspaceDiffSummary {
  readonly allowedPaths: readonly string[];
  readonly changedFiles: readonly string[];
  readonly addedFiles: readonly string[];
  readonly modifiedFiles: readonly string[];
  readonly deletedFiles: readonly string[];
  readonly unauthorizedPaths: readonly string[];
  readonly symlinkViolations: readonly string[];
  readonly diffPath: string | null;
}

export interface EvidencePaths {
  readonly runDir: string;
  readonly reportPath: string;
  readonly actorStdoutPath: string | null;
  readonly actorStderrPath: string | null;
  readonly diffPath: string | null;
  readonly baselineVerifierPath: string | null;
  readonly candidateVerifierPath: string | null;
}

export interface RunReport {
  readonly schemaVersion: "v01-a.1";
  readonly runId: string;
  readonly source: RunSource;
  readonly isAi: false;
  readonly scenario: MockScenario;
  readonly status: RunStatus;
  readonly failureCode: FailureCode | null;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  readonly isolationNotice: string;
  readonly workspaceMode: "disposable_temp_fixture";
  readonly actorExecution: ProcessExecutionSummary | null;
  readonly actorClaim: ActorProtocolOutput | null;
  readonly baselineAssertions: AssertionRunResult | null;
  readonly candidateAssertions: AssertionRunResult | null;
  readonly changes: WorkspaceDiffSummary | null;
  readonly sanitizedError: string | null;
  readonly evidence: EvidencePaths;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const SAFE_RUN_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

export function isSafeRunId(value: unknown): value is string {
  return typeof value === "string" && SAFE_RUN_ID_PATTERN.test(value);
}

export function isSafeRelativePosixPath(value: string): boolean {
  if (value.length === 0) {
    return false;
  }
  if (value.includes("\0") || value.includes("\\")) {
    return false;
  }
  if (path.posix.isAbsolute(value) || path.win32.isAbsolute(value)) {
    return false;
  }
  const segments = value.split("/");
  return segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

export function isSafeEvidenceFilePath(runId: string, value: string): boolean {
  if (!isSafeRunId(runId) || !isSafeRelativePosixPath(value)) {
    return false;
  }
  return value.startsWith(`${runId}/`) && value.length > runId.length + 1;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isNullableNonEmptyString(value: unknown): value is string | null {
  return value === null || isNonEmptyString(value);
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item): item is string => typeof item === "string");
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

const ISO_UTC_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

function isValidIsoTimestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    ISO_UTC_TIMESTAMP_PATTERN.test(value) &&
    !Number.isNaN(Date.parse(value))
  );
}

function isActorProtocolOutput(value: unknown): value is ActorProtocolOutput {
  if (!isRecord(value)) {
    return false;
  }
  const source = value["source"];
  const isAi = value["isAi"];
  const scenario = value["scenario"];
  const claimedStatus = value["claimedStatus"];
  const summary = value["summary"];
  const modifiedFiles = value["modifiedFiles"];

  return (
    source === "mock" &&
    isAi === false &&
    typeof scenario === "string" &&
    isMockScenario(scenario) &&
    (claimedStatus === "completed" || claimedStatus === "failed") &&
    typeof summary === "string" &&
    isStringArray(modifiedFiles)
  );
}

export function parseActorProtocolOutput(raw: string): ActorProtocolOutput | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    return null;
  }
  if (!isActorProtocolOutput(parsed)) {
    return null;
  }
  return {
    source: parsed.source,
    isAi: parsed.isAi,
    scenario: parsed.scenario,
    claimedStatus: parsed.claimedStatus,
    summary: parsed.summary,
    modifiedFiles: [...parsed.modifiedFiles],
  };
}

function isProcessExecutionSummary(value: unknown): value is ProcessExecutionSummary {
  if (!isRecord(value)) {
    return false;
  }
  const executable = value["executable"];
  const pid = value["pid"];
  const exitCode = value["exitCode"];
  const signal = value["signal"];
  const timedOut = value["timedOut"];
  const cancelled = value["cancelled"];
  const exitConfirmed = value["exitConfirmed"];
  const outputTruncated = value["outputTruncated"];
  const durationMs = value["durationMs"];
  const spawnErrorCode = value["spawnErrorCode"];

  if (!isNonEmptyString(executable)) {
    return false;
  }
  if (pid !== null && (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0)) {
    return false;
  }
  if (exitCode !== null && (typeof exitCode !== "number" || !Number.isInteger(exitCode) || exitCode < 0)) {
    return false;
  }
  if (!isNullableNonEmptyString(signal)) {
    return false;
  }
  if (exitCode !== null && signal !== null) {
    return false;
  }
  if (pid === null && (exitCode !== null || signal !== null)) {
    return false;
  }
  if (
    typeof timedOut !== "boolean" ||
    typeof cancelled !== "boolean" ||
    typeof exitConfirmed !== "boolean" ||
    typeof outputTruncated !== "boolean"
  ) {
    return false;
  }
  if (timedOut && cancelled) {
    return false;
  }
  if (!isNonNegativeFiniteNumber(durationMs)) {
    return false;
  }
  if (!isNullableNonEmptyString(spawnErrorCode)) {
    return false;
  }
  if (
    spawnErrorCode !== null &&
    (pid !== null || exitCode !== null || signal !== null || timedOut || cancelled)
  ) {
    return false;
  }
  return true;
}

function isAssertionCaseResult(value: unknown): value is AssertionCaseResult {
  if (!isRecord(value)) {
    return false;
  }
  return (
    isNonEmptyString(value["name"]) &&
    typeof value["passed"] === "boolean" &&
    typeof value["expected"] === "string" &&
    typeof value["actual"] === "string" &&
    (value["message"] === null || typeof value["message"] === "string")
  );
}

function isAssertionRunResult(
  value: unknown,
  expectedPhase: "baseline" | "candidate",
): value is AssertionRunResult {
  if (!isRecord(value)) {
    return false;
  }
  const phase = value["phase"];
  const status = value["status"];
  const totalTests = value["totalTests"];
  const passedTests = value["passedTests"];
  const failedTests = value["failedTests"];
  const exitCode = value["exitCode"];
  const signal = value["signal"];
  const durationMs = value["durationMs"];
  const cases = value["cases"];
  const error = value["error"];

  if (phase !== expectedPhase || !isAssertionStatus(status)) {
    return false;
  }
  if (
    !isNonNegativeInteger(totalTests) ||
    !isNonNegativeInteger(passedTests) ||
    !isNonNegativeInteger(failedTests)
  ) {
    return false;
  }
  if (passedTests + failedTests !== totalTests) {
    return false;
  }
  if (exitCode !== null && (typeof exitCode !== "number" || !Number.isInteger(exitCode) || exitCode < 0)) {
    return false;
  }
  if (!isNullableNonEmptyString(signal)) {
    return false;
  }
  if (exitCode !== null && signal !== null) {
    return false;
  }
  if (!isNonNegativeFiniteNumber(durationMs)) {
    return false;
  }
  if (!Array.isArray(cases) || cases.length !== totalTests || !cases.every(isAssertionCaseResult)) {
    return false;
  }
  if (error !== null && typeof error !== "string") {
    return false;
  }

  let countedPassed = 0;
  let countedFailed = 0;
  for (const item of cases) {
    if (item.passed) {
      countedPassed += 1;
    } else {
      countedFailed += 1;
    }
  }
  if (countedPassed !== passedTests || countedFailed !== failedTests) {
    return false;
  }

  switch (status) {
    case "passed":
      return (
        totalTests > 0 &&
        failedTests === 0 &&
        passedTests === totalTests &&
        exitCode === 0 &&
        signal === null &&
        error === null
      );
    case "failed":
      return totalTests > 0 && (failedTests > 0 || exitCode !== 0 || signal !== null);
    case "zero_tests":
      return totalTests === 0 && passedTests === 0 && failedTests === 0;
    case "cancelled":
      return totalTests === 0 && passedTests === 0 && failedTests === 0;
    case "error":
      return typeof error === "string" && error.length > 0;
  }
}

function isAllowedWorkspacePath(relPath: string, allowedSet: ReadonlySet<string>): boolean {
  if (!isSafeRelativePosixPath(relPath)) {
    return false;
  }
  return allowedSet.has(relPath);
}

function isWorkspaceDiffSummary(value: unknown): value is WorkspaceDiffSummary {
  if (!isRecord(value)) {
    return false;
  }
  const allowedPaths = value["allowedPaths"];
  const changedFiles = value["changedFiles"];
  const addedFiles = value["addedFiles"];
  const modifiedFiles = value["modifiedFiles"];
  const deletedFiles = value["deletedFiles"];
  const unauthorizedPaths = value["unauthorizedPaths"];
  const symlinkViolations = value["symlinkViolations"];
  const diffPath = value["diffPath"];

  if (
    !isStringArray(allowedPaths) ||
    !isStringArray(changedFiles) ||
    !isStringArray(addedFiles) ||
    !isStringArray(modifiedFiles) ||
    !isStringArray(deletedFiles) ||
    !isStringArray(unauthorizedPaths) ||
    !isStringArray(symlinkViolations) ||
    (diffPath !== null && (typeof diffPath !== "string" || !isSafeRelativePosixPath(diffPath)))
  ) {
    return false;
  }

  const allowedSet = new Set<string>();
  for (const allowedPath of allowedPaths) {
    if (!isSafeRelativePosixPath(allowedPath) || allowedSet.has(allowedPath)) {
      return false;
    }
    allowedSet.add(allowedPath);
  }

  const changedSet = new Set(changedFiles);
  if (changedSet.size !== changedFiles.length) {
    return false;
  }
  const addedSet = new Set(addedFiles);
  const modifiedSet = new Set(modifiedFiles);
  const deletedSet = new Set(deletedFiles);
  if (
    addedSet.size !== addedFiles.length ||
    modifiedSet.size !== modifiedFiles.length ||
    deletedSet.size !== deletedFiles.length
  ) {
    return false;
  }
  if (addedFiles.length + modifiedFiles.length + deletedFiles.length !== changedSet.size) {
    return false;
  }
  const unionSet = new Set<string>([...addedFiles, ...modifiedFiles, ...deletedFiles]);
  if (unionSet.size !== changedSet.size) {
    return false;
  }
  for (const item of unionSet) {
    if (!changedSet.has(item)) {
      return false;
    }
  }

  // Independently verify unauthorizedPaths against allowedPaths.
  const unauthorizedSet = new Set(unauthorizedPaths);
  if (unauthorizedSet.size !== unauthorizedPaths.length) {
    return false;
  }
  const expectedUnauthorized = changedFiles.filter(
    (relPath) => !isAllowedWorkspacePath(relPath, allowedSet),
  );
  if (unauthorizedSet.size !== expectedUnauthorized.length) {
    return false;
  }
  for (const item of expectedUnauthorized) {
    if (!unauthorizedSet.has(item)) {
      return false;
    }
  }
  return true;
}

function isNullableSafeEvidenceFilePath(runId: string, value: unknown): value is string | null {
  return value === null || (typeof value === "string" && isSafeEvidenceFilePath(runId, value));
}

function isEvidencePaths(value: unknown, runId: string): value is EvidencePaths {
  if (!isRecord(value)) {
    return false;
  }
  const reportPath = value["reportPath"];
  return (
    value["runDir"] === runId &&
    typeof reportPath === "string" &&
    isSafeEvidenceFilePath(runId, reportPath) &&
    isNullableSafeEvidenceFilePath(runId, value["actorStdoutPath"]) &&
    isNullableSafeEvidenceFilePath(runId, value["actorStderrPath"]) &&
    isNullableSafeEvidenceFilePath(runId, value["diffPath"]) &&
    isNullableSafeEvidenceFilePath(runId, value["baselineVerifierPath"]) &&
    isNullableSafeEvidenceFilePath(runId, value["candidateVerifierPath"])
  );
}

export function isRunReport(value: unknown): value is RunReport {
  if (!isRecord(value)) {
    return false;
  }
  const schemaVersion = value["schemaVersion"];
  const runId = value["runId"];
  const source = value["source"];
  const isAi = value["isAi"];
  const scenario = value["scenario"];
  const status = value["status"];
  const failureCode = value["failureCode"];
  const startedAt = value["startedAt"];
  const finishedAt = value["finishedAt"];
  const durationMs = value["durationMs"];
  const isolationNotice = value["isolationNotice"];
  const workspaceMode = value["workspaceMode"];
  const actorExecution = value["actorExecution"];
  const actorClaim = value["actorClaim"];
  const baselineAssertions = value["baselineAssertions"];
  const candidateAssertions = value["candidateAssertions"];
  const changes = value["changes"];
  const sanitizedError = value["sanitizedError"];
  const evidence = value["evidence"];

  if (
    schemaVersion !== "v01-a.1" ||
    !isSafeRunId(runId) ||
    source !== "mock" ||
    isAi !== false ||
    typeof scenario !== "string" ||
    !isMockScenario(scenario) ||
    !isRunStatus(status) ||
    (failureCode !== null && !isFailureCode(failureCode)) ||
    !isValidIsoTimestamp(startedAt) ||
    !isValidIsoTimestamp(finishedAt) ||
    Date.parse(finishedAt) < Date.parse(startedAt) ||
    !isNonNegativeFiniteNumber(durationMs) ||
    !isNonEmptyString(isolationNotice) ||
    workspaceMode !== "disposable_temp_fixture" ||
    (actorExecution !== null && !isProcessExecutionSummary(actorExecution)) ||
    (actorClaim !== null && !isActorProtocolOutput(actorClaim)) ||
    (baselineAssertions !== null && !isAssertionRunResult(baselineAssertions, "baseline")) ||
    (candidateAssertions !== null && !isAssertionRunResult(candidateAssertions, "candidate")) ||
    (changes !== null && !isWorkspaceDiffSummary(changes)) ||
    (sanitizedError !== null && typeof sanitizedError !== "string") ||
    !isEvidencePaths(evidence, runId)
  ) {
    return false;
  }

  // Cross-field consistency checks
  if (actorClaim !== null && (actorExecution === null || actorClaim.scenario !== scenario)) {
    return false;
  }
  if (
    actorExecution === null &&
    (evidence.actorStdoutPath !== null || evidence.actorStderrPath !== null)
  ) {
    return false;
  }
  if (changes === null && evidence.diffPath !== null) {
    return false;
  }
  if (changes !== null && changes.diffPath !== evidence.diffPath) {
    return false;
  }
  if (baselineAssertions === null && evidence.baselineVerifierPath !== null) {
    return false;
  }
  if (candidateAssertions === null && evidence.candidateVerifierPath !== null) {
    return false;
  }

  switch (status) {
    case "passed": {
      if (
        failureCode !== null ||
        sanitizedError !== null ||
        actorExecution === null ||
        actorExecution.pid === null ||
        actorExecution.exitCode !== 0 ||
        actorExecution.signal !== null ||
        !actorExecution.exitConfirmed ||
        actorExecution.timedOut ||
        actorExecution.cancelled ||
        actorExecution.spawnErrorCode !== null ||
        actorClaim === null ||
        actorClaim.claimedStatus !== "completed" ||
        baselineAssertions === null ||
        baselineAssertions.status !== "failed" ||
        baselineAssertions.signal !== null ||
        candidateAssertions === null ||
        candidateAssertions.status !== "passed" ||
        candidateAssertions.exitCode !== 0 ||
        candidateAssertions.signal !== null ||
        changes === null ||
        changes.allowedPaths.length === 0 ||
        changes.changedFiles.length === 0 ||
        changes.unauthorizedPaths.length > 0 ||
        changes.symlinkViolations.length > 0 ||
        evidence.actorStdoutPath === null ||
        evidence.actorStderrPath === null ||
        evidence.diffPath === null ||
        evidence.baselineVerifierPath === null ||
        evidence.candidateVerifierPath === null ||
        changes.diffPath === null
      ) {
        return false;
      }
      const allowedSet = new Set(changes.allowedPaths);
      return changes.changedFiles.every((filePath) => isAllowedWorkspacePath(filePath, allowedSet));
    }
    case "timed_out":
      return failureCode === "timed_out" && typeof sanitizedError === "string" && sanitizedError.length > 0;
    case "cancelled":
      return failureCode === "cancelled" && typeof sanitizedError === "string" && sanitizedError.length > 0;
    case "blocked":
      return (
        failureCode !== null &&
        BLOCKED_FAILURE_CODES.has(failureCode) &&
        typeof sanitizedError === "string" &&
        sanitizedError.length > 0
      );
    case "failed":
      return (
        failureCode !== null &&
        FAILED_FAILURE_CODES.has(failureCode) &&
        typeof sanitizedError === "string" &&
        sanitizedError.length > 0
      );
  }
}
