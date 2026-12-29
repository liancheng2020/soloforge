import { AGENT_ROLES, type AgentRole, BILLING_MODES, type BillingMode } from "../../shared/contracts/configuration.js";
import path from "node:path";
import { type NumberedAcceptanceCriterion } from "./review.js";

export const RUN_SOURCES = ["mock", "claude_code_cli", "codex_cli"] as const;
export type RunSource = (typeof RUN_SOURCES)[number];

export const EXECUTION_MODES = ["mock", "fake_cli", "real_cli", "legacy_unverified"] as const;
export type ExecutionMode = (typeof EXECUTION_MODES)[number];

export type AdapterName = RunSource;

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
  "cli_error_event",
  "adapter_execution_failed",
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
  "subscription_quota",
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
  "subscription_included",
  "simulated",
  "unknown",
  "not_applicable",
  "legacy_unverified",
] as const;
export type CostBasis = (typeof COST_BASES)[number];

export const ISOLATION_EFFECTIVE_MODES = ["strict_isolated", "supervised_degraded"] as const;
export type IsolationEffectiveMode = (typeof ISOLATION_EFFECTIVE_MODES)[number];

export const BLOCKED_FAILURE_CODES: ReadonlySet<FailureCode> = new Set<FailureCode>([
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

export const FAILED_FAILURE_CODES: ReadonlySet<FailureCode> = new Set<FailureCode>([
  "baseline_unexpectedly_passed",
  "executable_not_found",
  "spawn_error",
  "non_zero_exit",
  "cli_error_event",
  "adapter_execution_failed",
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

export function isBillingMode(value: unknown): value is BillingMode {
  return typeof value === "string" && (BILLING_MODES as readonly string[]).includes(value);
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
  // Optional V01-C2 execution I/O telemetry (omitted on historical reports)
  readonly stdoutBytes?: number;
  readonly stderrBytes?: number;
  readonly firstOutputMs?: number | null;
  readonly lastOutputMs?: number | null;
  readonly silentDurationMs?: number;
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
  readonly actorPromptPath?: string | null;
  readonly actorStdoutPath: string | null;
  readonly actorStderrPath: string | null;
  readonly diffPath: string | null;
  readonly baselineVerifierPath: string | null;
  readonly candidateVerifierPath: string | null;
  readonly cleanReplayVerifierPath?: string | null;
}

export const STRUCTURED_OUTPUT_FORMATS = ["stream-json", "json", "text", "unknown"] as const;
export type StructuredOutputFormat = (typeof STRUCTURED_OUTPUT_FORMATS)[number];

export function isStructuredOutputFormat(value: unknown): value is StructuredOutputFormat {
  return (
    typeof value === "string" &&
    (STRUCTURED_OUTPUT_FORMATS as readonly string[]).includes(value)
  );
}

export const STRUCTURED_API_ERROR_SOURCES = [
  "result",
  "assistant",
  "stream_event",
  "api_retry",
] as const;
export type StructuredApiErrorSource = (typeof STRUCTURED_API_ERROR_SOURCES)[number];

export function isStructuredApiErrorSource(value: unknown): value is StructuredApiErrorSource {
  return (
    typeof value === "string" &&
    (STRUCTURED_API_ERROR_SOURCES as readonly string[]).includes(value)
  );
}

export interface StructuredApiErrorSummary {
  readonly httpStatus: number | null;
  readonly errorType: string | null;
  readonly errorCode: string | null;
  readonly terminalReason: string | null;
  readonly message: string;
  readonly source: StructuredApiErrorSource;
}

export interface CliRetryDiagnosticsSummary {
  readonly cliInternalRetryCount: number;
  readonly cliInternalMaxRetries: number | null;
  readonly cliInternalPlannedDelayMs: number;
  readonly orchestratorRetryCount: number;
  readonly lastRetryErrorStatus: number | null;
  readonly lastRetryError: string | null;
}

export interface LaunchSummary {
  readonly outputFormat: StructuredOutputFormat;
  readonly cliFlags: readonly string[];
  readonly envVarNames: readonly string[];
}

export interface ExecutionDiagnosticsSummary {
  readonly outputFormat: StructuredOutputFormat;
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
  readonly firstOutputMs: number | null;
  readonly lastOutputMs: number | null;
  readonly silentDurationMs: number;
  readonly logTruncated: boolean;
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
  readonly streamIncomplete: boolean;
  readonly launchSummary: LaunchSummary;
  // Optional V01-C2 structured API error & retry observability (omitted on earlier reports)
  readonly apiError?: StructuredApiErrorSummary | null;
  readonly retrySummary?: CliRetryDiagnosticsSummary | null;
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
  readonly billingMode?: BillingMode;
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
  // V01-C2 optional frozen Designer acceptance basis bound to Developer run
  readonly frozenDesignId?: string | null;
  readonly frozenRequirementSummary?: string;
  readonly frozenAcceptanceCriteria?: readonly NumberedAcceptanceCriterion[];
  // Optional non-fatal execution diagnostics (e.g., recovered transport reconnect warnings)
  readonly warnings?: readonly string[];
  // Optional V01-C2 execution stream & timing observability summary (omitted on historical reports)
  readonly executionDiagnostics?: ExecutionDiagnosticsSummary | null;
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

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function isNullableNonEmptyString(value: unknown): value is string | null {
  return value === null || isNonEmptyString(value);
}

export function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item): item is string => typeof item === "string");
}

export function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

const ISO_UTC_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

export function isValidIsoTimestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    ISO_UTC_TIMESTAMP_PATTERN.test(value) &&
    !Number.isNaN(Date.parse(value))
  );
}

