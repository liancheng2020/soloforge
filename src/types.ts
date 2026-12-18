import path from "node:path";

export const RUN_SOURCES = ["mock", "claude_code_cli", "codex_cli"] as const;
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
  "cross_model_unverified",
  "same_model_not_independent",
  "same_model_family_not_independent",
  "stale_review_candidate_changed",
  "reviewer_workspace_modified",
  "invalid_review_output",
  "programmatic_verification_failed",
  "upstream_developer_blocked",
  "upstream_developer_not_passed",
  "candidate_evidence_mismatch",
  "review_changes_requested",
  "review_criteria_unverified",
  "role_permission_violation",
  "role_not_implemented",
  "designer_workspace_modified",
  "design_needs_clarification",
  "design_not_ready",
  "invalid_design_output",
  "missing_acceptance_criteria",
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
  "cross_model_unverified",
  "same_model_not_independent",
  "same_model_family_not_independent",
  "stale_review_candidate_changed",
  "reviewer_workspace_modified",
  "role_permission_violation",
  "role_not_implemented",
  "designer_workspace_modified",
  "design_needs_clarification",
  "design_not_ready",
  "upstream_developer_blocked",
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
  "reviewer_workspace_modified",
  "invalid_review_output",
  "programmatic_verification_failed",
  "upstream_developer_not_passed",
  "candidate_evidence_mismatch",
  "review_changes_requested",
  "review_criteria_unverified",
  "designer_workspace_modified",
  "invalid_design_output",
  "missing_acceptance_criteria",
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

