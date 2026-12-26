import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { evaluateCrossModelIndependence } from "./crossModelIndependence.js";
import { rejectRealRepositoryPath } from "./fixture.js";
import {
  redactText,
  resolveEvidencePath,
  sanitizeThrownError,
  toRelativeEvidencePath,
} from "./redaction.js";
import { computeCandidateDigest, CURRENT_CANDIDATE_DIGEST_VERSION } from "./reviewRunner.js";
import { getDefaultEvidenceBaseDir } from "./runner.js";
import { getDefaultStateDbPath, SqliteStateStore } from "./stateStore.js";
import type {
  CandidateAuthorizationResult,
  CandidateRecord,
  ExecutionAttemptRecord,
  ExecutionNodeRecord,
  NodeType,
  RecoveryInspectionResult,
  TaskDetailSnapshot,
  TaskRecord,
  TaskStatus,
} from "./stateTypes.js";
import {
  computeFileSha256Sync,
  DEFAULT_WORKSPACE_KEY,
  TaskOrchestrator,
} from "./taskOrchestrator.js";
import type {
  StartAttemptInput,
  StartAttemptResult,
  SubmitCompletionInput,
  SubmitCompletionResult,
} from "./taskOrchestrator.js";
import { validateV02BDeveloperReportContent } from "./v02bContracts.js";
import {
  isIndependencePolicy,
  isRecord,
  isRunStatus,
  type CrossModelIndependenceReport,
  type FailureCode,
  type IndependencePolicy,
  type NumberedAcceptanceCriterion,
  type RoleParticipantSummary,
  type RunStatus,
} from "./types.js";
import {
  CANDIDATE_A_BUGGY_AC3_DELIVERY_FILTER_MJS,
  CANDIDATE_B_FIXED_DELIVERY_FILTER_MJS,
  CANDIDATE_B_STILL_BUGGY_DELIVERY_FILTER_MJS,
  cleanupDeliveryRecordsFixture,
  computeBaselineSenderSha256,
  computeDeliveryRecordsBaselineRef,
  createDeliveryRecordsFixture,
  DELIVERY_FIXTURE_ALLOWED_FILE,
  DELIVERY_FIXTURE_ALLOWED_PATHS,
  DELIVERY_FIXTURE_PROTECTED_FILE,
  DELIVERY_FIXTURE_PROTECTED_PATHS,
  validateV02BFixedRequirement,
  V02B_DEFAULT_RAW_REQUIREMENT,
  V02B_FROZEN_ACCEPTANCE_CRITERIA,
  V02B_FROZEN_REQUIREMENT_SUMMARY,
} from "./v02bFixture.js";
import {
  generateSealedIndependentTestPlan,
  runV02BProgrammaticVerification,
  type V02BMinimalFailureHandoff,
  type V02BSealedTestPlan,
  type V02BVerificationReport,
} from "./v02bVerifier.js";
import {
  applyDeliveredPatchToCleanWorkspace,
  captureWorkspaceSnapshot,
  computeWorkspaceDiff,
  computeWorkspaceSnapshotDigest,
} from "./workspaceDiff.js";

export interface V02BFaultOptions {
  readonly candidateBMode?: "fixed" | "still_buggy_ac3";
  readonly simulateZeroTestsOnRound?: 1 | 2;
  readonly simulateVerifierErrorOnRound?: 1 | 2;
  readonly reviewerFaultMode?:
    | "none"
    | "insufficient_evidence"
    | "reject_sender_touched"
    | "reuse_developer_session";
  readonly reviewerCleanReplayFault?: "cancelled" | "failed" | "unconfirmed_exit";
  readonly beforeNodeExecute?: (node: ExecutionNodeRecord) => Promise<void> | void;
  readonly afterNodeStart?: (
    node: ExecutionNodeRecord,
    attempt: ExecutionAttemptRecord,
  ) => Promise<void> | void;
}

export interface V02BRunOptions {
  readonly taskId?: string;
  readonly resumeOnly?: boolean;
  readonly evidenceBaseDir?: string;
  readonly evidenceBaseDirExplicit?: boolean;
  readonly stateDbPath?: string;
  readonly workspaceKey?: string;
  readonly workspaceKeyExplicit?: boolean;
  readonly requirement?: string;
  readonly independencePolicy?: IndependencePolicy;
  readonly independencePolicyExplicit?: boolean;
  readonly timeoutMs?: number;
  readonly timeoutMsExplicit?: boolean;
  readonly maxStagesToExecute?: number;
  readonly repoPath?: string;
  readonly signal?: AbortSignal;
  readonly faults?: V02BFaultOptions;
}

export interface V02BDesignReport {
  readonly schemaVersion: "v02b-design-report.1";
  readonly simulated: boolean;
  readonly executionMode: "mock" | "fake_cli" | "real_cli";
  readonly role: "designer";
  readonly designerSessionId: string;
  readonly designId: string;
  readonly taskId: string;
  readonly requirementVersion: number;
  readonly createdAt: string;
  readonly status: "passed";
  readonly designReadiness: "ready";
  readonly baselineRef: string;
  readonly rawRequirement: string;
  readonly requirementSummary: string;
  readonly acceptanceCriteria: readonly NumberedAcceptanceCriterion[];
  readonly allowedPaths: readonly string[];
  readonly protectedPaths: readonly string[];
  readonly isolationProof: {
    readonly readOnly: true;
    readonly modifiedBusinessCode: false;
  };
}

export interface V02BDeveloperReport {
  readonly schemaVersion: "v02b-developer-report.1";
  readonly simulated: boolean;
  readonly executionMode: "mock" | "fake_cli" | "real_cli";
  readonly role: "developer";
  readonly developerSessionId: string;
  readonly runId: string;
  readonly taskId: string;
  readonly requirementVersion: number;
  readonly round: number;
  readonly frozenDesignId: string;
  readonly baselineRef: string;
  readonly createdAt: string;
  readonly status: "passed";
  readonly exitConfirmed: true;
  readonly diffPath: string;
  readonly diffSha256: string;
  readonly snapshotSha256: string;
  readonly changedFiles: readonly string[];
  readonly unauthorizedPaths: readonly string[];
  readonly symlinkViolations: readonly string[];
  readonly receivedReworkHandoff: V02BMinimalFailureHandoff | null;
  readonly isolationProof: {
    readonly readTestSourceCode: false;
    readonly readTesterSession: false;
    readonly modifiedTestPlanOrEvidence: false;
    readonly modifiedProtectedPaths: false;
  };
}

export interface V02BReviewCriterionResult {
  readonly id: string;
  readonly status: "pass" | "fail" | "insufficient_evidence";
  readonly evidence: string;
}

export interface V02BReviewReport {
  readonly schemaVersion: "v02b-review-report.1";
  readonly simulated: boolean;
  readonly executionMode: "mock" | "fake_cli" | "real_cli";
  readonly role: "reviewer";
  readonly reviewId: string;
  readonly reviewerSessionId: string;
  readonly developerSessionId: string;
  readonly testerSessionId: string | null;
  readonly taskId: string;
  readonly requirementVersion: number;
  readonly round: number;
  readonly candidateId: string;
  readonly candidateDigest: string;
  readonly candidateDigestVersion: typeof CURRENT_CANDIDATE_DIGEST_VERSION;
  readonly nodeId: string;
  readonly attemptId: string;
  readonly diffSha256: string;
  readonly snapshotSha256: string;
  readonly developerRunId: string;
  readonly frozenDesignId: string;
  readonly frozenRequirementSummary: string;
  readonly verificationPlanVersion: string;
  readonly verificationReportPath: string;
  readonly createdAt: string;
  readonly status: "passed" | "failed" | "blocked";
  readonly verdict: "approve" | "request_changes" | "blocked";
  readonly deliveryEligible: boolean;
  readonly failureCode: FailureCode | null;
  readonly independence: CrossModelIndependenceReport;
  readonly criteriaResults: readonly V02BReviewCriterionResult[];
  readonly protectedPathsVerifiedUntouched: boolean;
  readonly summary: string;
  readonly suggestedCommitMessage?: string;
  readonly isolationProof: {
    readonly freshSession: boolean;
    readonly readOnly: true;
    readonly modifiedBusinessCode: false;
    readonly reliedOnlyOnVerifiedArtifacts: true;
  };
}

export interface V02BCandidateTrace {
  readonly candidateId: string;
  readonly round: number;
  readonly sourceRunId: string;
  readonly candidateDigest: string;
  readonly diffPath: string;
  readonly developerReportPath: string;
  readonly verificationReportPath: string | null;
  readonly reviewReportPath: string | null;
  readonly status: CandidateRecord["status"];
  readonly verificationPassed: boolean | null;
  readonly verificationTestsSummary: string | null;
  readonly failedCriteria: readonly string[];
  readonly authorization: CandidateAuthorizationResult;
  readonly diagnostics?: readonly string[];
}

export interface V02BFourRoleReport {
  readonly schemaVersion: "v02b-four-role-report.1";
  readonly collabId: string;
  readonly taskId: string;
  readonly workflowMode: "four_role_v02b";
  readonly simulated: true;
  readonly executionMode: "mock";
  readonly verifierIsAgent: false;
  readonly stateDbPath: string;
  readonly evidenceDir: string;
  readonly status: RunStatus;
  readonly taskStatus: TaskStatus;
  readonly deliveryEligible: boolean;
  readonly failureCode: FailureCode | null;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  readonly requestedIndependencePolicy: IndependencePolicy;
  readonly independence: CrossModelIndependenceReport | null;
  readonly requirementVersion: number;
  readonly baselineRef: string;
  readonly designReportPath: string | null;
  readonly testPlanPath: string | null;
  readonly verificationPlanVersion: string | null;
  readonly candidates: readonly V02BCandidateTrace[];
  readonly reworkHandoff: V02BMinimalFailureHandoff | null;
  readonly finalCandidateId: string | null;
  readonly finalAuthorization: CandidateAuthorizationResult | null;
  readonly criteriaResults: readonly V02BReviewCriterionResult[];
  readonly orchestratorDecision: string;
  readonly sanitizedError: string | null;
  readonly reportPath: string;
}

export interface V02BRunResult {
  readonly taskId: string;
  readonly stateDbPath: string;
  readonly evidenceDir: string;
  readonly paused: boolean;
  readonly resumed: boolean;
  readonly report: V02BFourRoleReport | null;
  readonly detail: TaskDetailSnapshot | null;
  readonly recovery: RecoveryInspectionResult | null;
}

const NODE_TYPE_PRIORITY: Readonly<Record<NodeType, number>> = {
  design: 0,
  test_plan: 1,
  develop: 2,
  verify: 3,
  review: 4,
};

