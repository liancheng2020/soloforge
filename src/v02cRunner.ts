import { createStageBudget, type FinalReportInput } from "./orchestration/stageBudget.js";
import { isDeepStrictEqual } from "node:util";
import { parseCases, parseDesign, parseReview, participantHistory, prepareRoles, RoleFailure } from "./v02Roles.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { evaluateCrossModelIndependence } from "./crossModelIndependence.js";
import { rejectRealRepositoryPath } from "./fixture.js";
import {
  redactText,
  sanitizeThrownError,
  toRelativeEvidencePath,
} from "./redaction.js";
import { CURRENT_CANDIDATE_DIGEST_VERSION, computeCandidateDigest } from "./reviewRunner.js";
import { getDefaultEvidenceBaseDir } from "./runner.js";
import { getDefaultStateDbPath, InvalidUsageRowError, SqliteStateStore } from "./stateStore.js";
import type {
  CandidateRecord,
  ExecutionAttemptRecord,
  ExecutionNodeRecord,
} from "./stateTypes.js";
import {
  computeFileSha256Sync,
  DEFAULT_WORKSPACE_KEY,
  matchesWorkbenchExecutionProfile,
} from "./taskOrchestrator.js";
import {
  CANDIDATE_A_BUGGY_AC3_DELIVERY_FILTER_MJS,
  CANDIDATE_AUTHORITY_VIOLATION_DELIVERY_FILTER_MJS,
  CANDIDATE_B_AC2_URL_PERSISTENCE_DEFECT_MJS,
  CANDIDATE_B_FIXED_DELIVERY_FILTER_MJS,
  CANDIDATE_SUBTLE_SET_FILTER_CLEAR_DEFECT_MJS,
  cleanupDeliveryRecordsFixture,
  computeDeliveryRecordsBaselineRef,
  createDeliveryRecordsFixture,
  DELIVERY_FIXTURE_ALLOWED_FILE,
  DELIVERY_FIXTURE_ALLOWED_PATHS,
  DELIVERY_FIXTURE_PROTECTED_PATHS,
  validateV02BFixedRequirement,
  V02B_DEFAULT_RAW_REQUIREMENT,
  V02B_FROZEN_ACCEPTANCE_CRITERIA,
  V02B_FROZEN_REQUIREMENT_SUMMARY,
} from "./v02bFixture.js";
import {
  buildMockParticipantSummary,
  type V02BDesignReport,
  type V02BDeveloperReport,
  type V02BReviewReport,
} from "./v02bRunner.js";
import type {
  V02BSealedTestPlan,
  V02BVerificationReport,
} from "./v02bVerifier.js";
import {
  generateSealedIndependentTestPlan,
  runV02BProgrammaticVerification,
  V02C_SUPPLEMENTAL_CASE_SET_FILTER_NULL,
  type V02CSupplementalCase,
} from "./v02bVerifier.js";
import {
  buildV02CAmbiguityOptions,
  buildV02CDeveloperDecisionOptions,
  buildV02CTesterDecisionOptions,
  forbiddenCandidateMarkers,
  parseStoredRoleLaunchLimits,
  resolveV02CBudgetPolicy,
  resolveV02CScenarioProfile,
  resolveV02CLimits,
  sortEvidenceByExecutionOrder,
  summarizeV02CUsage,
} from "./v02cPolicies.js";
import { ownsWorkspaceLease, validLeaseTime } from "./orchestration/taskPrimitives.js";
import { auditUsageHistory, budgetPolicySnapshotMatches } from "./orchestration/v02cRecovery.js";
import { BudgetLedgerMismatchError, BudgetPolicyUnavailableError, V02COrchestrator, type V02CAttemptTelemetry, type V02CDecisionPauseAction } from "./v02cOrchestrator.js";
import { readV02CReport } from "./v02cReport.js";
import {
  V02C_LIMIT_CEILINGS,
} from "./v02cPolicies.js";
import { V02C_SCENARIOS } from "./v02cTypes.js";
import type {
  BudgetPolicyConfig,
  SupervisedRepositoryRoleSnapshot,
  SupervisedRepositoryRunInput,
  V02CCandidateTrace,
  V02CStageTelemetryOverride,
  V02CClock,
  V02CDecisionRecord,
  V02CFaults,
  V02CFourRoleReport,
  V02CHardCheckResult,
  V02CLimits,
  V02CResolvedDecisionConclusion,
  V02CRunOptions,
  V02CRunResult,
  V02CScenario,
  V02CUsageSummary,
} from "./v02cTypes.js";
import {
  AGENT_ROLES,
  isCrossModelIndependenceReport,
  isIndependencePolicy,
  isRecord,
  type AgentRole,
  type CrossModelIndependenceReport,
  type IndependencePolicy,
  type NumberedAcceptanceCriterion,
  type RoleParticipantSummary,
} from "./types.js";
import {
  applyDeliveredPatchToCleanWorkspace,
  captureWorkspaceSnapshot,
  computeWorkspaceDiff,
  computeWorkspaceSnapshotDigest,
} from "./workspaceDiff.js";
import { parseIsolatedProjectConfig, type V03CIsolatedProjectConfig } from "./isolatedWorkspace.js";
import { runSafeGit } from "./delivery/gitPrimitives.js";
import {
  PROFILE_VERIFIER_IGNORE_DIRS,
  parseProjectProfileBinding,
  runProjectProfileVerification,
  validateProfileVerificationEvidenceContent,
  type ProjectProfileRunInput,
  type ProjectProfileTaskBinding,
} from "./projectProfileVerifier.js";
import { isolatedScenario } from "./scenarios/isolated.js";

class V02CRunCancelled extends Error {}

export interface V02CManualClock extends V02CClock {
  advance(ms: number): void;
  set(ms: number): void;
}

export function createManualV02CClock(startMs: number = Date.now()): V02CManualClock {
  let current = startMs;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += Math.max(0, Math.floor(ms));
    },
    set: (ms: number) => {
      current = ms;
    },
  };
}

const SYSTEM_CLOCK: V02CClock = { now: () => Date.now() };