export function isActorProtocolOutput(value: unknown): value is ActorProtocolOutput {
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

export function isProcessExecutionSummary(value: unknown): value is ProcessExecutionSummary {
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
  const stdoutBytes = value["stdoutBytes"];
  const stderrBytes = value["stderrBytes"];
  const firstOutputMs = value["firstOutputMs"];
  const lastOutputMs = value["lastOutputMs"];
  const silentDurationMs = value["silentDurationMs"];
  if (stdoutBytes !== undefined && !isNonNegativeInteger(stdoutBytes)) {
    return false;
  }
  if (stderrBytes !== undefined && !isNonNegativeInteger(stderrBytes)) {
    return false;
  }
  if (firstOutputMs !== undefined && !isNullableNonNegativeFiniteNumber(firstOutputMs)) {
    return false;
  }
  if (lastOutputMs !== undefined && !isNullableNonNegativeFiniteNumber(lastOutputMs)) {
    return false;
  }
  if (silentDurationMs !== undefined && !isNonNegativeFiniteNumber(silentDurationMs)) {
    return false;
  }
  if (firstOutputMs !== undefined && lastOutputMs !== undefined) {
    if ((firstOutputMs === null) !== (lastOutputMs === null)) {
      return false;
    }
    if (firstOutputMs !== null && lastOutputMs !== null && lastOutputMs < firstOutputMs) {
      return false;
    }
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

export function isAllowedWorkspacePath(relPath: string, allowedSet: ReadonlySet<string>): boolean {
  if (!isSafeRelativePosixPath(relPath)) {
    return false;
  }
  return allowedSet.has(relPath);
}

export function isWorkspaceDiffSummary(value: unknown): value is WorkspaceDiffSummary {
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

export function isNullableSafeEvidenceFilePath(runId: string, value: unknown): value is string | null {
  return value === null || (typeof value === "string" && isSafeEvidenceFilePath(runId, value));
}

export function isEvidencePaths(value: unknown, runId: string): value is EvidencePaths {
  if (!isRecord(value)) {
    return false;
  }
  const reportPath = value["reportPath"];
  const actorPromptPath = value["actorPromptPath"];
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
    (actorPromptPath !== undefined && !isNullableSafeEvidenceFilePath(runId, actorPromptPath)) ||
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
    actorPromptPath ?? null,
    actorStdoutPath,
    actorStderrPath,
    diffPath,
    baselineVerifierPath,
    candidateVerifierPath,
    cleanReplayVerifierPath ?? null,
  ].filter((item): item is string => item !== null);
  return new Set(nonNullPaths).size === nonNullPaths.length;
}

export function isLaunchSummary(value: unknown): value is LaunchSummary {
  if (!isRecord(value)) {
    return false;
  }
  return (
    isStructuredOutputFormat(value["outputFormat"]) &&
    isStringArray(value["cliFlags"]) &&
    isStringArray(value["envVarNames"])
  );
}

function isNullableHttpStatusCode(value: unknown): value is number | null {
  return value === null || (isNonNegativeInteger(value) && value >= 100 && value <= 599);
}

export function isStructuredApiErrorSummary(value: unknown): value is StructuredApiErrorSummary {
  if (!isRecord(value)) {
    return false;
  }
  return (
    isNullableHttpStatusCode(value["httpStatus"]) &&
    isNullableNonEmptyString(value["errorType"]) &&
    isNullableNonEmptyString(value["errorCode"]) &&
    isNullableNonEmptyString(value["terminalReason"]) &&
    isNonEmptyString(value["message"]) &&
    isStructuredApiErrorSource(value["source"])
  );
}

export function isCliRetryDiagnosticsSummary(value: unknown): value is CliRetryDiagnosticsSummary {
  if (!isRecord(value)) {
    return false;
  }
  const cliInternalRetryCount = value["cliInternalRetryCount"];
  const cliInternalMaxRetries = value["cliInternalMaxRetries"];
  const cliInternalPlannedDelayMs = value["cliInternalPlannedDelayMs"];
  const orchestratorRetryCount = value["orchestratorRetryCount"];
  const lastRetryErrorStatus = value["lastRetryErrorStatus"];
  const lastRetryError = value["lastRetryError"];
  if (
    !isNonNegativeInteger(cliInternalRetryCount) ||
    !isNullableNonNegativeInteger(cliInternalMaxRetries) ||
    !isNonNegativeFiniteNumber(cliInternalPlannedDelayMs) ||
    !isNonNegativeInteger(orchestratorRetryCount) ||
    !isNullableHttpStatusCode(lastRetryErrorStatus) ||
    !isNullableNonEmptyString(lastRetryError)
  ) {
    return false;
  }
  if (
    cliInternalRetryCount === 0 &&
    (cliInternalPlannedDelayMs !== 0 ||
      cliInternalMaxRetries !== null ||
      lastRetryErrorStatus !== null ||
      lastRetryError !== null)
  ) {
    return false;
  }
  return true;
}

export function isExecutionDiagnosticsSummary(
  value: unknown,
): value is ExecutionDiagnosticsSummary {
  if (!isRecord(value)) {
    return false;
  }
  const outputFormat = value["outputFormat"];
  const stdoutBytes = value["stdoutBytes"];
  const stderrBytes = value["stderrBytes"];
  const firstOutputMs = value["firstOutputMs"];
  const lastOutputMs = value["lastOutputMs"];
  const silentDurationMs = value["silentDurationMs"];
  const logTruncated = value["logTruncated"];
  const eventCount = value["eventCount"];
  const malformedEventCount = value["malformedEventCount"];
  const lastEventType = value["lastEventType"];
  const hasCliInitEvent = value["hasCliInitEvent"];
  const hasModelResponseEvent = value["hasModelResponseEvent"];
  const firstCliInitMs = value["firstCliInitMs"];
  const firstModelResponseMs = value["firstModelResponseMs"];
  const toolCallCount = value["toolCallCount"];
  const toolNames = value["toolNames"];
  const hasFinalResultEvent = value["hasFinalResultEvent"];
  const streamIncomplete = value["streamIncomplete"];
  const launchSummary = value["launchSummary"];
  const apiError = value["apiError"];
  const retrySummary = value["retrySummary"];

  if (
    !isStructuredOutputFormat(outputFormat) ||
    !isNonNegativeInteger(stdoutBytes) ||
    !isNonNegativeInteger(stderrBytes) ||
    !isNullableNonNegativeFiniteNumber(firstOutputMs) ||
    !isNullableNonNegativeFiniteNumber(lastOutputMs) ||
    !isNonNegativeFiniteNumber(silentDurationMs) ||
    typeof logTruncated !== "boolean" ||
    !isNonNegativeInteger(eventCount) ||
    !isNonNegativeInteger(malformedEventCount) ||
    !isNullableNonEmptyString(lastEventType) ||
    typeof hasCliInitEvent !== "boolean" ||
    typeof hasModelResponseEvent !== "boolean" ||
    !isNullableNonNegativeFiniteNumber(firstCliInitMs) ||
    !isNullableNonNegativeFiniteNumber(firstModelResponseMs) ||
    !isNonNegativeInteger(toolCallCount) ||
    !isStringArray(toolNames) ||
    typeof hasFinalResultEvent !== "boolean" ||
    typeof streamIncomplete !== "boolean" ||
    !isLaunchSummary(launchSummary) ||
    (apiError !== undefined && apiError !== null && !isStructuredApiErrorSummary(apiError)) ||
    (retrySummary !== undefined &&
      retrySummary !== null &&
      !isCliRetryDiagnosticsSummary(retrySummary))
  ) {
    return false;
  }
  if ((firstOutputMs === null) !== (lastOutputMs === null)) {
    return false;
  }
  if (firstOutputMs !== null && lastOutputMs !== null && lastOutputMs < firstOutputMs) {
    return false;
  }
  if (hasCliInitEvent && firstCliInitMs === null) {
    return false;
  }
  if (!hasCliInitEvent && firstCliInitMs !== null) {
    return false;
  }
  if (hasModelResponseEvent && firstModelResponseMs === null) {
    return false;
  }
  if (!hasModelResponseEvent && firstModelResponseMs !== null) {
    return false;
  }
  if (toolCallCount === 0 && toolNames.length > 0) {
    return false;
  }
  return true;
}

export function isNullableNonNegativeInteger(value: unknown): value is number | null {
  return value === null || isNonNegativeInteger(value);
}

export function isNullableNonNegativeFiniteNumber(value: unknown): value is number | null {
  return value === null || isNonNegativeFiniteNumber(value);
}

export function isAdapterSummary(value: unknown): value is AdapterSummary {
  if (!isRecord(value)) {
    return false;
  }
  return (
    isRunSource(value["name"]) &&
    isNullableNonEmptyString(value["cliVersion"]) &&
    isNullableNonEmptyString(value["executable"])
  );
}

export function isModelVerificationSummary(value: unknown): value is ModelVerificationSummary {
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

export function isUsageSummary(value: unknown): value is UsageSummary {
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

export function isCostSummary(value: unknown): value is CostSummary {
  if (!isRecord(value)) {
    return false;
  }
  const totalUsd = value["totalUsd"];
  const currency = value["currency"];
  const source = value["source"];
  const costBasis = value["costBasis"];
  const billingMode = value["billingMode"];
  const cliReportedUsd = value["cliReportedUsd"];
  const budgetCapUsd = value["budgetCapUsd"];
  const hardCapEnforced = value["hardCapEnforced"];
  if (
    !isNullableNonNegativeFiniteNumber(totalUsd) ||
    currency !== "USD" ||
    !isUsageDataSource(source) ||
    (costBasis !== undefined && !isCostBasis(costBasis)) ||
    (billingMode !== undefined && !isBillingMode(billingMode)) ||
    (cliReportedUsd !== undefined && !isNullableNonNegativeFiniteNumber(cliReportedUsd)) ||
    !isNullableNonNegativeFiniteNumber(budgetCapUsd) ||
    typeof hardCapEnforced !== "boolean"
  ) {
    return false;
  }
  if (source === "unknown" && totalUsd !== null) {
    return false;
  }
  if (source === "subscription_quota" && totalUsd !== null) {
    return false;
  }
  if (billingMode === "subscription_quota" && totalUsd !== null) {
    return false;
  }
  if (costBasis !== undefined) {
    if (costBasis === "unknown" && (source !== "unknown" || totalUsd !== null)) {
      return false;
    }
    if (costBasis === "not_applicable" && (source !== "not_applicable" || totalUsd !== null)) {
      return false;
    }
    if (costBasis === "subscription_included") {
      if (
        totalUsd !== null ||
        (source !== "subscription_quota" && source !== "simulated_fake_cli") ||
        (billingMode !== undefined && billingMode !== "subscription_quota")
      ) {
        return false;
      }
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

export function isIsolationReportSummary(value: unknown): value is IsolationReportSummary {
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