function makeId(prefix: string): string {
  const now = new Date();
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

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function buildMockParticipantSummary(
  role: "designer" | "developer" | "tester" | "reviewer",
  sessionId: string,
): RoleParticipantSummary {
  return {
    role,
    runId: sessionId,
    adapterName: "mock",
    cliVersion: null,
    executionMode: "mock",
    isAi: false,
    connectionName: `offline-mock-${role}`,
    connectionProvider: "mock",
    authType: "none",
    billingMode: "not_applicable",
    canonicalModelFamily: null,
    model: {
      requestedModel: "mock-deterministic",
      expectedModelFamily: null,
      returnedModel: null,
      verifiedUpstreamModel: null,
      verificationStatus: "simulated_unverified",
      verificationReason: "Offline deterministic mock double; no real model invoked.",
    },
    usage: {
      cliLaunchCount: 0,
      conversationTurns: 1,
      apiRequestCount: null,
      inputTokens: null,
      outputTokens: null,
      cacheReadInputTokens: null,
      cacheCreationInputTokens: null,
      totalTokens: null,
      source: "not_applicable",
    },
    cost: {
      totalUsd: null,
      currency: "USD",
      source: "not_applicable",
      costBasis: "unknown",
      billingMode: "not_applicable",
      cliReportedUsd: null,
      budgetCapUsd: null,
      hardCapEnforced: false,
    },
    durationMs: 0,
  };
}

export function buildV02BConfigSnapshot(params: {
  readonly workspaceKey: string;
  readonly evidenceDir: string;
  readonly independencePolicy: IndependencePolicy;
  readonly timeoutMs: number;
  readonly baselineRef: string;
}): Readonly<Record<string, unknown>> {
  const makeMockRoleSnap = (role: "designer" | "tester" | "developer" | "reviewer") => ({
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
    timeoutMs: params.timeoutMs,
    allowRealExecution: false,
    allowSendRepoContent: false,
  });
  return {
    workflowMode: "four_role_v02b",
    fixtureKind: "fictional_delivery_records",
    simulated: true,
    workspaceKey: params.workspaceKey,
    evidenceDir: path.resolve(params.evidenceDir),
    baselineRef: params.baselineRef,
    independencePolicy: params.independencePolicy,
    timeoutMs: params.timeoutMs,
    maxReworkRounds: 1,
    roles: {
      designer: makeMockRoleSnap("designer"),
      tester: makeMockRoleSnap("tester"),
      developer: makeMockRoleSnap("developer"),
      reviewer: makeMockRoleSnap("reviewer"),
    },
  };
}

function validateV02BResumedConfig(
  existingTask: TaskRecord,
  persistedRawReq: string | null,
  options: V02BRunOptions,
  evidenceBaseDir: string,
): {
  readonly ok: boolean;
  readonly effectiveIndependencePolicy: IndependencePolicy;
  readonly effectiveWorkspaceKey: string;
  readonly effectiveTimeoutMs: number;
  readonly effectiveRequirement: string;
  readonly failureCode?: FailureCode;
  readonly reason?: string;
} {
  const snap = existingTask.configSnapshot;
  const persistedPolicy = isIndependencePolicy(snap["independencePolicy"])
    ? snap["independencePolicy"]
    : "independent_session";
  const persistedTimeoutMs =
    typeof snap["timeoutMs"] === "number" && Number.isFinite(snap["timeoutMs"]) && snap["timeoutMs"] > 0
      ? snap["timeoutMs"]
      : 15_000;
  const effectiveReq = persistedRawReq ?? options.requirement ?? V02B_DEFAULT_RAW_REQUIREMENT;

  const fail = (failureCode: FailureCode, reason: string) => ({
    ok: false,
    effectiveIndependencePolicy: persistedPolicy,
    effectiveWorkspaceKey: existingTask.workspaceKey,
    effectiveTimeoutMs: persistedTimeoutMs,
    effectiveRequirement: effectiveReq,
    failureCode,
    reason,
  });

  if (existingTask.workflowMode !== "four_role_v02b") {
    return fail(
      "preflight_failed",
      `Task ${existingTask.taskId} has workflowMode="${existingTask.workflowMode}", expected "four_role_v02b".`,
    );
  }
  const fixedRequirementCheck = validateV02BFixedRequirement(effectiveReq);
  if (!fixedRequirementCheck.ok) {
    return fail("preflight_failed", fixedRequirementCheck.reason);
  }
  const shouldCheckEvidenceDir =
    options.evidenceBaseDirExplicit === true ||
    (options.evidenceBaseDirExplicit === undefined && options.evidenceBaseDir !== undefined);
  if (
    shouldCheckEvidenceDir &&
    path.resolve(existingTask.evidenceDir) !== path.resolve(evidenceBaseDir)
  ) {
    return fail(
      "preflight_failed",
      `Resume evidenceDir (${path.resolve(evidenceBaseDir)}) conflicts with persisted task evidenceDir (${path.resolve(existingTask.evidenceDir)}).`,
    );
  }
  if (
    options.workspaceKey !== undefined &&
    (options.workspaceKeyExplicit === true || options.workspaceKey !== DEFAULT_WORKSPACE_KEY) &&
    options.workspaceKey !== existingTask.workspaceKey
  ) {
    return fail(
      "preflight_failed",
      `Resume workspaceKey (${options.workspaceKey}) conflicts with persisted task workspaceKey (${existingTask.workspaceKey}).`,
    );
  }
  if (
    options.independencePolicy !== undefined &&
    options.independencePolicyExplicit === true &&
    options.independencePolicy !== persistedPolicy
  ) {
    return fail(
      "preflight_failed",
      `Resume independencePolicy (${options.independencePolicy}) conflicts with persisted task independencePolicy (${persistedPolicy}).`,
    );
  }
  if (
    options.timeoutMs !== undefined &&
    (options.timeoutMsExplicit === true || options.timeoutMsExplicit === undefined) &&
    options.timeoutMs !== persistedTimeoutMs
  ) {
    return fail(
      "preflight_failed",
      `Resume timeoutMs (${String(options.timeoutMs)}) conflicts with persisted task timeoutMs (${String(persistedTimeoutMs)}).`,
    );
  }
  if (
    options.requirement !== undefined &&
    persistedRawReq !== null &&
    options.requirement.trim() !== persistedRawReq.trim()
  ) {
    return fail(
      "preflight_failed",
      `Resume requirement conflicts with persisted task requirement for ${existingTask.taskId}.`,
    );
  }
  return {
    ok: true,
    effectiveIndependencePolicy: persistedPolicy,
    effectiveWorkspaceKey: existingTask.workspaceKey,
    effectiveTimeoutMs: persistedTimeoutMs,
    effectiveRequirement: effectiveReq,
  };
}

function pickNextReadyNode(
  nodes: readonly ExecutionNodeRecord[],
  requirementVersion: number,
): ExecutionNodeRecord | undefined {
  const ready = nodes.filter(
    (n) => n.requirementVersion === requirementVersion && n.status === "ready",
  );
  ready.sort((a, b) => {
    if (a.round !== b.round) {
      return a.round - b.round;
    }
    const pa = NODE_TYPE_PRIORITY[a.nodeType] ?? 99;
    const pb = NODE_TYPE_PRIORITY[b.nodeType] ?? 99;
    if (pa !== pb) {
      return pa - pb;
    }
    return a.createdAt.localeCompare(b.createdAt);
  });
  return ready[0];
}

type EvidenceJsonReadResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly reason: string };

async function readJsonFromEvidence(
  evidenceBaseDir: string,
  relPath: string,
): Promise<EvidenceJsonReadResult> {
  try {
    const absPath = resolveEvidencePath(evidenceBaseDir, relPath);
    const raw = await readFile(absPath, "utf8");
    try {
      return { ok: true, value: JSON.parse(raw) };
    } catch {
      return { ok: false, reason: `JSON parse failed for ${relPath}` };
    }
  } catch (err: unknown) {
    return { ok: false, reason: sanitizeThrownError(err).message };
  }
}

function isVerificationReportTraceShape(value: unknown): value is V02BVerificationReport {
  if (!isRecord(value)) return false;
  const cases = value["cases"];
  return (
    typeof value["passed"] === "boolean" &&
    typeof value["passedTests"] === "number" &&
    Number.isInteger(value["passedTests"]) &&
    value["passedTests"] >= 0 &&
    typeof value["totalTests"] === "number" &&
    Number.isInteger(value["totalTests"]) &&
    value["totalTests"] >= 0 &&
    isRunStatus(value["status"]) &&
    Array.isArray(cases) &&
    cases.every(
      (item) =>
        isRecord(item) &&
        typeof item["criterionId"] === "string" &&
        typeof item["passed"] === "boolean",
    )
  );
}

function isReviewReportTraceShape(value: unknown): value is V02BReviewReport {
  if (!isRecord(value)) return false;
  const independence = value["independence"];
  const criteria = value["criteriaResults"];
  return (
    typeof value["candidateId"] === "string" &&
    typeof value["round"] === "number" &&
    Number.isInteger(value["round"]) &&
    isRecord(independence) &&
    typeof independence["passed"] === "boolean" &&
    Array.isArray(criteria) &&
    criteria.every(
      (item) =>
        isRecord(item) &&
        typeof item["id"] === "string" &&
        (item["status"] === "pass" ||
          item["status"] === "fail" ||
          item["status"] === "insufficient_evidence") &&
        typeof item["evidence"] === "string",
    )
  );
}

function isDeveloperReportEnvelope(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const handoff = value["receivedReworkHandoff"];
  return (
    value["schemaVersion"] === "v02b-developer-report.1" &&
    typeof value["developerSessionId"] === "string" &&
    (handoff === null || isRecord(handoff))
  );
}

async function readRequiredJsonFromEvidence<T>(
  evidenceBaseDir: string,
  relPath: string,
): Promise<T> {
  const absPath = resolveEvidencePath(evidenceBaseDir, relPath);
  const raw = await readFile(absPath, "utf8");
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new Error(`Required V02-B JSON evidence is malformed: ${relPath}`);
  }
}