export interface CandidateArtifactSummary {
  readonly diffSha256: string;
  readonly candidateSnapshotSha256: string;
  readonly allowedPaths: readonly string[];
  readonly changedFiles: readonly string[];
  readonly verifiedByCandidateAssertions: boolean;
  readonly verifiedByCleanReplay: boolean;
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
  readonly candidateArtifact?: CandidateArtifactSummary | null;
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

export function isAssertionCaseResult(value: unknown): value is AssertionCaseResult {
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

export function isAssertionRunResult(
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
  const seenCaseNames = new Set<string>();
  for (const item of cases) {
    if (seenCaseNames.has(item.name)) {
      return false;
    }
    seenCaseNames.add(item.name);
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

function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

export function isCandidateArtifactSummary(value: unknown): value is CandidateArtifactSummary {
  if (!isRecord(value)) {
    return false;
  }
  const diffSha256 = value["diffSha256"];
  const candidateSnapshotSha256 = value["candidateSnapshotSha256"];
  const allowedPaths = value["allowedPaths"];
  const changedFiles = value["changedFiles"];
  const verifiedByCandidateAssertions = value["verifiedByCandidateAssertions"];
  const verifiedByCleanReplay = value["verifiedByCleanReplay"];
  if (
    !isSha256Hex(diffSha256) ||
    !isSha256Hex(candidateSnapshotSha256) ||
    !isStringArray(allowedPaths) ||
    !isStringArray(changedFiles) ||
    typeof verifiedByCandidateAssertions !== "boolean" ||
    typeof verifiedByCleanReplay !== "boolean"
  ) {
    return false;
  }
  const allowedSet = new Set<string>();
  for (const item of allowedPaths) {
    if (!isSafeRelativePosixPath(item) || allowedSet.has(item)) {
      return false;
    }
    allowedSet.add(item);
  }
  const changedSet = new Set<string>();
  for (const item of changedFiles) {
    if (!isSafeRelativePosixPath(item) || changedSet.has(item)) {
      return false;
    }
    changedSet.add(item);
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
  const candidateArtifact = value["candidateArtifact"];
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
        (source !== "claude_code_cli" && source !== "codex_cli") ||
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
        (source !== "claude_code_cli" && source !== "codex_cli") ||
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
  if (candidateArtifact !== undefined && candidateArtifact !== null) {
    if (!isCandidateArtifactSummary(candidateArtifact)) {
      return false;
    }
    if (changes === null || evidence.diffPath === null) {
      return false;
    }
    if (
      candidateArtifact.allowedPaths.length !== changes.allowedPaths.length ||
      !candidateArtifact.allowedPaths.every((p) => changes.allowedPaths.includes(p)) ||
      candidateArtifact.changedFiles.length !== changes.changedFiles.length ||
      !candidateArtifact.changedFiles.every((p) => changes.changedFiles.includes(p))
    ) {
      return false;
    }
    if (
      candidateArtifact.verifiedByCandidateAssertions &&
      (candidateAssertions === null ||
        candidateAssertions.status !== "passed" ||
        changes.changedFiles.length === 0)
    ) {
      return false;
    }
    if (
      candidateArtifact.verifiedByCleanReplay &&
      (!isAssertionRunResult(cleanReplayAssertions, "clean_replay") ||
        cleanReplayAssertions.status !== "passed")
    ) {
      return false;
    }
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

export const REVIEW_SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
export type ReviewSeverity = (typeof REVIEW_SEVERITIES)[number];

export const REVIEW_VERDICTS = ["approve", "request_changes", "blocked"] as const;
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];

export const INDEPENDENCE_POLICIES = ["strict_cross_model", "independent_session"] as const;
export type IndependencePolicy = (typeof INDEPENDENCE_POLICIES)[number];

export const INDEPENDENCE_EFFECTIVE_LEVELS = [
  "strict_cross_model_verified",
  "independent_session_only",
  "unverified",
  "same_model_conflict",
  "same_family_conflict",
] as const;
export type IndependenceEffectiveLevel = (typeof INDEPENDENCE_EFFECTIVE_LEVELS)[number];

export const REVIEW_CRITERION_STATUSES = ["pass", "fail", "unverified"] as const;
export type ReviewCriterionStatus = (typeof REVIEW_CRITERION_STATUSES)[number];

export const NUMBERED_CRITERION_ID_PATTERN = /^[A-Z]{2,10}-[1-9]\d*$/;

export function isValidAcceptanceCriterionId(value: string): boolean {
  return NUMBERED_CRITERION_ID_PATTERN.test(value.trim());
}

export interface NumberedAcceptanceCriterion {
  readonly id: string;
  readonly description: string;
  readonly verificationMethod?: string;
}

export interface ReviewCriterionResult {
  readonly criterionId: string;
  readonly status: ReviewCriterionStatus;
  readonly evidence: string;
}

export interface StructuredReviewFinding {
  readonly severity: ReviewSeverity;
  readonly filePath: string | null;
  readonly line: number | null;
  readonly description: string;
  readonly reproductionBasis: string;
  readonly recommendation: string;
}

export interface StructuredReviewOutput {
  readonly verdict: ReviewVerdict;
  readonly summary: string;
  readonly findings: readonly StructuredReviewFinding[];
  readonly unverifiedItems: readonly string[];
  readonly checkedCriteria: readonly string[];
  readonly criteriaResults: readonly ReviewCriterionResult[];
}

export interface RoleParticipantSummary {
  readonly role: AgentRole;
  readonly runId: string;
  readonly adapterName: AdapterName;
  readonly cliVersion: string | null;
  readonly executionMode: ExecutionMode;
  readonly isAi: boolean;
  readonly connectionName: string | null;
  readonly connectionProvider: string | null;
  readonly model: ModelVerificationSummary;
  readonly canonicalModelFamily: string | null;
  readonly usage: UsageSummary;
  readonly cost: CostSummary;
  readonly durationMs: number;
}

export interface CrossModelIndependenceReport {
  readonly policy: IndependencePolicy;
  readonly passed: boolean;
  readonly effectiveLevel: IndependenceEffectiveLevel;
  readonly failureCode:
    | "same_model_not_independent"
    | "same_model_family_not_independent"
    | "cross_model_unverified"
    | null;
  readonly differentTools: boolean;
  readonly differentSessions: boolean;
  readonly differentModels: boolean | null;
  readonly differentModelFamilies: boolean | null;
  readonly developerModelVerified: boolean;
  readonly reviewerModelVerified: boolean;
  readonly developerCanonicalFamily: string | null;
  readonly reviewerCanonicalFamily: string | null;
  readonly autoDowngraded: false;
  readonly reason: string;
}

export interface ReviewerReadOnlyCheckSummary {
  readonly enforced: boolean;
  readonly readOnlyIntact: boolean;
  readonly changedFiles: readonly string[];
  readonly addedFiles: readonly string[];
  readonly modifiedFiles: readonly string[];
  readonly deletedFiles: readonly string[];
  readonly symlinkViolations: readonly string[];
}

export interface CrossReviewEvidencePaths {
  readonly reviewDir: string;
  readonly reportPath: string;
  readonly reviewerStdoutPath: string | null;
  readonly reviewerStderrPath: string | null;
  readonly reviewerPromptPath: string | null;
  readonly developerReportPath: string | null;
  readonly candidateDiffPath: string | null;
}

export const CANDIDATE_DIGEST_VERSIONS = ["v1-legacy", "v2-canonical-json"] as const;
export type CandidateDigestVersion = (typeof CANDIDATE_DIGEST_VERSIONS)[number];

export function isCandidateDigestVersion(value: unknown): value is CandidateDigestVersion {
  return (
    typeof value === "string" &&
    (CANDIDATE_DIGEST_VERSIONS as readonly string[]).includes(value)
  );
}

export interface CrossReviewReport {
  readonly schemaVersion: "v01-c.1";
  readonly reviewId: string;
  readonly developerRunId: string;
  readonly developerStatus?: RunStatus;
  readonly developerFailureCode?: FailureCode | null;
  readonly deliveryEligible?: boolean;
  readonly frozenDesignId?: string | null;
  readonly frozenRequirementSummary?: string;
  readonly frozenAcceptanceCriteria?: readonly NumberedAcceptanceCriterion[];
  readonly candidateDigestVersion?: CandidateDigestVersion;
  readonly candidateDigest: string;
  readonly status: RunStatus;
  readonly failureCode: FailureCode | null;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  readonly isolationNotice: string;
  readonly workspaceMode: "disposable_temp_fixture";
  readonly programmaticVerificationPassed: boolean;
  readonly orchestratorDecision: string;
  readonly developer: RoleParticipantSummary;
  readonly reviewer: RoleParticipantSummary;
  readonly reviewerExecution: ProcessExecutionSummary | null;
  readonly reviewerIsolation: IsolationReportSummary;
  readonly readOnlyCheck: ReviewerReadOnlyCheckSummary | null;
  readonly independence: CrossModelIndependenceReport;
  readonly review: StructuredReviewOutput | null;
  readonly permissionDenials: readonly string[];
  readonly sanitizedError: string | null;
  readonly evidence: CrossReviewEvidencePaths;
}

export function isReviewSeverity(value: unknown): value is ReviewSeverity {
  return typeof value === "string" && (REVIEW_SEVERITIES as readonly string[]).includes(value);
}

export function isReviewVerdict(value: unknown): value is ReviewVerdict {
  return typeof value === "string" && (REVIEW_VERDICTS as readonly string[]).includes(value);
}

export function isIndependencePolicy(value: unknown): value is IndependencePolicy {
  return typeof value === "string" && (INDEPENDENCE_POLICIES as readonly string[]).includes(value);
}

export function isIndependenceEffectiveLevel(value: unknown): value is IndependenceEffectiveLevel {
  return (
    typeof value === "string" &&
    (INDEPENDENCE_EFFECTIVE_LEVELS as readonly string[]).includes(value)
  );
}

export function isStructuredReviewFinding(value: unknown): value is StructuredReviewFinding {
  if (!isRecord(value)) {
    return false;
  }
  const severity = value["severity"];
  const filePath = value["filePath"];
  const line = value["line"];
  const description = value["description"];
  const reproductionBasis = value["reproductionBasis"];
  const recommendation = value["recommendation"];
  return (
    isReviewSeverity(severity) &&
    isNullableNonEmptyString(filePath) &&
    (line === null || (typeof line === "number" && Number.isInteger(line) && line >= 1)) &&
    isNonEmptyString(description) &&
    isNonEmptyString(reproductionBasis) &&
    isNonEmptyString(recommendation)
  );
}

export function isReviewCriterionStatus(value: unknown): value is ReviewCriterionStatus {
  return (
    typeof value === "string" &&
    (REVIEW_CRITERION_STATUSES as readonly string[]).includes(value)
  );
}

export function isNumberedAcceptanceCriterion(value: unknown): value is NumberedAcceptanceCriterion {
  if (!isRecord(value)) {
    return false;
  }
  const id = value["id"];
  const description = value["description"];
  const verificationMethod = value["verificationMethod"];
  if (!isNonEmptyString(id) || !isValidAcceptanceCriterionId(id) || !isNonEmptyString(description)) {
    return false;
  }
  if (verificationMethod !== undefined && !isNonEmptyString(verificationMethod)) {
    return false;
  }
  return true;
}

export function isReviewCriterionResult(value: unknown): value is ReviewCriterionResult {
  if (!isRecord(value)) {
    return false;
  }
  return (
    isNonEmptyString(value["criterionId"]) &&
    isValidAcceptanceCriterionId(value["criterionId"]) &&
    isReviewCriterionStatus(value["status"]) &&
    isNonEmptyString(value["evidence"])
  );
}

export function isStructuredReviewOutput(value: unknown): value is StructuredReviewOutput {
  if (!isRecord(value)) {
    return false;
  }
  const verdict = value["verdict"];
  const summary = value["summary"];
  const findings = value["findings"];
  const unverifiedItems = value["unverifiedItems"];
  const checkedCriteria = value["checkedCriteria"];
  const criteriaResults = value["criteriaResults"];
  if (
    !isReviewVerdict(verdict) ||
    !isNonEmptyString(summary) ||
    !Array.isArray(findings) ||
    !findings.every(isStructuredReviewFinding) ||
    !isStringArray(unverifiedItems) ||
    !unverifiedItems.every(isNonEmptyString) ||
    !isStringArray(checkedCriteria) ||
    !checkedCriteria.every(isNonEmptyString) ||
    checkedCriteria.length === 0 ||
    !Array.isArray(criteriaResults) ||
    criteriaResults.length === 0 ||
    !criteriaResults.every(isReviewCriterionResult)
  ) {
    return false;
  }
  const seenCriteriaIds = new Set<string>();
  for (const item of criteriaResults) {
    const normalized = item.criterionId.trim().toUpperCase();
    if (seenCriteriaIds.has(normalized)) {
      return false;
    }
    seenCriteriaIds.add(normalized);
  }
  return true;
}

function isRoleParticipantSummary(value: unknown): value is RoleParticipantSummary {
  if (!isRecord(value)) {
    return false;
  }
  const role = value["role"];
  const runId = value["runId"];
  const adapterName = value["adapterName"];
  const cliVersion = value["cliVersion"];
  const executionMode = value["executionMode"];
  const isAi = value["isAi"];
  const connectionName = value["connectionName"];
  const connectionProvider = value["connectionProvider"];
  const model = value["model"];
  const canonicalModelFamily = value["canonicalModelFamily"];
  const usage = value["usage"];
  const cost = value["cost"];
  const durationMs = value["durationMs"];
  if (
    !isAgentRole(role) ||
    !isSafeRunId(runId) ||
    !isRunSource(adapterName) ||
    !isNullableNonEmptyString(cliVersion) ||
    !isExecutionMode(executionMode) ||
    typeof isAi !== "boolean" ||
    !isNullableNonEmptyString(connectionName) ||
    !isNullableNonEmptyString(connectionProvider) ||
    !isModelVerificationSummary(model) ||
    !isNullableNonEmptyString(canonicalModelFamily) ||
    !isUsageSummary(usage) ||
    !isCostSummary(cost) ||
    !isNonNegativeFiniteNumber(durationMs)
  ) {
    return false;
  }
  // Enforce strict executionMode / source / isAi / model / usage / cost consistency.
  if (executionMode === "mock") {
    if (
      adapterName !== "mock" ||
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
      (adapterName !== "claude_code_cli" && adapterName !== "codex_cli") ||
      isAi !== false ||
      model.verificationStatus === "verified" ||
      model.verificationStatus === "not_applicable" ||
      model.verificationStatus === "legacy_unverified" ||
      model.verifiedUpstreamModel !== null ||
      usage.source === "cli_reported" ||
      usage.source === "not_applicable" ||
      usage.source === "legacy_unverified" ||
      cost.source === "cli_reported" ||
      cost.source === "not_applicable" ||
      cost.source === "legacy_unverified" ||
      (cost.costBasis !== undefined &&
        cost.costBasis !== "simulated" &&
        cost.costBasis !== "unknown")
    ) {
      return false;
    }
  } else if (executionMode === "real_cli") {
    if (
      (adapterName !== "claude_code_cli" && adapterName !== "codex_cli") ||
      isAi !== true ||
      model.verificationStatus === "simulated_unverified" ||
      model.verificationStatus === "not_applicable" ||
      model.verificationStatus === "legacy_unverified" ||
      usage.source === "simulated_fake_cli" ||
      usage.source === "not_applicable" ||
      usage.source === "legacy_unverified" ||
      cost.source === "simulated_fake_cli" ||
      cost.source === "not_applicable" ||
      cost.source === "legacy_unverified" ||
      cost.costBasis === "simulated" ||
      cost.costBasis === "not_applicable" ||
      cost.costBasis === "legacy_unverified"
    ) {
      return false;
    }
  } else {
    // executionMode === "legacy_unverified"
    if (
      isAi !== false ||
      model.verificationStatus !== "legacy_unverified" ||
      model.verifiedUpstreamModel !== null ||
      usage.source !== "legacy_unverified" ||
      cost.source !== "legacy_unverified"
    ) {
      return false;
    }
  }
  return true;
}

function isCrossModelIndependenceReport(value: unknown): value is CrossModelIndependenceReport {
  if (!isRecord(value)) {
    return false;
  }
  const fc = value["failureCode"];
  const validFailureCode =
    fc === null ||
    fc === "same_model_not_independent" ||
    fc === "same_model_family_not_independent" ||
    fc === "cross_model_unverified";
  return (
    isIndependencePolicy(value["policy"]) &&
    typeof value["passed"] === "boolean" &&
    isIndependenceEffectiveLevel(value["effectiveLevel"]) &&
    validFailureCode &&
    typeof value["differentTools"] === "boolean" &&
    typeof value["differentSessions"] === "boolean" &&
    (value["differentModels"] === null || typeof value["differentModels"] === "boolean") &&
    (value["differentModelFamilies"] === null ||
      typeof value["differentModelFamilies"] === "boolean") &&
    typeof value["developerModelVerified"] === "boolean" &&
    typeof value["reviewerModelVerified"] === "boolean" &&
    isNullableNonEmptyString(value["developerCanonicalFamily"]) &&
    isNullableNonEmptyString(value["reviewerCanonicalFamily"]) &&
    value["autoDowngraded"] === false &&
    isNonEmptyString(value["reason"])
  );
}

function isReviewerReadOnlyCheckSummary(value: unknown): value is ReviewerReadOnlyCheckSummary {
  if (!isRecord(value)) {
    return false;
  }
  const readOnlyIntact = value["readOnlyIntact"];
  const changedFiles = value["changedFiles"];
  const addedFiles = value["addedFiles"];
  const modifiedFiles = value["modifiedFiles"];
  const deletedFiles = value["deletedFiles"];
  const symlinkViolations = value["symlinkViolations"];
  if (
    typeof value["enforced"] !== "boolean" ||
    typeof readOnlyIntact !== "boolean" ||
    !isStringArray(changedFiles) ||
    !isStringArray(addedFiles) ||
    !isStringArray(modifiedFiles) ||
    !isStringArray(deletedFiles) ||
    !isStringArray(symlinkViolations)
  ) {
    return false;
  }
  if (readOnlyIntact && (changedFiles.length > 0 || symlinkViolations.length > 0)) {
    return false;
  }
  return true;
}

function isCrossReviewEvidencePaths(
  value: unknown,
  reviewId: string,
): value is CrossReviewEvidencePaths {
  if (!isRecord(value)) {
    return false;
  }
  const reportPath = value["reportPath"];
  const reviewerStdoutPath = value["reviewerStdoutPath"];
  const reviewerStderrPath = value["reviewerStderrPath"];
  const reviewerPromptPath = value["reviewerPromptPath"];
  const developerReportPath = value["developerReportPath"];
  const candidateDiffPath = value["candidateDiffPath"];
  if (
    value["reviewDir"] !== reviewId ||
    typeof reportPath !== "string" ||
    !isSafeEvidenceFilePath(reviewId, reportPath) ||
    !isNullableSafeEvidenceFilePath(reviewId, reviewerStdoutPath) ||
    !isNullableSafeEvidenceFilePath(reviewId, reviewerStderrPath) ||
    !isNullableSafeEvidenceFilePath(reviewId, reviewerPromptPath) ||
    (developerReportPath !== null &&
      (typeof developerReportPath !== "string" || !isSafeRelativePosixPath(developerReportPath))) ||
    (candidateDiffPath !== null &&
      (typeof candidateDiffPath !== "string" || !isSafeRelativePosixPath(candidateDiffPath)))
  ) {
    return false;
  }
  return true;
}

export function isCrossReviewReport(value: unknown): value is CrossReviewReport {
  if (!isRecord(value)) {
    return false;
  }
  const schemaVersion = value["schemaVersion"];
  const reviewId = value["reviewId"];
  const developerRunId = value["developerRunId"];
  const candidateDigest = value["candidateDigest"];
  const status = value["status"];
  const failureCode = value["failureCode"];
  const startedAt = value["startedAt"];
  const finishedAt = value["finishedAt"];
  const durationMs = value["durationMs"];
  const isolationNotice = value["isolationNotice"];
  const workspaceMode = value["workspaceMode"];
  const programmaticVerificationPassed = value["programmaticVerificationPassed"];
  const orchestratorDecision = value["orchestratorDecision"];
  const developer = value["developer"];
  const reviewer = value["reviewer"];
  const reviewerExecution = value["reviewerExecution"];
  const reviewerIsolation = value["reviewerIsolation"];
  const readOnlyCheck = value["readOnlyCheck"];
  const independence = value["independence"];
  const review = value["review"];
  const permissionDenials = value["permissionDenials"];
  const sanitizedError = value["sanitizedError"];
  const evidence = value["evidence"];

  if (
    schemaVersion !== "v01-c.1" ||
    !isSafeRunId(reviewId) ||
    !isSafeRunId(developerRunId) ||
    typeof candidateDigest !== "string" ||
    !/^[a-f0-9]{64}$/.test(candidateDigest) ||
    !isRunStatus(status) ||
    (failureCode !== null && !isFailureCode(failureCode)) ||
    !isValidIsoTimestamp(startedAt) ||
    !isValidIsoTimestamp(finishedAt) ||
    Date.parse(finishedAt) < Date.parse(startedAt) ||
    !isNonNegativeFiniteNumber(durationMs) ||
    !isNonEmptyString(isolationNotice) ||
    workspaceMode !== "disposable_temp_fixture" ||
    typeof programmaticVerificationPassed !== "boolean" ||
    !isNonEmptyString(orchestratorDecision) ||
    !isRoleParticipantSummary(developer) ||
    !isRoleParticipantSummary(reviewer) ||
    (reviewerExecution !== null && !isProcessExecutionSummary(reviewerExecution)) ||
    !isIsolationReportSummary(reviewerIsolation) ||
    (readOnlyCheck !== null && !isReviewerReadOnlyCheckSummary(readOnlyCheck)) ||
    !isCrossModelIndependenceReport(independence) ||
    (review !== null && !isStructuredReviewOutput(review)) ||
    !isStringArray(permissionDenials) ||
    (sanitizedError !== null && typeof sanitizedError !== "string") ||
    !isCrossReviewEvidencePaths(evidence, reviewId)
  ) {
    return false;
  }

  const developerStatus = value["developerStatus"];
  if (developerStatus !== undefined && !isRunStatus(developerStatus)) {
    return false;
  }

  const developerFailureCode = value["developerFailureCode"];
  if (
    developerFailureCode !== undefined &&
    developerFailureCode !== null &&
    !isFailureCode(developerFailureCode)
  ) {
    return false;
  }
  if (developerStatus === "passed" && developerFailureCode !== undefined && developerFailureCode !== null) {
    return false;
  }
  if (developerStatus !== undefined && developerStatus !== "passed" && developerFailureCode === null) {
    return false;
  }

  const deliveryEligible = value["deliveryEligible"];
  if (deliveryEligible !== undefined && typeof deliveryEligible !== "boolean") {
    return false;
  }

  const candidateDigestVersion = value["candidateDigestVersion"];
  if (candidateDigestVersion !== undefined && !isCandidateDigestVersion(candidateDigestVersion)) {
    return false;
  }

  const frozenDesignId = value["frozenDesignId"];
  if (
    frozenDesignId !== undefined &&
    frozenDesignId !== null &&
    !isSafeRunId(frozenDesignId)
  ) {
    return false;
  }

  const frozenRequirementSummary = value["frozenRequirementSummary"];
  if (frozenRequirementSummary !== undefined && !isNonEmptyString(frozenRequirementSummary)) {
    return false;
  }

  const frozenAcceptanceCriteria = value["frozenAcceptanceCriteria"];
  let expectedCriteriaExact: Map<string, string> | null = null;
  if (frozenAcceptanceCriteria !== undefined) {
    if (
      !Array.isArray(frozenAcceptanceCriteria) ||
      frozenAcceptanceCriteria.length === 0 ||
      !frozenAcceptanceCriteria.every(isNumberedAcceptanceCriterion)
    ) {
      return false;
    }
    const exactMap = new Map<string, string>();
    for (const item of frozenAcceptanceCriteria) {
      const trimmedId = item.id.trim();
      const normalized = trimmedId.toUpperCase();
      if (exactMap.has(normalized)) {
        return false;
      }
      exactMap.set(normalized, trimmedId);
    }
    expectedCriteriaExact = exactMap;
  }

  // Prevent partial stripping of frozen requirement / acceptance criteria on passed reports.
  if (
    status === "passed" &&
    (frozenRequirementSummary !== undefined) !== (expectedCriteriaExact !== null)
  ) {
    return false;
  }

  const isCurrentVersionReport =
    candidateDigestVersion === "v2-canonical-json" || deliveryEligible === true;

  // Participant role & runId consistency.
  if (
    developer.role !== "developer" ||
    reviewer.role !== "reviewer" ||
    developer.runId !== developerRunId ||
    reviewer.runId !== reviewId
  ) {
    return false;
  }

  // Independence report consistency against developer & reviewer participants.
  const devRealVerified =
    developer.executionMode === "real_cli" &&
    developer.isAi === true &&
    developer.model.verificationStatus === "verified" &&
    developer.model.verifiedUpstreamModel !== null;
  const revRealVerified =
    reviewer.executionMode === "real_cli" &&
    reviewer.isAi === true &&
    reviewer.model.verificationStatus === "verified" &&
    reviewer.model.verifiedUpstreamModel !== null;
  if (
    independence.differentTools !== (developer.adapterName !== reviewer.adapterName) ||
    independence.differentSessions !== (developer.runId !== reviewer.runId) ||
    (independence.developerModelVerified && !devRealVerified) ||
    (independence.reviewerModelVerified && !revRealVerified)
  ) {
    return false;
  }
  if (
    developer.canonicalModelFamily !== null &&
    independence.developerCanonicalFamily !== developer.canonicalModelFamily
  ) {
    return false;
  }
  if (
    reviewer.canonicalModelFamily !== null &&
    independence.reviewerCanonicalFamily !== reviewer.canonicalModelFamily
  ) {
    return false;
  }
  if (
    independence.developerCanonicalFamily !== null &&
    independence.reviewerCanonicalFamily !== null
  ) {
    const familiesDistinct =
      independence.developerCanonicalFamily.trim().toLowerCase() !==
      independence.reviewerCanonicalFamily.trim().toLowerCase();
    if (independence.differentModelFamilies !== familiesDistinct) {
      return false;
    }
  }
  if (
    developer.model.verifiedUpstreamModel !== null &&
    reviewer.model.verifiedUpstreamModel !== null &&
    developer.model.verifiedUpstreamModel.trim().toLowerCase() ===
      reviewer.model.verifiedUpstreamModel.trim().toLowerCase() &&
    independence.differentModels !== false
  ) {
    return false;
  }
  if (independence.passed) {
    if (
      independence.failureCode !== null ||
      !independence.differentSessions ||
      developer.model.verificationStatus === "alias_mismatch" ||
      reviewer.model.verificationStatus === "alias_mismatch"
    ) {
      return false;
    }
    if (
      independence.policy === "strict_cross_model" ||
      independence.effectiveLevel === "strict_cross_model_verified"
    ) {
      if (
        independence.effectiveLevel !== "strict_cross_model_verified" ||
        !independence.developerModelVerified ||
        !independence.reviewerModelVerified ||
        independence.differentModels !== true ||
        independence.differentModelFamilies !== true ||
        independence.developerCanonicalFamily === null ||
        independence.reviewerCanonicalFamily === null ||
        independence.developerCanonicalFamily.trim().toLowerCase() ===
          independence.reviewerCanonicalFamily.trim().toLowerCase()
      ) {
        return false;
      }
    } else if (independence.effectiveLevel !== "independent_session_only") {
      return false;
    }
  } else {
    if (
      independence.failureCode === null ||
      independence.effectiveLevel === "strict_cross_model_verified" ||
      independence.effectiveLevel === "independent_session_only"
    ) {
      return false;
    }
  }

  if (status === "passed") {
    if (
      failureCode !== null ||
      sanitizedError !== null ||
      !programmaticVerificationPassed ||
      (developerStatus !== undefined && developerStatus !== "passed") ||
      (developerFailureCode !== undefined && developerFailureCode !== null) ||
      (deliveryEligible !== undefined && deliveryEligible !== true) ||
      reviewerExecution === null ||
      reviewerExecution.exitCode !== 0 ||
      !reviewerExecution.exitConfirmed ||
      reviewerExecution.timedOut ||
      reviewerExecution.cancelled ||
      reviewerIsolation.effectiveMode === "blocked" ||
      readOnlyCheck === null ||
      !readOnlyCheck.readOnlyIntact ||
      !independence.passed ||
      developer.model.verificationStatus === "alias_mismatch" ||
      reviewer.model.verificationStatus === "alias_mismatch" ||
      review === null ||
      review.verdict !== "approve" ||
      review.findings.some(
        (finding) => finding.severity === "critical" || finding.severity === "high",
      ) ||
      review.criteriaResults.length === 0 ||
      !review.criteriaResults.every((item) => item.status === "pass") ||
      permissionDenials.length > 0
    ) {
      return false;
    }
    if (isCurrentVersionReport) {
      if (
        candidateDigestVersion !== "v2-canonical-json" ||
        developerStatus !== "passed" ||
        developerFailureCode !== null ||
        deliveryEligible !== true ||
        frozenRequirementSummary === undefined ||
        expectedCriteriaExact === null
      ) {
        return false;
      }
    }
    if (expectedCriteriaExact !== null) {
      if (review.criteriaResults.length !== expectedCriteriaExact.size) {
        return false;
      }
      for (const item of review.criteriaResults) {
        const trimmedId = item.criterionId.trim();
        if (expectedCriteriaExact.get(trimmedId.toUpperCase()) !== trimmedId) {
          return false;
        }
      }
    }
  } else {
    if (deliveryEligible === true) {
      return false;
    }
    if (status === "timed_out") {
      return failureCode === "timed_out" && isNonEmptyString(sanitizedError);
    } else if (status === "cancelled") {
      return failureCode === "cancelled" && isNonEmptyString(sanitizedError);
    } else if (status === "blocked") {
      return (
        failureCode !== null &&
        BLOCKED_FAILURE_CODES.has(failureCode) &&
        isNonEmptyString(sanitizedError)
      );
    } else if (status === "failed") {
      return (
        failureCode !== null &&
        FAILED_FAILURE_CODES.has(failureCode) &&
        isNonEmptyString(sanitizedError)
      );
    }
  }

  return true;
}

export const DESIGN_OUTPUT_STATUSES = ["ready", "needs_clarification"] as const;
export type DesignOutputStatus = (typeof DESIGN_OUTPUT_STATUSES)[number];

export const DESIGN_READINESS_STATES = ["ready", "needs_clarification", "not_ready"] as const;
export type DesignReadinessState = (typeof DESIGN_READINESS_STATES)[number];

export interface StructuredDesignOutput {
  readonly status: DesignOutputStatus;
  readonly requirementSummary: string;
  readonly technicalPlan: string;
  readonly modificationScope: readonly string[];
  readonly nonGoals: readonly string[];
  readonly risks: readonly string[];
  readonly openQuestions: readonly string[];
  readonly acceptanceCriteria: readonly NumberedAcceptanceCriterion[];
}

export interface DesignEvidencePaths {
  readonly designDir: string;
  readonly reportPath: string;
  readonly designerStdoutPath: string | null;
  readonly designerStderrPath: string | null;
  readonly designerPromptPath: string | null;
}

export interface DesignReport {
  readonly schemaVersion: "v01-c.1";
  readonly designId: string;
  readonly status: RunStatus;
  readonly designReadiness: DesignReadinessState;
  readonly failureCode: FailureCode | null;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  readonly isolationNotice: string;
  readonly workspaceMode: "disposable_temp_fixture";
  readonly requirement: string;
  readonly projectGuidelines: string;
  readonly baselineFiles: readonly string[];
  readonly orchestratorDecision: string;
  readonly designer: RoleParticipantSummary;
  readonly designerExecution: ProcessExecutionSummary | null;
  readonly designerIsolation: IsolationReportSummary;
  readonly readOnlyCheck: ReviewerReadOnlyCheckSummary | null;
  readonly design: StructuredDesignOutput | null;
  readonly permissionDenials: readonly string[];
  readonly sanitizedError: string | null;
  readonly evidence: DesignEvidencePaths;
}

export function isDesignOutputStatus(value: unknown): value is DesignOutputStatus {
  return (
    typeof value === "string" &&
    (DESIGN_OUTPUT_STATUSES as readonly string[]).includes(value)
  );
}

export function isDesignReadinessState(value: unknown): value is DesignReadinessState {
  return (
    typeof value === "string" &&
    (DESIGN_READINESS_STATES as readonly string[]).includes(value)
  );
}

export function isStructuredDesignOutput(value: unknown): value is StructuredDesignOutput {
  if (!isRecord(value)) {
    return false;
  }
  const status = value["status"];
  const requirementSummary = value["requirementSummary"];
  const technicalPlan = value["technicalPlan"];
  const modificationScope = value["modificationScope"];
  const nonGoals = value["nonGoals"];
  const risks = value["risks"];
  const openQuestions = value["openQuestions"];
  const acceptanceCriteria = value["acceptanceCriteria"];
  if (
    !isDesignOutputStatus(status) ||
    !isNonEmptyString(requirementSummary) ||
    !isNonEmptyString(technicalPlan) ||
    !isStringArray(modificationScope) ||
    !modificationScope.every(isNonEmptyString) ||
    !isStringArray(nonGoals) ||
    !nonGoals.every(isNonEmptyString) ||
    !isStringArray(risks) ||
    !risks.every(isNonEmptyString) ||
    !isStringArray(openQuestions) ||
    !openQuestions.every(isNonEmptyString) ||
    !Array.isArray(acceptanceCriteria) ||
    !acceptanceCriteria.every(isNumberedAcceptanceCriterion)
  ) {
    return false;
  }
  // Reject duplicate acceptance criterion IDs.
  const seenIds = new Set<string>();
  for (const item of acceptanceCriteria) {
    const normalizedId = item.id.trim().toLowerCase();
    if (seenIds.has(normalizedId)) {
      return false;
    }
    seenIds.add(normalizedId);
  }
  return true;
}

function isDesignEvidencePaths(
  value: unknown,
  designId: string,
): value is DesignEvidencePaths {
  if (!isRecord(value)) {
    return false;
  }
  const reportPath = value["reportPath"];
  const designerStdoutPath = value["designerStdoutPath"];
  const designerStderrPath = value["designerStderrPath"];
  const designerPromptPath = value["designerPromptPath"];
  return (
    value["designDir"] === designId &&
    typeof reportPath === "string" &&
    isSafeEvidenceFilePath(designId, reportPath) &&
    isNullableSafeEvidenceFilePath(designId, designerStdoutPath) &&
    isNullableSafeEvidenceFilePath(designId, designerStderrPath) &&
    isNullableSafeEvidenceFilePath(designId, designerPromptPath)
  );
}

export function isDesignReport(value: unknown): value is DesignReport {
  if (!isRecord(value)) {
    return false;
  }
  const schemaVersion = value["schemaVersion"];
  const designId = value["designId"];
  const status = value["status"];
  const designReadiness = value["designReadiness"];
  const failureCode = value["failureCode"];
  const startedAt = value["startedAt"];
  const finishedAt = value["finishedAt"];
  const durationMs = value["durationMs"];
  const isolationNotice = value["isolationNotice"];
  const workspaceMode = value["workspaceMode"];
  const requirement = value["requirement"];
  const projectGuidelines = value["projectGuidelines"];
  const baselineFiles = value["baselineFiles"];
  const orchestratorDecision = value["orchestratorDecision"];
  const designer = value["designer"];
  const designerExecution = value["designerExecution"];
  const designerIsolation = value["designerIsolation"];
  const readOnlyCheck = value["readOnlyCheck"];
  const design = value["design"];
  const permissionDenials = value["permissionDenials"];
  const sanitizedError = value["sanitizedError"];
  const evidence = value["evidence"];

  if (
    schemaVersion !== "v01-c.1" ||
    !isSafeRunId(designId) ||
    !isRunStatus(status) ||
    !isDesignReadinessState(designReadiness) ||
    (failureCode !== null && !isFailureCode(failureCode)) ||
    !isValidIsoTimestamp(startedAt) ||
    !isValidIsoTimestamp(finishedAt) ||
    Date.parse(finishedAt) < Date.parse(startedAt) ||
    !isNonNegativeFiniteNumber(durationMs) ||
    !isNonEmptyString(isolationNotice) ||
    workspaceMode !== "disposable_temp_fixture" ||
    !isNonEmptyString(requirement) ||
    typeof projectGuidelines !== "string" ||
    !isStringArray(baselineFiles) ||
    !isNonEmptyString(orchestratorDecision) ||
    !isRoleParticipantSummary(designer) ||
    designer.role !== "designer" ||
    designer.runId !== designId ||
    (designerExecution !== null && !isProcessExecutionSummary(designerExecution)) ||
    !isIsolationReportSummary(designerIsolation) ||
    (readOnlyCheck !== null && !isReviewerReadOnlyCheckSummary(readOnlyCheck)) ||
    (design !== null && !isStructuredDesignOutput(design)) ||
    !isStringArray(permissionDenials) ||
    (sanitizedError !== null && typeof sanitizedError !== "string") ||
    !isDesignEvidencePaths(evidence, designId)
  ) {
    return false;
  }

  if (status === "passed") {
    if (
      designReadiness !== "ready" ||
      failureCode !== null ||
      sanitizedError !== null ||
      designer.model.verificationStatus === "alias_mismatch" ||
      designerExecution === null ||
      designerExecution.exitCode !== 0 ||
      !designerExecution.exitConfirmed ||
      designerExecution.timedOut ||
      designerExecution.cancelled ||
      designerIsolation.effectiveMode === "blocked" ||
      readOnlyCheck === null ||
      !readOnlyCheck.readOnlyIntact ||
      design === null ||
      design.status !== "ready" ||
      design.openQuestions.length > 0 ||
      design.acceptanceCriteria.length === 0 ||
      permissionDenials.length > 0
    ) {
      return false;
    }
  } else if (status === "timed_out") {
    return (
      designReadiness === "not_ready" &&
      failureCode === "timed_out" &&
      isNonEmptyString(sanitizedError)
    );
  } else if (status === "cancelled") {
    return (
      designReadiness === "not_ready" &&
      failureCode === "cancelled" &&
      isNonEmptyString(sanitizedError)
    );
  } else if (status === "blocked") {
    if (
      failureCode === null ||
      !BLOCKED_FAILURE_CODES.has(failureCode) ||
      !isNonEmptyString(sanitizedError)
    ) {
      return false;
    }
    if (failureCode === "design_needs_clarification") {
      return (
        designReadiness === "needs_clarification" &&
        design !== null &&
        design.openQuestions.length > 0
      );
    }
    return designReadiness === "not_ready";
  } else if (status === "failed") {
    return (
      designReadiness === "not_ready" &&
      failureCode !== null &&
      FAILED_FAILURE_CODES.has(failureCode) &&
      isNonEmptyString(sanitizedError)
    );
  }

  return true;
}
