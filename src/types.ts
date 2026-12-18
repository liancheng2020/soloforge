import path from "node:path";

export const RUN_SOURCES = ["mock", "claude_code_cli"] as const;
export type RunSource = (typeof RUN_SOURCES)[number];

export const EXECUTION_MODES = ["mock", "fake_cli", "real_cli", "legacy_unverified"] as const;
export type ExecutionMode = (typeof EXECUTION_MODES)[number];

export type AdapterName = RunSource;

export const AGENT_ROLES = ["developer", "designer", "tester", "reviewer"] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];

export const ASSERTION_PHASES = ["baseline", "candidate", "clean_replay"] as const;
export type AssertionPhase = (typeof ASSERTION_PHASES)[number];

export const DEFAULT_FIXTURE_ALLOWED_PATHS: readonly string[] = ["src/tags.mjs"] as const;

export const RUN_STATUSES = ["passed", "failed", "timed_out", "cancelled", "blocked"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export const FAILURE_CODES = [
  "real_repo_rejected",
  "real_execution_unauthorized",
  "untrusted_executable",
  "executable_identity_changed",
  "preflight_failed",
  "isolation_unsupported",
  "model_unverified",
  "writer_busy",
  "writer_blocked_unconfirmed_exit",
  "baseline_unexpectedly_passed",
  "executable_not_found",
  "spawn_error",
  "non_zero_exit",
  "permission_denied",
  "timed_out",
  "cancelled",
  "exit_unconfirmed",
  "corrupted_output",
  "invalid_text_response",
  "out_of_bounds_modification",
  "symlink_escape",
  "no_approved_changes",
  "zero_tests",
  "assertion_failed",
  "clean_replay_failed",
  "model_mismatch",
  "verifier_error",
] as const;
export type FailureCode = (typeof FAILURE_CODES)[number];

export const ASSERTION_STATUSES = ["passed", "failed", "zero_tests", "cancelled", "error"] as const;
export type AssertionStatus = (typeof ASSERTION_STATUSES)[number];

export const MODEL_VERIFICATION_STATUSES = [
  "verified",
  "simulated_unverified",
  "legacy_unverified",
  "unverified_gateway_echo",
  "unverified_alias",
  "unverified_missing_model",
  "alias_mismatch",
  "not_applicable",
] as const;
export type ModelVerificationStatus = (typeof MODEL_VERIFICATION_STATUSES)[number];

export const USAGE_DATA_SOURCES = [
  "cli_reported",
  "simulated_fake_cli",
  "legacy_unverified",
  "unknown",
  "not_applicable",
] as const;
export type UsageDataSource = (typeof USAGE_DATA_SOURCES)[number];

export const COST_BASES = [
  "verified_actual",
  "cli_reported",
  "cli_estimated",
  "simulated",
  "unknown",
  "not_applicable",
  "legacy_unverified",
] as const;
export type CostBasis = (typeof COST_BASES)[number];

export const ISOLATION_EFFECTIVE_MODES = ["strict_isolated", "supervised_degraded"] as const;
export type IsolationEffectiveMode = (typeof ISOLATION_EFFECTIVE_MODES)[number];

const BLOCKED_FAILURE_CODES: ReadonlySet<FailureCode> = new Set<FailureCode>([
  "real_repo_rejected",
  "real_execution_unauthorized",
  "untrusted_executable",
  "executable_identity_changed",
  "preflight_failed",
  "isolation_unsupported",
  "model_unverified",
  "writer_busy",
  "writer_blocked_unconfirmed_exit",
  "exit_unconfirmed",
]);

const FAILED_FAILURE_CODES: ReadonlySet<FailureCode> = new Set<FailureCode>([
  "baseline_unexpectedly_passed",
  "executable_not_found",
  "spawn_error",
  "non_zero_exit",
  "permission_denied",
  "corrupted_output",
  "invalid_text_response",
  "out_of_bounds_modification",
  "symlink_escape",
  "no_approved_changes",
  "zero_tests",
  "assertion_failed",
  "clean_replay_failed",
  "model_mismatch",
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

export type RunScenario = MockScenario | "natural_language_task";

export function isMockScenario(value: string): value is MockScenario {
  return (MOCK_SCENARIOS as readonly string[]).includes(value);
}

export function isRunScenario(value: unknown): value is RunScenario {
  return typeof value === "string" && (isMockScenario(value) || value === "natural_language_task");
}

export function isRunSource(value: unknown): value is RunSource {
  return typeof value === "string" && (RUN_SOURCES as readonly string[]).includes(value);
}

export function isExecutionMode(value: unknown): value is ExecutionMode {
  return typeof value === "string" && (EXECUTION_MODES as readonly string[]).includes(value);
}

export function isAgentRole(value: unknown): value is AgentRole {
  return typeof value === "string" && (AGENT_ROLES as readonly string[]).includes(value);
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

export function isModelVerificationStatus(value: unknown): value is ModelVerificationStatus {
  return (
    typeof value === "string" &&
    (MODEL_VERIFICATION_STATUSES as readonly string[]).includes(value)
  );
}

export function isUsageDataSource(value: unknown): value is UsageDataSource {
  return typeof value === "string" && (USAGE_DATA_SOURCES as readonly string[]).includes(value);
}

export function isCostBasis(value: unknown): value is CostBasis {
  return typeof value === "string" && (COST_BASES as readonly string[]).includes(value);
}

export function isIsolationEffectiveMode(value: unknown): value is IsolationEffectiveMode {
  return (
    typeof value === "string" &&
    (ISOLATION_EFFECTIVE_MODES as readonly string[]).includes(value)
  );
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
  readonly phase: AssertionPhase;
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
  readonly cleanReplayVerifierPath?: string | null;
}

export interface AdapterSummary {
  readonly name: AdapterName;
  readonly cliVersion: string | null;
  readonly executable: string | null;
}

export interface ModelVerificationSummary {
  readonly requestedModel: string | null;
  readonly returnedModel: string | null;
  readonly verifiedUpstreamModel: string | null;
  readonly expectedModelFamily: string | null;
  readonly verificationStatus: ModelVerificationStatus;
  readonly verificationReason: string;
}

export interface UsageSummary {
  readonly cliLaunchCount: number;
  readonly conversationTurns: number | null;
  readonly apiRequestCount: number | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadInputTokens: number | null;
  readonly cacheCreationInputTokens: number | null;
  readonly totalTokens: number | null;
  readonly source: UsageDataSource;
}

export interface CostSummary {
  readonly totalUsd: number | null;
  readonly currency: "USD";
  readonly source: UsageDataSource;
  readonly costBasis?: CostBasis;
  readonly cliReportedUsd?: number | null;
  readonly budgetCapUsd: number | null;
  readonly hardCapEnforced: boolean;
}

export interface IsolationReportSummary {
  readonly requestedMode: IsolationEffectiveMode;
  readonly effectiveMode: IsolationEffectiveMode | "blocked";
  readonly cliPermissionRestrictionsEnforced: boolean;
  readonly osSandboxEnforced: boolean;
  readonly osSandboxAppliesToActor: boolean;
  readonly osSandboxAppliesToCandidateVerification: boolean;
  readonly gaps: readonly string[];
}

export interface VerificationStagesSummary {
  readonly textResponseSucceeded: boolean;
  readonly codeModificationSucceeded: boolean;
  readonly taskVerificationSucceeded: boolean;
  readonly cleanReplaySucceeded: boolean;
}

export interface RunReportValidationConstraints {
  readonly allowedPaths?: readonly string[];
}

export interface RunReport {
  readonly schemaVersion: "v01-a.1" | "v01-b.1" | "v01-b.2";
  readonly runId: string;
  readonly source: RunSource;
  readonly isAi: boolean;
  readonly scenario: RunScenario;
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
  // V01-B1/B2 fields (required when schemaVersion === "v01-b.1" | "v01-b.2", omitted on historical v01-a.1 reports)
  readonly executionMode?: ExecutionMode;
  readonly role?: AgentRole;
  readonly connectionName?: string | null;
  readonly connectionProvider?: string | null;
  readonly adapter?: AdapterSummary;
  readonly model?: ModelVerificationSummary;
  readonly usage?: UsageSummary;
  readonly cost?: CostSummary;
  readonly isolationMode?: IsolationEffectiveMode | "blocked";
  readonly isolation?: IsolationReportSummary;
  readonly stages?: VerificationStagesSummary;
  readonly textResponse?: string | null;
  readonly permissionDenials?: readonly string[];
  readonly cleanReplayAssertions?: AssertionRunResult | null;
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
  expectedPhase: AssertionPhase,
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
  const actorStdoutPath = value["actorStdoutPath"];
  const actorStderrPath = value["actorStderrPath"];
  const diffPath = value["diffPath"];
  const baselineVerifierPath = value["baselineVerifierPath"];
  const candidateVerifierPath = value["candidateVerifierPath"];
  const cleanReplayVerifierPath = value["cleanReplayVerifierPath"];

  if (
    value["runDir"] !== runId ||
    typeof reportPath !== "string" ||
    !isSafeEvidenceFilePath(runId, reportPath) ||
    !isNullableSafeEvidenceFilePath(runId, actorStdoutPath) ||
    !isNullableSafeEvidenceFilePath(runId, actorStderrPath) ||
    !isNullableSafeEvidenceFilePath(runId, diffPath) ||
    !isNullableSafeEvidenceFilePath(runId, baselineVerifierPath) ||
    !isNullableSafeEvidenceFilePath(runId, candidateVerifierPath) ||
    (cleanReplayVerifierPath !== undefined &&
      !isNullableSafeEvidenceFilePath(runId, cleanReplayVerifierPath))
  ) {
    return false;
  }

  // Prevent evidence path reuse/mixing (e.g., baseline and candidate verifier paths must be distinct).
  const nonNullPaths = [
    reportPath,
    actorStdoutPath,
    actorStderrPath,
    diffPath,
    baselineVerifierPath,
    candidateVerifierPath,
    cleanReplayVerifierPath ?? null,
  ].filter((item): item is string => item !== null);
  return new Set(nonNullPaths).size === nonNullPaths.length;
}

function isNullableNonNegativeInteger(value: unknown): value is number | null {
  return value === null || isNonNegativeInteger(value);
}

function isNullableNonNegativeFiniteNumber(value: unknown): value is number | null {
  return value === null || isNonNegativeFiniteNumber(value);
}

function isAdapterSummary(value: unknown): value is AdapterSummary {
  if (!isRecord(value)) {
    return false;
  }
  return (
    isRunSource(value["name"]) &&
    isNullableNonEmptyString(value["cliVersion"]) &&
    isNullableNonEmptyString(value["executable"])
  );
}

function isModelVerificationSummary(value: unknown): value is ModelVerificationSummary {
  if (!isRecord(value)) {
    return false;
  }
  const requestedModel = value["requestedModel"];
  const returnedModel = value["returnedModel"];
  const verifiedUpstreamModel = value["verifiedUpstreamModel"];
  const expectedModelFamily = value["expectedModelFamily"];
  const verificationStatus = value["verificationStatus"];
  const verificationReason = value["verificationReason"];
  if (
    !isNullableNonEmptyString(requestedModel) ||
    !isNullableNonEmptyString(returnedModel) ||
    !isNullableNonEmptyString(verifiedUpstreamModel) ||
    !isNullableNonEmptyString(expectedModelFamily) ||
    !isModelVerificationStatus(verificationStatus) ||
    !isNonEmptyString(verificationReason)
  ) {
    return false;
  }
  if (verificationStatus === "verified" && verifiedUpstreamModel === null) {
    return false;
  }
  if (verificationStatus !== "verified" && verifiedUpstreamModel !== null) {
    return false;
  }
  return true;
}

function isUsageSummary(value: unknown): value is UsageSummary {
  if (!isRecord(value)) {
    return false;
  }
  const cliLaunchCount = value["cliLaunchCount"];
  const conversationTurns = value["conversationTurns"];
  const apiRequestCount = value["apiRequestCount"];
  const inputTokens = value["inputTokens"];
  const outputTokens = value["outputTokens"];
  const cacheReadInputTokens = value["cacheReadInputTokens"];
  const cacheCreationInputTokens = value["cacheCreationInputTokens"];
  const totalTokens = value["totalTokens"];
  const source = value["source"];

  if (
    !isNonNegativeInteger(cliLaunchCount) ||
    !isNullableNonNegativeInteger(conversationTurns) ||
    !isNullableNonNegativeInteger(apiRequestCount) ||
    !isNullableNonNegativeInteger(inputTokens) ||
    !isNullableNonNegativeInteger(outputTokens) ||
    !isNullableNonNegativeInteger(cacheReadInputTokens) ||
    !isNullableNonNegativeInteger(cacheCreationInputTokens) ||
    !isNullableNonNegativeInteger(totalTokens) ||
    !isUsageDataSource(source)
  ) {
    return false;
  }
  if (
    source === "unknown" &&
    (inputTokens !== null ||
      outputTokens !== null ||
      cacheReadInputTokens !== null ||
      cacheCreationInputTokens !== null ||
      totalTokens !== null)
  ) {
    return false;
  }
  return true;
}

function isCostSummary(value: unknown): value is CostSummary {
  if (!isRecord(value)) {
    return false;
  }
  const totalUsd = value["totalUsd"];
  const currency = value["currency"];
  const source = value["source"];
  const costBasis = value["costBasis"];
  const cliReportedUsd = value["cliReportedUsd"];
  const budgetCapUsd = value["budgetCapUsd"];
  const hardCapEnforced = value["hardCapEnforced"];
  if (
    !isNullableNonNegativeFiniteNumber(totalUsd) ||
    currency !== "USD" ||
    !isUsageDataSource(source) ||
    (costBasis !== undefined && !isCostBasis(costBasis)) ||
    (cliReportedUsd !== undefined && !isNullableNonNegativeFiniteNumber(cliReportedUsd)) ||
    !isNullableNonNegativeFiniteNumber(budgetCapUsd) ||
    typeof hardCapEnforced !== "boolean"
  ) {
    return false;
  }
  if (source === "unknown" && totalUsd !== null) {
    return false;
  }
  if (costBasis !== undefined) {
    if (costBasis === "unknown" && (source !== "unknown" || totalUsd !== null)) {
      return false;
    }
    if (costBasis === "not_applicable" && (source !== "not_applicable" || totalUsd !== null)) {
      return false;
    }
    if (costBasis === "simulated" && source !== "simulated_fake_cli") {
      return false;
    }
    if (costBasis === "legacy_unverified" && source !== "legacy_unverified") {
      return false;
    }
    if (costBasis === "cli_estimated") {
      if (source !== "unknown" || totalUsd !== null) {
        return false;
      }
      if (typeof cliReportedUsd !== "number") {
        return false;
      }
    }
    if (costBasis === "cli_reported" && (source !== "cli_reported" || totalUsd === null)) {
      return false;
    }
    if (costBasis === "verified_actual" && (source !== "cli_reported" || totalUsd === null)) {
      return false;
    }
  }
  return true;
}

function isIsolationReportSummary(value: unknown): value is IsolationReportSummary {
  if (!isRecord(value)) {
    return false;
  }
  const requestedMode = value["requestedMode"];
  const effectiveMode = value["effectiveMode"];
  const cliPerm = value["cliPermissionRestrictionsEnforced"];
  const osEnforced = value["osSandboxEnforced"];
  const osActor = value["osSandboxAppliesToActor"];
  const osVerify = value["osSandboxAppliesToCandidateVerification"];
  const gaps = value["gaps"];
  if (
    !isIsolationEffectiveMode(requestedMode) ||
    (effectiveMode !== "blocked" && !isIsolationEffectiveMode(effectiveMode)) ||
    typeof cliPerm !== "boolean" ||
    typeof osEnforced !== "boolean" ||
    typeof osActor !== "boolean" ||
    typeof osVerify !== "boolean" ||
    !isStringArray(gaps)
  ) {
    return false;
  }
  if (osEnforced && (!osActor || !osVerify)) {
    return false;
  }
  if (effectiveMode === "strict_isolated" && (!cliPerm || !osEnforced || !osActor || !osVerify)) {
    return false;
  }
  return true;
}

function isVerificationStagesSummary(value: unknown): value is VerificationStagesSummary {
  if (!isRecord(value)) {
    return false;
  }
  return (
    typeof value["textResponseSucceeded"] === "boolean" &&
    typeof value["codeModificationSucceeded"] === "boolean" &&
    typeof value["taskVerificationSucceeded"] === "boolean" &&
    typeof value["cleanReplaySucceeded"] === "boolean"
  );
}

export function isRunReport(
  value: unknown,
  constraints?: RunReportValidationConstraints,
): value is RunReport {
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

  const isV01A = schemaVersion === "v01-a.1";
  const isV01B1Legacy = schemaVersion === "v01-b.1";
  const isV01B2 = schemaVersion === "v01-b.2";
  const isV01B = isV01B1Legacy || isV01B2;
  if (!isV01A && !isV01B) {
    return false;
  }

  if (
    !isSafeRunId(runId) ||
    !isRunSource(source) ||
    typeof isAi !== "boolean" ||
    (source === "mock" && isAi !== false) ||
    !isRunScenario(scenario) ||
    (isV01A && (source !== "mock" || !isMockScenario(scenario))) ||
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

  // Independent trusted task constraints (cannot trust self-declared allowedPaths alone).
  const trustedAllowedPaths = constraints?.allowedPaths ?? DEFAULT_FIXTURE_ALLOWED_PATHS;
  const trustedAllowedSet = new Set<string>();
  for (const allowedPath of trustedAllowedPaths) {
    if (!isSafeRelativePosixPath(allowedPath)) {
      return false;
    }
    trustedAllowedSet.add(allowedPath);
  }
  if (changes !== null) {
    if (!changes.allowedPaths.every((item) => trustedAllowedSet.has(item))) {
      return false;
    }
  }

  // V01-B1 (legacy) / V01-B2 (current) extended field validation
  const executionMode = value["executionMode"];
  const role = value["role"];
  const connectionName = value["connectionName"];
  const connectionProvider = value["connectionProvider"];
  const adapter = value["adapter"];
  const model = value["model"];
  const usage = value["usage"];
  const cost = value["cost"];
  const isolationMode = value["isolationMode"];
  const isolation = value["isolation"];
  const stages = value["stages"];
  const textResponse = value["textResponse"];
  const permissionDenials = value["permissionDenials"];
  const cleanReplayAssertions = value["cleanReplayAssertions"];

  if (isV01B) {
    if (
      !isExecutionMode(executionMode) ||
      !isAgentRole(role) ||
      !isNullableNonEmptyString(connectionName) ||
      (connectionProvider !== undefined && !isNullableNonEmptyString(connectionProvider)) ||
      !isAdapterSummary(adapter) ||
      adapter.name !== source ||
      !isModelVerificationSummary(model) ||
      !isUsageSummary(usage) ||
      !isCostSummary(cost) ||
      (isolationMode !== "blocked" && !isIsolationEffectiveMode(isolationMode)) ||
      !isIsolationReportSummary(isolation) ||
      isolation.effectiveMode !== isolationMode ||
      !isVerificationStagesSummary(stages) ||
      (textResponse !== null && typeof textResponse !== "string") ||
      !isStringArray(permissionDenials) ||
      (cleanReplayAssertions !== null &&
        !isAssertionRunResult(cleanReplayAssertions, "clean_replay"))
    ) {
      return false;
    }
    if (cleanReplayAssertions === null && (evidence.cleanReplayVerifierPath ?? null) !== null) {
      return false;
    }
    if (stages.textResponseSucceeded && !isNonEmptyString(textResponse)) {
      return false;
    }
    if (isV01B2) {
      // New v01-b.2 reports must never use legacy_unverified placeholders.
      if (
        executionMode === "legacy_unverified" ||
        model.verificationStatus === "legacy_unverified" ||
        usage.source === "legacy_unverified" ||
        cost.source === "legacy_unverified" ||
        cost.costBasis === "legacy_unverified"
      ) {
        return false;
      }
    }
    if (isV01B1Legacy) {
      // Historical v01-b.1 reports must never be inferred as real AI calls, verified upstream models, or real cost.
      if (isAi !== false) {
        return false;
      }
      if (source === "mock") {
        if (
          executionMode !== "mock" ||
          model.verificationStatus !== "not_applicable" ||
          model.verifiedUpstreamModel !== null ||
          usage.source !== "not_applicable" ||
          cost.source !== "not_applicable"
        ) {
          return false;
        }
      } else if (
        executionMode !== "legacy_unverified" ||
        model.verificationStatus !== "legacy_unverified" ||
        model.verifiedUpstreamModel !== null ||
        usage.apiRequestCount !== null ||
        usage.source !== "legacy_unverified" ||
        cost.source !== "legacy_unverified"
      ) {
        return false;
      }
    }
    // Enforce strict separation between mock, fake_cli, real_cli, and legacy_unverified data.
    if (executionMode === "mock") {
      if (
        source !== "mock" ||
        isAi !== false ||
        model.verificationStatus !== "not_applicable" ||
        model.verifiedUpstreamModel !== null ||
        usage.source !== "not_applicable" ||
        cost.source !== "not_applicable" ||
        (cost.costBasis !== undefined && cost.costBasis !== "not_applicable")
      ) {
        return false;
      }
    } else if (executionMode === "fake_cli") {
      if (
        source !== "claude_code_cli" ||
        isAi !== false ||
        model.verificationStatus === "verified" ||
        model.verifiedUpstreamModel !== null ||
        usage.source === "cli_reported" ||
        cost.source === "cli_reported" ||
        (cost.costBasis !== undefined &&
          cost.costBasis !== "simulated" &&
          cost.costBasis !== "unknown")
      ) {
        return false;
      }
    } else if (executionMode === "real_cli") {
      if (
        source !== "claude_code_cli" ||
        isAi !== true ||
        usage.source === "simulated_fake_cli" ||
        cost.source === "simulated_fake_cli" ||
        cost.costBasis === "simulated"
      ) {
        return false;
      }
    } else {
      // executionMode === "legacy_unverified" (allowed only on v01-b.1)
      if (
        !isV01B1Legacy ||
        isAi !== false ||
        model.verificationStatus !== "legacy_unverified" ||
        model.verifiedUpstreamModel !== null ||
        usage.source !== "legacy_unverified" ||
        cost.source !== "legacy_unverified"
      ) {
        return false;
      }
    }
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
        (source === "mock" && (actorClaim === null || actorClaim.claimedStatus !== "completed")) ||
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
        evidence.baselineVerifierPath === evidence.candidateVerifierPath ||
        changes.diffPath === null
      ) {
        return false;
      }
      const declaredAllowedSet = new Set(changes.allowedPaths);
      if (
        !changes.changedFiles.every(
          (filePath) =>
            isAllowedWorkspacePath(filePath, declaredAllowedSet) &&
            isAllowedWorkspacePath(filePath, trustedAllowedSet),
        )
      ) {
        return false;
      }
      if (isV01B) {
        if (
          !isVerificationStagesSummary(stages) ||
          !stages.textResponseSucceeded ||
          !isNonEmptyString(textResponse) ||
          !stages.codeModificationSucceeded ||
          !stages.taskVerificationSucceeded ||
          !stages.cleanReplaySucceeded ||
          !isIsolationReportSummary(isolation) ||
          isolation.effectiveMode === "blocked" ||
          !isStringArray(permissionDenials) ||
          permissionDenials.length > 0 ||
          !isModelVerificationSummary(model) ||
          model.verificationStatus === "alias_mismatch" ||
          !isAssertionRunResult(cleanReplayAssertions, "clean_replay") ||
          cleanReplayAssertions.status !== "passed" ||
          cleanReplayAssertions.exitCode !== 0 ||
          cleanReplayAssertions.signal !== null ||
          evidence.cleanReplayVerifierPath === undefined ||
          evidence.cleanReplayVerifierPath === null
        ) {
          return false;
        }
      }
      return true;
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