async function buildCandidateTraces(
  orchestrator: TaskOrchestrator,
  store: SqliteStateStore,
  taskId: string,
  evidenceBaseDir: string,
): Promise<{
  readonly traces: readonly V02BCandidateTrace[];
  readonly latestReworkHandoff: V02BMinimalFailureHandoff | null;
  readonly latestReviewReport: V02BReviewReport | null;
}> {
  const candidates = store.listCandidates(taskId);
  const evidences = store.listEvidences(taskId);
  const nodes = store.listNodes(taskId);
  const traces: V02BCandidateTrace[] = [];
  let latestReworkHandoff: V02BMinimalFailureHandoff | null = null;
  let latestReviewReport: V02BReviewReport | null = null;

  for (const cand of candidates) {
    const verifyNode = nodes.find(
      (node) =>
        node.nodeType === "verify" &&
        node.status === "completed" &&
        node.requirementVersion === cand.requirementVersion &&
        node.candidateId === cand.candidateId &&
        node.candidateDigest === cand.candidateDigest &&
        node.round === cand.round,
    );
    const verifyAttempt = verifyNode !== undefined
      ? store
          .listAttemptsForNode(verifyNode.nodeId)
          .find(
            (attempt) =>
              attempt.attemptNo === verifyNode.latestAttemptNo &&
              attempt.status === "completed" &&
              attempt.artifactSealed === true &&
              attempt.exitConfirmed === true,
          )
      : undefined;
    const verEv = verifyNode !== undefined && verifyAttempt !== undefined
      ? evidences.find(
          (e) =>
            e.valid &&
            e.evidenceType === "verification_report" &&
            e.nodeId === verifyNode.nodeId &&
            e.attemptId === verifyAttempt.attemptId &&
            e.candidateId === cand.candidateId &&
            e.candidateDigest === cand.candidateDigest &&
            e.requirementVersion === cand.requirementVersion,
        )
      : undefined;
    const reviewNode = nodes.find(
      (node) =>
        node.nodeType === "review" &&
        node.requirementVersion === cand.requirementVersion &&
        node.candidateId === cand.candidateId &&
        node.candidateDigest === cand.candidateDigest &&
        node.round === cand.round &&
        (node.status === "completed" || node.status === "blocked" || node.status === "failed"),
    );
    const reviewAttempt = reviewNode !== undefined
      ? store
          .listAttemptsForNode(reviewNode.nodeId)
          .find(
            (attempt) =>
              attempt.attemptNo === reviewNode.latestAttemptNo &&
              (attempt.status === "completed" || attempt.status === "blocked" || attempt.status === "failed") &&
              attempt.artifactSealed === true,
          )
      : undefined;
    const revEv = reviewNode !== undefined && reviewAttempt !== undefined
      ? evidences.find(
          (e) =>
            e.valid &&
            e.evidenceType === "review_report" &&
            e.nodeId === reviewNode.nodeId &&
            e.attemptId === reviewAttempt.attemptId &&
            e.candidateId === cand.candidateId &&
            e.candidateDigest === cand.candidateDigest &&
            e.requirementVersion === cand.requirementVersion,
        )
      : undefined;

    const diagnostics: string[] = [];
    let verReport: V02BVerificationReport | null = null;
    if (verEv !== undefined) {
      const read = await readJsonFromEvidence(evidenceBaseDir, verEv.filePath);
      if (!read.ok) {
        diagnostics.push(`verification_report ${verEv.filePath} could not be read: ${read.reason}`);
      } else if (!isVerificationReportTraceShape(read.value)) {
        diagnostics.push(
          `verification_report ${verEv.filePath} failed runtime shape validation (expected boolean passed, integer totals, run status, and cases[].criterionId/passed).`,
        );
      } else {
        verReport = read.value;
      }
    }
    let revReport: V02BReviewReport | null = null;
    if (revEv !== undefined) {
      const read = await readJsonFromEvidence(evidenceBaseDir, revEv.filePath);
      if (!read.ok) {
        diagnostics.push(`review_report ${revEv.filePath} could not be read: ${read.reason}`);
      } else if (!isReviewReportTraceShape(read.value)) {
        diagnostics.push(
          `review_report ${revEv.filePath} failed runtime shape validation (expected independence.passed and complete criteriaResults).`,
        );
      } else {
        revReport = read.value;
      }
    }
    const devRead = await readJsonFromEvidence(evidenceBaseDir, cand.reportPath);
    if (!devRead.ok) {
      diagnostics.push(`developer_report ${cand.reportPath} could not be read: ${devRead.reason}`);
    } else if (!isDeveloperReportEnvelope(devRead.value)) {
      diagnostics.push(
        `developer_report ${cand.reportPath} failed runtime shape validation (expected v02b-developer-report.1 and receivedReworkHandoff).`,
      );
    } else {
      try {
        let expectedReworkHandoff: V02BMinimalFailureHandoff | null = null;
        let canonicalHandoffResolved = true;
        if (cand.round > 1) {
          const developNode = store.getNode(cand.nodeId);
          const reworkRes = developNode !== null
            ? orchestrator.resolveV02BReworkHandoff(taskId, developNode)
            : ({ ok: false, failureCode: "candidate_evidence_mismatch", reason: `Develop node not found for candidate ${cand.candidateId}.` } as const);
          if (!reworkRes.ok) {
            canonicalHandoffResolved = false;
            diagnostics.push(
              `developer_report ${cand.reportPath} canonical rework handoff could not be resolved: ${reworkRes.reason}`,
            );
          } else {
            expectedReworkHandoff = reworkRes.handoff;
          }
        }
        const task = store.getTask(taskId);
        const req = store.getRequirementVersion(taskId, cand.requirementVersion);
        if (canonicalHandoffResolved) {
          if (task === null || req === null || req.sourceDesignId === null) {
            diagnostics.push(
              `developer_report ${cand.reportPath} cannot be fully validated without persisted task requirement/design bindings.`,
            );
          } else {
            const devCheck = validateV02BDeveloperReportContent(devRead.value, {
              taskId,
              requirementVersion: cand.requirementVersion,
              round: cand.round,
              baselineRef: task.baselineRef,
              frozenDesignId: req.sourceDesignId,
              sourceRunId: cand.sourceRunId,
              diffPath: cand.diffPath,
              diffSha256: cand.diffSha256,
              snapshotSha256: cand.snapshotSha256,
              changedFiles: cand.changedFiles,
              expectedReworkHandoff,
            });
            if (!devCheck.ok) {
              diagnostics.push(
                `developer_report ${cand.reportPath} failed full validation: ${devCheck.reason}`,
              );
            } else if (
              devCheck.receivedReworkHandoff !== undefined &&
              devCheck.receivedReworkHandoff !== null
            ) {
              latestReworkHandoff = devCheck.receivedReworkHandoff;
            }
          }
        }
      } catch (err: unknown) {
        diagnostics.push(
          `developer_report ${cand.reportPath} validation failed: ${sanitizeThrownError(err).message}`,
        );
      }
    }
    if (revReport !== null) {
      latestReviewReport = revReport;
    }

    const authorization = orchestrator.verifyCandidateAuthorization(taskId, cand.candidateId, {
      requireVerificationAndReview: true,
    });
    const failedCriteria =
      verReport !== null
        ? [...new Set(verReport.cases.filter((c) => !c.passed).map((c) => c.criterionId))]
        : [];
    traces.push({
      candidateId: cand.candidateId,
      round: cand.round,
      sourceRunId: cand.sourceRunId,
      candidateDigest: cand.candidateDigest,
      diffPath: cand.diffPath,
      developerReportPath: cand.reportPath,
      verificationReportPath: verEv?.filePath ?? null,
      reviewReportPath: revEv?.filePath ?? null,
      status: cand.status,
      verificationPassed: verReport?.passed ?? null,
      verificationTestsSummary:
        verReport !== null
          ? `${String(verReport.passedTests)}/${String(verReport.totalTests)} passed (status=${verReport.status})`
          : null,
      failedCriteria,
      authorization,
      ...(diagnostics.length > 0 ? { diagnostics } : {}),
    });
  }

  return { traces, latestReworkHandoff, latestReviewReport };
}

export async function runV02BFourRoleTask(options: V02BRunOptions = {}): Promise<V02BRunResult> {
  return runV02BFourRoleTaskInternal(options);
}

export async function resumeV02BFourRoleTask(
  options: V02BRunOptions & { readonly taskId: string },
): Promise<V02BRunResult> {
  return runV02BFourRoleTaskInternal({ ...options, resumeOnly: true });
}