function canonicalSafetyPath(input: string): string {
  let current = path.resolve(input);
  const missingSuffix: string[] = [];
  for (let hops = 0; hops < 64; hops += 1) {
    if (existsSync(current)) {
      try {
        return path.join(realpathSync(current), ...missingSuffix);
      } catch {
        break;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    missingSuffix.unshift(path.basename(current));
    current = parent;
  }
  return path.resolve(input);
}

function isPathWithin(parentPath: string, childPath: string): boolean {
  const relative = path.relative(parentPath, childPath);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function parsePersistedV02CFaults(value: unknown): V02CFaults | null {
  if (!isRecord(value)) return null;
  const result: {
    ambiguityAt?: "design" | "test_plan" | "develop" | "review";
    verifierTransientFailures?: number;
    environmentFailureKind?: "environment_error" | "permission_denied" | "tool_missing";
    stageDurationsMs?: Partial<Record<"design" | "test_plan" | "develop" | "verify" | "review", number>>;
    roleDelaysMs?: Partial<Record<"design" | "test_plan" | "develop" | "review", number>>;
    stageTelemetry?: Partial<Record<"design" | "test_plan" | "develop" | "review", V02CStageTelemetryOverride>>;
    simulatedHumanWaitMs?: number;
    unconfirmedTimeout?: boolean;
    developerReplayFault?: "cancelled_confirmed" | "cancelled_unconfirmed" | "failed" | "unconfirmed_exit";
    verifierCancellationFault?: "cancelled_confirmed" | "cancelled_unconfirmed";
    verifierWorkDelayMs?: number;
  } = {};
  if (value["ambiguityAt"] !== undefined) {
    if (
      value["ambiguityAt"] !== "design" &&
      value["ambiguityAt"] !== "test_plan" &&
      value["ambiguityAt"] !== "develop" &&
      value["ambiguityAt"] !== "review"
    ) {
      return null;
    }
    result.ambiguityAt = value["ambiguityAt"];
  }
  if (value["verifierTransientFailures"] !== undefined) {
    const count = value["verifierTransientFailures"];
    if (typeof count !== "number" || !Number.isInteger(count) || count < 0) return null;
    result.verifierTransientFailures = count;
  }
  if (value["environmentFailureKind"] !== undefined) {
    const kind = value["environmentFailureKind"];
    if (kind !== "environment_error" && kind !== "permission_denied" && kind !== "tool_missing") return null;
    result.environmentFailureKind = kind;
  }
  if (value["stageDurationsMs"] !== undefined) {
    const rawDurations = value["stageDurationsMs"];
    if (!isRecord(rawDurations)) return null;
    const allowedStages = ["design", "test_plan", "develop", "verify", "review"] as const;
    const durations: Partial<Record<(typeof allowedStages)[number], number>> = {};
    for (const stage of allowedStages) {
      const raw = rawDurations[stage];
      if (raw === undefined) continue;
      if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return null;
      durations[stage] = raw;
    }
    if (Object.keys(rawDurations).some((key) => !(allowedStages as readonly string[]).includes(key))) {
      return null;
    }
    result.stageDurationsMs = durations;
  }
  if (value["simulatedHumanWaitMs"] !== undefined) {
    const wait = value["simulatedHumanWaitMs"];
    if (typeof wait !== "number" || !Number.isFinite(wait) || wait < 0) return null;
    result.simulatedHumanWaitMs = wait;
  }
  if (value["roleDelaysMs"] !== undefined) {
    const rawDelays = value["roleDelaysMs"];
    if (!isRecord(rawDelays)) return null;
    const allowedRoles = ["design", "test_plan", "develop", "review"] as const;
    const delays: Partial<Record<(typeof allowedRoles)[number], number>> = {};
    for (const role of allowedRoles) {
      const raw = rawDelays[role];
      if (raw === undefined) continue;
      if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return null;
      delays[role] = raw;
    }
    if (Object.keys(rawDelays).some((key) => !(allowedRoles as readonly string[]).includes(key))) {
      return null;
    }
    result.roleDelaysMs = delays;
  }
  if (value["unconfirmedTimeout"] !== undefined) {
    if (typeof value["unconfirmedTimeout"] !== "boolean") return null;
    result.unconfirmedTimeout = value["unconfirmedTimeout"];
  }
  if (value["developerReplayFault"] !== undefined) {
    const fault = value["developerReplayFault"];
    if (fault !== "cancelled_confirmed" && fault !== "cancelled_unconfirmed" && fault !== "failed" && fault !== "unconfirmed_exit") return null;
    result.developerReplayFault = fault;
  }
  if (value["verifierCancellationFault"] !== undefined) {
    const fault = value["verifierCancellationFault"];
    if (fault !== "cancelled_confirmed" && fault !== "cancelled_unconfirmed") return null;
    result.verifierCancellationFault = fault;
  }
  if (value["verifierWorkDelayMs"] !== undefined) {
    const delay = value["verifierWorkDelayMs"];
    if (typeof delay !== "number" || !Number.isFinite(delay) || delay < 0) return null;
    result.verifierWorkDelayMs = delay;
  }
  if (value["stageTelemetry"] !== undefined) {
    const rawTelemetry = value["stageTelemetry"];
    if (!isRecord(rawTelemetry)) return null;
    const allowedStages = ["design", "test_plan", "develop", "review"] as const;
    if (Object.keys(rawTelemetry).some((key) => !(allowedStages as readonly string[]).includes(key))) {
      return null;
    }
    const parsed: Partial<Record<(typeof allowedStages)[number], V02CStageTelemetryOverride>> = {};
    for (const stage of allowedStages) {
      const item = rawTelemetry[stage];
      if (item === undefined) continue;
      if (!isRecord(item)) return null;
      parsed[stage] = item as V02CStageTelemetryOverride;
    }
    result.stageTelemetry = parsed;
  }
  return result;
}

function toAttemptTelemetry(override: V02CStageTelemetryOverride | undefined): V02CAttemptTelemetry | undefined {
  if (override === undefined) return undefined;
  return {
    ...(override.requestedModel !== undefined ? { requestedModel: override.requestedModel } : {}),
    ...(override.returnedModel !== undefined ? { returnedModel: override.returnedModel } : {}),
    ...(override.verifiedUpstreamModel !== undefined ? { verifiedUpstreamModel: override.verifiedUpstreamModel } : {}),
    ...(override.modelVerificationStatus !== undefined ? { modelVerificationStatus: override.modelVerificationStatus } : {}),
    ...(override.cliLaunches !== undefined ? { cliLaunchCount: override.cliLaunches } : {}),
    ...(override.modelApiRequests !== undefined ? { modelApiRequests: override.modelApiRequests } : {}),
    ...(override.inputTokens !== undefined ? { inputTokens: override.inputTokens } : {}),
    ...(override.outputTokens !== undefined ? { outputTokens: override.outputTokens } : {}),
    ...(override.cacheReadTokens !== undefined ? { cacheReadTokens: override.cacheReadTokens } : {}),
    ...(override.cacheCreationTokens !== undefined ? { cacheCreationTokens: override.cacheCreationTokens } : {}),
    ...(override.totalTokens !== undefined ? { totalTokens: override.totalTokens } : {}),
    ...(override.usageSource !== undefined ? { usageSource: override.usageSource } : {}),
    ...(override.billingMode !== undefined ? { billingMode: override.billingMode } : {}),
    ...(override.costSource !== undefined ? { costSource: override.costSource } : {}),
    ...(override.settledCostUsd !== undefined ? { costUsd: override.settledCostUsd } : {}),
  };
}

const NODE_PRIORITY: Readonly<Record<ExecutionNodeRecord["nodeType"], number>> = {
  design: 0,
  test_plan: 1,
  develop: 2,
  verify: 3,
  review: 4,
};

function makeId(prefix: string, nowMs: number): string {
  const now = new Date(nowMs);
  const pad = (n: number): string => String(n).padStart(2, "0");
  const stamp = [
    now.getUTCFullYear(),
    pad(now.getUTCMonth() + 1),
    pad(now.getUTCDate()),
    "-",
    pad(now.getUTCHours()),
    pad(now.getUTCMinutes()),
    pad(now.getUTCSeconds()),
  ].join("");
  return `${prefix}-${stamp}-${randomUUID().slice(0, 8)}`;
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function makeRoleSnapshot(role: "designer" | "tester" | "developer" | "reviewer", timeoutMs: number) {
  return {
    role,
    toolKind: "mock",
    executionMode: "mock",
    simulated: true,
    connectionName: `offline-mock-${role}`,
    provider: "mock",
    protocol: "mock",
    authType: "none",
    billingMode: "not_applicable",
    requestedModel: "mock-deterministic",
    permissionMode: role === "developer" ? "acceptEdits" : "plan",
    allowedTools: role === "developer" ? ["Read", "Edit"] : ["Read"],
    timeoutMs,
    allowRealExecution: false,
    allowSendRepoContent: false,
  };
}

export function buildV02CConfigSnapshot(params: {
  readonly workspaceKey: string;
  readonly customTaskId?: boolean;
  readonly evidenceDir: string;
  readonly independencePolicy: IndependencePolicy;
  readonly timeoutMs: number;
  readonly baselineRef: string;
  readonly scenario: V02CScenario;
  readonly limits: V02CLimits;
  readonly budgetPolicy?: BudgetPolicyConfig;
  readonly roleMaxLaunches?: Readonly<Partial<Record<"designer" | "tester" | "developer" | "reviewer", number>>>;
  readonly tempWorkspaceParent?: string;
  readonly tempWorkspaceRoot?: string;
  readonly faults: V02CFaults;
}): Readonly<Record<string, unknown>> {
  return {
    workflowMode: "four_role_v02c",
    fixtureKind: "fictional_delivery_records",
    customTaskId: params.customTaskId ?? true,
    simulated: true,
    workspaceKey: params.workspaceKey,
    evidenceDir: path.resolve(params.evidenceDir),
    baselineRef: params.baselineRef,
    independencePolicy: params.independencePolicy,
    timeoutMs: params.timeoutMs,
    ...(params.tempWorkspaceParent !== undefined ? { tempWorkspaceParent: path.resolve(params.tempWorkspaceParent) } : {}),
    ...(params.tempWorkspaceRoot !== undefined ? { tempWorkspaceRoot: path.resolve(params.tempWorkspaceRoot) } : {}),
    v02c: {
      scenario: params.scenario,
      limits: params.limits,
      ...(params.budgetPolicy !== undefined ? { budgetPolicy: params.budgetPolicy } : {}),
      ...(params.roleMaxLaunches !== undefined ? { roleMaxLaunches: params.roleMaxLaunches } : {}),
      faults: params.faults,
    },
    roles: {
      designer: makeRoleSnapshot("designer", params.timeoutMs),
      tester: makeRoleSnapshot("tester", params.timeoutMs),
      developer: makeRoleSnapshot("developer", params.timeoutMs),
      reviewer: makeRoleSnapshot("reviewer", params.timeoutMs),
    },
  };
}

function pickNextReadyNode(
  nodes: readonly ExecutionNodeRecord[],
  requirementVersion: number,
): ExecutionNodeRecord | undefined {
  return nodes
    .filter((node) => node.requirementVersion === requirementVersion && node.status === "ready")
    .sort((a, b) => {
      const p = (NODE_PRIORITY[a.nodeType] ?? 99) - (NODE_PRIORITY[b.nodeType] ?? 99);
      return p !== 0 ? p : a.createdAt.localeCompare(b.createdAt);
    })[0];
}

function candidateSourceFor(scenario: V02CScenario, round: number): string {
  if (scenario === "authority_violation") return CANDIDATE_AUTHORITY_VIOLATION_DELIVERY_FILTER_MJS;
  if (scenario === "supplement_defect") {
    return round === 1 ? CANDIDATE_SUBTLE_SET_FILTER_CLEAR_DEFECT_MJS : CANDIDATE_B_FIXED_DELIVERY_FILTER_MJS;
  }
  if (scenario === "no_progress") return CANDIDATE_A_BUGGY_AC3_DELIVERY_FILTER_MJS;
  if (scenario === "different_defects") {
    if (round === 1) return CANDIDATE_A_BUGGY_AC3_DELIVERY_FILTER_MJS;
    if (round === 2) return CANDIDATE_B_AC2_URL_PERSISTENCE_DEFECT_MJS;
    return CANDIDATE_B_FIXED_DELIVERY_FILTER_MJS;
  }
  if (
    scenario === "supplement_correct" ||
    scenario === "human_ambiguity" ||
    scenario === "human_ambiguity_test_plan" ||
    scenario === "human_ambiguity_develop" ||
    scenario === "human_ambiguity_review" ||
    scenario === "human_wait" ||
    scenario === "environment_error" ||
    scenario === "strict_independence" ||
    scenario === "role_limit" ||
    scenario === "stage_timeout" ||
    scenario === "task_time_limit"
  ) {
    return CANDIDATE_B_FIXED_DELIVERY_FILTER_MJS;
  }
  return round === 1 ? CANDIDATE_A_BUGGY_AC3_DELIVERY_FILTER_MJS : CANDIDATE_B_FIXED_DELIVERY_FILTER_MJS;
}

type PreparedReport = {
  readonly report: V02BVerificationReport;
  readonly reportRelPath: string;
  readonly reportSha256: string;
  readonly profileEvidenceRelPath?: string;
  readonly profileEvidenceSha256?: string;
};

async function runVerificationForScenario(params: {
  readonly taskId: string;
  readonly candidate: CandidateRecord;
  readonly evidenceDir: string;
  readonly node: ExecutionNodeRecord;
  readonly attempt: ExecutionAttemptRecord;
  readonly planArtifacts: {
    readonly plan: V02BSealedTestPlan;
    readonly planEvidence: { readonly filePath: string; readonly contentSha256: string };
  };
  readonly requirementDigest: string;
  readonly baselineRef: string;
  readonly criteriaIds: readonly string[];
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly transientFailureKind: V02CFaults["environmentFailureKind"] | null;
  readonly verifierCancellationFault: V02CFaults["verifierCancellationFault"] | null;
  readonly onUnconfirmedExit: (reason: string) => void;
  readonly tempWorkspaceParent?: string;
  readonly isolatedProjectConfig?: V03CIsolatedProjectConfig | null;
  readonly projectProfileBinding?: ProjectProfileTaskBinding | null;
  readonly projectProfileRun?: ProjectProfileRunInput | null;
  readonly supervisedRun?: SupervisedRepositoryRunInput | null;
}): Promise<PreparedReport> {
  const verifyId = makeId(`verify-v02c-r${String(params.node.round)}`, Date.now());
  const injected = params.transientFailureKind !== null;
  if (params.verifierCancellationFault !== null) {
    const exitConfirmed = params.verifierCancellationFault === "cancelled_confirmed";
    const startedAtMs = Date.now();
    const finishedAtMs = startedAtMs + 1;
    const summary = exitConfirmed
      ? "Programmatic verifier was cancelled with confirmed child-process exit."
      : "Programmatic verifier was cancelled, but child-process exit could not be confirmed.";
    if (!exitConfirmed) params.onUnconfirmedExit(summary);
    const reportRelPath = toRelativeEvidencePath(verifyId, "report.json");
    const stdoutRelPath = toRelativeEvidencePath(verifyId, "verifier.stdout.log");
    const stderrRelPath = toRelativeEvidencePath(verifyId, "verifier.stderr.log");
    const report: V02BVerificationReport = {
      schemaVersion: "v02b-verification-report.1",
      executionMode: "programmatic",
      verifierIsAgent: false,
      simulatedSubject: true,
      verifyId,
      taskId: params.taskId,
      requirementVersion: params.candidate.requirementVersion,
      round: params.candidate.round,
      candidateId: params.candidate.candidateId,
      candidateDigest: params.candidate.candidateDigest,
      diffSha256: params.candidate.diffSha256,
      snapshotSha256: params.candidate.snapshotSha256,
      developerRunId: params.candidate.sourceRunId,
      nodeId: params.node.nodeId,
      attemptId: params.attempt.attemptId,
      verificationPlanVersion: params.planArtifacts.plan.verificationPlanVersion,
      testPlanPath: params.planArtifacts.planEvidence.filePath,
      testPlanSha256: params.planArtifacts.planEvidence.contentSha256,
      casesSha256: params.planArtifacts.plan.casesSha256,
      startedAt: new Date(startedAtMs).toISOString(),
      finishedAt: new Date(finishedAtMs).toISOString(),
      durationMs: 1,
      status: "cancelled",
      passed: false,
      failureCode: "cancelled",
      cleanReplayVerified: false,
      protectedPathsUntouched: false,
      totalTests: 0,
      passedTests: 0,
      failedTests: 0,
      cases: [],
      minimalFailureHandoff: null,
      exitConfirmed,
      exitCode: null,
      signal: null,
      summary,
      sanitizedError: summary,
      evidence: {
        reportPath: reportRelPath,
        stdoutPath: stdoutRelPath,
        stderrPath: stderrRelPath,
      },
    };
    const verifyDirAbs = path.join(params.evidenceDir, verifyId);
    await mkdir(verifyDirAbs, { recursive: true });
    await writeFile(path.join(params.evidenceDir, stdoutRelPath), "", "utf8");
    await writeFile(path.join(params.evidenceDir, stderrRelPath), "", "utf8");
    const text = `${JSON.stringify(report, null, 2)}\n`;
    await writeFile(path.join(params.evidenceDir, reportRelPath), text, "utf8");
    return { report, reportRelPath, reportSha256: sha256(text) };
  }
  if (params.projectProfileBinding !== undefined && params.projectProfileBinding !== null && !injected) {
    const binding = params.projectProfileBinding;
    const profileResult = await runProjectProfileVerification({
      project: {
        id: binding.projectId,
        name: binding.projectName,
        path: binding.rootPath,
        commands: binding.commands,
        allowedPaths: binding.allowedPaths,
        forbiddenPaths: binding.forbiddenPaths,
        hardLimits: {
          protectedPaths: binding.protectedPaths,
        },
      },
      baselineSha: params.baselineRef,
      verifyId,
      taskId: params.taskId,
      requirementVersion: params.candidate.requirementVersion,
      requirementDigest: params.requirementDigest,
      candidate: params.candidate,
      nodeId: params.node.nodeId,
      attemptId: params.attempt.attemptId,
      evidenceDir: params.evidenceDir,
      testPlanRelPath: params.planArtifacts.planEvidence.filePath,
      testPlanSha256: params.planArtifacts.planEvidence.contentSha256,
      expectedPlanVersion: params.planArtifacts.plan.verificationPlanVersion,
      expectedCriteriaIds: params.criteriaIds,
      sourceMode: params.planArtifacts.plan.executionMode,
      beforeCommand: () => assertSupervisedAuthorization(params.supervisedRun),
      constraints: binding.constraints,
      ...(params.tempWorkspaceParent !== undefined ? { tempWorkspaceParent: params.tempWorkspaceParent } : {}),
      commandTimeoutMs: params.projectProfileRun?.commandTimeoutMs ?? params.supervisedRun?.commandTimeoutMs ?? params.timeoutMs,
      casesTimeoutMs: params.projectProfileRun?.casesTimeoutMs ?? params.supervisedRun?.casesTimeoutMs ?? params.timeoutMs,
      ...((params.projectProfileRun?.extraEnv ?? params.supervisedRun?.extraEnv) !== undefined
        ? { extraEnv: (params.projectProfileRun?.extraEnv ?? params.supervisedRun?.extraEnv)! }
        : {}),
      signal: params.signal,
      onUnconfirmedExit: params.onUnconfirmedExit,
    });
    if (profileResult.report.exitConfirmed) assertSupervisedAuthorization(params.supervisedRun);
    return {
      report: profileResult.report,
      reportRelPath: profileResult.reportRelPath,
      reportSha256: profileResult.reportSha256,
      profileEvidenceRelPath: profileResult.profileEvidenceRelPath,
      profileEvidenceSha256: profileResult.profileEvidenceSha256,
    };
  }
  if (params.isolatedProjectConfig !== undefined && params.isolatedProjectConfig !== null && !injected) {
    return await isolatedScenario.verify({
      config: params.isolatedProjectConfig,
      verifyId,
      taskId: params.taskId,
      candidate: params.candidate,
      evidenceBaseDir: params.evidenceDir,
      testPlanRelPath: params.planArtifacts.planEvidence.filePath,
      expectedPlanSha256: params.planArtifacts.planEvidence.contentSha256,
      nodeId: params.node.nodeId,
      attemptId: params.attempt.attemptId,
      expectedPlanVersion: params.planArtifacts.plan.verificationPlanVersion,
      expectedRequirementDigest: params.requirementDigest,
      expectedCriteriaIds: params.criteriaIds,
      tempWorkspaceParent: params.tempWorkspaceParent ?? os.tmpdir(),
      timeoutMs: params.timeoutMs,
      signal: params.signal,
      onUnconfirmedExit: params.onUnconfirmedExit,
    });
  }
  const result = await runV02BProgrammaticVerification({
    verifyId,
    sourceMode: params.planArtifacts.plan.executionMode,
    taskId: params.taskId,
    candidate: params.candidate,
    evidenceBaseDir: params.evidenceDir,
    testPlanRelPath: params.planArtifacts.planEvidence.filePath,
    expectedPlanSha256: params.planArtifacts.planEvidence.contentSha256,
    nodeId: params.node.nodeId,
    attemptId: params.attempt.attemptId,
    expectedPlanVersion: params.planArtifacts.plan.verificationPlanVersion,
    expectedRequirementDigest: params.requirementDigest,
    expectedBaselineRef: params.baselineRef,
    expectedCriteriaIds: params.criteriaIds,
    timeoutMs: params.timeoutMs,
    signal: params.signal,
    onUnconfirmedExit: params.onUnconfirmedExit,
    simulateVerifierError: injected,
    ...(params.tempWorkspaceParent !== undefined ? { tempWorkspaceParent: params.tempWorkspaceParent } : {}),
  });
  if (!injected || params.transientFailureKind === "environment_error") {
    return {
      report: result.report,
      reportRelPath: result.reportRelPath,
      reportSha256: result.reportSha256,
    };
  }
  const mappedCode = params.transientFailureKind === "permission_denied" ? "permission_denied" : "executable_not_found";
  const summary =
    params.transientFailureKind === "permission_denied"
      ? "Programmatic verifier was denied execute permission; no business defect was inferred."
      : "Programmatic verifier tool was missing (ENOENT); no business defect was inferred.";
  const rewritten: V02BVerificationReport = {
    ...result.report,
    failureCode: mappedCode,
    summary,
    sanitizedError: summary,
  };
  const abs = path.join(params.evidenceDir, result.reportRelPath);
  const text = `${JSON.stringify(rewritten, null, 2)}\n`;
  await writeFile(abs, text, "utf8");
  return { report: rewritten, reportRelPath: result.reportRelPath, reportSha256: sha256(text) };
}

export async function runV02CFourRoleTask(options: V02CRunOptions = {}): Promise<V02CRunResult> {
  return runV02CInternal(options);
}

export async function resumeV02CFourRoleTask(options: V02CRunOptions): Promise<V02CRunResult> {
  return runV02CInternal({ ...options, resumeOnly: true });
}

function assertSupervisedAuthorization(run: SupervisedRepositoryRunInput | null | undefined): void {
  if (run && (!run.hostAuthorized || !run.isAuthorized())) {
    throw new RoleFailure("supervised_delivery_authorization_revoked", "受控执行授权已撤销，停止后续调度。", false, true);
  }
}

async function runV02CInternal(options: V02CRunOptions): Promise<V02CRunResult> {
  const clockProfile =
    options.clock === undefined
      ? resolveV02CScenarioProfile({
          scenario: options.scenario ?? "normal",
          ...(options.limits !== undefined ? { limits: options.limits } : {}),
          ...(options.faults !== undefined ? { faults: options.faults } : {}),
        })
      : null;
  const syntheticClock =
    options.clock === undefined &&
    clockProfile !== null &&
    clockProfile.ok &&
    clockProfile.faults.stageDurationsMs !== undefined;
  const clock: V02CClock = options.clock ?? (syntheticClock ? createManualV02CClock(Date.now()) : SYSTEM_CLOCK);
  const startedAtMs = clock.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const collabId = makeId("v02c", startedAtMs);
  const evidenceBaseDir = path.resolve(options.evidenceBaseDir ?? getDefaultEvidenceBaseDir());
  const stateDbPath = path.resolve(options.stateDbPath ?? getDefaultStateDbPath(evidenceBaseDir));

  const supervisedRun = options.supervisedRun;
  if (supervisedRun !== undefined) {
    if (options.projectProfileRun !== undefined || options.external !== undefined) {
      throw new Error("supervisedRun cannot be combined with projectProfileRun or external options.");
    }
    if (supervisedRun.hostAuthorized !== true) {
      throw new Error("supervisedRun requires explicit trusted-host authorization.");
    }
    if (supervisedRun.sourceMode === "real_cli") {
      if (supervisedRun.external === undefined || supervisedRun.external.testHooks !== undefined || supervisedRun.roleProvider !== undefined) {
        throw new Error("supervisedRun real_cli requires real external profiles without fake_cli hooks or roleProvider.");
      }
    } else if (supervisedRun.roleProvider === undefined && supervisedRun.external?.testHooks === undefined) {
      throw new Error("supervisedRun fake_cli requires either roleProvider or external.testHooks.");
    }
  }
  const effectiveExternal = supervisedRun?.external ?? options.external;
  const supervisedRoleProvider = supervisedRun?.sourceMode === "fake_cli" ? supervisedRun.roleProvider : undefined;
  const activeProfileRoleProvider = options.projectProfileRun?.roleProvider ?? supervisedRoleProvider;

  const mode = supervisedRun ? supervisedRun.sourceMode : !options.external ? "mock" : options.external.testHooks ? "fake_cli" : "real_cli";
  const source = { executionMode: mode, simulated: mode !== "real_cli" } as const;
  if (options.roleMaxLaunches !== undefined && parseStoredRoleLaunchLimits(options.roleMaxLaunches) === null) {
    throw new Error("roleMaxLaunches must specify only known roles with integer limits from 1 to 4.");
  }
  if (options.external && (options.clock || options.faults || options.scenario || options.repoPath))
    throw new Error("External execution rejects scenarios, injected faults, clocks and repository paths.");
  if (options.resumeOnly === true) {
    const requestedTaskId = options.taskId?.trim() ?? "";
    if (!requestedTaskId) throw new Error("Task resume requires a non-empty taskId.");
    if (!existsSync(stateDbPath)) {
      throw new Error(`Task not found: ${requestedTaskId} (state DB does not exist at ${stateDbPath}).`);
    }
    const probe = new SqliteStateStore({ dbPath: stateDbPath });
    try {
      if (probe.getTask(requestedTaskId) === null) throw new Error(`Task not found: ${requestedTaskId}`);
    } finally {
      probe.close();
    }
  }

  if (options.resumeOnly !== true) await mkdir(evidenceBaseDir, { recursive: true });
  const store = new SqliteStateStore({ dbPath: stateDbPath });
  const executorBudgetCapability = {
    hardCapEnforced: false,
    verified: false,
    source: supervisedRoleProvider ? "supervised_fake_cli_standin" : effectiveExternal ? "external_cli_adapters" : "offline_mock_runner",
    executorKind: mode,
    note: "Offline mock and external CLI adapters do not enforce a verified provider hard monetary cap.",
  } as const;
  let workspaceLeaseToken: string | null = options.preAcquiredWorkspaceLeaseToken ?? null;
  const runContext = {
    now: () => clock.now(),
    writerToken: () => workspaceLeaseToken,
    executorBudgetCapability,
    ...(options.feishuDispatchPolicy !== undefined ? { feishuDispatchPolicy: options.feishuDispatchPolicy } : {}),
  };
  let orchestrator = new V02COrchestrator(store, evidenceBaseDir, runContext);
  let activeTaskId = options.taskId ?? `task-v02c-${collabId.slice("v02c-".length)}`;
  let reportEvidenceBaseDir = evidenceBaseDir;
  let effectiveWorkspaceKey = options.workspaceKey ?? DEFAULT_WORKSPACE_KEY;
  let effectiveTimeoutMs = options.timeoutMs ?? 15_000;
  let effectiveTempWorkspaceParent =
    options.tempWorkspaceParent === undefined ? undefined : path.resolve(options.tempWorkspaceParent);
  let effectiveTempWorkspaceRoot: string | undefined;
  let effectiveIndependencePolicy: IndependencePolicy =
    options.scenario === "strict_independence"
      ? "strict_cross_model"
      : (options.independencePolicy ?? "independent_session");
  let effectiveScenario: V02CScenario = options.scenario ?? "normal";
  let effectiveFaults: V02CFaults = options.faults ?? {};
  let isolatedProjectConfig: V03CIsolatedProjectConfig | null = null;
  let projectProfileBinding: ProjectProfileTaskBinding | null = null;
  if (options.external) effectiveIndependencePolicy = options.independencePolicy ?? "strict_cross_model";
  let runtime: Awaited<ReturnType<typeof prepareRoles>> | undefined;
  let taskPersisted = false;
  let resumed = false;
  let unconfirmedExitOccurred = false;
  let pendingUnconfirmedVerifierReason: string | null = null;
  let stagesExecuted = 0;
  const executionAbort = new AbortController();
  const onCallerAbort = (): void => {
    if (!executionAbort.signal.aborted) executionAbort.abort(options.signal?.reason ?? new Error("Cancelled by caller."));
  };
  if (options.signal?.aborted) onCallerAbort();
  else options.signal?.addEventListener("abort", onCallerAbort, { once: true });
  const cancelPollTimer = setInterval(() => {
    if (!taskPersisted || executionAbort.signal.aborted) return;
    try {
      const latest = store.getTask(activeTaskId);
      if (latest !== null && (latest.status === "cancelling" || latest.status === "cancelled")) {
        executionAbort.abort(new Error(latest.statusReason ?? "Task cancellation requested via state store."));
      }
    } catch {
      // Ignore transient SQLite contention during cancellation observation.
    }
  }, 20);
  cancelPollTimer.unref();

  const assertBudgetIntegrity = (): void => {
    const current = store.getTask(activeTaskId);
    if (!current || !auditUsageHistory(orchestrator, current).valid) throw new BudgetLedgerMismatchError();
  };

  const finalizeReport = async (params: FinalReportInput): Promise<V02CRunResult> => {
    const finishedAt = new Date(clock.now()).toISOString();
    const taskSnap = taskPersisted ? store.getTask(activeTaskId) : null;
    const evidences = taskPersisted ? store.listEvidences(activeTaskId) : [];
    const currentReqVersion = taskSnap?.currentRequirementVersion ?? 1;
    const traces: readonly V02CCandidateTrace[] = taskPersisted ? orchestrator.getCandidateTraces(activeTaskId) : [];
    const finalTrace = traces.at(-1) ?? null;
    const planArtifacts = taskPersisted ? orchestrator.latestPlanArtifacts(activeTaskId, currentReqVersion) : null;
    const designEv = sortEvidenceByExecutionOrder(
      store,
      evidences.filter(
        (ev) =>
          ev.valid &&
          ev.evidenceType === "design_report" &&
          ev.requirementVersion === currentReqVersion,
      ),
    ).at(-1);
    const reviewEv = sortEvidenceByExecutionOrder(
      store,
      evidences.filter(
        (ev) =>
          ev.valid &&
          ev.evidenceType === "review_report" &&
          ev.requirementVersion === currentReqVersion &&
          (planArtifacts === null ||
            ev.verificationPlanVersion === planArtifacts.plan.verificationPlanVersion) &&
          (finalTrace === null || ev.candidateId === finalTrace.candidateId),
      ),
    ).at(-1);
    let independence: CrossModelIndependenceReport | null = null;
    let criteriaResults: Array<V02CFourRoleReport["criteriaResults"][number]> = [];
    if (reviewEv !== undefined) {
      try {
        const parsed = JSON.parse(await readFile(path.join(reportEvidenceBaseDir, reviewEv.filePath), "utf8")) as unknown;
        if (isRecord(parsed)) {
          if (isRecord(parsed["independence"]) && isCrossModelIndependenceReport(parsed["independence"])) {
            independence = parsed["independence"];
          }
          if (Array.isArray(parsed["criteriaResults"])) {
            criteriaResults = [];
            for (const item of parsed["criteriaResults"]) {
              if (
                isRecord(item) &&
                typeof item["id"] === "string" &&
                (item["status"] === "pass" || item["status"] === "fail" || item["status"] === "insufficient_evidence") &&
                typeof item["evidence"] === "string"
              ) {
                criteriaResults.push({ id: item["id"], status: item["status"], evidence: item["evidence"] });
              }
            }
          }
        }
      } catch {
        // Corrupt optional display evidence is reflected through diagnostics/stop reason; authorization revalidates.
      }
    }
    const decisions: readonly V02CDecisionRecord[] = taskPersisted
      ? params.status === "waiting_decision"
        ? orchestrator.refreshDecisions(activeTaskId)
        : store.listV02CDecisions(activeTaskId)
      : [];
    const pendingDecision = decisions.find((item) => item.status === "pending") ?? null;
    const disagreements = taskPersisted ? store.listV02CDisagreements(activeTaskId) : [];
    const planRevisions = taskPersisted ? store.listV02CPlanRevisions(activeTaskId) : [];
    const observations = taskPersisted ? store.listV02CFailureObservations(activeTaskId) : [];
    const initialLimitRes = resolveV02CLimits(options.limits);
    const initialLimits: V02CLimits = initialLimitRes.ok
      ? initialLimitRes.limits
      : { ...V02C_LIMIT_CEILINGS };
    const fallbackUsage: V02CUsageSummary = summarizeV02CUsage(
      [],
      initialLimits,
      options.roleMaxLaunches,
    );
    if (params.deliveryEligible && taskSnap) assertBudgetIntegrity();
    let ledger: V02CUsageSummary;
    try {
      ledger = taskPersisted ? orchestrator.getUsage(activeTaskId) : fallbackUsage;
    } catch (error) {
      if (!taskPersisted || !(error instanceof InvalidUsageRowError || error instanceof BudgetPolicyUnavailableError)) throw error;
      // A report requires a complete ledger. Return task diagnostics without inventing a balance.
      const code = error instanceof BudgetPolicyUnavailableError ? "budget_policy_missing" : "budget_ledger_mismatch";
      if (workspaceLeaseToken === null) orchestrator.inspectRecovery(activeTaskId);
      else orchestrator.markNeedsInspection(activeTaskId, error.message, code);
      return {
        taskId: activeTaskId, stateDbPath, evidenceDir: reportEvidenceBaseDir, resumed,
        paused: false, waitingForDecision: false, report: null,
        detail: orchestrator.getBaseOrchestrator().getTaskDetail(activeTaskId),
      };
    }
    const hasParticipants = Boolean(options.external || supervisedRun);
    const participants = hasParticipants && taskPersisted
      ? participantHistory(store, activeTaskId, !params.deliveryEligible) : [];
    const usage: V02CUsageSummary = mode === "mock"
      ? ledger
      : {
          ...ledger,
          ...(mode === "real_cli" && ledger.roleStarts === 0
            ? { modelApiRequests: null, modelApiRequestsCompleteness: "unknown" as const }
            : {}),
          costNote:
            ledger.costCompleteness === "unknown"
              ? "See participants for CLI usage, cache and billing sources. Aggregate upstream cost is unverified."
              : ledger.costNote,
        };
    const finalAuthorization = finalTrace?.authorization ?? null;
    const effectiveDelivery = params.deliveryEligible && finalAuthorization?.authorized === true;
    const reportRelPath = toRelativeEvidencePath(collabId, "report.json");
    const hardChecks: readonly V02CHardCheckResult[] =
      taskPersisted && finalTrace !== null
        ? orchestrator.getHardChecksForCandidate(activeTaskId, finalTrace.candidateId)
        : [];
    let reworkHandoff = null;
    const lastRejection = disagreements.filter(d => d.requirementVersion === currentReqVersion &&
      d.category === "implementation_defect").at(-1);
    const failedRound = Math.max(lastRejection?.round ?? 0, observations.at(-1)?.developerRound ?? 0);
    if (failedRound > 0) {
      try { reworkHandoff = orchestrator.resolveReworkHandoff(activeTaskId, currentReqVersion, failedRound + 1); }
      catch { /* The authorization gate rejects missing or corrupt evidence. */ }
    }
    const report: V02CFourRoleReport = {
      schemaVersion: "v02c-four-role-report.1",
      workflowMode: "four_role_v02c",
      collabId,
      taskId: activeTaskId,
      ...source,
      ...(hasParticipants ? { participants } : {}),
      verifierIsAgent: false,
      scenario: effectiveScenario,
      stateDbPath,
      evidenceDir: reportEvidenceBaseDir,
      status: effectiveDelivery ? "passed" : params.status,
      taskStatus: taskSnap?.status ?? (params.status === "passed" ? "ready_for_delivery" : "failed"),
      deliveryEligible: effectiveDelivery,
      failureCode: effectiveDelivery ? null : params.failureCode,
      stopReason: redactText(params.stopReason),
      startedAt,
      finishedAt,
      durationMs: Math.max(0, clock.now() - startedAtMs),
      requestedIndependencePolicy: effectiveIndependencePolicy,
      independence,
      requirementVersion: currentReqVersion,
      baselineRef: taskSnap?.baselineRef ?? computeDeliveryRecordsBaselineRef(),
      designReportPath: designEv?.filePath ?? null,
      testPlanPath: planArtifacts?.planEvidence.filePath ?? null,
      verificationPlanVersion: planArtifacts?.plan.verificationPlanVersion ?? null,
      candidates: traces,
      reworkHandoff,
      finalCandidateId: finalTrace?.candidateId ?? null,
      finalAuthorization,
      criteriaResults,
      hardChecks,
      disagreements,
      decisions,
      pendingDecisionId: pendingDecision?.decisionId ?? null,
      planRevisions,
      supplementRecords: planRevisions
        .filter((item) => item.revision > 1)
        .map((item) => ({
          verificationPlanVersion: item.verificationPlanVersion,
          previousPlanVersion: item.previousPlanVersion,
          reason: item.changeReason,
          preservedCaseCount: item.caseIds.length - item.addedCaseIds.length,
          addedCaseIds: item.addedCaseIds,
        })),
      failureObservations: observations,
      developerReworkRounds: usage.developerReworkRounds,
      usage,
      progressQueryCount: 0,
      orchestratorDecision: redactText(params.orchestratorDecision),
      sanitizedError: params.sanitizedError === undefined || params.sanitizedError === null ? null : redactText(params.sanitizedError),
      reportPath: reportRelPath,
    };
    const stillOwnsWorkspace = (): boolean => {
      if (workspaceLeaseToken === null) return true;
      const lease = store.getWorkspaceLease(effectiveWorkspaceKey);
      if (lease?.taskId !== activeTaskId || lease.leaseToken !== workspaceLeaseToken ||
          lease.holderPid !== process.pid || !validLeaseTime(lease.expiresAt, Date.now())) return false;
      // A rejected settlement must not silently become a task-level report.
      return !store.listAttempts(activeTaskId).some(a => a.status === "running");
    };
    if (params.writeReport && stillOwnsWorkspace()) {
      const dir = path.join(reportEvidenceBaseDir, collabId);
      await mkdir(dir, { recursive: true });
      const abs = path.join(dir, "report.json");
      await writeFile(abs, `${JSON.stringify(report, null, 2)}\n`, "utf8");
      const existingTaskCollabId = taskSnap?.collabId ?? null;
      let previousReportWasAuthorizedSuccess = false;
      if (!params.preserveTaskReportPointer && resumed && existingTaskCollabId !== null && !report.deliveryEligible) {
        try {
          const previousReport = await readV02CReport(existingTaskCollabId, reportEvidenceBaseDir);
          previousReportWasAuthorizedSuccess =
            previousReport.taskId === activeTaskId &&
            previousReport.status === "passed" &&
            previousReport.deliveryEligible === true &&
            previousReport.finalAuthorization?.authorized === true;
        } catch {
          previousReportWasAuthorizedSuccess = false;
        }
      }
      if (taskPersisted && params.preserveTaskReportPointer !== true) {
        const sha = computeFileSha256Sync(abs);
        if (sha !== null) {
          try {
            store.runInTransaction(() => {
              if (!stillOwnsWorkspace()) return;
              if (report.deliveryEligible) assertBudgetIntegrity();
              orchestrator.getBaseOrchestrator().recordTaskEvidence(activeTaskId, {
                evidenceType: "collab_report",
                filePath: reportRelPath,
                contentSha256: sha,
                summary: {
                  collabId,
                  workflowMode: "four_role_v02c",
                  simulated: source.simulated,
                  status: report.status,
                  deliveryEligible: report.deliveryEligible,
                  failureCode: report.failureCode,
                },
              });
              if (!previousReportWasAuthorizedSuccess) {
                orchestrator.getBaseOrchestrator().setTaskCollabId(activeTaskId, collabId);
              }
            });
          } catch (error) {
            if (error instanceof BudgetLedgerMismatchError) throw error;
            // Final report persistence is best-effort if task is already terminal or integrity is under inspection.
          }
        }
      }
    }
    return {
      taskId: activeTaskId,
      stateDbPath,
      evidenceDir: reportEvidenceBaseDir,
      paused: params.status === "waiting_decision",
      waitingForDecision: params.status === "waiting_decision",
      resumed,
      report: params.writeReport || options.external || supervisedRun ? report : null,
      detail: taskPersisted ? orchestrator.getBaseOrchestrator().getTaskDetail(activeTaskId) : null,
    };
  };

  const finalizeCancellation = async (reason: string): Promise<V02CRunResult> => {
    const cancellation = orchestrator.cancelTask(activeTaskId, reason, workspaceLeaseToken);
    if (cancellation.cancelled && cancellation.cancellationState === "cancelled") {
      return await finalizeReport({
        status: "cancelled",
        deliveryEligible: false,
        failureCode: "cancelled",
        stopReason: "cancellation_confirmed",
        orchestratorDecision: `Cancellation confirmed; no further role, verifier, evidence commit, or authorization may proceed. ${reason}`,
        writeReport: true,
      });
    }
    if (cancellation.cancellationState === "cancelling") {
      return await finalizeReport({
        status: "blocked",
        deliveryEligible: false,
        failureCode: "cancelling",
        stopReason: "cancellation_pending_exit_confirmation",
        orchestratorDecision: `Cancellation requested, but the active writer has not yet confirmed exit. ${cancellation.reason}`,
        writeReport: true,
        preserveTaskReportPointer: true,
      });
    }
    if (cancellation.cancellationState === "needs_inspection") {
      unconfirmedExitOccurred = true;
      return await finalizeReport({
        status: "blocked",
        deliveryEligible: false,
        failureCode: "writer_blocked_unconfirmed_exit",
        stopReason: "cancellation_unconfirmed_exit",
        orchestratorDecision: `Cancellation could not confirm exit; task requires inspection and lease remains blocked. ${cancellation.reason}`,
        writeReport: true,
        preserveTaskReportPointer: true,
      });
    }
    return await finalizeReport({
      status: "cancelled",
      deliveryEligible: false,
      failureCode: "cancelled",
      stopReason: "cancellation_confirmed",
      orchestratorDecision: `Cancellation confirmed: ${reason}`,
      writeReport: true,
    });
  };

  try {
    const existing = options.taskId !== undefined ? store.getTask(options.taskId) : null;
    if (options.resumeOnly === true && existing === null) {
      throw new Error(`Task not found: ${options.taskId ?? ""}`);
    }
    if (existing && (existing.configSnapshot["sourceMode"] ?? "mock") !== mode)
      throw new Error("Execution mode mismatch: provide all four original role profiles and renew authorization.");
    if (existing?.workflowMode === "four_role_v02c") {
      const frozen = store.getV02CTaskPolicy(existing.taskId);
      if (!frozen || (options.budgetPolicy !== undefined && (options.budgetPolicy.countAndTimeLimitsAccepted === false ||
          !budgetPolicySnapshotMatches(options.budgetPolicy, frozen)))) {
        resumed = true;
        taskPersisted = true;
        reportEvidenceBaseDir = path.resolve(existing.evidenceDir);
        orchestrator = new V02COrchestrator(store, reportEvidenceBaseDir, runContext);
        return await finalizeReport({
          status: "blocked", deliveryEligible: false, failureCode: "config_snapshot_mismatch",
          stopReason: "Resume budget conflicts with the frozen task policy.",
          orchestratorDecision: "Resume rejected before role preflight or dispatch.",
          writeReport: true, preserveTaskReportPointer: true,
        });
      }
    }
    let resolvedBudgetPolicy: BudgetPolicyConfig | undefined;
    if (!existing && (options.external || options.budgetPolicy !== undefined)) {
      const budgetPolicyRes = resolveV02CBudgetPolicy(options.budgetPolicy, executorBudgetCapability);
      if (!budgetPolicyRes.ok) {
        return await finalizeReport({
          status: "blocked",
          deliveryEligible: false,
          failureCode: budgetPolicyRes.failureCode,
          stopReason: budgetPolicyRes.reason,
          orchestratorDecision: "Blocked by V04-C budget guardrail before task creation.",
          writeReport: true,
        });
      }
      resolvedBudgetPolicy = budgetPolicyRes.policy;
    }
    if (supervisedRun && !supervisedRun.isAuthorized()) {
      return await finalizeReport({ status: "blocked", deliveryEligible: false,
        failureCode: "supervised_delivery_authorization_revoked", stopReason: "受控执行授权已撤销",
        orchestratorDecision: "Authorization revoked before preflight.", writeReport: false });
    }
    if (effectiveExternal) {
      const saved = existing?.configSnapshot["independencePolicy"];
      if (saved === "strict_cross_model" || saved === "independent_session") {
        if (options.independencePolicy && saved !== options.independencePolicy) throw new Error("Policy mismatch");
        effectiveIndependencePolicy = saved;
      }
      if (existing && !options.resumeOnly && supervisedRun === undefined) throw new Error("Use task resume to continue an external task.");
      const externalWithProject =
        supervisedRun !== undefined
          ? {
              ...effectiveExternal,
              projectContext: {
                rootPath: supervisedRun.binding.rootPath,
                constraints: supervisedRun.binding.constraints,
                baselineSha: supervisedRun.binding.baselineSha,
                allowedPaths: supervisedRun.binding.allowedPaths,
                forbiddenPaths: supervisedRun.binding.forbiddenPaths,
                protectedPaths: supervisedRun.binding.protectedPaths,
              },
            }
          : effectiveExternal;
      try {
        runtime = await prepareRoles(externalWithProject, effectiveIndependencePolicy, evidenceBaseDir, executionAbort.signal);
      } catch (err) {
        return await finalizeReport({ status: "blocked", deliveryEligible: false, failureCode: "preflight_failed",
          stopReason: sanitizeThrownError(err).message, orchestratorDecision: "External role preflight rejected.", writeReport: false });
      }
      const expectedBaseline = supervisedRun !== undefined ? supervisedRun.binding.baselineSha : computeDeliveryRecordsBaselineRef();
      if (existing && (!isDeepStrictEqual(existing.configSnapshot["roles"], runtime.snapshot) ||
          existing.baselineRef !== expectedBaseline || existing.configSnapshot["simulated"] !== source.simulated))
        return await finalizeReport({ status: "blocked", deliveryEligible: false, failureCode: "config_snapshot_mismatch",
          stopReason: "Frozen role profile, executable, route or fixture changed.", orchestratorDecision: "Resume rejected.", writeReport: false });
    }
    if (existing !== null) {
      resumed = true;
      taskPersisted = true;
      activeTaskId = existing.taskId;
      reportEvidenceBaseDir = path.resolve(existing.evidenceDir);
      orchestrator = new V02COrchestrator(store, reportEvidenceBaseDir, runContext);
      if (existing.workflowMode !== "four_role_v02c") {
        return await finalizeReport({
          status: "blocked",
          deliveryEligible: false,
          failureCode: "preflight_failed",
          stopReason: `Task workflowMode=${existing.workflowMode}, expected four_role_v02c.`,
          orchestratorDecision: "Resume configuration rejected before dispatch.",
          writeReport: false,
        });
      }
      const rawV02c = existing.configSnapshot["v02c"];
      if (!isRecord(rawV02c)) {
        return await finalizeReport({
          status: "blocked",
          deliveryEligible: false,
          failureCode: "config_snapshot_mismatch",
          stopReason: "Persisted task lacks v02c scenario/limit snapshot.",
          orchestratorDecision: "Resume configuration rejected before dispatch.",
          writeReport: false,
        });
      }
      const persistedScenario = rawV02c["scenario"];
      if (
        typeof persistedScenario !== "string" ||
        !(V02C_SCENARIOS as readonly string[]).includes(persistedScenario)
      ) {
        return await finalizeReport({ status: "blocked", deliveryEligible: false, failureCode: "config_snapshot_mismatch", stopReason: "Persisted scenario is invalid.", orchestratorDecision: "Resume rejected.", writeReport: false });
      }
      effectiveScenario = persistedScenario as V02CScenario;
      const resumeConfigConflict = async (reason: string): Promise<V02CRunResult> =>
        finalizeReport({
          status: "blocked",
          deliveryEligible: false,
          failureCode: "config_snapshot_mismatch",
          stopReason: reason,
          orchestratorDecision: "Resume configuration rejected before any role, verifier, quota deduction, or state transition.",
          writeReport: true,
          preserveTaskReportPointer: true,
        });
      if (!matchesWorkbenchExecutionProfile(store, existing)) {
        return await resumeConfigConflict("Execution profile no longer matches the frozen task creation record.");
      }
      if (existing.configSnapshot["v03cPractice"] !== undefined) {
        isolatedProjectConfig = parseIsolatedProjectConfig(existing.configSnapshot);
        if (isolatedProjectConfig === null || existing.baselineRef !== isolatedProjectConfig.headSha) {
          return await resumeConfigConflict("Persisted isolated project practice binding is malformed or baselineRef mismatches headSha.");
        }
      }
      if (existing.configSnapshot["supervisedHostAuth"] !== undefined) {
        if (supervisedRun === undefined || supervisedRun.hostAuthorized !== true) {
          return await resumeConfigConflict("Supervised delivery resume requires active trusted-host authorization and supervisedRun.");
        }
        if (
          existing.configSnapshot["sourceMode"] !== supervisedRun.sourceMode ||
          existing.configSnapshot["simulated"] !== (supervisedRun.sourceMode !== "real_cli")
        ) {
          return await resumeConfigConflict("Supervised delivery resume sourceMode does not match persisted task snapshot.");
        }
        projectProfileBinding = parseProjectProfileBinding(existing.configSnapshot);
        const requestedProfile = parseProjectProfileBinding({ projectProfile: supervisedRun.binding });
        const expectedRoles = runtime ? runtime.snapshot : supervisedRun.roles;
        if (
          projectProfileBinding === null ||
          existing.baselineRef !== projectProfileBinding.baselineSha ||
          JSON.stringify(requestedProfile) !== JSON.stringify(projectProfileBinding) ||
          !isDeepStrictEqual(existing.configSnapshot["roles"], expectedRoles)
        ) {
          return await resumeConfigConflict("Cannot resume supervised delivery task with a missing, malformed, or changed project profile or role snapshot.");
        }
      } else if (existing.configSnapshot["projectProfile"] !== undefined) {
        if (typeof options.projectProfileRun?.roleProvider.review !== "function") {
          return await resumeConfigConflict("Project-profile resume requires the offline Reviewer.");
        }
        projectProfileBinding = parseProjectProfileBinding(existing.configSnapshot);
        const requestedProfile = parseProjectProfileBinding({ projectProfile: options.projectProfileRun.binding });
        if (projectProfileBinding === null || existing.baselineRef !== projectProfileBinding.baselineSha ||
            JSON.stringify(requestedProfile) !== JSON.stringify(projectProfileBinding)) {
          return await resumeConfigConflict("Cannot resume with a missing, malformed or changed project profile.");
        }
      }
      const shouldCheckEvidenceDir =
        options.evidenceBaseDirExplicit === true ||
        (options.evidenceBaseDirExplicit === undefined && options.evidenceBaseDir !== undefined);
      if (shouldCheckEvidenceDir && path.resolve(existing.evidenceDir) !== path.resolve(evidenceBaseDir)) {
        return await resumeConfigConflict(
          `Resume evidenceDir (${path.resolve(evidenceBaseDir)}) conflicts with persisted task evidenceDir (${path.resolve(existing.evidenceDir)}).`,
        );
      }
      if (
        options.workspaceKey !== undefined &&
        (options.workspaceKeyExplicit === true || options.workspaceKey !== DEFAULT_WORKSPACE_KEY) &&
        options.workspaceKey !== existing.workspaceKey
      ) {
        return await resumeConfigConflict(
          `Resume workspaceKey (${options.workspaceKey}) conflicts with persisted task workspaceKey (${existing.workspaceKey}).`,
        );
      }
      const persistedIndependenceCandidate = existing.configSnapshot["independencePolicy"];
      const persistedIndependencePolicy = isIndependencePolicy(persistedIndependenceCandidate)
        ? persistedIndependenceCandidate
        : null;
      if (persistedIndependencePolicy === null) {
        return await resumeConfigConflict("Persisted task has no valid independencePolicy snapshot.");
      }
      if (
        options.independencePolicy !== undefined &&
        options.independencePolicy !== persistedIndependencePolicy
      ) {
        return await resumeConfigConflict(
          `Resume independencePolicy (${options.independencePolicy}) conflicts with persisted task independencePolicy (${persistedIndependencePolicy}); resume may not silently upgrade or downgrade policy.`,
        );
      }
      const persistedTimeout = existing.configSnapshot["timeoutMs"];
      if (typeof persistedTimeout !== "number" || !Number.isFinite(persistedTimeout) || persistedTimeout <= 0) {
        return await resumeConfigConflict("Persisted task has no valid timeoutMs snapshot.");
      }
      if (options.timeoutMs !== undefined && options.timeoutMs !== persistedTimeout) {
        return await resumeConfigConflict(
          `Resume timeoutMs (${String(options.timeoutMs)}) conflicts with persisted task timeoutMs (${String(persistedTimeout)}).`,
        );
      }
      const persistedRequirement = store.getRequirementVersion(existing.taskId, existing.currentRequirementVersion);
      if (persistedRequirement === null) {
        return await resumeConfigConflict("Persisted current requirement version is missing.");
      }
      if (
        options.requirement !== undefined &&
        options.requirement.trim() !== persistedRequirement.rawRequirement.trim()
      ) {
        return await resumeConfigConflict(
          `Resume requirement conflicts with persisted task requirement v${String(existing.currentRequirementVersion)}; requirement changes require an explicit local decision.`,
        );
      }
      const policy = orchestrator.getPolicy(activeTaskId);
      const persistedLimits: V02CLimits = {
        maxStageMs: policy.maxStageMs,
        maxTaskMs: policy.maxTaskMs,
        maxReworkRounds: policy.maxReworkRounds,
        maxRoleStarts: policy.maxRoleStarts,
        maxSafeRetries: policy.maxSafeRetries,
        decisionTtlMs: policy.decisionTtlMs,
      };
      if (options.roleMaxLaunches !== undefined) {
        const frozen = orchestrator.getUsage(activeTaskId).roleLaunchLimits;
        const requested = options.roleMaxLaunches;
        if (AGENT_ROLES.some(role => requested[role] !== undefined && requested[role] !== frozen[role])) {
          return await resumeConfigConflict("Resume role launch limits conflict with the frozen task budget.");
        }
      }
      if (options.limits !== undefined) {
        const merged = resolveV02CLimits({ ...persistedLimits, ...options.limits });
        if (!merged.ok || JSON.stringify(merged.limits) !== JSON.stringify(persistedLimits)) {
          return await resumeConfigConflict("Resume limit overrides conflict with the persisted task policy; limits are frozen per task.");
        }
      }
      if (options.scenario !== undefined && options.scenario !== effectiveScenario) {
        return await resumeConfigConflict(`Resume scenario ${options.scenario} conflicts with persisted ${effectiveScenario}.`);
      }
      effectiveIndependencePolicy = persistedIndependencePolicy;
      effectiveTimeoutMs = persistedTimeout;
      const persistedWorkspaceParent = existing.configSnapshot["tempWorkspaceParent"];
      if (persistedWorkspaceParent !== undefined) {
        if (typeof persistedWorkspaceParent !== "string" || persistedWorkspaceParent.trim().length === 0) {
          return await resumeConfigConflict("Persisted tempWorkspaceParent is malformed.");
        }
        const resolvedWorkspaceParent = path.resolve(persistedWorkspaceParent);
        if (effectiveTempWorkspaceParent !== undefined && effectiveTempWorkspaceParent !== resolvedWorkspaceParent) {
          return await resumeConfigConflict("Resume tempWorkspaceParent conflicts with the persisted task workspace snapshot.");
        }
        effectiveTempWorkspaceParent = resolvedWorkspaceParent;
      }
      const persistedTempWorkspaceRoot = existing.configSnapshot["tempWorkspaceRoot"];
      if (persistedTempWorkspaceRoot !== undefined) {
        if (typeof persistedTempWorkspaceRoot !== "string" || persistedTempWorkspaceRoot.trim().length === 0) {
          return await resumeConfigConflict("Persisted tempWorkspaceRoot is malformed.");
        }
        effectiveTempWorkspaceRoot = path.resolve(persistedTempWorkspaceRoot);
      }
      effectiveWorkspaceKey = existing.workspaceKey;
      const persistedFaults = parsePersistedV02CFaults(rawV02c["faults"] ?? {});
      if (persistedFaults === null) {
        return await finalizeReport({ status: "blocked", deliveryEligible: false, failureCode: "config_snapshot_mismatch", stopReason: "Persisted V02-C fault profile is malformed.", orchestratorDecision: "Resume rejected before dispatch.", writeReport: false });
      }
      if (options.faults !== undefined && !isDeepStrictEqual(options.faults, persistedFaults)) {
        return await resumeConfigConflict("Resume faults conflict with the frozen task profile.");
      }
      effectiveFaults = persistedFaults;
      await mkdir(reportEvidenceBaseDir, { recursive: true });
    } else {
      if (options.projectProfileRun !== undefined) {
        if (typeof options.projectProfileRun.roleProvider.review !== "function") {
          return await finalizeReport({
            status: "blocked", deliveryEligible: false, failureCode: "preflight_failed",
            stopReason: "Project-profile tasks require an explicit offline Reviewer.",
            orchestratorDecision: "Blocked before task creation.", writeReport: false,
          });
        }
        if (options.external !== undefined) {
          return await finalizeReport({
            status: "blocked",
            deliveryEligible: false,
            failureCode: "preflight_failed",
            stopReason: "projectProfileRun uses honest offline mock role stand-ins and cannot be combined with external real_cli options.",
            orchestratorDecision: "Blocked before task creation.",
            writeReport: false,
          });
        }
        const validatedProfile = parseProjectProfileBinding({ projectProfile: options.projectProfileRun.binding });
        if (validatedProfile === null) {
          return await finalizeReport({
            status: "blocked",
            deliveryEligible: false,
            failureCode: "preflight_failed",
            stopReason: "projectProfileRun binding is malformed or missing a 40-char frozen baselineSha.",
            orchestratorDecision: "Blocked before task creation.",
            writeReport: false,
          });
        }
        const wb = options.projectProfileRun.workbenchBinding;
        if (wb !== undefined) {
          const wbInner = isRecord(wb["v03b1"]) ? wb["v03b1"] : wb;
          const wbAuth = isRecord(wbInner["authorization"]) ? wbInner["authorization"] : null;
          const wbExecMode = wbInner["executionMode"];
          if (wbAuth?.["realDelivery"] === true || wbExecMode === "supervised_delivery") {
            return await finalizeReport({
              status: "blocked",
              deliveryEligible: false,
              failureCode: "preflight_failed",
              stopReason: "Offline project-profile role stand-ins must never claim realDelivery=true or supervised_delivery.",
              orchestratorDecision: "Blocked before task creation.",
              writeReport: false,
            });
          }
        }
        if (typeof options.requirement !== "string" || options.requirement.trim().length === 0) {
          return await finalizeReport({
            status: "blocked",
            deliveryEligible: false,
            failureCode: "preflight_failed",
            stopReason: "projectProfileRun requires a non-empty requirement.",
            orchestratorDecision: "Blocked before task creation.",
            writeReport: false,
          });
        }
        projectProfileBinding = validatedProfile;
      } else if (supervisedRun !== undefined) {
        if (supervisedRun.hostAuthorized !== true) {
          return await finalizeReport({
            status: "blocked",
            deliveryEligible: false,
            failureCode: "preflight_failed",
            stopReason: "supervisedRun requires active trusted-host authorization.",
            orchestratorDecision: "Blocked before task creation.",
            writeReport: false,
          });
        }
        if (supervisedRoleProvider !== undefined && typeof supervisedRoleProvider.review !== "function") {
          return await finalizeReport({
            status: "blocked",
            deliveryEligible: false,
            failureCode: "preflight_failed",
            stopReason: "supervisedRun roleProvider requires an explicit Reviewer.",
            orchestratorDecision: "Blocked before task creation.",
            writeReport: false,
          });
        }
        const validatedProfile = parseProjectProfileBinding({ projectProfile: supervisedRun.binding });
        if (validatedProfile === null) {
          return await finalizeReport({
            status: "blocked",
            deliveryEligible: false,
            failureCode: "preflight_failed",
            stopReason: "supervisedRun binding is malformed or missing a 40-char frozen baselineSha.",
            orchestratorDecision: "Blocked before task creation.",
            writeReport: false,
          });
        }
        if (typeof options.requirement !== "string" || options.requirement.trim().length === 0) {
          return await finalizeReport({
            status: "blocked",
            deliveryEligible: false,
            failureCode: "preflight_failed",
            stopReason: "supervisedRun requires a non-empty requirement.",
            orchestratorDecision: "Blocked before task creation.",
            writeReport: false,
          });
        }
        projectProfileBinding = validatedProfile;
      } else {
        const fixed = validateV02BFixedRequirement(options.requirement ?? V02B_DEFAULT_RAW_REQUIREMENT);
        if (!fixed.ok) {
          return await finalizeReport({ status: "blocked", deliveryEligible: false, failureCode: "preflight_failed", stopReason: fixed.reason, orchestratorDecision: "Blocked before task creation.", writeReport: false });
        }
        try {
          rejectRealRepositoryPath(options.repoPath);
        } catch (repoErr: unknown) {
          const msg = sanitizeThrownError(repoErr).message;
          return await finalizeReport({ status: "blocked", deliveryEligible: false, failureCode: "real_repo_rejected", stopReason: msg, orchestratorDecision: "Blocked before task creation.", writeReport: false });
        }
      }
      const profileRes = resolveV02CScenarioProfile({
        scenario: effectiveScenario,
        ...(options.limits !== undefined ? { limits: options.limits } : {}),
        ...(options.faults !== undefined ? { faults: options.faults } : {}),
      });
      if (!profileRes.ok) {
        return await finalizeReport({ status: "blocked", deliveryEligible: false, failureCode: "preflight_failed", stopReason: profileRes.reason, orchestratorDecision: "Invalid V02-C scenario/limit profile.", writeReport: true });
      }
      effectiveFaults = profileRes.faults;
      const baselineRef = projectProfileBinding !== null ? projectProfileBinding.baselineSha : computeDeliveryRecordsBaselineRef();
      const baseConfigSnapshot = buildV02CConfigSnapshot({
        customTaskId: options.taskId !== undefined,
        workspaceKey: effectiveWorkspaceKey,
        evidenceDir: evidenceBaseDir,
        independencePolicy: effectiveIndependencePolicy,
        timeoutMs: effectiveTimeoutMs,
        baselineRef,
        scenario: effectiveScenario,
        limits: profileRes.limits,
        ...(resolvedBudgetPolicy !== undefined ? { budgetPolicy: resolvedBudgetPolicy } : {}),
        ...(options.roleMaxLaunches !== undefined ? { roleMaxLaunches: options.roleMaxLaunches } : {}),
        ...(effectiveTempWorkspaceParent !== undefined ? { tempWorkspaceParent: effectiveTempWorkspaceParent } : {}),
        ...(effectiveTempWorkspaceParent !== undefined ? { tempWorkspaceRoot: path.resolve(os.tmpdir()) } : {}),
        faults: effectiveFaults,
      });
      const configSnapshot: Readonly<Record<string, unknown>> =
        supervisedRun !== undefined && projectProfileBinding !== null
          ? {
              ...baseConfigSnapshot,
              fixtureKind: "supervised_repository_workspace",
              sourceMode: mode,
              simulated: source.simulated,
              roles: runtime ? runtime.snapshot : supervisedRun.roles,
              projectProfile: projectProfileBinding,
              supervisedHostAuth: supervisedRun.supervisedHostAuth,
              ...(supervisedRun.workbenchBinding !== undefined
                ? isRecord(supervisedRun.workbenchBinding["v03b1"])
                  ? {
                      v03b1: supervisedRun.workbenchBinding["v03b1"],
                      ...(typeof supervisedRun.workbenchBinding["v03b1BindingDigest"] === "string"
                        ? { v03b1BindingDigest: supervisedRun.workbenchBinding["v03b1BindingDigest"] }
                        : {}),
                    }
                  : { workbench: supervisedRun.workbenchBinding }
                : {}),
            }
          : projectProfileBinding !== null
            ? {
                ...baseConfigSnapshot,
                fixtureKind: "project_profile_offline_drill",
                sourceMode: "mock",
                simulated: true,
                projectProfile: projectProfileBinding,
                ...(options.projectProfileRun?.workbenchBinding !== undefined
                  ? isRecord(options.projectProfileRun.workbenchBinding["v03b1"])
                    ? {
                        v03b1: options.projectProfileRun.workbenchBinding["v03b1"],
                        ...(typeof options.projectProfileRun.workbenchBinding["v03b1BindingDigest"] === "string"
                          ? { v03b1BindingDigest: options.projectProfileRun.workbenchBinding["v03b1BindingDigest"] }
                          : {}),
                      }
                    : { workbench: options.projectProfileRun.workbenchBinding }
                  : {}),
              }
            : runtime
              ? { ...baseConfigSnapshot, sourceMode: mode, simulated: source.simulated, roles: runtime.snapshot }
              : baseConfigSnapshot;
      const created = orchestrator.createTask({
        taskId: activeTaskId,
        workspaceKey: effectiveWorkspaceKey,
        baselineRef,
        rawRequirement: options.requirement ?? V02B_DEFAULT_RAW_REQUIREMENT,
        configSnapshot,
        evidenceDir: evidenceBaseDir,
        limits: profileRes.limits,
        ...(resolvedBudgetPolicy !== undefined ? { budgetPolicy: resolvedBudgetPolicy } : {}),
      });
      activeTaskId = created.task.taskId;
      taskPersisted = true;
    }

    if (executionAbort.signal.aborted) {
      return await finalizeCancellation(
        executionAbort.signal.reason instanceof Error
          ? executionAbort.signal.reason.message
          : "Cancellation requested before dispatch.",
      );
    }

    if (resumed) {
      try {
        rejectRealRepositoryPath(options.repoPath);
      } catch (repoErr: unknown) {
        const msg = sanitizeThrownError(repoErr).message;
        return await finalizeReport({
          status: "blocked",
          deliveryEligible: false,
          failureCode: "real_repo_rejected",
          stopReason: msg,
          orchestratorDecision: "Resume rejected real repository path before dispatch.",
          writeReport: true,
          preserveTaskReportPointer: true,
        });
      }
      const existingAfterValidation = store.getTask(activeTaskId);
      if (existingAfterValidation?.status === "cancelled") {
        const cancellationReports = store
          .listEvidences(activeTaskId)
          .filter(
            (evidence) =>
              evidence.valid &&
              evidence.evidenceType === "collab_report" &&
              evidence.summary["status"] === "cancelled" &&
              evidence.summary["failureCode"] === "cancelled",
          )
          .sort(
            (left, right) =>
              right.createdAt.localeCompare(left.createdAt) ||
              right.evidenceId.localeCompare(left.evidenceId),
          );
        for (const evidence of cancellationReports) {
          try {
            const reusable = await readV02CReport(
              evidence.filePath,
              reportEvidenceBaseDir,
              evidence.contentSha256,
            );
            if (
              reusable.taskId === activeTaskId &&
              reusable.status === "cancelled" &&
              reusable.taskStatus === "cancelled" &&
              reusable.failureCode === "cancelled" &&
              reusable.deliveryEligible === false &&
              reusable.finalAuthorization?.authorized !== true &&
              reusable.collabId === evidence.summary["collabId"] &&
              reusable.reportPath === evidence.filePath
            ) {
              return {
                taskId: activeTaskId,
                stateDbPath,
                evidenceDir: reportEvidenceBaseDir,
                paused: false,
                waitingForDecision: false,
                resumed: true,
                report: reusable,
                detail: orchestrator.getBaseOrchestrator().getTaskDetail(activeTaskId),
              };
            }
          } catch {
            // Missing/invalid cancellation evidence is ignored and never treated as authorization.
          }
        }
      }
      // Cancelled tasks may only reuse the ledger-bound reports checked above.
      const terminalStatuses: readonly string[] = [
        "ready_for_delivery",
        "completed",
        "blocked",
        "failed",
      ];
      if (
        existingAfterValidation !== null &&
        existingAfterValidation.collabId !== null &&
        terminalStatuses.includes(existingAfterValidation.status)
      ) {
        try {
          const existingReport = await readV02CReport(
            existingAfterValidation.collabId,
            reportEvidenceBaseDir,
          );
          const expectedReportPath = toRelativeEvidencePath(
            existingAfterValidation.collabId,
            "report.json",
          );
          const reportBindingValid =
            existingReport.taskId === activeTaskId &&
            existingReport.collabId === existingAfterValidation.collabId &&
            existingReport.reportPath === expectedReportPath &&
            existingReport.taskStatus === existingAfterValidation.status &&
            existingReport.status !== "waiting_decision";
          const reportClaimsSuccess =
            existingReport.status === "passed" || existingReport.deliveryEligible;
          let canReturnHistoricalReport = false;
          if (reportBindingValid && reportClaimsSuccess) {
            const terminalSuccess =
              existingAfterValidation.status === "ready_for_delivery" ||
              existingAfterValidation.status === "completed";
            const finalTrace = existingReport.candidates.find(
              (item) => item.candidateId === existingReport.finalCandidateId,
            );
            const inspectOpts = workspaceLeaseToken !== null ? { allowedLeaseToken: workspaceLeaseToken } : undefined;
            const inspection = orchestrator.inspectRecovery(activeTaskId, inspectOpts);
            const recomputed = finalTrace !== undefined
              ? orchestrator.verifyCandidateAuthorization(activeTaskId, finalTrace.candidateId)
              : null;
            const sameEvidenceIds = (left: readonly string[], right: readonly string[]): boolean => {
              const a = [...new Set(left)].sort();
              const b = [...new Set(right)].sort();
              return a.length === b.length && a.every((item, index) => item === b[index]);
            };
            canReturnHistoricalReport =
              terminalSuccess &&
              existingReport.status === "passed" &&
              existingReport.deliveryEligible === true &&
              existingReport.finalAuthorization?.authorized === true &&
              finalTrace !== undefined &&
              finalTrace.authorization.authorized === true &&
              recomputed !== null &&
              recomputed.authorized === true &&
              sameEvidenceIds(existingReport.finalAuthorization.matchedEvidenceIds, recomputed.matchedEvidenceIds) &&
              sameEvidenceIds(finalTrace.authorization.matchedEvidenceIds, recomputed.matchedEvidenceIds) &&
              existingReport.finalAuthorization.taskId === activeTaskId &&
              existingReport.finalAuthorization.candidateId === recomputed.candidateId &&
              existingReport.finalAuthorization.candidateDigest === recomputed.candidateDigest &&
              existingReport.finalAuthorization.requirementVersion === recomputed.requirementVersion &&
              existingReport.finalAuthorization.verificationPlanVersion === recomputed.verificationPlanVersion &&
              existingReport.requestedIndependencePolicy === effectiveIndependencePolicy &&
              inspection.verdict === "already_terminal" &&
              inspection.blockers.length === 0 &&
              inspection.evidenceFailures.length === 0;
          } else if (reportBindingValid && !reportClaimsSuccess) {
            const inspectOpts = workspaceLeaseToken !== null ? { allowedLeaseToken: workspaceLeaseToken } : undefined;
            const inspection = orchestrator.inspectRecovery(activeTaskId, inspectOpts);
            const noCandidateClaimsAuthorization = existingReport.candidates.every(
              (item) => item.authorization.authorized === false,
            );
            canReturnHistoricalReport =
              inspection.evidenceFailures.length === 0 &&
              inspection.verdict !== "needs_inspection" &&
              existingAfterValidation.failureCode === existingReport.failureCode &&
              noCandidateClaimsAuthorization;
          }
          if (canReturnHistoricalReport) {
            return {
              taskId: activeTaskId,
              stateDbPath,
              evidenceDir: reportEvidenceBaseDir,
              paused: false,
              waitingForDecision: false,
              resumed: true,
              report: existingReport,
              detail: orchestrator.getBaseOrchestrator().getTaskDetail(activeTaskId),
            };
          }
        } catch {
          // Invalid terminal report is never replaced here; recovery below will emit a preserved diagnostic.
        }
      }
      const recovery = orchestrator.inspectRecovery(
        activeTaskId,
        workspaceLeaseToken !== null ? { allowedLeaseToken: workspaceLeaseToken } : undefined,
      );
      // A peer can cancel between lease reservation and the first abort poll.
      // The owner must confirm idle/exit while it still holds the lease.
      if (recovery.taskStatus === "cancelling" && workspaceLeaseToken !== null &&
          recovery.workspaceLease?.leaseToken === workspaceLeaseToken && recovery.workspaceLease.status === "active") {
        return await finalizeCancellation("Cancellation requested before resumed dispatch.");
      }
      if (recovery.verdict === "waiting_decision") {
        const activePending = store
          .listV02CDecisions(activeTaskId)
          .some((item) => item.status === "pending");
        return await finalizeReport({
          status: activePending ? "waiting_decision" : "blocked",
          deliveryEligible: false,
          failureCode: recovery.failureCodes[0] ?? "decision_pending",
          stopReason: recovery.summary,
          orchestratorDecision: activePending
            ? "Waiting for local human adjudication; resumed invocation did not acquire a compute lease or query any model."
            : "Decision expired without automatic approval; task remains waiting for an explicit fresh decision or cancellation.",
          writeReport: true,
        });
      }
      if (!recovery.canResume) {
        const cancelledRecovery =
          recovery.verdict === "cancelled" || recovery.taskStatus === "cancelled";
        return await finalizeReport({
          status: recovery.taskStatus === "failed" ? "failed" : recovery.taskStatus === "cancelled" ? "cancelled" : "blocked",
          deliveryEligible: false,
          failureCode: cancelledRecovery
            ? "cancelled"
            : (recovery.failureCodes[0] ?? "preflight_failed"),
          stopReason: recovery.summary,
          orchestratorDecision: cancelledRecovery
            ? `Task cancellation confirmed and preserved: ${recovery.summary}`
            : `Resume refused by recovery audit (${recovery.verdict}).`,
          writeReport: recovery.verdict !== "blocked_active_writer",
        });
      }
      if (effectiveTempWorkspaceParent !== undefined) {
        const currentTempRoot = canonicalSafetyPath(os.tmpdir());
        const frozenWorkspaceRoot = canonicalSafetyPath(effectiveTempWorkspaceParent);
        const rootMatchesOriginalEnvironment = effectiveTempWorkspaceRoot === undefined ||
          currentTempRoot === canonicalSafetyPath(effectiveTempWorkspaceRoot);
        const matchesCurrentEnvironment = rootMatchesOriginalEnvironment && isPathWithin(currentTempRoot, frozenWorkspaceRoot);
        if (!matchesCurrentEnvironment) {
          const reason = `Persisted temporary workspace ${effectiveTempWorkspaceParent} is outside the current TMPDIR safety boundary ${os.tmpdir()}; historical records remain readable, but resume cannot execute under a changed temporary environment.`;
          orchestrator.markStopped(activeTaskId, "blocked", reason, "temp_workspace_environment_changed");
          return await finalizeReport({
            status: "blocked",
            deliveryEligible: false,
            failureCode: "temp_workspace_environment_changed",
            stopReason: reason,
            orchestratorDecision: "Temporary workspace environment changed; blocked before any role or verifier dispatch.",
            writeReport: true,
            preserveTaskReportPointer: true,
          });
        }
      }
      if (isolatedProjectConfig !== null) {
        const repoCheck = await isolatedScenario.checkProject(stateDbPath, isolatedProjectConfig, executionAbort.signal);
        if (!repoCheck.ok) {
          orchestrator.markStopped(activeTaskId, "blocked", repoCheck.reason, repoCheck.failureCode);
          return await finalizeReport({
            status: "blocked",
            deliveryEligible: false,
            failureCode: repoCheck.failureCode,
            stopReason: repoCheck.reason,
            orchestratorDecision: "Isolated project registration, permissions, repository identity, branch, or baseline HEAD drifted; blocked before any role or verifier dispatch.",
            writeReport: true,
            preserveTaskReportPointer: true,
          });
        }
      }
    }

    if (workspaceLeaseToken !== null) {
      const existingLease = store.getWorkspaceLease(effectiveWorkspaceKey);
      const validPreAcquired = ownsWorkspaceLease(existingLease, activeTaskId, workspaceLeaseToken);
      if (!validPreAcquired) {
        return await finalizeReport({
          status: "blocked",
          deliveryEligible: false,
          failureCode:
            existingLease?.status === "blocked_unconfirmed_exit"
              ? "writer_lease_blocked"
              : "writer_lease_busy",
          stopReason:
            existingLease !== null
              ? `Pre-acquired workspace lease for "${effectiveWorkspaceKey}" is no longer active for task ${activeTaskId} (status=${existingLease.status}, owner=${existingLease.taskId}).`
              : `Pre-acquired workspace lease for "${effectiveWorkspaceKey}" was released or missing before dispatch.`,
          orchestratorDecision: "Blocked because pre-acquired workspace single-writer lease was no longer valid before dispatch.",
          writeReport: false,
        });
      }
    } else {
      const leaseRes = orchestrator.acquireWorkspaceLease({
        workspaceKey: effectiveWorkspaceKey,
        taskId: activeTaskId,
        reason: `Task ${activeTaskId} holds single-writer V02-C orchestration lease.`,
      });
      if (!leaseRes.acquired) {
        return await finalizeReport({
          status: "blocked",
          deliveryEligible: false,
          failureCode: leaseRes.failureCode,
          stopReason: leaseRes.reason,
          orchestratorDecision: "Blocked by workspace single-writer lease before any role dispatch.",
          writeReport: false,
        });
      }
      workspaceLeaseToken = leaseRes.lease.leaseToken;
    }

    const { settleStage, timeoutIfPlannedExceeds } = createStageBudget({
      orchestrator, activeTaskId, clock, finalizeReport,
      unconfirmedTimeout: effectiveFaults.unconfirmedTimeout === true,
      onUnconfirmedExit: () => { unconfirmedExitOccurred = true; },
    });

    const assertNotCancelled = (stage: string): void => {
      const latest = store.getTask(activeTaskId);
      if (
        executionAbort.signal.aborted ||
        latest?.status === "cancelling" ||
        latest?.status === "cancelled"
      ) {
        const reason = executionAbort.signal.aborted
          ? (executionAbort.signal.reason instanceof Error
              ? executionAbort.signal.reason.message
              : "Cancellation requested.")
          : (latest?.statusReason ?? "Task cancelled via state store.");
        throw new V02CRunCancelled(`Cancellation observed before ${stage}: ${reason}`);
      }
    };

    const blockOwnedLease = (attemptId: string, reason: string): void => {
      store.runInTransaction(() => {
        const lease = store.getWorkspaceLease(effectiveWorkspaceKey);
        if (lease && workspaceLeaseToken && ownsWorkspaceLease(lease, activeTaskId, workspaceLeaseToken) &&
            lease.attemptId === attemptId) store.forceMarkWorkspaceLeaseBlocked(effectiveWorkspaceKey, reason);
      });
    };

    const abortStageForCancellation = async (
      node: ExecutionNodeRecord,
      attempt: ExecutionAttemptRecord,
      startedClockMs: number,
      message: string,
      cancelOpts?: { readonly confirmedNotStarted?: boolean },
    ): Promise<V02CRunResult> => {
      const liveAttempt = store.getAttempt(attempt.attemptId);
      if (liveAttempt?.status === "running") {
        const confirmedNotStarted =
          cancelOpts?.confirmedNotStarted === true &&
          liveAttempt.childPid === null &&
          (liveAttempt.cliLaunchCount === null || liveAttempt.cliLaunchCount === 0);
        const elapsedMs = confirmedNotStarted ? 0 : Math.max(0, clock.now() - startedClockMs);
        try {
          orchestrator.abortAttempt({
            taskId: activeTaskId,
            nodeId: node.nodeId,
            attemptId: attempt.attemptId,
            leaseToken: attempt.leaseToken,
            outcome: "cancelled",
            failureCode: "cancelled",
            errorSummary: message,
            resultSummary: confirmedNotStarted
              ? "Cancelled before process launch; reservation released and CLI launches recorded as 0."
              : "Cancelled before completion artifact/state commit; no candidate or evidence was sealed.",
            exitConfirmed: true,
            artifactSealed: false,
            elapsedMs,
            ...(confirmedNotStarted
              ? {
                  telemetry: {
                    cliLaunchCount: 0,
                    modelApiRequests: 0,
                    releaseReservation: true,
                  },
                }
              : {}),
          });
        } catch {
          unconfirmedExitOccurred = true;
          blockOwnedLease(attempt.attemptId, "Cancellation could not confirm attempt exit.");
          return await finalizeReport({
            status: "blocked",
            deliveryEligible: false,
            failureCode: "writer_blocked_unconfirmed_exit",
            stopReason: "cancellation_unconfirmed_exit",
            orchestratorDecision: message,
            writeReport: true,
            preserveTaskReportPointer: true,
          });
        }
      }
      return await finalizeCancellation(message);
    };

    const detectUnconfirmedVerifierEvidenceAnomaly = async (
      node: ExecutionNodeRecord,
      candidate: CandidateRecord,
    ): Promise<string> => {
      const anomalies: string[] = [];
      const currentPlan = orchestrator.latestPlanArtifacts(
        activeTaskId,
        node.requirementVersion,
      );
      if (currentPlan === null) {
        anomalies.push(
          "business evidence anomaly: the current sealed test plan is missing, unbound, or failed disk integrity validation",
        );
      }
      try {
        const diffText = await readFile(
          path.join(reportEvidenceBaseDir, candidate.diffPath),
          "utf8",
        );
        if (sha256(diffText) !== candidate.diffSha256) {
          anomalies.push(
            `business evidence anomaly: candidate diff digest mismatch (${candidate.diffPath})`,
          );
        }
      } catch (error: unknown) {
        const message = sanitizeThrownError(error).message;
        anomalies.push(
          `business evidence anomaly: candidate diff is missing or unreadable (${candidate.diffPath}): ${message}`,
        );
      }
      return anomalies.join("; ");
    };

    const finalizeUnconfirmedVerifierExit = async (params: {
      readonly node: ExecutionNodeRecord;
      readonly attempt: ExecutionAttemptRecord;
      readonly elapsedMs: number;
      readonly originalReason: string;
      readonly evidenceAnomaly: string;
    }): Promise<V02CRunResult> => {
      pendingUnconfirmedVerifierReason = null;
      unconfirmedExitOccurred = true;
      const combinedReason = params.evidenceAnomaly.length > 0
        ? `${params.originalReason} ${params.evidenceAnomaly}`
        : params.originalReason;
      try {
        orchestrator.recordUnconfirmedAttemptExit({
          taskId: activeTaskId,
          nodeId: params.node.nodeId,
          attemptId: params.attempt.attemptId,
          leaseToken: params.attempt.leaseToken,
          elapsedMs: params.elapsedMs,
          reason: combinedReason,
        });
      } catch (lifecycleError: unknown) {
        const lifecycleMessage = sanitizeThrownError(lifecycleError).message;
        try {
          blockOwnedLease(
            params.attempt.attemptId,
            `Verifier exit unconfirmed and lifecycle close failed: ${lifecycleMessage}`,
          );
        } catch {
          // The original workspace lease remains in place if even the emergency block could not be persisted.
        }
        return await finalizeReport({
          status: "blocked",
          deliveryEligible: false,
          failureCode: "writer_blocked_unconfirmed_exit",
          stopReason: "unconfirmed_exit_lifecycle_persist_failed",
          orchestratorDecision: `Verifier exit is unconfirmed; lifecycle persistence also failed without falling back to confirmed cancellation: ${lifecycleMessage}. Evidence anomaly: ${params.evidenceAnomaly || "(none)"}`,
          sanitizedError: combinedReason,
          writeReport: true,
          preserveTaskReportPointer: true,
        });
      }
      return await finalizeReport({
        status: "blocked",
        deliveryEligible: false,
        failureCode: "exit_unconfirmed",
        stopReason: "verifier_exit_unconfirmed",
        orchestratorDecision: `Verifier process exit could not be confirmed. Lifecycle state was persisted independently of business evidence approval; no candidate, verification evidence, approval, or authorization was advanced. ${params.evidenceAnomaly}`.trim(),
        sanitizedError: params.evidenceAnomaly.length > 0 ? params.evidenceAnomaly : params.originalReason,
        writeReport: true,
      });
    };

    const maxStages = options.maxStagesToExecute ?? 30;
    stagesExecuted = 0;
    while (stagesExecuted < maxStages) {
      if (executionAbort.signal.aborted) {
        return await finalizeCancellation(
          executionAbort.signal.reason instanceof Error
            ? executionAbort.signal.reason.message
            : "Cancellation requested before next stage dispatch.",
        );
      }
      const taskBefore = store.getTask(activeTaskId);
      if (taskBefore === null) throw new Error(`Persisted task disappeared: ${activeTaskId}`);
      if (taskBefore.status === "cancelling" || taskBefore.status === "cancelled") {
        return await finalizeCancellation(taskBefore.statusReason ?? "Cancelled.");
      }
      if (taskBefore.status === "waiting_decision") {
        return await finalizeReport({ status: "waiting_decision", deliveryEligible: false, failureCode: "decision_pending", stopReason: "waiting_for_local_human_decision", orchestratorDecision: "No model or programmatic role is running while waiting for a local human decision.", writeReport: true });
      }
      if (taskBefore.status === "needs_inspection" || taskBefore.status === "blocked" || taskBefore.status === "failed") {
        return await finalizeReport({
          status: taskBefore.status === "needs_inspection" ? "blocked" : taskBefore.status,
          deliveryEligible: false,
          failureCode: taskBefore.failureCode ?? "workflow_stopped",
          stopReason: taskBefore.statusReason ?? `Task stopped in ${taskBefore.status}.`,
          orchestratorDecision: taskBefore.statusReason ?? `Task stopped in ${taskBefore.status}.`,
          writeReport: true,
        });
      }
      if (taskBefore.status === "ready_for_delivery") {
        const candidate = store.listCandidates(activeTaskId).filter((c) => c.requirementVersion === taskBefore.currentRequirementVersion).at(-1);
        const auth = candidate !== undefined ? orchestrator.verifyCandidateAuthorization(activeTaskId, candidate.candidateId) : null;
        if (auth?.authorized === true) {
          return await finalizeReport({
            status: "passed",
            deliveryEligible: true,
            failureCode: null,
            stopReason: "local_delivery_authorized",
            orchestratorDecision: auth.reason,
            writeReport: true,
          });
        }
        orchestrator.markStopped(activeTaskId, "needs_inspection", auth?.reason ?? "No candidate available for local authorization.", auth?.failureCode ?? "candidate_not_authorized");
        return await finalizeReport({ status: "blocked", deliveryEligible: false, failureCode: auth?.failureCode ?? "candidate_not_authorized", stopReason: auth?.reason ?? "Authorization denied.", orchestratorDecision: auth?.reason ?? "Authorization denied.", writeReport: true });
      }
      const readyNode = pickNextReadyNode(store.listNodes(activeTaskId), taskBefore.currentRequirementVersion);
      if (readyNode === undefined) {
        const current = store.getTask(activeTaskId);
        return await finalizeReport({
          status: current?.status === "ready_for_delivery" ? "passed" : "failed",
          deliveryEligible: false,
          failureCode: "workflow_stalled",
          stopReason: `No ready V02-C node remains for task ${activeTaskId} (status=${current?.status ?? "missing"}).`,
          orchestratorDecision: "Orchestrator halted because no valid next node exists.",
          writeReport: true,
        });
      }

      const justBeforeDispatch = store.getTask(activeTaskId);
      if (
        executionAbort.signal.aborted ||
        justBeforeDispatch?.status === "cancelling" ||
        justBeforeDispatch?.status === "cancelled"
      ) {
        return await finalizeCancellation(
          justBeforeDispatch?.statusReason ?? "Cancellation requested immediately before role dispatch.",
        );
      }
      if (isolatedProjectConfig !== null) {
        const liveRepoCheck = await isolatedScenario.checkProject(stateDbPath, isolatedProjectConfig, executionAbort.signal);
        if (!liveRepoCheck.ok) {
          orchestrator.markStopped(activeTaskId, "blocked", liveRepoCheck.reason, liveRepoCheck.failureCode);
          return await finalizeReport({
            status: "blocked",
            deliveryEligible: false,
            failureCode: liveRepoCheck.failureCode,
            stopReason: liveRepoCheck.reason,
            orchestratorDecision: `Live isolated project check failed before dispatching ${readyNode.nodeKey}; blocked while preserving historical evidence.`,
            writeReport: true,
            preserveTaskReportPointer: true,
          });
        }
      }

      if (supervisedRun && !supervisedRun.isAuthorized()) {
        const code = "supervised_delivery_authorization_revoked";
        orchestrator.markStopped(activeTaskId, "blocked", "可信宿主已撤销执行授权，停止后续调度。", code);
        return await finalizeReport({ status: "blocked", deliveryEligible: false, failureCode: code,
          stopReason: code, orchestratorDecision: "Authorization revoked before next stage.", writeReport: true });
      }

      const stageTelemetryOverride =
        readyNode.nodeType !== "verify"
          ? effectiveFaults.stageTelemetry?.[readyNode.nodeType]
          : undefined;
      const stageCommitTelemetry = toAttemptTelemetry(stageTelemetryOverride);
      const startRes = orchestrator.startAttempt({
        taskId: activeTaskId,
        nodeId: readyNode.nodeId,
        executorKind:
          readyNode.role === "verifier"
            ? "programmatic_verifier"
            : effectiveExternal?.profiles[readyNode.role].tool.kind ??
              supervisedRun?.roles[readyNode.role].toolKind ??
              "mock",
        executionMode: readyNode.role === "verifier" ? "programmatic" : mode,
        workspaceLeaseToken,
        ...(stageTelemetryOverride?.requestedModel !== undefined ? { requestedModel: stageTelemetryOverride.requestedModel } : {}),
        ...(stageTelemetryOverride?.billingMode !== undefined ? { billingMode: stageTelemetryOverride.billingMode } : {}),
        ...(stageTelemetryOverride?.estimatedReserveCostUsd !== undefined ? { estimatedReserveCostUsd: stageTelemetryOverride.estimatedReserveCostUsd } : {}),
      });
      if (!startRes.started) {
        const timeLimitDenied = startRes.quotaDenied && startRes.failureCode === "task_time_limit";
        if (startRes.quotaDenied) {
          orchestrator.markStopped(
            activeTaskId,
            timeLimitDenied ? "failed" : "blocked",
            startRes.reason,
            startRes.failureCode,
          );
        }
        const taskAfterDeny = store.getTask(activeTaskId);
        return await finalizeReport({
          status: timeLimitDenied ? "timed_out" : (startRes.quotaDenied || taskAfterDeny?.status === "needs_inspection") ? "blocked" : "failed",
          deliveryEligible: false,
          failureCode: startRes.failureCode,
          stopReason: timeLimitDenied ? "task_execution_time_exhausted" : startRes.reason,
          orchestratorDecision: startRes.quotaDenied
            ? `Quota gate rejected dispatch of ${readyNode.nodeKey} before any role or program started.`
            : `Dispatch of ${readyNode.nodeKey} failed cleanly before execution.`,
          writeReport: true,
        });
      }
      const { node, attempt } = startRes;
      const stageHookInfo = {
        taskId: activeTaskId,
        nodeId: node.nodeId,
        nodeKey: node.nodeKey,
        nodeType: node.nodeType,
        round: node.round,
        requirementVersion: node.requirementVersion,
        attemptId: attempt.attemptId,
      } as const;
      const policy = orchestrator.getPolicy(activeTaskId);
      const usageSnapshot = orchestrator.getUsage(activeTaskId);
      const remainingBefore = Math.max(0, policy.maxTaskMs - usageSnapshot.elapsedExecutionMs);
      const availableMs = Math.min(policy.maxStageMs, remainingBefore);
      const plannedMs = effectiveFaults.stageDurationsMs?.[node.nodeType] ?? null;
      const startedClockMs = clock.now();
      pendingUnconfirmedVerifierReason = null;
      let processConfirmedNotStarted = true;
      const runRole = async (payload: unknown, root?: string) => {
        if (!runtime || node.role === "verifier") throw new Error("Invalid external role dispatch.");
        if (executionAbort.signal.aborted) throw new RoleFailure("cancelled", "Cancelled before external role launch.", false, true);
        const beforeLaunch = (): number => {
          assertSupervisedAuthorization(supervisedRun);
          assertBudgetIntegrity();
          const remaining = availableMs - (clock.now() - startedClockMs);
          if (remaining <= 0) throw new RoleFailure("stage_timeout", "Stage budget exhausted.");
          processConfirmedNotStarted = false;
          return remaining;
        };
        return runtime.execute(node.role, attempt.attemptId, store, beforeLaunch, payload, root);
      };
      const recordSupervisedFakeCliParticipant = (
        role: AgentRole,
        attemptId: string,
      ): { readonly participant: RoleParticipantSummary; readonly telemetry: V02CAttemptTelemetry } | null => {
        if (supervisedRoleProvider === undefined || supervisedRun === undefined) return null;
        const roleSnap: SupervisedRepositoryRoleSnapshot = supervisedRun.roles[role];
        const participant: RoleParticipantSummary = {
          role,
          runId: attemptId,
          adapterName: roleSnap.toolKind,
          cliVersion: "fake-cli-standin-0.5d",
          executionMode: "fake_cli",
          isAi: false,
          connectionName: "supervised-fake-cli-standin",
          connectionProvider: "offline_standin",
          authType: "none",
          billingMode: "unknown",
          model: {
            requestedModel: roleSnap.requestedModel,
            returnedModel: null,
            verifiedUpstreamModel: null,
            expectedModelFamily: null,
            verificationStatus: "simulated_unverified",
            verificationReason: "Supervised temp-bare-repo execution used honest fake_cli role stand-in; no real CLI or paid model was invoked.",
          },
          retrySummary: null,
          canonicalModelFamily: null,
          usage: {
            cliLaunchCount: 0,
            conversationTurns: 1,
            apiRequestCount: 0,
            inputTokens: null,
            outputTokens: null,
            cacheReadInputTokens: null,
            cacheCreationInputTokens: null,
            totalTokens: null,
            source: "simulated_fake_cli",
          },
          cost: {
            totalUsd: null,
            currency: "USD",
            source: "simulated_fake_cli",
            costBasis: "simulated",
            billingMode: "unknown",
            cliReportedUsd: null,
            budgetCapUsd: null,
            hardCapEnforced: false,
          },
          durationMs: 1,
        };
        store.updateAttempt({
          attemptId,
          cliVersion: participant.cliVersion,
          requestedModel: participant.model.requestedModel,
          returnedModel: null,
          verifiedUpstreamModel: null,
          modelVerificationStatus: "simulated_unverified",
          billingMode: "unknown",
          usageSource: "simulated_fake_cli",
          cliLaunchCount: 0,
          totalTokens: null,
          costUsd: null,
          artifactRefs: { participant: JSON.stringify(participant) },
        });
        const telemetry: V02CAttemptTelemetry = {
          cliVersion: participant.cliVersion,
          requestedModel: participant.model.requestedModel,
          returnedModel: null,
          verifiedUpstreamModel: null,
          modelVerificationStatus: "simulated_unverified",
          cliLaunchCount: 0,
          modelApiRequests: 0,
          inputTokens: null,
          outputTokens: null,
          cacheReadTokens: null,
          cacheCreationTokens: null,
          totalTokens: null,
          usageSource: "simulated_fake_cli",
          billingMode: "unknown",
          costSource: "simulated",
          costUsd: null,
        };
        return { participant, telemetry };
      };

      try {
        await options.testHooks?.onStageStarted?.(stageHookInfo);
        assertNotCancelled(`${node.nodeType} pre-launch`);
        const realRoleDelayMs =
          node.nodeType === "verify"
            ? 0
            : (effectiveFaults.roleDelaysMs?.[node.nodeType] ?? 0);
        if (realRoleDelayMs > 0) {
          await new Promise<void>((resolve) => {
            let timer: NodeJS.Timeout | undefined;
            const finish = (): void => {
              if (timer !== undefined) clearTimeout(timer);
              executionAbort.signal.removeEventListener("abort", finish);
              resolve();
            };
            timer = setTimeout(finish, realRoleDelayMs);
            if (executionAbort.signal.aborted) {
              finish();
            } else {
              executionAbort.signal.addEventListener("abort", finish, { once: true });
            }
          });
          assertNotCancelled(`${node.nodeType} real execution delay`);
        }
        if (!runtime) {
          processConfirmedNotStarted = false;
        }
        const hasResolvedDecisionForIssue = (issueKey: string, requirementVersion: number): boolean =>
          store
            .listV02CDecisions(activeTaskId)
            .some(
              (item) =>
                item.status === "resolved" &&
                item.issueKey === issueKey &&
                item.requirementVersion === requirementVersion &&
                item.resultingRequirementVersion === requirementVersion,
            );
        const effectiveResolvedDecisions = (requirementVersion: number): readonly V02CResolvedDecisionConclusion[] =>
          store
            .listV02CDecisions(activeTaskId)
            .filter(
              (item) =>
                item.status === "resolved" &&
                item.chosenOption !== null &&
                item.resultingRequirementVersion === requirementVersion,
            )
            .map((item) => {
              const chosen = item.options.find((opt) => opt.option === item.chosenOption);
              if (!chosen) throw new Error("Resolved decision is missing its offered option.");
              // Only project the bound choice. Free-form audit fields stay in local storage.
              return {
                decisionId: item.decisionId,
                issueKey: item.issueKey,
                sourceRole: item.sourceRole,
                stageType: item.stageType,
                round: item.round,
                requirementVersion: item.requirementVersion,
                resultingRequirementVersion: item.resultingRequirementVersion,
                chosenOption: chosen.option,
                chosenLabel: chosen.label,
                chosenImpact: chosen.impact,
                requirementUpgraded: chosen.requirementChange !== undefined,
              };
            });
        const finalizeDecisionPause = async (
          pauseAction: V02CDecisionPauseAction,
          waiting: { readonly stopReason: string; readonly orchestratorDecision: (decisionId: string) => string },
        ) => {
          switch (pauseAction.kind) {
            case "waiting_decision":
              stagesExecuted += 1;
              return await finalizeReport({
                status: "waiting_decision",
                deliveryEligible: false,
                failureCode: "decision_pending",
                stopReason: waiting.stopReason,
                orchestratorDecision: waiting.orchestratorDecision(pauseAction.decision.decisionId),
                writeReport: true,
              });
            case "stopped": {
              const current = store.getTask(activeTaskId);
              return await finalizeReport({
                status: current?.status === "failed" ? "failed" : "blocked",
                deliveryEligible: false,
                failureCode: pauseAction.failureCode,
                stopReason: pauseAction.reason,
                orchestratorDecision: pauseAction.reason,
                writeReport: true,
              });
            }
            default: {
              const exhaustivePause: never = pauseAction;
              throw new Error(`Unhandled decision pause action: ${String(exhaustivePause)}`);
            }
          }
        };
        const latestDesignEvidence = (requirementVersion: number) =>
          store
            .listEvidences(activeTaskId)
            .filter((ev) => ev.evidenceType === "design_report" && ev.requirementVersion === requirementVersion && ev.valid)
            .at(-1);
        const resolveIsolatedStageMeta = (reqRecord: ReturnType<typeof store.getRequirementVersion>) => {
          if (isolatedProjectConfig === null || reqRecord === null) return null;
          const persistenceRes = isolatedScenario.resolvePersistence(reqRecord, store.listV02CDecisions(activeTaskId));
          if (persistenceRes.kind !== "resolved") return null;
          const designEv = latestDesignEvidence(reqRecord.version);
          const entryFileRaw = designEv?.summary["entryFile"];
          const entryFile =
            typeof entryFileRaw === "string" && entryFileRaw.length > 0
              ? entryFileRaw
              : (isolatedProjectConfig.allowedPaths[0] ?? "web/src/App.vue");
          return { persistence: persistenceRes.mode, entryFile, designEv };
        };
        if (node.nodeType === "design") {
          const req = store.getRequirementVersion(activeTaskId, node.requirementVersion);
          if (!req) throw new Error("Requirement version missing for design.");
          const designIssueKey = `ambiguity:req-v${String(taskBefore.currentRequirementVersion)}:design`;
          if (projectProfileBinding !== null) {
            const preTimeoutProf = await timeoutIfPlannedExceeds({ node, attempt, startedClockMs, plannedMs, availableMs });
            if (preTimeoutProf !== null) return preTimeoutProf;
            let profDesign: {
              readonly requirementSummary: string;
              readonly acceptanceCriteria: readonly NumberedAcceptanceCriterion[];
            };
            let designerSessionId = makeId("sess-designer-prof", clock.now());
            let designTelemetry = stageCommitTelemetry;
            if (activeProfileRoleProvider !== undefined) {
              assertSupervisedAuthorization(supervisedRun);
              profDesign = await activeProfileRoleProvider.design({
                taskId: activeTaskId,
                requirementVersion: node.requirementVersion,
                rawRequirement: req.rawRequirement,
                binding: structuredClone(projectProfileBinding),
              });
              const fakeRec = recordSupervisedFakeCliParticipant("designer", attempt.attemptId);
              if (fakeRec !== null) {
                designerSessionId = fakeRec.participant.runId;
                designTelemetry = fakeRec.telemetry;
              }
            } else if (runtime !== undefined) {
              const designed = await runRole({
                taskId: activeTaskId,
                requirementVersion: node.requirementVersion,
                rawRequirement: req.rawRequirement,
                allowedPaths: projectProfileBinding.allowedPaths,
                protectedPaths: projectProfileBinding.protectedPaths,
              });
              designerSessionId = designed.participant.runId;
              const rawSummary = designed.data["summary"];
              const rawCriteria = designed.data["criteria"];
              if (typeof rawSummary !== "string" || rawSummary.trim().length === 0 || !Array.isArray(rawCriteria) || rawCriteria.length === 0) {
                throw new RoleFailure("corrupted_output", "Supervised Designer returned invalid design JSON.");
              }
              profDesign = {
                requirementSummary: rawSummary.trim(),
                acceptanceCriteria: rawCriteria.map((item, idx) => {
                  if (!isRecord(item) || typeof item["id"] !== "string" || typeof item["verificationMethod"] !== "string") {
                    throw new RoleFailure("corrupted_output", `Invalid criterion at index ${String(idx)}.`);
                  }
                  return {
                    id: item["id"].trim(),
                    title: typeof item["title"] === "string" && item["title"].trim().length > 0 ? item["title"].trim() : item["id"].trim(),
                    description: typeof item["description"] === "string" && item["description"].trim().length > 0 ? item["description"].trim() : item["verificationMethod"].trim(),
                    verificationMethod: item["verificationMethod"].trim(),
                  };
                }),
              };
            } else {
              throw new Error("Project-profile task requires projectProfileRun or supervisedRun to execute design.");
            }
            const designId = makeId("v02c-design", clock.now());
            const dirAbs = path.join(reportEvidenceBaseDir, designId);
            await mkdir(dirAbs, { recursive: true });
            const reportRel = toRelativeEvidencePath(designId, "report.json");
            const designReport: V02BDesignReport = {
              schemaVersion: "v02b-design-report.1",
              ...source,
              role: "designer",
              designerSessionId,
              designId,
              taskId: activeTaskId,
              requirementVersion: node.requirementVersion,
              createdAt: new Date(clock.now()).toISOString(),
              status: "passed",
              designReadiness: "ready",
              baselineRef: taskBefore.baselineRef,
              rawRequirement: req.rawRequirement,
              requirementSummary: profDesign.requirementSummary,
              acceptanceCriteria: profDesign.acceptanceCriteria,
              allowedPaths: projectProfileBinding.allowedPaths,
              protectedPaths: projectProfileBinding.protectedPaths,
              isolationProof: { readOnly: true, modifiedBusinessCode: false },
            };
            const designJson = `${JSON.stringify(designReport, null, 2)}\n`;
            await writeFile(path.join(dirAbs, "report.json"), designJson, "utf8");
            const settled = await settleStage({ node, attempt, startedClockMs, plannedMs, availableMs });
            if (settled.timedOut) return settled.result;
            assertNotCancelled("project-profile design completion commit");
            orchestrator.commitDesign({
              node,
              attempt,
              elapsedMs: settled.elapsedMs,
              frozenRequirementSummary: profDesign.requirementSummary,
              acceptanceCriteria: profDesign.acceptanceCriteria,
              sourceDesignId: designId,
              evidence: {
                evidenceType: "design_report",
                filePath: reportRel,
                contentSha256: sha256(designJson),
                requirementVersion: node.requirementVersion,
                summary: {
                  designId,
                  criteriaCount: profDesign.acceptanceCriteria.length,
                  requirementVersion: node.requirementVersion,
                  projectId: projectProfileBinding.projectId,
                },
              },
              resultSummary: `${supervisedRun !== undefined ? (mode === "real_cli" ? "Supervised CLI" : "Supervised fake_cli") : "Offline mock"} Designer froze project-profile requirement v${String(node.requirementVersion)} with ${String(profDesign.acceptanceCriteria.length)} acceptance criteria.`,
              ...(designTelemetry !== undefined ? { telemetry: designTelemetry } : {}),
            });
          } else if (isolatedProjectConfig !== null) {
            const preTimeoutIso = await timeoutIfPlannedExceeds({ node, attempt, startedClockMs, plannedMs, availableMs });
            if (preTimeoutIso !== null) return preTimeoutIso;
            const isoDesign = await isolatedScenario.design({
              config: isolatedProjectConfig,
              requirement: req,
              decisions: store.listV02CDecisions(activeTaskId),
              tempWorkspaceParent: effectiveTempWorkspaceParent ?? os.tmpdir(),
              signal: executionAbort.signal,
            });
            if (isoDesign.kind !== "ready") {
              assertNotCancelled("isolated design settlement");
              const settled = await settleStage({ node, attempt, startedClockMs, plannedMs, availableMs });
              if (settled.timedOut) return settled.result;
              if (isoDesign.kind === "unsupported") {
                assertNotCancelled("isolated design rejection");
                orchestrator.abortAttempt({
                  taskId: activeTaskId, nodeId: node.nodeId, attemptId: attempt.attemptId, leaseToken: attempt.leaseToken,
                  outcome: "blocked", failureCode: "design_not_ready", errorSummary: isoDesign.reason, resultSummary: isoDesign.reason, exitConfirmed: true, artifactSealed: false, elapsedMs: settled.elapsedMs,
                });
                orchestrator.markStopped(activeTaskId, "blocked", isoDesign.reason, "design_not_ready");
                return await finalizeReport({
                  status: "blocked", deliveryEligible: false, failureCode: "design_not_ready", stopReason: isoDesign.reason, orchestratorDecision: isoDesign.reason, writeReport: true,
                });
              }
              if (isoDesign.kind === "needs_decision") {
                assertNotCancelled("isolated requirement ambiguity persistence");
                const pauseAction = orchestrator.pauseAttemptForDecision({
                  node,
                  attempt,
                  elapsedMs: settled.elapsedMs,
                  exitConfirmed: true,
                  issueKey: designIssueKey,
                  question: isoDesign.question,
                  description: isoDesign.description,
                  options: isoDesign.options,
                  recommendedOption: isoDesign.recommendedOption,
                  evidenceRefs: [...isoDesign.evidenceRefs, node.nodeId],
                  failureCode: "requirement_ambiguous",
                  errorSummary: isoDesign.question,
                  resultSummary: isoDesign.description,
                  beforeCommitHook: () => options.testHooks?.beforeDecisionPauseCommit?.(stageHookInfo),
                });
                return await finalizeDecisionPause(pauseAction, {
                  stopReason: "requirement_ambiguity_waiting_for_human",
                  orchestratorDecision: (decisionId) =>
                    `Local decision ${decisionId} persisted for ${isoDesign.entryFile}; task paused before developer dispatch with zero model polling.`,
                });
              }
              const exhaustiveIsoDesign: never = isoDesign;
              throw new Error(`Unhandled non-ready isolated design state: ${String(exhaustiveIsoDesign)}`);
            }
            const designId = makeId("v02c-design", clock.now());
            const dirAbs = path.join(reportEvidenceBaseDir, designId);
            await mkdir(dirAbs, { recursive: true });
            const reportRel = toRelativeEvidencePath(designId, "report.json");
            const designReport: V02BDesignReport = {
              schemaVersion: "v02b-design-report.1", ...source, role: "designer", designerSessionId: makeId("sess-designer-v03c", clock.now()), designId, taskId: activeTaskId, requirementVersion: node.requirementVersion, createdAt: new Date(clock.now()).toISOString(), status: "passed", designReadiness: "ready", baselineRef: taskBefore.baselineRef, rawRequirement: req.rawRequirement, requirementSummary: isoDesign.summary, acceptanceCriteria: isoDesign.criteria, allowedPaths: isolatedProjectConfig.allowedPaths, protectedPaths: isolatedProjectConfig.protectedPaths, isolationProof: { readOnly: true, modifiedBusinessCode: false },
            };
            const designJson = `${JSON.stringify(designReport, null, 2)}\n`;
            await writeFile(path.join(dirAbs, "report.json"), designJson, "utf8");
            const settled = await settleStage({ node, attempt, startedClockMs, plannedMs, availableMs });
            if (settled.timedOut) return settled.result;
            assertNotCancelled("isolated design completion commit");
            orchestrator.commitDesign({
              node, attempt, elapsedMs: settled.elapsedMs, frozenRequirementSummary: isoDesign.summary, acceptanceCriteria: isoDesign.criteria, sourceDesignId: designId,
              evidence: { evidenceType: "design_report", filePath: reportRel, contentSha256: sha256(designJson), requirementVersion: node.requirementVersion, summary: { designId, criteriaCount: isoDesign.criteria.length, requirementVersion: node.requirementVersion, entryFile: isoDesign.entryFile } },
              resultSummary: `Designer froze isolated-project requirement v${String(node.requirementVersion)} (${isoDesign.entryFile}) with ${String(isoDesign.criteria.length)} acceptance criteria.`,
              ...(stageCommitTelemetry !== undefined ? { telemetry: stageCommitTelemetry } : {}),
            });
          } else {
          const design = runtime ? await runRole({ requirement: req.rawRequirement, mandatory: V02B_FROZEN_ACCEPTANCE_CRITERIA }) : null;
          const triggerAmbiguity =
            design?.data["ambiguous"] === true ||
            (!hasResolvedDecisionForIssue(designIssueKey, node.requirementVersion) &&
              taskBefore.currentRequirementVersion === 1 &&
              (effectiveScenario === "human_ambiguity" ||
                effectiveScenario === "human_wait" ||
                effectiveFaults.ambiguityAt === "design"));
          const preTimeout = await timeoutIfPlannedExceeds({
            node,
            attempt,
            startedClockMs,
            plannedMs: triggerAmbiguity && effectiveScenario === "human_wait" ? 0 : plannedMs,
            availableMs,
          });
          if (preTimeout !== null) return preTimeout;
          if (triggerAmbiguity) {
            assertNotCancelled("requirement ambiguity persistence");
            const budget = await settleStage({
              node, attempt, startedClockMs, availableMs,
              plannedMs: effectiveScenario === "human_wait" && !runtime ? 0 : plannedMs,
            });
            if (budget.timedOut) return budget.result;
            const pauseAction = orchestrator.pauseAttemptForDecision({
              node,
              attempt,
              elapsedMs: budget.elapsedMs,
              exitConfirmed: true,
              issueKey: designIssueKey,
              question: "清除筛选后，旧本地存储中的 uncertain 是否还能恢复筛选？",
              description: "冻结需求要求清除后刷新显示全部，但没有说明旧本地缓存与 URL 冲突时的优先级。需要本地人工裁决后再继续，不调用模型查询进度。",
              options: buildV02CAmbiguityOptions({ decisionId: "待本地裁决", baseRawRequirement: V02B_DEFAULT_RAW_REQUIREMENT }),
              recommendedOption: "url_only",
              evidenceRefs: [`requirement:v${String(taskBefore.currentRequirementVersion)}`, node.nodeId],
              failureCode: "requirement_ambiguous",
              errorSummary: "Designer cannot uniquely resolve clear-filter semantics for legacy cached state.",
              resultSummary: "Requirement ambiguity requires local human adjudication; no code was changed.",
              beforeCommitHook: () => options.testHooks?.beforeDecisionPauseCommit?.(stageHookInfo),
            });
            return await finalizeDecisionPause(pauseAction, {
              stopReason: "requirement_ambiguity_waiting_for_human",
              orchestratorDecision: (decisionId) =>
                `Local decision ${decisionId} persisted; task paused before freezing ambiguous requirement, compute slot released.`,
            });
          }
          const frozen = design ? parseDesign(design.data) : null;
          const summary = frozen?.summary ?? req.frozenRequirementSummary ?? V02B_FROZEN_REQUIREMENT_SUMMARY;
          const criteria = frozen?.criteria ?? (req.acceptanceCriteria.length > 0 ? req.acceptanceCriteria : V02B_FROZEN_ACCEPTANCE_CRITERIA);
          const designId = makeId("v02c-design", clock.now());
          const dirAbs = path.join(reportEvidenceBaseDir, designId);
          await mkdir(dirAbs, { recursive: true });
          const reportRel = toRelativeEvidencePath(designId, "report.json");
          const designReport: V02BDesignReport = {
            schemaVersion: "v02b-design-report.1", ...source, role: "designer", designerSessionId: design?.participant.runId ?? makeId("sess-designer-v02c", clock.now()), designId, taskId: activeTaskId, requirementVersion: node.requirementVersion, createdAt: new Date(clock.now()).toISOString(), status: "passed", designReadiness: "ready", baselineRef: taskBefore.baselineRef, rawRequirement: req.rawRequirement, requirementSummary: summary, acceptanceCriteria: criteria, allowedPaths: DELIVERY_FIXTURE_ALLOWED_PATHS, protectedPaths: DELIVERY_FIXTURE_PROTECTED_PATHS, isolationProof: { readOnly: true, modifiedBusinessCode: false },
          };
          const designJson = `${JSON.stringify(designReport, null, 2)}\n`;
          await writeFile(path.join(dirAbs, "report.json"), designJson, "utf8");
          const settled = await settleStage({ node, attempt, startedClockMs, plannedMs, availableMs });
          if (settled.timedOut) return settled.result;
          assertNotCancelled("design completion commit");
          orchestrator.commitDesign({
            node, attempt, elapsedMs: settled.elapsedMs, frozenRequirementSummary: summary, acceptanceCriteria: criteria, sourceDesignId: designId,
            evidence: { evidenceType: "design_report", filePath: reportRel, contentSha256: sha256(designJson), requirementVersion: node.requirementVersion, summary: { designId, criteriaCount: criteria.length, requirementVersion: node.requirementVersion } },
            resultSummary: `Designer froze requirement v${String(node.requirementVersion)} with ${String(criteria.length)} acceptance criteria.`,
            ...(stageCommitTelemetry !== undefined ? { telemetry: stageCommitTelemetry } : {}),
          });
          }
        } else if (node.nodeType === "test_plan") {
          const preTimeout = await timeoutIfPlannedExceeds({ node, attempt, startedClockMs, plannedMs, availableMs });
          if (preTimeout !== null) return preTimeout;
          const req = store.getRequirementVersion(activeTaskId, node.requirementVersion);
          if (req === null || req.status !== "frozen") throw new Error("Frozen requirement missing for Tester.");
          const previous = orchestrator.latestPlanArtifacts(activeTaskId, node.requirementVersion);
          const revision = node.round;
          const testPlanIssueKey = `ambiguity:req-v${String(node.requirementVersion)}:test_plan`;
          const triggerTestPlanAmbiguity =
            node.requirementVersion === 1 &&
            revision === 1 &&
            (effectiveScenario === "human_ambiguity_test_plan" || effectiveFaults.ambiguityAt === "test_plan") &&
            !hasResolvedDecisionForIssue(testPlanIssueKey, node.requirementVersion);
          if (triggerTestPlanAmbiguity) {
            assertNotCancelled("test plan ambiguity persistence");
            const settled = await settleStage({ node, attempt, startedClockMs, plannedMs, availableMs });
            if (settled.timedOut) return settled.result;
            const designEv = latestDesignEvidence(node.requirementVersion);
            const isoMeta = resolveIsolatedStageMeta(req);
            const optionsList = isoMeta !== null && isolatedProjectConfig !== null
              ? isolatedScenario.stageDecisionOptions({
                  stage: "test_plan",
                  entryFile: isoMeta.entryFile,
                  baselineRef: isolatedProjectConfig.headSha,
                  requirement: req,
                  persistence: isoMeta.persistence,
                })
              : buildV02CTesterDecisionOptions({ decisionId: "待本地裁决" });
            const recommendedOption = isoMeta !== null ? "keep_current_requirement" : "keep_url_and_memory_scope";
            const evidenceRefs = [
              ...(designEv !== undefined ? [designEv.evidenceId] : []),
              `requirement:v${String(node.requirementVersion)}`,
              node.nodeId,
            ];
            const pauseAction = orchestrator.pauseAttemptForDecision({
              node,
              attempt,
              elapsedMs: settled.elapsedMs,
              exitConfirmed: true,
              issueKey: testPlanIssueKey,
              question: "独立测试方案是否只需覆盖当前冻结的刷新边界，还是需要升级需求禁止历史缓存回写？",
              description: "测试角色在编制独立验收用例时发现刷新恢复边界存在两种解释。确认边界前不生成最终测试方案、不派发开发、不轮询模型，请本地裁决后继续。",
              options: optionsList,
              recommendedOption,
              evidenceRefs,
              criterionIds: ["AC-2"],
              failureCode: "requirement_ambiguous",
              errorSummary: "Tester requires local human clarification on refresh persistence scope before sealing the test plan.",
              resultSummary: "Tester paused for local human decision before sealing the independent test plan.",
              beforeCommitHook: () => options.testHooks?.beforeDecisionPauseCommit?.(stageHookInfo),
            });
            return await finalizeDecisionPause(pauseAction, {
              stopReason: "tester_decision_waiting_for_human",
              orchestratorDecision: (decisionId) =>
                `Local decision ${decisionId} persisted at test_plan; compute slot released while repository mutex retained.`,
            });
          }
          const supplementalCases: readonly V02CSupplementalCase[] = revision > 1 ? [V02C_SUPPLEMENTAL_CASE_SET_FILTER_NULL] : [];
          const previousPlanVersion = previous?.plan.verificationPlanVersion ?? null;
          const supplementRequest = runtime && revision > 1 ? store.listV02CDisagreements(activeTaskId)
            .filter(item => item.category === "evidence_insufficient" && item.requirementVersion === node.requirementVersion).at(-1) : undefined;
          const changeReason = supplementRequest?.reason ?? (revision > 1
            ? "Reviewer requested evidence for clearing via setFilter(null); preserve all four original cases and add an independent persistence-clearing counterexample."
            : "initial_independent_test_plan");
          const tested = runtime && projectProfileBinding === null ? await runRole({
            requirement: req.rawRequirement, criteria: req.acceptanceCriteria,
            prior: previous?.plan.scenarios ?? [], revision, changeReason,
          }) : null;
          let testerSessionId = tested?.participant.runId ?? makeId("sess-tester-v02c", clock.now());
          let testPlanTelemetry = stageCommitTelemetry;
          const sealed = projectProfileBinding !== null
            ? await (async () => {
                if (req.requirementDigest === null || req.frozenRequirementSummary === null) {
                  throw new Error("Frozen requirement digest/summary missing for project-profile test_plan.");
                }
                let profPlan: {
                  readonly casesScriptSource: string;
                  readonly expectedCases: readonly { readonly caseId: string; readonly criterionId: string; readonly title: string; readonly expectedBehavior: string }[];
                  readonly changeReason?: string;
                };
                if (activeProfileRoleProvider !== undefined) {
                  assertSupervisedAuthorization(supervisedRun);
                  profPlan = await activeProfileRoleProvider.plan({
                    taskId: activeTaskId,
                    requirementVersion: node.requirementVersion,
                    rawRequirement: req.rawRequirement,
                    requirementSummary: req.frozenRequirementSummary,
                    acceptanceCriteria: req.acceptanceCriteria,
                    binding: structuredClone(projectProfileBinding),
                    planRevision: revision,
                    previousPlanVersion,
                  });
                  const fakeRec = recordSupervisedFakeCliParticipant("tester", attempt.attemptId);
                  if (fakeRec !== null) {
                    testerSessionId = fakeRec.participant.runId;
                    testPlanTelemetry = fakeRec.telemetry;
                  }
                } else if (runtime !== undefined) {
                  const planned = await runRole({
                    taskId: activeTaskId,
                    requirementVersion: node.requirementVersion,
                    requirementSummary: req.frozenRequirementSummary,
                    acceptanceCriteria: req.acceptanceCriteria,
                    planRevision: revision,
                    previousPlanVersion,
                    changeReason,
                  });
                  testerSessionId = planned.participant.runId;
                  const scriptSrc = planned.data["casesScriptSource"];
                  const expectedRaw = planned.data["expectedCases"];
                  if (typeof scriptSrc !== "string" || scriptSrc.trim().length === 0 || !Array.isArray(expectedRaw) || expectedRaw.length === 0) {
                    throw new RoleFailure("corrupted_output", "Supervised Tester returned invalid test plan JSON.");
                  }
                  profPlan = {
                    casesScriptSource: scriptSrc,
                    expectedCases: expectedRaw.map((item, idx) => {
                      if (
                        !isRecord(item) ||
                        typeof item["caseId"] !== "string" ||
                        typeof item["criterionId"] !== "string" ||
                        typeof item["title"] !== "string" ||
                        typeof item["expectedBehavior"] !== "string"
                      ) {
                        throw new RoleFailure("corrupted_output", `Invalid expectedCase at index ${String(idx)}.`);
                      }
                      return {
                        caseId: item["caseId"].trim(),
                        criterionId: item["criterionId"].trim(),
                        title: item["title"].trim(),
                        expectedBehavior: item["expectedBehavior"].trim(),
                      };
                    }),
                  };
                } else {
                  throw new Error("Project-profile task requires projectProfileRun or supervisedRun to execute test_plan.");
                }
                const planDirName = makeId("testplan-prof", clock.now());
                const planDirAbs = path.join(reportEvidenceBaseDir, planDirName);
                await mkdir(planDirAbs, { recursive: true });
                const planRelPath = toRelativeEvidencePath(planDirName, "test-plan.json");
                const casesRelPath = toRelativeEvidencePath(planDirName, "independent-cases.mjs");
                await writeFile(path.join(planDirAbs, "independent-cases.mjs"), profPlan.casesScriptSource, "utf8");
                const casesSha256 = sha256(profPlan.casesScriptSource);
                const verificationPlanVersion = `vp-v${String(node.requirementVersion)}.${String(revision)}-${casesSha256.slice(0, 8)}`;
                const plan: V02BSealedTestPlan = {
                  schemaVersion: "v02b-test-plan.1",
                  ...source,
                  role: "tester",
                  testerSessionId,
                  createdAt: new Date(clock.now()).toISOString(),
                  taskId: activeTaskId,
                  requirementVersion: node.requirementVersion,
                  requirementDigest: req.requirementDigest,
                  baselineRef: taskBefore.baselineRef,
                  verificationPlanVersion,
                  allowedPaths: projectProfileBinding.allowedPaths,
                  protectedPaths: projectProfileBinding.protectedPaths,
                  casesScriptPath: casesRelPath,
                  casesSha256,
                  expectedCases: profPlan.expectedCases,
                  planRevision: revision,
                  previousPlanVersion,
                  changeReason: profPlan.changeReason ?? changeReason,
                  isolationProof: {
                    readBusinessImplementation: false,
                    modifiedBusinessCode: false,
                    sharedDeveloperSession: false,
                    inputSource: "frozen_requirement_and_baseline_only",
                  },
                };
                const planJson = `${JSON.stringify(plan, null, 2)}\n`;
                await writeFile(path.join(planDirAbs, "test-plan.json"), planJson, "utf8");
                return {
                  plan,
                  planRelPath,
                  planSha256: sha256(planJson),
                  casesRelPath,
                };
              })()
            : isolatedProjectConfig !== null
              ? await isolatedScenario.plan({
                  config: isolatedProjectConfig,
                  taskId: activeTaskId,
                  requirement: req,
                  decisions: store.listV02CDecisions(activeTaskId),
                  evidenceBaseDir: reportEvidenceBaseDir,
                  planDirName: makeId("testplan-v03c", clock.now()),
                  testerSessionId,
                  planRevision: revision,
                  ...(previousPlanVersion !== null ? { previousPlanVersion } : {}),
                  changeReason,
                  tempWorkspaceParent: effectiveTempWorkspaceParent ?? os.tmpdir(),
                  signal: executionAbort.signal,
                })
              : await generateSealedIndependentTestPlan({
                  taskId: activeTaskId, requirement: req, baselineRef: taskBefore.baselineRef, evidenceBaseDir: reportEvidenceBaseDir, planDirName: makeId("testplan-v02c", clock.now()), testerSessionId,
                  ...(previousPlanVersion !== null ? { previousPlanVersion } : {}),
                  planRevision: revision, changeReason, supplementalCases,
                  ...(runtime && tested ? {
                    sourceMode: runtime.mode, scenarios: parseCases(tested.data, previous?.plan.scenarios ?? []),
                    preservedCaseIds: previous?.plan.expectedCases.map(item => item.caseId) ?? [],
                  } : {}),
                });
          const settled = await settleStage({ node, attempt, startedClockMs, plannedMs, availableMs });
          if (settled.timedOut) return settled.result;
          assertNotCancelled("test plan completion commit");
          const currentCandidate = revision > 1 ? store.listCandidates(activeTaskId).filter((c) => c.requirementVersion === node.requirementVersion && c.status === "sealed").at(-1) : undefined;
          orchestrator.commitTestPlan({
            node, attempt, elapsedMs: settled.elapsedMs, plan: sealed.plan, planRelPath: sealed.planRelPath, planSha256: sealed.planSha256, casesRelPath: sealed.casesRelPath, casesSha256: sealed.plan.casesSha256, revision, previousPlanVersion, changeReason, supplementalCandidateId: currentCandidate?.candidateId ?? null,
            resultSummary: revision > 1 ? `Tester sealed supplemental plan ${sealed.plan.verificationPlanVersion} (${String(sealed.plan.expectedCases.length)} cases); candidate unchanged.` : `Tester sealed independent plan ${sealed.plan.verificationPlanVersion} (${String(sealed.plan.expectedCases.length)} cases).`,
            ...(testPlanTelemetry !== undefined ? { telemetry: testPlanTelemetry } : {}),
          });
        } else if (node.nodeType === "develop") {
          const preTimeout = await timeoutIfPlannedExceeds({ node, attempt, startedClockMs, plannedMs, availableMs });
          if (preTimeout !== null) return preTimeout;
          const req = store.getRequirementVersion(activeTaskId, node.requirementVersion);
          if (req === null || req.sourceDesignId === null) throw new Error("Design binding missing for Developer.");
          const developIssueKey = `ambiguity:req-v${String(node.requirementVersion)}:develop`;
          const triggerDevelopAmbiguity =
            node.requirementVersion === 1 &&
            node.round === 1 &&
            (effectiveScenario === "human_ambiguity_develop" || effectiveFaults.ambiguityAt === "develop") &&
            !hasResolvedDecisionForIssue(developIssueKey, node.requirementVersion);
          if (triggerDevelopAmbiguity) {
            assertNotCancelled("developer ambiguity persistence");
            const settled = await settleStage({ node, attempt, startedClockMs, plannedMs, availableMs });
            if (settled.timedOut) return settled.result;
            const designEv = latestDesignEvidence(node.requirementVersion);
            const isoMeta = resolveIsolatedStageMeta(req);
            const optionsList = isoMeta !== null && isolatedProjectConfig !== null
              ? isolatedScenario.stageDecisionOptions({
                  stage: "develop",
                  entryFile: isoMeta.entryFile,
                  baselineRef: isolatedProjectConfig.headSha,
                  requirement: req,
                  persistence: isoMeta.persistence,
                })
              : buildV02CDeveloperDecisionOptions({ decisionId: "待本地裁决" });
            const recommendedOption = isoMeta !== null ? "keep_current_requirement" : "reuse_existing_filter_module";
            // Developer remains strictly isolated from Tester test_plan and independent_cases.
            const evidenceRefs = [
              ...(designEv !== undefined ? [designEv.evidenceId] : []),
              `requirement:v${String(node.requirementVersion)}`,
              node.nodeId,
            ];
            const pauseAction = orchestrator.pauseAttemptForDecision({
              node,
              attempt,
              elapsedMs: settled.elapsedMs,
              exitConfirmed: true,
              issueKey: developIssueKey,
              question: "开发实现应沿用现有筛选模块最小改动，还是升级需求强制显式清理全部历史状态？",
              description: "开发角色仅依据冻结设计与需求评估改动范围，未读取独立测试方案。继续修改前需本地确认实现边界，等待期间不写入目标仓、不轮询模型。",
              options: optionsList,
              recommendedOption,
              evidenceRefs,
              criterionIds: ["AC-3"],
              failureCode: "requirement_ambiguous",
              errorSummary: "Developer requires local human decision on implementation scope before generating a candidate.",
              resultSummary: "Developer paused for local human decision before generating a candidate.",
              beforeCommitHook: () => options.testHooks?.beforeDecisionPauseCommit?.(stageHookInfo),
            });
            return await finalizeDecisionPause(pauseAction, {
              stopReason: "developer_decision_waiting_for_human",
              orchestratorDecision: (decisionId) =>
                `Local decision ${decisionId} persisted at develop; no candidate generated and compute slot released.`,
            });
          }
          const handoff = orchestrator.resolveReworkHandoff(activeTaskId, node.requirementVersion, node.round);
          const devRunId = makeId(`dev-v02c-r${String(node.round)}`, clock.now());
          const developerSessionId = (runtime || supervisedRoleProvider) ? attempt.attemptId : makeId(`sess-dev-v02c-r${String(node.round)}`, clock.now());
          let developTelemetry = stageCommitTelemetry;
          const devDirAbs = path.join(reportEvidenceBaseDir, devRunId);
          await mkdir(devDirAbs, { recursive: true });
          let diffText = ""; let diffSha256 = ""; let snapshotSha256 = ""; let candidateDigest = ""; let changedFiles: readonly string[] = []; let unauthorizedPaths: readonly string[] = []; let symlinkViolations: readonly string[] = [];
          if (projectProfileBinding !== null) {
            if (activeProfileRoleProvider === undefined && runtime === undefined) {
              throw new Error("Project-profile task requires projectProfileRun or supervisedRun to execute develop.");
            }
            const remainingForReplay =
              plannedMs !== null
                ? effectiveTimeoutMs
                : Math.max(
                    1,
                    Math.min(
                      effectiveTimeoutMs,
                      availableMs - Math.max(0, clock.now() - startedClockMs),
                    ),
                  );
            const tempParent = effectiveTempWorkspaceParent ?? os.tmpdir();
            await mkdir(tempParent, { recursive: true });
            const devRoot = await mkdtemp(path.join(tempParent, "sf-prof-dev-"));
            const devRepoDir = path.join(devRoot, "dev-repo");
            const replayRepoDir = path.join(devRoot, "replay-repo");
            try {
              const repoRealPath = await realpath(projectProfileBinding.rootPath);
              const cloneDev = await runSafeGit(
                devRoot,
                ["clone", "--template=", "--no-hardlinks", "--no-checkout", "--", repoRealPath, devRepoDir],
                { timeoutMs: remainingForReplay, allowFileProtocol: true },
              );
              if (!cloneDev.ok) {
                throw new Error(`Failed to clone project-profile developer workspace: ${redactText(cloneDev.stderr.trim())}`);
              }
              const coDev = await runSafeGit(
                devRepoDir,
                ["checkout", "--detach", projectProfileBinding.baselineSha],
                { timeoutMs: remainingForReplay },
              );
              if (!coDev.ok) {
                throw new Error(`Failed to checkout baseline ${projectProfileBinding.baselineSha}: ${redactText(coDev.stderr.trim())}`);
              }
              const beforeSnap = await captureWorkspaceSnapshot(devRepoDir, {
                ignoreDirs: PROFILE_VERIFIER_IGNORE_DIRS,
              });
              if (activeProfileRoleProvider !== undefined) {
                assertSupervisedAuthorization(supervisedRun);
                await activeProfileRoleProvider.develop({
                  taskId: activeTaskId,
                  requirementVersion: node.requirementVersion,
                  round: node.round,
                  rawRequirement: req.rawRequirement,
                  requirementSummary: req.frozenRequirementSummary ?? "",
                  acceptanceCriteria: req.acceptanceCriteria,
                  binding: structuredClone(projectProfileBinding),
                  workspaceDir: devRepoDir,
                  handoff,
                });
                const fakeRec = recordSupervisedFakeCliParticipant("developer", attempt.attemptId);
                if (fakeRec !== null) {
                  developTelemetry = fakeRec.telemetry;
                }
              } else if (runtime !== undefined) {
                await runRole(
                  {
                    taskId: activeTaskId,
                    requirementVersion: node.requirementVersion,
                    round: node.round,
                    rawRequirement: req.rawRequirement,
                    requirementSummary: req.frozenRequirementSummary ?? "",
                    acceptanceCriteria: req.acceptanceCriteria,
                    allowedPaths: projectProfileBinding.allowedPaths,
                    protectedPaths: projectProfileBinding.protectedPaths,
                    handoff,
                  },
                  devRepoDir,
                );
              }
              const afterSnap = await captureWorkspaceSnapshot(devRepoDir, {
                ignoreDirs: PROFILE_VERIFIER_IGNORE_DIRS,
              });
              const computed = computeWorkspaceDiff(
                beforeSnap,
                afterSnap,
                projectProfileBinding.allowedPaths,
                undefined,
                {
                  forbiddenPaths: projectProfileBinding.forbiddenPaths,
                  protectedPaths: projectProfileBinding.protectedPaths,
                },
              );
              diffText = computed.diffText;
              diffSha256 = sha256(diffText);
              changedFiles = computed.summary.changedFiles;
              unauthorizedPaths = computed.summary.unauthorizedPaths;
              symlinkViolations = computed.summary.symlinkViolations;

              if (unauthorizedPaths.length === 0 && symlinkViolations.length === 0) {
                const cloneReplay = await runSafeGit(
                  devRoot,
                  ["clone", "--template=", "--no-hardlinks", "--no-checkout", "--", repoRealPath, replayRepoDir],
                  { timeoutMs: remainingForReplay, allowFileProtocol: true },
                );
                if (!cloneReplay.ok) {
                  throw new Error(`Failed to clone project-profile clean replay workspace: ${redactText(cloneReplay.stderr.trim())}`);
                }
                const coReplay = await runSafeGit(
                  replayRepoDir,
                  ["checkout", "--detach", projectProfileBinding.baselineSha],
                  { timeoutMs: remainingForReplay },
                );
                if (!coReplay.ok) {
                  throw new Error(`Failed to checkout replay baseline ${projectProfileBinding.baselineSha}: ${redactText(coReplay.stderr.trim())}`);
                }
                const replay = await applyDeliveredPatchToCleanWorkspace({
                  cleanRootDir: replayRepoDir,
                  patchText: diffText,
                  trustedAllowedPaths: projectProfileBinding.allowedPaths,
                  forbiddenPaths: projectProfileBinding.forbiddenPaths,
                  protectedPaths: projectProfileBinding.protectedPaths,
                  timeoutMs: remainingForReplay,
                });
                if (!replay.ok) {
                  const settledFailure = await settleStage({ node, attempt, startedClockMs, plannedMs, availableMs, boundaryCountsAsTimeout: true });
                  if (settledFailure.timedOut) return settledFailure.result;
                  const outcome = replay.exitConfirmed ? "failed" : "unconfirmed_exit";
                  orchestrator.abortAttempt({ taskId: activeTaskId, nodeId: node.nodeId, attemptId: attempt.attemptId, leaseToken: attempt.leaseToken, outcome, failureCode: replay.exitConfirmed ? "clean_replay_failed" : "exit_unconfirmed", errorSummary: replay.reason, resultSummary: replay.reason, exitConfirmed: replay.exitConfirmed, artifactSealed: false, elapsedMs: settledFailure.elapsedMs });
                  if (replay.exitConfirmed) orchestrator.markStopped(activeTaskId, "failed", replay.reason, "clean_replay_failed");
                  return await finalizeReport({ status: replay.exitConfirmed ? "failed" : "blocked", deliveryEligible: false, failureCode: replay.exitConfirmed ? "clean_replay_failed" : "exit_unconfirmed", stopReason: replay.reason, orchestratorDecision: `Project-profile developer clean replay failed during sealing: ${replay.reason}`, writeReport: true });
                }
                const replayedSnap = await captureWorkspaceSnapshot(replayRepoDir, {
                  ignoreDirs: PROFILE_VERIFIER_IGNORE_DIRS,
                });
                snapshotSha256 = computeWorkspaceSnapshotDigest(replayedSnap);
                candidateDigest = computeCandidateDigest({
                  developerRunId: devRunId,
                  allowedPaths: projectProfileBinding.allowedPaths,
                  diffText,
                  workspaceSnapshot: replayedSnap,
                  ...(req.frozenRequirementSummary !== null ? { requirementSummary: req.frozenRequirementSummary } : {}),
                  acceptanceCriteria: req.acceptanceCriteria,
                });
              } else {
                snapshotSha256 = computeWorkspaceSnapshotDigest(afterSnap);
                candidateDigest = computeCandidateDigest({
                  developerRunId: devRunId,
                  allowedPaths: projectProfileBinding.allowedPaths,
                  diffText,
                  workspaceSnapshot: afterSnap,
                  ...(req.frozenRequirementSummary !== null ? { requirementSummary: req.frozenRequirementSummary } : {}),
                  acceptanceCriteria: req.acceptanceCriteria,
                });
              }
            } finally {
              await rm(devRoot, { recursive: true, force: true }).catch(() => {});
            }
          } else if (isolatedProjectConfig !== null) {
            const remainingForReplay =
              plannedMs !== null
                ? effectiveTimeoutMs
                : Math.max(
                    1,
                    Math.min(
                      effectiveTimeoutMs,
                      availableMs - Math.max(0, clock.now() - startedClockMs),
                    ),
                  );
            const isoDev = await isolatedScenario.develop({
              config: isolatedProjectConfig,
              requirement: req,
              decisions: store.listV02CDecisions(activeTaskId),
              round: node.round,
              devRunId,
              handoff,
              tempWorkspaceParent: effectiveTempWorkspaceParent ?? os.tmpdir(),
              timeoutMs: remainingForReplay,
              signal: executionAbort.signal,
            });
            diffText = isoDev.diffText;
            diffSha256 = isoDev.diffSha256;
            snapshotSha256 = isoDev.snapshotSha256;
            candidateDigest = isoDev.candidateDigest;
            changedFiles = isoDev.changedFiles;
            unauthorizedPaths = isoDev.unauthorizedPaths;
            symlinkViolations = isoDev.symlinkViolations;
            if (isoDev.replayError !== undefined) {
              const replay = isoDev.replayError;
              if (!replay.exitConfirmed) {
                const elapsedUnconfirmed = Math.max(0, clock.now() - startedClockMs);
                unconfirmedExitOccurred = true;
                orchestrator.abortAttempt({ taskId: activeTaskId, nodeId: node.nodeId, attemptId: attempt.attemptId, leaseToken: attempt.leaseToken, outcome: "unconfirmed_exit", failureCode: "exit_unconfirmed", errorSummary: replay.reason, resultSummary: replay.reason, exitConfirmed: false, artifactSealed: false, elapsedMs: elapsedUnconfirmed });
                return await finalizeReport({ status: "blocked", deliveryEligible: false, failureCode: "exit_unconfirmed", stopReason: replay.reason, orchestratorDecision: `Isolated developer clean replay exit could not be confirmed: ${replay.reason}`, writeReport: true });
              }
              if (replay.cancelled || executionAbort.signal.aborted) {
                throw new V02CRunCancelled(`Isolated developer sealing was cancelled during clean replay: ${replay.reason}`);
              }
              const settledFailure = await settleStage({ node, attempt, startedClockMs, plannedMs, availableMs, boundaryCountsAsTimeout: true });
              if (settledFailure.timedOut) return settledFailure.result;
              orchestrator.abortAttempt({ taskId: activeTaskId, nodeId: node.nodeId, attemptId: attempt.attemptId, leaseToken: attempt.leaseToken, outcome: "failed", failureCode: "clean_replay_failed", errorSummary: replay.reason, resultSummary: replay.reason, exitConfirmed: true, artifactSealed: false, elapsedMs: settledFailure.elapsedMs });
              orchestrator.markStopped(activeTaskId, "failed", replay.reason, "clean_replay_failed");
              return await finalizeReport({ status: "failed", deliveryEligible: false, failureCode: "clean_replay_failed", stopReason: replay.reason, orchestratorDecision: `Isolated developer clean replay failed during sealing: ${replay.reason}`, writeReport: true });
            }
          } else {
          const fixture = await createDeliveryRecordsFixture(effectiveTempWorkspaceParent);
          try {
            const beforeSnapshot = await captureWorkspaceSnapshot(fixture.rootDir);
            if (runtime) {
              try {
                await runRole({ requirement: req.rawRequirement, summary: req.frozenRequirementSummary,
                  criteria: req.acceptanceCriteria, round: node.round, handoff }, fixture.rootDir);
              } catch (err) {
                if (err instanceof RoleFailure && err.unconfirmed) unconfirmedExitOccurred = true;
                throw err;
              }
            } else await writeFile(path.join(fixture.rootDir, DELIVERY_FIXTURE_ALLOWED_FILE), candidateSourceFor(effectiveScenario, node.round), "utf8");
            const afterSnapshot = await captureWorkspaceSnapshot(fixture.rootDir);
            const computed = computeWorkspaceDiff(beforeSnapshot, afterSnapshot, DELIVERY_FIXTURE_ALLOWED_PATHS);
            diffText = computed.diffText; diffSha256 = sha256(diffText); changedFiles = computed.summary.changedFiles; unauthorizedPaths = computed.summary.unauthorizedPaths; symlinkViolations = computed.summary.symlinkViolations;
            if (runtime && (forbiddenCandidateMarkers(diffText).length || unauthorizedPaths.length || symlinkViolations.length || changedFiles.length !== 1 ||
                changedFiles[0] !== DELIVERY_FIXTURE_ALLOWED_FILE || runtime.secrets.some(s => s && diffText.includes(s))))
              throw new RoleFailure("hard_check_violation", "Unsafe or absent developer change.");
            const replayFixture = await createDeliveryRecordsFixture(effectiveTempWorkspaceParent);
            try {
              const remainingForReplay =
                plannedMs !== null
                  ? effectiveTimeoutMs
                  : Math.max(
                      1,
                      Math.min(
                        effectiveTimeoutMs,
                        availableMs - Math.max(0, clock.now() - startedClockMs),
                      ),
                    );
              const replayFault = effectiveFaults.developerReplayFault;
              const replay =
                replayFault === "cancelled_confirmed"
                  ? {
                      ok: false as const,
                      exitConfirmed: true,
                      pid: null,
                      cancelled: true,
                      reason: "Simulated clean replay cancellation with confirmed process exit.",
                    }
                  : replayFault === "cancelled_unconfirmed"
                    ? {
                        ok: false as const,
                        exitConfirmed: false,
                        pid: null,
                        cancelled: true,
                        reason: "Simulated clean replay cancellation whose process exit could not be confirmed.",
                      }
                    : replayFault === "unconfirmed_exit"
                      ? {
                          ok: false as const,
                          exitConfirmed: false,
                          pid: null,
                          cancelled: false,
                          reason: "Simulated clean replay process exit could not be confirmed.",
                        }
                      : replayFault === "failed"
                        ? {
                            ok: false as const,
                            exitConfirmed: true,
                            pid: null,
                            cancelled: false,
                            reason: "Simulated confirmed clean replay execution failure.",
                          }
                        : await applyDeliveredPatchToCleanWorkspace({ cleanRootDir: replayFixture.rootDir, patchText: diffText, trustedAllowedPaths: DELIVERY_FIXTURE_ALLOWED_PATHS, timeoutMs: remainingForReplay, signal: executionAbort.signal });
              if (!replay.ok) {
                if (!replay.exitConfirmed) {
                  const elapsedUnconfirmed = Math.max(0, clock.now() - startedClockMs);
                  unconfirmedExitOccurred = true;
                  orchestrator.abortAttempt({ taskId: activeTaskId, nodeId: node.nodeId, attemptId: attempt.attemptId, leaseToken: attempt.leaseToken, outcome: "unconfirmed_exit", failureCode: "exit_unconfirmed", errorSummary: replay.reason, resultSummary: replay.reason, exitConfirmed: false, artifactSealed: false, elapsedMs: elapsedUnconfirmed });
                  return await finalizeReport({ status: "blocked", deliveryEligible: false, failureCode: "exit_unconfirmed", stopReason: replay.reason, orchestratorDecision: `Developer clean replay exit could not be confirmed: ${replay.reason}`, writeReport: true });
                }
                if (replay.cancelled || executionAbort.signal.aborted) {
                  throw new V02CRunCancelled(
                    `Developer sealing was cancelled during clean replay: ${replay.reason}`,
                  );
                }
                const settledFailure = await settleStage({ node, attempt, startedClockMs, plannedMs, availableMs, boundaryCountsAsTimeout: true });
                if (settledFailure.timedOut) return settledFailure.result;
                const outcome = replay.exitConfirmed ? "failed" : "unconfirmed_exit";
                orchestrator.abortAttempt({ taskId: activeTaskId, nodeId: node.nodeId, attemptId: attempt.attemptId, leaseToken: attempt.leaseToken, outcome, failureCode: replay.exitConfirmed ? "clean_replay_failed" : "exit_unconfirmed", errorSummary: replay.reason, resultSummary: replay.reason, exitConfirmed: replay.exitConfirmed, artifactSealed: false, elapsedMs: settledFailure.elapsedMs });
                if (replay.exitConfirmed) orchestrator.markStopped(activeTaskId, "failed", replay.reason, "clean_replay_failed");
                return await finalizeReport({ status: replay.exitConfirmed ? "failed" : "blocked", deliveryEligible: false, failureCode: replay.exitConfirmed ? "clean_replay_failed" : "exit_unconfirmed", stopReason: replay.reason, orchestratorDecision: `Developer clean replay failed during sealing: ${replay.reason}`, writeReport: true });
              }
              const replayedSnap = await captureWorkspaceSnapshot(replayFixture.rootDir);
              snapshotSha256 = computeWorkspaceSnapshotDigest(replayedSnap);
              candidateDigest = computeCandidateDigest({ developerRunId: devRunId, allowedPaths: DELIVERY_FIXTURE_ALLOWED_PATHS, diffText, workspaceSnapshot: replayedSnap, ...(req.frozenRequirementSummary !== null ? { requirementSummary: req.frozenRequirementSummary } : {}), acceptanceCriteria: req.acceptanceCriteria });
            } finally {
              await cleanupDeliveryRecordsFixture(replayFixture.rootDir).catch(() => {});
            }
          } finally {
            if (!unconfirmedExitOccurred) await cleanupDeliveryRecordsFixture(fixture.rootDir).catch(() => {});
          }
          }
          const diffRelPath = toRelativeEvidencePath(devRunId, "candidate.diff");
          const reportRelPath = toRelativeEvidencePath(devRunId, "report.json");
          await writeFile(path.join(devDirAbs, "candidate.diff"), diffText, "utf8");
          const devReport: V02BDeveloperReport = {
            schemaVersion: "v02b-developer-report.1", ...source, role: "developer", developerSessionId, runId: devRunId, taskId: activeTaskId, requirementVersion: node.requirementVersion, round: node.round, frozenDesignId: req.sourceDesignId, baselineRef: taskBefore.baselineRef, createdAt: new Date(clock.now()).toISOString(), status: "passed", exitConfirmed: true, diffPath: diffRelPath, diffSha256, snapshotSha256, changedFiles, unauthorizedPaths, symlinkViolations, receivedReworkHandoff: handoff, isolationProof: { readTestSourceCode: false, readTesterSession: false, modifiedTestPlanOrEvidence: false, modifiedProtectedPaths: false },
          };
          const devReportJson = `${JSON.stringify(devReport, null, 2)}\n`;
          await writeFile(path.join(devDirAbs, "report.json"), devReportJson, "utf8");
          assertNotCancelled("developer completion commit");
          const settled = await settleStage({ node, attempt, startedClockMs, plannedMs, availableMs });
          if (settled.timedOut) return settled.result;
          assertNotCancelled("developer completion commit");
          const candidateId = makeId(`cand-v02c-r${String(node.round)}`, clock.now());
          orchestrator.commitDevelop({
            node, attempt, elapsedMs: settled.elapsedMs, candidate: { candidateId, sourceRunId: devRunId, candidateDigest, candidateDigestVersion: CURRENT_CANDIDATE_DIGEST_VERSION, diffSha256, snapshotSha256, changedFiles, diffPath: diffRelPath, reportPath: reportRelPath }, developerReportPath: reportRelPath, developerReportSha256: sha256(devReportJson), diffSha256, changedFiles, resultSummary: `Developer delivered round ${String(node.round)} candidate ${candidateId} (${devRunId}).`,
            ...(developTelemetry !== undefined ? { telemetry: developTelemetry } : {}),
          });
        } else if (node.nodeType === "verify") {
          const candidate = node.candidateId !== null ? store.getCandidate(node.candidateId) : null;
          const planArtifacts = orchestrator.latestPlanArtifacts(activeTaskId, node.requirementVersion);
          const req = store.getRequirementVersion(activeTaskId, node.requirementVersion);
          if (candidate === null || planArtifacts === null || req === null || req.requirementDigest === null) throw new Error("Verify node lacks candidate, plan, or frozen requirement digest.");
          if ((effectiveFaults.verifierWorkDelayMs ?? 0) > 0) {
            await new Promise<void>((resolve) => {
              setTimeout(resolve, effectiveFaults.verifierWorkDelayMs);
            });
          }
          if (effectiveFaults.stageDurationsMs?.verify !== undefined && (effectiveFaults.stageDurationsMs.verify > availableMs)) {
            const preTimeout = await timeoutIfPlannedExceeds({ node, attempt, startedClockMs, plannedMs: effectiveFaults.stageDurationsMs.verify, availableMs });
            if (preTimeout !== null) return preTimeout;
          }
          const remainingNow = Math.max(
            1,
            availableMs - Math.max(0, clock.now() - startedClockMs),
          );
          const remaining = Math.max(1, Math.min(effectiveTimeoutMs, remainingNow));
          const injectedCount = effectiveFaults.verifierTransientFailures ?? 0;
          const injected = attempt.attemptNo <= injectedCount;
          const frozenProfile = parseProjectProfileBinding(taskBefore.configSnapshot);
          if (projectProfileBinding !== null && (frozenProfile === null ||
              JSON.stringify(frozenProfile) !== JSON.stringify(projectProfileBinding))) {
            throw new Error("Project profile differs from the sealed task.");
          }
          const prepared = await runVerificationForScenario({
            taskId: activeTaskId, candidate, evidenceDir: reportEvidenceBaseDir, node, attempt, planArtifacts, requirementDigest: req.requirementDigest, baselineRef: taskBefore.baselineRef, criteriaIds: req.acceptanceCriteria.map((item) => item.id.trim()), timeoutMs: remaining, signal: executionAbort.signal, transientFailureKind: injected ? (effectiveFaults.environmentFailureKind ?? "environment_error") : null,
            verifierCancellationFault: effectiveFaults.verifierCancellationFault ?? null,
            ...(effectiveTempWorkspaceParent !== undefined ? { tempWorkspaceParent: effectiveTempWorkspaceParent } : {}),
            ...(isolatedProjectConfig !== null ? { isolatedProjectConfig } : {}),
            ...(projectProfileBinding !== null ? { projectProfileBinding: frozenProfile, projectProfileRun: options.projectProfileRun ?? null, supervisedRun: supervisedRun ?? null } : {}),
            onUnconfirmedExit: (reason) => {
              pendingUnconfirmedVerifierReason = reason;
              unconfirmedExitOccurred = true;
            },
          });
          const elapsedAfter = await settleStage({
            node,
            attempt,
            startedClockMs,
            plannedMs,
            availableMs,
            allowWallTimeout:
              prepared.report.exitConfirmed && prepared.report.status !== "cancelled",
          });
          if (elapsedAfter.timedOut) return elapsedAfter.result;
          if (!prepared.report.exitConfirmed) {
            const originalReason =
              prepared.report.sanitizedError ??
              "Programmatic verifier process exit could not be confirmed.";
            const evidenceAnomaly = await detectUnconfirmedVerifierEvidenceAnomaly(
              node,
              candidate,
            );
            return await finalizeUnconfirmedVerifierExit({
              node,
              attempt,
              elapsedMs: elapsedAfter.elapsedMs,
              originalReason,
              evidenceAnomaly,
            });
          }
          if (prepared.report.status !== "cancelled" && prepared.report.exitConfirmed) {
            assertNotCancelled("verification completion commit");
          }
          const diffText = await readFile(path.join(reportEvidenceBaseDir, candidate.diffPath), "utf8");
          const action = orchestrator.commitVerification({
            node,
            attempt,
            elapsedMs: elapsedAfter.elapsedMs,
            candidate,
            report: prepared.report,
            reportRelPath: prepared.reportRelPath,
            reportSha256: prepared.reportSha256,
            diffText,
            ...(prepared.profileEvidenceRelPath !== undefined ? { profileEvidenceRelPath: prepared.profileEvidenceRelPath } : {}),
            ...(prepared.profileEvidenceSha256 !== undefined ? { profileEvidenceSha256: prepared.profileEvidenceSha256 } : {}),
          });
          if (action.kind === "stopped") {
            const snap = store.getTask(activeTaskId);
            return await finalizeReport({
              status:
                snap?.status === "cancelled"
                  ? "cancelled"
                  : snap?.status === "needs_inspection"
                    ? "blocked"
                    : snap?.status === "failed"
                      ? "failed"
                      : "blocked",
              deliveryEligible: false,
              failureCode: action.failureCode,
              stopReason: action.reason,
              orchestratorDecision: action.reason,
              writeReport: true,
            });
          }
        } else if (node.nodeType === "review") {
          const preTimeout = await timeoutIfPlannedExceeds({ node, attempt, startedClockMs, plannedMs, availableMs });
          if (preTimeout !== null) return preTimeout;
          const candidate = node.candidateId !== null ? store.getCandidate(node.candidateId) : null;
          const planArtifacts = orchestrator.latestPlanArtifacts(activeTaskId, node.requirementVersion);
          const req = store.getRequirementVersion(activeTaskId, node.requirementVersion);
          if (candidate === null || planArtifacts === null || req === null || req.sourceDesignId === null || req.frozenRequirementSummary === null) throw new Error("Review node lacks candidate, plan, or frozen requirement binding.");
          const evidences = store.listEvidences(activeTaskId);
          const verEv = sortEvidenceByExecutionOrder(
            store,
            evidences.filter(
              (ev) =>
                ev.valid &&
                ev.evidenceType === "verification_report" &&
                ev.candidateId === candidate.candidateId &&
                ev.candidateDigest === candidate.candidateDigest &&
                ev.verificationPlanVersion === planArtifacts.plan.verificationPlanVersion,
            ),
          ).at(-1);
          const devEv = evidences.find((ev) => ev.valid && ev.evidenceType === "developer_report" && ev.candidateId === candidate.candidateId && ev.attemptId === candidate.attemptId);
          if (verEv === undefined || devEv === undefined) throw new Error("Reviewer preflight evidence is missing.");
          const readBound = async (relative: string, digest: string) => {
            const raw = await readFile(path.join(reportEvidenceBaseDir, relative), "utf8");
            if (sha256(raw) !== digest) throw new RoleFailure("evidence_mismatch", "Review input changed before dispatch.");
            return raw;
          };
          const verReport = JSON.parse(await readBound(verEv.filePath, verEv.contentSha256)) as V02BVerificationReport;
          const devReport = JSON.parse(await readBound(devEv.filePath, devEv.contentSha256)) as V02BDeveloperReport;
          const usesParticipants = Boolean(runtime || supervisedRoleProvider);
          const devParticipant = usesParticipants
            ? participantHistory(store, activeTaskId).find(p => p.runId === candidate.attemptId && p.role === "developer")
            : buildMockParticipantSummary("developer", devReport.developerSessionId);
          if (!devParticipant || devParticipant.runId !== devReport.developerSessionId) throw new Error("Developer identity mismatch.");
          const boundCandidateDiff = await readBound(candidate.diffPath, candidate.diffSha256);
          const resolvedDecisions = effectiveResolvedDecisions(node.requirementVersion);
          const reviewed = runtime && projectProfileBinding === null ? await runRole({
            requirement: req.rawRequirement, criteria: req.acceptanceCriteria, summary: req.frozenRequirementSummary,
            diff: boundCandidateDiff,
            candidateDigest: candidate.candidateDigest, cases: verReport.cases,
            resolvedDecisions,
          }) : null;
          const judgement = reviewed ? parseReview(reviewed.data) : null;
          let reviewerSessionId = reviewed?.participant.runId ?? (supervisedRoleProvider ? attempt.attemptId : makeId(`sess-reviewer-v02c-r${String(candidate.round)}`, clock.now()));
          let revParticipant = reviewed?.participant ?? buildMockParticipantSummary("reviewer", reviewerSessionId);
          let reviewTelemetry = stageCommitTelemetry;
          const planRevision = planArtifacts.plan.planRevision ?? 1;
          const reviewIssueKey = `ambiguity:req-v${String(node.requirementVersion)}:review`;
          const triggerAmbiguity = (node.requirementVersion === 1) && (
            effectiveScenario === "human_ambiguity_review" || effectiveFaults.ambiguityAt === "review"
          ) && !hasResolvedDecisionForIssue(reviewIssueKey, node.requirementVersion);
          const triggerSupplement = planRevision === 1 && (
            effectiveScenario === "supplement_defect" || effectiveScenario === "supplement_correct"
          );
          let profileReviewOverride: {
            readonly disposition: "approve" | "implementation_defect" | "insufficient_evidence";
            readonly criteriaResults?: readonly {
              readonly id: string;
              readonly status: "pass" | "fail" | "insufficient_evidence";
              readonly evidence: string;
            }[];
            readonly summary?: string;
            readonly suggestedCommitMessage?: string;
          } | null = null;
          if (projectProfileBinding !== null) {
            const profileEv = store
              .listEvidences(activeTaskId)
              .filter(
                (ev) =>
                  ev.valid &&
                  ev.evidenceType === "profile_verification_evidence" &&
                  ev.candidateId === candidate.candidateId &&
                  ev.candidateDigest === candidate.candidateDigest &&
                  ev.requirementVersion === node.requirementVersion &&
                  ev.verificationPlanVersion === planArtifacts.plan.verificationPlanVersion,
              )
              .at(-1);
            if (profileEv === undefined) {
              throw new Error("Project-profile review requires sealed profile_verification_evidence.");
            }
            const parsedProfileRaw = JSON.parse(
              await readFile(path.join(reportEvidenceBaseDir, profileEv.filePath), "utf8"),
            ) as unknown;
            const profileCheck = validateProfileVerificationEvidenceContent(parsedProfileRaw, {
              commands: projectProfileBinding.commands,
              taskId: activeTaskId,
              projectId: projectProfileBinding.projectId,
              baselineSha: taskBefore.baselineRef,
              requirementVersion: node.requirementVersion,
              verificationPlanVersion: planArtifacts.plan.verificationPlanVersion,
              verifyId: verReport.verifyId,
              candidateId: candidate.candidateId,
              candidateDigest: candidate.candidateDigest,
              diffSha256: candidate.diffSha256,
              snapshotSha256: candidate.snapshotSha256,
              expectedPassed: true,
            });
            if (!profileCheck.ok) {
              const fakeRec = recordSupervisedFakeCliParticipant("reviewer", attempt.attemptId);
              if (fakeRec !== null) {
                reviewerSessionId = fakeRec.participant.runId;
                revParticipant = fakeRec.participant;
                reviewTelemetry = fakeRec.telemetry;
              }
              profileReviewOverride = {
                disposition: "insufficient_evidence",
                summary: `${supervisedRun !== undefined ? "Supervised" : "Offline mock"} Reviewer blocked candidate because profile verification evidence failed validation: ${profileCheck.reason}`,
              };
            } else if (activeProfileRoleProvider !== undefined) {
              const reviewer = activeProfileRoleProvider.review;
              if (typeof reviewer !== "function") throw new Error("Missing project-profile Reviewer.");
              assertSupervisedAuthorization(supervisedRun);
              const decision = await reviewer.call(activeProfileRoleProvider, structuredClone({
                taskId: activeTaskId,
                requirementVersion: node.requirementVersion,
                round: candidate.round,
                binding: projectProfileBinding,
                acceptanceCriteria: req.acceptanceCriteria,
                candidate,
                diffText: boundCandidateDiff,
                verificationReport: verReport,
                profileEvidence: profileCheck.evidence,
                hardChecks: orchestrator.getHardChecksForCandidate(activeTaskId, candidate.candidateId),
              }));
              if (!decision || !["approve", "implementation_defect", "insufficient_evidence"].includes(decision.disposition) ||
                  (decision.criteriaResults !== undefined && !Array.isArray(decision.criteriaResults))) {
                throw new Error("Missing or invalid project-profile review decision.");
              }
              const fakeRec = recordSupervisedFakeCliParticipant("reviewer", attempt.attemptId);
              if (fakeRec !== null) {
                reviewerSessionId = fakeRec.participant.runId;
                revParticipant = fakeRec.participant;
                reviewTelemetry = fakeRec.telemetry;
              }
              profileReviewOverride = decision;
            } else if (runtime !== undefined) {
              const reviewedProf = await runRole({
                requirement: req.rawRequirement,
                criteria: req.acceptanceCriteria,
                summary: req.frozenRequirementSummary,
                diff: boundCandidateDiff,
                candidateDigest: candidate.candidateDigest,
                cases: verReport.cases,
                profileEvidence: profileCheck.evidence,
                hardChecks: orchestrator.getHardChecksForCandidate(activeTaskId, candidate.candidateId),
                resolvedDecisions,
              });
              reviewerSessionId = reviewedProf.participant.runId;
              revParticipant = reviewedProf.participant;
              const verdict = reviewedProf.data["verdict"];
              if (verdict !== "approve" && verdict !== "implementation_defect" && verdict !== "insufficient_evidence") {
                throw new RoleFailure("corrupted_output", "Supervised Reviewer returned invalid verdict.");
              }
              const rawCriteria = reviewedProf.data["criteria"];
              const rawSummary = reviewedProf.data["summary"];
              profileReviewOverride = {
                disposition: verdict,
                ...(typeof rawSummary === "string" && rawSummary.trim().length > 0 ? { summary: rawSummary.trim() } : {}),
                ...(Array.isArray(rawCriteria)
                  ? {
                      criteriaResults: rawCriteria.map((item, idx) => {
                        if (
                          !isRecord(item) ||
                          typeof item["id"] !== "string" ||
                          (item["status"] !== "pass" && item["status"] !== "fail" && item["status"] !== "insufficient_evidence") ||
                          typeof item["evidence"] !== "string"
                        ) {
                          throw new RoleFailure("corrupted_output", `Invalid review criterion at index ${String(idx)}.`);
                        }
                        return { id: item["id"].trim(), status: item["status"], evidence: item["evidence"].trim() };
                      }),
                    }
                  : {}),
              };
            } else {
              throw new Error("Missing project-profile Reviewer.");
            }
          }
          if (supervisedRun) {
            assertSupervisedAuthorization(supervisedRun);
            const expected = new Set(req.acceptanceCriteria.map(item => item.id));
            const results = profileReviewOverride?.criteriaResults;
            if (!results || !expected.size || results.length !== expected.size ||
                !results.every(item => item && expected.delete(item.id) &&
                  (item.status === "pass" || item.status === "fail" || item.status === "insufficient_evidence") &&
                  typeof item.evidence === "string" && item.evidence.trim().length > 0) ||
                expected.size !== 0) {
              throw new RoleFailure("corrupted_output", "受控审查缺少完整、唯一且带证据的逐项判定。");
            }
          }
          const independence = evaluateCrossModelIndependence(devParticipant, revParticipant, effectiveIndependencePolicy);
          const isoReviewAudit = isolatedProjectConfig !== null
            ? isolatedScenario.review({
                config: isolatedProjectConfig,
                requirement: req,
                decisions: store.listV02CDecisions(activeTaskId),
                resolvedDecisions,
                candidate,
                diffText: boundCandidateDiff,
                verificationReport: verReport,
                verificationPlanVersion: planArtifacts.plan.verificationPlanVersion,
                hardChecks: orchestrator.getHardChecksForCandidate(activeTaskId, candidate.candidateId),
                reviewerSessionId,
                independencePolicy: effectiveIndependencePolicy,
              })
            : null;
          const disposition:
            | "approve"
            | "insufficient_evidence"
            | "implementation_defect"
            | "requirement_ambiguous"
            | "independence_blocked" = triggerAmbiguity
            ? "requirement_ambiguous"
            : !independence.passed
              ? "independence_blocked"
              : triggerSupplement
                ? "insufficient_evidence"
                : profileReviewOverride !== null
                  ? profileReviewOverride.disposition
                  : projectProfileBinding !== null
                    ? "insufficient_evidence"
                    : isoReviewAudit?.disposition ?? judgement?.verdict ?? "approve";
          const casesByCriterion = new Map<string, (typeof verReport.cases)[number][]>();
          for (const item of verReport.cases) {
            const bucket = casesByCriterion.get(item.criterionId) ?? [];
            bucket.push(item);
            casesByCriterion.set(item.criterionId, bucket);
          }
          const criteriaResults = profileReviewOverride?.criteriaResults !== undefined
            ? profileReviewOverride.criteriaResults
            : isoReviewAudit !== null
              ? (disposition === "requirement_ambiguous"
                  ? isoReviewAudit.criteriaResults.map((item) =>
                      item.id === "AC-3"
                        ? { id: item.id, status: "insufficient_evidence" as const, evidence: "Frozen requirement leaves clear-filter boundary ambiguous; local human adjudication required." }
                        : item,
                    )
                  : isoReviewAudit.criteriaResults)
              : judgement?.results ?? req.acceptanceCriteria.map((ac) => {
                  const id = ac.id.trim();
                  const vcs = casesByCriterion.get(id) ?? [];
                  if (disposition === "insufficient_evidence" && id === "AC-3" && projectProfileBinding === null) return { id, status: "insufficient_evidence" as const, evidence: "Reviewer requires supplemental evidence for setFilter(null) clearing and persisted-state isolation." };
                  if (disposition === "requirement_ambiguous" && id === "AC-3") return { id, status: "insufficient_evidence" as const, evidence: "Frozen requirement leaves legacy cached-state precedence ambiguous; local human adjudication required." };
                  if (vcs.length === 0 || !verReport.passed || vcs.some((vc) => !vc.passed)) return { id, status: "insufficient_evidence" as const, evidence: `No passing programmatic evidence for ${id}.` };
                  const caseIds = vcs.map((vc) => vc.caseId).join(", ");
                  return { id, status: "pass" as const, evidence: `Verified diff ${candidate.diffPath} and programmatic case(s) ${caseIds} under plan ${planArtifacts.plan.verificationPlanVersion}: ${vcs[0]!.actual}` };
                });
          const deliveryEligible = disposition === "approve" && independence.passed && verReport.passed && criteriaResults.every((item) => item.status === "pass");
          const reviewStatus = disposition === "approve" && deliveryEligible ? "passed" : "blocked";
          const reviewVerdict = disposition === "approve" ? "approve" : disposition === "implementation_defect" ? "request_changes" : "blocked";
          const reviewFailureCode = disposition === "approve" ? null : disposition === "requirement_ambiguous" ? "design_needs_clarification" : disposition === "independence_blocked" ? (independence.failureCode ?? "cross_model_unverified") : "review_changes_requested";
          const appliedDecisionSuffix = resolvedDecisions.length > 0
            ? ` Applied resolved decisions: ${resolvedDecisions.map((d) => `${d.decisionId}=${d.chosenOption}`).join(", ")}.`
            : "";
          const reviewSummary = profileReviewOverride?.summary !== undefined && independence.passed && disposition !== "requirement_ambiguous"
            ? profileReviewOverride.summary
            : isoReviewAudit !== null && independence.passed && disposition !== "requirement_ambiguous"
              ? isoReviewAudit.summary
              : judgement && independence.passed && disposition !== "requirement_ambiguous" ? judgement.summary : disposition === "approve" ? `Fresh-session Reviewer (${reviewerSessionId}) approved candidate ${candidate.candidateId} under plan ${planArtifacts.plan.verificationPlanVersion} (${effectiveIndependencePolicy}).${appliedDecisionSuffix}` : disposition === "insufficient_evidence" ? `Reviewer (${reviewerSessionId}) requests supplemental evidence for AC-3; candidate remains unchanged for Tester follow-up.` : disposition === "requirement_ambiguous" ? `Reviewer (${reviewerSessionId}) found AC-3 requirement ambiguity requiring local human adjudication.` : disposition === "independence_blocked" ? `Independent review blocked by policy ${effectiveIndependencePolicy}: ${independence.reason}` : reviewFailureCode ?? "Reviewer requested changes.";
          const reviewId = makeId(`review-v02c-r${String(candidate.round)}`, clock.now());
          const rel = toRelativeEvidencePath(reviewId, "report.json");
          const dir = path.join(reportEvidenceBaseDir, reviewId);
          await mkdir(dir, { recursive: true });
          const suggestedCommitMsg =
            disposition === "approve" && deliveryEligible
              ? (profileReviewOverride?.suggestedCommitMessage ??
                  (isolatedProjectConfig !== null ? isolatedScenario.suggestCommit(req.rawRequirement) : undefined))
              : undefined;
          const reviewReport: V02BReviewReport = {
            schemaVersion: "v02b-review-report.1", ...source, role: "reviewer", reviewId, reviewerSessionId, developerSessionId: devReport.developerSessionId, testerSessionId: planArtifacts.plan.testerSessionId, taskId: activeTaskId, requirementVersion: node.requirementVersion, round: candidate.round, candidateId: candidate.candidateId, candidateDigest: candidate.candidateDigest, candidateDigestVersion: CURRENT_CANDIDATE_DIGEST_VERSION, nodeId: node.nodeId, attemptId: attempt.attemptId, diffSha256: candidate.diffSha256, snapshotSha256: candidate.snapshotSha256, developerRunId: candidate.sourceRunId, frozenDesignId: req.sourceDesignId, frozenRequirementSummary: req.frozenRequirementSummary, verificationPlanVersion: planArtifacts.plan.verificationPlanVersion, verificationReportPath: verEv.filePath, createdAt: new Date(clock.now()).toISOString(), status: reviewStatus, verdict: reviewVerdict, deliveryEligible, failureCode: reviewFailureCode, independence, criteriaResults, protectedPathsVerifiedUntouched: verReport.protectedPathsUntouched, summary: reviewSummary, ...(suggestedCommitMsg !== undefined ? { suggestedCommitMessage: suggestedCommitMsg } : {}), isolationProof: { freshSession: reviewerSessionId !== devReport.developerSessionId && reviewerSessionId !== planArtifacts.plan.testerSessionId, readOnly: true, modifiedBusinessCode: false, reliedOnlyOnVerifiedArtifacts: true },
          };
          const reviewJson = `${JSON.stringify(reviewReport, null, 2)}\n`;
          await writeFile(path.join(dir, "report.json"), reviewJson, "utf8");
          if (disposition === "approve" && effectiveFaults.beforeReviewCommit !== undefined) {
            await effectiveFaults.beforeReviewCommit({
              taskId: activeTaskId,
              nodeId: node.nodeId,
              attemptId: attempt.attemptId,
              candidateId: candidate.candidateId,
              reviewReportPath: rel,
            });
          }
          assertNotCancelled("review completion commit");
          const settled = await settleStage({ node, attempt, startedClockMs, plannedMs, availableMs });
          if (settled.timedOut) return settled.result;
          assertNotCancelled("review completion commit");
          const isoFailedIds = isoReviewAudit !== null ? isoReviewAudit.criteriaResults.filter((r) => r.status !== "pass").map((r) => r.id) : [];
          const isoReviewMeta = disposition === "requirement_ambiguous" ? resolveIsolatedStageMeta(req) : null;
          const reviewDecisionOptions = isoReviewMeta !== null && isolatedProjectConfig !== null
            ? isolatedScenario.stageDecisionOptions({
                stage: "review",
                entryFile: isoReviewMeta.entryFile,
                baselineRef: isolatedProjectConfig.headSha,
                requirement: req,
                persistence: isoReviewMeta.persistence,
              })
            : buildV02CAmbiguityOptions({ decisionId: "待本地裁决", baseRawRequirement: req.rawRequirement });
          const reviewRecommendedOption = isoReviewMeta !== null ? "keep_current_requirement" : "url_only";
          const action = orchestrator.commitReview({
            node, attempt, elapsedMs: settled.elapsedMs, candidate, report: reviewReport, reportRelPath: rel, reportSha256: sha256(reviewJson), disposition, requestedCriteriaIds: isoReviewAudit !== null ? (isoFailedIds.length > 0 ? isoFailedIds : ["AC-4"]) : judgement ? judgement.results.filter(r => r.status !== "pass").map(r => r.id) : ["AC-3"], reviewSessionReason: isoReviewAudit !== null ? (isoReviewAudit.findings.join(" ; ") || isoReviewAudit.summary) : judgement?.summary ?? "reviewer_evidence_insufficient_set_filter_null",
            ...(disposition === "requirement_ambiguous" ? {
              decisionRequest: {
                issueKey: reviewIssueKey,
                question: "清除筛选后，旧本地存储中的 uncertain 是否还能恢复筛选？",
                description: "Reviewer 发现冻结验收单 AC-3 没有明确旧缓存恢复规则，不能由模型多数同意或人工口头批准绕过；可维持当前冻结需求继续复核，或选择升级需求版本使旧测试、审查与授权失效重跑。",
                options: reviewDecisionOptions,
                recommendedOption: reviewRecommendedOption,
              },
              beforeDecisionPauseCommit: () => options.testHooks?.beforeDecisionPauseCommit?.(stageHookInfo),
            } : {}),
            ...(reviewTelemetry !== undefined ? { telemetry: reviewTelemetry } : {}),
          });
          if (action.kind === "approved") {
            await options.testHooks?.afterStageCommitted?.(stageHookInfo);
            const taskBeforeAuthorization = store.getTask(activeTaskId);
            if (
              executionAbort.signal.aborted ||
              taskBeforeAuthorization?.status === "cancelling" ||
              taskBeforeAuthorization?.status === "cancelled"
            ) {
              return await finalizeCancellation(
                taskBeforeAuthorization?.statusReason ??
                  (executionAbort.signal.reason instanceof Error
                    ? executionAbort.signal.reason.message
                    : "Cancellation requested before final authorization."),
              );
            }
            if (isolatedProjectConfig !== null) {
              const liveCheck = await isolatedScenario.checkProject(stateDbPath, isolatedProjectConfig, executionAbort.signal);
              if (!liveCheck.ok) {
                orchestrator.markStopped(activeTaskId, "blocked", liveCheck.reason, liveCheck.failureCode);
                return await finalizeReport({ status: "blocked", deliveryEligible: false, failureCode: liveCheck.failureCode, stopReason: liveCheck.reason, orchestratorDecision: `Live isolated project check failed before delivery authorization: ${liveCheck.reason}`, writeReport: true });
              }
            }
            const auth = orchestrator.verifyCandidateAuthorization(activeTaskId, action.candidate.candidateId);
            if (auth.authorized) {
              return await finalizeReport({ status: "passed", deliveryEligible: true, failureCode: null, stopReason: "local_delivery_authorized", orchestratorDecision: auth.reason, writeReport: true });
            }
            orchestrator.markStopped(activeTaskId, "needs_inspection", `Authorization re-check rejected reviewer approval: ${auth.reason}`, auth.failureCode ?? "candidate_not_authorized");
            return await finalizeReport({ status: "blocked", deliveryEligible: false, failureCode: auth.failureCode ?? "candidate_not_authorized", stopReason: auth.reason, orchestratorDecision: `Orchestrator authorization gate blocked delivery: ${auth.reason}`, writeReport: true });
          }
          if (action.kind === "waiting_decision") {
            return await finalizeReport({ status: "waiting_decision", deliveryEligible: false, failureCode: "decision_pending", stopReason: "human_decision_required", orchestratorDecision: `Local decision ${action.decision.decisionId} created; compute released while repository mutex retained.`, writeReport: true });
          }
          if (action.kind === "stopped") {
            const current = store.getTask(activeTaskId);
            return await finalizeReport({ status: current?.status === "failed" ? "failed" : "blocked", deliveryEligible: false, failureCode: action.failureCode, stopReason: action.reason, orchestratorDecision: action.reason, writeReport: true });
          }
        }
        stagesExecuted += 1;
        await options.testHooks?.afterStageCommitted?.(stageHookInfo);
        if (options.maxStagesToExecute !== undefined && stagesExecuted >= options.maxStagesToExecute) {
          const currentTask = store.getTask(activeTaskId);
          const remainingReady = currentTask !== null && currentTask.status !== "waiting_decision"
            ? store.listNodes(activeTaskId).some((item) => item.requirementVersion === currentTask.currentRequirementVersion && item.status === "ready")
            : false;
          if (remainingReady) {
            return {
              taskId: activeTaskId, stateDbPath, evidenceDir: reportEvidenceBaseDir, paused: true, waitingForDecision: false, resumed, report: null, detail: orchestrator.getBaseOrchestrator().getTaskDetail(activeTaskId),
            };
          }
        }
      } catch (stageErr: unknown) {
        if (stageErr instanceof BudgetLedgerMismatchError || stageErr instanceof InvalidUsageRowError ||
            stageErr instanceof BudgetPolicyUnavailableError) throw stageErr;
        const safe = sanitizeThrownError(stageErr);
        if (stageErr instanceof RoleFailure && stageErr.unconfirmed) {
          unconfirmedExitOccurred = true;
          orchestrator.abortAttempt({ taskId: activeTaskId, nodeId: node.nodeId, attemptId: attempt.attemptId,
            leaseToken: attempt.leaseToken, outcome: "unconfirmed_exit", failureCode: "exit_unconfirmed",
            errorSummary: safe.message, resultSummary: safe.message, exitConfirmed: false, artifactSealed: false,
            elapsedMs: Math.max(0, clock.now() - startedClockMs) });
          return await finalizeReport({ status: "blocked", deliveryEligible: false, failureCode: "exit_unconfirmed",
            stopReason: safe.message, orchestratorDecision: "Unconfirmed CLI exit; inspection required.", writeReport: true });
        }
        if (pendingUnconfirmedVerifierReason !== null) {
          return await finalizeUnconfirmedVerifierExit({
            node,
            attempt,
            elapsedMs: Math.max(0, clock.now() - startedClockMs),
            originalReason: pendingUnconfirmedVerifierReason,
            evidenceAnomaly: `unexpected error after verifier reported exitConfirmed=false: ${safe.message}`,
          });
        }
        if (stageErr instanceof RoleFailure && stageErr.code === "cancelled") {
          return await abortStageForCancellation(node, attempt, startedClockMs, safe.message, {
            confirmedNotStarted: stageErr.preLaunch || processConfirmedNotStarted,
          });
        }
        if (stageErr instanceof V02CRunCancelled) {
          return await abortStageForCancellation(node, attempt, startedClockMs, safe.message, {
            confirmedNotStarted: processConfirmedNotStarted,
          });
        }
        const taskDuringError = store.getTask(activeTaskId);
        if (
          executionAbort.signal.aborted ||
          taskDuringError?.status === "cancelling" ||
          taskDuringError?.status === "cancelled"
        ) {
          return await abortStageForCancellation(
            node,
            attempt,
            startedClockMs,
            `Cancellation observed while handling stage error: ${safe.message}`,
            { confirmedNotStarted: processConfirmedNotStarted },
          );
        }
        const timedOut = stageErr instanceof RoleFailure && stageErr.code === "stage_timeout";
        const stageCode = timedOut && remainingBefore < policy.maxStageMs && clock.now() - startedClockMs >= remainingBefore
          ? "task_time_limit" : stageErr instanceof RoleFailure ? stageErr.code : "verifier_error";
        const liveAttempt = store.getAttempt(attempt.attemptId);
        if (liveAttempt?.status === "running") {
          const confirmedNotStarted = node.role !== "verifier" && runtime !== undefined &&
            (processConfirmedNotStarted || (stageErr instanceof RoleFailure && stageErr.preLaunch));
          const budget = await settleStage({ node, attempt, startedClockMs, availableMs, plannedMs: null, confirmedNotStarted });
          if (budget.timedOut) return budget.result;
          orchestrator.abortAttempt({ taskId: activeTaskId, nodeId: node.nodeId, attemptId: attempt.attemptId, leaseToken: attempt.leaseToken, outcome: timedOut ? "timed_out" : "failed", confirmedNotStarted, failureCode: stageCode, errorSummary: safe.message, resultSummary: safe.message, exitConfirmed: true, artifactSealed: false, elapsedMs: Math.max(0, clock.now() - startedClockMs) });
        }
        orchestrator.markStopped(activeTaskId, "failed", `Unexpected V02-C stage error: ${safe.message}`, stageCode);
        return await finalizeReport({ status: timedOut ? "timed_out" : "failed", deliveryEligible: false, failureCode: stageCode, stopReason: stageCode, orchestratorDecision: `Unexpected stage error contained; no blind retry was issued: ${safe.message}`, sanitizedError: safe.message, writeReport: true });
      }
    }
    return await finalizeReport({ status: "failed", deliveryEligible: false, failureCode: "workflow_stalled", stopReason: "stage_budget_loop_ended", orchestratorDecision: "Invocation reached max stage iterations.", writeReport: true });
  } catch (err: unknown) {
    if ((err instanceof BudgetLedgerMismatchError || err instanceof InvalidUsageRowError ||
        err instanceof BudgetPolicyUnavailableError) && taskPersisted) {
      orchestrator.markNeedsInspection(activeTaskId, err.message, "budget_ledger_mismatch");
      return await finalizeReport({
        status: "blocked", deliveryEligible: false, failureCode: "budget_ledger_mismatch",
        stopReason: err.message, orchestratorDecision: "Settlement rejected. Inspect the usage ledger before continuing.",
        writeReport: true, preserveTaskReportPointer: true,
      });
    }
    const safe = sanitizeThrownError(err);
    return await finalizeReport({ status: "failed", deliveryEligible: false, failureCode: "verifier_error", stopReason: "unexpected_runner_error", orchestratorDecision: "Unexpected V02-C runner error was contained and reported as structured failure.", sanitizedError: safe.message, writeReport: taskPersisted });
  } finally {
    clearInterval(cancelPollTimer);
    if (options.signal !== undefined) options.signal.removeEventListener("abort", onCallerAbort);
    if (workspaceLeaseToken !== null && !unconfirmedExitOccurred) {
      const cur = taskPersisted ? store.getTask(activeTaskId) : null;
      const releaseWorkspaceKey = cur?.workspaceKey ?? effectiveWorkspaceKey;
      const lease = store.getWorkspaceLease(releaseWorkspaceKey);
      if (
        ownsWorkspaceLease(lease, activeTaskId, workspaceLeaseToken) &&
        cur?.status !== "waiting_decision"
      ) {
        try {
          orchestrator.releaseWorkspaceLease(releaseWorkspaceKey, workspaceLeaseToken, activeTaskId);
        } catch {
          // Cleanup release failure is surfaced by the next recovery audit as a stale lease.
        }
      }
    }
    store.close();
  }
}
