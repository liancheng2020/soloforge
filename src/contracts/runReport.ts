import {
  type CandidateArtifactSummary, isRecord, isStringArray, isSafeRelativePosixPath,
  type VerificationStagesSummary, type RunReportValidationConstraints, type RunReport, isSafeRunId,
  isRunSource, isRunScenario, isMockScenario, isRunStatus, isFailureCode, isValidIsoTimestamp,
  isNonNegativeFiniteNumber, isNonEmptyString, isProcessExecutionSummary, isActorProtocolOutput,
  isAssertionRunResult, isWorkspaceDiffSummary, isEvidencePaths, DEFAULT_FIXTURE_ALLOWED_PATHS,
  isExecutionDiagnosticsSummary, isExecutionMode, isAgentRole, isNullableNonEmptyString,
  isAdapterSummary, isModelVerificationSummary, isUsageSummary, isCostSummary,
  isIsolationEffectiveMode, isIsolationReportSummary, isAllowedWorkspacePath, BLOCKED_FAILURE_CODES,
  FAILED_FAILURE_CODES,
} from "./execution.js";
import { isNumberedAcceptanceCriterion } from "./review.js";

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
  const warnings = value["warnings"];
  if (warnings !== undefined && !isStringArray(warnings)) {
    return false;
  }
  const executionDiagnostics = value["executionDiagnostics"];
  if (
    executionDiagnostics !== undefined &&
    executionDiagnostics !== null &&
    !isExecutionDiagnosticsSummary(executionDiagnostics)
  ) {
    return false;
  }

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
        usage.source === "subscription_quota" ||
        cost.source === "cli_reported" ||
        cost.source === "subscription_quota" ||
        (cost.costBasis !== undefined &&
          cost.costBasis !== "simulated" &&
          cost.costBasis !== "unknown" &&
          !(cost.costBasis === "subscription_included" && cost.billingMode === "subscription_quota"))
      ) {
        return false;
      }
    } else if (executionMode === "real_cli") {
      if (
        (source !== "claude_code_cli" && source !== "codex_cli") ||
        isAi !== true ||
        usage.source === "simulated_fake_cli" ||
        usage.source === "subscription_quota" ||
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

  // Optional V01-C2 frozen Designer acceptance basis validation.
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
  if (frozenAcceptanceCriteria !== undefined) {
    if (
      !Array.isArray(frozenAcceptanceCriteria) ||
      frozenAcceptanceCriteria.length === 0 ||
      !frozenAcceptanceCriteria.every(isNumberedAcceptanceCriterion)
    ) {
      return false;
    }
    const seenCriteriaIds = new Set<string>();
    for (const item of frozenAcceptanceCriteria) {
      const norm = item.id.trim().toUpperCase();
      if (seenCriteriaIds.has(norm)) {
        return false;
      }
      seenCriteriaIds.add(norm);
    }
  }
  if ((frozenRequirementSummary !== undefined) !== (frozenAcceptanceCriteria !== undefined)) {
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
          evidence.cleanReplayVerifierPath === null ||
          (executionDiagnostics !== undefined &&
            executionDiagnostics !== null &&
            (executionDiagnostics.streamIncomplete ||
              !executionDiagnostics.hasFinalResultEvent ||
              (executionDiagnostics.apiError !== undefined &&
                executionDiagnostics.apiError !== null)))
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