async function runV02BFourRoleTaskInternal(options: V02BRunOptions): Promise<V02BRunResult> {
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const collabId = makeId("v02b");
  const evidenceBaseDir = path.resolve(options.evidenceBaseDir ?? getDefaultEvidenceBaseDir());
  const stateDbPath = path.resolve(options.stateDbPath ?? getDefaultStateDbPath(evidenceBaseDir));

  // Strict resumeOnly gate BEFORE creating any DB, directory, task, or report.
  if (options.resumeOnly === true) {
    const requestedTaskId = options.taskId?.trim() ?? "";
    if (requestedTaskId.length === 0) {
      throw new Error("Task resume requires a non-empty taskId.");
    }
    if (!existsSync(stateDbPath)) {
      throw new Error(
        `Task not found: ${requestedTaskId} (state DB does not exist at ${stateDbPath}).`,
      );
    }
    const probeStore = new SqliteStateStore({ dbPath: stateDbPath });
    try {
      if (probeStore.getTask(requestedTaskId) === null) {
        throw new Error(`Task not found: ${requestedTaskId}`);
      }
    } finally {
      probeStore.close();
    }
  }

  let effectiveWorkspaceKey = options.workspaceKey ?? DEFAULT_WORKSPACE_KEY;
  let effectiveIndependencePolicy: IndependencePolicy =
    options.independencePolicy ?? "independent_session";
  let effectiveTimeoutMs = options.timeoutMs ?? 15_000;
  let effectiveRequirement = options.requirement ?? V02B_DEFAULT_RAW_REQUIREMENT;
  let reportEvidenceBaseDir = evidenceBaseDir;
  const baselineRef = computeDeliveryRecordsBaselineRef();

  if (options.resumeOnly !== true) {
    await mkdir(evidenceBaseDir, { recursive: true });
  }

  const store = new SqliteStateStore({ dbPath: stateDbPath });
  let orchestrator = new TaskOrchestrator(store, evidenceBaseDir);

  let activeTaskId = options.taskId ?? `task-v02b-${collabId.slice("v02b-".length)}`;
  let workspaceLeaseToken: string | null = null;
  let unconfirmedExitOccurred = false;
  let resumed = false;
  let paused = false;
  let recoveryResult: RecoveryInspectionResult | null = null;
  let taskPersisted = false;
  let stagesExecuted = 0;
  let trackedAttempt: {
    readonly node: ExecutionNodeRecord;
    readonly attempt: ExecutionAttemptRecord;
  } | null = null;
  let closeTrackedAttemptFn: ((reason: string) => boolean) | null = null;

  // Cross-process cancellation support linked to caller AbortSignal + SQLite polling
  const executionAbortController = new AbortController();
  const onCallerAbort = (): void => {
    if (!executionAbortController.signal.aborted) {
      executionAbortController.abort(options.signal?.reason ?? new Error("Cancelled by caller signal."));
    }
  };
  if (options.signal?.aborted) {
    onCallerAbort();
  } else if (options.signal !== undefined) {
    options.signal.addEventListener("abort", onCallerAbort, { once: true });
  }
  const cancelPollTimer = setInterval(() => {
    if (!taskPersisted || executionAbortController.signal.aborted) {
      return;
    }
    try {
      const latest = store.getTask(activeTaskId);
      if (latest !== null && (latest.status === "cancelling" || latest.status === "cancelled")) {
        executionAbortController.abort(
          new Error(latest.statusReason ?? "Task cancellation requested via state store."),
        );
      }
    } catch {
      // Ignore transient SQLite contention during cancel poll
    }
  }, 50);
  cancelPollTimer.unref();

  const finalizeReport = async (
    status: RunStatus,
    deliveryEligible: boolean,
    failureCode: FailureCode | null,
    orchestratorDecision: string,
    sanitizedError: string | null,
    finalizeOpts?: { readonly skipTaskCollabIdUpdate?: boolean },
  ): Promise<V02BRunResult> => {
    const finishedAt = new Date().toISOString();
    const durationMs = Math.max(0, Date.now() - startedAtMs);
    const taskSnap = taskPersisted ? store.getTask(activeTaskId) : null;
    const evidences = taskPersisted ? store.listEvidences(activeTaskId) : [];
    const designEv = evidences
      .filter((e) => e.evidenceType === "design_report" && e.nodeId !== null && e.attemptId !== null)
      .at(-1);
    const testPlanEv = evidences
      .filter((e) => e.evidenceType === "test_plan" && e.nodeId !== null && e.attemptId !== null)
      .at(-1);
    const { traces, latestReworkHandoff, latestReviewReport } = taskPersisted
      ? await buildCandidateTraces(orchestrator, store, activeTaskId, reportEvidenceBaseDir)
      : { traces: [], latestReworkHandoff: null, latestReviewReport: null };

    const finalTrace = traces.at(-1) ?? null;
    const reportRelPath = toRelativeEvidencePath(collabId, "report.json");
    const report: V02BFourRoleReport = {
      schemaVersion: "v02b-four-role-report.1",
      collabId,
      taskId: activeTaskId,
      workflowMode: "four_role_v02b",
      simulated: true,
      executionMode: "mock",
      verifierIsAgent: false,
      stateDbPath,
      evidenceDir: reportEvidenceBaseDir,
      status,
      taskStatus: taskSnap?.status ?? "failed",
      deliveryEligible,
      failureCode,
      startedAt,
      finishedAt,
      durationMs,
      requestedIndependencePolicy: effectiveIndependencePolicy,
      independence: latestReviewReport?.independence ?? null,
      requirementVersion: taskSnap?.currentRequirementVersion ?? 1,
      baselineRef: taskSnap?.baselineRef ?? baselineRef,
      designReportPath: designEv?.filePath ?? null,
      testPlanPath: testPlanEv?.filePath ?? null,
      verificationPlanVersion: testPlanEv?.verificationPlanVersion ?? null,
      candidates: traces,
      reworkHandoff: latestReworkHandoff,
      finalCandidateId: finalTrace?.candidateId ?? null,
      finalAuthorization: finalTrace?.authorization ?? null,
      criteriaResults: latestReviewReport?.criteriaResults ?? [],
      orchestratorDecision: redactText(orchestratorDecision),
      sanitizedError: sanitizedError === null ? null : redactText(sanitizedError),
      reportPath: reportRelPath,
    };

    const collabDirAbs = path.join(reportEvidenceBaseDir, collabId);
    await mkdir(collabDirAbs, { recursive: true });
    const reportText = `${JSON.stringify(report, null, 2)}\n`;
    await writeFile(path.join(collabDirAbs, "report.json"), reportText, "utf8");

    const existingTaskCollabId = taskSnap?.collabId ?? null;
    const preserveExistingPointer =
      resumed && status !== "passed" && existingTaskCollabId !== null;
    if (
      taskPersisted &&
      finalizeOpts?.skipTaskCollabIdUpdate !== true &&
      !preserveExistingPointer
    ) {
      const sha = computeFileSha256Sync(path.join(collabDirAbs, "report.json"));
      if (sha !== null) {
        try {
          orchestrator.recordTaskEvidence(activeTaskId, {
            evidenceType: "collab_report",
            filePath: reportRelPath,
            contentSha256: sha,
            summary: {
              collabId,
              workflowMode: "four_role_v02b",
              simulated: true,
              status,
              deliveryEligible,
              failureCode,
            },
          });
        } catch {
          // Non-fatal
        }
      }
      try {
        orchestrator.setTaskCollabId(activeTaskId, collabId);
      } catch {
        // Non-fatal
      }
    }

    const detail = taskPersisted ? orchestrator.getTaskDetail(activeTaskId) : null;
    return {
      taskId: activeTaskId,
      stateDbPath,
      evidenceDir: reportEvidenceBaseDir,
      paused,
      resumed,
      report,
      detail,
      recovery: recoveryResult,
    };
  };

  try {
    const fixedRequirementCheck = validateV02BFixedRequirement(effectiveRequirement);
    if (!fixedRequirementCheck.ok && options.resumeOnly !== true) {
      return await finalizeReport(
        "blocked",
        false,
        "preflight_failed",
        `Blocked: ${fixedRequirementCheck.reason}`,
        fixedRequirementCheck.reason,
        { skipTaskCollabIdUpdate: true },
      );
    }
    const existingTask = options.taskId !== undefined ? store.getTask(options.taskId) : null;
    if (options.resumeOnly === true && existingTask === null) {
      throw new Error(`Task not found: ${options.taskId ?? ""}`);
    }

    if (existingTask !== null) {
      resumed = true;
      activeTaskId = existingTask.taskId;
      taskPersisted = true;
      reportEvidenceBaseDir = path.resolve(existingTask.evidenceDir);
      orchestrator = new TaskOrchestrator(store, reportEvidenceBaseDir);

      const persistedReq = store.getRequirementVersion(
        activeTaskId,
        existingTask.currentRequirementVersion,
      );
      const cfgCheck = validateV02BResumedConfig(
        existingTask,
        persistedReq?.rawRequirement ?? null,
        options,
        evidenceBaseDir,
      );
      effectiveIndependencePolicy = cfgCheck.effectiveIndependencePolicy;
      effectiveWorkspaceKey = cfgCheck.effectiveWorkspaceKey;
      effectiveTimeoutMs = cfgCheck.effectiveTimeoutMs;
      effectiveRequirement = cfgCheck.effectiveRequirement;

      if (!cfgCheck.ok) {
        const msg = cfgCheck.reason ?? "Persisted V02-B task configuration mismatch on resume.";
        return await finalizeReport(
          "blocked",
          false,
          cfgCheck.failureCode ?? "preflight_failed",
          `Blocked: ${msg}`,
          msg,
          { skipTaskCollabIdUpdate: true },
        );
      }
      await mkdir(reportEvidenceBaseDir, { recursive: true });
    } else {
      // Reject real repository path BEFORE creating task/state.
      try {
        rejectRealRepositoryPath(options.repoPath);
      } catch (repoErr: unknown) {
        const msg = sanitizeThrownError(repoErr).message;
        return await finalizeReport(
          "blocked",
          false,
          "real_repo_rejected",
          "Blocked: real repository paths are not allowed in V02-B offline mode.",
          msg,
          { skipTaskCollabIdUpdate: true },
        );
      }
      const configSnapshot = buildV02BConfigSnapshot({
        workspaceKey: effectiveWorkspaceKey,
        evidenceDir: evidenceBaseDir,
        independencePolicy: effectiveIndependencePolicy,
        timeoutMs: effectiveTimeoutMs,
        baselineRef,
      });
      const created = orchestrator.createTask({
        taskId: activeTaskId,
        collabId: null,
        workflowMode: "four_role_v02b",
        workspaceKey: effectiveWorkspaceKey,
        baselineRef,
        rawRequirement: effectiveRequirement,
        configSnapshot,
        evidenceDir: evidenceBaseDir,
      });
      activeTaskId = created.task.taskId;
      taskPersisted = true;
    }

    // Reject real repository path on resume without polluting task status
    try {
      rejectRealRepositoryPath(options.repoPath);
    } catch (repoErr: unknown) {
      const msg = sanitizeThrownError(repoErr).message;
      return await finalizeReport(
        "blocked",
        false,
        "real_repo_rejected",
        "Blocked: real repository paths are not allowed in V02-B offline mode.",
        msg,
        ...(resumed ? [{ skipTaskCollabIdUpdate: true }] : []),
      );
    }

    if (resumed) {
      recoveryResult = await orchestrator.inspectTaskRecovery(activeTaskId);
      if (!recoveryResult.canResume) {
        const hasEvidenceFailure = recoveryResult.failureCodes.some(
          (code) =>
            code === "evidence_missing" ||
            code === "evidence_digest_mismatch" ||
            code === "candidate_evidence_mismatch",
        );
        const mappedStatus: RunStatus =
          recoveryResult.verdict === "cancelled"
            ? "cancelled"
            : hasEvidenceFailure
              ? "failed"
              : "blocked";
        const mappedCode: FailureCode =
          recoveryResult.verdict === "cancelled"
            ? "cancelled"
            : recoveryResult.verdict === "blocked_active_writer"
              ? "writer_busy"
              : recoveryResult.verdict === "already_terminal"
                ? "preflight_failed"
                : hasEvidenceFailure
                  ? "candidate_evidence_mismatch"
                  : "writer_blocked_unconfirmed_exit";
        return await finalizeReport(
          mappedStatus,
          false,
          mappedCode,
          `Resume blocked (${recoveryResult.verdict}): ${recoveryResult.summary}`,
          recoveryResult.summary,
          { skipTaskCollabIdUpdate: true },
        );
      }
    }

    // Acquire single-writer workspace lease before launching any role.
    const leaseRes = orchestrator.acquireWorkspaceLease({
      workspaceKey: effectiveWorkspaceKey,
      taskId: activeTaskId,
      reason: `Task ${activeTaskId} (${collabId}) holds single-writer V02-B orchestration lease.`,
    });
    if (!leaseRes.acquired) {
      const failCode: FailureCode =
        leaseRes.failureCode === "writer_lease_busy"
          ? "writer_busy"
          : "writer_blocked_unconfirmed_exit";
      return await finalizeReport(
        "blocked",
        false,
        failCode,
        `Blocked: ${leaseRes.reason}`,
        leaseRes.reason,
        ...(resumed ? [{ skipTaskCollabIdUpdate: true }] : []),
      );
    }
    workspaceLeaseToken = leaseRes.lease.leaseToken;

    const closeTrackedAttempt = (reason: string): boolean => {
      if (trackedAttempt === null) return true;
      const tracked = trackedAttempt;
      const currentTask = store.getTask(activeTaskId);
      const cancelRequested =
        executionAbortController.signal.aborted ||
        currentTask?.status === "cancelling" ||
        currentTask?.status === "cancelled";
      try {
        const closed = orchestrator.submitAttemptCompletion({
          eventId: `evt-close-${tracked.attempt.attemptId}`,
          taskId: activeTaskId,
          requirementVersion: tracked.attempt.requirementVersion,
          nodeId: tracked.node.nodeId,
          round: tracked.attempt.round,
          attemptId: tracked.attempt.attemptId,
          attemptNo: tracked.attempt.attemptNo,
          leaseToken: tracked.attempt.leaseToken,
          ...(workspaceLeaseToken !== null ? { workspaceLeaseToken } : {}),
          outcome: cancelRequested ? "cancelled" : "failed",
          failureCode: cancelRequested ? "cancelled" : "verifier_error",
          errorSummary: reason,
          artifactSealed: false,
          telemetry: { exitConfirmed: true, artifactRefs: {} },
        });
        if (closed.accepted || store.getAttempt(tracked.attempt.attemptId)?.status !== "running") {
          trackedAttempt = null;
          return true;
        }
      } catch {
        // Fall through to an explicit inspection state below.
      }
      unconfirmedExitOccurred = true;
      try {
        const now = new Date().toISOString();
        store.forceMarkWorkspaceLeaseBlocked(
          effectiveWorkspaceKey,
          `Attempt ${tracked.attempt.attemptId} could not be cleanly closed after exception: ${reason}`,
        );
        store.updateAttempt({
          attemptId: tracked.attempt.attemptId,
          status: "unknown_outcome",
          leaseStatus: "unconfirmed_exit",
          exitConfirmed: false,
          artifactSealed: false,
          failureCode: "unknown_process_state",
          errorSummary: reason,
          finishedAt: now,
        });
        const latestNode = store.getNode(tracked.node.nodeId);
        if (latestNode !== null) {
          store.updateNode({
            nodeId: latestNode.nodeId,
            status: "needs_inspection",
            activeAttemptId: null,
            failureCode: "unknown_process_state",
            resultSummary: reason,
            updatedAt: now,
          });
        }
        const latestTask = store.getTask(activeTaskId);
        if (latestTask !== null && latestTask.status !== "needs_inspection") {
          orchestrator.transitionTaskStatus({
            taskId: activeTaskId,
            targetStatus: "needs_inspection",
            reason,
            failureCode: "unknown_process_state",
          });
        }
        trackedAttempt = null;
      } catch {
        // Keep the lease blocked and tracked attempt intact for manual inspection.
      }
      return false;
    };
    closeTrackedAttemptFn = closeTrackedAttempt;

    const startTrackedAttempt = async (input: StartAttemptInput): Promise<StartAttemptResult> => {
      const started = orchestrator.startNodeAttempt(input);
      if (started.started) {
        trackedAttempt = { node: started.node, attempt: started.attempt };
        if (options.faults?.afterNodeStart !== undefined) {
          await options.faults.afterNodeStart(started.node, started.attempt);
        }
      }
      return started;
    };

    const submitTrackedCompletion = (input: SubmitCompletionInput): SubmitCompletionResult => {
      const result = orchestrator.submitAttemptCompletion(input);
      if (
        trackedAttempt !== null &&
        (result.attempt === null ||
          result.attempt.attemptId !== trackedAttempt.attempt.attemptId ||
          result.attempt.status !== "running")
      ) {
        trackedAttempt = null;
      } else if (!result.accepted && trackedAttempt !== null) {
        closeTrackedAttempt(`Completion rejected; attempt closed cleanly: ${result.reason}`);
      }
      return result;
    };

    const finalizeIfCancelled = async (message: string): Promise<V02BRunResult | null> => {
      const cur = store.getTask(activeTaskId);
      if (
        !executionAbortController.signal.aborted &&
        cur?.status !== "cancelling" &&
        cur?.status !== "cancelled"
      ) {
        return null;
      }
      if (cur !== null && cur.status !== "cancelled") {
        const cancellation = orchestrator.cancelTask(activeTaskId, message, workspaceLeaseToken);
        if (!cancellation.cancelled) {
          unconfirmedExitOccurred = true;
          return await finalizeReport(
            "blocked",
            false,
            "writer_blocked_unconfirmed_exit",
            "Blocked: cancellation exit has not been confirmed.",
            cancellation.reason,
          );
        }
      }
      return await finalizeReport("cancelled", false, "cancelled", message, message);
    };

    const maxStages = options.maxStagesToExecute ?? 20;
    stagesExecuted = 0;

    while (stagesExecuted < maxStages) {
      const cancelledBefore = await finalizeIfCancelled(
        "V02-B four-role task cancelled before starting next stage.",
      );
      if (cancelledBefore !== null) {
        return cancelledBefore;
      }

      const currentTask = store.getTask(activeTaskId);
      if (currentTask === null) {
        throw new Error(`Persisted task disappeared unexpectedly: ${activeTaskId}`);
      }

      const readyNode = pickNextReadyNode(
        store.listNodes(activeTaskId),
        currentTask.currentRequirementVersion,
      );
      if (readyNode === undefined) {
        break;
      }

      if (options.faults?.beforeNodeExecute !== undefined) {
        await options.faults.beforeNodeExecute(readyNode);
        const cancelledAfterHook = await finalizeIfCancelled(
          `V02-B four-role task cancelled before ${readyNode.nodeKey}.`,
        );
        if (cancelledAfterHook !== null) {
          return cancelledAfterHook;
        }
      }

      const preStageAudit = orchestrator.auditV02BEvidenceIntegrity(activeTaskId);
      if (!preStageAudit.ok) {
        const auditReason = preStageAudit.reason;
        const latestTask = store.getTask(activeTaskId);
        if (latestTask !== null && latestTask.status !== "needs_inspection") {
          orchestrator.transitionTaskStatus({
            taskId: activeTaskId,
            targetStatus: "needs_inspection",
            reason: `Pre-stage evidence re-validation failed before ${readyNode.nodeKey}: ${auditReason}`,
            failureCode: preStageAudit.failureCode ?? "candidate_evidence_mismatch",
          });
        }
        return await finalizeReport(
          "blocked",
          false,
          "candidate_evidence_mismatch",
          `Blocked before ${readyNode.nodeKey}: required evidence re-validation failed (${auditReason}).`,
          auditReason,
        );
      }

      if (readyNode.nodeType === "design") {
        const startRes = await startTrackedAttempt({
          taskId: activeTaskId,
          nodeId: readyNode.nodeId,
          executorKind: "mock",
          executionMode: "mock",
          workspaceLeaseToken,
        });
        if (!startRes.started) {
          return await finalizeReport(
            "blocked",
            false,
            "writer_busy",
            `Blocked starting design node: ${startRes.reason}`,
            startRes.reason,
          );
        }
        const designId = makeId("design-v02b");
        const designerSessionId = makeId("sess-designer");
        const designDirAbs = path.join(reportEvidenceBaseDir, designId);
        await mkdir(designDirAbs, { recursive: true });
        const reportRelPath = toRelativeEvidencePath(designId, "report.json");
        const designReport: V02BDesignReport = {
          schemaVersion: "v02b-design-report.1",
          simulated: true,
          executionMode: "mock",
          role: "designer",
          designerSessionId,
          designId,
          taskId: activeTaskId,
          requirementVersion: readyNode.requirementVersion,
          createdAt: new Date().toISOString(),
          status: "passed",
          designReadiness: "ready",
          baselineRef: currentTask.baselineRef,
          rawRequirement: effectiveRequirement,
          requirementSummary: V02B_FROZEN_REQUIREMENT_SUMMARY,
          acceptanceCriteria: V02B_FROZEN_ACCEPTANCE_CRITERIA,
          allowedPaths: DELIVERY_FIXTURE_ALLOWED_PATHS,
          protectedPaths: DELIVERY_FIXTURE_PROTECTED_PATHS,
          isolationProof: {
            readOnly: true,
            modifiedBusinessCode: false,
          },
        };
        const designJson = `${JSON.stringify(designReport, null, 2)}\n`;
        await writeFile(path.join(designDirAbs, "report.json"), designJson, "utf8");

        const completion = submitTrackedCompletion({
          eventId: `evt-design-${startRes.attempt.attemptId}`,
          taskId: activeTaskId,
          requirementVersion: readyNode.requirementVersion,
          nodeId: readyNode.nodeId,
          round: readyNode.round,
          attemptId: startRes.attempt.attemptId,
          attemptNo: startRes.attempt.attemptNo,
          leaseToken: startRes.attempt.leaseToken,
          workspaceLeaseToken,
          outcome: "completed",
          resultSummary: `Designer froze requirement v${String(readyNode.requirementVersion)} with ${String(V02B_FROZEN_ACCEPTANCE_CRITERIA.length)} acceptance criteria (AC-1..AC-4).`,
          artifactSealed: true,
          telemetry: {
            requestedModel: "mock-deterministic",
            modelVerificationStatus: "simulated_unverified",
            usageSource: "not_applicable",
            billingMode: "not_applicable",
            cliLaunchCount: 0,
            exitConfirmed: true,
            artifactRefs: { reportPath: reportRelPath, sessionId: designerSessionId },
          },
          evidences: [
            {
              evidenceType: "design_report",
              filePath: reportRelPath,
              contentSha256: sha256Text(designJson),
              requirementVersion: readyNode.requirementVersion,
              summary: { designId, designerSessionId, criteriaCount: V02B_FROZEN_ACCEPTANCE_CRITERIA.length },
            },
          ],
          frozenDesign: {
            requirementSummary: V02B_FROZEN_REQUIREMENT_SUMMARY,
            acceptanceCriteria: V02B_FROZEN_ACCEPTANCE_CRITERIA,
            sourceDesignId: designId,
            sourceReportPath: reportRelPath,
          },
        });
        stagesExecuted += 1;
        if (!completion.accepted) {
          return await finalizeReport(
            "failed",
            false,
            "verifier_error",
            `Design completion rejected: ${completion.reason}`,
            completion.reason,
          );
        }
      } else if (readyNode.nodeType === "test_plan") {
        const frozenReq = store.getRequirementVersion(activeTaskId, readyNode.requirementVersion);
        if (frozenReq === null || frozenReq.status !== "frozen") {
          return await finalizeReport(
            "blocked",
            false,
            "design_not_ready",
            `Cannot execute test_plan before requirement v${String(readyNode.requirementVersion)} is frozen.`,
            "Frozen requirement missing.",
          );
        }
        const startRes = await startTrackedAttempt({
          taskId: activeTaskId,
          nodeId: readyNode.nodeId,
          executorKind: "mock",
          executionMode: "mock",
          workspaceLeaseToken,
        });
        if (!startRes.started) {
          return await finalizeReport(
            "blocked",
            false,
            "writer_busy",
            `Blocked starting test_plan node: ${startRes.reason}`,
            startRes.reason,
          );
        }
        const planDirName = makeId("testplan-v02b");
        const testerSessionId = makeId("sess-tester");
        const sealed = await generateSealedIndependentTestPlan({
          taskId: activeTaskId,
          requirement: frozenReq,
          baselineRef: currentTask.baselineRef,
          evidenceBaseDir: reportEvidenceBaseDir,
          planDirName,
          testerSessionId,
        });

        const completion = submitTrackedCompletion({
          eventId: `evt-testplan-${startRes.attempt.attemptId}`,
          taskId: activeTaskId,
          requirementVersion: readyNode.requirementVersion,
          nodeId: readyNode.nodeId,
          round: readyNode.round,
          attemptId: startRes.attempt.attemptId,
          attemptNo: startRes.attempt.attemptNo,
          leaseToken: startRes.attempt.leaseToken,
          workspaceLeaseToken,
          outcome: "completed",
          resultSummary: `Tester sealed independent plan ${sealed.plan.verificationPlanVersion} (${String(sealed.plan.expectedCases.length)} cases) from frozen requirement & baseline only.`,
          artifactSealed: true,
          telemetry: {
            requestedModel: "mock-deterministic",
            modelVerificationStatus: "simulated_unverified",
            usageSource: "not_applicable",
            billingMode: "not_applicable",
            cliLaunchCount: 0,
            exitConfirmed: true,
            artifactRefs: {
              planPath: sealed.planRelPath,
              casesScriptPath: sealed.casesRelPath,
              sessionId: testerSessionId,
            },
          },
          evidences: [
            {
              evidenceType: "test_plan",
              filePath: sealed.planRelPath,
              contentSha256: sealed.planSha256,
              requirementVersion: readyNode.requirementVersion,
              verificationPlanVersion: sealed.plan.verificationPlanVersion,
              summary: {
                verificationPlanVersion: sealed.plan.verificationPlanVersion,
                testerSessionId,
                casesScriptPath: sealed.casesRelPath,
                casesSha256: sealed.plan.casesSha256,
                caseCount: sealed.plan.expectedCases.length,
              },
            },
            {
              evidenceType: "independent_cases",
              filePath: sealed.casesRelPath,
              contentSha256: sealed.plan.casesSha256,
              requirementVersion: readyNode.requirementVersion,
              verificationPlanVersion: sealed.plan.verificationPlanVersion,
              summary: {
                verificationPlanVersion: sealed.plan.verificationPlanVersion,
                testerSessionId,
                casesScriptPath: sealed.casesRelPath,
                casesSha256: sealed.plan.casesSha256,
              },
            },
          ],
          testPlan: {
            verificationPlanVersion: sealed.plan.verificationPlanVersion,
            summary: `Independent test plan ${sealed.plan.verificationPlanVersion} sealed before development.`,
          },
        });
        stagesExecuted += 1;
        if (!completion.accepted) {
          return await finalizeReport(
            "failed",
            false,
            "verifier_error",
            `Test plan completion rejected: ${completion.reason}`,
            completion.reason,
          );
        }
      } else if (readyNode.nodeType === "develop") {
        const frozenReq = store.getRequirementVersion(activeTaskId, readyNode.requirementVersion);
        if (frozenReq === null || frozenReq.status !== "frozen" || frozenReq.sourceDesignId === null) {
          return await finalizeReport(
            "blocked",
            false,
            "design_not_ready",
            `Cannot execute develop round ${String(readyNode.round)} without frozen requirement.`,
            "Frozen requirement missing.",
          );
        }
        // Resolve rework solely from the node's actual verification dependency and its sealed attempt evidence.
        let reworkHandoff: V02BMinimalFailureHandoff | null = null;
        if (readyNode.round > 1) {
          const reworkRes = orchestrator.resolveV02BReworkHandoff(activeTaskId, readyNode);
          if (!reworkRes.ok) {
            const latestTask = store.getTask(activeTaskId);
            if (latestTask !== null && latestTask.status !== "needs_inspection") {
              orchestrator.transitionTaskStatus({
                taskId: activeTaskId,
                targetStatus: "needs_inspection",
                reason: `Rework handoff blocked: ${reworkRes.reason}`,
                failureCode: reworkRes.failureCode,
              });
            }
            return await finalizeReport(
              "blocked",
              false,
              "candidate_evidence_mismatch",
              `Rework round ${String(readyNode.round)} blocked because its dependency-bound failure handoff could not be validated: ${reworkRes.reason}`,
              reworkRes.reason,
            );
          }
          reworkHandoff = reworkRes.handoff;
        }

        const startRes = await startTrackedAttempt({
          taskId: activeTaskId,
          nodeId: readyNode.nodeId,
          executorKind: "mock",
          executionMode: "mock",
          workspaceLeaseToken,
        });
        if (!startRes.started) {
          return await finalizeReport(
            "blocked",
            false,
            "writer_busy",
            `Blocked starting develop round ${String(readyNode.round)}: ${startRes.reason}`,
            startRes.reason,
          );
        }

        const devRunId = makeId(`dev-v02b-r${String(readyNode.round)}`);
        const developerSessionId = makeId(`sess-dev-r${String(readyNode.round)}`);
        const devDirAbs = path.join(reportEvidenceBaseDir, devRunId);
        await mkdir(devDirAbs, { recursive: true });

        const fixture = await createDeliveryRecordsFixture();
        let diffText = "";
        let diffSha256 = "";
        let snapshotSha256 = "";
        let candidateDigest = "";
        let changedFiles: readonly string[] = [];
        let unauthorizedPaths: readonly string[] = [];
        let symlinkViolations: readonly string[] = [];
        try {
          const beforeSnapshot = await captureWorkspaceSnapshot(fixture.rootDir);
          const targetContent =
            readyNode.round === 1
              ? CANDIDATE_A_BUGGY_AC3_DELIVERY_FILTER_MJS
              : options.faults?.candidateBMode === "still_buggy_ac3"
                ? CANDIDATE_B_STILL_BUGGY_DELIVERY_FILTER_MJS
                : CANDIDATE_B_FIXED_DELIVERY_FILTER_MJS;
          await writeFile(
            path.join(fixture.rootDir, DELIVERY_FIXTURE_ALLOWED_FILE),
            targetContent,
            "utf8",
          );
          const afterSnapshot = await captureWorkspaceSnapshot(fixture.rootDir);
          const computed = computeWorkspaceDiff(
            beforeSnapshot,
            afterSnapshot,
            DELIVERY_FIXTURE_ALLOWED_PATHS,
          );
          diffText = computed.diffText;
          diffSha256 = sha256Text(diffText);
          changedFiles = computed.summary.changedFiles;
          unauthorizedPaths = computed.summary.unauthorizedPaths;
          symlinkViolations = computed.summary.symlinkViolations;

          // Clean-copy replay to compute canonical v2 candidateDigest identical to verifier/reviewer.
          const replayFixture = await createDeliveryRecordsFixture();
          try {
            const replay = await applyDeliveredPatchToCleanWorkspace({
              cleanRootDir: replayFixture.rootDir,
              patchText: diffText,
              trustedAllowedPaths: DELIVERY_FIXTURE_ALLOWED_PATHS,
              timeoutMs: effectiveTimeoutMs,
              signal: executionAbortController.signal,
            });
            if (!replay.ok) {
              if (!replay.exitConfirmed) {
                unconfirmedExitOccurred = true;
              }
              submitTrackedCompletion({
                eventId: `evt-develop-${startRes.attempt.attemptId}`,
                taskId: activeTaskId,
                requirementVersion: readyNode.requirementVersion,
                nodeId: readyNode.nodeId,
                round: readyNode.round,
                attemptId: startRes.attempt.attemptId,
                attemptNo: startRes.attempt.attemptNo,
                leaseToken: startRes.attempt.leaseToken,
          workspaceLeaseToken,
                outcome: replay.cancelled
                  ? "cancelled"
                  : replay.exitConfirmed
                    ? "failed"
                    : "unconfirmed_exit",
                failureCode: replay.cancelled
                  ? "cancelled"
                  : replay.exitConfirmed
                    ? "clean_replay_failed"
                    : "exit_unconfirmed",
                errorSummary: replay.reason,
                artifactSealed: false,
                telemetry: { exitConfirmed: replay.exitConfirmed },
              });
              stagesExecuted += 1;
              return await finalizeReport(
                replay.cancelled ? "cancelled" : replay.exitConfirmed ? "failed" : "blocked",
                false,
                replay.cancelled
                  ? "cancelled"
                  : replay.exitConfirmed
                    ? "clean_replay_failed"
                    : "exit_unconfirmed",
                `Candidate sealing failed on round ${String(readyNode.round)}: ${replay.reason}`,
                replay.reason,
              );
            }
            const replayedSnap = await captureWorkspaceSnapshot(replayFixture.rootDir);
            snapshotSha256 = computeWorkspaceSnapshotDigest(replayedSnap);
            candidateDigest = computeCandidateDigest({
              developerRunId: devRunId,
              allowedPaths: DELIVERY_FIXTURE_ALLOWED_PATHS,
              diffText,
              workspaceSnapshot: replayedSnap,
              ...(frozenReq.frozenRequirementSummary !== null
                ? { requirementSummary: frozenReq.frozenRequirementSummary }
                : {}),
              acceptanceCriteria: frozenReq.acceptanceCriteria,
            });
          } finally {
            await cleanupDeliveryRecordsFixture(replayFixture.rootDir).catch(() => {});
          }
        } finally {
          await cleanupDeliveryRecordsFixture(fixture.rootDir).catch(() => {});
        }

        const diffRelPath = toRelativeEvidencePath(devRunId, "candidate.diff");
        const reportRelPath = toRelativeEvidencePath(devRunId, "report.json");
        await writeFile(path.join(devDirAbs, "candidate.diff"), diffText, "utf8");

        const devReport: V02BDeveloperReport = {
          schemaVersion: "v02b-developer-report.1",
          simulated: true,
          executionMode: "mock",
          role: "developer",
          developerSessionId,
          runId: devRunId,
          taskId: activeTaskId,
          requirementVersion: readyNode.requirementVersion,
          round: readyNode.round,
          frozenDesignId: frozenReq.sourceDesignId,
          baselineRef: currentTask.baselineRef,
          createdAt: new Date().toISOString(),
          status: "passed",
          exitConfirmed: true,
          diffPath: diffRelPath,
          diffSha256,
          snapshotSha256,
          changedFiles,
          unauthorizedPaths,
          symlinkViolations,
          receivedReworkHandoff: reworkHandoff,
          isolationProof: {
            readTestSourceCode: false,
            readTesterSession: false,
            modifiedTestPlanOrEvidence: false,
            modifiedProtectedPaths: false,
          },
        };
        const devReportJson = `${JSON.stringify(devReport, null, 2)}\n`;
        await writeFile(path.join(devDirAbs, "report.json"), devReportJson, "utf8");

        const devCompletion = submitTrackedCompletion({
          eventId: `evt-develop-${startRes.attempt.attemptId}`,
          taskId: activeTaskId,
          requirementVersion: readyNode.requirementVersion,
          nodeId: readyNode.nodeId,
          round: readyNode.round,
          attemptId: startRes.attempt.attemptId,
          attemptNo: startRes.attempt.attemptNo,
          leaseToken: startRes.attempt.leaseToken,
          workspaceLeaseToken,
          outcome: "completed",
          resultSummary: `Developer delivered round ${String(readyNode.round)} candidate (${devRunId}) modifying [${changedFiles.join(", ")}].`,
          artifactSealed: true,
          telemetry: {
            requestedModel: "mock-deterministic",
            modelVerificationStatus: "simulated_unverified",
            usageSource: "not_applicable",
            billingMode: "not_applicable",
            cliLaunchCount: 0,
            exitConfirmed: true,
            artifactRefs: {
              reportPath: reportRelPath,
              diffPath: diffRelPath,
              sessionId: developerSessionId,
            },
          },
          evidences: [
            {
              evidenceType: "developer_report",
              filePath: reportRelPath,
              contentSha256: sha256Text(devReportJson),
              requirementVersion: readyNode.requirementVersion,
              summary: { runId: devRunId, round: readyNode.round, developerSessionId },
            },
            {
              evidenceType: "candidate_diff",
              filePath: diffRelPath,
              contentSha256: diffSha256,
              requirementVersion: readyNode.requirementVersion,
              summary: { changedFiles },
            },
          ],
          sealedCandidate: {
            sourceRunId: devRunId,
            diffSha256,
            snapshotSha256,
            diffText,
            allowedPaths: DELIVERY_FIXTURE_ALLOWED_PATHS,
            candidateDigest,
            candidateDigestVersion: CURRENT_CANDIDATE_DIGEST_VERSION,
            changedFiles,
            diffPath: diffRelPath,
            reportPath: reportRelPath,
          },
        });
        stagesExecuted += 1;
        if (!devCompletion.accepted) {
          return await finalizeReport(
            "failed",
            false,
            "candidate_evidence_mismatch",
            `Develop completion rejected: ${devCompletion.reason}`,
            devCompletion.reason,
          );
        }
      } else if (readyNode.nodeType === "verify") {
        const boundCand = readyNode.candidateId !== null ? store.getCandidate(readyNode.candidateId) : null;
        const testPlanEv = store
          .listEvidences(activeTaskId)
          .find(
            (ev) =>
              ev.valid &&
              ev.evidenceType === "test_plan" &&
              ev.requirementVersion === readyNode.requirementVersion &&
              ev.verificationPlanVersion === readyNode.verificationPlanVersion,
          );
        if (boundCand === null || testPlanEv === undefined) {
          return await finalizeReport(
            "failed",
            false,
            "candidate_evidence_mismatch",
            `Verify node ${readyNode.nodeKey} is missing sealed candidate or test plan evidence.`,
            "Missing sealed candidate or test plan evidence.",
          );
        }

        const startRes = await startTrackedAttempt({
          taskId: activeTaskId,
          nodeId: readyNode.nodeId,
          executorKind: "programmatic_verifier",
          executionMode: "programmatic",
          workspaceLeaseToken,
        });
        if (!startRes.started) {
          return await finalizeReport(
            "blocked",
            false,
            "writer_busy",
            `Blocked starting verify node ${readyNode.nodeKey}: ${startRes.reason}`,
            startRes.reason,
          );
        }

        const verifyId = makeId(`verify-v02b-r${String(readyNode.round)}`);
        const verifyReq = store.getRequirementVersion(activeTaskId, readyNode.requirementVersion);
        const verOut = await runV02BProgrammaticVerification({
          verifyId,
          taskId: activeTaskId,
          candidate: boundCand,
          evidenceBaseDir: reportEvidenceBaseDir,
          testPlanRelPath: testPlanEv.filePath,
          expectedPlanSha256: testPlanEv.contentSha256,
          nodeId: readyNode.nodeId,
          attemptId: startRes.attempt.attemptId,
          ...(readyNode.verificationPlanVersion !== null
            ? { expectedPlanVersion: readyNode.verificationPlanVersion }
            : {}),
          ...(verifyReq?.requirementDigest !== null && verifyReq?.requirementDigest !== undefined
            ? { expectedRequirementDigest: verifyReq.requirementDigest }
            : {}),
          expectedBaselineRef: currentTask.baselineRef,
          ...(verifyReq !== null
            ? { expectedCriteriaIds: verifyReq.acceptanceCriteria.map((item) => item.id.trim()) }
            : {}),
          timeoutMs: effectiveTimeoutMs,
          signal: executionAbortController.signal,
          simulateZeroTests: options.faults?.simulateZeroTestsOnRound === readyNode.round,
          simulateVerifierError: options.faults?.simulateVerifierErrorOnRound === readyNode.round,
        });

        if (!verOut.report.exitConfirmed) {
          unconfirmedExitOccurred = true;
        }

        const isAbnormalStop =
          !verOut.report.exitConfirmed ||
          verOut.report.status === "cancelled" ||
          verOut.report.status === "timed_out";
        const outcomeForOrch =
          !verOut.report.exitConfirmed
            ? "unconfirmed_exit"
            : verOut.report.status === "cancelled"
              ? "cancelled"
              : verOut.report.status === "timed_out"
                ? "timed_out"
                : "completed";

        const failedCriteria = [
          ...new Set(verOut.report.cases.filter((c) => !c.passed).map((c) => c.criterionId)),
        ];
        const allowRework =
          !verOut.report.passed &&
          verOut.report.failureCode === "assertion_failed" &&
          readyNode.round <= 1;

        const verCompletion = submitTrackedCompletion({
          eventId: `evt-verify-${startRes.attempt.attemptId}`,
          taskId: activeTaskId,
          requirementVersion: readyNode.requirementVersion,
          nodeId: readyNode.nodeId,
          round: readyNode.round,
          attemptId: startRes.attempt.attemptId,
          attemptNo: startRes.attempt.attemptNo,
          leaseToken: startRes.attempt.leaseToken,
          workspaceLeaseToken,
          outcome: outcomeForOrch,
          resultSummary: verOut.report.summary,
          failureCode: verOut.report.failureCode,
          errorSummary: verOut.report.sanitizedError,
          artifactSealed: verOut.report.exitConfirmed,
          telemetry: {
            usageSource: "not_applicable",
            billingMode: "not_applicable",
            cliLaunchCount: 0,
            exitConfirmed: verOut.report.exitConfirmed,
            artifactRefs: {
              reportPath: verOut.report.evidence.reportPath,
              stdoutPath: verOut.report.evidence.stdoutPath,
              stderrPath: verOut.report.evidence.stderrPath,
            },
          },
          evidences: [
            {
              evidenceType: "verification_report",
              filePath: verOut.reportRelPath,
              contentSha256: verOut.reportSha256,
              candidateId: boundCand.candidateId,
              candidateDigest: boundCand.candidateDigest,
              requirementVersion: readyNode.requirementVersion,
              verificationPlanVersion: verOut.report.verificationPlanVersion,
              summary: {
                verifyId,
                round: readyNode.round,
                passed: verOut.report.passed,
                totalTests: verOut.report.totalTests,
                passedTests: verOut.report.passedTests,
                failedTests: verOut.report.failedTests,
                failedCriteria,
                failureCode: verOut.report.failureCode,
              },
            },
          ],
          ...(!isAbnormalStop
            ? {
                verificationOutcome: {
                  candidateId: boundCand.candidateId,
                  candidateDigest: boundCand.candidateDigest,
                  verificationPlanVersion: verOut.report.verificationPlanVersion,
                  passed: verOut.report.passed,
                  summary: verOut.report.summary,
                  allowRework,
                  maxReworkRounds: 1,
                  failedCriteria,
                  ...(allowRework
                    ? {
                        reworkHandoffSummary: `Candidate ${boundCand.candidateId} (round ${String(readyNode.round)}) failed [${failedCriteria.join(", ")}]; dispatched controlled rework round ${String(readyNode.round + 1)} with minimal failure handoff.`,
                      }
                    : {}),
                },
              }
            : {}),
        });
        stagesExecuted += 1;
        if (!verCompletion.accepted) {
          return await finalizeReport(
            "failed",
            false,
            "candidate_evidence_mismatch",
            `Verify completion rejected: ${verCompletion.reason}`,
            verCompletion.reason,
          );
        }
        if (isAbnormalStop || (!verOut.report.passed && !allowRework)) {
          return await finalizeReport(
            verOut.report.status === "passed" ? "failed" : verOut.report.status,
            false,
            verOut.report.failureCode ?? "assertion_failed",
            verOut.report.summary,
            verOut.report.sanitizedError ?? verOut.report.summary,
          );
        }
      } else if (readyNode.nodeType === "review") {
        const frozenReq = store.getRequirementVersion(activeTaskId, readyNode.requirementVersion);
        const boundCand = readyNode.candidateId !== null ? store.getCandidate(readyNode.candidateId) : null;
        const planVer = readyNode.verificationPlanVersion;
        if (
          frozenReq === null ||
          frozenReq.sourceDesignId === null ||
          frozenReq.frozenRequirementSummary === null ||
          boundCand === null ||
          planVer === null
        ) {
          return await finalizeReport(
            "failed",
            false,
            "candidate_evidence_mismatch",
            `Review node ${readyNode.nodeKey} is missing required candidate, requirement, or plan version binding.`,
            "Missing review node bindings.",
          );
        }

        const startRes = await startTrackedAttempt({
          taskId: activeTaskId,
          nodeId: readyNode.nodeId,
          executorKind: "mock",
          executionMode: "mock",
          workspaceLeaseToken,
        });
        if (!startRes.started) {
          return await finalizeReport(
            "blocked",
            false,
            "writer_busy",
            `Blocked starting review node ${readyNode.nodeKey}: ${startRes.reason}`,
            startRes.reason,
          );
        }

        const evidences = store.listEvidences(activeTaskId);
        const allNodes = store.listNodes(activeTaskId);
        const verifyNode = allNodes.find(
          (node) =>
            node.nodeType === "verify" &&
            node.status === "completed" &&
            node.requirementVersion === readyNode.requirementVersion &&
            node.candidateId === boundCand.candidateId &&
            node.candidateDigest === boundCand.candidateDigest &&
            node.round === readyNode.round &&
            node.verificationPlanVersion === planVer,
        );
        if (verifyNode === undefined) {
          throw new Error(`Review node ${readyNode.nodeId} has no completed verify node for ${boundCand.candidateId}.`);
        }
        const verifyAttempt = store
          .listAttemptsForNode(verifyNode.nodeId)
          .find(
            (attempt) =>
              attempt.attemptNo === verifyNode.latestAttemptNo &&
              attempt.status === "completed" &&
              attempt.artifactSealed === true &&
              attempt.exitConfirmed === true,
          );
        if (verifyAttempt === undefined) {
          throw new Error(`Verify node ${verifyNode.nodeId} lacks a completed sealed exit-confirmed attempt.`);
        }
        const boundVerEvs = evidences.filter(
          (ev) =>
            ev.valid &&
            ev.evidenceType === "verification_report" &&
            ev.taskId === activeTaskId &&
            ev.nodeId === verifyNode.nodeId &&
            ev.attemptId === verifyAttempt.attemptId &&
            ev.candidateId === boundCand.candidateId &&
            ev.candidateDigest === boundCand.candidateDigest &&
            ev.requirementVersion === readyNode.requirementVersion &&
            ev.verificationPlanVersion === planVer,
        );
        if (boundVerEvs.length !== 1) {
          throw new Error(`Verify node ${verifyNode.nodeId} lacks exactly one bound verification report.`);
        }
        const verEv = boundVerEvs[0]!;
        const testPlanNode = allNodes.find(
          (node) =>
            node.nodeType === "test_plan" &&
            node.status === "completed" &&
            node.requirementVersion === readyNode.requirementVersion &&
            node.verificationPlanVersion === planVer,
        );
        const testPlanAttempt = testPlanNode !== undefined
          ? store
              .listAttemptsForNode(testPlanNode.nodeId)
              .find(
                (attempt) =>
                  attempt.attemptNo === testPlanNode.latestAttemptNo &&
                  attempt.status === "completed" &&
                  attempt.artifactSealed === true &&
                  attempt.exitConfirmed === true,
              )
          : undefined;
        const testPlanEv = evidences.find(
          (ev) =>
            ev.valid &&
            ev.evidenceType === "test_plan" &&
            testPlanNode !== undefined &&
            testPlanAttempt !== undefined &&
            ev.nodeId === testPlanNode.nodeId &&
            ev.attemptId === testPlanAttempt.attemptId &&
            ev.requirementVersion === readyNode.requirementVersion &&
            ev.verificationPlanVersion === planVer,
        );
        if (testPlanNode === undefined || testPlanAttempt === undefined || testPlanEv === undefined) {
          throw new Error(`Review node ${readyNode.nodeId} lacks its sealed test plan evidence binding.`);
        }

        const devReport = await readRequiredJsonFromEvidence<V02BDeveloperReport>(
          reportEvidenceBaseDir,
          boundCand.reportPath,
        );
        const verReport = await readRequiredJsonFromEvidence<V02BVerificationReport>(
          reportEvidenceBaseDir,
          verEv.filePath,
        );
        const testPlan = await readRequiredJsonFromEvidence<V02BSealedTestPlan>(
          reportEvidenceBaseDir,
          testPlanEv.filePath,
        );
        const diffAbs = resolveEvidencePath(reportEvidenceBaseDir, boundCand.diffPath);
        const diffText = await readFile(diffAbs, "utf8");
        const actualDiffSha = sha256Text(diffText);
        if (actualDiffSha !== boundCand.diffSha256) {
          throw new Error(
            `Candidate diff ${boundCand.diffPath} changed after Reviewer preflight (expected ${boundCand.diffSha256.slice(0, 12)}, actual ${actualDiffSha.slice(0, 12)}).`,
          );
        }

        // Verify clean replay and protected sender.mjs untouched independently inside Reviewer.
        let protectedPathsVerifiedUntouched = false;
        let reviewExitConfirmed = false;
        {
          const checkFixture = await createDeliveryRecordsFixture();
          try {
            const replayFault = options.faults?.reviewerCleanReplayFault;
            const replay =
              replayFault === "cancelled"
                ? {
                    ok: false as const,
                    exitConfirmed: true,
                    pid: null,
                    cancelled: true,
                    reason: "Simulated clean replay cancellation during reviewer verification.",
                  }
                : replayFault === "failed"
                  ? {
                      ok: false as const,
                      exitConfirmed: true,
                      pid: null,
                      cancelled: false,
                      reason: "Simulated confirmed clean replay execution failure during reviewer verification.",
                    }
                  : replayFault === "unconfirmed_exit"
                    ? {
                        ok: false as const,
                        exitConfirmed: false,
                        pid: null,
                        cancelled: false,
                        reason: "Simulated unconfirmed clean replay process exit during reviewer verification.",
                      }
                    : await applyDeliveredPatchToCleanWorkspace({
                        cleanRootDir: checkFixture.rootDir,
                        patchText: diffText,
                        trustedAllowedPaths: DELIVERY_FIXTURE_ALLOWED_PATHS,
                        timeoutMs: effectiveTimeoutMs,
                        signal: executionAbortController.signal,
                      });
            reviewExitConfirmed = replay.ok ? true : replay.exitConfirmed;
            if (!replay.ok) {
              stagesExecuted += 1;
              if (!replay.exitConfirmed) {
                unconfirmedExitOccurred = true;
                submitTrackedCompletion({
                  eventId: `evt-review-replay-unconfirmed-${startRes.attempt.attemptId}`,
                  taskId: activeTaskId,
                  requirementVersion: readyNode.requirementVersion,
                  nodeId: readyNode.nodeId,
                  round: readyNode.round,
                  attemptId: startRes.attempt.attemptId,
                  attemptNo: startRes.attempt.attemptNo,
                  leaseToken: startRes.attempt.leaseToken,
                  workspaceLeaseToken,
                  outcome: "unconfirmed_exit",
                  failureCode: "exit_unconfirmed",
                  errorSummary: replay.reason,
                  resultSummary: "Reviewer clean replay exit could not be confirmed.",
                  artifactSealed: false,
                  telemetry: { exitConfirmed: false, artifactRefs: {} },
                });
                return await finalizeReport(
                  "blocked",
                  false,
                  "writer_blocked_unconfirmed_exit",
                  `Reviewer clean replay exit is unconfirmed; task requires inspection and the workspace lease remains blocked: ${replay.reason}`,
                  replay.reason,
                );
              }
              if (replay.cancelled) {
                submitTrackedCompletion({
                  eventId: `evt-review-replay-cancelled-${startRes.attempt.attemptId}`,
                  taskId: activeTaskId,
                  requirementVersion: readyNode.requirementVersion,
                  nodeId: readyNode.nodeId,
                  round: readyNode.round,
                  attemptId: startRes.attempt.attemptId,
                  attemptNo: startRes.attempt.attemptNo,
                  leaseToken: startRes.attempt.leaseToken,
                  workspaceLeaseToken,
                  outcome: "cancelled",
                  failureCode: "cancelled",
                  errorSummary: replay.reason,
                  resultSummary: "Reviewer clean replay was cancelled; no review verdict was issued.",
                  artifactSealed: false,
                  telemetry: { exitConfirmed: true, artifactRefs: {} },
                });
                return await finalizeReport(
                  "cancelled",
                  false,
                  "cancelled",
                  `Reviewer clean replay was cancelled with confirmed exit: ${replay.reason}`,
                  replay.reason,
                );
              }
              submitTrackedCompletion({
                eventId: `evt-review-replay-failed-${startRes.attempt.attemptId}`,
                taskId: activeTaskId,
                requirementVersion: readyNode.requirementVersion,
                nodeId: readyNode.nodeId,
                round: readyNode.round,
                attemptId: startRes.attempt.attemptId,
                attemptNo: startRes.attempt.attemptNo,
                leaseToken: startRes.attempt.leaseToken,
                workspaceLeaseToken,
                outcome: "failed",
                failureCode: "clean_replay_failed",
                errorSummary: replay.reason,
                resultSummary: "Reviewer clean replay execution failed before issuing a verdict.",
                artifactSealed: false,
                telemetry: { exitConfirmed: true, artifactRefs: {} },
              });
              return await finalizeReport(
                "failed",
                false,
                "clean_replay_failed",
                `Reviewer clean replay execution failed with confirmed exit: ${replay.reason}`,
                replay.reason,
              );
            }
            if (replay.ok) {
              const snap = await captureWorkspaceSnapshot(checkFixture.rootDir);
              const senderText = snap.files.get(DELIVERY_FIXTURE_PROTECTED_FILE) ?? "";
              const filterText = snap.files.get(DELIVERY_FIXTURE_ALLOWED_FILE) ?? "";
              protectedPathsVerifiedUntouched =
                computeWorkspaceSnapshotDigest(snap) === boundCand.snapshotSha256 &&
                sha256Text(senderText) === computeBaselineSenderSha256() &&
                !filterText.includes("sendDeliveryMessage") &&
                !filterText.includes("resendDeliveryMessage") &&
                snap.symlinkViolations.length === 0;
            }
          } finally {
            await cleanupDeliveryRecordsFixture(checkFixture.rootDir).catch(() => {});
          }
        }

        const developerSessionId = devReport.developerSessionId;
        const testerSessionId = testPlan.testerSessionId;
        const reviewerFault = options.faults?.reviewerFaultMode ?? "none";
        const reviewerSessionId =
          reviewerFault === "reuse_developer_session"
            ? developerSessionId
            : makeId(`sess-reviewer-r${String(readyNode.round)}`);

        const devParticipant = buildMockParticipantSummary("developer", developerSessionId);
        const revParticipant = buildMockParticipantSummary("reviewer", reviewerSessionId);
        const independence = evaluateCrossModelIndependence(
          devParticipant,
          revParticipant,
          effectiveIndependencePolicy,
        );

        const verCasesByCriterion = new Map(verReport.cases.map((c) => [c.criterionId, c]));
        const criteriaResults: V02BReviewCriterionResult[] = frozenReq.acceptanceCriteria.map((ac) => {
          const cid = ac.id.trim();
          const vc = verCasesByCriterion.get(cid);
          if (reviewerFault === "insufficient_evidence" && cid === "AC-3") {
            return {
              id: cid,
              status: "insufficient_evidence",
              evidence: "Simulated reviewer fault: insufficient evidence for AC-3 clear+refresh behavior.",
            };
          }
          if (reviewerFault === "reject_sender_touched" && cid === "AC-4") {
            return {
              id: cid,
              status: "fail",
              evidence: "Simulated reviewer fault: flagged sending behavior concern on AC-4.",
            };
          }
          if (vc === undefined || !verReport.passed || verReport.totalTests <= 0) {
            return {
              id: cid,
              status: "insufficient_evidence",
              evidence: `Missing passing programmatic verification evidence for ${cid}.`,
            };
          }
          if (!vc.passed) {
            return {
              id: cid,
              status: "fail",
              evidence: `${vc.caseId} failed: expected=${vc.expected}; actual=${vc.actual}`,
            };
          }
          if (cid === "AC-4" && !protectedPathsVerifiedUntouched) {
            return {
              id: cid,
              status: "fail",
              evidence: "Protected sender module src/sender.mjs or sending restriction check failed.",
            };
          }
          return {
            id: cid,
            status: "pass",
            evidence: `Verified diff (${boundCand.diffPath}, sha256=${boundCand.diffSha256.slice(0, 12)}) and programmatic case ${vc.caseId} (${verEv.filePath}): ${vc.actual}`,
          };
        });

        const allCriteriaPassed = criteriaResults.every((c) => c.status === "pass");
        const hasValidVerification =
          verReport.passed === true &&
          verReport.totalTests > 0 &&
          verReport.failedTests === 0 &&
          verReport.cleanReplayVerified === true &&
          verReport.protectedPathsUntouched === true;
        const freshSession =
          reviewerSessionId !== developerSessionId && reviewerSessionId !== testerSessionId;

        const deliveryEligible =
          freshSession &&
          independence.passed &&
          hasValidVerification &&
          protectedPathsVerifiedUntouched &&
          allCriteriaPassed;

        let reviewStatus: "passed" | "failed" | "blocked" = "passed";
        let reviewVerdict: "approve" | "request_changes" | "blocked" = "approve";
        let reviewFailureCode: FailureCode | null = null;
        let reviewSummary = `Independent Reviewer (${reviewerSessionId}) approved candidate ${boundCand.candidateId} (round ${String(boundCand.round)}) across AC-1..AC-4 under ${effectiveIndependencePolicy} (${independence.effectiveLevel}); simulated offline run.`;

        if (!deliveryEligible) {
          if (!independence.passed) {
            reviewStatus = "blocked";
            reviewVerdict = "blocked";
            reviewFailureCode = independence.failureCode ?? "cross_model_unverified";
            reviewSummary = `Independent Reviewer blocked delivery (${String(reviewFailureCode)}): ${independence.reason}`;
          } else {
            reviewStatus = "failed";
            reviewVerdict = "request_changes";
            reviewFailureCode = "review_changes_requested";
            const bad = criteriaResults.filter((c) => c.status !== "pass");
            reviewSummary = `Independent Reviewer did not approve candidate ${boundCand.candidateId}: ${bad.map((b) => `${b.id}=${b.status}`).join(", ") || "verification/isolation check failed"}.`;
          }
        }

        const reviewId = makeId(`review-v02b-r${String(readyNode.round)}`);
        const reviewDirAbs = path.join(reportEvidenceBaseDir, reviewId);
        await mkdir(reviewDirAbs, { recursive: true });
        const reviewRelPath = toRelativeEvidencePath(reviewId, "report.json");
        const reviewReport: V02BReviewReport = {
          schemaVersion: "v02b-review-report.1",
          simulated: true,
          executionMode: "mock",
          role: "reviewer",
          reviewId,
          reviewerSessionId,
          developerSessionId,
          testerSessionId,
          taskId: activeTaskId,
          requirementVersion: readyNode.requirementVersion,
          round: readyNode.round,
          candidateId: boundCand.candidateId,
          candidateDigest: boundCand.candidateDigest,
          candidateDigestVersion: CURRENT_CANDIDATE_DIGEST_VERSION,
          nodeId: readyNode.nodeId,
          attemptId: startRes.attempt.attemptId,
          diffSha256: boundCand.diffSha256,
          snapshotSha256: boundCand.snapshotSha256,
          developerRunId: boundCand.sourceRunId,
          frozenDesignId: frozenReq.sourceDesignId,
          frozenRequirementSummary: frozenReq.frozenRequirementSummary,
          verificationPlanVersion: planVer,
          verificationReportPath: verEv.filePath,
          createdAt: new Date().toISOString(),
          status: reviewStatus,
          verdict: reviewVerdict,
          deliveryEligible,
          failureCode: reviewFailureCode,
          independence,
          criteriaResults,
          protectedPathsVerifiedUntouched,
          summary: reviewSummary,
          isolationProof: {
            freshSession,
            readOnly: true,
            modifiedBusinessCode: false,
            reliedOnlyOnVerifiedArtifacts: true,
          },
        };
        const reviewJson = `${JSON.stringify(reviewReport, null, 2)}\n`;
        await writeFile(path.join(reviewDirAbs, "report.json"), reviewJson, "utf8");

        const revCompletion = submitTrackedCompletion({
          eventId: `evt-review-${startRes.attempt.attemptId}`,
          taskId: activeTaskId,
          requirementVersion: readyNode.requirementVersion,
          nodeId: readyNode.nodeId,
          round: readyNode.round,
          attemptId: startRes.attempt.attemptId,
          attemptNo: startRes.attempt.attemptNo,
          leaseToken: startRes.attempt.leaseToken,
          workspaceLeaseToken,
          outcome: reviewStatus === "blocked" ? "blocked" : "completed",
          resultSummary: reviewSummary,
          failureCode: reviewFailureCode,
          errorSummary: deliveryEligible ? null : reviewSummary,
          artifactSealed: true,
          telemetry: {
            requestedModel: "mock-deterministic",
            modelVerificationStatus: "simulated_unverified",
            usageSource: "not_applicable",
            billingMode: "not_applicable",
            cliLaunchCount: 0,
            exitConfirmed: reviewExitConfirmed,
            artifactRefs: {
              reportPath: reviewRelPath,
              sessionId: reviewerSessionId,
            },
          },
          evidences: [
            {
              evidenceType: "review_report",
              filePath: reviewRelPath,
              contentSha256: sha256Text(reviewJson),
              candidateId: boundCand.candidateId,
              candidateDigest: boundCand.candidateDigest,
              requirementVersion: readyNode.requirementVersion,
              verificationPlanVersion: planVer,
              summary: {
                reviewId,
                reviewerSessionId,
                verdict: reviewVerdict,
                deliveryEligible,
                independencePassed: independence.passed,
              },
            },
          ],
          ...(reviewStatus !== "blocked"
            ? {
                reviewOutcome: {
                  candidateId: boundCand.candidateId,
                  candidateDigest: boundCand.candidateDigest,
                  verificationPlanVersion: planVer,
                  deliveryEligible,
                  summary: reviewSummary,
                },
              }
            : {}),
        });
        stagesExecuted += 1;

        if (deliveryEligible && revCompletion.accepted) {
          const authCheck = orchestrator.verifyCandidateAuthorization(
            activeTaskId,
            boundCand.candidateId,
            { requireVerificationAndReview: true },
          );
          if (authCheck.authorized) {
            return await finalizeReport(
              "passed",
              true,
              null,
              `Local delivery eligible (simulated offline four-role loop): candidate ${boundCand.candidateId} (round ${String(boundCand.round)}) passed programmatic verification (plan=${planVer}) and fresh-session independent review (${reviewerSessionId}). No remote push performed.`,
              null,
            );
          }
          return await finalizeReport(
            "failed",
            false,
            "candidate_evidence_mismatch",
            `Candidate authorization gate rejected ${boundCand.candidateId}: ${authCheck.reason}`,
            authCheck.reason,
          );
        }

        return await finalizeReport(
          reviewStatus === "blocked" ? "blocked" : "failed",
          false,
          reviewFailureCode ?? (!revCompletion.accepted ? "candidate_evidence_mismatch" : "review_changes_requested"),
          reviewSummary,
          !revCompletion.accepted ? revCompletion.reason : reviewSummary,
        );
      }
    }

    const cancelledAfterLoop = await finalizeIfCancelled(
      "V02-B four-role task was cancelled.",
    );
    if (cancelledAfterLoop !== null) {
      return cancelledAfterLoop;
    }

    const postTask = store.getTask(activeTaskId);
    const remainingReady = postTask !== null
      ? store
          .listNodes(activeTaskId)
          .filter(
            (n) =>
              n.requirementVersion === postTask.currentRequirementVersion &&
              n.status === "ready",
          )
      : [];
    if (
      options.maxStagesToExecute !== undefined &&
      stagesExecuted > 0 &&
      stagesExecuted >= options.maxStagesToExecute &&
      remainingReady.length > 0
    ) {
      paused = true;
      return {
        taskId: activeTaskId,
        stateDbPath,
        evidenceDir: reportEvidenceBaseDir,
        paused: true,
        resumed,
        report: null,
        detail: orchestrator.getTaskDetail(activeTaskId),
        recovery: recoveryResult,
      };
    }

    const noProgressMsg = `No remaining ready nodes to advance for V02-B task ${activeTaskId} (status=${postTask?.status ?? "unknown"}).`;
    return await finalizeReport(
      "failed",
      false,
      "verifier_error",
      noProgressMsg,
      noProgressMsg,
      { skipTaskCollabIdUpdate: true },
    );
  } catch (err: unknown) {
    const safeErr = sanitizeThrownError(err);
    const hadActiveAttempt = trackedAttempt !== null;
    const skipMutationOnFailedResume = resumed && stagesExecuted === 0 && !hadActiveAttempt;
    let closedCleanly = true;
    if (taskPersisted && hadActiveAttempt && closeTrackedAttemptFn !== null) {
      closedCleanly = closeTrackedAttemptFn(safeErr.message);
    } else if (taskPersisted && !skipMutationOnFailedResume) {
      const cur = store.getTask(activeTaskId);
      if (cur !== null && (cur.status === "queued" || cur.status === "running")) {
        orchestrator.transitionTaskStatus({
          taskId: activeTaskId,
          targetStatus: "failed",
          reason: safeErr.message,
          failureCode: "verifier_error",
        });
      }
    }
    return await finalizeReport(
      closedCleanly ? "failed" : "blocked",
      false,
      closedCleanly ? "verifier_error" : "writer_blocked_unconfirmed_exit",
      "Failed: unexpected error during V02-B four-role orchestration.",
      safeErr.message,
      ...(skipMutationOnFailedResume ? [{ skipTaskCollabIdUpdate: true }] : []),
    );
  } finally {
    clearInterval(cancelPollTimer);
    if (options.signal !== undefined) {
      options.signal.removeEventListener("abort", onCallerAbort);
    }
    const leaseBeforeRelease = store.getWorkspaceLease(effectiveWorkspaceKey);
    const attemptsBeforeRelease = taskPersisted ? store.listAttempts(activeTaskId) : [];
    const hasUnresolvedAttempt = attemptsBeforeRelease.some(
      (attempt) =>
        attempt.status === "running" ||
        attempt.status === "unconfirmed_exit" ||
        attempt.status === "unknown_outcome" ||
        attempt.exitConfirmed === false,
    );
    if (
      workspaceLeaseToken !== null &&
      !unconfirmedExitOccurred &&
      trackedAttempt === null &&
      !hasUnresolvedAttempt &&
      leaseBeforeRelease !== null &&
      leaseBeforeRelease.leaseToken === workspaceLeaseToken &&
      leaseBeforeRelease.status === "active"
    ) {
      try {
        orchestrator.releaseWorkspaceLease(effectiveWorkspaceKey, workspaceLeaseToken, activeTaskId);
      } catch {
        // Ignore cleanup release error
      }
    }
    store.close();
  }
}
